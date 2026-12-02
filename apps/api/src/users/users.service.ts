import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
} from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import * as bcrypt from "bcrypt";
import { customAlphabet } from "nanoid";
import { PrismaService } from "../prisma/prisma.service";
import { CreateUserDto } from "./dto/create-user.dto";
import { UpdateUserDto } from "./dto/update-user.dto";
import { HMS_CONFIG } from "@hms/config";
import { runUnscoped } from "../common/tenancy/tenant-context";

const genEmployeeId = customAlphabet("0123456789", 6);

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private events: EventEmitter2,
  ) {}

  /**
   * Creates an account in the hospital the administrator is signed in to.
   *
   * The hospital used to be read from the request body when it was present,
   * so an administrator of one could create an account — an administrator's
   * account — in another by naming it.
   */
  async create(dto: CreateUserDto, organizationId: string, actorRole: string) {
    this.assertMayAssign(dto.role, actorRole);

    // Unconfined on purpose: an email is one account across the whole
    // deployment, so the clash may be with an account at another branch. Found
    // here it is a clear message; left to the database it is a server error.
    const existing = await runUnscoped("an email belongs to one account everywhere", () =>
      this.prisma.user.findUnique({ where: { email: dto.email }, select: { id: true } }),
    );
    if (existing) throw new ConflictException("Email already registered");

    const dept = dto.departmentId
      // The id arrives from the request, so it is scoped: without this a user
      // could be filed under another organisation's department.
      ? await this.prisma.department.findFirst({
          where: { id: dto.departmentId, organizationId },
        })
      : await this.prisma.department.findFirst({
          where: { organizationId },
        });

    if (!dept) throw new NotFoundException("Department not found");

    const passwordHash = await bcrypt.hash(dto.password, HMS_CONFIG.password.saltRounds);

    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        passwordHash,
        role: dto.role,
        status: "ACTIVE",
        organizationId: dept.organizationId,
        memberships: { create: { organizationId: dept.organizationId, role: dto.role } },
        staff: {
          create: {
            employeeId: `EMP${genEmployeeId()}`,
            firstName: dto.firstName,
            lastName: dto.lastName,
            phone: dto.phone,
            specialization: dto.specialization,
            licenseNumber: dto.licenseNumber,
            departmentId: dept.id,
            organizationId: dept.organizationId,
          },
        },
      },
      include: {
        staff: { include: { department: true } },
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { passwordHash: _ph, mfaSecret: _ms, mfaBackupCodes: _bc, staff, ...safe } = user;

    this.events.emit("user.created", {
      staffId: staff[0]?.id,
      name: `${dto.firstName} ${dto.lastName}`,
      email: dto.email,
      phone: dto.phone,
      role: dto.role,
      password: dto.password,
    });

    return { ...safe, staff: staff[0] ?? null };
  }

  async findAll(organizationId: string, page = 1, limit = 20, search?: string) {
    const skip = (page - 1) * limit;
    const searchFilter = search
      ? {
          OR: [
            { email: { contains: search, mode: "insensitive" as const } },
            ...(["firstName", "lastName", "employeeId"] as const).map((field) => ({
              staff: {
                some: {
                  organizationId,
                  [field]: { contains: search, mode: "insensitive" as const },
                },
              },
            })),
          ],
        }
      : {};

    const where = {
      memberships: { some: { organizationId } },
      deletedAt: null,
      ...searchFilter,
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          mfaEnabled: true,
          lastLoginAt: true,
          createdAt: true,
          organizationId: true,
          memberships: { where: { organizationId }, select: { role: true, isActive: true } },
          staff: {
            where: { organizationId },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              phone: true,
              employeeId: true,
              specialization: true,
              department: { select: { id: true, name: true } },
            },
          },
        },
      }),
      this.prisma.user.count({ where }),
    ]);
    const data = items.map((u) => this.asSeenHere(u, organizationId));
    return { data, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async updateStatus(
    id: string,
    status: "ACTIVE" | "INACTIVE" | "SUSPENDED",
    organizationId: string,
    actorRole: string,
  ) {
    const user = await this.findOne(id, organizationId);
    this.assertMayManage(user, actorRole);
    return this.prisma.user.update({
      where: { id },
      data: { status },
      select: { id: true, email: true, role: true, status: true, updatedAt: true },
    });
  }

  async findOne(id: string, organizationId: string) {
    const user = await this.prisma.user.findFirst({
      where: { id, memberships: { some: { organizationId } }, deletedAt: null },
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        mfaEnabled: true,
        lastLoginAt: true,
        lastLoginIp: true,
        createdAt: true,
        updatedAt: true,
        organizationId: true,
        memberships: { where: { organizationId }, select: { role: true, isActive: true } },
        staff: {
          where: { organizationId },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            phone: true,
            employeeId: true,
            specialization: true,
            licenseNumber: true,
            qualifications: true,
            joiningDate: true,
            department: { select: { id: true, name: true, code: true } },
          },
        },
      },
    });
    if (!user) throw new NotFoundException("User not found");
    return this.asSeenHere(user, organizationId);
  }

  async update(id: string, dto: UpdateUserDto, organizationId: string, actorRole: string) {
    const user = await this.findOne(id, organizationId);
    this.assertMayManage(user, actorRole);
    if (dto.role) this.assertMayAssign(dto.role, actorRole);

    return this.prisma.user.update({
      where: { id },
      data: {
        status: dto.status,
        role: dto.role,
        // The membership is what a session is checked against, so the two have
        // to move together or the change would do nothing.
        ...(dto.role && {
          memberships: {
            update: {
              where: { userId_organizationId: { userId: id, organizationId } },
              data: { role: dto.role },
            },
          },
        }),
        ...(dto.departmentId && {
          staff: {
            updateMany: { where: { organizationId }, data: { departmentId: dto.departmentId } },
          },
        }),
      },
      select: { id: true, email: true, role: true, status: true, updatedAt: true },
    });
  }

  async resetPassword(
    id: string,
    newPassword: string,
    organizationId: string,
    actorId: string,
    actorRole: string,
  ) {
    const user = await this.findOne(id, organizationId);

    // A password opens every branch its owner works in, so it can only be
    // reset from the branch the account belongs to. Otherwise the
    // administrator of one branch could take over anybody who visits it —
    // including whoever runs the group.
    this.assertMayManage(user, actorRole);
    if (id !== actorId && user.role === "HOSPITAL_ADMIN" && actorRole !== "SUPER_ADMIN") {
      throw new ForbiddenException("Cannot reset admin passwords");
    }
    if (typeof newPassword !== "string" || newPassword.length < HMS_CONFIG.password.minLength) {
      throw new BadRequestException(
        `A password needs at least ${HMS_CONFIG.password.minLength} characters`,
      );
    }

    const passwordHash = await bcrypt.hash(newPassword, HMS_CONFIG.password.saltRounds);
    await this.prisma.user.update({ where: { id }, data: { passwordHash } });
    await this.prisma.refreshToken.updateMany({
      where: { userId: id },
      data: { isRevoked: true },
    });
  }

  /**
   * An account as this branch knows it.
   *
   * The role shown is the one held here. Reading it off the account instead
   * would show a visiting consultant as whatever they are at home.
   */
  private asSeenHere<
    T extends {
      role: string;
      organizationId: string;
      memberships: { role: string; isActive: boolean }[];
      staff: unknown[];
    },
  >(user: T, organizationId: string) {
    const { memberships, staff, organizationId: home, ...rest } = user;
    return {
      ...rest,
      role: (memberships[0]?.role ?? user.role) as T["role"],
      hasAccessHere: memberships[0]?.isActive ?? false,
      /** False for somebody whose account belongs to another branch. */
      isHome: home === organizationId,
      staff: (staff[0] ?? null) as T["staff"][number] | null,
    };
  }

  /** An account is managed from the branch it belongs to, and nowhere else. */
  private assertMayManage(user: { isHome: boolean; role: string }, actorRole: string) {
    if (!user.isHome) {
      throw new ForbiddenException(
        "This account belongs to another branch. A group administrator can change what they may do here.",
      );
    }
    if (user.role === "SUPER_ADMIN" && actorRole !== "SUPER_ADMIN") {
      throw new ForbiddenException("Only a super admin can change a super admin's account");
    }
  }

  /** Nobody can hand out more than they hold. */
  private assertMayAssign(role: string, actorRole: string) {
    if (role === "SUPER_ADMIN" && actorRole !== "SUPER_ADMIN") {
      throw new ForbiddenException("Only a super admin can create a super admin");
    }
  }
}
