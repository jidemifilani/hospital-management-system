import "reflect-metadata";
import { readdirSync, readFileSync } from "fs";
import { join, relative } from "path";
import { NotFoundException, UnauthorizedException, InternalServerErrorException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DiscoveryService } from "@nestjs/core";
import { Cron } from "@nestjs/schedule";
import { cronJobsOf, schedulerMode, ScheduledJob, ScheduledJobsService } from "./scheduled-jobs";

const SRC = join(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts") ? [full] : [];
  });
}

/** Every @Cron in the source, found by loading each file that uses one. */
function everyJob(): { jobs: ScheduledJob[]; decorators: number } {
  const jobs: ScheduledJob[] = [];
  let decorators = 0;
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    const uses = text.match(/^\s*@Cron\(/gm)?.length ?? 0;
    if (uses === 0 || relative(SRC, file).startsWith("cron")) continue;
    decorators += uses;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const exported = require(file) as Record<string, unknown>;
    for (const value of Object.values(exported)) {
      if (typeof value === "function") {
        jobs.push(...cronJobsOf(value as abstract new (...args: never[]) => unknown));
      }
    }
  }
  return { jobs, decorators };
}

describe("scheduled jobs on a host without timers", () => {
  const { jobs, decorators } = everyJob();
  const vercel = JSON.parse(readFileSync(join(SRC, "..", "vercel.json"), "utf8")) as {
    crons: { path: string; schedule: string }[];
  };

  it("finds every @Cron in the source", () => {
    // A job on an unexported class, or one whose metadata moved, would be
    // missing from both lists below and so from the host's scheduler.
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs).toHaveLength(decorators);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(jobs.length);
  });

  it("vercel.json calls every job on the schedule its @Cron declares, and nothing else", () => {
    const declared = jobs.map((j) => ({ path: `/api/v1/cron/${j.id}`, schedule: j.schedule }));
    const sort = (list: { path: string }[]) => [...list].sort((a, b) => a.path.localeCompare(b.path));
    expect(sort(vercel.crons)).toEqual(sort(declared));
  });
});

describe("JOB_SCHEDULER", () => {
  it("defaults to the in-process timers", () => {
    expect(schedulerMode(undefined)).toBe("in-process");
    expect(schedulerMode("")).toBe("in-process");
    expect(schedulerMode("http")).toBe("http");
  });

  it("refuses a value it does not know, rather than running no jobs at all", () => {
    expect(() => schedulerMode("vercel")).toThrow(/Unknown JOB_SCHEDULER/);
  });
});

describe("ScheduledJobsService", () => {
  const SECRET = "s".repeat(40);

  class Nightly {
    calls = 0;
    outcome: "ran" | "failed" = "ran";
    @Cron("0 1 * * *")
    async sweep() {
      this.calls++;
      return this.outcome;
    }
  }

  function service(secret?: string) {
    const nightly = new Nightly();
    const discovery = { getProviders: () => [{ instance: nightly }, { instance: undefined }] };
    const config = { get: (key: string) => (key === "CRON_SECRET" ? secret : undefined) };
    const jobs = new ScheduledJobsService(
      discovery as unknown as DiscoveryService,
      config as unknown as ConfigService,
    );
    jobs.onModuleInit();
    return { jobs, nightly };
  }

  it("does not exist where no secret is set", () => {
    const { jobs } = service(undefined);
    expect(() => jobs.assertScheduler(`Bearer ${SECRET}`)).toThrow(NotFoundException);
    expect(() => service("short").jobs.assertScheduler("Bearer short")).toThrow(NotFoundException);
  });

  it("refuses a caller without the secret", () => {
    const { jobs } = service(SECRET);
    expect(() => jobs.assertScheduler(undefined)).toThrow(UnauthorizedException);
    expect(() => jobs.assertScheduler(`Bearer ${SECRET}x`)).toThrow(UnauthorizedException);
    expect(() => jobs.assertScheduler(SECRET)).toThrow(UnauthorizedException);
    expect(() => jobs.assertScheduler(`Bearer ${SECRET}`)).not.toThrow();
  });

  it("runs the job it is asked for, once", async () => {
    const { jobs, nightly } = service(SECRET);
    expect(jobs.ids()).toEqual(["Nightly.sweep"]);
    await expect(jobs.run("Nightly.sweep")).resolves.toEqual({ job: "Nightly.sweep", outcome: "ran" });
    expect(nightly.calls).toBe(1);
  });

  it("answers 404 for a job that does not exist", async () => {
    const { jobs } = service(SECRET);
    await expect(jobs.run("Nightly.constructor")).rejects.toThrow(NotFoundException);
  });

  it("reports a failed job as a failure, so the host's cron log shows it", async () => {
    const { jobs, nightly } = service(SECRET);
    nightly.outcome = "failed";
    await expect(jobs.run("Nightly.sweep")).rejects.toThrow(InternalServerErrorException);
  });
});
