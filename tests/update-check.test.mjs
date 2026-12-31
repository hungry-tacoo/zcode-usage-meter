import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHECK_INTERVAL_MS, PUBLISHED_AS, compareVersions, createUpdateChecker, getWithCertificates, isPublishedInstall, isTlsError, marketplaceNameOf, publishedVersionOf, systemCertificates } from "../plugins/zcode-usage-meter/scripts/update-check.mjs";

const githubMarket = (home, repo = PUBLISHED_AS) => {
  mkdirSync(join(home, ".zcode", "cli", "plugins"), { recursive: true });
  writeFileSync(join(home, ".zcode", "cli", "plugins", "known_marketplaces.json"), JSON.stringify({ version: 1, marketplaces: [
    { id: "zcode-plugins-official", name: "zcode-plugins-official", source: { source: "url", url: "https://cdn.example.com/marketplace.json" } },
    { id: "zcode-usage-meter-market", name: "zcode-usage-meter-market", source: { source: "github", repo } },
  ] }));
};
const installedAt = (home, market = "zcode-usage-meter-market", version = "1.1.0") => join(home, ".zcode", "cli", "plugins", "cache", market, "zcode-usage-meter", version);
const json = (payload, status = 200) => () => new Response(JSON.stringify(payload), { status });
const manifestWith = (version) => ({ name: "zcode-usage-meter-market", plugins: [{ name: "zcode-usage-meter", version }, { name: "zcode-usage-tokens", version: "99.0.0" }] });

test("versions are compared as numbers, segment by segment", () => {
  const sign = (a, b) => Math.sign(compareVersions(a, b));
  assert.equal(sign("1.10.0", "1.9.0"), 1);
  assert.equal(sign("1.2.1", "1.2.0"), 1);
  assert.equal(sign("1.2.0", "1.10.0"), -1);
  assert.equal(sign("1.2.0", "1.2.0"), 0);
  assert.equal(sign("2.0", "1.9.9"), 1);
  assert.equal(sign("v1.3.0", "1.2.9"), 1);
  assert.equal(sign("1.2.0.5", "1.2.0"), 0);
  // 预发布版排在同号正式版之前；预发布段里的数字按数值比
  assert.equal(sign("1.2.0-beta.1", "1.2.0"), -1);
  assert.equal(sign("1.2.0", "1.2.0-rc.1"), 1);
  assert.equal(sign("1.2.0-beta.2", "1.2.0-beta.10"), -1);
  // 认不出的版本号：说不出新旧，当相同（不提醒）
  for (const bad of ["garbage", "", null, undefined, "latest", "1.2.x"]) {
    assert.equal(sign(bad, "1.0.0"), 0, String(bad));
    assert.equal(sign("1.0.0", bad), 0, String(bad));
  }
});

test("the marketplace name is read from the installed plugin's path, and only from an installed path", (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(marketplaceNameOf(installedAt(home)), "zcode-usage-meter-market");
  assert.equal(marketplaceNameOf(installedAt(home, "some-other-market").replaceAll("\\", "/")), "some-other-market");
  // 直接在仓库目录里运行、路径太短、别的插件、没有版本号：都不是「从市场安装的」
  assert.equal(marketplaceNameOf(join(home, "repo", "plugins", "zcode-usage-meter")), null);
  assert.equal(marketplaceNameOf(installedAt(home, "m", "dev")), null);
  assert.equal(marketplaceNameOf(join(home, ".zcode", "cli", "plugins", "cache", "m", "zcode-usage-tokens", "1.0.0")), null);
  assert.equal(marketplaceNameOf(""), null);
  assert.equal(marketplaceNameOf(undefined), null);
});

test("only an install from this project's own GitHub marketplace counts as published", (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  githubMarket(home);
  assert.equal(isPublishedInstall(installedAt(home), { home }), true);
  // 注册表里是别人的 fork、或者本地目录市场：不提醒
  const fork = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(fork, { recursive: true, force: true }));
  githubMarket(fork, "someone-else/zcode-usage-meter");
  assert.equal(isPublishedInstall(installedAt(fork), { home: fork }), false);
  assert.equal(isPublishedInstall(installedAt(home, "not-registered"), { home }), false);
  // 没有注册表、注册表坏了：不提醒，不抛错
  const empty = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.equal(isPublishedInstall(installedAt(empty), { home: empty }), false);
  mkdirSync(join(empty, ".zcode", "cli", "plugins"), { recursive: true });
  writeFileSync(join(empty, ".zcode", "cli", "plugins", "known_marketplaces.json"), "{not json");
  assert.equal(isPublishedInstall(installedAt(empty), { home: empty }), false);
});

test("the published version is the main plugin's entry in the marketplace manifest", () => {
  assert.equal(publishedVersionOf(manifestWith("1.2.0")), "1.2.0");
  assert.equal(publishedVersionOf(manifestWith(" 1.2.0 ")), "1.2.0");
  assert.equal(publishedVersionOf({ plugins: [] }), null);
  assert.equal(publishedVersionOf({}), null);
  assert.equal(publishedVersionOf(null), null);
  assert.equal(publishedVersionOf({ plugins: [{ name: "zcode-usage-meter", version: 42 }] }), null);
  assert.equal(publishedVersionOf({ plugins: [{ name: "zcode-usage-meter" }] }), null);
  assert.equal(publishedVersionOf({ plugins: "nope" }), null);
});

function harness({ current = "1.1.0", rootPath, reply, home } = {}) {
  const calls = [];
  let clock = 1_700_000_000_000;
  const fetch = async (url, init) => { calls.push({ url, init }); return reply(url, init); };
  const options = { rootPath, currentVersion: current, fetch, now: () => clock, home };
  return { calls, options, advance: (ms) => { clock += ms; }, setReply: (next) => { options.fetch = async (url, init) => { calls.push({ url, init }); return next(url, init); }; } };
}

test("a newer published version is reported; the same or an older one is not", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  githubMarket(home);
  const rootPath = installedAt(home);
  const newer = harness({ rootPath, home, reply: json(manifestWith("1.2.0")) });
  assert.deepEqual(await createUpdateChecker(newer.options).check(), { version: "1.2.0" });
  assert.deepEqual(await createUpdateChecker({ ...harness({ rootPath, home, reply: json(manifestWith("1.1.0")) }).options, currentVersion: "1.1.0" }).check(), null);
  assert.deepEqual(await createUpdateChecker({ ...harness({ rootPath, home, reply: json(manifestWith("1.0.0")) }).options, currentVersion: "1.1.0" }).check(), null);
  // 自己的版本比发布的还新（本地开发版）：不提醒
  assert.deepEqual(await createUpdateChecker({ ...newer.options, currentVersion: "1.3.0" }).check(), null);
});

test("the request is one plain GET for the manifest and carries nothing", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  githubMarket(home);
  const h = harness({ rootPath: installedAt(home), home, reply: json(manifestWith("1.2.0")) });
  await createUpdateChecker(h.options).check();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, `https://raw.githubusercontent.com/${PUBLISHED_AS}/main/marketplace.json`);
  // 不带 Authorization、不带任何自定义头、不跟随重定向（免得被指到别处）
  assert.equal(h.calls[0].init.headers, undefined);
  assert.equal(h.calls[0].init.method, undefined);
  assert.equal(h.calls[0].init.redirect, "error");
  assert.ok(h.calls[0].init.signal instanceof AbortSignal);
});

test("offline, timeouts and a broken manifest are skipped quietly", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  githubMarket(home);
  const outcomes = [
    () => { throw new TypeError("fetch failed"); },
    () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); },
    () => new Response("nope", { status: 503 }),
    () => new Response("<html>not json</html>", { status: 200 }),
    () => new Response("{broken", { status: 200 }),
    json({ plugins: [] }),
    json({ plugins: [{ name: "zcode-usage-meter", version: "not-a-version" }] }),
    json(null),
  ];
  for (const reply of outcomes) {
    const h = harness({ rootPath: installedAt(home), home, reply });
    assert.deepEqual(await createUpdateChecker(h.options).check(), null, "must not throw or report");
  }
});

// ZCode 的扩展宿主进程里（2026-12-31 实测）：运行时只信 Node 自带的根证书，本机代理重签了 GitHub 的证书，
// fetch 报 UNABLE_TO_VERIFY_LEAF_SIGNATURE，NODE_USE_SYSTEM_CA=1 在那里也不生效。
const tlsFailure = () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("unable to verify the first certificate"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }) }); };
const refused = () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) }); };

test("when the runtime's own roots reject the certificate, the request is retried once with the operating system's trusted roots", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  githubMarket(home);
  const rootPath = installedAt(home);
  const ca = ["-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"];
  const retry = [];
  const getWithCa = async (url, options) => { retry.push({ url, ca: options.ca, timeoutMs: options.timeoutMs }); return new Response(JSON.stringify(manifestWith("1.2.0")), { status: 200 }); };
  const h = harness({ rootPath, home, reply: tlsFailure });
  const checker = createUpdateChecker({ ...h.options, getWithCa, systemCa: () => ca });
  assert.deepEqual([await checker.check(), checker.lastError], [{ version: "1.2.0" }, null]);
  // 查成了：记下查到的清单版本号和这次请求的时间（限频期间再调 check() 不请求，这两个值不变）
  assert.deepEqual([checker.published, checker.checkedAt !== null], ["1.2.0", true]);
  const checkedAt = checker.checkedAt;
  assert.deepEqual([await checker.check(), checker.checkedAt === checkedAt], [{ version: "1.2.0" }, true]);
  // 同一个地址、同一个清单，只是把系统信任的根证书挂到这一次请求上
  assert.deepEqual([h.calls.length, retry.length, retry[0].url === h.calls[0].url, retry[0].ca === ca, retry[0].timeoutMs > 0], [1, 1, true, true, true]);
  // 运行时读不到系统根证书（太老的 Node）：安静跳过，原因照旧记下
  const none = createUpdateChecker({ ...harness({ rootPath, home, reply: tlsFailure }).options, getWithCa, systemCa: () => null });
  assert.deepEqual([await none.check(), none.lastError, none.published, none.checkedAt !== null], [null, "network (UNABLE_TO_VERIFY_LEAF_SIGNATURE)", null, true]);
  // 第二条路也没成：记第二条路的原因
  const stillDown = createUpdateChecker({ ...harness({ rootPath, home, reply: tlsFailure }).options, getWithCa: async () => { throw refused(); }, systemCa: () => ca });
  assert.deepEqual([await stillDown.check(), stillDown.lastError], [null, "network (ECONNREFUSED)"]);
  assert.equal(retry.length, 1);
  // 不是证书问题的失败（断网、超时）不走第二条路
  const offline = createUpdateChecker({ ...harness({ rootPath, home, reply: refused }).options, getWithCa, systemCa: () => ca });
  assert.deepEqual([await offline.check(), offline.lastError], [null, "network (ECONNREFUSED)"]);
  const timedOut = createUpdateChecker({ ...harness({ rootPath, home, reply: () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); } }).options, getWithCa, systemCa: () => ca });
  assert.deepEqual([await timedOut.check(), timedOut.lastError], [null, "timeout"]);
  assert.equal(retry.length, 1);
});

test("getWithCertificates wraps the reply in a Response, refuses nothing and turns an idle socket into a TimeoutError", async () => {
  const { EventEmitter } = await import("node:events");
  const ca = ["cert"];
  const serving = (status, body) => (url, options, onResponse) => {
    const req = new EventEmitter();
    req.end = () => process.nextTick(() => {
      const res = new EventEmitter();
      res.statusCode = status;
      onResponse(res);
      res.emit("data", Buffer.from(body.slice(0, 5)));
      res.emit("data", Buffer.from(body.slice(5)));
      res.emit("end");
    });
    return req;
  };
  const seen = [];
  const response = await getWithCertificates("https://example.test/manifest.json", { ca, timeoutMs: 1234, request: (url, options, onResponse) => { seen.push([url, options]); return serving(200, "{\"plugins\":[]}")(url, options, onResponse); } });
  assert.deepEqual([response.status, await response.json()], [200, { plugins: [] }]);
  assert.deepEqual(seen, [["https://example.test/manifest.json", { ca, timeout: 1234 }]]);
  assert.equal((await getWithCertificates("https://example.test/manifest.json", { ca, request: serving(503, "nope") })).ok, false);
  const hanging = () => {
    const req = new EventEmitter();
    req.end = () => process.nextTick(() => req.emit("timeout"));
    req.destroy = (error) => process.nextTick(() => req.emit("error", error));
    return req;
  };
  await assert.rejects(getWithCertificates("https://example.test/manifest.json", { ca, request: hanging }), (error) => error?.name === "TimeoutError");
});

test("the real system certificate store is readable in this runtime, or admitted unreadable", () => {
  const ca = systemCertificates();
  assert.ok(ca === null || (Array.isArray(ca) && ca.length > 0 && ca.every((item) => /BEGIN CERTIFICATE/.test(item))));
  assert.equal(isTlsError({ cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" } }), true);
  assert.equal(isTlsError(Object.assign(new Error("x"), { code: "SELF_SIGNED_CERT_IN_CHAIN" })), true);
  assert.equal(isTlsError({ cause: { code: "ECONNREFUSED" } }), false);
  assert.equal(isTlsError(new Error("plain")), false);
});

test("checks are rate limited and the last answer is reused in between", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  githubMarket(home);
  let published = "1.2.0";
  const h = harness({ rootPath: installedAt(home), home, reply: () => json(manifestWith(published))() });
  const checker = createUpdateChecker(h.options);
  assert.deepEqual(await checker.check(), { version: "1.2.0" });
  assert.deepEqual(await checker.check(), { version: "1.2.0" });
  assert.equal(h.calls.length, 1);
  // 差一毫秒到点：仍不查；到点后重查
  h.advance(CHECK_INTERVAL_MS - 1);
  await checker.check();
  assert.equal(h.calls.length, 1);
  h.advance(1);
  published = "1.3.0";
  assert.deepEqual(await checker.check(), { version: "1.3.0" });
  assert.equal(h.calls.length, 2);
  // 上次查不到新版本：限频期间一直是 null，也不重复查
  published = "1.1.0";
  h.advance(CHECK_INTERVAL_MS);
  assert.deepEqual(await checker.check(), null);
  await checker.check();
  assert.equal(h.calls.length, 3);
  // force 跳过限频（面板里手动点「检查更新」用）
  await checker.check({ force: true });
  assert.equal(h.calls.length, 4);
});

test("a failed check does not report an old answer and does not hammer the network", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  githubMarket(home);
  let online = true;
  const h = harness({ rootPath: installedAt(home), home, reply: () => { if (!online) throw new TypeError("offline"); return json(manifestWith("1.2.0"))(); } });
  const checker = createUpdateChecker(h.options);
  assert.deepEqual(await checker.check(), { version: "1.2.0" });
  // 到点后重查时断网：不沿用上次的「有新版本」，也不在每次刷新额度时都去试
  h.advance(CHECK_INTERVAL_MS);
  online = false;
  assert.deepEqual(await checker.check(), null);
  await checker.check();
  await checker.check();
  assert.equal(h.calls.length, 2);
});

test("a local checkout or someone else's fork never triggers a request", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  githubMarket(home);
  const fork = mkdtempSync(join(tmpdir(), "usage-upd-"));
  t.after(() => rmSync(fork, { recursive: true, force: true }));
  githubMarket(fork, "someone-else/zcode-usage-meter");
  // 仓库目录里直接运行、别人 fork 后自己装、没有路径：都不查
  for (const [rootPath, at] of [[join(home, "repo", "plugins", "zcode-usage-meter"), home], [installedAt(fork), fork], [undefined, home]]) {
    const h = harness({ rootPath, home: at, reply: json(manifestWith("1.2.0")) });
    assert.deepEqual(await createUpdateChecker(h.options).check(), null);
    assert.deepEqual(await createUpdateChecker(h.options).check({ force: true }), null);
    assert.equal(h.calls.length, 0, String(rootPath));
  }
});
