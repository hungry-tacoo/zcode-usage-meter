import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUsageDb } from "./helpers.mjs";
import { buildReport, readPluginOptions, resolveSessionId } from "../plugins/zcode-usage-meter/scripts/usage-cli.mjs";

const segment = { startedAt: 0, firstTokenAt: 100, completedAt: 1100, durationMs: 1100, ttftMs: 800, output: 100, providerId: "deepseek", modelId: "deepseek-chat" };

test("resolveSessionId prefers the argument, then the environment, then the working directory, then the latest activity", (t) => {
  const fx = createUsageDb();
  t.after(() => fx.close());
  fx.addSession("sess-old", "E:/proj", 100);
  fx.addSession("sess-new", "E:/proj", 200);
  fx.addSession("sess-child", "E:/proj", 300, { parentId: "sess-new" });
  fx.addSession("sess-deleted", "E:/proj", 400, { deleted: 1 });
  fx.addRequest("sess-latest", "t1", segment);
  assert.equal(resolveSessionId(fx.db, { arg: "sess-arg", env: {}, cwd: "E:/proj" }), "sess-arg");
  assert.equal(resolveSessionId(fx.db, { env: { ZCODE_SESSION_ID: "sess-env" }, cwd: "E:/proj" }), "sess-env");
  assert.equal(resolveSessionId(fx.db, { env: { CLAUDE_SESSION_ID: "sess-claude" }, cwd: "E:/proj" }), "sess-claude");
  // 同目录取最近更新的顶层会话：跳过子代理会话与已删除会话
  assert.equal(resolveSessionId(fx.db, { env: {}, cwd: "E:/proj" }), "sess-new");
  assert.equal(resolveSessionId(fx.db, { env: {}, cwd: "E:/elsewhere" }), "sess-latest");
  assert.equal(resolveSessionId(null, { env: {}, cwd: "E:/proj" }), null);
});

test("buildReport lists turns, rate, TTFT, tokens and every quota source", () => {
  const snapshot = {
    sessionId: "sess-a",
    turns: { total: 3, finished: 2, pending: 1 },
    turn: {
      status: "running", segments: 2, completedSegments: 1, ttftMs: 2204, elapsedMs: 72_000, outputTokens: 3883, reasoningTokens: 2302, inputTokens: 7758, cacheReadTokens: 7000, cacheHitRate: 7000 / 7758,
      tps: 43.1, peakTps: 60.2, avgTps: 45, spark: [10, 60.2],
    },
    session: { requests: 12, inputTokens: 50_000, outputTokens: 20_000, reasoningTokens: 2000, cacheReadTokens: 45_000, cacheHitRate: 0.9, totalTokens: 70_000 },
    subagents: { sessions: 3, requests: 168, inputTokens: 20_000_000, outputTokens: 5_000_000, reasoningTokens: 0, cacheReadTokens: 19_000_000, cacheHitRate: 0.95, totalTokens: 25_000_000 },
    trend: [10, 20],
    provider: { providerId: "deepseek", modelId: "deepseek-chat" },
  };
  const quotas = [
    { ok: true, source: "deepseek", label: "DeepSeek", kind: "balance", fetchedAt: 1_000_000, display: { zh: "¥0.61" }, detail: { zh: "余额 ¥0.61（充值 ¥0.61 · 赠送 ¥0.00）" } },
    { ok: false, source: "glm-plan", label: "GLM Coding Plan", error: "no-key", fetchedAt: 1_000_000 },
    { ok: true, stale: true, source: "opencode-go", label: "OpenCode Go", kind: "quota", fetchedAt: 1_000_000, display: { zh: "Go余26%" },
      detail: { zh: "滚动 剩余87% · 周 剩余26% · 月 剩余29%" }, windows: [{ label: { zh: "周" }, percentUsed: 74, resetAt: 1_000_000 + 3 * 3_600_000 }] },
  ];
  const report = buildReport({ snapshot, quotas, now: 8_200_000 });
  assert.match(report, /^会话 sess-a/m);
  assert.match(report, /对话轮数：3（已结束 2 · 进行中 1）/);
  // 「步」只算已完成的请求：本轮两段里有一段还在进行中
  assert.match(report, /生成速率：43\.1 tok\/s（本轮 1 步 · 峰值 60\.2 · 均速 45\.0）/);
  assert.match(report, /首字延迟 TTFT：2\.2s/);
  assert.match(report, /本轮 token：输入 7\.8k · 输出 3\.9k · 思考 2\.3k · 缓存命中 7k（90\.2%）/);
  assert.match(report, /会话累计：12 步 · 输入 50k · 输出 20k · 思考 2k · 缓存命中 45k（90%） · 合计 70k tok/);
  // 子代理单列一行、紧跟会话累计；步数是子代理自己已完成的请求数；主插件的会话累计不并入
  assert.match(report, /合计 70k tok\n- 子代理：3 个 · 168 步 · 输入 20M · 输出 5M · 思考 0 · 缓存命中 19M（95%） · 合计 25M tok\n- 近期走势/);
  assert.match(report, /DeepSeek：余额 ¥0\.61（充值 ¥0\.61 · 赠送 ¥0\.00）/);
  assert.match(report, /GLM Coding Plan：未配置 Key/);
  assert.match(report, /OpenCode Go：滚动 剩余87% · 周 剩余26% · 月 剩余29%（缓存值） · 周窗口 1 小时后重置/);
  // 小时四舍五入到 24 要进位成天数
  const far = buildReport({ snapshot: null, now: 8_200_000, quotas: [{ ok: true, source: "x", label: "X", fetchedAt: 8_200_000, detail: { zh: "x" },
    windows: [{ label: { zh: "月" }, percentUsed: 10, resetAt: 8_200_000 + 11 * 86_400_000 + 23 * 3_600_000 + 50 * 60_000 }] }] });
  assert.match(far, /月窗口 12 天 0 小时后重置/);
  // 旧版库没有子代理数据、或确实没有子代理：不输出这一行
  assert.doesNotMatch(buildReport({ snapshot: { ...snapshot, subagents: null }, quotas: [], now: 0 }), /子代理：/);
  assert.doesNotMatch(buildReport({ snapshot: { ...snapshot, subagents: { ...snapshot.subagents, sessions: 0 } }, quotas: [], now: 0 }), /子代理：/);
});

test("buildReport explains a missing usage database and failed quota lookups without inventing numbers", () => {
  const report = buildReport({ snapshot: null, quotas: [{ ok: false, source: "deepseek", label: "DeepSeek", error: "http-401", fetchedAt: 0 }], now: 0 });
  assert.match(report, /用量统计：不可用/);
  assert.match(report, /DeepSeek：查询失败：Key 无效或没有权限，到 ZCode 的 provider 设置里检查（http-401）/);
  // 认不出的错误码：只说查询失败并保留原码
  assert.match(buildReport({ snapshot: null, quotas: [{ ok: false, source: "x", label: "X", error: "weird-1", fetchedAt: 0 }], now: 0 }), /X：查询失败（weird-1）/);
  // 来源自己给了一句话的原因（如 magpie 读不出某个账号）：照它说的写
  assert.match(buildReport({ snapshot: null, quotas: [{ ok: false, source: "magpie@x", label: "ZCode · ZCode", error: "source-error", message: "this account has no GLM Coding Plan", fetchedAt: 0 }], now: 0 }), /ZCode · ZCode：查询失败：this account has no GLM Coding Plan/);
  assert.doesNotMatch(report, /¥0/);
});

test("readPluginOptions reads this plugin's options from the CLI config and its secrets file", (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-hub-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(readPluginOptions(home), {});
  mkdirSync(join(home, ".zcode", "cli"), { recursive: true });
  writeFileSync(join(home, ".zcode", "cli", "config.json"), JSON.stringify({ plugins: { options: { "zcode-usage-meter": { bigmodelApiKey: "k" } } } }));
  assert.deepEqual(readPluginOptions(home), { bigmodelApiKey: "k" });
  // 从市场装出来后 id 带市场后缀；别的插件的设置不碰
  writeFileSync(join(home, ".zcode", "cli", "config.json"), JSON.stringify({ plugins: { options: { "zcode-usage-meter@zcode-usage-meter-market": { dataRoot: "D:/x" }, "zcode-usage-tokens@zcode-usage-meter-market": { includeSubagents: true }, "zcode-usage-meter": { bigmodelApiKey: "k" } } } }));
  assert.deepEqual(readPluginOptions(home), { bigmodelApiKey: "k", dataRoot: "D:/x" });
  // 标了 sensitive 的项（Key、AccessKey）存在 plugin-secrets.json 里
  writeFileSync(join(home, ".zcode", "cli", "plugin-secrets.json"), JSON.stringify({ version: 1, user: { "zcode-usage-meter@zcode-usage-meter-market": { "aliyunAccessKeyId": "id", "aliyunAccessKeySecret": "secret" }, "other@market": { "deepseekApiKey": "nope" } }, workspaces: {} }));
  assert.deepEqual(readPluginOptions(home), { bigmodelApiKey: "k", dataRoot: "D:/x", aliyunAccessKeyId: "id", aliyunAccessKeySecret: "secret" });
});
