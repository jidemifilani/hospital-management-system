import { Module } from "@nestjs/common";
import { DiscoveryModule } from "@nestjs/core";
import { CronController } from "./cron.controller";
import { ScheduledJobsService } from "./scheduled-jobs";

@Module({
  imports: [DiscoveryModule],
  controllers: [CronController],
  providers: [ScheduledJobsService],
})
export class CronModule {}
