import { NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";

/**
 * Works out, for every model, how a row is tied to a hospital.
 *
 * Read from the generated schema rather than kept as a list, so a model added
 * next year is confined from its first migration. A list somebody has to
 * remember to extend is exactly the kind of thing that gets forgotten once and
 * is never noticed, because a missing filter looks like a working screen.
 */

/**
 * Models that belong to no single hospital, with the reason.
 *
 * Anything here is NOT confined. Every service that touches one has to do its
 * own checking, which is why the list is short and each entry says why.
 */
export const NOT_TENANT_DATA: Readonly<Record<string, string>> = {
  OrganizationGroup: "spans hospitals by definition; GroupAccessGuard decides who may read it",
  GroupMember: "says who may act at group level; GroupAccessGuard reads it",
  IntercompanyTransaction: "belongs to two hospitals at once; the group services check both",
  RefreshToken: "belongs to a person's session, not to a hospital",
  ScheduledJobRun: "the claim that stops a scheduled job running twice",
  Currency: "the ISO list, shared by everyone",
};

/** Models whose tie to a hospital is not an organizationId column. */
const CUSTOM_SCOPE: Readonly<Record<string, (organizationId: string) => object>> = {
  Organization: (organizationId) => ({ id: organizationId }),
  // A person can work in several hospitals. users.organizationId is only where
  // the account was created, so filtering on it would hide a visiting doctor
  // from the hospital they are standing in.
  User: (organizationId) => ({ memberships: { some: { organizationId } } }),
};

type Field = (typeof Prisma.dmmf.datamodel.models)[number]["fields"][number];

const models = new Map(Prisma.dmmf.datamodel.models.map((m) => [m.name, m]));

const hasOrganizationId = (model: string) =>
  models.get(model)?.fields.some((f) => f.name === "organizationId" && f.kind === "scalar") ??
  false;

/** Relations this model holds the foreign key for. */
const ownedRelations = (model: string): Field[] =>
  (models.get(model)?.fields ?? []).filter(
    (f) => f.kind === "object" && (f.relationFromFields?.length ?? 0) === 1,
  );

export type Tie =
  | { kind: "column" }
  | { kind: "custom" }
  | { kind: "global" }
  /** No column of its own: belongs to whichever hospital its parent does. */
  | { kind: "parent"; relation: string; foreignKey: string; parent: string }
  /** Nothing ties it to a hospital and nobody has said that is intended. */
  | { kind: "unknown" };

const ties = new Map<string, Tie>();

export function tieOf(model: string): Tie {
  const known = ties.get(model);
  if (known) return known;

  let tie: Tie = { kind: "unknown" };
  if (model in NOT_TENANT_DATA) tie = { kind: "global" };
  else if (model in CUSTOM_SCOPE) tie = { kind: "custom" };
  else if (hasOrganizationId(model)) tie = { kind: "column" };
  else {
    // Only a required parent can decide: an optional one leaves rows that
    // belong to nobody. A parent with its own column is preferred over one
    // that has to ask its own parent.
    const parents = ownedRelations(model).filter(
      (f) => f.isRequired && f.type !== model && !(f.type in NOT_TENANT_DATA),
    );
    const parent = parents.find((f) => hasOrganizationId(f.type)) ?? parents[0];
    if (parent && tieOf(parent.type).kind !== "unknown") {
      tie = {
        kind: "parent",
        relation: parent.name,
        foreignKey: parent.relationFromFields![0]!,
        parent: parent.type,
      };
    }
  }

  ties.set(model, tie);
  return tie;
}

/** The where clause that confines `model` to one hospital, or null if none applies. */
export function scopeFor(model: string, organizationId: string): object | null {
  const tie = tieOf(model);
  switch (tie.kind) {
    case "column":
      return { organizationId };
    case "custom":
      return CUSTOM_SCOPE[model]!(organizationId);
    case "parent":
      return { [tie.relation]: scopeFor(tie.parent, organizationId) };
    case "global":
      return null;
    case "unknown":
      // Failing closed. An unclassified model is a mistake, and the safe
      // reading of a mistake here is that nobody may see the rows.
      throw new Error(
        `${model} is not tied to an organisation. Give it an organizationId or a required ` +
          `parent that has one, or add it to NOT_TENANT_DATA with the reason.`,
      );
  }
}

/* ───────────────────────── applying it ───────────────────────── */

const FILTERED = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "update",
  "updateMany",
  "delete",
  "deleteMany",
  "upsert",
]);

const CREATES = new Set(["create", "createMany", "createManyAndReturn", "upsert"]);

type Args = Record<string, unknown>;

/**
 * Adds the confinement to a query's where clause.
 *
 * Through AND rather than by setting organizationId, so a service that asked
 * for a different organisation finds nothing instead of having its own filter
 * quietly replaced by ours — one is a visible bug, the other a wrong answer.
 */
export function confine(model: string, action: string, args: Args, organizationId: string): Args {
  if (!FILTERED.has(action)) return args;

  const scope = scopeFor(model, organizationId);
  if (!scope) return args;

  const where = (args.where ?? {}) as Args;
  const existing = where.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND];
  return { ...args, where: { ...where, AND: [...existing, scope] } };
}

/** Rows a query is about to write, whichever verb it uses. */
function rowsIn(action: string, args: Args): Args[] {
  const data = action === "upsert" ? args.create : args.data;
  if (data === null || typeof data !== "object") return [];
  return Array.isArray(data) ? (data as Args[]) : [data as Args];
}

/** The id a row gives for one of its relations, as a scalar or a connect. */
function referencedId(row: Args, foreignKey: string, relation: string): string | null {
  const scalar = row[foreignKey];
  if (typeof scalar === "string") return scalar;
  const nested = row[relation] as { connect?: { id?: unknown } } | undefined;
  return typeof nested?.connect?.id === "string" ? nested.connect.id : null;
}

const UPDATES = new Set(["update", "updateMany", "upsert"]);

/** Refuses to create a row in, or move one to, a hospital other than this one. */
export function assertCreatedHere(
  model: string,
  action: string,
  args: Args,
  organizationId: string,
): void {
  if (tieOf(model).kind !== "column") return;

  const rows = [
    ...(CREATES.has(action) ? rowsIn(action, args) : []),
    ...(UPDATES.has(action)
      ? rowsIn("update", { data: action === "upsert" ? args.update : args.data })
      : []),
  ];

  for (const row of rows) {
    const target = referencedId(row, "organizationId", "organization");
    if (target !== null && target !== organizationId) throw new CrossOrganizationError(model);
  }
}

export type ParentReference = { model: string; id: string; scope: object };

/**
 * Parents a child row is about to be attached to.
 *
 * A child table has no organizationId to compare, so the only thing that says
 * which hospital it lands in is the parent id it was given — and that id very
 * often came from the request. The caller looks each one up.
 */
export function parentReferences(
  model: string,
  action: string,
  args: Args,
  organizationId: string,
): ParentReference[] {
  const tie = tieOf(model);
  if (tie.kind !== "parent") return [];
  if (!CREATES.has(action) && action !== "update" && action !== "updateMany") return [];

  const rows = [
    ...rowsIn(action, args),
    // An upsert's update half can re-parent a row just as an update can.
    ...(action === "upsert" ? rowsIn("update", { data: args.update }) : []),
  ];

  const found = new Map<string, ParentReference>();
  for (const row of rows) {
    const id = referencedId(row, tie.foreignKey, tie.relation);
    if (id) {
      found.set(id, { model: tie.parent, id, scope: scopeFor(tie.parent, organizationId)! });
    }
  }
  return [...found.values()];
}

/**
 * Answered as "not found" rather than "forbidden".
 *
 * A 403 would confirm that the id exists, and which ids exist in another
 * hospital is itself something this caller is not entitled to learn.
 */
export class CrossOrganizationError extends NotFoundException {
  constructor(model: string) {
    super(`${model} not found`);
  }
}
