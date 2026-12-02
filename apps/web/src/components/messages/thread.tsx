"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  ArrowLeft, Bell, BellOff, Check, Loader2, Reply, Send, TriangleAlert, Undo2, Users, X,
} from "lucide-react";
import { api } from "@/lib/api-client";
import { apiErrorMessage } from "@/lib/api-error";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/use-toast";
import {
  formatDay, formatTime, keys, MAX_MESSAGE_LENGTH, newClientId, plural, sameDay,
  type Conversation, type Message, type MessagePage,
} from "./types";

// Opened now and then; the conversation itself is opened all day.
const MembersDialog = dynamic(() => import("./members-dialog").then((x) => x.MembersDialog));

type Outgoing = {
  clientId: string;
  content: string;
  priority: "NORMAL" | "URGENT";
  replyTo: Message | null;
  failed: string | null;
};

interface ThreadProps {
  conversationId: string;
  /** Kept above this component, so moving between conversations keeps what was being written. */
  draft: string;
  onDraft: (text: string) => void;
  onBack: () => void;
}

export function Thread({ conversationId, draft, onDraft, onBack }: ThreadProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const [urgent, setUrgent] = useState(false);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [showMembers, setShowMembers] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);

  const conversation = useQuery<Conversation>({
    queryKey: keys.conversation(conversationId),
    queryFn: () => api.get(`/messages/conversations/${conversationId}`).then((r) => r.data),
  });

  const thread = useInfiniteQuery<
    MessagePage,
    Error,
    InfiniteData<MessagePage>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: keys.thread(conversationId),
    queryFn: ({ pageParam }) =>
      api
        .get(`/messages/conversations/${conversationId}/messages`, { params: { before: pageParam } })
        .then((r) => r.data),
    initialPageParam: undefined,
    getNextPageParam: (page) => (page.hasMore ? page.messages[0]?.id : undefined),
    refetchInterval: 30_000,
    staleTime: 0,
  });

  // Pages arrive newest first; the conversation reads oldest first.
  const messages = useMemo(
    () => [...(thread.data?.pages ?? [])].reverse().flatMap((p) => p.messages),
    [thread.data],
  );
  const sent = useMemo(() => new Set(messages.map((msg) => msg.clientId)), [messages]);
  const pending = outgoing.filter((o) => !sent.has(o.clientId));
  const newest = messages[messages.length - 1];

  // ── Reading ──

  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (!newest || newest.isMine) return;

    const report = () => {
      // A tab nobody is looking at has not read anything.
      if (document.visibilityState !== "visible" || reported.current === newest.id) return;
      reported.current = newest.id;
      api
        .post(`/messages/conversations/${conversationId}/read`, { messageId: newest.id })
        .then(() => {
          void queryClient.invalidateQueries({ queryKey: keys.counts });
          void queryClient.invalidateQueries({ queryKey: keys.conversations });
        })
        .catch(() => {
          // It stays unread, which is the safe way to be wrong, and the next
          // message or the next visit tries again.
          reported.current = null;
        });
    };

    report();
    document.addEventListener("visibilitychange", report);
    return () => document.removeEventListener("visibilitychange", report);
  }, [newest, conversationId, queryClient]);

  // ── Scrolling ──

  const following = useRef(true);
  const heightBefore = useRef<number | null>(null);
  const onScroll = () => {
    const el = box.current;
    if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (heightBefore.current !== null) {
      // Older messages were added above. Stay on the line being read.
      el.scrollTop += el.scrollHeight - heightBefore.current;
      heightBefore.current = null;
    } else if (following.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, pending.length]);

  const loadEarlier = () => {
    heightBefore.current = box.current?.scrollHeight ?? null;
    void thread.fetchNextPage();
  };

  // ── Sending ──

  const send = useMutation({
    mutationFn: (o: Outgoing) =>
      api
        .post<Message>(`/messages/conversations/${conversationId}/messages`, {
          content: o.content,
          priority: o.priority,
          clientId: o.clientId,
          replyToId: o.replyTo?.id,
        })
        .then((r) => r.data),
    onSuccess: (message) => {
      queryClient.setQueryData<InfiniteData<MessagePage>>(keys.thread(conversationId), (old) => {
        const [first, ...rest] = old?.pages ?? [];
        if (!old || !first || first.messages.some((x) => x.id === message.id)) return old;
        return { ...old, pages: [{ ...first, messages: [...first.messages, message] }, ...rest] };
      });
      setOutgoing((list) => list.filter((o) => o.clientId !== message.clientId));
      void queryClient.invalidateQueries({ queryKey: keys.conversations });
    },
    onError: (error, o) =>
      setOutgoing((list) =>
        list.map((x) =>
          x.clientId === o.clientId
            ? { ...x, failed: apiErrorMessage(error, "The connection was lost.") }
            : x,
        ),
      ),
  });

  const content = draft.trim();
  const tooLong = draft.length > MAX_MESSAGE_LENGTH;

  const submit = () => {
    if (!content || tooLong) return;
    const o: Outgoing = {
      clientId: newClientId(),
      content,
      priority: urgent ? "URGENT" : "NORMAL",
      replyTo,
      failed: null,
    };
    following.current = true;
    setOutgoing((list) => [...list, o]);
    onDraft("");
    setUrgent(false);
    setReplyTo(null);
    composer.current?.focus();
    send.mutate(o);
  };

  const retry = (o: Outgoing) => {
    // The same id: if it did arrive the first time, this finds that one.
    setOutgoing((list) =>
      list.map((x) => (x.clientId === o.clientId ? { ...x, failed: null } : x)),
    );
    send.mutate(o);
  };

  const discard = (o: Outgoing) => {
    setOutgoing((list) => list.filter((x) => x.clientId !== o.clientId));
    if (!draft) onDraft(o.content);
  };

  // ── Acting on a message ──

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: keys.thread(conversationId) });
    void queryClient.invalidateQueries({ queryKey: keys.conversations });
    void queryClient.invalidateQueries({ queryKey: keys.counts });
  };

  const acknowledge = useMutation({
    mutationFn: (id: string) => api.post(`/messages/${id}/acknowledge`),
    onSuccess: refresh,
    onError: (e) =>
      toast({
        title: "That was not recorded",
        description: apiErrorMessage(e, "Check your connection and press it again."),
        variant: "destructive",
      }),
  });

  const retract = useMutation({
    mutationFn: (id: string) => api.delete(`/messages/${id}`),
    onSuccess: () => {
      refresh();
      toast({ title: "Message taken back" });
    },
    onError: (e) =>
      toast({ title: apiErrorMessage(e, "It could not be taken back"), variant: "destructive" }),
  });

  const mute = useMutation({
    mutationFn: (isMuted: boolean) =>
      api.patch<Conversation>(`/messages/conversations/${conversationId}`, { isMuted }).then((r) => r.data),
    onSuccess: (updated) => {
      queryClient.setQueryData(keys.conversation(conversationId), updated);
      refresh();
    },
    onError: (e) =>
      toast({ title: apiErrorMessage(e, "That could not be changed"), variant: "destructive" }),
  });

  if (conversation.isError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-muted-foreground">
          {apiErrorMessage(conversation.error, "This conversation could not be opened.")}
        </p>
        <Button variant="outline" onClick={onBack}>
          Back to messages
        </Button>
      </div>
    );
  }

  const info = conversation.data;

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={info?.title ?? "Conversation"}>
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <Button
          variant="ghost"
          size="icon"
          className="h-11 w-11 md:hidden"
          aria-label="Back to messages"
          onClick={onBack}
        >
          <ArrowLeft className="h-5 w-5" strokeWidth={1.75} aria-hidden />
        </Button>
        <div className="min-w-0 flex-1">
          {info ? (
            <>
              <h2 className="truncate text-base font-semibold">{info.title}</h2>
              <p className="truncate text-sm text-muted-foreground">
                {info.kind === "GROUP"
                  ? plural(info.members.length, "person", "people")
                  : info.members.find((x) => !x.isYou)?.department}
                {info.patient && (
                  <>
                    {" · about "}
                    <Link
                      href={`/patients/${info.patient.id}`}
                      className="font-medium text-foreground underline underline-offset-4"
                    >
                      {info.patient.name} ({info.patient.mrn})
                    </Link>
                  </>
                )}
              </p>
            </>
          ) : (
            <Skeleton className="h-10 w-48" />
          )}
        </div>
        {info && (
          <>
            <Button
              variant="ghost"
              size="icon"
              className="h-11 w-11"
              aria-pressed={info.isMuted}
              aria-label={info.isMuted ? "Unmute this conversation" : "Mute this conversation"}
              disabled={mute.isPending}
              onClick={() => mute.mutate(!info.isMuted)}
            >
              {info.isMuted ? (
                <BellOff className="h-5 w-5" strokeWidth={1.75} aria-hidden />
              ) : (
                <Bell className="h-5 w-5" strokeWidth={1.75} aria-hidden />
              )}
            </Button>
            {info.kind === "GROUP" && (
              <Button
                variant="ghost"
                size="icon"
                className="h-11 w-11"
                aria-label="Who is in this conversation"
                onClick={() => setShowMembers(true)}
              >
                <Users className="h-5 w-5" strokeWidth={1.75} aria-hidden />
              </Button>
            )}
          </>
        )}
      </header>

      <div
        ref={box}
        onScroll={onScroll}
        tabIndex={0}
        role="log"
        aria-label="Messages"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {thread.isLoading && (
          <div aria-busy="true" className="space-y-3">
            <span className="sr-only">Loading messages</span>
            <Skeleton className="h-14 w-2/3" />
            <Skeleton className="ml-auto h-14 w-1/2" />
            <Skeleton className="h-14 w-3/5" />
          </div>
        )}

        {thread.isError && messages.length === 0 && (
          <div className="py-10 text-center">
            <p className="text-muted-foreground">
              {apiErrorMessage(thread.error, "The messages could not be loaded.")}
            </p>
            <Button variant="link" onClick={() => void thread.refetch()}>
              Try again
            </Button>
          </div>
        )}

        {thread.hasNextPage && (
          <div className="text-center">
            <Button variant="outline" disabled={thread.isFetchingNextPage} onClick={loadEarlier}>
              {thread.isFetchingNextPage && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
              )}
              Earlier messages
            </Button>
          </div>
        )}

        {thread.isSuccess && messages.length === 0 && pending.length === 0 && (
          <p className="py-10 text-center text-muted-foreground">
            Nothing said yet. Write the first message below.
          </p>
        )}

        {messages.map((msg, i) => {
          const before = messages[i - 1];
          return (
            <div key={msg.id} className="space-y-3">
              {(!before || !sameDay(before.createdAt, msg.createdAt)) && (
                <p className="text-center text-sm text-muted-foreground">
                  {formatDay(msg.createdAt)}
                </p>
              )}
              <MessageBubble
                message={msg}
                showSender={info?.kind === "GROUP" && !msg.isMine}
                // Only what has just arrived. A page of history sliding in at
                // once tells nobody anything.
                arriving={Date.now() - new Date(msg.createdAt).getTime() < 5_000}
                busy={acknowledge.isPending || retract.isPending}
                onAcknowledge={() => acknowledge.mutate(msg.id)}
                onRetract={() => retract.mutate(msg.id)}
                onReply={() => {
                  setReplyTo(msg);
                  composer.current?.focus();
                }}
              />
            </div>
          );
        })}

        {pending.map((o) => (
          <div key={o.clientId} className="ml-auto max-w-[85%] md:max-w-[70%]">
            <div
              className={cn(
                "rounded-2xl rounded-br-sm border px-4 py-2 text-base",
                o.failed ? "border-destructive" : "border-transparent bg-primary/10 opacity-70",
              )}
            >
              <p className="whitespace-pre-wrap break-words">{o.content}</p>
            </div>
            {o.failed ? (
              <div role="alert" className="mt-1 flex flex-wrap items-center justify-end gap-2 text-sm">
                <span className="text-destructive">Not sent. {o.failed}</span>
                <Button variant="outline" size="sm" onClick={() => retry(o)}>
                  Try again
                </Button>
                <Button variant="ghost" size="sm" onClick={() => discard(o)}>
                  Discard
                </Button>
              </div>
            ) : (
              <p className="mt-1 text-right text-sm text-muted-foreground">Sending…</p>
            )}
          </div>
        ))}
      </div>

      <form
        className="space-y-2 border-t p-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {replyTo && (
          <div className="flex items-center gap-2 rounded-md border-l-2 border-primary bg-muted px-3 py-2 text-sm">
            <p className="min-w-0 flex-1 truncate">
              <span className="font-medium">Replying to {replyTo.sender.name}: </span>
              {replyTo.content}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-9 w-9 shrink-0"
              aria-label="Cancel reply"
              onClick={() => setReplyTo(null)}
            >
              <X className="h-4 w-4" strokeWidth={1.75} aria-hidden />
            </Button>
          </div>
        )}
        <Label htmlFor="message-text" className="sr-only">
          Message
        </Label>
        <Textarea
          id="message-text"
          ref={composer}
          rows={2}
          className={cn("min-h-[64px] resize-none text-base", urgent && "border-destructive")}
          placeholder="Write a message"
          value={draft}
          aria-describedby="message-hint"
          aria-invalid={tooLong}
          onChange={(e) => onDraft(e.target.value)}
          onKeyDown={(e) => {
            // Not while composing: Enter picks a candidate there, it does not send.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex min-h-[44px] items-center gap-2">
            <Switch id="message-urgent" checked={urgent} onCheckedChange={setUrgent} />
            <Label htmlFor="message-urgent">Urgent</Label>
          </div>
          <p id="message-hint" className="min-w-0 flex-1 text-sm text-muted-foreground">
            {tooLong ? (
              <span className="text-destructive">
                {(draft.length - MAX_MESSAGE_LENGTH).toLocaleString()} characters too long
              </span>
            ) : urgent ? (
              "Everyone will be asked to confirm they have seen it."
            ) : (
              <span className="hidden sm:inline">Enter sends. Shift and Enter starts a new line.</span>
            )}
          </p>
          <Button type="submit" className="h-11 gap-2" disabled={!content || tooLong}>
            <Send className="h-4 w-4" strokeWidth={1.75} aria-hidden />
            {urgent ? "Send as urgent" : "Send"}
          </Button>
        </div>
      </form>

      {showMembers && info && (
        <MembersDialog
          conversation={info}
          onClose={() => setShowMembers(false)}
          onLeft={() => {
            setShowMembers(false);
            onBack();
          }}
        />
      )}
    </section>
  );
}

interface MessageBubbleProps {
  message: Message;
  showSender: boolean;
  arriving: boolean;
  busy: boolean;
  onAcknowledge: () => void;
  onRetract: () => void;
  onReply: () => void;
}

function MessageBubble({
  message, showSender, arriving, busy, onAcknowledge, onRetract, onReply,
}: MessageBubbleProps) {
  const { isMine, acknowledgement } = message;
  const isUrgent = message.priority === "URGENT" && !message.retracted;

  return (
    <article
      className={cn(
        "group max-w-[85%] md:max-w-[70%]",
        isMine && "ml-auto",
        // From where it was written. Under reduced motion it only fades.
        arriving &&
          "animate-in fade-in-0 slide-in-from-bottom-2 duration-200 motion-reduce:slide-in-from-bottom-0",
      )}
      aria-label={`${isMine ? "You" : message.sender.name}, ${formatTime(message.createdAt)}`}
    >
      <div
        className={cn(
          "rounded-2xl border px-4 py-2 text-base",
          isMine ? "rounded-br-sm bg-primary/10" : "rounded-bl-sm bg-muted",
          isUrgent ? "border-destructive" : "border-transparent",
        )}
      >
        {(showSender || isUrgent) && (
          <p className="mb-1 flex flex-wrap items-center gap-2 text-sm">
            {showSender && (
              <span className="font-semibold">
                {message.sender.name}{" "}
                <span className="font-normal text-muted-foreground">{message.sender.department}</span>
              </span>
            )}
            {isUrgent && (
              <Badge variant="destructive" className="gap-1">
                <TriangleAlert className="h-4 w-4" strokeWidth={1.75} aria-hidden />
                Urgent
              </Badge>
            )}
          </p>
        )}

        {message.replyTo && (
          <blockquote className="mb-1 border-l-2 border-primary pl-2 text-sm text-muted-foreground">
            <span className="font-medium">{message.replyTo.senderName}: </span>
            <span className="line-clamp-2 break-words">
              {message.replyTo.content ?? "Message taken back"}
            </span>
          </blockquote>
        )}

        {message.retracted ? (
          <p className="italic text-muted-foreground">
            {isMine ? "You took this message back" : "This message was taken back"}
          </p>
        ) : (
          <p className="whitespace-pre-wrap break-words">{message.content}</p>
        )}

        {acknowledgement?.needed && (
          <Button className="mt-2 h-11 w-full gap-2" disabled={busy} onClick={onAcknowledge}>
            <Check className="h-4 w-4" strokeWidth={1.75} aria-hidden />I have seen this
          </Button>
        )}
      </div>

      <div
        className={cn(
          "mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground",
          isMine && "justify-end",
        )}
      >
        <time dateTime={message.createdAt}>{formatTime(message.createdAt)}</time>
        {!message.retracted && (
          <Button
            variant="ghost"
            size="sm"
            className="h-9 gap-1 px-2 font-normal"
            onClick={onReply}
            aria-label={`Reply to ${isMine ? "your message" : message.sender.name}`}
          >
            <Reply className="h-4 w-4" strokeWidth={1.75} aria-hidden />
            Reply
          </Button>
        )}
        {message.canRetract && (
          <Button
            variant="ghost"
            size="sm"
            className="h-9 gap-1 px-2 font-normal"
            disabled={busy}
            onClick={onRetract}
          >
            <Undo2 className="h-4 w-4" strokeWidth={1.75} aria-hidden />
            Take back
          </Button>
        )}
      </div>

      {acknowledgement && (
        <p className={cn("text-sm text-muted-foreground", isMine && "text-right")}>
          {acknowledgement.awaiting.length === 0
            ? "Seen by everyone"
            : acknowledgement.by.length === 0
              ? `Not seen yet. Waiting for ${acknowledgement.awaiting.join(", ")}`
              : `Seen by ${acknowledgement.by.map((b) => b.name).join(", ")}. Waiting for ${acknowledgement.awaiting.join(", ")}`}
        </p>
      )}
    </article>
  );
}
