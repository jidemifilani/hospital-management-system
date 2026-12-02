import { Decimal } from "@prisma/client/runtime/library";
import type { AccountType, IntercompanyKind } from "@prisma/client";
import { consolidate, eliminationDifference, type BranchBalance } from "./consolidation.service";
import { INTERCOMPANY_PARTNER, postingsFor } from "./intercompany.service";
import { DEFAULT_CHART, INTERCOMPANY_ACCOUNT_CODES } from "../accounting/chart-of-accounts";
import type { PostLine } from "../accounting/accounting.service";

const balance = (
  organizationId: string,
  code: string,
  type: AccountType,
  amount: number | string,
  name = code,
): BranchBalance => ({ organizationId, code, name, type, amount: new Decimal(amount) });

const typeOf = (code: string) => DEFAULT_CHART.find((a) => a.code === code)!.type;
const DEBIT_NORMAL: AccountType[] = ["ASSET", "EXPENSE"];

/** What a posting does to a branch's balances, on each account's own side. */
const toBalances = (organizationId: string, lines: PostLine[]) =>
  lines.map((l) => {
    const type = typeOf(l.accountCode);
    const net = new Decimal(l.debit ?? 0).sub(l.credit ?? 0);
    return balance(organizationId, l.accountCode, type, (DEBIT_NORMAL.includes(type) ? net : net.negated()).toString());
  });

const eliminable = (organizationId: string, lines: PostLine[]) =>
  toBalances(
    organizationId,
    lines.filter((l) => (INTERCOMPANY_ACCOUNT_CODES as readonly string[]).includes(l.accountCode)),
  );

const KINDS: IntercompanyKind[] = ["CHARGE", "FUNDS_TRANSFER", "SETTLEMENT"];

describe("what an intercompany dealing posts", () => {
  const amount = new Decimal("12345.67");

  it.each(KINDS)("balances in both sets of books: %s", (kind) => {
    const { from, to } = postingsFor(kind, amount, "a", "b");
    for (const lines of [from, to]) {
      const net = lines.reduce((s, l) => s.add(l.debit ?? 0).sub(l.credit ?? 0), new Decimal(0));
      expect(net.toString()).toBe("0");
    }
  });

  it.each(KINDS)("leaves nothing behind once both halves are removed: %s", (kind) => {
    const { from, to } = postingsFor(kind, amount, "a", "b");
    const removed = [...eliminable("a", from), ...eliminable("b", to)];

    expect(removed.length).toBeGreaterThan(0);
    expect(eliminationDifference(removed).toString()).toBe("0");
  });

  it.each(KINDS)("names the other branch on every line that will be removed: %s", (kind) => {
    const { from, to } = postingsFor(kind, amount, "a", "b");
    for (const [lines, partner] of [[from, "b"], [to, "a"]] as const) {
      for (const line of lines) {
        const internal = (INTERCOMPANY_ACCOUNT_CODES as readonly string[]).includes(line.accountCode);
        expect(line.partnerId).toBe(internal ? partner : undefined);
        expect(line.partnerType).toBe(internal ? INTERCOMPANY_PARTNER : undefined);
      }
    }
  });

  it("moves real money only when money moved", () => {
    const touchesBank = (kind: IntercompanyKind) =>
      postingsFor(kind, amount, "a", "b").from.some((l) => l.accountCode === "1020");

    expect(touchesBank("CHARGE")).toBe(false);
    expect(touchesBank("FUNDS_TRANSFER")).toBe(true);
    expect(touchesBank("SETTLEMENT")).toBe(true);
  });

  it("is undone by settling it", () => {
    const charge = postingsFor("CHARGE", amount, "lab", "clinic");
    const settle = postingsFor("SETTLEMENT", amount, "clinic", "lab");

    const owed = (id: string, lines: PostLine[], code: string) =>
      toBalances(id, lines)
        .filter((b) => b.code === code)
        .reduce((s, b) => s.add(b.amount), new Decimal(0));

    expect(
      owed("lab", charge.from, "1240").add(owed("lab", settle.to, "1240")).toString(),
    ).toBe("0");
    expect(
      owed("clinic", charge.to, "2020").add(owed("clinic", settle.from, "2020")).toString(),
    ).toBe("0");
  });

  it("uses accounts the default chart marks as intercompany", () => {
    for (const code of INTERCOMPANY_ACCOUNT_CODES) {
      expect(DEFAULT_CHART.find((a) => a.code === code)?.isIntercompany).toBe(true);
    }
    // And no others: anything marked is removed from the group's figures.
    expect(DEFAULT_CHART.filter((a) => a.isIntercompany).map((a) => a.code).sort()).toEqual(
      [...INTERCOMPANY_ACCOUNT_CODES].sort(),
    );
  });
});

describe("consolidating", () => {
  it("adds the branches up, account by account", () => {
    const { rows } = consolidate(
      [balance("a", "4010", "INCOME", 100), balance("b", "4010", "INCOME", 50)],
      [],
    );
    expect(rows).toEqual([
      expect.objectContaining({
        code: "4010",
        branches: { a: "100", b: "50" },
        total: "150",
        elimination: "0",
        consolidated: "150",
      }),
    ]);
  });

  it("takes out what the branches charged each other", () => {
    const { rows } = consolidate(
      [balance("a", "4080", "INCOME", 30), balance("a", "4010", "INCOME", 100)],
      [balance("a", "4080", "INCOME", 30)],
    );
    expect(rows.find((r) => r.code === "4080")).toMatchObject({
      total: "30",
      elimination: "-30",
      consolidated: "0",
    });
    expect(rows.find((r) => r.code === "4010")).toMatchObject({ consolidated: "100" });
  });

  it("leaves the group's profit exactly where it was", () => {
    const charge = postingsFor("CHARGE", new Decimal(30), "a", "b");
    const balances = [
      balance("a", "4010", "INCOME", 100),
      balance("b", "6010", "EXPENSE", 40),
      ...toBalances("a", charge.from),
      ...toBalances("b", charge.to),
    ];
    const { rows } = consolidate(balances, [
      ...eliminable("a", charge.from),
      ...eliminable("b", charge.to),
    ]);
    const total = (type: AccountType) =>
      rows
        .filter((r) => r.type === type)
        .reduce((s, r) => s.add(r.consolidated), new Decimal(0));

    // 100 earned from patients, 40 spent: 60, whatever moved between branches.
    expect(total("INCOME").sub(total("EXPENSE")).toString()).toBe("60");
  });

  it("does not add an expense into an asset because the codes match", () => {
    const { rows } = consolidate(
      [balance("a", "1500", "ASSET", 10), balance("b", "1500", "EXPENSE", 99)],
      [],
    );
    expect(rows.map((r) => [r.type, r.consolidated])).toEqual([
      ["ASSET", "10"],
      ["EXPENSE", "99"],
    ]);
  });

  it("says when branches call the same account different things", () => {
    const { naming } = consolidate(
      [balance("a", "6050", "EXPENSE", 1, "Medical Supplies"), balance("b", "6050", "EXPENSE", 1, "Fuel")],
      [],
    );
    expect(naming).toEqual([{ code: "6050", names: ["Medical Supplies", "Fuel"] }]);
  });

  it("drops rows that come to nothing, but keeps one that only elimination emptied", () => {
    const { rows } = consolidate(
      [balance("a", "1", "ASSET", 5), balance("a", "1", "ASSET", -5), balance("a", "2", "ASSET", 7)],
      [balance("a", "2", "ASSET", 7)],
    );
    expect(rows.map((r) => r.code)).toEqual(["2"]);
  });

  it("notices when what is removed does not balance", () => {
    // Something reached an intercompany account without its other half.
    expect(eliminationDifference([balance("a", "1240", "ASSET", 100)]).toString()).toBe("100");
  });

  it("does not call a fraction of a kobo an imbalance", () => {
    expect(
      eliminationDifference([
        balance("a", "1240", "ASSET", "33.333333333333333333"),
        balance("b", "2020", "LIABILITY", "33.333333333333333334"),
      ]).isZero(),
    ).toBe(true);
  });

  it("does not print minus nothing", () => {
    const { rows } = consolidate([balance("a", "4010", "INCOME", 1)], []);
    expect(rows[0]!.elimination).toBe("0");
  });
});
