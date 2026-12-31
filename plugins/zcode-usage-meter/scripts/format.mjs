// 槽位文案：状态条 ≤ 40 字符且显示宽度放得下（见 STATUS_PX）、卡片 ≤ 200 字符（宿主 strict 校验，超限即报错），中英文。
export const STATUS_MAX = 40;
export const TOOLTIP_MAX = 200;

const DASH = "—";
const BARS = "▁▂▃▄▅▆▇█";
const compactNumbers = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const compactWholeNumbers = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 0 });

export function compact(value) {
  return Number.isFinite(value) ? compactNumbers.format(value).replace("K", "k") : String(value);
}

export function formatRate(tokensPerSecond) {
  return !Number.isFinite(tokensPerSecond) ? DASH : tokensPerSecond < 1000 ? tokensPerSecond.toFixed(1) : compact(tokensPerSecond);
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return DASH;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  // 先把秒四舍五入再拆分，59.5 秒才不会显示成 1m60s
  const seconds = Math.round(ms / 1000);
  if (ms < 60_000) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

export function formatPercent(ratio) {
  if (!Number.isFinite(ratio)) return DASH;
  const text = (Math.min(ratio, 1) * 100).toFixed(1);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

const DAY_MS = 86_400_000;
// 紧凑的时长：42m / 1h05m / 2h / 2d3h；不足一分钟写 <1m。胶囊、悬停卡片里写重置倒计时用（gap 是天数与小时之间的间隔）。
export function shortDuration(ms, gap = "") {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 60_000) return "<1m";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h${minutes % 60 ? `${String(minutes % 60).padStart(2, "0")}m` : ""}`;
  const hours = Math.round(minutes / 60);
  return `${Math.floor(hours / 24)}d${hours % 24 ? `${gap}${hours % 24}h` : ""}`;
}

// 来源查询失败时的一句话：认得的错误码翻成能照着做的提示，并保留原码便于排查；认不出的只说「查询失败（原码）」。
export function failureText(error, copy) {
  const code = String(error ?? "").trim();
  if (!code) return copy.failed;
  const hint = copy.errorHint(code);
  return hint ? `${copy.failed}${copy.errColon}${hint}${copy.errOpen}${code}${copy.errClose}` : `${copy.failed}${copy.errOpen}${code}${copy.errClose}`;
}

export function sparkBars(values) {
  const numbers = values.filter((value) => Number.isFinite(value));
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  return values.map((value) => {
    if (!Number.isFinite(value)) return DASH;
    const level = max === min ? BARS.length - 1 : Math.round(((value - min) / (max - min)) * (BARS.length - 1));
    return BARS[level];
  }).join("");
}

// 轮数十万以内显示精确值，超出才紧凑化。
const formatTurns = (turns) => (turns < 100_000 ? String(turns) : compact(turns));

// 宿主把底栏胶囊限制为「图标 + 单行文字」、整项最宽 160px；文字区实测 128px（160 − 2px 边框 − 12px 内边距 − 14px 图标 − 4px 间距），
// 界面字号调大后也不再变宽。预算 128 × 12 / 13 ≈ 118：默认界面字号（文字 12px）下离文字区还有 10px，
// 界面字号调大一档到 15px（文字 13px）时依然放得下；估算只高估 0.2% ~ 0.7%。
export const STATUS_PX = 118;

// 12px 下逐字符的显示宽度，单位 0.01px、向上取整，码点 32–126。宿主字体栈是 ui-sans-serif / system-ui：
// 中文 Windows 上拉丁字符也走微软雅黑，比 Segoe UI 宽约 7%，所以每个字符取两者中较宽的（无头 Chromium 实测）。
const ASCII_WIDTHS = [
  357, 375, 524, 768, 705, 1069, 1046, 308, 402, 402, 547, 891, 290, 521, 290, 515,
  705, 705, 705, 705, 705, 705, 705, 705, 705, 705, 290, 290, 891, 891, 891, 580,
  1238, 846, 754, 804, 915, 661, 638, 894, 929, 354, 477, 763, 618, 1174, 977, 979,
  735, 979, 785, 694, 705, 897, 813, 1222, 775, 725, 746, 402, 500, 402, 891, 540,
  355, 665, 768, 604, 769, 682, 418, 769, 740, 321, 336, 655, 321, 1125, 741, 765,
  768, 769, 460, 557, 449, 741, 632, 949, 610, 636, 591, 402, 324, 402, 891,
];
// 会出现在文案里的少数非 ASCII 符号（同样实测）；汉字、全角标点、箭头及其余未知字符一律按 12px。
const SYMBOL_WIDTHS = new Map([[0x00a5, 705], [0x00b7, 290], [0x2013, 649], [0x2014, 1297], [0x2026, 977], [0x2192, 1200]]);

// 估算一段文字在底栏里的显示宽度（12px 界面文字下的像素）。只会高估、不会低估；控制字符按一个字宽计。
export function textWidth(text) {
  let total = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    total += code >= 32 && code < 128 ? ASCII_WIDTHS[code - 32] : SYMBOL_WIDTHS.get(code) ?? 1200;
  }
  return Math.round(total) / 100;
}

// 速率取整后进位到千位（999.5 以上）时与 1000 一样走紧凑写法。
const rateLabel = (rate) => {
  if (!Number.isFinite(rate)) return DASH;
  if (rate < 10) return rate.toFixed(1);
  const rounded = Math.round(rate);
  return rounded < 1000 ? String(rounded) : compact(rounded);
};
const wholePercent = (ratio) => (Number.isFinite(ratio) ? String(Math.round(Math.min(ratio, 1) * 100)) : DASH);
const compactWhole = (value) => compactWholeNumbers.format(value).replace("K", "k");

// 依次尝试由宽到窄的候选，取第一个放得下的；全放不下（只有数值离谱时才会这样）就把最窄的那个按宽度截到放得下为止。
function fitStatus(candidates) {
  const fits = (text) => textWidth(text) <= STATUS_PX && text.length <= STATUS_MAX;
  const chosen = candidates.find(fits);
  if (chosen) return chosen;
  let text = candidates.at(-1);
  while (text.length > 1 && !fits(text)) text = `${text.slice(0, -2)}…`;
  return text;
}

// 额度胶囊：当前会话席位的两个窗口，各一个「彩点 + 窗口名 + 空格 + 剩余百分比」，窗口间留一个空格，如「🟢5h 62% 🟢周 91%」。
// 彩点颜色与面板环形仪表同规则：剩余 ≤5% 红、≤20% 橙、其余绿。宿主只给纯文本，画不了真正的环形仪表，
// emoji 彩点是不依赖样式的着色办法。
export const levelDot = (ratio) => (!Number.isFinite(ratio) ? "⚪" : ratio <= 0.05 ? "🔴" : ratio <= 0.2 ? "🟠" : "🟢");

// 宿主胶囊的文字区实测 128px（160 − 边框 2 − 内边距 12 − 图标 14 − 间距 4）。宽度按无头 Chromium 12px 的实测值逐字符相加
// （与整体测量相差 <0.1px）：emoji 16.48、汉字 12、% 10.69、空格 3.56；拉丁字母与数字用 ASCII_WIDTHS。
// textWidth 把每个 emoji 都按 12px 算，会低估带彩点的文案，所以这里单独算。上限再留 2px 余量给其它平台 / 字体的宽度差异，
// 免得刚好卡在边上被宿主截成「…」。
export const CHIP_PX = 126;
const EMOJI_PX = 16.48;
const MEASURED_PX = new Map([[0x25, 10.69], [0x20, 3.56], [0xb7, 2.89], [0x2026, 9.77], [0x21bb, 9.0], [0x2192, 12.0]]);
// 积分数量：最多两位小数，上千加千分位（326.79、2,600）。
const counted = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const credits = (value) => (Number.isFinite(value) ? counted.format(value) : DASH);
export function chipWidth(text) {
  let total = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    if (MEASURED_PX.has(code)) total += MEASURED_PX.get(code);
    else if (code >= 32 && code < 128) total += ASCII_WIDTHS[code - 32] / 100;
    else total += code >= 0x1f000 ? EMOJI_PX : 12; // emoji / 其他（汉字等）
  }
  return total;
}
const chipName = (window, lang) => window.short?.[lang] ?? window.label?.[lang] ?? "";
const chipPct = (window) => `${wholePercent(window.percentRemaining)}%`;
const SPENT = 0.005; // 剩余不到 0.5% 算用完

// 「建议换席位」写进胶囊：只留卡住人的那个窗口，后面接「换到 席位名」（如「🟠5h 12% 换到团队」；英文「🟠5h 12% → Team B」），
// 不悬停也看得到。用文字而不是箭头符号：↷ 之类没人看得懂。完整席位名放不下时依次截短（带空格的名字逐个词往后截，
// 如 BigModel Coding Plan 2 → BigModel Coding… → BigModel…；不带空格的长名字截到 4 个字），同时可以去掉窗口名来保住席位名；
// 实在放不下，再用更短的说法（中文「换 BigModel…」，英文与上一档相同），最后只剩「换席位」（英文只剩箭头）。
function hintCandidates(window, label, part, bare, copy) {
  const name = String(label).trim();
  const cuts = [name];
  if (name.includes(" ")) {
    for (let at = name.lastIndexOf(" "); at > 0; at = name.lastIndexOf(" ", at - 1)) cuts.push(`${name.slice(0, at)}…`);
  } else if (name.length > 6) {
    cuts.push(`${name.slice(0, 4)}…`);
  }
  const forms = [copy.switchChip, copy.switchChipShort].flatMap((phrase) => [...new Set(cuts)].flatMap((cut) => [`${part(window, " ")} ${phrase(cut)}`, `${bare(window)} ${phrase(cut)}`]));
  return [...new Set(forms), `${part(window, " ")} ${copy.switchChipBare()}`, `${bare(window)} ${copy.switchChipBare()}`];
}

// switchTo：seatToSwitchTo 给出的建议（{ label, … }）或 null。有建议时优先用带提示的写法，都放不下再退回普通的额度写法。
// now：判断重置时间是否已过用（可注入，便于测试）。
export function quotaStatusText({ windows, compact = false, switchTo, now = Date.now() }, copy) {
  // 窗口对象没有 number / unit 字段（解析时没保留），按总量升序 = 窗口由短到长（5 小时在周之前）。
  const list = (windows ?? []).filter((window) => window?.label && Number.isFinite(window.percentRemaining))
    .sort((a, b) => (a.total ?? Infinity) - (b.total ?? Infinity));
  if (!list.length) return null;
  const { lang } = copy;
  const [first, second] = list;
  const tightest = list.reduce((best, window) => (window.percentRemaining < best.percentRemaining ? window : best), list[0]);
  // 紧凑写法（界面字号调大时用）：文字变成 13px 而文字区不变，预算按比例收紧，自然落到放得下的那一档。
  const budget = compact ? CHIP_PX * 12 / 13 : CHIP_PX;
  const fits = (text) => chipWidth(text) <= budget && text.length <= STATUS_MAX;
  // 积分存量（不按周期重置的额度，如 WorkBuddy 的加量积分）：百分比没有意义——总量是把规则不同的池子加起来的——
  // 胶囊直接写还剩多少：「326.79 积分」。不带彩色点：没有「占周期的百分之几」就谈不上见底变色。
  const stock = list.every((window) => window.stock === true) ? tightest : null;
  if (stock && Number.isFinite(stock.remaining)) {
    const unit = copy.creditUnit ?? "";
    return [`${credits(stock.remaining)} ${unit}`, `${credits(stock.remaining)}`].find(fits) ?? `${credits(stock.remaining)}`;
  }
  // 积分账号里按周期重置的那一种（如 Trae 的月度积分 600）：同样写数量（「600 积分」），但百分比仍有意义——
  // 快用完时带彩点（阈值与 GLM 窗口相同：「🟠96 积分」），不悬停也看得出快没了。混着存量窗口的不算：存量的百分比没有意义，不能拿来染色。
  const periodic = list.every((window) => window.credits === true && window.stock !== true) ? tightest : null;
  if (periodic && Number.isFinite(periodic.remaining)) {
    const unit = copy.creditUnit ?? "";
    const dot = levelDot(periodic.percentRemaining);
    return [`${dot}${credits(periodic.remaining)} ${unit}`, `${dot}${credits(periodic.remaining)}`].find(fits) ?? `${dot}${credits(periodic.remaining)}`;
  }
  const part = (window, gap) => `${levelDot(window.percentRemaining)}${chipName(window, lang)}${gap}${chipPct(window)}`;
  const bare = (window) => `${levelDot(window.percentRemaining)}${chipPct(window)}`;
  // 由宽到窄依次退让：去周窗口的空格 → 去两个空格 → 周窗口只留彩点和数字 → 只留第一个窗口 → 只留最紧窗口的彩点和数字。
  const plain = second ? [
    `${part(first, " ")} ${part(second, " ")}`,
    `${part(first, " ")} ${part(second, "")}`,
    `${part(first, "")} ${part(second, "")}`,
    `${part(first, " ")} ${bare(second)}`,
    part(first, " "),
    part(tightest, " "),
    bare(tightest),
  ] : [part(first, " "), part(first, ""), bare(first)];
  // 最紧的窗口 ≤ 20%、且 24 小时内会重置时，把它距重置的时间写进胶囊（如「🔴5h 0% ↻42m」）：见底时最先想知道的就是「还要等多久」。
  // 更久才重置的（比如周额度见底、还有 5 天）不值得为它挤掉另一个窗口，倒计时去悬停卡片里看。
  // 带倒计时的写法排在前面，由宽到窄；放不下的让给后面的普通写法，所以胶囊不会因为多了倒计时而被截断。
  const timed = tightest.percentRemaining <= 0.2 && Number.isFinite(tightest.resetAt) && tightest.resetAt > now && tightest.resetAt - now < DAY_MS ? `↻${shortDuration(tightest.resetAt - now)}` : null;
  const other = second ? (first === tightest ? second : first) : null;
  const timedCandidates = !timed ? [] : [
    // 倒计时挂在最紧的窗口上：先尽量带着另一个窗口（完整 → 只留彩点和数字），再让它整个让出；
    // 倒计时前留空格的写法放不下时，去掉这个空格再带着另一个窗口试一次
    ...(second ? [`${part(tightest, " ")} ${timed} ${part(other, " ")}`, `${part(tightest, " ")} ${timed} ${bare(other)}`, `${part(tightest, " ")}${timed} ${bare(other)}`] : []),
    `${part(tightest, " ")} ${timed}`,
    `${part(tightest, "")}${timed}`,
    `${bare(tightest)} ${timed}`,
    `${bare(tightest)}${timed}`,
  ];
  // 某个窗口已经用完（如本周额度 0%）：套餐的两个上限同时生效，这个席位现在就是用不了，别的窗口剩多少都谈不上。
  // 这时胶囊只留用完的那个窗口（「🔴周 0%」，24 小时内重置的再带倒计时），不再并排显示「🟢5h 100%」——那会让人以为还能用。
  const blocked = tightest.percentRemaining <= SPENT && second ? [
    ...(timed ? [`${part(tightest, " ")} ${timed}`, `${part(tightest, "")}${timed}`] : []),
    part(tightest, " "),
    bare(tightest),
  ] : [];
  const candidates = switchTo?.label ? [...hintCandidates(tightest, switchTo.label, part, bare, copy), ...plain]
    : blocked.length ? [...blocked, ...timedCandidates, ...plain]
      : timed ? [...timedCandidates, ...plain] : plain;
  return candidates.find(fits) ?? candidates.at(-1);
}

// 余额类来源（DeepSeek、阿里云百炼）的胶囊：直接写余额（「¥0.87」「代金券 ¥269.07」）——余额没有「占周期的百分之几」，平时不带彩色点；
// 低于用户设的提醒线带 🟠、已经是 0 带 🔴（level，见 balanceLevel）。放不下时去掉「代金券 / Voucher」只留金额；彩点比这个字样要紧，
// 所以先去掉字样、最后才去掉彩点。
export function balanceStatusText({ display, level = null, compact = false }, copy) {
  const text = String(display ?? "").trim();
  if (!text) return null;
  const budget = compact ? CHIP_PX * 12 / 13 : CHIP_PX;
  const fits = (candidate) => chipWidth(candidate) <= budget && candidate.length <= STATUS_MAX;
  const dot = level === "empty" ? "🔴" : level === "low" ? "🟠" : "";
  const bare = text.replace(/^(?:代金券|Voucher) /, "");
  const candidates = [...new Set([dot + text, ...(bare !== text ? [dot + bare] : []), text, ...(bare !== text ? [bare] : [])])];
  return candidates.find(fits) ?? candidates.at(-1);
}

// 余额类结果大字上的那个金额：有代金券时是代金券余额（百炼账号真正能花的钱——现金是 0 也不算用完），否则是可用额度。
export const balanceAmount = (result) => {
  const balance = result?.balance;
  const value = balance ? (balance.voucher != null ? balance.voucher : balance.total) : null;
  return Number.isFinite(value) ? value : null;
};

// 余额的提醒级别：已经是 0 永远是 empty；提醒线（用户设置，按来源自己的货币单位，不大于 0 = 不设）以内的才是 low，其余 null。
export function balanceLevel(amount, line) {
  if (!Number.isFinite(amount)) return null;
  if (amount <= 0) return "empty";
  return Number.isFinite(line) && line > 0 && amount <= line ? "low" : null;
}

// GLM Coding Plan 的高峰时段：每周一至周五 14:00–18:00（北京时间），此时按全价扣积分，其余时段按 5 折。个人版与团队版条款相同
// （docs.bigmodel.cn/cn/coding-plan 与 /team，2026-12 查）。按 UTC+8 算，不看本机时区。
export function isGlmPeak(now = Date.now()) {
  const beijing = new Date(now + 8 * 3600_000);
  const day = beijing.getUTCDay();
  const minutes = beijing.getUTCHours() * 60 + beijing.getUTCMinutes();
  return day >= 1 && day <= 5 && minutes >= 14 * 60 && minutes < 18 * 60;
}

export function sessionStatusText({ turns, steps, rate }, copy) {
  const exact = Number.isFinite(steps) && steps > 0 ? String(steps) : null;
  const labels = exact ? [exact, steps >= 1000 ? compact(steps) : null, steps >= 1000 ? compactWhole(steps) : null] : [];
  return fitStatus(copy.sessionCandidates({
    turns: turns == null ? DASH : formatTurns(turns),
    stepLabels: [...new Set(labels.filter(Boolean))],
    rate: rateLabel(rate),
  }));
}

// Token 胶囊：会话总 token（输入 + 输出）与缓存命中率；没有已完成请求时显示占位（同样受宽度预算约束）。
export function tokenStatusText({ totalTokens, cacheHitRate }, copy) {
  if (totalTokens == null) return fitStatus([copy.noTokens]);
  return fitStatus(copy.tokenCandidates({ total: compact(totalTokens), shortTotal: compactWhole(totalTokens), hit: wholePercent(cacheHitRate) }));
}

// 子代理胶囊：个数与合计 token（X tok 只算已完成的子代理请求）。没有子代理时由调用方把胶囊整个隐藏。
export function subagentStatusText({ sessions, totalTokens }, copy) {
  return fitStatus(copy.subagentCandidates({ count: sessions, total: compact(totalTokens), shortTotal: compactWhole(totalTokens) }));
}

// 额度一行：有成功结果的来源各一段（detail 带全部窗口，缺时退回短文案 display），缓存值带 *；备注与 stale 图例是可让出的装饰。
function quotaRow(view, copy, { note = true, legend = true } = {}) {
  const { lang } = copy;
  const shown = (view.quotas ?? []).filter((quota) => quota?.ok && quota.display?.[lang]);
  const remark = note && view.quotaNote ? view.quotaNote : null;
  if (!shown.length) return remark ?? copy.noQuota;
  const text = shown.map((quota) => `${quota.detail?.[lang] ?? quota.display[lang]}${quota.stale ? "*" : ""}`).join(" · ");
  const key = legend && shown.some((quota) => quota.stale) ? ` · ${copy.staleLegend}` : "";
  return text + key + (remark ? ` · ${remark}` : "");
}

// 缓存命中：命中（缓存读取）token 数占输入 token 的比例。
const count = (value) => (Number.isFinite(value) ? compact(value) : DASH);
const hitRate = (value) => `${formatPercent(value)}%`;

// 会话口径：默认只算主对话；并入时把子代理的 token 加进会话，命中率按并入后的输入重算。步数不并入（步 = 主对话请求数）。
// 子代理用量不可用（旧版库）或确实没有子代理时视同关闭：数字与标注都与关闭时一样。
export function sessionScope(snapshot, { includeSubagents = false } = {}) {
  const session = snapshot?.session ?? null;
  const subagents = snapshot?.subagents ?? null;
  if (!session || !includeSubagents || !subagents?.sessions) return { session, subagents, merged: false };
  const input = session.inputTokens + subagents.inputTokens;
  const cacheRead = session.cacheReadTokens + subagents.cacheReadTokens;
  return {
    session: {
      ...session,
      inputTokens: input,
      outputTokens: session.outputTokens + subagents.outputTokens,
      reasoningTokens: session.reasoningTokens + subagents.reasoningTokens,
      cacheReadTokens: cacheRead,
      cacheHitRate: input > 0 ? cacheRead / input : null,
      totalTokens: session.totalTokens + subagents.totalTokens,
    },
    subagents,
    merged: true,
  };
}

// 中文：同一步数写法由宽到窄（数字与「轮 / 步」之间留空格 → 不留 → 连「·」两侧也不留），再换更短的步数写法。
const zhStepForms = ({ turns, steps, rate }) => [
  `${turns} 轮 ${steps} 步 · ${rate} tok/s`, `${turns}轮${steps}步 · ${rate}tok/s`, `${turns}轮${steps}步·${rate}tok/s`,
];

const chinese = {
  lang: "zh",
  sessionCandidates: (view) => [
    ...view.stepLabels.flatMap((steps) => zhStepForms({ ...view, steps })),
    `${view.turns} 轮 · ${view.rate} tok/s`,
    `${view.rate} tok/s`,
  ],
  // 由宽到窄：「命中率」→「命中」→ 去掉数字前的空格；总 token 的小数最后才让出
  tokenCandidates: ({ total, shortTotal, hit }) => [
    `${total} tok · 命中率 ${hit}%`, `${total} tok · 命中 ${hit}%`, `${total} tok · 命中${hit}%`,
    `${shortTotal} tok · 命中 ${hit}%`, `${shortTotal} tok · 命中${hit}%`, `${total} tok`,
  ],
  noTokens: "— tok · 命中率 —%",
  noQuota: "额度 —",
  staleLegend: "*为缓存值",
  open: "点击打开用量面板 →",
  // 建议换席位：席位名、窗口名、那个席位在这个窗口的剩余百分比。不用箭头符号（↷ 没人看得懂），直接写文字。
  // 胶囊里席位名以拉丁字母 / 数字开头时前面留一个空格（「换到 BigModel…」），汉字开头不留（「换到团队」）
  switchSeat: (label, window, left) => `建议换到 ${label}（${window} 剩余 ${left}%）`,
  switchChip: (label) => (/^[A-Za-z0-9]/.test(label) ? `换到 ${label}` : `换到${label}`),
  // 长席位名放不下「换到 X」时的更短说法
  switchChipShort: (label) => (/^[A-Za-z0-9]/.test(label) ? `换 ${label}` : `换${label}`),
  switchChipBare: () => "换席位",
  // 积分存量（不按周期重置的额度）的胶囊：直接写数量
  creditUnit: "积分",
  // 重置一行：↻ 重置 5h 42m 后 · 周 2d 3h 后
  resetLabel: "重置 ",
  resetIn: (gap) => `${gap} 后`,
  resetMark: "↻",
  // 查询失败：认得的错误码翻成能照着做的话
  failed: "查询失败",
  errColon: "：", errOpen: "（", errClose: "）",
  errorHint: (code) => /^http-40[13]$/.test(code) ? "Key 无效或没有权限，到 ZCode 的 provider 设置里检查"
    : code === "http-429" ? "厂商限制了请求频率，稍等再看"
      : /^http-5\d\d$/.test(code) ? "厂商接口暂时出错，稍后再试"
        : code === "timeout" ? "连接超时"
          : code === "network" ? "网络不通，或本机代理拦住了请求"
            : code === "parse" ? "接口返回了认不出的数据，插件可能需要更新"
              : /InvalidAccessKeyId|SignatureDoesNotMatch/.test(code) ? "AccessKey ID 或 Secret 不对，到 设置 → 插件 里检查"
                : /NoPermission|NotAuthorized|Forbidden/.test(code) ? "这个子账号没有只读费用中心权限（AliyunBSSReadOnlyAccess）"
                  : code === "NotApplicable" ? "这个账号不允许子账号查询余额，只能不配这一项"
                    : /AuthSiteFail/.test(code) ? "账号所属站点和接口端点不匹配（国际站账号暂不支持）"
                      : code === "gateway-unreachable" ? "本地网关没有响应：magpie 没有在运行，或网关地址变了" : "",
  // 有新版本：悬停卡片里指向面板上的一键更新；面板与 设置 → 插件 都能更新
  updateAvailable: (version) => `↑ 有新版本 ${version}：点开面板一键更新，或到 设置 → 插件`,
  // 面板里点过「更新」之后：重启 ZCode 才生效
  updatedRestart: (version) => `↑ 已更新到 ${version}：重启 ZCode 后生效`,
  // 胶囊上短暂显示的两句（发现新版本 / 更新完成时各显示一分钟，之后恢复额度）
  updateChip: (version) => `↑ 新版本 ${version}`,
  updatedChip: () => `已更新 重启生效`,
  openTokens: "点击打开 Token 面板 →",
  // 合计行之后是子代理行：只在确有子代理且数据可用时出现；并入时合计行写明口径。
  tokenRows: (view) => [
    `本轮 输入 ${count(view.turn?.inputTokens)} · 输出 ${count(view.turn?.outputTokens)} · 缓存命中 ${count(view.turn?.cacheReadTokens)}（${hitRate(view.turn?.cacheHitRate)}）`,
    `会话 输入 ${count(view.session?.inputTokens)} · 输出 ${count(view.session?.outputTokens)} · 缓存命中 ${count(view.session?.cacheReadTokens)}（${hitRate(view.session?.cacheHitRate)}）`,
    `会话合计${view.merged ? "（含子代理）" : ""} ${count(view.session?.totalTokens)} tok`,
    ...(view.subagents?.sessions > 0 ? [`子代理 ${view.subagents.sessions} 个 · ${count(view.subagents.totalTokens)} tok`] : []),
  ],
  openSubagents: "点击打开子代理面板 →",
  // 由宽到窄：带单位 → 去掉单位并把合计取整 → 「子代理」缩成「子」（这两档各来一遍）
  subagentCandidates: ({ count, total, shortTotal }) => [
    `子代理 ${count} · ${total} tok`, `子代理 ${count} · ${shortTotal}`, `子 ${count} · ${total} tok`, `子 ${count} · ${shortTotal}`,
  ],
  // 子代理胶囊的卡片：个数与步数、输入输出、缓存命中与合计
  subagentRows: (view) => [
    `子代理 ${view.subagents.sessions} 个 · ${view.subagents.requests} 步`,
    `输入 ${count(view.subagents.inputTokens)} · 输出 ${count(view.subagents.outputTokens)} · 思考 ${count(view.subagents.reasoningTokens)}`,
    `缓存命中 ${count(view.subagents.cacheReadTokens)}（${hitRate(view.subagents.cacheHitRate)}） · 合计 ${count(view.subagents.totalTokens)} tok`,
  ],
};

const english = {
  lang: "en",
  // 英文单词长，「N turns N steps · R tok/s」最窄也在 130px 以上，放不进步数；步数在悬停卡片与面板里看。
  sessionCandidates: ({ turns, rate }) => {
    const word = turns === "1" ? "turn" : "turns";
    return [`${turns} ${word} · ${rate} tok/s`, `${rate} tok/s`];
  },
  tokenCandidates: ({ total, shortTotal, hit }) => [`${total} tok · ${hit}% hit`, `${shortTotal} tok · ${hit}% hit`, `${total} tok`],
  noTokens: "— tok · —% hit",
  noQuota: "Quota —",
  staleLegend: "*cached",
  open: "Open usage dashboard →",
  switchSeat: (label, window, left) => `Switch to ${label} (${window} ${left}% left)`,
  switchChip: (label) => `→ ${label}`,
  switchChipShort: (label) => `→ ${label}`,
  switchChipBare: () => "→",
  creditUnit: "credits",
  resetLabel: "Resets ",
  resetIn: (gap) => `in ${gap}`,
  resetMark: "↻",
  failed: "Lookup failed",
  errColon: ": ", errOpen: " (", errClose: ")",
  errorHint: (code) => /^http-40[13]$/.test(code) ? "the key is invalid or not allowed; check the provider settings in ZCode"
    : code === "http-429" ? "the vendor is rate-limiting requests; try again later"
      : /^http-5\d\d$/.test(code) ? "the vendor's API has a temporary problem; try again later"
        : code === "timeout" ? "the request timed out"
          : code === "network" ? "no network, or a local proxy blocked the request"
            : code === "parse" ? "the API returned data the plugin cannot read; the plugin may need an update"
              : /InvalidAccessKeyId|SignatureDoesNotMatch/.test(code) ? "the AccessKey ID or Secret is wrong; check it under Settings → Plugins"
                : /NoPermission|NotAuthorized|Forbidden/.test(code) ? "this RAM user lacks read-only billing access (AliyunBSSReadOnlyAccess)"
                  : code === "NotApplicable" ? "this account does not let a RAM user read the balance; leave this unconfigured"
                    : /AuthSiteFail/.test(code) ? "the account's site does not match the endpoint (international accounts are not supported yet)"
                      : code === "gateway-unreachable" ? "the local gateway did not answer — magpie is not running, or its address changed" : "",
  updateAvailable: (version) => `↑ Version ${version} available: update from the dashboard or Settings → Plugins`,
  updatedRestart: (version) => `↑ Updated to ${version}: restart ZCode to apply`,
  updateChip: (version) => `↑ Update ${version}`,
  updatedChip: () => `Updated · restart`,
  openTokens: "Open token dashboard →",
  tokenRows: (view) => [
    `Turn in ${count(view.turn?.inputTokens)} · out ${count(view.turn?.outputTokens)} · cached ${count(view.turn?.cacheReadTokens)} (${hitRate(view.turn?.cacheHitRate)})`,
    `Session in ${count(view.session?.inputTokens)} · out ${count(view.session?.outputTokens)} · cached ${count(view.session?.cacheReadTokens)} (${hitRate(view.session?.cacheHitRate)})`,
    `${view.merged ? "Session total (incl. subagents)" : "Session total"} ${count(view.session?.totalTokens)} tok`,
    ...(view.subagents?.sessions > 0 ? [`Subagents ${view.subagents.sessions} · ${count(view.subagents.totalTokens)} tok`] : []),
  ],
  openSubagents: "Open subagent panel →",
  subagentCandidates: ({ count, total, shortTotal }) => [`Sub ${count} · ${total} tok`, `Sub ${count} · ${shortTotal}`],
  subagentRows: (view) => [
    `Subagents ${view.subagents.sessions} · ${view.subagents.requests} steps`,
    `In ${count(view.subagents.inputTokens)} · out ${count(view.subagents.outputTokens)} · reasoning ${count(view.subagents.reasoningTokens)}`,
    `Cached ${count(view.subagents.cacheReadTokens)} (${hitRate(view.subagents.cacheHitRate)}) · total ${count(view.subagents.totalTokens)} tok`,
  ],
};

export function pickCopy(locale) {
  return /^zh(?:[-_]|$)/i.test(locale ?? "") ? chinese : english;
}

const fitsCard = (lines, open) => [...lines, "", open].join("\n").length <= TOOLTIP_MAX;

// 卡片 = 数据行 + 空行 + 引导行：候选拿到第一个放得下的布局，都不行就把标题截到刚好放得下。
function composeCard(layouts, headline, open) {
  const chosen = layouts.find((lines) => fitsCard(lines, open)) ?? [headline.slice(0, TOOLTIP_MAX - open.length - 2)];
  return [...chosen, "", open].join("\n");
}

// 「建议换席位」一行：当前席位的某个窗口快用完，另一个席位同一个窗口还剩多少。只是一句提示，切换要在模型选择器里手动做。
function switchRow(suggestion, copy) {
  if (!suggestion?.label) return null;
  const { lang } = copy;
  const window = suggestion.window?.[lang] ?? "";
  const left = wholePercent(suggestion.percentRemaining);
  return copy.switchSeat(suggestion.label, window, left);
}

// 「有新版本」一行；面板里点过更新之后再换成「已更新，重启生效」一行。
const updateRow = (update, copy) => (update?.version ? copy.updateAvailable(update.version) : null);
const restartRow = (updated, copy) => (updated?.version ? copy.updatedRestart(updated.version) : null);

// 「重置」一行：当前席位各窗口距重置还有多久（没有重置时间、或已经过了的窗口不写）。
function resetRow(view, copy, now) {
  const { lang } = copy;
  const parts = (view.quotas ?? []).flatMap((quota) => quota.windows ?? [])
    .filter((window) => Number.isFinite(window?.resetAt) && window.resetAt > now)
    .map((window) => `${window.short?.[lang] ?? window.label?.[lang] ?? ""} ${copy.resetIn(shortDuration(window.resetAt - now, " "))}`);
  return parts.length ? `${copy.resetMark} ${copy.resetLabel}${parts.join(" · ")}` : null;
}

// 会话悬浮卡片：一行当前席位的额度（带各窗口的剩余比例，不写来源名），之后是可选的「建议换席位」「重置」「有新版本 / 已更新待重启」各行，
// 再加空行与引导行。轮次 / 速率 / 首字在面板里看。
// 超过 200 字符时依次让出：新版本行 → 重置行 → 建议行 → 备注 → stale 图例（额度数字始终保留），最后把额度行截到放得下。
export function sessionTooltipText(view, copy, { now = Date.now() } = {}) {
  const quotaLines = [
    quotaRow(view, copy),
    quotaRow(view, copy, { note: false }),
    quotaRow(view, copy, { note: false, legend: false }),
  ];
  const optional = [switchRow(view.switchTo, copy), resetRow(view, copy, now), updateRow(view.updateTo, copy) ?? restartRow(view.updatedTo, copy)].filter(Boolean);
  // 额度行 + 尽量多的可选行（靠前的优先）：找第一个整体放得下的组合
  let chosen = null;
  for (const line of quotaLines) {
    const kept = [];
    for (const extra of optional) if (fitsCard([line, ...kept, extra], copy.open)) kept.push(extra);
    if (fitsCard([line, ...kept], copy.open)) { chosen = [line, ...kept]; break; }
    // 这条额度行自己放得下但一行可选的都带不下：也认，换下一条更短的额度行未必更好
    if (fitsCard([line], copy.open)) { chosen = [line]; break; }
  }
  chosen ??= [quotaLines[2].slice(0, TOOLTIP_MAX - copy.open.length - 2)];
  return composeCard([chosen], chosen[0], copy.open);
}

// Token 卡片：本轮、会话、会话合计；放不下时自下而上让出行。
export function tokenTooltipText(view, copy) {
  const rows = copy.tokenRows(view);
  const ladder = rows.map((_, kept) => rows.slice(0, kept + 1)).reverse();
  return composeCard(ladder, rows[0], copy.openTokens);
}

// 子代理卡片：个数与步数、输入输出、缓存命中与合计。用量库能给出的最大值（计数与每项 token 都到 SQLite 整数上限）实算中文 150、
// 英文 182 字符，到不了 200，所以不需要像 Token 卡片那样逐行让位；只有超出库量级的数值才会触顶，那时 composeCard 的兜底
// 只保留首行与引导行（明细行全部让出）。
export function subagentTooltipText({ subagents }, copy) {
  const rows = copy.subagentRows({ subagents });
  return composeCard([rows], rows[0], copy.openSubagents);
}
