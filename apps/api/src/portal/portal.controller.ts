import {
  Controller, Get, Post, Body, Query,
  UseGuards, ParseIntPipe, DefaultValuePipe,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { IsString, IsDateString, IsOptional } from "class-validator";
import { PortalService } from "./portal.service";
import { Throttle } from "@nestjs/throttler";
import { PatientAuthGuard } from "../common/guards/patient-auth.guard";
import { LoginThrottlerGuard } from "../common/guards/login-throttler.guard";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import type { JwtPayload } from "@hms/types";

class PatientLoginDto {
  @IsString() phone: string;
  @IsDateString() dateOfBirth: string;
  /** Which hospital, for somebody registered at more than one. */
  @IsOptional() @IsString() organizationId?: string;
}

// The same limit staff sign-in has, resolved per request for the same reason.
const loginLimit = () => Number(process.env.LOGIN_RATE_LIMIT ?? 10);
const loginTtlMs = () => Number(process.env.LOGIN_RATE_TTL_MS ?? 15 * 60_000);

@ApiTags("portal")
@Controller("portal")
export class PortalController {
  constructor(private readonly portal: PortalService) {}

  // A date of birth is a weak password: there are about thirty-six thousand of
  // them. The limit is what makes guessing one impractical.
  @Post("auth/login")
  @UseGuards(LoginThrottlerGuard)
  @Throttle({ default: { limit: loginLimit, ttl: loginTtlMs } })
  login(@Body() dto: PatientLoginDto) {
    return this.portal.login(dto.phone, dto.dateOfBirth, dto.organizationId);
  }

  @Get("profile")
  @UseGuards(PatientAuthGuard)
  getProfile(@CurrentUser() user: JwtPayload) {
    return this.portal.getProfile(user.sub);
  }

  @Get("appointments")
  @UseGuards(PatientAuthGuard)
  getAppointments(
    @CurrentUser() user: JwtPayload,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query("limit", new DefaultValuePipe(10), ParseIntPipe) limit: number,
  ) {
    return this.portal.getAppointments(user.sub, page, Math.min(limit, 50));
  }

  @Get("lab-results")
  @UseGuards(PatientAuthGuard)
  getLabResults(@CurrentUser() user: JwtPayload) {
    return this.portal.getLabResults(user.sub);
  }

  @Get("prescriptions")
  @UseGuards(PatientAuthGuard)
  getPrescriptions(@CurrentUser() user: JwtPayload) {
    return this.portal.getPrescriptions(user.sub);
  }

  @Get("invoices")
  @UseGuards(PatientAuthGuard)
  getInvoices(@CurrentUser() user: JwtPayload) {
    return this.portal.getInvoices(user.sub);
  }

  @Get("health-summary")
  @UseGuards(PatientAuthGuard)
  getHealthSummary(@CurrentUser() user: JwtPayload) {
    return this.portal.getEmrSummary(user.sub);
  }
}
