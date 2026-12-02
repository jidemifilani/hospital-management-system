import { Injectable, ExecutionContext } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { ThrottlerGuard } from "@nestjs/throttler";

/** Routes that own their own throttling and must not also be limited by IP. */
const SELF_THROTTLED = [/\/auth\/login$/];

/**
 * The application-wide limit: per person when signed in, per address when not.
 *
 * A hospital reaches this API from one public address, so a limit per address
 * is a limit on the whole building. On a managed host it is worse still: until
 * the proxy in front is trusted, every request from everywhere appears to come
 * from that proxy. Somebody signed in is counted as themselves instead.
 *
 * The token is verified, not merely decoded. A limit keyed on an unverified
 * claim is no limit: the caller would write a different name in each request.
 *
 * It deliberately steps aside on sign-in, for staff and for patients. Both
 * this guard and the route's own LoginThrottlerGuard read the same @Throttle
 * metadata, so without this the strict per-account login limit was *also*
 * applied per IP — and because every staff login arrives from the web server's
 * single address, ten bad attempts against one account locked out everybody.
 */
@Injectable()
export class GlobalThrottlerGuard extends ThrottlerGuard {
  private readonly jwt = new JwtService({});

  protected override async getTracker(req: Record<string, any>): Promise<string> {
    const header = req.headers?.authorization;
    const token =
      typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : null;
    const secret = process.env.JWT_ACCESS_SECRET;

    if (token && secret) {
      try {
        const { sub } = this.jwt.verify<{ sub?: string }>(token, { secret });
        if (sub) return `user:${sub}`;
      } catch {
        // Not a token of ours, or expired. Counted by address like anyone else.
      }
    }
    return req.ip;
  }

  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    if (await super.shouldSkip(context)) return true;

    const { req } = this.getRequestResponse(context);
    const path: string = req.route?.path ?? req.url ?? "";
    return SELF_THROTTLED.some((rule) => rule.test(path.split("?")[0] ?? ""));
  }
}
