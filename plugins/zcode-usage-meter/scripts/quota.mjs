// 额度编排：按 provider 选源、TTL 缓存、并发合并、失败回退上次成功值（标 stale）。错误只带类别码，不带密钥或 URL。
import { createHash } from "node:crypto";
import { classifyProvider } from "./credentials.mjs";
import aliyun from "./providers/aliyun.mjs";
import deepseek from "./providers/deepseek.mjs";
import glmPlan from "./providers/glm-plan.mjs";
import magpie from "./providers/magpie.mjs";
import opencodeGo from "./providers/opencode-go.mjs";
import { failResult, hostOf } from "./providers/result.mjs";

export const providers = [deepseek, glmPlan, opencodeGo, aliyun, magpie];

const usableKey = (value) => (typeof value === "string" && value.trim() && !value.startsWith("enc:") ? value.trim() : null);

// 凭证是一对、且只认插件设置（如阿里云的 AccessKey）：两项都填了才算配置好。AccessKey ID 充当实例的 key（算指纹、区分实例），
// Secret 另外记在 secrets 里，发请求时才交给 provider。
const pairOf = (provider, values) => {
  if (!provider.credentialKeys) return null;
  const [id, secret] = provider.credentialKeys.map((key) => usableKey(values[key]));
  return id && secret ? { id, secret } : { id: null, secret: null };
};

// provider 明确给出的失败码（如阿里云接口返回的 Code）：只放行标识符字符。
const sourceCode = (error) => (typeof error?.sourceCode === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(error.sourceCode) ? error.sourceCode : null);

// key 的短指纹（SHA-256 前 8 位）：只用来区分同一来源下的多把 key；由指纹反推 key 不可行，结果与缓存文件里只出现这个后缀。
const keyTag = (key) => createHash("sha256").update(key).digest("hex").slice(0, 8);

// 实例结果带上自己的 id 与标签，面板和 /usage 就能区分同来源的不同 key。
// 账号视图（多账号来源里的每个账号）再带上所属上游与账号名：面板据此把同一上游的账号并进一张卡片。
const stamped = (result, instance) => result && {
  ...result,
  source: instance.id,
  label: instance.label ?? result.label,
  ...(instance.upstream ? { upstream: instance.upstream } : {}),
  ...(instance.account ? { account: instance.account } : {}),
};

export function createQuotaService({ fetch: fetchImpl = globalThis.fetch, now = Date.now, storage = null, timeoutMs = 10_000, log = () => {} } = {}) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const keys = new Map(); // provider id → 明文 key（该来源的第一把，只在内存）
  const hints = new Map(); // provider id → { baseUrl }，实例没有自己的地址时用它选端点
  const secrets = new Map(); // provider id → Secret（凭证成对的来源，只在内存）
  const lastGood = new Map(); // 实例 id → 最近一次成功结果
  const latest = new Map(); // 实例 id → 最近一次返回的结果（含失败 / stale）
  const inFlight = new Map(); // 实例 id → 进行中的请求
  const lastJson = new Map(); // 多账号来源的种子实例 id → { json, fetchedAt }：账号视图从同一份响应里各取各的
  const lastFailure = new Map(); // 多账号来源的种子实例 id → 最近一次失败结果：视图据此标 stale
  let rules = new Map();
  // 来源实例 = provider + 一把 key。同一来源下不同 key 的额度各自独立（如两个 GLM Coding Plan 席位），
  // id 为「provider id @ key 指纹」；手动填在设置里、没有对应 provider 规则的 key 沿用 provider 自己的 id。
  let instances = [];

  let saved = null;
  try {
    saved = storage?.load();
  } catch (error) {
    log(error);
  }
  for (const [id, result] of Object.entries(saved ?? {})) {
    if (result?.ok && byId.has(id.split("@")[0])) lastGood.set(id, result);
  }

  function persist() {
    try {
      storage?.save(Object.fromEntries(lastGood));
    } catch (error) {
      log(error);
    }
  }

  async function request(provider, key, account, identity) {
    let json;
    try {
      // provider 自带 fetchJson 时由它决定请求几次、带什么头（如 glm-plan 的个人版 → 团队版回退）。
      if (provider.fetchJson) {
        json = await provider.fetchJson({ fetch: fetchImpl, key, hint: { ...account }, timeoutMs, now });
      } else {
        const response = await fetchImpl(provider.url({ ...account }), { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) throw new Error(`http-${response.status}`);
        json = await response.json();
      }
    } catch (error) {
      // provider 给出了明确的失败码（如阿里云接口返回的 Code）：原样带出去，不被归成笼统的 network。
      const code = sourceCode(error);
      if (code) throw new Error(code);
      if (typeof error?.message === "string" && error.message.startsWith("http-")) throw error;
      if (error instanceof SyntaxError) throw new Error("parse");
      throw new Error(error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network");
    }
    const fetchedAt = now();
    // 实例（账号视图带着 selector）交给 parse：多账号来源按它挑出自己那个账号
    const result = provider.parse(json, { fetchedAt, instance: identity });
    if (!result && !provider.multi) throw new Error("parse");
    // 实例结果带上自己的 id 与标签，面板和 /usage 就能区分同来源的不同 key。
    return { result: stamped(result, identity), json, fetchedAt };
  }

  // 多账号来源（magpie 网关）：种子实例那一次请求带回全部账号，按账号建「视图」实例；账号没了（在网关里退出了登录），视图一起删。
  // 视图按响应里的顺序排：网关那边的账号顺序是稳定的，面板上的卡片就不会来回跳。
  function syncViews(seed, json) {
    const { provider } = seed;
    const rows = provider.accounts ? provider.accounts(json) : [];
    const existing = new Map(instances.filter((item) => item.viewOf === seed.id).map((item) => [item.tag, item]));
    instances = instances.filter((item) => item.viewOf !== seed.id);
    const seen = new Set();
    for (const row of rows) {
      const tag = keyTag(row.key);
      if (seen.has(tag)) continue;
      seen.add(tag);
      const view = existing.get(tag);
      if (view) { view.label = row.label; view.upstream = row.upstream ?? null; view.account = row.account ?? null; }
      instances.push(view ?? { provider, id: `${provider.id}@${tag}`, tag, key: seed.key, providerId: null, baseUrl: seed.baseUrl, label: row.label, selector: row.selector, modelPrefix: row.modelPrefix ?? null, upstream: row.upstream ?? null, account: row.account ?? null, viewOf: seed.id });
    }
    for (const id of [...lastGood.keys()]) if (id.startsWith(`${provider.id}@`) && !instances.some((item) => item.id === id)) lastGood.delete(id);
  }

  // 账号视图：数据来自种子那一次请求，自己不发请求。种子连不上时用上次那份响应并标 stale。
  async function refreshView(view) {
    const { provider, id } = view;
    const good = lastGood.get(id);
    if (good && now() - good.fetchedAt < provider.ttlMs && !lastFailure.has(view.viewOf)) {
      latest.set(id, good);
      return good;
    }
    const seed = instances.find((item) => item.id === view.viewOf);
    if (seed) await refreshInstance(seed);
    const cached = lastJson.get(view.viewOf);
    if (!cached) {
      // 从没拿到过账号：种子自己的失败原因就是它的原因
      const result = stamped(latest.get(view.viewOf) ?? failResult(provider, "network", now()), view);
      latest.set(id, result);
      return result;
    }
    const parsed = provider.parse(cached.json, { fetchedAt: cached.fetchedAt, instance: view });
    // 这个账号不在这次的响应里了：syncViews 马上会把它删掉，这里给个占位结果
    const result = parsed
      ? { ...stamped(parsed, view), ...(lastFailure.has(view.viewOf) ? { stale: true } : {}) }
      : good ? { ...good, stale: true } : stamped(failResult(provider, "parse", cached.fetchedAt), view);
    // 响应没换过就不重写缓存文件（每 20 秒一轮的刷新大多数时候都走到这里）
    if (result.ok) {
      const changed = !good || good.fetchedAt !== cached.fetchedAt;
      lastGood.set(id, result);
      if (changed) persist();
    }
    latest.set(id, result);
    return result;
  }

  // 多账号来源：每条规则一个种子（第二个网关是另一个种子），各自把账号视图带回来；先让种子的请求跑完，再逐个账号出结果。
  // 种子之间并行：断网时串行会按种子个数叠加超时（每个请求 10 秒）。
  async function refreshMulti(provider, account) {
    const seeds = instances.filter((item) => item.provider === provider && item.seed);
    const groups = await Promise.all((seeds.length ? seeds : [sourceOnly(provider.id)]).map(async (seed) => {
      const first = await refreshInstance(seed, account);
      const views = instances.filter((item) => item.viewOf === seed.id);
      return [...(first ? [first] : []), ...(await Promise.all(views.map((item) => refreshInstance(item, account))))];
    }));
    return groups.flat();
  }

  // 多账号来源的「当前账号」：会话模型形如 workbuddy/glm-5.3，前缀就是网关里的上游 provider；同一个上游有多个账号时
  // 取网关最近用过的那个（magpie 报的 lastServedAt 最新）。模型没有可识别的前缀时，在全部账号里取最近用过的。
  function currentAccount(provider, modelId) {
    const views = instances.filter((item) => item.provider === provider && item.viewOf);
    const prefix = typeof modelId === "string" && modelId.includes("/") ? modelId.slice(0, modelId.indexOf("/")) : null;
    const matching = views.filter((item) => prefix && item.modelPrefix === prefix);
    const ranked = (matching.length ? matching : views).map((item) => latest.get(item.id)).filter(Boolean);
    if (!ranked.length) return latest.get(provider.id);
    // 解析后的 lastServedAt 已经是毫秒时间戳（number）；旧缓存里可能是 ISO 字符串，两种都认
    const servedAt = (result) => (typeof result.lastServedAt === "number" ? result.lastServedAt : Date.parse(result.lastServedAt ?? "") || 0);
    return ranked.reduce((best, result) => (servedAt(result) > servedAt(best) ? result : best));
  }

  // 一个实例一份缓存、一个并发合并、一份旧值回退，实例之间互不干扰。
  async function refreshInstance(instance, account = {}) {
    const { provider, id } = instance;
    if (instance.viewOf) return refreshView(instance);
    let good = lastGood.get(id);
    // 旧版缓存按来源存（id 不带指纹）：该来源只有这一个实例时，那份结果就当作这个实例的历史值。
    const legacy = lastGood.get(provider.id);
    if (!good && legacy && instancesOf(provider.id).length === 1) {
      good = { ...legacy, source: id, label: instance.label ?? legacy.label };
      lastGood.set(id, good);
    }
    if (good && now() - good.fetchedAt < provider.ttlMs) {
      latest.set(id, good);
      return good;
    }
    // 多账号来源的种子自己不出结果，只认「上次拿到响应」的时间。缓存还没过期时把账号视图从这份响应里重建出来——
    // 改设置 / 重读 Key 之后 configure() 会清空实例表（视图一起没了），不重建的话网关的卡片和胶囊会消失到缓存过期为止
    if (provider.multi && lastJson.has(id) && now() - lastJson.get(id).fetchedAt < provider.ttlMs) {
      syncViews(instance, lastJson.get(id).json);
      return null;
    }
    if (!instance.key && !provider.multi) {
      const failed = { ...failResult(provider, "no-key", now()), source: id, label: instance.label };
      latest.set(id, failed);
      return failed;
    }
    if (!inFlight.has(id)) {
      // 实例自己记着 provider 规则里的 providerId / baseUrl（如 z.ai 国际站）；手动填的 key 没有规则，才用当前会话的 provider。
      const hint = {
        baseUrl: instance.baseUrl ?? hints.get(provider.id)?.baseUrl,
        providerId: instance.providerId ?? account.providerId ?? null,
        ...(secrets.has(provider.id) ? { secret: secrets.get(provider.id) } : {}),
      };
      inFlight.set(id, request(provider, instance.key, hint, instance).then(
        ({ result, json, fetchedAt }) => {
          if (provider.multi) { lastJson.set(id, { json, fetchedAt }); lastFailure.delete(id); syncViews(instance, json); return null; }
          lastGood.set(id, result); persist(); return result;
        },
        // 失败回退上次成功值并标 stale；从未成功过才返回失败。
        (error) => {
          if (!provider.multi) return good ? { ...good, stale: true } : { ...failResult(provider, error.message, now()), source: id, label: instance.label };
          // 网关连不上：以前拿到过账号，卡片留着用旧值（视图自己标 stale），种子不出结果；从没拿到过，就只剩种子自己的失败结果。
          // 视图同样要从上次那份响应里重建（configure() 之后它们可能已被清掉）
          const failed = { ...failResult(provider, error.message, now()), source: id, label: instance.label };
          if (lastJson.has(id)) { lastFailure.set(id, failed); syncViews(instance, lastJson.get(id).json); return null; }
          instances = instances.filter((item) => item.viewOf !== id);
          return failed;
        },
      ).finally(() => inFlight.delete(id)));
    }
    const result = await inFlight.get(id);
    if (result) latest.set(id, result);
    else latest.delete(id);
    return result;
  }

  const instancesOf = (providerId) => instances.filter((item) => item.provider.id === providerId);
  // 来源自己的 id 且当前没有任何实例：按来源本身走一遍，得到「未配置 Key」的结果。
  const sourceOnly = (id) => ({ provider: byId.get(id), id, key: keys.get(id), providerId: null, baseUrl: null, label: byId.get(id).label });

  // 应展示的 id 列表：各来源的实例；没有实例、但以前查过或有手动 key 的来源用自己的 id。
  function withKeyIds() {
    const ids = new Set(instances.map((item) => item.id));
    for (const provider of providers) {
      if (!instancesOf(provider.id).length && (keys.has(provider.id) || lastGood.has(provider.id))) ids.add(provider.id);
    }
    return [...ids];
  }

  return {
    // values 来自插件设置（手动 key 优先），rules 来自 provider_config.json。
    configure({ values = {}, rules: nextRules = new Map() } = {}) {
      rules = nextRules;
      for (const provider of providers) {
        const pair = pairOf(provider, values);
        let key = pair ? pair.id : usableKey(values[provider.settingsKey]);
        let hint = null;
        // 凭证成对的来源（如阿里云的 AccessKey）只认设置里填的那一对：provider 规则里的模型 Key 查不了它的数据，也不拿它当实例。
        for (const rule of pair ? [] : rules.values()) {
          if (classifyProvider(rule.providerId, rules, providers)?.provider !== provider) continue;
          hint ??= { baseUrl: rule.baseUrl };
          key ??= rule.apiKey;
        }
        if (key) keys.set(provider.id, key);
        else keys.delete(provider.id);
        hints.set(provider.id, hint ?? {});
        if (pair?.secret) secrets.set(provider.id, pair.secret);
        else secrets.delete(provider.id);
      }
      // provider 规则里每把明文 key 记成一个实例，标签用规则里的 provider 名字。
      instances = [];
      // 凭证成对的来源只认那一对，缺一半就不建实例（不能退回只拿 AccessKey ID 当 key）
      const manual = new Map(providers.map((provider) => {
        const pair = pairOf(provider, values);
        return [provider.id, pair ? pair.id : usableKey(values[provider.settingsKey])];
      }));
      const add = (provider, key, extra) => {
        if (instances.some((item) => item.provider === provider && item.tag === (extra.tag ?? keyTag(key)))) return;
        // 多账号来源的种子：第一条规则用来源自己的 id；同一来源还有别的规则（第二个网关）时，后面的种子用「来源 id @ 规则指纹」区分，
        // 不然两个种子的缓存会串
        const later = extra.seed && instances.some((item) => item.seed && item.provider === provider);
        instances.push({ provider, id: extra.seed ? (later ? `${provider.id}@${extra.tag}` : provider.id) : extra.providerId ? `${provider.id}@${keyTag(key)}` : provider.id, tag: extra.tag ?? keyTag(key), key, ...extra });
      };
      for (const rule of rules.values()) {
        const provider = classifyProvider(rule.providerId, rules, providers)?.provider;
        // 凭证成对的来源不从规则里建实例（见上）
        if (!provider || provider.credentialKeys) continue;
        // 多账号来源（magpie 网关）：一条规则一个「种子」实例，账号是它查回来之后才拆出来的。本机的网关不一定配了 key，照样建。
        if (provider.multi) {
          add(provider, rule.apiKey ?? "", { seed: true, tag: keyTag(rule.providerId), providerId: rule.providerId, baseUrl: rule.baseUrl, label: rule.providerName || provider.label });
          continue;
        }
        if (usableKey(rule.apiKey)) add(provider, rule.apiKey, { providerId: rule.providerId, baseUrl: rule.baseUrl, label: rule.providerName || provider.label });
      }
      // 手动填在插件设置里的 key（没有对应规则时）沿用来源本身的 id。
      for (const provider of providers) {
        const key = manual.get(provider.id);
        if (key) add(provider, key, { providerId: null, baseUrl: null, label: provider.label });
      }
      // 缓存里已经没有对应实例的条目（那把 key 被删掉或换掉了）顺手清掉。多账号来源的账号视图要等种子查过才重建，它们的缓存先留着。
      for (const id of [...lastGood.keys()]) if (id.includes("@") && !byId.get(id.split("@")[0])?.multi && !instances.some((item) => item.id === id)) lastGood.delete(id);
    },
    sourceFor: (providerId) => classifyProvider(providerId, rules, providers)?.provider ?? null,
    // 刷新并返回给定来源的最新结果；按 TTL 决定是否真的发请求。
    // providerId 是当前会话的 provider：同一来源的不同账号可能要打不同端点（如 z.ai 国际站）。
    // 传来源 id 刷新该来源下的全部实例；传实例 id（带 @指纹）只刷新它自己。手动填的 key 沿用来源本身的 id，
    // 所以「是不是实例 id」不能只看实例表：来源自己的 id 一律按来源处理。
    refresh: (sourceIds, { providerId } = {}) => {
      const source = providerId ? classifyProvider(providerId, rules, providers)?.provider : null;
      // 多账号来源第二个种子的 id（来源 id @ 规则指纹）也按来源刷新：一次把它的全部种子都查了
      const ids = [...new Set(sourceIds.map((id) => instances.find((item) => item.id === id && item.seed)?.provider.id ?? id))]
        .filter((id) => byId.has(id) || instances.some((item) => item.id === id));
      const work = ids.map((id) => {
        const account = source?.id === id.split("@")[0] ? { providerId } : {};
        if (byId.get(id)?.multi) return refreshMulti(byId.get(id), account);
        const own = byId.has(id) ? null : instances.find((item) => item.id === id);
        const list = instancesOf(id).length ? instancesOf(id) : [own ?? sourceOnly(id)];
        return Promise.all(list.map((item) => refreshInstance(item, account)));
      });
      return Promise.all(work).then((groups) => groups.flat());
    },
    // 有 key 或有历史值的来源（面板应展示的全部）：来源 id 或实例 id。
    withKeys: () => withKeyIds(),
    all: () => withKeyIds().map((id) => latest.get(id)).filter(Boolean),
    // 当前会话 provider 对应的实例的最新结果；没有对应实例时退回来源本身（手动填的 key）。
    // 多个 provider 配了同一把 key 时它们共用一个实例：按 providerId 找不到就按 key 指纹找。
    // modelId：多账号来源（magpie 网关）靠它的前缀（workbuddy/…）认出当前会话走的是哪个上游。
    current: (providerId, { modelId = null } = {}) => {
      const provider = classifyProvider(providerId, rules, providers)?.provider;
      if (!provider) return undefined;
      if (provider.multi) return currentAccount(provider, modelId);
      const tag = usableKey(rules.get(providerId)?.apiKey) ? keyTag(rules.get(providerId).apiKey) : null;
      const own = instances.find((item) => item.provider === provider && (item.providerId === providerId || (tag && item.tag === tag)));
      return latest.get(own?.id ?? provider.id);
    },
    // 当前会话席位对应的那条 provider 规则（建议换席位时要拿它的 providerId 去对模型列表）。
    seatProviderIdOf: (providerId) => {
      const provider = classifyProvider(providerId, rules, providers)?.provider;
      const own = provider && instances.find((item) => item.provider === provider && item.providerId === providerId);
      return own?.providerId ?? (provider ? providerId : null);
    },
    // 同一来源下的其它席位（不含自己）：{ id, label, providerId, result }。providerId 可能缺失（手动填的 key 没有对应规则）。
    // 多账号来源的种子实例不是席位（它只是那一次请求），不算兄弟。
    siblingsOf: (sourceId) => instances
      .filter((item) => item.id !== sourceId && !item.seed && item.provider.id === String(sourceId ?? "").split("@")[0])
      .map((item) => ({ id: item.id, label: item.label, providerId: item.providerId, result: latest.get(item.id) })),
  };
}

// ── 来源诊断 ──
// ZCode 里配置过、但面板上没有卡片的 provider，以及原因（用户最常问的「怎么不显示我的某个 provider」）。
// 已经有卡片的不列：配了明文 Key 的席位、填了凭证的成对来源。规则里的 Key 是不是加密的看 keyState（loadProviderRules 给），没有这个字段时当作没配。
const isLocalHost = (host) => /^(127\.|0\.0\.0\.0$|\[::1\]$|localhost$)/i.test(host);
export function unlistedProviders(rules, service, { current = null } = {}) {
  const shown = new Set(service.withKeys());
  const list = [];
  for (const rule of rules?.values() ?? []) {
    if (typeof rule?.providerId !== "string" || !rule.providerId) continue;
    const provider = classifyProvider(rule.providerId, rules, providers)?.provider ?? null;
    const base = { providerId: rule.providerId, name: rule.providerName || rule.providerId, current: rule.providerId === current };
    if (provider?.credentialKeys) {
      if (shown.has(provider.id)) continue;
      list.push({ ...base, reason: "needs-access-key", source: provider.id });
    } else if (provider?.multi) {
      // 多账号来源（magpie 网关）：不需要 key，网关在运行就有卡片；连不上时卡片上会写原因
      continue;
    } else if (provider) {
      if (usableKey(rule.apiKey)) continue;
      list.push({ ...base, reason: rule.keyState === "encrypted" ? "encrypted-key" : "no-key", source: provider.id });
    } else {
      // 没有对应的额度来源：本地地址上的多半是网关（它自己不记余额），其余就是暂不支持的 provider
      const host = hostOf(rule.baseUrl).replace(/:\d+$/, "") || null;
      list.push({ ...base, reason: host && isLocalHost(host) ? "local-gateway" : "no-source", host });
    }
  }
  return list;
}

// ── 建议换席位 ──
// 当前席位的某个窗口快用完（剩余 ≤ LOW），而同一来源下有另一个席位：同一个窗口剩余明显更多（至少多 margin），
// 并且能提供当前会话在用的模型。满足时返回那个席位，否则返回 null。
// 只有「同来源、同窗口」的席位才有可比性，所以不同来源（如 DeepSeek 余额）不参与。
export const SWITCH_LOW = 0.2;
export const SWITCH_MARGIN = 0.2;
// 剩余比例是小数，0.35 − 0.15 这类相减会差一点点（0.1999…）；比较时留一点容差，免得刚好达标的席位被判成不够。
const EPSILON = 1e-9;

const lowestWindow = (result) => (result?.windows ?? [])
  .filter((window) => Number.isFinite(window.percentRemaining))
  .reduce((worst, window) => (window.percentRemaining < worst.percentRemaining ? window : worst), { percentRemaining: Infinity });

// 窗口对得上：短名相同（5h / 周），没有短名时退回全名。
const sameWindow = (a, b) => a && b && (a.short?.zh && b.short?.zh ? a.short.zh === b.short.zh : a.label?.zh === b.label?.zh);

// models：models.list 的返回（{ providerId, modelId } 的数组）；modelId：当前会话用的模型。
// 拿不到模型列表或当前模型时不知道候选席位能不能跑，这时不给建议（宁可不提示，也不提示一个切过去会失败的席位）。
export function seatToSwitchTo({ current, siblings, modelId, models }) {
  if (!modelId || !Array.isArray(models)) return null;
  if (!current?.ok || current.stale) return null;
  const low = lowestWindow(current);
  if (!(low.percentRemaining <= SWITCH_LOW + EPSILON)) return null;
  for (const sibling of siblings ?? []) {
    // 只看别的席位：列表里混进当前席位自己时跳过。
    if (!sibling || sibling.id === current.source) continue;
    const result = sibling.result;
    if (!result?.ok || result.stale) continue;
    const window = (result.windows ?? []).find((item) => sameWindow(item, low));
    if (!window || !(window.percentRemaining - low.percentRemaining >= SWITCH_MARGIN - EPSILON)) continue;
    // 候选席位没有对应的 provider 规则（手动填的 key）时，说不清它的模型叫什么，不建议。
    if (!sibling.providerId) continue;
    if (!models.some((model) => model.modelId === modelId && model.providerId === sibling.providerId)) continue;
    return { source: sibling.id, label: sibling.label, window: low.short ?? low.label, percentRemaining: window.percentRemaining, resetAt: window.resetAt ?? null };
  }
  return null;
}

