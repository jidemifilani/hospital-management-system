import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseEnumPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { IntercompanyStatus } from "@prisma/client";
import { PERMISSIONS } from "@hms/config";
import type { JwtPayload } from "@hms/types";
import { JwtAuthGuard } from "../common/guards/jwt-auth.guard";
import { PermissionsGuard } from "../common/guards/permissions.guard";
import { RequirePermissions } from "../common/decorators/permissions.decorator";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import { Group, GroupAccessGuard, GroupContext, OutsideGroup, RequireGroupRole } from "./group-access";
import { GroupService } from "./group.service";
import { ConsolidationService } from "./consolidation.service";
import { IntercompanyService } from "./intercompany.service";
import {
  AddBranchPersonDto,
  AddGroupMemberDto,
  CreateBranchDto,
  CreateGroupDto,
  CreateIntercompanyDto,
  DecideIntercompanyDto,
  ReverseIntercompanyDto,
  UpdateBranchDto,
  UpdateBranchPersonDto,
  UpdateGroupDto,
} from "./dto/group.dto";

/** A date from the address bar, or a clear refusal rather than a 500. */
function date(value: string | undefined, fallback: Date, name: string): Date {
  if (!value) return fallback;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new BadRequestException(`${name} is not a date`);
  return parsed;
}

/** A day given without a time means all of it, not its first instant. */
const endOfDay = (value: string | undefined, fallback: Date, name: string) => {
  const parsed = date(value, fallback, name);
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(parsed.getTime() + 86_400_000 - 1)
    : parsed;
};

const startOfMonth = () => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1);
};

@ApiTags("group")
@Controller("group")
@UseGuards(JwtAuthGuard, PermissionsGuard, GroupAccessGuard)
export class GroupController {
  constructor(
    private readonly groups: GroupService,
    private readonly consolidation: ConsolidationService,
    private readonly intercompany: IntercompanyService,
  ) {}

  // ── The group ──────────────────────────────────────────────────────────────

  @Get()
  @OutsideGroup()
  @RequirePermissions(PERMISSIONS.GROUP_READ)
  standing(@CurrentUser() user: JwtPayload, @Group() group: GroupContext | undefined) {
    return this.groups.standing(user, group);
  }

  @Post()
  @OutsideGroup()
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  create(
    @Body() dto: CreateGroupDto,
    @CurrentUser() user: JwtPayload,
    @Group() group: GroupContext | undefined,
  ) {
    if (group) throw new BadRequestException("This hospital already belongs to a group");
    return this.groups.createGroup(user, dto);
  }

  @Patch()
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  update(@Body() dto: UpdateGroupDto, @Group() group: GroupContext) {
    return this.groups.updateGroup(group, dto);
  }

  @Get("overview")
  @RequirePermissions(PERMISSIONS.GROUP_READ)
  overview(@Group() group: GroupContext, @Query("from") from?: string, @Query("to") to?: string) {
    return this.groups.overview(
      group,
      date(from, startOfMonth(), "from"),
      endOfDay(to, new Date(), "to"),
    );
  }

  // ── Branches ───────────────────────────────────────────────────────────────

  @Get("branches")
  @RequirePermissions(PERMISSIONS.GROUP_READ)
  branches(@Group() group: GroupContext) {
    return this.groups.branches(group);
  }

  @Post("branches")
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  createBranch(@Body() dto: CreateBranchDto, @Group() group: GroupContext) {
    return this.groups.createBranch(group, dto);
  }

  @Patch("branches/:id")
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  updateBranch(
    @Param("id") id: string,
    @Body() dto: UpdateBranchDto,
    @Group() group: GroupContext,
  ) {
    return this.groups.updateBranch(group, id, dto);
  }

  @Get("branches/:id/people")
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  people(@Param("id") id: string, @Group() group: GroupContext) {
    return this.groups.people(group, id);
  }

  @Post("branches/:id/people")
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  addPerson(
    @Param("id") id: string,
    @Body() dto: AddBranchPersonDto,
    @Group() group: GroupContext,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.groups.addPerson(group, id, dto, user.role);
  }

  @Patch("branches/:id/people/:membershipId")
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  updatePerson(
    @Param("id") id: string,
    @Param("membershipId") membershipId: string,
    @Body() dto: UpdateBranchPersonDto,
    @Group() group: GroupContext,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.groups.updatePerson(group, id, membershipId, dto, user.role);
  }

  // ── Who may see the group ──────────────────────────────────────────────────

  @Get("members")
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  members(@Group() group: GroupContext) {
    return this.groups.members(group);
  }

  @Post("members")
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  addMember(@Body() dto: AddGroupMemberDto, @Group() group: GroupContext) {
    return this.groups.addMember(group, dto);
  }

  @Delete("members/:id")
  @RequireGroupRole("GROUP_ADMIN")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  removeMember(@Param("id") id: string, @Group() group: GroupContext) {
    return this.groups.removeMember(group, id);
  }

  // ── Consolidated statements ────────────────────────────────────────────────

  @Get("consolidation/profit-and-loss")
  @RequirePermissions(PERMISSIONS.GROUP_READ)
  profitAndLoss(
    @Group() group: GroupContext,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.consolidation.profitAndLoss(
      group,
      date(from, startOfMonth(), "from"),
      endOfDay(to, new Date(), "to"),
    );
  }

  @Get("consolidation/balance-sheet")
  @RequirePermissions(PERMISSIONS.GROUP_READ)
  balanceSheet(@Group() group: GroupContext, @Query("asOf") asOf?: string) {
    return this.consolidation.balanceSheet(group, endOfDay(asOf, new Date(), "asOf"));
  }

  // ── Dealings between branches ──────────────────────────────────────────────

  @Get("intercompany")
  @RequirePermissions(PERMISSIONS.GROUP_READ)
  listIntercompany(
    @Group() group: GroupContext,
    @Query("status", new ParseEnumPipe(IntercompanyStatus, { optional: true }))
    status?: IntercompanyStatus,
  ) {
    return this.intercompany.list(group, status);
  }

  @Get("intercompany/balances")
  @RequirePermissions(PERMISSIONS.GROUP_READ)
  intercompanyBalances(@Group() group: GroupContext) {
    return this.intercompany.balances(group);
  }

  @Post("intercompany")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  createIntercompany(@Body() dto: CreateIntercompanyDto, @Group() group: GroupContext) {
    return this.intercompany.create(group, dto);
  }

  @Post("intercompany/:id/decision")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  decideIntercompany(
    @Param("id") id: string,
    @Body() dto: DecideIntercompanyDto,
    @Group() group: GroupContext,
  ) {
    return this.intercompany.decide(group, id, dto);
  }

  @Post("intercompany/:id/cancel")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  cancelIntercompany(@Param("id") id: string, @Group() group: GroupContext) {
    return this.intercompany.cancel(group, id);
  }

  @Post("intercompany/:id/reverse")
  @RequirePermissions(PERMISSIONS.GROUP_MANAGE)
  reverseIntercompany(
    @Param("id") id: string,
    @Body() dto: ReverseIntercompanyDto,
    @Group() group: GroupContext,
  ) {
    return this.intercompany.reverse(group, id, dto);
  }
}
