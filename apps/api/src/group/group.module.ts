import { Module } from "@nestjs/common";
import { AccountingModule } from "../accounting/accounting.module";
import { GroupController } from "./group.controller";
import { GroupService } from "./group.service";
import { ConsolidationService } from "./consolidation.service";
import { IntercompanyService } from "./intercompany.service";
import { GroupAccessGuard, GroupAccessService } from "./group-access";

@Module({
  imports: [AccountingModule],
  controllers: [GroupController],
  providers: [
    GroupService,
    ConsolidationService,
    IntercompanyService,
    GroupAccessService,
    GroupAccessGuard,
  ],
})
export class GroupModule {}
