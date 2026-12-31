import assert from "node:assert/strict";
import { test } from "node:test";
import {
  STATUS_MAX, STATUS_PX, TOOLTIP_MAX, CHIP_PX, pickCopy, compact, formatRate, formatDuration, formatPercent, sparkBars,
  textWidth, chipWidth, levelDot, quotaStatusText, sessionStatusText, tokenStatusText, sessionTooltipText, tokenTooltipText, sessionScope,
  subagentStatusText, subagentTooltipText, shortDuration, failureText,
  balanceStatusText, balanceAmount, balanceLevel, isGlmPeak,
} from "../plugins/zcode-usage-meter/scripts/format.mjs";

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
    ok: true, label: "BigModel Coding Plan 2", display: { zh: "周余91%", en: "wk 91% left" },
    detail: { zh: "5小时 剩余62% · 本周 剩余91%", en: "5-hour 62% left · weekly 91% left" },
  }],
  quotaNote: null,
};
const tokenView = {
  turn: { inputTokens: 7758, outputTokens: 3883, cacheReadTokens: 7000, cacheHitRate: 7000 / 7758 },
  session: { inputTokens: 50_000, outputTokens: 20_000, cacheReadTokens: 45_000, cacheHitRate: 0.9, totalTokens: 70_000 },
};

// ── 额度胶囊 ──
// 窗口按解析结果的形状给：label 全名、short 短名（胶囊用）、剩余比例、总量（决定先后）。
const window = (name, percentRemaining, total) => ({
  label: { zh: name === "周" ? "本周" : name === "5h" ? "5小时" : name, en: name === "周" ? "weekly" : name === "5h" ? "5-hour" : name },
  short: { zh: name, en: name === "周" ? "wk" : name },
  percentRemaining, total,
});
// 一个席位的两个窗口，故意按「周在前」给：胶囊要按窗口由短到长排。
const seat = (five = 0.62, weekly = 0.913) => [window("周", weekly, 10000), window("5h", five, 2000)];

test("the quota chip shows the seat's two shortest windows as a coloured dot, a short name and the percent left", () => {
  assert.equal(quotaStatusText({ windows: seat() }, zh), "🟢5h 62% 🟢周 91%");
  assert.equal(quotaStatusText({ windows: seat() }, en), "🟢5h 62% 🟢wk 91%");
  // 只有一个窗口时就只显示它；三个窗口只取最短的两个
  assert.equal(quotaStatusText({ windows: [window("5h", 0.62, 2000)] }, zh), "🟢5h 62%");
  assert.equal(quotaStatusText({ windows: [window("月", 0.5, 40000), ...seat()] }, zh), "🟢5h 62% 🟢周 91%");
  // 没有窗口（余额类来源、没解析出来）就没有胶囊文案，由调用方退回轮数写法
  assert.equal(quotaStatusText({ windows: [] }, zh), null);
  assert.equal(quotaStatusText({ windows: null }, zh), null);
  assert.equal(quotaStatusText({ windows: [{ label: { zh: "本周" }, percentRemaining: NaN }] }, zh), null);
});

test("the dot is green above 20% left, orange up to 20% and red up to 5%, like the panel's gauges", () => {
  assert.equal(levelDot(0.201), "🟢");
  assert.equal(levelDot(0.2), "🟠");
  assert.equal(levelDot(0.051), "🟠");
  assert.equal(levelDot(0.05), "🔴");
  assert.equal(levelDot(0), "🔴");
  assert.equal(levelDot(NaN), "⚪");
  assert.equal(quotaStatusText({ windows: [window("5h", 0.03, 2000), window("周", 0.15, 10000)] }, zh), "🔴5h 3% 🟠周 15%");
});

test("the quota chip gives up the weekly gap, then both gaps, then the weekly name, only when it must", () => {
  const chip = (five, weekly, copy = zh) => quotaStatusText({ windows: [window("5h", five, 2000), window("周", weekly, 10000)] }, copy);
  // 两位数：中英文都放得下带空格的写法
  assert.equal(chip(0.62, 0.913), "🟢5h 62% 🟢周 91%");
  assert.equal(chip(0.62, 0.913, en), "🟢5h 62% 🟢wk 91%");
  // 5 小时窗口刚重置（三位数）：先去掉周窗口的空格
  assert.equal(chip(1, 0.97), "🟢5h 100% 🟢周97%");
  // 英文的 wk 比汉字宽：带一个三位数时连两个空格都要去掉
  assert.equal(chip(1, 0.97, en), "🟢5h100% 🟢wk97%");
  // 两个三位数：周窗口只留彩点和数字
  assert.equal(chip(1, 1), "🟢5h 100% 🟢100%");
});

test("the compact chip fits users who enlarged the interface font", () => {
  // 界面字号调大一档后文字是 13px 而文字区不变：紧凑写法按 13px 的宽度选档，中英文落到的那一档不同
  assert.equal(quotaStatusText({ windows: seat(), compact: true }, zh), "🟢5h 62% 🟢周91%");
  // 英文更宽（wk、更长的空格后的数字）：两个空格都去掉还差一点，周窗口只留彩点和数字
  assert.equal(quotaStatusText({ windows: seat(), compact: true }, en), "🟢5h 62% 🟢91%");
  // 一个窗口时带空格的写法本来就放得下，不用收紧
  assert.equal(quotaStatusText({ windows: [window("5h", 0.62, 2000)], compact: true }, zh), "🟢5h 62%");
  for (const copy of [zh, en]) {
    for (let step = 0; step <= 20; step++) {
      const text = quotaStatusText({ windows: seat(step / 20, (20 - step) / 20), compact: true }, copy);
      assert.ok(chipWidth(text) * 13 / 12 <= 128, `${copy.lang}: ${text} at 13px (${(chipWidth(text) * 13 / 12).toFixed(2)}px)`);
    }
  }
});

test("chipWidth matches what Chromium renders for the chip's characters", () => {
  // 12px 实测：emoji 16.48、汉字 12、% 10.69、空格 3.56
  assert.equal(chipWidth("🟢"), 16.48);
  assert.equal(chipWidth("周"), 12);
  assert.equal(chipWidth("%"), 10.69);
  assert.equal(chipWidth(" "), 3.56);
  assert.ok(Math.abs(chipWidth("🟢5h 62% 🟢周 91%") - 119.67) < 0.02, String(chipWidth("🟢5h 62% 🟢周 91%")));
  // textWidth 把 emoji 当 12px 的未知字符算，会低估带彩点的文案：所以额度胶囊不用它
  assert.ok(textWidth("🟢5h 62% 🟢周 91%") < chipWidth("🟢5h 62% 🟢周 91%"));
});

test("the quota chip budget leaves a margin inside the host's 128px text box", () => {
  // 宽度是按一种字体实测的；别的平台 / 字体可能略宽，预算比文字区窄 2px，免得刚好卡在边上被截成「…」
  assert.equal(CHIP_PX, 128 - 2);
});

test("no percentages make a quota chip exceed the budget, whatever the window names", () => {
  const names = ["5h", "周", "TOKENS_LIMIT", "u6×2", "SOME_VERY_LONG_WINDOW_NAME"];
  for (const copy of [zh, en]) {
    for (let step = 0; step <= 20; step++) {
      const five = step / 20, weekly = (20 - step) / 20;
      for (const [a, b] of [["5h", "周"], ["5h", "月"], ["TOKENS_LIMIT", "SOME_LIMIT"], [names[4], names[3]]]) {
        for (const compact of [false, true]) {
          const text = quotaStatusText({ windows: [window(a, five, 2000), window(b, weekly, 10000)], compact }, copy);
          assert.ok(text.length <= STATUS_MAX && chipWidth(text) <= CHIP_PX, `${copy.lang}: ${text} (${chipWidth(text).toFixed(2)}px)`);
        }
      }
    }
  }
  // 窗口名长到连一个窗口都放不下：退到只剩最紧窗口的彩点和数字，仍然放得下
  assert.equal(quotaStatusText({ windows: [window("SOME_VERY_LONG_WINDOW_NAME", 0.15, 1), window("周", 0.9, 2)] }, zh), "🟠15%");
});

test("a switch suggestion is written into the chip itself, so it shows without hovering", () => {
  const low = [window("5h", 0.12, 2000), window("周", 0.9, 10000)];
  // 只留卡住人的那个窗口，后面接「换到 席位名」——用文字而不是箭头符号（↷ 没人看得懂）；周窗口让位（悬停卡片里仍然有）
  assert.equal(quotaStatusText({ windows: low, switchTo: { label: "团队" } }, zh), "🟠5h 12% 换到团队");
  assert.equal(quotaStatusText({ windows: low, switchTo: { label: "Team B" } }, en), "🟠5h 12% → Team B");
  // 卡住的是周窗口时带的就是周窗口
  assert.equal(quotaStatusText({ windows: [window("5h", 0.8, 2000), window("周", 0.1, 10000)], switchTo: { label: "团队" } }, zh), "🟠周 10% 换到团队");
  // 席位名长：「换到 X」放不下，让出窗口名、改用更短的「换 X」（英文还是箭头），名字先逐个词往后截
  const long = { label: "BigModel Coding Plan 2" };
  assert.equal(quotaStatusText({ windows: low, switchTo: long }, zh), "🟠12% 换 BigModel…");
  assert.equal(quotaStatusText({ windows: low, switchTo: long }, en), "🟠12% → BigModel…");
  // 紧凑写法（界面字号调大）下连截短的名字也放不下：只剩「换席位」，窗口名回来
  assert.equal(quotaStatusText({ windows: low, switchTo: long, compact: true }, zh), "🟠5h 12% 换席位");
  assert.equal(quotaStatusText({ windows: low, switchTo: long, compact: true }, en), "🟠5h 12% →");
  // 不带空格的长席位名截到 4 个字（「换到」放不下，用「换」）
  assert.equal(quotaStatusText({ windows: low, switchTo: { label: "团队编程套餐二号" } }, zh), "🟠12% 换团队编程…");
  // 席位名缺失、或没有建议：退回普通的额度写法
  assert.equal(quotaStatusText({ windows: low, switchTo: {} }, zh), "🟠5h 12% 🟢周 90%");
  assert.equal(quotaStatusText({ windows: low, switchTo: null }, zh), "🟠5h 12% 🟢周 90%");
  assert.equal(quotaStatusText({ windows: low }, zh), "🟠5h 12% 🟢周 90%");
  // 窗口名再长也不会超出宽度预算
  for (const compact of [false, true]) {
    const text = quotaStatusText({ windows: [window("SOME_VERY_LONG_WINDOW_NAME", 0.1, 1), window("周", 0.9, 2)], switchTo: long, compact }, zh);
    assert.ok(chipWidth(text) <= (compact ? CHIP_PX * 12 / 13 : CHIP_PX), text);
    assert.match(text, /换到|换 |换席位/);
  }
});

test("the one-minute chip messages fit the status budget in both languages", () => {
  // 发现新版本 / 更新完成时，胶囊的文字短暂换成这两句（之后恢复额度）
  for (const [copy, update, updated] of [[zh, "↑ 新版本 1.2.0", "已更新 重启生效"], [en, "↑ Update 1.2.0", "Updated · restart"]]) {
    assert.equal(copy.updateChip("1.2.0"), update);
    assert.equal(copy.updatedChip(), updated);
    for (const text of [update, updated]) {
      assert.ok(text.length <= STATUS_MAX, text);
      assert.ok(textWidth(text) <= STATUS_PX, `${text} (${textWidth(text)}px)`);
    }
  }
});

test("shortDuration is compact, zero-pads minutes and marks under a minute", () => {
  assert.deepEqual([30_000, 60_000, 42 * 60_000, 65 * 60_000, 27 * 3_600_000, 48 * 3_600_000, NaN, -1].map((ms) => shortDuration(ms)), ["<1m", "1m", "42m", "1h05m", "1d3h", "2d", null, null]);
  // gap 是天数与小时之间的间隔（悬停卡片里留空格，胶囊里不留）
  assert.equal(shortDuration(27 * 3_600_000, " "), "1d 3h");
  assert.equal(shortDuration(48 * 3_600_000, " "), "2d");
});

test("credits that never reset are shown as a number of credits, with no coloured dot and no percentage", () => {
  const total = 3_600_000;
  const stock = (remaining, limit) => ({ ...window("总积分", 0.5, limit), label: { zh: "总积分", en: "Total credits" }, short: { zh: "总积分", en: "Total c…" }, remaining, total: limit, resetAt: null, unit: "credits", stock: true });
  // 「百分之几」对存量没有意义（总量是把规则不同的池子加起来的）：胶囊写数量，不带彩点
  assert.equal(quotaStatusText({ windows: [stock(326.79, 3100)], now: total }, zh), "326.79 积分");
  assert.equal(quotaStatusText({ windows: [stock(326.79, 3100)], now: total }, en), "326.79 credits");
  assert.equal(quotaStatusText({ windows: [stock(0, 3100)], now: total }, zh), "0 积分");
  assert.equal(quotaStatusText({ windows: [stock(150000, 300000)], now: total }, zh), "150,000 积分");
  // 数量再长也不超出预算：放不下「 积分」两个字的写法时只留数字
  const huge = quotaStatusText({ windows: [stock(12345678.9, 99999999)], now: total }, en);
  assert.ok(chipWidth(huge) <= CHIP_PX && huge.length <= STATUS_MAX, huge);
  assert.doesNotMatch(huge, /%|\p{Extended_Pictographic}/u);
  // 周期额度不受影响：照旧带彩点和百分比
  assert.equal(quotaStatusText({ windows: [window("5h", 0.62, 2000)], now: total }, zh), "🟢5h 62%");
  // 存量没有数量（网关没给 amount / limit）：说不出数量，退回百分比
  const bare = { ...window("总积分", 0.5, 3100), stock: true, remaining: null };
  assert.equal(quotaStatusText({ windows: [bare], now: total }, zh), "🟢总积分 50%");
});

test("credit accounts that reset on a cycle (Trae's monthly credits) show the number of credits, with a dot that follows the percentage", () => {
  const now = 1_000_000_000_000;
  const trae = (remaining, limit) => ({ ...window("积分", remaining / limit, limit), label: { zh: "积分", en: "Credits" }, short: { zh: "积分", en: "Credits" }, remaining, total: limit, resetAt: now + 86_400_000, unit: "credits", credits: true, stock: false });
  // 和 WorkBuddy 一样以数量为主；但单一池子按周期重置，百分比仍有意义——彩点与 GLM 窗口同一套阈值
  assert.equal(quotaStatusText({ windows: [trae(600, 600)], now }, zh), "🟢600 积分");
  assert.equal(quotaStatusText({ windows: [trae(600, 600)], now }, en), "🟢600 credits");
  assert.equal(quotaStatusText({ windows: [trae(96, 600)], now }, zh), "🟠96 积分");
  assert.equal(quotaStatusText({ windows: [trae(12, 600)], now }, zh), "🔴12 积分");
  for (const text of ["🟢600 积分", "🟠96 积分", "🔴12 积分", "🟢600 credits"]) assert.ok(chipWidth(text) <= CHIP_PX && text.length <= STATUS_MAX, text);
  // 存量照旧不带彩点
  const stock = { ...trae(326.79, 3100), stock: true, resetAt: null };
  assert.equal(quotaStatusText({ windows: [stock], now }, zh), "326.79 积分");
  // 算不出数量的积分窗口不是积分账号：照旧写百分比
  const noAmount = { ...trae(300, 600), credits: false, remaining: null, total: null };
  assert.equal(quotaStatusText({ windows: [noAmount], now }, zh), "🟢积分 50%");
  // 与别的窗口混在一起时不按积分账号写（这个辅助窗口没有短名，所以只带彩点和百分比）
  assert.equal(quotaStatusText({ windows: [trae(600, 600), window("本周", 0.5, 1000)], now }, zh), "🟢积分 100% 🟢50%");
  // 混着存量窗口时也不按积分账号写：存量的百分比没有意义，不能让它决定彩点
  const mixed = quotaStatusText({ windows: [trae(600, 600), { ...trae(326.79, 3100), stock: true, resetAt: null }], now }, zh);
  assert.match(mixed, /%/);
});

test("the chip carries the time until reset once the tightest window is at or below 20%", () => {
  const now = 1_000_000_000_000, MIN = 60_000, HOUR = 3_600_000;
  const timed = (name, en, short, shortEn, left, total, resetAt) => ({ ...window(name, left, total), label: { ...window(name, left, total).label, en }, short: { zh: short, en: shortEn }, resetAt });
  const five = (left, inMs) => timed("5h", "5-hour", "5h", "5h", left, 2000, inMs == null ? null : now + inMs);
  const week = (left, inMs) => timed("周", "weekly", "周", "wk", left, 10000, inMs == null ? null : now + inMs);
  const chip = (windows, extra = {}, copy = zh) => quotaStatusText({ windows, now, ...extra }, copy);
  // 5h 见底、42 分钟后重置：带上倒计时。一个窗口用完，这个席位就整个用不了（两个上限同时生效），
  // 所以只留用完的那个窗口，不再并排带上周窗口——并排显示「5h 0% 🔴周 3%」会让人以为周窗口的额度还能用
  assert.equal(chip([five(0, 42 * MIN), week(0.03, 48 * HOUR)]), "🔴5h 0% ↻42m");
  assert.equal(chip([five(0, 42 * MIN), week(0.09, 48 * HOUR)]), "🔴5h 0% ↻42m");
  assert.equal(chip([five(0, 42 * MIN), week(0.9, 48 * HOUR)]), "🔴5h 0% ↻42m");
  assert.equal(chip([five(0.12, 35 * MIN), week(0.9, 48 * HOUR)]), "🟠5h 12% ↻35m");
  assert.equal(chip([five(0.2, 1 * HOUR + 5 * MIN)]), "🟠5h 20% ↻1h05m");
  // 余量还多（>20%）时不带倒计时，胶囊和以前一样
  assert.equal(chip([five(0.21, 42 * MIN), week(0.9, 48 * HOUR)]), "🟢5h 21% 🟢周 90%");
  // 卡住的是周窗口、20 小时后重置：倒计时挂在周窗口上；要 5 天后才重置的不带（不值得为它挤掉 5h 窗口），胶囊回到普通写法
  assert.equal(chip([five(0.8, 3 * HOUR), week(0.03, 20 * HOUR)]), "🔴周 3%↻20h 🟢80%");
  assert.equal(chip([five(0.8, 3 * HOUR), week(0.03, 51 * HOUR)]), "🟢5h 80% 🔴周 3%");
  assert.equal(chip([five(0.8, 3 * HOUR), week(0.03, 24 * HOUR + MIN)]), "🟢5h 80% 🔴周 3%");
  // 本周额度用完（5 天后重置）、5 小时窗口是满的：只显示「🔴周 0%」，不并排显示「🟢5h 100%」；24 小时内重置的再带倒计时
  assert.equal(chip([five(1, null), week(0, 5 * 24 * HOUR)]), "🔴周 0%");
  assert.equal(chip([five(1, null), week(0, 4 * HOUR)]), "🔴周 0% ↻4h");
  assert.equal(chip([five(1, null), week(0, 4 * HOUR)], {}, en), "🔴wk 0% ↻4h");
  // 重置时间已过、或没有重置时间：不带
  assert.equal(chip([five(0, -MIN), week(0.5, 48 * HOUR)]), "🔴5h 0%");
  assert.equal(chip([five(0, null), week(0.5, null)]), "🔴5h 0%");
  // 有换席位建议时建议优先，不再带倒计时
  assert.equal(chip([five(0, 42 * MIN), week(0.03, 48 * HOUR)], { switchTo: { label: "团队" } }), "🔴5h 0% 换到团队");
  assert.equal(chip([five(0, 5 * HOUR + 59 * MIN), week(0.03, 48 * HOUR)], {}, en), "🔴5h 0% ↻5h59m");
  // 紧凑写法、各种百分比、各种倒计时长度下都不超预算（倒计时字形 ↻ 的宽度是实测值）
  for (const compact of [false, true]) {
    for (let step = 0; step <= 20; step++) {
      for (const left of [5 * MIN, 59 * MIN, 1 * HOUR + 59 * MIN, 9 * HOUR + 59 * MIN, 6 * 23 * HOUR + 59 * MIN]) {
        const text = chip([five(step / 100, left), week((20 - step) / 100 + 0.7, 6 * 23 * HOUR)], { compact });
        assert.ok(chipWidth(text) <= (compact ? CHIP_PX * 12 / 13 : CHIP_PX), text);
        // 24 小时内会重置才带倒计时；更久的不带
        assert.equal(text.includes("↻"), left < 24 * HOUR, text);
      }
    }
  }
});

test("failures are explained in plain words, with the code kept for debugging", () => {
  const cases = [
    ["http-401", "Key 无效或没有权限，到 ZCode 的 provider 设置里检查", "the key is invalid or not allowed; check the provider settings in ZCode"],
    ["http-403", "Key 无效或没有权限，到 ZCode 的 provider 设置里检查", "the key is invalid or not allowed; check the provider settings in ZCode"],
    ["http-429", "厂商限制了请求频率，稍等再看", "the vendor is rate-limiting requests; try again later"],
    ["http-502", "厂商接口暂时出错，稍后再试", "the vendor's API has a temporary problem; try again later"],
    ["timeout", "连接超时", "the request timed out"],
    ["network", "网络不通，或本机代理拦住了请求", "no network, or a local proxy blocked the request"],
    ["parse", "接口返回了认不出的数据，插件可能需要更新", "the API returned data the plugin cannot read; the plugin may need an update"],
    ["InvalidAccessKeyId.NotFound", "AccessKey ID 或 Secret 不对，到 设置 → 插件 里检查", "the AccessKey ID or Secret is wrong; check it under Settings → Plugins"],
    ["SignatureDoesNotMatch", "AccessKey ID 或 Secret 不对，到 设置 → 插件 里检查", "the AccessKey ID or Secret is wrong; check it under Settings → Plugins"],
    ["NoPermission", "这个子账号没有只读费用中心权限（AliyunBSSReadOnlyAccess）", "this RAM user lacks read-only billing access (AliyunBSSReadOnlyAccess)"],
    ["NotApplicable", "这个账号不允许子账号查询余额，只能不配这一项", "this account does not let a RAM user read the balance; leave this unconfigured"],
    ["AuthSiteFail", "账号所属站点和接口端点不匹配（国际站账号暂不支持）", "the account's site does not match the endpoint (international accounts are not supported yet)"],
    ["gateway-unreachable", "本地网关没有响应：magpie 没有在运行，或网关地址变了", "the local gateway did not answer — magpie is not running, or its address changed"],
  ];
  for (const [code, zhHint, enHint] of cases) {
    assert.equal(failureText(code, zh), `查询失败：${zhHint}（${code}）`, code);
    assert.equal(failureText(code, en), `Lookup failed: ${enHint} (${code})`, code);
  }
  // 认不出的码：只说查询失败并保留原码；没有码：只说查询失败
  assert.equal(failureText("weird-1", zh), "查询失败（weird-1）");
  assert.equal(failureText("weird-1", en), "Lookup failed (weird-1)");
  assert.equal(failureText("", zh), "查询失败");
  assert.equal(failureText(null, en), "Lookup failed");
});

test("the hover card says when each window resets", () => {
  const now = 1_000_000_000_000, MIN = 60_000, HOUR = 3_600_000;
  const resets = (fiveAt, weekAt) => ({ ...sessionView, quotas: [{ ...sessionView.quotas[0], windows: [
    { ...window("5h", 0.05, 2000), resetAt: fiveAt }, { ...window("周", 0.9, 10000), resetAt: weekAt }, { ...window("月", 0.5, 40000), resetAt: null },
  ] }] });
  const view = resets(now + 42 * MIN, now + 51 * HOUR);
  assert.equal(sessionTooltipText(view, zh, { now }), "5小时 剩余62% · 本周 剩余91%\n↻ 重置 5h 42m 后 · 周 2d 3h 后\n\n点击打开用量面板 →");
  assert.equal(sessionTooltipText(view, en, { now }), "5-hour 62% left · weekly 91% left\n↻ Resets 5h in 42m · wk in 2d 3h\n\nOpen usage dashboard →");
  // 不到一分钟：写 <1m；重置时间已经过了的窗口不写
  const soon = resets(now + 20_000, now - MIN);
  assert.equal(sessionTooltipText(soon, zh, { now }), "5小时 剩余62% · 本周 剩余91%\n↻ 重置 5h <1m 后\n\n点击打开用量面板 →");
  // 没有带重置时间的窗口（余额类来源、接口没给）：不加这一行
  assert.equal(sessionTooltipText(sessionView, zh, { now }), sessionTooltipText(sessionView, zh));
});

test("the hover card lists the optional rows suggestion → reset → new version, and gives them up in reverse order when it does not fit", () => {
  // 三行都在时：建议 → 重置 → 新版本
  const everything = { ...sessionView, quotas: [{ ...sessionView.quotas[0], windows: [{ ...window("5h", 0.05, 2000), resetAt: 100 }] }], switchTo, updateTo: { version: "1.2.0" } };
  assert.deepEqual(sessionTooltipText(everything, zh, { now: 0 }).split("\n").slice(1, 4), [
    "建议换到 BigModel Coding Plan（5h 剩余 80%）", "↻ 重置 5h <1m 后", "↑ 有新版本 1.2.0：点开面板一键更新，或到 设置 → 插件",
  ]);
  // 放不下时让出的顺序：新版本 → 重置 → 建议（额度数字始终保留）。额度行每多 30 个字符就多挤掉一行
  const detail = (times) => ({ zh: "5小时 剩余62% · 本周 剩余91% · " + "很长的说明".repeat(times), en: "5-hour 62% left · weekly 91% left · " + "long note ".repeat(times) });
  const kept = (times) => {
    const text = sessionTooltipText({ ...everything, quotas: [{ ...everything.quotas[0], detail: detail(times) }] }, zh, { now: 0 });
    assert.ok(text.length <= TOOLTIP_MAX, String(text.length));
    assert.match(text, /剩余62%/, text);
    return text.split("\n").slice(1, -2);
  };
  const suggestion = "建议换到 BigModel Coding Plan（5h 剩余 80%）";
  const reset = "↻ 重置 5h <1m 后";
  const update = "↑ 有新版本 1.2.0：点开面板一键更新，或到 设置 → 插件";
  assert.deepEqual(kept(13), [suggestion, reset, update]);
  assert.deepEqual(kept(18), [suggestion, reset]);
  assert.deepEqual(kept(23), [suggestion]);
  for (const copy of [zh, en]) {
    const text = sessionTooltipText({ ...everything, quotas: [{ ...everything.quotas[0], detail: { zh: detail(40).zh, en: detail(14).en } }] }, copy, { now: 0 });
    assert.ok(text.length <= TOOLTIP_MAX, String(text.length));
    assert.equal(text.split("\n").length, 3, text);
  }
});

test("the hover card is one line of quota for the current seat, without the source name or turn figures", () => {
  assert.equal(sessionTooltipText(sessionView, zh), "5小时 剩余62% · 本周 剩余91%\n\n点击打开用量面板 →");
  assert.equal(sessionTooltipText(sessionView, en), "5-hour 62% left · weekly 91% left\n\nOpen usage dashboard →");
  // 轮次、步数、速率这些字段给了也不显示：它们在面板里看
  const busy = { ...sessionView, turns: 99999, turnSteps: 99999, streaming: true, rate: 999.9, peakTps: 999.9, ttftMs: 3_700_000, elapsedMs: 3_700_000 };
  assert.equal(sessionTooltipText(busy, zh), sessionTooltipText(sessionView, zh));
});

test("the hover card marks cached values and explains why there is no quota", () => {
  const stale = { ...sessionView, quotas: [{ ...sessionView.quotas[0], stale: true }] };
  assert.equal(sessionTooltipText(stale, zh), "5小时 剩余62% · 本周 剩余91%* · *为缓存值\n\n点击打开用量面板 →");
  assert.equal(sessionTooltipText(stale, en), "5-hour 62% left · weekly 91% left* · *cached\n\nOpen usage dashboard →");
  // 没有额度结果时写原因（当前 provider 没有额度接口 / 未配置 Key / 查询失败）；什么都没有就只有一个「额度 —」
  const note = (quotaNote) => `${quotaNote}\n\n点击打开用量面板 →`;
  assert.equal(sessionTooltipText({ quotas: [], quotaNote: "GLM Coding Plan 未配置 Key" }, zh), note("GLM Coding Plan 未配置 Key"));
  assert.equal(sessionTooltipText({ quotas: [], quotaNote: "当前 provider 无额度接口" }, zh), note("当前 provider 无额度接口"));
  assert.equal(sessionTooltipText({ quotas: [], quotaNote: null }, zh), note("额度 —"));
  assert.equal(sessionTooltipText({ quotas: [], quotaNote: null }, en), "Quota —\n\nOpen usage dashboard →");
  // 失败的结果（ok: false）不在显示之列，只留原因
  assert.equal(sessionTooltipText({ quotas: [{ ok: false, label: "DeepSeek", error: "http-401" }], quotaNote: "DeepSeek 查询失败(http-401)" }, zh), note("DeepSeek 查询失败(http-401)"));
});

test("a quota result without detail falls back to its short text", () => {
  const quotas = [{ ok: true, label: "DeepSeek", display: { zh: "¥0.61", en: "¥0.61" } }];
  assert.equal(sessionTooltipText({ ...sessionView, quotas }, zh), "¥0.61\n\n点击打开用量面板 →");
});

// ── 建议换席位 ──
const switchTo = { source: "glm-plan@1a2b3c4d", label: "BigModel Coding Plan", window: { zh: "5h", en: "5h" }, percentRemaining: 0.804, resetAt: null };

test("the hover card adds one line when another seat is worth switching to", () => {
  assert.equal(sessionTooltipText({ ...sessionView, switchTo }, zh), "5小时 剩余62% · 本周 剩余91%\n建议换到 BigModel Coding Plan（5h 剩余 80%）\n\n点击打开用量面板 →");
  assert.equal(sessionTooltipText({ ...sessionView, switchTo }, en), "5-hour 62% left · weekly 91% left\nSwitch to BigModel Coding Plan (5h 80% left)\n\nOpen usage dashboard →");
  // 没有建议、或建议里没有席位名时不加这一行
  for (const none of [null, undefined, {}, { window: { zh: "5h" } }]) {
    assert.equal(sessionTooltipText({ ...sessionView, switchTo: none }, zh), sessionTooltipText(sessionView, zh));
  }
});

test("the suggestion line is the first thing the hover card gives up when space runs out", () => {
  // 额度行很长（10 倍：中文 200 字、英文 260 字）：加上建议就超过 200 字符。额度数字始终保留（放不下就截断额度行），建议行让出。
  const long = { ...sessionView, quotas: [{ ...sessionView.quotas[0], detail: { zh: sessionView.quotas[0].detail.zh.repeat(10), en: sessionView.quotas[0].detail.en.repeat(10) } }], switchTo };
  for (const copy of [zh, en]) {
    const withSuggestion = sessionTooltipText(long, copy);
    assert.ok(withSuggestion.length <= TOOLTIP_MAX, String(withSuggestion.length));
    assert.doesNotMatch(withSuggestion, /建议换到|Switch to/);
    assert.equal(withSuggestion.split("\n").length, 3);
    assert.match(withSuggestion, /剩余62%|62% left/);
    assert.ok(withSuggestion.endsWith(`\n\n${copy.open}`));
  }
  // 刚好放得下时建议行在
  const tight = { ...sessionView, quotas: [{ ...sessionView.quotas[0], detail: { zh: "5小时 剩余62% · 本周 剩余91% · " + "很长的说明".repeat(3), en: "5-hour 62% left · weekly 91% left · " + "long note ".repeat(3) } }], switchTo };
  const text = sessionTooltipText(tight, zh);
  assert.match(text, /建议换到 BigModel Coding Plan/);
  assert.ok(text.length <= TOOLTIP_MAX);
});

test("the hover card never exceeds 200 characters and always has three lines", () => {
  const long = {
    quotas: [{ ok: true, label: "GLM Coding Plan", display: { zh: "周余8%", en: "wk 8% left" }, stale: true,      detail: {
        zh: "5小时窗口 剩余90%（2 小时 13 分钟后重置）· 本周窗口 剩余15%（3 天 2 小时后重置）· 月度窗口 剩余60%（12 天后重置）· 额外说明文字用于测试".repeat(4),
        en: "5-hour window 90% left (resets in 2h 13m) · weekly window 15% left (resets in 3d 2h) · monthly window 60% left · extra text for testing".repeat(4),
      } }],
    quotaNote: "当前 provider（new-provider-6）没有额度接口，面板里可查看其它已配置的额度来源与重置时间".repeat(4),
  };
  for (const copy of [zh, en]) {
    const text = sessionTooltipText(long, copy);
    assert.ok(text.length <= TOOLTIP_MAX, String(text.length));
    assert.equal(text.split("\n").length, 3, text);
    assert.ok(text.endsWith(`\n\n${copy.open}`), text);
  }
  // 备注与图例是可以让出的装饰：放不下时先去备注、再去图例，额度数字保留
  const noteOnly = sessionTooltipText({ quotas: long.quotas, quotaNote: "当前 provider（new-provider-6）没有额度接口，面板里可查看其它已配置的额度来源与重置时间" }, zh);
  assert.match(noteOnly, /剩余90%/);
  const legendOnly = sessionTooltipText({ quotas: long.quotas, quotaNote: null }, zh);
  assert.match(legendOnly, /剩余90%/);
  assert.equal(legendOnly.split("\n").length, 3);
});

test("the hover card adds a line when a newer version was published", () => {
  const updateTo = { version: "1.2.0" };
  assert.equal(sessionTooltipText({ ...sessionView, updateTo }, zh), "5小时 剩余62% · 本周 剩余91%\n↑ 有新版本 1.2.0：点开面板一键更新，或到 设置 → 插件\n\n点击打开用量面板 →");
  assert.equal(sessionTooltipText({ ...sessionView, updateTo }, en), "5-hour 62% left · weekly 91% left\n↑ Version 1.2.0 available: update from the dashboard or Settings → Plugins\n\nOpen usage dashboard →");
  // 没有新版本、或信息不完整时不加这一行
  for (const none of [null, undefined, {}, { version: "" }]) {
    assert.equal(sessionTooltipText({ ...sessionView, updateTo: none }, zh), sessionTooltipText(sessionView, zh));
  }
});

test("after the dashboard's update button ran, the card asks for a restart instead of advertising the update", () => {
  const updatedTo = { version: "1.2.0" };
  assert.equal(sessionTooltipText({ ...sessionView, updatedTo }, zh), "5小时 剩余62% · 本周 剩余91%\n↑ 已更新到 1.2.0：重启 ZCode 后生效\n\n点击打开用量面板 →");
  assert.equal(sessionTooltipText({ ...sessionView, updatedTo }, en), "5-hour 62% left · weekly 91% left\n↑ Updated to 1.2.0: restart ZCode to apply\n\nOpen usage dashboard →");
  // 扩展端在更新成功后会把 updateTo 清掉、只留 updatedTo（见 extension.test.mjs）；这里确认「没有新版本待更新 + 已更新」时显示的是重启提示。
  // 信息不完整时不加这一行
  assert.equal(sessionTooltipText({ ...sessionView, updateTo: null, updatedTo }, zh), sessionTooltipText({ ...sessionView, updatedTo }, zh));
  assert.equal(sessionTooltipText({ ...sessionView, updatedTo: {} }, zh), sessionTooltipText(sessionView, zh));
  // 与建议并存时：建议在前
  assert.equal(sessionTooltipText({ ...sessionView, switchTo, updatedTo }, zh), [
    "5小时 剩余62% · 本周 剩余91%", "建议换到 BigModel Coding Plan（5h 剩余 80%）", "↑ 已更新到 1.2.0：重启 ZCode 后生效", "", "点击打开用量面板 →",
  ].join("\n"));
});

test("with both a switch suggestion and an update, the card shows both, suggestion first", () => {
  const view = { ...sessionView, switchTo, updateTo: { version: "1.2.0" } };
  assert.equal(sessionTooltipText(view, zh), [
    "5小时 剩余62% · 本周 剩余91%", "建议换到 BigModel Coding Plan（5h 剩余 80%）", "↑ 有新版本 1.2.0：点开面板一键更新，或到 设置 → 插件", "", "点击打开用量面板 →",
  ].join("\n"));
});

test("when space runs out the update line goes first, then the suggestion", () => {
  // 额度行长到放不下两行可选（中英文都超过 200），但放得下一行：留下更要紧的「建议换席位」，去掉「有新版本」
  // （「很长的说明」6 个字：重复 25 次额度行约 150 字符，加两行可选约 30 字符和引导行，中文刚好超过 200）
  const detail = { zh: "5小时 剩余62% · 本周 剩余91% · " + "很长的说明".repeat(25), en: "5-hour 62% left · weekly 91% left · " + "long note ".repeat(9) };
  const view = { ...sessionView, quotas: [{ ...sessionView.quotas[0], detail }], switchTo, updateTo: { version: "1.2.0" } };
  for (const copy of [zh, en]) {
    const text = sessionTooltipText(view, copy);
    assert.ok(text.length <= TOOLTIP_MAX, String(text.length));
    assert.match(text, /建议换到|Switch to/, text);
    assert.doesNotMatch(text, /↑/, text);
    assert.ok(text.endsWith(`\n\n${copy.open}`));
  }
  // 再长一点：两行都放不下，只剩额度数字
  const longer = { ...view, quotas: [{ ...sessionView.quotas[0], detail: { zh: detail.zh.repeat(2), en: detail.en.repeat(2) } }] };
  for (const copy of [zh, en]) {
    const text = sessionTooltipText(longer, copy);
    assert.ok(text.length <= TOOLTIP_MAX, String(text.length));
    assert.doesNotMatch(text, /建议换到|Switch to|↑/, text);
    assert.equal(text.split("\n").length, 3, text);
    assert.match(text, /剩余62%|62% left/);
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

test("a balance chip writes the balance, with a dot only when it is low or empty, and always fits", () => {
  assert.equal(balanceStatusText({ display: "¥0.61" }, zh), "¥0.61");
  assert.equal(balanceStatusText({ display: "¥0.61", level: "low" }, zh), "🟠¥0.61");
  assert.equal(balanceStatusText({ display: "¥0.00", level: "empty" }, zh), "🔴¥0.00");
  assert.equal(balanceStatusText({ display: "Voucher ¥294.34", level: "low" }, en), "🟠Voucher ¥294.34");
  assert.equal(balanceStatusText({ display: null }, zh), null);
  // 放不下时先去掉「代金券 / Voucher」保住彩点（彩点比字样要紧）；再放不下才去掉彩点
  assert.equal(balanceStatusText({ display: "Voucher ¥294,340.00", level: "low" }, en), "🟠¥294,340.00");
  const long = `代金券 ¥${"9".repeat(14)}`;
  const text = balanceStatusText({ display: long, level: "low" }, zh);
  assert.ok(chipWidth(text) <= CHIP_PX && text.length <= STATUS_MAX, text);
  assert.equal(text, `¥${"9".repeat(14)}`);
  // 紧凑写法的预算更小：同样的文字先去掉字样
  assert.equal(balanceStatusText({ display: "Voucher ¥294.34", level: "low", compact: true }, en), "🟠¥294.34");
  for (const text of ["¥0.61", "🟠¥0.61", "🔴¥0.00", "🟠Voucher ¥294.34", "¥23.50"]) assert.ok(chipWidth(text) <= CHIP_PX && text.length <= STATUS_MAX, text);
});

test("the balance behind the big number is the voucher when there is one, and the level follows the user's line", () => {
  // 百炼：现金 0 但有代金券——看的是代金券余额，不算用完
  assert.equal(balanceAmount({ balance: { currency: "CNY", total: 0, voucher: 269.07 } }), 269.07);
  assert.equal(balanceAmount({ balance: { currency: "CNY", total: 12.5 } }), 12.5);
  assert.equal(balanceAmount({ balance: { total: "x" } }), null);
  assert.equal(balanceAmount({}), null);
  assert.equal(balanceAmount(null), null);
  // 0 永远是 empty；提醒线以内的才是 low；线不大于 0 或不是数字 = 不设（宿主可能把设置给成文字，扩展端先转成数字再进来）
  assert.equal(balanceLevel(0, 5), "empty");
  assert.equal(balanceLevel(0.61, 5), "low");
  assert.equal(balanceLevel(5, 5), "low");
  assert.equal(balanceLevel(5.01, 5), null);
  assert.equal(balanceLevel(0.61, 0), null);
  assert.equal(balanceLevel(0.61, NaN), null);
  assert.equal(balanceLevel(0.61, "5"), null);
  assert.equal(balanceLevel(null, 5), null);
});

test("GLM peak hours are Mon–Fri 14:00–18:00 in Beijing time, whatever the machine's time zone", () => {
  // 2026-12-30 是周三。北京时间 13:59 / 14:00 / 17:59 / 18:00
  const at = (iso) => isGlmPeak(Date.parse(iso));
  assert.equal(at("2026-12-30T05:59:59Z"), false);
  assert.equal(at("2026-12-30T06:00:00Z"), true);
  assert.equal(at("2026-12-30T09:59:59Z"), true);
  assert.equal(at("2026-12-30T10:00:00Z"), false);
  // 周末与周一早晨：非高峰；周日晚间（北京时间周一 14:00 之后）仍是高峰——按北京时间的星期算
  assert.equal(at("2026-12-26T06:30:00Z"), false);
  assert.equal(at("2026-12-27T06:30:00Z"), false);
  assert.equal(at("2026-12-27T01:00:00Z"), false);
  assert.equal(at("2026-12-28T06:30:00Z"), true);
  assert.equal(at("2026-12-25T06:30:00Z"), true);
  assert.equal(at("2026-12-25T10:30:00Z"), false);
});
