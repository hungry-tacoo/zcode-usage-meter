import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  loadProviderRules, candidateProviderConfigPaths, findProviderConfig, classifyProvider,
} from "../plugins/zcode-usage-meter/scripts/credentials.mjs";

const PLAIN_KEY = "sk-plain-1234567890abcdef";
const ENCRYPTED_KEY = "enc:v2:AAAA-BBBB";

// 与真实 provider 模块同构的最小桩：classifyProvider 只负责编排，匹配规则在 providers.test.mjs 里对真实模块断言。
const host = (url) => { try { return new URL(url).host; } catch { return ""; } };
const stubs = [
  { id: "deepseek", matches: (hint) => hint.templateId === "deepseek" || host(hint.baseUrl) === "api.deepseek.com" },
  { id: "glm-plan", matches: (hint) => /^account:(bigmodel|zai)-/.test(hint.providerId) || ["open.bigmodel.cn", "api.z.ai"].includes(host(hint.baseUrl)) },
  { id: "opencode-go", matches: (hint) => [hint.templateId, hint.providerId].includes("opencode-go-messages") || host(hint.baseUrl) === "opencode.ai" },
];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "usage-hub-credentials-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 目录即数据根目录（如 D:\zcode-data）：provider 配置在其下的 .zcode/v2/。
function writeConfig(dataRoot, rules) {
  const file = join(dataRoot, ".zcode", "v2", "provider_config.json");
  mkdirSync(join(dataRoot, ".zcode", "v2"), { recursive: true });
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, config: { providerConfigRules: { providerRules: rules } } }));
  return file;
}

const sampleRules = () => [
  { providerId: "deepseek", templateId: "deepseek", providerName: "DeepSeek", config: { access: { type: "api-key", apiKey: PLAIN_KEY } } },
  { providerId: "account:bigmodel-individual-coding-plan", config: {} },
  { providerId: "new-provider-6", providerName: "relay", config: { access: { type: "api-key", apiKey: PLAIN_KEY }, api: { baseUrl: "https://gateway.example.com/a2api" } } },
  { providerId: "new-provider-x", providerName: "locked", config: { access: { type: "api-key", apiKey: ENCRYPTED_KEY }, api: { baseUrl: "https://api.z.ai/api" } } },
];

test("loadProviderRules reads provider rules and drops encrypted keys", (t) => {
  const rules = loadProviderRules(writeConfig(tempDir(t), sampleRules()));
  assert.equal(rules.size, 4);
  assert.deepEqual(rules.get("deepseek"), { providerId: "deepseek", templateId: "deepseek", providerName: "DeepSeek", apiKey: PLAIN_KEY, keyState: "plain", baseUrl: null });
  assert.deepEqual(rules.get("new-provider-6"), { providerId: "new-provider-6", templateId: null, providerName: "relay", apiKey: PLAIN_KEY, keyState: "plain", baseUrl: "https://gateway.example.com/a2api" });
  // 加密的 Key 不交给额度服务，但规则上记下「是加密的」；没配 Key 的记成 none：诊断面板据此说明为什么没有卡片
  assert.deepEqual([rules.get("new-provider-x").apiKey, rules.get("new-provider-x").keyState], [null, "encrypted"]);
  assert.deepEqual([rules.get("account:bigmodel-individual-coding-plan").apiKey, rules.get("account:bigmodel-individual-coding-plan").keyState], [null, "none"]);
});

test("loadProviderRules returns an empty map for a missing or broken file", (t) => {
  const dir = tempDir(t);
  assert.equal(loadProviderRules(join(dir, "missing.json")).size, 0);
  const broken = join(dir, "broken.json");
  writeFileSync(broken, "{ not json");
  assert.equal(loadProviderRules(broken).size, 0);
});

test("candidate provider config paths list the explicit data root before the home directory", (t) => {
  const home = tempDir(t);
  const dataRoot = tempDir(t);
  const file = writeConfig(dataRoot, []);
  const candidates = candidateProviderConfigPaths({ dataRoot, home });
  assert.deepEqual(candidates, [file, join(home, ".zcode", "v2", "provider_config.json")]);
  assert.equal(findProviderConfig(candidates), file);
  assert.equal(findProviderConfig([join(home, "nope.json")]), null);
});

test("candidate paths fall back to the data base dir recorded in setting.json", (t) => {
  const home = tempDir(t);
  const dataRoot = tempDir(t);
  mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
  writeFileSync(join(home, ".zcode", "v2", "setting.json"), JSON.stringify({ dataBaseDir: dataRoot }));
  const candidates = candidateProviderConfigPaths({ home });
  assert.deepEqual(candidates, [join(dataRoot, ".zcode", "v2", "provider_config.json"), join(home, ".zcode", "v2", "provider_config.json")]);
});

test("classifyProvider maps providers to quota sources by template, base URL or account prefix", (t) => {
  const rules = loadProviderRules(writeConfig(tempDir(t), sampleRules()));
  assert.equal(classifyProvider("deepseek", rules, stubs).provider.id, "deepseek");
  assert.equal(classifyProvider("deepseek", rules, stubs).rule.apiKey, PLAIN_KEY);
  assert.equal(classifyProvider("account:bigmodel-individual-coding-plan", rules, stubs).provider.id, "glm-plan");
  assert.equal(classifyProvider("new-provider-x", rules, stubs).provider.id, "glm-plan");
  assert.equal(classifyProvider("opencode-go-messages", rules, stubs).provider.id, "opencode-go");
  // 第三方中转：归不到任何额度源
  assert.equal(classifyProvider("new-provider-6", rules, stubs), null);
});

test("classifyProvider still matches account providers without any provider rules", () => {
  assert.equal(classifyProvider("account:bigmodel-start-plan", new Map(), stubs).provider.id, "glm-plan");
  assert.equal(classifyProvider("account:bigmodel-start-plan", new Map(), stubs).rule, null);
  assert.equal(classifyProvider("deepseek", new Map(), stubs), null);
});
