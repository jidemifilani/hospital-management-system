import { Injectable } from "@nestjs/common";
import { AccountType } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { PrismaService } from "../prisma/prisma.service";
import { runUnscoped } from "../common/tenancy/tenant-context";
import type { GroupContext } from "./group-access";
import { INTERCOMPANY_PARTNER } from "./intercompany.service";

const ZERO = new Decimal(0);

/**
 * Money as it is shown.
 *
 * Rounded here and nowhere earlier. Translated figures are not exact, and
 * rounding each account before adding them up leaves a statement a kobo out
 * of balance for no reason anyone could find.
 */
const money = (value: Decimal) => value.toDecimalPlaces(2);

const DEBIT_NORMAL: AccountType[] = ["ASSET", "EXPENSE"];

/** One account's balance in one branch, in the group's reporting currency. */
export interface BranchBalance {
  organizationId: string;
  code: string;
  name: string;
  type: AccountType;
  /** On the account's own side: positive is normal for its type. */
  amount: Decimal;
}

export interface ConsolidatedRow {
  code: string;
  name: string;
  type: AccountType;
  branches: Record<string, string>;
  total: string;
  elimination: string;
  consolidated: string;
}

/**
 * Adds the branches up and takes out what they owe and charged each other.
 *
 * Pure, so the arithmetic can be tested without a database. Rows are matched
 * by account code *and* type: every branch starts from the same chart, but one
 * that repurposed a code would otherwise have an expense added into somebody
 * else's asset, and the total would look perfectly reasonable.
 */
export function consolidate(
  balances: BranchBalance[],
  eliminations: BranchBalance[],
): { rows: ConsolidatedRow[]; naming: { code: string; names: string[] }[] } {
  const keyOf = (b: BranchBalance) => `${b.code}|${b.type}`;
  const rows = new Map<
    string,
    { code: string; type: AccountType; names: Set<string>; branches: Map<string, Decimal>; out: Decimal }
  >();

  const rowFor = (b: BranchBalance) => {
    const key = keyOf(b);
    let row = rows.get(key);
    if (!row) {
      row = { code: b.code, type: b.type, names: new Set(), branches: new Map(), out: ZERO };
      rows.set(key, row);
    }
    return row;
  };

  for (const b of balances) {
    const row = rowFor(b);
    row.names.add(b.name);
    row.branches.set(b.organizationId, (row.branches.get(b.organizationId) ?? ZERO).add(b.amount));
  }
  for (const e of eliminations) {
    const row = rowFor(e);
    row.names.add(e.name);
    row.out = row.out.add(e.amount);
  }

  const result = [...rows.values()]
    .map((row) => {
      const total = [...row.branches.values()].reduce((sum, v) => sum.add(v), ZERO);
      return {
        code: row.code,
        name: [...row.names][0]!,
        type: row.type,
        branches: Object.fromEntries([...row.branches].map(([id, v]) => [id, money(v).toString()])),
        total: money(total).toString(),
        elimination: money(row.out.negated()).add(ZERO).toString(),
        consolidated: money(total.sub(row.out)).toString(),
      };
    })
    .filter((r) => !new Decimal(r.total).isZero() || !new Decimal(r.elimination).isZero())
    .sort((a, b) => a.code.localeCompare(b.code) || a.type.localeCompare(b.type));

  const naming = [...rows.values()]
    .filter((row) => row.names.size > 1)
    .map((row) => ({ code: row.code, names: [...row.names] }));

  return { rows: result, naming };
}

/**
 * Whether what is being removed balances.
 *
 * Every intercompany posting writes both halves together, so the debits and
 * credits removed must be equal. If they are not, something got onto an
 * intercompany account another way, and the statement says so rather than
 * presenting a group total that is quietly wrong by the difference.
 */
export function eliminationDifference(eliminations: BranchBalance[]): Decimal {
  return money(
    eliminations.reduce(
      (sum, e) => (DEBIT_NORMAL.includes(e.type) ? sum.add(e.amount) : sum.sub(e.amount)),
      ZERO,
    ),
  );
}

const sumOf = (rows: ConsolidatedRow[], field: "total" | "elimination" | "consolidated") =>
  rows.reduce((sum, r) => sum.add(r[field]), ZERO);

const sumOfBranch = (rows: ConsolidatedRow[], id: string) =>
  rows.reduce((sum, r) => sum.add(r.branches[id] ?? 0), ZERO);

type Branch = { id: string; name: string; baseCurrencyCode: string; isActive: boolean };

@Injectable()
export class ConsolidationService {
  constructor(private readonly prisma: PrismaService) {}

  async profitAndLoss(group: GroupContext, from: Date, to: Date) {
    return runUnscoped("consolidating the caller's own group", async () => {
      const basis = await this.basis(group, to);
      const { rows, naming, difference } = await this.statement(
        basis,
        ["INCOME", "EXPENSE"],
        from,
        to,
      );

      const income = rows.filter((r) => r.type === "INCOME");
      const expense = rows.filter((r) => r.type === "EXPENSE");
      const net = (pick: (list: ConsolidatedRow[]) => Decimal) =>
        pick(income).sub(pick(expense)).toString();

      return {
        from,
        to,
        ...this.header(group, basis),
        income,
        expense,
        totals: {
          branches: Object.fromEntries(
            basis.included.map((b) => [
              b.id,
              {
                income: sumOfBranch(income, b.id).toString(),
                expense: sumOfBranch(expense, b.id).toString(),
                netProfit: net((list) => sumOfBranch(list, b.id)),
              },
            ]),
          ),
          income: sumOf(income, "consolidated").toString(),
          expense: sumOf(expense, "consolidated").toString(),
          netProfit: net((list) => sumOf(list, "consolidated")),
        },
        checks: {
          // Charges between branches are income in one and expense in the
          // other, so removing them must leave the profit where it was.
          eliminationsBalance: difference.isZero(),
          eliminationDifference: difference.toString(),
          naming,
        },
      };
    });
  }

  async balanceSheet(group: GroupContext, asOf: Date) {
    return runUnscoped("consolidating the caller's own group", async () => {
      const basis = await this.basis(group, asOf);
      const { rows, naming, difference } = await this.statement(
        basis,
        ["ASSET", "LIABILITY", "EQUITY"],
        undefined,
        asOf,
      );
      const results = await this.statement(basis, ["INCOME", "EXPENSE"], undefined, asOf);

      const pick = (type: AccountType) => rows.filter((r) => r.type === type);
      const assets = pick("ASSET");
      const liabilities = pick("LIABILITY");
      const equity = pick("EQUITY");

      // As on a single branch's balance sheet: the result to date has not been
      // closed to an account, so it is folded in rather than left out.
      const retained = (value: (list: ConsolidatedRow[]) => Decimal) =>
        value(results.rows.filter((r) => r.type === "INCOME")).sub(
          value(results.rows.filter((r) => r.type === "EXPENSE")),
        );

      const totalAssets = sumOf(assets, "consolidated");
      const totalLiabilities = sumOf(liabilities, "consolidated");
      const retainedTotal = retained((l) => sumOf(l, "consolidated"));
      const totalEquity = sumOf(equity, "consolidated").add(retainedTotal);

      return {
        asOf,
        ...this.header(group, basis),
        assets,
        liabilities,
        equity,
        retainedEarnings: {
          branches: Object.fromEntries(
            basis.included.map((b) => [b.id, retained((l) => sumOfBranch(l, b.id)).toString()]),
          ),
          consolidated: retainedTotal.toString(),
        },
        totals: {
          assets: totalAssets.toString(),
          liabilities: totalLiabilities.toString(),
          equity: totalEquity.toString(),
          liabilitiesAndEquity: totalLiabilities.add(totalEquity).toString(),
        },
        checks: {
          balanced: money(totalAssets.sub(totalLiabilities).sub(totalEquity)).abs().lte(
            // Translation is the only source of a difference here, and only
            // ever of kobo. In one currency the two sides are exact.
            basis.included.some((b) => b.baseCurrencyCode !== group.reportingCurrencyCode)
              ? new Decimal("0.05")
              : ZERO,
          ),
          // The balance sheet half and the results half are removed together,
          // so only their sum has to come to nothing.
          eliminationsBalance: difference.add(results.difference).isZero(),
          eliminationDifference: difference.add(results.difference).toString(),
          naming,
        },
      };
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /**
   * Which branches are in, at what rate, and which had to be left out.
   *
   * A branch whose currency cannot be translated is excluded and named.
   * Adding its figures in as they stand would put cedis and naira in one
   * total; guessing a rate would be worse, because it would look right.
   *
   * One rate, the latest on or before the statement date, for everything. That
   * is simpler than IAS 21, which wants the average rate for results and the
   * historical one for equity, and the screen says so.
   */
  private async basis(group: GroupContext, asOf: Date) {
    const branches: Branch[] = await this.prisma.organization.findMany({
      where: { id: { in: group.branchIds } },
      select: { id: true, name: true, baseCurrencyCode: true, isActive: true },
      orderBy: { createdAt: "asc" },
    });

    const rates = new Map<string, Decimal>();
    const excluded: { id: string; name: string; reason: string }[] = [];

    for (const branch of branches) {
      if (branch.baseCurrencyCode === group.reportingCurrencyCode) {
        rates.set(branch.id, new Decimal(1));
        continue;
      }
      // The branch's own table says what one unit of the reporting currency is
      // worth in its books, so its figures are divided by it.
      const rate = await this.prisma.exchangeRate.findFirst({
        where: {
          organizationId: branch.id,
          currencyCode: group.reportingCurrencyCode,
          effectiveDate: { lte: asOf },
        },
        orderBy: { effectiveDate: "desc" },
        select: { rateToBase: true },
      });
      if (rate && !new Decimal(rate.rateToBase).isZero()) {
        rates.set(branch.id, new Decimal(rate.rateToBase));
      } else {
        excluded.push({
          id: branch.id,
          name: branch.name,
          reason:
            `Keeps its books in ${branch.baseCurrencyCode} and has no ` +
            `${group.reportingCurrencyCode} exchange rate on or before this date`,
        });
      }
    }

    return { included: branches.filter((b) => rates.has(b.id)), excluded, rates };
  }

  private header(group: GroupContext, basis: Awaited<ReturnType<ConsolidationService["basis"]>>) {
    return {
      group: group.groupName,
      currencyCode: group.reportingCurrencyCode,
      branches: basis.included.map((b) => ({
        id: b.id,
        name: b.name,
        currencyCode: b.baseCurrencyCode,
        rate: basis.rates.get(b.id)!.toString(),
        translated: b.baseCurrencyCode !== group.reportingCurrencyCode,
      })),
      excluded: basis.excluded,
      complete: basis.excluded.length === 0,
    };
  }

  private async statement(
    basis: Awaited<ReturnType<ConsolidationService["basis"]>>,
    types: AccountType[],
    from: Date | undefined,
    to: Date,
  ) {
    const ids = basis.included.map((b) => b.id);
    const posted = {
      organizationId: { in: ids },
      journalEntry: {
        status: { not: "DRAFT" as const },
        entryDate: { ...(from && { gte: from }), lte: to },
      },
    };

    const [accounts, sums, partnered] = await Promise.all([
      this.prisma.account.findMany({
        where: { organizationId: { in: ids }, type: { in: types } },
        select: { id: true, code: true, name: true, type: true, organizationId: true },
      }),
      this.prisma.journalLine.groupBy({
        by: ["accountId"],
        where: { ...posted, account: { type: { in: types } } },
        _sum: { debit: true, credit: true },
      }),
      this.prisma.journalLine.groupBy({
        by: ["accountId"],
        where: {
          ...posted,
          account: { type: { in: types }, isIntercompany: true },
          partnerType: INTERCOMPANY_PARTNER,
          // Only against branches that are in this statement. What one owes a
          // branch that had to be left out has no other half here to remove,
          // and is, as far as these figures go, owed to an outsider.
          partnerId: { in: ids },
        },
        _sum: { debit: true, credit: true },
      }),
    ]);

    const byId = new Map(accounts.map((a) => [a.id, a]));
    const toBalances = (groups: typeof sums): BranchBalance[] =>
      groups.flatMap((g) => {
        const account = byId.get(g.accountId);
        if (!account) return [];
        const net = new Decimal(g._sum.debit ?? 0).sub(g._sum.credit ?? 0);
        const own = DEBIT_NORMAL.includes(account.type) ? net : net.negated();
        return [
          {
            organizationId: account.organizationId,
            code: account.code,
            name: account.name,
            type: account.type,
            amount: own.div(basis.rates.get(account.organizationId)!),
          },
        ];
      });

    const eliminations = toBalances(partnered);
    const { rows, naming } = consolidate(toBalances(sums), eliminations);
    return { rows, naming, difference: eliminationDifference(eliminations) };
  }
}
