"use client";

import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import { api } from "@/lib/api-client";
import { apiErrorMessage } from "@/lib/api-error";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { keys, plural, type Colleague } from "./types";

interface PeoplePickerProps {
  selected: Colleague[];
  onChange: (selected: Colleague[]) => void;
  /** Choosing one replaces the last, as when writing to a single person. */
  single?: boolean;
  /** Already in the conversation, so not offered. */
  exclude?: string[];
}

export function PeoplePicker({ selected, onChange, single, exclude = [] }: PeoplePickerProps) {
  const id = useId();
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => setSearch(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);

  const { data, isLoading, isError, error, refetch } = useQuery<Colleague[]>({
    queryKey: keys.directory(search),
    queryFn: () => api.get("/messages/directory", { params: { search } }).then((r) => r.data),
    placeholderData: (previous) => previous,
  });

  const people = (data ?? []).filter((p) => !exclude.includes(p.id));
  const isSelected = (p: Colleague) => selected.some((s) => s.id === p.id);

  const toggle = (p: Colleague) => {
    if (single) onChange(isSelected(p) ? [] : [p]);
    else onChange(isSelected(p) ? selected.filter((s) => s.id !== p.id) : [...selected, p]);
  };

  return (
    <div className="space-y-2">
      <Label htmlFor={`${id}-search`}>{single ? "Who to" : "People"}</Label>
      <Input
        id={`${id}-search`}
        type="search"
        autoComplete="off"
        placeholder="Name or department"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />

      {!single && selected.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="Chosen">
          {selected.map((p) => (
            <li key={p.id}>
              <Button
                type="button"
                variant="secondary"
                className="h-9 gap-1 rounded-full px-3"
                aria-label={`Remove ${p.name}`}
                onClick={() => toggle(p)}
              >
                {p.name}
                <X className="h-4 w-4" strokeWidth={1.75} aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className="h-56 overflow-y-auto rounded-md border">
        {isLoading ? (
          <div className="space-y-2 p-3" aria-busy="true">
            <span className="sr-only">Loading colleagues</span>
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-10" />
            ))}
          </div>
        ) : isError ? (
          <div className="p-4 text-sm">
            <p className="text-muted-foreground">
              {apiErrorMessage(error, "Your colleagues could not be loaded.")}
            </p>
            <Button type="button" variant="link" className="h-auto p-0" onClick={() => void refetch()}>
              Try again
            </Button>
          </div>
        ) : people.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">
            {search
              ? `Nobody in this branch matches “${search}”. Try part of a name, or a department.`
              : "There is nobody else in this branch to write to yet. Add staff first."}
          </p>
        ) : (
          <ul aria-label="Colleagues">
            {people.map((p) => {
              const chosen = isSelected(p);
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    aria-pressed={chosen}
                    onClick={() => toggle(p)}
                    className={cn(
                      "flex min-h-[44px] w-full items-center gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      chosen && "bg-primary/10",
                    )}
                  >
                    <Check
                      className={cn("h-4 w-4 shrink-0", chosen ? "opacity-100" : "opacity-0")}
                      strokeWidth={1.75}
                      aria-hidden
                    />
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{p.name}</span>
                      <span className="block truncate text-muted-foreground">
                        {[p.department, p.specialization].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {!single && (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {plural(selected.length, "person", "people")} chosen
        </p>
      )}
    </div>
  );
}
