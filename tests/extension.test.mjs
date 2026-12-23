import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUsageDb } from "./helpers.mjs";
import { activate } from "../plugins/zcode-usage-hub/extension.mjs";
import { STATUS_MAX, STATUS_PX, TOOLTIP_MAX, textWidth } from "../plugins/zcode-usage-hub/scripts/format.mjs";

const segment = (overrides) => ({
  startedAt: 0, firstTokenAt: 100, completedAt: 1100, durationMs: 1100, ttftMs: 800, input: 1000, cacheRead: 900, output: 100,
  providerId: "deepseek", modelId: "deepseek-chat", ...overrides,
});
const deepseekBalance = { balance_infos: [{ currency: "CNY", total_balance: "0.61", granted_balance: "0.00", topped_up_balance: "0.61" }] };
const glmFlat = { code: 200, data: { limits: [{ type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 2000, currentValue: 200, remaining: 1800, percentage: 10 }] } };
const providerConfig = {
  schemaVersion: 1,
  config: { providerConfigRules: { providerRules: [
    { providerId: "deepseek", templateId: "deepseek", providerName: "DeepSeek", config: { access: { type: "api-key", apiKey: "rule-deepseek" } } },
    { providerId: "account:bigmodel-individual-coding-plan", config: {} },
  ] } },
};
const session = (sessionId) => ({ sessionId, workspace: "ws", isDraft: false, focused: true });

async function setup(t, { version = "4.2.1", locale = "zh-CN", visible = ["sess-a"], fx = null, settings = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "usage-hub-ext-"));
  mkdirSync(join(root, "app.asar"));
  writeFileSync(join(root, "app.asar", "package.json"), JSON.stringify({ version }));
  const dataRoot = join(root, "data-root");
  mkdirSync(join(dataRoot, ".zcode", "v2"), { recursive: true });
  writeFileSync(join(dataRoot, ".zcode", "v2", "provider_config.json"), JSON.stringify(providerConfig));

  const previous = { resourcesPath: process.resourcesPath, db: process.env.ZCODE_USAGE_DB, fetch: globalThis.fetch, interval: globalThis.setInterval };
  const intervals = [];
  Object.defineProperty(process, "resourcesPath", { value: root, configurable: true });
  process.env.ZCODE_USAGE_DB = fx ? fx.path : join(root, "missing", "db.sqlite");
  globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return { unref() {} }; };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    const payload = url.includes("deepseek") ? deepseekBalance : url.includes("bigmodel") ? glmFlat : null;
    return payload ? new Response(JSON.stringify(payload), { status: 200 }) : new Response("unexpected", { status: 599 });
  };
  t.after(() => {
    Object.defineProperty(process, "resourcesPath", { value: previous.resourcesPath, configurable: true });
    if (previous.db == null) delete process.env.ZCODE_USAGE_DB;
    else process.env.ZCODE_USAGE_DB = previous.db;
    globalThis.fetch = previous.fetch;
    globalThis.setInterval = previous.interval;
    rmSync(root, { recursive: true, force: true });
    fx?.close();
  });

  const updates = new Map();
  const warnings = [];
  const commands = new Map();
  const views = new Map();
  const opened = [];
  const settingsUpdates = [];
  const contexts = {};
  const handlers = {};
  const values = { dataRoot, ...settings };
  const ctx = {
    extension: { id: "zcode-usage-hub", version: "0.1.0", path: join(root, "plugin"), dataPath: join(root, "data") },
    log: { info() {}, warn: (message) => warnings.push(String(message)), error: (message) => warnings.push(String(message)) },
    env: { onDidChange(listener) { handlers.locale = listener; listener({ locale }); } },
    settings: {
      get: async () => ({ values }),
      onDidChange(listener) { handlers.settings = listener; },
      update: async (patch) => { settingsUpdates.push(patch); },
    },
    slots: {
      update(id, patch, scope) {
        const key = typeof scope === "string" ? scope : scope.sessionId;
        if (!updates.has(key)) updates.set(key, []);
        updates.get(key).push({ id, ...patch });
      },
    },
    workbench: {
      visibleSessions: async () => visible.map(session),
      onDidChange(listener) { handlers.sessions = listener; },
    },
    context: { get: async (sessionId) => contexts[sessionId] ?? null },
    models: { onDidGenerate(listener) { handlers.generate = listener; } },
    commands: { register(id, run) { commands.set(id, run); } },
    views: { register(id, view) { views.set(id, view); }, open: async (id, scope) => { opened.push({ id, scope }); } },
  };
  await activate(ctx);
  const last = (key) => updates.get(key)?.at(-1);
  return {
    ctx, updates, warnings, commands, views, opened, settingsUpdates, contexts, handlers, values, calls, intervals, last,
    generate: (sessionId, phase, rate, extra = {}) => handlers.generate({
      sessionId, workspace: "ws", requestId: extra.requestId ?? "req-1", model: extra.model ?? { providerId: "deepseek", modelId: "deepseek-chat" },
      phase, outputTokensPerSecond: rate, ...extra,
    }),
    switchTo: (ids) => handlers.sessions({ sessions: ids.map(session) }),
    setLocale: (next) => handlers.locale({ locale: next }),
    changeSettings: () => handlers.settings({ values }),
  };
}

function assertLimits(h) {
  for (const [key, patches] of h.updates) {
    for (const patch of patches) {
      assert.ok(patch.text.length <= STATUS_MAX, `${key}: ${patch.text}`);
      assert.ok(textWidth(patch.text) <= STATUS_PX, `${key}: ${patch.text}`);
      assert.ok(patch.tooltip.length <= TOOLTIP_MAX, `${key}: ${patch.tooltip}`);
    }
  }
}

function seededDb() {
  const fx = createUsageDb();
  fx.addUserMessage("sess-a", 500);
  fx.addTurn("sess-a", "t1", "completed", 1000, 5000);
  fx.addRequest("sess-a", "t1", segment({ startedAt: 1000, firstTokenAt: 1100, completedAt: 2100 }));
  fx.addRequest("sess-a", "t1", segment({ startedAt: 3000, firstTokenAt: 3100, completedAt: 4100, output: 50 }));
  fx.addUserMessage("sess-b", 100);
  fx.addUserMessage("sess-b", 200);
  fx.addUserMessage("sess-b", 300);
  fx.addTurn("sess-b", "u1", "completed", 100, 400);
  fx.addTurn("sess-b", "u2", "completed", 200, 500);
  return fx;
}

test("older ZCode versions never touch the slot", async (t) => {
  const h = await setup(t, { version: "3.18.1" });
  assert.equal(h.updates.size, 0);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /3\.18\.2/);
});

test("activation writes an app placeholder and restores each visible session from the database", async (t) => {
  const h = await setup(t, { fx: seededDb(), visible: ["sess-a", "sess-b"] });
  assert.ok(h.last("app").text.length <= STATUS_MAX);
  assert.match(h.last("app").text, /^— 轮 · — tok\/s$/);
  // sess-a：1 轮已结束；速率取库内最近有效段；当前 provider 来自 context（未设置时退库内记录）
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 50 tok/s");
  assert.match(h.last("sess-a").tooltip, /^轮次 1 · 本轮 2 步\n/);
  // 卡片同时给出本轮与会话的 输入 / 输出 / 缓存命中 token 数和命中率
  assert.match(h.last("sess-a").tooltip, /\nDeepSeek 余额 ¥0\.61（充值 ¥0\.61 · 赠送 ¥0\.00）\n\n点击打开用量面板 →$/);
  // sess-b 没有任何请求、context 也没有 provider：不知道当前 provider，就不显示额度项。
  assert.equal(h.last("sess-b").text, "2 轮 · — tok/s");
  assert.equal(h.calls[0].url, "https://api.deepseek.com/user/balance");
  assert.equal(h.calls[0].init.headers.Authorization, "Bearer rule-deepseek");
  assertLimits(h);
});

test("streaming events drive the live rate and TTFT without changing the card height", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const before = h.last("sess-a").tooltip.split("\n").length;
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900 });
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 42 tok/s");
  assert.match(h.last("sess-a").tooltip, /^轮次 1 · 本轮 2 步 · 生成中\n/);
  assert.equal(h.last("sess-a").tooltip.split("\n").length, before);
  assertLimits(h);
});

test("the final event refreshes statistics and quota", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900 });
  await h.generate("sess-a", "final", 39.8, { timeToFirstTokenMs: 900 });
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 40 tok/s");
  assert.doesNotMatch(h.last("sess-a").tooltip, /生成中/);
  assert.match(h.last("sess-a").tooltip, /峰值 100\.0 · 均速 75\.0/);
  assert.ok(h.calls.length >= 1 && h.calls.every((call) => call.url === "https://api.deepseek.com/user/balance"));
  assertLimits(h);
});

test("a provider switch moves the quota to the matching source", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const before = h.calls.length;
  await h.generate("sess-a", "streaming", 10, { model: { providerId: "account:bigmodel-individual-coding-plan", modelId: "glm-5.4" } });
  await h.generate("sess-a", "final", 10, { model: { providerId: "account:bigmodel-individual-coding-plan", modelId: "glm-5.4" } });
  assert.equal(h.calls.length, before);
  assert.doesNotMatch(h.last("sess-a").text, /¥/);
  assert.match(h.last("sess-a").tooltip, /\nGLM Coding Plan 未配置 Key\n\n点击打开用量面板 →$/);
  assert.equal((await h.views.get("usage-dashboard").tools.quota.run({}, { view: { sessionId: "sess-a" } })).currentSource, "glm-plan");
});

test("a settings change picks up a new GLM key on the next event", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  h.values.bigmodelApiKey = "manual-glm";
  await h.changeSettings();
  await h.generate("sess-a", "final", 30, { model: { providerId: "account:bigmodel-individual-coding-plan", modelId: "glm-5.4" } });
  const call = h.calls.find((item) => item.url.includes("bigmodel"));
  assert.deepEqual([call.url, call.init.headers.Authorization], ["https://open.bigmodel.cn/api/monitor/usage/quota/limit", "Bearer manual-glm"]);
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 30 tok/s");
  assert.doesNotMatch(JSON.stringify(h.last("sess-a")), /manual-glm|rule-deepseek/);
  assertLimits(h);
});

test("sessions keep their own numbers when the workbench changes", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const a = h.last("sess-a").text;
  await h.switchTo(["sess-a", "sess-b"]);
  assert.match(h.last("sess-b").text, /^2 轮 · /);
  assert.equal(h.last("sess-a").text, a);
  await h.generate("sess-b", "streaming", 112.6);
  assert.equal(h.last("sess-a").text, a);
  assert.match(h.last("sess-b").text, /113 tok\/s/);
});

test("sessions that leave the workbench are no longer refreshed by the timer", async (t) => {
  const h = await setup(t, { fx: seededDb(), visible: ["sess-a", "sess-b"] });
  await h.switchTo(["sess-b"]);
  for (const patches of h.updates.values()) patches.length = 0;
  await h.intervals.at(-1).fn();
  assert.equal(h.updates.get("sess-a").length, 0);
  assert.ok(h.updates.get("sess-b").length >= 1);
});

test("generation events for sessions that are not visible are ignored", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  await h.generate("sess-x", "final", 40);
  assert.equal(h.updates.has("sess-x"), false);
  await h.intervals.at(-1).fn();
  assert.equal(h.updates.has("sess-x"), false, "不可见的会话不该被定时器刷新");
});

test("a refresh that finishes after its session left the workbench does not bring it back", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const pending = h.generate("sess-a", "final", 40);
  await h.switchTo([]);
  const written = h.updates.get("sess-a").length;
  await pending;
  await h.intervals.at(-1).fn();
  assert.equal(h.updates.get("sess-a").length, written, "会话离开工作台后不再写它的槽位");
});

test("a step counts once its request has completed", async (t) => {
  const fx = seededDb();
  const h = await setup(t, { fx });
  fx.addRequest("sess-a", "t1", segment({ startedAt: 5000, status: "running", firstTokenAt: null, completedAt: null, durationMs: null, ttftMs: null }));
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900 });
  // 第三段还在进行中：胶囊与会话累计只算已完成的两步，卡片的「本轮步数」也是同一口径
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 42 tok/s");
  assert.match(h.last("sess-a").tooltip, /^轮次 1 · 本轮 2 步 · 生成中\n/);
  assertLimits(h);
});

test("a locale change redraws every session", async (t) => {
  const h = await setup(t, { fx: seededDb(), visible: ["sess-a", "sess-b"] });
  await h.setLocale("en-US");
  assert.match(h.last("sess-a").text, /^1 turn · 50 tok\/s$/);
  assert.match(h.last("app").text, /^— turns · — tok\/s$/);
  assert.match(h.last("sess-b").tooltip, /Open usage dashboard →$/);
});

test("a missing usage database degrades to dashes instead of throwing", async (t) => {
  const h = await setup(t);
  assert.equal(h.last("sess-a").text, "— 轮 · — tok/s");
  // 统计项全部显示 "—"；额度不依赖 usage 库，事件里带 provider 就照常查询。
  await h.generate("sess-a", "streaming", 12.5);
  assert.equal(h.last("sess-a").text, "— 轮 · 13 tok/s");
  assert.ok(h.warnings.length >= 1);
  assertLimits(h);
});

test("the command opens the dashboard for its scope", async (t) => {
  const h = await setup(t);
  await h.commands.get("open-usage-dashboard")({ scope: { kind: "session", sessionId: "sess-a" } });
  await h.commands.get("open-usage-dashboard")({ scope: { kind: "workspace", workspace: "ws" } });
  await h.commands.get("open-usage-dashboard")({ scope: { kind: "app" } });
  assert.deepEqual(h.opened, [
    { id: "usage-dashboard", scope: { sessionId: "sess-a" } },
    { id: "usage-dashboard", scope: { workspace: "ws" } },
    { id: "usage-dashboard", scope: "app" },
  ]);
});

test("view tools expose the snapshot, quota and guarded settings", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const view = h.views.get("usage-dashboard");
  assert.equal(view.entry, "./dashboard/index.html");
  const snapshot = await view.tools.snapshot.run({}, { view: { sessionId: "sess-b" } });
  assert.equal(snapshot.sessionId, "sess-b");
  assert.deepEqual(snapshot.snapshot.turns, { total: 2, finished: 2, pending: 0 });
  const quota = await view.tools.quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual(quota.results.map((result) => [result.source, result.ok]), [["deepseek", true]]);
  const saved = await view.tools.saveSettings.run({ key: "bigmodelApiKey", value: "manual-glm" }, { view: { sessionId: "sess-a" } });
  assert.deepEqual(saved, { saved: true, key: "bigmodelApiKey" });
  assert.deepEqual(h.settingsUpdates, [{ values: { bigmodelApiKey: "manual-glm" } }]);
  await assert.rejects(view.tools.saveSettings.run({ key: "not-a-setting", value: "x" }, { view: {} }));
  assert.equal(h.settingsUpdates.length, 1);
});

test("context.get supplies the current provider when the database has no rows", async (t) => {
  const fx = createUsageDb();
  const h = await setup(t, { fx });
  assert.doesNotMatch(h.last("sess-a").text, /¥/);
  h.contexts["sess-a"] = { model: { providerId: "deepseek", modelId: "deepseek-chat" } };
  await h.switchTo(["sess-a", "sess-b"]);
  assert.match(h.last("sess-a").text, /^0 轮 · — tok\/s$/);
});
