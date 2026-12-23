import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUsageDb } from "./helpers.mjs";
import { activate } from "../plugins/zcode-usage-subagents/extension.mjs";
import { STATUS_MAX, STATUS_PX, TOOLTIP_MAX, textWidth } from "../plugins/zcode-usage-subagents/scripts/format.mjs";

const segment = (overrides) => ({
  startedAt: 0, firstTokenAt: 100, completedAt: 1100, durationMs: 1100, ttftMs: 800, input: 1000, cacheRead: 900, output: 100,
  providerId: "deepseek", modelId: "deepseek-chat", ...overrides,
});
const session = (sessionId) => ({ sessionId, workspace: "ws", isDraft: false, focused: true });

// 子代理插件的宿主桩：不提供 settings / context / 额度相关的任何接口，fetch 一旦被调用就记下来并抛错。
async function setup(t, { version = "4.2.1", locale = "zh-CN", visible = ["sess-a"], fx = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "usage-subagents-"));
  mkdirSync(join(root, "app.asar"));
  writeFileSync(join(root, "app.asar", "package.json"), JSON.stringify({ version }));

  const previous = { resourcesPath: process.resourcesPath, db: process.env.ZCODE_USAGE_DB, interval: globalThis.setInterval, fetch: globalThis.fetch };
  const intervals = [];
  const fetches = [];
  Object.defineProperty(process, "resourcesPath", { value: root, configurable: true });
  process.env.ZCODE_USAGE_DB = fx ? fx.path : join(root, "missing", "db.sqlite");
  globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return { unref() {} }; };
  globalThis.fetch = (...args) => { fetches.push(args); throw new Error("the subagent companion must never use the network"); };
  t.after(() => {
    Object.defineProperty(process, "resourcesPath", { value: previous.resourcesPath, configurable: true });
    if (previous.db == null) delete process.env.ZCODE_USAGE_DB;
    else process.env.ZCODE_USAGE_DB = previous.db;
    globalThis.setInterval = previous.interval;
    globalThis.fetch = previous.fetch;
    rmSync(root, { recursive: true, force: true });
    fx?.close();
  });

  const updates = new Map();
  const warnings = [];
  const commands = new Map();
  const views = new Map();
  const opened = [];
  const handlers = {};
  const ctx = {
    extension: { id: "zcode-usage-subagents", version: "0.1.0", path: join(root, "plugin"), dataPath: join(root, "data") },
    log: { info() {}, warn: (message) => warnings.push(String(message)), error: (message) => warnings.push(String(message)) },
    env: { onDidChange(listener) { handlers.locale = listener; listener({ locale }); } },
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
    models: { onDidGenerate(listener) { handlers.generate = listener; } },
    commands: { register(id, run) { commands.set(id, run); } },
    views: { register(id, view) { views.set(id, view); }, open: async (id, target) => { opened.push({ id, target }); } },
  };
  await activate(ctx);
  const last = (key) => updates.get(key)?.at(-1);
  return {
    ctx, updates, warnings, commands, views, opened, handlers, intervals, fetches, fx, last,
    generate: (sessionId, phase) => handlers.generate({ sessionId, workspace: "ws", requestId: "req-1", model: { providerId: "p", modelId: "m" }, phase, outputTokensPerSecond: 12.5 }),
    switchTo: (ids) => handlers.sessions({ sessions: ids.map(session) }),
    setLocale: (next) => handlers.locale({ locale: next }),
  };
}

function assertLimits(h) {
  for (const [key, patches] of h.updates) {
    for (const patch of patches) {
      if (patch.text == null) continue;
      assert.ok(patch.text.length <= STATUS_MAX, `${key}: ${patch.text}`);
      assert.ok(textWidth(patch.text) <= STATUS_PX, `${key}: ${patch.text}`);
      assert.ok(patch.tooltip.length <= TOOLTIP_MAX, `${key}: ${patch.tooltip}`);
    }
  }
}

// 主对话有一段已完成的请求，没有子代理。
function mainDb() {
  const fx = createUsageDb();
  fx.addSession("sess-a", "/w", 0, { taskType: "interactive" });
  fx.addRequest("sess-a", "t1", segment());
  return fx;
}
// sub-1：一段已完成的子代理请求（合计 7.5M）。
function subagentDb() {
  const fx = mainDb();
  fx.addSession("sub-1", "/w", 0, { parentId: "sess-a", taskType: "subagent_child" });
  fx.addRequest("sub-1", "t1", segment({ querySource: "subagent", input: 7_000_000, cacheRead: 6_000_000, output: 500_000 }));
  return fx;
}

test("older ZCode versions never touch the slot", async (t) => {
  const h = await setup(t, { version: "3.18.1" });
  assert.equal(h.updates.size, 0);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /3\.18\.2/);
});

test("the chip stays hidden until the conversation has subagents", async (t) => {
  const none = await setup(t, { fx: mainDb() });
  assert.equal(none.last("app").visible, false);
  assert.equal(none.last("sess-a").visible, false);
  assert.equal(none.last("sess-a").text, undefined);
  const shown = await setup(t, { fx: subagentDb() });
  assert.equal(shown.last("sess-a").visible, true);
  assert.equal(shown.last("sess-a").text, "子代理 1 · 7.5M tok");
  assert.equal(shown.last("sess-a").tooltip, [
    "子代理 1 个 · 1 步", "输入 7M · 输出 500k · 思考 0", "缓存命中 6M（85.7%） · 合计 7.5M tok", "", "点击打开子代理面板 →",
  ].join("\n"));
  assert.equal(shown.fetches.length, 0);
  assertLimits(shown);
});

test("a finished request refreshes the chip and a session that leaves the workbench is no longer refreshed", async (t) => {
  const h = await setup(t, { fx: subagentDb() });
  const before = h.updates.get("sess-a").length;
  await h.generate("sess-a", "streaming");
  assert.equal(h.updates.get("sess-a").length, before);
  // 子代理多完成一段：输入 1000 + 输出 500k = 501k，合计 8,001,000 → 8M
  h.fx.addRequest("sub-1", "t1", segment({ querySource: "subagent", startedAt: 3000, firstTokenAt: 3100, completedAt: 4100, output: 500_000 }));
  await h.generate("sess-a", "final");
  assert.equal(h.last("sess-a").text, "子代理 1 · 8M tok");
  await h.switchTo(["sess-b"]);
  for (const patches of h.updates.values()) patches.length = 0;
  await h.intervals.at(-1).fn();
  assert.equal(h.updates.get("sess-a").length, 0);
  assert.ok(h.updates.get("sess-b").length >= 1);
});

test("an old database or a failed read hides the chip and warns once", async (t) => {
  const old = subagentDb();
  old.db.exec("DROP TABLE session");
  const legacy = await setup(t, { fx: old });
  assert.equal(legacy.last("sess-a").visible, false);
  assert.equal(legacy.warnings.length, 1);
  await legacy.generate("sess-a", "final");
  assert.equal(legacy.warnings.length, 1);
  const missing = await setup(t);
  assert.equal(missing.last("app").visible, false);
  assert.equal(missing.last("sess-a").visible, false);
  // 启动时告警一次；之后每次请求结束、每次定时刷新读库失败都不再重复告警
  assert.equal(missing.warnings.length, 1);
  await missing.generate("sess-a", "final");
  await missing.intervals.at(-1).fn();
  assert.equal(missing.warnings.length, 1);
});

test("a subagent without a finished request still shows the chip", async (t) => {
  const fx = mainDb();
  fx.addSession("sub-1", "/w", 0, { parentId: "sess-a", taskType: "subagent_child" });
  fx.addRequest("sub-1", "t1", segment({ querySource: "subagent", status: "cancelled" }));
  const h = await setup(t, { fx });
  assert.equal(h.last("sess-a").visible, true);
  assert.equal(h.last("sess-a").text, "子代理 1 · 0 tok");
  assertLimits(h);
});

test("a locale change redraws a visible chip and keeps a hidden one hidden", async (t) => {
  const shown = await setup(t, { fx: subagentDb() });
  await shown.setLocale("en-US");
  assert.equal(shown.last("sess-a").text, "Sub 1 · 7.5M tok");
  assert.ok(shown.last("sess-a").tooltip.endsWith("\n\nOpen subagent panel →"));
  assertLimits(shown);
  const hidden = await setup(t, { fx: mainDb() });
  await hidden.setLocale("en-US");
  assert.equal(hidden.last("app").visible, false);
  assert.equal(hidden.last("sess-a").visible, false);
});

test("a chip that appears after a locale change uses the new language", async (t) => {
  // 隐藏期间切到英文：之后会话里出现子代理时直接用英文
  const h = await setup(t, { fx: mainDb() });
  await h.setLocale("en-US");
  h.fx.addSession("sub-1", "/w", 0, { parentId: "sess-a", taskType: "subagent_child" });
  h.fx.addRequest("sub-1", "t1", segment({ querySource: "subagent", input: 7_000_000, cacheRead: 6_000_000, output: 500_000 }));
  await h.generate("sess-a", "final");
  assert.equal(h.last("sess-a").visible, true);
  assert.equal(h.last("sess-a").text, "Sub 1 · 7.5M tok");
  assert.ok(h.last("sess-a").tooltip.endsWith("\n\nOpen subagent panel →"));
  assertLimits(h);
});

test("the command opens the panel for its scope and the tool reads the database directly", async (t) => {
  const h = await setup(t, { fx: subagentDb() });
  const tools = h.views.get("subagent-panel").tools;
  assert.deepEqual(Object.keys(tools), ["snapshot"]);
  const data = await tools.snapshot.run({}, { view: { sessionId: "sess-a" } });
  assert.equal(data.mode, "subagents");
  assert.equal(data.locale, "zh");
  assert.equal(data.live, null);
  assert.equal(data.snapshot.subagents.totalTokens, 7_500_000);
  assert.equal(data.includeSubagents, undefined);
  // 不在可见列表里的会话也直接读库，不依赖内存状态
  assert.equal((await tools.snapshot.run({}, { view: { sessionId: "sess-unknown" } })).snapshot.subagents.sessions, 0);
  assert.equal((await tools.snapshot.run({}, { view: {} })).snapshot, null);
  await h.commands.get("open-subagent-panel")({ scope: { kind: "session", workspace: "ws", sessionId: "sess-a" } });
  await h.commands.get("open-subagent-panel")({ scope: { kind: "workspace", workspace: "ws" } });
  await h.commands.get("open-subagent-panel")({});
  assert.deepEqual(h.opened, [
    { id: "subagent-panel", target: { sessionId: "sess-a" } },
    { id: "subagent-panel", target: { workspace: "ws" } },
    { id: "subagent-panel", target: "app" },
  ]);
  assert.equal(h.fetches.length, 0);
});
