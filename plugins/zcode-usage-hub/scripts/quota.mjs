// 额度编排：按 provider 选源、TTL 缓存、并发合并、失败回退上次成功值（标 stale）。错误只带类别码，不带密钥或 URL。
import { createHash } from "node:crypto";
import { classifyProvider } from "./credentials.mjs";
import deepseek from "./providers/deepseek.mjs";
import glmPlan from "./providers/glm-plan.mjs";
import opencodeGo from "./providers/opencode-go.mjs";
import { failResult } from "./providers/result.mjs";

export const providers = [deepseek, glmPlan, opencodeGo];

const usableKey = (value) => (typeof value === "string" && value.trim() && !value.startsWith("enc:") ? value.trim() : null);

// key 的短指纹（SHA-256 前 8 位）：只用来区分实例，不可逆，不会出现在结果里。
const keyTag = (key) => createHash("sha256").update(key).digest("hex").slice(0, 8);

export function createQuotaService({ fetch: fetchImpl = globalThis.fetch, now = Date.now, storage = null, timeoutMs = 10_000, log = () => {} } = {}) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const keys = new Map(); // source id → 明文 key（只在内存）
  const hints = new Map(); // source id → { baseUrl }，用于选国际站端点
  const lastGood = new Map(); // source id → 最近一次成功结果
  const latest = new Map(); // source id → 最近一次返回的结果（含失败 / stale）
  const inFlight = new Map(); // 实例 id → 进行中的请求
  let rules = new Map();
  let instances = []; // 来源实例：{ provider, id, tag, key, providerId, label }

  let saved = null;
  try {
    saved = storage?.load();
  } catch (error) {
    log(error);
  }
  for (const [id, result] of Object.entries(saved ?? {})) {
    // 旧缓存里来源本身的 id（不带 @指纹）也保留，作为对应实例的兜底。
    if (result?.ok && byId.has(id.split("@")[0])) lastGood.set(id, result);
  }

  function persist() {
    try {
      storage?.save(Object.fromEntries(lastGood));
    } catch (error) {
      log(error);
    }
  }

  async function request(provider, key, account, identity = {}) {
    let json;
    try {
      // provider 自带 fetchJson 时由它决定请求几次、带什么头（如 glm-plan 的个人版 → 团队版回退）。
      if (provider.fetchJson) {
        json = await provider.fetchJson({ fetch: fetchImpl, key, hint: { ...account }, timeoutMs });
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
    return identity.id ? { ...result, source: identity.id, label: identity.label ?? result.label } : result;
  }

  // 一个来源实例 = provider + key。按实例缓存、合并并发、回退旧值，互不干扰。
  async function refreshInstance(instance, account = {}) {
    const { provider, id } = instance;
    const good = lastGood.get(id);
    if (good && now() - good.fetchedAt < provider.ttlMs) {
      latest.set(id, good);
      return good;
    }
    if (!instance.key) return latest.set(id, { ...failResult(provider, "no-key", now()), source: id, label: instance.label }).get(id);
    if (!inFlight.has(id)) {
      // account.providerId：同一来源的不同账号可能要打不同端点（如 z.ai 国际站），实例自己的 providerId 兜底。
      const account2 = { ...account, providerId: account.providerId ?? instance.providerId };
      inFlight.set(id, request(provider, instance.key, { ...hints.get(provider.id), ...account2 }, { id, label: instance.label }).then(
        (result) => { lastGood.set(id, result); persist(); return result; },
        // 失败回退上次成功值并标 stale；从未成功过才返回失败。
        (error) => (good ? { ...good, stale: true } : { ...failResult(provider, error.message, now()), source: id, label: instance.label }),
      ).finally(() => inFlight.delete(id)));
    }
    const result = await inFlight.get(id);
    latest.set(id, result);
    return result;
  }

  const instancesOf = (sourceId) => instances.filter((item) => item.provider.id === sourceId);

  // 应展示的 id 列表：各来源的实例；没有实例的来源用自己的 id（有 key 或有历史值时）；缓存里的旧 id 也保留。
  function withKeyIds() {
    const ids = new Set(instances.map((item) => item.id));
    for (const provider of providers) {
      if (!instancesOf(provider.id).length && (keys.has(provider.id) || lastGood.has(provider.id))) ids.add(provider.id);
    }
    for (const id of lastGood.keys()) if (byId.has(id.split("@")[0])) ids.add(id);
    return [...ids];
  }

  // 来源 id → 该来源下的全部实例；实例 id（带 @指纹）→ 它自己。
  async function refreshOne(id, account = {}) {
    const list = instancesOf(id);
    if (!list.length && byId.has(id)) return refreshInstance({ provider: byId.get(id), id, key: keys.get(id), providerId: null, label: byId.get(id).label }, account);
    const results = await Promise.all(list.map((item) => refreshInstance(item, account)));
    return results.find((result) => result.ok) ?? results[0];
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
      // 本机补丁（2026-12-23）：同一来源下不同 key 的额度各自独立（如两个 GLM Coding Plan 席位），
      // 每个 key 记成一个「来源实例」：source id 加上 key 指纹后缀，标签用 provider 规则里的名字。
      // 面板、悬停卡片和 /usage 本来就按来源逐行列出，所以不用改界面。
      instances = [];
      const manual = new Map(providers.map((provider) => [provider.id, usableKey(values[provider.settingsKey])]));
      for (const rule of rules.values()) {
        const provider = classifyProvider(rule.providerId, rules, providers)?.provider;
        if (!provider || !usableKey(rule.apiKey)) continue;
        const tag = keyTag(rule.apiKey);
        if (instances.some((item) => item.provider === provider && item.tag === tag)) continue;
        instances.push({ provider, id: `${provider.id}@${tag}`, tag, key: rule.apiKey, providerId: rule.providerId, label: rule.providerName || provider.label });
      }
      // 手动填在插件设置里的 key（没有对应规则时）沿用来源本身的 id。
      for (const provider of providers) {
        const key = manual.get(provider.id);
        if (!key || instances.some((item) => item.provider === provider && item.tag === keyTag(key))) continue;
        instances.push({ provider, id: provider.id, tag: keyTag(key), key, providerId: null, label: provider.label });
      }
    },
    sourceFor: (providerId) => classifyProvider(providerId, rules, providers)?.provider ?? null,
    // 返回给定来源的最新结果；按 TTL 决定是否真的发请求。
    // providerId 是当前会话的 provider：同一来源的不同账号要打不同端点（如 z.ai 国际站）。
    // 来源下有多个实例（多把 key）时每个实例各返回一条。
    refresh: (sourceIds, { providerId } = {}) => {
      const source = providerId ? classifyProvider(providerId, rules, providers)?.provider : null;
      const ids = [...new Set(sourceIds)].filter((id) => byId.has(id.split("@")[0]));
      return Promise.all(ids.flatMap((id) => {
        const account = source?.id === id.split("@")[0] ? { providerId } : {};
        // 实例 id（带 @指纹）只刷新它自己；来源 id 刷新该来源下的全部实例。
        const own = instances.find((item) => item.id === id);
        const list = own ? [own] : instancesOf(id);
        if (list.length) return list.map((item) => refreshInstance(item, account));
        return [refreshInstance({ provider: byId.get(id), id, key: keys.get(id), providerId: null, label: byId.get(id).label }, account)];
      }));
    },
    // 有 key 或有历史值的来源（面板应展示的全部）：来源 id 或实例 id。
    withKeys: () => withKeyIds(),
    all: () => withKeyIds().map((id) => latest.get(id)).filter(Boolean),
    // 当前会话 provider 对应的实例（按 providerId 或 key 匹配）；没有实例时退回来源本身。
    current: (providerId) => {
      const provider = classifyProvider(providerId, rules, providers)?.provider;
      if (!provider) return undefined;
      const own = instances.find((item) => item.provider === provider && item.providerId === providerId);
      return latest.get(own?.id ?? provider.id);
    },
  };
}
