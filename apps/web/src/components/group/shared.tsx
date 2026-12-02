"use client";

import type { ReactNode } from "react";
import { apiErrorMessage } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

export interface Standing {
  group: { id: string; name: string; reportingCurrencyCode: string } | null;
  role: "GROUP_ADMIN" | "GROUP_FINANCE" | null;
  canCreate: boolean;
}

export interface Branch {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
  email: string | null;
  baseCurrencyCode: string;
  isActive: boolean;
  isCurrent: boolean;
  people: number;
}

export const groupKeys = {
  standing: ["group", "standing"] as const,
  overview: (from: string, to: string) => ["group", "overview", from, to] as const,
  branches: ["group", "branches"] as const,
  people: (id: string) => ["group", "people", id] as const,
  members: ["group", "members"] as const,
  intercompany: ["group", "intercompany"] as const,
  balances: ["group", "balances"] as const,
};

export const ROLES = [
  "SUPER_ADMIN", "HOSPITAL_ADMIN", "DEPARTMENT_HEAD", "DOCTOR", "NURSE", "LAB_TECHNOLOGIST",
  "RADIOLOGIST", "PHARMACIST", "CASHIER", "RECEPTIONIST", "HR_OFFICER", "AUDITOR",
] as const;

export const pretty = (v: string) =>
  v.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());

/**
 * Money, always to two places: these figures are compared down a column, and
 * ones that end in different places do not line up.
 */
export function money(value: string | number, currency?: string) {
  return new Intl.NumberFormat("en-NG", {
    ...(currency ? { style: "currency", currency } : {}),
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(value));
}

/** Today, where the person is. toISOString would give yesterday until 1am in Lagos. */
export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export const monthStart = () => localDate(new Date(new Date().getFullYear(), new Date().getMonth(), 1));

export function Loading({ label, rows = 4 }: { label: string; rows?: number }) {
  return (
    <div className="space-y-2" aria-busy="true">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-12" />
      ))}
    </div>
  );
}

export function Failed({
  error,
  fallback,
  onRetry,
}: {
  error: unknown;
  fallback: string;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="rounded-xl border p-8 text-center">
      <p className="text-muted-foreground">{apiErrorMessage(error, fallback)}</p>
      <Button variant="link" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed p-8 text-center">
      <p className="font-medium">{title}</p>
      {children && <div className="mt-1 text-muted-foreground">{children}</div>}
    </div>
  );
}

/** A table wider than a phone scrolls by itself, and can be scrolled by keyboard. */
export function ScrollTable({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={0}
      className="overflow-x-auto rounded-xl border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </div>
  );
}

export function FormError({ error, fallback }: { error: unknown; fallback: string }) {
  if (!error) return null;
  return (
    <p role="alert" className="rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
      {apiErrorMessage(error, fallback)}
    </p>
  );
}
