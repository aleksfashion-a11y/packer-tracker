const test = require("node:test");
const assert = require("node:assert/strict");
const { startWithRetry, isTransientStorageError } = require("../lib/startup");
const { selfCheck } = require("../lib/collections");

const connectionError = (code) => Object.assign(new Error(code), { code });

test("обычный запуск готов сразу после успешной инициализации", async () => {
  let calls = 0;
  const startup = startWithRetry(async () => { calls++; }, {
    wait: async () => assert.fail("при успехе пауза не нужна"),
    log: () => assert.fail("при успехе ошибка не нужна"),
  });
  await startup.ready;
  assert.equal(startup.status, "ready");
  assert.equal(calls, 1);
});

test("отказ подключения и DNS повторяются в том же Promise готовности", async () => {
  let calls = 0;
  const delays = [];
  const startup = startWithRetry(async () => {
    calls++;
    if (calls === 1) throw connectionError("ECONNREFUSED");
    if (calls === 2) throw connectionError("EAI_AGAIN");
  }, { wait: async (ms) => { delays.push(ms); }, log: () => {} });
  const originalReady = startup.ready;
  await Promise.all([originalReady, startup.ready, startup.ready]);
  assert.equal(startup.ready, originalReady);
  assert.equal(startup.status, "ready");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [5000, 10000]);
});

test("долгий отказ не запускает частый бесконечный цикл", async () => {
  let calls = 0;
  const delays = [];
  const startup = startWithRetry(async () => {
    if (++calls <= 6) throw connectionError("ECONNRESET");
  }, { wait: async (ms) => { delays.push(ms); }, log: () => {} });
  await startup.ready;
  assert.deepEqual(delays, [5000, 10000, 20000, 30000, 30000, 30000]);
});

test("до окончания попытки состояние не становится ready и нет параллельного init", async () => {
  let calls = 0, finish;
  const startup = startWithRetry(() => {
    calls++;
    return new Promise((resolve) => { finish = resolve; });
  }, { log: () => {} });
  await Promise.resolve();
  const waiting = Promise.all(Array.from({ length: 20 }, () => startup.ready));
  assert.equal(startup.status, "starting");
  assert.equal(calls, 1);
  finish();
  await waiting;
  assert.equal(calls, 1);
  assert.equal(startup.status, "ready");
});

test("ошибки пароля, прав и формата не превращаются в пустое рабочее хранилище", async () => {
  for (const error of [connectionError("28P01"), connectionError("3D000"), connectionError("42501"), new SyntaxError("bad JSON"), new Error("самопроверка не совпала")]) {
    let calls = 0;
    const startup = startWithRetry(async () => { calls++; throw error; }, {
      wait: async () => assert.fail("постоянную ошибку повторять нельзя"), log: () => {},
    });
    await assert.rejects(startup.ready, (e) => e === error);
    assert.equal(startup.status, "failed");
    assert.equal(calls, 1);
  }
});

test("ошибка конфигурации после временной ошибки прекращает повторы", async () => {
  let calls = 0;
  const startup = startWithRetry(async () => {
    throw connectionError(++calls === 1 ? "ECONNREFUSED" : "28P01");
  }, { wait: async () => {}, log: () => {} });
  await assert.rejects(startup.ready, { code: "28P01" });
  assert.equal(startup.status, "failed");
  assert.equal(calls, 2);
});

test("распознаются сетевые причины и ошибки pg без поля code", () => {
  assert.equal(isTransientStorageError(connectionError("57P03")), true);
  assert.equal(isTransientStorageError(connectionError("08006")), true);
  assert.equal(isTransientStorageError(new Error("Connection terminated unexpectedly")), true);
  assert.equal(isTransientStorageError(new Error("timeout exceeded when trying to connect")), true);
  assert.equal(isTransientStorageError(new Error("outer", { cause: connectionError("ETIMEDOUT") })), true);
  assert.equal(isTransientStorageError(new AggregateError([connectionError("ECONNREFUSED"), connectionError("ENETUNREACH")])), true);
  assert.equal(isTransientStorageError(new AggregateError([connectionError("ECONNREFUSED"), connectionError("28P01")])), false);
  assert.equal(isTransientStorageError(connectionError("ENOTFOUND")), false);
  assert.equal(isTransientStorageError(new Error("migration values differ")), false);
});

test("самопроверка сохраняет код сетевой ошибки для startup и прежний режим для других вызовов", async () => {
  const error = connectionError("EAI_AGAIN");
  const driver = { ensure: async () => { throw error; } };
  await assert.rejects(selfCheck(driver, { throwOnError: true }), (e) => e === error);
  assert.match(await selfCheck(driver), /EAI_AGAIN/);
});
