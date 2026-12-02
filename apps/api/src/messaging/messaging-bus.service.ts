import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Subject } from "rxjs";
import Redis from "ioredis";

/**
 * Says that something changed. Never what.
 *
 * A message's text goes out through the ordinary API, where every read is
 * checked against who is asking. Putting it on the socket too would be a
 * second way to read messages, with its own idea of who may — and it would sit
 * in Redis in the clear on the way.
 */
export interface MessagingEvent {
  /** Staff to tell. */
  staffIds: string[];
  type: "message" | "read" | "acknowledged" | "conversation";
  conversationId: string;
}

const CHANNEL = "caresync:messaging";
const COMPLAIN_EVERY_MS = 30_000;

/**
 * Carries events between instances.
 *
 * The person sending and the person receiving may be connected to different
 * copies of the API — for about a minute at every deploy, even when only one
 * is configured. Each instance publishes to Redis and delivers what it hears.
 *
 * With Redis unreachable it delivers to its own connections only and says so.
 * Nobody loses a message: screens also refetch on a timer, so what is lost is
 * a few seconds.
 */
@Injectable()
export class MessagingBus implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MessagingBus.name);
  private publisher?: Redis;
  private subscriber?: Redis;
  private lastComplaint = 0;

  /** Everything to be delivered to connections held by this instance. */
  readonly events = new Subject<MessagingEvent>();

  constructor(private readonly config: ConfigService) {}

  onModuleInit() {
    const url = this.config.get<string>("REDIS_URL");
    if (!url) return;

    this.publisher = this.connect(url);
    this.subscriber = this.connect(url);

    this.subscriber.on("message", (channel, raw) => {
      if (channel !== CHANNEL) return;
      const event = this.parse(raw);
      if (event) this.events.next(event);
    });

    // ioredis resubscribes by itself after a reconnect; this is only the first
    // time, and it may fail if Redis is not up yet.
    this.subscriber.subscribe(CHANNEL).catch((error) => this.complain(error));
  }

  async onModuleDestroy() {
    this.events.complete();
    this.publisher?.disconnect();
    this.subscriber?.disconnect();
  }

  async publish(event: MessagingEvent) {
    if (event.staffIds.length === 0) return;

    try {
      if (this.publisher?.status !== "ready" || this.subscriber?.status !== "ready") {
        throw new Error(`Redis is ${this.publisher?.status ?? "not configured"}`);
      }
      await this.publisher.publish(CHANNEL, JSON.stringify(event));
    } catch (error) {
      this.complain(error);
      this.events.next(event);
    }
  }

  private connect(url: string) {
    const redis = new Redis(url, {
      maxRetriesPerRequest: 1,
      retryStrategy: (attempt) => Math.min(attempt * 500, 10_000),
    });
    // An unhandled "error" event stops the process.
    redis.on("error", (error) => this.complain(error));
    return redis;
  }

  /** What arrives on a shared channel is not trusted to be what was sent. */
  private parse(raw: string): MessagingEvent | null {
    try {
      const event = JSON.parse(raw) as MessagingEvent;
      return Array.isArray(event.staffIds) && typeof event.conversationId === "string"
        ? event
        : null;
    } catch {
      return null;
    }
  }

  private complain(error: unknown) {
    if (Date.now() - this.lastComplaint < COMPLAIN_EVERY_MS) return;
    this.lastComplaint = Date.now();
    this.logger.warn(
      `Messaging cannot reach Redis (${error instanceof Error ? error.message : String(error)}). ` +
        `Messages are stored and arrive, but only people connected to this instance see them at once.`,
    );
  }
}
