"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { useQuery } from "@tanstack/react-query";
import { Building2, Check, ChevronsUpDown, Loader2 } from "lucide-react";
import type { BranchSummary } from "@hms/types";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/ui/use-toast";

interface BranchSwitcherProps {
  organizationId: string;
  organizationName: string;
  branchCount: number;
}

const roleLabel = (role: string) => role.replace(/_/g, " ").toLowerCase();

/**
 * Says which hospital you are in, and lets you move to another.
 *
 * Always says it, even when there is only one: with several, not knowing which
 * one is how a patient gets registered at the wrong hospital.
 */
export function BranchSwitcher({ organizationId, organizationName, branchCount }: BranchSwitcherProps) {
  const { update } = useSession();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);

  // Asked for on every page, not only when the menu opens. The count signed
  // into the session is as old as the session: somebody given a second branch
  // — or who has just opened one — was shown no way to reach it until their
  // token was next refreshed, a quarter of an hour later.
  const { data: branches, isLoading, isError, refetch } = useQuery<BranchSummary[]>({
    queryKey: ["my-branches"],
    queryFn: () => api.get("/auth/branches").then((r) => r.data),
    staleTime: 5 * 60_000,
  });

  const name = <span className="max-w-[10rem] truncate sm:max-w-[16rem]">{organizationName}</span>;

  if ((branches?.length ?? branchCount) <= 1) {
    return (
      <span className="flex items-center gap-2 text-sm font-medium">
        <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        {name}
      </span>
    );
  }

  const switchTo = async (branch: BranchSummary) => {
    setSwitchingTo(branch.id);
    const session = await update({ switchTo: branch.id }).catch(() => null);

    if (session?.user?.organizationId === branch.id) {
      // A full load, not a navigation: everything already fetched belongs to
      // the branch being left, and none of it may be shown in this one.
      window.location.assign("/dashboard");
      return;
    }
    setSwitchingTo(null);
    toast({
      title: `Could not switch to ${branch.name}`,
      description: "You are still in the same branch. Try again, or ask your administrator.",
      variant: "destructive",
    });
  };

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          className="h-11 gap-2 px-3"
          aria-label={`Branch: ${organizationName}. Switch branch`}
        >
          {switchingTo ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden />
          ) : (
            <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          )}
          {name}
          <ChevronsUpDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel>Switch branch</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {isLoading && <p className="px-2 py-3 text-sm text-muted-foreground">Loading branches…</p>}
        {isError && (
          <div className="px-2 py-3 text-sm">
            <p className="text-muted-foreground">Could not load your branches.</p>
            <Button variant="link" className="h-auto p-0" onClick={() => void refetch()}>
              Try again
            </Button>
          </div>
        )}
        {branches?.map((branch) => {
          const current = branch.id === organizationId;
          return (
            <DropdownMenuItem
              key={branch.id}
              className="min-h-[44px] gap-3"
              disabled={current || switchingTo !== null}
              onSelect={(e) => {
                e.preventDefault();
                void switchTo(branch);
              }}
            >
              <Check className={cn("h-4 w-4 shrink-0", current ? "opacity-100" : "opacity-0")} aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">
                  {branch.name}
                  {current && <span className="sr-only"> (current)</span>}
                </span>
                <span className="block text-xs capitalize text-muted-foreground">
                  {roleLabel(branch.role)}
                </span>
              </span>
              {switchingTo === branch.id && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
