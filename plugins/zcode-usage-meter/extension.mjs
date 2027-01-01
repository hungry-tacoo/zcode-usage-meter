// ZCode 用量与额度：输入框底栏的会话胶囊（当前席位的额度；没有额度时为「轮数 · 步数 · tok/s」）+ hover 卡片 + 面板。
// 数据只读：本地 usage 库 + 各厂商额度接口；任何数据源失败都只降级显示，不影响客户端。
// 唯一会改动本机状态的动作是面板里的「更新」按钮：点了才调用 ZCode 自带的更新命令（见 scripts/self-update.mjs）。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultDbPath } from "./scripts/db.mjs";
import { readSessionSnapshot } from "./scripts/stats.mjs";
import { balanceAmount, balanceLevel, balanceStatusText, failureText, pickCopy, quotaStatusText, sessionStatusText, sessionTooltipText } from "./scripts/format.mjs";
import { candidateProviderConfigPaths, findProviderConfig, loadProviderRules } from "./scripts/credentials.mjs";
import { createQuotaService, seatToSwitchTo, unlistedProviders } from "./scripts/quota.mjs";
import { createUpdateChecker, isPublishedInstall, marketplaceNameOf, PUBLISHED_PLUGIN } from "./scripts/update-check.mjs";
import { createSelfUpdater } from "./scripts/self-update.mjs";
import { BUILTIN_RULE, checkPeakRule, describeRule, fetchPeakPage, isPeakAt } from "./scripts/peak-rule.mjs";

const PEAK_RULE_INTERVAL_MS = 24 * 3600_000; // 高峰时段规则：每 24 小时核对一次文档
const SLOT_ID = "usage";
const VIEW_ID = "usage-dashboard";
const COMMAND_ID = "open-usage-dashboard";
const REFRESH_MS = 20_000;
const SETTING_KEYS = new Set(["bigmodelApiKey", "deepseekApiKey", "opencodeGoApiKey", "aliyunAccessKeyId", "aliyunAccessKeySecret", "dataRoot"]);
const LOW_BALANCE_DEFAULT = 5; // 与 plugin.json 里 lowBalance 的 default 一致

const notes = {
  zh: {
    noSource: "当前 provider 无额度接口",
    noKey: (label) => `${label} 未配置 Key`,
    noAccessKey: (label) => `${label} 未配置 AccessKey`,
  },
  en: {
    noSource: "No quota source for this provider",
    noKey: (label) => `${label} key not set`,
    noAccessKey: (label) => `${label} AccessKey not set`,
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

// 读界面语言。它是一次宿主 RPC，而宿主启动时正忙：最多等 1 秒，等不到就先用系统语言，语言变了 onDidChange 会再切换。
async function currentLocale(ctx, { timeoutMs = 1_000 } = {}) {
  try {
    return (await withTimeout(Promise.resolve().then(() => ctx.env?.get?.()), timeoutMs, null))?.locale ?? null;
  } catch {
    return null;
  }
}

// 给一个 Promise 加上限：超时就回 fallback（不抛、不取消底层调用，它晚点回来也无人接）。
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(fallback); } }, ms);
    timer.unref?.();
    promise.then((value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } }, () => { if (!done) { done = true; clearTimeout(timer); resolve(fallback); } });
  });
}

// options 只给测试用：{ home, fetch, firstUpdateCheckMs, selfUpdater, now }。宿主只传 ctx，不传 options。
// firstUpdateCheckMs 默认 5 秒：启动最忙的那一下过去就查，不用让用户等。
export async function activate(ctx, { home, fetch: fetchImpl = globalThis.fetch, getWithCa, systemCa, firstUpdateCheckMs = 5_000, firstPeakCheckMs = 10 * 60_000, peakFetchPage = fetchPeakPage, selfUpdater: selfUpdaterImpl, now = Date.now } = {}) {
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

  const quota = createQuotaService({ now, storage: fileStorage(join(ctx.extension.dataPath, "quota-cache.json")), log: (error) => warnOnce("quota cache", error) });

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
  let providerRules = new Map();
  // ZCode 的 provider 配置（Key 都在里面）是在启动时读的。记下上次读到的文件时间戳和规则内容，每个刷新周期对一次：
  // 文件变了就比较规则，Key（或地址、名字）真的变了才重新载入——这样在 ZCode 里换了 Key 不用重启插件。
  // ZCode 自己也会时不时改写这个文件，所以不能只看修改时间。规则内容只在内存里比较，不写日志、不落盘。
  let rulesStamp = null;
  let rulesFingerprint = "";
  let rulesLoaded = false; // 启动后的第一次读取只算「载入」，不算「变化」：不然刚启动就打开面板会提示 Key 变了
  let rulesChangedAt = null; // 最近一次发现规则变化的时间，面板据此提示「已自动重新读取」
  let settingsRevision = 0; // 插件自身的设置变过几次：变了就要重新配置额度来源
  let appliedRevision = -1;
  function readRules({ force = false } = {}) {
    const dataRoot = typeof values.dataRoot === "string" && values.dataRoot.trim() ? values.dataRoot.trim() : undefined;
    const path = findProviderConfig(candidateProviderConfigPaths({ dataRoot }));
    let stamp = null;
    try { const stat = statSync(path); stamp = `${stat.mtimeMs}:${stat.size}`; } catch {}
    if (!force && stamp !== null && stamp === rulesStamp) return false;
    const rules = loadProviderRules(path);
    const fingerprint = JSON.stringify([...rules.values()].map((rule) => [rule.providerId, rule.providerName, rule.apiKey, rule.baseUrl]));
    const initial = !rulesLoaded;
    const changed = !initial && fingerprint !== rulesFingerprint;
    rulesLoaded = true;
    rulesStamp = stamp;
    rulesFingerprint = fingerprint;
    if (!initial && !changed) return false;
    providerRules = rules;
    return changed;
  }
  // 读取插件设置与 ZCode 的 provider 配置，需要时重新配置额度来源。返回这一轮 provider 规则有没有变化、现在有几个带 Key 的来源。
  async function configure({ force = false } = {}) {
    try {
      values = (await ctx.settings?.get?.())?.values ?? {};
    } catch (error) {
      warnOnce("settings", error);
      values = {};
    }
    const changed = readRules({ force });
    if (changed || appliedRevision !== settingsRevision) {
      appliedRevision = settingsRevision;
      quota.configure({ values, rules: providerRules });
    }
    if (changed) {
      rulesChangedAt = Date.now();
      ctx.log.info(`Usage & Quota: provider config changed, reloaded ${providerRules.size} rules`);
    }
    return { changed, sources: quota.withKeys().length };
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

  // 有新版本时提醒，并在面板里给一个「更新」按钮。只对本项目 GitHub 市场装的用户查，
  // 6 小时一次，没网或查不到就安静跳过。启动后过一会儿才查第一次（不拖慢启动，也不在启动最忙的时候抢网络）；
  // 之后每轮刷新额度时顺带调用（内部限频）。设置 checkForUpdates（默认开）关掉后完全不发这个请求。
  // 检查本身只读；安装只在用户点了面板按钮时发生，走 ZCode 自带的更新命令（self-update.mjs）。
  // 证书校验失败时的第二条路（系统信任的根证书）：与 fetch 一样可注入，测试里不联网
  const updateChecker = createUpdateChecker({ rootPath: ctx.extension?.path, currentVersion: ctx.extension?.version, fetch: fetchImpl, ...(getWithCa ? { getWithCa } : {}), ...(systemCa ? { systemCa } : {}), home });
  let updateAvailable = null; // { version }：有新版本时非空
  let updateStarted = false; // 首次检查是否已经到点：到点之前刷新额度不触发检查
  let updateInFlight = null; // 进行中的检查：并发调用共用同一次，不各查各的
  let updatedTo = null; // { version }：本次运行里点过面板的「更新」并成功；重启前一直提示重启，也不再检查更新
  let updateRunning = false; // 面板的「更新」正在跑
  let updateStartedAt = null; // 这一轮更新开始的时间（毫秒时间戳）：面板据此写「已用 N 秒」，更新中途才打开面板也从真实起点算
  const updateErrorsLogged = new Set(); // 已经写进日志的失败原因（每种只写一次）
  let updateLoggedAt = null; // 已经写过「查成了」日志的那一次检查的时间
  const updateChecksEnabled = () => values.checkForUpdates !== false; // 没设过 = 开
  // 胶囊上短暂换成一句话（发现新版本 / 更新完成），一分钟后恢复额度：不悬停、不开面板也能注意到。
  // 每次运行里同一个版本只这样提示一次；有「建议换席位」时胶囊优先显示它。
  const ANNOUNCE_MS = 60_000;
  let announced = null; // { text, until }
  let announcedVersion = null;
  function announce(text) {
    announced = { text, until: Date.now() + ANNOUNCE_MS };
    const timer = setTimeout(() => { announced = null; rerenderAll(); }, ANNOUNCE_MS + 50);
    timer.unref?.();
  }
  function refreshUpdate() {
    // 用户关了开关：不联网，也把已经显示的提醒收掉（每次调用都走到这里，所以关掉开关后下一轮刷新就干净了）
    if (!updateChecksEnabled()) {
      if (updateAvailable) { updateAvailable = null; for (const sessionId of sessions.keys()) show(sessionId); }
      return Promise.resolve();
    }
    // 本地运行 / 别人的 fork：不联网。已经更新过、只等重启：也不用再查（运行的还是旧版本号，再查只会又报一次）。
    if (!isPublishedInstall(ctx.extension?.path, { home }) || updatedTo) return Promise.resolve();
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
      } else if (updateChecker.checkedAt && updateChecker.checkedAt !== updateLoggedAt) {
        // 查成了也记一条：只发警告的话，「查成了没有新版本」和「根本没查」在日志里长得一样（2026-12-31 排查时就分不出来）
        updateLoggedAt = updateChecker.checkedAt;
        ctx.log.info(`Usage & Quota: update check ok (published ${updateChecker.published ?? "unknown"}, installed ${ctx.extension?.version ?? "unknown"})`);
      }
      if (updateAvailable) {
        if (updateAvailable.version !== announcedVersion) {
          announcedVersion = updateAvailable.version;
          announce(copy.updateChip(updateAvailable.version));
        }
        for (const sessionId of sessions.keys()) show(sessionId);
      }
    })().finally(() => { updateInFlight = null; });
    return updateInFlight;
  }
  const updateTimer = setTimeout(() => { updateStarted = true; guarded("update check", refreshUpdate()); }, firstUpdateCheckMs);
  updateTimer.unref?.();

  // GLM Coding Plan 的高峰时段规则核对：官方改规则只改文档，不会通知任何人。定时拉文档页，把「高峰时段：……」那句和内置规则比。
  // 文档变了 → 按文档的规则算高峰、面板提醒；句子认不出来 → 面板提醒「请看官方页面」；拉不到 → 安静。
  // 第一次在启动 10 分钟后（启动那一下宿主忙、网络忙，不凑热闹），之后每 24 小时。
  const peakState = { result: null, view: null, rule: null };
  let peakInFlight = null;
  function refreshPeakRule() {
    peakInFlight ??= (async () => {
      try {
        const result = await checkPeakRule({ fetchPage: peakFetchPage, now });
        if (result.status === "error") {
          warnOnce("peak rule", new Error(result.error));
        } else {
          peakState.result = result;
          peakState.rule = result.status === "changed" ? result.rule : result.status === "same" ? result.rule : null;
          peakState.view = { status: result.status, checkedAt: result.checkedAt, rule: describeRule(peakState.rule ?? BUILTIN_RULE), ruleEn: describeRule(peakState.rule ?? BUILTIN_RULE, "en"), documented: result.sentence ?? null };
          if (result.status !== "same") ctx.log.info(`Usage & Quota: peak-hour rule ${result.status} (${result.sentence ?? "sentence not recognised"})`);
        }
      } catch (error) {
        warnOnce("peak rule", error);
      }
      for (const sessionId of sessions.keys()) show(sessionId);
    })().finally(() => { peakInFlight = null; });
    return peakInFlight;
  }
  // 文档页用 node:https 带系统根证书拉（文档站的证书也可能被本机代理重签；扩展宿主里 fetch 过不了）。
  // 测试通过 activateOptions.peakFetchPage 换成假的。
  const peakTimer = setTimeout(() => { refreshPeakRule(); const again = setInterval(() => guarded("peak rule", refreshPeakRule()), PEAK_RULE_INTERVAL_MS); again.unref?.(); }, firstPeakCheckMs);
  peakTimer.unref?.();

  // 面板里的「更新到 x.y.z」按钮：跑了 ZCode 自带的 `zcode.cjs plugins update`，与 设置 → 插件 里的更新是同一套逻辑。
  const publishedMarket = marketplaceNameOf(ctx.extension?.path);
  const selfUpdater = selfUpdaterImpl ?? createSelfUpdater({ pluginId: publishedMarket ? `${PUBLISHED_PLUGIN}@${publishedMarket}` : PUBLISHED_PLUGIN });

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
    const current = quota.current(state.providerId, { modelId: state.modelId });
    if (!current?.ok) return null;
    return seatToSwitchTo({ current, siblings: quota.siblingsOf(current.source), modelId: state.modelId, models });
  }

  // 余额提醒线（用户设置 lowBalance，按来源自己的货币单位）：余额降到这个数以内时胶囊带 🟠、面板里变橙。没设（宿主不一定把 manifest 里的
  // 默认值写进设置）或不是数字就是 5，与 manifest 的 default 一致；设成 0 = 不设。
  const lowBalanceLine = () => {
    const raw = values.lowBalance;
    if (raw == null || String(raw).trim() === "") return LOW_BALANCE_DEFAULT;
    const line = Number(raw);
    return Number.isFinite(line) ? line : LOW_BALANCE_DEFAULT;
  };

  // 后台刷新的任何失败都只记一次日志，绝不变成宿主里的未处理拒绝。
  const guarded = (subject, work) => Promise.resolve(work).catch((error) => warnOnce(subject, error));

  function quotaNote(state, result, provider) {
    if (!state?.providerId) return null;
    const note = notes[copy.lang];
    if (!provider) return note.noSource;
    if (result && !result.ok) {
      if (result.error === "no-key") {
        // 凭证成对的来源（阿里云的 AccessKey）缺的不是模型 Key：提示里说清楚要配的是 AccessKey
        return provider.credentialKeys ? note.noAccessKey(provider.label) : note.noKey(provider.label);
      }
      // 来源自己给了一句话的（如 magpie 读不出某个账号的原因）：照它说的写。网关的原因是英文的，配了中文的（messageZh）中文界面用中文
      if (result.message) return `${result.label ?? provider.label} ${copy.failed}${copy.errColon}${(copy.lang === "zh" && result.messageZh) || result.message}`;
      return `${provider.label} ${failureText(result.error, copy)}`;
    }
    return null;
  }

  function render(state) {
    const snapshot = state?.snapshot ?? null;
    const live = state?.live ?? null;
    const turn = snapshot?.turn ?? null;
    const result = state?.providerId ? quota.current(state.providerId, { modelId: state.modelId }) : undefined;
    const rate = live?.rate ?? turn?.tps ?? null;
    const switchTo = result?.ok ? switchSuggestion(state) : null;
    // 胶囊：有额度就显示当前席位的额度（界面字号调大的用户可在设置里改用紧凑写法），当前席位快用完且可换时把「换到 席位名」写进去；
    // 没有换席位提示时，发现新版本 / 更新完成的一分钟里换成那一句话。没有额度结果时退回「轮数 · 步数 · 速率」。
    // 余额类会话（DeepSeek、阿里云百炼）没有额度窗口：胶囊直接写余额，低于提醒线时带 🟠。
    const compact = values.compactQuotaChip === true;
    const quotaText = !result?.ok ? null
      : result.kind === "balance"
        ? balanceStatusText({ display: result.display?.[copy.lang] ?? result.display?.zh, level: balanceLevel(balanceAmount(result), lowBalanceLine()), compact }, copy)
        : quotaStatusText({ windows: result.windows, compact, switchTo, now: now() }, copy);
    const flash = !switchTo && announced && announced.until > Date.now() ? announced.text : null;
    return {
      text: flash ?? quotaText ?? sessionStatusText({ turns: snapshot?.turns.total ?? null, steps: snapshot?.session.requests ?? 0, rate }, copy),
    // 悬停卡片只有额度一行：当前席位的额度与重置时间；没有额度结果时写原因。之后依次是可选的「建议换席位」「重置」
    // 「有新版本 / 已更新待重启」各行。
    tooltip: sessionTooltipText({
      quotas: result?.ok ? [result] : [],
      quotaNote: quotaNote(state, result, state?.providerId ? quota.sourceFor(state.providerId) : undefined),
      switchTo,
      updateTo: updateAvailable,
      updatedTo,
    }, copy, { now: now() }),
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

  const rerenderAll = () => { show(null); for (const sessionId of sessions.keys()) show(sessionId); };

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

  // 首屏恢复放后台，activate() 不等它：宿主给 activate() 的时限是 10 秒，超了就把扩展停掉、不再重试。
  // 这条链里有宿主的 RPC（可见会话、会话上下文、模型列表）和额度来源的网络请求（每个 10 秒超时），
  // 宿主启动时自己忙、或者网络不通，都会把它拖过 10 秒——2026-12-31 实测：断网 + 启动，激活失败，
  // 底栏的胶囊整个消失，直到下次重启。后台任务失败只记日志。
  void guarded("startup", (async () => {
    await configure();
    show(null);
    await restoreVisible(await ctx.workbench.visibleSessions());
  })());
  ctx.env?.onDidChange?.(({ locale }) => {
    const next = pickCopy(locale);
    if (next === copy) return;
    copy = next;
    show(null);
    for (const sessionId of sessions.keys()) show(sessionId);
  });
  ctx.settings?.onDidChange?.(() => { settingsRevision += 1; return guarded("settings", configure().then(refreshQuota)); });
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
    // 先看 ZCode 的 provider 配置有没有变（换了 Key），再刷新额度：顺序不能反，否则这一轮还在用旧 Key 的实例
    return Promise.all([...work, guarded("quota", configure().then(refreshQuota))]);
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
            // 当前会话所在的席位名（provider 的名字）与模型：面板标题栏用它代替没有意义的会话 id
            seat: (state?.providerId ? quota.current(state.providerId, { modelId: state.modelId }) : undefined)?.label ?? null,
            model: state?.modelId ?? null,
            live: state?.live ?? null,
            snapshot: sessionId ? await readSessionSnapshot(dbPath, sessionId) : null,
            // 当前会话所在席位的额度（多账号来源按会话模型的前缀挑账号，与胶囊用的是同一个）
            quota: state?.providerId ? quota.current(state.providerId, { modelId: state.modelId }) ?? null : null,
          };
        },
      },
      quota: {
        run: async (_input, { view } = {}) => {
          await refreshQuota();
          const state = sessions.get(view?.sessionId);
          const provider = state?.providerId ? quota.sourceFor(state.providerId) : null;
          // 与胶囊同一个算法：多账号来源按会话模型的前缀挑账号，面板据此标「当前」
          const current = provider ? quota.current(state.providerId, { modelId: state.modelId }) : null;
          return {
            // 余额类结果带上提醒级别（empty / low / null），面板据此给余额上色
            results: quota.all().map((item) => (item?.ok && item.kind === "balance" ? { ...item, level: balanceLevel(balanceAmount(item), lowBalanceLine()) } : item)),
            // 现在是不是 GLM 的高峰时段：按「生效的规则」算（文档核对一致或还没核对 → 内置；文档变了 → 文档的）
            glmPeak: isPeakAt(peakState.rule ?? BUILTIN_RULE, now()),
            // 高峰时段规则的核对结果：面板据此写时段说明、规则变了给提醒
            peakRule: peakState.view,
            currentSource: provider?.id ?? null,
            // 当前会话席位的实例 id（带 @指纹），面板用它标出「当前」。
            currentSourceId: current?.source ?? null,
            providerKnown: Boolean(state?.providerId),
            hidden: [...hiddenSources],
            // 当前席位快用完时建议换到的席位（面板在额度来源顶部提示）；没有可换的席位时为 null。
            switchTo: state ? switchSuggestion(state) : null,
            // 有新版本时非空 { version }；点过面板的「更新」之后变成 null，改由 updatedTo 提示重启。
            updateTo: updateAvailable,
            updatedTo,
            updateBusy: updateRunning,
            updateStartedAt: updateRunning ? updateStartedAt : null,
            currentVersion: ctx.extension?.version ?? null,
            // 来源诊断：配置过、但没有卡片的 provider 及原因；当前会话正在用的那个标出来
            unlisted: unlistedProviders(providerRules, quota, { current: state?.providerId ?? null }),
            // 最近一次发现 ZCode 里的 Key 变了并自动重新读取的时间（毫秒时间戳）；从没变过是 null
            keysChangedAt: rulesChangedAt,
          };
        },
      },
      // 面板「重新读取 Key」：立刻重读 ZCode 的 provider 配置并刷新一轮额度——在 ZCode 里换了 Key 之后用，不用重启。
      // 只是重读配置，不改 ZCode 的任何东西。changed：这次读到的规则和上次不一样；sources：现在带 Key 的来源个数。
      reloadKeys: {
        run: async () => {
          const result = await configure({ force: true });
          await refreshQuota();
          rerenderAll();
          return { reloaded: true, changed: result.changed, sources: result.sources };
        },
      },
      // 面板「更新到 x.y.z」按钮：跑一次 ZCode 自带的更新命令。只在用户点了按钮时执行；成功后记下版本，重启前一直提示重启。
      update: {
        run: async () => {
          if (updatedTo) return { ok: true, version: updatedTo.version, changed: false, restartNeeded: true };
          if (updateRunning) return { ok: false, error: "busy" };
          // 与检查更新同一道闸：只对本项目 GitHub 市场安装的用户开放
          if (!isPublishedInstall(ctx.extension?.path, { home })) return { ok: false, error: "not-published" };
          updateRunning = true;
          updateStartedAt = now();
          try {
            const result = await selfUpdater.run();
            ctx.log.info(`Usage & Quota: update ${result.ok ? `installed ${result.version}` : `failed (${result.error})`}`);
            if (result.ok) {
              updatedTo = { version: result.version };
              updateAvailable = null;
              announce(copy.updatedChip());
            }
            return { ...result, restartNeeded: result.ok };
          } catch (error) {
            warnOnce("self update", error);
            return { ok: false, error: "error", restartNeeded: false };
          } finally {
            updateRunning = false;
            rerenderAll();
          }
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
  // 这里就返回：首屏恢复在上面已经放到后台（见「首屏恢复放后台」）。
  // 返回一个手动核对高峰时段规则的入口（宿主不用；测试用，面板以后要做「立即核对」按钮时也用它）
  return { checkPeakRule: refreshPeakRule };
}
