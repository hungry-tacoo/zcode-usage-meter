// ZCode 子代理用量：输入框底栏的子代理胶囊（Agent 工具派出的子会话个数 · 合计 token）+ hover 卡片 + 只含汇总的面板。
// 主插件 zcode-usage-meter 的第二个伴生插件（宿主限制每个插件一个胶囊）：只读本地 usage 库，不读设置、不联网、不落盘。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultDbPath } from "./scripts/db.mjs";
import { readSessionSnapshot } from "./scripts/stats.mjs";
import { pickCopy, subagentStatusText, subagentTooltipText } from "./scripts/format.mjs";

const SLOT_ID = "subagents";
const VIEW_ID = "subagent-panel";
const COMMAND_ID = "open-subagent-panel";
const REFRESH_MS = 20_000;

function supportsDesktopVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version ?? "");
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 3 || (major === 3 && (minor > 18 || (minor === 18 && patch >= 2)));
}

async function currentLocale(ctx) {
  try {
    return (await ctx.env?.get?.())?.locale ?? null;
  } catch {
    return null;
  }
}

export async function activate(ctx) {
  // 扩展 API 1.4.0（含槽位）从 ZCode 3.18.2 起可用；更早的版本没有这些接口。
  let version;
  try {
    ({ version } = JSON.parse(readFileSync(join(process.resourcesPath, "app.asar", "package.json"), "utf8")));
  } catch {
    ctx.log.warn("Could not determine the ZCode Desktop version. Subagent Usage requires ZCode 3.18.2 or later.");
    return;
  }
  if (!supportsDesktopVersion(version)) {
    ctx.log.warn(`Subagent Usage requires ZCode 3.18.2 or later (installed: ${version}).`);
    return;
  }

  let copy = pickCopy((await currentLocale(ctx)) ?? Intl.DateTimeFormat().resolvedOptions().locale);
  const warned = new Set();
  const warnOnce = (subject, error) => {
    if (warned.has(subject)) return;
    warned.add(subject);
    ctx.log.warn(`Subagent Usage: ${subject} unavailable`, error?.message ?? error);
  };
  // 后台刷新的任何失败都只记一次日志，绝不变成宿主里的未处理拒绝。
  const guarded = (subject, work) => Promise.resolve(work).catch((error) => warnOnce(subject, error));

  // 每次读取都单独开只读连接、读完即关，不长期占用 ZCode 的库文件；启动时只检查一次库是否存在。
  const dbPath = defaultDbPath();
  if (!existsSync(dbPath)) warnOnce("usage database", new Error("cannot open the ZCode usage database read-only"));

  // 每个可见会话一份快照。
  const sessions = new Map();
  function stateFor(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { snapshot: null };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function render(state) {
    const subagents = state?.snapshot?.subagents ?? null;
    // 没有子代理、或旧版库没有这项数据：整个胶囊不显示
    if (!(subagents?.sessions > 0)) return { visible: false };
    return { visible: true, text: subagentStatusText(subagents, copy), tooltip: subagentTooltipText({ subagents }, copy) };
  }

  function update(patch, scope) {
    try {
      ctx.slots.update(SLOT_ID, patch, scope);
    } catch (error) {
      warnOnce("slot update", error);
    }
  }

  function show(sessionId) {
    if (sessionId) update(render(sessions.get(sessionId)), { sessionId });
    else update(render(null), "app");
  }

  async function refreshStats(sessionId) {
    const state = stateFor(sessionId);
    state.snapshot = await readSessionSnapshot(dbPath, sessionId, { onError: (error) => warnOnce("usage database", error) });
    show(sessionId);
  }

  // 只跟踪仍然可见的会话：离开工作台的会话不再被定时刷新。
  async function restoreVisible(visible) {
    const ids = new Set(visible.map((item) => item.sessionId).filter(Boolean));
    for (const sessionId of sessions.keys()) if (!ids.has(sessionId)) sessions.delete(sessionId);
    await Promise.all([...ids].map(refreshStats));
  }

  // 定时刷新全部可见会话；返回本次刷新的 promise，便于等待一轮刷新结束。
  function tick() {
    return Promise.all([...sessions.keys()].map((sessionId) => guarded("usage database", refreshStats(sessionId))));
  }

  show(null);
  ctx.env?.onDidChange?.(({ locale }) => {
    const next = pickCopy(locale);
    if (next === copy) return;
    copy = next;
    show(null);
    for (const sessionId of sessions.keys()) show(sessionId);
  });
  ctx.workbench.onDidChange((event) => guarded("workbench", restoreVisible(event?.sessions ?? [])));
  // 每段请求结束时读一次库（该段刚落库）；流式事件不读库。
  ctx.models.onDidGenerate(({ sessionId, phase }) => {
    if (!sessionId || !sessions.has(sessionId) || phase !== "final") return undefined;
    return guarded("usage database", refreshStats(sessionId));
  });
  const timer = setInterval(tick, REFRESH_MS);
  timer.unref?.();

  ctx.views.register(VIEW_ID, {
    entry: "./panel/index.html",
    tools: {
      // 面板每次都直接读库，不依赖内存里的会话状态。
      snapshot: {
        run: async (_input, { view } = {}) => {
          const sessionId = view?.sessionId ?? null;
          return {
            sessionId,
            locale: copy.lang,
            live: null,
            snapshot: sessionId ? await readSessionSnapshot(dbPath, sessionId) : null,
            mode: "subagents",
          };
        },
      },
    },
  });
  ctx.commands.register(COMMAND_ID, ({ scope } = {}) => {
    const target = scope?.kind === "session" ? { sessionId: scope.sessionId }
      : scope?.kind === "workspace" ? { workspace: scope.workspace }
        : "app";
    return ctx.views.open(VIEW_ID, target);
  });

  await restoreVisible(await ctx.workbench.visibleSessions());
}
