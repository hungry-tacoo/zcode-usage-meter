// 一键更新：用户在面板里点了「更新到 x.y.z」之后，调用 ZCode 自带的命令行
//   zcode.cjs plugins update <插件>@<市场> --json
// 与「设置 → 插件」里的更新是同一套逻辑：下载、校验、替换都由 ZCode 自己完成，插件不下载、不改自己的文件。
// 不点按钮就永远不会执行。更新完要重启 ZCode 才生效：新旧版本目录并存，重启之前跑的一直是旧版本。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const TIMEOUT_MS = 5 * 60 * 1000;
const MAX_DETAIL = 240;

// ZCode 自带的命令行在安装目录的 resources/glm/zcode.cjs（与 app.asar 同级）。
export function locateCli({ resourcesPath = process.resourcesPath, exists = existsSync } = {}) {
  const file = resourcesPath ? join(resourcesPath, "glm", "zcode.cjs") : null;
  return file && exists(file) ? file : null;
}

const cleanLine = (text) => String(text ?? "").replace(/[\x00-\x1f]+/g, " ").trim().slice(0, MAX_DETAIL) || null;

// ZCode 在 diagnostics 里给出的原因：「代码：说明」，最多两条。内容是 ZCode 自己生成的说明文字，不含用户数据。
const describe = (diagnostics) => {
  const items = (Array.isArray(diagnostics) ? diagnostics : []).filter((item) => item && typeof item === "object");
  const text = items
    .map((item) => [item.code, item.message].filter((part) => typeof part === "string" && part.trim()).map((part) => part.trim()).join(": "))
    .filter(Boolean)
    .slice(0, 2)
    .join(" | ");
  return text.replace(/[\x00-\x1f]+/g, " ").slice(0, MAX_DETAIL) || null;
};

// stdout 里的一段 JSON（--json 模式下整个 stdout 就是它；万一前后混进了别的输出，就从第一个 { 取到最后一个 }）。
function jsonOf(stdout) {
  const text = String(stdout ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

const versionOf = (value) => (typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value.trim()) ? value.trim() : null);

// 命令的输出 → 结果：
//   成功 { ok: true, version, previousVersion, changed }
//   失败 { ok: false, error, detail?, version?, previousVersion? }
//     error：failed（ZCode 报告更新失败）/ no-output（没有可解析的输出）/ spawn（没能启动）/ timeout / cli-not-found
export function resultOf(stdout, stderr) {
  const json = jsonOf(stdout);
  if (!json) return { ok: false, error: "no-output", detail: cleanLine(String(stderr ?? "").split(/\r?\n/)[0]) };
  const version = versionOf(json.version);
  const previousVersion = versionOf(json.previousVersion);
  if (json.ok === false || !version) {
    return { ok: false, error: "failed", detail: describe(json.diagnostics), ...(version ? { version } : {}), ...(previousVersion ? { previousVersion } : {} ) };
  }
  return { ok: true, version, ...(previousVersion ? { previousVersion } : {}), changed: version !== previousVersion };
}

// 创建更新器。spawn / execPath / cli / env 可注入，便于测试。run() 不抛错；并发调用共用同一次。
export function createSelfUpdater({ pluginId, spawn: spawnImpl = spawn, execPath = process.execPath, cli = locateCli(), env = process.env, timeoutMs = TIMEOUT_MS } = {}) {
  let inFlight = null;
  return {
    get available() { return Boolean(cli); },
    run() {
      inFlight ??= new Promise((resolve) => {
        if (!cli) { resolve({ ok: false, error: "cli-not-found" }); return; }
        let out = "";
        let err = "";
        let settled = false;
        let timer = null;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        let child;
        try {
          // 用 ZCode 自己的可执行文件当 Node 跑（和 ZCode 启动 app-server 的方式一样），不依赖用户机器上装没装 node。
          // NODE_USE_SYSTEM_CA=1 让这个子进程在 Node 自带的根证书之外也信操作系统信任的根证书（宿主的环境里已经有就不覆盖）：
          // 本机的代理、企业网关重签了 GitHub 的证书时，不加它更新命令会以 UNABLE_TO_VERIFY_LEAF_SIGNATURE 失败——
          // ZCode 的扩展宿主进程里这个变量不生效（2026-12-31 实测），所以在这里给子进程兜底。它不是关闭校验。
          child = spawnImpl(execPath, [cli, "plugins", "update", pluginId, "--json"], { env: { NODE_USE_SYSTEM_CA: "1", ...env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        } catch (error) {
          finish({ ok: false, error: "spawn", detail: cleanLine(error?.code ?? error?.message) });
          return;
        }
        timer = setTimeout(() => { child.kill(); finish({ ok: false, error: "timeout" }); }, timeoutMs);
        // 只留前面一段输出：失败时 ZCode 可能打印很长的诊断，结果里用不到那么多
        child.stdout?.on("data", (chunk) => { if (out.length < 64_000) out += chunk; });
        child.stderr?.on("data", (chunk) => { if (err.length < 4_000) err += chunk; });
        child.on("error", (error) => finish({ ok: false, error: "spawn", detail: cleanLine(error?.code ?? error?.message) }));
        child.on("close", () => finish(resultOf(out, err)));
      }).finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}
