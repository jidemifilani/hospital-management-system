import { Prisma } from "@prisma/client";
import { tieOf } from "./tenant-scope";

/**
 * The database's half of the isolation.
 *
 * Confining queries stops one hospital reading another's rows. It does not
 * stop a row in this hospital being pointed at a row in that one: an invoice
 * raised here with a patientId typed from there would be accepted, and reading
 * the invoice back would then bring the other hospital's patient with it.
 *
 * A trigger on each table refuses that. It runs inside the transaction, so it
 * sees rows created moments earlier in the same one; it needs no second
 * connection; and no code path, raw SQL included, can go round it.
 *
 * Generated from the schema. `npm run tenancy:sql` in apps/api prints the SQL
 * for whatever is not yet covered by a migration, and tenant-triggers.spec.ts
 * fails until somebody has added it to one.
 */

export type GuardedReference = { column: string; table: string };
export type GuardedTable = { table: string; references: GuardedReference[] };

const models = Prisma.dmmf.datamodel.models;
const tableOf = (model: string) => models.find((m) => m.name === model)?.dbName ?? model;

const isTenantTable = (model: string) => {
  const kind = tieOf(model).kind;
  return kind === "column" || kind === "parent";
};

/**
 * Every table of tenant data.
 *
 * Those that point at nothing are here too. A patient refers to no other
 * record, but a great many refer to the patient, so moving one to another
 * hospital would break all of them without any of them having changed.
 */
export function guardedTables(): GuardedTable[] {
  const tables: GuardedTable[] = [];

  for (const model of models) {
    if (!isTenantTable(model.name)) continue;

    const references = model.fields
      .filter(
        (f) =>
          f.kind === "object" &&
          f.relationFromFields?.length === 1 &&
          isTenantTable(f.type),
      )
      .map((f) => ({ column: f.relationFromFields![0]!, table: tableOf(f.type) }))
      .sort((a, b) => a.column.localeCompare(b.column));

    tables.push({ table: tableOf(model.name), references });
  }

  return tables.sort((a, b) => a.table.localeCompare(b.table));
}

/** Tables with no organizationId, and the parent that decides for them. */
export function inheritedTables(): { table: string; column: string; parent: string }[] {
  return models
    .flatMap((model) => {
      const tie = tieOf(model.name);
      return tie.kind === "parent"
        ? [{ table: tableOf(model.name), column: tie.foreignKey, parent: tableOf(tie.parent) }]
        : [];
    })
    .sort((a, b) => a.table.localeCompare(b.table));
}

const quote = (identifier: string) => `"${identifier}"`;
const literal = (value: string) => `'${value}'`;

export function triggerName(table: string) {
  return `tenant_guard_${table}`;
}

/** Which hospital a row belongs to, following parents where it has to. */
export function ownerFunctionSql(): string {
  const cases = inheritedTables()
    .map(
      ({ table, column, parent }) =>
        `    WHEN ${literal(table)} THEN\n` +
        `      SELECT tenant_owner(${literal(parent)}, ${quote(column)}) INTO owner ` +
        `FROM ${quote(table)} WHERE id = row_id;`,
    )
    .join("\n");

  return `CREATE OR REPLACE FUNCTION tenant_owner(table_name text, row_id text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  owner text;
BEGIN
  IF row_id IS NULL THEN
    RETURN NULL;
  END IF;

  CASE table_name
${cases}
    ELSE
      EXECUTE format('SELECT "organizationId" FROM %I WHERE id = $1', table_name) INTO owner USING row_id;
  END CASE;

  RETURN owner;
END;
$$;`;
}

/**
 * The check itself.
 *
 * A row with its own organizationId is compared against it. A row without one
 * takes its hospital from whichever reference resolves first, and the rest
 * have to agree. A reference that resolves to nothing is left to the foreign
 * key, which has the better error for it.
 */
export function guardFunctionSql(): string {
  return `CREATE OR REPLACE FUNCTION tenant_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  row_data jsonb := to_jsonb(NEW);
  owner text := row_data ->> 'organizationId';
  other text;
  i int := 0;
BEGIN
  -- A row belongs to the organisation it was created in, for good.
  IF TG_OP = 'UPDATE' AND to_jsonb(OLD) ->> 'organizationId' IS DISTINCT FROM owner THEN
    RAISE EXCEPTION 'tenant_guard: %.organizationId cannot be changed', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- One without the column may not be moved by way of its parent either.
  IF TG_OP = 'UPDATE' AND owner IS NULL AND NOT (row_data ? 'organizationId') THEN
    WHILE owner IS NULL AND i < TG_NARGS LOOP
      owner := tenant_owner(TG_ARGV[i + 1], to_jsonb(OLD) ->> TG_ARGV[i]);
      i := i + 2;
    END LOOP;
    i := 0;
  END IF;

  WHILE i < TG_NARGS LOOP
    IF row_data ->> TG_ARGV[i] IS NOT NULL THEN
      other := tenant_owner(TG_ARGV[i + 1], row_data ->> TG_ARGV[i]);
      IF other IS NOT NULL THEN
        IF owner IS NULL THEN
          owner := other;
        ELSIF owner <> other THEN
          RAISE EXCEPTION 'tenant_guard: %.% refers to a row in another organisation', TG_TABLE_NAME, TG_ARGV[i]
            USING ERRCODE = 'integrity_constraint_violation';
        END IF;
      END IF;
    END IF;
    i := i + 2;
  END LOOP;

  RETURN NEW;
END;
$$;`;
}

/**
 * Only columns that decide ownership are watched on UPDATE, so ordinary
 * updates — a status, a quantity, a timestamp — never run the check.
 */
export function triggerSql({ table, references }: GuardedTable): string {
  const hasOwnColumn = !inheritedTables().some((t) => t.table === table);
  const watched = [
    ...(hasOwnColumn ? ["organizationId"] : []),
    ...references.map((r) => r.column),
  ];
  const args = references.flatMap((r) => [literal(r.column), literal(r.table)]);

  return (
    `DROP TRIGGER IF EXISTS ${quote(triggerName(table))} ON ${quote(table)};\n` +
    `CREATE TRIGGER ${quote(triggerName(table))}\n` +
    `  BEFORE INSERT OR UPDATE OF ${[...new Set(watched)].map(quote).join(", ")} ON ${quote(table)}\n` +
    `  FOR EACH ROW EXECUTE FUNCTION tenant_guard(${args.join(", ")});`
  );
}

/** The marker a migration carries, so the spec can tell what it already covers. */
export function triggerSignature({ table, references }: GuardedTable): string {
  return `tenant_guard ${table}: ${references.map((r) => `${r.column}->${r.table}`).join(", ")}`;
}

export function ownerSignature(): string {
  return `tenant_owner: ${inheritedTables()
    .map((t) => `${t.table}.${t.column}->${t.parent}`)
    .join(", ")}`;
}
