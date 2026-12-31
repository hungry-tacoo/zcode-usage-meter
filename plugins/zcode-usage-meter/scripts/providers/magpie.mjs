// magpie 网关（github.com/yetone/magpie，本机 127.0.0.1:3425）：它自己已经把各个上游账号（WorkBuddy、Trae、豆包……）的额度读回来了，
// 网关上有现成的接口 GET <网关地址>/v1/magpie/quotas（与命令行 magpie quota --json 是同一个）。插件只问网关要，不碰任何上游的凭证。
// 这是一个「多账号来源」（multi）：一次请求带回全部账号，额度服务把它拆成每个账号一张卡片（见 quota.mjs 的 syncViews）。
// 响应形状（2026-12-25 实测，magpie 0.1.7131）：
//   { object: "list", data: [ { provider, name, kind, plan, user, pin,
//                             windows: [ { name, used, remaining, resetsAt?, display, amount?, limit?, unit, aside?, runsOutAt?, runsOut? } ],
//                             readAt?, lastServedAt?, last?, error?, pluginError? } ] }
//   used / remaining 是百分比；amount / limit 是已用量 / 总量（单位见 unit）；aside 的窗口是主窗口的拆分
//   （如 WorkBuddy 的 Credits、Extra credits 之于 Total credits），面板上画主窗口，拆分各写一行。
//   resetsAt：这个窗口到点会重置。runsOutAt / runsOut：到点会失效（到期）的最早一批积分、它有多少——不重置的额度才有。
//   读卡片接口时每个账号另有 daily / moreDaily（按窗口记的每日用量，2026-12-30 实测）。
//   WorkBuddy 的实测（2026-12-25）：Credits 是套餐基础积分（免费版每月 500），带 resetsAt；Extra credits 是赠送 / 购买 / 平台奖励，
//   没有 resetsAt、带 runsOutAt——它不重置，按包到期（WorkBuddy 客户端自己的文案：基础积分「下次刷新时间」，其余几类「最近到期时间」，
//   购买的积分「购买后 1 个月内有效」）。所以合计「Total credits」并不整体重置，不能把它的 resetsAt 当成合计的重置时间。
//   Trae 的实测（2026-12-30）：只有一个窗口 Credits，unit 是 credits，limit 600，used 是已用百分比，没有 amount（剩余要按百分比折算）；
//   resetsAt 是月底，另有 runsOutAt / runsOut（与 resetsAt 同时到期的 500）、outlasts（到点不清零的 100）、free: true。
//   这种账号和 WorkBuddy 一样要的是「还剩多少积分」：单位是积分、算得出数量的账号（credits）都以数量为主、不画圆环；
//   其中按周期重置的（Trae）百分比仍有意义，彩点和颜色照 GLM 的阈值走。
//   账号读不出来时没有 windows、带一句 error（中文或英文都有）。
import { number, okResult, percentLeft, quotaWindow, tightest } from "./result.mjs";

const DEFAULT_ORIGIN = "http://127.0.0.1:3425";
// 读网关自己的「卡片」接口：额度字段与 /v1/magpie/quotas 相同，另外带每个窗口每天的用量（daily / moreDaily），可以写「今日已用」。
// 旧一点的网关没有这个接口（404）：退回 /v1/magpie/quotas，只是少了今日用量。
const PATH = "/v1/magpie/quotas/cards";
const PATH_PLAIN = "/v1/magpie/quotas";
const STALE_AFTER_MS = 10 * 60_000;
const EXPIRING_SOON_MS = 3 * 86_400_000;

const originOf = (baseUrl) => {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return DEFAULT_ORIGIN;
  }
};

// 与阿里云那份同一做法：带 sourceCode 的错误由 quota.mjs 放行，不被归成笼统的 network。
const reject = (code) => Object.assign(new Error(code), { sourceCode: code });

const time = (text) => {
  const parsed = typeof text === "string" ? Date.parse(text) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
// 「多久之前」：分钟 / 小时 / 天三档
function ago(ms, lang) {
  const zh = lang === "zh";
  const unit = (value, name) => (zh ? `${value} ${name}前` : `${value} ${name} ago`);
  if (ms < 3_600_000) return unit(Math.max(1, Math.round(ms / 60_000)), zh ? "分钟" : "min");
  if (ms < 86_400_000) return unit(Math.round(ms / 3_600_000), zh ? "小时" : "h");
  return unit(Math.round(ms / 86_400_000), zh ? "天" : "d");
}

// 窗口名的写法：magpie 给的是上游自己的叫法，认得的换成中文，认不得的原样用。short 是胶囊上的短名。
// 池子的叫法照 magpie 自己界面的写法（2026-12-31 对照它的用量页）：Credits 是「积分」（WorkBuddy 的套餐基础积分）、
// Extra credits 是「额外积分」、Total credits 是「总积分」。
const NAMES = new Map([
  [/^credits?$/i, { zh: "积分", short: "积分" }],
  [/^extra credits$/i, { zh: "额外积分", short: "额外" }],
  [/^total credits$/i, { zh: "总积分", short: "总积分" }],
  [/^额度$/, { zh: "额度", short: "额度" }],
  [/活动赠送额度/, { zh: "活动赠送额度", short: "赠送" }],
]);
// 形状与 result.mjs 的 quotaWindow 要的一致：{ zh, en, short: { zh, en } }。
function windowLabel(name) {
  const rule = [...NAMES].find(([pattern]) => pattern.test(name))?.[1];
  const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  return { zh: rule?.zh ?? name, en: name, short: { zh: rule?.short ?? clip(name, 6), en: clip(name, 8) } };
}

// 紧凑的时长：42m / 3h 5m / 6d 13h（与面板上重置倒计时的写法一致）。不是正数时为 null。
function span(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  const hours = Math.round(minutes / 60);
  return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
}
// 积分数量：最多两位小数，上千加千分位（330.85 → 330.85，3100 → 3,100，61.769 → 61.77）。
const counted = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const count = (value) => (Number.isFinite(value) ? counted.format(value) : "");

// 已用百分比：有数量时按已用量 / 总量算（网关报的 used 常是取整过的百分比，如 97 而不是 97.1），没有数量才用 reported 的 used。都没有时为 null。
function usedPercentOf(window, used, total) {
  if (used != null && total > 0) return Math.min(100, Math.max(0, (used / total) * 100));
  const reported = number(window.used);
  return reported != null ? Math.min(100, Math.max(0, reported)) : null;
}

// 一个池子（或合计）的结构化描述，面板照 magpie 的样子分块画：标签、「已用 / 总量 积分 · 已用 X%」、进度条、次要行。
//   used / total / remaining：数量（网关没给可算的数量时为 null）；usedPercent：已用百分比。
//   resetAt：还没到的重置时间（已过的不给）；expiresAt / expiring：最早一批到期的积分的时间与数量；expiringSoon：3 天内到期。
//   today：今天用掉多少（网关的每日用量里有这个窗口才给）；since：本周期的起点（网关给了 holds.since 才有），配速要用。
//   parts：中英文各一组短语，给悬停卡片和 /usage 的那句话（面板不拆它，用上面的字段自己画）。
// 「不重置」只对根本没有重置时间的池子说。有重置时间、但已经过了的（如每月 1 号凌晨网关的缓存还没刷新），
// 只是这一刻说不出「多久后重置」，不能说成不重置。
function poolOf(window, { anyReset, fetchedAt, today = null, since = null, resets = true }) {
  const label = windowLabel(window.name);
  // resets：合计里有不重置的池子时，合计到点并不整体重置——这时不把它的 resetsAt 当成合计的重置时间
  const resetAt = resets ? time(window.resetsAt) : null;
  const hasReset = resetAt != null;
  const resetsIn = hasReset && resetAt > fetchedAt ? span(resetAt - fetchedAt) : null;
  const expireAt = time(window.runsOutAt);
  const runsOut = number(window.runsOut);
  // 到期数量是 0（或没给）：这批没有积分会在那时到期，不写这一句
  const expiry = expireAt != null && expireAt > fetchedAt && runsOut > 0 ? { at: expireAt, credits: runsOut, in: span(expireAt - fetchedAt), soon: expireAt - fetchedAt <= EXPIRING_SOON_MS } : null;
  const percent = Math.round(leftOf(window));
  const { remaining, total } = amountsOf(window);
  const used = remaining != null ? Math.max(0, total - remaining) : null;
  const usedPercent = usedPercentOf(window, used, total);
  const left = usedPercent != null ? 100 - usedPercent : percent;
  // 单位跟着窗口走：credits 写「积分」，别的（如 tokens）原样写
  const unit = typeof window.unit === "string" && window.unit.trim() ? window.unit.trim() : "credits";
  const unitZh = unit === "credits" ? "积分" : unit;
  const amount = remaining != null ? `${count(remaining)} / ${count(total)} ${unitZh}` : null;
  const amountEn = remaining != null ? `${count(remaining)} / ${count(total)} ${unit}` : null;
  const pct = `${left >= 99.95 ? 100 : Math.round(left * 10) / 10}%`;
  // resets === false：合计里有不重置的池子，合计到点并不整体重置——既不说多久后重置，也不说「不重置」（基础积分那部分是会回来的）
  const noReset = resets !== false && !hasReset && (anyReset || expiry != null);
  const parts = {
    zh: [amount ?? `剩余${pct}`, amount ? `剩余 ${pct}` : "", resetsIn ? `${resetsIn} 后重置` : "", noReset ? "不重置" : "", expiry ? `${count(expiry.credits)} ${unitZh} ${expiry.in} 后到期` : ""].filter(Boolean),
    en: [amountEn ?? `${pct} left`, amountEn ? `${pct} left` : "", resetsIn ? `resets in ${resetsIn}` : "", noReset ? "no reset" : "", expiry ? `${count(expiry.credits)} ${unit} expire in ${expiry.in}` : ""].filter(Boolean),
  };
  return {
    label, percent, remaining: remaining ?? null, total: total ?? null, used, usedPercent, leftPercent: usedPercent != null ? left : null,
    resetAt: resetsIn ? resetAt : null, expiresAt: expiry?.at ?? null, expiring: expiry?.credits ?? null, expiringSoon: expiry?.soon === true,
    today, since: Number.isFinite(since) && since < fetchedAt ? since : null, carries: null, pace: null, parts,
  };
}

// 配速（照 magpie 的「配速」）：已用比例 ÷ 本周期已过时间 − 1。正数是比日历进度用得快，负数是慢。只在网关给了周期起点（holds.since）、
// 周期已过 5% 以上、算出来不离谱时才给；公式是从 magpie 显示的数值反推的（2026-12-31 用一组数据对上了 +2% / −11%）。
function paceOf(pool, fetchedAt) {
  if (!pool || !(pool.resetAt > fetchedAt) || pool.since == null || pool.usedPercent == null) return null;
  const elapsed = (fetchedAt - pool.since) / (pool.resetAt - pool.since);
  if (!(elapsed >= 0.05) || elapsed > 1) return null;
  const pace = pool.usedPercent / 100 / elapsed - 1;
  return Number.isFinite(pace) && Math.abs(pace) <= 10 ? pace : null;
}

// 今天已经用了多少积分：网关的卡片接口按窗口记了每天的用量（daily / moreDaily，日期是本机时区）。
// 一个窗口一条记录（window 是网关的原名）；网关没给这个窗口的每日用量时为 null。
function dayKey(ms) {
  const now = new Date(ms);
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}
function usedOn(entry, windowName, fetchedAt) {
  const lists = [entry.daily, ...(Array.isArray(entry.moreDaily) ? entry.moreDaily : [])]
    .filter((list) => list && list.window === windowName && Array.isArray(list.days));
  if (!lists.length) return null;
  const today = dayKey(fetchedAt);
  return lists.flatMap((list) => list.days).filter((day) => day?.day === today).reduce((sum, day) => sum + (number(day.used) ?? 0), 0);
}
// 账号的今日已用（给悬停卡片和 /usage）：有合计窗口就取合计那一行（合计 = 各池子之和，不能再加一遍）；没有就按各池子的行相加。
function usedToday(entry, { windowName, poolNames, fetchedAt }) {
  const total = usedOn(entry, windowName, fetchedAt);
  if (total != null) return total;
  const sums = poolNames.map((name) => usedOn(entry, name, fetchedAt)).filter((value) => value != null);
  return sums.length ? sums.reduce((sum, value) => sum + value, 0) : null;
}

// 剩余百分比：优先用 magpie 算好的 remaining，没有就用 100 − used，再没有按已用 / 总量算。
function leftOf(window) {
  if (number(window.remaining) != null) return Math.min(100, Math.max(0, number(window.remaining)));
  if (number(window.used) != null) return Math.min(100, Math.max(0, 100 - number(window.used)));
  const amount = number(window.amount), limit = number(window.limit);
  return amount != null && limit != null && limit > 0 ? Math.min(100, Math.max(0, 100 - (amount / limit) * 100)) : null;
}
// 已用量 / 总量：网关两个都给时直接算（WorkBuddy：amount 是已用量、limit 是总量）；只给总量和已用百分比时按剩余百分比折算
// （Trae 的卡片就是这样：limit 600、used 0、没有 amount）。都没有就不给——缺字段不是 0。
function amountsOf(window) {
  const amount = number(window.amount), limit = number(window.limit);
  if (limit == null || !(limit > 0)) return {};
  if (amount != null) return { remaining: Math.max(0, limit - amount), total: limit };
  const left = leftOf(window);
  return left != null ? { remaining: Math.max(0, (limit * left) / 100), total: limit } : {};
}

const entriesOf = (json) => (Array.isArray(json?.data) ? json.data : []).filter((entry) => entry && typeof entry === "object" && typeof entry.provider === "string");
// 一个账号值不值得一张卡片：有额度窗口，或者 magpie 给了读不出它的原因。
const showable = (entry) => (Array.isArray(entry.windows) && entry.windows.some((window) => window?.name)) || typeof entry.error === "string" && entry.error.trim();

// 网关的插件读不出某个账号时给的原因是英文的（如 ZCode 账号没有 Coding Plan）。认得的短语换成中文，一句都认不出就不给中文、界面照原样显示。
// 只做短语替换：网关换了措辞时最多是这句不再翻译，不会译错。
const REASON_PHRASES = [
  [/this account has no GLM Coding Plan/ig, "这个账号没有 GLM Coding Plan"],
  [/ZCode's Start Plan has ended or was never started/ig, "ZCode 的 Start Plan 已结束或从未开通"],
  [/\s*,?\s*and\s+(?=ZCode 的 Start Plan)/g, "，"],
];
function reasonZh(reason) {
  let text = reason;
  for (const [pattern, replacement] of REASON_PHRASES) text = text.replace(pattern, replacement);
  return text === reason ? null : text.replace(/[.。]\s*$/, "");
}

const provider = {
  id: "magpie",
  label: "magpie 网关",
  kind: "quota",
  ttlMs: 60_000,
  multi: true,
  // ZCode 里走 magpie 的 provider：id 或模板名带 magpie（它的模型形如 workbuddy/glm-5.3）。
  matches: ({ providerId, templateId }) => /magpie/i.test(`${providerId ?? ""} ${templateId ?? ""}`),
  url: (hint) => `${originOf(hint?.baseUrl)}${PATH}`,
  // 网关在本机，回环地址上不校验 key；ZCode 配的那把网关 key 照样带上，别的机器上的 magpie 可能要。
  async fetchJson({ fetch: fetchImpl, key, hint, timeoutMs }) {
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    const get = async (path) => {
      let response;
      try {
        response = await fetchImpl(`${originOf(hint?.baseUrl)}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        if (error?.name === "TimeoutError" || error?.name === "AbortError") throw error;
        // 连不上：magpie 没在运行，或端口变了。单独一个码，提示里好说清楚
        throw reject("gateway-unreachable");
      }
      if (!response.ok) throw new Error(`http-${response.status}`);
      return response;
    };
    let response;
    try {
      response = await get(PATH);
    } catch (error) {
      // 这个网关没有卡片接口（旧版本）：退回不带每日用量的那个接口。别的失败照常抛出
      if (error?.message !== "http-404") throw error;
      response = await get(PATH_PLAIN);
    }
    const json = await response.json();
    if (json?.object !== "list" && !Array.isArray(json?.data)) throw new Error("parse");
    return json;
  },
  // 一次响应里的全部账号：额度服务据此建 / 删「账号视图」。key 是「上游 provider/账号名」，标签是 magpie 界面上的写法。
  // 同一个「上游 / 账号名」出现多次时（没有账号名的免登录上游会这样）只认第一条的话就只剩一张卡：后面的加序号区分，选择器也带上序号。
  accounts(json) {
    const seen = new Map();
    return entriesOf(json).filter(showable).map((entry) => {
      const base = `${entry.provider}/${entry.user ?? ""}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const label = [entry.name || entry.provider, entry.user].filter(Boolean).join(" · ");
      return {
        key: n ? `${base}#${n}` : base,
        label: n ? `${label} #${n + 1}` : label,
        selector: { provider: entry.provider, user: entry.user ?? "", ...(n ? { n } : {}) },
        // 会话模型 workbuddy/glm-5.3 的前缀就是它：据此判断当前会话走的是哪个上游
        modelPrefix: entry.provider,
        // 面板按上游并卡片：同一个上游（如 WorkBuddy）的多个账号画在一张卡里，标题是上游，卡里标账号名
        upstream: { id: entry.provider, label: entry.name || entry.provider },
        account: entry.user || entry.name || entry.provider,
      };
    });
  },
  // 一个账号一条结果。instance.selector 指定账号（额度服务建视图时给的）；种子实例没有 selector，返回 null。
  parse(json, { fetchedAt, instance }) {
    const selector = instance?.selector;
    if (!selector) return null;
    // 与 accounts() 同样的顺序数到第 n 个（同名账号靠序号区分）
    const entry = entriesOf(json).filter((item) => showable(item) && item.provider === selector.provider && (item.user ?? "") === selector.user)[selector.n ?? 0];
    if (!entry) return null;
    const label = [entry.name || entry.provider, entry.user].filter(Boolean).join(" · ");
    if (!Array.isArray(entry.windows) || !entry.windows.some((window) => window?.name)) {
      // magpie 读不出这个账号：把它给的原因原样带出去（是一句话，不是错误码），不给数字。原因是英文的，认得的句子另配一份中文
      const reason = typeof entry.error === "string" ? entry.error.trim() : "";
      const messageZh = reason ? reasonZh(reason) : null;
      return reason ? { ok: false, source: provider.id, kind: "quota", label, error: "source-error", message: reason, ...(messageZh ? { messageZh } : {}), fetchedAt } : null;
    }
    const named = entry.windows.filter((window) => window?.name);
    // 主窗口是合计（或唯一的窗口）；aside 的是合计之下的各个池子（WorkBuddy：Credits 积分、Extra credits 额外积分），各说各的重置或到期
    const main = named.filter((window) => !window.aside);
    const aside = main.length ? named.filter((window) => window.aside) : [];
    const anyReset = named.some((window) => time(window.resetsAt) != null);
    // 周期的起点：网关在合计窗口上记了 holds.since 时才有（它时有时无），配速要用；池子与合计同一个周期
    const totalRaw = main[0] ?? named[0];
    const since = time(totalRaw?.holds?.since);
    const todayOf = (window) => usedOn(entry, window.name, fetchedAt);
    const pools = aside.filter((window) => leftOf(window) != null).map((window) => poolOf(window, { anyReset, fetchedAt, today: todayOf(window), since }));
    // breakdown：各池子连成的一句话，给悬停卡片和 /usage（面板不用它，按 pools 的结构化字段自己画）
    let breakdown = pools.length ? {
      zh: pools.map((pool) => `${pool.label.zh} ${pool.parts.zh.join(" · ")}`).join(" · "),
      en: pools.map((pool) => `${pool.label.en} ${pool.parts.en.join(" · ")}`).join(" · "),
    } : null;
    let partText = breakdown ? `（${breakdown.zh}）` : "";
    let partTextEn = breakdown ? ` (${breakdown.en})` : "";
    // 合计只有在每个池子都会重置时才整体重置。WorkBuddy 的加量积分不重置（按包到期）：到点回来的只是基础积分那一部分，
    // 所以这种合计不写重置时间——胶囊、悬停卡片、面板都不会说它「6 天后重置」。
    const renews = aside.length === 0 || aside.every((window) => time(window.resetsAt) != null);
    // 积分存量：不会按周期重置的额度，用一点少一点。合计里有不重置的池子时合计就是存量；只有一个窗口时，看它是不是加量积分那一类
    // （没有重置时间，并且有到期日，或者名字就是 extra / top-up / bonus / reward）。存量的百分比没有意义——总量是把规则不同的
    // 池子加起来的，「10%」不是任何一个周期的 10%——所以胶囊和面板以数量为主，不画百分比圆环（见 result.mjs 的 stock）。
    const EXTRA_CREDITS = /extra|top-?up|bonus|reward|加量|赠送/i;
    const isStock = (window) => !renews || (time(window.resetsAt) == null && (EXTRA_CREDITS.test(window.name) || time(window.runsOutAt) != null));
    // 积分账号：窗口的单位是积分（credits）并且算得出剩余数量（WorkBuddy、Trae……）。这类账号要的是数量，不是百分比——
    // 胶囊和面板都以数量为主、不画圆环（见 result.mjs 的 credits）。它可能按周期重置（Trae 的月度积分：limit 600、每月月底清零），
    // 那时百分比仍有意义，胶囊的彩点和面板的颜色照 GLM 的阈值走；存量（stock）是其中不重置的那一种，百分比没有意义。
    const isCredits = (window) => /^credits?$/i.test(String(window.unit ?? "").trim()) && amountsOf(window).remaining != null;
    // 一个可用数字都没有的窗口丢掉：缺字段不是 0，绝不能显示成「剩余 0%」。unit 是积分的单位，面板写在积分数后面
    const usable = (main.length ? main : named).filter((window) => leftOf(window) != null);
    const windows = usable.map((window) => quotaWindow(windowLabel(window.name), {
      percentUsed: 100 - leftOf(window),
      resetAt: renews ? time(window.resetsAt) : null,
      ...amountsOf(window),
      unit: window.unit,
      credits: isCredits(window),
      stock: isStock(window),
    }));
    if (!windows.length) return null;
    const primary = tightest(windows);
    // 积分账号以数量为主：胶囊写「326.79 积分」「600 积分」，说明写「剩余 600 / 600 积分」；不是积分账号、或者算不出数量时照旧写百分比
    const counted = primary.credits === true && primary.remaining != null;
    // 按周期重置的积分账号，网关说了到点清零多少（runsOut，与重置同一时刻）、保留多少（outlasts）的，写成一行放在数量下面——
    // 不然「600 积分、1d 后重置」会让人以为到点还是 600（Trae 是月底清零 500、只留 100）。到期不在重置那一刻的（到期在重置之前）不写这句。
    const raw = usable[windows.indexOf(primary)];
    // 合计（或唯一的窗口）的结构化描述：面板照 magpie 的样子分块画「积分 / 额外积分 / 总积分」，每块用它自己的数量、百分比和时间
    const summary = counted ? poolOf(raw, { anyReset, fetchedAt, today: usedOn(entry, raw.name, fetchedAt), since, resets: renews }) : null;
    if (summary) {
      summary.pace = paceOf(summary, fetchedAt);
      for (const pool of pools) pool.pace = paceOf(pool, fetchedAt);
      // 按周期重置的积分账号，网关说了到点清零多少（runsOut，与重置同一时刻）、保留多少（outlasts）的，记在合计上——面板写「500 积分 过期于 …」
      // 「100 积分 保留」（Trae 是月底清零 500、只留 100）。到期不在重置那一刻的（到期在重置之前）不记。
      const kept = number(raw.outlasts), lost = number(raw.runsOut);
      const resetAt = time(raw.resetsAt), expireAt = time(raw.runsOutAt);
      const sameMoment = expireAt == null || resetAt == null || Math.abs(expireAt - resetAt) < 60_000;
      if (primary.stock !== true && sameMoment && summary.resetAt != null && (kept > 0 || lost > 0)) {
        const keep = Math.min(kept > 0 ? kept : Math.max(0, primary.remaining - lost), primary.remaining);
        const lose = Math.min(lost > 0 ? lost : Math.max(0, primary.remaining - kept), primary.remaining - keep);
        if (lose > 0) {
          const unit = raw.unit === "credits" || !raw.unit ? ["积分", "credits"] : [raw.unit, raw.unit];
          const until = span(summary.resetAt - fetchedAt);
          // 窗口自己已经带了这一刻的到期（runsOutAt 就是重置那一刻）：到期那句 poolOf 已经写了，这里只补「保留」
          if (summary.expiresAt == null) {
            summary.expiresAt = summary.resetAt;
            summary.expiring = lose;
            summary.expiringSoon = summary.resetAt - fetchedAt <= EXPIRING_SOON_MS;
            summary.parts.zh.push(`${count(lose)} ${unit[0]} ${until} 后到期`);
            summary.parts.en.push(`${count(lose)} ${unit[1]} expire in ${until}`);
          }
          summary.carries = keep;
          summary.parts.zh.push(`${count(keep)} ${unit[0]} 保留`);
          summary.parts.en.push(`${count(keep)} ${unit[1]} carry over`);
        }
      }
    }
    const display = counted ? { zh: `${count(primary.remaining)} 积分`, en: `${count(primary.remaining)} credits` }
      : { zh: `${primary.short.zh}余${percentLeft(primary)}%`, en: `${primary.short.en} ${percentLeft(primary)}% left` };
    // 今天已经用了多少积分（网关的卡片接口才给）；合计窗口与池子窗口的名字用网关的原名去对
    const mainNames = (main.length ? main : named).map((window) => window.name);
    const used = summary?.today ?? usedToday(entry, { windowName: mainNames[0], poolNames: aside.map((window) => window.name), fetchedAt });
    const todayUsed = used != null ? { credits: used, unit: primary.unit ?? "credits" } : null;
    // 单位跟着窗口走：credits 写「积分」，别的单位（如 tokens）原样写
    const unitZh = !todayUsed || !todayUsed.unit || todayUsed.unit === "credits" ? "积分" : todayUsed.unit;
    const todayText = todayUsed ? ` · 今日已用 ${count(todayUsed.credits)} ${unitZh}` : "";
    const todayTextEn = todayUsed ? ` · ${count(todayUsed.credits)} ${todayUsed.unit} used today` : "";
    const readAt = time(entry.readAt);
    // magpie 是替上游读的，它自己有刷新节奏：读得久了要让人知道这份数字有多旧
    const age = readAt != null ? fetchedAt - readAt : null;
    const freshness = age != null && age > STALE_AFTER_MS ? ` · magpie ${ago(age, "zh")}读取` : "";
    const freshnessEn = age != null && age > STALE_AFTER_MS ? ` · read by magpie ${ago(age, "en")}` : "";
    return {
      ...okResult(provider, {
        display,
        detail: {
          zh: (summary ? `${summary.label.zh} ${summary.parts.zh.join(" · ")}` : windows.map((window) => `${window.label.zh} 剩余${percentLeft(window)}%`).join(" · ")) + partText + todayText + freshness,
          en: (summary ? `${summary.label.en} ${summary.parts.en.join(" · ")}` : windows.map((window) => `${window.label.en} ${percentLeft(window)}% left`).join(" · ")) + partTextEn + todayTextEn + freshnessEn,
        },
        windows,
        breakdown,
        pools,
        summary,
        todayUsed,
        plan: typeof entry.plan === "string" ? entry.plan : null,
        readAt,
        lastServedAt: time(entry.lastServedAt),
      }, fetchedAt),
      // 标签是这个账号的（「WorkBuddy · 某账号」），不是来源的
      label,
    };
  },
};

export default provider;
