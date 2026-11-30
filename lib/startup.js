// Повторяем только запуск хранилища. Обычные записи повторять здесь нельзя:
// при обрыве ответа операция уже могла сохраниться (например, списание остатка).
const TRANSIENT_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE",
  "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
  "57P01", "57P02", "57P03", "53300", "40001", "40P01", "55P03",
]);

function isTransientStorageError(error, seen = new Set()) {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  const code = String(error.code || "");
  if (TRANSIENT_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code)) return true;
  if (Array.isArray(error.errors) && error.errors.length) {
    return error.errors.every((e) => isTransientStorageError(e, new Set(seen)));
  }
  if (error.cause && isTransientStorageError(error.cause, seen)) return true;
  // pg/pg-pool иногда сообщают о потере соединения без поля code.
  return /^(?:Connection terminated(?: unexpectedly| due to connection timeout)?|Connection ended unexpectedly|timeout exceeded when trying to connect|Connection timeout|Client has encountered a connection error and is not queryable)$/i.test(String(error.message || ""));
}

function startWithRetry(task, options = {}) {
  const wait = options.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log || ((message) => console.error(message));
  let status = "starting";
  let attempt = 0;
  // Один и тот же Promise передаётся API и фоновым задачам. Временная ошибка
  // не отклоняет его навсегда: новая попытка выполняется внутри этой цепочки.
  const ready = Promise.resolve().then(async () => {
    for (;;) {
      attempt++;
      try {
        await task();
        status = "ready";
        return;
      } catch (e) {
        if (!isTransientStorageError(e)) {
          status = "failed";
          log("❌ ХРАНИЛИЩЕ НЕДОСТУПНО: " + e.message + " (нужно проверить причину в настройках или данных)");
          throw e;
        }
        status = "retrying";
        const delay = Math.min(30000, 5000 * Math.pow(2, Math.min(attempt - 1, 3)));
        log(`⚠️ Хранилище пока недоступно: ${e.message}. Повтор подключения через ${delay / 1000} сек. (попытка ${attempt})`);
        await wait(delay);
      }
    }
  });
  // Ошибка конфигурации остаётся доступна потребителям ready, но не вызывает
  // unhandledRejection, если в этот момент ещё никто не ждёт готовности.
  ready.catch(() => {});
  return { ready, get status() { return status; } };
}

module.exports = { startWithRetry, isTransientStorageError };
