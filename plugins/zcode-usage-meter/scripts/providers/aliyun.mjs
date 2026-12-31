// 阿里云百炼余额：费用中心 BssOpenApi 2017-12-14（RPC 风格、HMAC-SHA1 签名），依次查两个接口：
//   QueryAccountBalance  账户余额 = 可用额度（现金余额 + 信控额度）
//   QueryCashCoupons     代金券（面额、余额、有效期）。学生代金券这类不记在「余额」里，出账时才抵扣——
//                        只报余额会显示 ¥0.00，让人以为没钱了（2026-12-24 实测：余额 0，代金券剩 294.34）。
// 百炼的模型 API Key 查不了余额，要单独一对 AccessKey：建议建一个 RAM 子账号，只授只读费用中心权限（AliyunBSSReadOnlyAccess）。
// Secret 只在本机算签名、不随请求发出；请求里带的是 AccessKey ID 与签名。
// 余额成功形状（官方文档）：{ Code:"200", Success:true, Data:{ AvailableAmount, AvailableCashAmount, CreditAmount, Currency, MybankCreditAmount, QuotaLimit }, Message, RequestId }
// 代金券成功形状（官方文档 + 实测）：{ Code:"Success", Success:true, Data:{ CashCoupon:[ { CashCouponId, NominalValue, Balance, Status:"Available"|"Expired"|"Cancelled",
//                                                           EffectiveTime, ExpiryTime, ApplicableProducts, ApplicableScenarios, Description } ] } }
// 失败形状（2026-12-24 不带凭证实测）：HTTP 404 { Code:"InvalidAccessKeyId.NotFound", Message:"Specified access key is not found.", RequestId }
import { createHmac, randomUUID } from "node:crypto";
import { compact } from "../format.mjs";
import { hostOf, number, okResult } from "./result.mjs";

// 费用中心的接入地址。另一个常见写法 bssopenapi.aliyuncs.com 在公网不解析（2026-12-24 实测 ENOTFOUND）。
const ENDPOINT = "https://business.aliyuncs.com/";
const SYMBOL = { CNY: "¥", USD: "$", EUR: "€", GBP: "£", JPY: "¥" };
const money = (currency, value) => `${SYMBOL[currency] ?? `${currency} `}${value < 1000 ? value.toFixed(2) : compact(value)}`;
const DAY_MS = 86_400_000;
const EXPIRING_SOON_DAYS = 30;

// 签名要求的 percentEncode：encodeURIComponent 之外再把 * ! ' ( ) 编掉（~ 它本来就留着）。
const percentEncode = (value) => encodeURIComponent(String(value)).replace(/[*!'()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

// 请求的规范化查询串与签名：参数按名字排序、逐个 percentEncode；StringToSign = GET&%2F&<再编码一次的查询串>，
// 签名 = Base64(HMAC-SHA1(Secret + "&", StringToSign))。签法单独导出，测试拿阿里云文档里的公开示例来对。
export function signRequest(params, accessKeySecret) {
  const canonical = Object.keys(params).sort().map((name) => `${percentEncode(name)}=${percentEncode(params[name])}`).join("&");
  const stringToSign = `GET&${percentEncode("/")}&${percentEncode(canonical)}`;
  return { canonical, signature: createHmac("sha1", `${accessKeySecret}&`).update(stringToSign).digest("base64") };
}

// 发给费用中心某个接口的地址：补齐公共参数并签名（params 是该接口自己的参数）。nonce 每次调用换一个（阿里云用它防重放）。
function signedCall(action, { accessKeyId, accessKeySecret, now = Date.now(), nonce = randomUUID() }, endpoint = ENDPOINT, params = {}) {
  const { canonical, signature } = signRequest({
    Action: action,
    Format: "JSON",
    Version: "2017-12-14",
    AccessKeyId: accessKeyId,
    SignatureMethod: "HMAC-SHA1",
    SignatureVersion: "1.0",
    SignatureNonce: nonce,
    Timestamp: new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"),
    ...params,
  }, accessKeySecret);
  return `${endpoint}?${canonical}&Signature=${percentEncode(signature)}`;
}

// 余额查询的地址。now / nonce 可注入，供测试复现固定值。
export function signedBalanceUrl(credential, endpoint = ENDPOINT) {
  return signedCall("QueryAccountBalance", credential, endpoint);
}

// 阿里云返回的错误码（如 InvalidAccessKeyId.NotFound、NoPermission、NotApplicable）原样带出去，面板上能看出是凭证、权限还是账号类型的问题。
// 带 sourceCode 的错误由 quota.mjs 放行；其余交给它按网络 / 超时 / 解析归类。
const reject = (code) => Object.assign(new Error(code), { sourceCode: code });

const time = (text) => {
  const parsed = typeof text === "string" ? Date.parse(text) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const localDate = (ms) => {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

// 账期按北京时间算（阿里云中国站的账单日期就是北京时间）：cycle 形如 2026-12，date 形如 2026-12-24。
const SHANGHAI_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
function billingPeriod(at) {
  const date = SHANGHAI_DATE.format(new Date(at));
  return { cycle: date.slice(0, 7), date };
}

// 消费（2026-12-24 实测）：应付 = 原价 − 优惠（PretaxGrossAmount − InvoiceDiscount），只算百炼的产品（ProductCode 以 sfm 开头）。
// 「今日」来自当天的实例账单（QueryInstanceBill + Granularity=DAILY + BillingDate），「本月」来自账单总览（QueryBillOverview）。
// 账单项的 InstanceID 是分号分隔的串，第 3 段是模型名，据此把今日消费按模型拆开；拆不出的记到 model 为 null 的那一项。
// 账单里还有账号 ID、昵称等：这里只取金额与模型名，别的一律不带出去。
const BAILIAN_PRODUCT = /^sfm/i;
const PAGE_SIZE = 300;
const spentOf = (item) => {
  const gross = number(item?.PretaxGrossAmount);
  return gross == null ? null : Math.max(0, gross - (number(item?.InvoiceDiscount) ?? 0));
};
const modelOf = (item) => {
  const parts = typeof item?.InstanceID === "string" ? item.InstanceID.split(";") : [];
  const model = parts[2] ?? "";
  return parts.length >= 4 && /^[\w.:-]{1,64}$/.test(model) ? model : null;
};
function spendOf(todayJson, monthJson) {
  const items = (json) => (Array.isArray(json?.Data?.Items?.Item) ? json.Data.Items.Item : []).filter((item) => BAILIAN_PRODUCT.test(String(item?.ProductCode ?? "")));
  // 查询成功、带账单列表、但一条百炼账单都没有 = 没花钱，是 0；查询失败（json 为 null，如子账号没有账单权限）或返回里
  // 连账单列表都没有（读不懂）才是 null，显示成「—」。
  const answered = (json) => Array.isArray(json?.Data?.Items?.Item);
  const sum = (list, succeeded) => {
    let total = 0;
    let any = false;
    for (const item of list) {
      const spent = spentOf(item);
      if (spent != null) { total += spent; any = true; }
    }
    return any ? total : succeeded && !list.length ? 0 : null;
  };
  const todayItems = items(todayJson);
  const byModel = new Map();
  for (const item of todayItems) {
    const spent = spentOf(item);
    if (spent == null) continue;
    const model = modelOf(item);
    byModel.set(model, (byModel.get(model) ?? 0) + spent);
  }
  const today = sum(todayItems, answered(todayJson));
  const month = sum(items(monthJson), answered(monthJson));
  if (today == null && month == null) return null;
  return {
    today,
    month,
    // 账单条数超过一页时只算到了前 300 条，数字偏小
    truncated: [todayJson, monthJson].some((json) => (number(json?.Data?.TotalCount) ?? 0) > PAGE_SIZE),
    models: [...byModel].map(([model, amount]) => ({ model, amount })).sort((a, b) => b.amount - a.amount),
  };
}
// 查不到的那一项写「—」，不写 ¥0.00：失败不是没花钱。
const spent = (currency, value) => (value == null ? "—" : money(currency, value));
const spendText = (spend, currency) => (spend ? ` · 今日 ${spent(currency, spend.today)} · 本月 ${spent(currency, spend.month)}` : "");
const spendTextEn = (spend, currency) => (spend ? ` · today ${spent(currency, spend.today)} · this month ${spent(currency, spend.month)}` : "");

// 生效中的代金券：状态 Available、还有余额、还没过期。返回 { total, count, expiresAt, coupons }；一张都没有时为 null。
// 余额是 0 的券不算：不然一张用光的券会把大字写成「代金券 ¥0.00」，明明账户里还有现金余额。
function liveCoupons(json, fetchedAt) {
  const list = (Array.isArray(json?.Data?.CashCoupon) ? json.Data.CashCoupon : [])
    .map((coupon) => {
      const balance = number(coupon?.Balance);
      const expiresAt = time(coupon?.ExpiryTime);
      return coupon?.Status === "Available" && balance != null && balance > 0 && (expiresAt == null || expiresAt > fetchedAt)
        ? { id: coupon.CashCouponId ?? null, nominal: number(coupon.NominalValue), balance, expiresAt, products: typeof coupon.ApplicableProducts === "string" ? coupon.ApplicableProducts : null, note: typeof coupon.Description === "string" ? coupon.Description : null }
        : null;
    })
    .filter(Boolean);
  if (!list.length) return null;
  const dates = list.map((coupon) => coupon.expiresAt).filter((at) => at != null);
  return {
    total: list.reduce((sum, coupon) => sum + coupon.balance, 0),
    count: list.length,
    // 没有任何一张写了到期时间时为 null
    expiresAt: dates.length ? Math.min(...dates) : null,
    coupons: list,
  };
}

const provider = {
  id: "aliyun",
  label: "阿里云百炼",
  kind: "balance",
  // 凭证是插件设置里的一对 AccessKey（ID + Secret），与 provider 规则里的模型 Key 无关。
  settingsKey: "aliyunAccessKeyId",
  credentialKeys: ["aliyunAccessKeyId", "aliyunAccessKeySecret"],
  // 一次刷新要打四个接口，而余额和账单本来变得就慢：两分钟一次足够。
  ttlMs: 120_000,
  url: () => ENDPOINT,
  // 百炼 / 通义千问的 provider：providerId 或 templateId 里带 alibaba / aliyun / dashscope / bailian / model-studio，或 baseUrl 在 dashscope(.aliyuncs.com / -intl) 上。
  matches: ({ providerId, templateId, baseUrl }) =>
    /alibaba|aliyun|dashscope|bailian|model-studio/i.test(`${providerId ?? ""} ${templateId ?? ""}`) || /^dashscope(-intl)?\.aliyuncs\.com$/.test(hostOf(baseUrl)),
  // 四个请求：余额查不到就按失败处理（错误码原样带出）；代金券、今日账单、本月总览任何一个查不到都不影响余额——
  // 有的子账号没有对应的权限，而且余额本身已经说明问题了。now 是函数（quota.mjs 传进来的，与其它 provider 一致）。
  async fetchJson({ fetch: fetchImpl, key, hint, timeoutMs, now = Date.now }) {
    const credential = { accessKeyId: key, accessKeySecret: hint?.secret ?? "" };
    const getJson = async (action, params) => {
      const response = await fetchImpl(signedCall(action, { ...credential, now: now() }, ENDPOINT, params), { signal: AbortSignal.timeout(timeoutMs) });
      let json = null;
      try {
        json = await response.json();
      } catch {}
      if (response.ok && json?.Success !== false) return json;
      const code = typeof json?.Code === "string" && json.Code !== "200" && json.Code !== "Success" ? json.Code : "";
      throw /^[A-Za-z0-9._-]{1,64}$/.test(code) ? reject(code) : new Error(`http-${response.status}`);
    };
    const balance = await getJson("QueryAccountBalance");
    const { cycle, date } = billingPeriod(now());
    const optional = async (action, params) => { try { return await getJson(action, params); } catch { return null; } };
    const [coupons, today, month] = await Promise.all([
      optional("QueryCashCoupons"),
      optional("QueryInstanceBill", { BillingCycle: cycle, BillingDate: date, Granularity: "DAILY", PageNum: "1", PageSize: String(PAGE_SIZE) }),
      optional("QueryBillOverview", { BillingCycle: cycle }),
    ]);
    return { balance, coupons, today, month };
  },
  // 有生效中的代金券时，卡片的大字是代金券余额（它才是这个账号真正能花的钱），拆分里写现金、信控、张数与最近一次到期；
  // 没有代金券时与之前一样显示可用额度。查得到账单时再带上今日 / 本月消费。拆分里缺的项写「—」，不硬凑成 0。
  parse(json, { fetchedAt }) {
    const balance = json?.balance ?? json;
    if (balance?.Success === false) return null;
    const data = balance?.Data;
    const value = number(data?.AvailableAmount);
    if (value == null) return null;
    const currency = typeof data.Currency === "string" ? data.Currency : "";
    const cash = number(data.AvailableCashAmount);
    const credit = number(data.CreditAmount);
    const cashText = cash == null ? "—" : money(currency, cash);
    const creditText = credit == null ? "—" : money(currency, credit);
    const available = money(currency, value);
    const spend = spendOf(json?.today, json?.month);
    const spent = spendText(spend, currency);
    const spentEn = spendTextEn(spend, currency);
    const spendData = spend ? { spend: { today: spend.today, month: spend.month, truncated: spend.truncated, models: spend.models } } : {};
    const live = liveCoupons(json?.coupons, fetchedAt);
    if (!live) {
      return okResult(provider, {
        display: { zh: available, en: available },
        detail: {
          zh: `余额 ${available}（现金 ${cashText} · 信控 ${creditText}${spent}）`,
          en: `Balance ${available} (cash ${cashText} · credit ${creditText}${spentEn})`,
        },
        balance: { currency, total: value, cash, credit, ...spendData },
      }, fetchedAt);
    }
    const voucher = money(currency, live.total);
    const days = live.expiresAt == null ? null : Math.max(1, Math.ceil((live.expiresAt - fetchedAt) / DAY_MS));
    const soon = days != null && days <= EXPIRING_SOON_DAYS;
    const count = live.count > 1 ? ` · ${live.count} 张` : "";
    const countEn = live.count > 1 ? ` · ${live.count} coupons` : "";
    const expiry = live.expiresAt == null ? "" : ` · ${localDate(live.expiresAt)} 到期${soon ? `，只剩 ${days} 天` : ""}`;
    const expiryEn = live.expiresAt == null ? "" : ` · expires ${localDate(live.expiresAt)}${soon ? `, ${days} days left` : ""}`;
    return okResult(provider, {
      display: { zh: `代金券 ${voucher}`, en: `Voucher ${voucher}` },
      detail: {
        zh: `代金券 ${voucher}（现金 ${cashText} · 信控 ${creditText}${count}${expiry}${spent}）`,
        en: `Voucher ${voucher} (cash ${cashText} · credit ${creditText}${countEn}${expiryEn}${spentEn})`,
      },
      balance: { currency, total: value, cash, credit, voucher: live.total, voucherExpiresAt: live.expiresAt, vouchers: live.coupons, ...spendData },
    }, fetchedAt);
  },
};

export default provider;
