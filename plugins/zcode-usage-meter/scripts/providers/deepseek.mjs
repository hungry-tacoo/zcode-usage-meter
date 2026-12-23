// DeepSeek 余额：GET https://api.deepseek.com/user/balance（Bearer API Key）。
// 响应形状（2026-12-17 实测）：{ is_available, balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] }
import { compact } from "../format.mjs";
import { hostOf, number, okResult } from "./result.mjs";

const SYMBOL = { CNY: "¥", USD: "$", EUR: "€", GBP: "£" };
const ENDPOINT = "https://api.deepseek.com/user/balance";
const money = (currency, value) => `${SYMBOL[currency] ?? `${currency} `}${value < 1000 ? value.toFixed(2) : compact(value)}`;

const provider = {
  id: "deepseek",
  label: "DeepSeek",
  kind: "balance",
  settingsKey: "deepseekApiKey",
  ttlMs: 30_000,
  url: () => ENDPOINT,
  matches: ({ providerId, templateId, baseUrl }) => templateId === "deepseek" || providerId === "deepseek" || hostOf(baseUrl) === "api.deepseek.com",
  // 优先人民币且余额为正的账户；余额全为 0 时如实显示 0，只有拿不到任何数字才算解析失败。
  parse(json, { fetchedAt }) {
    const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : [];
    if (!infos.length) return null;
    const total = (info) => number(info.total_balance);
    const info = infos.find((item) => item.currency === "CNY" && total(item) > 0) ?? infos.find((item) => total(item) > 0) ?? infos[0];
    const value = total(info);
    if (value == null) return null;
    const currency = typeof info.currency === "string" ? info.currency : "";
    const granted = number(info.granted_balance) ?? 0;
    const toppedUp = number(info.topped_up_balance) ?? 0;
    const balance = money(currency, value);
    return okResult(provider, {
      display: { zh: balance, en: balance },
      detail: {
        zh: `余额 ${balance}（充值 ${money(currency, toppedUp)} · 赠送 ${money(currency, granted)}）`,
        en: `Balance ${balance} (topped up ${money(currency, toppedUp)} · granted ${money(currency, granted)})`,
      },
      balance: { currency, total: value, granted, toppedUp },
    }, fetchedAt);
  },
};

export default provider;
