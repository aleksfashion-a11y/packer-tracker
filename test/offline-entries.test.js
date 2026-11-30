const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// The browser module is intentionally dependency-free. A data URL lets the
// CommonJS test runner load its ESM exports on every supported Node version.
const source = fs.readFileSync(path.join(__dirname, "../src/lib/offline-entries.js"), "utf8");
const queueModule = import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
const clone = (value) => JSON.parse(JSON.stringify(value));

function entry(id, employeeId = "A", overrides = {}) {
  return {
    id, employeeId, type: "piece", date: "2026-12-01", sku: "KH-4741F",
    productName: "Test product", qty: 12, unitPrice: 3, timestamp: 1796072400000,
    ...overrides,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function httpError(status) {
  return Object.assign(new Error("HTTP " + status), { status });
}

async function fixture({ initial, context = { userId: "A", epoch: 1 } } = {}) {
  const { createEntriesQueue, OFFLINE_QUEUE_KEY } = await queueModule;
  const values = new Map();
  if (initial !== undefined) values.set(OFFLINE_QUEUE_KEY, typeof initial === "string" ? initial : JSON.stringify(initial));
  const control = {
    context, online: true, readError: null, writeError: null,
    sent: [], changes: 0, send: async () => ({ ok: true }),
  };
  const storage = {
    getItem(key) {
      if (control.readError) throw control.readError;
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      if (control.writeError) throw control.writeError;
      values.set(key, String(value));
    },
  };
  const create = () => createEntriesQueue({
    storage,
    send: async (value) => {
      control.sent.push(clone(value));
      return control.send(value);
    },
    getContext: () => control.context,
    isOnline: () => control.online,
    onChange: () => { control.changes++; },
  });
  return {
    queue: create(), create, storage, control, values, key: OFFLINE_QUEUE_KEY,
    raw: () => values.get(OFFLINE_QUEUE_KEY),
    read: () => JSON.parse(values.get(OFFLINE_QUEUE_KEY) || "[]"),
  };
}

test("enqueue persists before any send; a recreated client can send the saved record", async () => {
  const f = await fixture();
  const original = entry("durable");
  f.queue.enqueue(original);
  assert.deepEqual(f.read(), [original]);
  assert.equal(f.control.sent.length, 0);
  f.control.send = async (value) => {
    assert.deepEqual(f.read(), [original], "record must still be durable while awaiting ACK");
    assert.deepEqual(value, original);
    return { ok: true };
  };
  const restored = f.create();
  const result = await restored.flush();
  assert.deepEqual(result.sentIds, [original.id]);
  assert.equal(result.userId, "A");
  assert.equal(result.epoch, 1);
  assert.deepEqual(f.read(), []);
  assert.equal(restored.snapshot("A").count, 0);
});

test("offline records stay durable and are sent after connectivity returns", async () => {
  const f = await fixture();
  const original = entry("offline");
  f.control.online = false;
  f.queue.enqueue(original);
  await f.queue.flush();
  assert.equal(f.control.sent.length, 0);
  assert.deepEqual(f.read(), [original]);
  f.control.online = true;
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [original]);
  assert.deepEqual(f.read(), []);
});

test("temporary HTTP failures preserve records and permit a later automatic retry", async (t) => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    await t.test(String(status), async () => {
      const f = await fixture();
      const original = entry("retry-" + status);
      f.queue.enqueue(original);
      f.control.send = async () => { throw httpError(status); };
      await f.queue.flush();
      assert.deepEqual(f.read(), [original]);
      assert.equal(f.queue.snapshot("A").blockedCount, 0);
      f.control.send = async () => ({ ok: true });
      const result = await f.queue.flush();
      assert.deepEqual(f.control.sent, [original, original]);
      assert.deepEqual(result.sentIds, [original.id]);
      assert.deepEqual(f.read(), []);
    });
  }
});

test("lost ACK retries the exact ID and payload instead of inventing a new record", async () => {
  const f = await fixture();
  const original = entry("lost-ack", "A", { hours: 2, note: "Keep all original fields" });
  const serverRows = new Map();
  let loseAck = true;
  f.control.send = async (value) => {
    serverRows.set(value.id, clone(value));
    if (loseAck) { loseAck = false; throw new TypeError("Failed to fetch"); }
    return { ok: true };
  };
  f.queue.enqueue(original);
  await f.queue.flush();
  assert.deepEqual(f.read(), [original]);
  assert.equal(serverRows.size, 1);
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [original, original]);
  assert.equal(serverRows.size, 1, "the mock server sees a stable idempotency key");
  assert.deepEqual(serverRows.get(original.id), original);
  assert.deepEqual(f.read(), []);
});

test("a response without explicit ok:true cannot acknowledge a durable record", async (t) => {
  for (const response of [undefined, {}, { ok: false }]) {
    await t.test(JSON.stringify(response) || "undefined", async () => {
      const original = entry("unconfirmed");
      const f = await fixture({ initial: [original] });
      f.control.send = async () => response;
      await f.queue.flush();
      assert.deepEqual(f.read(), [original]);
      assert.equal(f.queue.snapshot("A").blockedCount, 0);
      f.control.send = async () => ({ ok: true });
      await f.queue.flush();
      assert.deepEqual(f.read(), []);
    });
  }
});

test("a transient failure midway through a batch retains only unacknowledged records", async () => {
  const first = entry("partial-first"), second = entry("partial-second"), third = entry("partial-third");
  const f = await fixture({ initial: [first, second, third] });
  f.control.send = async (value) => {
    if (value.id === second.id) throw httpError(503);
    return { ok: true };
  };
  const result = await f.queue.flush();
  assert.deepEqual(result.sentIds, [first.id]);
  assert.deepEqual(f.control.sent, [first, second]);
  assert.deepEqual(f.read(), [second, third]);
  f.control.send = async () => ({ ok: true });
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [first, second, second, third]);
  assert.deepEqual(f.read(), []);
});

test("a record appended during an in-flight batch survives that batch's ACK", async () => {
  const f = await fixture();
  const first = entry("in-flight"), later = entry("appended-later");
  const entered = deferred(), ack = deferred();
  f.control.send = async () => { entered.resolve(); return ack.promise; };
  f.queue.enqueue(first);
  const flushing = f.queue.flush();
  await entered.promise;
  assert.equal(f.queue.snapshot("A").sending, true);
  f.queue.enqueue(later);
  ack.resolve({ ok: true });
  const result = await flushing;
  assert.deepEqual(result.sentIds, [first.id]);
  assert.deepEqual(f.control.sent, [first]);
  assert.deepEqual(f.read(), [later]);
  f.control.send = async () => ({ ok: true });
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [first, later]);
  assert.deepEqual(f.read(), []);
});

test("concurrent flush calls cannot send one pending record twice in parallel", async () => {
  const f = await fixture();
  const entered = deferred(), ack = deferred();
  f.queue.enqueue(entry("single-flight"));
  f.control.send = async () => { entered.resolve(); return ack.promise; };
  const first = f.queue.flush();
  await entered.promise;
  const second = f.queue.flush();
  await Promise.resolve();
  assert.equal(f.control.sent.length, 1);
  ack.resolve({ ok: true });
  await Promise.all([first, second]);
  assert.equal(f.control.sent.length, 1);
  assert.equal(f.queue.snapshot("A").sending, false);
  assert.deepEqual(f.read(), []);
});

test("ACK does not delete the same owner/id if its durable payload changed in flight", async () => {
  const original = entry("changed-payload");
  const changed = { ...original, qty: 25 };
  const f = await fixture({ initial: [original] });
  const entered = deferred(), ack = deferred();
  f.control.send = async () => { entered.resolve(); return ack.promise; };
  const flushing = f.queue.flush();
  await entered.promise;
  f.values.set(f.key, JSON.stringify([changed]));
  ack.resolve({ ok: true });
  await flushing;
  assert.deepEqual(f.read(), [changed]);
});

test("a user switch during send stops the old batch and preserves the new user's queue", async () => {
  const a1 = entry("a-first"), a2 = entry("a-next"), b1 = entry("b-first", "B");
  const f = await fixture({ initial: [a1, a2, b1] });
  const entered = deferred(), ack = deferred();
  f.control.send = async () => { entered.resolve(); return ack.promise; };
  const flushing = f.queue.flush();
  await entered.promise;
  f.control.context = { userId: "B", epoch: 2 };
  ack.resolve({ ok: true });
  const result = await flushing;
  assert.equal(result.userId, "A");
  assert.equal(result.epoch, 1);
  assert.deepEqual(f.control.sent, [a1]);
  assert.ok(f.read().some((row) => row.id === a2.id));
  assert.deepEqual(f.queue.entriesFor("B"), [b1]);
  f.control.send = async () => ({ ok: true });
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [a1, b1]);
  assert.ok(f.read().some((row) => row.id === a2.id));
});

test("logout/login of the same user changes epoch and stops the previous batch", async () => {
  const a1 = entry("epoch-first"), a2 = entry("epoch-next");
  const f = await fixture({ initial: [a1, a2] });
  const entered = deferred(), ack = deferred();
  f.control.send = async () => { entered.resolve(); return ack.promise; };
  const flushing = f.queue.flush();
  await entered.promise;
  f.control.context = { userId: "A", epoch: 2 };
  ack.resolve({ ok: true });
  const result = await flushing;
  assert.equal(result.epoch, 1);
  assert.deepEqual(f.control.sent, [a1]);
  assert.ok(f.read().some((row) => row.id === a2.id));
});

test("a late rejection from the old session does not block or warn the new user", async () => {
  const a = entry("old-session"), b = entry("new-session", "B");
  const f = await fixture({ initial: [a, b] });
  const entered = deferred(), response = deferred();
  f.control.send = async () => { entered.resolve(); return response.promise; };
  const flushing = f.queue.flush();
  await entered.promise;
  f.control.context = { userId: "B", epoch: 2 };
  response.reject(httpError(403));
  const result = await flushing;
  assert.equal(result.userId, "A");
  assert.equal(result.epoch, 1);
  assert.deepEqual(f.read(), [a, b]);
  assert.equal(f.queue.snapshot("B").blockedCount, 0);
  assert.equal(f.queue.snapshot("B").error, "");
  assert.equal(f.queue.snapshot("A").blockedCount, 0);
});

test("logged-out clients cannot enqueue or send another employee's pending entries", async () => {
  const original = entry("logged-out");
  const f = await fixture({ initial: [original], context: { userId: null, epoch: 2 } });
  assert.throws(() => f.queue.enqueue(entry("new-without-login")));
  await f.queue.flush();
  assert.equal(f.control.sent.length, 0);
  assert.deepEqual(f.read(), [original]);
});

test("enqueue rejects a different owner or conflicting ID without altering saved records", async () => {
  const f = await fixture();
  const original = entry("original");
  f.queue.enqueue(original);
  assert.throws(() => f.queue.enqueue(entry("foreign", "B")));
  assert.deepEqual(f.read(), [original]);
  assert.throws(() => f.queue.enqueue({ ...original, qty: 999 }));
  assert.deepEqual(f.read(), [original]);
  f.queue.enqueue(clone(original));
  assert.deepEqual(f.read(), [original], "enqueue of an identical saved entry is idempotent");
});

test("401 keeps the batch, stops sending, and permits retry after authentication returns", async () => {
  const first = entry("auth-first"), second = entry("auth-second");
  const f = await fixture({ initial: [first, second] });
  f.control.send = async () => { throw httpError(401); };
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [first]);
  assert.deepEqual(f.read(), [first, second]);
  assert.equal(f.queue.snapshot("A").blockedCount, 0);
  f.control.send = async () => ({ ok: true });
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [first, first, second]);
  assert.deepEqual(f.read(), []);
});

test("permanent HTTP rejections remain visible and require an explicit retry", async (t) => {
  for (const status of [400, 403, 409]) {
    await t.test(String(status), async () => {
      const original = entry("blocked-" + status);
      const f = await fixture({ initial: [original] });
      f.control.send = async () => { throw httpError(status); };
      await f.queue.flush();
      assert.deepEqual(f.read(), [original]);
      assert.equal(f.queue.snapshot("A").blockedCount, 1);
      await f.queue.flush();
      assert.equal(f.control.sent.length, 1, "ordinary retry must not hammer permanent failures");
      f.control.send = async () => ({ ok: true });
      await f.queue.flush({ retryBlocked: true });
      assert.equal(f.control.sent.length, 2);
      assert.deepEqual(f.read(), []);
      assert.equal(f.queue.snapshot("A").blockedCount, 0);
    });
  }
});

test("a local write failure does not claim the new record is durable or replace old data", async () => {
  const original = entry("already-durable");
  const f = await fixture({ initial: [original] });
  f.control.writeError = new Error("QuotaExceededError");
  assert.throws(() => f.queue.enqueue(entry("cannot-save")));
  assert.deepEqual(f.read(), [original]);
  assert.equal(f.control.sent.length, 0);
  assert.ok(f.queue.snapshot("A").storageError);
  f.control.writeError = null;
  const retried = entry("saved-after-storage-recovers");
  f.queue.enqueue(retried);
  assert.deepEqual(f.read(), [original, retried]);
  assert.equal(f.queue.snapshot("A").storageError, "", "only a successful write clears the warning");
});

test("storage read failures fail closed without sending or replacing pending data", async () => {
  const original = entry("unreadable-storage");
  const f = await fixture({ initial: [original] });
  const before = f.raw();
  f.control.readError = new Error("SecurityError");
  assert.ok(f.queue.snapshot("A").storageError);
  assert.throws(() => f.queue.enqueue(entry("must-not-overwrite")));
  await f.queue.flush();
  assert.equal(f.control.sent.length, 0);
  assert.equal(f.raw(), before);
});

test("invalid or conflicting legacy data is never silently replaced with an empty queue", async (t) => {
  const invalidCases = [
    ["broken JSON", "["],
    ["object instead of array", JSON.stringify({ pending: [entry("hidden")] })],
    ["conflicting duplicate payload", JSON.stringify([entry("duplicate"), entry("duplicate", "A", { qty: 13 })])],
  ];
  for (const [label, raw] of invalidCases) {
    await t.test(label, async () => {
      const f = await fixture({ initial: raw });
      assert.ok(f.queue.snapshot("A").storageError);
      assert.throws(() => f.queue.enqueue(entry("replacement")));
      await f.queue.flush();
      assert.equal(f.control.sent.length, 0);
      assert.equal(f.raw(), raw);
    });
  }
});

test("failed local ACK cleanup leaves a durable copy that can be retried after restart", async () => {
  const original = entry("ack-cleanup-failed");
  const f = await fixture({ initial: [original] });
  f.control.send = async () => {
    f.control.writeError = new Error("QuotaExceededError during ACK cleanup");
    return { ok: true };
  };
  await f.queue.flush();
  assert.deepEqual(f.read(), [original]);
  assert.ok(f.queue.snapshot("A").storageError);
  f.control.writeError = null;
  f.control.send = async () => ({ ok: true });
  const restarted = f.create();
  await restarted.flush();
  assert.deepEqual(f.control.sent, [original, original]);
  assert.deepEqual(f.read(), []);
});

test("legacy raw arrays retain their fields and isolate different employees", async () => {
  const a = entry("legacy-a", "A", { note: "legacy note", packagingId: "material-5" });
  const b = entry("legacy-b", "B", { type: "hour", hours: 2, rate: 350 });
  const f = await fixture({ initial: [a, b] });
  assert.equal(f.key, "offlinePendingEntries");
  assert.deepEqual(f.queue.entriesFor("A"), [a]);
  assert.deepEqual(f.queue.entriesFor("B"), [b]);
  assert.equal(f.queue.has(a.id, "A"), true);
  assert.equal(f.queue.has(a.id, "B"), false);
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [a]);
  assert.deepEqual(f.read(), [b]);
  f.control.context = { userId: "B", epoch: 2 };
  await f.queue.flush();
  assert.deepEqual(f.control.sent, [a, b]);
  assert.deepEqual(f.read(), []);
});

test("merge adds only missing own pending records and gives server data priority", async () => {
  const pending = entry("pending-only"), stale = entry("already-on-server", "A", { qty: 2 });
  const foreign = entry("someone-else", "B");
  const f = await fixture({ initial: [pending, stale, foreign] });
  const serverVersion = { ...stale, qty: 99, approved: true };
  const serverOnly = entry("server-only");
  const rows = [serverOnly, serverVersion];
  const before = clone(rows);
  const merged = f.queue.merge(rows, "A");
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.find((row) => row.id === stale.id), serverVersion);
  assert.deepEqual(merged.find((row) => row.id === pending.id), pending);
  assert.equal(merged.some((row) => row.employeeId === "B"), false);
  assert.deepEqual(rows, before);
  assert.deepEqual(f.read(), [pending, stale, foreign]);
});

test("one flush sends at most 50 records and preserves the remainder for the next pass", async () => {
  const pending = Array.from({ length: 51 }, (_, index) => entry("limit-" + index));
  const f = await fixture({ initial: pending });
  const first = await f.queue.flush();
  assert.equal(first.sentIds.length, 50);
  assert.equal(f.control.sent.length, 50);
  assert.deepEqual(f.read(), [pending[50]]);
  await f.queue.flush();
  assert.equal(f.control.sent.length, 51);
  assert.deepEqual(f.read(), []);
});
