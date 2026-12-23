// 额度编排：按 provider 选源、TTL 缓存、并发合并、失败回退上次成功值（标 stale）。错误只带类别码，不带密钥或 URL。
import { createHash } from "node:crypto";
import { classifyProvider } from "./credentials.mjs";
import deepseek from "./providers/deepseek.mjs";
import glmPlan from "./providers/glm-plan.mjs";
import opencodeGo from "./providers/opencode-go.mjs";
import { failResult } from "./providers/result.mjs";

export const providers = [deepseek, glmPlan, opencodeGo];

const usableKey = (value) => (typeof value === "string" && value.trim() && !value.startsWith("enc:") ? value.trim() : null);

// key 的短指纹（SHA-256 前 8 位）：只用来区分同一来源下的多把 key；由指纹反推 key 不可行，结果与缓存文件里只出现这个后缀。
const keyTag = (key) => createHash("sha256").update(key).digest("hex").slice(0, 8);

export function createQuotaService({ fetch: fetchImpl = globalThis.fetch, now = Date.now, storage = null, timeoutMs = 10_000, log = () => {} } = {}) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const keys = new Map(); // provider id → 明文 key（该来源的第一把，只在内存）
  const hints = new Map(); // provider id → { baseUrl }，实例没有自己的地址时用它选端点
  const lastGood = new Map(); // 实例 id → 最近一次成功结果
  const latest = new Map(); // 实例 id → 最近一次返回的结果（含失败 / stale）
  const inFlight = new Map(); // 实例 id → 进行中的请求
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
      if (typeof error?.message === "string" && error.message.startsWith("http-")) throw error;
      if (error instanceof SyntaxError) throw new Error("parse");
      throw new Error(error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network");
    }
    const result = provider.parse(json, { fetchedAt: now() });
    if (!result) throw new Error("parse");
    // 实例结果带上自己的 id 与标签，面板和 /usage 就能区分同来源的不同 key。
    return { ...result, source: identity.id, label: identity.label ?? result.label };
  }

  // 一个实例一份缓存、一个并发合并、一份旧值回退，实例之间互不干扰。
  async function refreshInstance(instance, account = {}) {
    const { provider, id } = instance;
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
    if (!instance.key) {
      const failed = { ...failResult(provider, "no-key", now()), source: id, label: instance.label };
      latest.set(id, failed);
      return failed;
    }
    if (!inFlight.has(id)) {
      // 实例自己记着 provider 规则里的 providerId / baseUrl（如 z.ai 国际站）；手动填的 key 没有规则，才用当前会话的 provider。
      const hint = { baseUrl: instance.baseUrl ?? hints.get(provider.id)?.baseUrl, providerId: instance.providerId ?? account.providerId ?? null };
      inFlight.set(id, request(provider, instance.key, hint, instance).then(
        (result) => { lastGood.set(id, result); persist(); return result; },
        // 失败回退上次成功值并标 stale；从未成功过才返回失败。
        (error) => (good ? { ...good, stale: true } : { ...failResult(provider, error.message, now()), source: id, label: instance.label }),
      ).finally(() => inFlight.delete(id)));
    }
    const result = await inFlight.get(id);
    latest.set(id, result);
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
        let key = usableKey(values[provider.settingsKey]);
        let hint = null;
        for (const rule of rules.values()) {
          if (classifyProvider(rule.providerId, rules, providers)?.provider !== provider) continue;
          hint ??= { baseUrl: rule.baseUrl };
          key ??= rule.apiKey;
        }
        if (key) keys.set(provider.id, key);
        else keys.delete(provider.id);
        hints.set(provider.id, hint ?? {});
      }
      // provider 规则里每把明文 key 记成一个实例，标签用规则里的 provider 名字。
      instances = [];
      const manual = new Map(providers.map((provider) => [provider.id, usableKey(values[provider.settingsKey])]));
      const add = (provider, key, extra) => {
        if (instances.some((item) => item.provider === provider && item.tag === keyTag(key))) return;
        instances.push({ provider, id: extra.providerId ? `${provider.id}@${keyTag(key)}` : provider.id, tag: keyTag(key), key, ...extra });
      };
      for (const rule of rules.values()) {
        const provider = classifyProvider(rule.providerId, rules, providers)?.provider;
        if (provider && usableKey(rule.apiKey)) add(provider, rule.apiKey, { providerId: rule.providerId, baseUrl: rule.baseUrl, label: rule.providerName || provider.label });
      }
      // 手动填在插件设置里的 key（没有对应规则时）沿用来源本身的 id。
      for (const provider of providers) {
        const key = manual.get(provider.id);
        if (key) add(provider, key, { providerId: null, baseUrl: null, label: provider.label });
      }
      // 缓存里已经没有对应实例的条目（那把 key 被删掉或换掉了）顺手清掉。
      for (const id of [...lastGood.keys()]) if (id.includes("@") && !instances.some((item) => item.id === id)) lastGood.delete(id);
    },
    sourceFor: (providerId) => classifyProvider(providerId, rules, providers)?.provider ?? null,
    // 刷新并返回给定来源的最新结果；按 TTL 决定是否真的发请求。
    // providerId 是当前会话的 provider：同一来源的不同账号可能要打不同端点（如 z.ai 国际站）。
    // 传来源 id 刷新该来源下的全部实例；传实例 id（带 @指纹）只刷新它自己。手动填的 key 沿用来源本身的 id，
    // 所以「是不是实例 id」不能只看实例表：来源自己的 id 一律按来源处理。
    refresh: (sourceIds, { providerId } = {}) => {
      const source = providerId ? classifyProvider(providerId, rules, providers)?.provider : null;
      const ids = [...new Set(sourceIds)].filter((id) => byId.has(id) || instances.some((item) => item.id === id));
      return Promise.all(ids.flatMap((id) => {
        const account = source?.id === id.split("@")[0] ? { providerId } : {};
        const own = byId.has(id) ? null : instances.find((item) => item.id === id);
        const list = instancesOf(id).length ? instancesOf(id) : [own ?? sourceOnly(id)];
        return list.map((item) => refreshInstance(item, account));
      }));
    },
    // 有 key 或有历史值的来源（面板应展示的全部）：来源 id 或实例 id。
    withKeys: () => withKeyIds(),
    all: () => withKeyIds().map((id) => latest.get(id)).filter(Boolean),
    // 当前会话 provider 对应的实例的最新结果；没有对应实例时退回来源本身（手动填的 key）。
    // 多个 provider 配了同一把 key 时它们共用一个实例：按 providerId 找不到就按 key 指纹找。
    current: (providerId) => {
      const provider = classifyProvider(providerId, rules, providers)?.provider;
      if (!provider) return undefined;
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
    siblingsOf: (sourceId) => instances
      .filter((item) => item.id !== sourceId && item.provider.id === String(sourceId ?? "").split("@")[0])
      .map((item) => ({ id: item.id, label: item.label, providerId: item.providerId, result: latest.get(item.id) })),
  };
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

