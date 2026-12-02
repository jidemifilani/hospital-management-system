import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";

/**
 * The hospital the public website and shop belong to.
 *
 * Both used to take whichever organisation the database returned first, with
 * no order asked for. With one hospital that is always right. With two it is
 * whatever Postgres happens to return, which changes when a row is updated —
 * so the public site would one day simply become the other hospital's.
 *
 * PRIMARY_ORG_SLUG names it. Unset, it is the first hospital ever created,
 * which is the same answer every single-hospital deployment had before.
 */
@Injectable()
export class PrimaryOrganizationService {
  constructor(private readonly prisma: PrismaService) {}

  async get() {
    const slug = process.env.PRIMARY_ORG_SLUG?.trim();
    const select = { id: true, name: true, siteContent: true, siteTheme: true } as const;

    if (slug) {
      return this.prisma.organization.findFirst({ where: { slug, isActive: true }, select });
    }
    return this.prisma.organization.findFirst({
      where: { isActive: true },
      orderBy: { createdAt: "asc" },
      select,
    });
  }
}
