import { SupplierDomainError } from "../error";

/**
 * Shared helpers for the balance-shop supplier adapters ported from cf-faka
 * (didipifa / daxi / lieying / apicc). Upstream prices may be denominated in
 * USDT; `rate` converts one upstream unit into account currency (CNY), and
 * the result is expressed in minor units using the account's decimals.
 */

export type SupplierAdapterBaseInput = {
  baseUrl: string;
  currency: string;
  currencyDecimals: number;
  fetcher?: typeof fetch;
  now?: () => number;
};

export function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Convert an upstream decimal amount (× rate) into minor units, rounding half up. */
export function amountToMinor(value: unknown, rate: number, decimals: number): string {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isFinite(rate) || rate <= 0) {
    throw new SupplierDomainError("invalid_supplier_money", 502, "Supplier returned an invalid monetary value", "rejected");
  }
  return String(Math.round(parsed * rate * 10 ** decimals));
}

export function normalizeStock(value: unknown): number {
  if (value === undefined || value === null || value === "") return 2_147_483_647;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return 0;
  // Negative stock means "unlimited" on these upstreams.
  return parsed < 0 ? 2_147_483_647 : parsed;
}

export function pick(record: Record<string, unknown> | null | undefined, keys: string[]): unknown {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/**
 * Map an upstream failure to SupplierDomainError. Business rejections
 * (HTTP 4xx other than 429, or an explicit upstream error code) are
 * "rejected" so the order flow can release funds and fail over; network
 * errors, timeouts, 429 and 5xx are "uncertain" because the upstream may
 * already have created the order.
 */
export function upstreamError(input: {
  httpStatus?: number;
  code?: string;
  message: string;
  /** Force the failure kind when the upstream semantics are known. */
  failureKind?: "rejected" | "uncertain";
}): SupplierDomainError {
  const code = sanitizeErrorCode(input.code);
  const status = input.httpStatus ?? 502;
  const failureKind = input.failureKind
    ?? (status === 429 || status >= 500 || status === 0 ? "uncertain" : "rejected");
  return new SupplierDomainError(code, status >= 400 && status < 600 ? status : 502, input.message, failureKind);
}

function sanitizeErrorCode(code: string | undefined): string {
  const cleaned = String(code ?? "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  return cleaned ? `supplier_${cleaned}` : "supplier_request_failed";
}

export function skuNotFound(): SupplierDomainError {
  return new SupplierDomainError("supplier_sku_not_found", 404, "Supplier SKU was not found", "rejected");
}

/** Split delivered file/text content into individual cards (one per line). */
export function contentToCards(content: string): string[] {
  const cards = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (cards.length > 10_000 || cards.some((card) => card.length > 64_000)) {
    throw new SupplierDomainError("invalid_supplier_response", 502, "Supplier delivery payload is too large", "uncertain");
  }
  return cards;
}

/**
 * Full-catalog cache: these upstreams have no per-SKU endpoint, so getSku
 * reads the whole list. One adapter instance serves a whole sync loop, so a
 * short TTL keeps that from becoming one upstream call per binding.
 */
export class CatalogCache<T> {
  private promise?: Promise<T>;
  private expiresAt = 0;

  constructor(private readonly ttlMs = 30_000) {}

  get(load: () => Promise<T>, forceRefresh = false): Promise<T> {
    const now = Date.now();
    if (forceRefresh || !this.promise || now >= this.expiresAt) {
      this.expiresAt = now + this.ttlMs;
      this.promise = load().catch((error) => {
        this.promise = undefined;
        this.expiresAt = 0;
        throw error;
      });
    }
    return this.promise;
  }
}

export function paginate<T>(items: T[], page: number, pageSize: number): { products: T[]; total: number } {
  const start = Math.max(0, (page - 1) * pageSize);
  return { total: items.length, products: items.slice(start, start + pageSize) };
}

export async function downloadBytes(
  fetcher: typeof fetch | undefined,
  url: string,
  init: RequestInit,
  maxBytes = 20 * 1024 * 1024,
): Promise<{ status: number; bytes: Uint8Array }> {
  let response: Response;
  try {
    response = await (fetcher ?? fetch)(url, { ...init, signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new SupplierDomainError("supplier_request_uncertain", 502, "Supplier file download outcome is uncertain", "uncertain");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new SupplierDomainError("invalid_supplier_response", 502, "Supplier delivery file is too large", "uncertain");
  }
  return { status: response.status, bytes };
}
