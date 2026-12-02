import {
  Controller,
  Post,
  Body,
  Req,
  HttpCode,
  HttpStatus,
  UseGuards,
  Get,
} from "@nestjs/common";
import { Request } from "express";
import { Throttle } from "@nestjs/throttler";
import { LoginThrottlerGuard } from "../common/guards/login-throttler.guard";
import { AuthService } from "./auth.service";
import { LoginDto } from "./dto/login.dto";
import { SwitchOrganizationDto } from "./dto/switch-organization.dto";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { JwtAuthGuard } from "../common/guards/jwt-auth.guard";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import type { JwtPayload } from "@hms/types";

/**
 * Ten attempts per account per quarter hour: enough for a mistyped password on
 * a busy ward, far too few to guess one.
 *
 * Both are resolved per request rather than read at import time, so a value in
 * `.env` is picked up — ConfigModule has not populated process.env yet when
 * this file is first loaded. A test or CI environment can raise the limit
 * without weakening the shipped default, because the whole suite signs in as
 * one account.
 */
const loginLimit = () => Number(process.env.LOGIN_RATE_LIMIT ?? 10);
const loginTtlMs = () => Number(process.env.LOGIN_RATE_TTL_MS ?? 15 * 60_000);

@Controller("auth")
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post("login")
  @UseGuards(LoginThrottlerGuard)
  @Throttle({ default: { limit: loginLimit, ttl: loginTtlMs } })
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @Req() req: Request) {
    // req.ip, never the X-Forwarded-For header itself: the header is whatever
    // the caller typed. Express works req.ip out from it only as far as the
    // proxies it has been told to trust. See TRUST_PROXY_HOPS.
    return this.authService.login(dto, req.ip, req.headers["user-agent"]);
  }

  @Post("refresh")
  @HttpCode(HttpStatus.OK)
  async refresh(@Body("refreshToken") token: string) {
    return this.authService.refreshTokens(token);
  }

  @Post("logout")
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Body("refreshToken") token: string) {
    await this.authService.logout(token);
  }

  @UseGuards(JwtAuthGuard)
  @Get("me")
  me(@CurrentUser() user: JwtPayload) {
    return user;
  }

  /** The branches the signed-in person may work in. */
  @UseGuards(JwtAuthGuard)
  @Get("branches")
  branches(@CurrentUser() user: JwtPayload) {
    return this.authService.branchesFor(user.sub, user.organizationId);
  }

  @UseGuards(JwtAuthGuard)
  @Post("switch-branch")
  @HttpCode(HttpStatus.OK)
  switchBranch(
    @Body() dto: SwitchOrganizationDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
  ) {
    return this.authService.switchOrganization(
      user.sub,
      dto.organizationId,
      dto.refreshToken,
      req.ip,
      req.headers["user-agent"],
    );
  }

  /**
   * Limited like sign-in, because it answers whether a password is right. The
   * application-wide guard applies it, and counts by person once signed in.
   */
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: loginLimit, ttl: loginTtlMs } })
  @Post("change-password")
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(@Body() dto: ChangePasswordDto, @CurrentUser() user: JwtPayload) {
    await this.authService.changePassword(user.sub, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("mfa/setup")
  setupMfa(@CurrentUser() user: JwtPayload) {
    return this.authService.setupMfa(user.sub);
  }

  @UseGuards(JwtAuthGuard)
  @Post("mfa/enable")
  @HttpCode(HttpStatus.NO_CONTENT)
  async enableMfa(@CurrentUser() user: JwtPayload, @Body("code") code: string) {
    await this.authService.enableMfa(user.sub, code);
  }
}
