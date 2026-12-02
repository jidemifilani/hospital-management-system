import * as fs from "node:fs";
import * as path from "node:path";
import {
  guardedTables,
  guardFunctionSql,
  inheritedTables,
  ownerFunctionSql,
  ownerSignature,
  triggerSignature,
  triggerSql,
} from "./tenant-triggers";

const MIGRATIONS = path.resolve(__dirname, "../../../prisma/migrations");

/** Every migration, oldest first, as one script. */
const migrations = fs
  .readdirSync(MIGRATIONS)
  .sort()
  .map((dir) => path.join(MIGRATIONS, dir, "migration.sql"))
  .filter((file) => fs.existsSync(file))
  .map((file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"))
  .join("\n");

const FIX = "Run `npm run tenancy:sql` in apps/api and add what it prints to a migration.";

describe("the database refuses references between hospitals", () => {
  it("has something to guard", () => {
    expect(guardedTables().length).toBeGreaterThan(80);
  });

  it("has a trigger in a migration for every table that needs one", () => {
    const missing = guardedTables()
      .filter((t) => !migrations.includes(`-- ${triggerSignature(t)}\n${triggerSql(t)}`))
      .map((t) => t.table);

    expect({ missing, fix: FIX }).toEqual({ missing: [], fix: FIX });
  });

  it("knows how to find the hospital of every table without a column of its own", () => {
    expect(migrations).toContain(`-- ${ownerSignature()}\n${ownerFunctionSql()}`);
  });

  it("has the check itself, unaltered", () => {
    expect(migrations).toContain(guardFunctionSql());
  });

  it("uses the newest definition, not one a later migration replaced", () => {
    // CREATE OR REPLACE: whichever comes last wins.
    const last = migrations.lastIndexOf("CREATE OR REPLACE FUNCTION tenant_owner");
    expect(migrations.slice(last).startsWith(ownerFunctionSql())).toBe(true);
  });

  it("guards the references an attacker would reach for", () => {
    const guarded = new Map(
      guardedTables().map((t) => [t.table, t.references.map((r) => `${r.column}->${r.table}`)]),
    );

    expect(guarded.get("invoices")).toContain("patientId->patients");
    expect(guarded.get("prescriptions")).toContain("patientId->patients");
    expect(guarded.get("messages")).toContain("conversationId->conversations");
    expect(guarded.get("conversation_members")).toContain("staffId->staff");
    expect(guarded.get("journal_lines")).toContain("accountId->accounts");
    // Through a parent that itself has no column.
    expect(guarded.get("rfq_quote_lines")).toContain("rfqItemId->rfq_items");
  });

  it("guards tables that refer to nothing, because others refer to them", () => {
    const tables = guardedTables().map((t) => t.table);
    expect(tables).toEqual(expect.arrayContaining(["patients", "departments"]));
    expect(guardFunctionSql()).toContain("organizationId cannot be changed");
  });

  it("does not stop somebody working in two hospitals", () => {
    // A staff record points at a user, and a user belongs to no one hospital.
    const staff = guardedTables().find((t) => t.table === "staff");
    expect(staff?.references.map((r) => r.column)).toEqual(["departmentId"]);
  });

  it("resolves every inherited table to one that can be resolved in turn", () => {
    const inherited = new Map(inheritedTables().map((t) => [t.table, t.parent]));
    for (const start of inherited.keys()) {
      let table: string | undefined = start;
      const seen = new Set<string>();
      while (table && inherited.has(table)) {
        expect(seen.has(table)).toBe(false); // a loop would never end
        seen.add(table);
        table = inherited.get(table);
      }
    }
  });
});
