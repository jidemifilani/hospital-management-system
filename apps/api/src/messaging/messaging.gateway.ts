import { Logger, OnModuleDestroy } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { OnGatewayConnection, OnGatewayInit, WebSocketGateway, WebSocketServer } from "@nestjs/websockets";
import type { Server, Socket } from "socket.io";
import type { Subscription } from "rxjs";
import { hasPermission, PERMISSIONS } from "@hms/config";
import type { JwtPayload } from "@hms/types";
import { StaffSessionService } from "../auth/staff-session.service";
import { MessagingBus } from "./messaging-bus.service";

const roomOf = (staffId: string) => `staff:${staffId}`;

/** Read when a connection is made: the environment is not loaded at import. */
const allowedOrigins = () =>
  (process.env.CORS_ORIGINS ?? "http://localhost:3000").split(",").map((o) => o.trim());

/**
 * Tells connected browsers that a conversation changed.
 *
 * One way only. There is nothing a client can send that does anything, so
 * there is nothing here to validate, throttle or audit: every action goes
 * through the HTTP API, which already does all three.
 *
 * The path is under /api so that a proxy routing that prefix to this process
 * carries the socket too.
 */
@WebSocketGateway({
  path: "/api/v1/realtime",
  serveClient: false,
  maxHttpBufferSize: 10_000,
  cors: {
    origin: (
      origin: string | undefined,
      done: (error: Error | null, allow?: boolean) => void,
    ) => done(null, !origin || allowedOrigins().includes(origin)),
    credentials: false,
  },
})
export class MessagingGateway implements OnGatewayInit, OnGatewayConnection, OnModuleDestroy {
  private readonly logger = new Logger(MessagingGateway.name);
  private subscription?: Subscription;

  @WebSocketServer()
  private readonly server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly sessions: StaffSessionService,
    private readonly bus: MessagingBus,
  ) {}

  afterInit(server: Server) {
    // Refused at the handshake rather than disconnected afterwards: a socket
    // that was never accepted cannot have been told anything.
    server.use((socket, next) => {
      this.authenticate(socket)
        .then((ok) => next(ok ? undefined : new Error("unauthorized")))
        .catch(() => next(new Error("unauthorized")));
    });

    this.subscription = this.bus.events.subscribe(({ staffIds, type, conversationId }) => {
      this.server.to(staffIds.map(roomOf)).emit("changed", { type, conversationId });
    });
  }

  handleConnection(socket: Socket) {
    const { staffId, expiresAt } = socket.data as { staffId: string; expiresAt: number };
    void socket.join(roomOf(staffId));

    // A socket outlives the token it was opened with, and an access token is
    // meant to be good for fifteen minutes. When it ends the browser is sent
    // round again with a fresh one, which is also when somebody whose access
    // has been taken away stops hearing anything.
    const timer = setTimeout(() => socket.disconnect(true), Math.max(0, expiresAt - Date.now()));
    socket.once("disconnect", () => clearTimeout(timer));
  }

  onModuleDestroy() {
    this.subscription?.unsubscribe();
  }

  private async authenticate(socket: Socket): Promise<boolean> {
    const token: unknown = socket.handshake.auth?.token;
    if (typeof token !== "string") return false;

    let payload: JwtPayload;
    try {
      payload = this.jwt.verify<JwtPayload>(token);
    } catch {
      return false;
    }

    const session = await this.sessions.resolve(payload);
    if (!session?.staffId || !hasPermission(session.role, PERMISSIONS.MESSAGES_READ)) return false;

    socket.data = { staffId: session.staffId, expiresAt: (payload.exp ?? 0) * 1000 };
    this.logger.debug(`Messaging socket opened for ${session.staffId}`);
    return true;
  }
}
