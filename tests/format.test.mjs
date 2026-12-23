import assert from "node:assert/strict";
import { test } from "node:test";
import {
  STATUS_MAX, STATUS_PX, TOOLTIP_MAX, pickCopy, compact, formatRate, formatDuration, formatPercent, sparkBars,
  textWidth, sessionStatusText, tokenStatusText, sessionTooltipText, tokenTooltipText, sessionScope,
  subagentStatusText, subagentTooltipText,
} from "../plugins/zcode-usage-hub/scripts/format.mjs";

const zh = pickCopy("zh-CN");
const en = pickCopy("en-US");

test("pickCopy chooses Chinese only for zh locales", () => {
  assert.equal(zh.lang, "zh");
  assert.equal(pickCopy("zh-TW").lang, "zh");
  assert.equal(en.lang, "en");
  assert.equal(pickCopy(undefined).lang, "en");
});

test("compact numbers keep three significant digits at most", () => {
  assert.equal(compact(999), "999");
  assert.equal(compact(3883), "3.9k");
  assert.equal(compact(1_500_000), "1.5M");
  assert.equal(compact(NaN), "NaN");
});

test("formatRate shows one decimal below a thousand", () => {
  assert.equal(formatRate(null), "—");
  assert.equal(formatRate(43.14), "43.1");
  assert.equal(formatRate(1120), "1.1k");
});

test("formatDuration scales from tenths of a second to hours", () => {
  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(120), "0.1s");
  assert.equal(formatDuration(2204), "2.2s");
  assert.equal(formatDuration(12_300), "12s");
  assert.equal(formatDuration(80_000), "1m20s");
  assert.equal(formatDuration(3_720_000), "1h02m");
});

test("formatDuration carries rounded seconds into minutes and hours", () => {
  assert.equal(formatDuration(119_500), "2m00s");
  assert.equal(formatDuration(3_599_500), "1h00m");
});

test("formatPercent drops a trailing .0 and caps at 100", () => {
  assert.equal(formatPercent(null), "—");
  assert.equal(formatPercent(0.9232), "92.3");
  assert.equal(formatPercent(0.6), "60");
  assert.equal(formatPercent(0.9999), "100");
});

test("sparkBars maps values onto eight levels and keeps gaps", () => {
  assert.equal(sparkBars([100, 400, null]), "▁█—");
  assert.equal(sparkBars([5, 5]), "██");
  assert.equal(sparkBars([]), "");
});

test("textWidth never underestimates and stays within 1% above what Chromium renders in the host font stack", () => {
  // 实测值来自无头 Chromium 复刻的宿主胶囊（字体栈 ui-sans-serif, system-ui；中文 Windows 上拉丁字符也是微软雅黑），12px。
  const samples = [["1 轮 67 步 · 130 tok/s", 119.64], ["1轮67步 · 130tok/s", 105.44], ["6.4M tok · 命中率 99%", 125.06], ["6.4M tok · 命中 99%", 113.06],
    ["8 轮 444 步 · 183 tok/s", 126.67], ["115.4M tok · 命中 98%", 127.14], ["11轮384步 · 103tok/s", 119.52], ["37轮3959步 · 109tok/s", 126.55],
    ["— tok · 命中率 —%", 108.23], ["— tok · —% hit", 87.28], ["— 轮 · — tok/s", 84.23], ["0 tok", 29.13], ["11 turns · 103 tok/s", 110.88],
    ["1 turn 67 steps · 130 tok/s", 149.41], ["1 turn · 130 tok/s", 98.28], ["999.9M tok · 命中 100%", 134.19], ["1B tok · 命中 100%", 105.98],
    ["999.9k tok · 100% hit", 120.05], ["999 turns · 999.9 tok/s", 127.83], ["12轮345步 · 67tok/s", 112.47], ["12轮3456步 · 67tok/s", 119.52],
    ["轮3 · 64.2tok/s · 首字2.7s · ¥0.61", 179.78]];
  for (const [text, measured] of samples) {
    assert.ok(textWidth(text) >= measured && textWidth(text) <= measured * 1.01, `${text}: ${textWidth(text)} vs ${measured}`);
  }
});

test("the chip budget fits the host's 128px text box at the default font and one step above", () => {
  // 宿主文字区用无头 Chromium 实测为 128px（160 − 2px 边框 − 12px 内边距 − 14px 图标 − 4px 间距），界面字号调大后也不再变宽。
  const BOX = 128;
  assert.ok(BOX - STATUS_PX >= 8, `默认字号（文字 12px）下至少留 8px：${STATUS_PX}`);
  assert.ok(STATUS_PX * 13 / 12 <= BOX, `界面字号调到 15px（文字 13px）时也必须放得下：${STATUS_PX}`);
});

test("textWidth treats control characters as one em instead of returning NaN", () => {
  assert.ok(Number.isFinite(textWidth("a\nb\tc")));
});

test("the session chip shows turns, steps and a rounded rate within the width budget", () => {
  assert.equal(sessionStatusText({ turns: 1, steps: 67, rate: 130.4 }, zh), "1轮67步 · 130tok/s");
  assert.equal(sessionStatusText({ turns: 1, steps: 67, rate: 130.4 }, en), "1 turn · 130 tok/s");
  assert.equal(sessionStatusText({ turns: 3, steps: 0, rate: 64.2 }, zh), "3 轮 · 64 tok/s");
  assert.equal(sessionStatusText({ turns: 3, steps: 0, rate: 64.2 }, en), "3 turns · 64 tok/s");
  assert.equal(sessionStatusText({ turns: 999, steps: 9999, rate: 999 }, zh), "999 轮 · 999 tok/s");
  assert.equal(sessionStatusText({ turns: 12, steps: 345, rate: 8.46 }, zh), "12轮345步 · 8.5tok/s");
  // 位数一多就先去掉数字间的空格，再去掉「·」两侧的空格；上千步再改用 k 记法（先三位有效数字、后取整）。尽量不丢步数
  assert.equal(sessionStatusText({ turns: 8, steps: 444, rate: 183.4 }, zh), "8轮444步 · 183tok/s");
  assert.equal(sessionStatusText({ turns: 11, steps: 384, rate: 91.6 }, zh), "11轮384步 · 92tok/s");
  assert.equal(sessionStatusText({ turns: 11, steps: 384, rate: 103.4 }, zh), "11轮384步·103tok/s");
  assert.equal(sessionStatusText({ turns: 37, steps: 1234, rate: 109.2 }, zh), "37轮1.2k步·109tok/s");
  assert.equal(sessionStatusText({ turns: 37, steps: 3959, rate: 109.2 }, zh), "37轮4k步 · 109tok/s");
  assert.equal(sessionStatusText({ turns: 37, steps: 12_345, rate: 109.2 }, zh), "37轮12k步·109tok/s");
  assert.equal(sessionStatusText({ turns: 1234, steps: 1_234_567, rate: 999.9 }, zh), "1234轮1M步·1ktok/s");
  // 速率取整后进位到千位时和 1000 一样走紧凑写法，不出现「1000 tok/s」
  assert.equal(sessionStatusText({ turns: 3, steps: 0, rate: 999.4 }, zh), "3 轮 · 999 tok/s");
  assert.equal(sessionStatusText({ turns: 3, steps: 0, rate: 999.6 }, zh), "3 轮 · 1k tok/s");
  // 连 k 记法都放不下时才省略步数
  assert.equal(sessionStatusText({ turns: 99999, steps: 123_456_789, rate: 999 }, zh), "99999 轮 · 999 tok/s");
  assert.equal(sessionStatusText({ turns: 3, steps: 0, rate: 1120 }, zh), "3 轮 · 1.1k tok/s");
  assert.equal(sessionStatusText({ turns: null, steps: null, rate: null }, zh), "— 轮 · — tok/s");
});

test("the token chip shows total tokens and the cache hit rate, shortening only when needed", () => {
  assert.equal(tokenStatusText({ totalTokens: 6_400_000, cacheHitRate: 0.99 }, zh), "6.4M tok · 命中 99%");
  assert.equal(tokenStatusText({ totalTokens: 6_400_000, cacheHitRate: 0.99 }, en), "6.4M tok · 99% hit");
  // 总量大时先让出「命中率」与数字前的空格，再让出小数；命中率不丢
  assert.equal(tokenStatusText({ totalTokens: 22_545_900, cacheHitRate: 0.956 }, zh), "22.5M tok · 命中96%");
  assert.equal(tokenStatusText({ totalTokens: 115_400_000, cacheHitRate: 0.98 }, zh), "115M tok · 命中 98%");
  assert.equal(tokenStatusText({ totalTokens: 999_900_000, cacheHitRate: 1 }, zh), "1B tok · 命中 100%");
  assert.equal(tokenStatusText({ totalTokens: 999_900_000, cacheHitRate: 1 }, en), "1B tok · 100% hit");
  assert.equal(tokenStatusText({ totalTokens: null, cacheHitRate: null }, zh), "— tok · 命中率 —%");
});

test("the no-token placeholder also goes through the width budget", () => {
  const verbose = { ...zh, noTokens: "—".repeat(50) };
  const text = tokenStatusText({ totalTokens: null, cacheHitRate: null }, verbose);
  assert.ok(text.length <= STATUS_MAX && textWidth(text) <= STATUS_PX, text);
});

test("even absurd numbers produce a chip that fits", () => {
  for (const copy of [zh, en]) {
    for (const rate of [1e15, 1e21, 1e100]) {
      const text = sessionStatusText({ turns: 99999, steps: 999_999_999, rate }, copy);
      assert.ok(text.length <= STATUS_MAX && textWidth(text) <= STATUS_PX, `${copy.lang}: ${text}`);
    }
  }
});

test("no input makes a chip exceed the width budget or the host's 40 characters", () => {
  const inputs = [0, 1, 9, 10, 99, 100, 999, 1000, 9999, 123456, 999_900_000];
  for (const copy of [zh, en]) for (const turns of inputs) for (const steps of inputs) for (const rate of [...inputs, 4.99, 9.95, null]) {
    const text = sessionStatusText({ turns, steps, rate }, copy);
    assert.ok(textWidth(text) <= STATUS_PX && text.length <= STATUS_MAX, `${copy.lang}: ${text}`);
  }
  for (const copy of [zh, en]) for (const total of [...inputs, null]) for (const hit of [0, 0.004, 0.995, 1, null]) {
    const text = tokenStatusText({ totalTokens: total, cacheHitRate: hit }, copy);
    assert.ok(textWidth(text) <= STATUS_PX && text.length <= STATUS_MAX, `${copy.lang}: ${text}`);
  }
});

const sessionView = {
  turns: 3, turnSteps: 2, streaming: false, rate: 43.1, peakTps: 60.2, avgTps: 45, ttftMs: 2204, elapsedMs: 72_000,
  quotas: [{
    ok: true, label: "DeepSeek", display: { zh: "¥0.61", en: "¥0.61" }, stale: false,
    detail: { zh: "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）", en: "Balance ¥0.61 (topped up ¥0.61 · granted ¥0.00)" },
  }],
  quotaNote: null,
};
const tokenView = {
  turn: { inputTokens: 7758, outputTokens: 3883, cacheReadTokens: 7000, cacheHitRate: 7000 / 7758 },
  session: { inputTokens: 50_000, outputTokens: 20_000, cacheReadTokens: 45_000, cacheHitRate: 0.9, totalTokens: 70_000 },
};

test("the session card shows turns, steps, rate, timing and the full quota text", () => {
  assert.equal(sessionTooltipText(sessionView, zh), [
    "轮次 3 · 本轮 2 步", "速率 43.1 tok/s · 峰值 60.2 · 均速 45.0", "首字 2.2s · 本轮耗时 1m12s", "DeepSeek 余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）", "", "点击打开用量面板 →",
  ].join("\n"));
  assert.equal(sessionTooltipText(sessionView, en), [
    "Turns 3 · this turn 2 steps", "Rate 43.1 tok/s · peak 60.2", "TTFT 2.2s · turn time 1m12s", "DeepSeek Balance ¥0.61 (topped up ¥0.61 · granted ¥0.00)", "", "Open usage dashboard →",
  ].join("\n"));
  assert.match(sessionTooltipText({ ...sessionView, streaming: true }, zh), /^轮次 3 · 本轮 2 步 · 生成中\n/);
});

test("the session card gives up the long quota text, then the note and legend, before any data row", () => {
  // detail 人为加长到放不下，逼出「长文案 → 短文案」这一级
  const quotas = [{
    ok: true, label: "GLM Coding Plan", display: { zh: "5h余90%", en: "5h 90% left" }, stale: true,
    detail: {
      zh: "5小时窗口 剩余90%（2 小时 13 分钟后重置）· 本周窗口 剩余15%（3 天 2 小时后重置）· 月度窗口 剩余60%（12 天后重置）· 额外说明文字用于测试",
      en: "5-hour window 90% left (resets in 2h 13m) · weekly window 15% left (resets in 3d 2h) · monthly window 60% left · extra text for testing",
    },
  }];
  const wide = { ...sessionView, turns: 12345, turnSteps: 9999, ttftMs: 3_599_000, elapsedMs: 3_599_000, rate: 999.9, peakTps: 999.9, avgTps: 999.9, quotas, quotaNote: null };
  const text = sessionTooltipText(wide, zh);
  assert.ok(text.split("\n").length === 6, text);
  assert.match(text, /\nGLM Coding Plan 5h余90%\* · \*为缓存值\n\n点击打开用量面板 →$/);
});

test("a quota result without detail falls back to its short text", () => {
  const quotas = [{ ok: true, label: "DeepSeek", display: { zh: "¥0.61", en: "¥0.61" } }];
  assert.match(sessionTooltipText({ ...sessionView, quotas }, zh), /\nDeepSeek ¥0\.61\n\n点击打开用量面板 →$/);
});

test("the session card never exceeds 200 characters and keeps its row count while streaming", () => {
  const extreme = {
    turns: 99999, turnSteps: 99999, ttftMs: 3_700_000, elapsedMs: 3_700_000, rate: 999.9, peakTps: 999.9, avgTps: 999.9,
    quotas: [{
      ok: true, label: "GLM Coding Plan", display: { zh: "5h余90%", en: "5h 90% left" }, stale: true,
      detail: { zh: "5小时 剩余90% · 本周 剩余15%", en: "5-hour window 65% left · weekly 15% left" },
    }],
    quotaNote: "当前 provider（new-provider-6）没有额度接口，面板里可查看其它已配置的额度来源与重置时间",
  };
  for (const copy of [zh, en]) {
    const idle = sessionTooltipText({ ...extreme, streaming: false }, copy);
    const busy = sessionTooltipText({ ...extreme, streaming: true }, copy);
    assert.ok(busy.length <= TOOLTIP_MAX && idle.length <= TOOLTIP_MAX, busy);
    assert.equal(busy.split("\n").length, idle.split("\n").length);
    assert.ok(busy.split("\n").length >= 5, busy);
  }
});

test("the token card shows turn and session tokens with the session total", () => {
  assert.equal(tokenTooltipText(tokenView, zh), [
    "本轮 输入 7.8k · 输出 3.9k · 缓存命中 7k（90.2%）", "会话 输入 50k · 输出 20k · 缓存命中 45k（90%）", "会话合计 70k tok", "", "点击打开 Token 面板 →",
  ].join("\n"));
  assert.equal(tokenTooltipText(tokenView, en), [
    "Turn in 7.8k · out 3.9k · cached 7k (90.2%)", "Session in 50k · out 20k · cached 45k (90%)", "Session total 70k tok", "", "Open token dashboard →",
  ].join("\n"));
});

test("the token card falls back to dashes and always fits", () => {
  assert.equal(tokenTooltipText({ turn: null, session: null }, zh), [
    "本轮 输入 — · 输出 — · 缓存命中 —（—%）", "会话 输入 — · 输出 — · 缓存命中 —（—%）", "会话合计 — tok", "", "点击打开 Token 面板 →",
  ].join("\n"));
  const huge = {
    turn: { inputTokens: 123_456_789, outputTokens: 98_765_432, cacheReadTokens: 123_456_789, cacheHitRate: 0.9999 },
    session: { inputTokens: 987_654_321_987, outputTokens: 987_654_321, cacheReadTokens: 987_654_321_987, cacheHitRate: 0.9999, totalTokens: 987_654_321_987 },
    subagents: { sessions: 999, totalTokens: 1e15 }, merged: true,
  };
  for (const copy of [zh, en]) {
    const text = tokenTooltipText(huge, copy);
    assert.ok(text.length <= TOOLTIP_MAX, text);
    assert.match(text, /^(Turn|本轮) /);
  }
  assert.ok(tokenTooltipText(huge, en).endsWith("\n\nOpen token dashboard →"));
});

const scopeSnapshot = {
  session: { requests: 10, inputTokens: 1000, outputTokens: 100, reasoningTokens: 40, cacheReadTokens: 900, cacheHitRate: 0.9, totalTokens: 1100 },
  subagents: { sessions: 2, requests: 3, inputTokens: 6000, outputTokens: 360, reasoningTokens: 10, cacheReadTokens: 4000, cacheHitRate: 2 / 3, totalTokens: 6360 },
};

test("sessionScope merges subagent tokens only when asked", () => {
  assert.deepEqual(sessionScope(scopeSnapshot), { session: scopeSnapshot.session, subagents: scopeSnapshot.subagents, merged: false });
  const merged = sessionScope(scopeSnapshot, { includeSubagents: true });
  assert.equal(merged.merged, true);
  // 只并入 token；步数仍是主对话请求数
  assert.deepEqual(merged.session, { requests: 10, inputTokens: 7000, outputTokens: 460, reasoningTokens: 50, cacheReadTokens: 4900, cacheHitRate: 0.7, totalTokens: 7460 });
  // 子代理用量不可用（旧版库）时视同关闭
  assert.deepEqual(sessionScope({ ...scopeSnapshot, subagents: null }, { includeSubagents: true }), { session: scopeSnapshot.session, subagents: null, merged: false });
  // 数据可用但确实没有子代理：没有什么可并入，与关闭时完全一样，不标「含子代理」
  const none = { sessions: 0, requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheHitRate: null, totalTokens: 0 };
  assert.deepEqual(sessionScope({ ...scopeSnapshot, subagents: none }, { includeSubagents: true }), { session: scopeSnapshot.session, subagents: none, merged: false });
  assert.deepEqual(sessionScope(null, { includeSubagents: true }), { session: null, subagents: null, merged: false });
});

test("the token card lists subagents once they exist, in both languages", () => {
  const view = { turn: null, session: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 900, cacheHitRate: 0.9, totalTokens: 1100 },
    subagents: { sessions: 2, totalTokens: 6360 }, merged: false };
  const card = tokenTooltipText(view, zh);
  assert.equal(card.split("\n").slice(2).join("\n"), "会话合计 1.1k tok\n子代理 2 个 · 6.4k tok\n\n点击打开 Token 面板 →");
  assert.equal(tokenTooltipText(view, en).split("\n")[3], "Subagents 2 · 6.4k tok");
  // 没有子代理、或数据不可用时不占行
  for (const subagents of [{ sessions: 0, totalTokens: 0 }, null, undefined]) {
    assert.equal(tokenTooltipText({ ...view, subagents }, zh).split("\n").length, 5);
  }
  // 并入时合计行写明口径
  const scoped = sessionScope(scopeSnapshot, { includeSubagents: true });
  const mergedView = { turn: null, ...scoped };
  assert.equal(tokenTooltipText(mergedView, zh).split("\n").slice(2, 4).join("\n"), "会话合计（含子代理） 7.5k tok\n子代理 2 个 · 6.4k tok");
  assert.equal(tokenTooltipText(mergedView, en).split("\n").slice(2, 4).join("\n"), "Session total (incl. subagents) 7.5k tok\nSubagents 2 · 6.4k tok");
  // 胶囊文字按同一口径取数
  assert.equal(tokenStatusText({ totalTokens: scoped.session.totalTokens, cacheHitRate: scoped.session.cacheHitRate }, zh), "7.5k tok · 命中 70%");
});

test("the subagent chip names the count and the tokens within the chip budget", () => {
  const view = { sessions: 4, totalTokens: 27_616_927 };
  assert.equal(subagentStatusText(view, zh), "子代理 4 · 27.6M tok");
  assert.equal(subagentStatusText(view, en), "Sub 4 · 27.6M tok");
  // 三位数的个数放不下带单位的写法（实算：「子代理 128 · 123.5M tok」135.86px、「Sub 128 · 123.5M tok」121.89px，都超过 118）：让出单位，保住「子代理」
  const many = { sessions: 128, totalTokens: 123_456_789 };
  assert.equal(subagentStatusText(many, zh), "子代理 128 · 123M");
  assert.equal(subagentStatusText(many, en), "Sub 128 · 123M");
  for (const copy of [zh, en]) {
    for (const text of [subagentStatusText(many, copy), subagentStatusText({ sessions: 999, totalTokens: 1.2e12 }, copy)]) {
      assert.ok(text.length <= STATUS_MAX && textWidth(text) <= STATUS_PX, text);
    }
  }
});

test("the subagent hover card lists steps and tokens and always fits", () => {
  const subagents = { sessions: 4, requests: 195, inputTokens: 2_600_000, outputTokens: 500_000, reasoningTokens: 0,
    cacheReadTokens: 2_400_000, cacheHitRate: 2_400_000 / 2_600_000, totalTokens: 3_100_000 };
  assert.equal(subagentTooltipText({ subagents }, zh), [
    "子代理 4 个 · 195 步", "输入 2.6M · 输出 500k · 思考 0", "缓存命中 2.4M（92.3%） · 合计 3.1M tok", "", "点击打开子代理面板 →",
  ].join("\n"));
  const english = subagentTooltipText({ subagents }, en).split("\n");
  assert.equal(english[0], "Subagents 4 · 195 steps");
  assert.equal(english.at(-1), "Open subagent panel →");
  // 超出用量库量级的数值：英文卡片在 token 到 1e28 时先触顶。触顶后兜底只保留首行与引导行（丢掉全部明细行），仍不超过上限
  const beyond = { sessions: 1e6, requests: 1e6, inputTokens: 1e30, outputTokens: 1e30, reasoningTokens: 1e30,
    cacheReadTokens: 1e30, cacheHitRate: 0.9999, totalTokens: 1e30 };
  for (const [copy, headline] of [[zh, "子代理 1000000 个 · 1000000 步"], [en, "Subagents 1000000 · 1000000 steps"]]) {
    const card = subagentTooltipText({ subagents: beyond }, copy).split("\n");
    assert.equal(card.length, 3);
    assert.equal(card[0], headline);
    assert.equal(card.at(-1), copy.openSubagents);
  }
  // 用量库能给出的最大值：计数与每项 token 都到 SQLite 整数上限（实算中文 150、英文 182 字符），三行仍然全放得下——
  // 这张卡片在库能产生的数值范围内用不到逐行让位
  const int64 = 9_223_372_036_854_775_807;
  const largest = { sessions: int64, requests: int64, inputTokens: int64, outputTokens: int64, reasoningTokens: int64, cacheReadTokens: int64,
    cacheHitRate: 0.9999, totalTokens: int64 };
  for (const copy of [zh, en]) assert.equal(subagentTooltipText({ subagents: largest }, copy).split("\n").length, 5);
});

test("the subagent chip and card hold the host limits at absurd values", () => {
  // 三位数的个数配各量级的合计、个数本身离谱、NaN / Infinity / 超出常规量级的合计：都不超过 40 字符与 118px，卡片不超过 200 字符
  const counts = [1, 100, 128, 999, 1e6, Number.MAX_SAFE_INTEGER, 9_223_372_036_854_775_807];
  const totals = [0, 1.2e12, 9.2e18, 1e21, 1e30, 1e100, Number.MAX_VALUE, NaN, Infinity];
  for (const copy of [zh, en]) {
    for (const sessions of counts) {
      for (const totalTokens of totals) {
        const text = subagentStatusText({ sessions, totalTokens }, copy);
        assert.ok(text.length <= STATUS_MAX && textWidth(text) <= STATUS_PX, text);
        const card = subagentTooltipText({ subagents: { sessions, requests: sessions, inputTokens: totalTokens, outputTokens: totalTokens,
          reasoningTokens: totalTokens, cacheReadTokens: totalTokens, cacheHitRate: 0.9999, totalTokens } }, copy);
        assert.ok(card.length <= TOOLTIP_MAX, card);
      }
    }
  }
  // 三位数的个数配上万亿级的合计：带单位的写法刚好还放得下（实算 117.07px）
  assert.equal(subagentStatusText({ sessions: 128, totalTokens: 1.2e12 }, zh), "子代理 128 · 1.2T tok");
});
