import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Skeleton } from "src/components/ui/skeleton";
import { getBudgets } from "src/server/common";
import { userId } from "src/utils/supabase/server";
import { LiveBudgetDetails } from "./components";

export function generateStaticParams() {
  return [{ id: "_" }];
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const owner = await userId();
  const budgets = await getBudgets(owner, id);
  return { title: budgets[0]?.name ?? "Budget" };
}

function BudgetSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <div className="space-y-2">
        <Skeleton className="h-8 w-48 bg-muted" />
        <Skeleton className="h-4 w-40 bg-muted" />
      </div>
      <Skeleton className="h-12 w-full max-w-md bg-muted" />
      <Skeleton className="h-64 w-full bg-muted" />
    </div>
  );
}

async function BudgetDetails({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const owner = await userId();
  const budgets = await getBudgets(owner, id);
  if (budgets.length === 0) notFound();
  return <LiveBudgetDetails budget={budgets[0]} />;
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<BudgetSkeleton />}>
      <BudgetDetails params={params} />
    </Suspense>
  );
}
