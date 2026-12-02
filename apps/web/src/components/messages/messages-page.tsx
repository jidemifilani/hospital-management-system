"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import { useQuery } from "@tanstack/react-query";
import { BellOff, MessagesSquare, Plus, TriangleAlert, User, Users } from "lucide-react";
import { api } from "@/lib/api-client";
import { apiErrorMessage } from "@/lib/api-error";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Thread } from "./thread";
import { formatWhen, keys, plural, type ConversationSummary } from "./types";

const NewConversationDialog = dynamic(() =>
  import("./new-conversation-dialog").then((x) => x.NewConversationDialog),
);

export function MessagesPage() {
  const router = useRouter();
  const selected = useSearchParams().get("c");
  const { data: session } = useSession();
  const [starting, setStarting] = useState(false);
  const [filter, setFilter] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const hasStaffRecord = !session || !!session.user?.staffId;

  const { data, isLoading, isError, error, refetch } = useQuery<ConversationSummary[]>({
    queryKey: keys.conversations,
    queryFn: () => api.get("/messages/conversations").then((r) => r.data),
    refetchInterval: 60_000,
    enabled: !!session?.user?.staffId,
    retry: 1,
  });

  // In the address, so a conversation can be linked to and the back button
  // closes it rather than leaving the page.
  const open = (id: string | null) => router.push(id ? `/messages?c=${id}` : "/messages");

  const term = filter.trim().toLowerCase();
  const shown = (data ?? []).filter(
    (c) =>
      !term ||
      c.title.toLowerCase().includes(term) ||
      c.patient?.name.toLowerCase().includes(term) ||
      c.patient?.mrn.toLowerCase().includes(term),
  );

  return (
    <div className="flex h-full min-h-[28rem] flex-col gap-4">
      <div className={cn("flex items-center justify-between gap-3", selected && "hidden md:flex")}>
        <h1 className="text-2xl font-bold tracking-tight">Messages</h1>
        {hasStaffRecord && (
          <Button className="h-11 gap-2" onClick={() => setStarting(true)}>
            <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden />
            New message
          </Button>
        )}
      </div>

      {!hasStaffRecord ? (
        <div className="flex flex-1 flex-col items-center justify-center rounded-xl border p-8 text-center">
          <MessagesSquare className="mb-3 h-6 w-6 text-muted-foreground" strokeWidth={1.75} aria-hidden />
          <p className="font-medium">Your account has no staff record in this branch</p>
          <p className="mt-1 max-w-md text-muted-foreground">
            Messages go between members of staff. Ask your administrator to add you to the staff
            list here, then come back.
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden rounded-xl border bg-card">
          <aside
            aria-label="Conversations"
            className={cn("flex w-full flex-col md:w-80 md:border-r", selected && "hidden md:flex")}
          >
            <div className="border-b p-3">
              <Label htmlFor="conversation-filter" className="sr-only">
                Find a conversation
              </Label>
              <Input
                id="conversation-filter"
                type="search"
                placeholder="Find a conversation"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {isLoading || !session ? (
                <div className="space-y-2 p-3" aria-busy="true">
                  <span className="sr-only">Loading conversations</span>
                  {[0, 1, 2, 3, 4].map((i) => (
                    <Skeleton key={i} className="h-16" />
                  ))}
                </div>
              ) : isError ? (
                <div className="p-6 text-center">
                  <p className="text-muted-foreground">
                    {apiErrorMessage(error, "Your conversations could not be loaded.")}
                  </p>
                  <Button variant="link" onClick={() => void refetch()}>
                    Try again
                  </Button>
                </div>
              ) : shown.length === 0 ? (
                <p className="p-6 text-center text-muted-foreground">
                  {term
                    ? `No conversation matches “${filter.trim()}”.`
                    : "No conversations yet. Use New message to write to a colleague or start a group."}
                </p>
              ) : (
                <ul>
                  {shown.map((c) => (
                    <li key={c.id}>
                      <ConversationRow
                        conversation={c}
                        active={c.id === selected}
                        onOpen={() => open(c.id)}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </aside>

          {selected ? (
            <Thread
              key={selected}
              conversationId={selected}
              draft={drafts[selected] ?? ""}
              onDraft={(text) => setDrafts((d) => ({ ...d, [selected]: text }))}
              onBack={() => open(null)}
            />
          ) : (
            <div className="hidden flex-1 flex-col items-center justify-center p-8 text-center md:flex">
              <MessagesSquare className="mb-3 h-6 w-6 text-muted-foreground" strokeWidth={1.75} aria-hidden />
              <p className="text-muted-foreground">Choose a conversation, or start a new one.</p>
            </div>
          )}
        </div>
      )}

      {starting && (
        <NewConversationDialog
          onClose={() => setStarting(false)}
          onCreated={(id) => {
            setStarting(false);
            open(id);
          }}
        />
      )}
    </div>
  );
}

function ConversationRow({
  conversation: c,
  active,
  onOpen,
}: {
  conversation: ConversationSummary;
  active: boolean;
  onOpen: () => void;
}) {
  const Icon = c.kind === "GROUP" ? Users : User;
  const preview = c.lastMessage
    ? `${c.lastMessage.senderName}: ${c.lastMessage.retracted ? "took a message back" : c.lastMessage.content}`
    : "Nothing said yet";

  return (
    <button
      type="button"
      aria-current={active ? "true" : undefined}
      onClick={onOpen}
      className={cn(
        "flex w-full items-start gap-3 border-b px-3 py-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        active && "bg-primary/10",
      )}
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted">
        <Icon className="h-5 w-5 text-muted-foreground" strokeWidth={1.75} aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <span className={cn("truncate text-sm", c.unread > 0 ? "font-semibold" : "font-medium")}>
            {c.title}
          </span>
          <span className="shrink-0 text-sm text-muted-foreground">{formatWhen(c.lastMessageAt)}</span>
        </span>
        {c.patient && (
          <span className="block truncate text-sm">
            {c.patient.name} <span className="text-muted-foreground">{c.patient.mrn}</span>
          </span>
        )}
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{preview}</span>
          {c.isMuted && (
            <>
              <BellOff className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden />
              <span className="sr-only">Muted</span>
            </>
          )}
          {c.urgent > 0 && (
            <>
              <TriangleAlert className="h-4 w-4 shrink-0 text-destructive" strokeWidth={1.75} aria-hidden />
              <span className="sr-only">{plural(c.urgent, "urgent message")} to confirm</span>
            </>
          )}
          {c.unread > 0 && (
            <>
              <span
                aria-hidden
                className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-foreground px-1 text-xs font-semibold text-background"
              >
                {c.unread > 99 ? "99+" : c.unread}
              </span>
              <span className="sr-only">{plural(c.unread, "unread message")}</span>
            </>
          )}
        </span>
      </span>
    </button>
  );
}
