import { bootstrap, BootstrapRefused, generatePassword, readInput } from "./bootstrap";

const ENV = {
  BOOTSTRAP_HOSPITAL_NAME: "St. Mary's Hospital",
  BOOTSTRAP_ADMIN_EMAIL: "ada@example.test",
  BOOTSTRAP_ADMIN_FIRST_NAME: "Ada",
  BOOTSTRAP_ADMIN_LAST_NAME: "Obi",
} as NodeJS.ProcessEnv;

describe("what it is told", () => {
  it.each(Object.keys(ENV))("is refused without %s", (name) => {
    expect(() => readInput({ ...ENV, [name]: "  " })).toThrow(name);
  });

  it("refuses an address that is not one", () => {
    expect(() => readInput({ ...ENV, BOOTSTRAP_ADMIN_EMAIL: "ada" })).toThrow(BootstrapRefused);
  });

  it("refuses a short password rather than making a hospital with one", () => {
    expect(() => readInput({ ...ENV, BOOTSTRAP_ADMIN_PASSWORD: "admin123456" })).toThrow(/12/);
  });

  it("uses a password it is given, exactly, and does not offer to print it", () => {
    const { input, generated } = readInput({ ...ENV, BOOTSTRAP_ADMIN_PASSWORD: " twelve chars " });
    expect([input.password, generated]).toEqual([" twelve chars ", false]);
  });

  it("makes one up otherwise", () => {
    const { input, generated } = readInput(ENV);
    expect(generated).toBe(true);
    expect(input.password.length).toBeGreaterThanOrEqual(20);
  });

  it("never makes the same one up twice", () => {
    expect(new Set(Array.from({ length: 200 }, generatePassword)).size).toBe(200);
  });

  it("makes up nothing that can be misread", () => {
    expect(Array.from({ length: 50 }, generatePassword).join("")).not.toMatch(/[0O1lI]/);
  });
});

describe("running it", () => {
  const setup = (organizations = 0, users = 0) => {
    const tx = {
      organization: {
        count: jest.fn().mockResolvedValue(organizations),
        create: jest.fn().mockResolvedValue({ id: "org", name: "X", departments: [{ id: "dep" }] }),
      },
      user: {
        count: jest.fn().mockResolvedValue(users),
        create: jest.fn().mockResolvedValue({ id: "user" }),
      },
      staff: { create: jest.fn() },
    };
    const prisma = {
      $transaction: jest.fn((work) => work(tx)),
      account: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: "acc" }),
      },
    };
    return { tx, prisma, run: () => bootstrap(prisma as never, readInput(ENV).input) };
  };

  it("creates somebody who can actually sign in", async () => {
    const { tx, run } = setup();
    await run();

    const user = tx.user.create.mock.calls[0][0].data;
    expect(user).toMatchObject({
      status: "ACTIVE",
      role: "SUPER_ADMIN",
      // A session is checked against the membership. An account without one
      // exists and cannot sign in.
      memberships: { create: { organizationId: "org", role: "SUPER_ADMIN" } },
    });
    expect(user.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    expect(tx.staff.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: "user", departmentId: "dep", organizationId: "org" }),
    });
  });

  it("gives the hospital a chart of accounts", async () => {
    const { prisma, run } = setup();
    await run();
    expect(prisma.account.create.mock.calls.length).toBeGreaterThan(30);
  });

  it.each([
    ["a hospital", 1, 0],
    ["a user", 0, 1],
  ])("refuses a database that already has %s, and changes nothing", async (_label, orgs, users) => {
    const { tx, prisma, run } = setup(orgs, users);
    await expect(run()).rejects.toThrow(BootstrapRefused);

    expect(tx.organization.create).not.toHaveBeenCalled();
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(prisma.account.create).not.toHaveBeenCalled();
  });

  it("runs serializably, so two at once cannot both find it empty", async () => {
    const { prisma, run } = setup();
    await run();
    expect((prisma.$transaction.mock.calls[0] as unknown[])[1]).toEqual({
      isolationLevel: "Serializable",
    });
  });
});
