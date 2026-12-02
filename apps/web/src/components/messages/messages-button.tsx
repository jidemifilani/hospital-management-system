"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { MessagesSquare, TriangleAlert } from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { keys, plural, type MessageCounts } from "./types";
import { useMessagingSocket } from "./use-messaging-socket";

/** What the badge says, in words: a bare number read aloud means nothing. */
function describe({ unread, urgent }: MessageCounts): string {
  const parts = [
    urgent > 0 && `${plural(urgent, "urgent message")} waiting for you`,
    unread > 0 && plural(unread, "unread message"),
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "No unread messages";
}

export function MessagesButton({ staffId }: { staffId: string | null }) {
  useMessagingSocket(staffId);

  const { data = { unread: 0, urgent: 0 } } = useQuery<MessageCounts>({
    queryKey: keys.counts,
    queryFn: () => api.get("/messages/counts").then((r) => r.data),
    refetchInterval: 60_000,
    enabled: !!staffId,
  });

  if (!staffId) return null;

  const { unread, urgent } = data;
  const count = urgent || unread;
  const words = describe(data);

  return (
    <>
      <Button
        asChild
        variant="ghost"
        className={cn("relative h-11 gap-2 px-3", urgent > 0 && "text-destructive")}
      >
        <Link href="/messages" aria-label={`Messages. ${words}`}>
          {urgent > 0 ? (
            <TriangleAlert className="h-5 w-5" strokeWidth={1.75} aria-hidden />
          ) : (
            <MessagesSquare className="h-5 w-5" strokeWidth={1.75} aria-hidden />
          )}
          {urgent > 0 && <span className="hidden text-sm font-semibold md:inline">Urgent</span>}
          {count > 0 && (
            <span
              aria-hidden
              className={cn(
                "absolute right-0.5 top-0.5 flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs font-semibold",
                urgent > 0
                  ? "bg-destructive text-destructive-foreground"
                  : "bg-foreground text-background",
              )}
            >
              {count > 99 ? "99+" : count}
            </span>
          )}
        </Link>
      </Button>
      {/* One region for the whole header, spoken when it changes. */}
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {unread + urgent > 0 ? words : ""}
      </span>
    </>
  );
}
