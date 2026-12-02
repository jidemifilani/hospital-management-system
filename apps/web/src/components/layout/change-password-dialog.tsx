"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { Loader2 } from "lucide-react";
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
import { useToast } from "@/components/ui/use-toast";

const MIN_LENGTH = 8;

export function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const { update } = useSession();
  const { toast } = useToast();
  const [form, setForm] = useState({ current: "", next: "", again: "" });
  const [touched, setTouched] = useState({ next: false, again: false });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const tooShort = form.next.length > 0 && form.next.length < MIN_LENGTH;
  const differ = form.again.length > 0 && form.again !== form.next;
  const ready =
    form.current && form.next.length >= MIN_LENGTH && form.next === form.again && !saving;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setSaving(true);
    setError("");

    const session = await update({
      changePassword: { currentPassword: form.current, newPassword: form.next },
    }).catch(() => null);
    setSaving(false);

    if (session?.passwordResult === "changed") {
      toast({ title: "Password changed", description: "Every other session has been signed out." });
      onClose();
      return;
    }
    setError(session?.passwordResult ?? "Your password could not be changed. Please try again.");
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Change password</DialogTitle>
          <DialogDescription>
            You stay signed in here. Anywhere else you are signed in will be signed out.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4" noValidate>
          {error && (
            <p role="alert" className="rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="space-y-1">
            <Label htmlFor="pw-current">Current password</Label>
            <Input
              id="pw-current"
              type="password"
              autoComplete="current-password"
              value={form.current}
              onChange={(e) => setForm({ ...form, current: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="pw-next">Choose a new one</Label>
            <Input
              id="pw-next"
              type="password"
              autoComplete="new-password"
              maxLength={72}
              value={form.next}
              aria-invalid={touched.next && tooShort}
              aria-describedby="pw-next-hint"
              onBlur={() => setTouched((t) => ({ ...t, next: true }))}
              onChange={(e) => setForm({ ...form, next: e.target.value })}
            />
            <p
              id="pw-next-hint"
              className={touched.next && tooShort ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
            >
              At least {MIN_LENGTH} characters.
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="pw-again">Type it again</Label>
            <Input
              id="pw-again"
              type="password"
              autoComplete="new-password"
              maxLength={72}
              value={form.again}
              aria-invalid={touched.again && differ}
              aria-describedby="pw-again-hint"
              onBlur={() => setTouched((t) => ({ ...t, again: true }))}
              onChange={(e) => setForm({ ...form, again: e.target.value })}
            />
            <p id="pw-again-hint" className="min-h-5 text-sm text-destructive">
              {touched.again && differ ? "The two do not match." : ""}
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
              Change password
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
