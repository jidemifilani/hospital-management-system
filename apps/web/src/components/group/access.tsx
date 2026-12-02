"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { api } from "@/lib/api-client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/components/ui/use-toast";
import { apiErrorMessage } from "@/lib/api-error";
import { Failed, FormError, groupKeys, Loading } from "./shared";

interface Member {
  id: string;
  role: "GROUP_ADMIN" | "GROUP_FINANCE";
  name: string;
  email: string;
  isYou: boolean;
}

const ROLE = {
  GROUP_ADMIN: "Group administrator",
  GROUP_FINANCE: "Group finance",
} as const;

export function Access() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [form, setForm] = useState<{ email: string; role: keyof typeof ROLE }>({
    email: "",
    role: "GROUP_FINANCE",
  });
  const [removing, setRemoving] = useState<Member | null>(null);

  const { data, isLoading, isError, error, refetch } = useQuery<Member[]>({
    queryKey: groupKeys.members,
    queryFn: () => api.get("/group/members").then((r) => r.data),
  });

  const add = useMutation({
    mutationFn: () => api.post("/group/members", form),
    onSuccess: () => {
      toast({ title: "Access given" });
      setForm({ ...form, email: "" });
      void queryClient.invalidateQueries({ queryKey: groupKeys.members });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/group/members/${id}`),
    onSuccess: () => {
      toast({ title: "Access removed" });
      // Everything, in case it was their own.
      void queryClient.invalidateQueries({ queryKey: ["group"] });
    },
    onError: (e) =>
      toast({ title: apiErrorMessage(e, "That could not be done"), variant: "destructive" }),
    onSettled: () => setRemoving(null),
  });

  return (
    <div className="max-w-3xl space-y-6">
      <p className="text-muted-foreground">
        Who may see the whole group. Running a branch does not give this: the administrator of one
        branch cannot see another&apos;s figures unless they are added here. They also need to be an
        administrator in the branch they work in.
      </p>

      <form
        className="space-y-3 rounded-xl border p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (form.email && !add.isPending) add.mutate();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="access-email">Their email</Label>
            <Input id="access-email" type="email" className="h-11" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="access-role">What they may do</Label>
            <Select value={form.role} onValueChange={(v) => setForm({ ...form, role: v as keyof typeof ROLE })}>
              <SelectTrigger id="access-role" className="h-11" aria-describedby="access-role-hint"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(Object.keys(ROLE) as (keyof typeof ROLE)[]).map((r) => (
                  <SelectItem key={r} value={r}>{ROLE[r]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id="access-role-hint" className="text-sm text-muted-foreground">
              {form.role === "GROUP_ADMIN"
                ? "Everything, including opening branches and giving access."
                : "Reads the group's figures and works the dealings between branches."}
            </p>
          </div>
        </div>
        <FormError error={add.error} fallback="Access could not be given. Please try again." />
        <Button type="submit" className="h-11" disabled={!form.email || add.isPending}>
          {add.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
          Give access
        </Button>
      </form>

      {isLoading ? (
        <Loading label="Loading who has access" rows={2} />
      ) : isError || !data ? (
        <Failed error={error} fallback="The list could not be loaded." onRetry={() => void refetch()} />
      ) : (
        <ul className="divide-y rounded-xl border" aria-label="Who has access">
          {data.map((member) => (
            <li key={member.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">
                  {member.name}
                  {member.isYou && " (you)"}
                </p>
                <p className="truncate text-sm text-muted-foreground">{member.email}</p>
              </div>
              <Badge variant="secondary">{ROLE[member.role]}</Badge>
              <Button
                variant="outline"
                className="h-11"
                aria-label={`Remove ${member.name}'s access`}
                onClick={() => setRemoving(member)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}

      <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {removing?.isYou ? "your own" : `${removing?.name}’s`} access?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.isYou
                ? "You will not be able to open this screen again unless another group administrator lets you back in."
                : "They will no longer see the group's figures. Their work in their own branch is not affected."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={() => removing && remove.mutate(removing.id)}>
              Remove access
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
