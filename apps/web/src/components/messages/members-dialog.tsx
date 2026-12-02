"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { api } from "@/lib/api-client";
import { apiErrorMessage } from "@/lib/api-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/components/ui/use-toast";
import { PeoplePicker } from "./people-picker";
import { keys, plural, type Colleague, type Conversation } from "./types";

interface MembersDialogProps {
  conversation: Conversation;
  onClose: () => void;
  onLeft: () => void;
}

export function MembersDialog({ conversation, onClose, onLeft }: MembersDialogProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [adding, setAdding] = useState(false);
  const [chosen, setChosen] = useState<Colleague[]>([]);
  const [confirmLeave, setConfirmLeave] = useState(false);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: keys.conversation(conversation.id) });
    void queryClient.invalidateQueries({ queryKey: keys.conversations });
  };

  const add = useMutation({
    mutationFn: () =>
      api.post(`/messages/conversations/${conversation.id}/members`, {
        staffIds: chosen.map((p) => p.id),
      }),
    onSuccess: () => {
      toast({ title: `${plural(chosen.length, "person", "people")} added` });
      setChosen([]);
      setAdding(false);
      refresh();
    },
    onError: (e) =>
      toast({ title: apiErrorMessage(e, "They could not be added"), variant: "destructive" }),
  });

  const remove = useMutation({
    mutationFn: (staffId: string) =>
      api.delete(`/messages/conversations/${conversation.id}/members/${staffId}`),
    onSuccess: (_, staffId) => {
      refresh();
      if (conversation.members.find((x) => x.staffId === staffId)?.isYou) onLeft();
    },
    onError: (e) =>
      toast({ title: apiErrorMessage(e, "That could not be done"), variant: "destructive" }),
  });

  const you = conversation.members.find((x) => x.isYou);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{conversation.title}</DialogTitle>
          <DialogDescription>
            Somebody added now sees what is written from now on, and nothing from before.
          </DialogDescription>
        </DialogHeader>

        {adding ? (
          <>
            <PeoplePicker
              selected={chosen}
              onChange={setChosen}
              exclude={conversation.members.map((x) => x.staffId)}
            />
            <DialogFooter>
              <Button variant="outline" onClick={() => setAdding(false)}>
                Back
              </Button>
              <Button disabled={chosen.length === 0 || add.isPending} onClick={() => add.mutate()}>
                {add.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
                Add them
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <ul className="divide-y rounded-md border" aria-label="In this conversation">
              {conversation.members.map((member) => (
                <li key={member.staffId} className="flex min-h-[52px] items-center gap-3 px-3 py-1">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {member.name}
                      {member.isYou && " (you)"}
                    </span>
                    <span className="block truncate text-sm text-muted-foreground">
                      {member.department}
                    </span>
                  </span>
                  {member.isOwner && <Badge variant="secondary">Owner</Badge>}
                  {conversation.isOwner && !member.isYou && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={remove.isPending}
                      aria-label={`Remove ${member.name}`}
                      onClick={() => remove.mutate(member.staffId)}
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>

            {confirmLeave && you ? (
              <div role="alert" className="space-y-3 rounded-md border p-3">
                <p className="text-sm">
                  You will no longer see this conversation, or anything said in it so far.
                  {conversation.isOwner && conversation.members.length > 1
                    ? " Whoever has been here longest will run it."
                    : ""}
                </p>
                <div className="flex justify-end gap-2">
                  <Button variant="outline" onClick={() => setConfirmLeave(false)}>
                    Stay
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(you.staffId)}
                  >
                    Leave
                  </Button>
                </div>
              </div>
            ) : (
              <DialogFooter className="gap-2 sm:gap-0">
                <Button variant="outline" onClick={() => setConfirmLeave(true)}>
                  Leave conversation
                </Button>
                {conversation.isOwner && <Button onClick={() => setAdding(true)}>Add people</Button>}
              </DialogFooter>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
