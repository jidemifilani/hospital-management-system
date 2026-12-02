import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { IntercompanyKind, IntercompanyStatus, Prisma } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { customAlphabet } from "nanoid";
import { PrismaService } from "../prisma/prisma.service";
import { runUnscoped } from "../common/tenancy/tenant-context";
import { AccountingService, PostLine } from "../accounting/accounting.service";
import { ChartSeeder } from "../accounting/chart.seeder";
import {
  ACCOUNTS,
  DEFAULT_CHART,
  INTERCOMPANY_ACCOUNT_CODES,
} from "../accounting/chart-of-accounts";
import type { GroupContext } from "./group-access";
import type {
  CreateIntercompanyDto,
  DecideIntercompanyDto,
  ReverseIntercompanyDto,
} from "./dto/group.dto";

const genReference = customAlphabet("0123456789", 8);

/** What a line carries so consolidation knows which branch the other half is in. */
export const INTERCOMPANY_PARTNER = "ORGANIZATION";

const INCLUDE = {
  fromOrganization: { select: { id: true, name: true } },
  toOrganization: { select: { id: true, name: true } },
  createdBy: { select: { email: true, staff: { select: { firstName: true, lastName: true }, take: 1 } } },
  decidedBy: { select: { email: true, staff: { select: { firstName: true, lastName: true }, take: 1 } } },
} satisfies Prisma.IntercompanyTransactionInclude;

/**
 * Both halves of a dealing between two branches.
 *
 * `from` is always the branch that gave something — did the work, sent the
 * money, paid the debt — and `to` the branch that received it.
 *
 * Every line on an intercompany account names the other branch as its partner.
 * That is what lets consolidation find the two halves and remove them both.
 */
export function postingsFor(
  kind: IntercompanyKind,
  amount: Decimal,
  fromId: string,
  toId: string,
): { from: PostLine[]; to: PostLine[] } {
  const withPartner = (line: PostLine, partnerId: string): PostLine => ({
    ...line,
    partnerType: INTERCOMPANY_PARTNER,
    partnerId,
  });

  switch (kind) {
    case "CHARGE":
      return {
        from: [
          withPartner({ accountCode: ACCOUNTS.DUE_FROM_GROUP, debit: amount }, toId),
          withPartner({ accountCode: ACCOUNTS.REV_GROUP, credit: amount }, toId),
        ],
        to: [
          withPartner({ accountCode: ACCOUNTS.EXP_GROUP, debit: amount }, fromId),
          withPartner({ accountCode: ACCOUNTS.DUE_TO_GROUP, credit: amount }, fromId),
        ],
      };

    case "FUNDS_TRANSFER":
      return {
        from: [
          withPartner({ accountCode: ACCOUNTS.DUE_FROM_GROUP, debit: amount }, toId),
          { accountCode: ACCOUNTS.BANK, credit: amount },
        ],
        to: [
          { accountCode: ACCOUNTS.BANK, debit: amount },
          withPartner({ accountCode: ACCOUNTS.DUE_TO_GROUP, credit: amount }, fromId),
        ],
      };

    case "SETTLEMENT":
      return {
        from: [
          withPartner({ accountCode: ACCOUNTS.DUE_TO_GROUP, debit: amount }, toId),
          { accountCode: ACCOUNTS.BANK, credit: amount },
        ],
        to: [
          { accountCode: ACCOUNTS.BANK, debit: amount },
          withPartner({ accountCode: ACCOUNTS.DUE_FROM_GROUP, credit: amount }, fromId),
        ],
      };
  }
}

/**
 * Dealings between branches of one group.
 *
 * Proposed by one branch and accepted by the other, by two different people.
 * Nothing is posted until then, and then both sets of books are written in one
 * transaction: there is no moment at which one branch believes it is owed
 * money the other has never heard of.
 */
@Injectable()
export class IntercompanyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingService,
    private readonly chart: ChartSeeder,
  ) {}

  async list(group: GroupContext, status?: IntercompanyStatus) {
    return runUnscoped("the group's own intercompany ledger", async () => {
      const rows = await this.prisma.intercompanyTransaction.findMany({
        where: { groupId: group.groupId, ...(status && { status }) },
        include: INCLUDE,
        orderBy: { createdAt: "desc" },
        take: 200,
      });
      return rows.map((row) => this.present(row, group));
    });
  }

  async create(group: GroupContext, dto: CreateIntercompanyDto) {
    const fromId = group.organizationId;
    const toId = dto.toOrganizationId;

    if (toId === fromId) throw new BadRequestException("A branch cannot deal with itself");
    if (!group.branchIds.includes(toId)) throw new NotFoundException("Branch not found");

    return runUnscoped("a dealing between two branches of the group", async () => {
      const branches = await this.prisma.organization.findMany({
        where: { id: { in: [fromId, toId] } },
        select: { id: true, name: true, isActive: true, baseCurrencyCode: true },
      });
      const from = branches.find((b) => b.id === fromId)!;
      const to = branches.find((b) => b.id === toId)!;

      if (!to.isActive) throw new BadRequestException(`${to.name} is closed`);

      // The two halves would be different numbers, and every elimination after
      // that would leave the difference behind as if it were real.
      if (from.baseCurrencyCode !== to.baseCurrencyCode) {
        throw new BadRequestException(
          `${from.name} keeps its books in ${from.baseCurrencyCode} and ${to.name} in ` +
            `${to.baseCurrencyCode}. Dealings between branches need a common currency.`,
        );
      }

      const amount = new Decimal(dto.amount);
      if (dto.kind === "SETTLEMENT") await this.assertOwed(this.prisma, fromId, toId, amount);

      const entryDate = dto.entryDate ? new Date(dto.entryDate) : new Date();
      if (entryDate.getTime() > Date.now() + 86_400_000) {
        throw new BadRequestException("The date cannot be in the future");
      }

      const row = await this.prisma.intercompanyTransaction.create({
        data: {
          reference: `IC-${genReference()}`,
          groupId: group.groupId,
          kind: dto.kind,
          fromOrganizationId: fromId,
          toOrganizationId: toId,
          amount,
          currencyCode: from.baseCurrencyCode,
          description: dto.description.trim(),
          entryDate,
          createdById: group.userId,
        },
        include: INCLUDE,
      });
      return this.present(row, group);
    });
  }

  async decide(group: GroupContext, id: string, dto: DecideIntercompanyDto) {
    const row = await this.find(group, id);

    if (row.status !== "PENDING") {
      throw new BadRequestException(`This has already been ${row.status.toLowerCase()}`);
    }
    if (row.toOrganizationId !== group.organizationId) {
      throw new ForbiddenException("Only the receiving branch can answer this. Switch to it first.");
    }
    // Two pairs of eyes. Without this one person working in both branches
    // could write to two sets of books alone.
    if (row.createdById === group.userId) {
      throw new ForbiddenException("Somebody other than the person who raised this has to answer it");
    }

    if (dto.decision === "REJECT") {
      return this.settle(group, id, "REJECTED", dto.note);
    }

    return runUnscoped("posting to both branches' books together", async () => {
      await this.ensureAccounts(row.fromOrganizationId);
      await this.ensureAccounts(row.toOrganizationId);

      return this.prisma.$transaction(async (tx) => {
        // Claimed before anything is posted: two people accepting at once
        // must not both get this far.
        const { count } = await tx.intercompanyTransaction.updateMany({
          where: { id, status: "PENDING" },
          data: {
            status: "ACCEPTED",
            decidedById: group.userId,
            decidedAt: new Date(),
            decisionNote: dto.note,
          },
        });
        if (count !== 1) throw new BadRequestException("This has just been answered by somebody else");

        if (row.kind === "SETTLEMENT") {
          await this.assertOwed(tx, row.fromOrganizationId, row.toOrganizationId, row.amount);
        }

        const lines = postingsFor(row.kind, row.amount, row.fromOrganizationId, row.toOrganizationId);
        const post = async (side: "from" | "to", organizationId: string) => {
          const entry = await this.accounting.postEntry(
            {
              description: `${row.description} (${row.reference})`,
              reference: row.reference,
              source: "INTERCOMPANY",
              sourceId: `${row.id}:${side}`,
              entryDate: row.entryDate,
              organizationId,
              lines: lines[side],
            },
            tx,
          );
          return entry!.id;
        };

        const updated = await tx.intercompanyTransaction.update({
          where: { id },
          data: {
            fromEntryId: await post("from", row.fromOrganizationId),
            toEntryId: await post("to", row.toOrganizationId),
          },
          include: INCLUDE,
        });
        return this.present(updated, group);
      });
    });
  }

  async cancel(group: GroupContext, id: string) {
    const row = await this.find(group, id);
    if (row.status !== "PENDING") {
      throw new BadRequestException(`This has already been ${row.status.toLowerCase()}`);
    }
    if (row.fromOrganizationId !== group.organizationId) {
      throw new ForbiddenException("Only the branch that raised this can withdraw it");
    }
    return this.settle(group, id, "CANCELLED");
  }

  /** Undoes both halves, in both sets of books, or neither. */
  async reverse(group: GroupContext, id: string, dto: ReverseIntercompanyDto) {
    const row = await this.find(group, id);
    if (row.status !== "ACCEPTED" || !row.fromEntryId || !row.toEntryId) {
      throw new BadRequestException("Only an accepted transaction can be reversed");
    }
    if (![row.fromOrganizationId, row.toOrganizationId].includes(group.organizationId)) {
      throw new ForbiddenException("Only a branch that took part can reverse this");
    }

    return runUnscoped("reversing in both branches' books together", () =>
      this.prisma.$transaction(async (tx) => {
        const { count } = await tx.intercompanyTransaction.updateMany({
          where: { id, status: "ACCEPTED" },
          data: {
            status: "REVERSED",
            decidedById: group.userId,
            decidedAt: new Date(),
            decisionNote: dto.reason,
          },
        });
        if (count !== 1) throw new BadRequestException("This has just been reversed by somebody else");

        await this.accounting.reverseIn(tx, row.fromEntryId!, row.fromOrganizationId);
        await this.accounting.reverseIn(tx, row.toEntryId!, row.toOrganizationId);

        const updated = await tx.intercompanyTransaction.findUniqueOrThrow({
          where: { id },
          include: INCLUDE,
        });
        return this.present(updated, group);
      }),
    );
  }

  /** What each branch owes each other branch, from the ledgers themselves. */
  async balances(group: GroupContext) {
    return runUnscoped("what the group's branches owe each other", async () => {
      const [lines, branches] = await Promise.all([
        this.prisma.journalLine.groupBy({
          by: ["organizationId", "partnerId"],
          where: {
            organizationId: { in: group.branchIds },
            partnerType: INTERCOMPANY_PARTNER,
            account: { isIntercompany: true, type: "LIABILITY" },
            journalEntry: { status: { not: "DRAFT" } },
          },
          _sum: { debit: true, credit: true },
        }),
        this.prisma.organization.findMany({
          where: { id: { in: group.branchIds } },
          select: { id: true, name: true, baseCurrencyCode: true },
        }),
      ]);

      const nameOf = new Map(branches.map((b) => [b.id, b]));
      return lines
        .map((l) => ({
          debtor: nameOf.get(l.organizationId)?.name ?? l.organizationId,
          debtorId: l.organizationId,
          creditor: nameOf.get(l.partnerId ?? "")?.name ?? l.partnerId,
          creditorId: l.partnerId,
          currencyCode: nameOf.get(l.organizationId)?.baseCurrencyCode ?? "NGN",
          amount: new Decimal(l._sum.credit ?? 0).sub(l._sum.debit ?? 0),
        }))
        .filter((l) => !l.amount.isZero())
        .map((l) => ({ ...l, amount: l.amount.toString() }));
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private async find(group: GroupContext, id: string) {
    const row = await this.prisma.intercompanyTransaction.findFirst({
      where: { id, groupId: group.groupId },
    });
    if (!row) throw new NotFoundException("Transaction not found");
    return row;
  }

  private async settle(
    group: GroupContext,
    id: string,
    status: "REJECTED" | "CANCELLED",
    note?: string,
  ) {
    return runUnscoped("answering an intercompany transaction", async () => {
      const { count } = await this.prisma.intercompanyTransaction.updateMany({
        where: { id, status: "PENDING" },
        data: { status, decidedById: group.userId, decidedAt: new Date(), decisionNote: note },
      });
      if (count !== 1) throw new BadRequestException("This has just been answered by somebody else");

      const row = await this.prisma.intercompanyTransaction.findUniqueOrThrow({
        where: { id },
        include: INCLUDE,
      });
      return this.present(row, group);
    });
  }

  /** A branch cannot pay off more than it owes: the rest would be a loan nobody agreed to. */
  private async assertOwed(
    db: Prisma.TransactionClient,
    debtorId: string,
    creditorId: string,
    amount: Decimal,
  ) {
    const owed = await db.journalLine.aggregate({
      where: {
        organizationId: debtorId,
        partnerType: INTERCOMPANY_PARTNER,
        partnerId: creditorId,
        account: { isIntercompany: true, type: "LIABILITY" },
        journalEntry: { status: { not: "DRAFT" } },
      },
      _sum: { debit: true, credit: true },
    });
    const balance = new Decimal(owed._sum.credit ?? 0).sub(owed._sum.debit ?? 0);
    if (amount.greaterThan(balance)) {
      throw new BadRequestException(
        `Only ${balance.toFixed(2)} is owed to that branch, so ${amount.toFixed(2)} cannot be settled`,
      );
    }
  }

  /**
   * Makes sure a branch has the four accounts, and that they are the right ones.
   *
   * A branch set up before groups existed does not have them, and one that
   * built its own chart may have used the same numbers for something else.
   * Posting to those would put the group's balances into somebody's rent.
   */
  private async ensureAccounts(organizationId: string) {
    const read = () =>
      this.prisma.account.findMany({
        where: { organizationId, code: { in: [...INTERCOMPANY_ACCOUNT_CODES] } },
        select: { code: true, name: true, isIntercompany: true },
      });

    let accounts = await read();
    if (accounts.length < INTERCOMPANY_ACCOUNT_CODES.length) {
      await this.chart.seed(organizationId);
      accounts = await read();
    }

    const taken = accounts.filter((a) => !a.isIntercompany);
    if (taken.length) {
      const list = taken.map((a) => `${a.code} (${a.name})`).join(", ");
      const need = taken
        .map((a) => DEFAULT_CHART.find((seed) => seed.code === a.code)?.name)
        .join(", ");
      throw new BadRequestException(
        `A branch already uses account ${list} for something else. The intercompany ledger needs ` +
          `that number for ${need}. Renumber the existing account first.`,
      );
    }
  }

  private present(
    row: Prisma.IntercompanyTransactionGetPayload<{ include: typeof INCLUDE }>,
    group: GroupContext,
  ) {
    const person = (u: { email: string; staff: { firstName: string; lastName: string }[] } | null) =>
      u && (u.staff[0] ? `${u.staff[0].firstName} ${u.staff[0].lastName}` : u.email);

    const { createdBy, decidedBy, fromEntryId: _f, toEntryId: _t, ...rest } = row;
    const pending = row.status === "PENDING";
    return {
      ...rest,
      amount: row.amount.toString(),
      createdBy: person(createdBy),
      decidedBy: person(decidedBy),
      // Worked out here rather than in the browser, so the buttons offered and
      // the requests accepted cannot come to disagree.
      canAnswer:
        pending && row.toOrganizationId === group.organizationId && row.createdById !== group.userId,
      canCancel: pending && row.fromOrganizationId === group.organizationId,
      canReverse:
        row.status === "ACCEPTED" &&
        [row.fromOrganizationId, row.toOrganizationId].includes(group.organizationId),
    };
  }
}
