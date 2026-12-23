import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createQuotaService, seatToSwitchTo, SWITCH_LOW, SWITCH_MARGIN } from "../plugins/zcode-usage-meter/scripts/quota.mjs";

const URLS = {
  "deepseek": "https://api.deepseek.com/user/balance",
  "glm-plan": "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
  "opencode-go": "https://opencode.ai/zen/go/v1/usage",
};
const json = (payload, status = 200) => () => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
const balances = (total) => json({ balance_infos: [{ currency: "CNY", total_balance: total, granted_balance: "0.00", topped_up_balance: total }] });
const glmFlat = { code: 200, data: { limits: [{ type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 2000, currentValue: 200, remaining: 1800, percentage: 10 }] } };
const goUsage = { usage: { rolling: { status: "ok", percent: 13, resetsAt: "2026-12-17T11:48:43.000Z" } } };
const key = (apiKey) => ({ providerId: "x", templateId: null, providerName: null, apiKey, baseUrl: null });
// 来源实例 id 的后缀：key 的 SHA-256 前 8 位
const tag = (apiKey) => createHash("sha256").update(apiKey).digest("hex").slice(0, 8);
// ZCode 里一条 BigModel provider 规则：靠模板名归到 GLM Coding Plan 来源
const glmRule = (providerId, providerName, apiKey, baseUrl = null) => ({ providerId, templateId: "zhipu-glm", providerName, apiKey, baseUrl });

// seed：服务启动时缓存文件里已有的内容（模拟上一个版本写下的缓存）
function harness(seed = {}) {
  const calls = [];
  const responses = new Map();
  let clock = 1_000_000;
  const cache = new Map(Object.entries(seed));
  const storage = {
    load: () => Object.fromEntries(cache),
    save: (record) => { cache.clear(); for (const [id, result] of Object.entries(record)) cache.set(id, result); },
  };
  const fetch = async (url, init) => {
    const id = Object.keys(URLS).find((candidate) => new URL(URLS[candidate]).pathname === new URL(url).pathname);
    calls.push({ id, url, init });
    const respond = responses.get(id);
    if (!respond) throw new Error(`unexpected request for ${id}`);
    return respond();
  };
  const options = { fetch, now: () => clock, storage, timeoutMs: 500 };
  return {
    service: createQuotaService(options), options, calls, cache,
    advance: (ms) => { clock += ms; },
    respond: (id, fn) => responses.set(id, fn),
  };
}

const rules = () => new Map([
  ["deepseek", { providerId: "deepseek", templateId: "deepseek", providerName: null, apiKey: "rule-deepseek", baseUrl: null }],
  ["account:bigmodel-individual-coding-plan", { providerId: "account:bigmodel-individual-coding-plan", templateId: null, providerName: null, apiKey: null, baseUrl: null }],
  ["new-provider-6", { providerId: "new-provider-6", templateId: null, providerName: "relay", apiKey: "relay-secret-key", baseUrl: "https://gateway.example.com/a2api" }],
  ["opencode-go-messages", { providerId: "opencode-go-messages", templateId: "opencode-go-messages", providerName: null, apiKey: "rule-go", baseUrl: null }],
]);

test("configure maps providers to sources and sends each source its own key", async () => {
  const h = harness();
  h.service.configure({ values: { bigmodelApiKey: "manual-glm" }, rules: rules() });
  assert.equal(h.service.sourceFor("deepseek").id, "deepseek");
  assert.equal(h.service.sourceFor("account:bigmodel-individual-coding-plan").id, "glm-plan");
  assert.equal(h.service.sourceFor("new-provider-6"), null);
  h.respond("deepseek", balances("0.61"));
  h.respond("glm-plan", json(glmFlat));
  h.respond("opencode-go", json(goUsage));
  const results = await h.service.refresh(["deepseek", "glm-plan", "opencode-go"]);
  assert.deepEqual(results.map((result) => result.display.zh), ["¥0.61", "5h余90%", "Go余87%"]);
  assert.deepEqual(h.calls.map((call) => [call.id, call.init.headers.Authorization]), [
    ["deepseek", "Bearer rule-deepseek"], ["glm-plan", "Bearer manual-glm"], ["opencode-go", "Bearer rule-go"],
  ]);
  assert.equal(h.service.current("deepseek").display.zh, "¥0.61");
  assert.equal(h.service.current("new-provider-6"), undefined);
});

test("refresh respects the per-source TTL", async () => {
  const h = harness();
  h.service.configure({ values: {}, rules: rules() });
  h.respond("deepseek", balances("0.61"));
  await h.service.refresh(["deepseek"]);
  await h.service.refresh(["deepseek"]);
  assert.equal(h.calls.length, 1);
  h.advance(29_999);
  await h.service.refresh(["deepseek"]);
  assert.equal(h.calls.length, 1);
  h.advance(2);
  await h.service.refresh(["deepseek"]);
  assert.equal(h.calls.length, 2);
});

test("failures carry a category code and never invent a value", async () => {
  const h = harness();
  h.service.configure({ values: {}, rules: rules() });
  const outcomes = [
    [() => { throw Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" }); }, "timeout"],
    [() => { throw new TypeError("fetch failed"); }, "network"],
    [() => new Response("unauthorized", { status: 401 }), "http-401"],
    [() => new Response("<html>bad gateway</html>", { status: 200, headers: { "content-type": "text/html" } }), "parse"],
    [() => new Response("not json", { status: 200 }), "parse"],
    [json({ balance_infos: [] }), "parse"],
  ];
  for (const [respond, error] of outcomes) {
    h.respond("deepseek", respond);
    const [result] = await h.service.refresh(["deepseek"]);
    assert.deepEqual([result.ok, result.error, result.display], [false, error, undefined], error);
  }
});

test("a failed refresh falls back to the last good value marked stale", async () => {
  const h = harness();
  h.service.configure({ values: {}, rules: rules() });
  h.respond("deepseek", balances("0.61"));
  const first = (await h.service.refresh(["deepseek"]))[0];
  assert.equal(first.stale, undefined);
  h.advance(30_000);
  h.respond("deepseek", () => new Response("nope", { status: 500 }));
  const [stale] = await h.service.refresh(["deepseek"]);
  assert.equal(stale.ok, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.display.zh, "¥0.61");
  assert.equal(stale.fetchedAt, first.fetchedAt);
  h.advance(30_000);
  h.respond("deepseek", balances("9.99"));
  const [fresh] = await h.service.refresh(["deepseek"]);
  assert.equal(fresh.display.zh, "¥9.99");
  assert.equal(fresh.stale, undefined);
});

test("sources without a usable key report no-key and never fetch", async () => {
  const h = harness();
  h.service.configure({ values: {}, rules: new Map([["locked", key("enc:v2:secret")]]) });
  const [glm, deepseek] = await h.service.refresh(["glm-plan", "deepseek"]);
  assert.deepEqual([glm.ok, glm.error, glm.source], [false, "no-key", "glm-plan"]);
  assert.deepEqual([deepseek.ok, deepseek.error], [false, "no-key"]);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(await h.service.refresh(["nope"]), []);
});

test("concurrent refreshes of one source share a single request", async () => {
  const h = harness();
  h.service.configure({ values: {}, rules: rules() });
  let release;
  h.respond("deepseek", () => new Promise((resolve) => { release = () => resolve(new Response(JSON.stringify({ balance_infos: [{ currency: "CNY", total_balance: "1.00", granted_balance: "0.00", topped_up_balance: "1.00" }] }), { status: 200 })); }));
  const pending = [h.service.refresh(["deepseek"]), h.service.refresh(["deepseek"])];
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const [[a], [b]] = await Promise.all(pending);
  assert.equal(h.calls.length, 1);
  assert.equal(a.display.zh, "¥1.00");
  assert.equal(b.display.zh, "¥1.00");
});

test("the persisted cache holds results only and seeds a restarted service", async () => {
  const h = harness();
  h.service.configure({ values: { deepseekApiKey: "manual-deepseek" }, rules: rules() });
  h.respond("deepseek", balances("0.61"));
  // 自动读取到的 Key 与手动填的 Key 各是一个席位，两个都查
  await h.service.refresh(["deepseek"]);
  assert.deepEqual(h.calls.map((call) => call.init.headers.Authorization).sort(), ["Bearer manual-deepseek", "Bearer rule-deepseek"]);
  const persisted = JSON.stringify([...h.cache]);
  assert.ok(!persisted.includes("manual-deepseek") && !persisted.includes("rule-deepseek") && !persisted.includes("rule-go"));
  h.advance(60_000);
  const restarted = createQuotaService({ ...h.options, fetch: async () => { throw new TypeError("offline"); } });
  restarted.configure({ values: {}, rules: rules() });
  const [result] = await restarted.refresh(["deepseek"]);
  assert.equal(result.ok, true);
  assert.equal(result.stale, true);
  assert.equal(result.display.zh, "¥0.61");
  assert.deepEqual(restarted.withKeys().map((id) => id.split("@")[0]).sort(), ["deepseek", "opencode-go"]);
});

// ── 多席位：同一来源下每把 key 是一个独立的来源实例 ──

test("each plain key under one source is its own instance, queried and cached on its own", async () => {
  const h = harness();
  h.service.configure({ values: {}, rules: new Map([
    ["seat-a", glmRule("seat-a", "BigModel Coding Plan 2", "key-a")],
    ["seat-b", glmRule("seat-b", "BigModel Coding Plan", "key-b")],
    // 同一把 key 配在了两个 provider 上：只算一个席位
    ["seat-a-copy", glmRule("seat-a-copy", "BigModel Coding Plan 2", "key-a")],
  ]) });
  assert.deepEqual(h.service.withKeys(), [`glm-plan@${tag("key-a")}`, `glm-plan@${tag("key-b")}`]);
  h.respond("glm-plan", json(glmFlat));
  const results = await h.service.refresh(["glm-plan"]);
  assert.deepEqual(results.map((result) => [result.source, result.label]), [
    [`glm-plan@${tag("key-a")}`, "BigModel Coding Plan 2"], [`glm-plan@${tag("key-b")}`, "BigModel Coding Plan"],
  ]);
  assert.deepEqual(h.calls.map((call) => call.init.headers.Authorization), ["Bearer key-a", "Bearer key-b"]);
  // 结果里只出现 key 的指纹，不出现 key 本身
  assert.ok(!JSON.stringify(results).includes("key-a") && !JSON.stringify([...h.cache]).includes("key-b"));
  // 当前会话在席位 B 上：current 给的是 B 的那一份
  assert.equal(h.service.current("seat-b").source, `glm-plan@${tag("key-b")}`);
  // 传实例 id（带 @指纹）只刷新那一个席位
  h.advance(60_000);
  const own = await h.service.refresh([`glm-plan@${tag("key-b")}`]);
  assert.equal(own.length, 1);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].init.headers.Authorization, "Bearer key-b");
  // 两个席位的缓存互不影响：再按来源刷新时只有过期的 A 发请求，刚查过的 B 不查
  assert.equal((await h.service.refresh(["glm-plan"])).length, 2);
  assert.equal(h.calls.length, 4);
  assert.equal(h.calls[3].init.headers.Authorization, "Bearer key-a");
  // 同一把 key 配在两个 provider 上只算一个席位：会话用其中任何一个 provider，current 都给这个席位的结果
  const shared = harness();
  shared.service.configure({ values: {}, rules: new Map([["seat-a", glmRule("seat-a", "BigModel Coding Plan 2", "key-a")], ["seat-a-copy", glmRule("seat-a-copy", "Same seat", "key-a")]]) });
  shared.respond("glm-plan", json(glmFlat));
  await shared.service.refresh(["glm-plan"]);
  assert.equal(shared.calls.length, 1);
  assert.equal(shared.service.current("seat-a").source, `glm-plan@${tag("key-a")}`);
  assert.equal(shared.service.current("seat-a-copy").display.zh, "5h余90%");
  // 手动填的 key 沿用来源本身的 id：按来源 id 刷新时它和自动读取的席位都要查到，不能被当成「只刷新它一个」
  const mixed = harness();
  mixed.service.configure({ values: { deepseekApiKey: "manual-deepseek" }, rules: rules() });
  mixed.respond("deepseek", balances("0.61"));
  assert.equal((await mixed.service.refresh(["deepseek"])).length, 2);
  assert.deepEqual(mixed.calls.map((call) => call.init.headers.Authorization), ["Bearer rule-deepseek", "Bearer manual-deepseek"]);
});

test("a manual key joins the discovered seats unless it is one of them", async () => {
  const h = harness();
  const rulesWithSeat = new Map([["seat-a", glmRule("seat-a", "Seat A", "key-a")]]);
  // 自动读取到一把、又手动填了另一把：两个席位并列，手动的那个沿用来源本身的 id
  h.service.configure({ values: { bigmodelApiKey: "manual-glm" }, rules: rulesWithSeat });
  assert.deepEqual(h.service.withKeys(), [`glm-plan@${tag("key-a")}`, "glm-plan"]);
  // 手动填的正好是自动读取到的那把：只算一个席位
  h.service.configure({ values: { bigmodelApiKey: "key-a" }, rules: rulesWithSeat });
  assert.deepEqual(h.service.withKeys(), [`glm-plan@${tag("key-a")}`]);
});

test("each seat keeps its own endpoint and its own failures", async () => {
  const calls = [];
  const service = createQuotaService({ now: () => 1_000_000, timeoutMs: 500, fetch: async (url, init) => {
    calls.push([url, init.headers.Authorization]);
    return new Response(JSON.stringify(url.includes("api.z.ai") ? { code: 401, msg: "令牌已过期" } : glmFlat), { status: 200 });
  } });
  service.configure({ values: {}, rules: new Map([
    ["cn", glmRule("cn", "CN seat", "key-cn", "https://open.bigmodel.cn/api/paas/v4")],
    ["intl", glmRule("intl", "Intl seat", "key-intl", "https://api.z.ai/api/paas/v4")],
  ]) });
  const [cn, intl] = await service.refresh(["glm-plan"], { providerId: "intl" });
  // 实例按自己 provider 规则里的地址选端点：会话当前在 intl 上，也不影响 cn 席位打国内站
  assert.deepEqual(calls, [
    ["https://open.bigmodel.cn/api/monitor/usage/quota/limit", "Bearer key-cn"],
    ["https://api.z.ai/api/monitor/usage/quota/limit", "Bearer key-intl"],
  ]);
  assert.deepEqual([cn.ok, cn.display.zh, intl.ok, intl.error], [true, "5h余90%", false, "parse"]);
});

test("a cache written without key fingerprints seeds the only seat of that source", async () => {
  const legacy = { ok: true, source: "deepseek", label: "DeepSeek", fetchedAt: 1_000_000, display: { zh: "¥0.61", en: "¥0.61" } };
  // 该来源只有一个席位：旧缓存就是它的历史值，过期后查不到时沿用它（来源 id 换成实例 id）
  const single = harness({ deepseek: legacy });
  single.service.configure({ values: {}, rules: rules() });
  single.advance(30_000);
  const [result] = await single.service.refresh(["deepseek"]);
  assert.deepEqual([result.ok, result.stale, result.source, result.display.zh], [true, true, `deepseek@${tag("rule-deepseek")}`, "¥0.61"]);
  // 该来源有两个席位，说不清旧缓存属于哪一个：不沿用，离线就是失败
  const double = harness({ "glm-plan": { ...legacy, source: "glm-plan" } });
  double.service.configure({ values: {}, rules: new Map([["a", glmRule("a", "A", "key-a")], ["b", glmRule("b", "B", "key-b")]]) });
  const results = await double.service.refresh(["glm-plan"]);
  assert.deepEqual(results.map((result) => result.ok), [false, false]);
});

test("a cache entry whose key is gone is dropped instead of breaking the refresh", async () => {
  // 上一版的缓存里有席位 X；现在 X 的 key 已从 ZCode 里删掉、换成了 Y
  const h = harness({ "glm-plan@deadbeef": { ok: true, source: "glm-plan@deadbeef", label: "Old seat", fetchedAt: 1_000_000, display: { zh: "5h余90%", en: "5h 90% left" } } });
  h.service.configure({ values: {}, rules: new Map([["seat-y", glmRule("seat-y", "Seat Y", "key-y")]]) });
  assert.deepEqual(h.service.withKeys(), [`glm-plan@${tag("key-y")}`]);
  // 面板若还拿着旧 id 来刷新，得到空结果，不抛错
  assert.deepEqual(await h.service.refresh(["glm-plan@deadbeef"]), []);
  // 来源有历史值但现在没有 key：来源仍列出来；缓存值过期后刷新得到「未配置 Key」，且不发请求
  const gone = harness({ "opencode-go": { ok: true, source: "opencode-go", label: "OpenCode Go", fetchedAt: 1_000_000, display: { zh: "Go余26%", en: "Go 26% left" } } });
  gone.service.configure({ values: {}, rules: new Map([["deepseek", rules().get("deepseek")]]) });
  assert.deepEqual(gone.service.withKeys(), [`deepseek@${tag("rule-deepseek")}`, "opencode-go"]);
  gone.advance(300_000);
  const [result] = await gone.service.refresh(["opencode-go"]);
  assert.deepEqual([result.ok, result.error, result.source], [false, "no-key", "opencode-go"]);
  assert.equal(gone.calls.length, 0);
});

// ── 建议换席位 ──
// 一个席位的额度结果：5 小时窗口和本周窗口各剩多少。
const win = (name, shortZh, shortEn, percentRemaining, total) => ({
  label: { zh: name === "5h" ? "5小时" : "本周", en: name === "5h" ? "5-hour" : "weekly" }, short: { zh: shortZh, en: shortEn },
  percentUsed: 100 - percentRemaining * 100, percentRemaining, remaining: Math.round(total * percentRemaining), total, resetAt: null,
});
const seatResult = (source, label, five, weekly) => ({ ok: true, source, label, kind: "quota", fetchedAt: 1_000_000, windows: [win("5h", "5h", "5h", five, 2000), win("周", "周", "wk", weekly, 10000)] });
const seat = (source, label, providerId, five, weekly, extra = {}) => ({ id: source, label, providerId, result: { ...seatResult(source, label, five, weekly), ...extra } });
const GLM_A = "seat-a", GLM_B = "seat-b";

test("a seat that is running out is switched to a sibling with much more left in the same window", () => {
  const current = seatResult("glm-plan@a", "A", 0.1, 0.9);
  const siblings = [seat("glm-plan@b", "B", GLM_B, 0.8, 0.95)];
  const models = [{ providerId: GLM_A, modelId: "glm-5.4" }, { providerId: GLM_B, modelId: "glm-5.4" }];
  assert.deepEqual(seatToSwitchTo({ current, siblings, modelId: "glm-5.4", models }), { source: "glm-plan@b", label: "B", window: { zh: "5h", en: "5h" }, percentRemaining: 0.8, resetAt: null });
});

test("no switch is suggested while the current seat still has room", () => {
  const models = [{ providerId: GLM_B, modelId: "glm-5.4" }];
  // 5 小时窗口还剩 21%（阈值 20% 以上）：不提示
  assert.equal(seatToSwitchTo({ current: seatResult("glm-plan@a", "A", SWITCH_LOW + 0.01, 0.9), siblings: [seat("glm-plan@b", "B", GLM_B, 1, 1)], modelId: "glm-5.4", models }), null);
  // 刚好 20%：提示
  assert.ok(seatToSwitchTo({ current: seatResult("glm-plan@a", "A", SWITCH_LOW, 0.9), siblings: [seat("glm-plan@b", "B", GLM_B, 1, 1)], modelId: "glm-5.4", models }));
});

test("no switch is suggested when the sibling is only slightly better off, or worse", () => {
  const current = seatResult("glm-plan@a", "A", 0.15, 0.9);
  const models = [{ providerId: GLM_B, modelId: "glm-5.4" }];
  // 另一个席位同一个窗口只多 19 个百分点（不到 20）：不值得切
  assert.equal(seatToSwitchTo({ current, siblings: [seat("glm-plan@b", "B", GLM_B, 0.15 + SWITCH_MARGIN - 0.01, 0.9)], modelId: "glm-5.4", models }), null);
  // 刚好多 20 个百分点：值得切
  assert.ok(seatToSwitchTo({ current, siblings: [seat("glm-plan@b", "B", GLM_B, 0.35, 0.9)], modelId: "glm-5.4", models }));
  // 另一个席位在别的窗口充裕，但快用完的这个窗口一样紧：不切（按最紧的窗口比）
  assert.equal(seatToSwitchTo({ current: seatResult("glm-plan@a", "A", 0.9, 0.1), siblings: [seat("glm-plan@b", "B", GLM_B, 1, 0.15)], modelId: "glm-5.4", models }), null);
  // 两个席位都快用完
  assert.equal(seatToSwitchTo({ current: seatResult("glm-plan@a", "A", 0.05, 0.1), siblings: [seat("glm-plan@b", "B", GLM_B, 0.05, 0.08)], modelId: "glm-5.4", models }), null);
});

test("no switch is suggested unless the sibling can serve the model the session is using", () => {
  const current = seatResult("glm-plan@a", "A", 0.1, 0.9);
  const b = seat("glm-plan@b", "B", GLM_B, 0.9, 0.95);
  // 席位 B 不提供 GLM-5.4：切过去会用不了
  assert.equal(seatToSwitchTo({ current, siblings: [b], modelId: "glm-5.4", models: [{ providerId: GLM_A, modelId: "glm-5.4" }, { providerId: GLM_B, modelId: "glm-5.3" }] }), null);
  // 不知道当前会话用什么模型，或拿不到模型列表：不给建议，宁可不提示也不提示一个切过去会失败的
  assert.equal(seatToSwitchTo({ current, siblings: [b], modelId: null, models: [{ providerId: GLM_B, modelId: "glm-5.4" }] }), null);
  assert.equal(seatToSwitchTo({ current, siblings: [b], modelId: "glm-5.4", models: null }), null);
  assert.equal(seatToSwitchTo({ current, siblings: [b], modelId: "glm-5.4" }), null);
  // 席位没有对应的 provider（手动填的 key）：说不清它的模型叫什么
  assert.equal(seatToSwitchTo({ current, siblings: [seat("glm-plan", "Manual", null, 0.9, 0.95)], modelId: "glm-5.4", models: [{ providerId: GLM_B, modelId: "glm-5.4" }] }), null);
});

test("no switch is suggested from stale or failed numbers", () => {
  const models = [{ providerId: GLM_A, modelId: "glm-5.4" }, { providerId: GLM_B, modelId: "glm-5.4" }];
  const current = seatResult("glm-plan@a", "A", 0.1, 0.9);
  // 当前席位的数字是缓存值（这次没查到）：可能已经不准
  assert.equal(seatToSwitchTo({ current: { ...current, stale: true }, siblings: [seat("glm-plan@b", "B", GLM_B, 0.9, 0.95)], modelId: "glm-5.4", models }), null);
  // 候选席位的数字是缓存值或查询失败
  assert.equal(seatToSwitchTo({ current, siblings: [seat("glm-plan@b", "B", GLM_B, 0.9, 0.95, { stale: true })], modelId: "glm-5.4", models }), null);
  assert.equal(seatToSwitchTo({ current, siblings: [{ id: "glm-plan@b", label: "B", providerId: GLM_B, result: { ok: false, source: "glm-plan@b", error: "http-500" } }], modelId: "glm-5.4", models }), null);
  // 当前席位没有结果
  assert.equal(seatToSwitchTo({ current: undefined, siblings: [seat("glm-plan@b", "B", GLM_B, 0.9, 0.95)], modelId: "glm-5.4", models }), null);
  assert.equal(seatToSwitchTo({ current, siblings: [], modelId: "glm-5.4", models }), null);
});

test("the first sibling that qualifies is suggested", () => {
  const current = seatResult("glm-plan@a", "A", 0.1, 0.9);
  const models = [{ providerId: GLM_B, modelId: "glm-5.4" }, { providerId: "seat-c", modelId: "glm-5.4" }];
  const siblings = [seat("glm-plan@c", "C", "seat-c", 0.12, 0.9), seat("glm-plan@b", "B", GLM_B, 0.9, 0.95)];
  assert.equal(seatToSwitchTo({ current, siblings, modelId: "glm-5.4", models }).label, "B");
});

test("a seat is never told to switch to itself", () => {
  const current = seatResult("glm-plan@a", "A", 0.1, 0.9);
  const models = [{ providerId: GLM_A, modelId: "glm-5.4" }, { providerId: GLM_B, modelId: "glm-5.4" }];
  // 候选列表里混进了当前席位自己（比如以一条更新的记录出现）：不能建议「换到自己」
  const self = seat("glm-plan@a", "A", GLM_A, 0.9, 0.95);
  assert.equal(seatToSwitchTo({ current, siblings: [self], modelId: "glm-5.4", models }), null);
  assert.equal(seatToSwitchTo({ current, siblings: [self, null, seat("glm-plan@b", "B", GLM_B, 0.9, 0.95)], modelId: "glm-5.4", models }).label, "B");
});

test("siblingsOf lists the other seats of the same source with their latest results", async () => {
  const h = harness();
  h.service.configure({ values: {}, rules: new Map([["seat-a", glmRule("seat-a", "Seat A", "key-a")], ["seat-b", glmRule("seat-b", "Seat B", "key-b")]]) });
  h.respond("glm-plan", json(glmFlat));
  await h.service.refresh(["glm-plan"]);
  const a = h.service.current("seat-a");
  assert.deepEqual(h.service.siblingsOf(a.source).map((s) => [s.id, s.label, s.providerId, s.result.ok]), [[`glm-plan@${tag("key-b")}`, "Seat B", "seat-b", true]]);
  // 传一个不存在的席位：排除不掉任何人，返回该来源的全部席位
  assert.equal(h.service.siblingsOf("glm-plan@cfe60f39").length, 2);
  // 别的来源没有席位
  assert.equal(h.service.siblingsOf("deepseek@00000000").length, 0);
  assert.equal(h.service.seatProviderIdOf("seat-b"), "seat-b");
  assert.equal(h.service.seatProviderIdOf("not-a-provider"), null);
});

test("the account behind the current provider picks the regional endpoint", async () => {
  const h = harness();
  h.service.configure({
    values: { bigmodelApiKey: "manual-glm" },
    rules: new Map([["account:zai-cn-plan", { providerId: "account:zai-cn-plan", templateId: null, providerName: null, apiKey: null, baseUrl: null }]]),
  });
  h.respond("glm-plan", json(glmFlat));
  const [international] = await h.service.refresh(["glm-plan"], { providerId: "account:zai-cn-plan" });
  assert.equal(international.display.zh, "5h余90%");
  assert.equal(h.calls[0].url, "https://api.z.ai/api/monitor/usage/quota/limit");
  await h.service.refresh(["glm-plan"], { providerId: "account:bigmodel-individual-coding-plan" });
  assert.equal(h.calls.length, 1);
});
