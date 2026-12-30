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
const NAMES = new Map([
  [/^credits?$/i, { zh: "积分", short: "积分" }],
  [/^extra credits$/i, { zh: "加量积分", short: "加量" }],
  [/^total credits$/i, { zh: "总积分", short: "总积分" }],
  [/^额度$/, { zh: "额度", short: "额度" }],
  [/活动赠送额度/, { zh: "活动赠送额度", short: "赠送" }],
]);
// 形状与 result.mjs 的 quotaWindow 要的一致：{ zh, en, short: { zh, en } }。
// pool：这个窗口是合计之外的一个池子（如 WorkBuddy 的 Credits 之于 Total credits）——此时 Credits 指套餐基础积分，照 WorkBuddy 自己的叫法写。
function windowLabel(name, { pool = false } = {}) {
  const rule = [...NAMES].find(([pattern]) => pattern.test(name))?.[1];
  const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  const base = pool && /^credits?$/i.test(name);
  return { zh: base ? "基础积分" : rule?.zh ?? name, en: base ? "Base credits" : name, short: { zh: rule?.short ?? clip(name, 6), en: clip(name, 8) } };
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

// 一个池子各说各的：先写还剩多少积分（剩余 / 总量；网关没给数量时写剩余百分比），再写重置或到期。
// 有重置时间的写多久后重置；根本没有重置时间的写「不重置」，但只在这个账号里有别的额度会重置、或者它自己有到期日时才这么说
// （全都不知道重置时间的账号，不能断言「不重置」）。网关给了到期日的，再写最早一批到期的积分有多少、多久后到期。
// 很快到期（3 天内）标出来，面板用警示色。parts 是中英文各一组短语，面板按「·」逐个摆放；breakdown 那一句话也由它拼成。
function poolOf(window, { anyReset, fetchedAt }) {
  const label = windowLabel(window.name, { pool: true });
  const resetAt = time(window.resetsAt);
  const hasReset = resetAt != null;
  const resetsIn = hasReset && resetAt > fetchedAt ? span(resetAt - fetchedAt) : null;
  const expireAt = time(window.runsOutAt);
  const runsOut = number(window.runsOut);
  // 到期数量是 0（或没给）：这批没有积分会在那时到期，不写这一句
  const expiry = expireAt != null && expireAt > fetchedAt && runsOut > 0 ? { at: expireAt, credits: runsOut, in: span(expireAt - fetchedAt), soon: expireAt - fetchedAt <= EXPIRING_SOON_MS } : null;
  const percent = Math.round(leftOf(window));
  const { remaining, total } = amountsOf(window);
  const amount = remaining != null ? `${count(remaining)} / ${count(total)}` : null;
  // 「不重置」只对根本没有重置时间的池子说。有重置时间、但已经过了的（如每月 1 号凌晨网关的缓存还没刷新），
  // 只是这一刻说不出「多久后重置」，不能说成不重置
  const noReset = !hasReset && (anyReset || expiry != null);
  const parts = {
    zh: [amount ?? `剩余${percent}%`, resetsIn ? `${resetsIn} 后重置` : "", noReset ? "不重置" : "", expiry ? `最早 ${count(expiry.credits)} 积分 ${expiry.in} 后到期` : ""].filter(Boolean),
    en: [amount ?? `${percent}% left`, resetsIn ? `resets in ${resetsIn}` : "", noReset ? "no reset" : "", expiry ? `${count(expiry.credits)} credits expire in ${expiry.in}` : ""].filter(Boolean),
  };
  return { label, percent, remaining: remaining ?? null, total: total ?? null, resetAt: resetsIn ? resetAt : null, expiresAt: expiry?.at ?? null, expiring: expiry?.credits ?? null, expiringSoon: expiry?.soon === true, parts };
}

// 今天已经用了多少积分：网关的卡片接口按窗口记了每天的用量（daily / moreDaily，日期是本机时区）。
// 有合计窗口就取合计那一行（合计 = 各池子之和，不能再加一遍）；没有就按各池子的行相加。网关没给每日用量时为 null。
function usedToday(entry, { windowName, poolNames, fetchedAt }) {
  const lists = [entry.daily, ...(Array.isArray(entry.moreDaily) ? entry.moreDaily : [])]
    .filter((list) => list && typeof list.window === "string" && Array.isArray(list.days));
  if (!lists.length) return null;
  const total = lists.find((list) => list.window === windowName);
  const days = (total ? [total] : lists.filter((list) => poolNames.includes(list.window))).flatMap((list) => list.days);
  const now = new Date(fetchedAt);
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return days.filter((day) => day?.day === today).reduce((sum, day) => sum + (number(day.used) ?? 0), 0);
}

// 剩余百分比：优先用 magpie 算好的 remaining，没有就用 100 − used，再没有按已用 / 总量算。
function leftOf(window) {
  if (number(window.remaining) != null) return Math.min(100, Math.max(0, number(window.remaining)));
  if (number(window.used) != null) return Math.min(100, Math.max(0, 100 - number(window.used)));
  const amount = number(window.amount), limit = number(window.limit);
  return amount != null && limit != null && limit > 0 ? Math.min(100, Math.max(0, 100 - (amount / limit) * 100)) : null;
}
// 已用量 / 总量：两个都有且是数字时才给（额度服务用它算剩余比例，并显示在面板上）。
function amountsOf(window) {
  const amount = number(window.amount), limit = number(window.limit);
  return amount != null && limit != null && limit > 0 ? { remaining: Math.max(0, limit - amount), total: limit } : {};
}

const entriesOf = (json) => (Array.isArray(json?.data) ? json.data : []).filter((entry) => entry && typeof entry === "object" && typeof entry.provider === "string");
// 一个账号值不值得一张卡片：有额度窗口，或者 magpie 给了读不出它的原因。
const showable = (entry) => (Array.isArray(entry.windows) && entry.windows.some((window) => window?.name)) || typeof entry.error === "string" && entry.error.trim();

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
  accounts(json) {
    return entriesOf(json).filter(showable).map((entry) => ({
      key: `${entry.provider}/${entry.user ?? ""}`,
      label: [entry.name || entry.provider, entry.user].filter(Boolean).join(" · "),
      selector: { provider: entry.provider, user: entry.user ?? "" },
      // 会话模型 workbuddy/glm-5.3 的前缀就是它：据此判断当前会话走的是哪个上游
      modelPrefix: entry.provider,
      // 面板按上游并卡片：同一个上游（如 WorkBuddy）的多个账号画在一张卡里，标题是上游，卡里标账号名
      upstream: { id: entry.provider, label: entry.name || entry.provider },
      account: entry.user || entry.name || entry.provider,
    }));
  },
  // 一个账号一条结果。instance.selector 指定账号（额度服务建视图时给的）；种子实例没有 selector，返回 null。
  parse(json, { fetchedAt, instance }) {
    const selector = instance?.selector;
    if (!selector) return null;
    const entry = entriesOf(json).find((item) => item.provider === selector.provider && (item.user ?? "") === selector.user);
    if (!entry) return null;
    const label = [entry.name || entry.provider, entry.user].filter(Boolean).join(" · ");
    if (!Array.isArray(entry.windows) || !entry.windows.some((window) => window?.name)) {
      // magpie 读不出这个账号：把它给的原因原样带出去（是一句话，不是错误码），不给数字
      const reason = typeof entry.error === "string" ? entry.error.trim() : "";
      return reason ? { ok: false, source: provider.id, kind: "quota", label, error: "source-error", message: reason, fetchedAt } : null;
    }
    const named = entry.windows.filter((window) => window?.name);
    // 主窗口画成仪表；aside 的是合计之下的各个池子（WorkBuddy：Credits 基础积分、Extra credits 加量积分），各说各的重置或到期
    const main = named.filter((window) => !window.aside);
    const aside = main.length ? named.filter((window) => window.aside) : [];
    const anyReset = named.some((window) => time(window.resetsAt) != null);
    const pools = aside.filter((window) => leftOf(window) != null).map((window) => poolOf(window, { anyReset, fetchedAt }));
    // breakdown：各池子连成的一句话，给悬停卡片和 /usage（面板用的是 pools，一个池子一行）
    const breakdown = pools.length ? {
      zh: pools.map((pool) => `${pool.label.zh} ${pool.parts.zh.join(" · ")}`).join(" · "),
      en: pools.map((pool) => `${pool.label.en} ${pool.parts.en.join(" · ")}`).join(" · "),
    } : null;
    const partText = breakdown ? `（${breakdown.zh}）` : "";
    const partTextEn = breakdown ? ` (${breakdown.en})` : "";
    // 合计只有在每个池子都会重置时才整体重置。WorkBuddy 的加量积分不重置（按包到期）：到点回来的只是基础积分那一部分，
    // 所以这种合计不写重置时间——胶囊、悬停卡片、面板都不会说它「6 天后重置」。
    const renews = aside.length === 0 || aside.every((window) => time(window.resetsAt) != null);
    // 积分存量：不会按周期重置的额度，用一点少一点。合计里有不重置的池子时合计就是存量；只有一个窗口时，看它是不是加量积分那一类
    // （没有重置时间，并且有到期日，或者名字就是 extra / top-up / bonus / reward）。存量的百分比没有意义——总量是把规则不同的
    // 池子加起来的，「10%」不是任何一个周期的 10%——所以胶囊和面板以数量为主，不画百分比圆环（见 result.mjs 的 stock）。
    const EXTRA_CREDITS = /extra|top-?up|bonus|reward|加量|赠送/i;
    const isStock = (window) => !renews || (time(window.resetsAt) == null && (EXTRA_CREDITS.test(window.name) || time(window.runsOutAt) != null));
    // 一个可用数字都没有的窗口丢掉：缺字段不是 0，绝不能显示成「剩余 0%」。unit 是积分的单位，面板写在积分数后面
    const windows = (main.length ? main : named).filter((window) => leftOf(window) != null).map((window) => quotaWindow(windowLabel(window.name), {
      percentUsed: 100 - leftOf(window),
      resetAt: renews ? time(window.resetsAt) : null,
      ...amountsOf(window),
      unit: window.unit,
      stock: isStock(window),
    }));
    if (!windows.length) return null;
    const primary = tightest(windows);
    // 存量以数量为主：胶囊写「326.79 积分」，说明写「总积分 剩余 326.79 / 3,100 积分」；不是存量、或者存量没有数量时照旧写百分比
    const stock = primary.stock === true && primary.remaining != null;
    const leftText = (window, zh) => `${count(window.remaining)}${window.total != null ? ` / ${count(window.total)}` : ""} ${zh ? "积分" : "credits"}`;
    const display = stock ? { zh: `${count(primary.remaining)} 积分`, en: `${count(primary.remaining)} credits` }
      : { zh: `${primary.short.zh}余${percentLeft(primary)}%`, en: `${primary.short.en} ${percentLeft(primary)}% left` };
    // 今天已经用了多少积分（网关的卡片接口才给）；合计窗口与池子窗口的名字用网关的原名去对
    const mainNames = (main.length ? main : named).map((window) => window.name);
    const used = usedToday(entry, { windowName: mainNames[0], poolNames: aside.map((window) => window.name), fetchedAt });
    const todayUsed = used != null ? { credits: used, unit: primary.unit ?? "credits" } : null;
    const todayText = todayUsed ? ` · 今日已用 ${count(todayUsed.credits)} 积分` : "";
    const todayTextEn = todayUsed ? ` · ${count(todayUsed.credits)} credits used today` : "";
    const readAt = time(entry.readAt);
    // magpie 是替上游读的，它自己有刷新节奏：读得久了要让人知道这份数字有多旧
    const age = readAt != null ? fetchedAt - readAt : null;
    const freshness = age != null && age > STALE_AFTER_MS ? ` · magpie ${ago(age, "zh")}读取` : "";
    const freshnessEn = age != null && age > STALE_AFTER_MS ? ` · read by magpie ${ago(age, "en")}` : "";
    return {
      ...okResult(provider, {
        display,
        detail: {
          zh: (stock ? `${primary.label.zh} 剩余 ${leftText(primary, true)}` : windows.map((window) => `${window.label.zh} 剩余${percentLeft(window)}%`).join(" · ")) + partText + todayText + freshness,
          en: (stock ? `${primary.label.en} ${leftText(primary, false)} left` : windows.map((window) => `${window.label.en} ${percentLeft(window)}% left`).join(" · ")) + partTextEn + todayTextEn + freshnessEn,
        },
        windows,
        breakdown,
        pools,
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
