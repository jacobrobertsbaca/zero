import { getPlaidConnections, listBudgets, searchTransactions } from "src/server/actions";

/*
 * Reads for the client. Next.js runs server actions one at a time, so reading through them makes each request wait for
 * the one before it (on load: budgets, then transactions, then accounts). Requests to this route run in parallel.
 * Writes stay server actions.
 */
const READS = { listBudgets, searchTransactions, getPlaidConnections };

export type Reads = typeof READS;

export async function POST(request: Request) {
  const { name, args } = await request.json();
  if (!Object.hasOwn(READS, name)) return new Response("Not found", { status: 404 });
  const read = READS[name as keyof Reads] as (...args: unknown[]) => Promise<unknown>;
  /* JSON has no undefined, so arguments left out (e.g. the first page's cursor) arrive as null */
  return Response.json(await read(...(args as unknown[]).map((arg) => arg ?? undefined)));
}
