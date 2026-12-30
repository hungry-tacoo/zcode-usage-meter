#!/usr/bin/env node
// /usage 报告：node scripts/usage-cli.mjs [sessionId] [--json]
// 解析当前会话 → 只读 usage 库快照 → 各额度源 → 中文文本（或 --json）。与 extension 复用同一套模块。
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultDbPath, openUsageDb, prepare } from "./db.mjs";
import { readSessionSnapshot } from "./stats.mjs";
import { compact, failureText, formatDuration, formatPercent, formatRate, pickCopy, sparkBars } from "./format.mjs";
import { candidateProviderConfigPaths, findProviderConfig, loadProviderRules } from "./credentials.mjs";
import { createQuotaService } from "./quota.mjs";

export const PLUGIN_NAME = "zcode-usage-meter";
const ZH = pickCopy("zh-CN");
const SHANGHAI = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });

// 会话解析顺序：显式参数 → 钩子/运行时注入的环境变量 → 当前目录最近更新的顶层会话 → 全局最近活动的主会话。
export function resolveSessionId(db, { arg, env = process.env, cwd = process.cwd() } = {}) {
  const explicit = [arg, env.ZCODE_SESSION_ID, env.CLAUDE_SESSION_ID].map((value) => (typeof value === "string" ? value.trim() : "")).find(Boolean);
  if (explicit) return explicit;
  if (!db) return null;
  // 同一目录可能有多个会话（主会话与子代理）：先取最近更新的顶层会话，再退到不带 parent 过滤的写法。
  const byDirectory = [
    "SELECT id FROM session WHERE directory = ? AND parent_id IS NULL AND (time_deleted IS NULL OR time_deleted = 0) ORDER BY time_updated DESC LIMIT 1",
    "SELECT id FROM session WHERE directory = ? AND (time_deleted IS NULL OR time_deleted = 0) ORDER BY time_updated DESC LIMIT 1",
  ];
  for (const sql of byDirectory) {
    for (const directory of new Set([cwd, cwd.replaceAll("/", "\\")])) {
      try {
        const row = prepare(db, sql).get(directory);
        if (row?.id) return row.id;
      } catch {}
    }
  }
  try {
    return prepare(db, "SELECT session_id FROM model_usage WHERE query_source = 'main_turn' ORDER BY started_at DESC LIMIT 1").get()?.session_id ?? null;
  } catch {
    return null;
  }
}

// 插件设置分两处：普通项在 ~/.zcode/cli/config.json 的 plugins.options.<插件 id>，标了 sensitive 的项（各种 Key）在
// ~/.zcode/cli/plugin-secrets.json 的 user.<插件 id>。插件 id 可能带市场后缀（zcode-usage-meter@<市场名>），两种写法都认。这里只读。
export function readPluginOptions(home = os.homedir()) {
  const own = (id) => id === PLUGIN_NAME || id.startsWith(`${PLUGIN_NAME}@`);
  const read = (file) => { try { return JSON.parse(readFileSync(path.join(home, ".zcode", "cli", file), "utf8")); } catch { return null; } };
  const merge = (target, byId) => {
    for (const [id, values] of Object.entries(byId ?? {})) if (own(id) && values && typeof values === "object") Object.assign(target, values);
    return target;
  };
  const options = merge({}, read("config.json")?.plugins?.options);
  return merge(options, read("plugin-secrets.json")?.user);
}

const ago = (now, at) => {
  const diff = Math.max(0, now - at);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return SHANGHAI.format(new Date(at));
};

const until = (now, at) => {
  const diff = at - now;
  if (diff <= 60_000) return "即将重置";
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟后`;
  if (diff < 86_400_000) {
    const minutes = Math.round(diff / 60_000);
    return `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ""}后`;
  }
  // 小时四舍五入到 24 时进位成天数
  const hours = Math.round(diff / 3_600_000);
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时后`;
};

function quotaLine(result, now) {
  const name = result.label ?? result.source;
  if (!result.ok) {
    // 来源自己给了一句话的原因（如 magpie 读不出某个账号）：照它说的写
    return `- ${name}：${result.error === "no-key" ? `未配置 Key（设置 → 插件 → ${PLUGIN_NAME} 填写对应 API Key）` : result.message ? `${failureText("", ZH)}${ZH.errColon}${result.message}` : failureText(result.error, ZH)}`;
  }
  const resets = (result.windows ?? []).filter((window) => window.resetAt).map((window) => `${window.label.zh}窗口 ${until(now, window.resetAt)}重置`);
  return [`- ${name}：${result.detail.zh}`, result.stale ? "（缓存值）" : "", resets.length ? ` · ${resets.join(" · ")}` : "", ` · ${ago(now, result.fetchedAt)}更新`].join("");
}

export function buildReport({ sessionId = null, snapshot = null, quotas = [], now = Date.now() } = {}) {
  const lines = [`会话 ${sessionId ?? snapshot?.sessionId ?? "（未能识别）"} · ${SHANGHAI.format(new Date(now))} UTC+8`];
  if (!snapshot) {
    lines.push("- 用量统计：不可用（无法读取 ZCode usage 库）");
  } else {
    const { turns, turn, session, subagents, trend, provider } = snapshot;
    lines.push(`- 模型：${provider?.modelId ?? "—"}（${provider?.providerId ?? "—"}）`);
    lines.push(`- 对话轮数：${turns.total}（已结束 ${turns.finished} · 进行中 ${turns.pending}）`);
    if (turn) {
      lines.push(`- 生成速率：${formatRate(turn.tps)} tok/s（本轮 ${turn.completedSegments} 步 · 峰值 ${formatRate(turn.peakTps)} · 均速 ${formatRate(turn.avgTps)}）`);
      lines.push(`- 首字延迟 TTFT：${formatDuration(turn.ttftMs)} · 本轮耗时 ${formatDuration(turn.elapsedMs)}${turn.status === "running" ? "（进行中）" : ""}`);
      lines.push(`- 本轮 token：输入 ${compact(turn.inputTokens)} · 输出 ${compact(turn.outputTokens)} · 思考 ${compact(turn.reasoningTokens)} · 缓存命中 ${compact(turn.cacheReadTokens)}（${formatPercent(turn.cacheHitRate)}%）`);
    } else {
      lines.push("- 生成速率：— tok/s（本轮尚无已完成的请求）");
      lines.push("- 首字延迟 TTFT：—");
    }
    lines.push(`- 会话累计：${session.requests} 步 · 输入 ${compact(session.inputTokens)} · 输出 ${compact(session.outputTokens)} · 思考 ${compact(session.reasoningTokens)} · 缓存命中 ${compact(session.cacheReadTokens)}（${formatPercent(session.cacheHitRate)}%） · 合计 ${compact(session.totalTokens)} tok`);
    // 子代理单列一行，不并入会话累计；步数是子代理自己已完成的请求数。旧版库没有这项数据、或确实没有子代理时不输出。
    if (subagents?.sessions > 0) {
      lines.push(`- 子代理：${subagents.sessions} 个 · ${subagents.requests} 步 · 输入 ${compact(subagents.inputTokens)} · 输出 ${compact(subagents.outputTokens)} · 思考 ${compact(subagents.reasoningTokens)} · 缓存命中 ${compact(subagents.cacheReadTokens)}（${formatPercent(subagents.cacheHitRate)}%） · 合计 ${compact(subagents.totalTokens)} tok`);
    }
    lines.push(`- 近期走势：${sparkBars(trend) || "—"}`);
  }
  lines.push("额度：");
  if (!quotas.length) lines.push(`- （没有可用的额度来源：请在 设置 → 插件 → ${PLUGIN_NAME} 填写 API Key，或确认对应 provider 已配置明文 Key）`);
  for (const result of quotas) lines.push(quotaLine(result, now));
  return lines.join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  // node:sqlite 的 ExperimentalWarning 只在命令行里压制（扩展宿主是 Electron 进程，不动它的告警）。
  if (!process.versions.electron) process.removeAllListeners("warning");
  const now = Date.now();
  const arg = argv.find((value) => !value.startsWith("--"));
  const dbPath = defaultDbPath();
  const db = await openUsageDb(dbPath);
  const sessionId = resolveSessionId(db, { arg });
  const snapshot = sessionId ? await readSessionSnapshot(dbPath, sessionId) : null;
  db?.close();

  const values = readPluginOptions();
  const rules = loadProviderRules(findProviderConfig(candidateProviderConfigPaths({ dataRoot: values.dataRoot })));
  const service = createQuotaService();
  service.configure({ values, rules });
  const quotas = (await service.refresh(service.withKeys())).filter(Boolean);
  // 当前会话的 provider 对应但没 Key 的源也列出来，提示去配置。来源 id 可能带 @指纹 后缀（多 key 实例）。
  const current = snapshot?.provider?.providerId ? service.sourceFor(snapshot.provider.providerId) : null;
  if (current && !quotas.some((result) => String(result?.source ?? "").split("@")[0] === current.id)) quotas.push(...(await service.refresh([current.id])).filter(Boolean));

  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ sessionId, snapshot, quotas, generatedAt: now }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${buildReport({ sessionId, snapshot, quotas, now })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`usage-cli failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
