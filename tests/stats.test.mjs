import assert from "node:assert/strict";
import { test } from "node:test";
import { createUsageDb } from "./helpers.mjs";
import { getSessionSnapshot, rateFor } from "../plugins/zcode-usage-meter/scripts/stats.mjs";
import { prepare } from "../plugins/zcode-usage-meter/scripts/db.mjs";

function fixture(t, options) {
  const fx = createUsageDb(options);
  t.after(() => fx.close());
  return fx;
}

const segment = (overrides) => ({
  startedAt: 0, firstTokenAt: 100, completedAt: 1100, durationMs: 1100, ttftMs: 100, output: 100, ...overrides,
});

test("turns = finished turn_usage rows plus user prompts newer than the last finished turn", (t) => {
  const fx = fixture(t);
  const s = "sess-a";
  fx.addTurn(s, "t1", "completed", 1000, 2000);
  fx.addTurn(s, "t2", "completed", 2000, 3000);
  fx.addTurn(s, "t3", "cancelled", 3000, null);
  for (const at of [900, 1900, 2900]) fx.addUserMessage(s, at);
  assert.deepEqual(getSessionSnapshot(fx.db, s).turns, { total: 3, finished: 3, pending: 0 });
  fx.addUserMessage(s, 3500);
  fx.addUserMessage(s, 3600, { synthetic: true });
  assert.deepEqual(getSessionSnapshot(fx.db, s).turns, { total: 4, finished: 3, pending: 1 });
});

test("a brand-new session reports zero turns and empty stats", (t) => {
  const fx = fixture(t);
  const snapshot = getSessionSnapshot(fx.db, "sess-new");
  assert.deepEqual(snapshot.turns, { total: 0, finished: 0, pending: 0 });
  assert.equal(snapshot.turn, null);
  assert.deepEqual(snapshot.session, { requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheHitRate: null, totalTokens: 0 });
  assert.deepEqual(snapshot.trend, []);
  assert.equal(snapshot.provider, null);
});

test("without a turn_usage table every user prompt counts as a turn", (t) => {
  const fx = fixture(t, { turnUsage: false });
  fx.addUserMessage("sess-a", 1000);
  fx.addUserMessage("sess-a", 2000);
  fx.addUserMessage("sess-a", 3000, { synthetic: true });
  assert.deepEqual(getSessionSnapshot(fx.db, "sess-a").turns, { total: 2, finished: 0, pending: 2 });
});

test("the current turn aggregates its main_turn segments only", (t) => {
  const fx = fixture(t);
  const s = "sess-a";
  fx.addTurn(s, "t1", "completed", 0, 3299);
  fx.addRequest(s, "t1", segment({ input: 1000, cacheRead: 900, providerId: "p1", modelId: "m1" }));
  fx.addRequest(s, "t1", segment({ startedAt: 2000, firstTokenAt: 2100, completedAt: 2300, output: 80, reasoning: 20 }));
  fx.addRequest(s, "t1", segment({ startedAt: 3000, firstTokenAt: 3100, completedAt: 3299, durationMs: 299, output: 50, providerId: "p2", modelId: "m2" }));
  fx.addRequest(s, "t1", segment({ querySource: "compact", output: 9999, providerId: "side" }));
  fx.addRequest(s, "t1", segment({ querySource: "session_title", output: 9999, providerId: "side" }));
  const { turn, provider } = getSessionSnapshot(fx.db, s);
  assert.equal(turn.turnId, "t1");
  assert.equal(turn.status, "completed");
  assert.equal(turn.segments, 3);
  assert.equal(turn.tps, 400);
  assert.equal(turn.peakTps, 400);
  assert.equal(turn.avgTps, 250);
  assert.deepEqual(turn.spark, [100, 400, null]);
  assert.equal(turn.ttftMs, 100);
  assert.equal(turn.elapsedMs, 3299);
  assert.equal(turn.outputTokens, 230);
  assert.equal(turn.reasoningTokens, 20);
  assert.equal(turn.inputTokens, 1000);
  assert.equal(turn.cacheReadTokens, 900);
  assert.equal(turn.cacheHitRate, 0.9);
  // 库内兜底的 provider 取最新一条 main_turn 请求，不看 compact / 标题请求。
  assert.deepEqual(provider, { providerId: "p2", modelId: "m2" });
});

test("a step counts once its request has completed", (t) => {
  const fx = fixture(t);
  const s = "sess-a";
  fx.addRequest(s, "t1", segment({ startedAt: 1000 }));
  fx.addRequest(s, "t1", segment({ startedAt: 3000 }));
  fx.addRequest(s, "t1", segment({ startedAt: 5000, firstTokenAt: null, completedAt: null, durationMs: null, ttftMs: null, status: "running" }));
  const { turn, session } = getSessionSnapshot(fx.db, s, { now: 6000 });
  // segments 是本轮全部请求（含进行中的），completedSegments 与 session.requests 同口径
  assert.equal(turn.segments, 3);
  assert.equal(turn.completedSegments, 2);
  assert.equal(session.requests, 2);
});

test("rateFor marks short, empty, over-long and untimed segments invalid", () => {
  assert.deepEqual(rateFor({ first_token_at: 0, completed_at: 1000, output_tokens: 100 }), { genMs: 1000, tps: 100 });
  assert.equal(rateFor({ first_token_at: 0, completed_at: 199, output_tokens: 100 }).tps, null);
  assert.equal(rateFor({ first_token_at: 0, completed_at: 1000, output_tokens: 0 }).tps, null);
  assert.equal(rateFor({ first_token_at: 0, completed_at: 3_600_000, output_tokens: 100 }).tps, null);
  assert.equal(rateFor({ first_token_at: null, completed_at: 1000, output_tokens: 100 }).tps, null);
});

test("rateFor falls back to duration minus TTFT when first_token_at is missing", () => {
  assert.deepEqual(rateFor({ first_token_at: null, completed_at: 1000, duration_ms: 1000, time_to_first_token_ms: 200, output_tokens: 160 }), { genMs: 800, tps: 200 });
});

test("a turn absent from turn_usage is running and its elapsed time runs to now", (t) => {
  const fx = fixture(t);
  const now = 1_000_000;
  // 两段都已完成、下一段还没落库：这一轮仍在进行，耗时要从「现在」算，而不是停在最后一段结束的时刻
  fx.addRequest("sess-a", "t2", segment({ startedAt: now - 10_000, firstTokenAt: now - 9900, completedAt: now - 9000, durationMs: 1000, input: 0, cacheRead: 0 }));
  fx.addRequest("sess-a", "t2", segment({ startedAt: now - 5000, firstTokenAt: now - 4900, completedAt: now - 4000, durationMs: 1000, input: 0, cacheRead: 0 }));
  const { turn, turns } = getSessionSnapshot(fx.db, "sess-a", { now });
  assert.equal(turn.status, "running");
  assert.equal(turn.segments, 2);
  assert.equal(turn.elapsedMs, 10_000);
  // 没有输入 token 时命中率无从计算
  assert.equal(turn.cacheHitRate, null);
  assert.deepEqual(turns, { total: 0, finished: 0, pending: 0 });
});

test("session totals cover completed main_turn requests and cache hit rate", (t) => {
  const fx = fixture(t);
  const s = "sess-a";
  fx.addRequest(s, "t1", segment({ input: 1000, cacheRead: 900, output: 10, reasoning: 5 }));
  fx.addRequest(s, "t1", segment({ input: 500, output: 20 }));
  fx.addRequest(s, "t1", segment({ status: "cancelled", input: 9999, output: 9999 }));
  fx.addRequest(s, "t1", segment({ querySource: "compact", input: 9999 }));
  const { session } = getSessionSnapshot(fx.db, s);
  assert.deepEqual(session, { requests: 2, inputTokens: 1500, outputTokens: 30, reasoningTokens: 5, cacheReadTokens: 900, cacheHitRate: 0.6, totalTokens: 1530 });
  const empty = getSessionSnapshot(fx.db, "sess-b").session;
  assert.equal(empty.cacheHitRate, null);
});

test("trend lists the last completed request rates oldest first", (t) => {
  const fx = fixture(t);
  const s = "sess-a";
  for (const [index, output] of [10, 20, 30].entries()) {
    fx.addRequest(s, `t${index}`, segment({ startedAt: index * 10_000, firstTokenAt: index * 10_000 + 100, completedAt: index * 10_000 + 1100, output }));
  }
  fx.addRequest(s, "t9", segment({ status: "error", output: 9999 }));
  fx.addRequest(s, "t9", segment({ startedAt: 50_000, firstTokenAt: 50_100, completedAt: 50_199, output: 70 }));
  assert.deepEqual(getSessionSnapshot(fx.db, s).trend, [10, 20, 30, null]);
});

test("rows of other sessions never leak into the snapshot", (t) => {
  const fx = fixture(t);
  fx.addTurn("sess-other", "o1", "completed", 0, 1000);
  fx.addUserMessage("sess-other", 500);
  fx.addRequest("sess-other", "o1", segment({ output: 500, input: 500, providerId: "other" }));
  const snapshot = getSessionSnapshot(fx.db, "sess-a");
  assert.deepEqual(snapshot.turns, { total: 0, finished: 0, pending: 0 });
  assert.equal(snapshot.turn, null);
  assert.equal(snapshot.session.requests, 0);
  assert.equal(snapshot.provider, null);
});

test("returns null without a usable database or model_usage table", (t) => {
  assert.equal(getSessionSnapshot(null, "sess-a"), null);
  const fx = fixture(t, { modelUsage: false, turnUsage: false });
  assert.equal(getSessionSnapshot(fx.db, "sess-a"), null);
});

test("prepare drops INDEXED BY when the session index is missing", (t) => {
  const fx = fixture(t, { sessionIndex: false });
  fx.addRequest("sess-a", "t1", segment({ output: 100 }));
  assert.equal(getSessionSnapshot(fx.db, "sess-a").turn.segments, 1);
  assert.equal(prepare(fx.db, "SELECT COUNT(*) n FROM model_usage INDEXED BY model_usage_session_turn_idx WHERE session_id = ?").get("sess-a").n, 1);
});

test("subagents summarise the session's subagent_child descendants, completed rows only", (t) => {
  const fx = fixture(t);
  const s = "sess-a";
  fx.addSession(s, "/w", 0, { taskType: "interactive" });
  fx.addRequest(s, "t1", segment({ input: 1000, output: 100 }));
  fx.addSession("sub-1", "/w", 0, { parentId: s, taskType: "subagent_child" });
  fx.addRequest("sub-1", "t1", segment({ querySource: "subagent", input: 5000, output: 300, cacheRead: 4000 }));
  fx.addRequest("sub-1", "t1", segment({ querySource: "subagent", status: "cancelled", input: 9999, output: 9999 }));
  // 嵌套的子代理也算（只经由 subagent_child 向下）
  fx.addSession("sub-2", "/w", 0, { parentId: "sub-1", taskType: "subagent_child" });
  fx.addRequest("sub-2", "t1", segment({ querySource: "subagent", input: 1000, output: 50 }));
  // 子代理名下挂的其它类型会话（如 fork）、以及子代理会话名下非 subagent 的请求行（如 compact），都不算
  fx.addSession("fork-under-sub", "/w", 0, { parentId: "sub-1", taskType: "fork" });
  fx.addRequest("fork-under-sub", "t1", segment({ querySource: "subagent", input: 4444, output: 4444 }));
  fx.addRequest("sub-2", "t1", segment({ querySource: "compact", input: 6666, output: 66 }));
  // 工作流子会话、fork 与 fork 名下的子代理都不算（哪怕工作流子会话名下混进一行 subagent）；没有任何请求行的子代理不算「一个」
  fx.addSession("wf-1", "/w", 0, { parentId: s, taskType: "workflow_child" });
  fx.addRequest("wf-1", "t1", segment({ querySource: "workflow_child", input: 8888, output: 8888 }));
  fx.addRequest("wf-1", "t1", segment({ querySource: "subagent", input: 5555, output: 5555 }));
  fx.addSession("fork-1", "/w", 0, { parentId: s, taskType: "fork" });
  fx.addSession("sub-fork", "/w", 0, { parentId: "fork-1", taskType: "subagent_child" });
  fx.addRequest("sub-fork", "t1", segment({ querySource: "subagent", input: 7777, output: 7777 }));
  fx.addSession("empty", "/w", 0, { parentId: s, taskType: "subagent_child" });
  // 只有失败请求的子代理也算「一个」，token 为 0
  fx.addSession("sub-err", "/w", 0, { parentId: s, taskType: "subagent_child" });
  fx.addRequest("sub-err", "t1", segment({ querySource: "subagent", status: "error", input: 9999, output: 9999 }));
  const { session, subagents } = getSessionSnapshot(fx.db, s);
  assert.deepEqual(subagents, { sessions: 3, requests: 2, inputTokens: 6000, outputTokens: 350, reasoningTokens: 0, cacheReadTokens: 4000, cacheHitRate: 2 / 3, totalTokens: 6350 });
  assert.equal(session.totalTokens, 1100); // 主会话口径不变
});

test("a session without subagents reports zeros", (t) => {
  const fx = fixture(t);
  fx.addSession("sess-a", "/w", 0, { taskType: "interactive" });
  assert.deepEqual(getSessionSnapshot(fx.db, "sess-a").subagents, { sessions: 0, requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheHitRate: null, totalTokens: 0 });
});

test("a database that cannot describe subagents degrades to null without losing the snapshot", (t) => {
  const fx = fixture(t);
  fx.addRequest("sess-a", "t1", segment({ input: 1000, output: 100 }));
  fx.db.exec("ALTER TABLE session DROP COLUMN task_type");
  const errors = [];
  const snapshot = getSessionSnapshot(fx.db, "sess-a", { onError: (error) => errors.push(error) });
  assert.equal(snapshot.subagents, null);
  assert.equal(snapshot.session.totalTokens, 1100);
  assert.equal(errors.length, 1);
  fx.db.exec("DROP TABLE session");
  assert.equal(getSessionSnapshot(fx.db, "sess-a").subagents, null);
});
