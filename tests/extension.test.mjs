import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUsageDb } from "./helpers.mjs";
import { activate } from "../plugins/zcode-usage-meter/extension.mjs";
import { CHIP_PX, STATUS_MAX, STATUS_PX, TOOLTIP_MAX, textWidth, chipWidth } from "../plugins/zcode-usage-meter/scripts/format.mjs";

const segment = (overrides) => ({
  startedAt: 0, firstTokenAt: 100, completedAt: 1100, durationMs: 1100, ttftMs: 800, input: 1000, cacheRead: 900, output: 100,
  providerId: "deepseek", modelId: "deepseek-chat", ...overrides,
});
const deepseekBalance = { balance_infos: [{ currency: "CNY", total_balance: "0.61", granted_balance: "0.00", topped_up_balance: "0.61" }] };
// GLM Coding Plan 的响应：unit 3 × 5 是 5 小时窗口，unit 6 × 1 是本周窗口；percentage 是已用百分比
const glmWindow = (used, total, unit, number) => ({ type: "CREDIT_LIMIT", unit, number, usage: total, currentValue: Math.round(total * used / 100), remaining: total - Math.round(total * used / 100), percentage: used });
const glmOne = { code: 200, data: { limits: [glmWindow(10, 2000, 3, 5)] } };
const glmTwo = (five, weekly) => ({ code: 200, data: { level: "lite", limits: [glmWindow(five, 2000, 3, 5), glmWindow(weekly, 10000, 6, 1)] } });
const rule = (providerId, extra = {}) => ({ providerId, templateId: "zhipu-glm", providerName: null, config: {}, ...extra });
const seat = (providerId, providerName, apiKey) => rule(providerId, { providerName, config: { access: { type: "api-key", apiKey } } });
const providerConfig = {
  schemaVersion: 1,
  config: { providerConfigRules: { providerRules: [
    { providerId: "deepseek", templateId: "deepseek", providerName: "DeepSeek", config: { access: { type: "api-key", apiKey: "rule-deepseek" } } },
    rule("account:bigmodel-individual-coding-plan"),
  ] } },
};
// 同一来源下的两个席位：两个 BigModel provider，各配一把明文 Key
const twoSeats = {
  schemaVersion: 1,
  config: { providerConfigRules: { providerRules: [
    seat("seat-a", "BigModel Coding Plan 2", "key-a"),
    seat("seat-b", "BigModel Coding Plan", "key-b"),
  ] } },
};
const session = (sessionId) => ({ sessionId, workspace: "ws", isDraft: false, focused: true });
const GLM = { providerId: "account:bigmodel-individual-coding-plan", modelId: "glm-5.4" };

// extensionVersion / extensionPath / activateOptions 只给「有新版本」的用例用：让插件看起来像从本项目的 GitHub 市场装出来的。
async function setup(t, { version = "4.2.1", locale = "zh-CN", visible = ["sess-a"], fx = null, settings = {}, config = providerConfig, context = {}, hidden = null, respond = null, models: modelList = [{ providerId: "account:bigmodel-individual-coding-plan", modelId: "glm-5.4" }], extensionVersion = "1.1.0", extensionPath = null, activateOptions = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "usage-hub-ext-"));
  mkdirSync(join(root, "app.asar"));
  writeFileSync(join(root, "app.asar", "package.json"), JSON.stringify({ version }));
  const dataRoot = join(root, "data-root");
  mkdirSync(join(dataRoot, ".zcode", "v2"), { recursive: true });
  writeFileSync(join(dataRoot, ".zcode", "v2", "provider_config.json"), JSON.stringify(config));
  const dataPath = join(root, "data");
  if (hidden) {
    mkdirSync(dataPath, { recursive: true });
    writeFileSync(join(dataPath, "hidden-sources.json"), JSON.stringify(hidden));
  }

  const previous = { resourcesPath: process.resourcesPath, db: process.env.ZCODE_USAGE_DB, fetch: globalThis.fetch, interval: globalThis.setInterval };
  const intervals = [];
  Object.defineProperty(process, "resourcesPath", { value: root, configurable: true });
  process.env.ZCODE_USAGE_DB = fx ? fx.path : join(root, "missing", "db.sqlite");
  globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return { unref() {} }; };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    const payload = respond ? respond(url, init) : url.includes("deepseek") ? deepseekBalance : url.includes("bigmodel") ? glmOne : null;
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
  const contexts = { ...context };
  const contextInputs = [];
  const modelCalls = { list: null };
  const handlers = {};
  const values = { dataRoot, ...settings };
  const ctx = {
    extension: { id: "zcode-usage-meter", version: extensionVersion, path: extensionPath ?? join(root, "plugin"), dataPath },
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
    // 照真实宿主的行为：入参是 { sessionId }，返回 { sessionId, modelSelection }；传裸的 id 会被宿主拒掉。
    context: {
      get: async (input) => {
        contextInputs.push(input);
        const modelSelection = contexts[input?.sessionId] ?? null;
        return modelSelection ? { sessionId: input.sessionId, modelSelection } : null;
      },
    },
    // 各 provider 提供的模型（models.list）；默认只有会话在用的那个 provider 有 GLM-5.4。记下调用次数。
    models: {
      onDidGenerate(listener) { handlers.generate = listener; },
      list: async () => { modelCalls.list++; return modelList; },
    },
    commands: { register(id, run) { commands.set(id, run); } },
    views: { register(id, view) { views.set(id, view); }, open: async (id, scope) => { opened.push({ id, scope }); } },
  };
  await activate(ctx, activateOptions);
  const last = (key) => updates.get(key)?.at(-1);
  // 等后台的刷新（设置变化后的重新配置、定时器触发的那一轮）跑完
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };
  // 等启动后那次「检查更新」跑完（它用的是真的 setTimeout）
  const settleUpdate = async () => { for (let i = 0; i < 4; i++) { await new Promise((resolve) => setTimeout(resolve, 5)); await settle(); } };
  return {
    ctx, updates, warnings, commands, views, opened, settingsUpdates, contexts, contextInputs, modelCalls, handlers, values, calls, intervals, last, settle, settleUpdate,
    generate: (sessionId, phase, rate, extra = {}) => handlers.generate({
      sessionId, workspace: "ws", requestId: extra.requestId ?? "req-1", model: extra.model ?? { providerId: "deepseek", modelId: "deepseek-chat" },
      phase, outputTokensPerSecond: rate, ...extra,
    }),
    switchTo: (ids) => handlers.sessions({ sessions: ids.map(session) }),
    setLocale: (next) => handlers.locale({ locale: next }),
    changeSettings: () => handlers.settings({ values }),
    tools: () => views.get("usage-dashboard").tools,
  };
}

// 胶囊 ≤ 40 字符且放得下、卡片 ≤ 200 字符。额度胶囊带 emoji 彩点，宽度要用 chipWidth（textWidth 会低估 emoji）。
const isQuotaChip = (text) => /\p{Extended_Pictographic}/u.test(text);
function assertLimits(h) {
  for (const [key, patches] of h.updates) {
    for (const patch of patches) {
      assert.ok(patch.text.length <= STATUS_MAX, `${key}: ${patch.text}`);
      const quota = isQuotaChip(patch.text);
      const width = quota ? chipWidth(patch.text) : textWidth(patch.text);
      assert.ok(width <= (quota ? CHIP_PX : STATUS_PX), `${key}: ${patch.text} (${width}px)`);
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

const balanceCard = "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n\n点击打开用量面板 →";
const glmSeat = (two) => ({ fx: seededDb(), settings: { bigmodelApiKey: "manual-glm" }, respond: (url) => (url.includes("bigmodel") ? (two ? glmTwo(...two) : glmOne) : null) });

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
  // DeepSeek 是余额类来源，没有额度窗口：胶囊退回「轮数 · 步数 · 速率」，卡片显示余额
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 50 tok/s");
  assert.equal(h.last("sess-a").tooltip, balanceCard);
  // sess-b 没有任何请求、context 也没有 provider：不知道当前 provider，就没有额度可显示
  assert.equal(h.last("sess-b").text, "2 轮 · — tok/s");
  assert.equal(h.last("sess-b").tooltip, "额度 —\n\n点击打开用量面板 →");
  assert.equal(h.calls[0].url, "https://api.deepseek.com/user/balance");
  assert.equal(h.calls[0].init.headers.Authorization, "Bearer rule-deepseek");
  assertLimits(h);
});

test("streaming events drive the live rate and leave the card unchanged", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const before = h.last("sess-a").tooltip;
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900 });
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 42 tok/s");
  // 卡片只有额度一行，不跟着速率变
  assert.equal(h.last("sess-a").tooltip, before);
  assertLimits(h);
});

test("the final event refreshes statistics and quota", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const before = h.calls.length;
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900 });
  await h.generate("sess-a", "final", 39.8, { timeToFirstTokenMs: 900 });
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 40 tok/s");
  assert.equal(h.last("sess-a").tooltip, balanceCard);
  assert.ok(h.calls.length >= before && h.calls.every((call) => call.url === "https://api.deepseek.com/user/balance"));
  assertLimits(h);
});

test("a provider switch moves the quota to the matching source", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const before = h.calls.length;
  await h.generate("sess-a", "streaming", 10, { model: GLM });
  await h.generate("sess-a", "final", 10, { model: GLM });
  // GLM 这个 provider 没有明文 Key：不发请求，胶囊退回轮数写法，卡片写原因
  assert.equal(h.calls.length, before);
  assert.doesNotMatch(h.last("sess-a").text, /¥/);
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 10 tok/s");
  assert.equal(h.last("sess-a").tooltip, "GLM Coding Plan 未配置 Key\n\n点击打开用量面板 →");
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.equal(quota.currentSource, "glm-plan");
});

test("a settings change picks up a new GLM key on the next event", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  h.values.bigmodelApiKey = "manual-glm";
  await h.changeSettings();
  await h.settle();
  await h.generate("sess-a", "final", 30, { model: GLM });
  const call = h.calls.find((item) => item.url.includes("bigmodel"));
  assert.deepEqual([call.url, call.init.headers.Authorization], ["https://open.bigmodel.cn/api/monitor/usage/quota/limit", "Bearer manual-glm"]);
  // 查到额度后胶囊换成当前席位的额度（这个响应只有一个窗口）；卡片是同一份额度的长文案
  assert.equal(h.last("sess-a").text, "🟢5h 90%");
  assert.equal(h.last("sess-a").tooltip, "5小时 剩余90%\n\n点击打开用量面板 →");
  assert.doesNotMatch(JSON.stringify(h.last("sess-a")), /manual-glm|rule-deepseek/);
  assertLimits(h);
});

test("the chip shows both windows of the seat and the card spells them out", async (t) => {
  const h = await setup(t, glmSeat([38, 9]));
  await h.generate("sess-a", "final", 30, { model: GLM });
  assert.equal(h.last("sess-a").text, "🟢5h 62% 🟢周 91%");
  assert.equal(h.last("sess-a").tooltip, "5小时 剩余62% · 本周 剩余91%\n\n点击打开用量面板 →");
  assertLimits(h);
});

test("the chip's dots turn orange and red as the seat runs out", async (t) => {
  // 5 小时窗口剩 10%（≤ 20%，橙）、本周窗口剩 3%（≤ 5%，红）：与面板环形仪表同规则
  const h = await setup(t, glmSeat([90, 97]));
  await h.generate("sess-a", "final", 30, { model: GLM });
  assert.equal(h.last("sess-a").text, "🟠5h 10% 🔴周 3%");
  assertLimits(h);
});

test("the compact chip setting tightens the chip for an enlarged interface font", async (t) => {
  const h = await setup(t, glmSeat([38, 9]));
  await h.generate("sess-a", "final", 30, { model: GLM });
  assert.equal(h.last("sess-a").text, "🟢5h 62% 🟢周 91%");
  h.values.compactQuotaChip = true;
  await h.changeSettings();
  await h.settle();
  // 文字 13px 时也放得进宿主 128px 的文字区
  assert.equal(h.last("sess-a").text, "🟢5h 62% 🟢周91%");
  assert.ok(chipWidth(h.last("sess-a").text) * 13 / 12 <= 128);
});

test("context.get is called the way the host requires and the session's model is remembered", async (t) => {
  // 上游一直传的是裸的会话 id，宿主要的是 { sessionId }，所以这个调用从第一天起就在失败
  // （日志里每次启动一条 "session context unavailable context.get: Invalid input: expected object, received string"）。
  const h = await setup(t, {
    fx: seededDb(), context: { "sess-a": { providerId: "account:bigmodel-individual-coding-plan", modelId: "glm-5.4" } },
    settings: { bigmodelApiKey: "manual-glm" }, respond: (url) => (url.includes("bigmodel") ? glmTwo(38, 9) : null),
  });
  // 上下文生效：不发任何生成事件，胶囊也是当前席位的额度
  assert.equal(h.last("sess-a").text, "🟢5h 62% 🟢周 91%");
  assert.deepEqual(h.contextInputs, [{ sessionId: "sess-a" }]);
  assert.ok(!h.warnings.some((message) => /session context/.test(message)), h.warnings.join("\n"));
});

test("the session's model decides which seat is worth switching to", async (t) => {
  const respond = (url, init) => (url.includes("bigmodel") ? (init.headers.Authorization === "Bearer key-b" ? glmTwo(38, 9) : glmTwo(95, 10)) : null);
  // 会话在席位 A（5 小时窗口剩 5%），席位 B 剩 62%。
  const both = await setup(t, {
    fx: seededDb(), config: twoSeats, respond,
    context: { "sess-a": { providerId: "seat-a", modelId: "glm-5.4" } },
    models: [{ providerId: "seat-a", modelId: "glm-5.4" }, { providerId: "seat-b", modelId: "glm-5.4" }, { providerId: "seat-b", modelId: "glm-5.3" }],
  });
  assert.equal(both.last("sess-a").text, "🔴5h 5% 🟢周 90%");
  // 悬停卡片：额度一行 + 建议一行 + 引导行
  assert.equal(both.last("sess-a").tooltip, "5小时 剩余5% · 本周 剩余90%\n↷ 建议换到 BigModel Coding Plan（5h 剩余 62%）\n\n点击打开用量面板 →");
  const quota = await both.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.equal(quota.switchTo.source, quota.results[1].source);
  assert.deepEqual([quota.switchTo.label, quota.switchTo.window, quota.switchTo.percentRemaining, quota.switchTo.resetAt], ["BigModel Coding Plan", { zh: "5h", en: "5h" }, 0.62, null]);
  // 模型列表只拉一次（一分钟内复用）
  const before = both.modelCalls.list;
  await both.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.equal(both.modelCalls.list, before);

  // 席位 B 不能跑当前模型：不建议
  const noModel = await setup(t, {
    fx: seededDb(), config: twoSeats, respond,
    context: { "sess-a": { providerId: "seat-a", modelId: "glm-5.4" } },
    models: [{ providerId: "seat-a", modelId: "glm-5.4" }, { providerId: "seat-b", modelId: "glm-5.3" }],
  });
  assert.equal(noModel.last("sess-a").tooltip, "5小时 剩余5% · 本周 剩余90%\n\n点击打开用量面板 →");
  assert.equal((await noModel.tools().quota.run({}, { view: { sessionId: "sess-a" } })).switchTo, null);

  // 模型列表拿不到：不建议（宁可不提示，也不提示一个切过去会失败的席位）
  const noModels = await setup(t, { fx: seededDb(), config: twoSeats, respond, context: { "sess-a": { providerId: "seat-a", modelId: "glm-5.4" } }, models: null });
  assert.equal((await noModels.tools().quota.run({}, { view: { sessionId: "sess-a" } })).switchTo, null);

  // 当前席位额度还充裕：不建议
  const roomy = await setup(t, {
    fx: seededDb(), config: twoSeats, respond: (url) => (url.includes("bigmodel") ? glmTwo(38, 9) : null),
    context: { "sess-a": { providerId: "seat-a", modelId: "glm-5.4" } },
    models: [{ providerId: "seat-a", modelId: "glm-5.4" }, { providerId: "seat-b", modelId: "glm-5.4" }],
  });
  assert.equal((await roomy.tools().quota.run({}, { view: { sessionId: "sess-a" } })).switchTo, null);
  assert.equal(roomy.last("sess-a").tooltip, "5小时 剩余62% · 本周 剩余91%\n\n点击打开用量面板 →");
});

// ── 有新版本时提醒 ──
// 搭一个「像从本项目的 GitHub 市场装出来的」环境：假的家目录（带插件市场注册表）+ 形状正确的插件路径。
// 注册表和路径都在临时目录里，绝不碰真实的 ~/.zcode。
const PUBLISHED = "hungry-tacoo/zcode-usage-meter";
const MANIFEST_URL = `https://raw.githubusercontent.com/${PUBLISHED}/main/marketplace.json`;
const publishedManifest = (version) => ({ name: "zcode-usage-meter-market", plugins: [{ name: "zcode-usage-meter", version }, { name: "zcode-usage-tokens", version: "99.0.0" }] });

function fakeInstall(t, { repo = PUBLISHED } = {}) {
  const home = mkdtempSync(join(tmpdir(), "usage-home-"));
  mkdirSync(join(home, ".zcode", "cli", "plugins"), { recursive: true });
  writeFileSync(join(home, ".zcode", "cli", "plugins", "known_marketplaces.json"), JSON.stringify({ version: 1, marketplaces: [
    { id: "zcode-plugins-official", name: "zcode-plugins-official", source: { source: "url", url: "https://cdn.example.com/marketplace.json" } },
    { id: "zcode-usage-meter-market", name: "zcode-usage-meter-market", source: { source: "github", repo } },
  ] }));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, path: join(home, ".zcode", "cli", "plugins", "cache", "zcode-usage-meter-market", "zcode-usage-meter", "1.1.0") };
}

test("a newer published version is reported to the dashboard and the hover card; nothing else is contacted", async (t) => {
  const install = fakeInstall(t);
  const updateCalls = [];
  // 首检延迟：启动最忙的那一下不查，过一会儿才查。这里设 150ms，能明显看到「之前不查、之后查」
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 150, fetch: async (url, init) => {
      updateCalls.push({ url, init });
      return new Response(JSON.stringify(publishedManifest("1.2.0")), { status: 200 });
    } },
  });
  // 首检到点之前：悬停卡片没有提醒，面板工具也不会触发检查
  await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  await h.settle();
  assert.equal(updateCalls.length, 0);
  assert.equal(h.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n\n点击打开用量面板 →");
  // 到点后查了一次：只请求那一个地址，不带任何头
  await new Promise((resolve) => setTimeout(resolve, 200));
  await h.settleUpdate();
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].url, MANIFEST_URL);
  assert.equal(updateCalls[0].init.headers, undefined);
  // 额度接口的请求照旧只发给厂商；检查更新的请求不和它们混在一起
  // 额度接口的请求照旧只发给厂商；检查更新的请求不和它们混在一起
  assert.ok(h.calls.every((call) => !String(call.url).includes("github")), h.calls.map((call) => call.url).join());
  // 查到之后悬停卡片多了一行
  assert.equal(h.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n↑ 有新版本 1.2.0：在 设置 → 插件 里更新\n\n点击打开用量面板 →");
  // 面板工具带回版本信息
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  await h.settle();
  assert.deepEqual([quota.updateTo, quota.currentVersion], [{ version: "1.2.0" }, "1.1.0"]);
  // 限频：之后再刷新额度不会重复联网
  await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  await h.settle();
  assert.equal(updateCalls.length, 1);
  // 换语言后提醒跟着换
  await h.setLocale("en-US");
  assert.match(h.last("sess-a").tooltip, /↑ Version 1\.2\.0 available/);
});

test("with no newer version, or offline, the plugin behaves exactly as before", async (t) => {
  const outcomes = [publishedManifest("1.1.0"), publishedManifest("1.0.0"), { plugins: [] }, "<html>not json</html>"];
  for (const outcome of outcomes) {
    const install = fakeInstall(t);
    const h = await setup(t, {
      fx: seededDb(), extensionPath: install.path,
      activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: async () => new Response(typeof outcome === "string" ? outcome : JSON.stringify(outcome), { status: 200 }) },
    });
    await h.settleUpdate();
    assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).updateTo, null, JSON.stringify(outcome).slice(0, 40));
    assert.equal(h.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n\n点击打开用量面板 →");
  }
  // 断网 / 证书校验失败：用户那边什么都不显示，但日志里留一条原因（不然功能静默失效了没人知道）
  const install = fakeInstall(t);
  const offline = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: async () => { throw new TypeError("fetch failed"); } },
  });
  await offline.settleUpdate();
  assert.equal((await offline.tools().quota.run({}, { view: { sessionId: "sess-a" } })).updateTo, null);
  // 额度、悬停卡片都和没有这个功能时一样
  assert.equal(offline.last("sess-a").text, "1 轮 2 步 · 50 tok/s");
  assert.equal(offline.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n\n点击打开用量面板 →");
  assert.equal(offline.warnings.filter((message) => /could not check for updates/.test(message)).length, 1, offline.warnings.join("\n"));
  assert.match(offline.warnings.find((message) => /could not check for updates/.test(message)), /fetch failed/);
  // 再刷新几次：同一种原因不重复写
  await offline.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  await offline.settleUpdate();
  assert.equal(offline.warnings.filter((message) => /could not check for updates/.test(message)).length, 1);
});

test("the certificate error a re-signing proxy causes is named in the log, not swallowed", async (t) => {
  // 一种真实网络环境（2026-12-24 实测）：本机代理重签 GitHub 的证书，ZCode 运行时里 fetch 报
  // UNABLE_TO_VERIFY_LEAF_SIGNATURE。这时功能用不了，但必须能在日志里看出来。
  const install = fakeInstall(t);
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("self-signed certificate in certificate chain"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }) });
    } },
  });
  await h.settleUpdate();
  assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).updateTo, null);
  assert.match(h.last("sess-a").tooltip, /^余额 ¥0\.61/);
  const line = h.warnings.find((message) => /could not check for updates/.test(message));
  assert.match(line ?? "", /UNABLE_TO_VERIFY_LEAF_SIGNATURE/, h.warnings.join("\n"));
});

test("a local checkout or someone else's fork never asks GitHub about updates", async (t) => {
  const updateCalls = [];
  const fetch = async (url) => { updateCalls.push(url); return new Response(JSON.stringify(publishedManifest("9.9.9")), { status: 200 }); };
  // 普通的测试桩（插件路径是临时目录，不是从市场装的）
  const local = await setup(t, { fx: seededDb(), activateOptions: { firstUpdateCheckMs: 0, fetch } });
  await local.settleUpdate();
  assert.equal((await local.tools().quota.run({}, { view: { sessionId: "sess-a" } })).updateTo, null);
  // 别人的 fork
  const fork = fakeInstall(t, { repo: "someone-else/zcode-usage-meter" });
  const other = await setup(t, { fx: seededDb(), extensionPath: fork.path, activateOptions: { home: fork.home, firstUpdateCheckMs: 0, fetch } });
  await other.settleUpdate();
  await other.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  await other.settle();
  assert.equal(updateCalls.length, 0, updateCalls.join());
  assert.equal(other.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n\n点击打开用量面板 →");
});

test("the update the extension reported reaches the dashboard data", async (t) => {
  const install = fakeInstall(t);
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: async () => new Response(JSON.stringify(publishedManifest("1.2.0")), { status: 200 }) },
  });
  await h.settleUpdate();
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  // 面板是另一段代码（dashboard/index.html），它怎么画由 tests/dashboard.test.mjs 负责；这里只确认数据到位
  assert.deepEqual([quota.updateTo?.version, quota.currentVersion], ["1.2.0", "1.1.0"]);
});

test("turning the checkForUpdates setting off stops the requests and clears the reminder", async (t) => {
  const install = fakeInstall(t);
  const updateCalls = [];
  const fetch = async () => { updateCalls.push(1); return new Response(JSON.stringify(publishedManifest("1.2.0")), { status: 200 }); };
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch },
  });
  await h.settleUpdate();
  assert.equal(updateCalls.length, 1);
  assert.match(h.last("sess-a").tooltip, /有新版本 1\.2\.0/);
  // 关掉开关：不再联网，已经显示的提醒收掉
  h.values.checkForUpdates = false;
  await h.changeSettings();
  await h.settle();
  assert.equal(updateCalls.length, 1);
  assert.equal(h.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n\n点击打开用量面板 →");
  assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).updateTo, null);
  await h.intervals.at(-1).fn();
  await h.settle();
  assert.equal(updateCalls.length, 1);
  // 重新打开：恢复检查（限频还在，所以不立刻重查；到点后会查）
  h.values.checkForUpdates = true;
  await h.changeSettings();
  await h.settle();
  assert.equal(updateCalls.length, 1);
});

test("with the setting off from the start, the plugin never contacts GitHub — not even on first run", async (t) => {
  const install = fakeInstall(t);
  const updateCalls = [];
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path, settings: { checkForUpdates: false },
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: async () => { updateCalls.push(1); return new Response(JSON.stringify(publishedManifest("9.9.9")), { status: 200 }); } },
  });
  await h.settleUpdate();
  await h.intervals.at(-1).fn();
  await h.settle();
  assert.equal(updateCalls.length, 0);
  assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).updateTo, null);
  assert.doesNotMatch(h.last("sess-a").tooltip, /有新版本/);
  // 关着的时候连失败日志也不写
  assert.ok(!h.warnings.some((message) => /could not check for updates/.test(message)), h.warnings.join("\n"));
});

test("two seats of one plan: the chip follows the session's seat and the panel tool lists both", async (t) => {
  const h = await setup(t, {
    fx: seededDb(), config: twoSeats,
    context: { "sess-a": { providerId: "seat-b", modelId: "glm-5.4" } },
    respond: (url, init) => (url.includes("bigmodel") ? (init.headers.Authorization === "Bearer key-b" ? glmTwo(38, 9) : glmTwo(80, 40)) : null),
  });
  // 两个席位各用自己的 Key 查了一次
  const glmCalls = () => h.calls.filter((call) => call.url.includes("bigmodel")).map((call) => call.init.headers.Authorization);
  assert.deepEqual(glmCalls(), ["Bearer key-a", "Bearer key-b"]);
  // 会话在席位 B 上：胶囊是 B 的额度（剩 62% / 91%），不是排在最前的 A（剩 20% / 60%）
  assert.equal(h.last("sess-a").text, "🟢5h 62% 🟢周 91%");
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual(quota.results.map((result) => result.label), ["BigModel Coding Plan 2", "BigModel Coding Plan"]);
  // 实例 id = 来源 id + Key 指纹；「当前」是会话所在席位的那一个
  assert.ok(quota.results.every((result) => /^glm-plan@[0-9a-f]{8}$/.test(result.source)), quota.results.map((result) => result.source).join());
  assert.equal(quota.results.find((result) => result.source === quota.currentSourceId).label, "BigModel Coding Plan");
  assert.deepEqual([quota.currentSource, quota.providerKnown, quota.hidden], ["glm-plan", true, []]);
  // 会话切到席位 A：胶囊跟着换（不发新请求，用的是各自已有的结果）
  const callsBefore = h.calls.length;
  h.contexts["sess-a"] = { providerId: "seat-a", modelId: "glm-5.4" };
  await h.switchTo(["sess-a"]);
  assert.equal(h.last("sess-a").text, "🟠5h 20% 🟢周 60%");
  assert.equal(h.calls.length, callsBefore);
  assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).currentSourceId, quota.results[0].source);
  // 两把 Key 都不出现在胶囊、卡片和工具返回值里
  assert.doesNotMatch(JSON.stringify([h.last("sess-a"), quota]), /key-a|key-b/);
  assertLimits(h);
});

test("hidden cards are stored by instance id and checked against the seats that exist", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const tools = h.tools();
  const deepseek = (await tools.quota.run({}, { view: { sessionId: "sess-a" } })).results[0].source;
  assert.match(deepseek, /^deepseek@[0-9a-f]{8}$/);
  const file = join(h.ctx.extension.dataPath, "hidden-sources.json");
  // 隐藏 → 写进插件数据目录；quota 工具把隐藏列表带给面板（卡片本身仍在结果里，由面板决定不画）
  assert.deepEqual(await tools.setHidden.run({ source: deepseek, hidden: true }), { hidden: [deepseek] });
  assert.equal(readFileSync(file, "utf8"), JSON.stringify([deepseek]));
  assert.deepEqual((await tools.quota.run({}, { view: { sessionId: "sess-a" } })).hidden, [deepseek]);
  // 恢复
  assert.deepEqual(await tools.setHidden.run({ source: deepseek, hidden: false }), { hidden: [] });
  // 不认识的 id 不能隐藏；缺 id 直接报错；文件里不留别的东西
  await assert.rejects(tools.setHidden.run({ source: "glm-plan@00000000", hidden: true }), /Unknown source/);
  await assert.rejects(tools.setHidden.run({ source: "  ", hidden: true }), /source is required/);
  assert.equal(readFileSync(file, "utf8"), "[]");
});

test("hidden ids of seats that no longer exist are cleaned up on the next change", async (t) => {
  const stale = ["glm-plan@00000000", "deepseek@11111111"];
  const h = await setup(t, { fx: seededDb(), hidden: stale });
  const tools = h.tools();
  // 启动时照旧读出来（面板拿隐藏列表去对卡片，对不上的不显示，也不出现在「已隐藏」一栏）
  assert.deepEqual((await tools.quota.run({}, { view: { sessionId: "sess-a" } })).hidden, stale);
  const deepseek = (await tools.quota.run({}, { view: { sessionId: "sess-a" } })).results[0].source;
  // 任何一次改动都顺手把已经不存在的 id 清掉
  assert.deepEqual(await tools.setHidden.run({ source: deepseek, hidden: true }), { hidden: [deepseek] });
  assert.equal(readFileSync(join(h.ctx.extension.dataPath, "hidden-sources.json"), "utf8"), JSON.stringify([deepseek]));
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
  // 第三段还在进行中：胶囊只算已完成的两步；步数与「生成中」的状态在面板里看，卡片只有额度
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 42 tok/s");
  assert.doesNotMatch(h.last("sess-a").tooltip, /步|生成中/);
  assertLimits(h);
});

test("a locale change redraws every session", async (t) => {
  const h = await setup(t, { fx: seededDb(), visible: ["sess-a", "sess-b"] });
  await h.setLocale("en-US");
  assert.match(h.last("sess-a").text, /^1 turn · 50 tok\/s$/);
  assert.match(h.last("app").text, /^— turns · — tok\/s$/);
  assert.match(h.last("sess-b").tooltip, /Open usage dashboard →$/);
});

test("a locale change also redraws a quota chip in the other language", async (t) => {
  const h = await setup(t, glmSeat([38, 9]));
  await h.generate("sess-a", "final", 30, { model: GLM });
  assert.equal(h.last("sess-a").text, "🟢5h 62% 🟢周 91%");
  await h.setLocale("en-US");
  assert.equal(h.last("sess-a").text, "🟢5h 62% 🟢wk 91%");
  assert.equal(h.last("sess-a").tooltip, "5-hour 62% left · weekly 91% left\n\nOpen usage dashboard →");
  assertLimits(h);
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
  // 结果按来源实例给：id 是「来源 @ Key 指纹」
  assert.deepEqual(quota.results.map((result) => [result.source.split("@")[0], result.ok]), [["deepseek", true]]);
  assert.deepEqual([quota.currentSource, quota.providerKnown, quota.hidden], ["deepseek", true, []]);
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
  h.contexts["sess-a"] = { providerId: "deepseek", modelId: "deepseek-chat" };
  await h.switchTo(["sess-a", "sess-b"]);
  assert.match(h.last("sess-a").text, /^0 轮 · — tok\/s$/);
});
