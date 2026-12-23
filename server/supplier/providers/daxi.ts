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
 * 大喜号铺分销 API（https://fenxiao.amao.pro/api/v1），移植自 cf-faka 插件。
 * 鉴权：App Key + App Secret，HMAC-SHA256 签名（业务参数按 key 升序 +
 * timestamp + nonce，URL 编码后签名）。采购从 API 客户余额扣款，币种 USDT，
 * 进价/余额按配置汇率换算为人民币分。异步发货：订单完成后 files 数组给出
 * 下载地址，账号包为文件（zip/txt），下载解包后作为发货内容。
 * 幂等：outOrderId 在同一 API 客户内唯一，requestNo 直接用作 outOrderId。
 */

export class DaxiAdapter implements SupplierAdapter {
  private readonly base: string;
  private readonly catalogCache = new CatalogCache<SupplierProduct[]>();

  constructor(
    private readonly input: SupplierAdapterBaseInput & { appKey: string; appSecret: string; rate: number },
  ) {
    this.base = `${stripTrailingSlash(input.baseUrl).replace(/\/api\/v1$/, "")}/api/v1`;
  }

  async testConnection() {
    const data = asRecord(await this.request("GET", "/balance"));
    const balance = data.balance ?? data.availableBalance ?? data.amount;
    return {
      siteName: String(data.name ?? data.username ?? data.clientName ?? "大喜号铺"),
      balance: {
        amountMinor: amountToMinor(balance ?? 0, this.input.rate, this.input.currencyDecimals),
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
    const sync = input.quantity <= 5;
    const data = asRecord(await this.request("POST", "/orders", {
      productId: input.skuId,
      quantityPurchased: input.quantity,
      outOrderId: outOrderId(input.requestNo),
      mode: sync ? "sync" : "async",
    }, sync ? 75_000 : undefined));
    return this.fromOrder(data);
  }

  async reconcileOrder(input: {
    upstreamOrderId: string | null;
    skuId: string;
    quantity: number;
    requestNo: string;
  }): Promise<SupplierPurchaseResult> {
    try {
      const data = input.upstreamOrderId
        ? asRecord(await this.request("GET", `/orders/${encodeURIComponent(input.upstreamOrderId)}`))
        : asRecord(await this.request("GET", `/orders/by-out-order/${encodeURIComponent(outOrderId(input.requestNo))}`));
      return await this.fromOrder(data);
    } catch (cause) {
      // Upstream has no such order: resubmit with the same outOrderId,
      // idempotency guarantees no double charge.
      if (cause instanceof SupplierDomainError && (cause.status === 404 || cause.code === "supplier_order_not_found")) {
        return this.submitOrder(input);
      }
      throw cause;
    }
  }

  private async fromOrder(order: Record<string, unknown>): Promise<SupplierPurchaseResult> {
    const upstreamOrderId = String(order.orderId ?? "");
    const status = String(order.status ?? "");
    if ((status === "completed" || status === "partial") && Array.isArray(order.files) && order.files.length) {
      const content = await this.downloadContent(upstreamOrderId, asArray(order.files));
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
      throw new SupplierDomainError("supplier_order_id_missing", 502, "大喜号铺 did not return an order id", "uncertain");
    }
    return { status: "processing", upstreamOrderId };
  }

  private catalog(forceRefresh = false): Promise<SupplierProduct[]> {
    return this.catalogCache.get(async () => {
      const data = await this.request("GET", "/products", undefined, CATALOG_REQUEST_TIMEOUT_MS);
      const list = Array.isArray(data) ? asArray(data) : asArray(asRecord(data).products ?? asRecord(data).items ?? asRecord(data).list);
      const products: SupplierProduct[] = [];
      for (const item of list) {
        if (!item.productId) continue;
        const name = String(item.productName || item.displayKind || item.detailKind || item.productId);
        const category = String(item.categoryName || item.kind || item.groupKind || "");
        const description = [
          category ? `分类：${category}` : "",
          item.memberCategory ? `会员类型：${String(item.memberCategory)}` : "",
          item.supplierTitle ? `供应商标题：${String(item.supplierTitle)}` : "",
        ].filter(Boolean).join("\n");
        products.push({
          id: String(item.productId),
          name,
          description,
          imageUrls: [],
          categoryNames: category ? [category] : [],
          active: true,
          skus: [{
            id: String(item.productId),
            name,
            costMinor: amountToMinor(item.price ?? 0, this.input.rate, this.input.currencyDecimals),
            stockQuantity: normalizeStock(item.stock),
            active: true,
          }],
        });
      }
      return products;
    }, forceRefresh);
  }

  private async downloadContent(orderId: string, files: Record<string, unknown>[]): Promise<string> {
    const parts: string[] = [];
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index] ?? {};
      const fileId = String(file.fileId ?? file.id ?? index);
      const url = typeof file.downloadUrl === "string" && /^https?:\/\//.test(file.downloadUrl)
        ? file.downloadUrl
        : `${this.base}/orders/${encodeURIComponent(orderId)}/files/${encodeURIComponent(fileId)}`;
      const { status, bytes } = await downloadBytes(this.input.fetcher, url, { headers: this.signedHeaders({}) });
      if (status < 200 || status >= 300) {
        throw upstreamError({ httpStatus: status, code: "download_failed", message: `发货文件下载失败（HTTP ${status}）`, failureKind: "uncertain" });
      }
      const text = isZip(bytes) ? await unzipTextEntries(bytes) : new TextDecoder().decode(bytes).trim();
      if (text) parts.push(text);
    }
    return parts.join("\n\n");
  }

  private signedHeaders(params: Record<string, unknown>): Record<string, string> {
    const timestamp = String(Math.floor((this.input.now?.() ?? Date.now()) / 1000));
    const nonce = randomBytes(12).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 16).padEnd(16, "0");
    const values = new URLSearchParams();
    for (const key of Object.keys(params).sort()) {
      if (params[key] === null || params[key] === undefined) continue;
      values.set(key, normalizeValue(params[key]));
    }
    values.set("timestamp", timestamp);
    values.set("nonce", nonce);
    return {
      "x-api-key": this.input.appKey,
      "x-api-timestamp": timestamp,
      "x-api-nonce": nonce,
      "x-api-sign": createHmac("sha256", this.input.appSecret).update(values.toString()).digest("hex"),
    };
  }

  private async request(
    method: string,
    path: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    const isGet = method === "GET";
    const query = isGet && Object.keys(params).length
      ? `?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))}`
      : "";
    const { status, body } = await supplierFetchJson(
      this.input.fetcher ?? fetch,
      `${this.base}${path}${query}`,
      {
        method,
        headers: { ...this.signedHeaders(params), ...(isGet ? {} : { "content-type": "application/json" }) },
        body: isGet ? undefined : JSON.stringify(params),
      },
      { validateDestination: !this.input.fetcher, timeoutMs },
    );
    const record = asRecord(body);
    if (status < 200 || status >= 300 || record.success === false) {
      throw upstreamError({
        httpStatus: status,
        code: record.error === undefined ? undefined : String(record.error),
        message: String(record.message ?? record.error ?? `大喜号铺 HTTP ${status}`),
      });
    }
    return record.data ?? body;
  }
}

function outOrderId(requestNo: string): string {
  return `cffk-${requestNo}`.slice(0, 64);
}

function normalizeValue(value: unknown): string {
  if (value !== null && typeof value === "object") return stableJson(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
