import type { Request } from "express";
import { Controller, Get, Req } from "@nestjs/common";
import { ApiTags, ApiOperation } from "@nestjs/swagger";
import { PrismaService } from "../prisma/prisma.service";

@ApiTags("health")
@Controller({ path: "health", version: "1" })
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: "Health check — confirms API and DB connectivity" })
  async check() {
    const dbStart = Date.now();
    await this.prisma.$queryRaw`SELECT 1`;
    return {
      status: "ok",
      timestamp: new Date().toISOString(),
      uptime: Math.floor(process.uptime()),
      db: { status: "ok", latencyMs: Date.now() - dbStart },
    };
  }

  /**
   * The address this process believes the caller has.
   *
   * Rate limits and the audit trail depend on it, and on a managed host it is
   * easy to get wrong in either direction and impossible to see. Open this
   * from a browser after deploying: it should be your own public address. If
   * it is the host's, TRUST_PROXY_HOPS is too low; if you can change it by
   * sending an X-Forwarded-For header, it is too high. It only ever tells a
   * caller their own address.
   */
  @Get("whoami")
  @ApiOperation({ summary: "The caller's own address, as the API sees it" })
  whoami(@Req() req: Request) {
    return { ip: req.ip, trustedHops: Number(process.env.TRUST_PROXY_HOPS ?? 0) || 0 };
  }
}
