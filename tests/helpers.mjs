// 测试夹具：最小的 usage 库（只含被查询用到的列），不读真实数据。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// node:sqlite 在 import 时发出 ExperimentalWarning，先摘掉默认打印再加载，保持测试输出干净。
process.removeAllListeners("warning");
const { DatabaseSync } = await import("node:sqlite");

export function createUsageDb({ turnUsage = true, sessionIndex = true, modelUsage = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "usage-hub-"));
  const path = join(dir, "usage.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, data TEXT NOT NULL, sequence INTEGER);
    CREATE INDEX message_session_sequence_idx ON message(session_id, sequence, time_created, id);
  `);
  if (modelUsage) {
    db.exec(`
      CREATE TABLE model_usage (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT, query_source TEXT NOT NULL,
        provider_id TEXT, model_id TEXT, status TEXT NOT NULL, started_at INTEGER NOT NULL, first_token_at INTEGER,
        completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, input_tokens INTEGER,
        output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_input_tokens INTEGER);
      CREATE INDEX model_usage_query_source_idx ON model_usage(query_source);
    `);
    if (sessionIndex) db.exec("CREATE INDEX model_usage_session_turn_idx ON model_usage(session_id, turn_id)");
  }
  if (turnUsage) {
    db.exec(`CREATE TABLE turn_usage (session_id TEXT NOT NULL, turn_id TEXT NOT NULL, status TEXT NOT NULL,
      started_at INTEGER NOT NULL, completed_at INTEGER);
      CREATE INDEX turn_usage_session_idx ON turn_usage(session_id, turn_id)`);
  }
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
    time_updated INTEGER NOT NULL, time_deleted INTEGER, task_type TEXT)`);

  let sequence = 0;
  return {
    db,
    path,
    addTurn(sessionId, turnId, status, startedAt, completedAt) {
      db.prepare("INSERT INTO turn_usage VALUES (?, ?, ?, ?, ?)").run(sessionId, turnId, status, startedAt, completedAt);
    },
    addSession(id, directory, timeUpdated, { parentId = null, deleted = 0, taskType = null } = {}) {
      db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run(id, parentId, directory, timeUpdated, deleted, taskType);
    },
    addUserMessage(sessionId, at, { synthetic = false } = {}) {
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)").run(`msg-${++sequence}`, sessionId, at, at, JSON.stringify({ role: "user", synthetic }), sequence);
    },
    addRequest(sessionId, turnId, {
      querySource = "main_turn", status = "completed", startedAt = 0, firstTokenAt = null, completedAt = null,
      durationMs = null, ttftMs = null, input = 0, output = 0, reasoning = 0, cacheRead = 0, providerId = null, modelId = null,
    } = {}) {
      db.prepare("INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        `usage-${++sequence}`, sessionId, turnId, querySource, providerId, modelId, status, startedAt, firstTokenAt,
        completedAt, durationMs, ttftMs, input, output, reasoning, cacheRead,
      );
    },
    close() {
      try {
        db.close();
      } catch {
        // 测试可能已提前关掉连接来验证没有残留句柄
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
