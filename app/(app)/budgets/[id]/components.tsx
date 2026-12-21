"use client";

import { Pencil } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { PageTitle } from "src/components/page-title";
import { Button } from "src/components/ui/button";
import { useLiveBudgets } from "src/hooks/use-api";
import { BudgetSidebar } from "src/sections/budgets/common/budget-sidebar";
import { BudgetSummaryList } from "src/sections/budgets/single/budget-summary-list";
import { CategoryList } from "src/sections/budgets/single/category-list";
import { Budget } from "src/types/budget/types";
import { dateFormat } from "src/types/utils/methods";

export function EditBudgetButton({ budget }: { budget: Budget }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button type="button" variant="ghost" size="icon" onClick={() => setOpen(true)}>
        <Pencil />
        <span className="sr-only">Edit Budget</span>
      </Button>
      <BudgetSidebar
        budget={budget}
        open={open}
        onClose={() => setOpen(false)}
        onUpdate={() => {
          if (navigator.onLine) router.refresh();
        }}
        onDelete={() => router.replace("/budgets")}
      />
    </>
  );
}

export function LiveBudgetDetails({ budget: serverBudget }: { budget: Budget }) {
  /* Read the id from the URL: offline, this page may have been served for a different (e.g. newly created) budget */
  const { id } = useParams<{ id: string }>();
  const budgets = useLiveBudgets([serverBudget], false);
  const budget = budgets.find((b) => b.id === id) ?? serverBudget;

  return (
    <>
      <div className="mb-1 flex items-center gap-1">
        <PageTitle title={budget.name} />
        <EditBudgetButton budget={budget} />
      </div>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          {`${dateFormat(budget.dates.begin)} — ${dateFormat(budget.dates.end)}`}
        </p>
        <BudgetSummaryList budget={budget} />
        <CategoryList budget={budget} />
      </div>
    </>
  );
}
