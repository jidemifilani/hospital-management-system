import { Prisma } from "@prisma/client";
import { PERMISSIONS, ROLE_PERMISSIONS, hasPermission } from "@hms/config";
import { ENCRYPTED_FIELDS } from "../common/crypto/encrypted-fields";
import { directKeyOf, MessagingService, RETRACT_WINDOW_MS } from "./messaging.service";

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 9, minutes));
const staff = (id: string) => ({
  id,
  firstName: id.toUpperCase(),
  lastName: "X",
  department: { name: "Ward" },
});

const user = (staffId: string | null, role = "NURSE") =>
  ({ sub: `u-${staffId}`, staffId, role, organizationId: "org" }) as never;

const member = (staffId: string, extra: object = {}) => ({
  id: `m-${staffId}`,
  staffId,
  isOwner: false,
  isMuted: false,
  lastReadAt: null as Date | null,
  joinedAt: at(0),
  leftAt: null as Date | null,
  staff: staff(staffId),
  ...extra,
});

const message = (extra: object = {}) => ({
  id: "msg",
  clientId: "c1",
  conversationId: "conv",
  senderId: "ada",
  content: "BP 80/50, please review bed 4",
  priority: "NORMAL",
  createdAt: at(10),
  retractedAt: null as Date | null,
  sender: staff("ada"),
  replyTo: null,
  acknowledgements: [],
  ...extra,
});

function setup(
  options: {
    kind?: string;
    members?: ReturnType<typeof member>[];
    message?: ReturnType<typeof message> | null;
    patient?: object | null;
  } = {},
) {
  const members = options.members ?? [member("ada", { isOwner: true }), member("ben"), member("cyn")];
  const conversation = {
    id: "conv",
    kind: options.kind ?? "GROUP",
    title: "Ward 3",
    patient: options.patient ?? null,
    members,
  };

  const prisma = {
    conversation: {
      // Answers as the database would: only to somebody who is in it.
      findFirst: jest.fn(({ where }) => {
        const me = where.members.some.staffId;
        return Promise.resolve(members.some((m) => m.staffId === me && !m.leftAt) ? conversation : null);
      }),
      findUnique: jest.fn().mockResolvedValue(null),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: "conv" }),
      create: jest.fn().mockResolvedValue({ id: "conv" }),
      update: jest.fn(),
    },
    conversationMember: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      upsert: jest.fn(),
    },
    message: {
      findFirst: jest.fn().mockResolvedValue(options.message === undefined ? message() : options.message),
      findMany: jest.fn().mockResolvedValue([]),
      findUniqueOrThrow: jest.fn(() => Promise.resolve(options.message ?? message())),
      create: jest.fn(({ data }) =>
        Promise.resolve(message({ ...data, sender: staff(data.senderId), createdAt: new Date() })),
      ),
      update: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    messageAcknowledgement: { upsert: jest.fn() },
    staff: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn(({ where }) => Promise.resolve(where.id.in.length)),
    },
    patient: { findFirst: jest.fn().mockResolvedValue({ id: "pat" }) },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((work) => work(prisma));
  const bus = { publish: jest.fn().mockResolvedValue(undefined) };
  return { prisma, bus, service: new MessagingService(prisma as never, bus as never) };
}

const send = (extra: object = {}) => ({ content: "hello", clientId: "c1", ...extra }) as never;

describe("being in a conversation is what grants access to it", () => {
  const doors: [string, (s: MessagingService, who: never) => Promise<unknown>][] = [
    ["open it", (s, who) => s.getConversation(who, "conv")],
    ["read its messages", (s, who) => s.listMessages(who, "conv")],
    ["send to it", (s, who) => s.send(who, "conv", send())],
    ["rename it", (s, who) => s.updateConversation(who, "conv", { title: "x" })],
    ["mark it read", (s, who) => s.markRead(who, "conv", "msg")],
    ["add people to it", (s, who) => s.addMembers(who, "conv", { staffIds: ["zoe"] })],
    ["remove people from it", (s, who) => s.removeMember(who, "conv", "ben")],
    ["acknowledge in it", (s, who) => s.acknowledge(who, "msg")],
    ["take a message back", (s, who) => s.retract(who, "msg")],
  ];

  it.each(doors)("somebody outside cannot %s", async (_what, door) => {
    const { service } = setup();
    await expect(door(service, user("zoe"))).rejects.toMatchObject({ status: 404 });
  });

  it.each(doors)("nor can an administrator %s", async (_what, door) => {
    const { service } = setup();
    await expect(door(service, user("boss", "SUPER_ADMIN"))).rejects.toMatchObject({ status: 404 });
  });

  it.each(doors)("nor can somebody who has left %s", async (_what, door) => {
    const { service } = setup({ members: [member("ada"), member("zoe", { leftAt: at(5) })] });
    await expect(door(service, user("zoe"))).rejects.toMatchObject({ status: 404 });
  });

  it.each(doors)("nor can an account with no staff record %s", async (_what, door) => {
    const { service } = setup();
    await expect(door(service, user(null))).rejects.toMatchObject({ status: expect.any(Number) });
  });
});

describe("what somebody who joined later can see", () => {
  const late = [member("ada"), member("zoe", { joinedAt: at(30) })];

  it("starts when they joined", async () => {
    const { service, prisma } = setup({ members: late });
    await service.listMessages(user("zoe"), "conv");
    expect(prisma.message.findMany.mock.calls[0][0].where).toMatchObject({
      conversationId: "conv",
      createdAt: { gte: at(30) },
    });
  });

  it("does not include an older message quoted in a newer one", async () => {
    const { service, prisma } = setup({ members: late });
    prisma.message.findMany.mockResolvedValue([
      message({
        createdAt: at(40),
        replyTo: { id: "old", content: "secret", retractedAt: null, createdAt: at(10), sender: staff("ada") },
      }),
    ]);
    const { messages } = await service.listMessages(user("zoe"), "conv");
    expect(messages[0]!.replyTo).toBeNull();
  });

  it("cannot be widened by acknowledging something older", async () => {
    const { service } = setup({ members: late, message: message({ priority: "URGENT", createdAt: at(10) }) });
    await expect(service.acknowledge(user("zoe"), "msg")).rejects.toMatchObject({ status: 404 });
  });

  it("starts again from now when they are added back", async () => {
    const { service, prisma } = setup({
      members: [member("ada", { isOwner: true }), member("zoe", { leftAt: at(5) })],
    });
    await service.addMembers(user("ada"), "conv", { staffIds: ["zoe"] });
    expect(prisma.conversationMember.upsert.mock.calls[0][0].update).toMatchObject({
      leftAt: null,
      joinedAt: expect.any(Date),
      lastReadAt: null,
    });
  });
});

describe("sending", () => {
  it("stores it, moves the conversation up, and tells everybody in it", async () => {
    const { service, prisma, bus } = setup();
    await service.send(user("ada"), "conv", send());

    expect(prisma.message.create.mock.calls[0][0].data).toMatchObject({
      conversationId: "conv",
      senderId: "ada",
      organizationId: "org",
      priority: "NORMAL",
    });
    expect(prisma.conversation.update).toHaveBeenCalled();
    expect(bus.publish).toHaveBeenCalledWith({
      staffIds: ["ada", "ben", "cyn"],
      type: "message",
      conversationId: "conv",
    });
  });

  it("never puts what was said on the socket", async () => {
    const { service, bus } = setup();
    await service.send(user("ada"), "conv", send({ content: "HIV positive" }));
    expect(JSON.stringify(bus.publish.mock.calls)).not.toContain("HIV");
  });

  it("does not tell somebody who has left", async () => {
    const { service, bus } = setup({
      members: [member("ada"), member("ben"), member("cyn", { leftAt: at(5) })],
    });
    await service.send(user("ada"), "conv", send());
    expect(bus.publish.mock.calls[0][0].staffIds).toEqual(["ada", "ben"]);
  });

  it("treats an untouched optional field as absent, not as a value", async () => {
    const { service, prisma } = setup();
    await service.send(user("ada"), "conv", send({ priority: "", replyToId: "" }));
    expect(prisma.message.create.mock.calls[0][0].data).toMatchObject({
      priority: "NORMAL",
      replyToId: null,
    });

    await service.createConversation(user("ada"), {
      kind: "GROUP", title: "x", memberIds: ["ben"], patientId: "",
    } as never);
    expect(prisma.conversation.create.mock.calls[0][0].data.patientId).toBeNull();
  });

  it.each(["", "   ", "\n\t"])("refuses a message with nothing in it (%j)", async (content) => {
    const { service } = setup();
    await expect(service.send(user("ada"), "conv", send({ content }))).rejects.toMatchObject({ status: 400 });
  });

  const duplicate = () =>
    new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" });

  it("sends once however many times the browser tries", async () => {
    const { service, prisma } = setup({ message: message({ id: "first" }) });
    prisma.message.create.mockRejectedValue(duplicate());
    await expect(service.send(user("ada"), "conv", send())).resolves.toMatchObject({ id: "first" });
  });

  it("does not hand back a message from another conversation as though it were this one", async () => {
    const { service, prisma } = setup({ message: null });
    prisma.message.create.mockRejectedValue(duplicate());
    await expect(service.send(user("ada"), "conv", send())).rejects.toMatchObject({ status: 400 });
    expect(prisma.message.findFirst.mock.calls[0][0].where).toMatchObject({ conversationId: "conv" });
  });

  it("only replies to something in the same conversation", async () => {
    const { service, prisma } = setup({ message: null });
    await expect(
      service.send(user("ada"), "conv", send({ replyToId: "elsewhere" })),
    ).rejects.toMatchObject({ status: 404 });
    expect(prisma.message.findFirst.mock.calls[0][0].where).toMatchObject({
      id: "elsewhere",
      conversationId: "conv",
    });
    expect(prisma.message.create).not.toHaveBeenCalled();
  });
});

describe("an urgent message", () => {
  const urgent = (extra: object = {}) => message({ priority: "URGENT", ...extra });

  it("asks everybody who was there, and not whoever sent it", async () => {
    const { service } = setup({ message: urgent() });
    const seen = await service.acknowledge(user("ben"), "msg");
    expect(seen.acknowledgement).toMatchObject({ awaiting: ["BEN X", "CYN X"] });
  });

  it("does not ask somebody added afterwards, or who has since left", async () => {
    const { service } = setup({
      message: urgent(),
      members: [
        member("ada"),
        member("ben"),
        member("late", { joinedAt: at(20) }),
        member("gone", { leftAt: at(12) }),
      ],
    });
    const seen = await service.acknowledge(user("ben"), "msg");
    expect(seen.acknowledgement!.awaiting).toEqual(["BEN X"]);
  });

  it("keeps the first time somebody saw it, however often they press", async () => {
    const { service, prisma } = setup({ message: urgent() });
    await service.acknowledge(user("ben"), "msg");
    expect(prisma.messageAcknowledgement.upsert.mock.calls[0][0].update).toEqual({});
  });

  it.each([
    ["an ordinary message", message(), "ben"],
    ["your own", urgent(), "ada"],
    ["one that was taken back", urgent({ retractedAt: at(11) }), "ben"],
  ])("cannot be acknowledged when it is %s", async (_what, found, who) => {
    const { service, prisma } = setup({ message: found });
    await expect(service.acknowledge(user(who), "msg")).rejects.toMatchObject({ status: 400 });
    expect(prisma.messageAcknowledgement.upsert).not.toHaveBeenCalled();
  });

  it("counts in the badge even in a conversation that is muted", async () => {
    const { service, prisma } = setup();
    prisma.conversationMember.findMany.mockResolvedValue([
      { conversationId: "conv", lastReadAt: null, joinedAt: at(0), isMuted: true },
    ]);
    prisma.message.groupBy.mockResolvedValue([{ conversationId: "conv", _count: { _all: 1 } }]);
    expect(await service.counts(user("ben"))).toEqual({ unread: 0, urgent: 1 });
  });
});

describe("taking a message back", () => {
  const recent = (extra: object = {}) => message({ createdAt: new Date(Date.now() - 60_000), ...extra });

  it("hides it and keeps it", async () => {
    const { service, prisma } = setup({ message: recent() });
    await service.retract(user("ada"), "msg");
    // What was written about a patient and withdrawn may be exactly what an
    // inquiry needs, so only when it was withdrawn changes.
    expect(prisma.message.update).toHaveBeenCalledWith({
      where: { id: "msg" },
      data: { retractedAt: expect.any(Date) },
    });
  });

  it("is only for whoever sent it", async () => {
    const { service, prisma } = setup({ message: recent() });
    await expect(service.retract(user("ben"), "msg")).rejects.toMatchObject({ status: 403 });
    expect(prisma.message.update).not.toHaveBeenCalled();
  });

  it("is only for a while", async () => {
    const { service, prisma } = setup({
      message: message({ createdAt: new Date(Date.now() - RETRACT_WINDOW_MS - 1000) }),
    });
    await expect(service.retract(user("ada"), "msg")).rejects.toMatchObject({ status: 400 });
    expect(prisma.message.update).not.toHaveBeenCalled();
  });

  it("stops its text being sent to anybody, quoted or not", async () => {
    const { service, prisma } = setup();
    prisma.message.findMany.mockResolvedValue([
      message({ retractedAt: at(11) }),
      message({
        id: "reply",
        content: "on my way",
        createdAt: at(12),
        replyTo: { id: "msg", content: "BP 80/50", retractedAt: at(11), createdAt: at(10), sender: staff("ada") },
      }),
    ]);
    const { messages } = await service.listMessages(user("ben"), "conv");
    expect(JSON.stringify(messages)).not.toContain("80/50");
  });
});

describe("marking as read", () => {
  it("goes up to what was shown, not to now, and never backwards", async () => {
    const { service, prisma } = setup({ message: message({ createdAt: at(10) }) });
    await service.markRead(user("ben"), "conv", "msg");
    expect(prisma.conversationMember.updateMany).toHaveBeenCalledWith({
      where: { id: "m-ben", OR: [{ lastReadAt: null }, { lastReadAt: { lt: at(10) } }] },
      data: { lastReadAt: at(10) },
    });
  });

  it("is told only to the person who read it", async () => {
    const { service, bus } = setup();
    await service.markRead(user("ben"), "conv", "msg");
    expect(bus.publish.mock.calls[0][0].staffIds).toEqual(["ben"]);
  });
});

describe("starting a conversation", () => {
  const create = (dto: object, who = user("ada"), extra = {}) => {
    const s = setup(extra);
    return { ...s, done: s.service.createConversation(who, dto as never) };
  };

  it("gives two people one direct conversation, whoever opens it", () => {
    expect(directKeyOf("ada", "ben")).toBe(directKeyOf("ben", "ada"));
  });

  it("uses the other person's when both opened it at once", async () => {
    const s = setup({ kind: "DIRECT", members: [member("ada"), member("ben")] });
    s.prisma.conversation.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" }),
    );
    await expect(
      s.service.createConversation(user("ada"), { kind: "DIRECT", memberIds: ["ben"] } as never),
    ).resolves.toMatchObject({ id: "conv" });
  });

  it.each([
    ["with nobody", { kind: "DIRECT", memberIds: ["ada"] }],
    ["direct, with two people", { kind: "DIRECT", memberIds: ["ben", "cyn"] }],
    ["direct, about a patient", { kind: "DIRECT", memberIds: ["ben"], patientId: "pat" }],
    ["as a group with no name", { kind: "GROUP", memberIds: ["ben"], title: "  " }],
  ])("is refused %s", async (_what, dto) => {
    const { done, prisma } = create(dto);
    await expect(done).rejects.toMatchObject({ status: 400 });
    expect(prisma.conversation.create).not.toHaveBeenCalled();
  });

  it("is refused with somebody who cannot receive messages here", async () => {
    const s = setup();
    s.prisma.staff.count.mockResolvedValue(0);
    await expect(
      s.service.createConversation(user("ada"), { kind: "DIRECT", memberIds: ["ben"] } as never),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("only counts people who are active, with an account, in this branch", async () => {
    const { done, prisma } = create({ kind: "GROUP", title: "x", memberIds: ["ben"] });
    await done;
    expect(prisma.staff.count.mock.calls[0][0].where).toMatchObject({
      organizationId: "org",
      isActive: true,
      deletedAt: null,
      user: { status: "ACTIVE", memberships: { some: { organizationId: "org", isActive: true } } },
    });
  });
});

describe("a conversation about a patient", () => {
  const patient = { id: "pat", firstName: "Ngozi", lastName: "Eze", mrn: "HMS-1" };

  it("can be started by somebody who may see patients", async () => {
    const { service, prisma } = setup();
    await service.createConversation(user("ada", "NURSE"), {
      kind: "GROUP",
      title: "x",
      memberIds: ["ben"],
      patientId: "pat",
    } as never);
    expect(prisma.conversation.create.mock.calls[0][0].data.patientId).toBe("pat");
  });

  it("cannot be started by somebody who may not", async () => {
    const { service, prisma } = setup();
    await expect(
      service.createConversation(user("ada", "HR_OFFICER"), {
        kind: "GROUP",
        title: "x",
        memberIds: ["ben"],
        patientId: "pat",
      } as never),
    ).rejects.toMatchObject({ status: 403 });
    expect(prisma.conversation.create).not.toHaveBeenCalled();
  });

  it("names the patient only to those who may know", async () => {
    const { service } = setup({ patient });
    expect((await service.getConversation(user("ben", "DOCTOR"), "conv")).patient).toMatchObject({
      name: "Ngozi Eze",
    });
    expect((await service.getConversation(user("ben", "HR_OFFICER"), "conv")).patient).toBeNull();
  });
});

describe("who runs a group conversation", () => {
  it.each<[string, (s: MessagingService) => Promise<unknown>]>([
    ["add people", (s) => s.addMembers(user("ben"), "conv", { staffIds: ["zoe"] })],
    ["remove people", (s) => s.removeMember(user("ben"), "conv", "cyn")],
    ["rename it", (s) => s.updateConversation(user("ben"), "conv", { title: "x" })],
  ])("only its owner can %s", async (_what, act) => {
    const { service } = setup();
    await expect(act(service)).rejects.toMatchObject({ status: 403 });
  });

  it("anybody may leave", async () => {
    const { service } = setup();
    await expect(service.removeMember(user("ben"), "conv", "ben")).resolves.toEqual({ removed: true });
  });

  it("passes to whoever has been there longest when the owner leaves", async () => {
    const { service, prisma } = setup({
      members: [
        member("ada", { isOwner: true }),
        member("new", { joinedAt: at(30) }),
        member("old", { joinedAt: at(1) }),
      ],
    });
    await service.removeMember(user("ada"), "conv", "ada");
    expect(prisma.conversationMember.update).toHaveBeenLastCalledWith({
      where: { id: "m-old" },
      data: { isOwner: true },
    });
  });

  it.each<[string, (s: MessagingService) => Promise<unknown>]>([
    ["joined by a third person", (s) => s.addMembers(user("ada"), "conv", { staffIds: ["zoe"] })],
    ["left", (s) => s.removeMember(user("ada"), "conv", "ada")],
    ["renamed", (s) => s.updateConversation(user("ada"), "conv", { title: "x" })],
  ])("a direct one cannot be %s", async (_what, act) => {
    const { service } = setup({
      kind: "DIRECT",
      members: [member("ada", { isOwner: true }), member("ben")],
    });
    await expect(act(service)).rejects.toMatchObject({ status: 400 });
  });

  it("has a limit, counted with those already in it", async () => {
    const { service } = setup({
      members: [member("ada", { isOwner: true }), ...Array.from({ length: 98 }, (_, i) => member(`s${i}`))],
    });
    await expect(
      service.addMembers(user("ada"), "conv", { staffIds: ["x", "y"] }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("the badge", () => {
  it("is nothing, rather than an error, for somebody with no staff record", async () => {
    const { service, prisma } = setup();
    expect(await service.counts(user(null))).toEqual({ unread: 0, urgent: 0 });
    expect(prisma.conversationMember.findMany).not.toHaveBeenCalled();
  });

  it("does not count your own messages or ones that were taken back", async () => {
    const { service, prisma } = setup();
    prisma.conversationMember.findMany.mockResolvedValue([
      { conversationId: "conv", lastReadAt: at(5), joinedAt: at(0), isMuted: false },
    ]);
    await service.counts(user("ben"));
    expect(prisma.message.groupBy.mock.calls[0][0].where).toMatchObject({
      senderId: { not: "ben" },
      retractedAt: null,
      OR: [{ conversationId: "conv", createdAt: { gt: at(5) } }],
    });
  });
});

describe("what messaging depends on elsewhere", () => {
  it("is stored encrypted", () => {
    expect(ENCRYPTED_FIELDS.Message).toContain("content");
  });

  it("reaches every member of staff, whatever their job", () => {
    for (const role of Object.keys(ROLE_PERMISSIONS)) {
      expect(hasPermission(role, PERMISSIONS.MESSAGES_READ)).toBe(true);
      expect(hasPermission(role, PERMISSIONS.MESSAGES_SEND)).toBe(true);
    }
  });
});
