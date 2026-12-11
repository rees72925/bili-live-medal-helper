import { STORAGE_KEYS } from '../lib/constants.js';
import {
  DAY_MS,
  formatDateParts,
  getGlobalSettings,
  withStorageLock,
} from './storage.js';

export const MAX_ROOM_LOGS = 60;
const LOG_FLUSH_DEBOUNCE_MS = 2000;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

const logsByDate = new Map(); // YYYY-MM-DD -> LogEntry[] (newest first)
const dirtyDates = new Set();
const removedDatesPending = new Set();

let datesIndexDirty = false;
let legacyKeyNeedsRemoval = false;
let logsLoaded = false;
let logsLoadPromise = null;
let logFlushTimer = null;
let logSeq = 0;
let logRev = 0;

function bucketKeyForDate(dateStr) {
  return `${STORAGE_KEYS.LOG_BUCKET_PREFIX}${dateStr}`;
}

function getSortedDatesDesc() {
  return Array.from(logsByDate.keys()).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

function mergeEntriesNewestFirst(existing = [], incoming = []) {
  const merged = [...existing, ...incoming];
  if (merged.length <= 1) return merged;
  const seen = new Set();
  return merged
    .filter((item) => {
      if (!item) return false;
      const key = item.id || `${item.ts}-${item.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
}

export function isLogsLoaded() {
  return logsLoaded;
}

export function getLogSummary() {
  const dates = getSortedDatesDesc();
  let count = 0;
  let latestId = '';
  for (const dateStr of dates) {
    const bucket = logsByDate.get(dateStr) || [];
    if (!latestId && bucket.length > 0) {
      latestId = String(bucket[0].id || '');
    }
    count += bucket.length;
  }
  return {
    count,
    dayCount: dates.length,
    logRev,
    latestId,
  };
}

export function getPersistentLogs() {
  const dates = getSortedDatesDesc();
  const out = [];
  for (const dateStr of dates) {
    const bucket = logsByDate.get(dateStr);
    if (bucket && bucket.length > 0) {
      out.push(...bucket);
    }
  }
  return out;
}

export function pruneLogsInMemory(retentionDays = 7) {
  const days = Math.max(1, Number(retentionDays || 7));
  const cutoffTs = Date.now() - days * DAY_MS;
  const cutoffDateStr = formatDateParts(cutoffTs).date;
  let removed = 0;

  for (const [dateStr, bucket] of Array.from(logsByDate.entries())) {
    if (dateStr < cutoffDateStr) {
      removed += bucket.length;
      logsByDate.delete(dateStr);
      dirtyDates.delete(dateStr);
      removedDatesPending.add(dateStr);
      datesIndexDirty = true;
    } else if (dateStr === cutoffDateStr) {
      const before = bucket.length;
      const filtered = bucket.filter((entry) => {
        const ts = Number(entry?.ts || 0);
        return ts === 0 || ts >= cutoffTs;
      });
      if (filtered.length !== before) {
        removed += before - filtered.length;
        if (filtered.length === 0) {
          logsByDate.delete(dateStr);
          dirtyDates.delete(dateStr);
          removedDatesPending.add(dateStr);
          datesIndexDirty = true;
        } else {
          logsByDate.set(dateStr, filtered);
          dirtyDates.add(dateStr);
        }
      }
    }
  }

  if (removed > 0) {
    logRev += 1;
  }
  return removed;
}

async function persistDirtyBucketsLocked() {
  const toSet = {};
  const toRemove = [];

  for (const dateStr of Array.from(dirtyDates)) {
    const bucket = logsByDate.get(dateStr);
    if (bucket && bucket.length > 0) {
      toSet[bucketKeyForDate(dateStr)] = bucket;
    } else {
      logsByDate.delete(dateStr);
      removedDatesPending.add(dateStr);
      datesIndexDirty = true;
    }
  }

  for (const dateStr of Array.from(removedDatesPending)) {
    if (!logsByDate.has(dateStr)) {
      toRemove.push(bucketKeyForDate(dateStr));
    }
  }

  if (legacyKeyNeedsRemoval) {
    toRemove.push(STORAGE_KEYS.LOGS);
  }

  if (datesIndexDirty || removedDatesPending.size > 0 || legacyKeyNeedsRemoval) {
    const datesDesc = getSortedDatesDesc();
    if (datesDesc.length > 0) {
      toSet[STORAGE_KEYS.LOG_DATES] = datesDesc;
    } else {
      toRemove.push(STORAGE_KEYS.LOG_DATES);
    }
  }

  if (Object.keys(toSet).length > 0) {
    await chrome.storage.local.set(toSet);
  }
  if (toRemove.length > 0) {
    await chrome.storage.local.remove(toRemove);
  }

  dirtyDates.clear();
  removedDatesPending.clear();
  datesIndexDirty = false;
  legacyKeyNeedsRemoval = false;
}

export async function ensureLogsLoaded(onLoaded) {
  if (logsLoaded) return getPersistentLogs();
  if (logsLoadPromise) return logsLoadPromise;

  logsLoadPromise = (async () => {
    try {
      const [metaData, settings] = await Promise.all([
        chrome.storage.local.get([
          STORAGE_KEYS.LOG_DATES,
          STORAGE_KEYS.LOGS,
          STORAGE_KEYS.PATROL_META,
        ]),
        getGlobalSettings(),
      ]);

      const storedDates = Array.isArray(metaData[STORAGE_KEYS.LOG_DATES])
        ? metaData[STORAGE_KEYS.LOG_DATES].filter((d) => typeof d === 'string' && DATE_KEY_RE.test(d))
        : [];

      if (storedDates.length > 0) {
        const bucketKeys = storedDates.map(bucketKeyForDate);
        const bucketsData = await chrome.storage.local.get(bucketKeys);
        for (const dateStr of storedDates) {
          const rawBucket = bucketsData[bucketKeyForDate(dateStr)];
          if (!Array.isArray(rawBucket) || rawBucket.length === 0) {
            removedDatesPending.add(dateStr);
            datesIndexDirty = true;
            continue;
          }
          const existing = logsByDate.get(dateStr) || [];
          const merged = existing.length > 0 ? mergeEntriesNewestFirst(existing, rawBucket) : rawBucket;
          logsByDate.set(dateStr, merged);
          if (existing.length > 0) {
            dirtyDates.add(dateStr);
          }
        }
      }

      // 兼容旧版本单 key 存储：按日期拆分并迁移到分桶，随后删除旧 key
      if (Object.hasOwn(metaData, STORAGE_KEYS.LOGS)) {
        legacyKeyNeedsRemoval = true;
        const legacyLogs = Array.isArray(metaData[STORAGE_KEYS.LOGS])
          ? metaData[STORAGE_KEYS.LOGS]
          : [];
        if (legacyLogs.length > 0) {
          const grouped = new Map();
          for (const entry of legacyLogs) {
            if (!entry) continue;
            const dateStr =
              typeof entry.date === 'string' && DATE_KEY_RE.test(entry.date)
                ? entry.date
                : formatDateParts(Number(entry.ts || Date.now())).date;
            if (!grouped.has(dateStr)) grouped.set(dateStr, []);
            grouped.get(dateStr).push(entry);
          }
          for (const [dateStr, entries] of grouped.entries()) {
            const existing = logsByDate.get(dateStr) || [];
            logsByDate.set(dateStr, mergeEntriesNewestFirst(existing, entries));
            dirtyDates.add(dateStr);
            removedDatesPending.delete(dateStr);
          }
          datesIndexDirty = true;
        }
      }

      pruneLogsInMemory(settings.logRetentionDays);

      if (
        dirtyDates.size > 0 ||
        removedDatesPending.size > 0 ||
        datesIndexDirty ||
        legacyKeyNeedsRemoval
      ) {
        await withStorageLock(STORAGE_KEYS.LOGS, () => persistDirtyBucketsLocked());
      }

      logsLoaded = true;
      logRev += 1;

      if (typeof onLoaded === 'function') {
        onLoaded(metaData[STORAGE_KEYS.PATROL_META] || null);
      }
      return getPersistentLogs();
    } finally {
      logsLoadPromise = null;
    }
  })();

  return logsLoadPromise;
}

export function getRoomLogsFromStore(roomId) {
  const id = Number(roomId);
  const out = [];
  for (const dateStr of getSortedDatesDesc()) {
    const bucket = logsByDate.get(dateStr);
    if (!bucket) continue;
    for (const entry of bucket) {
      if (Number(entry.roomId) === id) {
        out.push(entry);
        if (out.length >= MAX_ROOM_LOGS) {
          return out;
        }
      }
    }
  }
  return out;
}

export async function flushLogsNow() {
  if (logFlushTimer) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  await ensureLogsLoaded();
  return withStorageLock(STORAGE_KEYS.LOGS, async () => {
    const settings = await getGlobalSettings();
    pruneLogsInMemory(settings.logRetentionDays);
    if (
      dirtyDates.size > 0 ||
      removedDatesPending.size > 0 ||
      datesIndexDirty ||
      legacyKeyNeedsRemoval
    ) {
      await persistDirtyBucketsLocked();
    }
  });
}

function scheduleFlushLogs() {
  if (logFlushTimer) return;
  logFlushTimer = setTimeout(() => {
    logFlushTimer = null;
    flushLogsNow().catch(() => {});
  }, LOG_FLUSH_DEBOUNCE_MS);
}

export function createLogEntry({ text, level = 'info', roomId = null, anchorName = '' }) {
  const ts = Date.now();
  const parts = formatDateParts(ts);
  logSeq += 1;
  return {
    id: `${ts}-${logSeq}`,
    ts,
    date: parts.date,
    monthDay: parts.monthDay,
    time: parts.time,
    level,
    roomId: roomId != null ? Number(roomId) : null,
    anchorName: anchorName || '',
    text: String(text || ''),
  };
}

export function appendGlobalLog(text, level = 'info', roomId = null, anchorName = '') {
  const entry = createLogEntry({ text, level, roomId, anchorName });
  const dateStr = entry.date;
  let bucket = logsByDate.get(dateStr);
  if (!bucket) {
    bucket = [];
    logsByDate.set(dateStr, bucket);
    datesIndexDirty = true;
    removedDatesPending.delete(dateStr);
  }
  bucket.unshift(entry);
  dirtyDates.add(dateStr);
  logRev += 1;
  scheduleFlushLogs();
  return entry;
}

export async function clearAllLogs() {
  await ensureLogsLoaded();
  return withStorageLock(STORAGE_KEYS.LOGS, async () => {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    const data = await chrome.storage.local.get(STORAGE_KEYS.LOG_DATES);
    const storedDates = Array.isArray(data[STORAGE_KEYS.LOG_DATES]) ? data[STORAGE_KEYS.LOG_DATES] : [];
    const dateSet = new Set([...logsByDate.keys(), ...storedDates]);
    const keysToRemove = [
      STORAGE_KEYS.LOGS,
      STORAGE_KEYS.LOG_DATES,
      ...Array.from(dateSet)
        .filter((d) => typeof d === 'string' && DATE_KEY_RE.test(d))
        .map(bucketKeyForDate),
    ];

    logsByDate.clear();
    dirtyDates.clear();
    removedDatesPending.clear();
    datesIndexDirty = false;
    legacyKeyNeedsRemoval = false;
    logRev += 1;

    await chrome.storage.local.remove(keysToRemove);
  });
}

export async function pruneLogsNow() {
  await ensureLogsLoaded();
  return withStorageLock(STORAGE_KEYS.LOGS, async () => {
    const settings = await getGlobalSettings();
    const removed = pruneLogsInMemory(settings.logRetentionDays);
    if (
      dirtyDates.size > 0 ||
      removedDatesPending.size > 0 ||
      datesIndexDirty ||
      legacyKeyNeedsRemoval
    ) {
      await persistDirtyBucketsLocked();
    }
    const summary = getLogSummary();
    return {
      removed,
      remaining: summary.count,
      dayCount: summary.dayCount,
    };
  });
}

export async function getStorageStats() {
  if (
    dirtyDates.size > 0 ||
    removedDatesPending.size > 0 ||
    datesIndexDirty ||
    legacyKeyNeedsRemoval
  ) {
    await flushLogsNow();
  } else {
    await ensureLogsLoaded();
  }

  const dates = getSortedDatesDesc();
  const logKeys = [STORAGE_KEYS.LOG_DATES, ...dates.map(bucketKeyForDate)];
  let logBytes = 0;
  let totalBytes = 0;

  if (typeof chrome.storage.local.getBytesInUse === 'function') {
    [logBytes, totalBytes] = await Promise.all([
      chrome.storage.local.getBytesInUse(logKeys),
      chrome.storage.local.getBytesInUse(null),
    ]);
  }

  const summary = getLogSummary();
  return {
    logBytes: Number(logBytes || 0),
    totalBytes: Number(totalBytes || 0),
    quotaBytes: Number(chrome.storage.local.QUOTA_BYTES || 10 * 1024 * 1024),
    logCount: summary.count,
    dayCount: summary.dayCount,
  };
}
