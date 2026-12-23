import assert from "node:assert/strict";
import { test } from "node:test";
import deepseek from "../plugins/zcode-usage-hub/scripts/providers/deepseek.mjs";
import glmPlan from "../plugins/zcode-usage-hub/scripts/providers/glm-plan.mjs";
import opencodeGo from "../plugins/zcode-usage-hub/scripts/providers/opencode-go.mjs";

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
  assert.deepEqual(result.windows, [
    { label: { zh: "5小时", en: "5-hour" }, short: { zh: "5h", en: "5h" }, percentUsed: 0, percentRemaining: 1, remaining: 2000, total: 2000, resetAt: null },
    { label: { zh: "本周", en: "weekly" }, short: { zh: "周", en: "wk" }, percentUsed: 92, percentRemaining: 0.079, remaining: 158, total: 2000, resetAt: 1792656212983 },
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
  assert.deepEqual([deepseek, glmPlan, opencodeGo].map((provider) => [provider.id, provider.settingsKey, provider.ttlMs, provider.kind]), [
    ["deepseek", "deepseekApiKey", 30_000, "balance"],
    ["glm-plan", "bigmodelApiKey", 60_000, "quota"],
    ["opencode-go", "opencodeGoApiKey", 300_000, "quota"],
  ]);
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
