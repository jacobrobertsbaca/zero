import type { Immutable } from "immer";

export type PlaidItemStatus = "active" | "inactive" | "login-required";

export type PlaidAccount = Immutable<{
  id: string;
  accountId: string;
  name: string;
  officialName: string | null;
  type: string;
  subtype: string | null;
  mask: string | null;
  status: string;
}>;

export type PlaidConnection = Immutable<{
  id: string;
  itemId: string;
  institutionId: string;
  institutionName: string;
  institutionLogo: string | null;
  accounts: PlaidAccount[];
  createdAt: string;
  syncedAt: string;
  status: PlaidItemStatus;
}>;

export type PlaidSyncAccount = Immutable<{
  id: string;
  accountId: string;
}>;

/** The timezone synced transactions are dated in when the user hasn't chosen one. */
export const defaultTimeZone = "America/Los_Angeles";

export type PlaidSyncItem = Immutable<{
  id: string;
  owner: string;
  accessToken: string;
  institutionName: string;
  transactionsCursor: string | null;
  accounts: PlaidSyncAccount[];
  /** The owner's IANA timezone, used to date transactions. */
  timeZone: string;
}>;

export type PlaidConnections = Immutable<{
  connections: PlaidConnection[];
  limit: number;
}>;
