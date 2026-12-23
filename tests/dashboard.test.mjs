import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// 极简假 DOM：只实现面板脚本用到的那几个接口，文本按子节点拼接。
class Element {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.title = "";
  }
  get textContent() { return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join(""); }
  set textContent(value) { this.children = [String(value)]; }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...children) { this.children = children; }
  addEventListener() {}
  querySelectorAll() { return []; }
}

const html = readFileSync(new URL("../plugins/zcode-usage-hub/dashboard/index.html", import.meta.url), "utf8");
const app = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];

async function renderDashboard({ tools, locale = "zh-CN" } = {}) {
  const byId = new Map();
  const calls = [];
  const document = {
    body: new Element(),
    documentElement: Object.assign(new Element(), { dataset: { theme: "dark" } }),
    title: "",
    getElementById(id) { if (!byId.has(id)) byId.set(id, new Element()); return byId.get(id); },
    createElement: () => new Element(),
    createTextNode: (text) => String(text),
    querySelectorAll: () => [],
  };
  let scheduled;
  runInNewContext(app, {
    document,
    window: { zcode: { locale, ready: async () => {}, callTool: async (name) => { calls.push(name); return { structuredContent: tools[name] }; } } },
    setInterval: (tick) => { scheduled = tick; return 0; },
    localStorage: { getItem: () => null, setItem() {} },
  });
  await scheduled();
  // 页面启动时会自己跑一次 tick，这里等它也跑完，工具调用清单才完整
  for (let i = 0; i < 4; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { text: (id) => byId.get(id)?.textContent ?? "", className: (id) => byId.get(id)?.className ?? "", document, calls };
}

const snapshot = {
  sessionId: "sess_0123456789abcdef0123456789abcdef", locale: "zh", providerId: "p1",
  live: { requestId: "r", rate: 64.2, ttftMs: 2731, streaming: true },
  snapshot: {
    sessionId: "sess_0123456789abcdef", turns: { total: 3, finished: 2, pending: 1 },
    turn: { turnId: "t", status: "running", segments: 89, completedSegments: 88, ttftMs: 2731, elapsedMs: 4_140_000, inputTokens: 1_800_000, outputTokens: 198_600, reasoningTokens: 0, cacheReadTokens: 1_780_000, cacheHitRate: 0.9889, tps: 64.2, peakTps: 86.4, avgTps: 66.1, spark: [63.4, 66.8, 70.5, 52.3, 69.4, 74.3, 64.9] },
    session: { requests: 129, inputTokens: 22_300_000, outputTokens: 245_900, reasoningTokens: 0, cacheReadTokens: 21_300_000, cacheHitRate: 0.956, totalTokens: 22_545_900 },
    trend: [63.4, 66.8, 70.5, 52.3, 69.4, 74.3, 64.9], provider: { providerId: "p1", modelId: "m1" },
  },
  quota: null,
};
const now = Date.now();
const quota = {
  currentSource: "glm-plan",
  results: [
    { ok: true, source: "deepseek", label: "DeepSeek", fetchedAt: now, display: { zh: "¥0.61", en: "¥0.61" } },
    { ok: false, source: "glm-plan", label: "GLM Coding Plan", error: "no-key", fetchedAt: now },
    { ok: true, stale: true, source: "opencode-go", label: "OpenCode Go", fetchedAt: now - 300_000, display: { zh: "Go余26%", en: "Go 26% left" },
      windows: [{ label: { zh: "周", en: "weekly" }, percentUsed: 74, percentRemaining: 0.26, resetAt: now + 309_600_000 }] },
  ],
};

test("dashboard renders turn and session token totals with the cache hit rate", async () => {
  const page = await renderDashboard({ tools: { snapshot, quota } });
  assert.equal(page.text("status"), "实时");
  assert.equal(page.text("title"), "用量与额度");
  assert.equal(page.text("k-turns"), "3已结束 2 · 进行中/排队 1");
  assert.equal(page.text("k-rate"), "64.2 tok/s · 实时");
  assert.equal(page.text("k-ttft"), "2.7s");
  // 当前 provider 没有额度结果时，KPI 退而显示第一个可用来源并标出是谁的
  assert.equal(page.text("k-quota"), "¥0.61 DeepSeek");
  const turn = page.text("turn");
  // 「本轮步数」只算已完成的请求（第 89 步还在进行中），与会话累计的「步数」同口径
  assert.match(turn, /本轮步数88 \(进行中\)/);
  assert.match(turn, /输入 \/ 输出 \/ 缓存命中1\.8M \/ 198\.6k \/ 1\.8M tok/);
  assert.match(turn, /命中率98\.9%/);
  const totals = page.text("totals");
  assert.match(totals, /^步数129/);
  assert.ok(page.calls.includes("snapshot") && page.calls.includes("quota"));
  assert.equal(page.document.body.className, "");
  assert.match(totals, /输入22\.3M tok/);
  assert.match(totals, /输出245\.9k tok/);
  assert.match(totals, /缓存命中21\.3M tok/);
  assert.match(totals, /命中率95\.6%/);
  assert.match(totals, /合计（输入\+输出）22\.5M tok/);
  const sources = page.text("sources");
  assert.match(sources, /DeepSeek¥0\.61/);
  assert.match(sources, /GLM Coding Plan未配置 Key/);
  assert.match(sources, /OpenCode GoGo余26%缓存值周剩余 26%/);
  // 秒四舍五入到 60 要进位
  const edge = await renderDashboard({ tools: { snapshot: { ...snapshot, snapshot: { ...snapshot.snapshot, turn: { ...snapshot.snapshot.turn, elapsedMs: 3_599_500 } } }, quota } });
  assert.match(edge.text("turn"), /本轮耗时1h00m/);
});

test("dashboard shows dashes and an offline notice without data or a host", async () => {
  const page = await renderDashboard({ tools: { snapshot: { sessionId: null, locale: "zh", providerId: null, live: null, snapshot: null, quota: null }, quota: { results: [], currentSource: null } } });
  assert.equal(page.text("k-turns"), "—");
  assert.equal(page.text("k-rate"), "— tok/s");
  assert.match(page.text("turn"), /本轮耗时—/);
  assert.match(page.text("sources"), /没有可用的额度来源/);
  const offline = await renderDashboard({ tools: {} });
  assert.equal(offline.text("status"), "未连接：请在 ZCode 面板中打开");
});

test("dashboard in tokens mode shows token KPIs only and never asks for quota", async () => {
  const page = await renderDashboard({ tools: { snapshot: { ...snapshot, mode: "tokens" } } });
  assert.equal(page.document.body.className, "tokens-only");
  assert.equal(page.document.title, "Token 用量");
  // 页面里的大标题也要跟着换：这是 Token 面板，不是「用量与额度」
  assert.equal(page.text("title"), "Token 用量");
  assert.equal(page.text("status"), "实时");
  assert.ok(page.calls.includes("snapshot"));
  assert.ok(!page.calls.includes("quota"), "Token 模式不应查询额度");
  assert.equal(page.text("k-input"), "22.3M");
  assert.equal(page.text("k-output"), "245.9k");
  assert.equal(page.text("k-cache"), "21.3M");
  assert.equal(page.text("k-hit"), "95.6%");
  assert.match(page.text("turn"), /输入 \/ 输出 \/ 缓存命中1\.8M \/ 198\.6k \/ 1\.8M tok/);
  assert.match(page.text("turn"), /命中率98\.9%/);
  assert.doesNotMatch(page.text("turn"), /本轮步数|峰值|本轮耗时/);
  assert.match(page.text("totals"), /合计（输入\+输出）22\.5M tok/);
  assert.doesNotMatch(page.text("totals"), /步数|走势/);
});

test("dashboard in tokens mode shows token dashes when there is no turn yet", async () => {
  const page = await renderDashboard({ tools: { snapshot: { ...snapshot, mode: "tokens", snapshot: { ...snapshot.snapshot, turn: null } } } });
  assert.match(page.text("turn"), /输入 \/ 输出 \/ 缓存命中— \/ — \/ — tok/);
  assert.match(page.text("turn"), /命中率—%/);
});

test("dashboard lists subagent usage and honours the merged scope in token mode", async () => {
  const subagents = { sessions: 3, requests: 168, inputTokens: 20_000_000, outputTokens: 5_000_000, reasoningTokens: 0, cacheReadTokens: 19_000_000, cacheHitRate: 0.95, totalTokens: 25_000_000 };
  const withSubagents = { ...snapshot, snapshot: { ...snapshot.snapshot, subagents } };
  const full = await renderDashboard({ tools: { snapshot: withSubagents, quota: { results: [] } } });
  assert.match(full.text("totals"), /合计（输入\+输出）22\.5M tok子代理3 个 · 25M tok/);
  // 旧版库没有子代理数据时显示 —
  const unavailable = await renderDashboard({ tools: { snapshot: { ...snapshot, snapshot: { ...snapshot.snapshot, subagents: null } }, quota: { results: [] } } });
  assert.match(unavailable.text("totals"), /子代理—/);
  // Token 面板开关打开：KPI 与合计都是并入后的数（面板工具已按胶囊的口径合并），合计标签写明
  const merged = { ...withSubagents, mode: "tokens", includeSubagents: true,
    snapshot: { ...withSubagents.snapshot, session: { ...withSubagents.snapshot.session, inputTokens: 42_300_000, outputTokens: 5_245_900, cacheReadTokens: 40_300_000, cacheHitRate: 0.9527, totalTokens: 47_545_900 } } };
  const tokens = await renderDashboard({ tools: { snapshot: merged } });
  assert.match(tokens.text("totals"), /合计（输入\+输出，含子代理）47\.5M tok子代理3 个 · 25M tok/);
  assert.equal(tokens.text("k-input"), "42.3M");
  assert.equal(tokens.text("k-hit"), "95.3%");
  // 开关没开（或不是 Token 面板）时合计标签不带「含子代理」
  assert.doesNotMatch(full.text("totals"), /含子代理/);
  const english = await renderDashboard({ tools: { snapshot: { ...merged, locale: "en" } } });
  assert.match(english.text("totals"), /Total \(in \+ out, incl\. subagents\)47\.5M tokSubagents3 · 25M tok/);
});

// 假 DOM 不解析 CSS：这里直接核对规则。.kpis 是 grid，Token 模式把它显示出来的那条规则优先级更高，
// 必须也写 grid，否则四个 KPI 会竖着堆成一列。
test("the tokens-only dashboard keeps the token KPIs in a grid", () => {
  assert.match(html, /\.kpis\s*\{\s*display:\s*grid;/);
  assert.match(html, /body\.tokens-only \[data-tokens\]\s*\{\s*display:\s*grid;/);
});

// 页面用到的每个文案键在两种语言里都要有（否则界面上出现字面的 undefined），也不留没人用的死文案。
test("every label the page uses exists in both languages, with no dead copy", () => {
  const start = app.indexOf("var copy = {");
  const copy = app.slice(start, app.indexOf("};", start));
  const zh = copy.slice(0, copy.indexOf("en: {"));
  const en = copy.slice(copy.indexOf("en: {"));
  const keys = (block) => [...block.matchAll(/\b(\w+): "/g)].map((match) => match[1]);
  const used = [...new Set([...app.matchAll(/\bt\.(\w+)/g)].map((match) => match[1]).concat([...html.matchAll(/data-i18n="(\w+)"/g)].map((match) => match[1])))];
  assert.ok(used.length > 20);
  assert.deepEqual(keys(zh).filter((key) => !used.includes(key)), []);
  assert.deepEqual(keys(en).filter((key) => !used.includes(key)), []);
  for (const key of used) {
    assert.ok(keys(zh).includes(key), `zh is missing "${key}"`);
    assert.ok(keys(en).includes(key), `en is missing "${key}"`);
  }
});
