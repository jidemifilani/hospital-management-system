export interface ConversationSummary {
  id: string;
  kind: "DIRECT" | "GROUP";
  title: string;
  memberCount: number;
  patient: PatientRef | null;
  isMuted: boolean;
  unread: number;
  urgent: number;
  lastMessageAt: string;
  lastMessage?: {
    content: string | null;
    retracted: boolean;
    priority: "NORMAL" | "URGENT";
    senderName: string;
    createdAt: string;
  };
}

export interface PatientRef {
  id: string;
  name: string;
  mrn: string;
}

export interface Conversation {
  id: string;
  kind: "DIRECT" | "GROUP";
  title: string;
  patient: PatientRef | null;
  isMuted: boolean;
  isOwner: boolean;
  members: {
    staffId: string;
    name: string;
    department: string;
    isOwner: boolean;
    isYou: boolean;
  }[];
}

export interface Message {
  id: string;
  clientId: string;
  conversationId: string;
  content: string | null;
  retracted: boolean;
  priority: "NORMAL" | "URGENT";
  createdAt: string;
  isMine: boolean;
  canRetract: boolean;
  sender: { id: string; name: string; department: string };
  replyTo: { id: string; content: string | null; senderName: string } | null;
  acknowledgement: {
    mine: boolean;
    needed: boolean;
    by: { name: string; at: string }[];
    awaiting: string[];
  } | null;
}

export interface MessagePage {
  hasMore: boolean;
  messages: Message[];
}

export interface Colleague {
  id: string;
  name: string;
  department: string;
  specialization: string | null;
}

export interface MessageCounts {
  unread: number;
  urgent: number;
}

export const MAX_MESSAGE_LENGTH = 4000;

export const keys = {
  counts: ["messages", "counts"] as const,
  conversations: ["messages", "conversations"] as const,
  conversation: (id: string) => ["messages", "conversation", id] as const,
  thread: (id: string) => ["messages", "thread", id] as const,
  directory: (search: string) => ["messages", "directory", search] as const,
};

/**
 * An id for a message that has not been sent yet.
 *
 * Not crypto.randomUUID: browsers only offer it on https and on localhost, and
 * a hospital trying this out on its own network is on neither.
 */
export function newClientId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const time = new Intl.DateTimeFormat("en-NG", { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat("en-NG", { weekday: "long", day: "numeric", month: "long" });
const short = new Intl.DateTimeFormat("en-NG", { day: "2-digit", month: "short" });

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const isToday = (d: Date) => dayKey(d) === dayKey(new Date());
const isYesterday = (d: Date) => dayKey(d) === dayKey(new Date(Date.now() - 86_400_000));

export const formatTime = (iso: string) => time.format(new Date(iso));

/** "09:14" today, "Yesterday", or a date: what a list has room for. */
export function formatWhen(iso: string): string {
  const d = new Date(iso);
  return isToday(d) ? time.format(d) : isYesterday(d) ? "Yesterday" : short.format(d);
}

export function formatDay(iso: string): string {
  const d = new Date(iso);
  return isToday(d) ? "Today" : isYesterday(d) ? "Yesterday" : day.format(d);
}

export const sameDay = (a: string, b: string) => dayKey(new Date(a)) === dayKey(new Date(b));

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
