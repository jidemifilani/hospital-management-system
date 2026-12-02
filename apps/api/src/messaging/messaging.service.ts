import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { hasPermission, PERMISSIONS } from "@hms/config";
import type { JwtPayload } from "@hms/types";
import { PrismaService } from "../prisma/prisma.service";
import { MessagingBus } from "./messaging-bus.service";
import {
  AddMembersDto,
  CreateConversationDto,
  MAX_MEMBERS,
  SendMessageDto,
  UpdateConversationDto,
} from "./dto/messaging.dto";

/** Long enough to notice a mistake, short enough that nothing said is rewritten later. */
export const RETRACT_WINDOW_MS = 15 * 60_000;

const PAGE = 50;

const STAFF = {
  id: true,
  firstName: true,
  lastName: true,
  department: { select: { name: true } },
} as const;

const MESSAGE_INCLUDE = {
  sender: { select: STAFF },
  replyTo: {
    select: {
      id: true,
      content: true,
      retractedAt: true,
      createdAt: true,
      sender: { select: { firstName: true, lastName: true } },
    },
  },
  acknowledgements: { select: { staffId: true, acknowledgedAt: true, staff: { select: STAFF } } },
} satisfies Prisma.MessageInclude;

type MessageRow = Prisma.MessageGetPayload<{ include: typeof MESSAGE_INCLUDE }>;
type Member = {
  staffId: string;
  joinedAt: Date;
  leftAt: Date | null;
  staff: { id: string; firstName: string; lastName: string };
};

const nameOf = (s: { firstName: string; lastName: string }) => `${s.firstName} ${s.lastName}`.trim();

/** The two people in a direct conversation, in an order neither of them chose. */
export const directKeyOf = (a: string, b: string) => [a, b].sort().join(":");

@Injectable()
export class MessagingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bus: MessagingBus,
  ) {}

  // ── Who can be written to ──────────────────────────────────────────────────

  /**
   * Colleagues in this branch who can actually receive a message.
   *
   * Separate from the staff list, which needs staff:read and carries phone
   * numbers and licence details. Finding somebody to write to needs neither.
   */
  async directory(user: JwtPayload, search?: string) {
    const me = this.staffIdOf(user);
    const terms = (search ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 4);

    const people = await this.prisma.staff.findMany({
      where: {
        ...this.reachable(user.organizationId),
        id: { not: me },
        // Every word has to match something, so "ada pharm" finds Ada in
        // Pharmacy rather than everybody called Ada and everybody in Pharmacy.
        AND: terms.map((term) => ({
          OR: [
            { firstName: { contains: term, mode: "insensitive" as const } },
            { lastName: { contains: term, mode: "insensitive" as const } },
            { department: { name: { contains: term, mode: "insensitive" as const } } },
          ],
        })),
      },
      select: { ...STAFF, specialization: true },
      orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
      take: 30,
    });

    return people.map((p) => ({
      id: p.id,
      name: nameOf(p),
      department: p.department.name,
      specialization: p.specialization,
    }));
  }

  // ── Conversations ──────────────────────────────────────────────────────────

  async listConversations(user: JwtPayload) {
    const me = this.staffIdOf(user);

    const memberships = await this.prisma.conversationMember.findMany({
      where: { staffId: me, leftAt: null },
      include: {
        conversation: {
          include: {
            members: { where: { leftAt: null }, include: { staff: { select: STAFF } } },
            patient: { select: { id: true, firstName: true, lastName: true, mrn: true } },
            messages: {
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 1,
              include: { sender: { select: { id: true, firstName: true } } },
            },
          },
        },
      },
      orderBy: { conversation: { lastMessageAt: "desc" } },
      take: 200,
    });

    const unread = await this.unreadByConversation(me, memberships);
    const urgent = await this.unacknowledged(me, memberships);

    return memberships.map(({ conversation: c, ...mine }) => {
      const last = c.messages[0];
      // Somebody added yesterday does not get last week's message as a preview.
      const visible = last && last.createdAt >= mine.joinedAt ? last : undefined;

      return {
        id: c.id,
        kind: c.kind,
        title: this.titleFor(c.kind, c.title, c.members, me),
        memberCount: c.members.length,
        patient: this.patientFor(user, c.patient),
        isMuted: mine.isMuted,
        unread: unread.get(c.id) ?? 0,
        urgent: urgent.get(c.id) ?? 0,
        lastMessageAt: c.lastMessageAt,
        lastMessage: visible && {
          content: visible.retractedAt ? null : visible.content,
          retracted: visible.retractedAt !== null,
          priority: visible.priority,
          senderName: visible.sender.id === me ? "You" : visible.sender.firstName,
          createdAt: visible.createdAt,
        },
      };
    });
  }

  /** For the badge in the header, on every page. Deliberately two cheap counts. */
  async counts(user: JwtPayload) {
    // Asked by every screen, including those of somebody with no staff record.
    // They have no messages, which is an answer rather than an error.
    if (!user.staffId) return { unread: 0, urgent: 0 };

    const memberships = await this.prisma.conversationMember.findMany({
      where: { staffId: user.staffId, leftAt: null },
      select: { conversationId: true, lastReadAt: true, joinedAt: true, isMuted: true },
    });

    const unread = await this.unreadByConversation(
      user.staffId,
      memberships.filter((m) => !m.isMuted),
    );
    // A muted conversation can still be urgent. Muting says "do not tell me
    // about every message", not "do not tell me a patient is deteriorating".
    const urgent = await this.unacknowledged(user.staffId, memberships);

    const sum = (counts: Map<string, number>) => [...counts.values()].reduce((a, b) => a + b, 0);
    return { unread: sum(unread), urgent: sum(urgent) };
  }

  async createConversation(user: JwtPayload, dto: CreateConversationDto) {
    const me = this.staffIdOf(user);
    const others = [...new Set(dto.memberIds)].filter((id) => id !== me);

    if (others.length === 0) throw new BadRequestException("Choose somebody to write to");
    await this.assertReachable(user.organizationId, others);

    if (dto.kind === "DIRECT") {
      if (others.length !== 1) {
        throw new BadRequestException("A direct conversation is between two people");
      }
      if (dto.patientId) {
        // There is one direct conversation between two people, for ever. Tying
        // it to the first patient they happened to discuss would file every
        // later exchange under that patient.
        throw new BadRequestException("Start a group conversation to discuss a patient");
      }
      return this.openDirect(user, me, others[0]!);
    }

    const title = dto.title?.trim();
    if (!title) throw new BadRequestException("Give the conversation a name");
    if (dto.patientId) await this.assertPatient(user, dto.patientId);

    const conversation = await this.prisma.conversation.create({
      data: {
        kind: "GROUP",
        title,
        patientId: dto.patientId || null,
        createdById: me,
        organizationId: user.organizationId,
        members: {
          create: [me, ...others].map((staffId) => ({
            staffId,
            isOwner: staffId === me,
            organizationId: user.organizationId,
          })),
        },
      },
      select: { id: true },
    });

    await this.bus.publish({
      staffIds: [me, ...others],
      type: "conversation",
      conversationId: conversation.id,
    });
    return this.getConversation(user, conversation.id);
  }

  async getConversation(user: JwtPayload, id: string) {
    const { me, membership, conversation } = await this.open(user, id);

    return {
      id: conversation.id,
      kind: conversation.kind,
      title: this.titleFor(conversation.kind, conversation.title, conversation.members, me),
      patient: this.patientFor(user, conversation.patient),
      isMuted: membership.isMuted,
      isOwner: membership.isOwner,
      members: conversation.members
        .filter((m) => m.leftAt === null)
        .map((m) => ({
          staffId: m.staffId,
          name: nameOf(m.staff),
          department: m.staff.department.name,
          isOwner: m.isOwner,
          isYou: m.staffId === me,
        })),
    };
  }

  async updateConversation(user: JwtPayload, id: string, dto: UpdateConversationDto) {
    const { membership, conversation } = await this.open(user, id);

    if (dto.isMuted !== undefined) {
      await this.prisma.conversationMember.update({
        where: { id: membership.id },
        data: { isMuted: dto.isMuted },
      });
    }

    const title = dto.title?.trim();
    if (title) {
      if (conversation.kind === "DIRECT") {
        throw new BadRequestException("A direct conversation has no name to change");
      }
      if (!membership.isOwner) {
        throw new ForbiddenException("Only the person who started it can rename it");
      }
      await this.prisma.conversation.update({
        where: { id },
        data: { title },
      });
      await this.announce(conversation.members, id, "conversation");
    }

    return this.getConversation(user, id);
  }

  // ── Members ────────────────────────────────────────────────────────────────

  async addMembers(user: JwtPayload, id: string, dto: AddMembersDto) {
    const { membership, conversation } = await this.open(user, id);

    if (conversation.kind === "DIRECT") {
      throw new BadRequestException(
        "A direct conversation is private to two people. Start a group conversation instead.",
      );
    }
    if (!membership.isOwner) {
      throw new ForbiddenException("Only the person who started it can add people");
    }

    const present = new Set(conversation.members.filter((m) => !m.leftAt).map((m) => m.staffId));
    const joining = dto.staffIds.filter((staffId) => !present.has(staffId));
    if (present.size + joining.length > MAX_MEMBERS) {
      throw new BadRequestException(`A conversation can have ${MAX_MEMBERS} people at most`);
    }
    await this.assertReachable(user.organizationId, joining);

    for (const staffId of joining) {
      // Rejoining starts again from now: what was said while somebody was out
      // of the conversation was said without them.
      await this.prisma.conversationMember.upsert({
        where: { conversationId_staffId: { conversationId: id, staffId } },
        create: { conversationId: id, staffId, organizationId: user.organizationId },
        update: { leftAt: null, joinedAt: new Date(), lastReadAt: null, isMuted: false },
      });
    }

    await this.bus.publish({
      staffIds: [...present, ...joining],
      type: "conversation",
      conversationId: id,
    });
    return this.getConversation(user, id);
  }

  /** Removes somebody, or lets somebody leave. */
  async removeMember(user: JwtPayload, id: string, staffId: string) {
    const { me, membership, conversation } = await this.open(user, id);

    if (conversation.kind === "DIRECT") {
      throw new BadRequestException("A direct conversation cannot be left. Mute it instead.");
    }
    if (staffId !== me && !membership.isOwner) {
      throw new ForbiddenException("Only the person who started it can remove somebody");
    }

    const remaining = conversation.members.filter((m) => !m.leftAt && m.staffId !== staffId);
    const leaving = conversation.members.find((m) => !m.leftAt && m.staffId === staffId);
    if (!leaving) throw new NotFoundException("They are not in this conversation");

    await this.prisma.$transaction(async (tx) => {
      await tx.conversationMember.update({
        where: { id: leaving.id },
        data: { leftAt: new Date(), isOwner: false },
      });

      // Somebody has to be able to add and remove people. Whoever has been
      // there longest inherits it, rather than nobody.
      if (leaving.isOwner && !remaining.some((m) => m.isOwner) && remaining.length) {
        const heir = [...remaining].sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime())[0]!;
        await tx.conversationMember.update({ where: { id: heir.id }, data: { isOwner: true } });
      }
    });

    await this.bus.publish({
      staffIds: [...remaining.map((m) => m.staffId), staffId],
      type: "conversation",
      conversationId: id,
    });
    return { removed: true };
  }

  // ── Messages ───────────────────────────────────────────────────────────────

  /** Newest last, a page at a time. */
  async listMessages(user: JwtPayload, id: string, before?: string) {
    const { me, membership, conversation } = await this.open(user, id);

    const cursor = before
      ? await this.prisma.message.findFirst({
          where: { id: before, conversationId: id },
          select: { id: true, createdAt: true },
        })
      : null;

    const rows = await this.prisma.message.findMany({
      where: {
        conversationId: id,
        createdAt: { gte: membership.joinedAt },
        // By time and then id: two messages can share a millisecond, and a
        // cursor on time alone would skip one of them.
        ...(cursor && {
          OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ],
        }),
      },
      include: MESSAGE_INCLUDE,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: PAGE + 1,
    });

    const hasMore = rows.length > PAGE;
    const page = rows.slice(0, PAGE).reverse();
    return {
      hasMore,
      messages: page.map((m) => this.present(m, me, conversation.members, membership.joinedAt)),
    };
  }

  async send(user: JwtPayload, id: string, dto: SendMessageDto) {
    const { me, membership, conversation } = await this.open(user, id);

    const content = dto.content.trim();
    if (!content) throw new BadRequestException("Write something first");

    if (dto.replyToId) {
      const target = await this.prisma.message.findFirst({
        where: {
          id: dto.replyToId,
          conversationId: id,
          createdAt: { gte: membership.joinedAt },
        },
        select: { id: true },
      });
      if (!target) throw new NotFoundException("The message being replied to was not found");
    }

    const row = await this.store(user, me, id, content, dto);

    // Sending is reading: somebody who has just answered has seen what they
    // answered, and should not be told they have unread messages here.
    await this.prisma.conversationMember.update({
      where: { id: membership.id },
      data: { lastReadAt: row.createdAt },
    });
    await this.prisma.conversation.update({
      where: { id },
      data: { lastMessageAt: row.createdAt },
    });

    await this.announce(conversation.members, id, "message");
    return this.present(row, me, conversation.members, membership.joinedAt);
  }

  async markRead(user: JwtPayload, id: string, messageId: string) {
    const { membership, me } = await this.open(user, id);

    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId: id },
      select: { createdAt: true },
    });
    if (!message) throw new NotFoundException("Message not found");

    // Up to the message that was shown, not up to now: one that arrives while
    // this request is on its way has not been seen by anybody. And never
    // backwards, which an older tab would otherwise do.
    await this.prisma.conversationMember.updateMany({
      where: {
        id: membership.id,
        OR: [{ lastReadAt: null }, { lastReadAt: { lt: message.createdAt } }],
      },
      data: { lastReadAt: message.createdAt },
    });

    await this.bus.publish({ staffIds: [me], type: "read", conversationId: id });
    return { read: true };
  }

  /** "I have seen this", for a message that asked to be told so. */
  async acknowledge(user: JwtPayload, messageId: string) {
    const { message, me, membership, conversation } = await this.openMessage(user, messageId);

    if (message.priority !== "URGENT") {
      throw new BadRequestException("This message does not ask to be acknowledged");
    }
    if (message.senderId === me) {
      throw new BadRequestException("You sent this message");
    }
    if (message.retractedAt) {
      throw new BadRequestException("This message has been taken back");
    }

    await this.prisma.messageAcknowledgement.upsert({
      where: { messageId_staffId: { messageId, staffId: me } },
      create: { messageId, staffId: me, organizationId: user.organizationId },
      // The first time is the one that counts. Pressing it again must not make
      // it look as though the message was seen later than it was.
      update: {},
    });

    await this.announce(conversation.members, conversation.id, "acknowledged");
    const row = await this.prisma.message.findUniqueOrThrow({
      where: { id: messageId },
      include: MESSAGE_INCLUDE,
    });
    return this.present(row, me, conversation.members, membership.joinedAt);
  }

  /**
   * Takes a message back, for everybody.
   *
   * It stops being shown, but the row stays. What was written about a patient
   * and then withdrawn can be exactly what an inquiry needs to know, and only
   * a deliberate act against the database should be able to lose it.
   */
  async retract(user: JwtPayload, messageId: string) {
    const { message, me, conversation } = await this.openMessage(user, messageId);

    if (message.senderId !== me) {
      throw new ForbiddenException("Only the person who sent a message can take it back");
    }
    if (message.retractedAt) return { retracted: true };
    if (Date.now() - message.createdAt.getTime() > RETRACT_WINDOW_MS) {
      throw new BadRequestException("A message can only be taken back in its first 15 minutes");
    }

    await this.prisma.message.update({
      where: { id: messageId },
      data: { retractedAt: new Date() },
    });
    await this.announce(conversation.members, conversation.id, "message");
    return { retracted: true };
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private staffIdOf(user: JwtPayload): string {
    if (!user.staffId) {
      throw new ForbiddenException(
        "Your account has no staff record in this branch, so it cannot send or receive messages",
      );
    }
    return user.staffId;
  }

  /**
   * The one way into a conversation.
   *
   * Being in it is the only thing that grants access, so every method starts
   * here. Not a member and no such conversation give the same answer: an
   * administrator is not entitled to know which conversations exist.
   */
  private async open(user: JwtPayload, id: string) {
    const me = this.staffIdOf(user);

    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id,
        organizationId: user.organizationId,
        members: { some: { staffId: me, leftAt: null } },
      },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true, mrn: true } },
        members: { include: { staff: { select: STAFF } }, orderBy: { joinedAt: "asc" } },
      },
    });
    const membership = conversation?.members.find((m) => m.staffId === me && m.leftAt === null);
    if (!conversation || !membership) throw new NotFoundException("Conversation not found");

    return { me, membership, conversation };
  }

  private async openMessage(user: JwtPayload, messageId: string) {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, organizationId: user.organizationId },
      select: {
        id: true,
        conversationId: true,
        senderId: true,
        priority: true,
        createdAt: true,
        retractedAt: true,
      },
    });
    if (!message) throw new NotFoundException("Message not found");

    const opened = await this.open(user, message.conversationId).catch(() => null);
    if (!opened || message.createdAt < opened.membership.joinedAt) {
      throw new NotFoundException("Message not found");
    }
    return { message, ...opened };
  }

  /** Writes the message, or finds it if this browser already sent it. */
  private async store(
    user: JwtPayload,
    me: string,
    conversationId: string,
    content: string,
    dto: SendMessageDto,
  ): Promise<MessageRow> {
    try {
      return await this.prisma.message.create({
        data: {
          conversationId,
          senderId: me,
          content,
          priority: dto.priority || "NORMAL",
          clientId: dto.clientId,
          replyToId: dto.replyToId || null,
          organizationId: user.organizationId,
        },
        include: MESSAGE_INCLUDE,
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
        throw error;
      }
      const sent = await this.prisma.message.findFirst({
        where: { senderId: me, clientId: dto.clientId, conversationId },
        include: MESSAGE_INCLUDE,
      });
      // The id was used in some other conversation, so this is not a retry.
      if (!sent) throw new BadRequestException("Could not send that. Please try again.");
      return sent;
    }
  }

  private async openDirect(user: JwtPayload, me: string, other: string) {
    const directKey = directKeyOf(me, other);
    const where = { organizationId_directKey: { organizationId: user.organizationId, directKey } };

    const existing = await this.prisma.conversation.findUnique({ where, select: { id: true } });
    if (existing) return this.getConversation(user, existing.id);

    try {
      const { id } = await this.prisma.conversation.create({
        data: {
          kind: "DIRECT",
          directKey,
          createdById: me,
          organizationId: user.organizationId,
          members: {
            create: [me, other].map((staffId) => ({
              staffId,
              organizationId: user.organizationId,
            })),
          },
        },
        select: { id: true },
      });
      return this.getConversation(user, id);
    } catch (error) {
      // The other person opened it at the same moment. Theirs will do.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const theirs = await this.prisma.conversation.findUniqueOrThrow({
          where,
          select: { id: true },
        });
        return this.getConversation(user, theirs.id);
      }
      throw error;
    }
  }

  private reachable(organizationId: string) {
    return {
      organizationId,
      isActive: true,
      deletedAt: null,
      user: {
        status: "ACTIVE" as const,
        deletedAt: null,
        memberships: { some: { organizationId, isActive: true } },
      },
    } satisfies Prisma.StaffWhereInput;
  }

  private async assertReachable(organizationId: string, staffIds: string[]) {
    const found = await this.prisma.staff.count({
      where: { ...this.reachable(organizationId), id: { in: staffIds } },
    });
    if (found !== new Set(staffIds).size) {
      throw new BadRequestException("Somebody you chose can no longer receive messages here");
    }
  }

  private async assertPatient(user: JwtPayload, patientId: string) {
    if (!hasPermission(user.role, PERMISSIONS.PATIENTS_READ)) {
      throw new ForbiddenException("You cannot link a patient to a conversation");
    }
    const patient = await this.prisma.patient.findFirst({
      where: { id: patientId, organizationId: user.organizationId, deletedAt: null },
      select: { id: true },
    });
    if (!patient) throw new NotFoundException("Patient not found");
  }

  /** Who the conversation is about, for those entitled to know. */
  private patientFor(
    user: JwtPayload,
    patient: { id: string; firstName: string; lastName: string; mrn: string } | null,
  ) {
    if (!patient || !hasPermission(user.role, PERMISSIONS.PATIENTS_READ)) return null;
    return { id: patient.id, name: nameOf(patient), mrn: patient.mrn };
  }

  private titleFor(kind: string, title: string | null, members: Member[], me: string) {
    if (kind === "GROUP") return title ?? "Conversation";
    const other = members.find((m) => m.staffId !== me);
    return other ? nameOf(other.staff) : "Conversation";
  }

  private announce(
    members: { staffId: string; leftAt: Date | null }[],
    conversationId: string,
    type: "message" | "acknowledged" | "conversation",
  ) {
    return this.bus.publish({
      staffIds: members.filter((m) => m.leftAt === null).map((m) => m.staffId),
      type,
      conversationId,
    });
  }

  private present(m: MessageRow, me: string, members: Member[], since: Date) {
    const retracted = m.retractedAt !== null;
    const seen = new Set(m.acknowledgements.map((a) => a.staffId));

    // Everybody who was there to be told and has not left since. Somebody
    // added afterwards was never asked.
    const asked = members.filter(
      (member) =>
        member.staffId !== m.senderId && member.leftAt === null && member.joinedAt <= m.createdAt,
    );

    // A quoted message from before this person joined is not theirs to read.
    const quoted = m.replyTo && m.replyTo.createdAt >= since ? m.replyTo : null;

    return {
      id: m.id,
      clientId: m.clientId,
      conversationId: m.conversationId,
      content: retracted ? null : m.content,
      retracted,
      priority: m.priority,
      createdAt: m.createdAt,
      isMine: m.senderId === me,
      canRetract:
        m.senderId === me &&
        !retracted &&
        Date.now() - m.createdAt.getTime() < RETRACT_WINDOW_MS,
      sender: {
        id: m.sender.id,
        name: nameOf(m.sender),
        department: m.sender.department.name,
      },
      replyTo: quoted && {
        id: quoted.id,
        content: quoted.retractedAt ? null : quoted.content,
        senderName: nameOf(quoted.sender),
      },
      acknowledgement:
        m.priority === "URGENT" && !retracted
          ? {
              mine: seen.has(me),
              needed: m.senderId !== me && asked.some((a) => a.staffId === me) && !seen.has(me),
              by: m.acknowledgements.map((a) => ({
                name: nameOf(a.staff),
                at: a.acknowledgedAt,
              })),
              awaiting: asked.filter((a) => !seen.has(a.staffId)).map((a) => nameOf(a.staff)),
            }
          : null,
    };
  }

  private async unreadByConversation(
    me: string,
    memberships: { conversationId: string; lastReadAt: Date | null; joinedAt: Date }[],
  ) {
    if (memberships.length === 0) return new Map<string, number>();

    const counts = await this.prisma.message.groupBy({
      by: ["conversationId"],
      where: {
        senderId: { not: me },
        retractedAt: null,
        OR: memberships.map((m) => ({
          conversationId: m.conversationId,
          createdAt: m.lastReadAt ? { gt: m.lastReadAt } : { gte: m.joinedAt },
        })),
      },
      _count: { _all: true },
    });
    return new Map(counts.map((c) => [c.conversationId, c._count._all]));
  }

  private async unacknowledged(
    me: string,
    memberships: { conversationId: string; joinedAt: Date }[],
  ) {
    if (memberships.length === 0) return new Map<string, number>();

    const counts = await this.prisma.message.groupBy({
      by: ["conversationId"],
      where: {
        senderId: { not: me },
        priority: "URGENT",
        retractedAt: null,
        acknowledgements: { none: { staffId: me } },
        OR: memberships.map((m) => ({
          conversationId: m.conversationId,
          createdAt: { gte: m.joinedAt },
        })),
      },
      _count: { _all: true },
    });
    return new Map(counts.map((c) => [c.conversationId, c._count._all]));
  }
}
