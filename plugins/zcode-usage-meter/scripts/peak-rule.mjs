// GLM Coding Plan 高峰时段规则的「文档核对」。
// 内置规则（format.mjs 的 isGlmPeak）是 2026-12 从官方文档抄下来的：每周一至周五 14:00–18:00（UTC+8）。
// 官方改规则不会通知任何人，只改文档——这个模块定期拉文档页，把「高峰时段：……」那句解析出来和内置规则比：
//   一致           → { status: "same", rule }
//   不一致         → { status: "changed", rule, builtin }   —— 面板提醒，并且按文档的规则算高峰
//   句子认不出来   → { status: "unparsed", sentence }        —— 面板提醒「规则可能变了，请看官方页面」
//   拉不到 / 超时  → { status: "error", error }              —— 安静，只记日志
// 只发 GET；不重定向到别的域名；页面只保留那一句，不存整页。
import { get as httpsGet } from "node:https";
import { getCACertificates } from "node:tls";

export const PEAK_DOC_URL = "https://docs.bigmodel.cn/cn/coding-plan/team";
// 内置规则（与 isGlmPeak 一致）
export const BUILTIN_RULE = Object.freeze({ days: [1, 2, 3, 4, 5], from: 14 * 60, to: 18 * 60, tz: 8 });
const DAY_NAMES = { 日: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

const decode = (text) => text.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
const stripTags = (html) => decode(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
const clock = (text) => { const m = /^(\d{1,2}):(\d{2})$/.exec(text); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const sameRule = (a, b) => a && b && a.tz === b.tz && a.from === b.from && a.to === b.to && a.days.length === b.days.length && a.days.every((day, index) => day === b.days[index]);

// 「每周一至周五」「周一到周五」「周一、周三」「工作日」「每天」→ 星期几的数字（0 = 周日）。
// 单个字前面必须有「周 / 星期 / 礼拜」，否则「节假日」里的「日」会被当成周日
export function parseDays(text) {
  if (/每天|每日|全天/.test(text)) return [0, 1, 2, 3, 4, 5, 6];
  if (text.includes("工作日")) return [1, 2, 3, 4, 5];
  const named = [...text.matchAll(/(?:周|星期|礼拜)([日一二三四五六])/g)].map((match) => DAY_NAMES[match[1]]);
  const chars = [...text].map((char) => DAY_NAMES[char]).filter((value) => value !== undefined);
  // 「一至五」这种省掉「周」的写法：只在句子里别处出现过「周」时才认
  const values = named.length ? named : /周|星期|礼拜/.test(text) ? chars : [];
  if (!values.length) return null;
  if (/[至到~～\-–—]/.test(text) && values.length === 2) {
    const [from, to] = values; const days = [];
    for (let day = from; day <= to; day++) days.push(day);
    return days;
  }
  return [...new Set(values)].sort();
}

// 「14:00～18:00」「14:00-18:00」「14:00~18:00」「14:00 到 18:00」→ 分钟数
const TIME = String.raw`(\d{1,2}:\d{2})`;
const parseSpan = (text) => {
  const m = new RegExp(String.raw`${TIME}\s*(?:～|~|至|到|-|–|—|－)\s*${TIME}`).exec(text);
  return m ? { from: clock(m[1]), to: clock(m[2]) } : null;
};

// 时区：「UTC+8」「UTC+08:00」「北京时间」→ 小时偏移；写别的时区也认（UTC-5 → -5），不认返回 null
export function parseTz(text) {
  const utc = /UTC\s*([+-])\s*(\d{1,2})(?::(\d{2}))?/i.exec(text);
  if (utc) return Number(utc[1] + utc[2]) + (utc[3] ? Number(utc[3]) / 60 * Math.sign(Number(utc[1] + utc[2])) : 0);
  if (/北京时间|中国标准时间|Asia\/Shanghai/.test(text)) return 8;
  return null;
}

// 从页面里找出说规则的那句：「高峰时段：……」「高峰时段是……」「高峰时段为……」——
// 不要「高峰时段内，模型调用按…」那种讲抵扣比例的句子。去掉标签、解实体；找不到返回 null
export function findSentence(html) {
  const text = stripTags(html);
  const m = /高峰时段\s*(?:[：:是为]|指)\s*([^。！？\n]{4,80})[。！？]/.exec(text);
  return m ? m[0].trim() : null;
}

// 那句话 → 规则。认不出（没有时间段、没有星期、没有时区）返回 null
export function parseRule(sentence) {
  if (!sentence) return null;
  const span = parseSpan(sentence);
  const days = parseDays(sentence);
  const tz = parseTz(sentence);
  if (!span || span.from == null || span.to == null || !days || tz == null) return null;
  return { days, from: span.from, to: span.to, tz };
}

// 规则 → 给人看的一句话（面板用；按文档原样写）
export function describeRule(rule, lang = "zh") {
  if (!rule) return "";
  const name = (day) => (lang === "zh" ? "日一二三四五六"[day] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day]);
  const fmt = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  const range = (days) => {
    if (days.length === 7) return lang === "zh" ? "每天" : "every day";
    if (days.length >= 2 && days.every((day, index) => index === 0 || day === days[index - 1] + 1)) return lang === "zh" ? `周${name(days[0])}至周${name(days.at(-1))}` : `${name(days[0])}–${name(days.at(-1))}`;
    return days.map((day) => (lang === "zh" ? `周${name(day)}` : name(day))).join(lang === "zh" ? "、" : ", ");
  };
  const tz = `UTC${rule.tz >= 0 ? "+" : ""}${rule.tz}`;
  return lang === "zh" ? `${range(rule.days)} ${fmt(rule.from)}–${fmt(rule.to)}（${tz}）` : `${range(rule.days)} ${fmt(rule.from)}–${fmt(rule.to)} (${tz})`;
}

// 高峰判定：按规则算（规则里的时间是 tz 时区的墙上时间）
export function isPeakAt(rule, now = Date.now()) {
  const local = new Date(now + rule.tz * 3600_000);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  return rule.days.includes(local.getUTCDay()) && minutes >= rule.from && minutes < rule.to;
}

function get(url, { redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpsGet(url, { ca: getCACertificates("system"), timeout: 20_000, headers: { "User-Agent": "Mozilla/5.0 (zcode-usage-meter peak-rule check)", Accept: "text/html" } }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location && redirects > 0) {
        response.resume();
        const next = new URL(response.headers.location, url);
        // 只跟同一个域名的跳转
        if (next.hostname !== new URL(url).hostname) { reject(new Error("redirect-off-site")); return; }
        resolve(get(next.href, { redirects: redirects - 1 }));
        return;
      }
      const chunks = [];
      response.on("data", (chunk) => { if (chunks.reduce((sum, part) => sum + part.length, 0) < 2_000_000) chunks.push(chunk); else response.destroy(); });
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(Object.assign(new Error("timeout"), { name: "TimeoutError" })));
    request.on("error", reject);
  });
}

export async function fetchPeakPage(url) { return get(url); }

// 查一次。fetchPage 可注入（测试用）；默认用 node:https 带系统根证书——文档站也可能被本机代理重签证书，
// 扩展宿主里 fetch 过不了，和检查更新是同一个问题。
export async function checkPeakRule({ url = PEAK_DOC_URL, fetchPage = fetchPeakPage, builtin = BUILTIN_RULE, now = Date.now } = {}) {
  let page;
  try {
    page = await fetchPage(url);
  } catch (error) {
    return { status: "error", error: error?.code ?? error?.name ?? "network", checkedAt: now() };
  }
  if (!page || page.status !== 200) return { status: "error", error: `http-${page?.status ?? 0}`, checkedAt: now() };
  const sentence = findSentence(page.body);
  const rule = parseRule(sentence);
  if (!rule) return { status: "unparsed", sentence: sentence ? sentence.slice(0, 120) : null, checkedAt: now() };
  if (sameRule(rule, builtin)) return { status: "same", rule, sentence, checkedAt: now() };
  return { status: "changed", rule, builtin, sentence, checkedAt: now() };
}
