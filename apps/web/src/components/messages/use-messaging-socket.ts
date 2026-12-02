"use client";

import { useEffect } from "react";
import { getSession } from "next-auth/react";
import { useQueryClient } from "@tanstack/react-query";
import type { Socket } from "socket.io-client";
import { keys } from "./types";

const RETRY_MS = 30_000;

/**
 * Refetches when the API says a conversation changed.
 *
 * The socket carries no messages, only the news that there is one. What it
 * says is fetched through the API like everything else, so there is one place
 * that decides who may read it. Without a socket the screens still refetch on
 * a timer, so all that is lost is a few seconds.
 *
 * Nothing is loaded until the page has settled: this is on every screen, and
 * none of them should open more slowly for it.
 */
export function useMessagingSocket(staffId: string | null) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!staffId) return;

    let socket: Socket | undefined;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const onChanged = ({ conversationId }: { conversationId?: string }) => {
      // Not knowing which conversation changed means not knowing which did
      // not: everything messaging has on screen is fetched again, the open
      // conversation included. Refreshing only the list and the badge left an
      // open conversation without the message the list said had arrived.
      if (!conversationId) {
        void queryClient.invalidateQueries({ queryKey: ["messages"] });
        return;
      }
      void queryClient.invalidateQueries({ queryKey: keys.counts });
      void queryClient.invalidateQueries({ queryKey: keys.conversations });
      void queryClient.invalidateQueries({ queryKey: keys.conversation(conversationId) });
      void queryClient.invalidateQueries({ queryKey: keys.thread(conversationId) });
    };

    const connect = async () => {
      const { io } = await import("socket.io-client");
      if (stopped) return;

      socket = io(process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000", {
        path: "/api/v1/realtime",
        transports: ["websocket"],
        reconnectionDelayMax: RETRY_MS,
        // Asked for on every attempt: the one before may have outlived its token.
        auth: (send) => {
          void getSession().then((session) => send({ token: session?.user?.accessToken }));
        },
      });

      socket.on("changed", onChanged);
      // Every time, the first included. Nothing is announced to a page that is
      // not connected yet, and a page takes a second or two to connect: a
      // message sent in that time was waiting for the half-minute refetch,
      // which is what the browser test caught. Catching up on reconnect only
      // covered the second half of the problem.
      socket.on("connect", () => onChanged({}));

      // Two things the client does not retry by itself: being refused, and
      // being let go when the token ran out. Both want a fresh token.
      const again = () => {
        clearTimeout(retry);
        retry = setTimeout(() => socket?.connect(), 1_000);
      };
      socket.on("disconnect", (reason) => {
        if (reason === "io server disconnect") again();
      });
      socket.on("connect_error", () => {
        if (socket?.active) return;
        clearTimeout(retry);
        retry = setTimeout(() => socket?.connect(), RETRY_MS);
      });
    };

    // Long enough to let the page's own requests go first; the gap it leaves
    // is closed by catching up on connect, not by being short.
    const idle = setTimeout(() => void connect(), 500);

    return () => {
      stopped = true;
      clearTimeout(idle);
      clearTimeout(retry);
      socket?.disconnect();
    };
  }, [staffId, queryClient]);
}
