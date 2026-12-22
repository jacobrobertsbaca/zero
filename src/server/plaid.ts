import { cacheLife, cacheTag, revalidateTag } from "next/cache";
import {
  Configuration,
  CountryCode,
  PlaidApi,
  PlaidEnvironments,
  Products,
  RemovedTransaction,
  type AccountBase,
  type Transaction as PlaidTransaction,
} from "plaid";
import {
  wrap,
  getTransactionsBySyncIds,
  searchTransactions,
  putTransaction,
  deleteTransaction,
} from "src/server/common";
import { HttpError } from "src/server/errors";
import { getSubscription } from "src/server/billing";
import { tags } from "src/server/tags";
import { CategoryType } from "src/types/category/types";
import { defaultCurrency, moneyFactor, moneyZero } from "src/types/money/methods";
import { ExchangePlaidPublicTokenSchema } from "src/types/plaid/schema";
import {
  defaultTimeZone,
  type PlaidAccount,
  type PlaidConnection,
  type PlaidConnections,
  type PlaidItemStatus,
  type PlaidSyncItem,
} from "src/types/plaid/types";
import { SyncStatus, type SyncDetails, type Transaction } from "src/types/transaction/types";
import { asDate, asDateString } from "src/types/utils/methods";
import { getAppOrigin } from "src/utils/server";
import { supabase } from "src/utils/supabase/server";
import { z } from "zod";

export const MAX_PLAID_ITEMS = 4;

export const isPlaidConfigured = () => Boolean(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET);

const plaidEnvironment = () => {
  switch (process.env.PLAID_ENV) {
    case "production":
      return PlaidEnvironments.production;
    case "development":
      return PlaidEnvironments.development;
    default:
      return PlaidEnvironments.sandbox;
  }
};

let _plaid: PlaidApi | undefined;
export const plaid = () => {
  if (!isPlaidConfigured()) throw new Error("Plaid is not configured.");
  return (_plaid ??= new PlaidApi(
    new Configuration({
      basePath: plaidEnvironment(),
      baseOptions: {
        headers: {
          "PLAID-CLIENT-ID": process.env.PLAID_CLIENT_ID!,
          "PLAID-SECRET": process.env.PLAID_SECRET!,
        },
      },
    })
  ));
};

const requirePlus = async (owner: string) => {
  const subscription = await getSubscription(owner);
  if (!subscription.active) throw new HttpError("forbidden", "Plus subscription required to connect accounts.");
};

const fetchInstitution = async (institutionId: string) => {
  const response = await plaid().institutionsGetById({
    institution_id: institutionId,
    country_codes: [CountryCode.Us],
    options: { include_optional_metadata: true },
  });
  return response.data.institution;
};

const CONNECTION_SELECT =
  "id, item_id, institution_id, institution_name, institution_logo, created_at, updated_at, access_token, status" as const;

const mapConnection = (
  item: {
    id: string;
    item_id: string;
    institution_id: string;
    institution_name: string;
    institution_logo: string | null;
    created_at: string;
    updated_at: string;
    status: string;
  },
  accounts: PlaidAccount[]
): PlaidConnection => ({
  id: item.id,
  itemId: item.item_id,
  institutionId: item.institution_id,
  institutionName: item.institution_name,
  institutionLogo: item.institution_logo,
  createdAt: item.created_at,
  /* Every write to an active item's updated_at comes with a transaction sync */
  syncedAt: item.updated_at,
  status: item.status as PlaidItemStatus,
  accounts,
});

type PlaidAccountRow = {
  id: string;
  owner: string;
  item_id: string;
  account_id: string;
  persistent_account_id: string | null;
  name: string;
  official_name: string | null;
  type: string;
  subtype: string | null;
  mask: string | null;
  status: string;
};

const findExistingAccount = (
  upstream: AccountBase,
  institutionId: string,
  existing: PlaidAccountRow[],
  institutionByItemId: Map<string, string>
): PlaidAccountRow | undefined => {
  const byAccountId = existing.find((row) => row.account_id === upstream.account_id);
  if (byAccountId) return byAccountId;

  if (upstream.persistent_account_id) {
    const byPersistent = existing.find(
      (row) => row.persistent_account_id && row.persistent_account_id === upstream.persistent_account_id
    );
    if (byPersistent) return byPersistent;
  }

  const subtype = upstream.subtype ?? null;
  const mask = upstream.mask ?? null;
  return existing.find((row) => {
    const rowInstitutionId = institutionByItemId.get(row.item_id);
    return rowInstitutionId === institutionId && row.subtype === subtype && row.mask === mask;
  });
};

const mapAccount = (row: {
  id: string;
  account_id: string;
  name: string;
  official_name: string | null;
  type: string;
  subtype: string | null;
  mask: string | null;
  status: string;
}): PlaidAccount => ({
  id: row.id,
  accountId: row.account_id,
  name: row.name,
  officialName: row.official_name,
  type: row.type,
  subtype: row.subtype,
  mask: row.mask,
  status: row.status,
});

const syncPlaidAccountsForItem = async (
  owner: string,
  item: { id: string; access_token: string; institution_id: string }
): Promise<PlaidAccount[]> => {
  const accountsResponse = await plaid().accountsGet({ access_token: item.access_token });
  const upstreamAccounts = accountsResponse.data.accounts;
  const now = new Date().toISOString();

  const { data: existingRows, error: fetchError } = await supabase
    .from("plaid_accounts")
    .select("id, owner, item_id, account_id, persistent_account_id, name, official_name, type, subtype, mask, status")
    .eq("owner", owner);
  if (fetchError) throw new HttpError(fetchError.code, fetchError.message);

  const { data: itemRows, error: itemsError } = await supabase
    .from("plaid_items")
    .select("id, institution_id")
    .eq("owner", owner);
  if (itemsError) throw new HttpError(itemsError.code, itemsError.message);

  const institutionByItemId = new Map((itemRows ?? []).map((row) => [row.id, row.institution_id]));
  const existing = existingRows ?? [];
  const matchedIds = new Set<string>();

  for (const upstream of upstreamAccounts) {
    const match = findExistingAccount(upstream, item.institution_id, existing, institutionByItemId);
    const row = {
      owner,
      item_id: item.id,
      account_id: upstream.account_id,
      persistent_account_id: upstream.persistent_account_id ?? null,
      name: upstream.name,
      official_name: upstream.official_name ?? null,
      type: upstream.type,
      subtype: upstream.subtype ?? null,
      mask: upstream.mask ?? null,
      status: "active",
      updated_at: now,
    };

    if (match) {
      matchedIds.add(match.id);
      const { error } = await supabase.from("plaid_accounts").update(row).eq("id", match.id);
      if (error) throw new HttpError(error.code, error.message);
    } else {
      const { data: inserted, error } = await supabase.from("plaid_accounts").insert(row).select("id").single();
      if (error) throw new HttpError(error.code, error.message);
      matchedIds.add(inserted.id);
    }
  }

  for (const row of existing.filter((account) => account.item_id === item.id)) {
    if (matchedIds.has(row.id)) continue;
    const { error } = await supabase
      .from("plaid_accounts")
      .update({ status: "disabled", updated_at: now })
      .eq("id", row.id);
    if (error) throw new HttpError(error.code, error.message);
  }

  const { data: accounts, error: accountsError } = await supabase
    .from("plaid_accounts")
    .select("id, account_id, name, official_name, type, subtype, mask, status")
    .eq("item_id", item.id)
    .eq("status", "active")
    .order("name", { ascending: true });
  if (accountsError) throw new HttpError(accountsError.code, accountsError.message);

  return (accounts ?? []).map(mapAccount);
};

const activeConnectionCount = async (owner: string): Promise<number> => {
  const { count, error } = await supabase
    .from("plaid_items")
    .select("id", { count: "exact", head: true })
    .eq("owner", owner)
    .neq("status", "inactive");
  if (error) throw new HttpError(error.code, error.message);
  return count ?? 0;
};

/** Soft-revoke a live Plaid Item. Keeps the row, accounts, and synced history for reconnect. */
const revokeItem = async (owner: string, item: { id: string; access_token: string | null }): Promise<void> => {
  if (item.access_token && isPlaidConfigured()) {
    try {
      await plaid().itemRemove({ access_token: item.access_token });
    } catch (err) {
      console.error("Plaid itemRemove failed during revoke:", err);
    }
  }

  const { error } = await supabase
    .from("plaid_items")
    .update({ access_token: null, status: "inactive", updated_at: new Date().toISOString() })
    .eq("id", item.id)
    .eq("owner", owner);
  if (error) throw new HttpError(error.code, error.message);
};

/** Soft-revoke all live Plaid Items for an owner (e.g. subscription ended). Keeps rows for reconnect dedupe. */
export const revokeAllItems = async (owner: string): Promise<void> => {
  if (!isPlaidConfigured()) return;

  const { data: items, error } = await supabase
    .from("plaid_items")
    .select("id, access_token")
    .eq("owner", owner)
    .neq("status", "inactive");
  if (error) throw new HttpError(error.code, error.message);
  if (!items?.length) return;

  for (const item of items) await revokeItem(owner, item);

  revalidateTag(tags.plaid(owner), { expire: 0 });
};

/** Pause syncing for one institution without removing it. */
export const disablePlaidItem = async (owner: string, connectionId: string): Promise<void> => {
  const id = z.string().uuid().parse(connectionId);

  const { data: item, error } = await supabase
    .from("plaid_items")
    .select("id, access_token, status")
    .eq("owner", owner)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new HttpError(error.code, error.message);
  if (!item) throw new HttpError("not_found", "Connection not found.");
  if (item.status === "inactive") return;

  await revokeItem(owner, item);
  revalidateTag(tags.plaid(owner), { expire: 0 });
};

export const getPlaidConnections = async (owner: string): Promise<PlaidConnections> => {
  "use cache";
  cacheTag(tags.plaid(owner));
  cacheLife("max");

  const { data: items, error: itemsError } = await supabase
    .from("plaid_items")
    .select(CONNECTION_SELECT)
    .eq("owner", owner)
    .order("created_at", { ascending: true });
  if (itemsError) throw new HttpError(itemsError.code, itemsError.message);

  if (!items?.length) return { connections: [], limit: MAX_PLAID_ITEMS };

  const itemIds = items.map((item) => item.id);
  const { data: accounts, error: accountsError } = await supabase
    .from("plaid_accounts")
    .select("id, item_id, account_id, name, official_name, type, subtype, mask, status")
    .eq("owner", owner)
    .eq("status", "active")
    .in("item_id", itemIds)
    .order("name", { ascending: true });
  if (accountsError) throw new HttpError(accountsError.code, accountsError.message);

  const accountsByItem = new Map<string, PlaidAccount[]>();
  for (const account of accounts ?? []) {
    const mapped = mapAccount(account);
    const list = accountsByItem.get(account.item_id) ?? [];
    list.push(mapped);
    accountsByItem.set(account.item_id, list);
  }

  const connections: PlaidConnection[] = items.map((item) => mapConnection(item, accountsByItem.get(item.id) ?? []));

  return { connections, limit: MAX_PLAID_ITEMS };
};

export const createLinkToken = async (owner: string): Promise<string> => {
  await requirePlus(owner);

  const activeCount = await activeConnectionCount(owner);
  if (activeCount >= MAX_PLAID_ITEMS) {
    throw new HttpError("limit_reached", `You can connect up to ${MAX_PLAID_ITEMS} institutions.`);
  }

  const origin = await getAppOrigin();
  const response = await plaid().linkTokenCreate({
    user: { client_user_id: owner },
    client_name: "zero",
    products: [Products.Transactions],
    country_codes: [CountryCode.Us],
    language: "en",
    redirect_uri: process.env.NODE_ENV === "production" ? `${origin}/settings` : undefined,
    webhook: process.env.NODE_ENV === "production" ? `${origin}/api/plaid/webhook` : undefined,
  });

  return response.data.link_token;
};

export const createUpdateLinkToken = async (owner: string, connectionId: string): Promise<string> => {
  await requirePlus(owner);

  const id = z.string().uuid().parse(connectionId);
  const { data: item, error } = await supabase
    .from("plaid_items")
    .select("id, access_token, status")
    .eq("owner", owner)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new HttpError(error.code, error.message);
  if (!item) throw new HttpError("not_found", "Connection not found.");
  if (!item.access_token || item.status === "inactive") {
    throw new HttpError("revoked", "This connection is inactive. Reconnect it instead.");
  }

  const origin = await getAppOrigin();
  const response = await plaid().linkTokenCreate({
    user: { client_user_id: owner },
    client_name: "zero",
    country_codes: [CountryCode.Us],
    language: "en",
    access_token: item.access_token,
    update: { account_selection_enabled: true },
    redirect_uri: process.env.NODE_ENV === "production" ? `${origin}/settings` : undefined,
  });

  return response.data.link_token;
};

export const exchangePublicToken = async (
  owner: string,
  input: z.infer<typeof ExchangePlaidPublicTokenSchema>
): Promise<PlaidConnection> => {
  await requirePlus(owner);

  const parsed = ExchangePlaidPublicTokenSchema.parse(input);

  const exchange = await plaid().itemPublicTokenExchange({ public_token: parsed.publicToken });
  const { access_token: accessToken, item_id: itemId } = exchange.data;

  const { data: existing } = await supabase.from("plaid_items").select("id").eq("item_id", itemId).maybeSingle();
  if (existing) throw new HttpError("conflict", "This institution is already connected.");

  const itemResponse = await plaid().itemGet({ access_token: accessToken });

  const institutionId = itemResponse.data.item.institution_id;
  if (!institutionId) throw new HttpError("invalid_item", "Institution could not be determined.");

  const institution = await fetchInstitution(institutionId);
  const now = new Date().toISOString();

  if (parsed.connectionId) {
    const connectionId = parsed.connectionId;
    const { data: revoked, error: revokedError } = await supabase
      .from("plaid_items")
      .select("id, institution_id, status")
      .eq("owner", owner)
      .eq("id", connectionId)
      .maybeSingle();
    if (revokedError) throw new HttpError(revokedError.code, revokedError.message);
    if (!revoked) throw new HttpError("not_found", "Connection not found.");
    if (revoked.status !== "inactive") throw new HttpError("conflict", "That connection is still active.");
    if (revoked.institution_id !== institutionId) {
      throw new HttpError("invalid_item", "Institution does not match the selected connection.");
    }

    const { data: item, error: itemError } = await supabase
      .from("plaid_items")
      .update({
        item_id: itemId,
        access_token: accessToken,
        institution_id: institutionId,
        institution_name: institution.name,
        institution_logo: institution.logo ?? null,
        transactions_cursor: null,
        status: "active",
        updated_at: now,
      })
      .eq("id", connectionId)
      .eq("owner", owner)
      .select(CONNECTION_SELECT)
      .single();
    if (itemError) throw new HttpError(itemError.code, itemError.message);

    const accounts = await syncPlaidAccountsForItem(owner, {
      id: item.id,
      access_token: accessToken,
      institution_id: item.institution_id,
    });
    if (!accounts.length) throw new HttpError("no_accounts", "No accounts were found for this institution.");

    await syncTransactions(itemId);
    revalidateTag(tags.plaid(owner), { expire: 0 });
    return mapConnection(item, accounts);
  }

  const activeCount = await activeConnectionCount(owner);
  if (activeCount >= MAX_PLAID_ITEMS) {
    throw new HttpError("limit_reached", `You can connect up to ${MAX_PLAID_ITEMS} institutions.`);
  }

  const { data: item, error: itemError } = await supabase
    .from("plaid_items")
    .insert({
      owner,
      item_id: itemId,
      access_token: accessToken,
      institution_id: institutionId,
      institution_name: institution.name,
      institution_logo: institution.logo ?? null,
      status: "active",
      updated_at: now,
    })
    .select(CONNECTION_SELECT)
    .single();
  if (itemError) throw new HttpError(itemError.code, itemError.message);

  const accounts = await syncPlaidAccountsForItem(owner, item);
  if (!accounts.length) throw new HttpError("no_accounts", "No accounts were found for this institution.");

  await syncTransactions(itemId);
  revalidateTag(tags.plaid(owner), { expire: 0 });

  return mapConnection(item, accounts);
};

export const syncPlaidItemAccounts = async (owner: string, connectionId: string): Promise<PlaidConnection> => {
  await requirePlus(owner);

  const id = z.string().uuid().parse(connectionId);
  const { data: item, error } = await supabase
    .from("plaid_items")
    .select(CONNECTION_SELECT)
    .eq("owner", owner)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new HttpError(error.code, error.message);
  if (!item) throw new HttpError("not_found", "Connection not found.");
  if (!item.access_token || item.status === "inactive") {
    throw new HttpError("revoked", "This connection is inactive. Reconnect it instead.");
  }

  const accounts = await syncPlaidAccountsForItem(owner, {
    id: item.id,
    access_token: item.access_token,
    institution_id: item.institution_id,
  });

  await syncTransactions(item.item_id);

  const { data: updated, error: updateError } = await supabase
    .from("plaid_items")
    .update({ status: "active", updated_at: new Date().toISOString() })
    .eq("id", item.id)
    .eq("owner", owner)
    .select(CONNECTION_SELECT)
    .single();
  if (updateError) throw new HttpError(updateError.code, updateError.message);

  revalidateTag(tags.plaid(owner), { expire: 0 });
  return mapConnection(updated, accounts);
};

export const removePlaidItem = async (owner: string, connectionId: string): Promise<void> => {
  const id = z.string().uuid().parse(connectionId);

  const { data: item, error } = await supabase
    .from("plaid_items")
    .select("id, access_token")
    .eq("owner", owner)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new HttpError(error.code, error.message);
  if (!item) throw new HttpError("not_found", "Connection not found.");

  if (item.access_token) {
    try {
      await plaid().itemRemove({ access_token: item.access_token });
    } catch (err) {
      console.error("Plaid itemRemove failed:", err);
    }
  }

  await wrap(supabase.from("plaid_items").delete().eq("id", id).eq("owner", owner));
  revalidateTag(tags.plaid(owner), { expire: 0 });
};

/* ================================================================================================================= *
 * Transaction sync                                                                                                  *
 * ================================================================================================================= */

/** Builds sync_details from a Plaid transaction, or null if it should not be synced (e.g. non-USD). */
const buildSyncDetails = (
  txn: PlaidTransaction,
  item: PlaidSyncItem,
  overrides: SyncDetails["overrides"] = {}
): SyncDetails | null => {
  if (txn.iso_currency_code !== "USD") return null;

  const accountId = item.accounts.find((account) => account.accountId === txn.account_id)?.id;
  if (!accountId) return null;

  const originalName = txn.original_description || txn.name;
  const isVenmo = /venmo/i.test(item.institutionName);

  const merchant =
    !isVenmo && txn.merchant_name
      ? { name: txn.merchant_name, ...(txn.logo_url ? { logo_url: txn.logo_url } : {}) }
      : undefined;

  const name = (isVenmo ? originalName : merchant?.name || originalName).slice(0, 120);

  const location = {
    ...(txn.location.lat != null && txn.location.lon != null
      ? { coords: { lat: txn.location.lat, lng: txn.location.lon } }
      : {}),
    ...(txn.location.address ? { address: txn.location.address } : {}),
    ...(txn.location.city ? { city: txn.location.city } : {}),
    ...(txn.location.region ? { region: txn.location.region } : {}),
    ...(txn.location.country ? { country: txn.location.country } : {}),
    ...(txn.location.postal_code ? { postal_code: txn.location.postal_code } : {}),
  };

  const datetime = txn.authorized_datetime ?? txn.datetime ?? undefined;

  return {
    name,
    original_name: originalName,
    account_id: accountId,
    status: txn.pending ? "pending" : "posted",
    amount: {
      amount: Math.round(txn.amount * 100),
      currency: defaultCurrency,
    },
    ...(datetime ? { datetime } : {}),
    ...(merchant ? { merchant } : {}),
    location,
    payment_channel: (() => {
      switch (txn.payment_channel) {
        case "online":
          return "online";
        case "in store":
          return "physical";
        default:
          return "other";
      }
    })(),
    overrides,
  };
};

const fetchPlaidUpdates = async (accessToken: string, cursor?: string | null) => {
  const added: PlaidTransaction[] = [];
  const modified: PlaidTransaction[] = [];
  const removed: RemovedTransaction[] = [];

  let nextCursor = cursor ?? "now";
  let hasMore = true;

  while (hasMore) {
    const response = await plaid().transactionsSync({
      access_token: accessToken,
      cursor: nextCursor,
      options: { include_original_description: true },
    });

    added.push(...response.data.added);
    modified.push(...response.data.modified);
    removed.push(...response.data.removed);
    nextCursor = response.data.next_cursor;
    hasMore = response.data.has_more;
  }

  const upserts = new Map<string, PlaidTransaction>();
  const pendingIds = new Set<string>();

  for (const txn of added) {
    if (txn.iso_currency_code !== "USD") continue;
    upserts.set(txn.pending_transaction_id ?? txn.transaction_id, txn);
    if (txn.pending_transaction_id) pendingIds.add(txn.pending_transaction_id);
  }

  for (const txn of modified) {
    if (txn.iso_currency_code !== "USD") continue;
    upserts.set(txn.pending_transaction_id ?? txn.transaction_id, txn);
  }

  /**
   * The first sync only should include recent transactions.
   * Sometimes Plaid will return a large number of transactions on the first sync
   * if we don't do this.
   */
  const today = asDateString(new Date(), -1);
  return {
    upserted: [...upserts.values()].filter(
      (txn) => cursor || (txn.authorized_date || txn.date).replaceAll("-", "") >= today
    ),
    removed: removed.filter((txn) => !pendingIds.has(txn.transaction_id)),
    cursor: nextCursor,
  };
};

const getPlaidSyncItem = async (itemId: string): Promise<PlaidSyncItem | null> => {
  const { data, error } = await supabase
    .from("plaid_items")
    .select("id, owner, access_token, institution_name, transactions_cursor, plaid_accounts ( id, account_id )")
    .eq("item_id", itemId)
    .neq("status", "inactive")
    .not("access_token", "is", null)
    .maybeSingle();
  if (error) throw new HttpError(error.code, error.message);
  if (!data?.access_token) return null;

  const { data: owner } = await supabase.auth.admin.getUserById(data.owner);

  return {
    id: data.id,
    owner: data.owner,
    accessToken: data.access_token,
    institutionName: data.institution_name,
    transactionsCursor: data.transactions_cursor,
    accounts: data.plaid_accounts.map((account) => ({ id: account.id, accountId: account.account_id })),
    timeZone: owner.user?.user_metadata?.timezone ?? defaultTimeZone,
  };
};

/**
 * The date {@link txn} happened in {@link timeZone}. Plaid's dates aren't timezone aware, so when Plaid gives a time
 * we compute the date from it instead.
 */
const plaidDate = (txn: PlaidTransaction, timeZone: string): string => {
  const datetime = txn.authorized_datetime ?? txn.datetime;
  if (datetime) {
    try {
      return new Date(datetime).toLocaleDateString("en-CA", { timeZone }).replaceAll("-", "");
    } catch {} // Invalid timezone
  }
  return (txn.authorized_date || txn.date).replaceAll("-", "");
};

/** Manually entered transactions match Plaid transactions dated within this many days of each other, inclusive. */
const MANUAL_MATCH_DAYS = 3;

/**
 * Syncs Plaid transactions into transactions the user already entered manually, rather than creating new ones.
 * A Plaid transaction that isn't already confirmed matches the closest-dated categorized manual transaction with the
 * amount sync would give it (negated for income categories) within {@link MANUAL_MATCH_DAYS} days of it. Each
 * manual transaction matches at most once. Matches are added to {@link universe}, replacing any unconfirmed or deleted
 * transaction synced from the same Plaid transaction, which is deleted.
 */
const matchManualTransactions = async (
  item: PlaidSyncItem,
  upserted: PlaidTransaction[],
  universe: Map<string, Transaction>
): Promise<void> => {
  const txns = upserted.flatMap((txn) => {
    const existing = universe.get(txn.transaction_id) ?? universe.get(txn.pending_transaction_id ?? "");
    const known = item.accounts.some((account) => account.accountId === txn.account_id);
    return !known || existing?.sync?.status === SyncStatus.Confirmed ? [] : [{ txn, existing }];
  });
  if (txns.length === 0) return;

  const dateOf = (txn: PlaidTransaction) => plaidDate(txn, item.timeZone);
  const dates = txns.map(({ txn }) => dateOf(txn)).sort();
  const { transactions } = await searchTransactions(
    item.owner,
    {
      filter: {
        type: "and",
        filters: [
          { type: "column", column: "date", filter: "gte", value: asDateString(dates[0], -MANUAL_MATCH_DAYS) },
          { type: "column", column: "date", filter: "lte", value: asDateString(dates.at(-1)!, MANUAL_MATCH_DAYS) },
        ],
      },
    },
    undefined,
    1000
  );
  const manual = transactions.filter((trx) => !trx.sync && trx.budget && trx.category);
  if (manual.length === 0) return;

  const categories = await wrap(
    supabase
      .from("categories")
      .select("id, type")
      .eq("owner", item.owner)
      .in("id", [...new Set(manual.map((trx) => trx.category!))])
  );
  const income = new Set(categories.filter((c) => c.type === CategoryType.Income).map((c) => c.id));

  for (const { txn, existing } of txns) {
    const date = dateOf(txn);
    const distance = (trx: Transaction) => Math.abs(asDate(trx.date).getTime() - asDate(date).getTime());
    const [match] = manual
      .filter(
        (trx) =>
          trx.amount.amount === Math.round(txn.amount * 100) * (income.has(trx.category!) ? -1 : 1) &&
          trx.date >= asDateString(date, -MANUAL_MATCH_DAYS) &&
          trx.date <= asDateString(date, MANUAL_MATCH_DAYS)
      )
      .sort((a, b) => distance(a) - distance(b));
    if (!match) continue;
    if (existing) await wrap(supabase.from("transactions").delete().eq("owner", item.owner).eq("id", existing.id));
    manual.splice(manual.indexOf(match), 1);
    universe.set(txn.transaction_id, match);
  }
};

/**
 * Syncs Plaid transactions for all active accounts associated with the Plaid item ID {@link itemId}.
 */
export const syncTransactions = async (itemId: string): Promise<void> => {
  if (!isPlaidConfigured()) return;

  const item = await getPlaidSyncItem(itemId);
  if (!item) return;

  const subscription = await getSubscription(item.owner);
  if (!subscription.active) return;

  const { upserted, removed, cursor } = await fetchPlaidUpdates(item.accessToken, item.transactionsCursor);
  const universe = await getTransactionsBySyncIds(
    item.owner,
    removed
      .map((txn) => txn.transaction_id)
      .concat(upserted.flatMap((txn) => [txn.transaction_id, txn.pending_transaction_id ?? txn.transaction_id]))
  );

  await matchManualTransactions(item, upserted, universe);

  const categoryIds = [...new Set([...universe.values()].map((t) => t.category).filter(Boolean) as string[])];
  const categoryTypes = new Map<string, CategoryType>();
  if (categoryIds.length > 0) {
    const rows = await wrap(
      supabase.from("categories").select("id, type").eq("owner", item.owner).in("id", categoryIds)
    );
    for (const row of rows) categoryTypes.set(row.id, row.type as CategoryType);
  }

  await Promise.all([
    ...upserted.flatMap((txn) => {
      const existing = universe.get(txn.transaction_id) ?? universe.get(txn.pending_transaction_id ?? "");
      if (existing?.sync?.status === SyncStatus.Removed) return [];
      const overrides = existing?.sync?.details.overrides ?? {};
      const details = buildSyncDetails(txn, item, overrides);
      if (!details) return [];

      const amount = (() => {
        if (existing?.sync?.details.overrides.amount) return existing.amount;
        const type = existing?.category ? categoryTypes.get(existing.category) : undefined;
        if (!type) return details.amount;
        if (type === CategoryType.Income) return moneyFactor(details.amount, -1);
        return details.amount;
      })();

      return putTransaction(item.owner, {
        id: existing?.id ?? crypto.randomUUID(),
        budget: existing?.budget ?? null,
        category: existing?.category ?? null,
        date: existing?.date ?? plaidDate(txn, item.timeZone),
        amount,
        name: existing?.name ?? details.name,
        lastModified: existing?.lastModified ?? "",
        starred: existing?.starred ?? false,
        note: existing?.note ?? "",
        parent: existing?.parent ?? null,
        sync: {
          id: txn.transaction_id,
          status: existing?.sync?.status ?? SyncStatus.Pending,
          details,
        },
      }).then(() => {
        if (existing?.budget) revalidateTag(tags.budget(existing.budget), { expire: 0 });
      });
    }),
    ...removed.flatMap((txn) => {
      const existing = universe.get(txn.transaction_id);
      if (!existing || existing.sync?.status === SyncStatus.Removed) return [];

      if (existing.sync?.status === SyncStatus.Pending) return deleteTransaction(item.owner, existing.id);
      if (!existing.sync) return;

      return putTransaction(item.owner, {
        ...existing,
        amount: existing.sync.details.overrides.amount ? existing.amount : moneyZero(),
        sync: {
          ...existing.sync,
          details: {
            ...existing.sync.details,
            amount: moneyZero(),
            status: "removed",
          },
        },
      }).then(() => {
        if (existing.budget) revalidateTag(tags.budget(existing.budget), { expire: 0 });
      });
    }),
  ]);

  const { error } = await supabase
    .from("plaid_items")
    .update({ transactions_cursor: cursor, updated_at: new Date().toISOString() })
    .eq("id", item.id)
    .eq("owner", item.owner);
  if (error) throw new HttpError(error.code, error.message);
};
