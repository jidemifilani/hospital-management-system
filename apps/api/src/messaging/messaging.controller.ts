import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { PERMISSIONS } from "@hms/config";
import type { JwtPayload } from "@hms/types";
import { JwtAuthGuard } from "../common/guards/jwt-auth.guard";
import { PermissionsGuard } from "../common/guards/permissions.guard";
import { RequirePermissions } from "../common/decorators/permissions.decorator";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import { MessagingService } from "./messaging.service";
import {
  AddMembersDto,
  CreateConversationDto,
  MarkReadDto,
  SendMessageDto,
  UpdateConversationDto,
} from "./dto/messaging.dto";

@ApiTags("messages")
@Controller("messages")
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class MessagingController {
  constructor(private readonly messaging: MessagingService) {}

  @Get("counts")
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  counts(@CurrentUser() user: JwtPayload) {
    return this.messaging.counts(user);
  }

  @Get("directory")
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  directory(@CurrentUser() user: JwtPayload, @Query("search") search?: string) {
    return this.messaging.directory(user, search);
  }

  @Get("conversations")
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  list(@CurrentUser() user: JwtPayload) {
    return this.messaging.listConversations(user);
  }

  @Post("conversations")
  @RequirePermissions(PERMISSIONS.MESSAGES_SEND)
  create(@Body() dto: CreateConversationDto, @CurrentUser() user: JwtPayload) {
    return this.messaging.createConversation(user, dto);
  }

  @Get("conversations/:id")
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  get(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.messaging.getConversation(user, id);
  }

  @Patch("conversations/:id")
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  update(
    @Param("id") id: string,
    @Body() dto: UpdateConversationDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.messaging.updateConversation(user, id, dto);
  }

  @Post("conversations/:id/members")
  @RequirePermissions(PERMISSIONS.MESSAGES_SEND)
  addMembers(
    @Param("id") id: string,
    @Body() dto: AddMembersDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.messaging.addMembers(user, id, dto);
  }

  @Delete("conversations/:id/members/:staffId")
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  removeMember(
    @Param("id") id: string,
    @Param("staffId") staffId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.messaging.removeMember(user, id, staffId);
  }

  @Get("conversations/:id/messages")
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  messages(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Query("before") before?: string,
  ) {
    return this.messaging.listMessages(user, id, before);
  }

  @Post("conversations/:id/messages")
  @RequirePermissions(PERMISSIONS.MESSAGES_SEND)
  send(@Param("id") id: string, @Body() dto: SendMessageDto, @CurrentUser() user: JwtPayload) {
    return this.messaging.send(user, id, dto);
  }

  @Post("conversations/:id/read")
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  markRead(@Param("id") id: string, @Body() dto: MarkReadDto, @CurrentUser() user: JwtPayload) {
    return this.messaging.markRead(user, id, dto.messageId);
  }

  @Post(":id/acknowledge")
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.MESSAGES_READ)
  acknowledge(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.messaging.acknowledge(user, id);
  }

  @Delete(":id")
  @RequirePermissions(PERMISSIONS.MESSAGES_SEND)
  retract(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.messaging.retract(user, id);
  }
}
