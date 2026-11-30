const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const appSource = fs.readFileSync(path.join(__dirname, "../src/App.jsx"), "utf8");
const queueSource = fs.readFileSync(path.join(__dirname, "../src/lib/offline-entries.js"), "utf8");
const queueModule = import("data:text/javascript;base64," + Buffer.from(queueSource).toString("base64"));
const copy = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

// Execute the actual plain-JavaScript handlers from App.jsx. The extraction
// deliberately fails if a handler is moved/renamed instead of silently testing
// a duplicate implementation. React rendering and browser APIs are boundaries.
function declaration(name) {
  const marker = "  const " + name + " =";
  const start = appSource.indexOf(marker);
  assert.notEqual(start, -1, "App handler exists: " + name);
  const lineEnd = appSource.indexOf("\n", start);
  if (appSource.slice(start, lineEnd).trimEnd().endsWith(";")) return appSource.slice(start, lineEnd);
  const end = appSource.indexOf("\n  };", start);
  assert.notEqual(end, -1, "App handler has an explicit boundary: " + name);
  return appSource.slice(start, end + "\n  };".length);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function record(id, employeeId = "employee-1") {
  return { id, employeeId, type: "piece", sku: "KH-4741F", productName: "Test product", qty: 12, unitPrice: 3, date: "2026-12-01", timestamp: 1796072400000 };
}

const product = { sku: "KH-4741F", name: "Test product" };
const option = { id: "rate-1", sku: product.sku, price: 3, label: "Standard" };

async function harness({ pending = [], serverRows = [] } = {}) {
  const { createEntriesQueue, OFFLINE_QUEUE_KEY } = await queueModule;
  const backing = new Map([[OFFLINE_QUEUE_KEY, JSON.stringify(pending)]]);
  const user = { id: "employee-1", name: "Employee One", role: "employee", hourlyRate: 300 };
  const control = {
    calls: [], safeWrites: [], toasts: [], confirmations: [], variantWrites: [],
    writeError: null, online: true, serverRows: copy(serverRows), nextId: 0,
    api: null, getCached: null,
  };
  const sandbox = {
    createEntriesQueue,
    currentUser: user,
    currentUserRef: { current: user }, sessionEpochRef: { current: 1 },
    entriesReadRef: { current: 0 }, entriesExtendRef: { current: null }, entriesQueueRef: { current: null },
    entriesFromRef: { current: "2026-11-01" },
    entriesFrom: "2026-11-01", entriesLoadingMore: false,
    entries: copy(serverRows), entrySyncState: null, lastEntry: null,
    packagingMaterials: [{ id: "material-1", name: "Test bag", stock: 100 }],
    packagingModal: { product, opt: option, qty: 12, selectedMaterialId: "material-1", selectedWorks: [] },
    packDate: "2026-12-01", hoursDate: "2026-12-01", hoursInput: "2", soundEnabled: false,
    WORK_PREFIX: "work:", NO_PACKAGING: "none",
    DEFAULT_ADMIN_TABS: {}, DEFAULT_ADMIN_QUICK_REPLIES: [], DEFAULT_EMPLOYEE_QUICK_REPLIES: [],
    SEED_CATALOG: [product], DEFAULT_PACKAGING_OPTIONS: [option],
    localStorage: {
      getItem: (key) => backing.has(key) ? backing.get(key) : null,
      setItem: (key, value) => {
        if (control.writeError) throw control.writeError;
        backing.set(key, String(value));
      },
    },
    navigator: { get onLine() { return control.online; } },
    window: { storage: {
      api: async (url, body) => {
        control.calls.push({ url, body: copy(body) });
        if (control.api) return control.api(url, body);
        const row = body && body.ops && body.ops.upsert[0].item;
        if (row && !control.serverRows.some((existing) => existing.id === row.id)) control.serverRows.push(copy(row));
        return { ok: true };
      },
      getCached: async (url, key) => {
        if (control.getCached) return control.getCached(url, key);
        return { data: { rows: copy(control.serverRows) } };
      },
    } },
    safeSet: async (key, value) => { control.safeWrites.push({ key, value: copy(value) }); return true; },
    safeGet: async (key, shared, fallback) => ({
      users: [sandbox.currentUser], catalog: [product], packagingOptions: [option],
      packagingMaterials: sandbox.packagingMaterials, productPackagingLinks: {}, settings: {},
    }[key] ?? fallback),
    sharedKeyMissing: async () => false,
    loadChatWindow: async () => [],
    resolvePackagingWorks: () => [], applyPackagingTypes() {}, cleanCustomPackagingTypes: () => [],
    todayStr: () => "2026-12-01", fmtDate: (date) => date,
    shiftDays: (date, days) => new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10),
    uid: () => "created-" + (++control.nextId),
    optionsForSku: () => [option],
    getPackagingLink: () => ({ mainId: "material-1", extraWorks: [] }),
    packagingComboLabel: () => "Test bag", packagingLabel: (value) => value,
    isWorkId: (value) => String(value).startsWith("work:"),
    isNoMaterialId: (value) => value === "none" || String(value).startsWith("work:"),
    workExists: () => true,
    variantFromChoice: (id, works) => ({ id, works }),
    packagingRememberInfo: () => ({ first: false, match: true, remember: true }),
    addPackagingVariant: async (...args) => { control.variantWrites.push(copy(args)); },
    playBeep() {}, playVibrate() {},
    sendChatMessage: async () => { throw new Error("Unexpected chat send in entry regression test"); },
    askConfirm: (message, callback) => { control.confirmations.push({ message, callback }); },
    setToast: (message) => { control.toasts.push(message); },
  };

  const names = [
    "withPendingEntries", "activateSession", "entriesPath", "loadEntriesWindow", "applyEntriesRead", "extendEntriesWindow", "loadSharedData",
    "syncOfflineQueue", "persistEntries", "showEntrySaved", "persistPackagingMaterials", "deductPackagingStock",
    "addPieceEntry", "addPieceEntryWithAutoPackaging", "confirmPackagingSelection", "addHourEntry",
    "deleteEntry", "undoLastEntry",
  ];
  const handlersSource = names.map(declaration).join("\n");
  for (const name of new Set(handlersSource.match(/\bset[A-Z][A-Za-z0-9_]*/g))) {
    if (sandbox[name]) continue;
    const stateKey = name.slice(3, 4).toLowerCase() + name.slice(4);
    sandbox[name] = (value) => {
      sandbox[stateKey] = copy(typeof value === "function" ? value(sandbox[stateKey]) : value);
    };
  }
  // The actual queue wiring in App includes its API envelope and ACK read-version
  // invalidation; keeping this code is what makes the tests integration checks.
  const wiringStart = appSource.indexOf("  const entryContext =");
  const wiringEnd = appSource.indexOf("  const withPendingEntries =", wiringStart);
  assert.ok(wiringStart >= 0 && wiringEnd > wiringStart);
  vm.createContext(sandbox);
  vm.runInContext(appSource.slice(wiringStart, wiringEnd) + "\n" + handlersSource +
    "\nglobalThis.handlers = { " + names.join(", ") + " };", sandbox, { filename: "App-entry-handlers.jsx" });
  return {
    state: sandbox, control, handlers: sandbox.handlers, queue: sandbox.entriesQueueRef.current,
    pending: () => JSON.parse(backing.get(OFFLINE_QUEUE_KEY) || "[]"),
  };
}

test("App: a new piece entry receiving 503 remains in the queue and visible UI", async () => {
  const h = await harness();
  h.control.api = async () => { throw Object.assign(new Error("Database is recovering"), { status: 503 }); };
  const result = await h.handlers.addPieceEntry(product, 12, option);
  assert.equal(result.status, "queued");
  assert.equal(h.pending().length, 1);
  assert.deepEqual(h.state.entries, h.pending());
  assert.equal(h.state.entrySyncState.count, 1);
  assert.match(h.control.toasts.at(-1), /ожидает отправки/);
  assert.equal(h.control.calls[0].url, "/api/kv/entries/patch");
  assert.equal(h.control.calls[0].body.ops.createOnly, true);
  assert.equal(h.control.safeWrites.length, 0);
});

test("App: enqueue B during A's send survives ACK, refresh, and both handler completions", async () => {
  const h = await harness();
  const entered = deferred(), ack = deferred();
  h.control.api = async (url, body) => {
    entered.resolve();
    await ack.promise;
    h.control.serverRows.push(copy(body.ops.upsert[0].item));
    return { ok: true };
  };
  const first = h.handlers.addPieceEntry(product, 12, option);
  await entered.promise;
  const second = h.handlers.addPieceEntry(product, 24, option);
  assert.equal(h.pending().length, 2);
  ack.resolve();
  const results = await Promise.all([first, second]);
  assert.equal(results[0].status, "saved");
  assert.equal(results[1].status, "queued");
  assert.equal(h.control.calls.length, 1);
  assert.deepEqual(h.pending().map((row) => row.qty), [24]);
  assert.deepEqual(h.state.entries.map((row) => row.qty).sort((a, b) => a - b), [12, 24]);
});

test("App: loadSharedData merges pending entries into an older server response", async () => {
  const h = await harness();
  const entered = deferred(), rows = deferred();
  h.control.getCached = async () => { entered.resolve(); return rows.promise; };
  h.control.api = async () => { throw Object.assign(new Error("503"), { status: 503 }); };
  const loading = h.handlers.loadSharedData();
  await entered.promise;
  await h.handlers.addPieceEntry(product, 12, option);
  rows.resolve({ data: { rows: [] } });
  await loading;
  assert.equal(h.pending().length, 1);
  assert.deepEqual(h.state.entries, h.pending());
});

test("App: an old loadSharedData response cannot remove an entry already acknowledged", async () => {
  const h = await harness();
  const entered = deferred(), oldRows = deferred();
  let reads = 0;
  h.control.getCached = async () => {
    if (++reads === 1) { entered.resolve(); return oldRows.promise; }
    return { data: { rows: copy(h.control.serverRows) } };
  };
  const loading = h.handlers.loadSharedData();
  await entered.promise;
  const result = await h.handlers.addPieceEntry(product, 12, option);
  assert.equal(result.status, "saved");
  assert.equal(h.pending().length, 0);
  oldRows.resolve({ data: { rows: [] } });
  await loading;
  assert.equal(h.state.entries.length, 1);
  assert.equal(h.state.entries[0].id, h.control.serverRows[0].id);
});

test("App: blocked A does not label a later successfully saved B as blocked", async () => {
  const a = record("blocked-a");
  const h = await harness({ pending: [a] });
  h.control.api = async (url, body) => {
    const value = body.ops.upsert[0].item;
    if (value.id === a.id) throw Object.assign(new Error("A rejected"), { status: 400 });
    h.control.serverRows.push(copy(value));
    return { ok: true };
  };
  await h.handlers.syncOfflineQueue();
  const result = await h.handlers.addPieceEntry(product, 24, option);
  assert.equal(result.status, "saved");
  assert.deepEqual(h.pending(), [a]);
  assert.equal(h.state.entrySyncState.blockedCount, 1);
  assert.match(h.control.toasts.at(-1), /^\+24/);
});

test("App: a new B joining blocked A's in-flight batch is queued, not blocked", async () => {
  const h = await harness();
  const entered = deferred(), response = deferred();
  h.control.api = async () => { entered.resolve(); return response.promise; };
  const first = h.handlers.addPieceEntry(product, 12, option);
  await entered.promise;
  const second = h.handlers.addPieceEntry(product, 24, option);
  response.reject(Object.assign(new Error("A rejected"), { status: 400 }));
  const results = await Promise.all([first, second]);
  assert.equal(results[0].status, "blocked");
  assert.equal(results[1].status, "queued");
  assert.equal(h.pending().length, 2);
  assert.match(h.control.toasts.at(-1), /ожидает отправки/);
});

test("App: delete and undo of a pending entry do not announce success or modify it", async () => {
  const pending = record("cannot-delete-yet");
  const h = await harness({ pending: [pending] });
  h.state.entries = [copy(pending)];
  h.state.lastEntry = copy(pending);
  assert.equal(await h.handlers.deleteEntry(pending.id, { skipConfirm: true }), false);
  await h.handlers.undoLastEntry();
  assert.deepEqual(h.pending(), [pending]);
  assert.deepEqual(h.state.entries, [pending]);
  assert.equal(h.control.calls.length, 0);
  assert.equal(h.control.safeWrites.length, 0);
  assert.equal(h.control.toasts.includes("Последняя запись отменена"), false);
  assert.match(h.control.toasts.at(-1), /ожидает отправки/);
});

test("App: failed durable enqueue prevents stock writes in both packaging flows", async (t) => {
  for (const flow of ["quick", "modal"]) {
    await t.test(flow, async () => {
      const h = await harness();
      h.control.writeError = new Error("QuotaExceededError");
      if (flow === "quick") {
        await h.handlers.addPieceEntryWithAutoPackaging(product, 12, option);
      } else {
        h.handlers.confirmPackagingSelection();
        assert.equal(h.control.confirmations.length, 1);
        await h.control.confirmations[0].callback();
      }
      assert.equal(h.control.calls.length, 0);
      assert.equal(h.control.safeWrites.length, 0);
      assert.equal(h.control.variantWrites.length, 0);
      assert.deepEqual(h.pending(), []);
      assert.deepEqual(h.state.entries, []);
      assert.equal(h.state.packagingMaterials[0].stock, 100);
      assert.match(h.control.toasts.at(-1), /Не удалось сохранить/);
    });
  }
});

test("App: retry sends only create-only entries and never repeats packaging deduction", async () => {
  const pending = { ...record("retry-packaged"), packagingId: "material-1", packagingName: "Test bag" };
  const h = await harness({ pending: [pending] });
  const result = await h.handlers.syncOfflineQueue({ notify: true });
  assert.deepEqual(copy(result.sentIds), [pending.id]);
  assert.equal(h.control.calls.length, 1);
  assert.equal(h.control.calls[0].url, "/api/kv/entries/patch");
  assert.equal(h.control.calls[0].body.ops.createOnly, true);
  assert.deepEqual(h.control.calls[0].body.ops.upsert, [{ item: pending }]);
  assert.equal(h.control.safeWrites.length, 0);
  assert.equal(h.control.variantWrites.length, 0);
  assert.equal(h.state.packagingMaterials[0].stock, 100);
  assert.deepEqual(h.pending(), []);
});

test("App: late ACK after a user switch cannot overwrite UI or continue stock deduction", async () => {
  const other = { ...record("other-user-pending", "employee-2"), qty: 99 };
  const h = await harness({ pending: [other] });
  const entered = deferred(), ack = deferred();
  h.control.api = async () => { entered.resolve(); return ack.promise; };
  const adding = h.handlers.addPieceEntryWithAutoPackaging(product, 12, option);
  await entered.promise;
  h.handlers.activateSession({ id: "employee-2", name: "Employee Two", role: "employee" });
  ack.resolve({ ok: true });
  await adding;
  assert.deepEqual(h.state.entries, [other]);
  assert.equal(h.state.currentUser.id, "employee-2");
  assert.equal(h.state.entrySyncState.count, 1);
  assert.equal(h.control.safeWrites.length, 0);
  assert.equal(h.control.toasts.some((message) => /^\+12/.test(message)), false);
});

test("App: history extension survives a concurrent queue ACK and can extend again", async () => {
  const recent = { ...record("recent"), date: "2026-11-20" };
  const pending = record("ack-during-history");
  const older = { ...record("older"), date: "2026-09-10" };
  const oldest = { ...record("oldest"), date: "2026-05-10" };
  const h = await harness({ pending: [pending], serverRows: [recent] });
  const entered = deferred(), history = deferred();
  const historyPaths = [];
  h.control.api = async (url, body) => {
    if (body && body.ops) {
      h.control.serverRows.push(copy(body.ops.upsert[0].item));
      return { ok: true };
    }
    historyPaths.push(url);
    if (historyPaths.length === 1) { entered.resolve(); return history.promise; }
    return { rows: [oldest] };
  };

  const extending = h.handlers.extendEntriesWindow("2026-08-01");
  await entered.promise;
  assert.equal(h.state.entriesFromRef.current, "2026-11-01", "the requested range is not committed before its response");
  assert.equal(h.state.entriesFrom, "2026-11-01");
  const readVersion = h.state.entriesReadRef.current;
  await h.handlers.syncOfflineQueue();
  assert.ok(h.state.entriesReadRef.current > readVersion, "a real queue ACK invalidates previous full reads");
  assert.deepEqual(h.pending(), []);
  history.resolve({ rows: [older] });
  await extending;

  assert.deepEqual(h.state.entries.map((row) => row.id).sort(), [older.id, pending.id, recent.id].sort());
  assert.equal(h.state.entriesFromRef.current, "2026-08-01");
  assert.equal(h.state.entriesFrom, "2026-08-01");
  assert.equal(h.state.entriesExtendRef.current, null);
  assert.equal(h.state.entriesLoadingMore, false);

  await h.handlers.extendEntriesWindow("2026-05-01");
  assert.deepEqual(historyPaths, [
    "/api/entries?from=2026-08-01&to=2026-10-31",
    "/api/entries?from=2026-05-01&to=2026-07-31",
  ]);
  assert.equal(h.state.entriesFromRef.current, "2026-05-01");
  assert.equal(h.state.entriesFrom, "2026-05-01");
  assert.deepEqual(h.state.entries.map((row) => row.id).sort(), [oldest.id, older.id, pending.id, recent.id].sort());
});

test("App: failed history extension leaves the range unchanged and allows the same retry", async () => {
  const recent = { ...record("existing-history"), date: "2026-11-20" };
  const older = { ...record("retried-history"), date: "2026-09-10" };
  const h = await harness({ serverRows: [recent] });
  h.control.api = async () => { throw Object.assign(new Error("Database is recovering"), { status: 503 }); };
  await h.handlers.extendEntriesWindow("2026-08-01");
  assert.equal(h.state.entriesFromRef.current, "2026-11-01");
  assert.equal(h.state.entriesFrom, "2026-11-01");
  assert.equal(h.state.entriesExtendRef.current, null);
  assert.equal(h.state.entriesLoadingMore, false);
  assert.deepEqual(h.state.entries, [recent]);

  h.control.api = async () => ({ rows: [older] });
  await h.handlers.extendEntriesWindow("2026-08-01");
  assert.equal(h.control.calls.length, 2);
  assert.equal(h.state.entriesFromRef.current, "2026-08-01");
  assert.equal(h.state.entriesFrom, "2026-08-01");
  assert.deepEqual(h.state.entries.map((row) => row.id), [older.id, recent.id]);
});

test("App: stale history response cannot update the new session or cancel its active request", async () => {
  const h = await harness();
  const oldEntered = deferred(), oldResponse = deferred();
  const newEntered = deferred(), newResponse = deferred();
  let requests = 0;
  h.control.api = async () => {
    if (++requests === 1) { oldEntered.resolve(); return oldResponse.promise; }
    newEntered.resolve();
    return newResponse.promise;
  };
  const oldRequest = h.handlers.extendEntriesWindow("2026-08-01");
  await oldEntered.promise;
  h.handlers.activateSession({ id: "employee-2", name: "Employee Two", role: "employee" });
  const newRequest = h.handlers.extendEntriesWindow("2026-05-01");
  await newEntered.promise;
  const newToken = h.state.entriesExtendRef.current;
  oldResponse.resolve({ rows: [record("old-session-history")] });
  await oldRequest;

  assert.deepEqual(h.state.entries, []);
  assert.equal(h.state.entriesFromRef.current, "2026-11-01");
  assert.equal(h.state.entriesFrom, "2026-11-01");
  assert.equal(h.state.entriesExtendRef.current, newToken);
  assert.equal(h.state.entriesLoadingMore, true);

  const otherHistory = { ...record("new-session-history", "employee-2"), date: "2026-05-20" };
  newResponse.resolve({ rows: [otherHistory] });
  await newRequest;
  assert.deepEqual(h.state.entries, [otherHistory]);
  assert.equal(h.state.entriesFromRef.current, "2026-05-01");
  assert.equal(h.state.entriesFrom, "2026-05-01");
  assert.equal(h.state.entriesExtendRef.current, null);
  assert.equal(h.state.entriesLoadingMore, false);
});

test("App: a recent-window response delayed by users preserves history extended meanwhile", async () => {
  const recent = { ...record("recent-before-slow-users"), date: "2026-11-20", qty: 30 };
  const older = { ...record("history-during-slow-users"), date: "2026-09-10" };
  const pending = record("pending-during-slow-users");
  const h = await harness({ pending: [pending] });
  const users = deferred(), recentReturned = deferred();
  const originalSafeGet = h.state.safeGet;
  h.state.safeGet = (key, ...args) => key === "users" ? users.promise : originalSafeGet(key, ...args);
  h.control.getCached = async (url) => {
    assert.equal(url, "/api/entries?from=2026-11-01");
    recentReturned.resolve();
    return { data: { rows: [recent] } };
  };
  h.control.api = async () => ({ rows: [older] });

  const refreshing = h.handlers.loadSharedData();
  await recentReturned.promise;
  await h.handlers.extendEntriesWindow("2026-08-01");
  assert.deepEqual(h.state.entries.map((row) => row.id).sort(), [older.id, pending.id].sort());
  assert.equal(h.state.entriesFromRef.current, "2026-08-01");
  assert.equal(h.state.entriesFrom, "2026-08-01");

  users.resolve([copy(h.state.currentUser)]);
  await refreshing;
  assert.deepEqual(h.state.entries.map((row) => row.id).sort(), [older.id, recent.id, pending.id].sort());
  assert.deepEqual(h.state.entries.find((row) => row.id === recent.id), recent);
  assert.deepEqual(h.pending(), [pending]);
  assert.equal(h.state.entriesFromRef.current, "2026-08-01");
  assert.equal(h.state.entriesFrom, "2026-08-01");
});
