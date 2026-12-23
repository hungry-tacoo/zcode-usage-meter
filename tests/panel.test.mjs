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

const html = readFileSync(new URL("../plugins/zcode-usage-subagents/panel/index.html", import.meta.url), "utf8");
const app = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];

async function renderPanel({ tools = {}, locale = "zh-CN", host = true } = {}) {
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
  const hostApi = host ? { locale, ready: async () => {}, callTool: async (name) => { calls.push(name); return { structuredContent: tools[name] }; } } : undefined;
  runInNewContext(app, {
    document,
    window: { zcode: hostApi },
    setInterval: (tick) => { scheduled = tick; return 0; },
    localStorage: { getItem: () => null, setItem() {} },
  });
  await scheduled();
  // 页面启动时会自己跑一次 tick，这里等它也跑完，工具调用清单才完整
  for (let i = 0; i < 4; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { text: (id) => byId.get(id)?.textContent ?? "", document, calls };
}

const subagents = { sessions: 4, requests: 195, inputTokens: 2_600_000, outputTokens: 500_000, reasoningTokens: 0,
  cacheReadTokens: 2_400_000, cacheHitRate: 2_400_000 / 2_600_000, totalTokens: 3_100_000 };
const payload = { sessionId: "sess_0123456789abcdef0123456789abcdef", locale: "zh", live: null, mode: "subagents",
  snapshot: { sessionId: "sess_0123456789abcdef0123456789abcdef", session: { requests: 129, totalTokens: 25_000_000 }, subagents } };

test("the panel summarises the subagents of the conversation", async () => {
  const page = await renderPanel({ tools: { snapshot: payload } });
  assert.equal(page.text("status"), "实时");
  assert.equal(page.text("title"), "子代理用量");
  assert.equal(page.text("k-count"), "4 个");
  assert.equal(page.text("k-steps"), "195");
  assert.equal(page.text("k-total"), "3.1M tok");
  // 占主对话 = 子代理合计 ÷ 主对话合计
  assert.equal(page.text("k-share"), "12.4%");
  assert.equal(page.text("detail"), "输入2.6M tok输出500k tok思考0 tok缓存命中2.4M tok命中率92.3%");
  assert.equal(page.text("reference"), "主对话合计25M tok子代理合计3.1M tok");
  assert.equal(page.text("note"), "");
  // 页面启动时自己读一次，夹具再触发一次：每次都只读 snapshot，不查额度、不写任何东西
  assert.ok(page.calls.length > 0 && page.calls.every((name) => name === "snapshot"), page.calls.join(","));
});

test("the panel explains missing subagent data instead of inventing numbers", async () => {
  const unavailable = await renderPanel({ tools: { snapshot: { ...payload, snapshot: { ...payload.snapshot, subagents: null } } } });
  assert.equal(unavailable.text("note"), "当前 ZCode 的用量库没有子代理数据");
  for (const id of ["k-count", "k-steps", "k-total", "k-share"]) assert.equal(unavailable.text(id), "—", id);
  const none = { sessions: 0, requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheHitRate: null, totalTokens: 0 };
  const empty = await renderPanel({ tools: { snapshot: { ...payload, snapshot: { ...payload.snapshot, subagents: none } } } });
  assert.equal(empty.text("note"), "本会话还没有子代理");
  assert.equal(empty.text("k-count"), "0 个");
  // 没有子代理时与其它三个 KPI 一样如实显示 0
  assert.equal(empty.text("k-share"), "0%");
  // 子代理比主对话还多时占比超过 100%，不封顶
  const heavy = await renderPanel({ tools: { snapshot: { ...payload, snapshot: { ...payload.snapshot, session: { requests: 1, totalTokens: 2_000_000 } } } } });
  assert.equal(heavy.text("k-share"), "155%");
});

test("the panel follows the locale and shows offline notices without a host", async () => {
  const english = await renderPanel({ tools: { snapshot: { ...payload, locale: "en" } }, locale: "en-US" });
  assert.equal(english.text("title"), "Subagent usage");
  assert.equal(english.text("k-count"), "4");
  assert.equal(english.text("l-share"), "vs. main");
  const offline = await renderPanel({ tools: {} });
  assert.equal(offline.text("status"), "未连接：请在 ZCode 面板中打开");
  const noHost = await renderPanel({ host: false });
  assert.equal(noHost.text("status"), "当前环境没有 ZCode 面板接口");
});

// 页面用到的每个文案键在两种语言里都要有（否则界面上出现字面的 undefined），也不留没人用的死文案。
test("every label the panel uses exists in both languages, with no dead copy", () => {
  const start = app.indexOf("var copy = {");
  const copy = app.slice(start, app.indexOf("};", start));
  const zh = copy.slice(0, copy.indexOf("en: {"));
  const en = copy.slice(copy.indexOf("en: {"));
  const keys = (block) => [...block.matchAll(/\b(\w+): "/g)].map((match) => match[1]);
  const used = [...new Set([...app.matchAll(/\bt\.(\w+)/g)].map((match) => match[1]))];
  assert.ok(used.length > 10);
  assert.deepEqual(keys(zh).filter((key) => !used.includes(key)), []);
  assert.deepEqual(keys(en).filter((key) => !used.includes(key)), []);
  for (const key of used) {
    assert.ok(keys(zh).includes(key), `zh is missing "${key}"`);
    assert.ok(keys(en).includes(key), `en is missing "${key}"`);
  }
});
