import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuotaService } from "../plugins/zcode-usage-hub/scripts/quota.mjs";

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

function harness() {
  const calls = [];
  const responses = new Map();
  let clock = 1_000_000;
  const cache = new Map();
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
  await h.service.refresh(["deepseek"]);
  assert.equal(h.calls[0].init.headers.Authorization, "Bearer manual-deepseek");
  const persisted = JSON.stringify([...h.cache]);
  assert.ok(!persisted.includes("manual-deepseek") && !persisted.includes("rule-deepseek") && !persisted.includes("rule-go"));
  h.advance(60_000);
  const restarted = createQuotaService({ ...h.options, fetch: async () => { throw new TypeError("offline"); } });
  restarted.configure({ values: {}, rules: rules() });
  const [result] = await restarted.refresh(["deepseek"]);
  assert.equal(result.ok, true);
  assert.equal(result.stale, true);
  assert.equal(result.display.zh, "¥0.61");
  assert.deepEqual(restarted.withKeys(), ["deepseek", "opencode-go"]);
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
