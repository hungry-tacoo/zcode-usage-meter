import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUsageDb } from "./helpers.mjs";
import { readSessionSnapshot } from "../plugins/zcode-usage-meter/scripts/stats.mjs";

const segment = { startedAt: 0, firstTokenAt: 100, completedAt: 1100, durationMs: 1100, ttftMs: 800, output: 100 };

test("readSessionSnapshot opens, reads and closes the database on every call", async (t) => {
  const fx = createUsageDb();
  t.after(() => fx.close());
  fx.addRequest("sess-a", "t1", segment);
  assert.equal((await readSessionSnapshot(fx.path, "sess-a")).turn.segments, 1);
  // 没有残留连接：关掉夹具自己的连接后库文件立即可删（Windows 上残留句柄会锁文件）。
  fx.db.close();
  rmSync(fx.path);
});

test("readSessionSnapshot returns null without a database file and reports other failures", async (t) => {
  const errors = [];
  assert.equal(await readSessionSnapshot(join(tmpdir(), "usage-hub-missing", "db.sqlite"), "sess-a", { onError: (error) => errors.push(error) }), null);
  assert.deepEqual(errors, []);
  const fx = createUsageDb({ modelUsage: false, turnUsage: false });
  t.after(() => fx.close());
  assert.equal(await readSessionSnapshot(fx.path, "sess-a", { onError: (error) => errors.push(error) }), null);
  assert.match(errors[0].message, /no such table/i);
});

test("readSessionSnapshot reports a database that exists but cannot be opened", async () => {
  const errors = [];
  // 目录不是数据库：打开即失败，原因要交给调用方记日志
  assert.equal(await readSessionSnapshot(tmpdir(), "sess-a", { onError: (error) => errors.push(error) }), null);
  assert.equal(errors.length, 1);
});
