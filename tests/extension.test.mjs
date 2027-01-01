import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
// 一个没有额度来源的 provider：会话跑在它上面时胶囊退回「轮数 · 步数 · 速率」（统计类用例用它）
const PLAIN = { providerId: "plain", modelId: "plain-model" };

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
  const infos = [];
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
    log: { info: (message) => infos.push(String(message)), warn: (message) => warnings.push(String(message)), error: (message) => warnings.push(String(message)) },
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
  // 测试不联网：证书校验失败后的第二条路默认关着（系统里读不到根证书），用例需要时自己通过 activateOptions 传入
  const handles = await activate(ctx, { systemCa: () => null, getWithCa: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) }); }, ...activateOptions });
  const last = (key) => updates.get(key)?.at(-1);
  // 等后台的刷新（设置变化后的重新配置、定时器触发的那一轮）跑完
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };
  // activate() 一注册完就返回（宿主给它 10 秒上限，首屏恢复放到了后台），所以这里要等后台的启动链跑完再用例才开始
  await settle();
  await settle();
  // 等启动后那次「检查更新」跑完（它用的是真的 setTimeout）
  const settleUpdate = async () => { for (let i = 0; i < 4; i++) { await new Promise((resolve) => setTimeout(resolve, 5)); await settle(); } };
  return {
    ctx, updates, warnings, infos, commands, views, opened, settingsUpdates, contexts, contextInputs, modelCalls, handlers, values, calls, intervals, last, settle, settleUpdate,
    checkPeakRule: () => handles.checkPeakRule(),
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

test("activation returns within the host's 10 s budget even when every host call and every network request hangs", async (t) => {
  // 2026-12-31 实测：ZCode 启动时宿主正忙（自己的 RPC 有的要 5 秒）+ 网络不通（额度请求 10 秒超时），
  // 旧版 activate() 把首屏恢复（宿主 RPC + 额度请求）串在返回之前，10 秒没返回，宿主记
  // 「activate() did not finish within 10s」并把扩展停掉——底栏胶囊整个消失，直到下次重启。
  // 现在：注册完就返回；首屏恢复在后台跑，挂住也只是晚点出现。
  const root = mkdtempSync(join(tmpdir(), "usage-hub-slow-"));
  mkdirSync(join(root, "app.asar"));
  writeFileSync(join(root, "app.asar", "package.json"), JSON.stringify({ version: "4.2.4" }));
  const previous = { resourcesPath: process.resourcesPath, db: process.env.ZCODE_USAGE_DB, fetch: globalThis.fetch };
  Object.defineProperty(process, "resourcesPath", { value: root, configurable: true });
  process.env.ZCODE_USAGE_DB = join(root, "missing", "db.sqlite");
  // 「挂住」= 很久才返回。真机上宿主的调用有的要 5 秒、额度请求 10 秒超时；这里取 1.5 秒：比读界面语言的上限（1 秒）长，
  // 足以证明 activate() 没有等它，又不会把整套测试拖慢
  const hang = () => new Promise((resolve) => setTimeout(() => resolve(undefined), 1_500));
  globalThis.fetch = hang;
  t.after(() => {
    Object.defineProperty(process, "resourcesPath", { value: previous.resourcesPath, configurable: true });
    if (previous.db == null) delete process.env.ZCODE_USAGE_DB; else process.env.ZCODE_USAGE_DB = previous.db;
    globalThis.fetch = previous.fetch;
    rmSync(root, { recursive: true, force: true });
  });
  const registered = { views: false, commands: false, slot: 0 };
  const ctx = {
    extension: { id: "zcode-usage-meter", version: "1.3.1", path: join(root, "plugin"), dataPath: join(root, "data") },
    log: { info() {}, warn() {}, error() {} },
    env: { get: hang, onDidChange() {} },
    settings: { get: hang, update: hang, onDidChange() {} },
    workbench: { visibleSessions: hang, onDidChange() {} },
    context: { get: hang },
    models: { onDidGenerate() {}, onDidSelect() {}, list: hang },
    slots: { update(id, patch) { registered.slot++; } },
    views: { register(id, view) { registered.views = view.tools && typeof view.tools.quota?.run === "function"; }, open: async () => {} },
    commands: { register(id, run) { registered.commands = typeof run === "function"; } },
  };
  const started = Date.now();
  await activate(ctx, { systemCa: () => null, getWithCa: hang, firstUpdateCheckMs: 60_000 });
  const elapsed = Date.now() - started;
  // 唯一还等的宿主调用是读界面语言（最多 1 秒）；其余全部不等
  assert.ok(elapsed < 2_000, `activate() took ${elapsed} ms`);
  // 注册在返回前全部完成；胶囊的占位由后台的首屏恢复去写（这里宿主的 settings.get 还挂着，所以还没写）
  assert.deepEqual([registered.views, registered.commands], [true, true]);
  assert.equal(registered.slot, 0);
  // 后台链在宿主的调用陆续回来后把胶囊补上（settings.get 1.5 秒后才回；等它）
  await new Promise((resolve) => setTimeout(resolve, 1_800));
  assert.ok(registered.slot > 0, "the background startup never wrote the slot");
});

test("activation writes an app placeholder and restores each visible session from the database", async (t) => {
  const h = await setup(t, { fx: seededDb(), visible: ["sess-a", "sess-b"] });
  assert.ok(h.last("app").text.length <= STATUS_MAX);
  assert.match(h.last("app").text, /^— 轮 · — tok\/s$/);
  // sess-a：DeepSeek 是余额类来源，没有额度窗口：胶囊直接写余额；¥0.61 低于默认的提醒线 5，带 🟠。卡片是余额明细
  assert.equal(h.last("sess-a").text, "🟠¥0.61");
  assert.equal(h.last("sess-a").tooltip, balanceCard);
  // sess-b 没有任何请求、context 也没有 provider：不知道当前 provider，就没有额度可显示
  assert.equal(h.last("sess-b").text, "2 轮 · — tok/s");
  assert.equal(h.last("sess-b").tooltip, "额度 —\n\n点击打开用量面板 →");
  assert.equal(h.calls[0].url, "https://api.deepseek.com/user/balance");
  assert.equal(h.calls[0].init.headers.Authorization, "Bearer rule-deepseek");
  assertLimits(h);
});

test("streaming events drive the live rate and leave the card unchanged", async (t) => {
  const h = await setup(t, { fx: seededDb(), context: { "sess-a": PLAIN } });
  const before = h.last("sess-a").tooltip;
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900, model: PLAIN });
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 42 tok/s");
  // 卡片只有额度一行，不跟着速率变
  assert.equal(h.last("sess-a").tooltip, before);
  assertLimits(h);
});

test("the final event refreshes statistics and quota", async (t) => {
  const h = await setup(t, { fx: seededDb(), context: { "sess-a": PLAIN } });
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900, model: PLAIN });
  await h.generate("sess-a", "final", 39.8, { timeToFirstTokenMs: 900, model: PLAIN });
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 40 tok/s");
  assertLimits(h);
});

test("a balance session's chip shows the balance itself, and the final event reads it again", async (t) => {
  const h = await setup(t, { fx: seededDb() });
  const before = h.calls.length;
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900 });
  await h.generate("sess-a", "final", 39.8, { timeToFirstTokenMs: 900 });
  // 余额不是「占周期的百分之几」：胶囊直接写余额，低于提醒线时带 🟠
  assert.equal(h.last("sess-a").text, "🟠¥0.61");
  assert.equal(h.last("sess-a").tooltip, balanceCard);
  assert.ok(h.calls.length >= before && h.calls.every((call) => call.url === "https://api.deepseek.com/user/balance"));
  assertLimits(h);
});

test("a low balance gets an orange dot, an empty one a red dot", async (t) => {
  const balance = (total) => (url) => (url.includes("deepseek") ? { balance_infos: [{ currency: "CNY", total_balance: total, granted_balance: "0.00", topped_up_balance: total }] } : null);
  const levelOf = async (h) => (await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).results[0].level;
  await t.test("inside the line (host default 5): ¥0.61 → 🟠, level low", async (t) => {
    const h = await setup(t, { fx: seededDb(), settings: { lowBalance: 5 } });
    assert.equal(h.last("sess-a").text, "🟠¥0.61");
    assert.equal(await levelOf(h), "low");
    assertLimits(h);
  });
  // 宿主不一定把 manifest 里的默认值写进设置：没设、或设的不是数字，都按 manifest 的默认值来
  await t.test("unset, or not a number: the manifest's default applies", async (t) => {
    const manifest = JSON.parse(readFileSync(new URL("../plugins/zcode-usage-meter/.zcode-plugin/plugin.json", import.meta.url), "utf8"));
    assert.equal(manifest.userConfig.lowBalance.default, 5);
    const unset = await setup(t, { fx: seededDb() });
    assert.equal(unset.last("sess-a").text, "🟠¥0.61");
    assert.equal(await levelOf(unset), "low");
    const words = await setup(t, { fx: seededDb(), settings: { lowBalance: "five" } });
    assert.equal(words.last("sess-a").text, "🟠¥0.61");
    assertLimits(unset); assertLimits(words);
  });
  await t.test("above the line: ¥23.50 → no dot, level null", async (t) => {
    const h = await setup(t, { fx: seededDb(), settings: { lowBalance: 5 }, respond: balance("23.50") });
    assert.equal(h.last("sess-a").text, "¥23.50");
    assert.equal(await levelOf(h), null);
    assertLimits(h);
  });
  await t.test("the line may come as text from the host", async (t) => {
    const h = await setup(t, { fx: seededDb(), settings: { lowBalance: "100" }, respond: balance("23.50") });
    assert.equal(h.last("sess-a").text, "🟠¥23.50");
    assert.equal(await levelOf(h), "low");
    assertLimits(h);
  });
  await t.test("line 0 = no line: ¥0.61 → no dot", async (t) => {
    const h = await setup(t, { fx: seededDb(), settings: { lowBalance: 0 } });
    assert.equal(h.last("sess-a").text, "¥0.61");
    assert.equal(await levelOf(h), null);
    assertLimits(h);
  });
  await t.test("¥0.00 is red whatever the line", async (t) => {
    const h = await setup(t, { fx: seededDb(), respond: balance("0.00") });
    assert.equal(h.last("sess-a").text, "🔴¥0.00");
    assert.equal(await levelOf(h), "empty");
    assertLimits(h);
  });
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
  // 胶囊把建议写了进去：只留卡住人的 5h 窗口 +「换 席位名」（文字，不用箭头符号）。这个名字很长：「换到」放不下，逐个词截到「BigModel…」、再用更短的「换」才放得下（短名字见 format.test.mjs）
  assert.equal(both.last("sess-a").text, "🔴5% 换 BigModel…");
  // 悬停卡片：额度一行 + 建议一行 + 引导行
  assert.equal(both.last("sess-a").tooltip, "5小时 剩余5% · 本周 剩余90%\n建议换到 BigModel Coding Plan（5h 剩余 62%）\n\n点击打开用量面板 →");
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
  assert.equal(roomy.last("sess-a").text, "🟢5h 62% 🟢周 91%");
  assert.equal(roomy.last("sess-a").tooltip, "5小时 剩余62% · 本周 剩余91%\n\n点击打开用量面板 →");
});

test("an Alibaba Cloud Model Studio session shows the account balance once an AccessKey pair is configured", async (t) => {
  // ZCode 里的百炼 provider：只有模型 Key，查不了余额
  const bailian = { schemaVersion: 1, config: { providerConfigRules: { providerRules: [
    { providerId: "qwen-alibaba-model-studio-cn", templateId: "qwen-alibaba-model-studio-cn", providerName: "百炼",
      config: { access: { type: "api-key", apiKey: "model-key" }, api: { baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic" } } },
  ] } } };
  const balance = { Code: "200", Success: true, Data: { AvailableAmount: "88.50", AvailableCashAmount: "88.50", CreditAmount: "0.00", Currency: "CNY" }, RequestId: "r" };
  const respond = (url) => (url.startsWith("https://business.aliyuncs.com/") ? balance : null);
  const model = { providerId: "qwen-alibaba-model-studio-cn", modelId: "qwen3-max" };
  // 没填 AccessKey：不发任何请求，悬停卡片说明缺的是 AccessKey（不是模型 Key）
  const bare = await setup(t, { fx: seededDb(), config: bailian, respond, context: { "sess-a": model }, models: [] });
  assert.equal(bare.last("sess-a").tooltip, "阿里云百炼 未配置 AccessKey\n\n点击打开用量面板 →");
  assert.equal(bare.calls.filter((call) => String(call.url).includes("aliyuncs")).length, 0);
  // 只填了一半也不行
  const half = await setup(t, { fx: seededDb(), config: bailian, respond, context: { "sess-a": model }, models: [], settings: { aliyunAccessKeyId: "LTAI_example" } });
  assert.equal(half.calls.filter((call) => String(call.url).includes("aliyuncs")).length, 0);
  assert.match(half.last("sess-a").tooltip, /未配置 AccessKey/);
  // 填了一对 AccessKey：只向费用中心发一个请求，不带 Authorization 头；请求里只有 AccessKey ID 与签名，没有 Secret，也没有模型 Key
  const keyed = await setup(t, {
    fx: seededDb(), config: bailian, respond, context: { "sess-a": model }, models: [],
    settings: { aliyunAccessKeyId: "LTAI_example", aliyunAccessKeySecret: "secret-example" },
  });
  const call = keyed.calls.find((entry) => String(entry.url).startsWith("https://business.aliyuncs.com/"));
  assert.ok(call, keyed.calls.map((entry) => entry.url).join());
  const url = new URL(call.url);
  assert.deepEqual([url.searchParams.get("AccessKeyId"), url.searchParams.get("Action"), url.searchParams.get("Version")], ["LTAI_example", "QueryAccountBalance", "2017-12-14"]);
  assert.ok(url.searchParams.get("Signature"));
  assert.equal(call.init.headers, undefined);
  assert.ok(!call.url.includes("secret-example") && !call.url.includes("model-key"));
  assert.ok(!JSON.stringify([...keyed.updates]).includes("secret-example") && !JSON.stringify([...keyed.updates]).includes("LTAI_example"));
  assert.equal(keyed.last("sess-a").tooltip, "余额 ¥88.50（现金 ¥88.50 · 信控 ¥0.00）\n\n点击打开用量面板 →");
  const quota = await keyed.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([quota.currentSource, quota.currentSourceId, quota.providerKnown], ["aliyun", "aliyun", true]);
  assert.deepEqual(quota.results.map((result) => [result.source, result.ok, result.display.zh]), [["aliyun", true, "¥88.50"]]);
  // 这一对设置可以在面板里保存
  assert.deepEqual(await keyed.tools().saveSettings.run({ key: "aliyunAccessKeySecret", value: "another" }), { saved: true, key: "aliyunAccessKeySecret" });
  assert.deepEqual(keyed.settingsUpdates.at(-1), { values: { aliyunAccessKeySecret: "another" } });
});

// 一个 5 小时窗口的席位响应：剩 left（比例），窗口在 resetAt 重置
function fiveHourSeat(left, resetAt) {
  return { code: 200, data: { limits: [{ type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 2000, currentValue: Math.round(2000 * (1 - left)), remaining: Math.round(2000 * left), percentage: 100 - left * 100, nextResetTime: resetAt }] } };
}

test("the reset countdown reaches the chip and the hover card once a window is nearly spent", async (t) => {
  const clock = { at: 1_700_000_000_000 };
  const respond = (url) => (url.includes("bigmodel") ? fiveHourSeat(0.05, clock.at + 42 * 60_000) : null);
  const h = await setup(t, { fx: seededDb(), respond, settings: { bigmodelApiKey: "manual-glm" }, context: { "sess-a": GLM }, activateOptions: { now: () => clock.at } });
  assert.equal(h.last("sess-a").text, "🔴5h 5% ↻42m");
  assert.equal(h.last("sess-a").tooltip, "5小时 剩余5%\n↻ 重置 5h 42m 后\n\n点击打开用量面板 →");
  assertLimits(h);
});

test("as the quota drops, the hover card and the dashboard data carry no 'runs out in about' estimate", async (t) => {
  // 「还能用多久」的预估已删掉：悬停卡片只有额度与重置两行，quota 工具的返回里也没有 trends
  const clock = { at: 1_700_000_000_000 };
  const resetAt = clock.at + 2 * 3_600_000;
  let left = 0.95;
  const respond = (url) => (url.includes("bigmodel") ? fiveHourSeat(left, resetAt) : null);
  const h = await setup(t, { fx: seededDb(), respond, settings: { bigmodelApiKey: "manual-glm" }, context: { "sess-a": GLM }, activateOptions: { now: () => clock.at } });
  assert.equal(h.last("sess-a").tooltip, "5小时 剩余95%\n↻ 重置 5h 2h 后\n\n点击打开用量面板 →");
  clock.at += 10 * 60_000;
  left = 0.7;
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.equal(h.last("sess-a").tooltip, "5小时 剩余70%\n↻ 重置 5h 1h50m 后\n\n点击打开用量面板 →");
  assert.equal(Object.hasOwn(quota, "trends"), false);
  assertLimits(h);
});

test("the dashboard data names the configured providers that have no card, and why", async (t) => {
  const config = { schemaVersion: 1, config: { providerConfigRules: { providerRules: [
    seat("seat-a", "Seat A", "key-a"),
    rule("account:bigmodel-individual-coding-plan", { providerName: "Locked", config: { access: { type: "api-key", apiKey: "enc:v2:AAAA" } } }),
    rule("my-gateway", { templateId: null, providerName: "my-gateway", config: { access: { type: "api-key", apiKey: "dummy" }, api: { baseUrl: "http://127.0.0.1:8080" } } }),
    rule("qwen-alibaba-model-studio-cn", { templateId: "qwen-alibaba-model-studio-cn", providerName: "百炼", config: { access: { type: "api-key", apiKey: "model-key" }, api: { baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic" } } }),
  ] } } };
  const respond = (url) => (url.includes("bigmodel") ? glmOne : null);
  const h = await setup(t, { fx: seededDb(), config, respond, context: { "sess-a": { providerId: "my-gateway", modelId: "whatever" } }, models: [] });
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  // 配了明文 Key 的 Seat A 有卡片，不列；其余三个各写原因，当前会话正在用的标出来
  assert.deepEqual(quota.unlisted, [
    { providerId: "account:bigmodel-individual-coding-plan", name: "Locked", current: false, reason: "encrypted-key", source: "glm-plan" },
    { providerId: "my-gateway", name: "my-gateway", current: true, reason: "local-gateway", host: "127.0.0.1" },
    { providerId: "qwen-alibaba-model-studio-cn", name: "百炼", current: false, reason: "needs-access-key", source: "aliyun" },
  ]);
  // 填了 AccessKey 之后百炼有了卡片，不再列
  const keyed = await setup(t, { fx: seededDb(), config, respond, models: [], settings: { aliyunAccessKeyId: "LTAI_example", aliyunAccessKeySecret: "secret-example" } });
  const after = await keyed.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual(after.unlisted.map((item) => [item.providerId, item.reason]), [["account:bigmodel-individual-coding-plan", "encrypted-key"], ["my-gateway", "local-gateway"]]);
  assert.ok(after.results.some((result) => result.source === "aliyun"));
});

test("a session routed through magpie shows the upstream account's credits and never suggests switching seats", async (t) => {
  // ZCode 里只有一个叫 magpie 的 provider，模型是 workbuddy/glm-5.3 这种「上游 / 模型」写法
  const config = { schemaVersion: 1, config: { providerConfigRules: { providerRules: [
    rule("magpie", { templateId: null, providerName: "magpie", config: { access: { type: "api-key", apiKey: "caller" }, api: { baseUrl: "http://127.0.0.1:3425" } } }),
  ] } } };
  const now = Date.now();
  const at = (ms) => new Date(ms).toISOString();
  const gateway = () => ({ object: "list", data: [
    // 账号 A 是 magpie 最近用过的（lastServedAt 最新）：胶囊显示它的总积分。重置在 6 天多以后，不带上倒计时
    { provider: "workbuddy", name: "WorkBuddy", plan: "Free plan", user: "A", readAt: at(now), lastServedAt: at(now - 3_600_000), windows: [
      { name: "Total credits", used: 97, remaining: 3, resetsAt: at(now + 6 * 86_400_000 + 15 * 3_600_000 + 20 * 60_000), amount: 3201, limit: 3300, unit: "credits" },
    ] },
    // 账号 B 还剩 60%：也不弹「建议换席位」——magpie 自己会换账号，用户在模型选择器里选不到它
    { provider: "workbuddy", name: "WorkBuddy", plan: "Free plan", user: "B", readAt: at(now), lastServedAt: at(now - 5 * 86_400_000), windows: [
      { name: "Total credits", used: 40, remaining: 60, resetsAt: at(now + 6 * 86_400_000), amount: 1320, limit: 3300, unit: "credits" },
    ] },
    { provider: "trae-cn", name: "Trae CN", plan: "Credits", user: "T", windows: [{ name: "Credits", used: 52.78, remaining: 47.22, resetsAt: at(now + 2 * 3_600_000 + 10 * 60_000), amount: 1161.21, limit: 2200, unit: "credits" }] },
    // 读不出的账号：网关给一句英文原因
    { provider: "zcode", name: "ZCode", user: "ZCode", windows: [], error: "this account has no GLM Coding Plan" },
  ] });
  const respond = (url) => (url.includes("/v1/magpie/quotas") ? gateway() : null);
  const h = await setup(t, { fx: seededDb(), config, respond, context: { "sess-a": { providerId: "magpie", modelId: "workbuddy/glm-5.3" } }, models: [{ providerId: "magpie", modelId: "workbuddy/glm-5.3" }] });
  // 账号 A 只有一个按周期重置的积分窗口：积分账号以数量为主（3,300 − 3,201 = 99），剩到 5% 以下带红点
  assert.equal(h.last("sess-a").text, "🔴99 积分");
  assert.equal(h.last("sess-a").tooltip, "总积分 99 / 3,300 积分 · 剩余 3% · 6d 15h 后重置\n↻ 重置 总积分 6d 15h 后\n\n点击打开用量面板 →");
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([quota.currentSource, quota.currentSourceId, quota.switchTo, quota.unlisted], ["magpie", quota.results[0].source, null, []]);
  assert.deepEqual(quota.results.map((result) => [result.label, result.ok]), [["WorkBuddy · A", true], ["WorkBuddy · B", true], ["Trae CN · T", true], ["ZCode · ZCode", false]]);
  assert.equal((await h.tools().snapshot.run({}, { view: { sessionId: "sess-a" } })).seat, "WorkBuddy · A");
  assertLimits(h);
  // 换成 Trae 的模型：胶囊跟着换成 Trae 账号的积分（2,200 − 1,161.21），绿点；面板标「当前」的也是 Trae 那个账号（与胶囊同一个算法）
  h.contexts["sess-a"] = { providerId: "magpie", modelId: "trae-cn/deepseek-v4.1-flash" };
  await h.switchTo(["sess-a"]);
  assert.equal(h.last("sess-a").text, "🟢1,038.79 积分");
  // 悬停卡片里两处时长写法略有差别：说明那句来自 provider（「2h 10m」），「↻ 重置」那一行来自 format.mjs（「2h10m」）
  assert.match(h.last("sess-a").tooltip, /^积分 1,038\.79 \/ 2,200 积分 · 剩余 47\.2% · 2h 10m 后重置\n↻ 重置 积分 2h10m 后\n\n点击打开用量面板 →$/);
  assertLimits(h);
  const trae = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.equal(trae.currentSourceId, trae.results.find((result) => result.label === "Trae CN · T").source);
  // 读不出的账号：网关那句英文原样带着，另配了中文；中文界面的悬停卡片用中文
  const zcode = trae.results.find((result) => result.label === "ZCode · ZCode");
  assert.deepEqual([zcode.message, zcode.messageZh], ["this account has no GLM Coding Plan", "这个账号没有 GLM Coding Plan"]);
});

test("a WorkBuddy account whose credits do not reset shows the credits left in the chip, not a percentage", async (t) => {
  // 真实形状（2026-12-30 实测）：基础积分随套餐周期重置、加量积分不重置。合计是存量——「百分之几」不是任何一个周期的百分之几，
  // 胶囊直接写还剩多少积分；悬停卡片写数量和两个池子，没有「重置」那一行（合计并不整体重置）
  const now = Date.now();
  const at = (ms) => new Date(ms).toISOString();
  const gateway = () => ({ object: "list", data: [
    { provider: "workbuddy", name: "WorkBuddy", plan: "Free plan", user: "A", readAt: at(now), windows: [
      { name: "Credits", used: 100, remaining: 0, resetsAt: at(now + 86_400_000), amount: 500, limit: 500, unit: "credits", aside: true },
      { name: "Extra credits", used: 96.7, remaining: 3.3, amount: 3191, limit: 3300, unit: "credits", aside: true },
      { name: "Total credits", used: 97, remaining: 3, resetsAt: at(now + 86_400_000), amount: 3691, limit: 3800, unit: "credits" },
    ] },
  ] });
  const config = { schemaVersion: 1, config: { providerConfigRules: { providerRules: [
    rule("magpie", { templateId: null, providerName: "magpie", config: { access: { type: "api-key", apiKey: "caller" }, api: { baseUrl: "http://127.0.0.1:3425" } } }),
  ] } } };
  const respond = (url) => (url.includes("/v1/magpie/quotas") ? gateway() : null);
  const h = await setup(t, { fx: seededDb(), config, respond, context: { "sess-a": { providerId: "magpie", modelId: "workbuddy/glm-5.3" } }, models: [{ providerId: "magpie", modelId: "workbuddy/glm-5.3" }] });
  // 剩余 =（500 − 500）+（3,300 − 3,191）= 109 积分（合计 500 + 3,300 = 3,800）
  assert.equal(h.last("sess-a").text, "109 积分");
  assert.match(h.last("sess-a").tooltip, /^总积分 109 \/ 3,800 积分 · 剩余 2\.9%（积分 0 \/ 500 积分 · 剩余 0% · \S+ 后重置 · 额外积分 109 \/ 3,300 积分 · 剩余 3\.3% · 不重置）\n\n点击打开用量面板 →$/);
  assertLimits(h);
});

test("the dashboard header gets the current seat and model instead of a session id, and failures are explained in plain words", async (t) => {
  // 会话在席位 A 上；席位 A 的响应不是额度形状 → 解析失败
  const respond = (url, init) => (url.includes("bigmodel") ? (init.headers.Authorization === "Bearer key-a" ? {} : glmOne) : null);
  const h = await setup(t, { fx: seededDb(), config: twoSeats, respond, context: { "sess-a": { providerId: "seat-a", modelId: "glm-5.4" } }, models: [] });
  const snapshot = await h.tools().snapshot.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([snapshot.seat, snapshot.model], ["BigModel Coding Plan 2", "glm-5.4"]);
  // 悬停卡片说人话并保留原码
  assert.equal(h.last("sess-a").tooltip, "GLM Coding Plan 查询失败：接口返回了认不出的数据，插件可能需要更新（parse）\n\n点击打开用量面板 →");
  // 会话不在任何已识别的席位上：席位名为空，面板退回显示模型或会话 id
  const bare = await setup(t, { fx: seededDb(), respond, context: { "sess-a": { providerId: "unknown-provider", modelId: "m-1" } }, models: [] });
  const unknown = await bare.tools().snapshot.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([unknown.seat, unknown.model], [null, "m-1"]);
});

test("the extension verifies the peak-hour rule against the official docs in the background and follows them when they change", async (t) => {
  // 2027-01-01：官方改高峰时段只改文档，不会通知任何人。扩展端启动 10 分钟后核对一次、之后每 24 小时；
  // 文档变了 → 按文档算高峰、面板提醒；认不出来 → 提醒；拉不到 → 安静只记日志。
  const clock = { at: Date.parse("2027-01-04T07:00:00Z") }; // 周一 15:00 北京：内置规则下是高峰
  const official = "<p>高峰时段：每周一至周五的 14:00～18:00 （UTC+8）。</p>";
  const moved = "<p>高峰时段：每周一至周五的 16:00～19:00 （UTC+8）。</p>";
  let page = official;
  const fetches = [];
  const peakFetchPage = async (url) => { fetches.push(url); return { status: 200, body: page }; };
  const h = await setup(t, { fx: seededDb(), respond: (url) => (url.includes("bigmodel") ? glmOne : null), settings: { bigmodelApiKey: "manual-glm" }, context: { "sess-a": GLM },
    activateOptions: { now: () => clock.at, firstPeakCheckMs: 5, peakFetchPage } });
  // 首次核对在启动几毫秒后：等它跑完（不靠固定时长，机器忙时不稳）。文档和内置一致 → same，带上规则的说法；只请求了文档页
  const waitChecked = async (h) => { for (let i = 0; i < 100 && !(await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).peakRule; i++) await new Promise((resolve) => setTimeout(resolve, 5)); await h.settle(); };
  await waitChecked(h);
  let quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([quota.glmPeak, quota.peakRule.status, quota.peakRule.rule, quota.peakRule.ruleEn], [true, "same", "周一至周五 14:00–18:00（UTC+8）", "Mon–Fri 14:00–18:00 (UTC+8)"]);
  assert.deepEqual(fetches, ["https://docs.bigmodel.cn/cn/coding-plan/team"]);
  assert.equal(h.infos.some((message) => /peak-hour rule/.test(message)), false);
  // 文档改了（16:00 起）：再次核对后 15:00 不再是高峰，说法按文档写，日志记一条
  page = moved;
  await h.checkPeakRule();
  await h.settle();
  quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([quota.glmPeak, quota.peakRule.status, quota.peakRule.rule], [false, "changed", "周一至周五 16:00–19:00（UTC+8）"]);
  assert.match(h.infos.at(-1), /peak-hour rule changed \(高峰时段：每周一至周五的 16:00～19:00 （UTC\+8）。\)/);
  // 认不出来：提醒、退回内置规则
  page = "<p>高峰时段：以官网公告为准。</p>";
  await h.checkPeakRule();
  await h.settle();
  quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([quota.glmPeak, quota.peakRule.status, quota.peakRule.rule], [true, "unparsed", "周一至周五 14:00–18:00（UTC+8）"]);
  assert.match(h.infos.at(-1), /peak-hour rule unparsed/);
  // 拉不到：安静——结果不变（还是上一次的），只记一条警告
  const before = h.warnings.length;
  await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  const failing = await setup(t, { fx: seededDb(), settings: { bigmodelApiKey: "manual-glm" }, context: { "sess-a": GLM }, activateOptions: { now: () => clock.at, firstPeakCheckMs: 5, peakFetchPage: async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); } } });
  // 拉不到的时候 peakRule 一直是 null，等不到；这里等固定的几十毫秒让首次核对有时间跑（并失败）
  await new Promise((resolve) => setTimeout(resolve, 40));
  await failing.settle();
  quota = await failing.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([quota.glmPeak, quota.peakRule], [true, null]);
  assert.equal(failing.warnings.filter((message) => /peak rule/.test(message)).length, 1);
  assert.equal(h.warnings.length, before);
});

// ── 有新版本时提醒 ──
// 搭一个「像从本项目的 GitHub 市场装出来的」环境：假的家目录（带插件市场注册表）+ 形状正确的插件路径。
// 注册表和路径都在临时目录里，绝不碰真实的 ~/.zcode。
test("a key rotated in ZCode is picked up without a restart; the panel's reload button re-reads on demand", async (t) => {
  const keyTag = (apiKey) => createHash("sha256").update(apiKey).digest("hex").slice(0, 8);
  const respond = (url) => (url.includes("bigmodel") ? glmTwo(20, 70) : null);
  const h = await setup(t, { fx: seededDb(), config: twoSeats, respond, context: { "sess-a": { providerId: "seat-b", modelId: "glm-5.3" } } });
  const configFile = join(h.values.dataRoot, ".zcode", "v2", "provider_config.json");
  const view = { view: { sessionId: "sess-a" } };
  const before = await h.tools().quota.run({}, view);
  assert.deepEqual(before.results.map((result) => result.source), [`glm-plan@${keyTag("key-a")}`, `glm-plan@${keyTag("key-b")}`]);
  assert.deepEqual([before.currentSourceId, before.keysChangedAt], [`glm-plan@${keyTag("key-b")}`, null]);
  // ZCode 改写了配置文件、但 Key 没变（它自己也会时不时写这个文件）：文件变了就重新读一遍，规则没变不算变化
  writeFileSync(configFile, JSON.stringify(twoSeats, null, 2));
  await h.intervals.at(-1).fn();
  await h.settle();
  const same = await h.tools().quota.run({}, view);
  assert.deepEqual([same.keysChangedAt, same.results.map((result) => result.source)], [null, before.results.map((result) => result.source)]);
  // 用户在 ZCode 里给当前席位换了一把 Key：下一轮定时刷新就换成新 Key 的实例，之后的请求带的是新 Key，胶囊照常显示这个席位
  const rotated = { ...twoSeats, config: { providerConfigRules: { providerRules: [seat("seat-a", "BigModel Coding Plan 2", "key-a"), seat("seat-b", "BigModel Coding Plan", "key-b-rotated")] } } };
  writeFileSync(configFile, JSON.stringify(rotated));
  await h.intervals.at(-1).fn();
  await h.settle();
  const after = await h.tools().quota.run({}, view);
  assert.deepEqual(after.results.map((result) => result.source), [`glm-plan@${keyTag("key-a")}`, `glm-plan@${keyTag("key-b-rotated")}`]);
  assert.deepEqual([after.currentSourceId, Number.isFinite(after.keysChangedAt)], [`glm-plan@${keyTag("key-b-rotated")}`, true]);
  assert.equal(h.calls.filter((call) => call.url.includes("bigmodel")).at(-1).init.headers.Authorization, "Bearer key-b-rotated");
  assert.match(h.last("sess-a").text, /5h 80%/);
  // 面板的「重新读取 Key」：立刻重读一遍。这次没有变化；返回带 Key 的来源个数
  const reload = await h.tools().reloadKeys.run({});
  assert.deepEqual([reload.reloaded, reload.changed, reload.sources], [true, false, 2]);
  // 点的时候恰好又换了回来：算变化
  writeFileSync(configFile, JSON.stringify(twoSeats));
  const again = await h.tools().reloadKeys.run({});
  assert.deepEqual([again.changed, again.sources, (await h.tools().quota.run({}, view)).currentSourceId], [true, 2, `glm-plan@${keyTag("key-b")}`]);
});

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
  // 查到之后悬停卡片多了一行；胶囊的文字在这一分钟里换成「↑ 新版本 1.2.0」，不悬停也看得到
  assert.equal(h.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n↑ 有新版本 1.2.0：点开面板一键更新，或到 设置 → 插件\n\n点击打开用量面板 →");
  assert.equal(h.last("sess-a").text, "↑ 新版本 1.2.0");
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
  assert.equal(offline.last("sess-a").text, "🟠¥0.61");
  assert.equal(offline.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n\n点击打开用量面板 →");
  assert.equal(offline.warnings.filter((message) => /could not check for updates/.test(message)).length, 1, offline.warnings.join("\n"));
  assert.match(offline.warnings.find((message) => /could not check for updates/.test(message)), /fetch failed/);
  // 再刷新几次：同一种原因不重复写
  await offline.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  await offline.settleUpdate();
  assert.equal(offline.warnings.filter((message) => /could not check for updates/.test(message)).length, 1);
});

test("the certificate error a re-signing proxy causes is named in the log when nothing can be done about it, not swallowed", async (t) => {
  // 一种真实网络环境（2026-12-24 实测）：本机代理重签 GitHub 的证书，ZCode 运行时里 fetch 报
  // UNABLE_TO_VERIFY_LEAF_SIGNATURE。运行时读不到系统信任的根证书时（太老的 Node）第二条路也走不了：
  // 这时功能用不了，但必须能在日志里看出来（这个用例的 harness 默认 systemCa 返回 null）。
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

test("behind a re-signing proxy the manifest is fetched again with the operating system's roots, and the update is reported", async (t) => {
  // ZCode 的扩展宿主里就是这样（2026-12-31 实测）：默认信任库校验不过，把系统信任的根证书挂到这一次请求上就能过。
  const install = fakeInstall(t);
  const ca = ["-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"];
  const retried = [];
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 0,
      fetch: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("unable to verify the first certificate"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }) }); },
      systemCa: () => ca,
      getWithCa: async (url, options) => { retried.push([url, options.ca]); return new Response(JSON.stringify(publishedManifest("1.2.0"))); },
    },
  });
  await h.settleUpdate();
  assert.deepEqual(retried, [["https://raw.githubusercontent.com/hungry-tacoo/zcode-usage-meter/main/marketplace.json", ca]]);
  assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).updateTo?.version, "1.2.0");
  assert.equal(h.warnings.filter((message) => /could not check for updates/.test(message)).length, 0, h.warnings.join("\n"));
  // 查成了也留一条日志（每次真正的请求只记一次），不然「查成了没有新版本」和「根本没查」在日志里分不出来
  assert.deepEqual(h.infos.filter((message) => /update check ok/.test(message)), ["Usage & Quota: update check ok (published 1.2.0, installed 1.1.0)"]);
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

// ── 面板里的「更新」按钮 ──
// 更新命令本身（怎么找到 ZCode 的命令行、怎么解析输出）由 tests/self-update.test.mjs 负责；这里注入一个假的，只看扩展端怎么用它。
const published = (version) => async () => new Response(JSON.stringify(publishedManifest(version)), { status: 200 });

test("the dashboard's update button installs the new version through ZCode's own update command, then asks for a restart", async (t) => {
  const install = fakeInstall(t);
  let manifestCalls = 0;
  const runs = [];
  let outcome = { ok: true, version: "1.2.0", previousVersion: "1.1.0", changed: true };
  // 更新命令的闸门：放开之前 run() 不返回（模拟命令还在跑）
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: async () => { manifestCalls++; return published("1.2.0")(); },
      selfUpdater: { run: async () => { runs.push(1); await gate; return outcome; } } },
  });
  await h.settleUpdate();
  // 没点按钮之前：更新命令一次都没跑
  assert.equal(runs.length, 0);
  assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).updateTo.version, "1.2.0");
  assert.deepEqual((({ updateBusy, updateStartedAt }) => [updateBusy, updateStartedAt])(await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })), [false, null]);
  // 点了按钮：跑一次；跑的过程中面板数据写明「在跑」和起点（面板据此显示已用秒数）。第一次跑卡在闸门上，好在中途查看
  const running = h.tools().update.run({}, { view: { sessionId: "sess-a" } });
  await h.settle();
  const during = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([during.updateTo, during.updatedTo, during.updateBusy, typeof during.updateStartedAt], [{ version: "1.2.0" }, null, true, "number"]);
  // 正在跑时再点：不重复跑
  assert.deepEqual(await h.tools().update.run({}, { view: { sessionId: "sess-a" } }), { ok: false, error: "busy" });
  release();
  const result = await running;
  await h.settle();
  assert.deepEqual([result.ok, result.version, result.restartNeeded], [true, "1.2.0", true]);
  assert.equal(runs.length, 1);
  // 之后：面板数据与悬停卡片改成「已更新，重启生效」，胶囊也换成这句；不再催更新
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([quota.updateTo, quota.updatedTo, quota.updateBusy, quota.updateStartedAt], [null, { version: "1.2.0" }, false, null]);
  assert.equal(h.last("sess-a").tooltip, "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）\n↑ 已更新到 1.2.0：重启 ZCode 后生效\n\n点击打开用量面板 →");
  assert.equal(h.last("sess-a").text, "已更新 重启生效");
  // 运行的还是旧版本号，再检查一次只会又报同一个版本：更新过之后不再检查
  await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  await h.settleUpdate();
  assert.equal(manifestCalls, 1);
  // 再点一次：不重复跑，仍然提示重启
  assert.deepEqual(await h.tools().update.run({}, { view: { sessionId: "sess-a" } }), { ok: true, version: "1.2.0", changed: false, restartNeeded: true });
  assert.equal(runs.length, 1);
});

test("a failed update keeps the reminder, carries ZCode's reason and can be retried", async (t) => {
  const install = fakeInstall(t);
  const runs = [];
  // ZCode 的 --json 输出解析后的形状（2026-12-24 实测的失败：GitHub 归档拉不下来）
  let outcome = { ok: false, error: "failed", detail: "plugin_archive_fetch_failed: Failed to materialize public GitHub plugin source archive https://github.com/hungry-tacoo/zcode-usage-meter.git: fetch failed" };
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: published("1.2.0"), selfUpdater: { run: async () => { runs.push(1); return outcome; } } },
  });
  await h.settleUpdate();
  const failed = await h.tools().update.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual(failed, { ...outcome, restartNeeded: false });
  const quota = await h.tools().quota.run({}, { view: { sessionId: "sess-a" } });
  assert.deepEqual([quota.updateTo, quota.updatedTo, quota.updateBusy], [{ version: "1.2.0" }, null, false]);
  assert.match(h.last("sess-a").tooltip, /↑ 有新版本 1\.2\.0/);
  // 再点一次会再试；这次成了
  outcome = { ok: true, version: "1.2.0", previousVersion: "1.1.0", changed: true };
  assert.equal((await h.tools().update.run({}, { view: { sessionId: "sess-a" } })).ok, true);
  assert.equal(runs.length, 2);
  assert.match(h.last("sess-a").tooltip, /↑ 已更新到 1\.2\.0/);
  // 更新器自己抛错（不该发生）：不变成未处理拒绝，按失败处理
  const broken = await setup(t, {
    fx: seededDb(), extensionPath: install.path,
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: published("1.2.0"), selfUpdater: { run: async () => { throw new Error("boom"); } } },
  });
  await broken.settleUpdate();
  assert.deepEqual(await broken.tools().update.run({}, { view: { sessionId: "sess-a" } }), { ok: false, error: "error", restartNeeded: false });
});

test("the update button refuses to run for a local checkout or someone else's fork, like the check itself", async (t) => {
  const runs = [];
  const selfUpdater = { run: async () => { runs.push(1); return { ok: true, version: "9.9.9", changed: true }; } };
  const local = await setup(t, { fx: seededDb(), activateOptions: { firstUpdateCheckMs: 0, fetch: published("9.9.9"), selfUpdater } });
  await local.settleUpdate();
  assert.deepEqual(await local.tools().update.run({}, { view: { sessionId: "sess-a" } }), { ok: false, error: "not-published" });
  const fork = fakeInstall(t, { repo: "someone-else/zcode-usage-meter" });
  const other = await setup(t, { fx: seededDb(), extensionPath: fork.path, activateOptions: { home: fork.home, firstUpdateCheckMs: 0, fetch: published("9.9.9"), selfUpdater } });
  await other.settleUpdate();
  assert.deepEqual(await other.tools().update.run({}, { view: { sessionId: "sess-a" } }), { ok: false, error: "not-published" });
  assert.equal(runs.length, 0);
});

test("a switch suggestion outranks the update flash on the chip", async (t) => {
  const install = fakeInstall(t);
  // 会话在席位 A（5 小时窗口剩 5%），席位 B 剩 62%：建议换席位；同时有新版本
  const respond = (url, init) => (url.includes("bigmodel") ? (init.headers.Authorization === "Bearer key-b" ? glmTwo(38, 9) : glmTwo(95, 10)) : null);
  const h = await setup(t, {
    fx: seededDb(), extensionPath: install.path, config: twoSeats, respond,
    context: { "sess-a": { providerId: "seat-a", modelId: "glm-5.4" } },
    models: [{ providerId: "seat-a", modelId: "glm-5.4" }, { providerId: "seat-b", modelId: "glm-5.4" }],
    activateOptions: { home: install.home, firstUpdateCheckMs: 0, fetch: published("1.2.0") },
  });
  await h.settleUpdate();
  assert.match(h.last("sess-a").tooltip, /↑ 有新版本 1\.2\.0/);
  assert.equal(h.last("sess-a").text, "🔴5% 换 BigModel…");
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
  const h = await setup(t, { fx: seededDb(), context: { "sess-a": PLAIN } });
  const a = h.last("sess-a").text;
  await h.switchTo(["sess-a", "sess-b"]);
  assert.match(h.last("sess-b").text, /^2 轮 · /);
  assert.equal(h.last("sess-a").text, a);
  await h.generate("sess-b", "streaming", 112.6, { model: PLAIN });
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
  const h = await setup(t, { fx, context: { "sess-a": PLAIN } });
  fx.addRequest("sess-a", "t1", segment({ startedAt: 5000, status: "running", firstTokenAt: null, completedAt: null, durationMs: null, ttftMs: null }));
  await h.generate("sess-a", "streaming", 42.1, { timeToFirstTokenMs: 900, model: PLAIN });
  // 第三段还在进行中：胶囊只算已完成的两步；步数与「生成中」的状态在面板里看，卡片只有额度
  assert.equal(h.last("sess-a").text, "1 轮 2 步 · 42 tok/s");
  assert.doesNotMatch(h.last("sess-a").tooltip, /步|生成中/);
  assertLimits(h);
});

test("a locale change redraws every session", async (t) => {
  const h = await setup(t, { fx: seededDb(), visible: ["sess-a", "sess-b"], context: { "sess-a": PLAIN } });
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
  await h.generate("sess-a", "streaming", 12.5, { model: PLAIN });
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
  // provider 来自 context：DeepSeek 是余额类来源，胶囊写的就是它的余额（低于提醒线，带 🟠）
  assert.equal(h.last("sess-a").text, "🟠¥0.61");
});

test("the quota tool says whether it is GLM peak time, by the injected clock", async (t) => {
  // 北京时间周三 14:30 是高峰；18:30 不是
  const clock = { at: Date.parse("2026-12-30T06:30:00Z") };
  const h = await setup(t, { fx: seededDb(), activateOptions: { now: () => clock.at } });
  assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).glmPeak, true);
  clock.at = Date.parse("2026-12-30T10:30:00Z");
  assert.equal((await h.tools().quota.run({}, { view: { sessionId: "sess-a" } })).glmPeak, false);
});
