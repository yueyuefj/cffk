import { SupplierDomainError } from "../error";
import type { SupplierPurchaseResult } from "../schema";
import { CATALOG_REQUEST_TIMEOUT_MS, supplierFetchJson } from "./http";
import {
  amountToMinor,
  asArray,
  asRecord,
  CatalogCache,
  normalizeStock,
  paginate,
  skuNotFound,
  stripTrailingSlash,
  upstreamError,
  type SupplierAdapterBaseInput,
} from "./shared";
import type { SupplierAdapter, SupplierProduct } from "./types";

/**
 * api.cc API 接码平台（https://api.cc/api/v1），移植自 cf-faka 插件。
 * 鉴权：Authorization 头带账户 API Token。计价 USDT，进价/余额按汇率换算
 * 人民币分。下单 buy/create 同步返回号码+接码链接，交付 tel----api 行。
 * 无幂等键：下单结果不确定（网络/5xx）时不能自动重下，订单会停在
 * uncertain 等人工核对，避免重复扣款。
 */

export class ApiccAdapter implements SupplierAdapter {
  private readonly base: string;
  private readonly catalogCache = new CatalogCache<SupplierProduct[]>();

  constructor(
    private readonly input: SupplierAdapterBaseInput & { token: string; rate: number },
  ) {
    this.base = stripTrailingSlash(input.baseUrl).replace(/\/api\/v1$/, "");
  }

  async testConnection() {
    const data = asRecord(await this.request("/api/v1/profile/info"));
    return {
      siteName: String(data.username ?? data.nickname ?? "api.cc"),
      balance: {
        amountMinor: amountToMinor(data.money ?? 0, this.input.rate, this.input.currencyDecimals),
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

  async submitOrder(input: { skuId: string; quantity: number }): Promise<SupplierPurchaseResult> {
    const data = asRecord(await this.request("/api/v1/buy/create", "POST", {
      app_id: numericId(input.skuId),
      num: input.quantity,
    }));
    const upstreamOrderId = String(data.ordernum ?? "");
    const cards = deliveryLines(asArray(data.list));
    if (cards.length) {
      if (!upstreamOrderId) throw missingOrderId();
      return { status: "supplied", upstreamOrderId, cards };
    }
    if (!upstreamOrderId) throw missingOrderId();
    return { status: "processing", upstreamOrderId };
  }

  async reconcileOrder(input: { upstreamOrderId: string | null }): Promise<SupplierPurchaseResult> {
    if (!input.upstreamOrderId) {
      // No idempotency key upstream: never auto-resubmit, wait for manual check.
      return { status: "uncertain", upstreamOrderId: null, errorCode: "supplier_order_id_missing" };
    }
    const data = asRecord(await this.request("/api/v1/order/api", "POST", { ordernum: input.upstreamOrderId }));
    const cards = deliveryLines(asArray(data.list));
    return cards.length
      ? { status: "supplied", upstreamOrderId: input.upstreamOrderId, cards }
      : { status: "processing", upstreamOrderId: input.upstreamOrderId };
  }

  private catalog(forceRefresh = false): Promise<SupplierProduct[]> {
    return this.catalogCache.get(async () => {
      const categories = asRecord(await this.request("/api/v1/app/cate").catch(() => ({ list: [] })));
      const categoryList = asArray(categories.list);
      const categoryNames = new Map(categoryList.map((category) => [String(category.id), String(category.name ?? "")]));
      const categoryIds = categoryList.map((category) => category.id).filter(Boolean);
      const lists = await Promise.all(
        (categoryIds.length ? categoryIds : [undefined]).map((id) =>
          this.request("/api/v1/app/list", "POST", id ? { cate_id: id } : {}, CATALOG_REQUEST_TIMEOUT_MS)
            .catch(() => ({ list: [] })),
        ),
      );
      const products: SupplierProduct[] = [];
      for (const item of lists.flatMap((list) => asArray(asRecord(list).list))) {
        const name = String(item.name ?? item.id);
        const category = categoryNames.get(String(item.cate_id)) || "接码";
        products.push({
          id: String(item.id),
          name,
          description: "",
          imageUrls: [],
          categoryNames: [category],
          active: true,
          skus: [{
            id: String(item.id),
            name,
            costMinor: amountToMinor(item.price ?? 0, this.input.rate, this.input.currencyDecimals),
            stockQuantity: normalizeStock(item.num ?? 0),
            active: true,
          }],
        });
      }
      return products;
    }, forceRefresh);
  }

  private async request(
    path: string,
    method: "GET" | "POST" = "GET",
    body?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const { status, body: payload } = await supplierFetchJson(
      this.input.fetcher ?? fetch,
      `${this.base}${path}`,
      {
        method,
        headers: { authorization: this.input.token, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { validateDestination: !this.input.fetcher, timeoutMs },
    );
    const record = asRecord(payload);
    if (record.code !== 1) {
      const code = Number(record.code);
      throw upstreamError({
        httpStatus: code === 429 ? 429 : code >= 500 ? 500 : status >= 400 ? status : 400,
        code: record.code === undefined ? undefined : String(record.code),
        message: String(record.msg ?? `api.cc 错误码 ${String(record.code)}`),
      });
    }
    return record.data ?? {};
  }
}

function deliveryLines(list: Record<string, unknown>[]): string[] {
  return list
    .filter((item) => item.tel && item.api)
    .map((item) => `${String(item.tel)}----${String(item.api)}${item.end_time ? `（到期 ${String(item.end_time)}）` : ""}`);
}

function numericId(skuId: string): number | string {
  const parsed = Number(skuId);
  return Number.isFinite(parsed) && String(parsed) === skuId ? parsed : skuId;
}

function missingOrderId(): SupplierDomainError {
  return new SupplierDomainError("supplier_order_id_missing", 502, "api.cc did not return an order number", "uncertain");
}
