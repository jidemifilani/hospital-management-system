import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { AuthService } from "./auth.service";
import { StaffSessionService } from "./staff-session.service";
import { LoginThrottlerGuard } from "../common/guards/login-throttler.guard";

const USER = {
  id: "u1",
  email: "ada@example.test",
  organizationId: "home",
  status: "ACTIVE",
  deletedAt: null as Date | null,
};

const membership = (organizationId: string, role = "DOCTOR") => ({
  organizationId,
  role,
  organization: { id: organizationId, name: organizationId.toUpperCase() },
});

function setup(options: {
  memberships?: ReturnType<typeof membership>[];
  token?: Record<string, unknown> | null;
  user?: Partial<typeof USER>;
} = {}) {
  const user = { ...USER, ...options.user };
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(user),
      findUniqueOrThrow: jest.fn().mockResolvedValue(user),
    },
    organizationMembership: {
      findMany: jest.fn().mockResolvedValue(options.memberships ?? [membership("home")]),
    },
    staff: {
      findFirst: jest.fn(({ where }) =>
        Promise.resolve({ id: `staff-${where.organizationId}`, firstName: "Ada", lastName: "Obi" }),
      ),
    },
    refreshToken: {
      findUnique: jest.fn().mockResolvedValue(
        options.token === null
          ? null
          : {
              id: "t1",
              userId: "u1",
              isRevoked: false,
              rotatedAt: null,
              expiresAt: new Date(Date.now() + 60_000),
              activeOrganizationId: "home",
              user,
              ...options.token,
            },
      ),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({}),
    },
  };
  const jwt = { sign: jest.fn((payload) => JSON.stringify(payload)) };
  const service = new AuthService(prisma as never, jwt as never);
  return { service, prisma, jwt };
}

const ago = (ms: number) => new Date(Date.now() - ms);

describe("exchanging a refresh token", () => {
  it("works the first time, and records when", async () => {
    const { service, prisma } = setup();
    await expect(service.refreshTokens("t")).resolves.toHaveProperty("accessToken");

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { id: "t1", rotatedAt: null },
      data: { rotatedAt: expect.any(Date) },
    });
  });

  it("works again for the request that arrived at the same moment", async () => {
    // Two requests found the access token expired and presented the same
    // refresh token. Refusing the second signed people out mid-shift.
    const { service } = setup({ token: { rotatedAt: ago(5_000) } });
    await expect(service.refreshTokens("t")).resolves.toHaveProperty("accessToken");
  });

  it("stops working once the moment has passed", async () => {
    const { service } = setup({ token: { rotatedAt: ago(61_000) } });
    await expect(service.refreshTokens("t")).rejects.toThrow(UnauthorizedException);
  });

  it("gets no grace at all once revoked", async () => {
    // Signing out and resetting a password both revoke. Neither should leave a
    // minute in which the old session still works.
    const { service } = setup({ token: { isRevoked: true, rotatedAt: ago(1) } });
    await expect(service.refreshTokens("t")).rejects.toThrow(UnauthorizedException);
  });

  it.each([
    ["expired", { expiresAt: ago(1) }],
    ["unknown", null],
  ])("is refused when %s", async (_label, token) => {
    const { service } = setup({ token });
    await expect(service.refreshTokens("t")).rejects.toThrow(UnauthorizedException);
  });

  it("is refused when the body carries something other than a string", async () => {
    const { service, prisma } = setup();
    await expect(service.refreshTokens({ not: "a" } as never)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
  });

  it("is refused once the account has been suspended", async () => {
    const { service } = setup({ user: { status: "SUSPENDED" } });
    await expect(service.refreshTokens("t")).rejects.toThrow(UnauthorizedException);
  });

  it("stays in the branch the session was in", async () => {
    const { service } = setup({
      memberships: [membership("home"), membership("annex", "NURSE")],
      token: { activeOrganizationId: "annex" },
    });
    const { user } = await service.refreshTokens("t");
    expect(user).toMatchObject({ organizationId: "annex", role: "NURSE", staffId: "staff-annex" });
  });

  it("falls back to a branch they can still use when that one is taken away", async () => {
    const { service } = setup({ token: { activeOrganizationId: "annex" } });
    const { user } = await service.refreshTokens("t");
    expect(user.organizationId).toBe("home");
  });

  it("signs somebody out who no longer works anywhere", async () => {
    const { service } = setup({ memberships: [] });
    await expect(service.refreshTokens("t")).rejects.toThrow(UnauthorizedException);
  });
});

describe("switching branch", () => {
  const both = [membership("home", "SUPER_ADMIN"), membership("annex", "NURSE")];

  it("takes the role held there, not the one held here", async () => {
    const { service, jwt } = setup({ memberships: both });
    const { user } = await service.switchOrganization("u1", "annex", "old");

    expect(user).toMatchObject({ organizationId: "annex", role: "NURSE" });
    expect(jwt.sign).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "annex", role: "NURSE", staffId: "staff-annex" }),
    );
  });

  it("ends the session being left", async () => {
    const { service, prisma } = setup({ memberships: both });
    await service.switchOrganization("u1", "annex", "old");
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      // Scoped to the caller: a token is not enough to end somebody else's session.
      where: { token: "old", userId: "u1" },
      data: { isRevoked: true },
    });
  });

  it("is refused for a branch they do not work in, rather than landing them elsewhere", async () => {
    const { service, prisma } = setup({ memberships: [membership("home")] });
    await expect(service.switchOrganization("u1", "annex", "old")).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it("only counts memberships that are active, in branches that are open", async () => {
    const { service, prisma } = setup({ memberships: both });
    await service.switchOrganization("u1", "annex");
    expect(prisma.organizationMembership.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "u1", isActive: true, organization: { isActive: true } },
      }),
    );
  });
});

describe("a signed token", () => {
  const resolve = (found: unknown, payload: Record<string, unknown> = {}) => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(found) } };
    return new StaffSessionService(prisma as never).resolve({
      sub: "u1",
      email: USER.email,
      role: "SUPER_ADMIN",
      staffId: "forged",
      organizationId: "home",
      ...payload,
    } as never);
  };
  const live = { status: "ACTIVE", deletedAt: null, memberships: [{ role: "NURSE" }], staff: [{ id: "s1" }] };

  it("takes the role and staff record from the database, not from itself", async () => {
    expect(await resolve(live)).toMatchObject({ role: "NURSE", staffId: "s1" });
  });

  it.each([
    ["the account is suspended", { ...live, status: "SUSPENDED" }, {}],
    ["the account is deleted", { ...live, deletedAt: new Date() }, {}],
    ["they no longer work in that branch", { ...live, memberships: [] }, {}],
    ["the account is gone", null, {}],
    ["it belongs to a patient", live, { role: "PATIENT" }],
    ["it names no branch", live, { organizationId: "" }],
  ])("stands for nobody when %s", async (_label, found, payload) => {
    expect(await resolve(found, payload)).toBeNull();
  });
});

describe("the sign-in limit", () => {
  const guard = Object.create(LoginThrottlerGuard.prototype) as {
    getTracker(req: object): Promise<string>;
  };
  const track = (body: object, ip: string, headers: object = {}) =>
    guard.getTracker({ body, ip, headers });

  it("cannot be reset by claiming a different address", async () => {
    // Thirty wrong passwords went through a limit of ten this way.
    const body = { email: "ada@example.test" };
    const honest = await track(body, "203.0.113.9");
    const forged = await track(body, "203.0.113.9", { "x-forwarded-for": "10.9.8.7" });
    expect(forged).toBe(honest);
  });

  it("counts the same account however it is typed", async () => {
    expect(await track({ email: " Ada@Example.test " }, "1")).toBe(
      await track({ email: "ada@example.test" }, "1"),
    );
  });

  it("counts a patient by the phone number being tried", async () => {
    expect(await track({ phone: "0803" }, "1")).not.toBe(await track({ phone: "0804" }, "1"));
  });

  it("keeps one account's attempts from using up another's", async () => {
    expect(await track({ email: "a@x" }, "1")).not.toBe(await track({ email: "b@x" }, "1"));
  });
});
