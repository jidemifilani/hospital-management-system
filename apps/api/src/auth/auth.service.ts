import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { authenticator } from "otplib";
import * as qrcode from "qrcode";
import * as bcrypt from "bcrypt";
import { customAlphabet } from "nanoid";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { runUnscoped } from "../common/tenancy/tenant-context";
import type {
  AuthResponse,
  AuthUser,
  BranchSummary,
  JwtPayload,
  MfaSetupResponse,
} from "@hms/types";
import { HMS_CONFIG, ROLE_PERMISSIONS } from "@hms/config";
import { LoginDto } from "./dto/login.dto";

const genBackup = customAlphabet("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", 10);
const genRefresh = customAlphabet(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
  64,
);

const REFRESH_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long an exchanged refresh token is still honoured.
 *
 * Opening a page fires several requests at once. When the access token has
 * just expired they all find that out together and all present the same
 * refresh token; whichever arrived second was answered 401 and the web app
 * signed the person out, mid-shift, with nothing to explain why. A server
 * component makes it worse: it refreshes while rendering and has no way to
 * store the new token, so the browser's next request arrives holding the old
 * one.
 *
 * A minute covers both. It does not weaken revocation: signing out or having
 * the password reset revokes the token, and a revoked token gets no grace.
 */
const ROTATION_GRACE_MS = 60_000;

const MEMBERSHIP_SELECT = {
  organizationId: true,
  role: true,
  organization: { select: { id: true, name: true } },
} as const;

/** Memberships that still let somebody in. */
const LIVE_MEMBERSHIP = {
  isActive: true,
  organization: { isActive: true },
} satisfies Prisma.OrganizationMembershipWhereInput;

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
  ) {}

  async login(dto: LoginDto, ip?: string, userAgent?: string): Promise<AuthResponse> {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });

    if (!user || !(await bcrypt.compare(dto.password, user.passwordHash))) {
      throw new UnauthorizedException("Invalid email or password");
    }

    if (user.status !== "ACTIVE" || user.deletedAt) {
      throw new UnauthorizedException("Account is not active");
    }

    if (user.mfaEnabled) {
      if (!dto.totpCode) {
        throw new UnauthorizedException("MFA_REQUIRED");
      }
      const valid = authenticator.verify({ token: dto.totpCode, secret: user.mfaSecret! });
      if (!valid) throw new UnauthorizedException("Invalid 2FA code");
    }

    const session = await this.sessionFor(user, user.organizationId);
    const refreshToken = await this.issueRefreshToken(
      user.id,
      session.payload.organizationId,
      ip,
      userAgent,
    );

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), lastLoginIp: ip },
    });

    return { accessToken: this.jwt.sign(session.payload), refreshToken, user: session.user };
  }

  async refreshTokens(token: string): Promise<AuthResponse> {
    const stored =
      typeof token === "string"
        ? await this.prisma.refreshToken.findUnique({ where: { token }, include: { user: true } })
        : null;

    if (!stored || stored.isRevoked || stored.expiresAt < new Date()) {
      throw new UnauthorizedException("Invalid or expired refresh token");
    }
    if (stored.rotatedAt && Date.now() - stored.rotatedAt.getTime() > ROTATION_GRACE_MS) {
      throw new UnauthorizedException("Invalid or expired refresh token");
    }
    if (stored.user.status !== "ACTIVE" || stored.user.deletedAt) {
      throw new UnauthorizedException("Account is not active");
    }

    const session = await this.sessionFor(stored.user, stored.activeOrganizationId);

    // Only the first exchange sets the time. Moving it on every use would let
    // a token be kept alive for ever by presenting it once a minute.
    await this.prisma.refreshToken.updateMany({
      where: { id: stored.id, rotatedAt: null },
      data: { rotatedAt: new Date() },
    });

    const refreshToken = await this.issueRefreshToken(
      stored.userId,
      session.payload.organizationId,
      stored.ipAddress ?? undefined,
      stored.userAgent ?? undefined,
    );
    return { accessToken: this.jwt.sign(session.payload), refreshToken, user: session.user };
  }

  async logout(token: string) {
    await this.prisma.refreshToken.updateMany({
      where: { token },
      data: { isRevoked: true },
    });
  }

  /**
   * Lets somebody choose their own password.
   *
   * Every account starts with one somebody else chose, and there was no way to
   * change it short of asking an administrator to choose another. Every other
   * session is ended, since a reason to change a password is that somebody
   * else has it.
   */
  async changePassword(
    userId: string,
    dto: { currentPassword: string; newPassword: string; refreshToken: string },
  ) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });

    if (!(await bcrypt.compare(dto.currentPassword, user.passwordHash))) {
      throw new BadRequestException("Your current password is not right");
    }
    if (dto.newPassword === dto.currentPassword) {
      throw new BadRequestException("Choose a password you are not using now");
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, HMS_CONFIG.password.saltRounds);
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { passwordHash } }),
      this.prisma.refreshToken.updateMany({
        where: { userId, NOT: { token: dto.refreshToken } },
        data: { isRevoked: true },
      }),
    ]);
  }

  // ── Branches ───────────────────────────────────────────────────────────────

  /** Every branch this person may work in, for the switcher. */
  async branchesFor(userId: string, currentOrganizationId: string): Promise<BranchSummary[]> {
    const memberships = await runUnscoped("a person's own list of branches", () =>
      this.prisma.organizationMembership.findMany({
        where: { userId, ...LIVE_MEMBERSHIP },
        select: MEMBERSHIP_SELECT,
        orderBy: { organization: { name: "asc" } },
      }),
    );

    return memberships.map((m) => ({
      id: m.organizationId,
      name: m.organization.name,
      role: m.role as BranchSummary["role"],
      isCurrent: m.organizationId === currentOrganizationId,
    }));
  }

  /**
   * Moves a session to another branch.
   *
   * New tokens rather than a setting on the old one: the branch is part of
   * what a token says, so a token issued for one branch can never be used to
   * act in another, whatever the browser sends with it.
   */
  async switchOrganization(
    userId: string,
    organizationId: string,
    currentRefreshToken?: string,
    ip?: string,
    userAgent?: string,
  ): Promise<AuthResponse> {
    return runUnscoped("switching branch crosses from one to another", async () => {
      const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
      const session = await this.sessionFor(user, organizationId);

      // sessionFor falls back to a branch the person can use. That is right
      // for a refresh and wrong here: asking for one and being given another
      // would put them in the wrong hospital without saying so.
      if (session.payload.organizationId !== organizationId) {
        throw new ForbiddenException("You do not work in that branch");
      }

      if (currentRefreshToken) {
        await this.prisma.refreshToken.updateMany({
          where: { token: currentRefreshToken, userId },
          data: { isRevoked: true },
        });
      }

      const refreshToken = await this.issueRefreshToken(userId, organizationId, ip, userAgent);
      return { accessToken: this.jwt.sign(session.payload), refreshToken, user: session.user };
    });
  }

  // ── MFA ────────────────────────────────────────────────────────────────────

  async setupMfa(userId: string): Promise<MfaSetupResponse> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.mfaEnabled) throw new ConflictException("MFA is already enabled");

    const secret = authenticator.generateSecret();
    const otpauth = authenticator.keyuri(user.email, "CareSync HMS", secret);
    const qrCodeDataUrl = await qrcode.toDataURL(otpauth);
    const backupCodes = Array.from({ length: 10 }, () => genBackup());

    await this.prisma.user.update({
      where: { id: userId },
      data: { mfaSecret: secret, mfaBackupCodes: backupCodes },
    });

    return { secret, qrCodeDataUrl, backupCodes };
  }

  async enableMfa(userId: string, code: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.mfaSecret) throw new BadRequestException("MFA setup not initiated");
    const valid = authenticator.verify({ token: code, secret: user.mfaSecret });
    if (!valid) throw new BadRequestException("Invalid verification code");
    await this.prisma.user.update({ where: { id: userId }, data: { mfaEnabled: true } });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /**
   * Who somebody is in the branch they are about to work in.
   *
   * The role and the staff record are both the branch's, not the person's: a
   * doctor at one branch may be nothing in particular at another, and every
   * clinical row points at a staff record that belongs to one hospital.
   */
  private async sessionFor(
    user: { id: string; email: string; organizationId: string },
    preferredOrganizationId: string | null,
  ): Promise<{ payload: JwtPayload; user: AuthUser }> {
    const memberships = await this.prisma.organizationMembership.findMany({
      where: { userId: user.id, ...LIVE_MEMBERSHIP },
      select: MEMBERSHIP_SELECT,
      orderBy: { createdAt: "asc" },
    });

    const membership =
      memberships.find((m) => m.organizationId === preferredOrganizationId) ??
      memberships.find((m) => m.organizationId === user.organizationId) ??
      memberships[0];

    if (!membership) {
      throw new UnauthorizedException("This account no longer has access to any branch");
    }

    const staff = await this.prisma.staff.findFirst({
      where: { userId: user.id, organizationId: membership.organizationId, deletedAt: null },
      select: { id: true, firstName: true, lastName: true },
    });

    // permissions are intentionally NOT signed into the token: they are a pure
    // function of role, and embedding ~100 of them pushed the session cookie
    // past the browser's 4KB limit, which silently dropped admin sessions.
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: membership.role as JwtPayload["role"],
      staffId: staff?.id ?? null,
      organizationId: membership.organizationId,
    };

    return {
      payload,
      user: {
        id: user.id,
        email: user.email,
        name: `${staff?.firstName ?? ""} ${staff?.lastName ?? ""}`.trim(),
        role: membership.role as AuthUser["role"],
        permissions: ROLE_PERMISSIONS[membership.role] ?? [],
        staffId: staff?.id ?? null,
        organizationId: membership.organizationId,
        organizationName: membership.organization.name,
        branchCount: memberships.length,
      },
    };
  }

  private async issueRefreshToken(
    userId: string,
    activeOrganizationId: string,
    ip?: string,
    userAgent?: string,
  ): Promise<string> {
    const token = genRefresh();
    await this.prisma.refreshToken.create({
      data: {
        token,
        userId,
        activeOrganizationId,
        expiresAt: new Date(Date.now() + REFRESH_LIFETIME_MS),
        ipAddress: ip,
        userAgent,
      },
    });
    return token;
  }
}
