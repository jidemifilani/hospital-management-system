"use client";

import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, TriangleAlert } from "lucide-react";
import { api } from "@/lib/api-client";
import { exportToCsv } from "@/lib/csv-export";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Period } from "./overview";
import { Empty, Failed, Loading, localDate, money, monthStart, ScrollTable } from "./shared";

interface Row {
  code: string;
  name: string;
  branches: Record<string, string>;
  total: string;
  elimination: string;
  consolidated: string;
}

interface Header {
  group: string;
  currencyCode: string;
  branches: { id: string; name: string; currencyCode: string; rate: string; translated: boolean }[];
  excluded: { id: string; name: string; reason: string }[];
  complete: boolean;
  checks: {
    balanced?: boolean;
    eliminationsBalance: boolean;
    eliminationDifference: string;
    naming: { code: string; names: string[] }[];
  };
}

interface ProfitAndLoss extends Header {
  income: Row[];
  expense: Row[];
  totals: {
    branches: Record<string, { income: string; expense: string; netProfit: string }>;
    income: string;
    expense: string;
    netProfit: string;
  };
}

interface BalanceSheet extends Header {
  assets: Row[];
  liabilities: Row[];
  equity: Row[];
  retainedEarnings: { branches: Record<string, string>; consolidated: string };
  totals: { assets: string; liabilities: string; equity: string; liabilitiesAndEquity: string };
}

export function Statements({ currency }: { currency: string }) {
  return (
    <Tabs defaultValue="pl">
      <TabsList className="h-11">
        <TabsTrigger value="pl" className="h-9">Profit and loss</TabsTrigger>
        <TabsTrigger value="bs" className="h-9">Balance sheet</TabsTrigger>
      </TabsList>
      <TabsContent value="pl" className="pt-4"><ProfitAndLossView currency={currency} /></TabsContent>
      <TabsContent value="bs" className="pt-4"><BalanceSheetView currency={currency} /></TabsContent>
    </Tabs>
  );
}

/**
 * What a reader has to know before believing the figures.
 *
 * Above them, not below: a total missing a branch looks exactly like a total
 * with all of them in.
 */
function Warnings({ data }: { data: Header }) {
  const items: ReactNode[] = [
    ...data.excluded.map((b) => (
      <span key={b.id}>
        <strong>{b.name} is not included.</strong> {b.reason}. Set the rate in that branch&apos;s
        accounting screen.
      </span>
    )),
    ...(data.checks.eliminationsBalance
      ? []
      : [
          <span key="elim">
            <strong>What the branches owe each other does not agree</strong>, by{" "}
            {money(data.checks.eliminationDifference, data.currencyCode)}. Something reached an
            intercompany account in only one branch.
          </span>,
        ]),
    ...(data.checks.balanced === false
      ? [<span key="bal"><strong>This balance sheet does not balance.</strong> Do not rely on it.</span>]
      : []),
    ...data.checks.naming.map((n) => (
      <span key={n.code}>
        Account <strong>{n.code}</strong> is called different things in different branches:{" "}
        {n.names.join(", ")}. Check that they are the same account.
      </span>
    )),
  ];

  const translated = data.branches.filter((b) => b.translated);

  return (
    <>
      {items.length > 0 && (
        <ul role="alert" className="space-y-2 rounded-xl border border-destructive p-4 text-sm">
          {items.map((item, i) => (
            <li key={i} className="flex gap-2">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" strokeWidth={1.75} aria-hidden />
              {item}
            </li>
          ))}
        </ul>
      )}
      {translated.length > 0 && (
        <p className="text-sm text-muted-foreground">
          {translated
            .map((b) => `${b.name} translated from ${b.currencyCode} at ${b.rate} to the ${data.currencyCode}`)
            .join(". ")}
          . One rate, the latest on the statement date, is used throughout, which is simpler than
          IAS 21 requires for published accounts.
        </p>
      )}
    </>
  );
}

const number = "whitespace-nowrap px-4 py-2 text-right tabular-nums";

function StatementTable({
  label,
  data,
  sections,
}: {
  label: string;
  data: Header;
  sections: {
    title: string;
    rows: Row[];
    total?: { label: string; branches?: Record<string, string>; value: string };
  }[];
}) {
  const eliminations = sections.some((s) => s.rows.some((r) => Number(r.elimination) !== 0));
  const columns = data.branches.length + (eliminations ? 1 : 0) + 1;

  return (
    <ScrollTable label={label}>
      <table className="w-full text-sm">
        <caption className="sr-only">
          {label}, in {data.currencyCode}
        </caption>
        <thead>
          <tr className="border-b bg-muted text-left">
            <th scope="col" className="sticky left-0 bg-muted px-4 py-3 font-medium">Account</th>
            {data.branches.map((b) => (
              <th key={b.id} scope="col" className={cn(number, "font-medium")}>{b.name}</th>
            ))}
            {eliminations && (
              <th scope="col" className={cn(number, "font-medium")}>Between branches</th>
            )}
            <th scope="col" className={cn(number, "font-semibold")}>Group</th>
          </tr>
        </thead>
        {sections.map((s) => (
          <tbody key={s.title} className="border-b">
            <tr>
              <th scope="rowgroup" colSpan={columns + 1} className="px-4 pb-1 pt-4 text-left font-semibold">
                {s.title}
              </th>
            </tr>
            {s.rows.map((r) => (
              <tr key={`${s.title}-${r.code}`}>
                <th scope="row" className="sticky left-0 bg-background px-4 py-2 text-left font-normal">
                  <span className="mr-2 tabular-nums text-muted-foreground">{r.code}</span>
                  {r.name}
                </th>
                {data.branches.map((b) => (
                  <td key={b.id} className={number}>{money(r.branches[b.id] ?? 0)}</td>
                ))}
                {eliminations && <td className={number}>{money(r.elimination)}</td>}
                <td className={cn(number, "font-medium")}>{money(r.consolidated)}</td>
              </tr>
            ))}
            {s.total && (
              <tr className="border-t">
                <th scope="row" className="sticky left-0 bg-background px-4 py-2 text-left font-semibold">
                  {s.total.label}
                </th>
                {data.branches.map((b) => (
                  <td key={b.id} className={cn(number, "font-semibold")}>
                    {s.total!.branches ? money(s.total!.branches[b.id] ?? 0) : ""}
                  </td>
                ))}
                {eliminations && <td className={number} />}
                <td className={cn(number, "font-semibold")}>{money(s.total.value)}</td>
              </tr>
            )}
          </tbody>
        ))}
      </table>
    </ScrollTable>
  );
}

const csvRows = (data: Header, sections: { title: string; rows: Row[] }[]) =>
  sections.flatMap((s) =>
    s.rows.map((r) => ({
      Section: s.title,
      Code: r.code,
      Account: r.name,
      ...Object.fromEntries(data.branches.map((b) => [b.name, r.branches[b.id] ?? "0"])),
      "Between branches": r.elimination,
      Group: r.consolidated,
    })),
  );

function Export({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="outline" className="h-11 gap-2" onClick={onClick}>
      <Download className="h-4 w-4" strokeWidth={1.75} aria-hidden />
      Export CSV
    </Button>
  );
}

function ProfitAndLossView({ currency }: { currency: string }) {
  const [from, setFrom] = useState(monthStart);
  const [to, setTo] = useState(() => localDate());

  const { data, isLoading, isError, error, refetch } = useQuery<ProfitAndLoss>({
    queryKey: ["group", "pl", from, to],
    queryFn: () =>
      api.get("/group/consolidation/profit-and-loss", { params: { from, to } }).then((r) => r.data),
    enabled: !!from && !!to,
    placeholderData: (previous) => previous,
  });

  const sections = data
    ? [
        {
          title: "Income",
          rows: data.income,
          total: {
            label: "Total income",
            value: data.totals.income,
            branches: Object.fromEntries(
              Object.entries(data.totals.branches).map(([id, t]) => [id, t.income]),
            ),
          },
        },
        {
          title: "Expenses",
          rows: data.expense,
          total: {
            label: "Total expenses",
            value: data.totals.expense,
            branches: Object.fromEntries(
              Object.entries(data.totals.branches).map(([id, t]) => [id, t.expense]),
            ),
          },
        },
        {
          title: "Result",
          rows: [],
          total: {
            label: Number(data.totals.netProfit) < 0 ? "Net loss" : "Net profit",
            value: data.totals.netProfit,
            branches: Object.fromEntries(
              Object.entries(data.totals.branches).map(([id, t]) => [id, t.netProfit]),
            ),
          },
        },
      ]
    : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <Period from={from} to={to} onFrom={setFrom} onTo={setTo} />
        {data && <Export onClick={() => exportToCsv("group-profit-and-loss", csvRows(data, sections))} />}
      </div>
      {isLoading ? (
        <Loading label="Loading the profit and loss" rows={8} />
      ) : isError || !data ? (
        <Failed error={error} fallback="The statement could not be loaded." onRetry={() => void refetch()} />
      ) : (
        <>
          <Warnings data={data} />
          {data.income.length + data.expense.length === 0 ? (
            <Empty title="Nothing was posted in this period">
              <p>Choose other dates, or post to a branch&apos;s ledger first.</p>
            </Empty>
          ) : (
            <StatementTable label={`Group profit and loss in ${currency}`} data={data} sections={sections} />
          )}
        </>
      )}
    </div>
  );
}

function BalanceSheetView({ currency }: { currency: string }) {
  const [asOf, setAsOf] = useState(() => localDate());

  const { data, isLoading, isError, error, refetch } = useQuery<BalanceSheet>({
    queryKey: ["group", "bs", asOf],
    queryFn: () =>
      api.get("/group/consolidation/balance-sheet", { params: { asOf } }).then((r) => r.data),
    enabled: !!asOf,
    placeholderData: (previous) => previous,
  });

  const sections = data
    ? [
        { title: "Assets", rows: data.assets, total: { label: "Total assets", value: data.totals.assets } },
        {
          title: "Liabilities",
          rows: data.liabilities,
          total: { label: "Total liabilities", value: data.totals.liabilities },
        },
        {
          title: "Equity",
          rows: [
            ...data.equity,
            {
              code: "",
              name: "Retained earnings to date",
              branches: data.retainedEarnings.branches,
              total: "0",
              elimination: "0",
              consolidated: data.retainedEarnings.consolidated,
            },
          ],
          total: { label: "Total equity", value: data.totals.equity },
        },
        {
          title: "Check",
          rows: [],
          total: { label: "Liabilities and equity", value: data.totals.liabilitiesAndEquity },
        },
      ]
    : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <Label htmlFor="bs-date">As at</Label>
          <Input id="bs-date" type="date" className="h-11 w-44" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </div>
        {data && <Export onClick={() => exportToCsv("group-balance-sheet", csvRows(data, sections))} />}
      </div>
      {isLoading ? (
        <Loading label="Loading the balance sheet" rows={8} />
      ) : isError || !data ? (
        <Failed error={error} fallback="The statement could not be loaded." onRetry={() => void refetch()} />
      ) : (
        <>
          <Warnings data={data} />
          <StatementTable label={`Group balance sheet in ${currency}`} data={data} sections={sections} />
        </>
      )}
    </div>
  );
}
