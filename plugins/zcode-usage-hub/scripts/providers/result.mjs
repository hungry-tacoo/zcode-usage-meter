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
export function quotaWindow(label, { percentUsed, remaining, total, resetAt }) {
  const hasNumbers = remaining != null && total != null && total > 0;
  return {
    label: { zh: label.zh, en: label.en },
    short: { ...label.short },
    percentUsed: clampPercent(percentUsed),
    percentRemaining: hasNumbers ? Math.min(1, Math.max(0, remaining / total)) : (100 - clampPercent(percentUsed)) / 100,
    remaining: remaining ?? null,
    total: total ?? null,
    resetAt: resetAt ?? null,
  };
}

export function okResult(provider, data, fetchedAt) {
  return { ok: true, source: provider.id, kind: provider.kind, label: provider.label, fetchedAt, ...data };
}

export function failResult(provider, error, fetchedAt) {
  return { ok: false, source: provider.id, label: provider.label, error, fetchedAt };
}
