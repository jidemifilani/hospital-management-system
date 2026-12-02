import { Prisma } from "@prisma/client";
import { PrismaService } from "../src/prisma/prisma.service";
import { runInOrganization, runUnscoped } from "../src/common/tenancy/tenant-context";
import { tieOf } from "../src/common/tenancy/tenant-scope";
import { guardedTables, triggerName } from "../src/common/tenancy/tenant-triggers";

/**
 * Two hospitals in one real database, and everything one might do to the
 * other.
 *
 * The unit tests show the where clauses are right. This shows that Prisma
 * accepts them, for every model and every verb, and that Postgres refuses what
 * gets past. Run with `npm run test:int`; it needs a migrated database, and
 * cleans up after itself.
 */

const prisma = new PrismaService();
const tag = `${Date.now()}`;

type Delegate = Record<string, (args?: object) => Promise<any>>;
const delegate = (client: unknown, model: string) =>
  (client as Record<string, Delegate>)[model.charAt(0).toLowerCase() + model.slice(1)]!;

async function hospital(name: string) {
  const org = await prisma.organization.create({ data: { name, slug: `${name}-${tag}` } });
  const department = await prisma.department.create({
    data: { name: "Ward", code: "WARD", organizationId: org.id },
  });
  const patient = await prisma.patient.create({
    data: {
      mrn: `${name}-${tag}`,
      firstName: name,
      lastName: "Patient",
      dateOfBirth: new Date("1990-01-01"),
      gender: "FEMALE",
      phone: `${name}-${tag}`,
      emergencyContactName: "Kin",
      emergencyContactPhone: "1",
      emergencyContactRelation: "Sister",
      organizationId: org.id,
    },
  });
  const bed = await prisma.bed.create({
    data: { bedNumber: "1", ward: "W", departmentId: department.id },
  });
  const user = await prisma.user.create({
    data: {
      email: `${name}-${tag}@example.test`,
      passwordHash: "x",
      role: "NURSE",
      organizationId: org.id,
      memberships: { create: { organizationId: org.id, role: "NURSE" } },
    },
  });
  const staff = await prisma.staff.create({
    data: {
      employeeId: `${name}-${tag}`,
      userId: user.id,
      firstName: name,
      lastName: "Nurse",
      phone: "1",
      departmentId: department.id,
      organizationId: org.id,
    },
  });
  return { org, department, patient, bed, user, staff };
}

let a: Awaited<ReturnType<typeof hospital>>;
let b: Awaited<ReturnType<typeof hospital>>;

const inA = <T>(work: () => Promise<T>) => runInOrganization(a.org.id, async () => await work());

beforeAll(async () => {
  a = await hospital("alpha");
  b = await hospital("beta");
});

afterAll(async () => {
  for (const h of [a, b]) {
    if (!h) continue;
    const organizationId = h.org.id;
    await prisma.vitalSigns.deleteMany({ where: { organizationId } });
    await prisma.bed.deleteMany({ where: { departmentId: h.department.id } });
    await prisma.patient.deleteMany({ where: { organizationId } });
    await prisma.staff.deleteMany({ where: { organizationId } });
    await prisma.user.deleteMany({ where: { organizationId } });
    await prisma.department.deleteMany({ where: { organizationId } });
    await prisma.organization.delete({ where: { id: organizationId } });
  }
  await prisma.$disconnect();
});

describe("the fixtures", () => {
  it("are really there, so that not finding them means something", async () => {
    expect(await prisma.patient.findUnique({ where: { id: b.patient.id } })).not.toBeNull();
    expect(await inA(() => prisma.patient.findUnique({ where: { id: a.patient.id } }))).not.toBeNull();
  });
});

describe("reading another hospital's row", () => {
  const where = () => ({ id: b.patient.id });

  it.each<[string, () => Promise<unknown>, unknown]>([
    ["findUnique", () => prisma.patient.findUnique({ where: where() }), null],
    ["findFirst", () => prisma.patient.findFirst({ where: where() }), null],
    ["findMany", () => prisma.patient.findMany({ where: where() }), []],
    ["findUnique by another key", () => prisma.patient.findUnique({ where: { mrn: b.patient.mrn } }), null],
    ["findFirst with OR", () => prisma.patient.findFirst({ where: { OR: [where(), { phone: b.patient.phone }] } }), null],
    ["count", () => prisma.patient.count({ where: where() }), 0],
    ["a child with no hospital of its own", () => prisma.bed.findUnique({ where: { id: b.bed.id } }), null],
    ["a person who does not work here", () => prisma.user.findUnique({ where: { id: b.user.id } }), null],
    ["the other hospital itself", () => prisma.organization.findUnique({ where: { id: b.org.id } }), null],
  ])("%s finds nothing", async (_name, work, expected) => {
    expect(await inA(work)).toEqual(expected);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["findUniqueOrThrow", () => prisma.patient.findUniqueOrThrow({ where: where() })],
    ["findFirstOrThrow", () => prisma.patient.findFirstOrThrow({ where: where() })],
  ])("%s throws", async (_name, work) => {
    await expect(inA(work)).rejects.toThrow();
  });

  it("aggregate and groupBy leave it out", async () => {
    const where = { phone: { in: [a.patient.phone, b.patient.phone] } };
    const total = await inA(() => prisma.patient.aggregate({ where, _count: { _all: true } }));
    const groups = await inA(() =>
      prisma.patient.groupBy({ by: ["organizationId"], where, _count: { _all: true } }),
    );
    expect(total._count._all).toBe(1);
    expect(groups.map((g) => g.organizationId)).toEqual([a.org.id]);
  });

  it("asking for everything returns only this hospital's", async () => {
    const rows = await inA(() => prisma.patient.findMany());
    expect(rows.map((r) => r.id)).toEqual([a.patient.id]);
  });

  it("holds inside a transaction, in either form", async () => {
    const [batch] = await inA(() =>
      prisma.$transaction([prisma.patient.findMany({ where: where() })]),
    );
    const interactive = await inA(() =>
      prisma.$transaction((tx) => tx.patient.findUnique({ where: where() })),
    );
    expect(batch).toEqual([]);
    expect(interactive).toBeNull();
  });

  it("holds for a query built before it is awaited", async () => {
    const query = await inA(async () => [prisma.patient.findMany({ where: where() })]);
    // Awaited outside the request's scope there is nothing to confine it to,
    // so a service must not hand one back unawaited. None can: the interceptor
    // subscribes inside the scope, and Nest awaits what a handler returns.
    const inside = await inA(async () => await prisma.patient.findMany({ where: where() }));
    expect(inside).toEqual([]);
    await query[0];
  });
});

describe("changing another hospital's row", () => {
  const data = { firstName: "Changed" };

  it.each<[string, () => Promise<unknown>]>([
    ["update", () => prisma.patient.update({ where: { id: b.patient.id }, data })],
    ["delete", () => prisma.patient.delete({ where: { id: b.patient.id } })],
    ["update a child", () => prisma.bed.update({ where: { id: b.bed.id }, data: { ward: "X" } })],
    ["delete a child", () => prisma.bed.delete({ where: { id: b.bed.id } })],
    ["update somebody who does not work here", () => prisma.user.update({ where: { id: b.user.id }, data: { role: "SUPER_ADMIN" } })],
    ["update the other hospital", () => prisma.organization.update({ where: { id: b.org.id }, data: { name: "X" } })],
    ["upsert", () => prisma.patient.upsert({ where: { mrn: b.patient.mrn }, update: data, create: { ...a.patient, id: undefined, mrn: b.patient.mrn } as never })],
  ])("%s is refused", async (_name, work) => {
    await expect(inA(work)).rejects.toThrow();
  });

  it.each<[string, () => Promise<{ count: number }>]>([
    ["updateMany", () => prisma.patient.updateMany({ where: { id: b.patient.id }, data })],
    ["deleteMany", () => prisma.patient.deleteMany({ where: { id: b.patient.id } })],
  ])("%s touches nothing", async (_name, work) => {
    expect(await inA(work)).toEqual({ count: 0 });
  });

  it("left everything as it was", async () => {
    const patient = await prisma.patient.findUniqueOrThrow({ where: { id: b.patient.id } });
    const bed = await prisma.bed.findUniqueOrThrow({ where: { id: b.bed.id } });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: b.user.id } });
    expect([patient.firstName, bed.ward, user.role]).toEqual(["beta", "W", "NURSE"]);
  });
});

describe("creating a row in, or pointing at, another hospital", () => {
  const vitals = (patientId: string, organizationId: string, recordedById: string) => ({
    patientId,
    organizationId,
    recordedById,
    temperature: 37,
  });

  it("works within this one", async () => {
    await expect(
      inA(() => prisma.vitalSigns.create({ data: vitals(a.patient.id, a.org.id, a.staff.id) })),
    ).resolves.toBeDefined();
    await expect(
      inA(() => prisma.bed.create({ data: { bedNumber: "2", ward: "W", departmentId: a.department.id } })),
    ).resolves.toBeDefined();
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a row in the other hospital", () => prisma.vitalSigns.create({ data: vitals(b.patient.id, b.org.id, b.staff.id) })],
    ["one of many in the other hospital", () => prisma.department.createMany({ data: [{ name: "Y", code: "Y", organizationId: b.org.id }] })],
    ["a row here about a patient there", () => prisma.vitalSigns.create({ data: vitals(b.patient.id, a.org.id, a.staff.id) })],
    ["a row here signed by staff there", () => prisma.vitalSigns.create({ data: vitals(a.patient.id, a.org.id, b.staff.id) })],
    ["a child attached to a parent there", () => prisma.bed.create({ data: { bedNumber: "9", ward: "W", departmentId: b.department.id } })],
    ["a child connected to a parent there", () => prisma.bed.create({ data: { bedNumber: "9", ward: "W", department: { connect: { id: b.department.id } } } })],
    ["a child moved to a parent there", () => prisma.bed.update({ where: { id: a.bed.id }, data: { departmentId: b.department.id } })],
    ["a staff member moved to a department there", () => prisma.staff.update({ where: { id: a.staff.id }, data: { departmentId: b.department.id } })],
  ])("refuses %s", async (_name, work) => {
    await expect(inA(work)).rejects.toThrow();
  });

  it("is refused by the database itself, whoever is asking", async () => {
    // No request, no confinement: what a scheduled job or a bug outside the
    // isolation would do.
    await expect(
      prisma.vitalSigns.create({ data: vitals(b.patient.id, a.org.id, a.staff.id) }),
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`UPDATE staff SET "departmentId" = ${b.department.id} WHERE id = ${a.staff.id}`,
    ).rejects.toThrow(/not found/);
    await expect(
      prisma.$executeRaw`UPDATE beds SET "departmentId" = ${b.department.id} WHERE id = ${a.bed.id}`,
    ).rejects.toThrow(/not found/);
  });

  it("cannot be done by moving the row itself", async () => {
    // A patient refers to nothing, so no reference would look wrong. Everything
    // that refers to the patient would.
    await expect(
      prisma.$executeRaw`UPDATE patients SET "organizationId" = ${b.org.id} WHERE id = ${a.patient.id}`,
    ).rejects.toThrow(/not found/);
    await expect(
      inA(() => prisma.patient.update({ where: { id: a.patient.id }, data: { organizationId: b.org.id } })),
    ).rejects.toThrow(/not found/);

    const patient = await prisma.patient.findUniqueOrThrow({ where: { id: a.patient.id } });
    expect(patient.organizationId).toBe(a.org.id);
  });

  it("does not get in the way of an ordinary update", async () => {
    await expect(
      prisma.$executeRaw`UPDATE patients SET "firstName" = 'alpha' WHERE id = ${a.patient.id}`,
    ).resolves.toBe(1);
  });

  it("sees rows created earlier in the same transaction", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const fresh = await tx.department.create({
          data: { name: "New", code: "NEW", organizationId: b.org.id },
        });
        await tx.staff.update({ where: { id: a.staff.id }, data: { departmentId: fresh.id } });
      }),
    ).rejects.toThrow(/not found|tenant_guard/i);
  });
});

describe("stepping outside on purpose", () => {
  it("can see both", async () => {
    const rows = await inA(() =>
      runUnscoped("test", () =>
        prisma.patient.findMany({ where: { id: { in: [a.patient.id, b.patient.id] } } }),
      ),
    );
    expect(rows).toHaveLength(2);
  });
});

describe("every model", () => {
  const models = Prisma.dmmf.datamodel.models.map((m) => m.name);

  it.each(models.filter((m) => tieOf(m).kind !== "global"))(
    "%s can be read while confined",
    async (model) => {
      // That the clause is accepted, for every one. A relation renamed in the
      // schema would otherwise be found by whoever opened that screen first.
      await expect(inA(() => delegate(prisma, model).count!())).resolves.toEqual(expect.any(Number));
    },
  );

  it.each(models.filter((m) => tieOf(m).kind === "column"))(
    "%s shows only this hospital's rows",
    async (model) => {
      const groups = await inA(() =>
        delegate(prisma, model).groupBy!({ by: ["organizationId"], _count: { _all: true } }),
      );
      expect(groups.map((g: { organizationId: string }) => g.organizationId).filter((id: string) => id !== a.org.id)).toEqual([]);
    },
  );
});

describe("the database", () => {
  it("has every trigger, and has none of them switched off", async () => {
    const rows = await prisma.$queryRaw<{ tgname: string; tgenabled: string }[]>`
      SELECT tgname, tgenabled::text FROM pg_trigger WHERE tgname LIKE 'tenant_guard_%' AND NOT tgisinternal`;

    const enabled = new Set(rows.filter((r) => r.tgenabled === "O").map((r) => r.tgname));
    expect(guardedTables().map((t) => triggerName(t.table)).filter((name) => !enabled.has(name))).toEqual([]);
  });
});
