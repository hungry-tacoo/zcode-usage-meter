import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSelfUpdater, locateCli, resultOf } from "../plugins/zcode-usage-meter/scripts/self-update.mjs";

// 2026-12-24 实测的两份输出（已装 1.2.0，市场也是 1.2.0）：成功 / 失败
const FRESH = { pluginId: "zcode-usage-meter@zcode-usage-meter-market", ok: true, previousVersion: "1.2.0", version: "1.2.0",
  installed: [{ enabled: true, id: "zcode-usage-meter@zcode-usage-meter-market", marketplace: "zcode-usage-meter-market", name: "zcode-usage-meter", scope: "user",
    installPath: "C:\\Users\\someone\\.zcode\\cli\\plugins\\cache\\zcode-usage-meter-market\\zcode-usage-meter\\1.2.0", installedAt: "2026-12-24T09:33:33.102Z", version: "1.2.0" }],
  diagnostics: [] };
const FAILED = { pluginId: "zcode-usage-meter@zcode-usage-meter-market", ok: false, previousVersion: "1.2.0", installed: [],
  diagnostics: [{ code: "plugin_archive_fetch_failed", message: "Failed to materialize public GitHub plugin source archive https://github.com/hungry-tacoo/zcode-usage-meter.git: fetch failed", severity: "error", pluginId: "zcode-usage-meter-market" }] };
const REASON = "plugin_archive_fetch_failed: Failed to materialize public GitHub plugin source archive https://github.com/hungry-tacoo/zcode-usage-meter.git: fetch failed";

test("the output of `zcode.cjs plugins update --json` becomes a result", () => {
  assert.deepEqual(resultOf(JSON.stringify(FRESH, null, 2), ""), { ok: true, version: "1.2.0", previousVersion: "1.2.0", changed: false });
  assert.deepEqual(resultOf('{"ok":true,"previousVersion":"1.2.0","version":"1.3.0","diagnostics":[]}', ""), { ok: true, version: "1.3.0", previousVersion: "1.2.0", changed: true });
  // 失败：带上 ZCode 给的原因（代码：说明）
  assert.deepEqual(resultOf(JSON.stringify(FAILED), ""), { ok: false, error: "failed", detail: REASON, previousVersion: "1.2.0" });
  // 没有可解析的输出：原因取 stderr 的第一行
  assert.deepEqual(resultOf("", "Error: spawn ENOENT\n    at somewhere"), { ok: false, error: "no-output", detail: "Error: spawn ENOENT" });
  // stderr 是空的就说不出原因
  assert.deepEqual(resultOf("    at somewhere", ""), { ok: false, error: "no-output", detail: null });
  // 前后混进了别的输出：仍然取得到那段 JSON
  assert.equal(resultOf(`warn: something\n${JSON.stringify(FRESH)}\ndone`, "").ok, true);
  // 说是成功但没有版本号、或版本号不像版本：都按失败处理（绝不报告「已更新到 undefined」）
  assert.deepEqual(resultOf('{"ok":true}', ""), { ok: false, error: "failed", detail: null });
  assert.deepEqual(resultOf('{"ok":true,"version":"<img src=x>"}', ""), { ok: false, error: "failed", detail: null });
  // 诊断最多两条、总共不超过 240 字符，控制字符换成空格
  const noisy = resultOf(JSON.stringify({ ok: false, diagnostics: [
    { code: "a", message: "one\ntwo", severity: "error" }, { severity: "error" }, { code: "c", message: "x".repeat(400) }, { code: "d", message: "four" },
  ] }), "");
  assert.equal(noisy.detail.length, 240);
  assert.deepEqual([noisy.detail.startsWith("a: one two | c: "), noisy.detail.includes("four")], [true, false]);
});

test("locateCli finds ZCode's command line next to app.asar, or admits it cannot", (t) => {
  const root = mkdtempSync(join(tmpdir(), "usage-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "glm", "zcode.cjs");
  assert.equal(locateCli({ resourcesPath: root, exists: (path) => path === file }), file);
  assert.equal(locateCli({ resourcesPath: root, exists: () => false }), null);
  assert.equal(locateCli({ resourcesPath: null, exists: () => true }), null);
  assert.equal(locateCli({ resourcesPath: undefined, exists: () => true }), null);
});

// 假的子进程：记下启动参数，回放脚本给的输出。close 触发子进程的 close 事件。
const emitter = () => ({ handlers: [], on(type, handler) { assert.equal(type, "data"); this.handlers.push(handler); }, emit(chunk) { for (const handler of this.handlers) handler(chunk); } });
function fakeSpawn(run) {
  const children = [];
  const spawn = (execPath, args, options) => {
    const child = { execPath, args, options, stdout: emitter(), stderr: emitter(), handlers: {}, killed: 0 };
    child.on = (type, handler) => { (child.handlers[type] ??= []).push(handler); };
    child.kill = () => { child.killed++; };
    children.push(child);
    queueMicrotask(() => run(child));
    return child;
  };
  return { spawn, children };
}
const close = (child, code) => { for (const handler of child.handlers.close ?? []) handler(code); };
const CLI = "D:/ZCode/resources/glm/zcode.cjs";

test("the updater runs ZCode's own command line with ZCode's executable as Node, and reports what it printed", async () => {
  const { spawn, children } = fakeSpawn((child) => { child.stdout.emit(JSON.stringify(FRESH)); close(child, 0); });
  const updater = createSelfUpdater({ pluginId: "zcode-usage-meter@zcode-usage-meter-market", spawn, execPath: "D:/ZCode/ZCode.exe", cli: CLI, env: { PATH: "x", NODE_USE_SYSTEM_CA: "1" } });
  assert.equal(updater.available, true);
  assert.deepEqual(await updater.run(), { ok: true, version: "1.2.0", previousVersion: "1.2.0", changed: false });
  assert.equal(children.length, 1);
  // 参数就是 ZCode 的更新命令；环境变量原样带进去，再加 ELECTRON_RUN_AS_NODE（ZCode 自己启动 app-server 也是这么做的）
  assert.equal(children[0].execPath, "D:/ZCode/ZCode.exe");
  assert.deepEqual(children[0].args, [CLI, "plugins", "update", "zcode-usage-meter@zcode-usage-meter-market", "--json"]);
  assert.deepEqual([children[0].options.env.ELECTRON_RUN_AS_NODE, children[0].options.env.PATH, children[0].options.env.NODE_USE_SYSTEM_CA, children[0].options.windowsHide], ["1", "x", "1", true]);
  // 失败输出照实报告，不抛错
  const failing = fakeSpawn((child) => { child.stdout.emit(JSON.stringify(FAILED)); close(child, 1); });
  assert.deepEqual(await createSelfUpdater({ pluginId: "p", spawn: failing.spawn, cli: CLI }).run(), { ok: false, error: "failed", detail: REASON, previousVersion: "1.2.0" });
});

test("the update command trusts the operating system's roots too, unless the host already decided otherwise", async () => {
  // ZCode 的扩展宿主里 NODE_USE_SYSTEM_CA 不生效（2026-12-31 实测）：本机代理重签 GitHub 证书时，更新命令会以
  // UNABLE_TO_VERIFY_LEAF_SIGNATURE 失败。给子进程兜底成 1；宿主的环境里已经有值（哪怕是 0）就尊重它。
  const run = async (env) => {
    const { spawn, children } = fakeSpawn((child) => { child.stdout.emit(JSON.stringify(FRESH)); close(child, 0); });
    await createSelfUpdater({ pluginId: "p", spawn, execPath: "D:/ZCode/ZCode.exe", cli: CLI, env }).run();
    return children[0].options.env;
  };
  assert.deepEqual([await run({ PATH: "x" }), await run({ PATH: "x", NODE_USE_SYSTEM_CA: "0" })], [
    { PATH: "x", ELECTRON_RUN_AS_NODE: "1", NODE_USE_SYSTEM_CA: "1" },
    { PATH: "x", NODE_USE_SYSTEM_CA: "0", ELECTRON_RUN_AS_NODE: "1" },
  ]);
});

test("concurrent clicks share one run; the next click after it finished runs again", async () => {
  let finish = null;
  const { spawn, children } = fakeSpawn((child) => { finish = () => { child.stdout.emit(JSON.stringify(FRESH)); close(child, 0); }; });
  const updater = createSelfUpdater({ pluginId: "p", spawn, cli: CLI });
  const first = [updater.run(), updater.run()];
  assert.equal(children.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  assert.deepEqual(await Promise.all(first), [{ ok: true, version: "1.2.0", previousVersion: "1.2.0", changed: false }, { ok: true, version: "1.2.0", previousVersion: "1.2.0", changed: false }]);
  const again = updater.run();
  assert.equal(children.length, 2);
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  await again;
});

test("a missing CLI, a spawn error and a timeout all come back as results, never as exceptions", async () => {
  const none = createSelfUpdater({ pluginId: "p", spawn: () => { throw new Error("must not be called"); }, cli: null });
  assert.equal(none.available, false);
  assert.deepEqual(await none.run(), { ok: false, error: "cli-not-found" });
  const errored = fakeSpawn((child) => { for (const handler of child.handlers.error ?? []) handler(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })); });
  assert.deepEqual(await createSelfUpdater({ pluginId: "p", spawn: errored.spawn, cli: CLI }).run(), { ok: false, error: "spawn", detail: "ENOENT" });
  // spawn 自己同步抛错（参数不合法等）
  const throwing = { spawn: () => { throw new Error("bad arguments"); } };
  assert.deepEqual(await createSelfUpdater({ pluginId: "p", spawn: throwing.spawn, cli: CLI }).run(), { ok: false, error: "spawn", detail: "bad arguments" });
  // 超时：杀掉子进程，按超时报告；之后子进程再有输出也不改结果
  const slow = fakeSpawn((child) => { setTimeout(() => { child.stdout.emit(JSON.stringify(FRESH)); close(child, 0); }, 60); });
  assert.deepEqual(await createSelfUpdater({ pluginId: "p", spawn: slow.spawn, cli: CLI, timeoutMs: 20 }).run(), { ok: false, error: "timeout" });
  assert.equal(slow.children[0].killed, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
});
