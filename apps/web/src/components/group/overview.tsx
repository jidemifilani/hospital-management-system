"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Failed, groupKeys, Loading, localDate, money, monthStart, ScrollTable } from "./shared";

interface BranchFigures {
  id: string;
  name: string;
  isActive: boolean;
  baseCurrencyCode: string;
  patients: number;
  appointments: number;
  activeAdmissions: number;
  beds: number;
  bedsOccupied: number;
  revenue: string;
  outstanding: string;
}

export function Period({
  from,
  to,
  onFrom,
  onTo,
}: {
  from: string;
  to: string;
  onFrom: (v: string) => void;
  onTo: (v: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="space-y-1">
        <Label htmlFor="period-from">From</Label>
        <Input id="period-from" type="date" className="h-11 w-44" max={to} value={from} onChange={(e) => onFrom(e.target.value)} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="period-to">To</Label>
        <Input id="period-to" type="date" className="h-11 w-44" min={from} value={to} onChange={(e) => onTo(e.target.value)} />
      </div>
    </div>
  );
}

export function Overview() {
  const [from, setFrom] = useState(monthStart);
  const [to, setTo] = useState(() => localDate());

  const { data, isLoading, isError, error, refetch } = useQuery<BranchFigures[]>({
    queryKey: groupKeys.overview(from, to),
    queryFn: () => api.get("/group/overview", { params: { from, to } }).then((r) => r.data),
    enabled: !!from && !!to,
    placeholderData: (previous) => previous,
  });

  return (
    <div className="space-y-4">
      <Period from={from} to={to} onFrom={setFrom} onTo={setTo} />
      <p className="text-sm text-muted-foreground">
        Appointments and revenue are for these dates. Everything else is as it stands now. Revenue
        leaves out what branches charged each other.
      </p>
      {isLoading ? (
        <Loading label="Loading the branches" />
      ) : isError || !data ? (
        <Failed error={error} fallback="The figures could not be loaded." onRetry={() => void refetch()} />
      ) : (
        <ScrollTable label="How each branch is doing">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Branch</TableHead>
                <TableHead scope="col" className="text-right">Patients</TableHead>
                <TableHead scope="col" className="text-right">Appointments</TableHead>
                <TableHead scope="col" className="text-right">Admitted</TableHead>
                <TableHead scope="col" className="text-right">Beds in use</TableHead>
                <TableHead scope="col" className="text-right">Revenue</TableHead>
                <TableHead scope="col" className="text-right">Owed by patients</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.map((b) => (
                <TableRow key={b.id}>
                  <TableHead scope="row" className="whitespace-nowrap font-medium text-foreground">
                    {b.name}
                    {!b.isActive && <Badge variant="secondary" className="ml-2">Closed</Badge>}
                  </TableHead>
                  <TableCell className="text-right tabular-nums">{b.patients.toLocaleString()}</TableCell>
                  <TableCell className="text-right tabular-nums">{b.appointments.toLocaleString()}</TableCell>
                  <TableCell className="text-right tabular-nums">{b.activeAdmissions.toLocaleString()}</TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums">
                    {b.beds ? `${b.bedsOccupied} of ${b.beds}` : "No beds"}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums">
                    {money(b.revenue, b.baseCurrencyCode)}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums">
                    {money(b.outstanding, b.baseCurrencyCode)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </ScrollTable>
      )}
    </div>
  );
}
