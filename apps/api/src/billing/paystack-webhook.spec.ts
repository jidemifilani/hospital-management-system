import "reflect-metadata";
import { createHmac } from "node:crypto";
import { BadRequestException, HttpStatus } from "@nestjs/common";
import { GUARDS_METADATA, HTTP_CODE_METADATA } from "@nestjs/common/constants";
import { Decimal } from "@prisma/client/runtime/library";
import { BillingController } from "./billing.controller";
import { BillingService } from "./billing.service";
import { PaystackService } from "./paystack.service";
import { PaystackWebhookController } from "./paystack-webhook.controller";

/**
 * A patient who pays online has to end up with a paid invoice.
 *
 * They did not. The route sat behind the staff guards, so Paystack's notices
 * got a 401. Behind that, the payment named a user where the table wants a
 * member of staff, so it would have failed on the foreign key. And behind
 * that, nothing told the ledger. Each of those is held here.
 */

const SECRET = "sk_test_not_a_real_key";
const handler = PaystackWebhookController.prototype.paystackWebhook;

const notice = (over: Record<string, unknown> = {}) => ({
  event: "charge.success",
  data: {
    reference: "INV-1-ABC",
    amount: 500_000, // kobo
    channel: "card",
    metadata: { invoice_id: "inv-1" },
    ...over,
  },
});

function build(
  opts: { staff?: { id: string; userId: string; isActive?: boolean }[]; seen?: boolean } = {},
) {
  const staff = opts.staff ?? [{ id: "staff-1", userId: "user-1" }];
  const invoice = {
    id: "inv-1",
    organizationId: "org-1",
    createdById: "user-1",
    status: "ISSUED",
    total: new Decimal(5000),
    amountPaid: new Decimal(0),
  };

  const prisma = {
    invoice: {
      findFirst: jest.fn().mockResolvedValue(invoice),
      update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...invoice, ...data })),
    },
    payment: {
      findFirst: jest.fn().mockResolvedValue(opts.seen ? { id: "pay-0" } : null),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: "pay-1", ...data })),
    },
    staff: {
      // Honour the filters, or this could not tell a user id from a staff id.
      findFirst: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(
          staff.find((s) =>
            where.OR
              ? where.OR.some((o: any) => (o.id ? o.id === s.id : o.userId === s.userId))
              : (s.isActive ?? true) === where.isActive,
          ) ?? null,
        ),
      ),
    },
    $transaction: jest.fn().mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const events = { emit: jest.fn() };
  const config = { get: (key: string, fallback?: string) => (key === "PAYSTACK_SECRET_KEY" ? SECRET : fallback) };

  const paystack = new PaystackService(config as any);
  const billing = new BillingService(prisma as any, paystack, config as any, events as any);
  const controller = new PaystackWebhookController(billing, paystack);

  const send = (body: object, signature?: string) => {
    const raw = JSON.stringify(body);
    const signed = signature ?? createHmac("sha512", SECRET).update(raw).digest("hex");
    return controller.paystackWebhook({ rawBody: Buffer.from(raw) } as any, signed, body);
  };
  return { send, prisma, events };
}

describe("the Paystack webhook", () => {
  it("can be reached without a staff sign-in", () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PaystackWebhookController)).toBeUndefined();
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toBeUndefined();
    // And the rest of billing has not been opened along with it.
    expect(Reflect.getMetadata(GUARDS_METADATA, BillingController)).toHaveLength(2);
  });

  it("answers 200, the only answer Paystack counts as received", () => {
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(HttpStatus.OK);
  });

  it("refuses a notice whose signature is wrong", async () => {
    const { send, prisma } = build();
    await expect(send(notice(), "00")).rejects.toThrow(BadRequestException);
    expect(prisma.payment.create).not.toHaveBeenCalled();
  });

  it("marks the invoice as paid and credits the payment to a member of staff, not a user", async () => {
    const { send, prisma } = build();
    await expect(send(notice())).resolves.toEqual({ received: true });

    const { data } = prisma.payment.create.mock.calls[0][0];
    expect(data.receivedById).toBe("staff-1");
    expect(Number(data.amount)).toBe(5000);
    expect(prisma.invoice.update.mock.calls[0][0].data.status).toBe("PAID");
  });

  it("tells the ledger, as a payment at the desk does", async () => {
    const { send, events } = build();
    await send(notice());
    expect(events.emit).toHaveBeenCalledWith("payment.received", {
      paymentId: "pay-1",
      organizationId: "org-1",
    });
  });

  it("falls back to an active member of staff when whoever raised the invoice has no staff record", async () => {
    const { send, prisma } = build({
      staff: [
        { id: "staff-left", userId: "user-8", isActive: false },
        { id: "staff-9", userId: "user-9" },
      ],
    });
    await send(notice());
    expect(prisma.payment.create.mock.calls[0][0].data.receivedById).toBe("staff-9");
  });

  it("records a repeated notice only once", async () => {
    const { send, prisma, events } = build({ seen: true });
    await expect(send(notice())).resolves.toEqual({ received: true });
    expect(prisma.payment.create).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });
});
