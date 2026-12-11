import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_ROOM_CONFIG,
  STORAGE_KEYS,
} from '../lib/constants.js';
import { beijingDateStr } from '../lib/utils.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MEDAL_SYNC_STALE_MS = 20 * 60 * 1000;

const storageLocks = new Map();

/**
 * 基于 async/await 的按键串行互斥锁，防止对同一 storage key 的并发读-改-写互相覆盖
 */
export async function withStorageLock(lockName, fn) {
  const prev = storageLocks.get(lockName) || Promise.resolve();
  const { promise: gate, resolve: release } = Promise.withResolvers();
  storageLocks.set(lockName, gate);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (storageLocks.get(lockName) === gate) {
      storageLocks.delete(lockName);
    }
  }
}

export function formatDateParts(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const time = [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
  return {
    date: `${y}-${m}-${day}`,
    monthDay: `${m}-${day}`,
    time,
  };
}

// B 站粉丝团每日任务按北京时间 (UTC+8) 00:00 重置
export function todayDateStr(ts = Date.now()) {
  return beijingDateStr(ts);
}

export function clampNum(val, min, max, fallback) {
  if (val === '' || val === null || val === undefined) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

const VALID_EMOTICON_LIVE_MODES = new Set(['live_only', 'offline_only', 'anytime']);
const VALID_LIKE_BATCH_SIZES = [10, 15, 30];

export function normalizeLikeBatchSize(val, fallback = DEFAULT_GLOBAL_SETTINGS.likeBatchSize) {
  const safeFallback = VALID_LIKE_BATCH_SIZES.includes(Number(fallback))
    ? Number(fallback)
    : DEFAULT_GLOBAL_SETTINGS.likeBatchSize;
  if (val === '' || val === null || val === undefined) return safeFallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return safeFallback;
  let best = VALID_LIKE_BATCH_SIZES[0];
  let bestDiff = Math.abs(n - best);
  for (const opt of VALID_LIKE_BATCH_SIZES) {
    const diff = Math.abs(n - opt);
    if (diff < bestDiff) {
      best = opt;
      bestDiff = diff;
    }
  }
  return best;
}

function normalizeGlobalSettings(raw = {}) {
  const merged = {
    ...DEFAULT_GLOBAL_SETTINGS,
    ...(raw || {}),
  };
  if (!VALID_EMOTICON_LIVE_MODES.has(raw?.emoticonLiveMode)) {
    merged.emoticonLiveMode = raw?.skipOffline === false ? 'anytime' : DEFAULT_GLOBAL_SETTINGS.emoticonLiveMode;
  }
  merged.likeBatchSize = normalizeLikeBatchSize(merged.likeBatchSize, DEFAULT_GLOBAL_SETTINGS.likeBatchSize);
  merged.logVerboseProcess = Boolean(merged.logVerboseProcess);
  delete merged.skipOffline;
  delete merged.logMaxEntries;
  return merged;
}

export async function getGlobalSettings() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.GLOBAL_SETTINGS);
  return normalizeGlobalSettings(data[STORAGE_KEYS.GLOBAL_SETTINGS]);
}

export async function updateGlobalSettingsAtomic(partial) {
  return withStorageLock(STORAGE_KEYS.GLOBAL_SETTINGS, async () => {
    const current = await getGlobalSettings();
    const pick = (key) => (Object.hasOwn(partial, key) ? partial[key] : current[key]);
    const rawEmoMode = pick('emoticonLiveMode');
    const emoticonLiveMode = VALID_EMOTICON_LIVE_MODES.has(rawEmoMode)
      ? rawEmoMode
      : current.emoticonLiveMode;
    const next = normalizeGlobalSettings({
      ...current,
      ...partial,
      emoticonLiveMode,
      patrolIntervalMin: clampNum(
        pick('patrolIntervalMin'),
        1,
        120,
        current.patrolIntervalMin ?? DEFAULT_GLOBAL_SETTINGS.patrolIntervalMin
      ),
      betweenRoomDelaySec: clampNum(
        pick('betweenRoomDelaySec'),
        1,
        60,
        current.betweenRoomDelaySec ?? DEFAULT_GLOBAL_SETTINGS.betweenRoomDelaySec
      ),
      likeBatchSize: normalizeLikeBatchSize(
        pick('likeBatchSize'),
        current.likeBatchSize ?? DEFAULT_GLOBAL_SETTINGS.likeBatchSize
      ),
      likeIntervalSec: clampNum(
        pick('likeIntervalSec'),
        1,
        120,
        current.likeIntervalSec ?? DEFAULT_GLOBAL_SETTINGS.likeIntervalSec
      ),
      emoticonIntervalSec: clampNum(
        pick('emoticonIntervalSec'),
        2,
        180,
        current.emoticonIntervalSec ?? DEFAULT_GLOBAL_SETTINGS.emoticonIntervalSec
      ),
      randomJitterSec: clampNum(
        pick('randomJitterSec'),
        0,
        15,
        current.randomJitterSec ?? DEFAULT_GLOBAL_SETTINGS.randomJitterSec
      ),
      manualLikeCount: clampNum(
        pick('manualLikeCount'),
        0,
        1000,
        current.manualLikeCount ?? DEFAULT_GLOBAL_SETTINGS.manualLikeCount
      ),
      manualEmoticonCount: clampNum(
        pick('manualEmoticonCount'),
        0,
        200,
        current.manualEmoticonCount ?? DEFAULT_GLOBAL_SETTINGS.manualEmoticonCount
      ),
      logRetentionDays: clampNum(
        pick('logRetentionDays'),
        1,
        90,
        current.logRetentionDays ?? DEFAULT_GLOBAL_SETTINGS.logRetentionDays
      ),
      logVerboseProcess: Boolean(pick('logVerboseProcess')),
    });
    await chrome.storage.local.set({ [STORAGE_KEYS.GLOBAL_SETTINGS]: next });
    return { current, next };
  });
}

export async function getAllRoomConfigs() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.ROOM_CONFIGS);
  return data[STORAGE_KEYS.ROOM_CONFIGS] || {};
}

export async function getRoomConfig(roomId) {
  const all = await getAllRoomConfigs();
  return {
    ...DEFAULT_ROOM_CONFIG,
    ...(all[String(roomId)] || {}),
  };
}

export async function saveRoomConfigAtomic(roomId, partial) {
  return withStorageLock(STORAGE_KEYS.ROOM_CONFIGS, async () => {
    const all = await getAllRoomConfigs();
    const key = String(roomId);
    const current = {
      ...DEFAULT_ROOM_CONFIG,
      ...(all[key] || {}),
    };
    const next = {
      ...current,
      ...partial,
    };
    all[key] = next;
    await chrome.storage.local.set({ [STORAGE_KEYS.ROOM_CONFIGS]: all });
    return next;
  });
}

export async function getTaskStreamers() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.TASK_STREAMERS);
  return Array.isArray(data[STORAGE_KEYS.TASK_STREAMERS])
    ? data[STORAGE_KEYS.TASK_STREAMERS]
    : [];
}

/**
 * 串行原子更新 TASK_STREAMERS，避免巡检/刷新网络耗时期间的并发写回覆盖用户刚刚增删的主播
 */
export async function updateTaskStreamersAtomic(mutator) {
  return withStorageLock(STORAGE_KEYS.TASK_STREAMERS, async () => {
    const current = await getTaskStreamers();
    const next = await mutator(current);
    if (Array.isArray(next)) {
      await chrome.storage.local.set({ [STORAGE_KEYS.TASK_STREAMERS]: next });
      return next;
    }
    return current;
  });
}

export async function readOrResetDailyRecords(onDayRolled) {
  return withStorageLock(STORAGE_KEYS.DAILY_RECORDS, async () => {
    const today = todayDateStr();
    const data = await chrome.storage.local.get(STORAGE_KEYS.DAILY_RECORDS);
    const rec = data[STORAGE_KEYS.DAILY_RECORDS];
    if (!rec || rec.date !== today) {
      const fresh = { date: today, totalLikesSent: 0, rooms: {} };
      await chrome.storage.local.set({ [STORAGE_KEYS.DAILY_RECORDS]: fresh });
      if (typeof onDayRolled === 'function') {
        await onDayRolled(rec?.date || '', today);
      }
      return fresh;
    }
    return {
      ...rec,
      totalLikesSent: Number(rec.totalLikesSent || 0),
      rooms: rec.rooms || {},
    };
  });
}

export function isRoomFullyDoneRec(entry) {
  return Boolean(entry && entry.completedAt);
}

async function mutateDailyRecords(onDayRolled, mutator) {
  return withStorageLock(STORAGE_KEYS.DAILY_RECORDS, async () => {
    const today = todayDateStr();
    const data = await chrome.storage.local.get(STORAGE_KEYS.DAILY_RECORDS);
    let rec = data[STORAGE_KEYS.DAILY_RECORDS];
    if (!rec || rec.date !== today) {
      const prevDate = rec?.date || '';
      rec = { date: today, totalLikesSent: 0, rooms: {} };
      await chrome.storage.local.set({ [STORAGE_KEYS.DAILY_RECORDS]: rec });
      if (typeof onDayRolled === 'function') {
        await onDayRolled(prevDate, today);
      }
    } else {
      rec.totalLikesSent = Number(rec.totalLikesSent || 0);
      rec.rooms = rec.rooms || {};
    }
    const dirty = mutator(rec);
    if (dirty) {
      await chrome.storage.local.set({ [STORAGE_KEYS.DAILY_RECORDS]: rec });
    }
    return rec;
  });
}

export async function addDailyLikesSent(delta, onDayRolled) {
  const add = Math.max(0, Math.floor(Number(delta || 0)));
  if (!add) return readOrResetDailyRecords(onDayRolled);
  return mutateDailyRecords(onDayRolled, (rec) => {
    rec.totalLikesSent = Number(rec.totalLikesSent || 0) + add;
    return true;
  });
}

export async function markRoomDoneToday(roomId, summary = '今日已完成', onDayRolled) {
  const key = String(roomId);
  return mutateDailyRecords(onDayRolled, (rec) => {
    rec.rooms[key] = {
      ...(rec.rooms[key] || {}),
      completedAt: Date.now(),
      summary,
    };
    return true;
  });
}

export async function updateRoomDailyProgress(roomId, patch = {}, onDayRolled) {
  const key = String(roomId);
  return mutateDailyRecords(onDayRolled, (rec) => {
    const prev = rec.rooms[key] || {};
    rec.rooms[key] = {
      ...prev,
      ...patch,
      completedAt: prev.completedAt || 0,
    };
    return true;
  });
}

export async function clearRoomEmoticonDailyFlags(roomId, onDayRolled) {
  const key = String(roomId);
  return mutateDailyRecords(onDayRolled, (rec) => {
    const entry = rec.rooms[key];
    if (!entry) return false;
    const next = {
      ...entry,
      emoticonsDone: false,
      emoticonNoAvailable: false,
    };
    delete next.completedAt;
    delete next.summary;
    if (!next.likesDone) {
      delete rec.rooms[key];
    } else {
      rec.rooms[key] = next;
    }
    return true;
  });
}

export async function unmarkRoomDoneToday(roomId, onDayRolled) {
  const key = String(roomId);
  return mutateDailyRecords(onDayRolled, (rec) => {
    const entry = rec.rooms[key];
    if (!entry) return false;
    const next = { ...entry };
    delete next.completedAt;
    delete next.summary;
    if (!next.likesDone && !next.emoticonsDone && !next.emoticonNoAvailable) {
      delete rec.rooms[key];
    } else {
      rec.rooms[key] = next;
    }
    return true;
  });
}

export async function clearDailyDoneRecordsStorage({ resetLikes = false } = {}) {
  return withStorageLock(STORAGE_KEYS.DAILY_RECORDS, async () => {
    const today = todayDateStr();
    const data = await chrome.storage.local.get(STORAGE_KEYS.DAILY_RECORDS);
    const prev = data[STORAGE_KEYS.DAILY_RECORDS];
    const totalLikesSent =
      !resetLikes && prev?.date === today ? Number(prev.totalLikesSent || 0) : 0;
    const fresh = { date: today, totalLikesSent, rooms: {} };
    await chrome.storage.local.set({ [STORAGE_KEYS.DAILY_RECORDS]: fresh });
    return fresh;
  });
}

function rolloverTaskSnapshots(stored, today) {
  if (!stored || !stored.rooms) {
    return { date: today, rooms: {} };
  }
  if (stored.date === today) {
    return stored;
  }
  // 跨日重置：保留已知的每日上限 max 与标题，将 current 归零并标记 staleDay，进度条常驻不消失
  const rolledRooms = {};
  for (const [roomKey, snap] of Object.entries(stored.rooms)) {
    rolledRooms[roomKey] = {
      updatedAt: snap.updatedAt || 0,
      staleDay: true,
      lightLikeTask: snap.lightLikeTask
        ? { ...snap.lightLikeTask, isDone: false }
        : null,
      intimacyLikeTask: snap.intimacyLikeTask
        ? {
            ...snap.intimacyLikeTask,
            current: 0,
            isDone: false,
            subTitle: `0/${snap.intimacyLikeTask.max || 10}`,
          }
        : null,
      intimacyDanmuTask: snap.intimacyDanmuTask
        ? {
            ...snap.intimacyDanmuTask,
            current: 0,
            isDone: false,
            subTitle: `0/${snap.intimacyDanmuTask.max || 10}`,
          }
        : null,
      lightLikesSent: 0,
      intimacyLikesSent: 0,
      emoticonsSent: 0,
    };
  }
  return { date: today, rooms: rolledRooms };
}

export async function ensureTaskSnapshots() {
  return withStorageLock(STORAGE_KEYS.TASK_SNAPSHOTS, async () => {
    const today = todayDateStr();
    const data = await chrome.storage.local.get(STORAGE_KEYS.TASK_SNAPSHOTS);
    const stored = data[STORAGE_KEYS.TASK_SNAPSHOTS];

    if (!stored || !stored.rooms || stored.date !== today) {
      const next = rolloverTaskSnapshots(stored, today);
      await chrome.storage.local.set({ [STORAGE_KEYS.TASK_SNAPSHOTS]: next });
      return next;
    }

    return stored;
  });
}

export async function persistRoomMedalProgress(roomId, medal, sessionStats = null) {
  if (!medal) return;
  const id = Number(roomId);
  const key = String(id);

  // 1. 原子持久化当日进度快照（跨日时保留其他房间的滚动快照）
  await withStorageLock(STORAGE_KEYS.TASK_SNAPSHOTS, async () => {
    const today = todayDateStr();
    const data = await chrome.storage.local.get(STORAGE_KEYS.TASK_SNAPSHOTS);
    const snapshots = rolloverTaskSnapshots(data[STORAGE_KEYS.TASK_SNAPSHOTS], today);
    const prevSnap = snapshots.rooms[key] || {};
    snapshots.rooms[key] = {
      updatedAt: Date.now(),
      staleDay: false,
      lightLikeTask: medal.lightLikeTask || null,
      intimacyLikeTask: medal.intimacyLikeTask || null,
      intimacyDanmuTask: medal.intimacyDanmuTask || null,
      lightLikesSent: sessionStats ? Number(sessionStats.lightLikesSent || 0) : Number(prevSnap.lightLikesSent || 0),
      intimacyLikesSent: sessionStats
        ? Number(sessionStats.intimacyLikesSent || 0)
        : Number(prevSnap.intimacyLikesSent || 0),
      emoticonsSent: sessionStats ? Number(sessionStats.emoticonsSent || 0) : Number(prevSnap.emoticonsSent || 0),
    };
    await chrome.storage.local.set({ [STORAGE_KEYS.TASK_SNAPSHOTS]: snapshots });
  });

  // 2. 若该房间在任务主播列表中，原子合并最新粉丝牌等级、点亮态、暂存亲密度
  await updateTaskStreamersAtomic((taskStreamers) => {
    let changed = false;
    const nextStreamers = taskStreamers.map((s) => {
      if (Number(s.roomId) !== id) return s;
      changed = true;
      return {
        ...s,
        hasMedal: Boolean(medal.hasMedal),
        medalName: medal.hasMedal ? (medal.medalName || s.medalName || '') : '',
        level: medal.hasMedal ? (medal.level || s.level || 0) : 0,
        isLighted: medal.hasMedal ? Boolean(medal.isLighted) : false,
        lightSource: medal.hasMedal ? (medal.lightSource ?? s.lightSource ?? 0) : 0,
        freeIntimacy: medal.hasMedal ? (medal.freeIntimacy ?? s.freeIntimacy ?? 0) : 0,
        reachFreeIntimacyLimit: medal.hasMedal ? Boolean(medal.reachFreeIntimacyLimit) : false,
      };
    });
    return changed ? nextStreamers : null;
  });
}

export async function getPatrolMeta() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.PATROL_META);
  return data[STORAGE_KEYS.PATROL_META] || null;
}

export async function getActiveUid() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.ACTIVE_UID);
  return Number(data[STORAGE_KEYS.ACTIVE_UID] || 0);
}

export async function setActiveUid(uid) {
  await chrome.storage.local.set({ [STORAGE_KEYS.ACTIVE_UID]: Number(uid || 0) });
}

export async function resetAccountScopedStorage() {
  const today = todayDateStr();
  await clearDailyDoneRecordsStorage({ resetLikes: true });
  await withStorageLock(STORAGE_KEYS.TASK_SNAPSHOTS, async () => {
    await chrome.storage.local.set({ [STORAGE_KEYS.TASK_SNAPSHOTS]: { date: today, rooms: {} } });
  });
  await withStorageLock(STORAGE_KEYS.NOTIFIED_FREE_LIMIT, async () => {
    await chrome.storage.local.set({ [STORAGE_KEYS.NOTIFIED_FREE_LIMIT]: {} });
  });
  await chrome.storage.local.set({ [STORAGE_KEYS.MEDAL_SYNC_META]: { lastSyncedAt: 0 } });
  await updateTaskStreamersAtomic((taskStreamers) => {
    if (!taskStreamers.length) return null;
    return taskStreamers.map((s) => ({
      ...s,
      hasMedal: false,
      medalName: '',
      level: 0,
      isLighted: false,
      lightSource: 0,
      freeIntimacy: 0,
      reachFreeIntimacyLimit: false,
    }));
  });
}

export async function savePatrolMeta(meta) {
  await chrome.storage.local.set({ [STORAGE_KEYS.PATROL_META]: meta });
}

export async function saveSessionQueue(queueItems) {
  const area = chrome.storage.session || chrome.storage.local;
  try {
    await area.set({
      [STORAGE_KEYS.PATROL_QUEUE]: Array.isArray(queueItems) ? queueItems : [],
    });
  } catch {}
}

export async function updateUiPrefsAtomic(partial) {
  return withStorageLock(STORAGE_KEYS.UI_PREFS, async () => {
    const data = await chrome.storage.local.get(STORAGE_KEYS.UI_PREFS);
    const prev = data[STORAGE_KEYS.UI_PREFS] || {};
    const next = { ...prev, ...(partial || {}) };
    await chrome.storage.local.set({ [STORAGE_KEYS.UI_PREFS]: next });
    return next;
  });
}

export async function loadSessionQueue() {
  const area = chrome.storage.session || chrome.storage.local;
  try {
    const data = await area.get(STORAGE_KEYS.PATROL_QUEUE);
    return Array.isArray(data[STORAGE_KEYS.PATROL_QUEUE]) ? data[STORAGE_KEYS.PATROL_QUEUE] : [];
  } catch {
    return [];
  }
}
