// 额度结果的公共构造与小工具，供各 provider 复用。结果里永远不含密钥。
export const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

// 缺失字段不是 0：null、空串、布尔、对象一律视为「没有数字」，免得把缺字段伪造成 ¥0.00 / 余0%。
export const number = (value) => {
  if (value == null || typeof value === "boolean" || typeof value === "object" || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const clampPercent = (value) => Math.min(100, Math.max(0, number(value) ?? 0));

export const percentLeft = (window) => Math.round(window.percentRemaining * 100);

// 多窗口里真正卡住人的是剩余最少的那条，状态条盯它。
export const tightest = (windows) => windows.reduce((best, window) => (window.percentUsed > best.percentUsed ? window : best));

// 剩余比例优先用「剩余 / 总量」，缺数字时回落到 100 − 已用百分比。
// unit：remaining / total 的单位（如 credits），面板把它写在积分数后面；没给就是不写。
// credits：这个窗口属于「积分账号」——单位是积分、算得出剩余数量（WorkBuddy、Trae……）。这类账号要的是数量，
// 胶囊和面板都以数量为主、不画百分比圆环。它可能按周期重置（Trae 的月度积分），那时百分比仍有意义。
// stock：credits 之中不会按周期重置的那一种（如 WorkBuddy 的加量积分），用一点少一点。
// 存量的百分比没有意义（总量是几个规则不同的池子加起来的），不带彩点、不变色。
export function quotaWindow(label, { percentUsed, remaining, total, resetAt, unit, stock, credits }) {
  const hasNumbers = remaining != null && total != null && total > 0;
  return {
    label: { zh: label.zh, en: label.en },
    short: { ...label.short },
    percentUsed: clampPercent(percentUsed),
    percentRemaining: hasNumbers ? Math.min(1, Math.max(0, remaining / total)) : (100 - clampPercent(percentUsed)) / 100,
    remaining: remaining ?? null,
    total: total ?? null,
    resetAt: resetAt ?? null,
    unit: typeof unit === "string" && unit ? unit : null,
    credits: credits === true,
    stock: stock === true,
  };
}

export function okResult(provider, data, fetchedAt) {
  return { ok: true, source: provider.id, kind: provider.kind, label: provider.label, fetchedAt, ...data };
}

export function failResult(provider, error, fetchedAt) {
  return { ok: false, source: provider.id, label: provider.label, error, fetchedAt };
}
