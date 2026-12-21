import { Suspense } from "react";
import { listBudgets } from "src/server/common";
import { BudgetCardDetails } from "src/sections/budgets/overview/budget-card-details";
import { BudgetGrid } from "src/sections/budgets/overview/budget-grid";
import { userId } from "src/utils/supabase/server";
import { LiveBudgetGrid, NewBudgetButton } from "./components";

export const metadata = {
  title: "Budgets",
};

async function BudgetsList() {
  const owner = await userId();
  const budgets = await listBudgets(owner);

  const details = Object.fromEntries(budgets.map((b) => [b.id, <BudgetCardDetails key={b.id} budgetId={b.id} />]));
  return <LiveBudgetGrid budgets={budgets} details={details} />;
}

export default function Page() {
  return (
    <Suspense fallback={<BudgetGrid actions={<NewBudgetButton />} dropdown={false} loading />}>
      <BudgetsList />
    </Suspense>
  );
}
