import "server-only";

/**
 * A read-only client for Pluggy, the Open Finance aggregator.
 *
 * Julius does not hold a bank connection of its own: the person connects their
 * banks once at meu.pluggy.ai (free for personal use, up to five connections)
 * and gives this deployment three things in the environment:
 *
 *   PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET  the application's credentials
 *   PLUGGY_ITEM_IDS                         the connected items, comma-separated
 *
 * Nothing here writes to the bank or to the database. The MCP tools hand the
 * agent what the bank reports, and the agent books it through the ordinary
 * `record_transactions`, with the person's own categorisation rules — the
 * thing a bank category ("Food and drinks") cannot know.
 */

const BASE_URL = "https://api.pluggy.ai";

export type PluggyConfig = {
  clientId: string;
  clientSecret: string;
  itemIds: string[];
};

export function pluggyConfig(): PluggyConfig | null {
  const clientId = process.env.PLUGGY_CLIENT_ID?.trim();
  const clientSecret = process.env.PLUGGY_CLIENT_SECRET?.trim();
  const itemIds = (process.env.PLUGGY_ITEM_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  if (!clientId || !clientSecret || itemIds.length === 0) return null;
  return { clientId, clientSecret, itemIds };
}

// An API key lives two hours. Reusing it across warm invocations saves a round
// trip per tool call; it is refreshed well before it runs out.
let cachedKey: { value: string; expiresAt: number } | null = null;
const KEY_LIFETIME_MS = 100 * 60 * 1000;

async function apiKey(config: PluggyConfig): Promise<string> {
  if (cachedKey && cachedKey.expiresAt > Date.now()) return cachedKey.value;

  const response = await fetch(`${BASE_URL}/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
    }),
    cache: "no-store",
  });

  if (!response.ok) {
    throw new PluggyError(
      response.status === 401 || response.status === 403
        ? "O Pluggy recusou as credenciais. Confira PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET (o secret aparece uma vez só; se perdeu, gere outro no dashboard)."
        : `O Pluggy não respondeu à autenticação (HTTP ${response.status}).`,
    );
  }

  const { apiKey: value } = (await response.json()) as { apiKey: string };
  cachedKey = { value, expiresAt: Date.now() + KEY_LIFETIME_MS };
  return value;
}

export class PluggyError extends Error {}

async function get<T>(config: PluggyConfig, path: string): Promise<T> {
  const key = await apiKey(config);
  const response = await fetch(`${BASE_URL}${path}`, {
    headers: { "X-API-KEY": key, "Content-Type": "application/json" },
    cache: "no-store",
  });

  if (response.status === 401) {
    // A key revoked early; forget it so the next call authenticates again.
    cachedKey = null;
  }
  if (!response.ok) {
    throw new PluggyError(`O Pluggy respondeu HTTP ${response.status} em ${path.split("?")[0]}.`);
  }
  return (await response.json()) as T;
}

// ---------------------------------------------------------------------------
// The shapes we read. Only the fields Julius uses are declared.
// ---------------------------------------------------------------------------

export type PluggyItem = {
  id: string;
  status: string;
  executionStatus?: string | null;
  lastUpdatedAt?: string | null;
  consentExpiresAt?: string | null;
  error?: { code?: string; message?: string } | null;
  connector?: { name?: string } | null;
};

export type PluggyAccount = {
  id: string;
  itemId: string;
  type: "BANK" | "CREDIT" | string;
  subtype: string;
  name: string;
  marketingName?: string | null;
  number?: string | null;
  balance: number;
  currencyCode: string;
  creditData?: {
    creditLimit?: number | null;
    availableCreditLimit?: number | null;
    balanceCloseDate?: string | null;
    balanceDueDate?: string | null;
    minimumPayment?: number | null;
  } | null;
};

export type PluggyTransaction = {
  id: string;
  accountId: string;
  date: string;
  description: string;
  descriptionRaw?: string | null;
  amount: number;
  currencyCode: string;
  amountInAccountCurrency?: number | null;
  type: "DEBIT" | "CREDIT" | string;
  status?: string | null;
  category?: string | null;
  operationType?: string | null;
  merchant?: { name?: string | null; businessName?: string | null } | null;
  paymentData?: {
    receiver?: { name?: string | null } | null;
    payer?: { name?: string | null } | null;
    paymentMethod?: string | null;
  } | null;
  creditCardMetadata?: {
    installmentNumber?: number | null;
    totalInstallments?: number | null;
    totalAmount?: number | null;
    purchaseDate?: string | null;
    cardNumber?: string | null;
  } | null;
};

export async function getItem(config: PluggyConfig, itemId: string) {
  return get<PluggyItem>(config, `/items/${encodeURIComponent(itemId)}`);
}

export async function listAccounts(config: PluggyConfig, itemId: string) {
  const page = await get<{ results: PluggyAccount[] }>(
    config,
    `/accounts?itemId=${encodeURIComponent(itemId)}`,
  );
  return page.results;
}

/**
 * Every transaction of one account in a date range, following the cursor.
 *
 * Uses /v2/transactions: the page-numbered /transactions is deprecated and
 * goes away after 2026-12-31.
 */
export async function listTransactions(
  config: PluggyConfig,
  accountId: string,
  fromDate: string,
  toDate: string,
): Promise<PluggyTransaction[]> {
  const all: PluggyTransaction[] = [];
  let query: string | null =
    `?accountId=${encodeURIComponent(accountId)}` +
    `&dateFrom=${fromDate}&dateTo=${toDate}`;

  // A guard against a cursor that never ends, not a real limit: 20 pages of
  // 500 is far beyond any personal account.
  for (let page = 0; query && page < 20; page++) {
    const result: { results: PluggyTransaction[]; next: string | null } =
      await get(config, `/v2/transactions${query}`);
    all.push(...result.results);
    query = result.next;
  }
  return all;
}

// ---------------------------------------------------------------------------
// Translating what the bank says into Julius' vocabulary
// ---------------------------------------------------------------------------

export function toCents(amount: number): number {
  return Math.round(Math.abs(amount) * 100);
}

export type BankLine = {
  pluggy_id: string;
  external_ref: string;
  date: string;
  description: string;
  counterparty: string | null;
  amount_cents: number;
  direction: "out" | "in";
  suggested_kind: "expense" | "income";
  is_card: boolean;
  card_bill_payment: boolean;
  status: string | null;
  bank_category: string | null;
  operation: string | null;
  installment: {
    number: number;
    total: number;
    purchase_total_cents: number | null;
    purchase_date: string | null;
  } | null;
};

export function normaliseTransaction(
  tx: PluggyTransaction,
  account: Pick<PluggyAccount, "type">,
): BankLine {
  const isCard = account.type === "CREDIT";

  // `type` is the documented direction for every kind of account: DEBIT is
  // money going out (or a charge on a card), CREDIT is money coming in (or a
  // payment or refund on a card). The sign of `amount` differs between bank
  // and card accounts, so it is never used for direction.
  const direction = tx.type === "CREDIT" ? "in" : "out";

  const meta = tx.creditCardMetadata;
  const installment =
    meta?.totalInstallments && meta.totalInstallments > 1
      ? {
          number: meta.installmentNumber ?? 1,
          total: meta.totalInstallments,
          purchase_total_cents:
            meta.totalAmount != null ? toCents(meta.totalAmount) : null,
          purchase_date: meta.purchaseDate?.slice(0, 10) ?? null,
        }
      : null;

  const counterparty =
    tx.merchant?.name ??
    tx.merchant?.businessName ??
    (direction === "out"
      ? tx.paymentData?.receiver?.name
      : tx.paymentData?.payer?.name) ??
    null;

  // On a card, an inflow is nearly always the bill being paid from the bank
  // account. Booking it would count the same money twice.
  const billPayment =
    isCard &&
    direction === "in" &&
    /pagamento|payment|pgto/i.test(`${tx.description} ${tx.descriptionRaw ?? ""}`);

  return {
    pluggy_id: tx.id,
    external_ref: `pluggy-${tx.id}`,
    date: tx.date.slice(0, 10),
    description: tx.description,
    counterparty,
    amount_cents: toCents(tx.amountInAccountCurrency ?? tx.amount),
    direction,
    suggested_kind: direction === "out" ? "expense" : "income",
    is_card: isCard,
    card_bill_payment: billPayment,
    status: tx.status ?? null,
    bank_category: tx.category ?? null,
    operation: tx.operationType ?? null,
    installment,
  };
}
