import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { runUnscoped } from "../common/tenancy/tenant-context";
import type { JwtPayload } from "@hms/types";

/**
 * Decides whether a signed token still stands for somebody who may work in the
 * branch it names.
 *
 * Shared by the HTTP strategy and the messaging socket. They are two ways in
 * to the same system, and a rule written twice is a rule one of them will stop
 * following.
 */
@Injectable()
export class StaffSessionService {
  constructor(private readonly prisma: PrismaService) {}

  async resolve(payload: JwtPayload): Promise<JwtPayload | null> {
    // Patient portal tokens are signed with the same secret, so the role is
    // what separates them. Refused explicitly rather than relying on the
    // lookup below failing to find a patient id in the users table.
    // Compared as a string: the payload type says staff roles only, but what
    // actually arrives is whatever was signed.
    if (String(payload.role) === "PATIENT") return null;
    if (!payload.sub || !payload.organizationId) return null;

    const user = await runUnscoped("deciding which branch a request may act in", () =>
      this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          status: true,
          deletedAt: true,
          memberships: {
            where: {
              organizationId: payload.organizationId,
              isActive: true,
              organization: { isActive: true },
            },
            select: { role: true },
            take: 1,
          },
          staff: {
            where: { organizationId: payload.organizationId, deletedAt: null },
            select: { id: true },
            take: 1,
          },
        },
      }),
    );

    const membership = user?.memberships[0];
    if (!user || user.status !== "ACTIVE" || user.deletedAt || !membership) return null;

    // The role and staff record come from the database, not the token. A token
    // lives for fifteen minutes, and taking somebody's access away should not
    // take that long to mean anything.
    return {
      ...payload,
      role: membership.role as JwtPayload["role"],
      staffId: user.staff[0]?.id ?? null,
    };
  }
}
