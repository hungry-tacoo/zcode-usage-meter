// OpenCode Go 订阅额度：GET https://opencode.ai/zen/go/v1/usage（Bearer API Key）。
// 响应形状（2026-12-17 实测）：{ usage: { rolling|weekly|monthly: { status, percent, resetsAt } } }，percent 是已用百分比。
import { hostOf, number, okResult, percentLeft, quotaWindow, tightest } from "./result.mjs";

const WINDOWS = [["rolling", "滚动", "rolling"], ["weekly", "周", "weekly"], ["monthly", "月", "monthly"]];

const provider = {
  id: "opencode-go",
  label: "OpenCode Go",
  kind: "quota",
  settingsKey: "opencodeGoApiKey",
  ttlMs: 300_000,
  url: () => "https://opencode.ai/zen/go/v1/usage",
  matches: ({ providerId, templateId, baseUrl }) =>
    [providerId, templateId].some((value) => typeof value === "string" && value.startsWith("opencode-go")) || hostOf(baseUrl) === "opencode.ai",
  parse(json, { fetchedAt }) {
    const windows = WINDOWS.flatMap(([key, zh, en]) => {
      const entry = json?.usage?.[key];
      if (number(entry?.percent) == null) return [];
      const resetAt = typeof entry.resetsAt === "string" ? number(Date.parse(entry.resetsAt)) : null;
      return [quotaWindow({ zh, en, short: { zh: "Go", en: "Go" } }, { percentUsed: entry.percent, remaining: null, total: null, resetAt })];
    });
    if (!windows.length) return null;
    const used = percentLeft(tightest(windows));
    return okResult(provider, {
      display: { zh: `Go余${used}%`, en: `Go ${used}% left` },
      detail: {
        zh: windows.map((window) => `${window.label.zh} 剩余${percentLeft(window)}%`).join(" · "),
        en: windows.map((window) => `${window.label.en} ${percentLeft(window)}% left`).join(" · "),
      },
      windows,
    }, fetchedAt);
  },
};

export default provider;
