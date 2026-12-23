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

// 额度胶囊（本机补丁 2026-12-23）：当前会话席位的两个窗口，各一个「彩点 + 窗口名 + 空格 + 剩余百分比」，窗口间留一个空格。
// 彩点颜色与面板环形仪表同规则：剩余 ≤5% 红、≤20% 橙、其余绿。宿主只给纯文本（≤40 字符、约 118px），
// 画不了真正的环形仪表，emoji 彩点是唯一不依赖字体的着色办法。
// 宽度实测（无头 Chromium，12px）：一个 emoji 约 16.5px、一个汉字 12px，文字区上限 128px。
// 用户 2026-12-23 选的写法是「🔴5h 100% 🟢周 97%」：两个彩点都保留、名字和数字之间留空格（界面标签不是文章，按可读性来），
// 只有三位数（刚重置的 100%）放不下，那时按「去周窗口的空格 → 去两个空格 → 去窗口名」依次退让。
const levelDot = (ratio) => (!Number.isFinite(ratio) ? "⚪" : ratio <= 0.05 ? "🔴" : ratio <= 0.2 ? "🟠" : "🟢");
// 胶囊文案的真实宽度（无头 Chromium 12px 实测；逐字符相加与整体测量相差 <0.1px）：
// emoji 16.48、汉字 12、% 10.69、空格 3.56、· 2.89；拉丁字母与数字用 ASCII_WIDTHS（微软雅黑，比实测略宽，只会高估）。
// textWidth 对带 emoji 的这段文案估得过大，所以这里单独算。上限用文字区的真实宽度 128px
// （胶囊 160px − 边框 2 − 内边距 12 − 图标 14 − 间距 4）。
const CHIP_PX = 128;
const MEASURED_PX = new Map([[0x25, 10.69], [0x20, 3.56], [0xb7, 2.89], [0x2026, 9.77]]);
function chipWidth(text) {
  let total = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    if (MEASURED_PX.has(code)) total += MEASURED_PX.get(code);
    else if (code >= 32 && code < 128) total += ASCII_WIDTHS[code - 32] / 100;
    else total += code >= 0x1f000 ? 16.48 : 12; // emoji / 其他（汉字等）
  }
  return total;
}
const chipName = (window, lang) => window.short?.[lang] ?? window.label?.[lang] ?? "";
const chipPct = (window) => `${wholePercent(window.percentRemaining)}%`;
const widthOf = (text) => chipWidth(text);

export function quotaStatusText({ windows }, copy) {
  // 窗口对象没有 number / unit 字段（解析时没保留），按总量升序 = 窗口由短到长（5 小时在周之前）。
  const list = (windows ?? []).filter((window) => window?.label && Number.isFinite(window.percentRemaining))
    .sort((a, b) => (a.total ?? Infinity) - (b.total ?? Infinity));
  if (!list.length) return null;
  const { lang } = copy;
  const [first, second] = list;
  const tightest = list.reduce((best, window) => (window.percentRemaining < best.percentRemaining ? window : best), list[0]);
  const fits = (text) => widthOf(text) <= CHIP_PX && text.length <= STATUS_MAX;
  const part = (window, gap) => `${levelDot(window.percentRemaining)}${chipName(window, lang)}${gap}${chipPct(window)}`;
  const bare = (window) => `${levelDot(window.percentRemaining)}${chipPct(window)}`;
  const candidates = second ? [
    `${part(first, " ")} ${part(second, " ")}`,
    `${part(first, " ")} ${part(second, "")}`,
    `${part(first, "")} ${part(second, "")}`,
    `${part(first, " ")} ${bare(second)}`,
    part(first, " "),
    part(tightest, " "),
  ] : [part(first, " "), part(first, ""), bare(first)];
  return candidates.find(fits) ?? candidates.at(-1);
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

// 备注与 stale 图例是可以让出的装饰：放不下时先去备注、再去图例（数值上的 * 保留）。detail 取带全部窗口的长文案。
// showName=false（会话悬浮卡片）时不写来源名：卡片只显示当前会话席位的额度。
function quotaRow(view, copy, { detail = false, note = true, legend = true, showName = true } = {}) {
  const { lang } = copy;
  const shown = (view.quotas ?? []).filter((quota) => quota?.ok && quota.display?.[lang]);
  const remark = note && view.quotaNote ? view.quotaNote : null;
  if (!shown.length) return remark ?? copy.noQuota;
  const text = shown.map((quota) => `${showName && quota.label ? `${quota.label} ` : ""}${detail ? quota.detail?.[lang] ?? quota.display[lang] : quota.display[lang]}${quota.stale ? "*" : ""}`).join(" · ");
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
  openTokens: "点击打开 Token 面板 →",
  sessionRows: (view) => [
    `轮次 ${view.turns} · 本轮 ${view.turnSteps} 步${view.streaming ? " · 生成中" : ""}`,
    `速率 ${formatRate(view.rate)} tok/s · 峰值 ${formatRate(view.peakTps)} · 均速 ${formatRate(view.avgTps)}`,
    `首字 ${formatDuration(view.ttftMs)} · 本轮耗时 ${formatDuration(view.elapsedMs)}`,
    quotaRow(view, chinese, { detail: true }),
  ],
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

// 英文卡片与中文同为 4 行，速率行不带均速。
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
  openTokens: "Open token dashboard →",
  sessionRows: (view) => [
    `Turns ${view.turns} · this turn ${view.turnSteps} steps${view.streaming ? " · generating" : ""}`,
    `Rate ${formatRate(view.rate)} tok/s · peak ${formatRate(view.peakTps)}`,
    `TTFT ${formatDuration(view.ttftMs)} · turn time ${formatDuration(view.elapsedMs)}`,
    quotaRow(view, english, { detail: true }),
  ],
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

// 会话卡片（本机补丁 2026-12-23）：只显示当前会话席位的额度，不写来源名；轮次 / 速率 / 首字留在面板里看。
// 让出顺序：去备注 → 去 stale 图例（额度数字始终保留）。
export function sessionTooltipText(view, copy) {
  const layouts = [
    quotaRow(view, copy, { detail: true, showName: false }),
    quotaRow(view, copy, { detail: true, showName: false, note: false }),
    quotaRow(view, copy, { detail: true, showName: false, note: false, legend: false }),
  ];
  const chosen = layouts.find((lines) => fitsCard([lines], copy.open)) ?? layouts[2].slice(0, TOOLTIP_MAX - copy.open.length - 2);
  return composeCard([[chosen]], chosen, copy.open);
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
