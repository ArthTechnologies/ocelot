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
  for (let i = 0; i < 1005; i++) ev.record(ID, "server.start", { n: i });
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(data.length, 1000);
  assert.strictEqual(data[data.length - 1].n, 1004);
  assert.strictEqual(data[0].n, 5);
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
