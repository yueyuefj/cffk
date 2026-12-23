import { createHmac, randomBytes } from "node:crypto";
import type { KkpayConfig, OkpayConfig } from "@/lib/config-schemas";
import type { PaymentAdapter, PaymentNotifyResult } from "./types";

/**
 * OKPay (https://api.okaypay.me/shop) and KKPay (https://api.kkpaywallet.com)
 * merchant collection, ported from the cf-faka drivers that run in production.
 * Orders are priced in CNY cents; the configured rate (1 coin = ? CNY) converts
 * to the collection coin. The coin amount is rounded up to 4 decimals so the
 * callback amount converted back to CNY never falls below the order total
 * (it can exceed it by at most one cent; callback-service tolerates that).
 */

function timingSafeStringEqual(left: string, right: string) {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  if (leftBytes.length !== rightBytes.length) return false;
  let difference = 0;
  for (let index = 0; index < leftBytes.length; index += 1) difference |= leftBytes[index]! ^ rightBytes[index]!;
  return difference === 0;
}

function coinAmount(cents: number, rate: number) {
  return (Math.ceil((cents / 100 / rate) * 10000) / 10000).toFixed(4).replace(/\.?0+$/, "");
}

function centsFromCoin(value: unknown, rate: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * rate * 100) : undefined;
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : undefined;
}

/* ---------------- OKPay ----------------
 * Signature: drop sign and empty values, flatten nested objects with dots,
 * sort keys ASCII, join k=v with &, HMAC-SHA256 keyed by token, uppercase hex.
 * The buyer confirms inside the Telegram @okpay bot; the platform POSTs a
 * signed JSON callback and expects the plain text "ok".
 */

function okpayFlatten(params: Record<string, unknown>, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === "") continue;
    const flatKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "object") okpayFlatten(value as Record<string, unknown>, flatKey, out);
    else out[flatKey] = String(value);
  }
  return out;
}

function okpaySign(params: Record<string, unknown>, token: string) {
  const flat = okpayFlatten(params);
  delete flat.sign;
  const base = Object.keys(flat).sort().map((key) => `${key}=${flat[key]}`).join("&");
  return createHmac("sha256", token).update(base).digest("hex").toUpperCase();
}

async function okpayCall(config: OkpayConfig, path: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    ...params,
    id: config.appId,
    timestamp: Math.floor(Date.now() / 1000),
    nonce: randomBytes(8).toString("hex"),
  };
  body.sign = okpaySign(body, config.token);
  const response = await fetch(`https://api.okaypay.me/shop/${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(Object.entries(body).map(([key, value]) => [key, String(value)])),
    signal: AbortSignal.timeout(20_000),
    redirect: "manual",
  });
  let data: { status?: unknown; msg?: unknown; sign?: unknown; data?: unknown } | null = null;
  try { data = JSON.parse(await response.text()) as typeof data; } catch { /* handled below */ }
  if (!data) throw new Error("OKPAY_INVALID_RESPONSE");
  if (data.status !== "success") throw new Error(`OKPAY_CREATE_FAILED:${text(data.msg) ?? text(data.status) ?? response.status}`);
  if (data.sign && !timingSafeStringEqual(okpaySign(data as Record<string, unknown>, config.token), String(data.sign))) throw new Error("OKPAY_RESPONSE_SIGNATURE_INVALID");
  return data.data && typeof data.data === "object" && !Array.isArray(data.data) ? data.data as Record<string, unknown> : {};
}

export function createOkpayAdapter(config: OkpayConfig): PaymentAdapter {
  return {
    create: async (input) => {
      const data = await okpayCall(config, "payLink", {
        amount: coinAmount(input.amount, config.rate),
        coin: config.coin,
        unique_id: input.orderNo,
        name: input.subject,
        return_url: input.returnUrl,
        callback_url: input.notifyUrl,
      });
      const url = text(data.pay_url);
      if (!url) throw new Error("OKPAY_CREATE_FAILED");
      return { mode: "redirect", url, paymentOrderNo: text(data.order_id) };
    },
    verify: async ({ rawBody = "" }) => {
      let body: Record<string, unknown>;
      try { body = JSON.parse(rawBody) as Record<string, unknown>; } catch { return { provider: "OKPAY", verified: false, status: "FAILED", message: "OKPAY_CALLBACK_INVALID" }; }
      if (!body || typeof body !== "object" || Array.isArray(body) || !body.sign || !timingSafeStringEqual(okpaySign(body, config.token), String(body.sign))) {
        return { provider: "OKPAY", verified: false, status: "FAILED", message: "OKPAY_CALLBACK_SIGNATURE_INVALID" };
      }
      const data = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data as Record<string, unknown> : {};
      const paid = data.type === "deposit" && String(data.status) === "1";
      return {
        provider: "OKPAY",
        verified: true,
        orderNo: text(data.unique_id),
        paymentOrderNo: text(data.order_id),
        amount: centsFromCoin(data.amount, config.rate),
        currency: "CNY",
        status: paid ? "PAID" : "PENDING",
        message: paid ? "OKPAY_CALLBACK" : "OKPAY_EVENT_IGNORED",
      };
    },
    query: async ({ orderNo, amount }) => {
      try {
        const data = await okpayCall(config, "checkDeposit", { unique_id: orderNo });
        const paid = String(data.status) === "1";
        const paidCents = centsFromCoin(data.amount, config.rate);
        return {
          provider: "OKPAY",
          verified: paid && paidCents !== undefined && paidCents >= amount,
          orderNo,
          paymentOrderNo: text(data.order_id),
          amount: paid ? amount : paidCents,
          currency: "CNY",
          status: paid ? "PAID" : "PENDING",
          message: "OKPAY_QUERY",
        } satisfies PaymentNotifyResult;
      } catch {
        return { provider: "OKPAY", verified: false, orderNo, status: "PENDING", message: "OKPAY_QUERY_FAILED" };
      }
    },
  };
}

/* ---------------- KKPay ----------------
 * Request body is base64(JSON); signature header is
 * base64(HMAC-SHA256(secret, "{timestamp}\n{nonce}\n{method}\n{path}\n{body}")).
 * Responses and callbacks carry a kkpay-sign header over the base64 payload.
 * The buyer pays in the Telegram wallet; the platform POSTs a base64 callback
 * and expects the plain text "SUCCESS". Note usdt/trx/cny minimum amount is 1.
 */

function kkpayHmac(secret: string, message: string) {
  return createHmac("sha256", secret).update(message).digest("base64");
}

async function kkpayCall(config: KkpayConfig, path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const response = await fetch(`https://api.kkpaywallet.com${path}`, {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      "kkpay-id": config.merchantId,
      "kkpay-timestamp": timestamp,
      "kkpay-nonce": nonce,
      "kkpay-sign": kkpayHmac(config.secret, `${timestamp}\n${nonce}\nPOST\n${path}\n${body}`),
    },
    body,
    signal: AbortSignal.timeout(20_000),
    redirect: "manual",
  });
  let data: { code?: unknown; message?: unknown; data?: unknown } | null = null;
  try { data = JSON.parse(await response.text()) as typeof data; } catch { /* handled below */ }
  if (!data) throw new Error("KKPAY_INVALID_RESPONSE");
  if (data.code !== 10000) throw new Error(`KKPAY_CREATE_FAILED:${text(data.message) ?? text(data.code) ?? response.status}`);
  const dataB64 = typeof data.data === "string" ? data.data : "";
  const responseSign = response.headers.get("kkpay-sign") ?? "";
  if (responseSign && !timingSafeStringEqual(kkpayHmac(config.secret, dataB64), responseSign)) throw new Error("KKPAY_RESPONSE_SIGNATURE_INVALID");
  try {
    const parsed = JSON.parse(Buffer.from(dataB64, "base64").toString("utf8") || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    throw new Error("KKPAY_INVALID_RESPONSE");
  }
}

export function createKkpayAdapter(config: KkpayConfig): PaymentAdapter {
  return {
    create: async (input) => {
      const data = await kkpayCall(config, "/merchant/payLink", {
        amount: coinAmount(input.amount, config.rate),
        coin: config.coin,
        userOrder: input.orderNo,
        name: input.subject,
        return_url: input.returnUrl,
        callbackUrl: input.notifyUrl,
      });
      const url = text(data.pay_url);
      if (!url) throw new Error("KKPAY_CREATE_FAILED");
      return { mode: "redirect", url, paymentOrderNo: text(data.txid) ?? text(data.order_id) };
    },
    verify: async ({ rawBody = "", headers }) => {
      const body = rawBody.trim();
      const signature = headers?.get("kkpay-sign") ?? "";
      if (!body || !signature || !timingSafeStringEqual(kkpayHmac(config.secret, body), signature)) {
        return { provider: "KKPAY", verified: false, status: "FAILED", message: "KKPAY_CALLBACK_SIGNATURE_INVALID" };
      }
      let data: Record<string, unknown>;
      try { data = JSON.parse(Buffer.from(body, "base64").toString("utf8")) as Record<string, unknown>; } catch { return { provider: "KKPAY", verified: false, status: "FAILED", message: "KKPAY_CALLBACK_INVALID" }; }
      const paid = data.businessType === "deposit" && String(data.status) === "1";
      return {
        provider: "KKPAY",
        verified: true,
        orderNo: text(data.userOrder),
        paymentOrderNo: text(data.txid),
        amount: centsFromCoin(data.amount, config.rate),
        currency: "CNY",
        status: paid ? "PAID" : "PENDING",
        message: paid ? "KKPAY_CALLBACK" : "KKPAY_EVENT_IGNORED",
      };
    },
    query: async ({ orderNo, amount }) => {
      try {
        const data = await kkpayCall(config, "/merchant/checkDeposit", { userOrder: orderNo });
        const paid = data.statusText === "paid" || String(data.status) === "1";
        const paidCents = centsFromCoin(data.amount, config.rate);
        return {
          provider: "KKPAY",
          verified: paid && paidCents !== undefined && paidCents >= amount,
          orderNo,
          paymentOrderNo: text(data.txid),
          amount: paid ? amount : paidCents,
          currency: "CNY",
          status: paid ? "PAID" : "PENDING",
          message: "KKPAY_QUERY",
        } satisfies PaymentNotifyResult;
      } catch {
        return { provider: "KKPAY", verified: false, orderNo, status: "PENDING", message: "KKPAY_QUERY_FAILED" };
      }
    },
  };
}
