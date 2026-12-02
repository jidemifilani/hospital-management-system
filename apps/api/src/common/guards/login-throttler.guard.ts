import { Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";

/**
 * Rate-limits sign-in attempts per account rather than per IP address.
 *
 * Every staff login reaches the API from the web server's single address, so a
 * per-IP limit would either be too loose to stop a brute-force attempt or
 * tight enough that one busy morning locks out the whole hospital. Tracking
 * the submitted email confines the limit to the account actually under attack.
 * The patient portal signs in by phone number and is tracked the same way.
 *
 * The address is still part of the key, so the same attacker cannot spray one
 * password across many accounts without also filling their own bucket.
 *
 * It is req.ip, and never the X-Forwarded-For header read directly. That
 * header is whatever the caller typed: while this read it, thirty wrong
 * passwords in a row went through a limit of ten simply by sending a different
 * made-up address with each one. Express derives req.ip from the header only
 * as far as the proxies counted by TRUST_PROXY_HOPS, which a caller cannot add
 * to.
 *
 * Successful sign-ins consume the budget too, because the throttler counts
 * requests rather than outcomes. Ten per quarter hour is far above what a
 * person does and far below what guessing a password needs.
 */
@Injectable()
export class LoginThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, any>): Promise<string> {
    const given = req.body?.email ?? req.body?.phone;
    const account = typeof given === "string" ? given.trim().toLowerCase() : "unknown";
    return `login:${account}:${req.ip}`;
  }

  protected override async getErrorMessage(): Promise<string> {
    return "Too many sign-in attempts. Please wait a few minutes and try again.";
  }
}
