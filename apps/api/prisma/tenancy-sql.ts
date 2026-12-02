import * as fs from "node:fs";
import * as path from "node:path";
import {
  guardedTables,
  guardFunctionSql,
  ownerFunctionSql,
  ownerSignature,
  triggerSignature,
  triggerSql,
} from "../src/common/tenancy/tenant-triggers";

/**
 * Prints the SQL that keeps rows pointing inside their own hospital, for
 * whatever the migrations do not already cover.
 *
 *   npm run tenancy:sql            # what is missing
 *   npm run tenancy:sql -- --all   # everything
 *
 * Paste the output into the migration that adds the table. The spec beside
 * tenant-triggers.ts fails until it is there.
 */

const all = process.argv.includes("--all");

const migrations = path.join(__dirname, "migrations");
const existing = fs
  .readdirSync(migrations)
  .sort()
  .map((dir) => path.join(migrations, dir, "migration.sql"))
  .filter((file) => fs.existsSync(file))
  .map((file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"))
  .join("\n");

const covered = (signature: string) => !all && existing.includes(`-- ${signature}\n`);

const out: string[] = [];

// The owner function names every table without a column of its own, so it is
// replaced whole whenever that set changes.
if (!covered(ownerSignature())) {
  out.push(`-- ${ownerSignature()}\n${ownerFunctionSql()}`);
}
if (!covered("tenant_guard function v1")) {
  out.push(`-- tenant_guard function v1\n${guardFunctionSql()}`);
}
for (const table of guardedTables()) {
  const signature = triggerSignature(table);
  if (!covered(signature)) out.push(`-- ${signature}\n${triggerSql(table)}`);
}

console.log(out.length ? out.join("\n\n") + "\n" : "-- Nothing missing: every table is covered.");
