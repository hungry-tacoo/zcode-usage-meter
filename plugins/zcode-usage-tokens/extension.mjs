// ZCode Token 用量：输入框底栏的 Token 胶囊（会话总 token · 缓存命中率）+ hover 卡片 + 精简面板。
// 主插件 zcode-usage-meter 的伴生插件：只读本地 usage 库和自己的一个开关（会话总 token 是否并入子代理），不读 provider 配置、不联网、不落盘。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultDbPath } from "./scripts/db.mjs";
import { readSessionSnapshot } from "./scripts/stats.mjs";
import { pickCopy, sessionScope, tokenStatusText, tokenTooltipText } from "./scripts/format.mjs";

const SLOT_ID = "tokens";
const VIEW_ID = "token-dashboard";
const COMMAND_ID = "open-token-dashboard";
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
    ctx.log.warn("Could not determine the ZCode Desktop version. Token Usage requires ZCode 3.18.2 or later.");
    return;
  }
  if (!supportsDesktopVersion(version)) {
    ctx.log.warn(`Token Usage requires ZCode 3.18.2 or later (installed: ${version}).`);
    return;
  }

  let copy = pickCopy((await currentLocale(ctx)) ?? Intl.DateTimeFormat().resolvedOptions().locale);
  const warned = new Set();
  const warnOnce = (subject, error) => {
    if (warned.has(subject)) return;
    warned.add(subject);
    ctx.log.warn(`Token Usage: ${subject} unavailable`, error?.message ?? error);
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

  // 会话口径开关（默认关）：打开后把子代理的 token 并入胶囊、卡片的会话两行与面板；读不到设置按关处理。
  let includeSubagents = false;
  async function configure() {
    try {
      includeSubagents = (await ctx.settings?.get?.())?.values?.includeSubagents === true;
    } catch (error) {
      warnOnce("settings", error);
      includeSubagents = false;
    }
  }

  function render(state) {
    const scoped = sessionScope(state?.snapshot ?? null, { includeSubagents });
    // 主对话没有任何已完成的请求时按「无数据」显示；子代理那一行照常。
    if (!scoped.session?.requests) {
      return {
        text: tokenStatusText({ totalTokens: null, cacheHitRate: null }, copy),
        tooltip: tokenTooltipText({ turn: state?.snapshot?.turn ?? null, session: null, subagents: scoped.subagents }, copy),
      };
    }
    return {
      text: tokenStatusText({ totalTokens: scoped.session.totalTokens, cacheHitRate: scoped.session.cacheHitRate }, copy),
      tooltip: tokenTooltipText({ turn: state?.snapshot?.turn ?? null, ...scoped }, copy),
    };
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
  // 开关一变，所有可见会话的胶囊与卡片立即按新口径重绘。
  ctx.settings?.onDidChange?.(() => guarded("settings", configure().then(() => { for (const sessionId of sessions.keys()) show(sessionId); })));
  // 每段请求结束时读一次库（该段刚落库）；流式事件不读库。
  ctx.models.onDidGenerate(({ sessionId, phase }) => {
    if (!sessionId || !sessions.has(sessionId) || phase !== "final") return undefined;
    return guarded("usage database", refreshStats(sessionId));
  });
  const timer = setInterval(tick, REFRESH_MS);
  timer.unref?.();

  ctx.views.register(VIEW_ID, {
    entry: "./dashboard/index.html",
    tools: {
      // 面板每次都直接读库，不依赖内存里的会话状态；会话口径与胶囊一致。
      snapshot: {
        run: async (_input, { view } = {}) => {
          const sessionId = view?.sessionId ?? null;
          const snapshot = sessionId ? await readSessionSnapshot(dbPath, sessionId) : null;
          // 面板只认 snapshot.session：并入时把它换成并入后的会话视图，其余字段（含 subagents）原样。
          // includeSubagents 回报的是「这份快照确实并入了」而不是开关原值：面板凭它写合计标签，
          // 旧版库没有子代理数据时开关打开也不算并入。
          const scoped = sessionScope(snapshot, { includeSubagents });
          return {
            sessionId,
            locale: copy.lang,
            live: null,
            snapshot: scoped.merged ? { ...snapshot, session: scoped.session } : snapshot,
            includeSubagents: scoped.merged,
            mode: "tokens",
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

  await configure();
  await restoreVisible(await ctx.workbench.visibleSessions());
}
