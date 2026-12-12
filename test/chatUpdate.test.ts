import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { removeTemp } from "./fakeCli.ts";
import { after, before, beforeEach, describe, it } from "node:test";

type UpdateModule = typeof import("../src/lib/chat/updateCheck.ts");
type SettingsModule = typeof import("../src/lib/chat/settings.ts");

describe("새 버전 알림", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-update-"));
  const saved = { ...process.env };
  let server: http.Server;
  let hits = 0;
  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  let update: UpdateModule;
  let settings: SettingsModule;
  let caseNo = 0;
  const DAY = 24 * 3_600_000;

  before(async () => {
    server = http.createServer((req, res) => {
      hits += 1;
      assert.equal(req.headers["user-agent"], "multi-model-chat", "보내는 것은 앱 이름뿐이다");
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.MMC_UPDATE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/latest`;
    update = await import("../src/lib/chat/updateCheck.ts");
    settings = await import("../src/lib/chat/settings.ts");
  });
  beforeEach(() => {
    caseNo += 1;
    process.env.MMC_HOME = path.join(root, `home-${caseNo}`);
    delete process.env.MMC_UPDATE_CHECK;
    settings.resetSettingsCache();
    hits = 0;
  });
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    removeTemp(root);
  });

  const release = (tag: string, extra: Record<string, unknown> = {}) => ({ status: 200, body: { tag_name: tag, html_url: `https://github.com/wonjho-crypton/multi-model-chat/releases/tag/${tag}`, ...extra } });

  it("버전 비교: 숫자 세 개를 앞에서부터 비교한다", () => {
    assert.equal(update.isNewer("v0.2.0", "0.1.0"), true);
    assert.equal(update.isNewer("0.10.0", "0.9.9"), true);
    assert.equal(update.isNewer("1.0.0", "1.0.0"), false);
    assert.equal(update.isNewer("0.1.9", "0.2.0"), false);
    assert.equal(update.isNewer("최신", "0.1.0"), false, "읽지 못하는 값은 새 버전으로 보지 않는다");
  });

  it("높은 릴리스가 있으면 알리고, 하루 동안은 다시 묻지 않는다. 하루가 지나면 다시 묻는다", async () => {
    const current = update.currentVersion();
    const [a, b, c] = update.parseVersion(current)!;
    const higher = `v${a}.${b}.${c + 1}`;
    reply = release(higher);
    const now = Date.now();
    const first = await update.getUpdateInfo(now);
    assert.deepEqual(first, { enabled: true, current, latest: higher.slice(1), url: `https://github.com/wonjho-crypton/multi-model-chat/releases/tag/${higher}` });
    await update.getUpdateInfo(now + 60_000);
    await update.getUpdateInfo(now + DAY - 1);
    assert.equal(hits, 1, "하루에 한 번만 묻는다");
    reply = release(`v${current}`);
    const later = await update.getUpdateInfo(now + DAY + 1);
    assert.equal(hits, 2);
    assert.deepEqual(later, { enabled: true, current }, "같은 버전이면 알리지 않는다");
  });

  it("실패하면 전에 알던 값을 두고, 그 시각을 적어 하루 동안 다시 조르지 않는다", async () => {
    const current = update.currentVersion();
    const [a, b, c] = update.parseVersion(current)!;
    reply = release(`v${a}.${b + 1}.${c}`);
    const now = Date.now();
    await update.getUpdateInfo(now);
    reply = { status: 500, body: { message: "down" } };
    const failed = await update.getUpdateInfo(now + DAY + 1);
    assert.equal(failed.latest, `${a}.${b + 1}.${c}`);
    await update.getUpdateInfo(now + DAY + 2);
    assert.equal(hits, 2);
  });

  it("미리보기 릴리스는 알리지 않고, 낯선 주소는 릴리스 목록으로 바꾼다", async () => {
    const current = update.currentVersion();
    const [a] = update.parseVersion(current)!;
    reply = release(`v${a + 1}.0.0`, { prerelease: true });
    assert.equal((await update.getUpdateInfo(Date.now())).latest, undefined);
    process.env.MMC_HOME = path.join(root, `home-${caseNo}-b`);
    reply = release(`v${a + 1}.0.0`, { html_url: "https://example.invalid/x" });
    assert.equal((await update.getUpdateInfo(Date.now())).url, update.RELEASES_PAGE);
  });

  it("설정에서 끄면 묻지 않는다. 다시 켜면 묻는다", async () => {
    reply = release("v99.0.0");
    settings.writeSettings(settings.applySettingsPatch(settings.readSettings(), { updateCheck: false }));
    assert.equal(settings.readSettings().updateCheck, false);
    assert.equal(JSON.parse(fs.readFileSync(settings.settingsPath(), "utf8")).updateCheck, false);
    assert.deepEqual(await update.getUpdateInfo(Date.now()), { enabled: false, current: update.currentVersion() });
    assert.equal(hits, 0);
    settings.writeSettings(settings.applySettingsPatch(settings.readSettings(), { updateCheck: true }));
    assert.equal("updateCheck" in JSON.parse(fs.readFileSync(settings.settingsPath(), "utf8")), false, "켬(기본)은 적지 않는다");
    assert.equal((await update.getUpdateInfo(Date.now())).latest, "99.0.0");
    assert.equal(hits, 1);
    assert.throws(() => settings.applySettingsPatch(settings.readSettings(), { updateCheck: "no" }), /새 버전 확인|update check/);
  });

  it("MMC_UPDATE_CHECK=0 이면 묻지 않는다", async () => {
    process.env.MMC_UPDATE_CHECK = "0";
    assert.equal((await update.getUpdateInfo(Date.now())).enabled, false);
    assert.equal(hits, 0);
  });
});
