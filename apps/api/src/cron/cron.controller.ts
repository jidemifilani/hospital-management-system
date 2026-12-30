import { Controller, Get, Headers, Param } from "@nestjs/common";
import { ScheduledJobsService } from "./scheduled-jobs";

/** GET /api/v1/cron/:job, called by Vercel Cron. See ScheduledJobsService. */
@Controller("cron")
export class CronController {
  constructor(private readonly jobs: ScheduledJobsService) {}

  @Get(":job")
  run(@Param("job") job: string, @Headers("authorization") authorization?: string) {
    this.jobs.assertScheduler(authorization);
    return this.jobs.run(job);
  }
}
