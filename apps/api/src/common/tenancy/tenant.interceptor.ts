import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import { Observable } from "rxjs";
import { runInOrganization } from "./tenant-context";

/**
 * Confines everything a request does to the hospital it is signed in to.
 *
 * Registered globally and first, so it wraps the audit and logging
 * interceptors as well as the handler. Guards run before any interceptor,
 * which is why the sign-in strategies are unconfined: they are what decides
 * which hospital this is.
 *
 * Staff and patient tokens both carry organizationId. A request with neither
 * — sign-in, the public site, the payment webhook — is left unconfined.
 */
@Injectable()
export class TenantInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== "http") return next.handle();

    const request = context.switchToHttp().getRequest();
    const organizationId: unknown = request.user?.organizationId;
    if (typeof organizationId !== "string" || organizationId === "") return next.handle();

    // The browser says which branch the page in front of somebody belongs to.
    // Two tabs share one session, so switching branch in one moves the other
    // as well — with its half-filled form still on the screen. Saving it would
    // put a patient in the wrong hospital with nothing to show for it.
    //
    // Only ever a refusal. Which branch is acted in comes from the token.
    const shown: unknown = request.headers?.["x-branch"];
    if (typeof shown === "string" && shown !== "" && shown !== organizationId) {
      throw new ConflictException({
        statusCode: 409,
        error: "BranchChanged",
        message: "You switched to another branch in another tab. Reload this page to continue.",
      });
    }

    // Subscribed inside the scope, not merely created inside it: an observable
    // does nothing until subscribed, so building one here and returning it
    // would run the handler with no confinement at all.
    return new Observable((subscriber) =>
      runInOrganization(organizationId, () => next.handle().subscribe(subscriber)),
    );
  }
}
