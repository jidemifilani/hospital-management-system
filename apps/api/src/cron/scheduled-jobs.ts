import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DiscoveryService } from "@nestjs/core";
import { timingSafeEqual } from "crypto";

/**
 * Where @nestjs/schedule's @Cron() keeps its options on a method. Not
 * exported from the package's index; scheduled-jobs.spec.ts fails if it moves,
 * because then no job would be found.
 */
export const CRON_METADATA = "SCHEDULE_CRON_OPTIONS";

/** How the jobs are started. See JOB_SCHEDULER in .env.example. */
export type SchedulerMode = "in-process" | "http";

export function schedulerMode(value = process.env.JOB_SCHEDULER): SchedulerMode {
  const mode = (value ?? "").trim() || "in-process";
  if (mode === "in-process" || mode === "http") return mode;
  // Read once, when the app module is defined. A typo here would otherwise
  // leave every job switched off with nothing to say so.
  throw new Error(`Unknown JOB_SCHEDULER "${mode}". Use "in-process" or "http".`);
}

export interface ScheduledJob {
  /** `Class.method`, which is also its path under /api/v1/cron/. */
  id: string;
  /** The @Cron expression. vercel.json must use the same one. */
  schedule: string;
}

/** The @Cron methods a class declares. */
export function cronJobsOf(target: abstract new (...args: never[]) => unknown): ScheduledJob[] {
  const proto = target.prototype as object;
  return Object.getOwnPropertyNames(proto).flatMap((name) => {
    if (name === "constructor") return [];
    const method: unknown = Object.getOwnPropertyDescriptor(proto, name)?.value;
    if (typeof method !== "function") return [];
    const options = Reflect.getMetadata(CRON_METADATA, method) as { cronTime?: unknown } | undefined;
    if (typeof options?.cronTime !== "string") return [];
    return [{ id: `${target.name}.${name}`, schedule: options.cronTime }];
  });
}

/**
 * Starts a scheduled job on request, for hosts that run no timers.
 *
 * On Vercel the API is a function: it runs while it answers a request and is
 * frozen or stopped in between. A @Cron timer there fires only if an instance
 * happens to be awake, and one that fires and is then frozen leaves its period
 * claimed in scheduled_job_runs with the work half done, so the job never runs
 * for that period at all. With JOB_SCHEDULER=http the timers are switched off
 * (no ScheduleModule) and the host's scheduler calls /api/v1/cron/<job>
 * instead. The request keeps the function alive until the job has finished.
 *
 * The jobs are found from their @Cron decorators, so there is no second list
 * to keep in step here. vercel.json is the one other list, and
 * scheduled-jobs.spec.ts fails if it misses a job or has its schedule wrong.
 */
@Injectable()
export class ScheduledJobsService implements OnModuleInit {
  private readonly jobs = new Map<string, () => Promise<unknown>>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    for (const wrapper of this.discovery.getProviders()) {
      const instance: unknown = wrapper.instance;
      if (!instance || typeof instance !== "object") continue;
      const type = instance.constructor as abstract new (...args: never[]) => unknown;
      for (const job of cronJobsOf(type)) {
        const methodName = job.id.slice(type.name.length + 1);
        const method = (instance as Record<string, unknown>)[methodName] as () => Promise<unknown>;
        this.jobs.set(job.id, () => method.call(instance));
      }
    }
  }

  ids(): string[] {
    return [...this.jobs.keys()].sort();
  }

  /**
   * Refuses anyone but the scheduler. Vercel sends CRON_SECRET as a bearer
   * token. With no secret set the endpoint does not exist: that is the normal
   * state on a host that runs the timers itself.
   */
  assertScheduler(authorization: string | undefined) {
    const secret = this.config.get<string>("CRON_SECRET") ?? "";
    if (secret.length < 32) throw new NotFoundException();

    const expected = Buffer.from(`Bearer ${secret}`);
    const given = Buffer.from(authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new UnauthorizedException();
    }
  }

  async run(id: string): Promise<{ job: string; outcome: unknown }> {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException(`No scheduled job called ${id}`);

    const outcome = await job();
    // A job that failed has already logged why and released its claim, so the
    // next call retries it. Answering 200 would show it in the host's cron log
    // as a success.
    if (outcome === "failed") {
      throw new InternalServerErrorException(`${id} failed; see the API log. It will be retried.`);
    }
    return { job: id, outcome };
  }
}
