import { Injectable, BadRequestException, NotFoundException, Logger } from "@nestjs/common";
import { AccountType, JournalSource, Prisma } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { customAlphabet } from "nanoid";
import { PrismaService } from "../prisma/prisma.service";
import { ACCOUNTS } from "./chart-of-accounts";

/** The service's own client, or a transaction it has been handed. */
type Db = Prisma.TransactionClient;

const genEntryNo = customAlphabet("0123456789", 8);

const ZERO = new Decimal(0);

/** Accounts whose balance rises with a debit. */
const DEBIT_NORMAL: AccountType[] = ["ASSET", "EXPENSE"];

type CashFlowSection = "operating" | "investing" | "financing";

/** Fixed-asset account codes: buying or selling these is an investing flow. */
const INVESTING_CODE_PREFIXES = ["14"];

/**
 * Money lent to or borrowed from another branch. Financing, not operating: a
 * branch that received a transfer has not earned anything, and counting it as
 * operating cash would make the branch being propped up look like the healthy
 * one.
 */
const FINANCING_CODES: readonly string[] = [ACCOUNTS.DUE_FROM_GROUP, ACCOUNTS.DUE_TO_GROUP];

/**
 * Which section of the cash flow statement a counterpart account belongs to.
 * Equity movements (capital introduced, dividends) are financing; fixed assets
 * are investing; working capital, revenue and expenses are all operating.
 */
function classifyCashFlow(code: string, type: AccountType): CashFlowSection {
  if (INVESTING_CODE_PREFIXES.some((p) => code.startsWith(p))) return "investing";
  if (type === "EQUITY" || FINANCING_CODES.includes(code)) return "financing";
  return "operating";
}

export interface PostLine {
  accountCode: string;
  debit?: number | Decimal;
  credit?: number | Decimal;
  description?: string;
  partnerType?: string;
  partnerId?: string;
}

export interface PostEntryInput {
  description: string;
  lines: PostLine[];
  organizationId: string;
  entryDate?: Date;
  reference?: string;
  source?: JournalSource;
  sourceId?: string;
  postedById?: string | null;
}

@Injectable()
export class AccountingService {
  private readonly logger = new Logger(AccountingService.name);

  constructor(private prisma: PrismaService) {}

  // ── Posting ────────────────────────────────────────────────────────────────

  /**
   * Posts a balanced journal entry.
   *
   * Idempotent on (source, sourceId), so a replayed domain event cannot post
   * the same transaction to the ledger twice.
   *
   * Takes a transaction when the entry must stand or fall with others, as the
   * two halves of an intercompany posting do.
   */
  async postEntry(input: PostEntryInput, db: Db = this.prisma) {
    if (input.lines.length < 2) {
      throw new BadRequestException("A journal entry needs at least two lines");
    }

    const entryDate = input.entryDate ?? new Date();
    await this.assertPeriodOpen(entryDate, input.organizationId, db);

    const accounts = await this.resolveAccounts(
      input.lines.map((l) => l.accountCode),
      input.organizationId,
      db,
    );

    let totalDebit = ZERO;
    let totalCredit = ZERO;

    const lines = input.lines.map((line) => {
      const account = accounts.get(line.accountCode)!;
      if (!account.isPostable) {
        throw new BadRequestException(
          `Account ${line.accountCode} is a group account and cannot be posted to`,
        );
      }

      // Consolidation removes everything on these accounts, on the footing
      // that the other branch holds the mirror image. An entry made by hand
      // has no mirror image, so it would simply vanish from the group's books.
      if (account.isIntercompany && input.source !== "INTERCOMPANY") {
        throw new BadRequestException(
          `Account ${line.accountCode} is kept by the intercompany ledger. Record the dealing ` +
            `between the two branches there, so that both sets of books carry it.`,
        );
      }

      const debit = new Decimal(line.debit ?? 0);
      const credit = new Decimal(line.credit ?? 0);

      if (debit.isNegative() || credit.isNegative()) {
        throw new BadRequestException("Debits and credits must not be negative");
      }
      if (debit.greaterThan(0) && credit.greaterThan(0)) {
        throw new BadRequestException("A line carries either a debit or a credit, not both");
      }
      if (debit.isZero() && credit.isZero()) {
        throw new BadRequestException("A line must carry a debit or a credit");
      }

      totalDebit = totalDebit.add(debit);
      totalCredit = totalCredit.add(credit);

      return {
        accountId: account.id,
        debit,
        credit,
        description: line.description ?? null,
        partnerType: line.partnerType ?? null,
        partnerId: line.partnerId ?? null,
        organizationId: input.organizationId,
      };
    });

    // The invariant the whole ledger rests on.
    if (!totalDebit.equals(totalCredit)) {
      throw new BadRequestException(
        `Entry does not balance: debits ${totalDebit} vs credits ${totalCredit}`,
      );
    }

    try {
      return await db.journalEntry.create({
        data: {
          entryNumber: `JE-${genEntryNo()}`,
          entryDate,
          description: input.description,
          reference: input.reference ?? null,
          source: input.source ?? "MANUAL",
          sourceId: input.sourceId ?? null,
          postedById: input.postedById ?? null,
          organizationId: input.organizationId,
          lines: { create: lines },
        },
        include: { lines: { include: { account: true } } },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        this.logger.debug(`Entry already posted for ${input.source}:${input.sourceId} — skipping`);
        return db.journalEntry.findFirst({
          where: { source: input.source ?? "MANUAL", sourceId: input.sourceId ?? null },
          include: { lines: { include: { account: true } } },
        });
      }
      throw err;
    }
  }

  /** Corrects a posted entry by writing its mirror image, never by editing it. */
  async reverseEntry(id: string, organizationId: string, postedById?: string | null) {
    // Half of a pair. Undoing one side alone leaves the other branch owing, or
    // owed, money that this one no longer believes in. Asked of the accounts
    // rather than of the entry's source, because the entry that reverses a
    // pair is an ordinary adjustment and could otherwise be reversed again.
    const halfOfPair = await this.prisma.journalEntry.findFirst({
      where: { id, organizationId, lines: { some: { account: { isIntercompany: true } } } },
      select: { id: true },
    });
    if (halfOfPair) {
      throw new BadRequestException(
        "This entry has a counterpart in another branch. Reverse it from the intercompany ledger, which undoes both.",
      );
    }

    return this.prisma.$transaction((tx) => this.reverseIn(tx, id, organizationId, postedById));
  }

  /**
   * The reversal itself, inside somebody else's transaction.
   *
   * Public for the intercompany ledger, which reverses two entries in two sets
   * of books together. Everything else goes through reverseEntry.
   */
  async reverseIn(tx: Db, id: string, organizationId: string, postedById?: string | null) {
    const original = await tx.journalEntry.findFirst({
      where: { id, organizationId },
      include: { lines: { include: { account: true } } },
    });
    if (!original) throw new NotFoundException("Journal entry not found");
    if (original.status === "REVERSED") {
      throw new BadRequestException("Entry has already been reversed");
    }

    const created = await tx.journalEntry.create({
      data: {
        entryNumber: `JE-${genEntryNo()}`,
        entryDate: new Date(),
        description: `Reversal of ${original.entryNumber}: ${original.description}`,
        source: "ADJUSTMENT",
        reversesId: original.id,
        postedById: postedById ?? null,
        organizationId,
        lines: {
          create: original.lines.map((l) => ({
            accountId: l.accountId,
            debit: l.credit,
            credit: l.debit,
            description: l.description,
            partnerType: l.partnerType,
            partnerId: l.partnerId,
            organizationId,
          })),
        },
      },
      include: { lines: true },
    });

    await tx.journalEntry.update({
      where: { id: original.id },
      data: { status: "REVERSED" },
    });

    return created;
  }

  // ── Reports ────────────────────────────────────────────────────────────────

  /** Every account with its debit and credit totals; the two columns must agree. */
  async trialBalance(organizationId: string, asOf?: Date) {
    const grouped = await this.prisma.journalLine.groupBy({
      by: ["accountId"],
      where: this.postedLineFilter(organizationId, undefined, asOf),
      _sum: { debit: true, credit: true },
    });

    const accounts = await this.prisma.account.findMany({
      where: { organizationId },
      orderBy: { code: "asc" },
    });

    const byId = new Map(grouped.map((g) => [g.accountId, g._sum]));
    let totalDebit = ZERO;
    let totalCredit = ZERO;

    const rows = accounts
      .map((account) => {
        const sums = byId.get(account.id);
        const debit = sums?.debit ?? ZERO;
        const credit = sums?.credit ?? ZERO;
        const net = debit.sub(credit);
        const balance = DEBIT_NORMAL.includes(account.type) ? net : net.negated();

        totalDebit = totalDebit.add(debit);
        totalCredit = totalCredit.add(credit);

        return {
          accountId: account.id,
          code: account.code,
          name: account.name,
          type: account.type,
          debit: debit.toString(),
          credit: credit.toString(),
          balance: balance.toString(),
        };
      })
      .filter((r) => r.debit !== "0" || r.credit !== "0");

    return {
      asOf: asOf ?? new Date(),
      rows,
      totals: { debit: totalDebit.toString(), credit: totalCredit.toString() },
      balanced: totalDebit.equals(totalCredit),
    };
  }

  /** Transactions against one account, with a running balance. */
  async ledger(accountId: string, organizationId: string, from?: Date, to?: Date) {
    const account = await this.prisma.account.findFirst({
      where: { id: accountId, organizationId },
    });
    if (!account) throw new NotFoundException("Account not found");

    const lines = await this.prisma.journalLine.findMany({
      where: {
        accountId,
        organizationId,
        journalEntry: {
          status: { not: "DRAFT" },
          ...(from || to
            ? { entryDate: { ...(from && { gte: from }), ...(to && { lte: to }) } }
            : {}),
        },
      },
      include: { journalEntry: true },
      orderBy: { journalEntry: { entryDate: "asc" } },
    });

    const debitNormal = DEBIT_NORMAL.includes(account.type);
    let running = ZERO;

    return {
      account: { id: account.id, code: account.code, name: account.name, type: account.type },
      entries: lines.map((l) => {
        const movement = debitNormal ? l.debit.sub(l.credit) : l.credit.sub(l.debit);
        running = running.add(movement);
        return {
          // The id and source are what make a line actionable: without them a
          // finance officer can see a wrong entry but cannot reverse it.
          entryId: l.journalEntryId,
          entryNumber: l.journalEntry.entryNumber,
          source: l.journalEntry.source,
          date: l.journalEntry.entryDate,
          description: l.description ?? l.journalEntry.description,
          partnerType: l.partnerType,
          partnerId: l.partnerId,
          debit: l.debit.toString(),
          credit: l.credit.toString(),
          balance: running.toString(),
        };
      }),
      closingBalance: running.toString(),
    };
  }

  /** Income and expense for a period. */
  async profitAndLoss(organizationId: string, from: Date, to: Date) {
    const rows = await this.balancesByType(organizationId, ["INCOME", "EXPENSE"], from, to);

    const income = rows.filter((r) => r.type === "INCOME");
    const expense = rows.filter((r) => r.type === "EXPENSE");
    const sum = (list: typeof rows) =>
      list.reduce((acc, r) => acc.add(new Decimal(r.balance)), ZERO);

    const totalIncome = sum(income);
    const totalExpense = sum(expense);

    return {
      from,
      to,
      income,
      expense,
      totals: {
        income: totalIncome.toString(),
        expense: totalExpense.toString(),
        netProfit: totalIncome.sub(totalExpense).toString(),
      },
    };
  }

  /** Assets, liabilities and equity as at a date. */
  async balanceSheet(organizationId: string, asOf: Date) {
    const rows = await this.balancesByType(
      organizationId,
      ["ASSET", "LIABILITY", "EQUITY"],
      undefined,
      asOf,
    );

    const pick = (type: AccountType) => rows.filter((r) => r.type === type);
    const sum = (list: typeof rows) =>
      list.reduce((acc, r) => acc.add(new Decimal(r.balance)), ZERO);

    const assets = pick("ASSET");
    const liabilities = pick("LIABILITY");
    const equity = pick("EQUITY");

    // Retained earnings are not posted anywhere yet, so fold the period result
    // in rather than presenting a sheet that cannot balance.
    const pl = await this.profitAndLoss(organizationId, new Date(0), asOf);
    const retained = new Decimal(pl.totals.netProfit);

    const totalAssets = sum(assets);
    const totalLiabilities = sum(liabilities);
    const totalEquity = sum(equity).add(retained);

    return {
      asOf,
      assets,
      liabilities,
      equity,
      retainedEarnings: retained.toString(),
      totals: {
        assets: totalAssets.toString(),
        liabilities: totalLiabilities.toString(),
        equity: totalEquity.toString(),
        liabilitiesAndEquity: totalLiabilities.add(totalEquity).toString(),
      },
      balanced: totalAssets.equals(totalLiabilities.add(totalEquity)),
    };
  }

  /**
   * Outstanding receivables or payables bucketed by age.
   *
   * "HMO" is its own kind rather than part of "AR": once a claim is submitted
   * the covered share is owed by the insurer, and totalling it against the
   * patient — as this did when it only knew about PATIENT partners — hid the
   * insurer's debt entirely and overstated what patients owed.
   */
  async aging(organizationId: string, kind: "AR" | "AP" | "HMO", asOf = new Date()) {
    const accountType: AccountType = kind === "AP" ? "LIABILITY" : "ASSET";
    const partnerType =
      kind === "AP" ? "SUPPLIER" : kind === "HMO" ? "HMO" : "PATIENT";

    const lines = await this.prisma.journalLine.findMany({
      where: {
        organizationId,
        partnerType,
        account: { type: accountType },
        journalEntry: { status: { not: "DRAFT" }, entryDate: { lte: asOf } },
      },
      include: { journalEntry: { select: { entryDate: true } } },
    });

    type Bucket = "current" | "d31_60" | "d61_90" | "d90_plus";
    const byPartner = new Map<
      string,
      { partnerId: string; total: Decimal } & Record<Bucket, Decimal>
    >();

    for (const line of lines) {
      const id = line.partnerId ?? "UNATTRIBUTED";
      const row =
        byPartner.get(id) ??
        ({
          partnerId: id,
          total: ZERO,
          current: ZERO,
          d31_60: ZERO,
          d61_90: ZERO,
          d90_plus: ZERO,
        } as never);

      // Receivables rise with debits, payables with credits.
      const movement =
        kind === "AP" ? line.credit.sub(line.debit) : line.debit.sub(line.credit);

      const ageDays = Math.floor(
        (asOf.getTime() - line.journalEntry.entryDate.getTime()) / 86_400_000,
      );
      const bucket =
        ageDays <= 30 ? "current" : ageDays <= 60 ? "d31_60" : ageDays <= 90 ? "d61_90" : "d90_plus";

      row[bucket] = row[bucket].add(movement);
      row.total = row.total.add(movement);
      byPartner.set(id, row);
    }

    const outstanding = [...byPartner.values()].filter((r) => !r.total.isZero());

    // A ledger id is no use to whoever has to chase the debt, so resolve the
    // partner to something a person can act on. Suppliers are already recorded
    // by name; patients are recorded by id and have to be looked up.
    const names = new Map<string, string>();
    const ids = outstanding.map((r) => r.partnerId).filter((id) => id !== "UNATTRIBUTED");

    if (kind === "AR" && ids.length) {
      const patients = await this.prisma.patient.findMany({
        where: { id: { in: ids } },
        select: { id: true, firstName: true, lastName: true, mrn: true },
      });
      for (const p of patients) {
        names.set(p.id, `${p.firstName} ${p.lastName} (${p.mrn})`);
      }
    }

    if (kind === "HMO" && ids.length) {
      const providers = await this.prisma.payer.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, code: true },
      });
      for (const p of providers) names.set(p.id, `${p.name} (${p.code})`);
    }

    const rows = outstanding.map((r) => ({
      partnerId: r.partnerId,
      partnerName:
        r.partnerId === "UNATTRIBUTED"
          ? "Unattributed"
          : r.partnerId === "UNSPECIFIED"
            ? "Supplier not recorded"
            : (names.get(r.partnerId) ?? r.partnerId),
      current: r.current.toString(),
      d31_60: r.d31_60.toString(),
      d61_90: r.d61_90.toString(),
      d90_plus: r.d90_plus.toString(),
      total: r.total.toString(),
    }));

    const totalOf = (key: keyof (typeof rows)[number]) =>
      rows.reduce((acc, r) => acc.add(new Decimal(r[key] as string)), ZERO).toString();

    return {
      kind,
      asOf,
      rows,
      totals: {
        current: totalOf("current"),
        d31_60: totalOf("d31_60"),
        d61_90: totalOf("d61_90"),
        d90_plus: totalOf("d90_plus"),
        total: totalOf("total"),
      },
    };
  }

  // ── Chart of accounts ──────────────────────────────────────────────────────

  async listAccounts(organizationId: string, type?: AccountType) {
    return this.prisma.account.findMany({
      where: { organizationId, ...(type && { type }) },
      orderBy: { code: "asc" },
    });
  }

  async createAccount(
    dto: {
      code: string;
      name: string;
      type: AccountType;
      parentId?: string;
      description?: string;
      isPostable?: boolean;
    },
    organizationId: string,
  ) {
    const existing = await this.prisma.account.findUnique({
      where: { code_organizationId: { code: dto.code, organizationId } },
    });
    if (existing) throw new BadRequestException(`Account ${dto.code} already exists`);

    return this.prisma.account.create({ data: { ...dto, organizationId } });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private async resolveAccounts(codes: string[], organizationId: string, db: Db) {
    const unique = [...new Set(codes)];
    const accounts = await db.account.findMany({
      where: { code: { in: unique }, organizationId },
    });

    const found = new Map(accounts.map((a) => [a.code, a]));
    const missing = unique.filter((c) => !found.has(c));
    if (missing.length > 0) {
      throw new BadRequestException(`Unknown account code(s): ${missing.join(", ")}`);
    }
    return found;
  }

  private async assertPeriodOpen(date: Date, organizationId: string, db: Db) {
    const closed = await db.fiscalPeriod.findFirst({
      where: {
        organizationId,
        isClosed: true,
        startDate: { lte: date },
        endDate: { gte: date },
      },
      select: { name: true },
    });
    if (closed) {
      throw new BadRequestException(`Period ${closed.name} is closed — post an adjustment instead`);
    }
  }

  /**
   * Lines that count towards a balance.
   *
   * Reversed entries are included on purpose. Reversing does not erase an
   * entry — it posts an opposite one and marks the original — so both sit in
   * the books and net to zero, which is what an audit trail is for. Excluding
   * the original while counting its reversal applied the correction twice:
   * reversing a 12,000 posting moved the accounts by 24,000. Only a draft,
   * which was never posted at all, is left out.
   */
  private postedLineFilter(organizationId: string, from?: Date, to?: Date) {
    return {
      organizationId,
      journalEntry: {
        status: { not: "DRAFT" as const },
        ...(from || to
          ? { entryDate: { ...(from && { gte: from }), ...(to && { lte: to }) } }
          : {}),
      },
    };
  }

  private async balancesByType(
    organizationId: string,
    types: AccountType[],
    from?: Date,
    to?: Date,
  ) {
    const grouped = await this.prisma.journalLine.groupBy({
      by: ["accountId"],
      where: {
        ...this.postedLineFilter(organizationId, from, to),
        account: { type: { in: types } },
      },
      _sum: { debit: true, credit: true },
    });

    const accounts = await this.prisma.account.findMany({
      where: { organizationId, type: { in: types } },
      orderBy: { code: "asc" },
    });

    const byId = new Map(grouped.map((g) => [g.accountId, g._sum]));

    return accounts
      .map((account) => {
        const sums = byId.get(account.id);
        const net = (sums?.debit ?? ZERO).sub(sums?.credit ?? ZERO);
        const balance = DEBIT_NORMAL.includes(account.type) ? net : net.negated();
        return {
          code: account.code,
          name: account.name,
          type: account.type,
          balance: balance.toString(),
        };
      })
      .filter((r) => r.balance !== "0");
  }

  // ── Bank Reconciliation ────────────────────────────────────────────────────

  async listBankAccounts(organizationId: string) {
    return this.prisma.bankAccount.findMany({
      where: { organizationId, isActive: true },
      include: { glAccount: { select: { code: true, name: true } } },
      orderBy: { name: "asc" },
    });
  }

  async createBankAccount(
    dto: { name: string; bankName: string; accountNumber: string; glAccountId: string; currency?: string },
    organizationId: string,
  ) {
    return this.prisma.bankAccount.create({
      data: { ...dto, organizationId },
      include: { glAccount: { select: { code: true, name: true } } },
    });
  }

  async importStatementLines(
    bankAccountId: string,
    organizationId: string,
    lines: { valueDate: string; description: string; reference?: string; amount: number; lineType: "DEBIT" | "CREDIT" }[],
  ) {
    const account = await this.prisma.bankAccount.findFirst({ where: { id: bankAccountId, organizationId } });
    if (!account) throw new NotFoundException("Bank account not found");

    const created = await this.prisma.bankStatementLine.createMany({
      data: lines.map((l) => ({
        bankAccountId,
        organizationId,
        valueDate: new Date(l.valueDate),
        description: l.description,
        reference: l.reference,
        amount: new Decimal(l.amount),
        lineType: l.lineType,
      })),
    });
    return { imported: created.count };
  }

  async getStatementLines(
    bankAccountId: string,
    organizationId: string,
    opts: { reconciled?: boolean; from?: Date; to?: Date; limit?: number },
  ) {
    const { reconciled, from, to, limit = 200 } = opts;
    return this.prisma.bankStatementLine.findMany({
      where: {
        bankAccountId,
        organizationId,
        ...(reconciled !== undefined ? { isReconciled: reconciled } : {}),
        ...(from || to ? { valueDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
      },
      include: {
        matchedPayment: {
          include: { invoice: { select: { invoiceNumber: true } } },
        },
      },
      orderBy: { valueDate: "desc" },
      take: limit,
    });
  }

  async autoMatch(bankAccountId: string, organizationId: string) {
    const account = await this.prisma.bankAccount.findFirst({ where: { id: bankAccountId, organizationId } });
    if (!account) throw new NotFoundException("Bank account not found");

    const unmatched = await this.prisma.bankStatementLine.findMany({
      where: { bankAccountId, organizationId, isReconciled: false },
      orderBy: { valueDate: "asc" },
    });

    const suggestions: { lineId: string; paymentId: string; confidence: "HIGH" | "LOW" }[] = [];

    for (const line of unmatched) {
      // Only CREDIT lines can match incoming payments
      if (line.lineType !== "CREDIT") continue;

      const candidates = await this.prisma.payment.findMany({
        where: {
          organizationId,
          amount: line.amount,
          statementLines: { none: {} },
          paidAt: {
            gte: new Date(line.valueDate.getTime() - 3 * 86_400_000),
            lte: new Date(line.valueDate.getTime() + 3 * 86_400_000),
          },
        },
        take: 3,
      });

      for (const p of candidates) {
        const daysDiff = Math.abs(p.paidAt.getTime() - line.valueDate.getTime()) / 86_400_000;
        const refMatch = line.reference && p.reference &&
          (line.reference.includes(p.reference) || p.reference.includes(line.reference));
        suggestions.push({
          lineId: line.id,
          paymentId: p.id,
          confidence: (daysDiff <= 1 || refMatch) ? "HIGH" : "LOW",
        });
      }
    }

    return suggestions;
  }

  async matchLine(
    lineId: string,
    organizationId: string,
    staffId: string | undefined,
    dto: { matchedPaymentId?: string; matchedEntryId?: string },
  ) {
    const line = await this.prisma.bankStatementLine.findFirst({ where: { id: lineId, organizationId } });
    if (!line) throw new NotFoundException("Statement line not found");
    if (line.isReconciled) throw new BadRequestException("Line is already reconciled");

    return this.prisma.bankStatementLine.update({
      where: { id: lineId },
      data: {
        matchedPaymentId: dto.matchedPaymentId ?? null,
        matchedEntryId: dto.matchedEntryId ?? null,
        isReconciled: true,
        reconciledById: staffId ?? null,
        reconciledAt: new Date(),
      },
    });
  }

  async unmatchLine(lineId: string, organizationId: string) {
    const line = await this.prisma.bankStatementLine.findFirst({ where: { id: lineId, organizationId } });
    if (!line) throw new NotFoundException("Statement line not found");

    return this.prisma.bankStatementLine.update({
      where: { id: lineId },
      data: {
        matchedPaymentId: null,
        matchedEntryId: null,
        isReconciled: false,
        reconciledById: null,
        reconciledAt: null,
      },
    });
  }

  async reconciliationReport(bankAccountId: string, organizationId: string, asOf: Date) {
    const account = await this.prisma.bankAccount.findFirst({
      where: { id: bankAccountId, organizationId },
      include: { glAccount: { select: { code: true, name: true } } },
    });
    if (!account) throw new NotFoundException("Bank account not found");

    const lines = await this.prisma.bankStatementLine.findMany({
      where: { bankAccountId, valueDate: { lte: asOf } },
      orderBy: { valueDate: "asc" },
    });

    let statementBalance = new Decimal(0);
    for (const l of lines) {
      if (l.lineType === "CREDIT") statementBalance = statementBalance.add(l.amount);
      else statementBalance = statementBalance.sub(l.amount);
    }

    const unreconciledCredits = lines.filter((l) => !l.isReconciled && l.lineType === "CREDIT");
    const unreconciledDebits  = lines.filter((l) => !l.isReconciled && l.lineType === "DEBIT");

    return {
      bankAccount: { id: account.id, name: account.name, glAccount: account.glAccount },
      asOf: asOf.toISOString().split("T")[0],
      statementBalance: statementBalance.toString(),
      unreconciledCreditCount: unreconciledCredits.length,
      unreconciledDebitCount:  unreconciledDebits.length,
      unreconciledCreditTotal: unreconciledCredits.reduce((s, l) => s.add(l.amount), new Decimal(0)).toString(),
      unreconciledDebitTotal:  unreconciledDebits.reduce((s, l) => s.add(l.amount), new Decimal(0)).toString(),
    };
  }

  // ── Cash flow statement ─────────────────────────────────────────────────────

  /**
   * Direct-method cash flow statement derived from GL movements.
   *
   * Every journal entry that touches a cash account is decomposed: the cash
   * lines give the net cash movement, and each non-cash line in the same entry
   * is the counterpart that explains it. Because an entry is balanced, a
   * counterpart line's negated net movement IS its exact contribution to cash —
   * no apportionment or estimation is involved, even when one entry spans
   * several sections.
   *
   * Entries that only move cash between cash accounts (bank to petty cash) net
   * to zero and so drop out on their own.
   */
  async cashFlow(organizationId: string, from: Date, to: Date) {
    const cashAccountIds = await this.cashAccountIds(organizationId);
    if (cashAccountIds.length === 0) {
      return {
        from: from.toISOString().split("T")[0],
        to: to.toISOString().split("T")[0],
        openingCash: "0", closingCash: "0",
        sections: { operating: { total: "0", lines: [] }, investing: { total: "0", lines: [] }, financing: { total: "0", lines: [] } },
        netChange: "0",
        reconciled: true,
        note: "No cash or bank accounts found in the chart of accounts.",
      };
    }

    const openingCash = await this.cashBalanceBefore(organizationId, cashAccountIds, from);

    const entries = await this.prisma.journalEntry.findMany({
      where: {
        organizationId,
        status: { not: "DRAFT" },
        entryDate: { gte: from, lte: to },
        lines: { some: { accountId: { in: cashAccountIds } } },
      },
      select: {
        lines: {
          select: {
            accountId: true,
            debit: true,
            credit: true,
            account: { select: { code: true, name: true, type: true } },
          },
        },
      },
    });

    const cashSet = new Set(cashAccountIds);
    // section → accountCode → { name, amount }
    const buckets: Record<CashFlowSection, Map<string, { name: string; amount: Decimal }>> = {
      operating: new Map(),
      investing: new Map(),
      financing: new Map(),
    };
    let netChange = ZERO;

    for (const entry of entries) {
      const cashDelta = entry.lines
        .filter((l) => cashSet.has(l.accountId))
        .reduce((acc, l) => acc.add(l.debit).sub(l.credit), ZERO);

      if (cashDelta.isZero()) continue; // cash-to-cash transfer

      netChange = netChange.add(cashDelta);

      for (const line of entry.lines) {
        if (cashSet.has(line.accountId)) continue;
        // The entry balances, so the counterpart's negated movement is the
        // cash it accounts for.
        const contribution = new Decimal(line.credit).sub(line.debit);
        if (contribution.isZero()) continue;

        const section = classifyCashFlow(line.account.code, line.account.type);
        const bucket = buckets[section];
        const existing = bucket.get(line.account.code);
        if (existing) existing.amount = existing.amount.add(contribution);
        else bucket.set(line.account.code, { name: line.account.name, amount: contribution });
      }
    }

    const buildSection = (section: CashFlowSection) => {
      const lines = [...buckets[section].entries()]
        .map(([code, v]) => ({ code, name: v.name, amount: v.amount.toString() }))
        .filter((l) => !new Decimal(l.amount).isZero())
        .sort((a, b) => a.code.localeCompare(b.code));
      const total = lines.reduce((acc, l) => acc.add(l.amount), ZERO);
      return { total: total.toString(), lines };
    };

    const operating = buildSection("operating");
    const investing = buildSection("investing");
    const financing = buildSection("financing");

    const sectionSum = new Decimal(operating.total)
      .add(investing.total)
      .add(financing.total);
    const closingCash = openingCash.add(netChange);

    return {
      from: from.toISOString().split("T")[0],
      to: to.toISOString().split("T")[0],
      openingCash: openingCash.toString(),
      closingCash: closingCash.toString(),
      sections: { operating, investing, financing },
      netChange: netChange.toString(),
      // The three sections must explain the whole movement in cash. If this is
      // ever false the statement is not trustworthy and says so rather than
      // quietly presenting numbers that do not add up.
      reconciled: sectionSum.equals(netChange),
      unexplained: sectionSum.sub(netChange).toString(),
    };
  }

  /** Cash on hand + bank control accounts + every GL account behind a bank account. */
  private async cashAccountIds(organizationId: string): Promise<string[]> {
    const [byCode, bankAccounts] = await Promise.all([
      this.prisma.account.findMany({
        where: { organizationId, code: { in: [ACCOUNTS.CASH_ON_HAND, ACCOUNTS.BANK] } },
        select: { id: true },
      }),
      this.prisma.bankAccount.findMany({
        where: { organizationId },
        select: { glAccountId: true },
      }),
    ]);

    return [...new Set([...byCode.map((a) => a.id), ...bankAccounts.map((b) => b.glAccountId)])];
  }

  private async cashBalanceBefore(organizationId: string, cashAccountIds: string[], before: Date) {
    const agg = await this.prisma.journalLine.aggregate({
      where: {
        organizationId,
        accountId: { in: cashAccountIds },
        journalEntry: { status: { not: "DRAFT" }, entryDate: { lt: before } },
      },
      _sum: { debit: true, credit: true },
    });
    return new Decimal(agg._sum.debit?.toString() ?? "0")
      .sub(new Decimal(agg._sum.credit?.toString() ?? "0"));
  }

  // ── Multi-currency ──────────────────────────────────────────────────────────

  listCurrencies() {
    return this.prisma.currency.findMany({ orderBy: { code: "asc" } });
  }

  createCurrency(data: { code: string; name: string; symbol: string }) {
    return this.prisma.currency.create({ data: { ...data, code: data.code.toUpperCase() } });
  }

  updateCurrency(code: string, data: { name?: string; symbol?: string; isActive?: boolean }) {
    return this.prisma.currency.update({ where: { code: code.toUpperCase() }, data });
  }

  listExchangeRates(orgId: string, currencyCode?: string) {
    return this.prisma.exchangeRate.findMany({
      where: { organizationId: orgId, ...(currencyCode ? { currencyCode: currencyCode.toUpperCase() } : {}) },
      orderBy: [{ effectiveDate: "desc" }, { currencyCode: "asc" }],
      include: { currency: { select: { name: true, symbol: true } } },
      take: 200,
    });
  }

  async setExchangeRate(orgId: string, dto: { currencyCode: string; rateToBase: number; effectiveDate: string }) {
    const code = dto.currencyCode.toUpperCase();
    const date = new Date(dto.effectiveDate);
    const existing = await this.prisma.exchangeRate.findFirst({
      where: { organizationId: orgId, currencyCode: code, effectiveDate: date },
    });
    if (existing) {
      return this.prisma.exchangeRate.update({
        where: { id: existing.id },
        data: { rateToBase: new Decimal(dto.rateToBase) },
      });
    }
    return this.prisma.exchangeRate.create({
      data: {
        currencyCode: code,
        rateToBase: new Decimal(dto.rateToBase),
        effectiveDate: date,
        source: "MANUAL",
        organizationId: orgId,
      },
    });
  }

  deleteExchangeRate(id: string, orgId: string) {
    return this.prisma.exchangeRate.deleteMany({ where: { id, organizationId: orgId } });
  }

  async latestRates(orgId: string) {
    const rates = await this.prisma.exchangeRate.findMany({
      where: { organizationId: orgId },
      orderBy: { effectiveDate: "desc" },
      include: { currency: { select: { name: true, symbol: true } } },
    });
    const seen = new Set<string>();
    return rates.filter((r) => {
      if (seen.has(r.currencyCode)) return false;
      seen.add(r.currencyCode);
      return true;
    });
  }

  /** Convert amount from one currency to another using the nearest rate on or before `asOf`. */
  async convert(amount: Decimal, fromCode: string, toCode: string, orgId: string, asOf = new Date()): Promise<Decimal> {
    const from = fromCode.toUpperCase();
    const to   = toCode.toUpperCase();
    if (from === to) return amount;

    const org = await this.prisma.organization.findUnique({ where: { id: orgId }, select: { baseCurrencyCode: true } });
    const base = (org?.baseCurrencyCode ?? "NGN").toUpperCase();

    const getRate = async (code: string): Promise<Decimal> => {
      if (code === base) return new Decimal(1);
      const row = await this.prisma.exchangeRate.findFirst({
        where: { organizationId: orgId, currencyCode: code, effectiveDate: { lte: asOf } },
        orderBy: { effectiveDate: "desc" },
      });
      if (!row) throw new BadRequestException(`No exchange rate found for ${code}`);
      return new Decimal(row.rateToBase.toString());
    };

    const fromRate = await getRate(from);
    const toRate   = await getRate(to);
    // amount (from) -> base -> to
    return amount.mul(fromRate).div(toRate);
  }

  async updateBaseCurrency(orgId: string, code: string) {
    return this.prisma.organization.update({
      where: { id: orgId },
      data: { baseCurrencyCode: code.toUpperCase() },
      select: { id: true, baseCurrencyCode: true },
    });
  }
}
