// 检查有没有新版本：只读、只发一个 GET、查不到就安静跳过。
// 检查本身不安装任何东西；安装只在用户点了面板里的「更新」按钮之后发生，走 ZCode 自带的更新命令（见 self-update.mjs）。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 这个项目发布在哪（GitHub 市场清单里的 repo）。只有从这个来源安装的才检查更新：
// 从本地目录装的、别人 fork 后自己装的，不受打扰。
export const PUBLISHED_AS = "hungry-tacoo/zcode-usage-meter";
export const PUBLISHED_PLUGIN = "zcode-usage-meter";
const MANIFEST_URL = `https://raw.githubusercontent.com/${PUBLISHED_AS}/main/marketplace.json`;

export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 有新版本不用急着知道：6 小时查一次
const REQUEST_TIMEOUT_MS = 8000;

// 语义化版本比较：按数字逐段比。 prerelease（1.2.0-beta.1）排在同号正式版之前。
// 返回正数表示 a 比 b 新，负数表示更旧，0 表示相同。
export function compareVersions(a, b) {
  const parse = (text) => {
    const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(String(text ?? "").trim());
    if (!match) return null;
    return { core: [match[1], match[2], match[3]].map((part) => Number(part ?? 0)), pre: match[4] ? match[4].split(".") : [] };
  };
  const left = parse(a), right = parse(b);
  if (!left || !right) return 0; // 认不出的版本号当「说不出新旧」，不提醒
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i];
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (Number(x) !== Number(y)) return Number(x) - Number(y); }
    else if (nx !== ny) return nx ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// 从插件自己的路径（…/plugins/cache/<市场名>/<插件名>/<版本>/）往上看两级，取市场名。
// 路径形状对不上（比如直接从仓库目录运行）返回 null。
export function marketplaceNameOf(rootPath) {
  if (typeof rootPath !== "string" || !rootPath) return null;
  const parts = rootPath.split(/[\\/]+/).filter(Boolean);
  // 最后四段依次是：cache / 市场名 / 插件名 / 版本号
  const [cache, market, plugin, version] = parts.slice(-4);
  if (cache !== "cache" || plugin !== PUBLISHED_PLUGIN || !/^\d+\.\d+\.\d+/.test(version)) return null;
  return market;
}

// 这个市场是不是就是本项目发布的那个 GitHub 仓库。
export function isPublishedInstall(rootPath, { home = homedir(), exists = existsSync, read = readFileSync } = {}) {
  const market = marketplaceNameOf(rootPath);
  if (!market) return false;
  const file = join(home, ".zcode", "cli", "plugins", "known_marketplaces.json");
  try {
    if (!exists(file)) return false;
    const list = JSON.parse(read(file, "utf8"))?.marketplaces ?? [];
    const entry = list.find((item) => item.id === market || item.name === market);
    return entry?.source?.source === "github" && entry?.source?.repo?.toLowerCase() === PUBLISHED_AS;
  } catch {
    return false;
  }
}

// 市场清单里主插件的版本号；清单形状不对时返回 null。
export function publishedVersionOf(manifest) {
  const plugins = Array.isArray(manifest?.plugins) ? manifest.plugins : [];
  const entry = plugins.find((plugin) => plugin?.name === PUBLISHED_PLUGIN);
  return typeof entry?.version === "string" && entry.version.trim() ? entry.version.trim() : null;
}

// 创建检查器。fetchImpl / now 可注入，便于测试。
// 返回 { check, lastError }：
//   check() 不会抛错，返回 { version }（有新版本）或 null（没有 / 查不到 / 本地安装）。
//   lastError 是最近一次没查成的原因（字符串），查成了或本来就不该查时为 null。
//   对用户永远是安静的——不上报、不弹窗；但调用方（扩展端）可以把它写进日志，
//   否则「连不上」和「没有新版本」从外面分不出来，功能静默失效了也没人知道。
export function createUpdateChecker({ rootPath, currentVersion, fetch: fetchImpl = globalThis.fetch, now = Date.now, home, exists, read, intervalMs = CHECK_INTERVAL_MS } = {}) {
  let lastCheckAt = -Infinity;
  let latest = null; // { version }：上一次查到的新版本，限频期间沿用
  let lastError = null;

  async function fetchManifest() {
    const response = await fetchImpl(MANIFEST_URL, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: "error" });
    if (!response.ok) return null;
    return await response.json();
  }

  // 把各种失败归成一句人看得懂的原因（不含 URL 以外的东西；这个地址本来就是公开的）。
  const describe = (error) => {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timeout";
    const code = error?.cause?.code ?? error?.code;
    if (typeof code === "string") return `network (${code})`;
    return error instanceof SyntaxError ? "manifest is not valid JSON" : (error?.message ?? String(error)).slice(0, 120);
  };

  return {
    get lastError() { return lastError; },
    async check({ force = false } = {}) {
      // 本地运行、或不是从这个项目的 GitHub 市场装的：不查
      if (!isPublishedInstall(rootPath, { home, exists, read })) { lastError = null; return null; }
      if (!force && now() - lastCheckAt < intervalMs) return latest;
      lastCheckAt = now();
      try {
        const published = publishedVersionOf(await fetchManifest());
        latest = published && compareVersions(published, currentVersion) > 0 ? { version: published } : null;
        lastError = null;
      } catch (error) {
        latest = null; // 没网、超时、清单坏了：安静跳过，下次到点再试
        lastError = describe(error);
      }
      return latest;
    },
  };
}
