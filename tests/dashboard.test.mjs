import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// 极简假 DOM：只实现面板脚本用到的接口。文本按子节点拼接；元素带标签名、class、属性和事件处理器，
// 测试据此找到渲染出来的卡片与按钮并触发点击。
class Element {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.handlers = {};
    this.classes = new Set();
    this.title = "";
    this.hidden = false;
    this.type = "";
    this.value = "";
  }
  get className() { return [...this.classes].join(" "); }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get textContent() { return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join(""); }
  set textContent(value) { this.children = [String(value)]; }
  // 真实 DOM 的 childNodes：文本节点带 nodeType 3（假 DOM 里文本存成字符串，这里按需包一层）
  get childNodes() { return this.children.map((child) => (typeof child === "string" ? { nodeType: 3, textContent: child } : Object.assign(child, { nodeType: 1 }))); }
  get classList() {
    const classes = this.classes;
    return { add: (...names) => names.forEach((name) => classes.add(name)), contains: (name) => classes.has(name), toggle: (name, force) => { const on = force === undefined ? !classes.has(name) : force; if (on) classes.add(name); else classes.delete(name); return on; } };
  }
  get placeholder() { return this.attributes.placeholder ?? ""; }
  set placeholder(value) { this.attributes.placeholder = String(value); }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); if (name === "class") this.className = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); }
  async click() { for (const handler of this.handlers.click ?? []) await handler({ preventDefault() {}, target: this }); }
  findAll(predicate) {
    const found = [];
    const walk = (node) => { for (const child of node.children) { if (typeof child === "string" || !(child instanceof Element)) continue; if (predicate(child)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  querySelectorAll(tagName) { return this.findAll((node) => node.tagName === tagName.toUpperCase()); }
}

const html = readFileSync(new URL("../plugins/zcode-usage-meter/dashboard/index.html", import.meta.url), "utf8");
const app = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];

// 等页面里的异步链（点击 → callTool → tick 再拉一次数据）走完
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };

// tools[name] 是返回值，或「入参 → 返回值」的函数。宿主桩照 ZCode 的实际行为来：
// 没注册的工具直接拒绝（unknown view tool）；工具自己抛错回 isError，原因放在 content[0].text。
// seed：脚本运行前就存在的元素（静态 HTML 里的表单等），键是 id。
async function renderDashboard({ tools, locale = "zh-CN", host = true, seed = new Map() } = {}) {
  const byId = new Map(seed);
  const calls = [];
  const document = {
    body: new Element("body"),
    documentElement: Object.assign(new Element("html"), { dataset: { theme: "dark" } }),
    title: "",
    getElementById(id) { if (!byId.has(id)) byId.set(id, new Element()); return byId.get(id); },
    createElement: (tag) => new Element(tag),
    createElementNS: (_namespace, tag) => new Element(tag),
    createTextNode: (text) => String(text),
    // 静态 HTML（标题等）不在假 DOM 里：按 data-i18n 找不到节点，文案保持标签上写死的中文
    querySelectorAll: () => [],
  };
  const api = host && {
    locale, ready: async () => {},
    callTool: async (name, input) => {
      calls.push({ name, input });
      const tool = tools?.[name];
      if (tool === undefined) throw new Error(`unknown view tool: ${name}`);
      try {
        return { structuredContent: typeof tool === "function" ? await tool(input) : tool };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: String(error?.message ?? error) }] };
      }
    },
  };
  // 页面里的定时器：面板每 2 秒读一次数据（tick），更新进行中每秒改一次「已用 N 秒」。retick 只跑前者，second 只跑后者
  const intervals = new Map();
  let nextTimer = 1;
  runInNewContext(app, {
    document,
    window: { zcode: api },
    setInterval: (fn, ms) => { const id = nextTimer++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => intervals.delete(id),
    localStorage: { getItem: () => null, setItem() {} },
  });
  const runEvery = async (period) => { for (const { fn, ms } of intervals.values()) if (ms === period) await fn(); };
  const retick = () => runEvery(2000);
  const second = () => runEvery(1000);
  await retick();
  // 页面启动时会自己跑一次 tick，这里等它也跑完，工具调用清单才完整
  await flush();
  return {
    text: (id) => byId.get(id)?.textContent ?? "", el: (id) => byId.get(id), calls, document, retick, second, timers: () => [...intervals.values()].map(({ ms }) => ms).sort(),
    find: (id, predicate) => byId.get(id).findAll(predicate),
    named: (name) => calls.filter((call) => call.name === name),
  };
}

const snapshot = {
  sessionId: "sess_0123456789abcdef0123456789abcdef", locale: "zh", providerId: "bigmodel-api-3",
  live: { requestId: "r", rate: 64.2, ttftMs: 2731, streaming: true },
  snapshot: {
    sessionId: "sess_0123456789abcdef", turns: { total: 3, finished: 2, pending: 1 },
    turn: { turnId: "t", status: "running", segments: 89, completedSegments: 88, ttftMs: 2731, elapsedMs: 4_140_000, inputTokens: 1_800_000, outputTokens: 198_600, reasoningTokens: 0, cacheReadTokens: 1_780_000, cacheHitRate: 0.9889, tps: 64.2, peakTps: 86.4, avgTps: 66.1, spark: [63.4, 66.8, 70.5, 52.3, 69.4, 74.3, 64.9] },
    session: { requests: 129, inputTokens: 22_300_000, outputTokens: 245_900, reasoningTokens: 0, cacheReadTokens: 21_300_000, cacheHitRate: 0.956, totalTokens: 22_545_900 },
    trend: [63.4, 66.8, 70.5, 52.3, 69.4, 74.3, 64.9], provider: { providerId: "bigmodel-api-3", modelId: "glm-5.4" },
  },
};
// 额度工具的返回：四个来源——DeepSeek 余额、另一个席位、当前会话所在的席位（还没配置 Key）、OpenCode Go（缓存值）
const now = Date.now();
const hour = 3_600_000, day = 86_400_000;
const window = (zh, en, percentRemaining, resetIn, total) => ({ label: { zh, en }, percentUsed: 100 - percentRemaining * 100, percentRemaining, total, resetAt: resetIn == null ? null : now + resetIn });
const quota = {
  currentSource: "glm-plan", currentSourceId: "glm-plan@1a2b3c4d", providerKnown: true, hidden: [],
  results: [
    { ok: true, source: "deepseek@20eba5e6", label: "DeepSeek", kind: "balance", fetchedAt: now, display: { zh: "¥0.61", en: "¥0.61" },
      detail: { zh: "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）", en: "Balance ¥0.61 (topped up ¥0.61 · granted ¥0.00)" },
      balance: { currency: "CNY", total: 0.61, granted: 0, toppedUp: 0.61 } },
    { ok: true, source: "glm-plan@cfe60f39", label: "BigModel Coding Plan 2", kind: "quota", fetchedAt: now, display: { zh: "周余3%", en: "wk 3% left" },
      windows: [window("5小时", "5-hour", 0, null, 35000), window("本周", "weekly", 0.03, 2 * day + 3 * hour, 155000)] },
    { ok: false, source: "glm-plan@1a2b3c4d", label: "BigModel Coding Plan", error: "no-key", fetchedAt: now },
    { ok: true, stale: true, source: "opencode-go", label: "OpenCode Go", kind: "quota", fetchedAt: now - 300_000, display: { zh: "Go余15%", en: "Go 15% left" },
      windows: [window("滚动", "rolling", 0.15, 5 * hour, 100), window("周", "weekly", 0.26, 7 * day, 100)] },
  ],
};
const cards = (page) => page.find("plans", (node) => node.classList.contains("plan"));
const cardTexts = (page) => cards(page).map((card) => card.textContent);
const cardName = (card) => card.findAll((node) => node.tagName === "STRONG")[0].textContent;
const hideButton = (card) => card.findAll((node) => node.classList.contains("hide"))[0];
const gauges = (card) => card.findAll((node) => node.classList.contains("gauge"));
// 页面脚本跑在 vm 的另一个 realm 里，它建的对象原型不同、deepStrictEqual 判不等：比较前摊平成本 realm 的对象
const sent = (calls) => calls.map((call) => ({ name: call.name, ...call.input }));
const quotaWith = (overrides) => ({ ...quota, ...overrides });

test("dashboard renders the data strip and the turn and session blocks", async () => {
  const page = await renderDashboard({ tools: { snapshot, quota } });
  assert.equal(page.text("status"), "实时");
  assert.equal(page.text("title"), "用量与额度");
  // 数据带只放核心数字
  assert.deepEqual(["k-turns", "k-rate", "k-ttft"].map(page.text), ["3", "64.2", "2.7s"]);
  // 本轮：三张并排的小数据块（步数与状态、峰值 / 均速、本轮耗时）
  // 「本轮步数」只算已完成的请求（第 89 步还在进行中），与会话累计的「步数」同口径
  assert.equal(page.text("turn-trio"), "本轮步数88步进行中峰值 / 均速86.4 / 66.1tok/s本轮耗时1h09m");
  assert.equal(page.text("turn-toks"), "输入1.8Mtok输出198.6ktok缓存命中1.8Mtok");
  assert.equal(page.text("turn-hit"), "命中率98.9%");
  assert.equal(page.find("spark", (node) => node.tagName === "I").length, 7);
  assert.equal(page.text("totals-trio"), "步数129步合计（输入+输出）22.5Mtok");
  assert.equal(page.text("totals-toks"), "输入22.3Mtok输出245.9ktok缓存命中21.3Mtok思考0tok子代理—");
  assert.equal(page.text("totals-hit"), "命中率95.6%");
  assert.equal(page.find("trend", (node) => node.tagName === "I").length, 7);
  // 页面启动时自己读一次，夹具再触发一次：两次都只读 snapshot 和 quota（两轮并发，先后不保证）
  assert.deepEqual(page.calls.map((call) => call.name).sort(), ["quota", "quota", "snapshot", "snapshot"]);
  assert.equal(page.document.body.className, "");
  // 秒四舍五入到 60 要进位
  const edge = await renderDashboard({ tools: { snapshot: { ...snapshot, snapshot: { ...snapshot.snapshot, turn: { ...snapshot.snapshot.turn, elapsedMs: 3_599_500 } } }, quota } });
  assert.match(edge.text("turn-trio"), /本轮耗时1h00m$/);
});

test("dashboard shows dashes and an offline notice without data or a host", async () => {
  const empty = { sessionId: null, locale: "zh", providerId: null, live: null, snapshot: null, quota: null };
  const page = await renderDashboard({ tools: { snapshot: empty, quota: { results: [], currentSource: null, providerKnown: false } } });
  assert.deepEqual(["k-turns", "k-rate", "k-ttft"].map(page.text), ["—", "—", "—"]);
  assert.match(page.text("turn-trio"), /本轮步数0步本轮尚无已完成的请求/);
  assert.match(page.text("turn-toks"), /输入—tok/);
  assert.equal(page.text("turn-hit"), "命中率—");
  assert.match(page.text("totals-trio"), /步数暂无数据/);
  assert.equal(page.text("plans"), "没有可用的额度来源：请在下方「手动配置」里填写 API Key，或确认对应 provider 已配置明文 Key");
  const offline = await renderDashboard({ tools: { snapshot: () => undefined, quota: () => undefined } });
  assert.equal(offline.text("status"), "未连接：请在 ZCode 面板中打开");
  const noHost = await renderDashboard({ tools: {}, host: false });
  assert.equal(noHost.text("status"), "当前环境没有 ZCode 面板接口");
});

test("quota cards: the current seat first, failures explained, balances as money, plans as gauges", async () => {
  const page = await renderDashboard({ tools: { snapshot, quota } });
  const list = cards(page);
  // 当前会话所在的席位排最前并标「当前」；其余保持扩展端给的顺序
  assert.deepEqual(list.map(cardName), ["BigModel Coding Plan", "DeepSeek", "BigModel Coding Plan 2", "OpenCode Go"]);
  assert.deepEqual(list.map((card) => card.classList.contains("current")), [true, false, false, false]);
  // 没有配 Key 的席位写原因；别的失败写「查询失败」和类别码
  assert.match(list[0].textContent, /^BigModel Coding Plan当前隐藏未配置 Key：/);
  // 别的失败：认得的错误码配一句能照着做的话，原码留在括号里；认不出的只说「查询失败」
  const broken = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ok: false, source: "x", label: "Relay", error: "http-502", fetchedAt: now }] }) } });
  assert.equal(cardTexts(broken)[0], "Relay隐藏查询失败：厂商接口暂时出错，稍后再试（http-502）");
  const unknown = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ok: false, source: "x", label: "Relay", error: "weird-1", fetchedAt: now }] }) } });
  assert.equal(cardTexts(unknown)[0], "Relay隐藏查询失败（weird-1）");
  const noPermission = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ok: false, source: "aliyun", label: "阿里云百炼", error: "NoPermission", fetchedAt: now }] }) } });
  assert.equal(cardTexts(noPermission)[0], "阿里云百炼隐藏查询失败：这个子账号没有只读费用中心权限（AliyunBSSReadOnlyAccess）（NoPermission）");
  // 网关连不上；来源自己给了一句话的原因（如 magpie 读不出某个账号）：照它说的写
  const offline = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ok: false, source: "magpie", label: "magpie", error: "gateway-unreachable", fetchedAt: now }] }) } });
  assert.equal(cardTexts(offline)[0], "magpie隐藏查询失败：本地网关没有响应：magpie 没有在运行，或网关地址变了（gateway-unreachable）");
  const explained = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ok: false, source: "magpie@x", label: "ZCode · ZCode", error: "source-error", message: "<img src=x onerror=alert(1)> has no plan", fetchedAt: now }] }) } });
  assert.equal(cardTexts(explained)[0], "ZCode · ZCode隐藏查询失败：<img src=x onerror=alert(1)> has no plan");
  assert.equal(cards(explained)[0].findAll((node) => node.tagName === "IMG").length, 0);
  // 主额度的拆分（magpie 账号）：来源给的中英文各一句，写在仪表下面；没有这个字段的（GLM 套餐）不写
  const viaGateway = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [
    { ok: true, source: "magpie@a1b2c3d4", label: "WorkBuddy · A", kind: "quota", fetchedAt: now, display: { zh: "总积分余14%", en: "Total c… 14% left" },
      detail: { zh: "总积分 剩余14%（其中 积分 剩余0% · 加量积分 剩余16%）", en: "Total credits 14% left (of which Credits 0% left · Extra credits 16% left)" },
      breakdown: { zh: "其中 <img src=x onerror=alert(1)> 剩余0% · 加量积分 剩余16%", en: "of which Credits 0% left" },
      windows: [window("总积分", "Total credits", 0.136, 6 * day, 3300)] },
    quota.results[1],
  ] }) } });
  const gatewayCards = cards(viaGateway);
  assert.match(gatewayCards[0].textContent, /^WorkBuddy · A隐藏13\.6%剩余总积分 · 重置 6d其中 <img src=x onerror=alert\(1\)> 剩余0% · 加量积分 剩余16%$/);
  assert.equal(gatewayCards[0].findAll((node) => node.tagName === "IMG").length, 0);
  // GLM 套餐那张（第二个结果）没有拆分行
  assert.doesNotMatch(gatewayCards[1].textContent, /其中|of which/);
  const gatewayEnglish = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results: [
    { ok: true, source: "magpie@a1b2c3d4", label: "WorkBuddy · A", kind: "quota", fetchedAt: now, display: { zh: "总积分余14%", en: "Total c… 14% left" },
      detail: { zh: "总积分 剩余14%（其中 积分 剩余0%）", en: "Total credits 14% left (of which Credits 0% left)" }, breakdown: { zh: "其中 积分 剩余0%", en: "of which Credits 0% left" },
      windows: [window("总积分", "Total credits", 0.136, 6 * day, 3300)] },
  ] }) }, locale: "en-US" });
  assert.match(cards(gatewayEnglish)[0].textContent, /of which Credits 0% left$/);
  // 余额类来源：大字金额 + 充值 / 赠送拆分
  assert.equal(list[1].textContent, "DeepSeek隐藏¥0.61充值 ¥0.61 · 赠送 ¥0.00");
  // 环形仪表：中间是剩余百分比，下面是窗口名与重置倒计时（没有重置时间就不写）
  assert.deepEqual(gauges(list[2]).map((gauge) => gauge.textContent), ["0%剩余5小时", "3%剩余本周 · 重置 2d 3h"]);
  // 整天数时不带「0h」
  assert.deepEqual(gauges(list[3]).map((gauge) => gauge.textContent), ["15%剩余滚动 · 重置 5h", "26%剩余周 · 重置 7d"]);
  // 环画的是已用：余量 0% 时环画满
  const ring = gauges(list[2])[0].findAll((node) => node.classList.contains("fill"))[0];
  assert.equal(ring.getAttribute("stroke-dasharray"), `${(2 * Math.PI * 36).toFixed(2)} ${(2 * Math.PI * 36).toFixed(2)}`);
  // 颜色与底栏胶囊同规则：≤ 5% 红、≤ 20% 橙、其余绿
  const tones = (card) => gauges(card).flatMap((gauge) => gauge.findAll((node) => node.classList.contains("fill")).map((node) => node.className));
  assert.deepEqual(tones(list[2]), ["fill empty", "fill empty"]);
  assert.deepEqual(tones(list[3]), ["fill tight", "fill"]);
  // 用的是旧值（本次查询失败）时标「缓存值」
  assert.match(list[3].textContent, /^OpenCode Go缓存值隐藏/);
  assert.doesNotMatch(list[2].textContent, /缓存值/);
});

test("quota cards explain an empty list from what the host knows", async () => {
  const none = { results: [], currentSource: null, currentSourceId: null, providerKnown: false, hidden: [] };
  // 知道当前 provider、也有对应的额度来源，却一条结果都没有 → 查询失败
  assert.equal((await renderDashboard({ tools: { snapshot, quota: { ...none, currentSource: "glm-plan", providerKnown: true } } })).text("plans"), "查询失败");
  // 知道当前 provider，但它没有额度接口
  assert.equal((await renderDashboard({ tools: { snapshot, quota: { ...none, providerKnown: true } } })).text("plans"), "当前 provider 没有对应的额度接口");
  // 不知道当前 provider（没有会话）：提示去配置
  assert.match((await renderDashboard({ tools: { snapshot, quota: none } })).text("plans"), /^没有可用的额度来源/);
});

test("a card can be hidden and restored, and hidden cards are listed at the bottom", async () => {
  let hidden = [];
  const setHidden = ({ source, hidden: flag }) => {
    hidden = flag ? [...hidden, source] : hidden.filter((id) => id !== source);
    return { hidden };
  };
  const page = await renderDashboard({ tools: { snapshot, quota: () => quotaWith({ hidden }), setHidden } });
  assert.equal(page.el("hiddenBar").hidden, true);
  // 点卡片右上角的「隐藏」：调 setHidden，再重新拉一次数据，卡片收起
  assert.equal(hideButton(cards(page)[1]).textContent, "隐藏");
  await hideButton(cards(page)[1]).click();
  await flush();
  assert.deepEqual(sent(page.named("setHidden")), [{ name: "setHidden", source: "deepseek@20eba5e6", hidden: true }]);
  // 隐藏之后又拉了一次数据
  assert.equal(page.named("quota").length, 3);
  assert.deepEqual(cards(page).map(cardName), ["BigModel Coding Plan", "BigModel Coding Plan 2", "OpenCode Go"]);
  assert.equal(page.el("hiddenBar").hidden, false);
  assert.equal(page.text("hiddenBar"), "已隐藏：DeepSeek · 恢复全部恢复");
  // 再隐藏一张：隐藏栏里各有一个「恢复」
  await hideButton(cards(page)[1]).click();
  await flush();
  assert.equal(page.text("hiddenBar"), "已隐藏：DeepSeek · 恢复BigModel Coding Plan 2 · 恢复全部恢复");
  // 逐个恢复
  await page.find("hiddenBar", (node) => node.classList.contains("restore"))[1].click();
  await flush();
  assert.deepEqual(sent(page.named("setHidden")).at(-1), { name: "setHidden", source: "glm-plan@cfe60f39", hidden: false });
  assert.deepEqual(page.calls.slice(-2).map((call) => call.name), ["snapshot", "quota"]);
  assert.deepEqual(cards(page).map(cardName), ["BigModel Coding Plan", "BigModel Coding Plan 2", "OpenCode Go"]);
  // 再隐藏两张后点「全部恢复」：每个隐藏的来源各调一次，顺序同卡片
  await hideButton(cards(page)[0]).click();
  await flush();
  await hideButton(cards(page)[1]).click();
  await flush();
  assert.deepEqual(cards(page).map(cardName), ["BigModel Coding Plan 2"]);
  await page.find("hiddenBar", (node) => node.classList.contains("restoreAll"))[0].click();
  await flush();
  assert.deepEqual(sent(page.named("setHidden")).slice(-3), [
    { name: "setHidden", source: "deepseek@20eba5e6", hidden: false },
    { name: "setHidden", source: "glm-plan@1a2b3c4d", hidden: false },
    { name: "setHidden", source: "opencode-go", hidden: false },
  ]);
  assert.deepEqual(hidden, []);
  assert.equal(cards(page).length, 4);
  assert.equal(page.el("hiddenBar").hidden, true);
});

test("accounts of the same upstream share one card: the current account first and named inside the card; hide takes the whole card", async () => {
  // 经 magpie 转发的账号：upstream / account 由扩展端给出（同一个上游的账号并成一张卡片）
  const workbuddy = (user, percentRemaining, extra = {}) => ({ ok: true, source: `magpie@${user}`, label: `WorkBuddy · ${user}`, kind: "quota", fetchedAt: now,
    display: { zh: `总积分余${Math.round(percentRemaining * 100)}%`, en: `Total credits ${Math.round(percentRemaining * 100)}% left` }, detail: { zh: `总积分 剩余${Math.round(percentRemaining * 100)}%`, en: `Total credits ${Math.round(percentRemaining * 100)}% left` },
    breakdown: { zh: `其中 积分 剩余0% · 加量积分 剩余${Math.round(percentRemaining * 100)}%`, en: "of which Credits 0% left" },
    windows: [window("总积分", "Total credits", percentRemaining, 6 * day, 3300)], upstream: { id: "workbuddy", label: "WorkBuddy" }, account: user, ...extra });
  const trae = { ok: true, source: "magpie@trae", label: "Trae CN · 无问西东", kind: "quota", fetchedAt: now, display: { zh: "积分余47%", en: "Credits 47% left" }, detail: { zh: "积分 剩余47%", en: "Credits 47% left" },
    windows: [window("积分", "Credits", 0.47, 2 * hour, 2200)], upstream: { id: "trae-cn", label: "Trae CN" }, account: "无问西东" };
  const unreadable = (user, message) => ({ ok: false, source: `magpie@z-${user}`, label: `ZCode · ${user}`, error: "source-error", message, fetchedAt: now, upstream: { id: "zcode", label: "ZCode" }, account: user });
  const results = [trae, workbuddy("188****7850", 0.136), unreadable("a", "this account has no GLM Coding Plan"), unreadable("b", "<img src=x onerror=alert(1)> has no plan"), workbuddy("DeR", 0.176, { stale: true })];
  let hidden = [];
  const setHidden = ({ source, hidden: flag }) => { hidden = flag ? [...hidden, source] : hidden.filter((id) => id !== source); return { hidden }; };
  const page = await renderDashboard({ tools: { snapshot, quota: () => quotaWith({ results, currentSource: "magpie", currentSourceId: "magpie@DeR", hidden }), setHidden } });
  let list = cards(page);
  // 三张卡：WorkBuddy（两个账号并成一张；含当前账号，排最前）、Trae CN（这个上游只有一个账号，照旧不并）、ZCode（两个账号都读不出，也并）
  assert.deepEqual(list.map(cardName), ["WorkBuddy", "Trae CN · 无问西东", "ZCode"]);
  assert.deepEqual(list.map((card) => card.classList.contains("current")), [true, false, false]);
  // 并起来的卡：当前账号排第一，每个账号标账号名（标题已经是上游名，不重复写）；「当前」「缓存值」标在账号旁，标题行不再重复
  const accountsOf = (card) => card.findAll((node) => node.classList.contains("account"));
  const who = (cell) => cell.findAll((node) => node.classList.contains("who"))[0].textContent;
  assert.deepEqual(accountsOf(list[0]).map(who), ["DeR当前缓存值", "188****7850"]);
  assert.deepEqual(accountsOf(list[0]).map((cell) => gauges(cell).map((gauge) => gauge.textContent)), [["17.6%剩余总积分 · 重置 6d"], ["13.6%剩余总积分 · 重置 6d"]]);
  assert.match(accountsOf(list[0])[0].textContent, /^DeR当前缓存值17\.6%剩余总积分 · 重置 6d其中 积分 剩余0% · 加量积分 剩余18%$/);
  assert.equal(list[0].findAll((node) => node.classList.contains("head"))[0].textContent, "WorkBuddy隐藏");
  // 读不出的账号：并成一张，每个账号一行网关给的原因，原因当文字处理
  assert.deepEqual(accountsOf(list[2]).map((cell) => cell.textContent), ["a查询失败：this account has no GLM Coding Plan", "b查询失败：<img src=x onerror=alert(1)> has no plan"]);
  assert.equal(list[2].findAll((node) => node.tagName === "IMG").length, 0);
  // 点并卡的「隐藏」：卡里每个账号各调一次 setHidden（按卡里的顺序），整张卡收起，底部逐个账号列出
  await hideButton(list[0]).click();
  await flush();
  assert.deepEqual(sent(page.named("setHidden")), [{ name: "setHidden", source: "magpie@DeR", hidden: true }, { name: "setHidden", source: "magpie@188****7850", hidden: true }]);
  assert.deepEqual(cards(page).map(cardName), ["Trae CN · 无问西东", "ZCode"]);
  assert.equal(page.text("hiddenBar"), "已隐藏：WorkBuddy · 188****7850 · 恢复WorkBuddy · DeR · 恢复全部恢复");
  // 只恢复一个账号：这个上游只剩一个账号，卡片回到不并的样子（标题是「上游 · 账号」）
  await page.find("hiddenBar", (node) => node.classList.contains("restore"))[1].click();
  await flush();
  list = cards(page);
  assert.deepEqual(list.map(cardName), ["WorkBuddy · DeR", "Trae CN · 无问西东", "ZCode"]);
  assert.equal(list[0].classList.contains("current"), true);
  assert.match(list[0].textContent, /^WorkBuddy · DeR当前缓存值隐藏17\.6%剩余总积分/);
  // 没有并卡信息的结果照旧一个来源一张卡，不会因为标签相同被并到一起
  const plain = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [trae, { ...trae, source: "magpie@trae2", upstream: undefined, account: undefined }] }) } });
  assert.deepEqual(cards(plain).map(cardName), ["Trae CN · 无问西东", "Trae CN · 无问西东"]);
});

test("a merged card says when each account last served a request; a gateway reason with a Chinese copy is shown in Chinese; the reset note sits under the credits", async () => {
  const account = (user, remaining, extra = {}) => ({ ok: true, source: `magpie@${user}`, label: `WorkBuddy · ${user}`, kind: "quota", fetchedAt: now, display: { zh: `${remaining} 积分`, en: `${remaining} credits` },
    upstream: { id: "workbuddy", label: "WorkBuddy" }, account: user, windows: [{ ...window("总积分", "Total credits", remaining / 3300, null, 3300), remaining, unit: "credits", stock: true }], ...extra });
  const fresh = account("A", 115, { lastServedAt: now - 10 * 60_000 });
  const old = account("B", 200, { lastServedAt: now - 3 * day });
  const none = account("C", 300);
  const zcode = { ok: false, source: "magpie@z1", label: "ZCode · Z", error: "source-error", message: "this account has no GLM Coding Plan", messageZh: "这个账号没有 GLM Coding Plan", fetchedAt: now };
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [fresh, old, none, zcode] }) } });
  const list = cards(page);
  // 同一个上游的多个账号：每个账号名后面写网关最近一次经它回答请求是多久之前；没给时间的什么都不写
  const served = (card) => card.findAll((cell) => cell.classList.contains("account")).map((cell) => { const node = cell.findAll((item) => item.className === "served")[0]; return node ? node.textContent : ""; });
  assert.deepEqual(served(list[0]), ["10 分钟前用过", "3 天前用过", ""]);
  // 读不出的账号：配了中文的原因，中文界面写中文
  assert.match(list[1].textContent, /查询失败：这个账号没有 GLM Coding Plan/);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results: [fresh, old, zcode] }) }, locale: "en-US" });
  assert.deepEqual(served(cards(english)[0]), ["used 10 min ago", "used 3 d ago"]);
  assert.match(cards(english)[1].textContent, /this account has no GLM Coding Plan/);
  // 按周期重置的积分卡片：到点清零多少、保留多少写成一行放在数量下面
  const trae = { ok: true, source: "magpie@trae", label: "Trae CN · T", kind: "quota", fetchedAt: now, display: { zh: "600 积分", en: "600 credits" },
    windows: [{ ...window("积分", "Credits", 1, day + 2 * hour, 600), remaining: 600, unit: "credits", credits: true, stock: false }],
    pools: [{ label: { zh: "重置时", en: "At the reset" }, expiringSoon: false, parts: { zh: ["清零 500 积分", "保留 100 积分"], en: ["500 credits expire", "100 credits carry over"] } }] };
  const traePage = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [trae] }) } });
  assert.deepEqual(cards(traePage)[0].findAll((node) => node.className === "pool").map((row) => row.textContent), ["重置时 清零 500 积分，保留 100 积分"]);
});

test("credit accounts are drawn the way magpie does: blocks with a label, remaining / total · left, a bar and notes; pools side by side, total across; a group summary on multi-account cards", async () => {
  const pool = (zh, en, remaining, total, extra = {}) => ({ label: { zh, en }, remaining, total, used: total - remaining, usedPercent: (1 - remaining / total) * 100, leftPercent: (remaining / total) * 100, resetAt: null, expiresAt: null, expiring: null, expiringSoon: false, today: null, since: null, carries: null, pace: null, parts: { zh: [], en: [] }, ...extra });
  const account = (user, extraRemaining, extraTotal) => ({ ok: true, source: `magpie@${user}`, label: `WorkBuddy · ${user}`, kind: "quota", fetchedAt: now, display: { zh: `${extraRemaining} 积分`, en: `${extraRemaining} credits` }, plan: "Free plan", todayUsed: { credits: 0, unit: "credits" },
    upstream: { id: "workbuddy", label: "WorkBuddy" }, account: user,
    windows: [{ ...window("总积分", "Total credits", extraRemaining / (extraTotal + 500), null, extraTotal + 500), remaining: extraRemaining, unit: "credits", stock: true }],
    pools: [pool("积分", "Credits", 0, 500, { resetAt: now + 15 * hour }), pool("额外积分", "Extra credits", extraRemaining, extraTotal, { expiresAt: now + 24 * day, expiring: 26.79 })],
    summary: pool("总积分", "Total credits", extraRemaining, extraTotal + 500, { today: 0 }) });
  const blocks = (node) => node.findAll((item) => /^cb( |$)/.test(item.className));
  const part = (block, className) => block.findAll((node) => node.className === className)[0];
  const fill = (block) => block.findAll((node) => node.className === "cb-bar")[0].findAll((node) => node.tagName === "I")[0].style.width;
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [account("A", 426.79, 2700), account("B", 571, 2900)] }) } });
  const card = cards(page)[0];
  // 顶部一块「全部 2 个账号」的汇总：每个池子一行合计（标签在左、数字在右、进度条）。总积分那行的颜色按合计的剩余比例
  const group = card.findAll((node) => node.className === "cb-group")[0];
  assert.equal(card.findAll((node) => node.className === "cb-group-head")[0].textContent, "全部 2 个账号");
  assert.deepEqual(blocks(group).map((node) => [node.className, node.textContent, Math.round(parseFloat(fill(node)) * 10) / 10]), [
    ["cb row bad", "积分0 / 1,000 积分 · 剩余 0%", 0], ["cb row low", "额外积分997.79 / 5,600 积分 · 剩余 17.8%", 17.8], ["cb row low", "总积分997.79 / 6,600 积分 · 剩余 15.1%", 15.1],
  ]);
  // 账号名旁写套餐名（Free plan）；没有大字、没有圆环
  const cells = card.findAll((node) => node.classList.contains("account"));
  assert.deepEqual(cells.map((cell) => [cell.findAll((node) => node.classList.contains("who"))[0].textContent, cell.findAll((node) => node.classList.contains("money")).length, gauges(cell).length]), [["AFree plan", 0, 0], ["BFree plan", 0, 0]]);
  // 每个账号三块：积分（剩 0% → 红）、额外积分（15.8% → 橙）、总积分（存量，百分比没有意义 → 不变色）。每块：标签、加粗的剩余 / 总量 · 剩余 X%、进度条、次要行
  const a = blocks(cells[0]);
  assert.deepEqual(a.map((node) => node.className), ["cb bad", "cb low", "cb total"]);
  assert.deepEqual(a.map((node) => [part(node, "cb-label").textContent, part(node, "cb-num").textContent, part(node, "cb-num").findAll((item) => item.tagName === "B")[0].textContent]), [
    ["积分", "0 / 500 积分 · 剩余 0%", "0"], ["额外积分", "426.79 / 2,700 积分 · 剩余 15.8%", "426.79"], ["总积分", "426.79 / 3,200 积分 · 剩余 13.3%", "426.79"],
  ]);
  assert.deepEqual(a.map((node) => Math.round(parseFloat(fill(node)) * 10) / 10), [0, 15.8, 13.3]);
  // 次要行：重置于几点 · 多久后；多少积分 过期于几点 · 多久后；今天用过的才写（0 不写）
  assert.deepEqual(a.map((node) => node.findAll((item) => item.className === "cb-sub").map((item) => item.textContent)).map((list) => list.length), [1, 1, 0]);
  assert.match(a[0].findAll((item) => item.className === "cb-sub")[0].textContent, /^重置于 .+ · (\d+ 小时后|\d+ 分钟后)$/);
  assert.match(a[1].findAll((item) => item.className === "cb-sub")[0].textContent, /^26\.79 积分 过期于 .+ · 24 天后$/);
  const b = blocks(cells[1]);
  assert.deepEqual(b.map((node) => [node.className, part(node, "cb-num").textContent]), [["cb bad", "0 / 500 积分 · 剩余 0%"], ["cb low", "571 / 2,900 积分 · 剩余 19.7%"], ["cb total", "571 / 3,400 积分 · 剩余 16.8%"]]);
  // 按周期重置的积分（Trae）：一块横跨整行；快到期的「500 积分 过期于 …」用警示色；「100 积分 保留」；配速按剩余的说法写符号；今天用过的写今天
  const trae = { ok: true, source: "magpie@trae", label: "Trae CN · 无问西东", kind: "quota", fetchedAt: now, display: { zh: "600 积分", en: "600 credits" }, plan: "Credits", todayUsed: { credits: 4.06, unit: "credits" },
    windows: [{ ...window("积分", "Credits", 1, 15 * hour, 600), remaining: 600, unit: "credits", credits: true, stock: false }], pools: [],
    summary: pool("积分", "Credits", 600, 600, { resetAt: now + 15 * hour, expiresAt: now + 15 * hour, expiring: 500, expiringSoon: true, carries: 100, pace: 0.25, today: 4.06 }) };
  const traePage = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [trae] }) } });
  const single = cards(traePage)[0];
  assert.equal(single.findAll((node) => node.className === "planname")[0].textContent, "Credits");
  const t1 = blocks(single);
  assert.deepEqual(t1.map((node) => node.className), ["cb total"]);
  const notes = t1[0].findAll((node) => /^cb-sub( |$)/.test(node.className));
  // 次要行：重置于…（普通）、500 积分 过期于…（3 天内 → 警示色 tight）、100 积分 保留、配速（用得比日历快 → behind）、今天
  assert.deepEqual(notes.map((node) => node.className), ["cb-sub", "cb-sub tight", "cb-sub", "cb-sub behind", "cb-sub"]);
  assert.match(notes[0].textContent, /^重置于 .+ · (\d+ 小时后|\d+ 分钟后)$/);
  assert.match(notes[1].textContent, /^500 积分 过期于 .+ · (15 小时后|\d+ 分钟后)$/);
  assert.deepEqual(notes.slice(2).map((node) => node.textContent), ["100 积分 保留", "配速 −25%", "今天 4.06"]);
  assert.equal(fill(t1[0]), "100%");
  // 英文
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results: [account("A", 426.79, 2700), account("B", 571, 2900)] }) }, locale: "en-US" });;
  const englishCard = cards(english)[0];
  assert.equal(englishCard.findAll((node) => node.className === "cb-group-head")[0].textContent, "all 2 accounts");
  assert.deepEqual(blocks(englishCard.findAll((node) => node.classList.contains("account"))[0]).map((node) => part(node, "cb-num").textContent), ["0 / 500 credits · left 0%", "426.79 / 2,700 credits · left 15.8%", "426.79 / 3,200 credits · left 13.3%"]);
  assert.match(blocks(englishCard.findAll((node) => node.classList.contains("account"))[0])[0].findAll((node) => node.className === "cb-sub")[0].textContent, /^resets at .+ · in (15 h|\d+ min)$/);
});

test("three or more accounts of one upstream: the current one (or the most recently used) goes full-width on top, the rest collapse to one line each and expand on click", async () => {
  // 2026-12-31 用户问「一个人有 3/4 个账号怎么放」：原来 auto-fit 硬挤成两列，每列 160px，池子上下堆，一个账号 300 多像素高。
  const pool = (zh, en, remaining, total, extra = {}) => ({ label: { zh, en }, remaining, total, used: total - remaining, usedPercent: (1 - remaining / total) * 100, leftPercent: (remaining / total) * 100, resetAt: null, expiresAt: null, expiring: null, expiringSoon: false, today: null, since: null, carries: null, pace: null, parts: { zh: [], en: [] }, ...extra });
  const account = (user, extraRemaining, extraTotal, extra = {}) => ({ ok: true, source: `magpie@${user}`, label: `WorkBuddy · ${user}`, kind: "quota", fetchedAt: now, display: { zh: `${extraRemaining} 积分`, en: `${extraRemaining} credits` }, plan: "Free plan", todayUsed: { credits: 0, unit: "credits" },
    upstream: { id: "workbuddy", label: "WorkBuddy" }, account: user,
    windows: [{ ...window("总积分", "Total credits", extraRemaining / (extraTotal + 500), null, extraTotal + 500), remaining: extraRemaining, unit: "credits", stock: true }],
    pools: [pool("积分", "Credits", 0, 500, { resetAt: now + day }), pool("额外积分", "Extra credits", extraRemaining, extraTotal, { expiresAt: now + 2 * day })],
    summary: pool("总积分", "Total credits", extraRemaining, extraTotal + 500), ...extra });
  const a = account("188****7850", 326.79, 2600, { lastServedAt: now - 20 * 60_000 });
  const b = account("DeR", 471, 2800, { lastServedAt: now - 5 * 60_000 });
  const c = account("Ri", 12.4, 2000, { lastServedAt: now - 3 * day });
  const d = account("acme.wang@outlook.com", 2600, 3000);
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [a, b, c, d], currentSourceId: "magpie@DeR" }) } });
  const blocks = (node) => node.findAll((item) => /^cb( |$)/.test(item.className));
  const card = cards(page)[0];
  const cells = card.findAll((node) => node.classList.contains("account"));
  const cls = (node) => node.className;
  // 3 个以上：第一个全宽置顶，其余是折叠行；顺序 = 当前 → 最近用过 → 没用过
  assert.equal(cls(card.findAll((node) => node.classList.contains("accounts"))[0]), "accounts many");
  assert.deepEqual(cells.map(cls), ["account lead", "account row", "account row", "account row"]);
  // 每格的账号名：置顶格是 .who 的第一个文本节点，折叠行是 .name
  const nameOf = (cell) => cell.findAll((node) => node.className === "name")[0]?.textContent ?? cell.findAll((node) => node.className === "who")[0].children[0];
  assert.deepEqual(cells.map(nameOf), ["DeR", "188****7850", "Ri", "acme.wang@outlook.com"]);
  // 置顶那格带「当前」，池子照常画
  assert.equal(cells[0].findAll((node) => node.className === "tag")[0].textContent, "当前");
  assert.equal(blocks(cells[0]).length, 3);
  // 折叠行：头是按钮（账号名 · 套餐 · 用过 … 右边一句关键数字 ▸），正文默认不显示
  const fold = cells[1].findAll((node) => node.className === "fold")[0];
  assert.equal(fold.tagName, "BUTTON");
  assert.equal(fold.getAttribute("aria-expanded"), "false");
  assert.match(fold.textContent, /^188\*\*\*\*7850Free plan20 分钟前用过.*▸$/);
  // 关键数字写的是不重置、会到期的那一池（额外积分），不是人人都一样的「积分」；数字加粗，到期另起一截
  const key = fold.findAll((node) => node.classList.contains("key"))[0];
  assert.equal(key.className, "key low");
  assert.equal(key.findAll((node) => node.tagName === "B")[0].textContent, "326.79 / 2,600");
  assert.match(key.textContent, /^326\.79 \/ 2,600 积分 · 12\.6% · 2 天后到期$/);
  assert.equal(key.title, "326.79 / 2,600 积分 · 12.6% · 2 天后到期");
  assert.equal(cells[1].findAll((node) => node.className === "detail")[0].hidden, true);
  // 剩 0.6% 的那行是红色；没记过「用过」的什么都不写
  assert.equal(cells[2].findAll((node) => node.classList.contains("key"))[0].className, "key bad");
  assert.equal(cells[3].findAll((node) => node.classList.contains("key"))[0].className, "key");
  assert.equal(cells[3].findAll((node) => node.className === "served").length, 0);
  // 点一行：展开显示全部池子，再点收起
  await fold.click();
  await flush();
  assert.equal(cls(cells[1]), "account row open");
  assert.equal(fold.getAttribute("aria-expanded"), "true");
  assert.equal(cells[1].findAll((node) => node.className === "detail")[0].hidden, false);
  assert.equal(blocks(cells[1].findAll((node) => node.className === "detail")[0]).length, 3);
  await fold.click();
  await flush();
  assert.equal(cls(cells[1]), "account row");
  // 每 2 秒读一次数据不会把展开状态冲掉：重建卡片时沿用之前打开的账号
  await fold.click();
  await flush();
  await page.retick();
  await flush();
  const again = cards(page)[0].findAll((node) => node.classList.contains("account"));
  assert.equal(again[1].classList.contains("open"), true);
  // 1–2 个账号：还是并排，不折
  const two = cards(await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [a, b] }) } }))[0];
  assert.equal(two.findAll((node) => node.classList.contains("accounts"))[0].className, "accounts");
  assert.equal(two.findAll((node) => node.classList.contains("fold")).length, 0);
  // 读不出的账号：没有关键数字，但行还在（原因在展开里）
  const broken = { ...account("X", 1, 100), ok: false, error: "source-error", message: "no plan" };
  const withBroken = cards(await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [a, b, broken] }) } }))[0];
  const lastRow = withBroken.findAll((node) => node.classList.contains("account")).at(-1);
  assert.equal(lastRow.findAll((node) => node.classList.contains("key")).length, 0);
  assert.match(lastRow.textContent, /no plan/);
  // 英文：排序同上（b 置顶，a 是第一个折叠行）；英文的「in 2 d」本身就说完了，不再加「expires」
  const english = cards(await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results: [a, b, c] }) }, locale: "en-US" }))[0];
  const ekey = english.findAll((node) => node.classList.contains("key"))[0];
  assert.equal(ekey.title, "326.79 / 2,600 credits · 12.6% · in 2 d");
});

test("the dashboard shows a switch hint above the cards only when the extension suggests a seat", async () => {
  // 没有建议：提示条不显示
  const none = await renderDashboard({ tools: { snapshot, quota } });
  assert.equal(none.el("switchHint").hidden, true);
  assert.equal(none.text("switchHint"), "");
  // 有建议：额度来源顶部一行，写明换到哪个席位、哪个窗口还剩多少；卡片照常
  const switchTo = { source: "glm-plan@cfe60f39", label: "BigModel Coding Plan 2", window: { zh: "5h", en: "5h" }, percentRemaining: 0.804, resetAt: null };
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ switchTo }) } });
  assert.equal(page.el("switchHint").hidden, false);
  assert.equal(page.text("switchHint"), "建议换到 BigModel Coding Plan 2：它的 5h 窗口还剩 80%。在输入框的模型选择器里切换即可。");
  assert.equal(cards(page).length, 4);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ switchTo }) }, locale: "en-US" });
  assert.equal(english.text("switchHint"), "Consider switching to BigModel Coding Plan 2: its 5h window still has 80% left. Switch in the composer's model picker.");
  // 席位名里的 HTML 不被执行：它是用户在 ZCode 里起的 provider 名字，一律当文字
  const hostile = await renderDashboard({ tools: { snapshot, quota: quotaWith({ switchTo: { ...switchTo, label: "<img src=x onerror=alert(1)>" } }) } });
  assert.equal(page.find("switchHint", (node) => node.tagName === "IMG").length, 0);
  assert.match(hostile.text("switchHint"), /^建议换到 <img src=x onerror=alert\(1\)>：/);
  // 建议里的席位名缺失：不显示
  assert.equal((await renderDashboard({ tools: { snapshot, quota: quotaWith({ switchTo: { window: { zh: "5h" } } }) } })).el("switchHint").hidden, true);
});

test("the dashboard offers an update button next to the title only when a newer version was published", async () => {
  // 没有新版本（字段缺失、为空）：不显示
  for (const none of [undefined, null, {}, { version: "" }]) {
    const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: none, currentVersion: "1.1.0" }) } });
    assert.equal(page.el("updateTag").hidden, true, JSON.stringify(none));
    assert.equal(page.text("updateTag"), "");
  }
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "1.2.0" }, currentVersion: "1.1.0" }) } });
  assert.equal(page.el("updateTag").hidden, false);
  assert.equal(page.text("updateTag"), "更新到 1.2.0");
  assert.equal(page.el("updateTag").className, "chip update");
  assert.equal(page.el("updateTag").title, "点一下就更新：由 ZCode 自带的更新命令下载并安装，装完需要重启 ZCode。 也可以到 设置 → 插件 里点「更新」。 当前版本 1.1.0");
  // 它在静态 HTML 里是个按钮，默认隐藏，免得没查到之前闪一下（假 DOM 不解析 HTML，所以直接核对源码）
  assert.match(html, /<button id="updateTag" class="chip update" type="button" hidden><\/button>/);
  // 版本号里的 HTML 不被执行（它来自远端的清单）
  const hostile = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "<img src=x onerror=alert(1)>" }, currentVersion: "1.1.0" }) } });
  assert.equal(hostile.find("updateTag", (node) => node.tagName === "IMG").length, 0);
  assert.equal(hostile.text("updateTag"), "更新到 <img src=x onerror=alert(1)>");
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ updateTo: { version: "1.2.0" }, currentVersion: "1.1.0" }) }, locale: "en-US" });
  assert.equal(english.text("updateTag"), "Update to 1.2.0");
  // 样式：标签有自己的 display 规则，hidden 属性要单独写一条才生效
  assert.match(html, /\.chip\.update\[hidden\]\s*\{\s*display:\s*none;/);
});

test("clicking the update button calls the extension's update tool once, then shows that a restart is needed", async () => {
  const calls = [];
  let state = { updateTo: { version: "1.2.0" }, currentVersion: "1.1.0" };
  const page = await renderDashboard({ tools: { snapshot, quota: () => quotaWith(state), update: async () => {
    calls.push(1);
    state = { updatedTo: { version: "1.2.0" }, updateTo: null, currentVersion: "1.1.0" };
    return { ok: true, version: "1.2.0", previousVersion: "1.1.0", changed: true, restartNeeded: true };
  } } });
  await page.el("updateTag").click();
  await flush();
  assert.equal(calls.length, 1);
  // 调用的是不带入参的 update（返回值来自另一个上下文，按字段比）
  assert.deepEqual(page.named("update").map((call) => [call.name, Object.keys(call.input).length]), [["update", 0]]);
  // 更新过之后：按钮位置改成「已更新到」，悬停说明要重启；再点不再调用
  assert.equal(page.text("updateTag"), "已更新到 1.2.0");
  assert.equal(page.el("updateTag").title, "重启 ZCode（完全退出再打开）后生效；重启之前运行的还是旧版本。 当前版本 1.1.0");
  assert.equal(page.el("updateTag").disabled, true);
  // 重启的说明不用悬停：标题下面单独一行写出来（2026-12-31 实测：只放在悬停提示里，更新完的人不知道要重启）
  assert.equal(page.el("updateNote").hidden, false);
  assert.equal(page.el("updateNote").className, "restart");
  assert.equal(page.el("updateNote").getAttribute("role"), "status");
  assert.equal(page.text("updateNote"), "已更新到 1.2.0，请完全退出并重启 ZCode 后生效；重启之前运行的还是 1.1.0。");
  // 之后每 2 秒读一次数据，这一行都在；计时器已经停了
  await page.retick();
  await flush();
  assert.equal(page.text("updateNote"), "已更新到 1.2.0，请完全退出并重启 ZCode 后生效；重启之前运行的还是 1.1.0。");
  assert.deepEqual(page.timers(), [2000]);
  await page.el("updateTag").click();
  await flush();
  assert.equal(calls.length, 1);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: () => quotaWith({ updatedTo: { version: "1.2.0" }, currentVersion: "1.1.0" }), update: async () => ({ ok: true }) }, locale: "en-US" });
  assert.equal(english.text("updateTag"), "Updated to 1.2.0");
  assert.equal(english.text("updateNote"), "Updated to 1.2.0. Fully quit and restart ZCode to apply — until then this keeps running: 1.1.0.");
  // 扩展端没给当前版本号：只说要重启
  const bare = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updatedTo: { version: "1.2.0" } }) } });
  assert.equal(bare.text("updateNote"), "已更新到 1.2.0，请完全退出并重启 ZCode 后生效。");
  assert.equal((await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ updatedTo: { version: "1.2.0" } }) }, locale: "en-US" })).text("updateNote"), "Updated to 1.2.0. Fully quit and restart ZCode to apply.");
  // 没有新版本时点它不调用
  const none = await renderDashboard({ tools: { snapshot, quota, update: async () => { calls.push(1); } } });
  await none.el("updateTag").click();
  await flush();
  assert.equal(calls.length, 1);
});

test("while the update runs, the dashboard shows a progress line with elapsed seconds instead of a static label", async () => {
  // 2026-12-31 实测：更新命令跑了 21 秒，面板上只有一个不动的「正在更新…」；ZCode 的更新命令在 --json 模式下不输出进度，
  // 所以能做的是：一根来回滑动的细条 + 已用秒数 + 大致要多久。起点由扩展端给（updateStartedAt），中途打开面板也从真实起点算。
  let release;
  let state = { updateTo: { version: "1.2.0" }, currentVersion: "1.1.0" };
  const page = await renderDashboard({ tools: { snapshot, quota: () => quotaWith(state), update: () => new Promise((resolve) => { release = resolve; }) } });
  assert.equal(page.el("updateNote").hidden, true);
  assert.deepEqual(page.timers(), [2000]);
  const click = page.el("updateTag").click();
  await flush();
  // 点下去立刻变成「正在更新…」，不可再点；扩展端还没返回起点的这几拍，从本页点下去那一刻算
  assert.equal(page.text("updateTag"), "正在更新…");
  assert.equal(page.el("updateTag").disabled, true);
  assert.equal(page.el("updateNote").hidden, false);
  assert.equal(page.el("updateNote").className, "progress");
  assert.equal(page.el("updateNote").getAttribute("role"), "status");
  assert.equal(page.find("updateNote", (node) => node.className === "update-bar").length, 1);
  assert.match(page.text("updateNote"), /^正在下载并安装 1\.2\.0 · 已用 [01] 秒（通常 10–30 秒），请不要关闭 ZCode。$/);
  // 扩展端的数据到了：按它给的起点写秒数；每 2 秒读数据时细条还是同一个元素，滑动动画才不会从头来
  const bar = page.find("updateNote", (node) => node.className === "update-bar")[0];
  state = { ...state, updateBusy: true, updateStartedAt: Date.now() - 12_000 };
  await page.retick();
  await flush();
  assert.equal(page.find("updateNote", (node) => node === bar).length, 1);
  assert.match(page.text("updateNote"), /^正在下载并安装 1\.2\.0 · 已用 1[23] 秒/);
  // 多了一个 1 秒的计时器，只改秒数
  assert.deepEqual(page.timers(), [1000, 2000]);
  await page.second();
  assert.equal(page.find("updateNote", (node) => node === bar).length, 1);
  assert.equal(page.named("update").length, 1);
  // 跑完：细条和计时器收掉，换成重启说明
  state = { updatedTo: { version: "1.2.0" }, updateTo: null, currentVersion: "1.1.0" };
  release({ ok: true, version: "1.2.0", previousVersion: "1.1.0", changed: true, restartNeeded: true });
  await click;
  await flush();
  assert.equal(page.text("updateNote"), "已更新到 1.2.0，请完全退出并重启 ZCode 后生效；重启之前运行的还是 1.1.0。");
  assert.equal(page.find("updateNote", (node) => node.className === "update-bar").length, 0);
  assert.deepEqual(page.timers(), [2000]);
  // 更新中途才打开面板：一打开就按扩展端给的起点显示，计时器也在
  const midway = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "1.2.0" }, updateBusy: true, updateStartedAt: Date.now() - 12_000 }) } });
  assert.equal(midway.text("updateTag"), "正在更新…");
  assert.match(midway.text("updateNote"), /^正在下载并安装 1\.2\.0 · 已用 1[23] 秒（通常 10–30 秒），请不要关闭 ZCode。$/);
  assert.deepEqual(midway.timers(), [1000, 2000]);
  // 数据里不再是在跑（比如 ZCode 重启过）：进度行和计时器都收掉
  let stoppedState = { updateTo: { version: "1.2.0" }, updateBusy: true, updateStartedAt: Date.now() - 12_000 };
  const stopped = await renderDashboard({ tools: { snapshot, quota: () => quotaWith(stoppedState) } });
  assert.match(stopped.text("updateNote"), /^正在下载并安装 1\.2\.0 · 已用 1[23] 秒/);
  stoppedState = { updateTo: { version: "1.2.0" } };
  await stopped.retick();
  await flush();
  assert.equal(stopped.text("updateTag"), "更新到 1.2.0");
  assert.equal(stopped.el("updateTag").disabled, false);
  assert.equal(stopped.el("updateNote").hidden, true);
  assert.deepEqual(stopped.timers(), [2000]);
  // 版本号里的 HTML 不被执行（它来自远端的清单）
  const hostile = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "<img src=x onerror=alert(1)>" }, updateBusy: true, updateStartedAt: Date.now() - 12_000 }) } });
  assert.equal(hostile.find("updateNote", (node) => node.tagName === "IMG").length, 0);
  assert.match(hostile.text("updateNote"), /^正在下载并安装 <img src=x onerror=alert\(1\)> · 已用 1[23] 秒（通常 10–30 秒），请不要关闭 ZCode。$/);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ updateTo: { version: "1.2.0" }, updateBusy: true, updateStartedAt: Date.now() - 5_000 }) }, locale: "en-US" });
  assert.equal(english.text("updateTag"), "Updating…");
  assert.match(english.text("updateNote"), /^Downloading and installing 1\.2\.0 · [56] s elapsed \(usually 10–30 s\), keep ZCode open\.$/);
});

test("a failed update turns the button into a retry, states ZCode's reason on its own line and survives the next reading", async () => {
  const reason = "plugin_archive_fetch_failed: Failed to materialize public GitHub plugin source archive https://github.com/hungry-tacoo/zcode-usage-meter.git: fetch failed";
  let outcome = { ok: false, error: "failed", detail: reason, restartNeeded: false };
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "1.2.0" }, currentVersion: "1.1.0" }), update: async () => outcome } });
  assert.equal(page.el("updateNote").hidden, true);
  await page.el("updateTag").click();
  await flush();
  // 按钮本身保持短（胶囊放不下长文字，会挤成多行的大圆泡）；原因整行放在标题下面
  assert.equal(page.text("updateTag"), "更新失败 · 点此重试");
  assert.equal(page.el("updateTag").className, "chip bad");
  assert.equal(page.el("updateTag").title, "也可以到 设置 → 插件 里点「更新」。");
  assert.equal(page.text("updateNote"), "原因：" + reason);
  assert.equal(page.el("updateNote").hidden, false);
  // 面板每 2 秒读一次数据：失败信息不会被冲掉
  await page.retick();
  await flush();
  assert.equal(page.text("updateTag"), "更新失败 · 点此重试");
  assert.equal(page.text("updateNote"), "原因：" + reason);
  // 原因来自扩展端，一律当文字
  outcome = { ok: false, error: "failed", detail: "<img src=x onerror=alert(1)>" };
  await page.el("updateTag").click();
  await flush();
  assert.equal(page.find("updateNote", (node) => node.tagName === "IMG").length, 0);
  assert.equal(page.text("updateNote"), "原因：<img src=x onerror=alert(1)>");
  // 扩展端没给详细原因（只有错误码）时写错误码；failed 本身没有信息量，不写
  outcome = { ok: false, error: "cli-not-found", restartNeeded: false };
  await page.el("updateTag").click();
  await flush();
  assert.equal(page.text("updateNote"), "原因：cli-not-found");
  outcome = { ok: false, error: "failed", restartNeeded: false };
  await page.el("updateTag").click();
  await flush();
  assert.equal(page.el("updateNote").hidden, true);
  assert.equal(page.text("updateTag"), "更新失败 · 点此重试");
  // 再点一次重试成功：额度工具这时报告已更新，失败信息清掉
  outcome = { ok: true, version: "1.2.0", restartNeeded: true };
  await page.el("updateTag").click();
  await flush();
  // 这里的额度工具桩仍然说有新版本：按钮回到「更新到」，原因行收起
  assert.equal(page.text("updateTag"), "更新到 1.2.0");
  assert.equal(page.el("updateTag").className, "chip update");
  assert.equal(page.el("updateNote").hidden, true);
  // 原因行的样式写在静态 HTML 里：独占一行、hidden 时整体不显示
  assert.match(html, /<div id="updateNote" role="alert" hidden><\/div>/);
  assert.match(html, /#updateNote\[hidden\]\s*\{\s*display:\s*none;/);
});

test("while the update runs the button says so and ignores further clicks", async () => {
  let release;
  let calls = 0;
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "1.2.0" } }), update: () => { calls++; return new Promise((resolve) => { release = resolve; }); } } });
  const click = page.el("updateTag").click();
  await flush();
  assert.equal(page.text("updateTag"), "正在更新…");
  // 扩展端自己报的「正在更新」（面板重新打开时）也是这句
  const busy = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "1.2.0" }, updateBusy: true }) } });
  assert.equal(busy.text("updateTag"), "正在更新…");
  await page.el("updateTag").click();
  await flush();
  assert.equal(calls, 1);
  release({ ok: false, error: "failed", restartNeeded: false });
  await click;
  await flush();
  assert.equal(page.text("updateTag"), "更新失败 · 点此重试");
});

test("an update tool the loaded extension does not know asks for a restart", async () => {
  // 面板页面每次打开都读磁盘上的最新版，扩展模块要重启 ZCode 才重新加载：插件文件已经更新、还没重启时会走到这里
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "1.2.0" } }) } });
  await page.el("updateTag").click();
  await flush();
  assert.equal(page.text("updateTag"), "更新失败 · 点此重试");
  assert.equal(page.text("updateNote"), "原因：插件已更新：请完全退出并重启 ZCode 后再试");
});

test("gauges carry no estimate and no sparkline; trend data sent by an older loaded extension is simply ignored", async () => {
  // 「还能用多久」与走势小柱子已删掉。插件文件更新、ZCode 还没重启时，旧的扩展模块仍会在返回里带 trends：新页面不加任何东西
  const trends = [{ source: "glm-plan@cfe60f39", windows: [
    { key: "本周", history: [0.1, 0.09, 0.08], forecast: { beforeReset: true, etaMs: 35 * 60_000, resetInMs: 2 * 3_600_000 } },
  ] }];
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ trends }) } });
  const week = gauges(cards(page)[2])[1];
  assert.equal(week.findAll((node) => /^eta/.test(node.className) || node.className === "spark mini").length, 0);
  assert.equal(week.textContent, "3%剩余本周 · 重置 2d 3h");
});

test("gauges show the credits left, the binding window is spelled out, and today's usage is listed", async () => {
  const resetIn = 5 * day + 4 * hour;
  const spent = { ok: true, source: "glm-plan@seat", label: "BigModel Coding Plan", kind: "quota", fetchedAt: now, display: { zh: "x", en: "x" }, windows: [
    { ...window("5小时", "5-hour", 1, null, 35000), remaining: 35000, unit: "credits" },
    { ...window("本周", "weekly", 0, resetIn, 155000), remaining: 0, unit: "credits", resetAt: Date.now() + resetIn },
  ] };
  const used = { ok: true, source: "glm-plan@used", label: "With usage", kind: "quota", fetchedAt: now, display: { zh: "x", en: "x" }, todayUsed: { credits: 4.06, unit: "credits" }, windows: [
    { ...window("总积分", "Total credits", 0.14, null, 3100), remaining: 326.79, unit: "credits" },
  ] };
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [spent, used] }) } });
  const [card, usage] = cards(page);
  // 只看百分比不够直观：每个仪表下写「剩余 / 总量 积分」
  assert.deepEqual(gauges(card).map((gauge) => gauge.findAll((node) => node.className === "amount")[0].textContent), ["35,000 / 35,000 积分", "0 / 155,000 积分"]);
  // 某个窗口用完、别的窗口还有：说清楚卡住的是用完的那个，其余的在它重置前用不上（GLM 的本周额度 0% 时 5 小时额度照样显示 100%）
  assert.equal(card.findAll((node) => node.className === "binding")[0].textContent, "「本周」已用完（5d 4h 后重置）：在那之前，「5小时」的额度也用不上。");
  // 只有一个窗口、或者没有用完的窗口：没有这句说明
  assert.equal(usage.findAll((node) => node.className === "binding").length, 0);
  assert.equal(gauges(usage)[0].findAll((node) => node.className === "amount")[0].textContent, "326.79 / 3,100 积分");
  // 网关按天记了用量的来源：今日已用
  assert.equal(usage.findAll((node) => node.className === "today")[0].textContent, "今日已用 4.06 积分");
  assert.equal(card.findAll((node) => node.className === "today").length, 0);
  // 圆环上还显示得出数字（剩 0.4%）时不说「已用完」：这句说明只在圆环显示「0%」时出现，免得文字和数字互相矛盾
  const nearly = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ...spent, windows: [spent.windows[0], { ...spent.windows[1], percentRemaining: 0.004, remaining: 620 }] }] }) } });
  assert.equal(cards(nearly)[0].findAll((node) => node.className === "binding").length, 0);
  // 英文
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results: [spent, { ...used, todayUsed: { credits: 4.06, unit: "credits" } }] }) }, locale: "en-US" });
  const [cardEn, usageEn] = cards(english);
  assert.equal(cardEn.findAll((node) => node.className === "binding")[0].textContent, '"weekly" is used up (resets in 5d 4h) — until then, "5-hour" cannot be used either.');
  assert.equal(usageEn.findAll((node) => node.className === "today")[0].textContent, "Used today 4.06 credits");
});

test("pool rows lead with the credits left and flag the credits expiring soon", async () => {
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ok: true, source: "magpie@a1b2c3d4", label: "WorkBuddy · A", kind: "quota", fetchedAt: now, display: { zh: "x", en: "x" },
    windows: [window("总积分", "Total credits", 0.105, null, 3100)],
    pools: [
      { label: { zh: "基础积分", en: "Base credits" }, expiringSoon: false, parts: { zh: ["0 / 500", "1d 9h 后重置"], en: ["0 / 500", "resets in 1d 9h"] } },
      { label: { zh: "加量积分", en: "Extra credits" }, expiringSoon: true, parts: { zh: ["326.79 / 2,600", "不重置", "最早 26.79 积分 24d 20h 后到期"], en: ["326.79 / 2,600", "no reset", "26.79 credits expire in 24d 20h"] } },
    ], breakdown: { zh: "不该出现的一句话", en: "…" } }] }) } });
  const rows = cards(page)[0].findAll((node) => node.className === "pool");
  // 项与项之间用逗号：窄格里换行后行尾带逗号是自然的中文排版，「·」留在行首或行尾则很别扭
  assert.deepEqual(rows.map((row) => row.textContent), ["基础积分 0 / 500，1d 9h 后重置", "加量积分 326.79 / 2,600，不重置，最早 26.79 积分 24d 20h 后到期"]);
  // 快到期的这一项用警示色；别的项不用
  assert.deepEqual(rows.map((row) => row.findAll((node) => node.classList.contains("tight")).map((node) => node.textContent)), [[], ["最早 26.79 积分 24d 20h 后到期"]]);
  // 有池子行就不再写 breakdown 那句话
  assert.doesNotMatch(cards(page)[0].textContent, /不该出现/);
});

test("credits that never reset are drawn as a big number with the pools under it, not as a percentage ring", async () => {
  // WorkBuddy 的积分是存量：总量是把规则不同的池子加起来的，「10.5%」不是任何一个周期的 10.5%。要的是数量
  const stock = (user, remaining, used) => ({ ok: true, source: `magpie@${user}`, label: `WorkBuddy · ${user}`, kind: "quota", fetchedAt: now, display: { zh: `${remaining} 积分`, en: `${remaining} credits` },
    upstream: { id: "workbuddy", label: "WorkBuddy" }, account: user, todayUsed: used == null ? null : { credits: used, unit: "credits" },
    windows: [{ ...window("总积分", "Total credits", remaining / 3300, null, 3300), remaining, unit: "credits", stock: true }],
    pools: [
      { label: { zh: "基础积分", en: "Base credits" }, expiringSoon: false, parts: { zh: ["0 / 500", "1d 9h 后重置"], en: ["0 / 500", "resets in 1d 9h"] } },
      { label: { zh: "加量积分", en: "Extra credits" }, expiringSoon: false, parts: { zh: [`${remaining} / 2,800`, "不重置"], en: [`${remaining} / 2,800`, "no reset"] } },
    ] });
  const trae = { ok: true, source: "magpie@trae", label: "Trae CN · 无问西东", kind: "quota", fetchedAt: now, display: { zh: "积分余47%", en: "Credits 47% left" }, windows: [window("积分", "Credits", 0.47, 2 * hour, 2200)], upstream: { id: "trae-cn", label: "Trae CN" }, account: "无问西东" };
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [stock("188****7850", 326.79, 4.06), stock("DeR", 471, 0), trae] }) } });
  const list = cards(page);
  const cells = list[0].findAll((node) => node.classList.contains("account"));
  // 没有百分比圆环；大字是剩余积分数，说明一行写单位和今日已用（今天没用过就是 0，也写）
  assert.deepEqual(cells.map((cell) => gauges(cell).length), [0, 0]);
  assert.deepEqual(cells.map((cell) => cell.findAll((node) => node.classList.contains("stock"))[0].textContent), ["326.79积分 · 今日已用 4.06", "471积分 · 今日已用 0"]);
  // 悬停大字看总数；池子行照旧
  assert.equal(cells[0].findAll((node) => node.tagName === "B" && node.className === "")[0].title, "共 326.79 / 3,300 积分");
  assert.deepEqual(cells[0].findAll((node) => node.className === "pool").map((row) => row.textContent), ["基础积分 0 / 500，1d 9h 后重置", "加量积分 326.79 / 2,800，不重置"]);
  // 没标成积分账号的窗口（网关算不出数量、或旧版扩展没给 credits）：照旧是圆环加百分比
  assert.deepEqual([gauges(list[1]).length, list[1].findAll((node) => node.classList.contains("stock")).length], [1, 0]);
  // 英文
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results: [stock("188****7850", 326.79, 4.06)] }) }, locale: "en-US" });
  assert.equal(cards(english)[0].findAll((node) => node.classList.contains("stock"))[0].textContent, "326.79credits · Used today 4.06");
  // 网关没给数量：说不出数量，退回圆环
  const bare = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ...stock("A", 115, null), windows: [{ ...window("总积分", "Total credits", 0.035, null, 3300), stock: true }] }] }) } });
  assert.equal(gauges(cards(bare)[0]).length, 1);
  // 数字太长（上万、带小数）时缩小字号，账号格子只有一百多像素宽
  const sized = async (value) => cards(await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [stock("A", value, null)] }) } }))[0].findAll((node) => node.tagName === "B")[0].className;
  assert.deepEqual([await sized(471), await sized(123456.789), await sized(12345678.9)], ["", "long", "xlong"]);
});

test("a credit account that resets on a cycle (Trae's monthly credits) is a number too, coloured by how much is left, with the reset time in its caption", async () => {
  // Trae：单一池子、每月重置（credits: true、stock: false）。与 WorkBuddy 一样以数量为主；百分比仍有意义，颜色与圆环同一套阈值
  const trae = (id, remaining, total, resetIn) => ({ ok: true, source: `magpie@${id}`, label: `Trae CN · ${id}`, kind: "quota", fetchedAt: now, display: { zh: `${remaining} 积分`, en: `${remaining} credits` }, todayUsed: { credits: 0, unit: "credits" },
    windows: [{ ...window("积分", "Credits", remaining / total, resetIn, total), remaining, unit: "credits", credits: true, stock: false }] });
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [trae("full", 600, 600, day + 2 * hour), trae("low", 96, 600, day + 2 * hour), trae("empty", 12, 600, day + 2 * hour), trae("nodate", 3, 600, null)] }) } });
  const list = cards(page);
  const money = (card) => card.findAll((node) => node.classList.contains("stock"))[0];
  assert.deepEqual(list.map((card) => gauges(card).length), [0, 0, 0, 0]);
  // 说明里写单位、多久后重置、今日已用；没有重置时间就不写那一项
  assert.deepEqual(list.map((card) => money(card).textContent), ["600积分 · 重置 1d 2h · 今日已用 0", "96积分 · 重置 1d 2h · 今日已用 0", "12积分 · 重置 1d 2h · 今日已用 0", "3积分 · 今日已用 0"]);
  // 平时绿色（periodic）；剩到 20% 以下 low、5% 以下 empty
  assert.deepEqual(list.map((card) => money(card).className), ["money stock periodic", "money stock periodic low", "money stock periodic empty", "money stock periodic empty"]);
  assert.deepEqual(list.map((card) => card.findAll((node) => node.tagName === "B")[0].title), ["共 600 / 600 积分", "共 96 / 600 积分", "共 12 / 600 积分", "共 3 / 600 积分"]);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results: [trae("full", 600, 600, day + 2 * hour)] }) }, locale: "en-US" });
  assert.equal(money(cards(english)[0]).textContent, "600credits · resets in 1d 2h · Used today 0");
});

test("cards of accounts the gateway reads for the plugin say how old the reading is once it is over ten minutes", async () => {
  // 经 magpie 的数字是网关替上游读的，网关什么时候重新读由它自己安排：超过 10 分钟就写明，不然「今日已用 4.06」可能是很久以前的数
  const viaGateway = (source, minutes) => ({ ok: true, source, label: "WorkBuddy · A", kind: "quota", fetchedAt: now, readAt: Date.now() - minutes * 60_000, display: { zh: "x", en: "x" },
    windows: [{ ...window("总积分", "Total credits", 0.5, null, 3100), remaining: 1550, unit: "credits", stock: true }] });
  const own = { ok: true, source: "glm-plan@seat", label: "BigModel Coding Plan", kind: "quota", fetchedAt: now, display: { zh: "x", en: "x" }, windows: [window("5小时", "5-hour", 0.5, null, 35000)] };
  const results = [viaGateway("magpie@a", 9), viaGateway("magpie@b", 55), viaGateway("magpie@c", 130), own];
  const texts = (page) => cards(page).map((card) => card.findAll((node) => node.className === "freshness").map((node) => node.textContent).join("|"));
  // 9 分钟：不写；55 分钟；2 小时（四舍五入到小时）；插件自己查的来源没有这个字段：不写
  assert.deepEqual(texts(await renderDashboard({ tools: { snapshot, quota: quotaWith({ results }) } })), ["", "magpie 55 分钟前读取", "magpie 2 小时前读取", ""]);
  assert.deepEqual(texts(await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results }) }, locale: "en-US" })), ["", "read by magpie 55 min ago", "read by magpie 2 h ago", ""]);
  // 同一上游的账号并成一张卡片时：一次读取的时间只在卡片底部写一次，不在每个账号格子里重复
  const merged = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [
    { ...viaGateway("magpie@x", 55), upstream: { id: "workbuddy", label: "WorkBuddy" }, account: "188****7850" },
    { ...viaGateway("magpie@y", 55), upstream: { id: "workbuddy", label: "WorkBuddy" }, account: "DeR" },
  ] }) } });
  assert.deepEqual([cards(merged)[0].findAll((node) => node.className === "freshness").length, texts(merged)], [1, ["magpie 55 分钟前读取"]]);
});

test("the reload-keys button re-reads the keys configured in ZCode and reports the outcome; an automatic reload is announced", async () => {
  let outcome = { reloaded: true, changed: true, sources: 5 };
  const page = await renderDashboard({ tools: { snapshot, quota, reloadKeys: () => outcome } });
  // 按钮在标题栏里，文字走 data-i18n（假 DOM 不解析静态 HTML，所以查标记）；Token 面板（伴生插件）里不显示
  assert.match(html, /<button id="reloadKeys" class="chip" type="button" data-full data-i18n="reloadKeys" title="[^"]+">重新读取 Key<\/button>/);
  assert.equal(page.text("status"), "实时");
  await page.el("reloadKeys").click();
  await flush();
  assert.equal(page.named("reloadKeys").length, 1);
  assert.equal(page.text("status"), "已重新读取：已换成新的 Key · 5 个来源");
  // 结果在状态条上停留几秒：紧接着的刷新不会把它冲回「实时」
  await page.retick();
  await flush();
  assert.equal(page.text("status"), "已重新读取：已换成新的 Key · 5 个来源");
  outcome = { reloaded: true, changed: false, sources: 5 };
  await page.el("reloadKeys").click();
  await flush();
  assert.equal(page.text("status"), "已重新读取：Key 没有变化 · 5 个来源");
  // 工具不存在（面板页面已是新版、扩展模块还是旧的）：照惯例提示重启
  const stale = await renderDashboard({ tools: { snapshot, quota } });
  await stale.el("reloadKeys").click();
  await flush();
  assert.equal(stale.text("status"), "插件已更新：请完全退出并重启 ZCode 后再试");
  // 扩展端自己发现 ZCode 里的 Key 变了并重新读取：状态条上说一声
  const auto = await renderDashboard({ tools: { snapshot, quota: () => quotaWith({ keysChangedAt: Date.now() }) } });
  assert.equal(auto.text("status"), "检测到 ZCode 里的 Key 有变化，已自动重新读取");
  // 很久以前的自动重新读取不翻旧账
  const old = await renderDashboard({ tools: { snapshot, quota: () => quotaWith({ keysChangedAt: Date.now() - 60 * 60_000 }) } });
  assert.equal(old.text("status"), "实时");
});

test("the panel lists configured providers without a card, with the reason and, for AccessKey sources, the steps", async () => {
  const unlisted = [
    { providerId: "magpie", name: "magpie", current: true, reason: "local-gateway", host: "127.0.0.1" },
    { providerId: "qwen-alibaba-model-studio-cn", name: "阿里云百炼（中国）", current: false, reason: "needs-access-key", source: "aliyun" },
    { providerId: "locked", name: "<img src=x onerror=alert(1)>", current: false, reason: "encrypted-key", source: "glm-plan" },
    { providerId: "bare", name: null, current: false, reason: "no-key", source: "deepseek" },
    { providerId: "kimi", name: "Kimi", current: false, reason: "no-source", host: "api.moonshot.cn" },
    { providerId: "odd", name: "Odd", current: false, reason: "something-new" },
  ];
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ unlisted }) } });
  const box = page.el("unlisted");
  assert.equal(box.hidden, false);
  const text = page.text("unlisted");
  // 标题、说明，然后逐个：名字、id、（当前会话在用）、原因；本地网关带上地址
  assert.ok(text.startsWith("没显示出来的 providerZCode 里配置过、上面却没有卡片的 provider，以及原因：magpie当前会话在用本地网关：没有查它上游额度的办法（如果它是 magpie，把这个 provider 的 id 或模板名设成 magpie 就能显示）（127.0.0.1）"), text);
  assert.match(text, /阿里云百炼（中国）qwen-alibaba-model-studio-cn要查这个来源的余额，需要另填一对 AccessKey怎么做/);
  // 只有需要 AccessKey 的那一种带做法（三步）；最后一步写明不要用主账号的 AccessKey
  const lists = box.findAll((node) => node.tagName === "OL");
  assert.equal(lists.length, 1);
  assert.deepEqual(lists[0].findAll((node) => node.tagName === "LI").map((node) => node.textContent), [
    "阿里云控制台 → RAM 访问控制 → 用户 → 创建用户，访问方式只勾「OpenAPI 调用访问」，记下 AccessKey ID 和 Secret（Secret 只显示这一次）",
    "回到用户列表 → 这个用户 → 添加权限 → 系统策略 AliyunBSSReadOnlyAccess（只读访问费用中心）",
    "在下方「手动配置」里填入 AccessKey ID 和 Secret 后保存。不要用主账号的 AccessKey",
  ]);
  assert.match(text, /这个 provider 的 Key 是加密保存的，插件读不到：在下方「手动配置」里填一次即可/);
  assert.match(text, /bare这个 provider 没有配置 Key/);
  assert.match(text, /Kimikimi这个 provider 没有对应的额度接口（暂不支持）（api\.moonshot\.cn）/);
  // 扩展端给了认不出的原因：按「没有对应的额度接口」处理
  assert.match(text, /Oddodd这个 provider 没有对应的额度接口（暂不支持）/);
  // 名字是用户起的 provider 名字，一律当文字
  assert.equal(box.findAll((node) => node.tagName === "IMG").length, 0);
  assert.match(text, /<img src=x onerror=alert\(1\)>/);
  // 没有这样的 provider：整段不显示；一张卡片都没有时也照样说明原因
  assert.equal((await renderDashboard({ tools: { snapshot, quota } })).el("unlisted").hidden, true);
  assert.equal((await renderDashboard({ tools: { snapshot, quota } })).text("unlisted"), "");
  const onlyUnlisted = await renderDashboard({ tools: { snapshot, quota: { results: [], currentSource: null, providerKnown: false, unlisted: unlisted.slice(0, 1) } } });
  assert.match(onlyUnlisted.text("unlisted"), /magpie当前会话在用本地网关/);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ unlisted: unlisted.slice(1, 2) }) }, locale: "en-US" });
  assert.match(english.text("unlisted"), /Providers that are not shownProviders configured in ZCode that have no card above, and why — 阿里云百炼（中国）qwen-alibaba-model-studio-cnshowing this source needs a separate AccessKey pairHow to do it/);
});

test("balance cards show today's spend by model when the source reports it", async () => {
  const bailian = { ok: true, source: "aliyun", label: "阿里云百炼", kind: "balance", fetchedAt: now, display: { zh: "代金券 ¥294.34", en: "Voucher ¥294.34" },
    detail: { zh: "代金券 ¥294.34（现金 ¥0.00 · 信控 ¥0.00 · 2027-12-19 到期 · 今日 ¥5.49 · 本月 ¥5.66）", en: "Voucher ¥294.34 (cash ¥0.00 · credit ¥0.00 · expires 2027-12-19 · today ¥5.49 · this month ¥5.66)" },
    balance: { currency: "CNY", total: 0, cash: 0, credit: 0, voucher: 294.34, spend: { today: 5.49, month: 5.66, truncated: false, models: [
      { model: "qwen3.8-max", amount: 3.9 }, { model: "deepseek-v4.1-flash-1214", amount: 0.17 }, { model: null, amount: 1 }, { model: "<img src=x onerror=alert(1)>", amount: 0.4 }, { model: "tiny", amount: 0.02 },
    ] } } };
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [bailian] }) } });
  const card = cards(page)[0];
  // 金额行照旧来自 detail；下面多一行按模型的今日消费：最多的三个，其余合并计数；拆不出模型名的写「其它」
  assert.match(card.textContent, /^阿里云百炼隐藏代金券 ¥294\.34现金 ¥0\.00 · 信控 ¥0\.00 · 2027-12-19 到期 · 今日 ¥5\.49 · 本月 ¥5\.66今日按模型：qwen3\.8-max ¥3\.90 · deepseek-v4\.1-flash-1214 ¥0\.17 · 其它 ¥1\.00 等 2 个$/);
  assert.equal(card.findAll((node) => node.tagName === "IMG").length, 0);
  // 不超过三个：不写「等 N 个」
  const few = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ...bailian, balance: { ...bailian.balance, spend: { ...bailian.balance.spend, models: bailian.balance.spend.models.slice(0, 2) } } }] }) } });
  assert.match(cards(few)[0].textContent, /今日按模型：qwen3\.8-max ¥3\.90 · deepseek-v4\.1-flash-1214 ¥0\.17$/);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ results: [bailian] }) }, locale: "en-US" });
  assert.match(cards(english)[0].textContent, /Today by model — qwen3\.8-max ¥3\.90 · deepseek-v4\.1-flash-1214 ¥0\.17 · other ¥1\.00 and 2 more$/);
});

test("balance cards turn orange under the low-balance line and red at zero; GLM cards say whether it is peak time", async () => {
  const deepseek = quota.results[0];
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ glmPeak: true, results: [
    { ...deepseek, level: "low" },
    { ...deepseek, source: "deepseek@00000000", label: "DeepSeek 2", display: { zh: "¥0.00", en: "¥0.00" }, level: "empty" },
    { ...deepseek, source: "deepseek@11111111", label: "DeepSeek 3", level: null },
    quota.results[1],
  ] }) } });
  const money = (card) => card.findAll((node) => node.classList.contains("money"))[0];
  // 级别来自扩展端（按用户的提醒线算的）：low 变橙、empty 变红，其余照旧；级别不对（旧版扩展给的别的值）按没有处理
  assert.deepEqual(cards(page).map((card) => money(card)?.className), ["money low", "money empty", "money", undefined]);
  assert.deepEqual(cards(page).slice(0, 3).map((card) => money(card).findAll((node) => node.tagName === "B")[0].title ?? ""),
    ["余额已降到插件设置里的「余额提醒线」及以下", "余额已是 0", ""]);
  // GLM 席位的卡片标题旁标出高峰时段，时段的具体时间写在标题下一行（不悬停也看得到）；其它来源不标
  const glm = cards(page)[3];
  assert.equal(cardName(glm), "BigModel Coding Plan 2");
  // 时段的说法来自扩展端核对官方文档后的规则（peakRule）；扩展端没给时退回内置规则的说法
  assert.deepEqual(glm.findAll((node) => node.classList.contains("tag")).map((node) => [node.className, node.textContent, node.title]),
    [["tag peak", "全价", "GLM Coding Plan 的高峰时段是周一至周五 14:00–18:00（UTC+8）：此时按全价扣积分，其余时段按 5 折。个人版与团队版相同。"]]);
  const hours = (card) => card.findAll((node) => node.className.indexOf("peakline") === 0).map((node) => [node.className, node.textContent]);
  assert.deepEqual(hours(glm), [["peakline peak", "高峰时段 周一至周五 14:00–18:00（UTC+8）：现在按全价扣积分，其余时段按 5 折。"]]);
  assert.deepEqual(cards(page).slice(0, 3).map((card) => hours(card).length), [0, 0, 0]);
  const glmCard = (page) => cards(page).find((card) => cardName(card) === "BigModel Coding Plan 2");
  const off = await renderDashboard({ tools: { snapshot, quota: quotaWith({ glmPeak: false }) } });
  assert.deepEqual(glmCard(off).findAll((node) => node.classList.contains("tag")).map((node) => [node.className, node.textContent]), [["tag offpeak", "5 折"]]);
  assert.deepEqual(hours(glmCard(off)), [["peakline offpeak", "现在是非高峰时段，积分按 5 折扣；高峰时段 周一至周五 14:00–18:00（UTC+8） 按全价。"]]);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ glmPeak: true }) }, locale: "en-US" });
  assert.deepEqual(glmCard(english).findAll((node) => node.classList.contains("tag")).map((node) => node.textContent), ["Full price"]);
  assert.deepEqual(hours(glmCard(english)), [["peakline peak", "Peak hours Mon–Fri 14:00–18:00 (UTC+8): full price now, 50% off the rest of the time."]]);
  // 扩展端没说是不是高峰（旧版扩展）：不标，也没有那一行
  const plain = await renderDashboard({ tools: { snapshot, quota } });
  assert.equal(cards(plain).some((card) => card.findAll((node) => /peak/.test(node.className)).length > 0), false);
});

test("the peak-hour line follows the rule the extension verified against the official docs, and a changed or unreadable rule gets a visible notice", async () => {
  // 扩展端定期核对官方文档里的高峰时段（peak-rule.mjs）：一致时只按规则写时段；变了 / 认不出来时在时段行前面加一句警示
  const glmCard = (page) => cards(page).find((card) => cardName(card) === "BigModel Coding Plan 2");
  const line = (card) => card.findAll((node) => node.className.indexOf("peakline") === 0)[0].textContent;
  const notice = (card) => card.findAll((node) => node.className.indexOf("peakrule") === 0).map((node) => [node.className, node.textContent]);
  const rule = { status: "same", checkedAt: now, rule: "周一至周五 14:00–18:00（UTC+8）", ruleEn: "Mon–Fri 14:00–18:00 (UTC+8)" };
  const render = async (peak, extra, locale = "zh-CN", snap = snapshot) => glmCard(await renderDashboard({ tools: { snapshot: snap, quota: quotaWith({ glmPeak: peak, peakRule: { ...rule, ...extra } }) }, locale }));
  // 核对过、一致：说法和默认一样，没有提醒
  const same = await render(true, {});
  assert.equal(line(same), "高峰时段 周一至周五 14:00–18:00（UTC+8）：现在按全价扣积分，其余时段按 5 折。");
  assert.deepEqual(notice(same), []);
  // 官方改成了 15:00–19:00：时段行按新规则写，前面一句橙色的提醒 + 官方链接
  const changed = await render(false, { status: "changed", rule: "周一至周五 15:00–19:00（UTC+8）" });
  assert.equal(line(changed), "现在是非高峰时段，积分按 5 折扣；高峰时段 周一至周五 15:00–19:00（UTC+8） 按全价。");
  assert.deepEqual(notice(changed), [["peakrule changed", "官方文档里的高峰时段改成了「周一至周五 15:00–19:00（UTC+8）」，已按新规则计算；请更新插件。官方说明"]]);
  assert.equal(changed.findAll((node) => node.tagName === "A")[0].href, "https://docs.bigmodel.cn/cn/coding-plan");
  // 认不出来：红色的提醒，时段行退回内置的说法
  const unparsed = await render(true, { status: "unparsed", ruleEn: "…" });
  assert.equal(notice(unparsed)[0][0], "peakrule unparsed");
  assert.equal(notice(unparsed)[0][1], "官方文档里的高峰时段说法变了，插件认不出来——现在的「全价 / 5 折」可能不准，请看官方页面。官方说明");
  // 拉不到文档：什么提醒都没有（安静），说法照内置
  const error = await render(true, { status: "error" });
  assert.deepEqual(notice(error), []);
  assert.equal(line(error), "高峰时段 周一至周五 14:00–18:00（UTC+8）：现在按全价扣积分，其余时段按 5 折。");
  // 英文：按 ruleEn 写
  const english = await render(true, { status: "changed", ruleEn: "Mon–Fri 15:00–19:00 (UTC+8)" }, "en-US", { ...snapshot, locale: "en" });
  assert.equal(line(english), "Peak hours Mon–Fri 15:00–19:00 (UTC+8): full price now, 50% off the rest of the time.");
  assert.deepEqual(notice(english), [["peakrule changed", "The official docs now say peak hours are Mon–Fri 15:00–19:00 (UTC+8) — the plugin already follows that, please update it.official page"]]);
});

test("the header names the current seat and model when the snapshot has them", async () => {
  const page = await renderDashboard({ tools: { snapshot: { ...snapshot, seat: "BigModel Coding Plan 2", model: "glm-5.4" }, quota } });
  assert.equal(page.text("session"), "BigModel Coding Plan 2 · glm-5.4");
  // 悬停仍能看到完整的会话 id
  assert.equal(page.el("session").title, snapshot.sessionId);
  // 只知道其中一个：只显示它；都不知道：退回会话 id（伴生插件的快照没有这两项）
  assert.equal((await renderDashboard({ tools: { snapshot: { ...snapshot, seat: null, model: "glm-5.4" }, quota } })).text("session"), "glm-5.4");
  assert.equal((await renderDashboard({ tools: { snapshot: { ...snapshot, seat: "Seat", model: null }, quota } })).text("session"), "Seat");
  assert.equal((await renderDashboard({ tools: { snapshot, quota } })).text("session"), snapshot.sessionId.slice(0, 20) + "…");
});

test("an update that shows up between two identical quota readings is still displayed", async () => {
  // 面板每 2 秒读一次；额度数据没变时整块跳过重建。新版本提醒是 15 秒后才查到的，必须独立于额度数据刷新
  let updateTo = null;
  const page = await renderDashboard({ tools: { snapshot, quota: () => quotaWith({ updateTo }) } });
  assert.equal(page.el("updateTag").hidden, true);
  updateTo = { version: "1.2.0" };
  await page.retick();
  await flush();
  assert.equal(page.el("updateTag").hidden, false);
  assert.equal(page.text("updateTag"), "更新到 1.2.0");
  // 额度卡片没有被重建（数据没变）
  const firstCard = cards(page)[0];
  await page.retick();
  await flush();
  assert.equal(cards(page)[0], firstCard);
});

test("hiding every card leaves a notice and the restore bar", async () => {
  const all = quota.results.map((result) => result.source);
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ hidden: all }) } });
  assert.equal(page.text("plans"), "所有额度来源都已隐藏，可在下方恢复。");
  assert.equal(cards(page).length, 0);
  assert.equal(page.find("hiddenBar", (node) => node.classList.contains("restore")).length, 4);
  // 隐藏列表里对不上任何卡片的 id（来源已删）不显示
  const stale = await renderDashboard({ tools: { snapshot, quota: quotaWith({ hidden: ["glm-plan@gone0000", all[0]] }) } });
  assert.equal(stale.text("hiddenBar"), "已隐藏：DeepSeek · 恢复全部恢复");
});

test("a failed hide or restore is reported with the extension's reason and leaves the cards alone", async () => {
  const page = await renderDashboard({ tools: { snapshot, quota, setHidden: () => { throw new Error("Unknown source: glm-plan@00000000"); } } });
  await hideButton(cards(page)[1]).click();
  await flush();
  // 宿主把工具抛出的原因放在 content[0].text 里：原样显示，不再笼统地说「未连接」
  assert.equal(page.text("status"), "出错了：Unknown source: glm-plan@00000000");
  assert.equal(cards(page).length, 4);
  assert.equal(page.el("status").className, "chip bad");
});

test("a tool the loaded extension does not know asks for a restart instead of saying offline", async () => {
  // 面板页面每次打开都读磁盘上的最新版，扩展模块要重启 ZCode 才重新加载：插件更新后没重启时，
  // 新页面调用的工具在旧模块里不存在，宿主回 unknown view tool。
  const page = await renderDashboard({ tools: { snapshot, quota } });
  assert.equal(page.text("status"), "实时");
  await hideButton(cards(page)[1]).click();
  await flush();
  assert.equal(page.text("status"), "插件已更新：请完全退出并重启 ZCode 后再试");
  // 整页都读不到时也是同一句提示
  const none = await renderDashboard({ tools: {} });
  assert.equal(none.text("status"), "插件已更新：请完全退出并重启 ZCode 后再试");
  const english = await renderDashboard({ tools: {}, locale: "en-US" });
  assert.equal(english.text("status"), "The plugin was updated: fully quit and restart ZCode, then try again");
});

test("unchanged data leaves the DOM alone between ticks", async () => {
  // 面板每 2 秒读一次数据。数据和上一次相同时不重建：否则鼠标正要点「隐藏」时按钮被换掉，点击会落空
  let hidden = [];
  const page = await renderDashboard({ tools: { snapshot: () => ({ ...snapshot }), quota: () => quotaWith({ hidden }) } });
  const firstCard = cards(page)[0];
  const firstCell = page.el("turn-trio").children[0];
  const sparkBars = page.el("spark").children.slice();
  await page.retick();
  await flush();
  assert.equal(page.calls.length, 6);
  assert.equal(cards(page)[0], firstCard);
  assert.equal(page.el("turn-trio").children[0], firstCell);
  assert.deepEqual(page.el("spark").children, sparkBars);
  // 数据变了才重建
  hidden = ["deepseek@20eba5e6"];
  await page.retick();
  await flush();
  assert.equal(cards(page).length, 3);
  assert.notEqual(cards(page)[0], firstCard);
  const live = { ...snapshot, live: { ...snapshot.live } };
  const moving = await renderDashboard({ tools: { snapshot: () => live, quota } });
  const before = moving.el("k-rate").textContent;
  live.live = { ...live.live, rate: 71.2 };
  await moving.retick();
  await flush();
  assert.deepEqual([before, moving.text("k-rate")], ["64.2", "71.2"]);
});

test("the theme button tooltip follows the language", async () => {
  const page = await renderDashboard({ tools: { snapshot, quota } });
  assert.equal(page.el("theme").title, "切换明暗主题");
});

test("the settings form saves each field it holds and reports a rejection with its reason", async () => {
  const form = new Element("form");
  const key = Object.assign(new Element("input"), { type: "password", value: "  manual-glm  ", name: "bigmodelApiKey" });
  const root = Object.assign(new Element("input"), { type: "text", value: "", name: "dataRoot" });
  const empty = Object.assign(new Element("input"), { type: "password", value: "", name: "deepseekApiKey" });
  form.appendChild(key); form.appendChild(empty); form.appendChild(root);
  const page = await renderDashboard({ tools: { snapshot, quota, saveSettings: ({ key: name }) => ({ saved: true, key: name }) }, seed: new Map([["settings", form]]) });
  await form.handlers.submit[0]({ preventDefault() {}, target: form });
  await flush();
  // 填了值的字段去掉首尾空白后保存，密码框保存后清空；没填的密码框跳过；数据目录留空也提交（恢复自动探测）
  assert.deepEqual(sent(page.named("saveSettings")), [
    { name: "saveSettings", key: "bigmodelApiKey", value: "manual-glm" }, { name: "saveSettings", key: "dataRoot", value: "" },
  ]);
  assert.equal(key.value, "");
  assert.equal(page.text("saveState"), "已保存");
  // 扩展端拒绝（不在清单里的设置键）：写明原因
  const form2 = new Element("form");
  form2.appendChild(Object.assign(new Element("input"), { type: "password", value: "x", name: "nope" }));
  const rejected = await renderDashboard({ tools: { snapshot, quota, saveSettings: () => { throw new Error("Unknown setting: nope"); } }, seed: new Map([["settings", form2]]) });
  await form2.handlers.submit[0]({ preventDefault() {}, target: form2 });
  await flush();
  assert.equal(rejected.text("saveState"), "保存失败 (Unknown setting: nope)");
});

test("dashboard in tokens mode shows token KPIs only and never asks for quota", async () => {
  const page = await renderDashboard({ tools: { snapshot: { ...snapshot, mode: "tokens" } } });
  assert.equal(page.document.body.className, "tokens-only");
  assert.equal(page.document.title, "Token 用量");
  // 页面里的大标题也要跟着换：这是 Token 面板，不是「用量与额度」
  assert.equal(page.text("title"), "Token 用量");
  assert.equal(page.text("status"), "实时");
  assert.equal(page.named("snapshot").length, 2);
  assert.equal(page.named("quota").length, 0, "Token 模式不应查询额度");
  assert.deepEqual(["k-input", "k-output", "k-cache", "k-hit"].map(page.text), ["22.3M", "245.9k", "21.3M", "95.6%"]);
  assert.equal(page.text("turn-toks"), "输入1.8Mtok输出198.6ktok缓存命中1.8Mtok");
  assert.equal(page.text("turn-hit"), "命中率98.9%");
  // 步数、峰值、耗时这类非 token 的小数据块带 data-full（宿主里靠 CSS 隐藏）；合计留着
  const fullOnly = (id) => page.find(id, (node) => node.getAttribute("data-full") !== null).length;
  const cells = (id) => page.find(id, (node) => node.classList.contains("cell")).length;
  assert.deepEqual([fullOnly("turn-trio"), cells("turn-trio")], [3, 3]);
  assert.deepEqual([fullOnly("totals-trio"), cells("totals-trio")], [1, 2]);
  assert.equal(page.text("totals-toks"), "输入22.3Mtok输出245.9ktok缓存命中21.3Mtok思考0tok子代理—");
});

test("dashboard in tokens mode shows token dashes when there is no turn yet", async () => {
  const page = await renderDashboard({ tools: { snapshot: { ...snapshot, mode: "tokens", snapshot: { ...snapshot.snapshot, turn: null } } } });
  assert.equal(page.text("turn-toks"), "输入—tok输出—tok缓存命中—tok");
  assert.equal(page.text("turn-hit"), "命中率—");
});

test("dashboard lists subagent usage and honours the merged scope in token mode", async () => {
  const subagents = { sessions: 3, requests: 168, inputTokens: 20_000_000, outputTokens: 5_000_000, reasoningTokens: 0, cacheReadTokens: 19_000_000, cacheHitRate: 0.95, totalTokens: 25_000_000 };
  const withSubagents = { ...snapshot, snapshot: { ...snapshot.snapshot, subagents } };
  const full = await renderDashboard({ tools: { snapshot: withSubagents, quota: { results: [] } } });
  assert.equal(full.text("totals-trio"), "步数129步合计（输入+输出）22.5Mtok");
  assert.match(full.text("totals-toks"), /子代理3 个 · 25M tok$/);
  // 旧版库没有子代理数据时显示 —
  const unavailable = await renderDashboard({ tools: { snapshot: { ...snapshot, snapshot: { ...snapshot.snapshot, subagents: null } }, quota: { results: [] } } });
  assert.match(unavailable.text("totals-toks"), /子代理—$/);
  // 数据可用但确实没有子代理时显示「无」
  const none = await renderDashboard({ tools: { snapshot: { ...snapshot, snapshot: { ...snapshot.snapshot, subagents: { sessions: 0, requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheHitRate: null, totalTokens: 0 } } }, quota: { results: [] } } });
  assert.match(none.text("totals-toks"), /子代理无$/);
  // Token 面板开关打开：KPI 与合计都是并入后的数（面板工具已按胶囊的口径合并），合计标签写明
  const merged = { ...withSubagents, mode: "tokens", includeSubagents: true,
    snapshot: { ...withSubagents.snapshot, session: { ...withSubagents.snapshot.session, inputTokens: 42_300_000, outputTokens: 5_245_900, cacheReadTokens: 40_300_000, cacheHitRate: 0.9527, totalTokens: 47_545_900 } } };
  const tokens = await renderDashboard({ tools: { snapshot: merged } });
  assert.equal(tokens.text("totals-trio"), "步数129步合计（输入+输出，含子代理）47.5Mtok");
  assert.match(tokens.text("totals-toks"), /子代理3 个 · 25M tok$/);
  assert.equal(tokens.text("k-input"), "42.3M");
  assert.equal(tokens.text("k-hit"), "95.3%");
  // 开关没开（或不是 Token 面板）时合计标签不带「含子代理」
  assert.doesNotMatch(full.text("totals-trio"), /含子代理/);
  const english = await renderDashboard({ tools: { snapshot: { ...merged, locale: "en" } } });
  assert.equal(english.text("title"), "Token usage");
  assert.equal(english.text("totals-trio"), "Steps129stepsTotal (in + out, incl. subagents)47.5Mtok");
  assert.equal(english.text("totals-toks"), "Input42.3MtokOutput5.2MtokCache hit40.3MtokReasoning0tokSubagents3 · 25M tok");
});

test("the dashboard follows the host locale for the data strip and the quota cards", async () => {
  const page = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota }, locale: "en-US" });
  assert.deepEqual(["k-turns", "k-rate", "k-ttft"].map(page.text), ["3", "64.2", "2.7s"]);
  assert.equal(page.text("turn-trio"), "Steps this turn88stepsactivePeak / Avg86.4 / 66.1tok/sTurn time1h09m");
  assert.equal(page.text("turn-hit"), "Hit rate98.9%");
  assert.equal(page.text("totals-trio"), "Steps129stepsTotal (in + out)22.5Mtok");
  const list = cards(page);
  assert.equal(list[0].textContent, "BigModel Coding PlancurrentHideKey not set: enter it under Manual settings below and save");
  assert.equal(list[1].textContent, "DeepSeekHide¥0.61topped up ¥0.61 · granted ¥0.00");
  assert.equal(list[3].textContent, "OpenCode GocachedHide15%leftrolling · resets in 5h26%leftweekly · resets in 7d");
  assert.equal(page.el("theme").title, "Switch light or dark theme");
});

// 假 DOM 不解析 CSS：这里直接核对规则。
// Token 模式把 .kpis 显示出来的那条规则优先级更高，必须也写 grid，否则四个 KPI 会竖着堆成一列。
test("the tokens-only dashboard keeps the token KPIs in a grid", () => {
  assert.match(html, /\.kpis\s*\{\s*display:\s*flex;/);
  assert.match(html, /body\.tokens-only \[data-tokens\]\s*\{\s*display:\s*grid;/);
  // 带 data-full 的内容只在完整模式显示；隐藏栏写了 display，hidden 属性要单独指定才生效
  assert.match(html, /body\.tokens-only \[data-full\]\s*\{\s*display:\s*none;/);
  assert.match(html, /#quotaTop \.hiddenbar\[hidden\]\s*\{\s*display:\s*none;/);
});

// 页面用到的每个文案键在两种语言里都要有（否则界面上出现字面的 undefined），也不留没人用的死文案。
test("every label the page uses exists in both languages, with no dead copy", () => {
  const start = app.indexOf("var copy = {");
  const copy = app.slice(start, app.indexOf("};", start));
  const zh = copy.slice(0, copy.indexOf("en: {"));
  const en = copy.slice(copy.indexOf("en: {"));
  const keys = (block) => [...block.matchAll(/\b(\w+): "/g)].map((match) => match[1]);
  const used = [...new Set([
    ...[...app.matchAll(/\bt\.(\w+)/g)].map((match) => match[1]),
    ...[...html.matchAll(/data-i18n(?:-placeholder)?="(\w+)"/g)].map((match) => match[1]),
  ])];
  assert.ok(used.length > 20);
  assert.deepEqual(keys(zh).filter((key) => !used.includes(key)), []);
  assert.deepEqual(keys(en).filter((key) => !used.includes(key)), []);
  for (const key of used) {
    assert.ok(keys(zh).includes(key), `zh is missing "${key}"`);
    assert.ok(keys(en).includes(key), `en is missing "${key}"`);
  }
});

// 手动配置表单里的标签不能写死中文：每条标签的文字都放在 data-i18n 的 span 里，占位提示走 data-i18n-placeholder。
test("the settings form takes every label and placeholder from the copy table", () => {
  const form = /<form id="settings"[\s\S]*?<\/form>/.exec(html)[0];
  const labels = [...form.matchAll(/<label>(.*?)<\/label>/g)].map((match) => match[1]);
  assert.equal(labels.length, 6);
  for (const label of labels) assert.match(label, /^<span data-i18n="\w+">[^<]+<\/span><input /, label);
  assert.match(form, /<input type="text" name="dataRoot" data-i18n-placeholder="dataRootPlaceholder"/);
  // 脚本里不再有写死的中英文分支（单位、「个」「无」这类小词也从文案表取）
  assert.doesNotMatch(app.slice(app.indexOf("var language")), /\? "[^"]*" : "(步|steps| 个|无|none|tok)"\)/);
});
