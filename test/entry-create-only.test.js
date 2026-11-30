const test = require("node:test");
const assert = require("node:assert/strict");
const access = require("../lib/access");
const coll = require("../lib/collections");
const { applyOps, validateOps } = require("../lib/patch");

const employee = { id: "employee-a", role: "employee", hourlyRate: 250 };
const otherEmployee = { id: "employee-b", role: "employee", hourlyRate: 300 };
const admin = { id: "admin", role: "admin" };
const piece = (id, fields = {}) => ({
  id, employeeId: employee.id, type: "piece", sku: "SKU-1", qty: 4,
  unitPrice: 999, optionId: "option-1", date: "2026-11-30", timestamp: 1000,
  ...fields,
});
const creates = (items) => ({
  kind: "array", keyField: "id", createOnly: true,
  remove: [], patch: [], upsert: items.map((item) => ({ item })),
});
const context = {
  async getJSON(key) {
    if (key === "packagingOptions") return [{ id: "option-1", sku: "SKU-1", price: 7, label: "Основная" }];
    if (key === "catalog") return [{ sku: "SKU-1", name: "Товар" }];
    return [];
  },
};

// Настоящие проверка прав и табличный драйвер, в одной транзакции как в сервере.
async function submit(driver, user, ops, ctx = context) {
  validateOps(ops);
  return driver.tx(async (t) => {
    const current = await coll.readSubset(t, "entries", coll.referencedIds(coll.SPECS.entries, ops));
    const guarded = await access.guardWrite("entries", ops, current, user, ctx);
    await coll.applyOps(t, "entries", guarded, access.MERGE_RULES.entries);
    await t.bump("entries");
  });
}
const read = (driver) => coll.readValue(driver, "entries");
const rejectsWith = (status) => (error) => error.status === status;

test("повтор новой записи с тем же id не создаёт дубль и сохраняет серверную расценку", async () => {
  const driver = coll.memoryDriver();
  const original = piece("entry-1");
  await submit(driver, employee, creates([original]));
  await Promise.all([
    submit(driver, employee, creates([original])),
    submit(driver, employee, creates([original])),
  ]);
  const rows = await read(driver);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unitPrice, 7);
  assert.equal(rows[0].optionLabel, "Основная");
  assert.equal(rows[0].productName, "Товар");
  assert.equal(original.unitPrice, 999, "входной объект очереди не мутируется");
});

test("повтор после исправления администратором оставляет актуальную запись неизменной", async () => {
  const driver = coll.memoryDriver();
  const original = piece("entry-1");
  await submit(driver, employee, creates([original]));
  await submit(driver, admin, {
    kind: "array", keyField: "id",
    patch: [{ id: original.id, set: { qty: 12, unitPrice: 15, date: "2026-11-29" } }],
  });
  const corrected = await read(driver);
  await submit(driver, employee, creates([original]));
  assert.deepEqual(await read(driver), corrected);
});

test("повышение сотрудника до администратора не превращает повтор createOnly в замену", async () => {
  const driver = coll.memoryDriver();
  const original = piece("entry-1");
  await submit(driver, employee, creates([original]));
  await submit(driver, admin, {
    kind: "array", keyField: "id",
    patch: [{ id: original.id, set: { qty: 9, unitPrice: 11 } }],
  });
  const corrected = await read(driver);
  await submit(driver, { ...employee, role: "admin" }, creates([original]));
  assert.deepEqual(await read(driver), corrected);
});

test("повтор не восстанавливает мягко удалённую запись и не перечитывает её расценку", async () => {
  const driver = coll.memoryDriver();
  const original = piece("entry-1");
  await submit(driver, employee, creates([original]));
  await submit(driver, admin, {
    kind: "array", keyField: "id",
    patch: [{ id: original.id, set: { deletedAt: 2000, deletedBy: "Администратор", qty: 2 } }],
  });
  const deleted = await read(driver);
  const noLookup = { getJSON: async () => assert.fail("уже сохранённая запись не требует новых расценок") };
  await submit(driver, employee, creates([original]), noLookup);
  await submit(driver, { ...employee, role: "admin" }, creates([original]), noLookup);
  assert.deepEqual(await read(driver), deleted);
});

test("новые записи createOnly даже для администратора используют серверные правила сотрудника", async () => {
  const driver = coll.memoryDriver();
  const promoted = { ...employee, role: "admin" };
  await submit(driver, promoted, creates([
    piece("piece", { deletedAt: 123, deletedBy: "подмена" }),
    { id: "hour", employeeId: employee.id, type: "hour", hours: 2, rate: 9999, approved: true, date: "2026-11-30" },
  ]));
  const rows = await read(driver);
  const p = rows.find((e) => e.id === "piece");
  const h = rows.find((e) => e.id === "hour");
  assert.equal(p.unitPrice, 7);
  assert.equal(p.deletedAt, undefined);
  assert.equal(p.deletedBy, undefined);
  assert.equal(h.rate, employee.hourlyRate);
  assert.equal(h.approved, false);
});

test("чужая учётная запись не может отправить очередь другого сотрудника, даже если она администратор", async () => {
  for (const user of [otherEmployee, admin]) {
    const driver = coll.memoryDriver();
    await assert.rejects(submit(driver, user, creates([piece("foreign")])), rejectsWith(403));
    assert.deepEqual(await read(driver), []);
  }
});

test("чужой уже занятый id не подтверждается как свой и отклоняет всю пачку", async () => {
  for (const user of [employee, { ...employee, role: "admin" }]) {
    const driver = coll.memoryDriver();
    await submit(driver, otherEmployee, creates([piece("occupied", { employeeId: otherEmployee.id })]));
    const before = await read(driver);
    await assert.rejects(submit(driver, user, creates([piece("valid-new"), piece("occupied")])), rejectsWith(403));
    assert.deepEqual(await read(driver), before);
  }
});

test("некорректная запись отклоняет всю createOnly пачку без частичного сохранения", async () => {
  for (const invalid of [piece("invalid", { qty: 0 }), { id: "invalid", employeeId: employee.id, type: "hour", hours: 0 }]) {
    const driver = coll.memoryDriver();
    await assert.rejects(submit(driver, employee, creates([piece("valid"), invalid])), rejectsWith(400));
    assert.deepEqual(await read(driver), []);
  }
});

test("createOnly запрещает replace, object, другой keyField, patch и remove для любой роли", async () => {
  const invalid = [
    { createOnly: true, kind: "replace", value: [] },
    { createOnly: true, kind: "object", set: {} },
    { ...creates([piece("new")]), keyField: "employeeId" },
    { ...creates([]), patch: [{ id: "kept", set: { qty: 100 } }] },
    { ...creates([]), remove: ["kept"] },
    { ...creates([]), upsert: {} },
    { ...creates([]), patch: null },
  ];
  for (const user of [employee, { ...employee, role: "admin" }]) {
    for (const ops of invalid) {
      const driver = coll.memoryDriver();
      await submit(driver, employee, creates([piece("kept")]));
      const before = await read(driver);
      await assert.rejects(submit(driver, user, ops), rejectsWith(400));
      assert.deepEqual(await read(driver), before);
    }
  }
});

test("неверный флаг createOnly и использование для другого раздела отклоняются", async () => {
  for (const flag of [false, null, "true", 1, {}, []]) {
    const driver = coll.memoryDriver();
    await assert.rejects(submit(driver, admin, { ...creates([]), createOnly: flag }), rejectsWith(400));
    assert.deepEqual(await read(driver), []);
  }
  await assert.rejects(access.guardWrite("users", creates([]), [], admin, context), rejectsWith(400));
});

test("повторные id внутри пачки отклоняются, включая одинаковый payload и строковый/числовой id", async () => {
  for (const items of [
    [piece("duplicate"), piece("duplicate")],
    [piece("duplicate"), piece("duplicate", { qty: 9 })],
    [piece(1), piece("1")],
  ]) {
    const driver = coll.memoryDriver();
    await assert.rejects(submit(driver, employee, creates(items)), rejectsWith(400));
    assert.deepEqual(await read(driver), []);
  }
});

test("обычные административные изменения без createOnly сохраняют прежние возможности", async () => {
  const driver = coll.memoryDriver();
  await submit(driver, employee, creates([piece("entry-1")]));
  const replacement = piece("entry-1", { qty: 30, unitPrice: 42, productName: "Исправлено" });
  await submit(driver, admin, { kind: "array", keyField: "id", upsert: [{ item: replacement }] });
  assert.deepEqual(await read(driver), [replacement]);
  await submit(driver, admin, { kind: "array", keyField: "id", patch: [{ id: "entry-1", set: { qty: 31 } }] });
  assert.equal((await read(driver))[0].qty, 31);
  await submit(driver, admin, { kind: "array", keyField: "id", remove: ["entry-1"] });
  assert.deepEqual(await read(driver), []);
});

test("обычная запись сотрудника без createOnly по-прежнему не позволяет исправлять расценку", async () => {
  const driver = coll.memoryDriver();
  await submit(driver, employee, creates([piece("entry-1")]));
  const before = await read(driver);
  await assert.rejects(submit(driver, employee, {
    kind: "array", keyField: "id", patch: [{ id: "entry-1", set: { unitPrice: 1234 } }],
  }), rejectsWith(403));
  assert.deepEqual(await read(driver), before);
});

test("createOnly сохраняет исправления при повторе и в старом KV пути", async () => {
  const current = [piece("entry-1", { unitPrice: 25, qty: 50, deletedAt: 2000, deletedBy: "Администратор" })];
  const guarded = await access.guardWrite("entries", creates([piece("entry-1")]), current, { ...employee, role: "admin" }, context);
  assert.deepEqual(applyOps(current, guarded, access.MERGE_RULES.entries), current);
});
