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
  pick,
  skuNotFound,
  stripTrailingSlash,
  upstreamError,
  type SupplierAdapterBaseInput,
} from "./shared";
import type { SupplierAdapter, SupplierProduct } from "./types";

/**
 * didipifa 余额取货 API v1（https://didipifa.net/api/v1），移植自 cf-faka 插件。
 * 认证：Authorization: Bearer <API Token>；采购从账户余额扣款，同步自动发货返回卡密。
 * 幂等：request_id 永久唯一，同号重试返回原订单不重复扣款，requestNo 直接用作 request_id。
 * API 不给简介/封面：封面按商品名国家/品牌自动配图，简介抓公开商品页「商品详情」补上
 * （只抓当前页缺简介的商品，并发 5、单次尝试，避免浏览目录等太久）。
 */

const NAMED_ENTITIES: Record<string, string> = {
  middot: "·", bull: "•", yen: "¥", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’",
  hellip: "…", mdash: "—", ndash: "–", nbsp: " ", rarr: "→", larr: "←",
  copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷",
};

function decodeEntities(value: string): string {
  return value
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match)
    .replace(/&#(\d+);/g, (match, digits: string) => {
      const codePoint = Number(digits);
      return codePoint > 31 && codePoint < 0x110000 && ![34, 38, 39, 60, 62].includes(codePoint)
        ? String.fromCodePoint(codePoint)
        : match;
    })
    .replace(/&amp;/g, "&");
}

const COVER_MAP: [string, string][] = [
  ["苹果", "https://cdn.simpleicons.org/apple"], ["Apple", "https://cdn.simpleicons.org/apple"], ["ID】", "https://cdn.simpleicons.org/apple"],
  ["GPT", "https://upload.wikimedia.org/wikipedia/commons/0/04/ChatGPT_logo.svg"],
  ["谷歌", "https://upload.wikimedia.org/wikipedia/commons/c/c1/Google_%22G%22_logo.svg"],
  ["Google", "https://upload.wikimedia.org/wikipedia/commons/c/c1/Google_%22G%22_logo.svg"],
  ["美国", "https://flagcdn.com/w320/us.png"], ["韩国", "https://flagcdn.com/w320/kr.png"],
  ["英国", "https://flagcdn.com/w320/gb.png"], ["印度尼西亚", "https://flagcdn.com/w320/id.png"], ["印度", "https://flagcdn.com/w320/in.png"],
  ["日本", "https://flagcdn.com/w320/jp.png"], ["德国", "https://flagcdn.com/w320/de.png"],
  ["法国", "https://flagcdn.com/w320/fr.png"], ["加拿大", "https://flagcdn.com/w320/ca.png"],
  ["澳大利亚", "https://flagcdn.com/w320/au.png"], ["澳洲", "https://flagcdn.com/w320/au.png"],
  ["俄罗斯", "https://flagcdn.com/w320/ru.png"], ["巴西", "https://flagcdn.com/w320/br.png"],
  ["印尼", "https://flagcdn.com/w320/id.png"], ["印度尼西亚", "https://flagcdn.com/w320/id.png"],
  ["越南", "https://flagcdn.com/w320/vn.png"], ["泰国", "https://flagcdn.com/w320/th.png"],
  ["菲律宾", "https://flagcdn.com/w320/ph.png"], ["马来西亚", "https://flagcdn.com/w320/my.png"],
  ["新加坡", "https://flagcdn.com/w320/sg.png"], ["香港", "https://flagcdn.com/w320/hk.png"],
  ["台湾", "https://flagcdn.com/w320/tw.png"], ["中国", "https://flagcdn.com/w320/cn.png"],
  ["土耳其", "https://flagcdn.com/w320/tr.png"], ["荷兰", "https://flagcdn.com/w320/nl.png"],
  ["西班牙", "https://flagcdn.com/w320/es.png"], ["意大利", "https://flagcdn.com/w320/it.png"],
  ["墨西哥", "https://flagcdn.com/w320/mx.png"], ["阿根廷", "https://flagcdn.com/w320/ar.png"],
  ["乌克兰", "https://flagcdn.com/w320/ua.png"], ["波兰", "https://flagcdn.com/w320/pl.png"],
  ["瑞典", "https://flagcdn.com/w320/se.png"], ["瑞士", "https://flagcdn.com/w320/ch.png"],
  ["新西兰", "https://flagcdn.com/w320/nz.png"], ["南非", "https://flagcdn.com/w320/za.png"],
  ["埃及", "https://flagcdn.com/w320/eg.png"], ["尼日利亚", "https://flagcdn.com/w320/ng.png"],
  ["巴基斯坦", "https://flagcdn.com/w320/pk.png"], ["孟加拉", "https://flagcdn.com/w320/bd.png"],
  ["缅甸", "https://flagcdn.com/w320/mm.png"], ["柬埔寨", "https://flagcdn.com/w320/kh.png"],
  ["哈萨克", "https://flagcdn.com/w320/kz.png"], ["伊朗", "https://flagcdn.com/w320/ir.png"],
  ["沙特", "https://flagcdn.com/w320/sa.png"], ["以色列", "https://flagcdn.com/w320/il.png"],
  ["哥伦比亚", "https://flagcdn.com/w320/co.png"], ["智利", "https://flagcdn.com/w320/cl.png"],
  ["秘鲁", "https://flagcdn.com/w320/pe.png"],
  ["喀麦隆", "https://flagcdn.com/w320/cm.png"], ["格陵兰", "https://flagcdn.com/w320/gl.png"],
  ["爱沙尼亚", "https://flagcdn.com/w320/ee.png"], ["奥地利", "https://flagcdn.com/w320/at.png"],
  ["乌兹别克", "https://flagcdn.com/w320/uz.png"], ["葡萄牙", "https://flagcdn.com/w320/pt.png"],
  ["希腊", "https://flagcdn.com/w320/gr.png"], ["伯利兹", "https://flagcdn.com/w320/bz.png"],
  ["古巴", "https://flagcdn.com/w320/cu.png"], ["美区", "https://flagcdn.com/w320/us.png"],
  ["吉尔吉斯", "https://flagcdn.com/w320/kg.png"], ["塔吉克", "https://flagcdn.com/w320/tj.png"],
  ["土库曼", "https://flagcdn.com/w320/tm.png"], ["阿塞拜疆", "https://flagcdn.com/w320/az.png"],
  ["格鲁吉亚", "https://flagcdn.com/w320/ge.png"], ["亚美尼亚", "https://flagcdn.com/w320/am.png"],
  ["白俄罗斯", "https://flagcdn.com/w320/by.png"], ["摩尔多瓦", "https://flagcdn.com/w320/md.png"],
  ["罗马尼亚", "https://flagcdn.com/w320/ro.png"], ["保加利亚", "https://flagcdn.com/w320/bg.png"],
  ["塞尔维亚", "https://flagcdn.com/w320/rs.png"], ["克罗地亚", "https://flagcdn.com/w320/hr.png"],
  ["捷克", "https://flagcdn.com/w320/cz.png"], ["斯洛伐克", "https://flagcdn.com/w320/sk.png"],
  ["匈牙利", "https://flagcdn.com/w320/hu.png"], ["芬兰", "https://flagcdn.com/w320/fi.png"],
  ["挪威", "https://flagcdn.com/w320/no.png"], ["丹麦", "https://flagcdn.com/w320/dk.png"],
  ["爱尔兰", "https://flagcdn.com/w320/ie.png"], ["比利时", "https://flagcdn.com/w320/be.png"],
  ["捷克", "https://flagcdn.com/w320/cz.png"], ["立陶宛", "https://flagcdn.com/w320/lt.png"],
  ["拉脱维亚", "https://flagcdn.com/w320/lv.png"], ["冰岛", "https://flagcdn.com/w320/is.png"],
  ["委内瑞拉", "https://flagcdn.com/w320/ve.png"], ["厄瓜多尔", "https://flagcdn.com/w320/ec.png"],
  ["玻利维亚", "https://flagcdn.com/w320/bo.png"], ["巴拉圭", "https://flagcdn.com/w320/py.png"],
  ["乌拉圭", "https://flagcdn.com/w320/uy.png"], ["危地马拉", "https://flagcdn.com/w320/gt.png"],
  ["洪都拉斯", "https://flagcdn.com/w320/hn.png"], ["尼加拉瓜", "https://flagcdn.com/w320/ni.png"],
  ["巴拿马", "https://flagcdn.com/w320/pa.png"], ["多米尼加", "https://flagcdn.com/w320/do.png"],
  ["牙买加", "https://flagcdn.com/w320/jm.png"], ["肯尼亚", "https://flagcdn.com/w320/ke.png"],
  ["加纳", "https://flagcdn.com/w320/gh.png"], ["埃塞俄比亚", "https://flagcdn.com/w320/et.png"],
  ["摩洛哥", "https://flagcdn.com/w320/ma.png"], ["阿尔及利亚", "https://flagcdn.com/w320/dz.png"],
  ["突尼斯", "https://flagcdn.com/w320/tn.png"], ["伊拉克", "https://flagcdn.com/w320/iq.png"],
  ["阿富汗", "https://flagcdn.com/w320/af.png"], ["尼泊尔", "https://flagcdn.com/w320/np.png"],
  ["斯里兰卡", "https://flagcdn.com/w320/lk.png"], ["老挝", "https://flagcdn.com/w320/la.png"],
  ["文莱", "https://flagcdn.com/w320/bn.png"], ["蒙古", "https://flagcdn.com/w320/mn.png"],
  ["朝鲜", "https://flagcdn.com/w320/kp.png"], ["澳门", "https://flagcdn.com/w320/mo.png"],
  ["GPT", "https://cdn.simpleicons.org/openai"], ["推特", "https://cdn.simpleicons.org/x"],
  ["Twitter", "https://cdn.simpleicons.org/x"], ["苹果", "https://cdn.simpleicons.org/apple"],
  ["Apple", "https://cdn.simpleicons.org/apple"], ["iCloud", "https://cdn.simpleicons.org/icloud"],
  ["谷歌", "https://cdn.simpleicons.org/google"], ["Google", "https://cdn.simpleicons.org/google"],
  ["Gmail", "https://cdn.simpleicons.org/gmail"], ["hotmail", "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cc/Microsoft_Outlook_Icon_%282025%E2%80%93present%29.svg/250px-Microsoft_Outlook_Icon_%282025%E2%80%93present%29.svg.png"],
  ["Outlook", "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cc/Microsoft_Outlook_Icon_%282025%E2%80%93present%29.svg/250px-Microsoft_Outlook_Icon_%282025%E2%80%93present%29.svg.png"], ["电报", "https://cdn.simpleicons.org/telegram"],
  ["Telegram", "https://cdn.simpleicons.org/telegram"],
];

function autoCover(name: string): string {
  for (const [keyword, url] of COVER_MAP) if (name.includes(keyword)) return url;
  return "https://cdn.simpleicons.org/telegram";
}

function absUrl(base: string, path: string): string {
  if (!path) return "";
  if (/^(https?:)?\/\//i.test(path) || path.startsWith("data:")) return path;
  return `${stripTrailingSlash(base)}${path.startsWith("/") ? "" : "/"}${path}`;
}

export class DidipifaAdapter implements SupplierAdapter {
  private readonly base: string;
  private readonly catalogCache = new CatalogCache<SupplierProduct[]>();

  constructor(private readonly input: SupplierAdapterBaseInput & { apiToken: string }) {
    // Base URL may be entered with or without the /api/v1 suffix.
    this.base = stripTrailingSlash(input.baseUrl).replace(/\/api\/v1$/, "");
  }

  async testConnection() {
    const data = asRecord(await this.request("GET", "/account"));
    const name = String(pick(data, ["username", "name", "nickname", "account", "email"]) ?? "didipifa");
    const balance = pick(data, ["balance", "money", "amount", "wallet_balance"]);
    return {
      siteName: name,
      balance: {
        amountMinor: amountToMinor(balance ?? 0, 1, this.input.currencyDecimals),
        currency: this.input.currency,
      },
    };
  }

  async listProducts(input: { page: number; pageSize: number; forceRefresh?: boolean }) {
    const products = await this.catalog(input.forceRefresh);
    const page = paginate(products, input.page, input.pageSize);
    await this.fillDescriptions(page.products);
    return page;
  }

  async getSku(productId: string, skuId: string) {
    const products = await this.catalog(false);
    const sku = products.find((product) => product.id === productId)?.skus.find((item) => item.id === skuId)
      ?? products.flatMap((product) => product.skus).find((item) => item.id === skuId);
    if (!sku) throw skuNotFound();
    return sku;
  }

  async submitOrder(input: { skuId: string; quantity: number; requestNo: string }): Promise<SupplierPurchaseResult> {
    const data = asRecord(await this.request("POST", "/orders", {
      goods_id: Number(input.skuId),
      quantity: input.quantity,
      request_id: requestId(input.requestNo),
    }));
    return this.fromOrder(data);
  }

  async reconcileOrder(input: {
    upstreamOrderId: string | null;
    skuId: string;
    quantity: number;
    requestNo: string;
  }): Promise<SupplierPurchaseResult> {
    if (!input.upstreamOrderId) {
      // Idempotent on request_id: replaying returns the original order.
      return this.submitOrder(input);
    }
    try {
      return this.fromOrder(asRecord(await this.request("GET", `/orders/${encodeURIComponent(input.upstreamOrderId)}`)));
    } catch (cause) {
      if (cause instanceof SupplierDomainError && (cause.status === 404 || cause.code === "supplier_order_not_found")) {
        return this.submitOrder(input);
      }
      throw cause;
    }
  }

  private fromOrder(order: Record<string, unknown>): SupplierPurchaseResult {
    const upstreamOrderId = String(order.order_sn ?? "");
    const cards = Array.isArray(order.cards) ? order.cards.map(String).filter(Boolean) : [];
    if (order.status === "completed" && cards.length) {
      if (!upstreamOrderId) throw missingOrderId();
      return { status: "supplied", upstreamOrderId, cards };
    }
    if (["failed", "cancelled", "canceled", "refunded", "expired"].includes(String(order.status))) {
      return { status: "definitively_failed", errorCode: `supplier_order_${String(order.status)}` };
    }
    if (!upstreamOrderId) throw missingOrderId();
    return { status: "processing", upstreamOrderId };
  }

  private catalog(forceRefresh = false): Promise<SupplierProduct[]> {
    return this.catalogCache.get(async () => {
      const data = await this.request("GET", "/goods", undefined, CATALOG_REQUEST_TIMEOUT_MS);
      const list = Array.isArray(data)
        ? asArray(data)
        : asArray(pick(asRecord(data), ["list", "items", "goods", "data"]));
      const products: SupplierProduct[] = [];
      for (const item of list) {
        const id = pick(item, ["id", "goods_id"]);
        if (id === undefined) continue;
        const name = String(pick(item, ["name", "title", "goods_name"]) ?? id);
        const description = String(pick(item, ["description", "content", "detail", "intro", "desc"]) ?? "");
        const status = pick(item, ["status", "is_on_sale", "on_sale", "enabled"]);
        const active = status === undefined ? true : ![0, "0", false, "off", "disabled"].includes(status as never);
        const cover = absUrl(this.base, String(pick(item, ["cover", "image", "img", "picture", "thumb"]) ?? "")) || autoCover(name);
        const category = String(pick(item, ["category_name", "category", "type_name", "type"]) ?? "");
        products.push({
          id: String(id),
          name,
          description,
          imageUrls: cover ? [cover] : [],
          categoryNames: category ? [category] : [],
          active,
          skus: [{
            id: String(id),
            name,
            costMinor: amountToMinor(
              pick(item, ["wholesale_price", "agent_price", "cost_price", "price", "sale_price", "amount"]) ?? 0,
              1,
              this.input.currencyDecimals,
            ),
            stockQuantity: normalizeStock(pick(item, ["stock", "inventory", "quantity", "count", "stock_quantity"])),
            active,
          }],
        });
      }
      return products;
    }, forceRefresh);
  }

  /** Scrape the public product page for the 商品详情 section (API has none). */
  private async fillDescriptions(products: SupplierProduct[]): Promise<void> {
    const missing = products.filter((product) => !product.description);
    for (let start = 0; start < missing.length; start += 5) {
      await Promise.all(missing.slice(start, start + 5).map(async (product) => {
        try {
          const response = await (this.input.fetcher ?? fetch)(`${this.base}/buy/${encodeURIComponent(product.id)}`, {
            headers: { accept: "text/html", "user-agent": "Mozilla/5.0" },
            signal: AbortSignal.timeout(8_000),
          });
          if (!response.ok) return;
          const html = await response.text();
          const description = extractDescription(html);
          if (description) product.description = description;
        } catch {
          // Description is best-effort; catalog and ordering do not depend on it.
        }
      }));
    }
  }

  private async request(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<unknown> {
    const { status, body: payload } = await supplierFetchJson(
      this.input.fetcher ?? fetch,
      `${this.base}/api/v1${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${this.input.apiToken}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { validateDestination: !this.input.fetcher, timeoutMs },
    );
    const record = asRecord(payload);
    const code = record.code;
    if (status < 200 || status >= 300 || (code !== undefined && code !== 0)) {
      throw upstreamError({
        httpStatus: status,
        code: code === undefined ? undefined : String(code),
        message: String(record.message ?? record.msg ?? `didipifa HTTP ${status}`),
      });
    }
    return record.data ?? payload;
  }
}

// request_id must be 8–100 chars of [A-Za-z0-9._:-]
function requestId(requestNo: string): string {
  return `cffk-${requestNo.replace(/[^A-Za-z0-9._:-]/g, "-")}`.slice(0, 100);
}

function missingOrderId(): SupplierDomainError {
  return new SupplierDomainError("supplier_order_id_missing", 502, "didipifa did not return an order number", "uncertain");
}

function extractDescription(html: string): string {
  let start = -1;
  for (const keyword of ["商品详情", "商品介绍", "产品详情", "详情介绍"]) {
    start = html.indexOf(keyword);
    if (start >= 0) break;
  }
  if (start < 0) return "";
  let segment = html.slice(start + 4);
  const tagEnd = segment.indexOf(">");
  if (tagEnd >= 0 && tagEnd < 200) segment = segment.slice(tagEnd + 1);
  let end = segment.length;
  for (const marker of ["立即购买", "加入购物车", "购买数量", "联系方式", "订单查询", "提示 ×", "提示×", "客服休息时段", "客服休息中", "滴滴批发网", "</body>"]) {
    const index = segment.indexOf(marker);
    const minIndex = marker.startsWith("提示") || marker.startsWith("客服休息") ? 0 : 60;
    if (index > minIndex && index < end) end = index;
  }
  segment = segment.slice(0, end)
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<form[\s\S]*?<\/form>/gi, "")
    .trim();
  const lastOpen = segment.lastIndexOf("<");
  if (lastOpen > segment.lastIndexOf(">")) segment = segment.slice(0, lastOpen).trim();
  segment = decodeEntities(decodeEntities(segment));
  return segment.replace(/<[^>]*>/g, "").trim().length > 5 ? segment.slice(0, 20_000) : "";
}
