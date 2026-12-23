import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
// 主插件的这些文件在每个伴生插件里各有一份生成副本：改了主插件必须跑一次同步脚本。
const SHARED = {
  "zcode-usage-tokens": ["scripts/db.mjs", "scripts/stats.mjs", "scripts/format.mjs", "dashboard/index.html"],
  "zcode-usage-subagents": ["scripts/db.mjs", "scripts/stats.mjs", "scripts/format.mjs"],
};
const total = () => Object.values(SHARED).reduce((sum, files) => sum + files.length, 0);

test("the companions' shared files are byte-identical copies of the main plugin's", () => {
  const result = spawnSync(process.execPath, ["scripts/sync-companion.mjs", "--check"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, (result.stdout + result.stderr).trim());
  assert.match(result.stdout, new RegExp(`in sync \\(${total()}/${total()} files were already identical\\)`));
});

// 「改坏 → 检查失败 → 同步 → 恢复」在临时副本上做：各测试文件并行运行，不能动仓库里的源文件。
for (const [plugin, file] of [["zcode-usage-tokens", "scripts/format.mjs"], ["zcode-usage-subagents", "scripts/format.mjs"], ["zcode-usage-subagents", "scripts/stats.mjs"]]) {
  test(`the sync script rewrites a drifted copy and then reports in sync (${plugin}/${file})`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "usage-hub-sync-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    cpSync(join(repoRoot, "plugins"), join(root, "plugins"), { recursive: true });
    cpSync(join(repoRoot, "scripts"), join(root, "scripts"), { recursive: true });
    const run = (args) => spawnSync(process.execPath, ["scripts/sync-companion.mjs", ...args], { cwd: root, encoding: "utf8" });
    const target = join(root, "plugins", plugin, file);
    const original = readFileSync(target);

    assert.equal(run(["--check"]).status, 0);
    writeFileSync(target, `${original}\n// drift\n`);
    assert.equal(run(["--check"]).status, 1, "副本被改过后 --check 必须失败");
    assert.equal(run([]).status, 0);
    assert.ok(readFileSync(target).equals(original), "同步后应与主插件逐字节一致");
    assert.equal(run(["--check"]).status, 0);
    for (const [name, files] of Object.entries(SHARED)) {
      for (const shared of files) {
        assert.ok(readFileSync(join(root, "plugins", name, shared)).equals(readFileSync(join(root, "plugins", "zcode-usage-meter", shared))), `${name}/${shared}`);
      }
    }
  });
}
