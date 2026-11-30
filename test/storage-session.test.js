const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const moduleUrl = (source) => "data:text/javascript;base64," + Buffer.from(source).toString("base64");
const diffUrl = moduleUrl(fs.readFileSync(path.join(__dirname, "../src/kvdiff.js"), "utf8"));
const storageSource = fs.readFileSync(path.join(__dirname, "../src/storage.js"), "utf8")
  .replace('"./kvdiff.js"', JSON.stringify(diffUrl));
const storageModule = import(moduleUrl(storageSource));

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function localStorage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key(i) { return [...data.keys()][i] ?? null; },
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { data.set(key, String(value)); },
    removeItem(key) { data.delete(key); },
  };
}

function response(body, { status = 200, etag = null, json = async () => body } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => name.toLowerCase() === "etag" ? etag : null },
    json,
  };
}

const staleSession = (error) => error.status === 401 && error.sessionChanged === true;
const userResult = (id) => ({ key: "users", value: JSON.stringify([{ id }]), shared: true });
const readers = [
  { name: "get", read: (s) => s.get("users", true), body: userResult,
    data: (r) => { const { notModified, offline, ...data } = r; return data; },
    mirror: "packer-kv-mirror:users" },
  { name: "getCached", read: (s) => s.getCached("/api/entries", "entries-window"),
    body: (id) => ({ rows: [{ id: "entry-" + id, employeeId: id }] }),
    data: (r) => r.data, mirror: "packer-kv-mirror:api:entries-window" },
];

test("позднее чтение прежней сессии не заменяет кэш и зеркало нового пользователя", async (t) => {
  const { createStorage } = await storageModule;
  for (const reader of readers) {
    for (const phase of ["fetch", "json"]) {
      await t.test(reader.name + ": смена сессии во время " + phase, async () => {
        const gate = deferred(), parsing = deferred(), ls = localStorage();
        let calls = 0, expired = 0;
        const oldBody = reader.body("A"), newBody = reader.body("B");
        const storage = createStorage({
          ls, onAuthExpired: () => { expired++; },
          fetchFn: async (_url, options) => {
            calls++;
            if (calls === 1) {
              if (phase === "fetch") return gate.promise;
              return response(oldBody, { etag: '"A"', json: () => { parsing.resolve(); return gate.promise; } });
            }
            if (calls === 2) {
              assert.equal(options.headers["If-None-Match"], undefined);
              return response(newBody, { etag: '"B"' });
            }
            assert.equal(options.headers["If-None-Match"], '"B"');
            return response(null, { status: 304 });
          },
        });
        const late = reader.read(storage);
        const rejected = assert.rejects(late, staleSession);
        if (phase === "json") await parsing.promise;
        storage.resetShared();
        assert.deepEqual(reader.data(await reader.read(storage)), newBody);
        gate.resolve(phase === "fetch" ? response(oldBody, { etag: '"A"' }) : oldBody);
        await rejected;
        assert.deepEqual(JSON.parse(ls.getItem(reader.mirror)), newBody);
        const unchanged = await reader.read(storage);
        assert.equal(unchanged.notModified, true);
        assert.deepEqual(reader.data(unchanged), newBody);
        assert.equal(expired, 0);
      });
    }
  }
});

test("поздняя сетевая ошибка не возвращает офлайн-зеркало другой сессии", async (t) => {
  const { createStorage } = await storageModule;
  for (const reader of readers) {
    await t.test(reader.name, async () => {
      const gate = deferred(), ls = localStorage();
      let first = true;
      const storage = createStorage({ ls, fetchFn: async () => {
        if (first) { first = false; return gate.promise; }
        return response(reader.body("B"), { etag: '"B"' });
      } });
      const late = reader.read(storage);
      const rejected = assert.rejects(late, staleSession);
      storage.resetShared();
      await reader.read(storage);
      gate.reject(new Error("network disconnected"));
      await rejected;
      assert.deepEqual(JSON.parse(ls.getItem(reader.mirror)), reader.body("B"));
    });
  }
});

test("поздний 401 не завершает новую сессию, включая ожидание JSON ошибки", async (t) => {
  const { createStorage } = await storageModule;
  for (const phase of ["fetch", "json"]) {
    await t.test(phase, async () => {
      const gate = deferred(), parsing = deferred();
      let expired = 0;
      const storage = createStorage({
        ls: localStorage(), onAuthExpired: () => { expired++; },
        fetchFn: async () => phase === "fetch" ? gate.promise : response(null, {
          status: 401, json: () => { parsing.resolve(); return gate.promise; },
        }),
      });
      const late = storage.api("/api/entries");
      const rejected = assert.rejects(late, staleSession);
      if (phase === "json") await parsing.promise;
      storage.resetShared();
      gate.resolve(phase === "fetch" ? response({ error: "Old session expired" }, { status: 401 }) : { error: "Old session expired" });
      await rejected;
      assert.equal(expired, 0);
    });
  }
});

test("позднее сохранение не удаляет кэш и не меняет зеркало новой сессии", async (t) => {
  const { createStorage } = await storageModule;
  const writers = [
    { name: "setShared", write: (s) => s.setShared("users", [{ id: "A" }], []) },
    { name: "set", write: (s) => s.set("users", JSON.stringify([{ id: "A" }]), true) },
    { name: "delete", write: (s) => s.delete("users", true) },
  ];
  for (const writer of writers) {
    await t.test(writer.name, async () => {
      const gate = deferred(), ls = localStorage();
      let calls = 0;
      const storage = createStorage({ ls, fetchFn: async (_url, options) => {
        if (++calls === 1) return gate.promise;
        if (calls === 2) return response(userResult("B"), { etag: '"B"' });
        assert.equal(options.headers["If-None-Match"], '"B"');
        return response(null, { status: 304 });
      } });
      const late = writer.write(storage);
      const rejected = assert.rejects(late, staleSession);
      storage.resetShared();
      await storage.get("users", true);
      gate.resolve(response({ ok: true }));
      await rejected;
      assert.deepEqual(JSON.parse(ls.getItem("packer-kv-mirror:users")), userResult("B"));
      assert.equal((await storage.get("users", true)).notModified, true);
    });
  }
});

test("api, list и delete отклоняют ответ, если сессия сменилась во время чтения JSON", async (t) => {
  const { createStorage } = await storageModule;
  const operations = [
    { name: "api", call: (s) => s.api("/api/auth/login", { username: "A", password: "example" }) },
    { name: "list", call: (s) => s.list("snapshot:", true) },
    { name: "delete", call: (s) => s.delete("users", true) },
  ];
  for (const operation of operations) {
    await t.test(operation.name, async () => {
      const gate = deferred(), parsing = deferred(), ls = localStorage();
      const storage = createStorage({ ls, fetchFn: async () => response(null, {
        json: () => { parsing.resolve(); return gate.promise; },
      }) });
      const late = operation.call(storage);
      const rejected = assert.rejects(late, staleSession);
      await parsing.promise;
      storage.resetShared();
      ls.setItem("packer-kv-mirror:users", JSON.stringify(userResult("B")));
      gate.resolve({ user: { id: "A" }, ok: true, keys: [] });
      await rejected;
      assert.deepEqual(JSON.parse(ls.getItem("packer-kv-mirror:users")), userResult("B"));
    });
  }
});

test("обычный вход до resetShared и запросы после него продолжают работать", async () => {
  const { createStorage } = await storageModule;
  const ls = localStorage(), calls = [];
  const storage = createStorage({ ls, fetchFn: async (url, options) => {
    calls.push({ url, options });
    return response(url === "/api/auth/login" ? { user: { id: "B" } } : userResult("B"));
  } });
  const login = await storage.api("/api/auth/login", { username: "B", password: "example" });
  assert.equal(login.user.id, "B");
  await storage.set("session", JSON.stringify("B"), false);
  storage.resetShared();
  assert.deepEqual(await storage.get("users", true), userResult("B"));
  assert.equal((await storage.get("session", false)).value, JSON.stringify("B"));
  assert.equal(calls[0].options.credentials, "same-origin");
  assert.equal(calls[0].options.headers["X-Requested-With"], "packer-tracker");
  assert.equal(calls[0].options.headers["Content-Type"], "application/json");
});

test("в текущей сессии работают офлайн-кэш и настоящий отказ в доступе", async () => {
  const { createStorage } = await storageModule;
  const ls = localStorage();
  let mode = "ok", expired = 0;
  const storage = createStorage({ ls, onAuthExpired: () => { expired++; }, fetchFn: async () => {
    if (mode === "offline") throw new Error("network disconnected");
    if (mode === "403") return response({ error: "Forbidden" }, { status: 403 });
    if (mode === "401") return response({ error: "Need login" }, { status: 401 });
    return response(userResult("B"));
  } });
  await storage.get("users", true);
  mode = "offline";
  assert.equal((await storage.get("users", true)).offline, true);
  mode = "403";
  await assert.rejects(storage.get("users", true), (e) => e.status === 403 && !e.sessionChanged);
  assert.equal(expired, 0);
  mode = "401";
  await assert.rejects(storage.api("/api/entries"), (e) => e.status === 401 && !e.sessionChanged && e.message === "Need login");
  assert.equal(expired, 1);
});
