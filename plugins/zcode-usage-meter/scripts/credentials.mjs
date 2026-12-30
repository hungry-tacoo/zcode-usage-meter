// 读取 ZCode 的 provider 规则并归类到额度源。密钥只在内存里用，对外一律不输出；enc: 开头的加密凭据不可用。
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PROVIDER_CONFIG = path.join(".zcode", "v2", "provider_config.json");

// 设置过数据目录时，provider 配置跟着 dataBaseDir 搬过去（见 ~/.zcode/v2/setting.json）。
function dataBaseDir(home) {
  try {
    const setting = JSON.parse(readFileSync(path.join(home, ".zcode", "v2", "setting.json"), "utf8"));
    return typeof setting?.dataBaseDir === "string" && setting.dataBaseDir.trim() ? setting.dataBaseDir.trim() : null;
  } catch {
    return null;
  }
}

// 数据根目录（dataRoot / dataBaseDir，即用户设置的数据根目录）下的配置在 <根>\.zcode\v2\；未设置时在 <home>\.zcode\v2\。
export function candidateProviderConfigPaths({ dataRoot, home = os.homedir() } = {}) {
  const files = [dataRoot, dataBaseDir(home)].filter(Boolean).map((root) => path.join(root, PROVIDER_CONFIG));
  files.push(path.join(home, ".zcode", "v2", "provider_config.json"));
  return [...new Set(files)];
}

export function findProviderConfig(candidates) {
  return candidates.find((file) => existsSync(file)) ?? null;
}

// 规则里的 Key 只在是明文时才拿去用（enc: 开头的加密凭据不可用）；规则对象上另有 keyState 记录它是明文、加密还是没配。

export function loadProviderRules(providerConfigPath) {
  const rules = new Map();
  if (!providerConfigPath || !existsSync(providerConfigPath)) return rules;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(providerConfigPath, "utf8"));
  } catch {
    return rules;
  }
  for (const entry of parsed?.config?.providerConfigRules?.providerRules ?? []) {
    if (typeof entry?.providerId !== "string") continue;
    // Key 的三种状态：明文（可用）、加密（enc: 开头，插件读不了）、没配。诊断面板据此说明某个 provider 为什么没有卡片。
    const raw = entry.config?.access?.apiKey;
    const keyState = typeof raw === "string" && raw ? (raw.startsWith("enc:") ? "encrypted" : "plain") : "none";
    rules.set(entry.providerId, {
      providerId: entry.providerId,
      templateId: typeof entry.templateId === "string" ? entry.templateId : null,
      providerName: typeof entry.providerName === "string" ? entry.providerName : null,
      apiKey: keyState === "plain" ? raw : null,
      keyState,
      baseUrl: typeof entry.config?.api?.baseUrl === "string" ? entry.config.api.baseUrl : null,
    });
  }
  return rules;
}

// 归类依据：provider 规则里的 templateId / baseUrl，以及 providerId 本身（account: 前缀、模板同名）。
export function classifyProvider(providerId, rules, providers) {
  if (!providerId) return null;
  const rule = rules?.get(providerId) ?? null;
  const hint = { providerId, templateId: rule?.templateId ?? null, baseUrl: rule?.baseUrl ?? null };
  const provider = providers.find((candidate) => candidate.matches(hint));
  return provider ? { provider, rule } : null;
}
