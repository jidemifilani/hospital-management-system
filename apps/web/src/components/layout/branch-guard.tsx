"use client";

import { useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { BRANCH_CHANGED_EVENT, setShownBranch } from "@/lib/api-client";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

interface BranchGuardProps {
  /** The branch this page was rendered for. */
  organizationId: string;
  organizationName: string;
}

/**
 * Stops a page being used after the branch was switched in another tab.
 *
 * The session is shared between tabs, so this page would go on showing one
 * hospital's patients while anything saved from it went to another. The API
 * refuses that; this is so nobody fills in a whole form before finding out.
 */
export function BranchGuard({ organizationId, organizationName }: BranchGuardProps) {
  // During render, not in an effect: the first queries of the page are sent by
  // effects of components below this one, which run before its own.
  if (typeof window !== "undefined") setShownBranch(organizationId);

  const { data: session } = useSession();
  const [refused, setRefused] = useState(false);

  useEffect(() => {
    const onRefused = () => setRefused(true);
    window.addEventListener(BRANCH_CHANGED_EVENT, onRefused);
    return () => window.removeEventListener(BRANCH_CHANGED_EVENT, onRefused);
  }, []);

  const current = session?.user;
  // A session begun before branches existed names none until it next refreshes,
  // and gaining one is not the same as moving.
  const moved =
    refused ||
    (!!organizationId && !!current?.organizationId && current.organizationId !== organizationId);

  return (
    <AlertDialog open={moved}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>You switched branch in another tab</AlertDialogTitle>
          <AlertDialogDescription>
            This page shows {organizationName}
            {current && current.organizationId !== organizationId
              ? `, but you are now working in ${current.organizationName}`
              : ", but you are now working in another branch"}
            . Anything not yet saved here has not been saved. Reload to carry on.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogAction onClick={() => window.location.assign("/dashboard")}>
            Go to the dashboard
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
