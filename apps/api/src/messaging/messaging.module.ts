import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { MessagingController } from "./messaging.controller";
import { MessagingService } from "./messaging.service";
import { MessagingGateway } from "./messaging.gateway";
import { MessagingBus } from "./messaging-bus.service";

@Module({
  imports: [AuthModule],
  controllers: [MessagingController],
  providers: [MessagingService, MessagingGateway, MessagingBus],
})
export class MessagingModule {}
