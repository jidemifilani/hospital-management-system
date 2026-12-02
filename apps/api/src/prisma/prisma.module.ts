import { Global, Module } from "@nestjs/common";
import { PrismaService } from "./prisma.service";
import { PrimaryOrganizationService } from "../common/tenancy/primary-organization.service";

@Global()
@Module({
  providers: [PrismaService, PrimaryOrganizationService],
  exports: [PrismaService, PrimaryOrganizationService],
})
export class PrismaModule {}
