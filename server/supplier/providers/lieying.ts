import { createHmac, randomBytes } from "node:crypto";
import { SupplierDomainError } from "../error";
import type { SupplierPurchaseResult } from "../schema";
import { CATALOG_REQUEST_TIMEOUT_MS, supplierFetchJson } from "./http";
import {
  amountToMinor,
  asArray,
  asRecord,
  CatalogCache,
  contentToCards,
  downloadBytes,
  normalizeStock,
  paginate,
  skuNotFound,
  stripTrailingSlash,
  upstreamError,
  type SupplierAdapterBaseInput,
} from "./shared";
import type { SupplierAdapter, SupplierProduct } from "./types";
import { isZip, unzipTextEntries } from "./zip";

/**
 * 猎鹰卖号系统 API v1（https://lieyingtg.com/openapi/v1），移植自 cf-faka 插件。
 * 鉴权：App Key + App Secret，HMAC-SHA256 签名（Body 参数按 key 升序 URL
 * 编码后尾接 timestamp/nonce）。全部接口 POST JSON，HTTP 恒 200，以 body
 * code 判断结果。计价 USDT，进价/余额按配置汇率换算人民币分；采购从账户
 * 余额扣款，死号差额自动退款；交付为文件（txt/zip），文件仅保留 24 小时。
 * 幂等：idempotency_key 同账户内唯一，requestNo 直接用作幂等键。
 */

export class LieyingAdapter implements SupplierAdapter {
  private readonly base: string;
  private readonly catalogCache = new CatalogCache<SupplierProduct[]>();

  constructor(
    private readonly input: SupplierAdapterBaseInput & { appKey: string; appSecret: string; rate: number },
  ) {
    this.base = `${stripTrailingSlash(input.baseUrl).replace(/\/openapi\/v1$/, "")}/openapi/v1`;
  }

  async testConnection() {
    const data = asRecord(await this.request("/balance"));
    return {
      siteName: String(data.account ?? "猎鹰卖号"),
      balance: {
        amountMinor: amountToMinor(data.balance ?? 0, this.input.rate, this.input.currencyDecimals),
        currency: this.input.currency,
      },
    };
  }

  async listProducts(input: { page: number; pageSize: number; forceRefresh?: boolean }) {
    return paginate(await this.catalog(input.forceRefresh), input.page, input.pageSize);
  }

  async getSku(productId: string, skuId: string) {
    const products = await this.catalog(false);
    const sku = products.find((product) => product.id === productId)?.skus.find((item) => item.id === skuId)
      ?? products.flatMap((product) => product.skus).find((item) => item.id === skuId);
    if (!sku) throw skuNotFound();
    return sku;
  }

  async submitOrder(input: { skuId: string; quantity: number; requestNo: string }): Promise<SupplierPurchaseResult> {
    const sync = input.quantity <= 20;
    try {
      const data = asRecord(await this.request("/order/create", {
        product_id: Number(input.skuId),
        quantity: input.quantity,
        mode: sync ? "sync" : "async",
        idempotency_key: idempotencyKey(input.requestNo),
      }, sync ? 60_000 : undefined));
      return await this.fromOrder(data);
    } catch (cause) {
      // Idempotent replay hitting an already-failed order: 2003 + order_no.
      if (cause instanceof SupplierDomainError && cause.code === "supplier_2003") {
        const orderNo = (cause as SupplierDomainError & { data?: Record<string, unknown> }).data?.order_no;
        if (orderNo) return { status: "definitively_failed", errorCode: "supplier_order_failed" };
        return { status: "definitively_failed", errorCode: "supplier_stock_insufficient" };
      }
      if (cause instanceof SupplierDomainError && cause.code === "supplier_2004") {
        return { status: "definitively_failed", errorCode: "supplier_balance_insufficient" };
      }
      throw cause;
    }
  }

  async reconcileOrder(input: {
    upstreamOrderId: string | null;
    skuId: string;
    quantity: number;
    requestNo: string;
  }): Promise<SupplierPurchaseResult> {
    if (!input.upstreamOrderId) {
      // Idempotent on idempotency_key: replaying returns the original order.
      return this.submitOrder(input);
    }
    try {
      return await this.fromOrder(asRecord(await this.request("/order/query", { order_no: input.upstreamOrderId })));
    } catch (cause) {
      // Order not found: resubmit with the same idempotency key.
      if (cause instanceof SupplierDomainError && cause.code === "supplier_2005") {
        return this.submitOrder(input);
      }
      throw cause;
    }
  }

  private async fromOrder(order: Record<string, unknown>): Promise<SupplierPurchaseResult> {
    const upstreamOrderId = String(order.order_no ?? "");
    const status = String(order.status ?? "");
    if (status === "completed") {
      const content = await this.downloadContent(upstreamOrderId);
      const cards = contentToCards(content);
      if (!cards.length) {
        return { status: "uncertain", upstreamOrderId: upstreamOrderId || null, errorCode: "supplier_delivery_empty" };
      }
      return { status: "supplied", upstreamOrderId, cards };
    }
    if (status === "failed") {
      return { status: "definitively_failed", errorCode: "supplier_order_failed" };
    }
    if (!upstreamOrderId) {
      throw new SupplierDomainError("supplier_order_id_missing", 502, "猎鹰卖号 did not return an order number", "uncertain");
    }
    return { status: "processing", upstreamOrderId };
  }

  private catalog(forceRefresh = false): Promise<SupplierProduct[]> {
    return this.catalogCache.get(async () => {
      const categoryNames = new Map<number, string>();
      const categories = await this.request("/categories").catch(() => []);
      for (const category of asArray(categories)) {
        categoryNames.set(Number(category.category_id), String(category.name ?? ""));
      }
      const products: SupplierProduct[] = [];
      for (let page = 1; page <= 100; page += 1) {
        const data = asRecord(await this.request("/products", { page, page_size: 50 }, CATALOG_REQUEST_TIMEOUT_MS));
        const list = asArray(data.list);
        for (const item of list) {
          const name = String(item.name ?? item.product_id);
          const category = categoryNames.get(Number(item.category_id)) ?? "";
          products.push({
            id: String(item.product_id),
            name,
            description: "",
            imageUrls: [],
            categoryNames: category ? [category] : [],
            active: true,
            skus: [{
              id: String(item.product_id),
              name,
              costMinor: amountToMinor(item.price ?? 0, this.input.rate, this.input.currencyDecimals),
              stockQuantity: normalizeStock(item.stock),
              active: true,
            }],
          });
        }
        if (!list.length || page * 50 >= Number(data.total ?? 0)) break;
      }
      return products;
    }, forceRefresh);
  }

  private async downloadContent(orderNo: string): Promise<string> {
    const params = { order_no: orderNo };
    const { status, bytes } = await downloadBytes(this.input.fetcher, `${this.base}/order/download`, {
      method: "POST",
      headers: this.signedHeaders(params),
      body: JSON.stringify(params),
    });
    if (status < 200 || status >= 300) {
      throw upstreamError({ httpStatus: status, code: "download_failed", message: `发货文件下载失败（HTTP ${status}）`, failureKind: "uncertain" });
    }
    // Errors come back as JSON instead of a file.
    if (bytes.length && bytes[0] === 0x7b) {
      let payload: Record<string, unknown> = {};
      try { payload = asRecord(JSON.parse(new TextDecoder().decode(bytes))); } catch { /* fall through */ }
      if (payload.code !== undefined && payload.code !== 0) {
        if (String(payload.code) === "2006") {
          throw new SupplierDomainError("supplier_delivery_expired", 502, "上游发货文件已过期（仅保留 24 小时），需人工处理", "rejected");
        }
        throw upstreamError({
          httpStatus: statusOf(Number(payload.code)),
          code: String(payload.code),
          message: String(payload.message ?? "发货文件下载失败"),
          failureKind: "uncertain",
        });
      }
    }
    return isZip(bytes) ? unzipTextEntries(bytes) : new TextDecoder().decode(bytes).trim();
  }

  private signedHeaders(params: Record<string, unknown>): Record<string, string> {
    const timestamp = String(Math.floor((this.input.now?.() ?? Date.now()) / 1000));
    const nonce = randomBytes(8).toString("hex");
    const query = new URLSearchParams();
    for (const key of Object.keys(params).sort()) {
      if (params[key] === null || params[key] === undefined) continue;
      query.set(key, String(params[key]));
    }
    const signString = `${query.toString()}&timestamp=${timestamp}&nonce=${nonce}`;
    return {
      "content-type": "application/json",
      "x-api-key": this.input.appKey,
      "x-api-timestamp": timestamp,
      "x-api-nonce": nonce,
      "x-api-sign": createHmac("sha256", this.input.appSecret).update(signString).digest("hex"),
    };
  }

  private async request(path: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> {
    const { body } = await supplierFetchJson(
      this.input.fetcher ?? fetch,
      `${this.base}${path}`,
      { method: "POST", headers: this.signedHeaders(params), body: JSON.stringify(params) },
      { validateDestination: !this.input.fetcher, timeoutMs },
    );
    const record = asRecord(body);
    if (record.code !== 0) {
      const error = upstreamError({
        httpStatus: statusOf(Number(record.code)),
        code: String(record.code ?? "error"),
        message: String(record.message ?? `猎鹰卖号错误码 ${String(record.code)}`),
      }) as SupplierDomainError & { data?: Record<string, unknown> };
      error.data = asRecord(record.data);
      throw error;
    }
    return record.data ?? body;
  }
}

// Business error code → HTTP-like status for retry classification.
function statusOf(code: number): number {
  return code === 1006 ? 429 : code === 5000 ? 500 : 400;
}

function idempotencyKey(requestNo: string): string {
  return `cffk-${requestNo.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 64);
}
