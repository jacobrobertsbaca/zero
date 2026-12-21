import { Budget } from "../budget/types";
import { CategoryType } from "../category/types";
import { moneyFactor, moneySub, moneySum, moneyZero } from "../money/methods";
import { Money } from "../money/types";
import { Transaction } from "./types";

/** Whether {@link trx} belongs to an income category. */
export const isIncome = (trx: Transaction, budgets: readonly Budget[] | undefined): boolean =>
  budgets?.find((b) => b.id === trx.budget)?.categories.find((c) => c.id === trx.category)?.type ===
  CategoryType.Income;

/**
 * The manual transaction {@link manual} merged with the unconfirmed transaction {@link synced} that duplicates it: it
 * keeps its own fields and takes over the sync data, still unconfirmed until saved. Its amount follows the sync, so
 * future syncs update it, while its name stays. Saving it replaces {@link synced}, since sync ids are unique.
 */
export const mergeTransactions = (
  synced: Transaction,
  manual: Transaction,
  budgets: readonly Budget[] | undefined
): Transaction => {
  const sync = synced.sync!;
  const amount = isIncome(manual, budgets) ? moneyFactor(sync.details.amount, -1) : sync.details.amount;
  return { ...manual, amount, sync: { ...sync, details: { ...sync.details, overrides: { name: true } } } };
};

/**
 * Returns the amount {@link child} contributes to the linked amount of a parent.
 * Amounts are signed relative to their category (income is positive when earned, other categories are positive when
 * spent), so a child contributes with the opposite sign when exactly one of the two is income.
 */
export const linkedContribution = (child: Money, childIncome: boolean, parentIncome: boolean): Money =>
  childIncome === parentIncome ? child : moneyFactor(child, -1);

/**
 * Returns the linked amount of {@link trx} after {@link child} is moved from parent {@link from} to parent {@link to}.
 */
export const linkedAmountAfter = (
  trx: Transaction,
  child: Transaction,
  from: string | null,
  to: string | null,
  budgets: readonly Budget[] | undefined
): Money | undefined => {
  if (from === to || (trx.id !== from && trx.id !== to)) return trx.linkedAmount;
  const amount = linkedContribution(child.amount, isIncome(child, budgets), isIncome(trx, budgets));
  if (trx.id === to) return moneySum(trx.linkedAmount ?? moneyZero(), amount);
  const remaining = moneySub(trx.linkedAmount ?? moneyZero(), amount);
  return remaining.amount === 0 ? undefined : remaining;
};
