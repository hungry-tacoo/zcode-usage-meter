import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

test("the marketplace lists all three plugins with versions matching their manifests", () => {
  const market = read("marketplace.json");
  assert.deepEqual(market.plugins.map((plugin) => plugin.name), ["zcode-usage-meter", "zcode-usage-tokens", "zcode-usage-subagents"]);
  for (const plugin of market.plugins) {
    const manifest = read(`${plugin.source}/.zcode-plugin/plugin.json`);
    assert.equal(plugin.version, manifest.version, plugin.name);
    assert.equal(manifest.name, plugin.name);
    // 清单里没有 displayName，市场列表显示的是市场条目上的这个名字；中英文都得有
    assert.match(plugin.displayName ?? "", /[A-Za-z]/, plugin.name);
    assert.match(plugin.displayName_i18n?.["zh-CN"] ?? "", /\p{Script=Han}/u, plugin.name);
  }
  // 仓库根 package.json 跟随主插件版本，发布时别漏
  assert.equal(read("package.json").version, read("plugins/zcode-usage-meter/.zcode-plugin/plugin.json").version);
});

const PLUGINS = ["zcode-usage-meter", "zcode-usage-tokens", "zcode-usage-subagents"];
const manifestOf = (name) => read(`plugins/${name}/.zcode-plugin/plugin.json`);

test("the three plugins each contribute exactly one composer chip, session first", () => {
  const chips = PLUGINS.map((name) => {
    const items = manifestOf(name).slots["composer.status"];
    assert.equal(items.length, 1, name);
    return items[0];
  });
  const [session, tokens, subagents] = chips;
  assert.deepEqual(chips.map((chip) => chip.icon), ["clock", "database", "bot"]);
  assert.ok(session.order < tokens.order && tokens.order < subagents.order);
  // 每个胶囊点的命令由同一个插件自己贡献
  for (const [index, name] of PLUGINS.entries()) {
    assert.ok(manifestOf(name).extension.contributes.commands.some((command) => command.id === chips[index].target.command), name);
  }
  // 宿主只认这 24 个图标名；图标表以 ZCode 4.2.1 的渲染代码为准
  const allowed = ["activity", "bell", "bot", "chart-bar", "chart-pie", "pie-chart", "clock", "cpu", "database", "eye", "file-text", "gauge", "git-branch",
    "git-merge", "git-pull-request", "globe", "info", "layers", "list", "log-in", "log-out", "message-square", "puzzle", "sparkles", "terminal", "timer", "zap"];
  for (const chip of chips) assert.ok(allowed.includes(chip.icon), chip.icon);
});

test("the subagent companion exposes one command and one view, and no settings", () => {
  const subagents = manifestOf("zcode-usage-subagents");
  assert.equal(subagents.userConfig, undefined);
  assert.deepEqual(subagents.extension.contributes.commands.map((command) => command.id), ["open-subagent-panel"]);
  assert.deepEqual(subagents.extension.contributes.views.map((view) => view.id), ["subagent-panel"]);
});

test("the token companion exposes exactly one setting: the boolean subagent switch", () => {
  const tokens = read("plugins/zcode-usage-tokens/.zcode-plugin/plugin.json");
  assert.deepEqual(Object.keys(tokens.userConfig ?? {}), ["includeSubagents"]);
  const setting = tokens.userConfig.includeSubagents;
  assert.equal(setting.type, "boolean");
  assert.equal(setting.default, false);
  assert.equal(setting.required, false);
  assert.equal(typeof setting.title, "string");
  assert.equal(typeof setting.description, "string");
  assert.deepEqual(tokens.extension.contributes.commands.map((command) => command.id), ["open-token-dashboard"]);
  assert.deepEqual(tokens.extension.contributes.views.map((view) => view.id), ["token-dashboard"]);
});
