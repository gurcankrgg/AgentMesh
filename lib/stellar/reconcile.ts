import { Horizon, NotFoundError } from "@stellar/stellar-sdk";

/** The only Horizon capability reconciliation gets: reading a transaction by hash. */
export type TransactionReader = Pick<Horizon.Server, "transactions">;

export type LookupBudget = {
  attempts: number;
  intervalMs: number;
  requestTimeoutMs: number;
};

/**
 * Worst case is attempts × requestTimeoutMs + (attempts − 1) × intervalMs = 61s,
 * which also outlasts the 60s validity window of the signed transaction.
 */
export const DEFAULT_LOOKUP_BUDGET: LookupBudget = {
  attempts: 8,
  intervalMs: 3_000,
  requestTimeoutMs: 5_000,
};

/** A manual refresh performs one read; the user can ask again. */
export const REFRESH_LOOKUP_BUDGET: LookupBudget = {
  attempts: 1,
  intervalMs: 0,
  requestTimeoutMs: 10_000,
};

export type LookupOutcome =
  | { status: "confirmed"; ledger: number; feeCharged: string }
  | { status: "rejected"; reason: string }
  | { status: "unresolved"; reason: string };

/** Horizon proved that the transaction did not take effect. */
export class SettlementRejectedError extends Error {
  constructor(readonly txHash: string, readonly reason: string) {
    super(`Stellar Testnet rejected transaction ${txHash}: ${reason}`);
    this.name = "SettlementRejectedError";
  }
}

/**
 * Looks a transaction up by hash until Horizon returns a ledger result or the
 * budget is spent. A 404 or a failed read is never treated as a rejection: the
 * transaction may still be in flight or not yet ingested.
 */
export async function lookupTransaction(
  server: TransactionReader,
  txHash: string,
  budget: LookupBudget = DEFAULT_LOOKUP_BUDGET
): Promise<LookupOutcome> {
  let reason = "no lookup was attempted";
  for (let attempt = 0; attempt < budget.attempts; attempt += 1) {
    if (attempt > 0) await delay(budget.intervalMs);
    try {
      const record = await withTimeout(
        server.transactions().transaction(txHash).call(),
        budget.requestTimeoutMs
      );
      if (
        record.hash !== txHash ||
        typeof record.successful !== "boolean" ||
        typeof record.ledger_attr !== "number"
      ) {
        reason = "Horizon returned an unusable transaction record";
        continue;
      }
      if (!record.successful) {
        return {
          status: "rejected",
          reason: `included in ledger ${record.ledger_attr} but failed`,
        };
      }
      return {
        status: "confirmed",
        ledger: record.ledger_attr,
        feeCharged: String(record.fee_charged),
      };
    } catch (error) {
      reason =
        error instanceof NotFoundError
          ? "Horizon has no record of the transaction yet"
          : "Horizon could not be read";
    }
  }
  return { status: "unresolved", reason };
}

/**
 * Returns a reason only when a submission error proves rejection. Timeouts,
 * dropped connections, 5xx, 429 and unrecognized bodies all return undefined
 * because the transaction may have reached the network.
 */
export function definitiveRejection(error: unknown): string | undefined {
  const response = (error as { response?: HorizonErrorResponse } | null)?.response;
  if (response?.status !== 400) return undefined;

  const codes = response.data?.extras?.result_codes;
  if (codes?.transaction) {
    return [codes.transaction, ...(codes.operations ?? [])].join(", ");
  }
  if (response.data?.type?.endsWith("/transaction_malformed")) {
    return "transaction_malformed";
  }
  return undefined;
}

type HorizonErrorResponse = {
  status?: number;
  data?: {
    type?: string;
    extras?: { result_codes?: { transaction?: string; operations?: string[] } };
  };
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Horizon lookup timed out")), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
