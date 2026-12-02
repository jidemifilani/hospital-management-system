"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Plus } from "lucide-react";
import { api } from "@/lib/api-client";
import { apiErrorMessage } from "@/lib/api-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/components/ui/use-toast";
import { Failed, FormError, groupKeys, Loading, pretty, ROLES, type Branch } from "./shared";

interface People {
  departments: { id: string; name: string }[];
  people: {
    id: string;
    userId: string;
    name: string;
    email: string;
    role: string;
    isActive: boolean;
    isHome: boolean;
    department: string | null;
  }[];
}

export function Branches({ currency }: { currency: string }) {
  const [opening, setOpening] = useState(false);
  const [editing, setEditing] = useState<Branch | null>(null);
  const [people, setPeople] = useState<Branch | null>(null);

  const { data, isLoading, isError, error, refetch } = useQuery<Branch[]>({
    queryKey: groupKeys.branches,
    queryFn: () => api.get("/group/branches").then((r) => r.data),
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-muted-foreground">
          Each branch keeps its own patients, staff and books. Somebody who works in two is added to
          both, and can be something different in each.
        </p>
        <Button className="h-11 gap-2" onClick={() => setOpening(true)}>
          <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden />
          Open a branch
        </Button>
      </div>

      {isLoading ? (
        <Loading label="Loading branches" />
      ) : isError || !data ? (
        <Failed error={error} fallback="The branches could not be loaded." onRetry={() => void refetch()} />
      ) : (
        <ul className="grid gap-4 lg:grid-cols-2">
          {data.map((b) => (
            <li key={b.id} className="space-y-3 rounded-xl border p-4">
              <div>
                <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold">
                  {b.name}
                  {b.isCurrent && <Badge variant="info">You are here</Badge>}
                  {!b.isActive && <Badge variant="secondary">Closed</Badge>}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {[b.address, b.phone, b.email].filter(Boolean).join(" · ") || "No contact details yet"}
                </p>
                <p className="text-sm text-muted-foreground">
                  {b.people} {b.people === 1 ? "person" : "people"} · books in {b.baseCurrencyCode}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" className="h-11" onClick={() => setPeople(b)} aria-label={`People in ${b.name}`}>
                  People
                </Button>
                <Button variant="outline" className="h-11" onClick={() => setEditing(b)} aria-label={`Edit ${b.name}`}>
                  Edit
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {opening && <BranchDialog currency={currency} onClose={() => setOpening(false)} />}
      {editing && <BranchDialog currency={currency} branch={editing} onClose={() => setEditing(null)} />}
      {people && <PeopleDialog branch={people} onClose={() => setPeople(null)} />}
    </div>
  );
}

function BranchDialog({
  branch,
  currency,
  onClose,
}: {
  branch?: Branch;
  currency: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [form, setForm] = useState({
    name: branch?.name ?? "",
    address: branch?.address ?? "",
    phone: branch?.phone ?? "",
    email: branch?.email ?? "",
    baseCurrencyCode: branch?.baseCurrencyCode ?? currency,
  });

  const save = useMutation({
    mutationFn: (extra: { isActive?: boolean }) => {
      const { baseCurrencyCode, ...rest } = form;
      return branch
        ? api.patch(`/group/branches/${branch.id}`, { ...rest, ...extra })
        : api.post("/group/branches", { ...rest, baseCurrencyCode: baseCurrencyCode.toUpperCase() });
    },
    onSuccess: () => {
      toast(
        branch
          ? { title: "Branch saved" }
          : { title: `${form.name} is open`, description: "Switch to it from the top of the screen to add its staff." },
      );
      void queryClient.invalidateQueries({ queryKey: ["group"] });
      // The header offers the switcher only once there is somewhere to go.
      if (branch) onClose();
      else window.location.reload();
    },
  });

  const ready = form.name.trim() && /^[A-Za-z]{3}$/.test(form.baseCurrencyCode);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{branch ? `Edit ${branch.name}` : "Open a branch"}</DialogTitle>
          <DialogDescription>
            {branch
              ? "Its currency cannot be changed: everything already posted is in it."
              : "It starts with one department, a chart of accounts and you as its administrator."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !save.isPending) save.mutate({});
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="branch-name">Branch name</Label>
            <Input id="branch-name" className="h-11" maxLength={160} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="branch-address">Address</Label>
            <Input id="branch-address" className="h-11" maxLength={300} value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="branch-phone">Phone</Label>
              <Input id="branch-phone" type="tel" className="h-11" maxLength={40} value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="branch-email">Contact email</Label>
              <Input id="branch-email" type="email" className="h-11" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </div>
          </div>
          {!branch && (
            <div className="space-y-1">
              <Label htmlFor="branch-currency">Currency of its books</Label>
              <Input
                id="branch-currency" className="h-11 w-28 uppercase" maxLength={3} aria-describedby="branch-currency-hint"
                value={form.baseCurrencyCode} onChange={(e) => setForm({ ...form, baseCurrencyCode: e.target.value })}
              />
              <p id="branch-currency-hint" className="text-sm text-muted-foreground">
                Three letters, such as NGN. It cannot be changed later.
              </p>
            </div>
          )}
          <FormError error={save.error} fallback="The branch could not be saved. Please try again." />
          <DialogFooter className="gap-2 sm:gap-0">
            {branch && !branch.isCurrent && (
              <Button
                type="button"
                variant="outline"
                className="sm:mr-auto"
                disabled={save.isPending}
                onClick={() => save.mutate({ isActive: !branch.isActive })}
              >
                {branch.isActive ? "Close this branch" : "Reopen this branch"}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!ready || save.isPending}>
              {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
              {branch ? "Save" : "Open it"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PeopleDialog({ branch, onClose }: { branch: Branch; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [form, setForm] = useState({ email: "", role: "", departmentId: "" });

  const { data, isLoading, isError, error, refetch } = useQuery<People>({
    queryKey: groupKeys.people(branch.id),
    queryFn: () => api.get(`/group/branches/${branch.id}/people`).then((r) => r.data),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: groupKeys.people(branch.id) });
    void queryClient.invalidateQueries({ queryKey: groupKeys.branches });
  };

  const add = useMutation({
    mutationFn: () => api.post(`/group/branches/${branch.id}/people`, form),
    onSuccess: () => {
      toast({ title: `${form.email} can now work in ${branch.name}` });
      setForm({ email: "", role: "", departmentId: "" });
      refresh();
    },
  });

  const change = useMutation({
    mutationFn: ({ id, ...body }: { id: string; role?: string; isActive?: boolean }) =>
      api.patch(`/group/branches/${branch.id}/people/${id}`, body),
    onSuccess: refresh,
    onError: (e) =>
      toast({ title: apiErrorMessage(e, "That could not be changed"), variant: "destructive" }),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>People in {branch.name}</DialogTitle>
          <DialogDescription>
            Add somebody who already has an account at another branch. To create a new account,
            switch to {branch.name} and use Staff.
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-3 rounded-xl border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (form.email && form.role && !add.isPending) add.mutate();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="person-email">Their email</Label>
              <Input id="person-email" type="email" className="h-11" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="person-role">Role here</Label>
              <Select value={form.role} onValueChange={(role) => setForm({ ...form, role })}>
                <SelectTrigger id="person-role" className="h-11"><SelectValue placeholder="Choose" /></SelectTrigger>
                <SelectContent>
                  {ROLES.map((r) => <SelectItem key={r} value={r}>{pretty(r)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="person-department">Department</Label>
              <Select value={form.departmentId} onValueChange={(departmentId) => setForm({ ...form, departmentId })}>
                <SelectTrigger id="person-department" className="h-11"><SelectValue placeholder="First available" /></SelectTrigger>
                <SelectContent>
                  {data?.departments.map((d) => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <FormError error={add.error} fallback="They could not be added. Please try again." />
          <Button type="submit" className="h-11" disabled={!form.email || !form.role || add.isPending}>
            {add.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
            Add them
          </Button>
        </form>

        {isLoading ? (
          <Loading label="Loading people" />
        ) : isError || !data ? (
          <Failed error={error} fallback="The list could not be loaded." onRetry={() => void refetch()} />
        ) : (
          <ul className="divide-y rounded-xl border" aria-label={`People in ${branch.name}`}>
            {data.people.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {p.name}
                    {!p.isHome && <Badge variant="secondary" className="ml-2">From another branch</Badge>}
                    {!p.isActive && <Badge variant="outline" className="ml-2">No access</Badge>}
                  </p>
                  <p className="truncate text-sm text-muted-foreground">
                    {[p.email, p.department].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <Select
                  value={p.role}
                  onValueChange={(role) => change.mutate({ id: p.id, role })}
                  disabled={change.isPending}
                >
                  <SelectTrigger className="h-11 w-44" aria-label={`Role of ${p.name}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {ROLES.map((r) => <SelectItem key={r} value={r}>{pretty(r)}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  className="h-11"
                  disabled={change.isPending}
                  aria-label={`${p.isActive ? "Remove access for" : "Restore access for"} ${p.name}`}
                  onClick={() => change.mutate({ id: p.id, isActive: !p.isActive })}
                >
                  {p.isActive ? "Remove access" : "Restore access"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
