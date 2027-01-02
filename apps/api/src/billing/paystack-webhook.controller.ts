import {
  BadRequestException, Body, Controller, Headers, HttpCode, HttpStatus, Post, RawBodyRequest, Req,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { BillingService } from "./billing.service";
import { PaystackService } from "./paystack.service";

/**
 * Where Paystack reports a payment.
 *
 * It has a controller of its own because Paystack has no staff sign-in. Inside
 * BillingController the class-level guards answered every notice with a 401,
 * before its signature was even looked at, so an invoice paid online was never
 * marked as paid. What proves a notice is genuine is the HMAC, checked below.
 */
@ApiTags("billing")
@Controller("billing/webhooks")
export class PaystackWebhookController {
  constructor(
    private readonly billing: BillingService,
    private readonly paystack: PaystackService,
  ) {}

  /**
   * Deliberately an `any` body, and the one in the API that should stay that
   * way.
   *
   * Paystack decides this shape, not us, and sends more fields than we read.
   * The global pipe runs with `whitelist` and `forbidNonWhitelisted`, so a DTO
   * here would strip or reject a perfectly good callback and lose the payment
   * it was telling us about. Authenticity comes from the HMAC over the raw
   * body, checked below, which is a stronger guarantee than any field check:
   * a forged payload fails the signature whatever its shape.
   *
   * It answers 200 rather than Nest's usual 201 for a POST: Paystack takes
   * anything but a 200 as a failure and goes on sending the notice.
   */
  @Post("paystack")
  @HttpCode(HttpStatus.OK)
  async paystackWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers("x-paystack-signature") signature: string,
    @Body() body: any,
  ) {
    const raw = req.rawBody?.toString() ?? JSON.stringify(body);
    if (!this.paystack.verifyWebhookSignature(raw, signature)) {
      throw new BadRequestException("Invalid webhook signature");
    }
    return this.billing.handlePaystackWebhook(body);
  }
}
