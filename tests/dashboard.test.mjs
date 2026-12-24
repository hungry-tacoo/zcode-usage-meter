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
  get classList() {
    const classes = this.classes;
    return { add: (...names) => names.forEach((name) => classes.add(name)), contains: (name) => classes.has(name) };
  }
  get textContent() { return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join(""); }
  set textContent(value) { this.children = [String(value)]; }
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
    const walk = (node) => { for (const child of node.children) { if (typeof child === "string") continue; if (predicate(child)) found.push(child); walk(child); } };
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
  let scheduled;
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
  runInNewContext(app, {
    document,
    window: { zcode: api },
    setInterval: (tick) => { scheduled = tick; return 0; },
    localStorage: { getItem: () => null, setItem() {} },
  });
  const retick = () => scheduled();
  await retick();
  // 页面启动时会自己跑一次 tick，这里等它也跑完，工具调用清单才完整
  await flush();
  return {
    text: (id) => byId.get(id)?.textContent ?? "", el: (id) => byId.get(id), calls, document, retick,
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
  const broken = await renderDashboard({ tools: { snapshot, quota: quotaWith({ results: [{ ok: false, source: "x", label: "Relay", error: "http-502", fetchedAt: now }] }) } });
  assert.equal(cardTexts(broken)[0], "Relay隐藏查询失败 (http-502)");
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

test("the dashboard shows an update tag next to the title only when a newer version was published", async () => {
  // 没有新版本（字段缺失、为空）：标签不显示
  for (const none of [undefined, null, {}, { version: "" }]) {
    const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: none, currentVersion: "1.1.0" }) } });
    assert.equal(page.el("updateTag").hidden, true, JSON.stringify(none));
    assert.equal(page.text("updateTag"), "");
  }
  const page = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "1.2.0" }, currentVersion: "1.1.0" }) } });
  assert.equal(page.el("updateTag").hidden, false);
  assert.equal(page.text("updateTag"), "有新版本 1.2.0");
  assert.equal(page.el("updateTag").title, "插件不会自己安装更新。打开 设置 → 插件，点「更新」后重启 ZCode。 当前版本 1.1.0");
  // 标签的样式类写在静态 HTML 里（假 DOM 不解析 HTML，所以直接核对源码）：默认隐藏，免得没查到之前闪一下
  assert.match(html, /<span id="updateTag" class="chip update" role="status" hidden><\/span>/);
  // 版本号里的 HTML 不被执行（它来自远端的清单）
  const hostile = await renderDashboard({ tools: { snapshot, quota: quotaWith({ updateTo: { version: "<img src=x onerror=alert(1)>" }, currentVersion: "1.1.0" }) } });
  assert.equal(page.find("updateTag", (node) => node.tagName === "IMG").length, 0);
  const english = await renderDashboard({ tools: { snapshot: { ...snapshot, locale: "en" }, quota: quotaWith({ updateTo: { version: "1.2.0" }, currentVersion: "1.1.0" }) }, locale: "en-US" });
  assert.equal(english.text("updateTag"), "Update available 1.2.0");
  // 样式：标签有自己的 display 规则，hidden 属性要单独写一条才生效
  assert.match(html, /\.chip\.update\[hidden\]\s*\{\s*display:\s*none;/);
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
  assert.equal(page.text("updateTag"), "有新版本 1.2.0");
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
  assert.equal(labels.length, 4);
  for (const label of labels) assert.match(label, /^<span data-i18n="\w+">[^<]+<\/span><input /, label);
  assert.match(form, /<input type="text" name="dataRoot" data-i18n-placeholder="dataRootPlaceholder"/);
  // 脚本里不再有写死的中英文分支（单位、「个」「无」这类小词也从文案表取）
  assert.doesNotMatch(app.slice(app.indexOf("var language")), /\? "[^"]*" : "(步|steps| 个|无|none|tok)"\)/);
});
