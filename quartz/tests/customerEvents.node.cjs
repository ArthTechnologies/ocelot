const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

// The module uses a relative logs/customers path, so run in a temp CWD.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cust-events-"));
const src = path.resolve(__dirname, "../scripts/customerEvents.js");
process.chdir(tmp);
const ev = require(src);
const ID = "acc_abc123";
const file = path.join(tmp, "logs/customers", ID + ".json");

test("record writes a JSON array to logs/customers/<accountId>.json", () => {
  assert.strictEqual(ev.record(ID, "server.create", { serverId: "5" }), true);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(Array.isArray(data));
  assert.strictEqual(data[0].event, "server.create");
  assert.strictEqual(data[0].serverId, "5");
});

test("array never grows past 1000; oldest entries drop", () => {
  for (let i = 0; i < 1005; i++) ev.record(ID, "server.create", { n: i });
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(data.length, 1000);
  assert.strictEqual(data[data.length - 1].n, 1004);
  assert.strictEqual(data[0].n, 5);
});

test("non-essential events share a rolling per-customer 50 event limit", () => {
  const originalNow = Date.now;
  let now = 2_000_000_000_000;
  Date.now = () => now;
  try {
    for (let i = 0; i < 50; i++) assert.strictEqual(ev.record("acc_rate", i % 2 ? "server.start" : "billing.cancel"), true);
    assert.strictEqual(ev.record("acc_rate", "server.stop"), false);
    assert.strictEqual(ev.record("acc_other", "server.stop"), true);
    assert.strictEqual(ev.record("acc_rate", "server.create"), true);
    assert.strictEqual(ev.record("acc_rate", "server.delete"), true);
    now += ev.WINDOW_MS - 1;
    assert.strictEqual(ev.record("acc_rate", "server.stop"), false);
    now++;
    assert.strictEqual(ev.record("acc_rate", "server.stop"), true);
  } finally { Date.now = originalNow; }
});

test("essential events cannot bypass the quota by evicting history", () => {
  for (let i = 0; i < 50; i++) assert.strictEqual(ev.record("acc_eviction", "server.start"), true);
  for (let i = 0; i < 1001; i++) assert.strictEqual(ev.record("acc_eviction", "server.create"), true);
  assert.strictEqual(ev.record("acc_eviction", "server.start"), false);
  assert.strictEqual(ev.readEvents("acc_eviction").length, 1000);
});

test("existing recent history seeds the limit and details cannot override event identity", () => {
  fs.writeFileSync(path.join(tmp, "logs/customers/acc_old.json"), JSON.stringify(Array.from({length: 50}, () => ({ts: Date.now(), event: "server.start"}))));
  assert.strictEqual(ev.record("acc_old", "server.stop"), false);
  assert.strictEqual(ev.record("acc_old", "server.create", {event: "server.stop", ts: 1}), true);
  const last = ev.readEvents("acc_old").at(-1);
  assert.strictEqual(last.event, "server.create");
  assert.notStrictEqual(last.ts, 1);
});

test("a locked or corrupt quota fails closed without blocking essential events", () => {
  const quotaDir = path.join(tmp, "logs/customer-event-limits");
  fs.mkdirSync(quotaDir, { recursive: true });
  fs.mkdirSync(path.join(quotaDir, "acc_locked.json.lock"));
  assert.strictEqual(ev.record("acc_locked", "server.stop"), false);
  assert.strictEqual(ev.record("acc_locked", "server.delete"), true);
  fs.writeFileSync(path.join(quotaDir, "acc_corrupt.json"), "bad json");
  assert.strictEqual(ev.record("acc_corrupt", "server.stop"), false);
  assert.strictEqual(ev.record("acc_corrupt", "server.create"), true);
  assert.strictEqual(fs.existsSync(path.join(quotaDir, "acc_corrupt.json.lock")), false);
});

test("unsafe account ids are rejected and secret keys are dropped", () => {
  assert.strictEqual(ev.record("../evil", "x", {}), false);
  assert.strictEqual(ev.fileFor("a/b"), null);
  ev.record("acc_s", "billing.cancel", { password: "p", token: "t", subscriptionId: "sub_1", obj: { a: 1 } });
  const [e] = ev.readEvents("acc_s");
  assert.strictEqual(e.password, undefined);
  assert.strictEqual(e.token, undefined);
  assert.strictEqual(e.obj, undefined);
  assert.strictEqual(e.subscriptionId, "sub_1");
});

test("corrupt file does not throw and is replaced by a fresh array", () => {
  fs.writeFileSync(path.join(tmp, "logs/customers/acc_bad.json"), "{not json");
  assert.doesNotThrow(() => ev.record("acc_bad", "server.stop", {}));
  assert.strictEqual(ev.readEvents("acc_bad").length, 1);
});

test("track logs status and ok on finish, including failures", () => {
  const mk = (code) => {
    const res = new EventEmitter();
    res.statusCode = code;
    return res;
  };
  const req = { headers: { username: "email:a@b.com" } };
  const ok = mk(200), bad = mk(500);
  ev.track(req, ok, { accountId: "acc_t" }, "server.create", { serverId: "1" });
  ev.track(req, bad, { accountId: "acc_t" }, "server.create", { serverId: "2" });
  assert.strictEqual(ev.readEvents("acc_t").length, 0); // nothing until finish
  ok.emit("finish");
  bad.emit("finish");
  const [a, b] = ev.readEvents("acc_t");
  assert.strictEqual(a.ok, true);
  assert.strictEqual(b.ok, false);
  assert.strictEqual(b.status, 500);
  assert.strictEqual(a.account, "email:a@b.com");
  // no accountId: silently ignored
  assert.doesNotThrow(() => ev.track(req, mk(200), {}, "x", {}));
});

test("list returns newest first with filter and paging", () => {
  ev.record("acc_l", "a", {});
  ev.record("acc_l", "b", {});
  ev.record("acc_l", "a", {});
  const all = ev.list("acc_l");
  assert.strictEqual(all.total, 3);
  assert.strictEqual(all.events[0].event, "a");
  assert.strictEqual(ev.list("acc_l", { event: "b" }).total, 1);
  assert.strictEqual(ev.list("acc_l", { limit: 1, offset: 1 }).events[0].event, "b");
});

test("recordForServer finds the owner from server.json and refuses unsafe ids", () => {
  fs.mkdirSync(path.join(tmp, "servers/77"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "servers/77/server.json"), JSON.stringify({ accountId: "acc_owner77" }));
  assert.strictEqual(ev.recordForServer(77, "server.install", { ok: false, software: "forge" }), true);
  const [e] = ev.readEvents("acc_owner77");
  assert.strictEqual(e.event, "server.install");
  assert.strictEqual(e.serverId, "77");
  assert.strictEqual(e.ok, false);
  assert.strictEqual(ev.recordForServer("../x", "server.install", {}), false);
  assert.strictEqual(ev.recordForServer(404, "server.install", {}), false);
  // An explicit owner works after the folder has moved to the trashbin.
  assert.strictEqual(ev.recordForServer(404, "expiry.trashed", {}, "acc_owner77"), true);
  assert.strictEqual(ev.readEvents("acc_owner77").at(-1).serverId, "404");
});

test("unknown accounts never get an event file (failed sign-in for a made-up email)", () => {
  assert.strictEqual(ev.record(undefined, "account.signinFailed", {}), false);
  assert.strictEqual(fs.existsSync(path.join(tmp, "logs/customers/undefined.json")), false);
});

// Coverage guard: every flow in the agreed plan must still be wired to an event.
test("every planned flow is wired to a customer event", () => {
  const read = (f) => fs.readFileSync(path.resolve(__dirname, "..", f), "utf8");
  const wired = {
    "routes/server/index.js": ["server.create", "server.delete", "server.changeVersion", "server.changeSoftware", "server.addAddon", "server.removeAddon", "modpack.start", "backup.create", "backup.restore", "world.upload", "sftp.credentials", "address.claim", "address.release", "permissions.allowAccount"],
    "routes/server/files.js": ["file.delete", "file.extract", "file.compress", "file.rename", "file.move", "file.upload", "file.write"],
    "routes/server/access.js": ["access.mode", "access.whitelistAdd", "access.whitelistRemove", "access.kick", "access.ban", "access.unban"],
    "routes/accounts.js": ["account.signinFailed"],
    "scripts/utils.js": ["expiry.stopped", "expiry.trashed"],
    "scripts/mc.js": ["server.install", "modpack.install"],
  };
  for (const [file, events] of Object.entries(wired)) {
    const src = read(file);
    for (const name of events) assert.ok(src.includes('"' + name + '"'), file + " is missing " + name);
  }
});
