import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which hospital the current request is acting for.
 *
 * Every service already filters by organizationId, by hand. That was enough
 * while a deployment held one hospital, because a query that forgot could only
 * ever find that hospital's rows. With two, every forgotten filter is one
 * hospital's patients on another's screen, and there were dozens of lookups by
 * id alone. So the organisation is carried here instead, and PrismaService
 * applies it to every query whether or not the service remembered.
 *
 * Three states, and the difference between the last two matters:
 *
 *   { organizationId }   inside a request from a signed-in member of staff or
 *                        a patient. Every query is confined to that hospital.
 *   "unscoped"           code that has said, by name, why it must see more
 *                        than one hospital: consolidation, sign-in.
 *   nothing              outside any request: scheduled jobs, startup, the
 *                        public website. Not confined, and each of those has
 *                        to choose its own organisation.
 */
type Scope = { organizationId: string } | { unscoped: string };

const storage = new AsyncLocalStorage<Scope>();

/** The organisation every query is confined to, or null when none applies. */
export function currentOrganizationId(): string | null {
  const scope = storage.getStore();
  return scope && "organizationId" in scope ? scope.organizationId : null;
}

/** Runs `work` confined to one organisation. */
export function runInOrganization<T>(organizationId: string, work: () => T): T {
  return storage.run({ organizationId }, work);
}

/**
 * Runs `work` with no confinement, and says why.
 *
 * The reason is not decoration: this is the one door out of the isolation
 * everything else depends on, so `tenant-scope.spec.ts` lists every file
 * allowed to call it and fails when another appears.
 *
 * `work` is awaited inside the scope rather than returned from it. A Prisma
 * query does nothing until something awaits it, so handing the promise back
 * would run it after the scope had already closed.
 */
export function runUnscoped<T>(reason: string, work: () => Promise<T>): Promise<T> {
  return storage.run({ unscoped: reason }, async () => await work());
}
