import assert from "node:assert/strict";
import { test } from "node:test";
import aliyun, { signRequest, signedBalanceUrl } from "../plugins/zcode-usage-meter/scripts/providers/aliyun.mjs";
import deepseek from "../plugins/zcode-usage-meter/scripts/providers/deepseek.mjs";
import glmPlan from "../plugins/zcode-usage-meter/scripts/providers/glm-plan.mjs";
import opencodeGo from "../plugins/zcode-usage-meter/scripts/providers/opencode-go.mjs";
import magpie from "../plugins/zcode-usage-meter/scripts/providers/magpie.mjs";

const at = { fetchedAt: 1 };
const balance = (currency, total, granted = "0.00", toppedUp = total) => ({ currency, total_balance: total, granted_balance: granted, topped_up_balance: toppedUp });

// fox 插件 2026-10-16 实测的套餐响应形状。
const glmFlat = {
  code: 200, success: true,
  data: { level: "lite", limits: [
    { type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 2000, currentValue: 0, remaining: 2000, percentage: 0 },
    { type: "CREDIT_LIMIT", unit: 6, number: 1, usage: 2000, currentValue: 1841, remaining: 158, percentage: 92, nextResetTime: 1792656212983 },
  ] },
};
const glmLegacy = { code: 200, data: { limits: [
  { name: "TOKENS_LIMIT", TOKENS_LIMIT: { percentage: 40, remaining: 600, total: 1000, nextResetTime: 1792656212983 } },
] } };
// 2026-12-17 本机实测的 OpenCode Go 响应形状。
const goUsage = { usage: {
  rolling: { status: "ok", percent: 13, resetsAt: "2026-12-17T11:48:43.000Z" },
  weekly: { status: "ok", percent: 74, resetsAt: "2026-12-21T00:00:00.000Z" },
  monthly: { status: "ok", percent: 71, resetsAt: "2026-12-29T09:30:52.000Z" },
} };

test("DeepSeek picks CNY and exposes the balance as numbers", () => {
  const result = deepseek.parse({ is_available: true, balance_infos: [balance("USD", "1.10"), balance("CNY", "0.61")] }, at);
  assert.equal(result.ok, true);
  assert.equal(result.source, "deepseek");
  assert.equal(result.kind, "balance");
  assert.deepEqual(result.display, { zh: "¥0.61", en: "¥0.61" });
  assert.deepEqual(result.balance, { currency: "CNY", total: 0.61, granted: 0, toppedUp: 0.61 });
  assert.equal(result.windows, undefined);
});

test("DeepSeek reports a real zero balance instead of a failure", () => {
  const result = deepseek.parse({ balance_infos: [balance("CNY", "0.00", "0.00", "0.00")] }, at);
  assert.equal(result.ok, true);
  assert.equal(result.display.zh, "¥0.00");
  assert.match(result.detail.zh, /¥0\.00/);
});

test("DeepSeek returns null for an unusable payload and compacts large balances", () => {
  assert.equal(deepseek.parse({ balance_infos: [] }, at), null);
  assert.equal(deepseek.parse({}, at), null);
  assert.equal(deepseek.parse(null, at), null);
  assert.equal(deepseek.parse({ balance_infos: [balance("CNY", "1234.50")] }, at).display.zh, "¥1.2k");
});

test("DeepSeek matches by template, provider id or official host", () => {
  assert.equal(deepseek.matches({ providerId: "x", templateId: "deepseek", baseUrl: null }), true);
  assert.equal(deepseek.matches({ providerId: "deepseek", templateId: null, baseUrl: null }), true);
  assert.equal(deepseek.matches({ providerId: "new-provider-1", templateId: null, baseUrl: "https://api.deepseek.com/beta" }), true);
  assert.equal(deepseek.matches({ providerId: "new-provider-6", templateId: null, baseUrl: "https://gateway.example.com/a2api" }), false);
  assert.equal(deepseek.url(null), "https://api.deepseek.com/user/balance");
  assert.equal(deepseek.url({ baseUrl: "https://api.deepseek.com/beta" }), "https://api.deepseek.com/user/balance");
});

test("GLM plan parses the flat window shape and leads with the tightest window", () => {
  const result = glmPlan.parse(glmFlat, at);
  assert.equal(result.kind, "quota");
  // GLM 的窗口虽然也带积分数量和单位，但不是「积分账号」（credits 由 magpie 来源标，见 result.mjs）：两个上限窗口各画各的圆环
  assert.deepEqual(result.windows, [
    { label: { zh: "5小时", en: "5-hour" }, short: { zh: "5h", en: "5h" }, percentUsed: 0, percentRemaining: 1, remaining: 2000, total: 2000, resetAt: null, unit: "credits", credits: false, stock: false },
    { label: { zh: "本周", en: "weekly" }, short: { zh: "周", en: "wk" }, percentUsed: 92, percentRemaining: 0.079, remaining: 158, total: 2000, resetAt: 1792656212983, unit: "credits", credits: false, stock: false },
  ]);
  assert.deepEqual(result.display, { zh: "周余8%", en: "wk 8% left" });
  assert.match(result.detail.zh, /^5小时 剩余100% · 本周 剩余8%$/);
  assert.match(result.detail.en, /^5-hour 100% left · weekly 8% left$/);
});

test("GLM plan accepts the legacy nested shape and rejects error payloads", () => {
  const result = glmPlan.parse(glmLegacy, at);
  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0].label.zh, "TOKENS_LIMIT");
  assert.equal(result.windows[0].percentUsed, 40);
  assert.equal(result.windows[0].percentRemaining, 0.6);
  assert.equal(result.windows[0].resetAt, 1792656212983);
  assert.deepEqual(result.display, { zh: "TOKENS_LIMIT余60%", en: "TOKENS_LIMIT 60% left" });
  assert.equal(glmPlan.parse({ code: 401, msg: "令牌已过期" }, at), null);
  assert.equal(glmPlan.parse({ code: 200, data: { limits: [] } }, at), null);
  assert.equal(glmPlan.parse(null, at), null);
});

test("GLM plan matches account providers, GLM templates and official hosts only", () => {
  assert.equal(glmPlan.matches({ providerId: "account:bigmodel-individual-coding-plan", templateId: null, baseUrl: null }), true);
  assert.equal(glmPlan.matches({ providerId: "account:zai-cn-plan", templateId: null, baseUrl: null }), true);
  assert.equal(glmPlan.matches({ providerId: "new-provider-1", templateId: "zhipu-glm", baseUrl: null }), true);
  assert.equal(glmPlan.matches({ providerId: "new-provider-2", templateId: null, baseUrl: "https://api.z.ai/api/paas/v4" }), true);
  assert.equal(glmPlan.matches({ providerId: "new-provider-6", templateId: null, baseUrl: "https://relay.example.com/v1" }), false);
  assert.equal(glmPlan.url(null), "https://open.bigmodel.cn/api/monitor/usage/quota/limit");
  assert.equal(glmPlan.url({ baseUrl: "https://api.z.ai/api/paas/v4" }), "https://api.z.ai/api/monitor/usage/quota/limit");
});

test("OpenCode Go parses rolling, weekly and monthly windows", () => {
  const result = opencodeGo.parse(goUsage, at);
  assert.equal(result.kind, "quota");
  assert.deepEqual(result.windows.map((window) => [window.label.zh, window.label.en, window.percentUsed, window.percentRemaining]), [
    ["滚动", "rolling", 13, 0.87], ["周", "weekly", 74, 0.26], ["月", "monthly", 71, 0.29],
  ]);
  assert.equal(result.windows[1].resetAt, Date.parse("2026-12-21T00:00:00.000Z"));
  assert.deepEqual(result.display, { zh: "Go余26%", en: "Go 26% left" });
  assert.match(result.detail.zh, /^滚动 剩余87% · 周 剩余26% · 月 剩余29%$/);
  assert.equal(opencodeGo.parse({ usage: {} }, at), null);
  assert.equal(opencodeGo.parse(null, at), null);
});

test("OpenCode Go matches its template, provider id or host", () => {
  assert.equal(opencodeGo.matches({ providerId: "opencode-go-messages", templateId: "opencode-go-messages", baseUrl: null }), true);
  assert.equal(opencodeGo.matches({ providerId: "relay", templateId: null, baseUrl: "https://opencode.ai/zen/go/v1" }), true);
  assert.equal(opencodeGo.matches({ providerId: "deepseek", templateId: "deepseek", baseUrl: null }), false);
  assert.equal(opencodeGo.url(null), "https://opencode.ai/zen/go/v1/usage");
});

test("every provider declares its identity, settings key and TTL", () => {
  assert.deepEqual([deepseek, glmPlan, opencodeGo, aliyun].map((provider) => [provider.id, provider.settingsKey, provider.ttlMs, provider.kind]), [
    ["deepseek", "deepseekApiKey", 30_000, "balance"],
    ["glm-plan", "bigmodelApiKey", 60_000, "quota"],
    ["opencode-go", "opencodeGoApiKey", 300_000, "quota"],
    ["aliyun", "aliyunAccessKeyId", 120_000, "balance"],
  ]);
  // 只有阿里云的凭证是一对（AccessKey ID + Secret），而且只认插件设置
  assert.deepEqual([deepseek, glmPlan, opencodeGo].map((provider) => provider.credentialKeys), [undefined, undefined, undefined]);
  assert.deepEqual(aliyun.credentialKeys, ["aliyunAccessKeyId", "aliyunAccessKeySecret"]);
});

test("the Alibaba Cloud request signature matches the documented example", () => {
  // 阿里云「签名机制」文档里的公开示例（AccessKeyId testid、Secret testsecret）及其给出的签名
  const { canonical, signature } = signRequest({
    Action: "DescribeRegions", Format: "XML", Version: "2014-05-26", AccessKeyId: "testid", SignatureMethod: "HMAC-SHA1", SignatureVersion: "1.0",
    SignatureNonce: "3ee8c1b8-83d3-44af-a94f-4e0ad82fd6cf", Timestamp: "2016-02-23T12:46:24Z",
  }, "testsecret");
  assert.equal(canonical, "AccessKeyId=testid&Action=DescribeRegions&Format=XML&SignatureMethod=HMAC-SHA1&SignatureNonce=3ee8c1b8-83d3-44af-a94f-4e0ad82fd6cf&SignatureVersion=1.0&Timestamp=2016-02-23T12%3A46%3A24Z&Version=2014-05-26");
  assert.equal(signature, "OLeaidS1JvxuMvnyHOwuJ+uX5qY=");
  // percentEncode：encodeURIComponent 之外再把 * ! ' ( ) 编掉，~ 留着
  const special = signRequest({ Name: "a*b!c'd(e)f~g h", SignatureNonce: "x" }, "s");
  assert.equal(special.canonical, "Name=a%2Ab%21c%27d%28e%29f~g%20h&SignatureNonce=x");
});

test("the balance request carries the AccessKey ID and the signature, never the secret", () => {
  const url = new URL(signedBalanceUrl({ accessKeyId: "LTAI_example", accessKeySecret: "secret with*specials", now: Date.parse("2026-12-24T08:00:00.123Z"), nonce: "nonce-1" }));
  assert.equal(`${url.origin}${url.pathname}`, "https://business.aliyuncs.com/");
  const params = Object.fromEntries(url.searchParams);
  assert.deepEqual(Object.keys(params).sort(), ["AccessKeyId", "Action", "Format", "Signature", "SignatureMethod", "SignatureNonce", "SignatureVersion", "Timestamp", "Version"]);
  assert.deepEqual([params.Action, params.Version, params.Format, params.AccessKeyId, params.SignatureMethod, params.SignatureVersion, params.SignatureNonce, params.Timestamp],
    ["QueryAccountBalance", "2017-12-14", "JSON", "LTAI_example", "HMAC-SHA1", "1.0", "nonce-1", "2026-12-24T08:00:00Z"]);
  // Secret 只参与计算签名，不出现在地址里
  assert.ok(!url.href.includes("secret") && !url.href.includes("specials"), url.href);
  // 服务端用同一组参数复算签名来验证：这里同样复算一遍
  const signed = Object.fromEntries(Object.entries(params).filter(([name]) => name !== "Signature"));
  assert.equal(params.Signature, signRequest(signed, "secret with*specials").signature);
  // 每次调用换一个 nonce
  assert.notEqual(signedBalanceUrl({ accessKeyId: "LTAI_example", accessKeySecret: "s", now: 0 }), signedBalanceUrl({ accessKeyId: "LTAI_example", accessKeySecret: "s", now: 0 }));
});

test("Alibaba Cloud Model Studio is matched by its provider id, template or dashscope host", () => {
  assert.equal(aliyun.matches({ providerId: "qwen-alibaba-model-studio-cn", templateId: "qwen-alibaba-model-studio-cn", baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic" }), true);
  assert.equal(aliyun.matches({ providerId: "bailian", templateId: null, baseUrl: null }), true);
  assert.equal(aliyun.matches({ providerId: "relay", templateId: null, baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" }), true);
  assert.equal(aliyun.matches({ providerId: "relay", templateId: null, baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" }), true);
  assert.equal(aliyun.matches({ providerId: "deepseek", templateId: "deepseek", baseUrl: null }), false);
  // 本地跑的 qwen 模型不是百炼
  assert.equal(aliyun.matches({ providerId: "qwen-local", templateId: "ollama", baseUrl: "http://127.0.0.1:11434" }), false);
  assert.equal(aliyun.url(), "https://business.aliyuncs.com/");
});

test("the Alibaba balance is the available amount, with cash and credit as the breakdown", () => {
  const result = aliyun.parse({ Code: "200", Success: true, Data: { AvailableAmount: "88.50", AvailableCashAmount: "88.50", CreditAmount: "0.00", Currency: "CNY" } }, at);
  assert.deepEqual([result.ok, result.source, result.kind, result.display], [true, "aliyun", "balance", { zh: "¥88.50", en: "¥88.50" }]);
  assert.deepEqual(result.balance, { currency: "CNY", total: 88.5, cash: 88.5, credit: 0 });
  assert.equal(result.detail.zh, "余额 ¥88.50（现金 ¥88.50 · 信控 ¥0.00）");
  assert.equal(result.detail.en, "Balance ¥88.50 (cash ¥88.50 · credit ¥0.00)");
  // 拆分项缺失：写「—」而不是 0；大额走紧凑写法
  const bare = aliyun.parse({ Data: { AvailableAmount: "12", Currency: "USD" } }, at);
  assert.equal(bare.detail.zh, "余额 $12.00（现金 — · 信控 —）");
  assert.equal(aliyun.parse({ Data: { AvailableAmount: "10000.00", Currency: "CNY" } }, at).display.zh, "¥10k");
  // 没有可用额度：解析失败，绝不显示成 ¥0.00
  assert.equal(aliyun.parse({ Code: "200", Success: true, Data: { Currency: "CNY" } }, at), null);
  assert.equal(aliyun.parse({ Code: "200", Success: false, Data: { AvailableAmount: "1.00" } }, at), null);
  assert.equal(aliyun.parse(null, at), null);
});

test("Alibaba error codes are passed through for the panel to show", async () => {
  const attempt = async (payload, status) => {
    const fetch = async () => new Response(JSON.stringify(payload), { status });
    try {
      return await aliyun.fetchJson({ fetch, key: "LTAI_example", hint: { secret: "s" }, timeoutMs: 500, now: Date.now });
    } catch (error) {
      return error;
    }
  };
  // 2026-12-24 不带凭证实测的回应：HTTP 404 + InvalidAccessKeyId.NotFound
  const missing = await attempt({ RequestId: "r", Message: "Specified access key is not found.", Code: "InvalidAccessKeyId.NotFound" }, 404);
  assert.deepEqual([missing.message, missing.sourceCode], ["InvalidAccessKeyId.NotFound", "InvalidAccessKeyId.NotFound"]);
  // HTTP 200 但 Success 为 false：同样按错误码
  assert.equal((await attempt({ Code: "NoPermission", Message: "You are not authorized", Success: false }, 200)).message, "NoPermission");
  // 没有可用的 Code、或 Code 里不是标识符字符：按状态码
  assert.equal((await attempt({ Message: "Something broke" }, 500)).message, "http-500");
  assert.equal((await attempt({ Code: "<b>oops</b>" }, 500)).message, "http-500");
  // 成功的 JSON 原样交给 parse（没有 Success 字段也算成功）：余额、代金券、今日账单、本月总览各一个对象
  const ok = { Code: "200", Data: { AvailableAmount: "1.00" } };
  assert.deepEqual(await attempt(ok, 200), { balance: ok, coupons: ok, today: ok, month: ok });
  // 发请求用的就是带签名的地址，不带 Authorization 头；先查余额，再并行查代金券、今日账单、本月总览
  const seen = [];
  await aliyun.fetchJson({ fetch: async (url, init) => { seen.push({ url, init }); return new Response("{}", { status: 200 }); }, key: "LTAI_example", hint: { secret: "s" }, timeoutMs: 500, now: Date.now });
  assert.deepEqual(seen.map((call) => new URL(call.url).searchParams.get("Action")), ["QueryAccountBalance", "QueryCashCoupons", "QueryInstanceBill", "QueryBillOverview"]);
  assert.ok(seen.every((call) => call.url.startsWith("https://business.aliyuncs.com/?") && call.url.includes("Signature=")));
  assert.deepEqual(Object.keys(seen[0].init), ["signal"]);
  // 不传 now 也行：默认值得是时钟函数本身（写成 Date.now() 的话，第一个请求还没发就炸）
  await assert.doesNotReject(aliyun.fetchJson({ fetch: async () => new Response("{}", { status: 200 }), key: "LTAI_example", hint: { secret: "s" }, timeoutMs: 500 }));
});

test("a failing coupon or bill lookup does not take the balance down with it", async () => {
  const actions = [];
  const balance = { Code: "200", Success: true, Data: { AvailableAmount: "5.00", Currency: "CNY" } };
  const fetch = async (url) => {
    actions.push(new URL(url).searchParams.get("Action"));
    return actions.length === 1 ? new Response(JSON.stringify(balance), { status: 200 }) : new Response(JSON.stringify({ Code: "NoPermission", Message: "not allowed" }), { status: 403 });
  };
  const json = await aliyun.fetchJson({ fetch, key: "LTAI_example", hint: { secret: "s" }, timeoutMs: 500, now: Date.now });
  assert.deepEqual(actions, ["QueryAccountBalance", "QueryCashCoupons", "QueryInstanceBill", "QueryBillOverview"]);
  assert.deepEqual(json, { balance, coupons: null, today: null, month: null });
  assert.equal(aliyun.parse(json, at).display.zh, "¥5.00");
});

test("today's and this month's Bailian spend come from the bills, split by model for today", () => {
  // 2026-12-24 实测形状：实例账单（当天）与账单总览。应付 = 原价 − 优惠；InstanceID 分号分隔，第 3 段是模型名
  const bill = (instance, gross, discount, product = "sfm") => ({ ProductCode: product, InstanceID: instance, PretaxGrossAmount: gross, InvoiceDiscount: discount, PretaxAmount: 0 });
  const today = { Code: "Success", Data: { TotalCount: 3, Items: { Item: [
    bill("989;ws-x;qwen3.8-max;input_token_cache_creation_5m;proxy;0", 3.935625, 0.043291875),
    bill("989;ws-x;qwen3.8-max;output_token;proxy;0", 0.005472, 0.000060192),
    bill("989;ws-x;deepseek-v4.1-flash-1214;input_token_peak;proxy;0", 1.612012, 0.017732132),
  ] } } };
  const month = { Code: "Success", Data: { Items: { Item: [
    { ProductCode: "sfm", ProductName: "大模型服务平台百炼", PretaxGrossAmount: 5.722787, InvoiceDiscount: 0.06295, DeductedByCoupons: 5.659836 },
    { ProductCode: "ecs", ProductName: "云服务器", PretaxGrossAmount: 99, InvoiceDiscount: 0 },
  ] } } };
  const balance = { Code: "200", Success: true, Data: { AvailableAmount: "0.00", AvailableCashAmount: "0.00", CreditAmount: "0.00", Currency: "CNY" } };
  const result = aliyun.parse({ balance, coupons: null, today, month }, { fetchedAt: Date.UTC(2026, 11, 24, 12) });
  // 只算百炼的产品：ecs 的 99 元不计入
  assert.deepEqual([result.balance.spend.today, result.balance.spend.month, result.balance.spend.truncated], [(3.935625 - 0.043291875) + (0.005472 - 0.000060192) + (1.612012 - 0.017732132), 5.722787 - 0.06295, false]);
  assert.deepEqual(result.balance.spend.models.map((item) => [item.model, Number(item.amount.toFixed(6))]), [["qwen3.8-max", 3.897745], ["deepseek-v4.1-flash-1214", 1.59428]]);
  assert.equal(result.detail.zh, "余额 ¥0.00（现金 ¥0.00 · 信控 ¥0.00 · 今日 ¥5.49 · 本月 ¥5.66）");
  assert.equal(result.detail.en, "Balance ¥0.00 (cash ¥0.00 · credit ¥0.00 · today ¥5.49 · this month ¥5.66)");
  // 拆不出模型名的记到 model 为 null 的那一项；没有优惠字段时按 0 算
  const odd = aliyun.parse({ balance, today: { Data: { Items: { Item: [bill("garbage", "2.00"), { ProductCode: "sfm", PretaxGrossAmount: "1.00" }] } } }, month: null }, { fetchedAt: 1 });
  assert.deepEqual(odd.balance.spend, { today: 3, month: null, truncated: false, models: [{ model: null, amount: 3 }] });
  // 账单接口都没查到：不带消费
  assert.equal(aliyun.parse({ balance, coupons: null, today: null, month: null }, { fetchedAt: 1 }).balance.spend, undefined);
  // 查询成功但今天还没有账单（2026-12-25 上午实测：Success=true、TotalCount=0、Items=[]）：今日是 0
  const quiet = aliyun.parse({ balance, coupons: null, today: { Success: true, Code: "Success", Data: { TotalCount: 0, Items: { Item: [] } } }, month }, { fetchedAt: 1 });
  assert.deepEqual([quiet.balance.spend.today, quiet.balance.spend.models], [0, []]);
  assert.match(quiet.detail.zh, /今日 ¥0\.00 · 本月 ¥5\.66）$/);
  // 今日账单查不到（如子账号没有账单权限）、本月查得到：今日写「—」。查询失败不是没花钱，不能写成 ¥0.00
  const half = aliyun.parse({ balance, coupons: null, today: null, month }, { fetchedAt: 1 });
  assert.equal(half.detail.zh, "余额 ¥0.00（现金 ¥0.00 · 信控 ¥0.00 · 今日 — · 本月 ¥5.66）");
  assert.equal(half.detail.en, "Balance ¥0.00 (cash ¥0.00 · credit ¥0.00 · today — · this month ¥5.66)");
  // 返回成功但没有账单列表结构（读不懂）：两项都算未知，不带消费
  assert.equal(aliyun.parse({ balance, coupons: null, today: { Success: true, Data: { AvailableAmount: "1.00" } }, month: { Success: true } }, { fetchedAt: 1 }).balance.spend, undefined);
  // 条数超过一页时标出来
  const many = aliyun.parse({ balance, today: { Data: { TotalCount: 400, Items: { Item: [bill("a;b;c;d", 1, 0)] } } }, month: null }, { fetchedAt: 1 });
  assert.equal(many.balance.spend.truncated, true);
});

test("the bill queries use Beijing time for the billing date", async () => {
  const dates = [];
  const fetch = async (url) => {
    const params = new URL(url).searchParams;
    if (params.get("Action") === "QueryAccountBalance") return new Response(JSON.stringify({ Code: "200", Data: { AvailableAmount: "1.00", Currency: "CNY" } }), { status: 200 });
    dates.push([params.get("Action"), params.get("BillingCycle"), params.get("BillingDate")]);
    return new Response(JSON.stringify({ Code: "Success", Data: { Items: { Item: [] } } }), { status: 200 });
  };
  // UTC 16:30 已是北京的第二天：账期与日期都按北京时间的 12-25 算（代金券查询不带账期）
  await aliyun.fetchJson({ fetch, key: "LTAI_example", hint: { secret: "s" }, timeoutMs: 500, now: () => Date.UTC(2026, 11, 24, 16, 30) });
  assert.deepEqual(dates, [["QueryCashCoupons", null, null], ["QueryInstanceBill", "2026-12", "2026-12-25"], ["QueryBillOverview", "2026-12", null]]);
});

test("vouchers are shown instead of a zero cash balance, with their expiry", () => {
  // 2026-12-24 实测：账户余额 0，云工开物学生代金券面额 300、剩 294.34。到期时间取正午，各时区下日期都一样
  const balance = { Code: "200", Success: true, Data: { AvailableAmount: "0.00", AvailableCashAmount: "0.00", CreditAmount: "0.00", Currency: "CNY" } };
  const coupons = { Code: "Success", Success: true, Data: { CashCoupon: [
    { CashCouponId: 1, NominalValue: "300.00", Balance: "294.34", Status: "Available", EffectiveTime: "2026-12-19T02:00:00Z", ExpiryTime: "2027-12-19T12:00:00Z", ApplicableProducts: "通用（不适用商品名单除外）", Description: "阿里云云工开物学生专属代金券" },
  ] } };
  const day = { fetchedAt: Date.UTC(2026, 11, 24, 12) };
  const result = aliyun.parse({ balance, coupons }, day);
  assert.deepEqual([result.display, result.detail], [
    { zh: "代金券 ¥294.34", en: "Voucher ¥294.34" },
    { zh: "代金券 ¥294.34（现金 ¥0.00 · 信控 ¥0.00 · 2027-12-19 到期）", en: "Voucher ¥294.34 (cash ¥0.00 · credit ¥0.00 · expires 2027-12-19)" },
  ]);
  assert.deepEqual([result.balance.voucher, result.balance.total, result.balance.voucherExpiresAt, result.balance.vouchers], [294.34, 0, Date.parse("2027-12-19T12:00:00Z"), [
    { id: 1, nominal: 300, balance: 294.34, expiresAt: Date.parse("2027-12-19T12:00:00Z"), products: "通用（不适用商品名单除外）", note: "阿里云云工开物学生专属代金券" },
  ]]);
  // 过期的、作废的、没写余额的都不算：没有可用的代金券时回到「余额」写法
  const stale = { Data: { CashCoupon: [
    { NominalValue: "100.00", Balance: "100.00", Status: "Available", ExpiryTime: "2026-12-01T00:00:00Z" },
    { NominalValue: "50.00", Balance: "50.00", Status: "Expired", ExpiryTime: "2027-01-01T00:00:00Z" },
    { NominalValue: "20.00", Balance: "20.00", Status: "Cancelled" },
    { NominalValue: "10.00", Status: "Available", ExpiryTime: "2028-01-01T00:00:00Z" },
  ] } };
  assert.deepEqual([aliyun.parse({ balance, coupons: stale }, day).display.zh, aliyun.parse({ balance, coupons: null }, day).display.zh, aliyun.parse(balance, day).display.zh], ["¥0.00", "¥0.00", "¥0.00"]);
  // 余额是 0 的券不算：不然一张用光的券会把大字写成「代金券 ¥0.00」并标成用完，明明账户里还有现金余额
  const cash = { Code: "200", Success: true, Data: { AvailableAmount: "500.00", AvailableCashAmount: "500.00", CreditAmount: "0.00", Currency: "CNY" } };
  const usedUp = aliyun.parse({ balance: cash, coupons: { Data: { CashCoupon: [{ NominalValue: "100.00", Balance: "0", Status: "Available", ExpiryTime: "2027-01-01T00:00:00Z" }] } } }, day);
  assert.deepEqual([usedUp.display.zh, usedUp.balance.voucher, usedUp.balance.total], ["¥500.00", undefined, 500]);
  // 多张：余额相加、写明张数、取最近的一次到期；30 天内到期时写明还剩几天
  const many = { Data: { CashCoupon: [
    { NominalValue: "100.00", Balance: "40.00", Status: "Available", ExpiryTime: "2027-01-10T12:00:00Z" },
    { NominalValue: "50.00", Balance: "12.50", Status: "Available", ExpiryTime: "2027-06-30T12:00:00Z" },
  ] } };
  const several = aliyun.parse({ balance, coupons: many }, day);
  assert.equal(several.detail.zh, "代金券 ¥52.50（现金 ¥0.00 · 信控 ¥0.00 · 2 张 · 2027-01-10 到期，只剩 17 天）");
  assert.equal(several.detail.en, "Voucher ¥52.50 (cash ¥0.00 · credit ¥0.00 · 2 coupons · expires 2027-01-10, 17 days left)");
  // 没写到期时间的代金券也算，只是不写到期
  const undated = aliyun.parse({ balance, coupons: { Data: { CashCoupon: [{ Balance: "8.00", Status: "Available" }] } } }, day);
  assert.equal(undated.detail.zh, "代金券 ¥8.00（现金 ¥0.00 · 信控 ¥0.00）");
  assert.equal(undated.balance.voucherExpiresAt, null);
});

test("missing numeric fields are never turned into zero", () => {
  // 字段缺失不是余额为 0：解析失败就返回 null，绝不能显示 ¥0.00 / 余0% / 余100%
  assert.equal(deepseek.parse({ balance_infos: [{ currency: "CNY", total_balance: null, granted_balance: null, topped_up_balance: null }] }, at), null);
  assert.equal(deepseek.parse({ balance_infos: [{ currency: "CNY", total_balance: "", granted_balance: "0.00", topped_up_balance: "0.00" }] }, at), null);
  assert.equal(opencodeGo.parse({ usage: { rolling: { status: "ok", percent: null, resetsAt: "2026-12-17T11:48:43.000Z" } } }, at), null);
  const glm = glmPlan.parse({ code: 200, data: { limits: [{ type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 2000, currentValue: 200, remaining: null, percentage: 10 }] } }, at);
  assert.equal(glm.windows[0].remaining, null);
  assert.equal(glm.windows[0].percentRemaining, 0.9);
});

test("GLM plan uses the international endpoint for z.ai accounts", () => {
  assert.equal(glmPlan.url({ providerId: "account:zai-cn-plan", baseUrl: null }), "https://api.z.ai/api/monitor/usage/quota/limit");
  assert.equal(glmPlan.url({ providerId: "account:bigmodel-individual-coding-plan", baseUrl: null }), "https://open.bigmodel.cn/api/monitor/usage/quota/limit");
});

// ── 个人版 → 团队版回退 ──
// 团队版的 key 走个人版路径时的响应，以及 getCustomerInfo 里的团队项目（projectType=2）。
const noPlan = { code: 500, msg: "当前用户不存在coding plan" };
const customerInfo = { code: 200, data: { organizations: [
  { organizationId: "org-personal", projects: [{ projectId: "proj_personal", projectType: 1 }] },
  { organizationId: "org-team", projects: [{ projectId: "proj_other", projectType: 1 }, { projectId: "proj_team", projectType: "2" }] },
] } };
const teamLimits = { code: 200, data: { level: "max", limits: [
  { type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 35000, currentValue: 35000, remaining: 0, percentage: 100 },
  { type: "CREDIT_LIMIT", unit: 6, number: 1, usage: 155000, currentValue: 150350, remaining: 4650, percentage: 97 },
] } };

// fetch 桩：按「路径 + 是否带团队请求头」回应，并记下每次请求。
function teamHarness({ personal = glmFlat, customer = customerInfo, team = teamLimits } = {}) {
  const calls = [];
  let clock = 1_700_000_000_000;
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const headers = init.headers;
    calls.push({ url, headers });
    const payload = pathname.endsWith("/getCustomerInfo") ? customer
      : searchParams.has("type") ? (headers["bigmodel-organization"] && headers["bigmodel-project"] ? team : { code: 200, data: {} })
      : personal;
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  const run = (key, hint = {}) => glmPlan.fetchJson({ fetch, key, hint, timeoutMs: 500, now: () => clock });
  return { calls, run, advance: (ms) => { clock += ms; } };
}
const freshKey = () => `team-key-${Math.random()}`; // 项目缓存按 key 记在模块里：每个用例用新的 key

test("a personal plan key is answered by the first request alone", async () => {
  const h = teamHarness();
  const json = await h.run(freshKey());
  assert.deepEqual(glmPlan.parse(json, at).windows.map((window) => window.percentUsed), [0, 92]);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, "https://open.bigmodel.cn/api/monitor/usage/quota/limit");
  assert.deepEqual(Object.keys(h.calls[0].headers), ["Authorization"]);
});

test("a team plan key falls back to the team project and sends both scope headers", async () => {
  const h = teamHarness({ personal: noPlan });
  const key = freshKey();
  const json = await h.run(key);
  const result = glmPlan.parse(json, at);
  assert.deepEqual(result.windows.map((window) => [window.label.zh, window.percentUsed]), [["5小时", 100], ["本周", 97]]);
  // 三次请求：个人版（回「不存在 coding plan」）→ 找团队项目 → 带组织 / 项目头查团队版
  assert.deepEqual(h.calls.map((call) => [call.url, call.headers["bigmodel-organization"], call.headers["bigmodel-project"]]), [
    ["https://open.bigmodel.cn/api/monitor/usage/quota/limit", undefined, undefined],
    ["https://open.bigmodel.cn/api/biz/customer/getCustomerInfo", undefined, undefined],
    ["https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2", "org-team", "proj_team"],
  ]);
  assert.ok(h.calls.every((call) => call.headers.Authorization === `Bearer ${key}`));
});

test("the team project is remembered for 30 minutes: one request per refresh, then looked up again", async () => {
  const h = teamHarness({ personal: noPlan });
  const key = freshKey();
  await h.run(key);
  assert.equal(h.calls.length, 3);
  // 30 分钟内：直接带记下的项目头查团队版。团队版的 key 走个人版路径必然失败，这一次请求省掉
  await h.run(key);
  assert.deepEqual(h.calls.slice(3).map((call) => [call.url, call.headers["bigmodel-project"]]), [
    ["https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2", "proj_team"],
  ]);
  // 过期后重新找项目
  h.advance(30 * 60 * 1000 + 1);
  await h.run(key);
  assert.deepEqual(h.calls.slice(4).map((call) => call.url), [
    "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
    "https://open.bigmodel.cn/api/biz/customer/getCustomerInfo",
    "https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2",
  ]);
});

test("a remembered project that stops answering is dropped and looked up again", async () => {
  const key = freshKey();
  const projects = [];
  let generation = 0;
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    projects.push(init.headers["bigmodel-project"]);
    // 每一轮里「当前项目」换一个名字；只有当前项目名查得出 limits
    const payload = pathname.endsWith("/getCustomerInfo") ? { code: 200, data: { organizations: [{ organizationId: "org-team", projects: [{ projectId: `proj-${generation}`, projectType: "2" }] }] } }
      : searchParams.has("type") ? (init.headers["bigmodel-project"] === `proj-${generation}` ? teamLimits : { code: 200, data: {} })
      : noPlan;
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  const run = () => { generation++; return glmPlan.fetchJson({ fetch, key, hint: {}, timeoutMs: 500, now: () => 1_700_000_000_000 }); };
  // 第一轮：个人版（回「不存在 coding plan」）→ 找项目 → 用 proj-1 查到 limits
  assert.equal(glmPlan.parse(await run(), at).windows.length, 2);
  assert.deepEqual(projects, [undefined, undefined, "proj-1"]);
  // 第二轮：先试记下的 proj-1，已查不出 limits（项目换了）→ 丢掉它 → 个人版 → 重新找 → 用 proj-2 查到
  assert.equal(glmPlan.parse(await run(), at).windows.length, 2);
  assert.deepEqual(projects.slice(3), ["proj-1", undefined, undefined, "proj-2"]);
});

test("without a team project the last response is returned for parse to reject", async () => {
  const none = teamHarness({ personal: noPlan, customer: { code: 200, data: { organizations: [{ organizationId: "org-x", projects: [{ projectId: "proj_personal", projectType: 1 }] }] } } });
  const json = await none.run(freshKey());
  assert.deepEqual(json, noPlan);
  assert.equal(glmPlan.parse(json, at), null);
  // 团队项目存在但团队版也查不出 limits（空的 data:{}）：同样判为没有可用数据
  const empty = teamHarness({ personal: noPlan, team: { code: 200, data: {} } });
  assert.equal(glmPlan.parse(await empty.run(freshKey()), at), null);
  // 只对「不存在 coding plan」这一种回应回退：其它错误码原样返回
  const expired = teamHarness({ personal: { code: 401, msg: "令牌已过期" } });
  assert.equal((await expired.run(freshKey())).code, 401);
  assert.equal(expired.calls.length, 1);
  // 国际站账号的回退也在 api.z.ai 上
  const intl = teamHarness({ personal: noPlan });
  await intl.run(freshKey(), { providerId: "account:zai-cn-plan" });
  assert.ok(intl.calls.every((call) => call.url.startsWith("https://api.z.ai/")));
});

test("HTTP errors inside the fallback surface as http-<status> for quota.mjs to classify", async () => {
  const fetch = async (url) => new Response("nope", { status: 502 });
  await assert.rejects(glmPlan.fetchJson({ fetch, key: freshKey(), hint: {}, timeoutMs: 500, now: () => 0 }), /http-502/);
});

// ── magpie 网关 ──
// 一次响应的形状（2026-12-25 实测，magpie 0.1.7131），账号名换成占位。used / remaining 是百分比，amount / limit 是已用量 / 总量。
const magpieList = () => ({ object: "list", data: [
  { provider: "workbuddy", name: "WorkBuddy", kind: "subscription", plan: "Free plan", user: "A", pin: "workbuddy/aaa", last: true, readAt: "2026-12-25T00:29:37Z", lastServedAt: "2026-12-23T08:28:11Z", windows: [
    { name: "Credits", used: 100, remaining: 0, resetsAt: "2026-12-31T15:59:59Z", display: "500 / 500", amount: 500, limit: 500, unit: "credits", aside: true },
    { name: "Extra credits", used: 94.2, remaining: 5.8, display: "2638 / 2800", amount: 2638, limit: 2800, unit: "credits", aside: true },
    { name: "Total credits", used: 96.51515151515152, remaining: 3.4848484848484844, resetsAt: "2026-12-31T15:59:59Z", display: "3185 / 3300", amount: 3185, limit: 3300, unit: "credits" },
  ] },
  { provider: "workbuddy", name: "WorkBuddy", kind: "subscription", plan: "Free plan", user: "B", pin: "workbuddy/bbb", readAt: "2026-12-25T00:29:37Z", lastServedAt: "2026-12-19T08:16:15Z", windows: [
    { name: "Total credits", used: 40, remaining: 60, resetsAt: "2026-12-31T15:59:59Z", display: "1320 / 3300", amount: 1320, limit: 3300, unit: "credits" },
  ] },
  { provider: "trae-cn", name: "Trae CN", kind: "subscription", plan: "Credits", user: "T", pin: "trae-cn/ccc", readAt: "2026-12-25T00:29:34Z", windows: [
    { name: "Credits", used: 52.78, remaining: 47.22, resetsAt: "2026-12-25T02:52:17Z", display: "1161.21 / 2200", amount: 1161.21, limit: 2200, unit: "credits" },
  ] },
  { provider: "zcode", name: "ZCode", kind: "subscription", plan: "ZCODE GLOBAL BUILD", user: "ZCode", pin: "zcode/ddd", windows: [], error: "this account has no GLM Coding Plan" },
  { provider: "opencode-zen-free", name: "OpenCode Zen Free", kind: "subscription", plan: "OpenCode Zen Free", user: "Signed in", pin: "opencode-zen-free/eee", windows: [] },
] });

test("magpie lists the accounts worth a card and sends ZCode's gateway key when there is one", async () => {
  assert.equal(magpie.multi, true);
  // 既没有额度窗口、也没有读不出的原因的账号（opencode-zen-free）不给卡片。upstream / account 给面板并卡片用：同一上游（workbuddy）的账号画在一张卡里，卡里标账号名
  assert.deepEqual(magpie.accounts(magpieList()), [
    { key: "workbuddy/A", label: "WorkBuddy · A", selector: { provider: "workbuddy", user: "A" }, modelPrefix: "workbuddy", upstream: { id: "workbuddy", label: "WorkBuddy" }, account: "A" },
    { key: "workbuddy/B", label: "WorkBuddy · B", selector: { provider: "workbuddy", user: "B" }, modelPrefix: "workbuddy", upstream: { id: "workbuddy", label: "WorkBuddy" }, account: "B" },
    { key: "trae-cn/T", label: "Trae CN · T", selector: { provider: "trae-cn", user: "T" }, modelPrefix: "trae-cn", upstream: { id: "trae-cn", label: "Trae CN" }, account: "T" },
    { key: "zcode/ZCode", label: "ZCode · ZCode", selector: { provider: "zcode", user: "ZCode" }, modelPrefix: "zcode", upstream: { id: "zcode", label: "ZCode" }, account: "ZCode" },
  ]);
  // 没有账号名时账号一栏退回上游自己的名字，不会是空的
  assert.equal(magpie.accounts({ object: "list", data: [{ provider: "doubao", name: "豆包", user: "", windows: [{ name: "额度", remaining: 50 }] }] })[0].account, "豆包");
  // 认的是 ZCode 里这个 provider 的 id 或模板名；别的本地网关不冒充 magpie
  assert.deepEqual([
    magpie.matches({ providerId: "magpie", templateId: null, baseUrl: null }),
    magpie.matches({ providerId: "relay", templateId: "magpie-gateway", baseUrl: null }),
    magpie.matches({ providerId: "deepseek", templateId: "deepseek", baseUrl: "http://127.0.0.1:3425" }),
  ], [true, true, false]);
  // 读的是网关自己的卡片接口（与 /v1/magpie/quotas 字段相同，另外带每日用量）
  assert.deepEqual([magpie.url({ baseUrl: "http://127.0.0.1:3425" }), magpie.url({ baseUrl: "http://magpie.example:9000/v1" }), magpie.url(null)], [
    "http://127.0.0.1:3425/v1/magpie/quotas/cards", "http://magpie.example:9000/v1/magpie/quotas/cards", "http://127.0.0.1:3425/v1/magpie/quotas/cards",
  ]);
  const seen = [];
  const fetch = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(magpieList()), { status: 200 }); };
  assert.deepEqual(await magpie.fetchJson({ fetch, key: "caller", hint: { baseUrl: "http://127.0.0.1:3425" }, timeoutMs: 500 }), magpieList());
  await magpie.fetchJson({ fetch, key: "", hint: {}, timeoutMs: 500 });
  assert.deepEqual(seen.map((call) => call.init.headers.Authorization), ["Bearer caller", undefined]);
  // 旧一点的网关没有卡片接口（404）：退回 /v1/magpie/quotas，只是少了每日用量。别的状态码不退回
  const fallback = [];
  const older = async (url, init) => { fallback.push(url); return new Response(url.endsWith("/cards") ? "not found" : JSON.stringify(magpieList()), { status: url.endsWith("/cards") ? 404 : 200 }); };
  assert.deepEqual(await magpie.fetchJson({ fetch: older, key: "", hint: { baseUrl: "http://127.0.0.1:3425" }, timeoutMs: 500 }), magpieList());
  assert.deepEqual(fallback, ["http://127.0.0.1:3425/v1/magpie/quotas/cards", "http://127.0.0.1:3425/v1/magpie/quotas"]);
  fallback.length = 0;
  const broken = async (url) => { fallback.push(url); return new Response("nope", { status: 503 }); };
  await magpie.fetchJson({ fetch: broken, key: "", hint: { baseUrl: "http://127.0.0.1:3425" }, timeoutMs: 500 }).catch(() => null);
  assert.deepEqual(fallback, ["http://127.0.0.1:3425/v1/magpie/quotas/cards"]);
  // 网关报错按状态码；连不上是单独一个码；超时原样交给额度服务归类；回的不是 magpie 的形状算解析失败
  const attempt = async (respond) => {
    try { await magpie.fetchJson({ fetch: respond, key: "", hint: {}, timeoutMs: 500 }); return "ok"; }
    catch (error) { return [error.message, error.sourceCode]; }
  };
  assert.deepEqual(await attempt(async () => new Response("nope", { status: 503 })), ["http-503", undefined]);
  assert.deepEqual(await attempt(async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) }); }), ["gateway-unreachable", "gateway-unreachable"]);
  assert.deepEqual(await attempt(async () => { throw Object.assign(new Error("too slow"), { name: "TimeoutError" }); }), ["too slow", undefined]);
  assert.deepEqual(await attempt(async () => new Response(JSON.stringify({ data: "nope" }), { status: 200 })), ["parse", undefined]);
});

test("magpie turns one gateway response into one result per upstream account", () => {
  const json = magpieList();
  const at = Date.parse("2026-12-25T00:35:00Z");
  const of = (user, fetchedAt = at) => magpie.parse(json, { fetchedAt, instance: { selector: { provider: "workbuddy", user } } });
  // 种子实例没有 selector、或账号不在响应里：不出结果
  assert.equal(magpie.parse(json, { fetchedAt: at, instance: {} }), null);
  assert.equal(of("nobody"), null);
  const a = of("A");
  // 主窗口（不带 aside 的 Total credits）画成仪表；Credits、Extra credits 是合计之下的两个池子，各说各的。
  // 合计并不整体重置（加量积分不重置），所以合计窗口不带重置时间：胶囊、悬停卡片、面板都不会说它「6 天后重置」
  assert.deepEqual([a.ok, a.source, a.label, a.kind, a.plan, a.readAt, a.lastServedAt], [true, "magpie", "WorkBuddy · A", "quota", "Free plan", Date.parse("2026-12-25T00:29:37Z"), Date.parse("2026-12-23T08:28:11Z")]);
  // 合计窗口带单位（面板写「115 / 3,300 积分」）。这是积分账号（credits），而且是积分存量（加量积分不重置，stock）：胶囊和面板以数量为主
  assert.deepEqual(a.windows.map((window) => [window.label, window.short, window.percentRemaining, window.remaining, window.total, window.resetAt, window.unit, window.credits, window.stock]), [[
    { zh: "总积分", en: "Total credits" }, { zh: "总积分", en: "Total c…" }, 115 / 3300, 115, 3300, null, "credits", true, true,
  ]]);
  // Credits 在这里是套餐基础积分（照 WorkBuddy 自己的叫法）：随套餐周期重置；加量积分不重置。
  // 存量写数量不写百分比：总量是把两个规则不同的池子加起来的，「3%」不是任何一个周期的 3%
  assert.deepEqual([a.detail.zh, a.detail.en, a.display], [
    "总积分 115 / 3,300 积分 · 剩余 3.5%（积分 0 / 500 积分 · 剩余 0% · 6d 15h 后重置 · 额外积分 162 / 2,800 积分 · 剩余 5.8% · 不重置）",
    "Total credits 115 / 3,300 credits · 3.5% left (Credits 0 / 500 credits · 0% left · resets in 6d 15h · Extra credits 162 / 2,800 credits · 5.8% left · no reset)",
    { zh: "115 积分", en: "115 credits" },
  ]);
  // 面板上一个池子一行：池子名 + 剩余 / 总量 + 各自的重置或到期（中英文各一组短语，不用界面去拆句子）；没有池子的账号是 []
  assert.deepEqual(a.breakdown, { zh: "积分 0 / 500 积分 · 剩余 0% · 6d 15h 后重置 · 额外积分 162 / 2,800 积分 · 剩余 5.8% · 不重置", en: "Credits 0 / 500 credits · 0% left · resets in 6d 15h · Extra credits 162 / 2,800 credits · 5.8% left · no reset" });
  assert.deepEqual(a.pools.map((pool) => [pool.label.zh, pool.label.en, pool.percent, pool.remaining, pool.total, pool.resetAt, pool.expiresAt, pool.expiring, pool.expiringSoon, pool.parts]), [
    ["积分", "Credits", 0, 0, 500, Date.parse("2026-12-31T15:59:59Z"), null, null, false, { zh: ["0 / 500 积分", "剩余 0%", "6d 15h 后重置"], en: ["0 / 500 credits", "0% left", "resets in 6d 15h"] }],
    ["额外积分", "Extra credits", 6, 162, 2800, null, null, null, false, { zh: ["162 / 2,800 积分", "剩余 5.8%", "不重置"], en: ["162 / 2,800 credits", "5.8% left", "no reset"] }],
  ]);
  const b = of("B");
  // 账号 B 只有一个按周期重置的积分窗口：积分账号以数量为主（3,300 − 1,320 = 1,980），不是存量（百分比有意义）
  assert.deepEqual([b.windows[0].stock, b.windows[0].credits, b.windows[0].resetAt, b.display, b.detail.zh], [false, true, Date.parse("2026-12-31T15:59:59Z"), { zh: "1,980 积分", en: "1,980 credits" }, "总积分 1,980 / 3,300 积分 · 剩余 60% · 6d 15h 后重置"]);
  assert.deepEqual([b.breakdown, b.pools], [null, []]);
  // 网关没给每日用量：没有「今日已用」
  assert.deepEqual([a.todayUsed, /今日已用/.test(a.detail.zh)], [null, false]);
  // magpie 是替上游读的：读得久了要让人知道这份数字有多旧
  const old = of("A", at + 5 * 3_600_000);
  assert.deepEqual([old.detail.zh, old.detail.en], ["总积分 115 / 3,300 积分 · 剩余 3.5%（积分 0 / 500 积分 · 剩余 0% · 6d 10h 后重置 · 额外积分 162 / 2,800 积分 · 剩余 5.8% · 不重置） · magpie 5 小时前读取", "Total credits 115 / 3,300 credits · 3.5% left (Credits 0 / 500 credits · 0% left · resets in 6d 10h · Extra credits 162 / 2,800 credits · 5.8% left · no reset) · read by magpie 5 h ago"]);
  assert.match(of("A", at + 3 * 86_400_000).detail.zh, / · magpie 3 天前读取$/);
  // 刚过 10 分钟的线（readAt 比 at 早 5 分 23 秒）才写：差一点不到就不写
  assert.doesNotMatch(of("A", at + 4 * 60_000).detail.zh, /magpie/);
  assert.match(of("A", at + 5 * 60_000).detail.zh, / · magpie 10 分钟前读取$/);
  // 读不出额度、带原因的账号：失败结果里原样带上 magpie 那句话，不给数字
  const z = magpie.parse(json, { fetchedAt: at, instance: { selector: { provider: "zcode", user: "ZCode" } } });
  assert.deepEqual([z.ok, z.label, z.error, z.message, z.windows], [false, "ZCode · ZCode", "source-error", "this account has no GLM Coding Plan", undefined]);
  // 只有一个窗口的账号（Trae）：它就是主窗口；积分账号、按周期重置——写数量（2,200 − 1,161.21），不是存量
  const trae = magpie.parse(json, { fetchedAt: at, instance: { selector: { provider: "trae-cn", user: "T" } } });
  assert.deepEqual([trae.windows.length, trae.windows[0].label.zh, trae.windows[0].short.en, trae.windows[0].stock, trae.windows[0].credits, trae.windows[0].resetAt, trae.display], [1, "积分", "Credits", false, true, Date.parse("2026-12-25T02:52:17Z"), { zh: "1,038.79 积分", en: "1,038.79 credits" }]);
  assert.equal(trae.detail.zh, "积分 1,038.79 / 2,200 积分 · 剩余 47.2% · 2h 17m 后重置");
  // Trae 的真实形状（2026-12-30 实测）：没有 amount，只有总量和已用百分比——剩余按百分比折算；500 到月底清零、100 保留这类字段不参与计算
  const traeLive = (used) => magpie.parse({ object: "list", data: [{ provider: "trae-cn", name: "Trae CN", plan: "Credits", user: "无问西东", readAt: "2026-12-30T15:03:11Z", windows: [
    { name: "Credits", used, resetsAt: "2026-12-31T15:59:59Z", limit: 600, unit: "credits", runsOutAt: "2026-12-31T15:59:59Z", runsOut: 500, outlasts: 100, free: true, holdsWhy: "low" },
  ], daily: { since: "2026-11-24", days: [{ day: "2026-11-26", used: 8.27 }], window: "Credits" } }] }, { fetchedAt: at, instance: { selector: { provider: "trae-cn", user: "无问西东" } } });
  const fresh = traeLive(0);
  assert.deepEqual([fresh.windows[0].remaining, fresh.windows[0].total, fresh.windows[0].credits, fresh.windows[0].stock, fresh.display, fresh.detail.zh], [600, 600, true, false, { zh: "600 积分", en: "600 credits" }, "积分 600 / 600 积分 · 剩余 100% · 6d 15h 后重置 · 500 积分 6d 15h 后到期 · 100 积分 保留 · 今日已用 0 积分"]);
  assert.deepEqual([traeLive(12).windows[0].remaining, traeLive(12).display.zh], [528, "528 积分"]);
  assert.equal(traeLive(100).windows[0].remaining, 0);
  // 连总量也没有：算不出数量，就不是积分账号，照旧写百分比
  const bare = magpie.parse({ object: "list", data: [{ provider: "trae-cn", name: "Trae CN", user: "T", windows: [{ name: "Credits", used: 52.78, remaining: 47.22, unit: "credits" }] }] }, { fetchedAt: at, instance: { selector: { provider: "trae-cn", user: "T" } } });
  assert.deepEqual([bare.windows[0].credits, bare.windows[0].remaining, bare.display.zh], [false, null, "积分余47%"]);
  // 只有一个窗口、但不重置而是到期（只有加量积分的账号）：也是存量，写数量
  const onlyExtra = magpie.parse({ object: "list", data: [{ provider: "workbuddy", name: "WorkBuddy", user: "E", windows: [
    { name: "Extra credits", used: 50, remaining: 50, amount: 100, limit: 200, unit: "credits", runsOutAt: "2027-01-20T00:00:00Z", runsOut: 20 },
  ] }] }, { fetchedAt: at, instance: { selector: { provider: "workbuddy", user: "E" } } });
  assert.deepEqual([onlyExtra.windows[0].stock, onlyExtra.display, onlyExtra.detail.zh], [true, { zh: "100 积分", en: "100 credits" }, "额外积分 100 / 200 积分 · 剩余 50% · 不重置 · 20 积分 25d 23h 后到期"]);
  // 没有重置时间、也没有到期日、名字也不是加量积分那一类：拿不准是不是存量，照旧当周期额度
  const unknownKind = magpie.parse({ object: "list", data: [{ provider: "p", name: "P", user: "u", windows: [{ name: "Quota", used: 50, remaining: 50, amount: 100, limit: 200 }] }] }, { fetchedAt: at, instance: { selector: { provider: "p", user: "u" } } });
  assert.deepEqual([unknownKind.windows[0].stock, unknownKind.display.zh], [false, "Quota余50%"]);
  // 窗口全是拆分（没有主窗口）：拿它们当窗口；只给了用量没给百分比时按用量算。这个名字是赠送积分（bonus）、又没有重置时间：算存量，写数量
  const odd = { object: "list", data: [{ provider: "p", name: "P", user: "u", windows: [{ name: "Bonus Quota", amount: "3", limit: "12", unit: "credits", aside: true }] }] };
  const o = magpie.parse(odd, { fetchedAt: at, instance: { selector: { provider: "p", user: "u" } } });
  assert.deepEqual([o.windows.length, o.windows[0].percentRemaining, o.windows[0].label, o.windows[0].stock, o.detail.zh], [1, 0.75, { zh: "Bonus Quota", en: "Bonus Quota" }, true, "Bonus Quota 9 / 12 积分 · 剩余 75%"]);
  // WorkBuddy 的实测形状（2026-12-25）：基础积分随套餐周期重置；加量积分不重置，最早一批 61.77 积分在 2027-01-20 到期。
  // 合计不带重置时间；加量那一行写「不重置」和到期；3 天内到期标出来，面板用警示色
  const live = (extra) => magpie.parse({ object: "list", data: [{ provider: "workbuddy", name: "WorkBuddy", user: "X", windows: [
    { name: "Credits", used: 100, remaining: 0, resetsAt: "2026-12-31T15:59:59Z", aside: true },
    { name: "Extra credits", used: 84, remaining: 16, aside: true, ...extra },
    { name: "Total credits", used: 86.4, remaining: 13.6, resetsAt: "2026-12-31T15:59:59Z" },
  ] }] }, { fetchedAt: at, instance: { selector: { provider: "workbuddy", user: "X" } } });
  const x = live({ runsOutAt: "2027-01-20T23:58:02Z", runsOut: 61.769 });
  assert.deepEqual([x.windows[0].resetAt, x.detail.zh, x.detail.en], [
    null,
    "总积分 剩余14%（积分 剩余0% · 6d 15h 后重置 · 额外积分 剩余16% · 不重置 · 61.77 积分 26d 23h 后到期）",
    "Total credits 14% left (Credits 0% left · resets in 6d 15h · Extra credits 16% left · no reset · 61.77 credits expire in 26d 23h)",
  ]);
  assert.deepEqual([x.pools[1].expiresAt, x.pools[1].expiring, x.pools[1].expiringSoon], [Date.parse("2027-01-20T23:58:02Z"), 61.769, false]);
  assert.equal(live({ runsOutAt: "2026-12-27T00:00:00Z", runsOut: 5 }).pools[1].expiringSoon, true);
  // 每个池子都会重置的账号：合计确实整体重置，照旧带重置时间
  const allReset = live({ resetsAt: "2026-12-31T15:59:59Z" });
  assert.deepEqual([allReset.windows[0].resetAt, allReset.pools[1].parts.zh], [Date.parse("2026-12-31T15:59:59Z"), ["剩余16%", "6d 15h 后重置"]]);
  // 账号里没有任何重置信息、也没有到期日：不能断言「不重置」，只写剩余比例
  const unknown = magpie.parse({ object: "list", data: [{ provider: "p", name: "P", user: "u", windows: [
    { name: "Credits", remaining: 40, aside: true }, { name: "Total credits", remaining: 40 },
  ] }] }, { fetchedAt: at, instance: { selector: { provider: "p", user: "u" } } });
  assert.deepEqual([unknown.windows[0].resetAt, unknown.pools[0].parts], [null, { zh: ["剩余40%"], en: ["40% left"] }]);
  // 有重置时间、但已经过了的池子（如每月 1 号凌晨网关的缓存还没刷新）：说不出「多久后重置」，也不能说成「不重置」。
  // 加量积分那一行只剩「剩余16%」；基础积分也是一样，不会因为重置时间刚过就被写成不重置
  assert.deepEqual(live({ resetsAt: "2026-12-20T00:00:00Z" }).pools[1].parts.zh, ["剩余16%"]);
  const rolledOver = magpie.parse({ object: "list", data: [{ provider: "workbuddy", name: "WorkBuddy", user: "X", windows: [
    { name: "Credits", used: 0, remaining: 100, resetsAt: "2026-12-20T00:00:00Z", amount: 0, limit: 500, aside: true },
    { name: "Total credits", used: 20, remaining: 80, resetsAt: "2026-12-20T00:00:00Z", amount: 100, limit: 500 },
  ] }] }, { fetchedAt: at, instance: { selector: { provider: "workbuddy", user: "X" } } });
  assert.deepEqual(rolledOver.pools.map((pool) => pool.parts.zh), [["500 / 500 积分", "剩余 100%"]]);
  // 到期数量是 0：这批没有积分会在那时到期，不写这一句
  assert.deepEqual(live({ runsOutAt: "2027-01-20T23:58:02Z", runsOut: 0 }).pools[1].parts.zh, ["剩余16%", "不重置"]);
  // 网关的卡片接口按窗口记了每日用量：今日已用取合计那一行（合计 = 各池子之和，不能再加一遍）；今天没有记录就是 0
  const daily = (extra = {}) => magpie.parse({ object: "list", data: [{ provider: "workbuddy", name: "WorkBuddy", user: "X",
    daily: { since: "2026-11-23", window: "Credits", days: [{ day: "2026-12-24", used: 500 }] },
    moreDaily: [
      { since: "2026-11-23", window: "Extra credits", days: [{ day: "2026-12-24", used: 1228.39 }, { day: "2026-12-25", used: 1.5 }] },
      { since: "2026-11-23", window: "Total credits", days: [{ day: "2026-12-24", used: 1728.39 }, { day: "2026-12-25", used: 40.9 }] },
    ],
    windows: [
      { name: "Credits", used: 100, remaining: 0, resetsAt: "2026-12-31T15:59:59Z", aside: true },
      { name: "Extra credits", used: 84, remaining: 16, aside: true, ...extra },
      { name: "Total credits", used: 86.4, remaining: 13.6, resetsAt: "2026-12-31T15:59:59Z" },
    ] }] }, { fetchedAt: at, instance: { selector: { provider: "workbuddy", user: "X" } } });
  const d = daily();
  assert.deepEqual(d.todayUsed, { credits: 40.9, unit: "credits" });
  assert.match(d.detail.zh, / · 今日已用 40\.9 积分$/);
  assert.match(d.detail.en, / · 40\.9 credits used today$/);
  // 没有合计那一行时按各池子的行相加（这里只剩加量积分一行）
  const summed = magpie.parse({ object: "list", data: [{ provider: "p", name: "P", user: "u",
    moreDaily: [{ window: "Bonus", days: [{ day: "2026-12-25", used: 2 }, { day: "2026-12-24", used: 9 }] }],
    windows: [{ name: "Bonus", remaining: 50, aside: true }, { name: "Total", remaining: 50 }],
  }] }, { fetchedAt: at, instance: { selector: { provider: "p", user: "u" } } });
  assert.deepEqual([summed.todayUsed, summed.pools[0].parts], [{ credits: 2, unit: "credits" }, { zh: ["剩余50%"], en: ["50% left"] }]);
  // 另一天看的：今天的记录还没有，就是 0
  const otherDay = magpie.parse({ object: "list", data: [{ provider: "workbuddy", name: "WorkBuddy", user: "X", windows: [
    { name: "Total credits", remaining: 90 }, { name: "Credits", remaining: 90, aside: true },
  ], daily: { window: "Total credits", days: [{ day: "2026-12-24", used: 5 }] } }] }, { fetchedAt: Date.parse("2026-12-26T02:00:00Z"), instance: { selector: { provider: "workbuddy", user: "X" } } });
  assert.deepEqual(otherDay.todayUsed, { credits: 0, unit: "credits" });
  // 一个可用的数字都没有的窗口：不出结果
  const empty = { object: "list", data: [{ provider: "p", name: "P", user: "u", windows: [{ name: "Quota" }] }] };
  assert.equal(magpie.parse(empty, { fetchedAt: at, instance: { selector: { provider: "p", user: "u" } } }), null);
});

test("magpie: accounts of one upstream without a user name are told apart; known English reasons get a Chinese copy; the reset note says what expires and what carries over", () => {
  const at = Date.parse("2026-12-30T15:35:00Z");
  const parse = (data, selector) => magpie.parse({ object: "list", data }, { fetchedAt: at, instance: { selector } });
  // 同一个上游、都没有账号名（免登录的上游会这样）：两张卡，靠序号区分，各读各的数字
  const twins = { object: "list", data: [
    { provider: "moonshot", name: "Moonshot", user: "", windows: [{ name: "Credits", used: 10, remaining: 90, limit: 100, unit: "credits" }] },
    { provider: "moonshot", name: "Moonshot", user: "", windows: [{ name: "Credits", used: 20, remaining: 80, limit: 100, unit: "credits" }] },
  ] };
  const rows = magpie.accounts(twins);
  assert.deepEqual(rows.map((row) => [row.key, row.label, row.selector]), [
    ["moonshot/", "Moonshot", { provider: "moonshot", user: "" }],
    ["moonshot/#1", "Moonshot #2", { provider: "moonshot", user: "", n: 1 }],
  ]);
  assert.deepEqual(rows.map((row) => magpie.parse(twins, { fetchedAt: at, instance: { selector: row.selector } }).display.zh), ["90 积分", "80 积分"]);
  // 读不出账号的原因是网关插件写的英文：认得的短语换成中文（messageZh），原句照样带着；一句都认不出就不给中文
  const z = parse([{ provider: "zcode", name: "ZCode", user: "ZCode", windows: [], error: "this account has no GLM Coding Plan, and ZCode's Start Plan has ended or was never started" }], { provider: "zcode", user: "ZCode" });
  assert.deepEqual([z.message, z.messageZh], ["this account has no GLM Coding Plan, and ZCode's Start Plan has ended or was never started", "这个账号没有 GLM Coding Plan，ZCode 的 Start Plan 已结束或从未开通"]);
  const unknown = parse([{ provider: "x", name: "X", user: "u", windows: [], error: "something else went wrong" }], { provider: "x", user: "u" });
  assert.deepEqual([unknown.message, unknown.messageZh], ["something else went wrong", undefined]);
  // 到点清零多少、保留多少（网关的 runsOut / outlasts）：Trae 的 600 里 500 月底清零、100 保留——记在合计（summary）上，
  // 面板照 magpie 写「500 积分 过期于 …」「100 积分 保留」，悬停说明里也带上
  const trae = parse([{ provider: "trae-cn", name: "Trae CN", user: "T", windows: [{ name: "Credits", used: 0, resetsAt: "2026-12-31T15:59:59Z", limit: 600, unit: "credits", runsOutAt: "2026-12-31T15:59:59Z", runsOut: 500, outlasts: 100, free: true }] }], { provider: "trae-cn", user: "T" });
  assert.deepEqual(trae.pools, []);
  assert.deepEqual([trae.summary.label.zh, trae.summary.remaining, trae.summary.total, trae.summary.used, trae.summary.usedPercent, trae.summary.leftPercent, trae.summary.resetAt, trae.summary.expiresAt, trae.summary.expiring, trae.summary.expiringSoon, trae.summary.carries, trae.summary.pace, trae.summary.today],
    ["积分", 600, 600, 0, 0, 100, Date.parse("2026-12-31T15:59:59Z"), Date.parse("2026-12-31T15:59:59Z"), 500, true, 100, null, null]);
  assert.deepEqual([trae.summary.parts.zh, trae.summary.parts.en], [
    ["600 / 600 积分", "剩余 100%", "1d 后重置", "500 积分 1d 后到期", "100 积分 保留"],
    ["600 / 600 credits", "100% left", "resets in 1d", "500 credits expire in 1d", "100 credits carry over"],
  ]);
  assert.equal(trae.detail.zh, "积分 600 / 600 积分 · 剩余 100% · 1d 后重置 · 500 积分 1d 后到期 · 100 积分 保留");
  assert.equal(trae.detail.en, "Credits 600 / 600 credits · 100% left · resets in 1d · 500 credits expire in 1d · 100 credits carry over");
  // 只给了保留数：清零数 = 剩余 − 保留
  const keptOnly = parse([{ provider: "trae-cn", name: "Trae CN", user: "T", windows: [{ name: "Credits", used: 50, resetsAt: "2027-01-31T15:59:59Z", limit: 600, unit: "credits", outlasts: 100 }] }], { provider: "trae-cn", user: "T" });
  assert.deepEqual([keptOnly.summary.carries, keptOnly.summary.expiring], [100, 200]);
  // 到期不在重置那一刻的（这批积分在重置之前就到期）：按它自己的到期写，不算「到点清零 / 保留」；重置时间已经过了的什么都不写
  const earlier = parse([{ provider: "p", name: "P", user: "u", windows: [{ name: "Credits", used: 50, resetsAt: "2027-01-31T15:59:59Z", limit: 600, unit: "credits", runsOutAt: "2027-01-10T00:00:00Z", runsOut: 100 }] }], { provider: "p", user: "u" });
  assert.deepEqual([earlier.summary.expiresAt, earlier.summary.expiring, earlier.summary.carries, earlier.detail.zh], [Date.parse("2027-01-10T00:00:00Z"), 100, null, "积分 300 / 600 积分 · 剩余 50% · 32d 后重置 · 100 积分 10d 8h 后到期"]);
  // 存量（WorkBuddy：加量积分不重置）：合计不写重置时间、不写「到点清零 / 保留」；各个池子的结构化字段照给（面板分块画）
  const stock = parse([{ provider: "workbuddy", name: "WorkBuddy", user: "A", windows: [
    { name: "Credits", used: 100, remaining: 0, resetsAt: "2026-12-31T15:59:59Z", amount: 500, limit: 500, unit: "credits", aside: true },
    { name: "Extra credits", used: 50, remaining: 50, amount: 100, limit: 200, unit: "credits", runsOutAt: "2027-01-20T00:00:00Z", runsOut: 20, aside: true },
    { name: "Total credits", used: 60, remaining: 40, resetsAt: "2026-12-31T15:59:59Z", amount: 600, limit: 1000, unit: "credits", runsOutAt: "2026-12-31T15:59:59Z", runsOut: 500, outlasts: 100 },
  ] }], { provider: "workbuddy", user: "A" });
  assert.deepEqual([stock.summary.resetAt, stock.summary.carries, stock.summary.remaining, stock.summary.total, stock.summary.leftPercent], [null, null, 400, 1000, 40]);
  assert.deepEqual(stock.pools.map((pool) => [pool.label.zh, pool.remaining, pool.total, pool.leftPercent, pool.resetAt, pool.expiresAt, pool.expiring, pool.carries]), [
    ["积分", 0, 500, 0, Date.parse("2026-12-31T15:59:59Z"), null, null, null],
    ["额外积分", 100, 200, 50, null, Date.parse("2027-01-20T00:00:00Z"), 20, null],
  ]);
  const past = parse([{ provider: "trae-cn", name: "Trae CN", user: "T", windows: [{ name: "Credits", used: 0, resetsAt: "2026-12-01T15:59:59Z", limit: 600, unit: "credits", runsOutAt: "2026-12-01T15:59:59Z", runsOut: 500, outlasts: 100 }] }], { provider: "trae-cn", user: "T" });
  assert.deepEqual([past.summary.resetAt, past.summary.expiresAt, past.summary.carries], [null, null, null]);
  // 配速：网关给了周期起点（holds.since）才算——已用比例 ÷ 周期已过时间 − 1。周期 10 天过了 6 天（60%）、已用 90% → +50%
  const paced = parse([{ provider: "trae-cn", name: "Trae CN", user: "T", windows: [{ name: "Credits", used: 90, resetsAt: "2027-01-03T15:35:00Z", limit: 600, unit: "credits", holds: { since: "2026-12-24T15:35:00Z" } }] }], { provider: "trae-cn", user: "T" });
  assert.ok(Math.abs(paced.summary.pace - 0.5) < 0.02, String(paced.summary.pace));
  assert.equal(parse([{ provider: "trae-cn", name: "Trae CN", user: "T", windows: [{ name: "Credits", used: 90, resetsAt: "2027-01-03T15:35:00Z", limit: 600, unit: "credits" }] }], { provider: "trae-cn", user: "T" }).summary.pace, null);
  // 今日已用的单位跟着窗口走
  const tokens = parse([{ provider: "p", name: "P", user: "u", windows: [{ name: "Credits", used: 50, limit: 1000, unit: "tokens" }], daily: { since: "2026-12-30", days: [{ day: "2026-12-30", used: 12.5 }], window: "Credits" } }], { provider: "p", user: "u" });
  assert.match(tokens.detail.zh, / · 今日已用 12\.5 tokens$/);
  assert.match(tokens.detail.en, / · 12\.5 tokens used today$/);
});
