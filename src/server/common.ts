import { cacheLife, cacheTag } from "next/cache";
import { tags } from "src/server/tags";
import { Budget, BudgetTimeline } from "src/types/budget/types";
import { budgetCompare, buildBudgetTimeline, timelineAsOf } from "src/types/budget/methods";
import { supabase } from "src/utils/supabase/server";
import { PostgrestFilterBuilder, PostgrestTransformBuilder } from "@supabase/postgrest-js";
import { HttpError, NotFound } from "./errors";
import { Category, CategoryType, Period, Recurrence, RecurrenceType, RolloverMode } from "src/types/category/types";
import { defaultCurrency, moneyFactor, moneySum } from "src/types/money/methods";
import { linkedContribution } from "src/types/transaction/methods";
import { categoryNominal, onCategoryNominal, onRecurrence, periodCompare } from "src/types/category/methods";
import { isEqual } from "lodash";
import { Draft, produce } from "immer";
import {
  SyncStatus,
  type SyncDetails,
  type Transaction,
  type TransactionCursor,
  type TransactionFilter,
  type TransactionPage,
  type TransactionQuery,
  type TransactionSearchColumn,
  type TransactionSort,
} from "src/types/transaction/types";
import { DateString } from "src/types/utils/types";

/* ================================================================================================================= *
 * Utility Functions                                                                                                 *
 * ================================================================================================================= */

/**
 * Wraps a Supabase database query so that it throw {@link HttpError} on failure.
 * @param query The query to wrap
 * @returns A promise that, when awaited, returns the query's data.
 */
export const wrap = async <TResult>(
  query: PostgrestFilterBuilder<any, any, any, TResult, any> | PostgrestTransformBuilder<any, any, any, TResult, any>
): Promise<TResult> => {
  const { data, error } = await query;
  if (error) {
    console.log(error);
    throw new HttpError(error.code, error.message);
  }
  return data;
};

/* ================================================================================================================= *
 * Database Helpers                                                                                                  *
 * ================================================================================================================= */

const CATEGORY_QUERY = `
  id, name, type, rec_type, rec_day, rec_amount, ro_loss, ro_surplus, sort_order,
  periods (
    begin_date, end_date, days, nominal, actual, truncate
  )
` as const;

const BUDGET_QUERY = `
  id, name, begin_date, end_date,
  categories (${CATEGORY_QUERY})
` as const;

const TRANSACTION_QUERY = `
  id, category, category_name, budget, budget_name, date, amount, name, last_modified, starred, note,
  sync_id, sync_status, sync_details, parent, categories ( type ),
  children:transactions!parent ( amount, categories ( type ) )
` as const;

const retrieveBudgets = async (owner: string, id?: string) => {
  let query = supabase
    .from("budgets")
    .select(BUDGET_QUERY)
    .eq("owner", owner)
    .order("sort_order", { referencedTable: "categories", ascending: true });
  if (id) query = query.eq("id", id);
  return await wrap(query);
};

const retrieveCategory = async (owner: string, id: string) => {
  const query = supabase.from("categories").select(CATEGORY_QUERY).eq("owner", owner).eq("id", id);
  return await wrap(query);
};

const retrieveTransactions = async (owner: string) => {
  const query = supabase.from("transactions").select(TRANSACTION_QUERY).eq("owner", owner);
  return await wrap(query);
};

type ReadBudgetRow = Awaited<ReturnType<typeof retrieveBudgets>>[0];
type ReadCategoryRow = ReadBudgetRow["categories"][0];
type ReadPeriodRow = ReadCategoryRow["periods"][0];
type ReadTransactionRow = Awaited<ReturnType<typeof retrieveTransactions>>[0];
type WriteBudgetRow = Omit<ReadBudgetRow, "categories"> & { owner: any };
type WriteCategoryRow = Omit<ReadCategoryRow, "periods"> & { owner: any; budget: any };
type WritePeriodRow = ReadPeriodRow & { owner: any; budget: any; category: any };
type WriteTransactionRow = Omit<
  ReadTransactionRow,
  "category_name" | "budget_name" | "parent" | "children" | "categories"
> & { owner: any };

const parsePeriod = (row: ReadPeriodRow): Period => ({
  dates: {
    begin: row.begin_date,
    end: row.end_date,
  },
  days: row.days,
  nominal: row.nominal == null ? null : { amount: row.nominal, currency: defaultCurrency },
  actual: { amount: row.actual, currency: defaultCurrency },
  truncate: row.truncate,
});

const parseRecurrence = (row: ReadCategoryRow): Recurrence => {
  const amount = row.rec_amount == null ? null : { amount: row.rec_amount, currency: defaultCurrency };
  switch (row.rec_type) {
    case RecurrenceType.None:
      return { type: row.rec_type, amount };
    case RecurrenceType.Monthly:
      return { type: row.rec_type, day: row.rec_day, amount };
    case RecurrenceType.Weekly:
      return { type: row.rec_type, day: row.rec_day, amount };
  }
  throw new HttpError(500, `No such recurrence type: ${row.rec_type}`);
};

const parseCategory = (row: ReadCategoryRow): Category => ({
  id: row.id,
  name: row.name,
  type: row.type,
  order: row.sort_order,
  recurrence: parseRecurrence(row),
  periods: row.periods.map((r) => parsePeriod(r)).sort(periodCompare),
  rollover: {
    loss: row.ro_loss,
    surplus: row.ro_surplus,
  },
});

const parseBudget = (row: ReadBudgetRow): Budget => ({
  id: row.id,
  name: row.name,
  dates: {
    begin: row.begin_date,
    end: row.end_date,
  },
  categories: row.categories
    .map((r) => parseCategory(r))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)),
});

/** Embedded many-to-one `categories ( type )` is an object at runtime, though inferred as an array without DB types */
const isIncomeCategory = (category: unknown) =>
  (category as { type: CategoryType } | null)?.type === CategoryType.Income;

const parseTransaction = (row: ReadTransactionRow): Transaction => ({
  id: row.id,
  budget: row.budget,
  category: row.category,
  date: row.date,
  amount: { amount: row.amount, currency: defaultCurrency },
  name: row.name,
  lastModified: row.last_modified,
  starred: row.starred,
  note: row.note,
  sync: row.sync_id
    ? {
        id: row.sync_id,
        status: row.sync_status as SyncStatus,
        details: row.sync_details as SyncDetails,
      }
    : undefined,
  parent: row.parent,
  linkedAmount: row.children.length
    ? moneySum(
        ...row.children.map((child) =>
          linkedContribution(
            { amount: child.amount, currency: defaultCurrency },
            isIncomeCategory(child.categories),
            isIncomeCategory(row.categories)
          )
        )
      )
    : undefined,
});

const formatPeriod = (owner: string, budget: string, category: string, period: Period): WritePeriodRow => ({
  owner,
  category: category,
  budget: budget,
  begin_date: period.dates.begin,
  end_date: period.dates.end,
  days: period.days,
  nominal: period.nominal?.amount ?? null,
  actual: period.actual.amount,
  truncate: period.truncate,
});

const formatCategory = (owner: string, budget: string, category: Category): WriteCategoryRow => ({
  owner,
  id: category.id,
  budget: budget,
  name: category.name,
  type: category.type,
  rec_type: category.recurrence.type,
  rec_day: (category.recurrence as any).day,
  rec_amount: category.recurrence.amount?.amount ?? null,
  ro_loss: category.rollover.loss,
  ro_surplus: category.rollover.surplus,
  sort_order: category.order,
});

const formatBudget = (owner: string, budget: Budget): WriteBudgetRow => ({
  owner,
  id: budget.id,
  name: budget.name,
  begin_date: budget.dates.begin,
  end_date: budget.dates.end,
});

const formatTransaction = (owner: string, trx: Transaction): WriteTransactionRow => ({
  owner,
  id: trx.id,
  category: trx.category,
  budget: trx.budget,
  date: trx.date,
  amount: trx.amount.amount,
  name: trx.name,
  last_modified: trx.lastModified,
  starred: trx.starred,
  note: trx.note,
  sync_id: trx.sync?.id ?? null,
  sync_details: trx.sync?.details ?? null,
  sync_status: trx.sync?.status ?? SyncStatus.Confirmed,
});

/* ================================================================================================================= *
 * API Endpoints                                                                                                     *
 * ================================================================================================================= */

/**
 * Retrieves a collection of budgets from the database.
 * @param owner The id of the requesting user.
 * @param id The id of the bduget to request. If undefined, retrieves all the user's budgets.
 */
export const getBudgets = async (owner: string, id?: string): Promise<Budget[]> => {
  const rows = await retrieveBudgets(owner, id);
  return rows.map(parseBudget).sort(budgetCompare);
};

/**
 * Lightweight budget list with category names (no periods or amounts).
 */
export const listBudgets = async (owner: string): Promise<Budget[]> => {
  const rows = await wrap(
    supabase
      .from("budgets")
      .select("id, name, begin_date, end_date, categories ( id, name, type, sort_order )")
      .eq("owner", owner)
      .order("sort_order", { referencedTable: "categories", ascending: true })
  );
  return rows
    .map(
      (row): Budget => ({
        id: row.id,
        name: row.name,
        dates: { begin: row.begin_date, end: row.end_date },
        categories: row.categories
          .map(
            (category): Category => ({
              id: category.id,
              name: category.name,
              type: category.type,
              order: category.sort_order,
              recurrence: { type: RecurrenceType.None, amount: null },
              periods: [],
              rollover: { loss: RolloverMode.None, surplus: RolloverMode.None },
            })
          )
          .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)),
      })
    )
    .sort(budgetCompare);
};

/**
 * Whether a record with {@link id} exists. Ids are chosen by the client, so a put with a new id is a create and one
 * with an existing id is an update. Throws if the id belongs to someone else (the `put_*` functions upsert by id alone).
 */
const exists = async (table: "budgets" | "categories" | "transactions", owner: string, id: string) => {
  const rows = await wrap(supabase.from(table).select("owner").eq("id", id));
  if (rows.length > 0 && rows[0].owner !== owner) throw new NotFound();
  return rows.length > 0;
};

/**
 * Upserts a budget owned by {@link owner} into the database. Returns the budget as it exists on the database after modification.
 * @param owner The owner of the existing or created budget.
 * @param budget A budget. If no budget with its `id` exists, it is created.
 */
export const putBudget = async (owner: string, budget: Omit<Budget, "categories">): Promise<Budget> => {
  /* Get existing budget dates from database and ensure this user owns it. */
  let existing: Budget | undefined = undefined;
  if (await exists("budgets", owner, budget.id)) {
    const budgets = await getBudgets(owner, budget.id);
    if (budgets.length === 0) throw new NotFound("No such budget exists!");
    existing = budgets[0];
  }

  /* If budget is new or budget dates haven't changed, all we need to do is upsert the budget row
   * since no modifications of the other tables will be required.
   */
  if (!existing || isEqual(existing.dates, budget.dates)) {
    const result = (
      await wrap(
        supabase
          .from("budgets")
          .upsert({
            id: budget.id,
            owner,
            name: budget.name,
            begin_date: budget.dates.begin,
            end_date: budget.dates.end,
          })
          .select("id, name, begin_date, end_date")
      )
    )[0];

    return {
      id: result.id,
      name: result.name,
      dates: { begin: result.begin_date, end: result.end_date },
      categories: existing?.categories ?? [],
    };
  }

  /* Budget exists and its dates have changed, so we need to modify the `budgets`, `categories`, and `periods` tables.
   * We can accomplish this by computing what the new budget, categories, and periods should look like, and then call
   * the `put_budget` SQL function to atomically modify the tables.
   *
   * `put_budget` will automatically adjust the values of `period.actual` to match existing transactions for each
   * category, so we will need to refetch the budget after calling `put_budget`.
   */

  const newBudget = produce(existing, (draft) => {
    draft.name = budget.name;
    draft.dates = budget.dates;

    for (let i = 0; i < draft.categories.length; i++) {
      /* Preserve total category amount */
      const total = categoryNominal(draft.categories[i]);

      /* Reset category periods so that they get updated by onRecurrence */
      draft.categories[i].periods = [];
      draft.categories[i] = onRecurrence(draft, draft.categories[i], draft.categories[i].recurrence) as Draft<Category>;
      draft.categories[i] = onCategoryNominal(draft.categories[i], total) as Draft<Category>;
    }
  });

  const budgetRow = formatBudget(owner, newBudget);
  const categoryRows = newBudget.categories.map((c) => formatCategory(owner, newBudget.id, c));
  const periodRows = newBudget.categories.flatMap((c) =>
    c.periods.map((p) => formatPeriod(owner, newBudget.id, c.id, p))
  );

  await wrap(
    supabase.rpc("put_budget", {
      budget_json: budgetRow,
      categories_json: categoryRows,
      periods_json: periodRows,
    })
  );

  /* Re-fetch the budget and return to retrieve updated actual amounts for each period */
  const budgets = await getBudgets(owner, newBudget.id);
  if (budgets.length === 0) throw new NotFound("Budget was deleted during modification!");
  return budgets[0];
};

/**
 * Upserts a category belonged to a budget with id `bid` owned by user id `owner` into the database.
 * @param owner The owner of the category.
 * @param bid The id of the containing budget.
 * @param category The category to upsert. If no category with its `id` exists, it is created.
 */
export const putCategory = async (owner: string, bid: string, category: Category): Promise<Category> => {
  /* Verify that a budget with this id exists and is owned by owner */
  const budget = await wrap(supabase.from("budgets").select("id").eq("owner", owner).eq("id", bid));
  if (budget.length === 0) throw new NotFound("No such budget exists!");

  /* If modifying an existing category, verify that category exists in this budget and is owned by this user.
   * Otherwise append it to the end of the list. */
  if (await exists("categories", owner, category.id)) {
    const existing = await wrap(
      supabase.from("categories").select("id").eq("owner", owner).eq("budget", bid).eq("id", category.id)
    );
    if (existing.length === 0) throw new NotFound("No such category exists!");
  } else {
    const last = await wrap(
      supabase
        .from("categories")
        .select("sort_order")
        .eq("owner", owner)
        .eq("budget", bid)
        .order("sort_order", { ascending: false })
        .limit(1)
    );
    category = produce(category, (draft) => {
      draft.order = (last[0]?.sort_order ?? -1) + 1;
    });
  }

  /* Upload new category to database */
  const categoryRow = formatCategory(owner, bid, category);
  const periodRows = category.periods.map((p) => formatPeriod(owner, bid, category.id, p));

  await wrap(
    supabase.rpc("put_category", {
      category_json: categoryRow,
      periods_json: periodRows,
    })
  );

  /* Finally, fetch uploaded category from database to get computed values */
  const rows = await retrieveCategory(owner, category.id);
  if (rows.length === 0) throw new NotFound("Category was deleted during modification!");
  return parseCategory(rows[0]);
};

/**
 * Persists a new display order for all categories in a budget.
 */
export const reorderCategories = async (owner: string, bid: string, categoryIds: string[]): Promise<void> => {
  const budget = await wrap(supabase.from("budgets").select("id").eq("owner", owner).eq("id", bid));
  if (budget.length === 0) throw new NotFound("No such budget exists!");

  const existing = await wrap(supabase.from("categories").select("id").eq("owner", owner).eq("budget", bid));
  const existingIds = new Set(existing.map((row) => row.id as string));
  if (categoryIds.length !== existingIds.size || categoryIds.some((id) => !existingIds.has(id))) {
    throw new HttpError(400, "Invalid category order");
  }

  await Promise.all(
    categoryIds.map((id, index) =>
      wrap(supabase.from("categories").update({ sort_order: index }).eq("id", id).eq("owner", owner).eq("budget", bid))
    )
  );
};

/**
 * Deletes a budget.
 * @param owner The id of the user owning the budget.
 * @param bid The id of the budget to delete.
 */
export const deleteBudget = async (owner: string, bid: string): Promise<void> => {
  await wrap(supabase.from("budgets").delete().eq("id", bid).eq("owner", owner));
};

/**
 * Deletes a category.
 * @param owner The id of the user owning the category.
 * @param bid The id of the budget containing the category.
 * @param cid The id of the category to delete.
 */
export const deleteCategory = async (owner: string, bid: string, cid: string): Promise<void> => {
  await wrap(supabase.from("categories").delete().eq("id", cid).eq("budget", bid).eq("owner", owner));
};

type BudgetTimelineEntry = { date: DateString; type: CategoryType; amount: number };

type BudgetTimelineData = {
  begin: DateString;
  end: DateString;
  entries: BudgetTimelineEntry[];
};

const getBudgetTimelineData = async (owner: string, budgetId: string): Promise<BudgetTimelineData | null> => {
  "use cache";
  cacheTag(tags.budget(budgetId));
  cacheLife("max");

  const budgets = await wrap(
    supabase.from("budgets").select("id, begin_date, end_date").eq("owner", owner).eq("id", budgetId)
  );
  if (budgets.length === 0) return null;

  const budget = budgets[0];
  const begin = budget.begin_date as DateString;
  const end = budget.end_date as DateString;

  const [categories, transactions] = await Promise.all([
    wrap(supabase.from("categories").select("id, type").eq("owner", owner).eq("budget", budgetId)),
    wrap(
      supabase
        .from("transactions")
        .select("date, amount, category")
        .eq("owner", owner)
        .eq("budget", budgetId)
        .neq("sync_status", SyncStatus.Removed)
    ),
  ]);

  const typeByCategory = new Map(categories.map((c) => [c.id as string, c.type as CategoryType]));
  const entries = transactions.flatMap((row) => {
    const type = typeByCategory.get(row.category as string);
    if (!type) return [];
    return [{ date: row.date as DateString, type, amount: row.amount as number }];
  });

  return { begin, end, entries };
};

/**
 * Builds a cumulative net expense timeline for a single budget.
 */
export const getBudgetTimeline = async (owner: string, budgetId: string): Promise<BudgetTimeline | null> => {
  const data = await getBudgetTimelineData(owner, budgetId);
  if (!data) return null;

  const asOf = timelineAsOf(data.begin, data.end);
  return buildBudgetTimeline(data.begin, data.end, data.entries, asOf);
};

/**
 * Upserts a transaction owned by {@link owner}. If no transaction with its `id` exists, it is created.
 */
export const putTransaction = async (owner: string, trx: Transaction): Promise<Transaction> => {
  /* Verify that budget and category exist and are owned by this user, if they exist */
  if (trx.budget) {
    const budget = await wrap(supabase.from("budgets").select("id").eq("owner", owner).eq("id", trx.budget));
    if (budget.length === 0) throw new NotFound("Budget associated with transaction doesn't exist!");
  }

  if (trx.category) {
    const query = supabase.from("categories").select("id").eq("owner", owner).eq("id", trx.category);
    const category = await wrap(trx.budget ? query.eq("budget", trx.budget) : query);
    if (category.length === 0) throw new NotFound("Category associated with transaction doesn't exist!");
  }

  /* Ensure an existing transaction with this id isn't someone else's */
  await exists("transactions", owner, trx.id);

  /* Set metadata */
  trx = produce(trx, (draft) => {
    draft.lastModified = new Date().toISOString();
    if (draft.sync && draft.sync.status !== SyncStatus.Removed)
      draft.sync.status = !draft.budget || !draft.category ? SyncStatus.Pending : SyncStatus.Confirmed;
  });

  /* Write transaction to the database using `put_transaction` rpc */
  await wrap(
    supabase.rpc("put_transaction", {
      transaction_json: formatTransaction(owner, trx),
    })
  );

  return trx;
};

/**
 * Links {@link trx} under the transaction {@link parentId}, or unlinks it if `null`.
 * {@link trx} is also saved, so passing a previous snapshot restores it (used for undo).
 * Linking a pending transaction confirms it with the parent's budget and category.
 */
export const linkTransaction = async (
  owner: string,
  trx: Transaction,
  parentId: string | null
): Promise<Transaction> => {
  if (parentId) {
    const parents = await wrap(
      supabase
        .from("transactions")
        .select("id, budget, category, parent, sync_status")
        .eq("owner", owner)
        .eq("id", parentId)
    );
    const parent = parents[0];
    if (!parent || parent.id === trx.id || parent.parent || parent.sync_status !== SyncStatus.Confirmed)
      throw new HttpError(400, "Transactions can only be linked under a confirmed, unlinked transaction");

    const children = await wrap(supabase.from("transactions").select("id").eq("owner", owner).eq("parent", trx.id));
    if (children.length > 0) throw new HttpError(400, "Transactions with linked transactions can't be linked");

    if (trx.sync?.status === SyncStatus.Pending) {
      const categories = await wrap(
        supabase.from("categories").select("type").eq("owner", owner).eq("id", parent.category)
      );
      const income = categories[0]?.type === CategoryType.Income;
      trx = produce(trx, (draft) => {
        draft.budget = parent.budget;
        draft.category = parent.category;
        if (!draft.sync!.details.overrides.amount)
          draft.amount = income ? moneyFactor(draft.sync!.details.amount, -1) : draft.sync!.details.amount;
      });
    }
  }

  trx = await putTransaction(owner, trx);
  await wrap(supabase.from("transactions").update({ parent: parentId }).eq("owner", owner).eq("id", trx.id));
  return produce(trx, (draft) => {
    draft.parent = parentId;
  });
};

export const getTransactionsBySyncIds = async (owner: string, syncIds: string[]): Promise<Map<string, Transaction>> => {
  if (syncIds.length === 0) return new Map();
  const { data, error } = await supabase
    .from("transactions")
    .select(TRANSACTION_QUERY)
    .eq("owner", owner)
    .in("sync_id", syncIds);
  if (error) throw new HttpError(error.code, error.message);
  return new Map((data ?? []).map((row) => [row.sync_id!, parseTransaction(row)]));
};

export const deleteTransaction = async (owner: string, tid: string): Promise<void> => {
  /* Unlink the transaction from its parent and children, since synced transactions are only marked as removed */
  await wrap(
    supabase.from("transactions").update({ parent: null }).eq("owner", owner).or(`id.eq.${tid},parent.eq.${tid}`)
  );
  await wrap(
    supabase.rpc("delete_transaction", {
      transaction_id: tid,
      owner_id: owner,
    })
  );
};

/* ================================================================================================================= *
 * Transaction Search                                                                                                *
 * ================================================================================================================= */

/**
 * Converts a transaction object key to its associated database column.
 * @param column The transaction column name
 */
const getTrxDbColumn = (column: TransactionSearchColumn): string => {
  if (column === "lastModified") return "last_modified";
  if (column === "categoryName") return "category_name";
  if (column === "budgetName") return "budget_name";
  if (column === "syncStatus") return "sync_status";
  return column;
};

const resolvePostgrestFilter = (filter: TransactionFilter): string => {
  if (filter.type === "column") {
    return `${getTrxDbColumn(filter.column)}.${filter.filter}.${JSON.stringify(filter.value)}`;
  }

  if (filter.type === "and" || filter.type === "or") {
    return `${filter.type}(${filter.filters.map(resolvePostgrestFilter).join(",")})`;
  }

  // If we add new filter types, the following lines should verify that
  // we checked all possible values for `filter.type` and if not, throw a
  // compile time error for TypeScript
  type assert<T extends true> = never;
  type check = assert<typeof filter.type extends never ? true : false>;
  throw new Error(`No such filter type: ${filter.type}`);
};

/**
 * Converts the transaction cursor into a series of filters that restrict the
 * results to those occuring after the cursor.
 * @param sort   How results should be ordered
 * @param cursor A transaction cursor
 */
const getTrxCursorFilter = (sort: TransactionSort[], cursor: TransactionCursor): TransactionFilter => {
  const filters: TransactionFilter[] = [];

  function filterFor(equal: boolean, order?: TransactionSort): TransactionFilter {
    const column = order?.column || "id";

    /* Need to select correct value when column is amount */
    let value;
    if (column === "amount") value = cursor.amount!.amount;
    else if (column === "syncStatus") value = cursor.sync?.status ?? SyncStatus.Confirmed;
    else value = cursor[column]!;

    return {
      type: "column",
      filter: equal ? "eq" : order ? (order.ascending ? "gt" : "lt") : "gt",
      column: column as any,
      value,
    };
  }

  // Construct comparison (t0, t1, ..., tn) > (c0, c1, ..., cn)
  // with the caveat that individual terms can be either ascending or descending.
  // tn and cn are always sorting the transactions by id in ascending order
  for (let i = 0; i <= sort.length; i++) {
    if (i === 0) {
      filters.push(filterFor(false, sort[i]));
      continue;
    }

    const andFilters: TransactionFilter[] = [];
    for (let j = 0; j < i; j++) {
      andFilters.push(filterFor(true, sort[j]));
    }
    andFilters.push(filterFor(false, sort[i]));
    filters.push({ type: "and", filters: andFilters });
  }

  if (filters.length === 1) return filters[0];
  return { type: "or", filters };
};

const getTrxCursor = (rows: ReadTransactionRow[]): TransactionCursor | undefined => {
  if (rows.length === 0) return undefined;
  const last = rows[rows.length - 1];
  return {
    ...parseTransaction(last),
    budgetName: last.budget_name,
    categoryName: last.category_name,
  };
};

/**
 * Get the query to retrieve paginated transactions from the database
 * @param owner The account owner id
 * @param model The transaction query model
 * @param cursor The cursor for paginated data
 * @param count If true, performs a headless count query
 * @returns The Supabase query
 */
const getTrxQuery = (
  owner: string,
  model: TransactionQuery,
  cursor: TransactionCursor | undefined,
  count?: boolean
) => {
  const query = supabase
    .from("transactions")
    .select(TRANSACTION_QUERY, count ? { count: "exact", head: true } : undefined)
    .eq("owner", owner)
    .neq("sync_status", SyncStatus.Removed);

  /* Sort query. If sorting unspecified, apply default sorting */
  let sort = model.sort;
  if (!sort || sort.length === 0)
    sort = [
      { column: "syncStatus", ascending: false },
      { column: "starred", ascending: false },
      { column: "date", ascending: false },
    ];

  for (const column of sort) {
    query.order(getTrxDbColumn(column.column), { ascending: column.ascending });
  }

  query.order("id");

  /* Apply filters to query, including those for the cursor */
  let filter = model.filter;
  if (cursor) {
    const cursorFilter = getTrxCursorFilter(sort, cursor);
    if (filter) filter = { type: "and", filters: [filter, cursorFilter] };
    else filter = cursorFilter;
  }

  if (filter) query.or(resolvePostgrestFilter(filter));

  /*
   * Perform text search on search query.
   *
   * We'll use a simple text search that splits the query into tokens and requires
   * that each matching row contain all of the tokens.
   * Punctuation is removed both here and in the `transactions.search` Postgres column.
   */
  if (model.search) {
    const keywords = model.search
      .replace(/[\\%_]/g, "\\$&") // Escape %_\ for Postgres ILIKE
      .split(" ")
      .filter((s) => s !== "");
    query.ilikeAllOf(
      "search",
      keywords.map((k) => `%${k}%`)
    );
  }

  return query;
};

const getTrxCountAsync = async (owner: string, model: TransactionQuery, cursor: TransactionCursor | undefined) => {
  /** Don't return count after first page */
  if (cursor !== undefined) return undefined;
  const query = getTrxQuery(owner, model, cursor, true);

  const { count, error } = await query;
  if (error) {
    console.log(error);
    throw new HttpError(error.code, error.message);
  }

  return count;
};

const getTrxRowsAsync = async (
  owner: string,
  model: TransactionQuery,
  cursor: TransactionCursor | undefined,
  limit: number
): Promise<[Transaction[], TransactionCursor | undefined]> => {
  /* Idea: query (limit + 1) number of rows. If we actually get that many rows,
   * then there is still another page to query (we only send back limit rows to the client).
   */
  const query = getTrxQuery(owner, model, cursor);
  query.limit(limit + 1);
  const rows = await wrap(query); // Rows we received from server
  const clientRows = rows.slice(0, limit); // Rows we'll send back to client

  /* Include children of matched parents and parents of matched children, even if they don't match the query themselves */
  const ids = new Set(clientRows.map((row) => row.id));
  const parentIds = clientRows.filter((row) => row.children.length > 0).map((row) => row.id);
  const childParentIds = clientRows.flatMap((row) => (row.parent && !ids.has(row.parent) ? [row.parent] : []));
  const filters = [
    parentIds.length && `parent.in.(${parentIds.join(",")})`,
    childParentIds.length && `id.in.(${childParentIds.join(",")})`,
  ].filter(Boolean);
  const linked = filters.length
    ? await wrap(supabase.from("transactions").select(TRANSACTION_QUERY).eq("owner", owner).or(filters.join(",")))
    : [];

  return [
    [...clientRows, ...linked.filter((row) => !ids.has(row.id))].map(parseTransaction),
    rows.length <= limit ? undefined : getTrxCursor(clientRows),
  ];
};

export const searchTransactions = async (
  owner: string,
  model: TransactionQuery,
  cursor: TransactionCursor | undefined,
  limit: number
): Promise<TransactionPage> => {
  const [count, [transactions, nextCursor]] = await Promise.all([
    getTrxCountAsync(owner, model, cursor),
    getTrxRowsAsync(owner, model, cursor, limit),
  ]);

  return {
    transactions,
    cursor: nextCursor,
    meta: { count: count ?? undefined },
  };
};
