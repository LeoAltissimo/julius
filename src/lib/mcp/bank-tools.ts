import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { createApiClient, describeApiError } from "@/lib/supabase/api";
import {
  getItem,
  listAccounts,
  listTransactions,
  normaliseTransaction,
  pluggyConfig,
  PluggyError,
  toCents,
  type BankLine,
  type PluggyAccount,
  type PluggyConfig,
} from "@/lib/pluggy";

/**
 * Reading the bank through Open Finance (Pluggy).
 *
 * Two tools, both read-only. The bank feed fills in what used to come from
 * screenshots; the booking still goes through `record_transactions`, so the
 * person's categorisation rules stay with the agent that knows them.
 */

const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const brl = (cents: number) => money.format(cents / 100);

function ok(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function fail(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

async function rpc<T>(
  fn: string,
  args: Record<string, unknown>,
): Promise<{ data: T } | { error: string }> {
  const supabase = createApiClient();
  const { data, error } = await (
    supabase.rpc as unknown as (
      name: string,
      params: Record<string, unknown>,
    ) => Promise<{ data: unknown; error: { message: string } | null }>
  )(fn, args);
  if (error) return { error: describeApiError(error.message) };
  return { data: data as T };
}

/**
 * The bank credentials belong to the deployment, not to a user, while sign-up
 * is open. Only the owner's tokens may read the bank.
 */
async function guard(
  token: string | undefined,
): Promise<{ config: PluggyConfig } | { error: string }> {
  const config = pluggyConfig();
  if (!config) {
    return {
      error:
        "A leitura do banco não está configurada neste servidor. Faltam PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET e PLUGGY_ITEM_IDS nas variáveis de ambiente.",
    };
  }

  const owner = process.env.PLUGGY_OWNER_USER_ID?.trim();
  if (!owner) {
    return {
      error:
        "Falta PLUGGY_OWNER_USER_ID no ambiente: sem ele, qualquer conta criada neste Julius leria o extrato do dono.",
    };
  }

  const who = await rpc<string>("api_whoami", { p_token: token });
  if ("error" in who) return { error: who.error };
  if (who.data !== owner) {
    return { error: "Este token não tem acesso à conexão bancária deste servidor." };
  }
  return { config };
}

function describe(error: unknown) {
  if (error instanceof PluggyError) return error.message;
  return `Falha ao falar com o Pluggy: ${error instanceof Error ? error.message : String(error)}`;
}

function daysAgo(n: number) {
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000); // America/Sao_Paulo
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

function accountLabel(account: PluggyAccount) {
  return account.marketingName || account.name;
}

type ItemReport = {
  item_id: string;
  bank: string | null;
  status: string;
  last_updated_at: string | null;
  consent_expires_at: string | null;
  problem: string | null;
};

function itemReport(item: Awaited<ReturnType<typeof getItem>>): ItemReport {
  let problem: string | null = null;
  if (item.status === "LOGIN_ERROR" || item.executionStatus === "USER_AUTHORIZATION_EXPIRED") {
    problem =
      "A autorização expirou. Conecte de novo no dashboard do Pluggy (Aplicações → Demo → Connect → MeuPluggy) e atualize PLUGGY_ITEM_IDS se o id mudar. Até lá, a leitura volta vazia.";
  } else if (item.status === "OUTDATED") {
    problem = "Os dados estão desatualizados: a última atualização automática falhou. O Meu Pluggy tenta de novo a cada 24 horas.";
  } else if (item.error?.message) {
    problem = item.error.message;
  }

  if (!problem && item.consentExpiresAt) {
    const daysLeft = (Date.parse(item.consentExpiresAt) - Date.now()) / 86_400_000;
    if (daysLeft < 30) {
      problem = `A autorização vence em ${Math.max(0, Math.ceil(daysLeft))} dias. Renove no dashboard do Pluggy antes disso.`;
    }
  }

  return {
    item_id: item.id,
    bank: item.connector?.name ?? null,
    status: item.status,
    last_updated_at: item.lastUpdatedAt ?? null,
    consent_expires_at: item.consentExpiresAt ?? null,
    problem,
  };
}

type JuliusEntry = {
  id: string;
  kind: string;
  description: string;
  occurred_on: string;
  amount_cents: number;
  account: string;
  external_ref: string | null;
};

/**
 * Marks bank lines that already seem to be in Julius.
 *
 * An exact `external_ref` match is certain. Before the bank feed, entries were
 * booked from screenshots under other references, so the same purchase may sit
 * there under another name: an entry of the same amount within two days is
 * flagged as a probable match for the agent to confirm, not silently dropped.
 */
function matchAgainstJulius(lines: BankLine[], entries: JuliusEntry[]) {
  const byRef = new Map(entries.filter((e) => e.external_ref).map((e) => [e.external_ref!, e]));
  const used = new Set<string>();

  return lines.map((line) => {
    const exact = byRef.get(line.external_ref);
    if (exact) {
      used.add(exact.id);
      return { ...line, in_julius: "booked" as const, julius_entry: summary(exact) };
    }

    const lineDay = Date.parse(line.date);
    const probable = entries.find(
      (e) =>
        !used.has(e.id) &&
        e.amount_cents === line.amount_cents &&
        Math.abs(Date.parse(e.occurred_on) - lineDay) <= 2 * 86_400_000,
    );
    if (probable) {
      used.add(probable.id);
      return { ...line, in_julius: "probably_booked" as const, julius_entry: summary(probable) };
    }

    return { ...line, in_julius: "missing" as const, julius_entry: null };
  });
}

function summary(e: JuliusEntry) {
  return {
    id: e.id,
    description: e.description,
    occurred_on: e.occurred_on,
    account: e.account,
    amount: brl(e.amount_cents),
  };
}

export function registerBankTools(server: McpServer) {
  server.registerTool(
    "bank_accounts",
    {
      title: "Live balances from the bank (Open Finance)",
      description:
        "What the bank itself reports right now, through Open Finance (Pluggy): each connected bank account with its balance, and each credit card with the open bill, limit, available limit and closing/due dates. Also says when the data was last refreshed (Meu Pluggy refreshes once a day) and whether the authorisation is about to expire. Use it to answer \"quanto tem na conta\" or \"quanto está a fatura\" without asking for a screenshot. The `pluggy_account_id` values feed fetch_bank_transactions.",
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const gate = await guard(ctx.http?.authInfo?.token);
      if ("error" in gate) return fail(gate.error);

      try {
        const items = await Promise.all(
          gate.config.itemIds.map(async (itemId) => {
            const [item, accounts] = await Promise.all([
              getItem(gate.config, itemId),
              listAccounts(gate.config, itemId),
            ]);
            return {
              ...itemReport(item),
              accounts: accounts.map((a) => {
                const isCard = a.type === "CREDIT";
                return {
                  pluggy_account_id: a.id,
                  name: accountLabel(a),
                  kind: isCard ? "credit_card" : "bank_account",
                  number: a.number ?? null,
                  ...(isCard
                    ? {
                        open_bill: brl(toCents(a.balance)),
                        open_bill_cents: toCents(a.balance),
                        limit: a.creditData?.creditLimit != null ? brl(toCents(a.creditData.creditLimit)) : null,
                        available_limit:
                          a.creditData?.availableCreditLimit != null
                            ? brl(toCents(a.creditData.availableCreditLimit))
                            : null,
                        bill_closes_on: a.creditData?.balanceCloseDate?.slice(0, 10) ?? null,
                        bill_due_on: a.creditData?.balanceDueDate?.slice(0, 10) ?? null,
                      }
                    : {
                        balance: brl(Math.round(a.balance * 100)),
                        balance_cents: Math.round(a.balance * 100),
                      }),
                };
              }),
            };
          }),
        );
        return ok({ connections: items });
      } catch (error) {
        return fail(describe(error));
      }
    },
  );

  server.registerTool(
    "fetch_bank_transactions",
    {
      title: "Transactions straight from the bank (Open Finance)",
      description:
        "Pulls what the bank reports for a date range, through Open Finance (Pluggy), and says for each line whether Julius already has it: `booked` (same external_ref), `probably_booked` (an entry of the same amount within two days, likely booked earlier from a screenshot — confirm before booking again) or `missing`. Nothing is written: to book the missing ones, call record_transactions with the line's `external_ref`, `occurred_on` = `date`, `amount_cents` as given, and the Julius account and category YOU choose by the user's own rules (the bank's `bank_category` is only a hint). Map each bank account to the Julius account or card of the same bank; ask the user the first time if it is not obvious. Skip lines with `card_bill_payment: true` — the bill payment is money moving between the user's own accounts, and the purchases on the bill are already their own lines. For an `installment` line, Julius books the WHOLE purchase once as a series (installments = total, amount = the full price, occurred_on = purchase date); if instalment 1 is not in the range, the series was probably booked already — check before booking. Bank data refreshes once a day, so today's purchases may not be there yet.",
      inputSchema: z.object({
        from_date: isoDate.optional().describe("First day, YYYY-MM-DD. Defaults to 7 days ago."),
        to_date: isoDate.optional().describe("Last day, YYYY-MM-DD. Defaults to today."),
        pluggy_account_id: z
          .string()
          .uuid()
          .optional()
          .describe("Only this account or card, from bank_accounts. Omit for all of them."),
        only_missing: z
          .boolean()
          .default(true)
          .describe("Leave out the lines Julius already has for certain. Probable matches are always shown."),
      }),
    },
    async (args, ctx) => {
      const token = ctx.http?.authInfo?.token;
      const gate = await guard(token);
      if ("error" in gate) return fail(gate.error);

      const fromDate = args.from_date ?? daysAgo(7);
      const toDate = args.to_date ?? daysAgo(0);
      if (fromDate > toDate) return fail("from_date precisa ser antes de to_date.");

      try {
        const accounts = (
          await Promise.all(gate.config.itemIds.map((id) => listAccounts(gate.config, id)))
        )
          .flat()
          .filter((a) => !args.pluggy_account_id || a.id === args.pluggy_account_id);

        if (accounts.length === 0) {
          return fail("Nenhuma conta encontrada. Chame bank_accounts para ver os ids.");
        }

        // Julius' side of the same window, widened by the two days of slack
        // the probable-match rule allows.
        const widen = (date: string, days: number) => {
          const d = new Date(`${date}T12:00:00Z`);
          d.setUTCDate(d.getUTCDate() + days);
          return d.toISOString().slice(0, 10);
        };
        const julius = await rpc<{ entries: JuliusEntry[]; matching: number }>(
          "api_recent_entries",
          {
            p_token: token,
            p_limit: 200,
            p_from_date: widen(fromDate, -2),
            p_to_date: widen(toDate, 2),
          },
        );
        if ("error" in julius) return fail(julius.error);

        const perAccount = await Promise.all(
          accounts.map(async (account) => {
            const raw = await listTransactions(gate.config, account.id, fromDate, toDate);
            const lines = matchAgainstJulius(
              raw.map((tx) => normaliseTransaction(tx, account)),
              julius.data.entries,
            );
            const shown = args.only_missing
              ? lines.filter((l) => l.in_julius !== "booked")
              : lines;
            return {
              pluggy_account_id: account.id,
              name: accountLabel(account),
              kind: account.type === "CREDIT" ? "credit_card" : "bank_account",
              counts: {
                from_bank: lines.length,
                booked: lines.filter((l) => l.in_julius === "booked").length,
                probably_booked: lines.filter((l) => l.in_julius === "probably_booked").length,
                missing: lines.filter((l) => l.in_julius === "missing").length,
              },
              transactions: shown.map((l) => ({ ...l, amount: brl(l.amount_cents) })),
            };
          }),
        );

        return ok({
          from_date: fromDate,
          to_date: toDate,
          // Past 200 entries the probable-match check is looking at a partial
          // picture; say so rather than over-report "missing".
          julius_entries_compared: julius.data.entries.length,
          julius_entries_truncated: julius.data.matching > julius.data.entries.length,
          accounts: perAccount,
        });
      } catch (error) {
        return fail(describe(error));
      }
    },
  );
}
