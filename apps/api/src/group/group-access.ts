import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { GroupRole } from "@prisma/client";
import type { JwtPayload } from "@hms/types";
import { PrismaService } from "../prisma/prisma.service";
import { runUnscoped } from "../common/tenancy/tenant-context";

/**
 * Who may act above the level of one hospital, and over which hospitals.
 *
 * Everything in this module steps outside the isolation the rest of the system
 * runs inside, so this is what stands in for it. The list of branches is
 * worked out here, once, from the branch the session is in and the group that
 * branch belongs to; the services are handed it and never widen it.
 */
export interface GroupContext {
  groupId: string;
  groupName: string;
  reportingCurrencyCode: string;
  role: GroupRole;
  userId: string;
  /** The branch the caller is signed in to. */
  organizationId: string;
  /** Every branch of the group, open or closed. */
  branchIds: string[];
}

const ROLES_KEY = "group-roles";
const OPEN_KEY = "group-open";

/** Which group roles may call this. Without it, any member of the group may. */
export const RequireGroupRole = (...roles: GroupRole[]) => SetMetadata(ROLES_KEY, roles);

/**
 * Callable by somebody who is in no group yet.
 *
 * For the two endpoints that have to be: asking whether there is a group, and
 * creating the first one. Neither reveals or changes anything outside the
 * caller's own branch.
 */
export const OutsideGroup = () => SetMetadata(OPEN_KEY, true);

export const Group = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): GroupContext => ctx.switchToHttp().getRequest().group,
);

@Injectable()
export class GroupAccessService {
  constructor(private readonly prisma: PrismaService) {}

  /** The caller's standing in the group their branch belongs to, if any. */
  async resolve(user: JwtPayload): Promise<GroupContext | null> {
    return runUnscoped("deciding what somebody may do at group level", async () => {
      const membership = await this.prisma.groupMember.findFirst({
        where: {
          userId: user.sub,
          // Through the branch they are in, so a member of one group who is
          // working in a branch of another holds nothing there.
          group: { organizations: { some: { id: user.organizationId } } },
        },
        select: {
          role: true,
          group: {
            select: {
              id: true,
              name: true,
              reportingCurrencyCode: true,
              organizations: { select: { id: true }, orderBy: { createdAt: "asc" } },
            },
          },
        },
      });
      if (!membership) return null;

      return {
        groupId: membership.group.id,
        groupName: membership.group.name,
        reportingCurrencyCode: membership.group.reportingCurrencyCode,
        role: membership.role,
        userId: user.sub,
        organizationId: user.organizationId,
        branchIds: membership.group.organizations.map((o) => o.id),
      };
    });
  }
}

@Injectable()
export class GroupAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly access: GroupAccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const open = this.reflector.getAllAndOverride<boolean>(OPEN_KEY, targets);
    const roles = this.reflector.getAllAndOverride<GroupRole[]>(ROLES_KEY, targets);

    const request = context.switchToHttp().getRequest();
    const user: JwtPayload | undefined = request.user;
    if (!user) throw new ForbiddenException("Not authenticated");

    const group = await this.access.resolve(user);
    if (!group) {
      if (open) return true;
      throw new ForbiddenException("You have not been given access to this hospital's group");
    }
    if (roles?.length && !roles.includes(group.role)) {
      throw new ForbiddenException("Your group role does not allow this");
    }

    request.group = group;
    return true;
  }
}
