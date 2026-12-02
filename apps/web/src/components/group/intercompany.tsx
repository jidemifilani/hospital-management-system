"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Loader2, Plus } from "lucide-react";
import { api } from "@/lib/api-client";
import { formatDate } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/components/ui/use-toast";
import {
  Empty, Failed, FormError, groupKeys, Loading, localDate, money, pretty, type Branch,
} from "./shared";

type Kind = "CHARGE" | "FUNDS_TRANSFER" | "SETTLEMENT";

interface Transaction {
  id: string;
  reference: string;
  kind: Kind;
  status: "PENDING" | "ACCEPTED" | "REJECTED" | "CANCELLED" | "REVERSED";
  fromOrganization: { id: string; name: string };
  toOrganization: { id: string; name: string };
  amount: string;
  currencyCode: string;
  description: string;
  entryDate: string;
  createdBy: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  canAnswer: boolean;
  canCancel: boolean;
  canReverse: boolean;
}

interface Balance {
  debtor: string;
  debtorId: string;
  creditor: string;
  creditorId: string;
  currencyCode: string;
  amount: string;
}

const KIND: Record<Kind, { label: string; help: string }> = {
  CHARGE: {
    label: "Charge for work done",
    help: "Your branch did something for the other: tests, a theatre session, staff time. They will owe you for it.",
  },
  FUNDS_TRANSFER: {
    label: "Send money",
    help: "Your branch's bank pays the other's. They will owe it back.",
  },
  SETTLEMENT: {
    label: "Pay what we owe",
    help: "Your branch's bank pays off some or all of what you owe the other.",
  },
};

const STATUS: Record<Transaction["status"], "warning" | "success" | "secondary"> = {
  PENDING: "warning",
  ACCEPTED: "success",
  REJECTED: "secondary",
  CANCELLED: "secondary",
  REVERSED: "secondary",
};

export function Intercompany() {
  const [creating, setCreating] = useState(false);
  const [acting, setActing] = useState<{ row: Transaction; action: "ACCEPT" | "REJECT" | "REVERSE" } | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const list = useQuery<Transaction[]>({
    queryKey: groupKeys.intercompany,
    queryFn: () => api.get("/group/intercompany").then((r) => r.data),
  });
  const balances = useQuery<Balance[]>({
    queryKey: groupKeys.balances,
    queryFn: () => api.get("/group/intercompany/balances").then((r) => r.data),
  });

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["group"] });

  const cancel = useMutation({
    mutationFn: (id: string) => api.post(`/group/intercompany/${id}/cancel`),
    onSuccess: () => {
      toast({ title: "Withdrawn" });
      refresh();
    },
    onError: (e: Error) => toast({ title: e.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-muted-foreground">
          What one branch charges, sends or repays another. Nothing is posted until somebody in the
          other branch accepts it, and then both sets of books are written together.
        </p>
        <Button className="h-11 gap-2" onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden />
          Record a dealing
        </Button>
      </div>

      <section aria-labelledby="owed-heading" className="space-y-2">
        <h2 id="owed-heading" className="text-lg font-semibold">Who owes whom</h2>
        {balances.isLoading ? (
          <Loading label="Loading balances" rows={1} />
        ) : balances.isError || !balances.data ? (
          <Failed error={balances.error} fallback="The balances could not be loaded." onRetry={() => void balances.refetch()} />
        ) : balances.data.length === 0 ? (
          <p className="text-muted-foreground">No branch owes another anything.</p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {balances.data.map((b) => (
              <li key={`${b.debtorId}-${b.creditorId}`} className="rounded-xl border p-4">
                <p className="text-xl font-semibold tabular-nums">{money(b.amount, b.currencyCode)}</p>
                <p className="text-sm text-muted-foreground">
                  {b.debtor} owes {b.creditor}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="dealings-heading" className="space-y-2">
        <h2 id="dealings-heading" className="text-lg font-semibold">Dealings</h2>
        {list.isLoading ? (
          <Loading label="Loading dealings" />
        ) : list.isError || !list.data ? (
          <Failed error={list.error} fallback="The dealings could not be loaded." onRetry={() => void list.refetch()} />
        ) : list.data.length === 0 ? (
          <Empty title="Nothing between branches yet">
            <p>Record the first charge or transfer, and the other branch will be asked to accept it.</p>
          </Empty>
        ) : (
          <ul className="space-y-3">
            {list.data.map((t) => (
              <li key={t.id} className="rounded-xl border p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <p className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium">{t.fromOrganization.name}</span>
                      <ArrowRight className="h-4 w-4 text-muted-foreground" strokeWidth={1.75} aria-label="to" />
                      <span className="font-medium">{t.toOrganization.name}</span>
                      <Badge variant={STATUS[t.status]}>
                        {t.status === "PENDING" ? "Waiting for an answer" : pretty(t.status)}
                      </Badge>
                    </p>
                    <p className="break-words">{t.description}</p>
                    <p className="text-sm text-muted-foreground">
                      {KIND[t.kind].label} · {t.reference} · {formatDate(t.entryDate)} · by {t.createdBy}
                      {t.decidedBy && ` · ${pretty(t.status).toLowerCase()} by ${t.decidedBy}`}
                      {t.decisionNote && `: ${t.decisionNote}`}
                    </p>
                  </div>
                  <p className="text-lg font-semibold tabular-nums">{money(t.amount, t.currencyCode)}</p>
                </div>
                {(t.canAnswer || t.canCancel || t.canReverse) && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {t.canAnswer && (
                      <>
                        <Button className="h-11" onClick={() => setActing({ row: t, action: "ACCEPT" })}>Accept</Button>
                        <Button variant="outline" className="h-11" onClick={() => setActing({ row: t, action: "REJECT" })}>
                          Reject
                        </Button>
                      </>
                    )}
                    {t.canCancel && (
                      <Button variant="outline" className="h-11" disabled={cancel.isPending} onClick={() => cancel.mutate(t.id)}>
                        Withdraw
                      </Button>
                    )}
                    {t.canReverse && (
                      <Button variant="outline" className="h-11" onClick={() => setActing({ row: t, action: "REVERSE" })}>
                        Reverse
                      </Button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {creating && (
        <CreateDialog
          balances={balances.data ?? []}
          onClose={() => setCreating(false)}
          onDone={() => {
            setCreating(false);
            refresh();
          }}
        />
      )}
      {acting && (
        <ActDialog
          {...acting}
          onClose={() => setActing(null)}
          onDone={() => {
            setActing(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}

function CreateDialog({
  balances,
  onClose,
  onDone,
}: {
  balances: Balance[];
  onClose: () => void;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState({
    kind: "CHARGE" as Kind,
    toOrganizationId: "",
    amount: "",
    description: "",
    entryDate: localDate(),
  });

  const { data: branches = [] } = useQuery<Branch[]>({
    queryKey: groupKeys.branches,
    queryFn: () => api.get("/group/branches").then((r) => r.data),
  });
  const here = branches.find((b) => b.isCurrent);
  const others = branches.filter((b) => !b.isCurrent && b.isActive);
  const owed = balances.find(
    (b) => b.debtorId === here?.id && b.creditorId === form.toOrganizationId,
  );

  const amount = Number(form.amount);
  const ready = form.toOrganizationId && amount > 0 && form.description.trim() && form.entryDate;

  const create = useMutation({
    mutationFn: () =>
      api.post("/group/intercompany", {
        ...form,
        amount,
        description: form.description.trim(),
      }),
    onSuccess: () => {
      toast({ title: "Recorded", description: "The other branch has been asked to accept it." });
      onDone();
    },
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Record a dealing</DialogTitle>
          <DialogDescription>
            From {here?.name ?? "your branch"}. To record one from another branch, switch to it first.
          </DialogDescription>
        </DialogHeader>
        {branches.length > 0 && others.length === 0 ? (
          <p className="text-muted-foreground">
            There is no other open branch to deal with. Open one from the Branches tab.
          </p>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (ready && !create.isPending) create.mutate();
            }}
          >
            <div className="space-y-1">
              <Label htmlFor="ic-kind">What happened</Label>
              <Select value={form.kind} onValueChange={(v) => setForm({ ...form, kind: v as Kind })}>
                <SelectTrigger id="ic-kind" className="h-11" aria-describedby="ic-kind-help"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(Object.keys(KIND) as Kind[]).map((k) => (
                    <SelectItem key={k} value={k}>{KIND[k].label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p id="ic-kind-help" className="text-sm text-muted-foreground">{KIND[form.kind].help}</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="ic-to">Other branch</Label>
              <Select value={form.toOrganizationId} onValueChange={(v) => setForm({ ...form, toOrganizationId: v })}>
                <SelectTrigger id="ic-to" className="h-11"><SelectValue placeholder="Choose a branch" /></SelectTrigger>
                <SelectContent>
                  {others.map((b) => <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>)}
                </SelectContent>
              </Select>
              {form.kind === "SETTLEMENT" && form.toOrganizationId && (
                <p className="text-sm text-muted-foreground" aria-live="polite">
                  {owed ? `You owe them ${money(owed.amount, owed.currencyCode)}.` : "You owe them nothing."}
                </p>
              )}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="ic-amount">Amount{here && ` (${here.baseCurrencyCode})`}</Label>
                <Input
                  id="ic-amount" type="number" inputMode="decimal" min="0.01" step="0.01" className="h-11"
                  value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ic-date">Date</Label>
                <Input
                  id="ic-date" type="date" className="h-11" max={localDate()}
                  value={form.entryDate} onChange={(e) => setForm({ ...form, entryDate: e.target.value })}
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="ic-description">What it was for</Label>
              <Input
                id="ic-description" maxLength={300} className="h-11" placeholder="Histology, November"
                value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
            </div>
            <FormError error={create.error} fallback="It could not be recorded. Please try again." />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={!ready || create.isPending}>
                {create.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
                Record it
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

const ACTION = {
  ACCEPT: {
    title: "Accept this?",
    body: "It will be posted to both branches' books straight away.",
    field: "Note (optional)",
    button: "Accept and post",
    done: "Accepted and posted in both branches",
    needsText: false,
  },
  REJECT: {
    title: "Reject this?",
    body: "Nothing will be posted, and the other branch will see why.",
    field: "Why (optional)",
    button: "Reject",
    done: "Rejected. Nothing was posted",
    needsText: false,
  },
  REVERSE: {
    title: "Reverse this?",
    body: "An opposite entry will be posted in both branches. The original stays in the books.",
    field: "Why it is being reversed",
    button: "Reverse in both branches",
    done: "Reversed in both branches",
    needsText: true,
  },
} as const;

function ActDialog({
  row,
  action,
  onClose,
  onDone,
}: {
  row: Transaction;
  action: keyof typeof ACTION;
  onClose: () => void;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [text, setText] = useState("");
  const words = ACTION[action];
  const ready = !words.needsText || text.trim().length >= 3;

  const act = useMutation({
    mutationFn: () =>
      action === "REVERSE"
        ? api.post(`/group/intercompany/${row.id}/reverse`, { reason: text.trim() })
        : api.post(`/group/intercompany/${row.id}/decision`, { decision: action, note: text.trim() }),
    onSuccess: () => {
      toast({ title: words.done });
      onDone();
    },
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{words.title}</DialogTitle>
          <DialogDescription>
            {row.fromOrganization.name} to {row.toOrganization.name}, {money(row.amount, row.currencyCode)}:{" "}
            {row.description}. {words.body}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !act.isPending) act.mutate();
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="ic-note">{words.field}</Label>
            <Input id="ic-note" className="h-11" maxLength={300} value={text} onChange={(e) => setText(e.target.value)} />
          </div>
          <FormError error={act.error} fallback="That could not be done. Please try again." />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              variant={action === "ACCEPT" ? "default" : "destructive"}
              disabled={!ready || act.isPending}
            >
              {act.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
              {words.button}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
