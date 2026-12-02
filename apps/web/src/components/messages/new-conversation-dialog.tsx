"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, X } from "lucide-react";
import { hasPermission, PERMISSIONS } from "@hms/config";
import { api } from "@/lib/api-client";
import { apiErrorMessage } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PeoplePicker } from "./people-picker";
import { keys, type Colleague, type Conversation, type PatientRef } from "./types";

interface NewConversationDialogProps {
  onClose: () => void;
  onCreated: (id: string) => void;
}

export function NewConversationDialog({ onClose, onCreated }: NewConversationDialogProps) {
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const [kind, setKind] = useState<"DIRECT" | "GROUP">("DIRECT");
  const [person, setPerson] = useState<Colleague[]>([]);
  const [people, setPeople] = useState<Colleague[]>([]);
  const [title, setTitle] = useState("");
  const [patient, setPatient] = useState<PatientRef | null>(null);

  const maySeePatients = hasPermission(session?.user?.role, PERMISSIONS.PATIENTS_READ);
  const chosen = kind === "DIRECT" ? person : people;
  const ready = chosen.length > 0 && (kind === "DIRECT" || title.trim().length > 0);

  const create = useMutation({
    mutationFn: () =>
      api
        .post<Conversation>("/messages/conversations", {
          kind,
          memberIds: chosen.map((p) => p.id),
          ...(kind === "GROUP" && { title: title.trim(), patientId: patient?.id }),
        })
        .then((r) => r.data),
    onSuccess: (conversation) => {
      queryClient.setQueryData(keys.conversation(conversation.id), conversation);
      void queryClient.invalidateQueries({ queryKey: keys.conversations });
      onCreated(conversation.id);
    },
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New message</DialogTitle>
          <DialogDescription>
            Only the people you choose can read it. Administrators cannot.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !create.isPending) create.mutate();
          }}
        >
          <Tabs value={kind} onValueChange={(v) => setKind(v as typeof kind)}>
            <TabsList className="grid h-11 w-full grid-cols-2">
              <TabsTrigger value="DIRECT" className="h-9">One person</TabsTrigger>
              <TabsTrigger value="GROUP" className="h-9">A group</TabsTrigger>
            </TabsList>
            <TabsContent value="DIRECT" className="pt-2">
              <PeoplePicker single selected={person} onChange={setPerson} />
            </TabsContent>
            <TabsContent value="GROUP" className="space-y-4 pt-2">
              <div className="space-y-1">
                <Label htmlFor="conversation-title">What it is about</Label>
                <Input
                  id="conversation-title"
                  maxLength={120}
                  placeholder="Ward 3 night shift"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
              {maySeePatients && <PatientField value={patient} onChange={setPatient} />}
              <PeoplePicker selected={people} onChange={setPeople} />
            </TabsContent>
          </Tabs>

          {create.isError && (
            <p role="alert" className="rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
              {apiErrorMessage(create.error, "The conversation could not be started. Please try again.")}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready || create.isPending}>
              {create.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
              Start
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface PatientRow {
  id: string;
  firstName: string;
  lastName: string;
  mrn: string;
}

function PatientField({
  value,
  onChange,
}: {
  value: PatientRef | null;
  onChange: (patient: PatientRef | null) => void;
}) {
  const [search, setSearch] = useState("");

  const { data = [], isFetching } = useQuery<PatientRow[]>({
    queryKey: ["messages", "patients", search],
    queryFn: () =>
      api.get("/patients", { params: { search, limit: 5 } }).then((r) => r.data.data ?? []),
    enabled: search.trim().length >= 2 && !value,
  });

  if (value) {
    return (
      <div className="space-y-1">
        <p className="text-sm font-medium">Patient</p>
        <div className="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
          <span>
            {value.name} <span className="text-muted-foreground">{value.mrn}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-9 w-9"
            aria-label={`Unlink ${value.name}`}
            onClick={() => onChange(null)}
          >
            <X className="h-4 w-4" strokeWidth={1.75} aria-hidden />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-1">
      <Label htmlFor="conversation-patient">Patient (optional)</Label>
      <Input
        id="conversation-patient"
        type="search"
        autoComplete="off"
        placeholder="Search by name or MRN"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {search.trim().length >= 2 && (
        <ul className="rounded-md border" aria-label="Matching patients">
          {data.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="flex min-h-[44px] w-full items-center justify-between px-3 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => {
                  onChange({ id: p.id, name: `${p.firstName} ${p.lastName}`, mrn: p.mrn });
                  setSearch("");
                }}
              >
                {p.firstName} {p.lastName}
                <span className="text-muted-foreground">{p.mrn}</span>
              </button>
            </li>
          ))}
          {data.length === 0 && (
            <li className="px-3 py-2 text-sm text-muted-foreground" aria-live="polite">
              {isFetching ? "Searching…" : "No patient matches."}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
