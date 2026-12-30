// GLM Coding Plan 套餐额度：GET /api/monitor/usage/quota/limit（bigmodel.cn 或 z.ai 国际站，Bearer API Key）。
// 平铺形状（fox 插件 2026-10-16 实测）：
//   { code:200, data:{ level, limits:[ { type:'CREDIT_LIMIT', unit:3, number:5, usage, currentValue, remaining, percentage },
//                                        { type:'CREDIT_LIMIT', unit:6, number:1, ..., percentage:92, nextResetTime } ] } }
//   percentage 是已用百分比；unit 3 × n → n 小时窗口，unit 6 × 1 → 本周。
// 老套餐是嵌套形状：limits[].TOKENS_LIMIT.{ percentage, remaining, total, nextResetTime }。
import { hostOf, number, okResult, percentLeft, quotaWindow, tightest } from "./result.mjs";

const HOSTS = ["open.bigmodel.cn", "api.z.ai"];
const ENDPOINT = "/api/monitor/usage/quota/limit";

function windowLabel(unit, count) {
  if (unit === 3 && count) return { zh: `${count}小时`, en: `${count}-hour`, short: { zh: `${count}h`, en: `${count}h` } };
  if (unit === 6 && count === 1) return { zh: "本周", en: "weekly", short: { zh: "周", en: "wk" } };
  if (unit === 6 && count) return { zh: `${count}周`, en: `${count}-week`, short: { zh: `${count}周`, en: `${count}w` } };
  if (!unit || !count) return { zh: "套餐", en: "plan", short: { zh: "套餐", en: "plan" } };
  // 认不出的组合原样标注，不硬猜窗口长度。
  return { zh: `unit${unit}×${count}`, en: `unit${unit}x${count}`, short: { zh: `u${unit}×${count}`, en: `u${unit}x${count}` } };
}

const named = (name) => ({ zh: name, en: name, short: { zh: name, en: name } });

// ── 团队编程套餐回退（做法参照 stablyai/orca 的 zcode-team-plan.ts）──
// 团队版的 key 走个人版路径会回 { code:500, msg:"当前用户不存在coding plan" }。这时先用
// GET /api/biz/customer/getCustomerInfo 找出 projectType=2 的团队项目，再带上
// bigmodel-organization / bigmodel-project 两个请求头走 ?type=2（缺任一项都只回空的 data:{}）。
// 找到的项目记在内存里 30 分钟，期间每次刷新只查一次团队版，不再调个人版接口和 getCustomerInfo。
const CUSTOMER_INFO = "/api/biz/customer/getCustomerInfo";
const TEAM_SCOPE_TTL_MS = 30 * 60 * 1000;
const teamScopes = new Map(); // key → { scope, expiresAt }，只在内存

const missingPersonalPlan = (json) => json?.code === 500 && /不存在\s*coding\s*plan|no\s+coding\s+plan/i.test(typeof json?.msg === "string" ? json.msg : "");
const hasLimits = (json) => Array.isArray(json?.data?.limits) && json.data.limits.length > 0;

function teamScopesOf(json) {
  const scopes = [];
  for (const org of Array.isArray(json?.data?.organizations) ? json.data.organizations : []) {
    const organizationId = typeof org?.organizationId === "string" ? org.organizationId.trim() : "";
    for (const project of Array.isArray(org?.projects) ? org.projects : []) {
      if (String(project?.projectType) !== "2") continue;
      const projectId = typeof project?.projectId === "string" ? project.projectId.trim() : "";
      if (organizationId && projectId) scopes.push({ organizationId, projectId });
    }
  }
  return scopes;
}

const provider = {
  id: "glm-plan",
  label: "GLM Coding Plan",
  kind: "quota",
  settingsKey: "bigmodelApiKey",
  ttlMs: 60_000,
  // account:zai-* 账号或显式配置了 z.ai 域名时走国际站 api.z.ai，其余打 open.bigmodel.cn。
  url: (hint) => `https://${/^account:zai/.test(hint?.providerId ?? "") || hostOf(hint?.baseUrl) === "api.z.ai" ? "api.z.ai" : "open.bigmodel.cn"}${ENDPOINT}`,
  matches: ({ providerId, templateId, baseUrl }) =>
    /^account:(bigmodel|zai)-/.test(providerId) || /bigmodel|zhipu|glm|z\.ai/i.test(templateId ?? "") || HOSTS.includes(hostOf(baseUrl)),
  // 取额度接口的 JSON：先走个人版；回「不存在 coding plan」再走团队版。两条路都没有 limits 时
  // 返回最后一次响应，由 parse 判空。错误只抛 http-<状态码>，其余交给 quota.mjs 归类。
  async fetchJson({ fetch: fetchImpl, key, hint, timeoutMs, now = Date.now }) {
    const endpoint = provider.url(hint);
    const getJson = async (url, extra = {}) => {
      const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}`, ...extra }, signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new Error(`http-${response.status}`);
      return response.json();
    };
    const team = (scope) => getJson(`${endpoint}?type=2`, { "bigmodel-organization": scope.organizationId, "bigmodel-project": scope.projectId });
    // 记过的团队项目先直接查团队版：团队版的 key 走个人版路径必然失败，省掉这一次请求。
    // 试不出 limits（项目换了）就丢掉它，从头走一遍。
    const cached = teamScopes.get(key);
    if (cached && cached.expiresAt > now()) {
      const scoped = await team(cached.scope);
      if (hasLimits(scoped)) return scoped;
      teamScopes.delete(key);
    }
    let json = await getJson(endpoint);
    if (!missingPersonalPlan(json)) return json;
    for (const scope of teamScopesOf(await getJson(`${new URL(endpoint).origin}${CUSTOMER_INFO}`))) {
      json = await team(scope);
      if (hasLimits(json)) {
        teamScopes.set(key, { scope, expiresAt: now() + TEAM_SCOPE_TTL_MS });
        return json;
      }
    }
    return json;
  },
  parse(json, { fetchedAt }) {
    if (json?.code != null && Number(json.code) !== 200) return null;
    const limits = Array.isArray(json?.data?.limits) ? json.data.limits : [];
    const windows = limits.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      if (number(item.percentage) != null) {
        // remaining / usage 的单位是积分（套餐说明里的「5 小时积分 / 每周积分」）：面板据此写出「33,671 / 35,000 积分」
        return [quotaWindow(windowLabel(number(item.unit), number(item.number)), {
          percentUsed: item.percentage, remaining: number(item.remaining), total: number(item.usage), resetAt: number(item.nextResetTime), unit: "credits",
        })];
      }
      const nested = item.TOKENS_LIMIT;
      if (number(nested?.percentage) == null) return [];
      return [quotaWindow(named(typeof item.name === "string" && item.name.trim() ? item.name.trim() : "套餐"), {
        percentUsed: nested.percentage, remaining: number(nested.remaining), total: number(nested.total) ?? number(nested.limit), resetAt: number(nested.nextResetTime) ?? number(item.nextResetTime), unit: "credits",
      })];
    });
    if (!windows.length) return null;
    const primary = tightest(windows);
    return okResult(provider, {
      display: { zh: `${primary.short.zh}余${percentLeft(primary)}%`, en: `${primary.short.en} ${percentLeft(primary)}% left` },
      detail: {
        zh: windows.map((window) => `${window.label.zh} 剩余${percentLeft(window)}%`).join(" · "),
        en: windows.map((window) => `${window.label.en} ${percentLeft(window)}% left`).join(" · "),
      },
      windows,
    }, fetchedAt);
  },
};

export default provider;
