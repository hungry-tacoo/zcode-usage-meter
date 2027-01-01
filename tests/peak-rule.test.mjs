import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BUILTIN_RULE, checkPeakRule, describeRule, findSentence, isPeakAt, parseDays, parseRule, parseTz } from "../plugins/zcode-usage-meter/scripts/peak-rule.mjs";

// 2026-12-31 从官方团队版页面抄下来的那一段（去掉标签后）：文档说规则的样子
const OFFICIAL_HTML = '<span data-as="p"><strong>非高峰时段内，模型调用按基础积分消耗的 50% 抵扣。</strong><br/></span>\n<div role="note" class="callout"><p>高峰时段：每周一至周五的 14:00～18:00 （UTC+8）。</p></div>';
const page = (html) => async () => ({ status: 200, body: html });

test("the parser reads the peak-hour rule out of the official page", () => {
  const sentence = findSentence(OFFICIAL_HTML);
  assert.equal(sentence, "高峰时段：每周一至周五的 14:00～18:00 （UTC+8）。");
  assert.deepEqual(parseRule(sentence), { days: [1, 2, 3, 4, 5], from: 840, to: 1080, tz: 8 });
  // 真实页面里的那一段（2026-12-31 从官方团队版页面抄的，带 callout 的标签和 SVG 图标）：同一句话能解析出来
  const real = readFileSync(new URL("./fixtures/peak-hours-team.html", import.meta.url), "utf8");
  assert.deepEqual(parseRule(findSentence(real)), BUILTIN_RULE);
});

test("the parser accepts the other ways the rule could be worded", () => {
  // 星期：至 / 到 / 波浪 / 顿号列举 / 工作日 / 每天
  assert.deepEqual(parseDays("每周一至周五"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDays("周一到周五"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDays("工作日"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDays("周一、周三、周五"), [1, 3, 5]);
  assert.deepEqual(parseDays("每天"), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(parseDays("节假日"), null);
  // 时间：各种连接符；跨午夜（22:00 至次日 02:00）认不出来 → null，不当成规则
  for (const span of ["14:00～18:00", "14:00~18:00", "14:00-18:00", "14:00–18:00", "14:00 至 18:00", "14:00 到 18:00", "9:00-11:30"]) {
    assert.ok(parseRule(`高峰时段：每周一至周五的 ${span} （UTC+8）。`), span);
  }
  assert.equal(parseRule("高峰时段：每天 22:00 至次日 02:00 （UTC+8）。"), null);
  // 时区：UTC+8 / UTC+08:00 / 北京时间 / 负偏移 / 小数偏移
  assert.equal(parseTz("（UTC+8）"), 8);
  assert.equal(parseTz("（UTC+08:00）"), 8);
  assert.equal(parseTz("北京时间"), 8);
  assert.equal(parseTz("(UTC-5)"), -5);
  assert.equal(parseTz("(UTC+5:30)"), 5.5);
  assert.equal(parseTz("（美国东部时间）"), null);
  // 缺任何一项都不是规则
  assert.equal(parseRule("高峰时段：每周一至周五的 14:00～18:00。"), null, "no time zone");
  assert.equal(parseRule("高峰时段：14:00～18:00 （UTC+8）。"), null, "no days");
  assert.equal(parseRule("高峰时段：每周一至周五 （UTC+8）。"), null, "no times");
  assert.equal(parseRule(null), null);
});

test("describeRule writes the rule the way the docs do, in both languages", () => {
  const rule = { days: [1, 2, 3, 4, 5], from: 840, to: 1080, tz: 8 };
  assert.equal(describeRule(rule), "周一至周五 14:00–18:00（UTC+8）");
  assert.equal(describeRule(rule, "en"), "Mon–Fri 14:00–18:00 (UTC+8)");
  assert.equal(describeRule({ days: [1, 3, 5], from: 570, to: 690, tz: -5 }), "周一、周三、周五 09:30–11:30（UTC-5）");
  assert.equal(describeRule({ days: [0, 1, 2, 3, 4, 5, 6], from: 0, to: 480, tz: 8 }, "en"), "every day 00:00–08:00 (UTC+8)");
  assert.equal(describeRule(null), "");
});

test("isPeakAt judges by the rule's own time zone and weekday, end exclusive", () => {
  const rule = { days: [1, 2, 3, 4, 5], from: 840, to: 1080, tz: 8 };
  // 2027-01-04 是周一
  assert.equal(isPeakAt(rule, Date.parse("2027-01-04T05:59:00Z")), false); // 13:59 北京
  assert.equal(isPeakAt(rule, Date.parse("2027-01-04T06:00:00Z")), true); // 14:00
  assert.equal(isPeakAt(rule, Date.parse("2027-01-04T09:59:59Z")), true); // 17:59:59
  assert.equal(isPeakAt(rule, Date.parse("2027-01-04T10:00:00Z")), false); // 18:00
  assert.equal(isPeakAt(rule, Date.parse("2027-01-09T07:00:00Z")), false); // 周六 15:00
  assert.equal(isPeakAt(rule, Date.parse("2027-01-03T07:00:00Z")), false); // 周日 15:00
  // 换一个时区的规则，按它的墙上时间算
  assert.equal(isPeakAt({ days: [1], from: 480, to: 600, tz: -5 }, Date.parse("2027-01-04T13:30:00Z")), true); // 纽约 08:30 周一
});

test("checkPeakRule: same rule, changed rule, unrecognised wording, network failure", async () => {
  const now = () => 1_700_000_000_000;
  // 不带参数也能调（2027-01-01 真机验证时抓到：默认的时钟写成了 Date.now() 调用结果，是个数字）
  {
    const bare = await checkPeakRule({ fetchPage: async () => ({ status: 200, body: OFFICIAL_HTML }) });
    assert.equal(bare.status, "same");
    assert.ok(Math.abs(bare.checkedAt - Date.now()) < 5_000);
  }
  assert.deepEqual(await checkPeakRule({ fetchPage: page(OFFICIAL_HTML), now }), { status: "same", rule: BUILTIN_RULE, sentence: "高峰时段：每周一至周五的 14:00～18:00 （UTC+8）。", checkedAt: now() });
  // 官方把时段改成 15:00–19:00：按文档的规则返回，带上内置的方便面板写提醒
  const changed = await checkPeakRule({ fetchPage: page("<p>高峰时段：每周一至周五的 15:00～19:00 （UTC+8）。</p>"), now });
  assert.equal(changed.status, "changed");
  assert.deepEqual(changed.rule, { days: [1, 2, 3, 4, 5], from: 900, to: 1140, tz: 8 });
  assert.deepEqual(changed.builtin, BUILTIN_RULE);
  // 说法变了但还认得出（改成每天）：也是 changed
  assert.equal((await checkPeakRule({ fetchPage: page("<p>高峰时段：每天 14:00～18:00 （UTC+8）。</p>"), now })).status, "changed");
  // 认不出来：句子找到了但没有时间段 / 整句都找不到（页面改版）
  assert.deepEqual(await checkPeakRule({ fetchPage: page("<p>高峰时段：以官网公告为准。</p>"), now }), { status: "unparsed", sentence: "高峰时段：以官网公告为准。", checkedAt: now() });
  assert.equal((await checkPeakRule({ fetchPage: page("<p>页面改版了，没有这句话</p>"), now })).status, "unparsed");
  // 「高峰时段内，模型调用按…」是讲抵扣比例的句子，不是规则：页面只剩它时算认不出来
  assert.equal((await checkPeakRule({ fetchPage: page("<p>高峰时段内，模型调用按基础积分消耗的 50% 抵扣。</p>"), now })).status, "unparsed");
  // 拉不到：不抛，带类别码
  const failing = async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); };
  assert.deepEqual(await checkPeakRule({ fetchPage: failing, now }), { status: "error", error: "ECONNREFUSED", checkedAt: now() });
  assert.equal((await checkPeakRule({ fetchPage: async () => ({ status: 503, body: "" }), now })).status, "error");
});
