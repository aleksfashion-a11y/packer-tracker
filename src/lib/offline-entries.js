// Новые записи работы хранятся на устройстве до подтверждения сервера.
// Формат прежней очереди сохранён: массив самих записей, владелец — employeeId.
export const OFFLINE_QUEUE_KEY = "offlinePendingEntries";

const idOf = (value) => (typeof value === "string" && value.trim()) ||
  (typeof value === "number" && Number.isFinite(value)) ? String(value) : null;
const signature = (entry) => JSON.stringify(entry);
const tokenOf = (entry) => JSON.stringify([String(entry.employeeId), String(entry.id)]);
const sameContext = (a, b) => a.userId === b.userId && a.epoch === b.epoch;

export function isRetryableEntryError(error) {
  const status = error && error.status;
  return typeof status !== "number" || status === 0 || status === 408 ||
    status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export function createEntriesQueue({ storage, send, getContext, isOnline = () => true, onChange = () => {} }) {
  let flight = null;
  let sendingUserId = null;
  const blocked = new Map();
  const errors = new Map();
  const storageFailures = new Map();
  const context = () => {
    const value = getContext() || {};
    return { userId: idOf(value.userId), epoch: value.epoch };
  };
  const notify = (type = "status") => { try { onChange({ type }); } catch (e) { /* состояние очереди уже сохранено */ } };
  const localError = (action, cause) => Object.assign(new Error(
    action === "read"
      ? "Не удалось прочитать ожидающие записи на устройстве. Не очищайте данные браузера."
      : "Не удалось сохранить запись на устройстве. Освободите место и повторите ввод."
  ), { queueStorageError: true, cause });

  function read() {
    try {
      const raw = storage.getItem(OFFLINE_QUEUE_KEY);
      const rows = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(rows)) throw new Error("Ожидался массив записей");
      const known = new Map();
      for (const entry of rows) {
        if (!entry || typeof entry !== "object" || !idOf(entry.id) || !idOf(entry.employeeId)) {
          throw new Error("Повреждённая запись в очереди");
        }
        const key = String(entry.id);
        const value = signature(entry);
        if (known.has(key) && known.get(key) !== value) throw new Error("Разные записи с одним ID");
        known.set(key, value);
      }
      return rows;
    } catch (cause) { throw localError("read", cause); }
  }

  function write(rows, owner) {
    try {
      storage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(rows));
      storageFailures.delete(owner);
    } catch (cause) {
      const error = localError("write", cause);
      storageFailures.set(owner, error.message);
      throw error;
    }
  }

  function entriesFor(userId) {
    const owner = idOf(userId);
    if (!owner) return [];
    const seen = new Set();
    return read().filter((entry) => {
      const id = String(entry.id);
      if (String(entry.employeeId) !== owner || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  function enqueue(entry) {
    const owner = context().userId;
    if (!owner || !entry || !idOf(entry.id) || String(entry.employeeId) !== owner) {
      throw new Error("Войдите под своей учётной записью перед сохранением работы");
    }
    const rows = read();
    const copy = JSON.parse(signature(entry));
    const existing = rows.find((row) => String(row.id) === String(copy.id));
    if (existing && signature(existing) !== signature(copy)) throw new Error("Запись с этим ID уже ожидает отправки");
    if (!existing) write([...rows, copy], owner);
    notify("enqueue");
    return copy;
  }

  function snapshot(userId) {
    const owner = idOf(userId);
    try {
      const rows = entriesFor(owner);
      const failures = rows.map((row) => blocked.get(tokenOf(row))).filter(Boolean);
      return {
        count: rows.length, blockedCount: failures.length,
        sending: !!owner && sendingUserId === owner,
        error: failures.length ? failures[0].message : (errors.get(owner) || ""),
        storageError: storageFailures.get(owner) || "",
      };
    } catch (error) {
      return { count: 0, blockedCount: 0, sending: false, error: error.message, storageError: error.message };
    }
  }

  function merge(rows, userId) {
    const result = Array.isArray(rows) ? [...rows] : [];
    const known = new Set(result.map((entry) => String(entry.id)));
    for (const entry of entriesFor(userId)) {
      if (!known.has(String(entry.id))) {
        result.push(entry);
        known.add(String(entry.id));
      }
    }
    return result;
  }

  const has = (id, userId) => entriesFor(userId).some((entry) => String(entry.id) === String(id));
  const statusFor = (id, userId) => {
    const entry = entriesFor(userId).find((row) => String(row.id) === String(id));
    const failure = entry && blocked.get(tokenOf(entry));
    return { pending: !!entry, blocked: !!failure, error: failure ? failure.message : "" };
  };

  function flush({ retryBlocked = false } = {}) {
    if (flight) return flight;
    const started = context();
    const result = { ...started, sentIds: [], status: "idle" };
    if (!started.userId || !isOnline()) return Promise.resolve(result);
    // Запуск переносится в microtask: flight установлен до любых callbacks/запросов.
    flight = Promise.resolve().then(async () => {
      let pending;
      try { pending = entriesFor(started.userId); }
      catch (error) { return { ...result, status: "storage-error", error: error.message }; }
      if (retryBlocked) for (const entry of pending) blocked.delete(tokenOf(entry));
      const batch = pending.filter((entry) => !blocked.has(tokenOf(entry))).slice(0, 50);
      if (!batch.length) return { ...result, status: pending.length ? "blocked" : "idle" };
      sendingUserId = started.userId;
      errors.delete(started.userId);
      notify();
      for (const entry of batch) {
        if (!sameContext(started, context())) return { ...result, status: "stale" };
        if (!isOnline()) return { ...result, status: "queued" };
        try {
          // Другой завершившийся запрос/вкладка уже могли подтвердить запись.
          if (!read().some((row) => tokenOf(row) === tokenOf(entry) && signature(row) === signature(entry))) continue;
          const response = await send(JSON.parse(signature(entry)));
          if (!response || response.ok !== true) throw new Error("Сервер не подтвердил сохранение записи");
        } catch (error) {
          if (error && error.queueStorageError) return { ...result, status: "storage-error", error: error.message };
          if (!sameContext(started, context()) || (error && error.sessionChanged)) return { ...result, status: "stale" };
          const message = (error && error.message) || "Нет связи с сервером";
          errors.set(started.userId, message);
          if (error && error.status === 401) return { ...result, status: "auth", error: message };
          if (isRetryableEntryError(error)) return { ...result, status: "queued", error: message };
          blocked.set(tokenOf(entry), { message });
          notify();
          continue; // отказ одной записи не останавливает остальные
        }
        try {
          // Читаем актуальную очередь после await: добавленные во время запроса
          // записи и другой payload с тем же ID не должны исчезнуть.
          const remaining = read().filter((row) => tokenOf(row) !== tokenOf(entry) || signature(row) !== signature(entry));
          write(remaining, started.userId);
        } catch (error) {
          const message = "Сервер принял запись, но не удалось обновить очередь на устройстве. Повтор будет безопасным.";
          storageFailures.set(started.userId, message);
          return { ...result, status: "storage-error", error: message };
        }
        result.sentIds.push(entry.id);
        blocked.delete(tokenOf(entry));
        notify("acknowledged");
      }
      if (!sameContext(started, context())) return { ...result, status: "stale" };
      const state = snapshot(started.userId);
      return { ...result, status: state.storageError ? "storage-error" : state.blockedCount ? "blocked" : state.count ? "queued" : "saved" };
    }).then((result) => {
      if (result.status === "storage-error" && result.error) errors.set(started.userId, result.error);
      return result;
    }).finally(() => {
      flight = null;
      sendingUserId = null;
      notify();
    });
    return flight;
  }

  return { enqueue, entriesFor, snapshot, merge, has, statusFor, flush };
}
