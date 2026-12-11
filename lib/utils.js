const BEIJING_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

let beforeFetchHook = null;

export function setBeforeFetchHook(fn) {
  beforeFetchHook = typeof fn === 'function' ? fn : null;
}

export async function runBeforeFetchHook() {
  if (beforeFetchHook) {
    await beforeFetchHook();
  }
}

export function beijingDateStr(ts = Date.now()) {
  return BEIJING_DATE_FMT.format(new Date(ts));
}

export function buildFetchSignal(callerSignal, timeoutMs = 15_000) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

export async function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('The operation was aborted.', 'AbortError');
  }
  const { promise: abortPromise, reject } = Promise.withResolvers();
  const onAbort = () => {
    reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException('The operation was aborted.', 'AbortError')
    );
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeImageUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const normalized = String(rawUrl).trim().replace(/^\/\//, 'https://').replace(/^http:\/\//i, 'https://');
    const u = new URL(normalized);
    return u.protocol === 'https:' ? u.href : '';
  } catch {
    return '';
  }
}
