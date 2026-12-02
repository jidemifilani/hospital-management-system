"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { api } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/use-toast";
import { Overview } from "./overview";
import { Empty, Failed, FormError, groupKeys, Loading, type Standing } from "./shared";

const loading = () => <Loading label="Loading" />;
const Statements = dynamic(() => import("./statements").then((x) => x.Statements), { loading });
const Intercompany = dynamic(() => import("./intercompany").then((x) => x.Intercompany), { loading });
const Branches = dynamic(() => import("./branches").then((x) => x.Branches), { loading });
const Access = dynamic(() => import("./access").then((x) => x.Access), { loading });

export function GroupPage() {
  const { data, isLoading, isError, error, refetch } = useQuery<Standing>({
    queryKey: groupKeys.standing,
    queryFn: () => api.get("/group").then((r) => r.data),
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{data?.group?.name ?? "Hospital Group"}</h1>
        <p className="text-muted-foreground">
          Several hospitals owned together, each with its own patients, staff and books.
        </p>
      </div>

      {isLoading ? (
        <Loading label="Loading the group" />
      ) : isError || !data ? (
        <Failed
          error={error}
          fallback="The group could not be loaded."
          onRetry={() => void refetch()}
        />
      ) : data.group ? (
        <GroupTabs standing={data} />
      ) : data.canCreate ? (
        <CreateGroup />
      ) : (
        <Empty title="You do not have access to a hospital group">
          <p>
            If this hospital is part of one, its group administrator can give you access. If it is
            not, a super admin can set one up.
          </p>
        </Empty>
      )}
    </div>
  );
}

function GroupTabs({ standing }: { standing: Standing }) {
  const isAdmin = standing.role === "GROUP_ADMIN";
  const currency = standing.group!.reportingCurrencyCode;

  return (
    <Tabs defaultValue="overview">
      <div className="overflow-x-auto">
        <TabsList className="h-12">
          <TabsTrigger value="overview" className="h-10">Overview</TabsTrigger>
          <TabsTrigger value="statements" className="h-10">Statements</TabsTrigger>
          <TabsTrigger value="between" className="h-10">Between branches</TabsTrigger>
          {isAdmin && <TabsTrigger value="branches" className="h-10">Branches</TabsTrigger>}
          {isAdmin && <TabsTrigger value="access" className="h-10">Access</TabsTrigger>}
        </TabsList>
      </div>
      <TabsContent value="overview" className="pt-4"><Overview /></TabsContent>
      <TabsContent value="statements" className="pt-4"><Statements currency={currency} /></TabsContent>
      <TabsContent value="between" className="pt-4"><Intercompany /></TabsContent>
      {isAdmin && <TabsContent value="branches" className="pt-4"><Branches currency={currency} /></TabsContent>}
      {isAdmin && <TabsContent value="access" className="pt-4"><Access /></TabsContent>}
    </Tabs>
  );
}

function CreateGroup() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [name, setName] = useState("");

  const create = useMutation({
    mutationFn: () => api.post("/group", { name: name.trim() }),
    onSuccess: () => {
      toast({ title: "Group set up", description: "Open its next branch from the Branches tab." });
      void queryClient.invalidateQueries({ queryKey: ["group"] });
    },
  });

  return (
    <Card className="max-w-xl">
      <CardHeader>
        <CardTitle>Set up a hospital group</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !create.isPending) create.mutate();
          }}
        >
          <p className="text-muted-foreground">
            This hospital becomes the first branch. Nothing about it changes: its patients, staff
            and accounts stay its own, and you decide who may see the group&apos;s figures.
          </p>
          <div className="space-y-1">
            <Label htmlFor="group-name">Name of the group</Label>
            <Input
              id="group-name"
              maxLength={160}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <FormError error={create.error} fallback="The group could not be set up. Please try again." />
          <Button type="submit" className="h-11" disabled={!name.trim() || create.isPending}>
            {create.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
            Set up the group
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
