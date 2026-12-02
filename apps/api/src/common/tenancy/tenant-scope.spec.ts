import * as fs from "node:fs";
import * as path from "node:path";
import { Prisma } from "@prisma/client";
import { of, lastValueFrom, defer } from "rxjs";
import { currentOrganizationId, runInOrganization, runUnscoped } from "./tenant-context";
import {
  assertCreatedHere,
  confine,
  CrossOrganizationError,
  NOT_TENANT_DATA,
  parentReferences,
  scopeFor,
  tieOf,
} from "./tenant-scope";
import { TenantInterceptor } from "./tenant.interceptor";

const models = Prisma.dmmf.datamodel.models.map((m) => m.name);
const API_SRC = path.resolve(__dirname, "../..");

describe("every model is tied to a hospital, or says why not", () => {
  it("was read from the schema, and found something to check", () => {
    expect(models.length).toBeGreaterThan(100);
  });

  it("leaves none unclassified", () => {
    // An unclassified model throws on first use inside a request, which is the
    // safe failure. This is where you find out before that.
    expect(models.filter((m) => tieOf(m).kind === "unknown")).toEqual([]);
  });

  it("exempts exactly the models that were decided on", () => {
    // Adding to this list removes a table from the isolation. It should take
    // editing two files and reading this line.
    expect(models.filter((m) => tieOf(m).kind === "global").sort()).toEqual([
      "Currency",
      "GroupMember",
      "IntercompanyTransaction",
      "OrganizationGroup",
      "RefreshToken",
      "ScheduledJobRun",
    ]);
    expect(Object.keys(NOT_TENANT_DATA).filter((m) => !models.includes(m))).toEqual([]);
  });

  it("confines the records that matter most by their own column", () => {
    for (const model of ["Patient", "ClinicalNote", "Invoice", "Message", "JournalLine", "Document"]) {
      expect(scopeFor(model, "org-a")).toEqual({ organizationId: "org-a" });
    }
  });

  it("confines a row with no column of its own through its parent", () => {
    expect(scopeFor("LabResult", "org-a")).toEqual({ labOrder: { organizationId: "org-a" } });
    expect(scopeFor("Bed", "org-a")).toEqual({ department: { organizationId: "org-a" } });
  });

  it("finds people by where they work, not by where their account was made", () => {
    expect(scopeFor("User", "org-a")).toEqual({
      memberships: { some: { organizationId: "org-a" } },
    });
  });

  it("shows a hospital only itself", () => {
    expect(scopeFor("Organization", "org-a")).toEqual({ id: "org-a" });
  });
});

describe("confining a query", () => {
  it.each([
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
  ])("adds the hospital to %s", (action) => {
    expect(confine("Patient", action, { where: { id: "p1" } }, "org-a").where).toEqual({
      id: "p1",
      AND: [{ organizationId: "org-a" }],
    });
  });

  it("confines a query that asked for everything", () => {
    expect(confine("Patient", "findMany", {}, "org-a").where).toEqual({
      AND: [{ organizationId: "org-a" }],
    });
  });

  it("keeps the conditions a query already had", () => {
    const { where } = confine(
      "Patient",
      "findMany",
      { where: { AND: { phone: "1" }, OR: [{ id: "a" }] } },
      "org-a",
    );
    expect(where).toEqual({
      OR: [{ id: "a" }],
      AND: [{ phone: "1" }, { organizationId: "org-a" }],
    });
  });

  it("finds nothing for a query that names another hospital", () => {
    // Both conditions stay, so they contradict each other. Replacing the
    // service's own would instead answer it with the wrong hospital's rows.
    expect(
      confine("Patient", "findMany", { where: { organizationId: "org-b" } }, "org-a").where,
    ).toEqual({ organizationId: "org-b", AND: [{ organizationId: "org-a" }] });
  });

  it("does not change the arguments it was given", () => {
    const args = { where: { id: "p1" } };
    confine("Patient", "findFirst", args, "org-a");
    expect(args).toEqual({ where: { id: "p1" } });
  });

  it("leaves the exempt models alone", () => {
    expect(confine("RefreshToken", "findMany", { where: { id: "t" } }, "org-a").where).toEqual({
      id: "t",
    });
  });
});

describe("creating a row", () => {
  it("is allowed in this hospital", () => {
    expect(() =>
      assertCreatedHere("Patient", "create", { data: { organizationId: "org-a" } }, "org-a"),
    ).not.toThrow();
  });

  it.each([
    ["a column", { organizationId: "org-b" }],
    ["a connect", { organization: { connect: { id: "org-b" } } }],
  ])("is refused in another, named by %s", (_label, data) => {
    expect(() => assertCreatedHere("Patient", "create", { data }, "org-a")).toThrow(
      CrossOrganizationError,
    );
  });

  it("is refused if any one of many belongs to another", () => {
    const data = [{ organizationId: "org-a" }, { organizationId: "org-b" }];
    expect(() => assertCreatedHere("Patient", "createMany", { data }, "org-a")).toThrow(
      CrossOrganizationError,
    );
  });

  it("is refused through an upsert", () => {
    expect(() =>
      assertCreatedHere("Patient", "upsert", { create: { organizationId: "org-b" } }, "org-a"),
    ).toThrow(CrossOrganizationError);
  });

  it.each(["update", "updateMany"])("is refused as a way of moving one: %s", (action) => {
    expect(() =>
      assertCreatedHere("Patient", action, { data: { organizationId: "org-b" } }, "org-a"),
    ).toThrow(CrossOrganizationError);
    expect(() =>
      assertCreatedHere("Patient", action, { data: { firstName: "x" } }, "org-a"),
    ).not.toThrow();
  });

  it("answers as though the thing did not exist", () => {
    // A 403 would confirm that it does.
    expect(new CrossOrganizationError("Patient").getStatus()).toBe(404);
  });
});

describe("attaching a row to a parent", () => {
  const ids = (model: string, action: string, args: object) =>
    parentReferences(model, action, args as Record<string, unknown>, "org-a").map(
      (r) => `${r.model}:${r.id}`,
    );

  it("looks the parent up when the id came with the row", () => {
    expect(ids("Bed", "create", { data: { departmentId: "d1" } })).toEqual(["Department:d1"]);
    expect(ids("Bed", "create", { data: { department: { connect: { id: "d1" } } } })).toEqual([
      "Department:d1",
    ]);
  });

  it("looks it up when an update moves the row", () => {
    expect(ids("Bed", "update", { data: { departmentId: "d2" } })).toEqual(["Department:d2"]);
  });

  it("looks both halves of an upsert up", () => {
    expect(
      ids("Bed", "upsert", { create: { departmentId: "d1" }, update: { departmentId: "d2" } }),
    ).toEqual(["Department:d1", "Department:d2"]);
  });

  it("has nothing to ask about an update that leaves the parent alone", () => {
    expect(ids("Bed", "update", { data: { isOccupied: true } })).toEqual([]);
  });

  it("has nothing to ask about a row that carries its own hospital", () => {
    expect(ids("Patient", "create", { data: { organizationId: "org-a" } })).toEqual([]);
  });
});

describe("the request's hospital", () => {
  const contextFor = (user: unknown, type = "http") =>
    ({
      getType: () => type,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as never;

  const runAs = (user: unknown, type?: string) =>
    lastValueFrom(
      new TenantInterceptor().intercept(contextFor(user, type), {
        // Deferred, as Nest's own handler is: what matters is the scope when
        // the work runs, not when the observable was built.
        handle: () => defer(async () => currentOrganizationId()),
      }),
    );

  it("is in force while the handler runs", async () => {
    expect(await runAs({ organizationId: "org-a" })).toBe("org-a");
  });

  it("is in force for a patient too", async () => {
    expect(await runAs({ role: "PATIENT", organizationId: "org-a" })).toBe("org-a");
  });

  it("is absent when nobody is signed in", async () => {
    expect(await runAs(undefined)).toBeNull();
    expect(await runAs({ organizationId: "" })).toBeNull();
  });

  it("does not leak from one request into the next", async () => {
    const [a, b] = await Promise.all([
      runAs({ organizationId: "org-a" }),
      runAs({ organizationId: "org-b" }),
    ]);
    expect([a, b]).toEqual(["org-a", "org-b"]);
    expect(currentOrganizationId()).toBeNull();
  });

  it("is still in force after the handler has waited for something", async () => {
    const seen = await lastValueFrom(
      new TenantInterceptor().intercept(contextFor({ organizationId: "org-a" }), {
        handle: () =>
          defer(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return currentOrganizationId();
          }),
      }),
    );
    expect(seen).toBe("org-a");
  });

  it("is untouched by things that are not requests", async () => {
    const interceptor = new TenantInterceptor();
    expect(await lastValueFrom(interceptor.intercept(contextFor({}, "ws"), { handle: () => of(1) }))).toBe(1);
  });
});

describe("the branch a tab is showing", () => {
  const request = (headers: object) =>
    ({
      getType: () => "http",
      switchToHttp: () => ({
        getRequest: () => ({ user: { organizationId: "org-a" }, headers }),
      }),
    }) as never;
  const handler = { handle: () => of("done") };
  const intercept = (headers: object) =>
    lastValueFrom(new TenantInterceptor().intercept(request(headers), handler));

  it("goes through when it is the branch the session is in", async () => {
    expect(await intercept({ "x-branch": "org-a" })).toBe("done");
  });

  it("goes through when nothing is claimed", async () => {
    expect(await intercept({})).toBe("done");
  });

  it("is refused when the session has moved to another branch since", () => {
    // A patient form left open in one tab, the branch switched in another: the
    // save would have registered them at the wrong hospital.
    expect(() =>
      new TenantInterceptor().intercept(request({ "x-branch": "org-b" }), handler),
    ).toThrow(/another tab/);
  });
});

describe("stepping outside it", () => {
  it("lifts the confinement only for the work inside", async () => {
    await runInOrganization("org-a", async () => {
      expect(currentOrganizationId()).toBe("org-a");
      await runUnscoped("test", async () => expect(currentOrganizationId()).toBeNull());
      expect(currentOrganizationId()).toBe("org-a");
    });
  });

  it("still lifts it for a query that does nothing until awaited", async () => {
    // A Prisma promise is lazy. Returned rather than awaited inside, it would
    // run after the scope had closed and come back confined.
    const lazy = { then: (resolve: (v: unknown) => void) => resolve(currentOrganizationId()) };
    // Awaited inside the hospital's scope, which is where a service would be.
    // Awaited outside every scope the answer is null whatever happened.
    const seen = await runInOrganization(
      "org-a",
      async () => await runUnscoped("test", () => lazy as unknown as Promise<unknown>),
    );
    expect(seen).toBeNull();
  });

  it("is done only by the files that were decided on", () => {
    const callers: string[] = [];
    (function walk(dir: string) {
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (fs.statSync(full).isDirectory()) walk(full);
        else if (/\.ts$/.test(entry) && !/\.spec\.ts$/.test(entry)) {
          if (/\brunUnscoped[<(]/.test(fs.readFileSync(full, "utf8"))) {
            callers.push(path.relative(API_SRC, full).replace(/\\/g, "/"));
          }
        }
      }
    })(API_SRC);

    // The one door out of the isolation. Each of these does its own checking
    // of what it returns; a new one should be argued for.
    expect(callers.sort()).toEqual([
      "auth/auth.service.ts",
      "auth/staff-session.service.ts",
      "common/tenancy/tenant-context.ts",
      "group/consolidation.service.ts",
      "group/group-access.ts",
      "group/group.service.ts",
      "group/intercompany.service.ts",
      "prisma/prisma.service.ts",
      "users/users.service.ts",
    ]);
  });
});

describe("nothing goes round it", () => {
  it("uses raw SQL only where the hospital is bound by hand or does not matter", () => {
    const raw: string[] = [];
    (function walk(dir: string) {
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (fs.statSync(full).isDirectory()) walk(full);
        else if (/\.ts$/.test(entry) && !/\.spec\.ts$/.test(entry)) {
          if (/\$(query|execute)Raw/.test(fs.readFileSync(full, "utf8"))) {
            raw.push(path.relative(API_SRC, full).replace(/\\/g, "/"));
          }
        }
      }
    })(API_SRC);

    // Confinement is applied to Prisma's model calls and cannot see inside SQL.
    expect(raw.sort()).toEqual([
      "audit/audit-partitions.service.ts", // table maintenance, reads no rows
      "health/health.controller.ts", // SELECT 1
      "prisma/prisma.service.ts", // cleanDatabase, refused in production
      "report-builder/report-builder.service.ts", // org is the first bound parameter
    ]);
  });
});
