// ZCode 用量与额度：输入框底栏的会话胶囊（当前席位的额度；没有额度时为「轮数 · 步数 · tok/s」）+ hover 卡片 + 面板。
// 数据只读：本地 usage 库 + 各厂商额度接口；任何数据源失败都只降级显示，不影响客户端。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultDbPath } from "./scripts/db.mjs";
import { readSessionSnapshot } from "./scripts/stats.mjs";
import { pickCopy, quotaStatusText, sessionStatusText, sessionTooltipText } from "./scripts/format.mjs";
import { candidateProviderConfigPaths, findProviderConfig, loadProviderRules } from "./scripts/credentials.mjs";
import { createQuotaService, seatToSwitchTo } from "./scripts/quota.mjs";
import { createUpdateChecker, isPublishedInstall } from "./scripts/update-check.mjs";

const SLOT_ID = "usage";
const VIEW_ID = "usage-dashboard";
const COMMAND_ID = "open-usage-dashboard";
const REFRESH_MS = 20_000;
const SETTING_KEYS = new Set(["bigmodelApiKey", "deepseekApiKey", "opencodeGoApiKey", "dataRoot"]);

const notes = {
  zh: {
    noSource: "当前 provider 无额度接口",
    noKey: (label) => `${label} 未配置 Key`,
    failed: (label, error) => `${label} 查询失败(${error})`,
  },
  en: {
    noSource: "No quota source for this provider",
    noKey: (label) => `${label} key not set`,
    failed: (label, error) => `${label} unavailable (${error})`,
  },
};

function supportsDesktopVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version ?? "");
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 3 || (major === 3 && (minor > 18 || (minor === 18 && patch >= 2)));
}

// 额度缓存只存最近成功的结果（不含密钥），重启后先显示旧值并标 stale。
function fileStorage(file) {
  return {
    load() {
      try {
        return JSON.parse(readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    },
    save(record) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(record));
      } catch {}
    },
  };
}

async function currentLocale(ctx) {
  try {
    return (await ctx.env?.get?.())?.locale ?? null;
  } catch {
    return null;
  }
}

// options 只给测试用：{ home, fetch, firstUpdateCheckMs }。宿主只传 ctx，不传 options。
export async function activate(ctx, { home, fetch: fetchImpl = globalThis.fetch, firstUpdateCheckMs = 15_000 } = {}) {
  // 扩展 API 1.4.0（含槽位）从 ZCode 3.18.2 起可用；更早的版本没有这些接口。
  let version;
  try {
    ({ version } = JSON.parse(readFileSync(join(process.resourcesPath, "app.asar", "package.json"), "utf8")));
  } catch {
    ctx.log.warn("Could not determine the ZCode Desktop version. Usage & Quota requires ZCode 3.18.2 or later.");
    return;
  }
  if (!supportsDesktopVersion(version)) {
    ctx.log.warn(`Usage & Quota requires ZCode 3.18.2 or later (installed: ${version}).`);
    return;
  }

  let copy = pickCopy((await currentLocale(ctx)) ?? Intl.DateTimeFormat().resolvedOptions().locale);
  const warned = new Set();
  const warnOnce = (subject, error) => {
    if (warned.has(subject)) return;
    warned.add(subject);
    ctx.log.warn(`Usage & Quota: ${subject} unavailable`, error?.message ?? error);
  };

  // 每次读取都单独开只读连接、读完即关，不长期占用 ZCode 的库文件；启动时只检查一次库是否存在。
  const dbPath = defaultDbPath();
  if (!existsSync(dbPath)) warnOnce("usage database", new Error("cannot open the ZCode usage database read-only"));

  const quota = createQuotaService({ storage: fileStorage(join(ctx.extension.dataPath, "quota-cache.json")), log: (error) => warnOnce("quota cache", error) });

  // 隐藏的来源（面板显示偏好）：存在插件数据目录，不混进 Key 配置里；按来源实例 id 记（如 glm-plan@3f2a1b4c）。
  const hiddenFile = join(ctx.extension.dataPath, "hidden-sources.json");
  function readHidden() {
    try {
      const list = JSON.parse(readFileSync(hiddenFile, "utf8"));
      return Array.isArray(list) ? list.filter((id) => typeof id === "string" && id) : [];
    } catch {
      return [];
    }
  }
  function writeHidden(list) {
    try {
      mkdirSync(dirname(hiddenFile), { recursive: true });
      writeFileSync(hiddenFile, JSON.stringify(list));
    } catch (error) {
      warnOnce("hidden sources", error);
    }
  }
  const hiddenSources = new Set(readHidden());
  let values = {};
  async function configure() {
    try {
      values = (await ctx.settings?.get?.())?.values ?? {};
    } catch (error) {
      warnOnce("settings", error);
      values = {};
    }
    const dataRoot = typeof values.dataRoot === "string" && values.dataRoot.trim() ? values.dataRoot.trim() : undefined;
    quota.configure({ values, rules: loadProviderRules(findProviderConfig(candidateProviderConfigPaths({ dataRoot }))) });
  }

  // 每个可见会话一份状态：当前 provider / 模型、事件带来的实时值、库内快照。
  const sessions = new Map();
  let latestProviderId = null; // 最近一次生成 / 选中的 provider：同一额度源的不同账号可能要打不同端点
  function stateFor(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { providerId: null, modelId: null, live: null, snapshot: null };
      sessions.set(sessionId, state);
    }
    return state;
  }

  // 有新版本时提醒（不自动安装：安装走 ZCode 自己的「插件 → 更新」）。只对本项目 GitHub 市场装的用户查，
  // 6 小时一次，没网或查不到就安静跳过。启动后过一会儿才查第一次（不拖慢启动，也不在启动最忙的时候抢网络）；
  // 之后每轮刷新额度时顺带调用（内部限频）。设置 checkForUpdates（默认开）关掉后完全不发这个请求。
  // options 只给测试用（家目录、首次检查的延迟、fetch）；宿主调用时不传。
  const updateChecker = createUpdateChecker({ rootPath: ctx.extension?.path, currentVersion: ctx.extension?.version, fetch: fetchImpl, home });
  let updateAvailable = null; // { version }：有新版本时非空
  let updateStarted = false; // 首次检查是否已经到点：到点之前刷新额度不触发检查
  let updateInFlight = null; // 进行中的检查：并发调用共用同一次，不各查各的
  const updateErrorsLogged = new Set(); // 已经写进日志的失败原因（每种只写一次）
  const updateChecksEnabled = () => values.checkForUpdates !== false; // 没设过 = 开
  function refreshUpdate() {
    // 用户关了开关：不联网，也把已经显示的提醒收掉（每次调用都走到这里，所以关掉开关后下一轮刷新就干净了）
    if (!updateChecksEnabled()) {
      if (updateAvailable) { updateAvailable = null; for (const sessionId of sessions.keys()) show(sessionId); }
      return Promise.resolve();
    }
    // 本地运行 / 别人的 fork：不联网
    if (!isPublishedInstall(ctx.extension?.path, { home })) return Promise.resolve();
    if (!updateStarted) return Promise.resolve();
    updateInFlight ??= (async () => {
      try {
        updateAvailable = await updateChecker.check();
      } catch (error) {
        warnOnce("update check", error);
      }
      // 查不成时对用户保持安静，但日志里留一条（每种原因只写一次）：不然「连不上」和「没有新版本」
      // 从外面分不出来，功能静默失效了也没人知道。证书类错误在这里最常见——本机代理重签了 GitHub 的证书。
      if (updateChecker.lastError) {
        if (!updateErrorsLogged.has(updateChecker.lastError)) {
          updateErrorsLogged.add(updateChecker.lastError);
          ctx.log.warn(`Usage & Quota: could not check for updates (${updateChecker.lastError}); update reminders stay off until a check succeeds`);
        }
      }
      if (updateAvailable) for (const sessionId of sessions.keys()) show(sessionId);
    })().finally(() => { updateInFlight = null; });
    return updateInFlight;
  }
  const updateTimer = setTimeout(() => { updateStarted = true; guarded("update check", refreshUpdate()); }, firstUpdateCheckMs);
  updateTimer.unref?.();

  // 各 provider 提供的模型（models.list）：判断「另一个席位能不能跑当前模型」用。一分钟拉一次，失败就当没有。
  let models = null;
  let modelsFetchedAt = 0;
  async function refreshModels() {
    if (models && Date.now() - modelsFetchedAt < 60_000) return models;
    try {
      models = (await ctx.models?.list?.()) ?? null;
      modelsFetchedAt = Date.now();
    } catch (error) {
      warnOnce("models", error);
      models = null;
    }
    return models;
  }

  // 当前席位快用完时，建议换到同一来源下另一个额度充足、且能跑当前模型的席位；没有这样的席位返回 null。
  function switchSuggestion(state) {
    if (!state?.providerId) return null;
    const current = quota.current(state.providerId);
    if (!current?.ok) return null;
    return seatToSwitchTo({ current, siblings: quota.siblingsOf(current.source), modelId: state.modelId, models });
  }

  // 后台刷新的任何失败都只记一次日志，绝不变成宿主里的未处理拒绝。
  const guarded = (subject, work) => Promise.resolve(work).catch((error) => warnOnce(subject, error));

  function quotaNote(state, result, provider) {
    if (!state?.providerId) return null;
    if (!provider) return notes[copy.lang].noSource;
    if (result && !result.ok) {
      return result.error === "no-key" ? notes[copy.lang].noKey(provider.label) : notes[copy.lang].failed(provider.label, result.error);
    }
    return null;
  }

  function render(state) {
    const snapshot = state?.snapshot ?? null;
    const live = state?.live ?? null;
    const turn = snapshot?.turn ?? null;
    const result = state?.providerId ? quota.current(state.providerId) : undefined;
    const rate = live?.rate ?? turn?.tps ?? null;
    // 胶囊：有额度就显示当前席位的额度（界面字号调大的用户可在设置里改用紧凑写法）；没有额度结果时退回「轮数 · 步数 · 速率」。
    const quotaText = result?.ok ? quotaStatusText({ windows: result.windows, compact: values.compactQuotaChip === true }, copy) : null;
    return {
      text: quotaText ?? sessionStatusText({ turns: snapshot?.turns.total ?? null, steps: snapshot?.session.requests ?? 0, rate }, copy),
    // 悬停卡片只有额度一行：当前席位的额度与重置时间；没有额度结果时写原因。当前席位快用完且另一个席位可换时，加一行建议；
    // 有新版本时再加一行提醒。
    tooltip: sessionTooltipText({
      quotas: result?.ok ? [result] : [],
      quotaNote: quotaNote(state, result, state?.providerId ? quota.sourceFor(state.providerId) : undefined),
      switchTo: result?.ok ? switchSuggestion(state) : null,
      updateTo: updateAvailable,
    }, copy),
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
    if (!sessionId) return update(render(null), "app");
    // 只写仍在跟踪的会话：会话离开工作台之后才结束的刷新，不得把它重新加回来。
    const state = sessions.get(sessionId);
    if (state) update(render(state), { sessionId });
  }

  async function refreshStats(sessionId) {
    const state = stateFor(sessionId);
    state.snapshot = await readSessionSnapshot(dbPath, sessionId, { onError: (error) => warnOnce("usage database", error) });
    state.providerId ||= state.snapshot?.provider?.providerId ?? null;
    show(sessionId);
  }

  // 当前模型以会话上下文（所选模型）为准，事件在其后跟进。
  // 宿主要求的入参是 { sessionId }（不是裸的会话 id），返回 { sessionId, modelSelection? }。
  async function resolveProvider(sessionId) {
    const state = stateFor(sessionId);
    try {
      const context = await ctx.context?.get?.({ sessionId });
      state.providerId = context?.modelSelection?.providerId ?? context?.model?.providerId ?? state.providerId;
      state.modelId = context?.modelSelection?.modelId ?? context?.model?.modelId ?? state.modelId;
    } catch (error) {
      warnOnce("session context", error);
    }
    latestProviderId = state.providerId || latestProviderId;
  }

  // 刷新有 key 的来源，以及各会话当前 provider 对应的来源（没 key 的会得到 no-key 结果，用于提示）。
  // 同时拉一次模型列表（有 TTL），「建议换席位」要用它判断另一个席位能不能跑当前模型。
  async function refreshQuota() {
    // 更新检查要联网，不等它：面板不该因为 GitHub 连不上而卡住。内部 6 小时限频，几乎每次都直接返回；
    // 首次检查到点之前这里是空操作。放在下面的提前返回之前，这样即使一个额度来源都没配，也能知道有新版本。
    void refreshUpdate();
    await guarded("models", refreshModels());
    const wanted = new Set(quota.withKeys());
    for (const state of sessions.values()) {
      const provider = state.providerId ? quota.sourceFor(state.providerId) : null;
      if (provider) wanted.add(provider.id);
    }
    if (!wanted.size) return;
    try {
      await quota.refresh([...wanted], { providerId: latestProviderId });
    } catch (error) {
      warnOnce("quota", error);
    }
    for (const sessionId of sessions.keys()) show(sessionId);
  }

  async function restore(sessionId) {
    await resolveProvider(sessionId);
    await refreshStats(sessionId);
  }

  // 只跟踪仍然可见的会话：离开工作台的会话不再被定时刷新。
  async function restoreVisible(visible) {
    const ids = new Set(visible.map((item) => item.sessionId).filter(Boolean));
    for (const sessionId of sessions.keys()) if (!ids.has(sessionId)) sessions.delete(sessionId);
    await Promise.all([...ids].map(restore));
    await refreshQuota();
  }

  await configure();
  show(null);
  ctx.env?.onDidChange?.(({ locale }) => {
    const next = pickCopy(locale);
    if (next === copy) return;
    copy = next;
    show(null);
    for (const sessionId of sessions.keys()) show(sessionId);
  });
  ctx.settings?.onDidChange?.(() => guarded("settings", configure().then(refreshQuota)));
  ctx.workbench.onDidChange((event) => guarded("workbench", restoreVisible(event?.sessions ?? [])));

  ctx.models.onDidGenerate(({ sessionId, requestId, model, phase, outputTokensPerSecond: rate, timeToFirstTokenMs }) => {
    // 只跟进仍在工作台里的会话：离开的会话不再因为它的事件被重新跟踪（后台会话、子代理的事件也会走到这里）。
    if (!sessionId || !sessions.has(sessionId)) return undefined;
    const state = stateFor(sessionId);
    if (model?.providerId) {
      state.providerId = model.providerId;
      latestProviderId = model.providerId;
    }
    if (model?.modelId) state.modelId = model.modelId;
    const newRequest = state.live?.requestId !== requestId;
    state.live = {
      requestId,
      rate: Number.isFinite(rate) ? rate : null,
      ttftMs: Number.isFinite(timeToFirstTokenMs) ? timeToFirstTokenMs : state.live?.ttftMs ?? null,
      streaming: phase === "streaming",
    };
    show(sessionId);
    // 每段请求开始时读一次库（上一段刚落库）；段结束后再读一次并刷新额度。
    const refresh = phase === "streaming" ? (newRequest ? refreshStats(sessionId) : null) : Promise.all([refreshStats(sessionId), refreshQuota()]);
    return refresh ? guarded("generate", refresh) : undefined;
  });

  // 定时刷新全部可见会话与额度；返回本次刷新的 promise，便于等待一轮刷新结束。
  function tick() {
    const work = [...sessions.keys()].map((sessionId) => guarded("usage database", refreshStats(sessionId)));
    return Promise.all([...work, guarded("quota", refreshQuota())]);
  }
  const timer = setInterval(tick, REFRESH_MS);
  timer.unref?.();

  ctx.views.register(VIEW_ID, {
    entry: "./dashboard/index.html",
    tools: {
      snapshot: {
        run: async (_input, { view } = {}) => {
          const sessionId = view?.sessionId ?? null;
          const state = sessions.get(sessionId);
          return {
            sessionId,
            locale: copy.lang,
            providerId: state?.providerId ?? null,
            live: state?.live ?? null,
            snapshot: sessionId ? await readSessionSnapshot(dbPath, sessionId) : null,
            quota: state?.providerId ? quota.current(state.providerId) ?? null : null,
          };
        },
      },
      quota: {
        run: async (_input, { view } = {}) => {
          await refreshQuota();
          const state = sessions.get(view?.sessionId);
          const provider = state?.providerId ? quota.sourceFor(state.providerId) : null;
          const current = provider ? quota.current(state.providerId) : null;
          return {
            results: quota.all(),
            currentSource: provider?.id ?? null,
            // 当前会话席位的实例 id（带 @指纹），面板用它标出「当前」。
            currentSourceId: current?.source ?? null,
            providerKnown: Boolean(state?.providerId),
            hidden: [...hiddenSources],
            // 当前席位快用完时建议换到的席位（面板在额度来源顶部提示）；没有可换的席位时为 null。
            switchTo: state ? switchSuggestion(state) : null,
            // 有新版本时非空 { version }：面板提示去「设置 → 插件」里更新。插件不自己安装。
            updateTo: updateAvailable,
            currentVersion: ctx.extension?.version ?? null,
          };
        },
      },
      // 面板隐藏 / 恢复一张来源卡片：写入插件数据目录的 hidden-sources.json，返回最新隐藏列表。
      // 只认当前存在的来源实例；来源被删掉或换了 Key 之后，留下的旧 id 顺手清掉。
      setHidden: {
        run: async (input) => {
          const source = typeof input?.source === "string" ? input.source.trim() : "";
          if (!source) throw new Error("source is required");
          const known = new Set(quota.withKeys());
          if (input.hidden === false) hiddenSources.delete(source);
          else if (known.has(source)) hiddenSources.add(source);
          else throw new Error(`Unknown source: ${source}`);
          for (const id of [...hiddenSources]) if (!known.has(id)) hiddenSources.delete(id);
          writeHidden([...hiddenSources]);
          return { hidden: [...hiddenSources] };
        },
      },
      // 面板保存配置：只认 manifest 声明的键；空值表示清除；返回值永不回显内容。
      saveSettings: {
        run: async (input) => {
          const key = typeof input?.key === "string" ? input.key.trim() : "";
          if (!SETTING_KEYS.has(key)) throw new Error(`Unknown setting: ${key}`);
          const value = typeof input.value === "string" ? input.value.trim() : "";
          await ctx.settings.update(value ? { values: { [key]: value } } : { clear: [key] });
          return { saved: true, key };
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
