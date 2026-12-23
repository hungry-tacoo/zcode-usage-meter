// 会话用量快照：轮数、本轮、速率、TTFT、缓存命中、会话累计、近期走势。
// 「步」= 已完成的主对话请求：本轮的 completedSegments 与会话的 session.requests 同口径，进行中的那一步不计。
// 只读查询；所有 model_usage 访问都按会话走索引（见 db.mjs 的 USAGE_INDEX）。
import { openUsageDb, prepare, USAGE_INDEX } from "./db.mjs";

// 有效样本：最短净生成 200ms（更短的请求速率抖动过大），最长 1 小时。
export const MIN_GEN_MS = 200;
export const MAX_GEN_MS = 3_600_000;
export const SPARK_SIZE = 8;

const MAIN = `FROM model_usage INDEXED BY ${USAGE_INDEX} WHERE session_id = ? AND query_source = 'main_turn'`;
const SEGMENT_COLUMNS = "first_token_at, completed_at, duration_ms, time_to_first_token_ms, input_tokens, output_tokens, reasoning_tokens, cache_read_input_tokens";

const round1 = (value) => Math.round(value * 10) / 10;
const sum = (value) => (Number.isFinite(value) ? value : 0);
const isFinite = Number.isFinite;

// 一段请求的速率：净生成耗时不含首字等待；缺 first_token_at 时用 duration_ms − TTFT。
export function rateFor(row) {
  const output = sum(row.output_tokens);
  let genMs = null;
  if (isFinite(row.first_token_at) && isFinite(row.completed_at) && row.completed_at > row.first_token_at) {
    genMs = row.completed_at - row.first_token_at;
  } else if (isFinite(row.duration_ms) && isFinite(row.time_to_first_token_ms) && row.duration_ms > row.time_to_first_token_ms) {
    genMs = row.duration_ms - row.time_to_first_token_ms;
  }
  const valid = genMs != null && genMs >= MIN_GEN_MS && genMs < MAX_GEN_MS && output > 0;
  return { genMs, tps: valid ? round1((output / genMs) * 1000) : null };
}

const isMissingTable = (error) => /no such table/i.test(String(error?.message));

// 轮数 = 已结束的轮（turn_usage 只在轮次结束时落库）+ 晚于最后一轮的用户消息（进行中/排队中）。
function countTurns(db, sessionId) {
  let finished = 0;
  let lastAt = 0;
  try {
    const row = prepare(db, "SELECT COUNT(*) n, COALESCE(MAX(COALESCE(completed_at, started_at)), 0) last FROM turn_usage WHERE session_id = ?").get(sessionId);
    finished = row.n;
    lastAt = row.last;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
  const pending = prepare(db, "SELECT COUNT(*) n FROM message WHERE session_id = ? AND time_created > ? AND json_valid(data)" +
    " AND json_extract(data, '$.role') = 'user' AND COALESCE(json_extract(data, '$.synthetic'), 0) = 0").get(sessionId, lastAt).n;
  return { total: finished + pending, finished, pending };
}

function turnStatus(db, sessionId, turnId) {
  try {
    return prepare(db, "SELECT status FROM turn_usage WHERE session_id = ? AND turn_id = ?").get(sessionId, turnId)?.status ?? "running";
  } catch (error) {
    if (isMissingTable(error)) return "running";
    throw error;
  }
}

function summarizeTurn(db, sessionId, turnId, rows, now) {
  const rates = rows.map(rateFor);
  const rated = rates.map((rate) => rate.tps).filter((tps) => tps != null);
  const first = rows[0];
  const last = rows[rows.length - 1];
  const column = (name) => rows.reduce((total, row) => total + sum(row[name]), 0);
  const input = column("input_tokens");
  const cacheRead = column("cache_read_input_tokens");
  const status = turnStatus(db, sessionId, turnId);
  // 进行中的轮次：请求段落库有延迟，耗时以「现在」为准，否则会停在最后一段结束的时刻。
  const end = status === "running" || !isFinite(last?.completed_at) ? now : last.completed_at;
  return {
    turnId,
    status,
    segments: rows.length,
    completedSegments: rows.filter((row) => row.status === "completed").length,
    ttftMs: rows.map((row) => row.time_to_first_token_ms).find(isFinite) ?? null,
    elapsedMs: Math.max(0, end - first.started_at),
    outputTokens: column("output_tokens"),
    reasoningTokens: column("reasoning_tokens"),
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheHitRate: input > 0 ? cacheRead / input : null,
    tps: rated.at(-1) ?? null,
    peakTps: rated.length ? Math.max(...rated) : null,
    avgTps: rated.length ? round1(rated.reduce((total, tps) => total + tps, 0) / rated.length) : null,
    spark: rates.slice(-SPARK_SIZE).map((rate) => rate.tps),
  };
}

function snapshot(db, sessionId, now) {
  const turns = countTurns(db, sessionId);
  const last = prepare(db, `SELECT turn_id, provider_id, model_id ${MAIN} AND turn_id IS NOT NULL ORDER BY started_at DESC LIMIT 1`).get(sessionId);
  const totals = prepare(db, `SELECT COUNT(*) requests, SUM(input_tokens) input, SUM(output_tokens) output, SUM(reasoning_tokens) reasoning, SUM(cache_read_input_tokens) cache ${MAIN} AND status = 'completed'`).get(sessionId);
  const recent = prepare(db, `SELECT ${SEGMENT_COLUMNS} ${MAIN} AND status = 'completed' ORDER BY completed_at DESC LIMIT ${SPARK_SIZE}`).all(sessionId);
  let turn = null;
  if (last?.turn_id) {
    const rows = prepare(db, `SELECT started_at, status, ${SEGMENT_COLUMNS} ${MAIN} AND turn_id = ? ORDER BY started_at ASC`).all(sessionId, last.turn_id);
    turn = summarizeTurn(db, sessionId, last.turn_id, rows, now);
  }
  const input = sum(totals?.input);
  const output = sum(totals?.output);
  const cacheRead = sum(totals?.cache);
  return {
    sessionId,
    turns,
    turn,
    session: {
      requests: totals?.requests ?? 0,
      inputTokens: input,
      outputTokens: output,
      reasoningTokens: sum(totals?.reasoning),
      cacheReadTokens: cacheRead,
      cacheHitRate: input > 0 ? cacheRead / input : null,
      totalTokens: input + output,
    },
    trend: recent.map((row) => rateFor(row).tps).reverse(),
    provider: last?.provider_id ? { providerId: last.provider_id, modelId: last.model_id ?? null } : null,
  };
}

// 子代理：沿 parent_id 向下的 subagent_child 会话（只经由子代理向下；工作流子会话、fork 及 fork 名下的子代理不算）。
// 「N 个」= 至少有一条子代理请求的会话数；token 与主对话同口径，只算已完成的请求。
// 先按 task_type / parent_id 取出子代理会话、再按会话索引聚合（用哪个索引由查询计划决定）：真实库实测无子代理 0.2ms、29 个子代理 13ms（不筛 task_type 要 90–200ms）。
const SUBAGENT_SESSIONS = `WITH RECURSIVE agents(id) AS (
  SELECT id FROM session WHERE parent_id = ? AND task_type = 'subagent_child'
  UNION ALL SELECT s.id FROM session s JOIN agents a ON s.parent_id = a.id WHERE s.task_type = 'subagent_child')`;
const SUBAGENT_COLUMNS = ["input_tokens", "output_tokens", "reasoning_tokens", "cache_read_input_tokens"];

function summarizeSubagents(db, sessionId) {
  const row = prepare(db, `${SUBAGENT_SESSIONS}
    SELECT COUNT(DISTINCT m.session_id) sessions, SUM(m.status = 'completed') requests,
      ${SUBAGENT_COLUMNS.map((column) => `SUM(CASE WHEN m.status = 'completed' THEN m.${column} ELSE 0 END) ${column}`).join(", ")}
    FROM model_usage m INDEXED BY ${USAGE_INDEX}
    WHERE m.session_id IN (SELECT id FROM agents) AND m.query_source = 'subagent'`).get(sessionId);
  const input = sum(row?.input_tokens);
  const cacheRead = sum(row?.cache_read_input_tokens);
  return {
    sessions: row?.sessions ?? 0,
    requests: row?.requests ?? 0,
    inputTokens: input,
    outputTokens: sum(row?.output_tokens),
    reasoningTokens: sum(row?.reasoning_tokens),
    cacheReadTokens: cacheRead,
    cacheHitRate: input > 0 ? cacheRead / input : null,
    totalTokens: input + sum(row?.output_tokens),
  };
}

// 库不可用或查询失败返回 null（可通过 onError 拿到原因），界面显示 "—"。
export function getSessionSnapshot(db, sessionId, { now = Date.now(), onError } = {}) {
  if (!db || !sessionId) return null;
  try {
    const result = snapshot(db, sessionId, now);
    // 子代理只是附加信息：查不了（旧版库没有 session.task_type / parent_id）就按「不可用」降级，不让整份快照失效。
    try {
      result.subagents = summarizeSubagents(db, sessionId);
    } catch (error) {
      onError?.(error);
      result.subagents = null;
    }
    return result;
  } catch (error) {
    onError?.(error);
    return null;
  }
}

// 每次读取单独开一个只读连接、读完即关：不长期占用 ZCode 的库文件（Windows 上残留句柄会锁文件）。
// 库文件不存在时返回 null 且不调用 onError（由调用方在启动时检查一次并告警）。
export async function readSessionSnapshot(dbPath, sessionId, { now, onError } = {}) {
  const db = await openUsageDb(dbPath, { onError });
  if (!db) return null;
  try {
    return getSessionSnapshot(db, sessionId, { now, onError });
  } finally {
    try {
      db.close();
    } catch (error) {
      onError?.(error);
    }
  }
}
