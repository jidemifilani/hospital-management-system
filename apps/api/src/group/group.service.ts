import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, StaffRole } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { customAlphabet } from "nanoid";
import type { JwtPayload } from "@hms/types";
import { PrismaService } from "../prisma/prisma.service";
import { runUnscoped } from "../common/tenancy/tenant-context";
import { ChartSeeder } from "../accounting/chart.seeder";
import type { GroupContext } from "./group-access";
import type {
  AddBranchPersonDto,
  AddGroupMemberDto,
  CreateBranchDto,
  CreateGroupDto,
  UpdateBranchDto,
  UpdateBranchPersonDto,
  UpdateGroupDto,
} from "./dto/group.dto";

const genEmployeeId = customAlphabet("0123456789", 6);
const genSuffix = customAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 5);

const slugify = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "branch";

const cleared = (value: string | undefined) => (value === undefined ? undefined : value || null);

const BRANCH_SELECT = {
  id: true,
  name: true,
  slug: true,
  address: true,
  phone: true,
  email: true,
  baseCurrencyCode: true,
  isActive: true,
  createdAt: true,
} as const;

@Injectable()
export class GroupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly chart: ChartSeeder,
  ) {}

  // ── The group ──────────────────────────────────────────────────────────────

  /** What the caller may do here, for the screen to decide what to show. */
  async standing(user: JwtPayload, group: GroupContext | undefined) {
    if (group) {
      return {
        group: {
          id: group.groupId,
          name: group.groupName,
          reportingCurrencyCode: group.reportingCurrencyCode,
        },
        role: group.role,
        canCreate: false,
      };
    }

    const branch = await this.prisma.organization.findUnique({
      where: { id: user.organizationId },
      select: { groupId: true },
    });
    return {
      group: null,
      role: null,
      canCreate: user.role === "SUPER_ADMIN" && branch?.groupId === null,
    };
  }

  /** Turns a hospital that stands alone into the first branch of a group. */
  async createGroup(user: JwtPayload, dto: CreateGroupDto) {
    if (user.role !== "SUPER_ADMIN") {
      throw new ForbiddenException("Only a super admin can set a hospital group up");
    }

    return runUnscoped("a group is not inside any one branch", () =>
      this.prisma.$transaction(async (tx) => {
        const group = await tx.organizationGroup.create({
          data: {
            name: dto.name.trim(),
            slug: `${slugify(dto.name)}-${genSuffix()}`,
            reportingCurrencyCode: dto.reportingCurrencyCode || "NGN",
            members: { create: { userId: user.sub, role: "GROUP_ADMIN" } },
          },
        });

        // Conditional on still having no group: two people setting one up at
        // once must not leave the branch in whichever happened to finish last.
        const { count } = await tx.organization.updateMany({
          where: { id: user.organizationId, groupId: null },
          data: { groupId: group.id },
        });
        if (count !== 1) throw new ConflictException("This hospital already belongs to a group");

        return { id: group.id, name: group.name, reportingCurrencyCode: group.reportingCurrencyCode };
      }),
    );
  }

  updateGroup(group: GroupContext, dto: UpdateGroupDto) {
    return this.prisma.organizationGroup.update({
      where: { id: group.groupId },
      data: {
        name: dto.name?.trim() || undefined,
        reportingCurrencyCode: dto.reportingCurrencyCode || undefined,
      },
      select: { id: true, name: true, reportingCurrencyCode: true },
    });
  }

  // ── Branches ───────────────────────────────────────────────────────────────

  async branches(group: GroupContext) {
    return runUnscoped("the branches of the caller's own group", async () => {
      const branches = await this.prisma.organization.findMany({
        where: { id: { in: group.branchIds } },
        select: { ...BRANCH_SELECT, _count: { select: { memberships: { where: { isActive: true } } } } },
        orderBy: { createdAt: "asc" },
      });
      return branches.map(({ _count, ...b }) => ({
        ...b,
        people: _count.memberships,
        isCurrent: b.id === group.organizationId,
      }));
    });
  }

  /**
   * Opens a branch that can be worked in straight away.
   *
   * A department, a chart of accounts and somebody who can sign in to it: the
   * three things without which a new organisation is a row nobody can use. The
   * person opening it becomes its first administrator, because otherwise there
   * would be nobody inside to let anyone else in.
   */
  async createBranch(group: GroupContext, dto: CreateBranchDto) {
    const branch = await runUnscoped("a new branch belongs to none of the existing ones", () =>
      this.prisma.$transaction(async (tx) => {
        const opener = await tx.staff.findFirst({
          where: { userId: group.userId, organizationId: group.organizationId },
          select: { firstName: true, lastName: true, phone: true },
        });

        const created = await tx.organization.create({
          data: {
            name: dto.name.trim(),
            slug: `${slugify(dto.name)}-${genSuffix()}`,
            address: dto.address || null,
            phone: dto.phone || null,
            email: dto.email || null,
            baseCurrencyCode: dto.baseCurrencyCode || group.reportingCurrencyCode,
            groupId: group.groupId,
            departments: { create: { name: "Administration", code: "ADMIN" } },
            memberships: { create: { userId: group.userId, role: "HOSPITAL_ADMIN" } },
          },
          select: { ...BRANCH_SELECT, departments: { select: { id: true } } },
        });

        await tx.staff.create({
          data: {
            employeeId: `EMP${genEmployeeId()}`,
            userId: group.userId,
            firstName: opener?.firstName ?? "Group",
            lastName: opener?.lastName ?? "Administrator",
            phone: opener?.phone ?? "",
            departmentId: created.departments[0]!.id,
            organizationId: created.id,
          },
        });

        const { departments: _departments, ...rest } = created;
        return rest;
      }),
    );

    // Outside the transaction: the seeder is idempotent and takes thirty-odd
    // statements, and a branch that has to be given its chart again is better
    // than one that could not be opened.
    await runUnscoped("a new branch's chart of accounts", () => this.chart.seed(branch.id));

    return branch;
  }

  async updateBranch(group: GroupContext, id: string, dto: UpdateBranchDto) {
    this.assertBranch(group, id);

    if (dto.isActive === false) {
      if (id === group.organizationId) {
        throw new BadRequestException(
          "You are working in this branch. Switch to another one before closing it.",
        );
      }
      const waiting = await this.prisma.intercompanyTransaction.count({
        where: {
          groupId: group.groupId,
          status: "PENDING",
          OR: [{ fromOrganizationId: id }, { toOrganizationId: id }],
        },
      });
      if (waiting) {
        throw new BadRequestException(
          `${waiting} intercompany transaction(s) with this branch are still waiting for an answer`,
        );
      }
    }

    return runUnscoped("editing a branch of the caller's own group", () =>
      this.prisma.organization.update({
        where: { id },
        data: {
          name: dto.name?.trim() || undefined,
          // Absent leaves a detail alone; blank clears it.
          address: cleared(dto.address),
          phone: cleared(dto.phone),
          email: cleared(dto.email),
          isActive: dto.isActive,
        },
        select: BRANCH_SELECT,
      }),
    );
  }

  // ── People ─────────────────────────────────────────────────────────────────

  async people(group: GroupContext, organizationId: string) {
    this.assertBranch(group, organizationId);

    return runUnscoped("who works in a branch of the caller's own group", async () => {
      const [memberships, departments] = await Promise.all([
        this.prisma.organizationMembership.findMany({
          where: { organizationId, user: { deletedAt: null } },
          select: {
            id: true,
            role: true,
            isActive: true,
            user: {
              select: {
                id: true,
                email: true,
                status: true,
                organizationId: true,
                staff: {
                  where: { organizationId },
                  select: { firstName: true, lastName: true, department: { select: { name: true } } },
                  take: 1,
                },
              },
            },
          },
          orderBy: { createdAt: "asc" },
        }),
        this.prisma.department.findMany({
          where: { organizationId, isActive: true },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }),
      ]);

      return {
        departments,
        people: memberships.map(({ user, ...m }) => ({
          ...m,
          userId: user.id,
          email: user.email,
          status: user.status,
          isHome: user.organizationId === organizationId,
          name: user.staff[0] ? `${user.staff[0].firstName} ${user.staff[0].lastName}` : user.email,
          department: user.staff[0]?.department.name ?? null,
        })),
      };
    });
  }

  /**
   * Lets somebody who already has an account work in another branch too.
   *
   * Only accounts from within the group. Anybody else's is not this group's to
   * hand out, and answering "not found" for both keeps the answer from saying
   * which addresses have accounts elsewhere.
   */
  async addPerson(
    group: GroupContext,
    organizationId: string,
    dto: AddBranchPersonDto,
    actorRole: string,
  ) {
    this.assertBranch(group, organizationId);
    this.assertMayGrant(dto.role, actorRole);

    return runUnscoped("adding a colleague to another branch of the group", () =>
      this.prisma.$transaction(async (tx) => {
        const user = await this.colleague(tx, group, dto.email);

        const department = await tx.department.findFirst({
          where: {
            organizationId,
            isActive: true,
            ...(dto.departmentId && { id: dto.departmentId }),
          },
          select: { id: true },
          orderBy: { createdAt: "asc" },
        });
        if (!department) throw new NotFoundException("Department not found");

        const existing = await tx.organizationMembership.findUnique({
          where: { userId_organizationId: { userId: user.id, organizationId } },
        });
        if (existing?.isActive) {
          throw new ConflictException("They already work in this branch");
        }

        const membership = await tx.organizationMembership.upsert({
          where: { userId_organizationId: { userId: user.id, organizationId } },
          create: { userId: user.id, organizationId, role: dto.role },
          update: { role: dto.role, isActive: true },
          select: { id: true, role: true, isActive: true },
        });

        const home = user.staff[0];
        await tx.staff.upsert({
          where: { userId_organizationId: { userId: user.id, organizationId } },
          create: {
            employeeId: `EMP${genEmployeeId()}`,
            userId: user.id,
            firstName: home?.firstName ?? user.email,
            lastName: home?.lastName ?? "",
            phone: home?.phone ?? "",
            specialization: home?.specialization,
            licenseNumber: home?.licenseNumber,
            qualifications: home?.qualifications ?? [],
            departmentId: department.id,
            organizationId,
          },
          update: { departmentId: department.id, isActive: true, deletedAt: null },
        });

        return membership;
      }),
    );
  }

  async updatePerson(
    group: GroupContext,
    organizationId: string,
    membershipId: string,
    dto: UpdateBranchPersonDto,
    actorRole: string,
  ) {
    this.assertBranch(group, organizationId);
    if (dto.role) this.assertMayGrant(dto.role, actorRole);

    return runUnscoped("changing what a colleague may do in a branch of the group", () =>
      this.prisma.$transaction(async (tx) => {
        const membership = await tx.organizationMembership.findFirst({
          where: { id: membershipId, organizationId },
          select: { userId: true, role: true, user: { select: { organizationId: true } } },
        });
        if (!membership) throw new NotFoundException("They do not work in this branch");

        if (membership.role === "SUPER_ADMIN" && actorRole !== "SUPER_ADMIN") {
          throw new ForbiddenException("Only a super admin can change a super admin's access");
        }
        if (membership.userId === group.userId && organizationId === group.organizationId) {
          throw new BadRequestException(
            "You cannot change your own access to the branch you are working in",
          );
        }

        const updated = await tx.organizationMembership.update({
          where: { id: membershipId },
          data: { role: dto.role || undefined, isActive: dto.isActive },
          select: { id: true, role: true, isActive: true },
        });

        // The account carries its home branch's role as well; the two agree or
        // the users screen would show one thing and the session do another.
        if (dto.role && membership.user.organizationId === organizationId) {
          await tx.user.update({ where: { id: membership.userId }, data: { role: dto.role } });
        }
        return updated;
      }),
    );
  }

  // ── Who may see the group ──────────────────────────────────────────────────

  async members(group: GroupContext) {
    return runUnscoped("who may act at group level", async () => {
      const members = await this.prisma.groupMember.findMany({
        where: { groupId: group.groupId },
        select: {
          id: true,
          role: true,
          user: {
            select: {
              id: true,
              email: true,
              staff: { select: { firstName: true, lastName: true }, take: 1 },
            },
          },
        },
        orderBy: { createdAt: "asc" },
      });
      return members.map(({ user, ...m }) => ({
        ...m,
        userId: user.id,
        email: user.email,
        name: user.staff[0] ? `${user.staff[0].firstName} ${user.staff[0].lastName}` : user.email,
        isYou: user.id === group.userId,
      }));
    });
  }

  async addMember(group: GroupContext, dto: AddGroupMemberDto) {
    return runUnscoped("admitting somebody to the group", async () => {
      const user = await this.colleague(this.prisma, group, dto.email);
      return this.prisma.groupMember.upsert({
        where: { groupId_userId: { groupId: group.groupId, userId: user.id } },
        create: { groupId: group.groupId, userId: user.id, role: dto.role },
        update: { role: dto.role },
        select: { id: true, role: true },
      });
    });
  }

  async removeMember(group: GroupContext, memberId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const member = await tx.groupMember.findFirst({
          where: { id: memberId, groupId: group.groupId },
        });
        if (!member) throw new NotFoundException("They have no access to the group");

        if (member.role === "GROUP_ADMIN") {
          const admins = await tx.groupMember.count({
            where: { groupId: group.groupId, role: "GROUP_ADMIN" },
          });
          if (admins === 1) {
            throw new BadRequestException(
              "This is the only group administrator. Make somebody else one first, or nobody could manage the group again.",
            );
          }
        }

        await tx.groupMember.delete({ where: { id: memberId } });
        return { removed: true };
      },
      // Two administrators removing each other at the same moment would each
      // see the other still there. Serializable makes one of them fail.
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  // ── Overview ───────────────────────────────────────────────────────────────

  /** How each branch is doing, side by side. */
  async overview(group: GroupContext, from: Date, to: Date) {
    return runUnscoped("the same figures for every branch of the caller's own group", async () => {
      const ids = group.branchIds;
      const inBranches = { organizationId: { in: ids } };

      const [branches, patients, appointments, admissions, outstanding, income, beds] =
        await Promise.all([
          this.prisma.organization.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true, isActive: true, baseCurrencyCode: true },
            orderBy: { createdAt: "asc" },
          }),
          this.prisma.patient.groupBy({
            by: ["organizationId"],
            where: { ...inBranches, deletedAt: null },
            _count: { _all: true },
          }),
          this.prisma.appointment.groupBy({
            by: ["organizationId"],
            where: {
              ...inBranches,
              deletedAt: null,
              status: { notIn: ["CANCELLED", "NO_SHOW"] },
              scheduledAt: { gte: from, lte: to },
            },
            _count: { _all: true },
          }),
          this.prisma.admission.groupBy({
            by: ["organizationId"],
            where: { ...inBranches, status: "ACTIVE" },
            _count: { _all: true },
          }),
          this.prisma.invoice.groupBy({
            by: ["organizationId"],
            where: {
              ...inBranches,
              deletedAt: null,
              status: { in: ["ISSUED", "PARTIALLY_PAID", "OVERDUE"] },
            },
            _sum: { total: true, amountPaid: true },
          }),
          this.prisma.journalLine.groupBy({
            by: ["organizationId"],
            where: {
              ...inBranches,
              // What one branch charged another is not money the group earned.
              account: { type: "INCOME", isIntercompany: false },
              journalEntry: { status: { not: "DRAFT" }, entryDate: { gte: from, lte: to } },
            },
            _sum: { debit: true, credit: true },
          }),
          this.prisma.bed.findMany({
            where: { department: inBranches },
            select: { isOccupied: true, department: { select: { organizationId: true } } },
          }),
        ]);

      const countIn = (rows: { organizationId: string; _count: { _all: number } }[], id: string) =>
        rows.find((r) => r.organizationId === id)?._count._all ?? 0;

      return branches.map((b) => {
        const owed = outstanding.find((r) => r.organizationId === b.id)?._sum;
        const earned = income.find((r) => r.organizationId === b.id)?._sum;
        const branchBeds = beds.filter((bed) => bed.department.organizationId === b.id);

        return {
          ...b,
          patients: countIn(patients, b.id),
          appointments: countIn(appointments, b.id),
          activeAdmissions: countIn(admissions, b.id),
          beds: branchBeds.length,
          bedsOccupied: branchBeds.filter((bed) => bed.isOccupied).length,
          revenue: new Decimal(earned?.credit ?? 0).sub(earned?.debit ?? 0).toString(),
          outstanding: new Decimal(owed?.total ?? 0).sub(owed?.amountPaid ?? 0).toString(),
        };
      });
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private assertBranch(group: GroupContext, organizationId: string) {
    if (!group.branchIds.includes(organizationId)) {
      throw new NotFoundException("Branch not found");
    }
  }

  private assertMayGrant(role: StaffRole, actorRole: string) {
    if (role === "SUPER_ADMIN" && actorRole !== "SUPER_ADMIN") {
      throw new ForbiddenException("Only a super admin can make somebody a super admin");
    }
  }

  private async colleague(
    db: Prisma.TransactionClient,
    group: GroupContext,
    email: string,
  ) {
    const user = await db.user.findFirst({
      where: {
        email: { equals: email.trim(), mode: "insensitive" },
        organizationId: { in: group.branchIds },
        status: "ACTIVE",
        deletedAt: null,
      },
      select: {
        id: true,
        email: true,
        organizationId: true,
        staff: {
          select: {
            firstName: true,
            lastName: true,
            phone: true,
            specialization: true,
            licenseNumber: true,
            qualifications: true,
          },
          orderBy: { createdAt: "asc" },
          take: 1,
        },
      },
    });
    if (!user) {
      throw new NotFoundException(
        "Nobody in this group has an active account with that email. Create their account in the branch that employs them first.",
      );
    }
    return user;
  }
}
