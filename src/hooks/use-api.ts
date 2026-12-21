import { castDraft, produce, Draft } from "immer";
import useSWR, { useSWRConfig } from "swr";
import { useCallback, useEffect, useMemo } from "react";
import { listBudgets, getPlaidConnections, searchTransactions } from "src/server/actions";
import type { Budget } from "src/types/budget/types";
import type { Category } from "src/types/category/types";
import type { PlaidConnections } from "src/types/plaid/types";
import { moneyFactor } from "src/types/money/methods";
import { isIncome, linkedAmountAfter } from "src/types/transaction/methods";
import { SyncStatus, Transaction, TransactionPage, TransactionQuery } from "src/types/transaction/types";
import useSWRInfinite from "swr/infinite";
import { isEqual } from "lodash";
import { toast } from "sonner";
import { mutateCache, runOrQueue, useOnSync, usePendingChanges } from "src/utils/offline";

/* ================================================================================================================= *
 * Cache Keys                                                                                                        *
 * ================================================================================================================= */

export const BudgetsKey = "budgets";
export const TransactionsSearchKey = "transactions/search";
export const PlaidConnectionsKey = "plaid/connections";

/* ================================================================================================================= *
 * Budgets                                                                                                           *
 * ================================================================================================================= */

export const useBudgets = () => {
  const { data, error, isLoading } = useSWR<readonly Budget[]>(BudgetsKey, () => listBudgets());
  return {
    budgets: data,
    error,
    isLoading,
  };
};

/**
 * Returns {@link server} budgets, or the locally cached budgets while there are unsynced offline changes.
 * Keeps the local cache up to date with server data otherwise.
 * @param server    Budgets rendered by the server
 * @param complete  Whether {@link server} is every budget (vs. just some of them)
 */
export const useLiveBudgets = (server: readonly Budget[], complete: boolean): readonly Budget[] => {
  const pending = usePendingChanges();
  const { data, mutate } = useSWR<readonly Budget[]>(BudgetsKey); // No fetcher: only reads the cache

  useEffect(() => {
    if (pending) return;
    void mutate(
      (cached) =>
        complete || !cached ? server : [...cached.filter((b) => !server.some((s) => s.id === b.id)), ...server],
      { revalidate: false }
    );
  }, [server, complete, pending, mutate]);

  return pending && data ? data : server;
};

/* ================================================================================================================= *
 * Writes                                                                                                            *
 * ================================================================================================================= *
 * These wrap the server actions so they also work offline: while offline, changes are queued and an optimistic   *
 * result is returned (and applied to the local budgets cache). See src/utils/offline.ts.                             *
 * New records (empty id) get their id here: the server creates records with ids it hasn't seen.                      *
 * ================================================================================================================= */

const withId = <T extends { id: string }>(record: T): T =>
  record.id ? record : { ...record, id: crypto.randomUUID() };

const updateBudgets = (update: (budgets: Draft<Budget>[]) => void) =>
  mutateCache<readonly Budget[]>(BudgetsKey, (budgets?: readonly Budget[]) => budgets && produce(budgets, update), {
    revalidate: false,
  });

const updateCategories = (budgetId: string, update: (categories: Draft<Category>[]) => void) =>
  updateBudgets((budgets) => {
    const budget = budgets.find((b) => b.id === budgetId);
    if (budget) update(budget.categories);
  });

const upsert = <T extends { id: string }>(items: Draft<T>[], item: T) => {
  const index = items.findIndex((i) => i.id === item.id);
  if (index >= 0) items[index] = castDraft(item);
  else items.push(castDraft(item));
};

const remove = <T extends { id: string }>(items: Draft<T>[], id: string) => {
  const index = items.findIndex((i) => i.id === id);
  if (index >= 0) items.splice(index, 1);
};

export const putBudget = (budget: Omit<Budget, "categories">) => {
  budget = withId(budget);
  return runOrQueue("putBudget", [budget], () => {
    const saved: Budget = { categories: [], ...budget };
    updateBudgets((budgets) => upsert(budgets, saved));
    return saved;
  });
};

export const deleteBudget = (budget: Budget) =>
  runOrQueue("deleteBudget", [budget], () => {
    updateBudgets((budgets) => remove(budgets, budget.id));
  });

export const putCategory = (budgetId: string, category: Category) => {
  category = withId(category);
  return runOrQueue("putCategory", [budgetId, category], () => {
    updateCategories(budgetId, (categories) => upsert(categories, category));
    return category;
  });
};

export const deleteCategory = (budgetId: string, categoryId: string) =>
  runOrQueue("deleteCategory", [budgetId, categoryId], () => {
    updateCategories(budgetId, (categories) => remove(categories, categoryId));
  });

export const reorderCategories = (budgetId: string, categoryIds: string[]) =>
  runOrQueue("reorderCategories", [budgetId, categoryIds], () => {
    updateCategories(budgetId, (categories) => {
      categories.sort((a, b) => categoryIds.indexOf(a.id) - categoryIds.indexOf(b.id));
    });
  });

export const putTransaction = (transaction: Transaction) => {
  transaction = withId(transaction);
  return runOrQueue("putTransaction", [transaction], () => transaction);
};

export const deleteTransaction = (transaction: Transaction) =>
  runOrQueue("deleteTransaction", [transaction], () => undefined);

/* ================================================================================================================= *
 * Plaid                                                                                                             *
 * ================================================================================================================= */

export const usePlaidConnections = () => {
  const { data, error, isLoading } = useSWR<PlaidConnections>(PlaidConnectionsKey, () => getPlaidConnections());
  return {
    plaid: data,
    error,
    isLoading,
  };
};

/* ================================================================================================================= *
 * Transactions                                                                                                      *
 * ================================================================================================================= */

/**
 * Returns a copy of the transaction cache with one transaction modified.
 * @param cache       The transaction cache
 * @param id          The id of the transaction to change
 * @param change      Either a transaction to upsert or a function to modify the existing transaction.
 *                    If a transaction, will insert to the cache if no such transaction exists, otherwise will update.
 *                    If a function, will call with existing transaction to get update. If undefined returned, will remove that transaction.
 * @returns           The updated cache
 */
const mutateTransactions = (
  cache: TransactionPage[] | undefined,
  id: string,
  change: Transaction | ((trx: Draft<Transaction>) => Transaction | undefined)
): TransactionPage[] | undefined => {
  if (!cache) return cache;
  return produce(cache, (draft) => {
    let rowsAdded = 0;
    let modified = false;
    for (let pageIdx = 0; pageIdx < draft.length; pageIdx++) {
      const page = draft[pageIdx].transactions;
      for (let trxIdx = page.length - 1; trxIdx >= 0; trxIdx--) {
        const trx = page[trxIdx];
        if (trx.id !== id) continue;

        if (typeof change === "function") {
          const updated = change(trx);
          if (updated === undefined) {
            page.splice(trxIdx, 1);
            rowsAdded--;
          } else page[trxIdx] = updated;
        } else page[trxIdx] = change;

        modified = true;
      }
    }

    if (!modified && typeof change !== "function") {
      if (draft.length === 0) draft.push({ transactions: [change], cursor: undefined, meta: { count: 1 } });
      else draft[0].transactions.unshift(change);
      rowsAdded++;
      modified = true;
    }

    if (modified && draft.length > 0) {
      if (!draft[0].meta.count) draft[0].meta.count = 0;
      draft[0].meta.count += rowsAdded;
    }
  });
};

export const useTransactionsSearch = (query: TransactionQuery, fallbackData?: TransactionPage[]) => {
  const { mutate: invalidate } = useSWRConfig();
  const { budgets } = useBudgets();

  /** Every page key has the format: [TAG, CURSOR, QUERY_MODEL] */
  const { data, isValidating, isLoading, setSize, mutate, error } = useSWRInfinite(
    (_, previousPage?: TransactionPage) => [TransactionsSearchKey, previousPage?.cursor, query],
    ([_, cursor, model]: [string, TransactionPage["cursor"], TransactionQuery]) =>
      searchTransactions(model, cursor ?? undefined),
    { keepPreviousData: true, fallbackData }
  );

  useOnSync(() => void mutate());

  /**
   * Invalidates all transaction queries, except for the current one.
   * When changing a transaction, we expect to get updated data when entering a new query.
   * However, we want to avoid fetching the current query, as it may lead to a jittery UX.
   * @param budget    The budget to invalidate, if desired.
   */
  const invalidateQueries = useCallback(
    (budget?: string) => {
      const promises: Promise<any>[] = [
        invalidate(
          (key) => {
            if (!Array.isArray(key)) return false;
            if (key.length !== 3) return false;
            if (key[0] !== TransactionsSearchKey) return false;
            if (isEqual(key[2], query)) return false;
            return true;
          },
          undefined,
          { revalidate: true }
        ),
      ];

      if (budget) {
        promises.push(invalidate(BudgetsKey));
      }

      return Promise.all(promises);
    },
    [invalidate, query]
  );

  const canFetchNext = useMemo(() => {
    // If there is no data yet or we are loading, it doesn't make sense to fetch more.
    // If the last data page has no rows or no cursor, we also cannot fetch more rows.
    if (isLoading || data === undefined) return false;
    if (data.length === 0) return true;
    const lastPage = data[data.length - 1];
    return lastPage.transactions.length > 0 && !!lastPage.cursor;
  }, [data, isLoading]);

  const fetchMore = useMemo(() => {
    if (!canFetchNext) return undefined;
    return () => {
      setSize((size) => size + 1);
    };
  }, [canFetchNext, setSize]);

  /** Apply a saved transaction to the local SWR cache (server write already happened). */
  const applyPut = useCallback(
    async (transaction: Transaction) => {
      await mutate((cache) => mutateTransactions(cache ?? data, transaction.id, transaction), {
        revalidate: !!transaction.parent,
      });
      await invalidateQueries(transaction.budget ?? undefined);
    },
    [mutate, invalidateQueries, data]
  );

  /**
   * Optimistically links a transaction under {@link parentId} (or unlinks if `null`) and persists it.
   * Linking an unconfirmed transaction confirms it with the parent's budget and category.
   */
  const linkTransaction = useCallback(
    async (transaction: Transaction, parentId: string | null) => {
      const parent = data?.flatMap((page) => page.transactions).find((trx) => trx.id === parentId);
      const linked = produce(transaction, (draft) => {
        draft.parent = parentId;
        if (!parent || draft.sync?.status !== SyncStatus.Pending) return;
        draft.budget = parent.budget;
        draft.category = parent.category;
        const amount = draft.sync.details.amount;
        if (!draft.sync.details.overrides.amount)
          draft.amount = isIncome(parent, budgets) ? moneyFactor(amount, -1) : amount;
      });

      await mutate(
        putTransaction(linked).then(() => undefined),
        {
          optimisticData: (_, displayed) =>
            produce(displayed!, (draft) => {
              for (const trx of draft.flatMap((page) => page.transactions)) {
                trx.linkedAmount = linkedAmountAfter(trx, linked, transaction.parent, parentId, budgets);
                if (trx.id === linked.id) Object.assign(trx, castDraft(linked));
              }
            }),
          populateCache: false,
          revalidate: true,
        }
      );
      await invalidateQueries(linked.budget ?? undefined);
    },
    [mutate, invalidateQueries, budgets, data]
  );

  /**
   * Optimistically merges the unconfirmed transaction {@link synced} into the manual transaction {@link manual}, which
   * it duplicates. The manual transaction keeps its own fields and takes over the sync data, replacing {@link synced}.
   */
  const mergeTransaction = useCallback(
    async (synced: Transaction, manual: Transaction) => {
      const sync = synced.sync!;
      const inferred = isIncome(manual, budgets) ? moneyFactor(sync.details.amount, -1) : sync.details.amount;
      const merged = produce(manual, (draft) => {
        draft.sync = castDraft({
          ...sync,
          status: SyncStatus.Confirmed,
          details: {
            ...sync.details,
            /* Future syncs keep the manual transaction's name, and its amount if it differs from the synced one */
            overrides: { name: true, ...(inferred.amount !== manual.amount.amount && { amount: true }) },
          },
        });
      });

      await mutate(
        putTransaction(merged).then(() => undefined),
        {
          optimisticData: (_, displayed) =>
            produce(displayed!, (draft) => {
              for (const page of draft) {
                page.transactions = page.transactions.filter((trx) => trx.id !== synced.id);
                const into = page.transactions.find((trx) => trx.id === merged.id);
                if (into) into.sync = castDraft(merged.sync);
              }
            }),
          populateCache: false,
          revalidate: true,
        }
      );
      await invalidateQueries(merged.budget ?? undefined);
    },
    [mutate, invalidateQueries, budgets]
  );

  /** Optimistically stars a transaction and persists via server action. */
  const starTransaction = useCallback(
    async (transaction: Transaction, starred: boolean) => {
      const newTransaction = produce(transaction, (draft) => {
        draft.starred = starred;
      });

      await mutate(
        async (cache) => {
          putTransaction(newTransaction).catch((err) => {
            console.error(err);
            toast.error(`Couldn't ${newTransaction.starred ? "star" : "unstar"} transaction`);
            mutate((cache) => mutateTransactions(cache ?? data, transaction.id, () => transaction));
          });
          invalidateQueries();
          return mutateTransactions(cache ?? data, transaction.id, () => newTransaction);
        },
        { revalidate: false }
      );
    },
    [invalidateQueries, mutate, data]
  );

  /** Apply a deleted transaction to the local SWR cache (server write already happened). */
  const applyDelete = useCallback(
    async (transaction: Transaction) => {
      await mutate((cache) => mutateTransactions(cache ?? data, transaction.id, () => undefined), {
        revalidate: !!(transaction.parent || transaction.linkedAmount),
      });
      await invalidateQueries(transaction.budget ?? undefined);
    },
    [mutate, invalidateQueries, data]
  );

  return {
    /** The transaction data received so far */
    transactions: data,

    /** The error that occurred while fetching transactions, if any */
    error,

    /** `true` whenever there is an ongoing request whether the data is loaded or not */
    isLoading,

    /** `true` when there is an ongoing request and data is not loaded yet */
    isValidating,

    /** Apply an upserted transaction to the cache */
    applyPut,

    /** Optimistically stars a transaction */
    starTransaction,

    /** Optimistically links or unlinks a transaction */
    linkTransaction,

    /** Optimistically merges an unconfirmed transaction into a manual one it duplicates */
    mergeTransaction,

    /** Apply a deleted transaction to the cache */
    applyDelete,

    /** Fetches the next page of transaction data. `undefined` if fetching is currently not allowed */
    fetchMore,
  };
};
