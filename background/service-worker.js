import {
  ALARM_NAMES,
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_ROOM_CONFIG,
  MSG,
  STORAGE_KEYS,
} from '../lib/constants.js';
import { beijingDateStr, raceWithSignal, setBeforeFetchHook } from '../lib/utils.js';
import {
  fetchAllFansMedals,
  fetchBatchLiveStatus,
  fetchFollowingWithMedals,
  fetchMedalTaskInfo,
  fetchRoomEmoticons,
  fetchRoomMeta,
  getAuthContext,
  sendRoomEmoticon,
  sendRoomLike,
} from '../lib/bili-api.js';
import {
  MEDAL_SYNC_STALE_MS,
  addDailyLikesSent as addDailyLikesSentStorage,
  clampNum,
  clearDailyDoneRecordsStorage,
  clearRoomEmoticonDailyFlags as clearRoomEmoticonDailyFlagsStorage,
  ensureTaskSnapshots,
  getActiveUid,
  getAllRoomConfigs,
  getGlobalSettings,
  getRoomConfig,
  getTaskStreamers,
  isRoomFullyDoneRec,
  loadSessionQueue,
  markRoomDoneToday as markRoomDoneTodayStorage,
  persistRoomMedalProgress,
  readOrResetDailyRecords,
  resetAccountScopedStorage,
  savePatrolMeta as savePatrolMetaStorage,
  saveRoomConfigAtomic,
  saveSessionQueue,
  setActiveUid,
  unmarkRoomDoneToday as unmarkRoomDoneTodayStorage,
  updateGlobalSettingsAtomic,
  updateRoomDailyProgress as updateRoomDailyProgressStorage,
  updateTaskStreamersAtomic,
  updateUiPrefsAtomic,
  withStorageLock,
} from './storage.js';
import {
  MAX_ROOM_LOGS,
  appendGlobalLog,
  clearAllLogs,
  createLogEntry,
  ensureLogsLoaded as ensureLogsLoadedRaw,
  flushLogsNow,
  getLogSummary,
  getPersistentLogs,
  getRoomLogsFromStore,
  getStorageStats,
  isLogsLoaded,
  pruneLogsInMemory,
  pruneLogsNow,
} from './logger.js';
import {
  FREE_LIMIT_STATUS_TEXT,
  extractRoomIdFromLiveUrl,
  notifyNewlyLiveStreamers,
  openOrFocusDashboard,
  openOrFocusLiveRoom,
  sendSystemNotification,
  syncFreeLimitNotification,
} from './notifier.js';

const DNR_RULE_ID = 1001;
const SW_BOOT_ID = crypto.randomUUID();
const MAX_CONSECUTIVE_RATE_LIMITS = 4;
const NO_EMOTICON_DONE_TEXT = '已完成（无限定表情，弹幕已跳过）';

// Map<number, RoomState>
const roomStates = new Map();
// Map<number, { runningPromise: Promise<void> | null, starting: boolean, abortFlag: boolean, pauseFlag: boolean, abortController: AbortController | null, lastEmoticonUnique: string, manualIndex: number }>
const roomControllers = new Map();
// Map<number, number> shortId -> real roomId
const shortToRealRoomId = new Map();
// Set<chrome.runtime.Port> connected dashboard tabs
const dashboardPorts = new Set();

let headerRulesPromise = null;
let headerRulesVerified = false;
let medalSyncPromise = null;
let sessionQueueRecoveryPromise = null;
let queueCancelGeneration = 0;
let activeAccountUid = 0;
let accountSwitchPromise = null;
let authCookieDebounceTimer = null;
let cachedVerboseProcessLog = Boolean(DEFAULT_GLOBAL_SETTINGS.logVerboseProcess);
let dashboardBroadcastTimer = null;
let stateRev = 0;

// 后台巡检与串行队列状态
const patrolState = {
  isPatrolling: false,
  queueRunning: false,
  queueStopRequested: false,
  patrolAbortController: null,
  currentQueueItem: null, // { roomId: number } | null
  queueItems: [], // Array<{ roomId: number }>
  currentRoomId: null,
  lastPatrolAt: 0,
  lastPatrolSummary: '尚未巡检',
  liveStatusUpdatedAt: 0,
};

function getPersistableQueueItems() {
  const list = [];
  const seen = new Set();
  const candidates = patrolState.currentQueueItem
    ? [patrolState.currentQueueItem, ...patrolState.queueItems]
    : patrolState.queueItems;
  for (const item of candidates) {
    const id = Number(item?.roomId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    list.push({ roomId: id });
  }
  return list;
}

function registerShortRoomMapping(shortId, realRoomId) {
  const sId = Number(shortId || 0);
  const rId = Number(realRoomId || 0);
  if (sId > 0 && rId > 0 && sId !== rId) {
    shortToRealRoomId.set(sId, rId);
    const rawFallback = roomStates.get(sId);
    if (rawFallback && !rawFallback.meta) {
      roomStates.delete(sId);
    }
  }
}

function resolveKnownRoomId(rawRoomId) {
  const id = Number(rawRoomId);
  if (!id) return id;
  const mapped = shortToRealRoomId.get(id);
  if (mapped) return mapped;
  if (roomStates.has(id)) return id;
  for (const [realId, st] of roomStates.entries()) {
    if (Number(st.meta?.shortId || 0) === id) {
      shortToRealRoomId.set(id, realId);
      return realId;
    }
  }
  return id;
}

async function ensureActiveAccount(auth) {
  if (!auth?.loggedIn || !auth.uid) return false;
  const nextUid = Number(auth.uid);
  if (!nextUid) return false;
  if (activeAccountUid === nextUid) return false;

  if (accountSwitchPromise) {
    return accountSwitchPromise;
  }

  const task = (async () => {
    try {
      const prevUid = activeAccountUid || (await getActiveUid());
      if (prevUid === 0) {
        activeAccountUid = nextUid;
        await setActiveUid(nextUid);
        return false;
      }
      if (prevUid === nextUid) {
        activeAccountUid = prevUid;
        return false;
      }

      const pendingRuns = Array.from(roomControllers.values())
        .map((c) => c.runningPromise)
        .filter(Boolean);
      stopAllTasks();
      if (pendingRuns.length > 0) {
        await Promise.allSettled(pendingRuns);
      }
      roomStates.clear();
      roomControllers.clear();
      shortToRealRoomId.clear();
      await resetAccountScopedStorage();
      activeAccountUid = nextUid;
      await setActiveUid(nextUid);
      appendGlobalLog(`检测到 B 站账号切换（UID ${prevUid} → ${nextUid}），已重置每日进度与勋章缓存`, 'info');
      bumpStateRev();
      broadcastDashboardState();
      return true;
    } finally {
      if (accountSwitchPromise === task) {
        accountSwitchPromise = null;
      }
    }
  })();

  accountSwitchPromise = task;
  return task;
}

function getKnownShortId(realRoomId) {
  const id = Number(realRoomId);
  const st = roomStates.get(id);
  if (Number(st?.meta?.shortId || 0) > 0) {
    return Number(st.meta.shortId);
  }
  for (const [sId, rId] of shortToRealRoomId.entries()) {
    if (rId === id) return sId;
  }
  return 0;
}

function bumpStateRev() {
  stateRev += 1;
  return stateRev;
}

async function ensureLogsLoaded() {
  return ensureLogsLoadedRaw((meta) => {
    if (meta) {
      if (!patrolState.lastPatrolAt) {
        patrolState.lastPatrolAt = Number(meta.lastPatrolAt || 0);
        patrolState.lastPatrolSummary = meta.lastPatrolSummary || '尚未巡检';
      }
      if (!patrolState.liveStatusUpdatedAt && meta.liveStatusUpdatedAt) {
        patrolState.liveStatusUpdatedAt = Number(meta.liveStatusUpdatedAt || 0);
      }
    }
    for (const [roomId, st] of roomStates.entries()) {
      if (st.logs.length === 0) {
        st.logs = getRoomLogsFromStore(roomId);
      }
    }
    getGlobalSettings()
      .then((s) => {
        cachedVerboseProcessLog = Boolean(s.logVerboseProcess);
      })
      .catch(() => {});
  });
}

async function savePatrolMeta() {
  await savePatrolMetaStorage({
    lastPatrolAt: patrolState.lastPatrolAt,
    lastPatrolSummary: patrolState.lastPatrolSummary,
    liveStatusUpdatedAt: patrolState.liveStatusUpdatedAt,
  });
}

async function setupHeaderRules({ force = false } = {}) {
  if (!force && headerRulesVerified) return;
  if (headerRulesPromise && !force) return headerRulesPromise;
  if (force) {
    headerRulesVerified = false;
  }

  const task = (async () => {
    try {
      const extId = chrome.runtime.id;
      if (!force) {
        const existing = await chrome.declarativeNetRequest.getDynamicRules();
        const currentRule = existing.find((r) => r.id === DNR_RULE_ID);
        if (currentRule && currentRule.condition?.initiatorDomains?.includes(extId)) {
          headerRulesVerified = true;
          return;
        }
      }
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [DNR_RULE_ID],
        addRules: [
          {
            id: DNR_RULE_ID,
            priority: 1,
            action: {
              type: 'modifyHeaders',
              requestHeaders: [
                {
                  header: 'Origin',
                  operation: 'set',
                  value: 'https://live.bilibili.com',
                },
                {
                  header: 'Referer',
                  operation: 'set',
                  value: 'https://live.bilibili.com/',
                },
              ],
            },
            condition: {
              initiatorDomains: [extId],
              requestDomains: ['api.live.bilibili.com', 'api.bilibili.com'],
              resourceTypes: ['xmlhttprequest', 'other'],
            },
          },
        ],
      });
      headerRulesVerified = true;
    } catch (err) {
      headerRulesVerified = false;
      console.warn('[BiliAutoLike] Failed to register DNR header rules:', err);
    } finally {
      if (headerRulesPromise === task) {
        headerRulesPromise = null;
      }
    }
  })();

  headerRulesPromise = task;
  return task;
}

// ===== Top-level Event Listeners (MV3 synchronous registration) =====

setBeforeFetchHook(() => setupHeaderRules({ force: false }));

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dashboard') return;
  dashboardPorts.add(port);
  port.onDisconnect.addListener(() => {
    dashboardPorts.delete(port);
  });
});

chrome.notifications.onClicked.addListener(async (notifId) => {
  try {
    await chrome.notifications.clear(notifId);
  } catch {}
  try {
    const liveMatch = String(notifId).match(/^bili-live-(\d+)-/);
    if (liveMatch) {
      const roomId = Number(liveMatch[1]);
      await openOrFocusLiveRoom(roomId, getKnownShortId(roomId));
    } else {
      await openOrFocusDashboard();
    }
  } catch (err) {
    console.warn('[BiliAutoLike] Notification click handler failed:', err);
  }
});

chrome.action.onClicked.addListener(async () => {
  try {
    await openOrFocusDashboard();
  } catch (err) {
    console.warn('[BiliAutoLike] Failed to open dashboard:', err);
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await setupHeaderRules({ force: true });
  await syncPatrolAlarm();
});

chrome.runtime.onStartup.addListener(async () => {
  await setupHeaderRules({ force: false });
  await syncPatrolAlarm();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    if (alarm.name === ALARM_NAMES.KEEPALIVE) {
      await recoverSessionQueueIfIdle();
      await syncKeepaliveAlarm();
    } else if (alarm.name === ALARM_NAMES.PATROL) {
      await runPatrolAndEnqueue({ manual: false });
    }
  } catch (err) {
    console.warn('[BiliAutoLike] Alarm handler error:', err);
  }
});

// 仅在缺失时补建（不删除已存在的规则），避免 SW 每次唤醒导致短时丢请求头
setupHeaderRules({ force: false }).catch(() => {});
syncPatrolAlarm().catch(() => {});
ensureLogsLoaded().catch(() => {});
recoverSessionQueueIfIdle().catch(() => {});

chrome.cookies.onChanged.addListener((changeInfo) => {
  const cookie = changeInfo?.cookie;
  if (!cookie) return;
  const domain = String(cookie.domain || '');
  if (!domain.endsWith('bilibili.com')) return;
  if (cookie.name !== 'DedeUserID' && cookie.name !== 'SESSDATA') return;

  clearTimeout(authCookieDebounceTimer);
  authCookieDebounceTimer = setTimeout(async () => {
    try {
      const auth = await getAuthContext();
      if (auth.loggedIn) {
        await ensureActiveAccount(auth);
        return;
      }
      const hadActive = Array.from(roomControllers.values()).some((c) => c.runningPromise || c.starting) ||
        patrolState.isPatrolling ||
        patrolState.queueRunning ||
        patrolState.queueItems.length > 0;
      if (hadActive) {
        stopAllTasks();
      }
      for (const [rId, st] of roomStates.entries()) {
        if (st.loggedIn || st.uid) {
          st.loggedIn = false;
          st.uid = 0;
          if (st.status !== 'running' && st.status !== 'queued') {
            st.status = 'error';
            st.phase = 'error';
            st.statusText = '未登录 B 站';
            st.errorText = '请先在当前浏览器登录 Bilibili 账号';
          }
          broadcastState(rId).catch(() => {});
        }
      }
      bumpStateRev();
      broadcastDashboardState();
    } catch {}
  }, 300);
});

// ===== Settings, Room Configs & Daily Records =====

async function onDayRolled(prevDate, today) {
  const touchedRoomIds = [];
  for (const [rId, st] of roomStates.entries()) {
    st.autoStartedOnce = false;
    if (st.status !== 'running' && st.status !== 'queued') {
      if (st.status === 'done') {
        st.status = 'idle';
        st.phase = 'idle';
        st.statusText = '新的一天，待巡检';
      }
      if (st.medal) {
        st.medal = {
          ...st.medal,
          lightLikeTask: st.medal.lightLikeTask
            ? { ...st.medal.lightLikeTask, isDone: false }
            : null,
          intimacyLikeTask: st.medal.intimacyLikeTask
            ? {
                ...st.medal.intimacyLikeTask,
                current: 0,
                isDone: false,
                subTitle: `0/${st.medal.intimacyLikeTask.max || 10}`,
              }
            : null,
          intimacyDanmuTask: st.medal.intimacyDanmuTask
            ? {
                ...st.medal.intimacyDanmuTask,
                current: 0,
                isDone: false,
                subTitle: `0/${st.medal.intimacyDanmuTask.max || 10}`,
              }
            : null,
        };
      }
      if (st.sessionStats) {
        st.sessionStats = {
          ...st.sessionStats,
          lightLikesSent: 0,
          intimacyLikesSent: 0,
          emoticonsSent: 0,
          emoticonSkippedReason: '',
        };
      }
      touchedRoomIds.push(rId);
    }
  }

  for (const rId of touchedRoomIds) {
    broadcastState(rId).catch(() => {});
  }

  if (prevDate) {
    await ensureLogsLoaded();
    const settings = await getGlobalSettings();
    cachedVerboseProcessLog = Boolean(settings.logVerboseProcess);
    const removed = pruneLogsInMemory(settings.logRetentionDays);
    appendGlobalLog(
      `已跨日（${prevDate} → ${today}），自动重置今日任务进度${removed > 0 ? `并清理 ${removed} 条过期日志` : ''}`,
      'info'
    );
    await flushLogsNow().catch(() => {});
    await ensureTaskSnapshots().catch(() => {});
    syncMedalsIfStale({ force: true }).catch(() => {});
  }
  bumpStateRev();
  broadcastDashboardState();
}

async function ensureDailyRecords() {
  return readOrResetDailyRecords(onDayRolled);
}

async function addDailyLikesSent(delta) {
  return addDailyLikesSentStorage(delta, onDayRolled);
}

async function markRoomDoneToday(roomId, summary = '今日已完成') {
  return markRoomDoneTodayStorage(roomId, summary, onDayRolled);
}

async function unmarkRoomDoneToday(roomId) {
  return unmarkRoomDoneTodayStorage(roomId, onDayRolled);
}

async function updateRoomDailyProgress(roomId, patch) {
  return updateRoomDailyProgressStorage(roomId, patch, onDayRolled);
}

async function clearRoomEmoticonDailyFlags(roomId) {
  return clearRoomEmoticonDailyFlagsStorage(roomId, onDayRolled);
}

async function clearDailyDoneRecords() {
  await clearDailyDoneRecordsStorage();
  const resetIds = [];
  for (const [rId, st] of roomStates.entries()) {
    if (st.status === 'done') {
      st.status = 'idle';
      st.phase = 'idle';
      st.statusText = '设置已更新，待重新核验';
      resetIds.push(rId);
    }
  }
  for (const rId of resetIds) {
    broadcastState(rId).catch(() => {});
  }
}

async function saveGlobalSettings(partial) {
  const { current, next } = await updateGlobalSettingsAtomic(partial);

  const taskScopeExpanded =
    (!current.enableLightMedal && next.enableLightMedal) ||
    (!current.enableIntimacyLike && next.enableIntimacyLike) ||
    (!current.enableIntimacyEmoticon && next.enableIntimacyEmoticon) ||
    current.countMode !== next.countMode ||
    current.emoticonScope !== next.emoticonScope;
  if (taskScopeExpanded) {
    await clearDailyDoneRecords();
  }

  const patrolScheduleChanged =
    Boolean(current.autoPatrolEnabled) !== Boolean(next.autoPatrolEnabled) ||
    Number(current.patrolIntervalMin) !== Number(next.patrolIntervalMin);
  await syncPatrolAlarm(next, { forceRecreate: patrolScheduleChanged });

  if (current.emoticonLiveMode !== next.emoticonLiveMode) {
    const dailyRec = await ensureDailyRecords();
    for (const [rId, st] of roomStates.entries()) {
      if (st.status === 'idle') {
        const eff = getEffectiveSettings(next, st.roomConfig);
        st.statusText = formatIdleStatusForLiveState(
          st.meta?.liveStatus ?? 0,
          eff,
          dailyRec.rooms[String(rId)],
          st.medal,
          st.roomConfig
        );
      }
    }
  }

  cachedVerboseProcessLog = Boolean(next.logVerboseProcess);
  await ensureLogsLoaded();
  const removed = pruneLogsInMemory(next.logRetentionDays);
  if (removed > 0) {
    await flushLogsNow();
  }
  bumpStateRev();
  broadcastDashboardState();
  return next;
}

async function saveRoomConfig(roomId, partial) {
  const id = Number(roomId);
  const prev = await getRoomConfig(id);
  const next = await saveRoomConfigAtomic(id, partial);
  const emoticonConfigChanged =
    prev.emoticonMode !== next.emoticonMode ||
    JSON.stringify(prev.selectedEmoticons || []) !== JSON.stringify(next.selectedEmoticons || []);
  if (emoticonConfigChanged) {
    await clearRoomEmoticonDailyFlags(id);
  }
  bumpStateRev();

  const state = roomStates.get(id);
  if (state) {
    state.roomConfig = next;
    if (emoticonConfigChanged && state.status === 'done') {
      state.status = 'idle';
      state.phase = 'idle';
      state.statusText = '表情包配置已更新，待重新执行';
    }
    await broadcastState(id);
  } else {
    broadcastDashboardState();
  }
  return next;
}

async function addTaskStreamers(items) {
  const next = await updateTaskStreamersAtomic((current) => {
    const map = new Map(current.map((s) => [Number(s.uid), s]));
    for (const raw of items) {
      const uid = Number(raw.uid);
      const roomId = Number(raw.roomId || raw.roomid);
      if (!uid || !roomId) continue;
      const prev = map.get(uid);
      const shortId = Number(raw.shortId || raw.short_id || prev?.shortId || 0);
      registerShortRoomMapping(shortId, roomId);
      map.set(uid, {
        uid,
        roomId,
        shortId,
        uname: raw.uname || prev?.uname || `主播 ${uid}`,
        face: raw.face || prev?.face || '',
        title: raw.title ?? prev?.title ?? '',
        areaName: raw.areaName ?? prev?.areaName ?? '',
        liveStatus: Number(raw.liveStatus ?? prev?.liveStatus ?? 0),
        hasMedal: Boolean(raw.hasMedal ?? prev?.hasMedal),
        medalName: raw.medalName ?? prev?.medalName ?? '',
        level: Number(raw.level ?? prev?.level ?? 0),
        isLighted: Boolean(raw.isLighted ?? prev?.isLighted),
        lightSource: prev?.lightSource ?? 0,
        freeIntimacy: prev?.freeIntimacy ?? 0,
        reachFreeIntimacyLimit: Boolean(prev?.reachFreeIntimacyLimit),
        addedAt: prev?.addedAt || Date.now(),
      });
    }
    return Array.from(map.values());
  });
  bumpStateRev();
  broadcastDashboardState();
  return next;
}

async function removeTaskStreamer(uid) {
  const targetUid = Number(uid);
  let removed = null;
  const next = await updateTaskStreamersAtomic((current) => {
    removed = current.find((s) => Number(s.uid) === targetUid) || null;
    return current.filter((s) => Number(s.uid) !== targetUid);
  });

  if (removed?.roomId) {
    if (sessionQueueRecoveryPromise) {
      await sessionQueueRecoveryPromise.catch(() => {});
    }
    stopRoomTask(removed.roomId);
  }
  bumpStateRev();
  broadcastDashboardState();
  return next;
}

// ===== Medal Sync & Lightweight Live Status Sync =====

async function syncMedalMapIntoTaskStreamers(medalMap, { authoritative = false } = {}) {
  if (!medalMap || (!authoritative && medalMap.size === 0)) return false;
  let changed = false;

  await updateTaskStreamersAtomic((taskStreamers) => {
    const nextStreamers = taskStreamers.map((s) => {
      const uid = Number(s.uid);
      const m = medalMap.get(uid);
      const st = roomStates.get(Number(s.roomId));

      if (!m) {
        if (!authoritative) return s;
        if (st && st.medal && st.status !== 'running') {
          st.medal = null;
        }
        if (s.hasMedal) {
          changed = true;
          return {
            ...s,
            hasMedal: false,
            medalName: '',
            level: 0,
            isLighted: false,
            lightSource: 0,
            freeIntimacy: 0,
            reachFreeIntimacyLimit: false,
          };
        }
        return s;
      }

      if (st && st.medal) {
        if (!st.medal.isLighted && m.isLighted && st.status !== 'running') {
          // 勋章从熄灭变为点亮后，原 null 任务字段已失效，清空以触发按需重新拉取完整任务进度
          st.medal = null;
        } else {
          st.medal = {
            ...st.medal,
            hasMedal: true,
            medalName: m.medalName || st.medal.medalName,
            level: m.level,
            isLighted: m.isLighted,
          };
        }
      }

      if (
        s.level !== m.level ||
        Boolean(s.isLighted) !== Boolean(m.isLighted) ||
        s.medalName !== m.medalName ||
        !s.hasMedal
      ) {
        changed = true;
      }

      return {
        ...s,
        hasMedal: true,
        medalName: m.medalName || s.medalName || '',
        level: m.level,
        isLighted: m.isLighted,
      };
    });
    return changed ? nextStreamers : null;
  });

  await chrome.storage.local.set({
    [STORAGE_KEYS.MEDAL_SYNC_META]: { lastSyncedAt: Date.now() },
  });

  if (changed) {
    bumpStateRev();
    broadcastDashboardState();
  }
  return changed;
}

async function syncMedalsIfStale({ force = false, signal = null } = {}) {
  if (signal?.aborted) return { synced: false, aborted: true };
  if (medalSyncPromise) {
    try {
      return await raceWithSignal(medalSyncPromise, signal);
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return { synced: false, aborted: true };
      }
      return { synced: false, error: err?.message || String(err) };
    }
  }

  const auth = await getAuthContext();
  if (!auth.loggedIn) return { synced: false };
  await ensureActiveAccount(auth);

  const taskStreamers = await getTaskStreamers();
  if (taskStreamers.length === 0) return { synced: false };

  if (!force) {
    const metaData = await chrome.storage.local.get(STORAGE_KEYS.MEDAL_SYNC_META);
    const lastSyncedAt = Number(metaData[STORAGE_KEYS.MEDAL_SYNC_META]?.lastSyncedAt || 0);
    if (Date.now() - lastSyncedAt < MEDAL_SYNC_STALE_MS) {
      return { synced: false, lastSyncedAt };
    }
  }

  const task = (async () => {
    try {
      const medalMap = await fetchAllFansMedals();
      await syncMedalMapIntoTaskStreamers(medalMap, { authoritative: true });
      return { synced: true, count: medalMap.size, lastSyncedAt: Date.now() };
    } catch (err) {
      console.warn('[BiliAutoLike] syncMedalsIfStale failed:', err);
      return { synced: false, error: err.message };
    } finally {
      if (medalSyncPromise === task) {
        medalSyncPromise = null;
      }
    }
  })();

  medalSyncPromise = task;
  try {
    return await raceWithSignal(task, signal);
  } catch (err) {
    if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      return { synced: false, aborted: true };
    }
    return { synced: false, error: err?.message || String(err) };
  }
}

async function fetchSingleStreamerSnapshot(streamer) {
  if (!streamer?.roomId || !streamer?.uid) return;
  try {
    const auth = await getAuthContext();
    if (!auth.loggedIn) return;
    await ensureActiveAccount(auth);
    await ensureDailyRecords();
    const roomId = Number(streamer.roomId);
    const uid = Number(streamer.uid);
    const [medal, settings] = await Promise.all([
      fetchMedalTaskInfo(roomId, uid, auth.csrf),
      getGlobalSettings(),
    ]);

    const st = ensureRoomState(roomId);
    st.loggedIn = true;
    st.uid = Number(auth.uid || 0);
    st.meta = {
      ...(st.meta || {}),
      roomId,
      shortId: Number(streamer.shortId || st.meta?.shortId || 0),
      anchorId: uid,
      anchorName: streamer.uname || st.meta?.anchorName || `主播 ${uid}`,
      title: streamer.title ?? st.meta?.title ?? '',
      areaName: streamer.areaName ?? st.meta?.areaName ?? '',
      liveStatus: Number(streamer.liveStatus ?? st.meta?.liveStatus ?? 0),
      face: streamer.face || st.meta?.face || '',
    };
    registerShortRoomMapping(st.meta.shortId, roomId);
    st.medal = medal;
    await syncFreeLimitNotification(roomId, st.meta.anchorName, medal);

    const roomConfig = await getRoomConfig(roomId);
    st.roomConfig = roomConfig;
    const effectiveSettings = getEffectiveSettings(settings, roomConfig);
    const dailyRec = await ensureDailyRecords();
    const roomKey = String(roomId);
    if (effectiveSettings.countMode === 'auto' && medal.hasMedal && medal.isLighted) {
      const progressPatch = {};
      if (medal.intimacyLikeTask?.isDone && !dailyRec.rooms[roomKey]?.likesDone) {
        progressPatch.likesDone = true;
      }
      if (medal.intimacyDanmuTask?.isDone && !dailyRec.rooms[roomKey]?.emoticonsDone) {
        progressPatch.emoticonsDone = true;
      }
      if (Object.keys(progressPatch).length > 0) {
        await updateRoomDailyProgress(roomId, progressPatch);
        dailyRec.rooms[roomKey] = { ...(dailyRec.rooms[roomKey] || {}), ...progressPatch };
      }
    }
    if (
      effectiveSettings.countMode === 'auto' &&
      st.status !== 'running' &&
      st.status !== 'paused' &&
      st.status !== 'queued'
    ) {
      if (medal.hasMedal && medal.isLighted && medal.reachFreeIntimacyLimit) {
        st.status = 'done';
        st.statusText = FREE_LIMIT_STATUS_TEXT;
        await markRoomDoneToday(roomId, st.statusText);
      } else if (medal.hasMedal && isRoomTaskComplete(medal, effectiveSettings)) {
        st.status = 'done';
        st.statusText = Number(st.meta?.liveStatus) === 1 ? '今日点赞与弹幕任务均已完成' : '未开播 · 今日任务已完成';
        await markRoomDoneToday(roomId, st.statusText);
      } else {
        const plan = evaluateRoomWorkPlan({
          liveStatus: st.meta?.liveStatus ?? 0,
          settings: effectiveSettings,
          medal,
          dailyEntry: dailyRec.rooms[roomKey],
          roomConfig,
          manualTrigger: false,
        });
        st.status = plan.isFullyDone ? 'done' : 'idle';
        st.statusText = plan.isFullyDone ? (dailyRec.rooms[roomKey]?.summary || NO_EMOTICON_DONE_TEXT) : plan.waitingStatusText;
        if (plan.isFullyDone) {
          await markRoomDoneToday(roomId, st.statusText);
        }
      }
    }

    await persistRoomMedalProgress(roomId, medal, st.sessionStats);
    bumpStateRev();
    broadcastDashboardState();
  } catch (err) {
    console.warn(`[BiliAutoLike] fetchSingleStreamerSnapshot(${streamer.roomId}) failed:`, err);
  }
}

/**
 * 极轻量开播状态同步：仅调用批量 get_status_info_by_uids（1~2次POST），不触发任何 GetActivatedMedalInfo。
 */
async function syncLiveStatusLight(extraUids = []) {
  const auth = await getAuthContext();
  if (!auth.loggedIn) return { liveMap: {}, updatedAt: patrolState.liveStatusUpdatedAt, requestCount: 0 };
  await ensureActiveAccount(auth);

  const taskStreamers = await getTaskStreamers();
  const allUids = Array.from(
    new Set(
      [
        ...taskStreamers.map((s) => Number(s.uid)),
        ...(Array.isArray(extraUids) ? extraUids.map(Number) : []),
      ].filter((n) => n > 0)
    )
  );

  if (allUids.length === 0) {
    return { liveMap: {}, updatedAt: Date.now(), requestCount: 0 };
  }

  const statusMap = await fetchBatchLiveStatus(allUids);
  const requestCount = Math.ceil(allUids.length / 100);
  const settings = await getGlobalSettings();
  const dailyRec = await ensureDailyRecords();
  const newlyLiveStreamers = [];
  let taskListChanged = false;

  await updateTaskStreamersAtomic((latestStreamers) => {
    const updatedTaskStreamers = latestStreamers.map((s) => {
      const uid = Number(s.uid);
      const liveInfo = statusMap.get(uid);
      if (!liveInfo) return s;

      const roomId = Number(liveInfo.roomId || s.roomId);
      const shortId = Number(liveInfo.shortId || s.shortId || 0);
      registerShortRoomMapping(shortId, roomId);
      const prevLiveStatus = Number(s.liveStatus ?? 0);
      const liveStatus = Number(liveInfo.liveStatus ?? prevLiveStatus);

      if (prevLiveStatus !== 1 && liveStatus === 1) {
        newlyLiveStreamers.push({
          roomId,
          uname: liveInfo.uname || s.uname,
          title: liveInfo.title ?? s.title ?? '',
        });
      }

      if (
        liveStatus !== prevLiveStatus ||
        (liveInfo.title && liveInfo.title !== s.title) ||
        (liveInfo.uname && liveInfo.uname !== s.uname) ||
        roomId !== Number(s.roomId) ||
        shortId !== Number(s.shortId || 0)
      ) {
        taskListChanged = true;
      }

      const st = roomStates.get(roomId);
      if (st) {
        st.meta = {
          ...(st.meta || {}),
          roomId,
          shortId: shortId || Number(st.meta?.shortId || 0),
          anchorId: uid,
          anchorName: liveInfo.uname || st.meta?.anchorName || s.uname,
          title: liveInfo.title ?? st.meta?.title ?? s.title ?? '',
          areaName: liveInfo.areaName ?? st.meta?.areaName ?? s.areaName ?? '',
          liveStatus,
          face: liveInfo.face || st.meta?.face || s.face || '',
        };
        if (
          st.status !== 'running' &&
          st.status !== 'paused' &&
          st.status !== 'queued' &&
          st.status !== 'done' &&
          !isRoomFullyDoneRec(dailyRec.rooms[String(roomId)])
        ) {
          const effSettings = getEffectiveSettings(settings, st.roomConfig);
          st.statusText = formatIdleStatusForLiveState(
            liveStatus,
            effSettings,
            dailyRec.rooms[String(roomId)],
            st.medal,
            st.roomConfig
          );
        }
      }

      return {
        ...s,
        roomId,
        shortId,
        uname: liveInfo.uname || s.uname,
        face: liveInfo.face || s.face,
        title: liveInfo.title ?? s.title ?? '',
        areaName: liveInfo.areaName ?? s.areaName ?? '',
        liveStatus,
      };
    });
    return taskListChanged ? updatedTaskStreamers : null;
  });

  patrolState.liveStatusUpdatedAt = Date.now();
  await savePatrolMeta().catch(() => {});
  notifyNewlyLiveStreamers(newlyLiveStreamers);

  if (taskListChanged) {
    bumpStateRev();
    broadcastDashboardState();
  }

  const liveMap = {};
  for (const [uid, info] of statusMap.entries()) {
    liveMap[String(uid)] = info;
  }

  return {
    liveMap,
    updatedAt: patrolState.liveStatusUpdatedAt,
    requestCount,
    newlyLiveStreamers,
  };
}

function getEffectiveSettings(globalSettings, roomConfig) {
  if (!roomConfig?.overrides) return globalSettings;
  return {
    ...globalSettings,
    ...roomConfig.overrides,
  };
}

// ===== Room State Management =====

function createInitialState(roomId) {
  return {
    roomId: Number(roomId),
    status: 'idle', // 'idle' | 'loading' | 'queued' | 'running' | 'paused' | 'done' | 'error'
    phase: 'idle', // 'idle' | 'lighting' | 'likes' | 'emoticons' | 'done' | 'error'
    statusText: '就绪',
    errorText: '',
    loggedIn: false,
    uid: 0,
    refreshedDate: '',
    meta: null,
    medal: null,
    emoticons: {
      packages: [],
      unlocked: [],
      locked: [],
    },
    emoticonsLoaded: false,
    roomConfig: { ...DEFAULT_ROOM_CONFIG },
    sessionStats: {
      lightLikesSent: 0,
      lightLikesTarget: 30,
      intimacyLikesSent: 0,
      intimacyLikesTarget: 0,
      emoticonsSent: 0,
      emoticonsTarget: 0,
      emoticonSkippedReason: '',
    },
    logs: [],
    updatedAt: Date.now(),
    autoStartedOnce: false,
  };
}

function ensureRoomState(roomId) {
  const id = Number(roomId);
  if (!roomStates.has(id)) {
    const fresh = createInitialState(id);
    if (isLogsLoaded()) {
      fresh.logs = getRoomLogsFromStore(id);
    }
    roomStates.set(id, fresh);
  }
  return roomStates.get(id);
}

function ensureController(roomId) {
  const id = Number(roomId);
  if (!roomControllers.has(id)) {
    roomControllers.set(id, {
      runningPromise: null,
      starting: false,
      abortFlag: false,
      pauseFlag: false,
      abortController: null,
      lastEmoticonUnique: '',
      manualIndex: 0,
    });
  }
  return roomControllers.get(id);
}

function appendLog(roomId, text, level = 'info', { verbose = false } = {}) {
  const state = ensureRoomState(roomId);
  const anchorName = state.meta?.anchorName || `房间 ${roomId}`;
  const shouldPersist = !verbose || cachedVerboseProcessLog || level === 'warn' || level === 'error';
  const entry = shouldPersist
    ? appendGlobalLog(text, level, roomId, anchorName)
    : createLogEntry({ text, level, roomId, anchorName });
  state.logs.unshift(entry);
  if (state.logs.length > MAX_ROOM_LOGS) {
    state.logs.length = MAX_ROOM_LOGS;
  }
  state.updatedAt = Date.now();
  bumpStateRev();
}

function broadcastDashboardState() {
  if (dashboardPorts.size === 0 || dashboardBroadcastTimer) return;
  dashboardBroadcastTimer = setTimeout(async () => {
    dashboardBroadcastTimer = null;
    if (dashboardPorts.size === 0) return;
    try {
      const payload = await buildDashboardState();
      const msg = {
        type: MSG.DASHBOARD_STATE_UPDATED,
        dashboard: payload,
      };
      for (const port of Array.from(dashboardPorts)) {
        try {
          port.postMessage(msg);
        } catch {
          dashboardPorts.delete(port);
        }
      }
    } catch {}
  }, 120);
}

async function broadcastState(roomId) {
  const id = Number(roomId);
  const state = roomStates.get(id);
  if (!state) return;
  state.updatedAt = Date.now();
  bumpStateRev();

  const shortId = getKnownShortId(id);

  try {
    const tabs = await chrome.tabs.query({ url: 'https://live.bilibili.com/*' });
    for (const tab of tabs) {
      if (tab.id == null) continue;
      const tabRoomId = extractRoomIdFromLiveUrl(tab.url);
      // 仅向匹配当前房间的直播间标签页推送，避免无关标签页频繁收到消息
      if (tabRoomId > 0 && tabRoomId !== id && !(shortId > 0 && tabRoomId === shortId)) {
        continue;
      }
      try {
        await chrome.tabs.sendMessage(tab.id, {
          type: MSG.ROOM_STATE_UPDATED,
          roomId: id,
          state,
        });
      } catch {}
    }
  } catch {}

  broadcastDashboardState();
}

// ===== Alarms (Keepalive + Periodic Patrol) =====

async function syncKeepaliveAlarm() {
  const anyActive =
    patrolState.queueRunning ||
    patrolState.queueItems.length > 0 ||
    Array.from(roomStates.values()).some((s) => s.status === 'running');
  if (anyActive) {
    const existing = await chrome.alarms.get(ALARM_NAMES.KEEPALIVE);
    if (!existing) {
      await chrome.alarms.create(ALARM_NAMES.KEEPALIVE, { periodInMinutes: 0.5 });
    }
  } else {
    await chrome.alarms.clear(ALARM_NAMES.KEEPALIVE);
  }
}

async function syncPatrolAlarm(settingsOverride = null, { forceRecreate = false } = {}) {
  return withStorageLock(ALARM_NAMES.PATROL, async () => {
    try {
      const settings = settingsOverride || (await getGlobalSettings());
      const existing = await chrome.alarms.get(ALARM_NAMES.PATROL);

      if (!settings.autoPatrolEnabled) {
        if (existing) {
          await chrome.alarms.clear(ALARM_NAMES.PATROL);
        }
        return;
      }

      const period = clampNum(
        settings.patrolIntervalMin,
        1,
        120,
        DEFAULT_GLOBAL_SETTINGS.patrolIntervalMin
      );
      const samePeriod =
        existing &&
        Number.isFinite(Number(existing.periodInMinutes)) &&
        Math.abs(Number(existing.periodInMinutes) - period) < 1e-6;

      // 已有相同周期的巡检闹钟时绝不清空重建，防止 SW 休眠唤醒后无限重置倒计时
      if (!forceRecreate && samePeriod) {
        return;
      }

      if (existing) {
        await chrome.alarms.clear(ALARM_NAMES.PATROL);
      }
      await chrome.alarms.create(ALARM_NAMES.PATROL, {
        delayInMinutes: period,
        periodInMinutes: period,
      });
    } catch (err) {
      console.warn('[BiliAutoLike] syncPatrolAlarm failed:', err);
    }
  });
}

async function recoverSessionQueueIfIdle() {
  if (sessionQueueRecoveryPromise) {
    return sessionQueueRecoveryPromise;
  }
  if (patrolState.queueRunning || patrolState.queueItems.length > 0 || patrolState.isPatrolling) {
    return;
  }
  const gen = queueCancelGeneration;
  const task = (async () => {
    try {
      const saved = await loadSessionQueue();
      if (
        gen !== queueCancelGeneration ||
        patrolState.queueRunning ||
        patrolState.queueItems.length > 0 ||
        patrolState.isPatrolling ||
        patrolState.queueStopRequested
      ) {
        return;
      }
      if (saved.length > 0) {
        patrolState.queueItems = saved.map((item) => ({ roomId: Number(item.roomId) }));
        for (const item of patrolState.queueItems) {
          const st = ensureRoomState(item.roomId);
          if (st.status !== 'running' && st.status !== 'paused') {
            st.status = 'queued';
            st.statusText = Number(st.meta?.liveStatus) === 1
              ? '排队等待串行执行...'
              : '排队中（离线任务）';
          }
        }
        appendGlobalLog(`Service Worker 重启后恢复未完成串行队列 (${saved.length} 个房间)`, 'info');
        processSerialQueue().catch((err) => {
          console.warn('[BiliAutoLike] Recovered serial queue failed:', err);
        });
      }
    } finally {
      if (sessionQueueRecoveryPromise === task) {
        sessionQueueRecoveryPromise = null;
      }
    }
  })();

  sessionQueueRecoveryPromise = task;
  return task;
}

// ===== Helpers =====

const SW_KEEPALIVE_SLICE_MS = 20_000;

async function sleepInterruptible(roomId, totalMs) {
  const ctrl = ensureController(roomId);
  const ms = Math.max(0, totalMs);
  if (ctrl.abortFlag || ctrl.pauseFlag) return false;
  if (ms === 0) return true;

  const signal = ctrl.abortController?.signal;
  if (signal?.aborted) return false;

  const endAt = Date.now() + ms;
  while (Date.now() < endAt) {
    if (ctrl.abortFlag || ctrl.pauseFlag || signal?.aborted) return false;
    const stepMs = Math.min(SW_KEEPALIVE_SLICE_MS, endAt - Date.now());
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => finish();
      const timer = setTimeout(finish, stepMs);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
    if (ctrl.abortFlag || ctrl.pauseFlag || signal?.aborted) return false;
    // 长间隔等待时每 20s 轻触一次 storage.session，防止 MV3 Service Worker 因 30s 空闲被回收
    if (Date.now() < endAt) {
      await (chrome.storage.session || chrome.storage.local)
        .get(STORAGE_KEYS.PATROL_QUEUE)
        .catch(() => {});
    }
  }

  return !(ctrl.abortFlag || ctrl.pauseFlag);
}

async function sleepQueueCooldown(totalMs) {
  const end = Date.now() + Math.max(0, totalMs);
  let lastPingAt = Date.now();
  while (Date.now() < end) {
    if (patrolState.queueStopRequested) return false;
    const chunk = Math.min(250, end - Date.now());
    await new Promise((r) => setTimeout(r, chunk));
    if (Date.now() - lastPingAt >= SW_KEEPALIVE_SLICE_MS && Date.now() < end) {
      lastPingAt = Date.now();
      await (chrome.storage.session || chrome.storage.local)
        .get(STORAGE_KEYS.PATROL_QUEUE)
        .catch(() => {});
    }
  }
  return !patrolState.queueStopRequested;
}

function computeDelayMs(baseSec, jitterSec) {
  const jitter = jitterSec > 0 ? Math.random() * jitterSec : 0;
  return Math.round((baseSec + jitter) * 1000);
}

function getCandidateEmoticons(state, settings) {
  const unlocked = state.emoticons?.unlocked || [];
  let pool = unlocked.filter((e) => {
    if (settings.emoticonScope === 'fans_only') return e.category === 'fans';
    if (settings.emoticonScope === 'room_only') return e.category === 'room';
    return e.category === 'fans' || e.category === 'room';
  });

  if (state.roomConfig?.emoticonMode === 'manual') {
    const selectedSet = new Set(state.roomConfig.selectedEmoticons || []);
    pool = pool.filter((e) => selectedSet.has(e.unique));
  }

  return pool;
}

function pickNextEmoticon(roomId, pool, mode) {
  if (!pool.length) return null;
  const ctrl = ensureController(roomId);

  if (pool.length === 1) {
    ctrl.lastEmoticonUnique = pool[0].unique;
    return pool[0];
  }

  if (mode === 'manual') {
    const idx = ctrl.manualIndex % pool.length;
    ctrl.manualIndex += 1;
    const chosen = pool[idx];
    ctrl.lastEmoticonUnique = chosen.unique;
    return chosen;
  }

  const filtered = pool.filter((e) => e.unique !== ctrl.lastEmoticonUnique);
  const source = filtered.length ? filtered : pool;
  const chosen = source[Math.floor(Math.random() * source.length)];
  ctrl.lastEmoticonUnique = chosen.unique;
  return chosen;
}

function isRateLimitError(err) {
  const msg = String(err?.message || '').toLowerCase();
  const code = Number(err?.code);
  const httpStatus = Number(err?.httpStatus);
  return (
    httpStatus === 412 ||
    httpStatus === 429 ||
    code === 412 ||
    code === 429 ||
    code === 10030 ||
    code === 10031 ||
    code === -509 ||
    msg.includes('频率') ||
    msg.includes('过快') ||
    msg.includes('repeat') ||
    msg.includes('msg in') ||
    msg.includes('in 1s') ||
    msg.includes('too fast') ||
    msg.includes('太快') ||
    msg.includes('稍后') ||
    msg.includes('风控')
  );
}

function canEmoticonInLiveState(isLive, settings, manualTrigger = false) {
  if (manualTrigger) return true;
  if (settings.emoticonLiveMode === 'offline_only') return !isLive;
  if (settings.emoticonLiveMode === 'anytime') return true;
  return Boolean(isLive);
}

function evaluateRoomWorkPlan({
  liveStatus = 0,
  settings,
  medal = null,
  dailyEntry = null,
  roomConfig = null,
  manualTrigger = false,
}) {
  const isLive = Number(liveStatus) === 1;
  const isRound = Number(liveStatus) === 2;
  const offlineLabel = isRound ? '轮播中' : '未开播';
  const isManualCount = settings.countMode === 'manual';

  if (!isManualCount) {
    if (medal?.hasMedal && medal.isLighted && medal.reachFreeIntimacyLimit) {
      return {
        isFullyDone: true,
        runLightNow: false,
        runLikesNow: false,
        runEmoticonsNow: false,
        shouldRunNow: false,
        likesPending: false,
        emoticonPending: false,
        likesDeferredOffline: false,
        emoticonsDeferred: false,
        waitingStatusText: FREE_LIMIT_STATUS_TEXT,
      };
    }

    if (!medal?.hasMedal) {
      return {
        isFullyDone: false,
        runLightNow: false,
        runLikesNow: false,
        runEmoticonsNow: false,
        shouldRunNow: false,
        likesPending: false,
        emoticonPending: false,
        likesDeferredOffline: false,
        emoticonsDeferred: false,
        waitingStatusText: isLive ? '直播中 · 未拥有粉丝牌' : `${offlineLabel} · 未拥有粉丝牌`,
      };
    }

    if (!medal.isLighted) {
      const runLightNow = Boolean(
        settings.enableLightMedal && (isLive || settings.allowOfflineLightMedal || manualTrigger)
      );
      let waitingStatusText;
      if (!settings.enableLightMedal) {
        waitingStatusText = '勋章已熄灭（未开启自动点亮）';
      } else if (!isLive && !settings.allowOfflineLightMedal && !manualTrigger) {
        waitingStatusText = `${offlineLabel} · 勋章已熄灭（未开启离线保牌）`;
      } else if (isLive) {
        waitingStatusText = `直播中 · 勋章已熄灭（需点赞${medal.lightLikeTask?.targetClicks || 30}次）`;
      } else {
        waitingStatusText = `${offlineLabel} · 勋章已熄灭（允许离线保牌点亮）`;
      }
      return {
        isFullyDone: false,
        runLightNow,
        runLikesNow: false,
        runEmoticonsNow: false,
        shouldRunNow: runLightNow,
        likesPending: false,
        emoticonPending: false,
        likesDeferredOffline: false,
        emoticonsDeferred: false,
        waitingStatusText,
      };
    }

    const likeDone =
      !settings.enableIntimacyLike ||
      !medal.intimacyLikeTask ||
      medal.intimacyLikeTask.isDone ||
      Boolean(dailyEntry?.likesDone);
    const emoNoAvail = Boolean(dailyEntry?.emoticonNoAvailable && roomConfig?.emoticonMode !== 'manual');
    const emoDone =
      !settings.enableIntimacyEmoticon ||
      !medal.intimacyDanmuTask ||
      medal.intimacyDanmuTask.isDone ||
      Boolean(dailyEntry?.emoticonsDone) ||
      emoNoAvail;
    const likesPending = !likeDone;
    const emoticonPending = !emoDone;
    const isFullyDone = !likesPending && !emoticonPending;
    const runLikesNow = likesPending && isLive;
    const runEmoticonsNow = emoticonPending && canEmoticonInLiveState(isLive, settings, manualTrigger);
    const likesDeferredOffline = likesPending && !runLikesNow;
    const emoticonsDeferred = emoticonPending && !runEmoticonsNow;
    const shouldRunNow = runLikesNow || runEmoticonsNow;

    let waitingStatusText = '';
    if (isFullyDone) {
      waitingStatusText = dailyEntry?.summary || (emoNoAvail ? NO_EMOTICON_DONE_TEXT : '今日点赞与弹幕任务均已完成');
    } else if (shouldRunNow) {
      waitingStatusText = isLive ? '直播中 · 待执行任务' : `${offlineLabel} · 待执行离线表情`;
    } else if (likesDeferredOffline && !emoticonPending) {
      waitingStatusText = dailyEntry?.emoticonsDone
        ? `${offlineLabel} · 表情已完成，待开播点赞`
        : `${offlineLabel} · 待开播执行点赞`;
    } else if (emoticonsDeferred && !likesPending) {
      waitingStatusText = isLive
        ? dailyEntry?.likesDone
          ? '直播中 · 点赞已完成，待下播发表情'
          : '直播中 · 待下播发表情'
        : `${offlineLabel} · 待开播发表情`;
    } else if (likesDeferredOffline && emoticonsDeferred) {
      waitingStatusText = `${offlineLabel} · 暂不执行`;
    } else {
      waitingStatusText = isLive ? '直播中 · 暂不执行' : `${offlineLabel} · 暂不执行`;
    }

    return {
      isFullyDone,
      runLightNow: false,
      runLikesNow,
      runEmoticonsNow,
      shouldRunNow,
      likesPending,
      emoticonPending,
      likesDeferredOffline,
      emoticonsDeferred,
      waitingStatusText,
    };
  }

  // 手动指定次数模式
  const needsLight = Boolean(settings.enableLightMedal && medal?.hasMedal && !medal.isLighted);
  const runLightNow = needsLight && (isLive || settings.allowOfflineLightMedal || manualTrigger);
  const likesPending = Boolean(
    settings.enableIntimacyLike && settings.manualLikeCount > 0 && (manualTrigger || !dailyEntry?.likesDone)
  );
  const emoNoAvail = Boolean(!manualTrigger && dailyEntry?.emoticonNoAvailable && roomConfig?.emoticonMode !== 'manual');
  const emoticonPending = Boolean(
    settings.enableIntimacyEmoticon &&
      settings.manualEmoticonCount > 0 &&
      (manualTrigger || (!dailyEntry?.emoticonsDone && !emoNoAvail))
  );
  const isFullyDone =
    !manualTrigger && (isRoomFullyDoneRec(dailyEntry) || (!needsLight && !likesPending && !emoticonPending));
  const runLikesNow = likesPending && isLive;
  const runEmoticonsNow = emoticonPending && canEmoticonInLiveState(isLive, settings, manualTrigger);
  const likesDeferredOffline = likesPending && !runLikesNow;
  const emoticonsDeferred = emoticonPending && !runEmoticonsNow;
  const shouldRunNow = runLightNow || runLikesNow || runEmoticonsNow;

  let waitingStatusText = '';
  if (isFullyDone) {
    waitingStatusText = dailyEntry?.summary || '今日任务已全部完成';
  } else if (shouldRunNow) {
    waitingStatusText = isLive
      ? '直播中 · 待执行手动任务'
      : runEmoticonsNow
        ? `${offlineLabel} · 待执行离线表情`
        : `${offlineLabel} · 勋章已熄灭（允许离线保牌点亮）`;
  } else if (likesDeferredOffline && !emoticonPending && !needsLight) {
    waitingStatusText = dailyEntry?.emoticonsDone
      ? `${offlineLabel} · 表情已完成，待开播点赞`
      : `${offlineLabel} · 待开播执行点赞`;
  } else if (emoticonsDeferred && !likesPending && !needsLight) {
    waitingStatusText = isLive
      ? dailyEntry?.likesDone
        ? '直播中 · 点赞已完成，待下播发表情'
        : '直播中 · 待下播发表情'
      : `${offlineLabel} · 待开播发表情`;
  } else if (needsLight && !runLightNow) {
    waitingStatusText = `${offlineLabel} · 勋章已熄灭（未开启离线保牌）`;
  } else {
    waitingStatusText = isLive ? '直播中 · 暂不执行' : `${offlineLabel} · 暂不执行`;
  }

  return {
    isFullyDone,
    runLightNow,
    runLikesNow,
    runEmoticonsNow,
    shouldRunNow,
    likesPending,
    emoticonPending,
    likesDeferredOffline,
    emoticonsDeferred,
    waitingStatusText,
  };
}

function formatIdleStatusForLiveState(liveStatus, settings, dailyEntry = null, medal = null, roomConfig = null) {
  if (isRoomFullyDoneRec(dailyEntry)) {
    return dailyEntry.summary || '今日点赞与弹幕任务均已完成';
  }
  if (medal) {
    return evaluateRoomWorkPlan({
      liveStatus,
      settings,
      medal,
      dailyEntry,
      roomConfig,
      manualTrigger: false,
    }).waitingStatusText;
  }
  const isLive = Number(liveStatus) === 1;
  const isRound = Number(liveStatus) === 2;
  const offlineLabel = isRound ? '轮播中' : '未开播';
  const canEmoNow =
    settings.enableIntimacyEmoticon &&
    canEmoticonInLiveState(isLive, settings, false) &&
    !dailyEntry?.emoticonsDone &&
    !(dailyEntry?.emoticonNoAvailable && roomConfig?.emoticonMode !== 'manual');
  const canLikeNow = settings.enableIntimacyLike && isLive && !dailyEntry?.likesDone;
  if (isLive) {
    if (canLikeNow || canEmoNow) return '直播中 · 待巡检';
    if (dailyEntry?.likesDone && settings.enableIntimacyEmoticon && settings.emoticonLiveMode === 'offline_only') {
      return '直播中 · 点赞已完成，待下播发表情';
    }
    return '直播中 · 待巡检';
  }
  if (canEmoNow) return `${offlineLabel} · 待执行离线表情`;
  if (dailyEntry?.emoticonsDone && settings.enableIntimacyLike && !dailyEntry?.likesDone) {
    return `${offlineLabel} · 表情已完成，待开播点赞`;
  }
  return `${offlineLabel} · 暂不执行`;
}

function isRoomTaskComplete(medal, settings) {
  if (!medal?.hasMedal || !medal.isLighted) return false;
  if (medal.reachFreeIntimacyLimit) return true;
  const likeDone = !settings.enableIntimacyLike || !medal.intimacyLikeTask || medal.intimacyLikeTask.isDone;
  const danmuDone = !settings.enableIntimacyEmoticon || !medal.intimacyDanmuTask || medal.intimacyDanmuTask.isDone;
  return likeDone && danmuDone;
}

// ===== Room Refresh & Execution Engine =====

async function refreshRoomState(rawRoomId, { silent = false, presetMeta = null } = {}) {
  await ensureLogsLoaded();
  await ensureDailyRecords();
  const auth = await getAuthContext();
  await ensureActiveAccount(auth);
  let meta = presetMeta;

  if (!meta) {
    try {
      meta = await fetchRoomMeta(rawRoomId);
    } catch (err) {
      const fallbackState = ensureRoomState(rawRoomId);
      fallbackState.loggedIn = auth.loggedIn;
      fallbackState.uid = auth.loggedIn ? Number(auth.uid || 0) : 0;
      if (
        fallbackState.status !== 'running' &&
        fallbackState.status !== 'paused' &&
        fallbackState.status !== 'queued'
      ) {
        fallbackState.status = 'error';
        fallbackState.errorText = err.message;
        fallbackState.statusText = '加载房间失败';
      }
      appendLog(rawRoomId, `加载房间信息失败: ${err.message}`, 'error');
      await broadcastState(rawRoomId);
      return fallbackState;
    }
  }

  const realRoomId = Number(meta.roomId);
  const rawId = Number(rawRoomId);
  registerShortRoomMapping(meta.shortId, realRoomId);
  if (rawId > 0 && rawId !== realRoomId) {
    registerShortRoomMapping(rawId, realRoomId);
    const rawState = roomStates.get(rawId);
    if (rawState && !rawState.meta) {
      roomStates.delete(rawId);
    }
  }
  const state = ensureRoomState(realRoomId);
  state.loggedIn = auth.loggedIn;
  state.uid = auth.loggedIn ? Number(auth.uid || 0) : 0;
  state.meta = {
    ...(state.meta || {}),
    ...meta,
    shortId: Number(meta.shortId || state.meta?.shortId || 0),
  };
  state.roomConfig = await getRoomConfig(realRoomId);

  if (!auth.loggedIn) {
    if (state.status !== 'running' && state.status !== 'paused' && state.status !== 'queued') {
      state.status = 'error';
      state.phase = 'error';
      state.statusText = '未登录 B 站';
      state.errorText = '请先在当前浏览器登录 Bilibili 账号';
    }
    await broadcastState(realRoomId);
    return state;
  }

  if (!silent && state.status !== 'running' && state.status !== 'paused' && state.status !== 'queued') {
    state.status = 'loading';
    state.statusText = '同步任务状态...';
    await broadcastState(realRoomId);
  }

  try {
    const [medal, emoticons] = await Promise.all([
      fetchMedalTaskInfo(realRoomId, meta.anchorId, auth.csrf),
      fetchRoomEmoticons(realRoomId),
    ]);

    state.medal = medal;
    state.emoticons = emoticons;
    state.emoticonsLoaded = true;
    state.refreshedDate = beijingDateStr();
    state.errorText = '';
    await syncFreeLimitNotification(realRoomId, meta.anchorName, medal);
    await persistRoomMedalProgress(realRoomId, medal, state.sessionStats);

    const [globalSettings, dailyRec] = await Promise.all([
      getGlobalSettings(),
      ensureDailyRecords(),
    ]);
    const settings = getEffectiveSettings(globalSettings, state.roomConfig);

    if (state.status !== 'running' && state.status !== 'paused' && state.status !== 'queued') {
      const isAutoCount = settings.countMode === 'auto';
      const roomKey = String(realRoomId);
      let prevDone = dailyRec.rooms[roomKey] || null;

      if (isAutoCount && medal.hasMedal && medal.isLighted) {
        const progressPatch = {};
        if (medal.intimacyLikeTask?.isDone && !prevDone?.likesDone) {
          progressPatch.likesDone = true;
        }
        if (medal.intimacyDanmuTask?.isDone && !prevDone?.emoticonsDone) {
          progressPatch.emoticonsDone = true;
        }
        if (Object.keys(progressPatch).length > 0) {
          const updatedRec = await updateRoomDailyProgress(realRoomId, progressPatch);
          prevDone = updatedRec.rooms[roomKey] || null;
        }
      }

      if (
        prevDone?.emoticonNoAvailable &&
        medal.hasMedal &&
        medal.isLighted &&
        state.roomConfig?.emoticonMode !== 'manual' &&
        getCandidateEmoticons(state, settings).length > 0
      ) {
        const clearedRec = await clearRoomEmoticonDailyFlags(realRoomId);
        prevDone = clearedRec.rooms[roomKey] || null;
      }

      if (!medal.hasMedal) {
        if (isAutoCount && !silent && isRoomFullyDoneRec(prevDone)) {
          const unmarked = await unmarkRoomDoneToday(realRoomId);
          prevDone = unmarked.rooms[roomKey] || null;
        }
        state.status = !isAutoCount && isRoomFullyDoneRec(prevDone) ? 'done' : 'idle';
        state.phase = state.status;
        state.statusText = !isAutoCount && isRoomFullyDoneRec(prevDone)
          ? prevDone.summary || '今日任务已全部完成'
          : '未拥有本房粉丝牌';
      } else if (!medal.isLighted) {
        if (!isAutoCount && !settings.enableLightMedal && isRoomFullyDoneRec(prevDone)) {
          state.status = 'done';
          state.phase = 'done';
          state.statusText = prevDone.summary || '今日任务已全部完成';
        } else {
          if (isRoomFullyDoneRec(prevDone) || prevDone?.emoticonNoAvailable) {
            const clearedRec = await clearRoomEmoticonDailyFlags(realRoomId);
            prevDone = clearedRec.rooms[roomKey] || null;
          }
          state.status = 'idle';
          state.phase = 'idle';
          state.statusText = evaluateRoomWorkPlan({
            liveStatus: state.meta?.liveStatus ?? 0,
            settings,
            medal,
            dailyEntry: prevDone,
            roomConfig: state.roomConfig,
            manualTrigger: false,
          }).waitingStatusText;
        }
      } else if (isAutoCount && medal.reachFreeIntimacyLimit) {
        state.status = 'done';
        state.phase = 'done';
        state.statusText = FREE_LIMIT_STATUS_TEXT;
        await markRoomDoneToday(realRoomId, state.statusText);
      } else if (isAutoCount && isRoomTaskComplete(medal, settings)) {
        state.status = 'done';
        state.phase = 'done';
        state.statusText = Number(state.meta?.liveStatus) === 1 ? '今日点赞与弹幕任务均已完成' : '未开播 · 今日任务已完成';
        await markRoomDoneToday(realRoomId, state.statusText);
      } else if (!isAutoCount && isRoomFullyDoneRec(prevDone)) {
        state.status = 'done';
        state.phase = 'done';
        state.statusText = prevDone.summary || '今日任务已全部完成';
      } else {
        const prevDoneSummary = prevDone?.summary || '';
        const likesPending =
          settings.enableIntimacyLike &&
          medal.intimacyLikeTask &&
          !medal.intimacyLikeTask.isDone;
        if (
          isAutoCount &&
          prevDoneSummary === NO_EMOTICON_DONE_TEXT &&
          !likesPending &&
          state.roomConfig?.emoticonMode !== 'manual' &&
          getCandidateEmoticons(state, settings).length === 0
        ) {
          state.status = 'done';
          state.phase = 'done';
          state.statusText = NO_EMOTICON_DONE_TEXT;
        } else {
          if (isAutoCount && isRoomFullyDoneRec(prevDone) && (!silent || prevDoneSummary === FREE_LIMIT_STATUS_TEXT || likesPending)) {
            const unmarked = await unmarkRoomDoneToday(realRoomId);
            prevDone = unmarked.rooms[roomKey] || null;
          }
          const plan = evaluateRoomWorkPlan({
            liveStatus: state.meta?.liveStatus ?? 0,
            settings,
            medal,
            dailyEntry: prevDone,
            roomConfig: state.roomConfig,
            manualTrigger: false,
          });
          if (plan.isFullyDone && isAutoCount) {
            state.status = 'done';
            state.phase = 'done';
            state.statusText = plan.waitingStatusText;
            await markRoomDoneToday(realRoomId, state.statusText);
          } else {
            state.status = 'idle';
            state.phase = 'idle';
            state.statusText = plan.waitingStatusText;
          }
        }
      }
    }

    if (!silent) {
      const medalSummary = medal.hasMedal
        ? `${medal.medalName} LV.${medal.level} (${medal.isLighted ? '已点亮' : '已熄灭'})`
        : '无本房粉丝牌';
      appendLog(
        realRoomId,
        `已同步状态: ${medalSummary}，可用房间/粉丝团表情 ${emoticons.unlocked.length} 个`,
        'info'
      );
    }
  } catch (err) {
    state.errorText = err.message;
    if (state.status !== 'running' && state.status !== 'paused' && state.status !== 'queued') {
      state.status = 'error';
      state.statusText = '同步失败';
    }
    appendLog(realRoomId, `同步状态失败: ${err.message}`, 'error');
  }

  if (!silent) {
    await flushLogsNow().catch(() => {});
  }
  await broadcastState(realRoomId);
  return state;
}

async function runLightMedalPhase(roomId, auth, settings) {
  const state = ensureRoomState(roomId);
  const ctrl = ensureController(roomId);
  const targetLikes = state.medal?.lightLikeTask?.targetClicks || 30;

  state.phase = 'lighting';
  state.sessionStats.lightLikesTarget = targetLikes;
  state.statusText = `点亮勋章中 (${state.sessionStats.lightLikesSent}/${targetLikes})`;
  appendLog(roomId, `检测到勋章已熄灭，开始点赞 ${targetLikes} 次点亮勋章`, 'info');
  await broadcastState(roomId);

  let extraCheckAttempts = 0;
  let consecutiveRateLimits = 0;
  let pendingExtraClicks = false;

  while (!ctrl.abortFlag && !ctrl.pauseFlag) {
    if (pendingExtraClicks) {
      const extraClicks = Math.min(5, settings.likeBatchSize);
      try {
        await sendRoomLike({
          roomId,
          anchorId: state.meta.anchorId,
          uid: auth.uid,
          csrf: auth.csrf,
          clickTime: extraClicks,
          signal: ctrl.abortController?.signal,
        });
        consecutiveRateLimits = 0;
        pendingExtraClicks = false;
        state.sessionStats.lightLikesSent += extraClicks;
        await addDailyLikesSent(extraClicks).catch(() => {});
        await broadcastState(roomId);
      } catch (err) {
        if (ctrl.abortFlag || ctrl.pauseFlag || (err instanceof DOMException && err.name === 'AbortError')) {
          return false;
        }
        appendLog(roomId, `补发点亮点赞失败: ${err.message}`, 'error');
        if (isRateLimitError(err)) {
          consecutiveRateLimits += 1;
          if (consecutiveRateLimits >= MAX_CONSECUTIVE_RATE_LIMITS) {
            throw new Error(`补发点亮点赞连续触发风控/频率限制: ${err.message}`, { cause: err });
          }
          const ok = await sleepInterruptible(roomId, 6000);
          if (!ok) return false;
          continue;
        }
        throw err;
      }
    }

    const remaining = targetLikes - state.sessionStats.lightLikesSent;
    if (remaining > 0) {
      const clickTime = Math.min(settings.likeBatchSize, remaining);
      try {
        await sendRoomLike({
          roomId,
          anchorId: state.meta.anchorId,
          uid: auth.uid,
          csrf: auth.csrf,
          clickTime,
          signal: ctrl.abortController?.signal,
        });
        consecutiveRateLimits = 0;
        state.sessionStats.lightLikesSent += clickTime;
        await addDailyLikesSent(clickTime).catch(() => {});
        state.statusText = `点亮勋章中 (${state.sessionStats.lightLikesSent}/${targetLikes})`;
        appendLog(
          roomId,
          `点亮点赞 +${clickTime} (${state.sessionStats.lightLikesSent}/${targetLikes})`,
          'success',
          { verbose: true }
        );
        await broadcastState(roomId);
      } catch (err) {
        if (ctrl.abortFlag || ctrl.pauseFlag || (err instanceof DOMException && err.name === 'AbortError')) {
          return false;
        }
        appendLog(roomId, `点亮点赞失败: ${err.message}`, 'error');
        if (isRateLimitError(err)) {
          consecutiveRateLimits += 1;
          if (consecutiveRateLimits >= MAX_CONSECUTIVE_RATE_LIMITS) {
            throw new Error(`点亮点赞连续触发风控/频率限制: ${err.message}`, { cause: err });
          }
          const ok = await sleepInterruptible(roomId, 6000);
          if (!ok) return false;
          continue;
        }
        throw err;
      }

      if (state.sessionStats.lightLikesSent < targetLikes) {
        const delayMs = computeDelayMs(settings.likeIntervalSec, settings.randomJitterSec);
        const ok = await sleepInterruptible(roomId, delayMs);
        if (!ok) return false;
        continue;
      }
    }

    state.statusText = '点亮点赞完成，正在核验勋章状态...';
    await broadcastState(roomId);
    const okWait = await sleepInterruptible(roomId, 2500);
    if (!okWait) return false;

    const refreshedMedal = await fetchMedalTaskInfo(roomId, state.meta.anchorId, auth.csrf, {
      signal: ctrl.abortController?.signal,
    });
    state.medal = refreshedMedal;
    await persistRoomMedalProgress(roomId, refreshedMedal, state.sessionStats).catch(() => {});

    if (refreshedMedal.isLighted) {
      const anchorName = state.meta?.anchorName || `房间 ${roomId}`;
      appendLog(
        roomId,
        `勋章「${refreshedMedal.medalName} LV.${refreshedMedal.level}」点亮成功！正在刷新可用表情包...`,
        'success'
      );
      sendSystemNotification({
        category: 'medal_lighted',
        title: `勋章点亮成功 · ${anchorName}`,
        message: `粉丝牌「${refreshedMedal.medalName} LV.${refreshedMedal.level}」已重新点亮`,
        roomId,
      }).catch(() => {});
      try {
        state.emoticons = await fetchRoomEmoticons(roomId, {
          signal: ctrl.abortController?.signal,
        });
        state.emoticonsLoaded = true;
        await clearRoomEmoticonDailyFlags(roomId);
        appendLog(roomId, `表情包已刷新，当前可用粉丝团/限定表情 ${state.emoticons.unlocked.length} 个`, 'info');
      } catch (e) {
        if (ctrl.abortFlag || ctrl.pauseFlag) return false;
        appendLog(roomId, `刷新表情包失败: ${e.message}`, 'warn');
      }
      await broadcastState(roomId);
      return true;
    }

    extraCheckAttempts += 1;
    if (extraCheckAttempts >= 2) {
      appendLog(roomId, `已发送 ${targetLikes}+ 次点赞但接口暂未显示点亮，请稍后刷新核验`, 'warn');
      await broadcastState(roomId);
      return false;
    }

    appendLog(roomId, '服务器状态尚未更新为已点亮，补发轻量点赞并再次核验...', 'warn');
    pendingExtraClicks = true;
  }

  return false;
}

async function runIntimacyLikesPhase(roomId, auth, settings) {
  const state = ensureRoomState(roomId);
  const ctrl = ensureController(roomId);
  const isManualCount = settings.countMode === 'manual';

  state.phase = 'likes';

  if (isManualCount) {
    const target = settings.manualLikeCount;
    state.sessionStats.intimacyLikesTarget = target;
    if (target <= 0) {
      appendLog(roomId, '手动点赞目标为 0，跳过点赞阶段', 'info');
      return { status: 'done' };
    }
    appendLog(roomId, `开始手动点赞任务，目标 ${target} 次`, 'info');
    await broadcastState(roomId);

    let consecutiveRateLimits = 0;
    while (!ctrl.abortFlag && !ctrl.pauseFlag && state.sessionStats.intimacyLikesSent < target) {
      const remaining = target - state.sessionStats.intimacyLikesSent;
      const clickTime = Math.min(settings.likeBatchSize, remaining);
      try {
        await sendRoomLike({
          roomId,
          anchorId: state.meta.anchorId,
          uid: auth.uid,
          csrf: auth.csrf,
          clickTime,
          signal: ctrl.abortController?.signal,
        });
        consecutiveRateLimits = 0;
        state.sessionStats.intimacyLikesSent += clickTime;
        await addDailyLikesSent(clickTime).catch(() => {});
        state.statusText = `点赞中 (${state.sessionStats.intimacyLikesSent}/${target})`;
        appendLog(
          roomId,
          `点赞 +${clickTime} (${state.sessionStats.intimacyLikesSent}/${target})`,
          'success',
          { verbose: true }
        );
        await broadcastState(roomId);
      } catch (err) {
        if (ctrl.abortFlag || ctrl.pauseFlag || (err instanceof DOMException && err.name === 'AbortError')) {
          return { status: 'stopped' };
        }
        appendLog(roomId, `点赞失败: ${err.message}`, 'error');
        if (isRateLimitError(err)) {
          consecutiveRateLimits += 1;
          if (consecutiveRateLimits >= MAX_CONSECUTIVE_RATE_LIMITS) {
            throw new Error(`点赞连续触发风控/频率限制: ${err.message}`, { cause: err });
          }
          const ok = await sleepInterruptible(roomId, 6000);
          if (!ok) return { status: 'stopped' };
          continue;
        }
        throw err;
      }

      if (state.sessionStats.intimacyLikesSent < target) {
        const ok = await sleepInterruptible(
          roomId,
          computeDelayMs(settings.likeIntervalSec, settings.randomJitterSec)
        );
        if (!ok) return { status: 'stopped' };
      }
    }

    if (ctrl.abortFlag || ctrl.pauseFlag) return { status: 'stopped' };
    appendLog(roomId, `手动点赞完成：共点赞 ${state.sessionStats.intimacyLikesSent} 次`, 'success');
    state.medal = await fetchMedalTaskInfo(roomId, state.meta.anchorId, auth.csrf, {
      signal: ctrl.abortController?.signal,
    });
    await broadcastState(roomId);
    return { status: 'done' };
  }

  let likeTask = state.medal?.intimacyLikeTask;
  if (!likeTask || likeTask.isDone) {
    appendLog(roomId, '亲密度点赞任务今日已完成，跳过', 'info');
    return { status: 'done' };
  }

  if (state.medal?.reachFreeIntimacyLimit) {
    await syncFreeLimitNotification(roomId, state.meta?.anchorName, state.medal);
    appendLog(roomId, '免费暂存亲密度已满 100（需投喂粉丝灯牌结算），跳过点赞任务', 'warn');
    return { status: 'done' };
  }

  const clicksPerCycle = likeTask.clicksPerUnit || 30;
  let clicksSinceCheck = 0;
  let clicksInThisRun = 0;
  let lastProgress = likeTask.current;
  let stalledCycles = 0;
  let consecutiveRateLimits = 0;
  const maxSafetyClicks = Math.max(600, (likeTask.max - likeTask.current + 1) * clicksPerCycle + 60);

  const remainingUnits = Math.max(0, Number(likeTask.max || 0) - Number(likeTask.current || 0));
  const estClicks = remainingUnits * clicksPerCycle;
  appendLog(
    roomId,
    `开始亲密度点赞任务（每 ${clicksPerCycle} 赞记 1 次 · 进度 ${likeTask.current}/${likeTask.max}，预计需点赞 ${estClicks} 次）`,
    'info'
  );
  await broadcastState(roomId);

  while (!ctrl.abortFlag && !ctrl.pauseFlag) {
    if (clicksInThisRun >= maxSafetyClicks) {
      const reason = `点赞达安全上限(${likeTask.current}/${likeTask.max})`;
      appendLog(roomId, `已达本次安全点赞上限 (${maxSafetyClicks})，停止点赞阶段`, 'warn');
      return { status: 'incomplete', reason };
    }

    const remainingInCycle = Math.max(1, clicksPerCycle - clicksSinceCheck);
    const clickTime = Math.min(settings.likeBatchSize, remainingInCycle);

    try {
      await sendRoomLike({
        roomId,
        anchorId: state.meta.anchorId,
        uid: auth.uid,
        csrf: auth.csrf,
        clickTime,
        signal: ctrl.abortController?.signal,
      });
      consecutiveRateLimits = 0;
      state.sessionStats.intimacyLikesSent += clickTime;
      await addDailyLikesSent(clickTime).catch(() => {});
      clicksInThisRun += clickTime;
      clicksSinceCheck += clickTime;
      state.statusText = `亲密度点赞 ${likeTask.current}/${likeTask.max} (本次已赞${state.sessionStats.intimacyLikesSent})`;
      appendLog(
        roomId,
        `亲密度点赞 +${clickTime} (本轮 ${clicksSinceCheck}/${clicksPerCycle}，任务 ${likeTask.current}/${likeTask.max})`,
        'success',
        { verbose: true }
      );
      await broadcastState(roomId);
    } catch (err) {
      if (ctrl.abortFlag || ctrl.pauseFlag || (err instanceof DOMException && err.name === 'AbortError')) {
        return { status: 'stopped' };
      }
      appendLog(roomId, `点赞失败: ${err.message}`, 'error');
      if (isRateLimitError(err)) {
        consecutiveRateLimits += 1;
        if (consecutiveRateLimits >= MAX_CONSECUTIVE_RATE_LIMITS) {
          throw new Error(`亲密度点赞连续触发风控/频率限制: ${err.message}`, { cause: err });
        }
        const ok = await sleepInterruptible(roomId, 6000);
        if (!ok) return { status: 'stopped' };
        continue;
      }
      throw err;
    }

    if (clicksSinceCheck >= clicksPerCycle) {
      clicksSinceCheck = 0;
      const okCheckWait = await sleepInterruptible(roomId, 1800);
      if (!okCheckWait) return { status: 'stopped' };

      const updatedMedal = await fetchMedalTaskInfo(roomId, state.meta.anchorId, auth.csrf, {
        signal: ctrl.abortController?.signal,
      });
      state.medal = updatedMedal;
      likeTask = updatedMedal.intimacyLikeTask;
      await persistRoomMedalProgress(roomId, updatedMedal, state.sessionStats).catch(() => {});
      await broadcastState(roomId);

      if (!likeTask || likeTask.isDone) {
        appendLog(
          roomId,
          `亲密度点赞完成：本次共点赞 ${clicksInThisRun} 次（${likeTask?.subTitle || '已达上限'}）`,
          'success'
        );
        return { status: 'done' };
      }

      if (updatedMedal.reachFreeIntimacyLimit) {
        await syncFreeLimitNotification(roomId, state.meta?.anchorName, updatedMedal);
        appendLog(roomId, '免费暂存亲密度已满 100（需投喂粉丝灯牌结算），停止点赞任务', 'warn');
        return { status: 'done' };
      }

      if (likeTask.current > lastProgress) {
        lastProgress = likeTask.current;
        stalledCycles = 0;
      } else {
        stalledCycles += 1;
        if (stalledCycles >= 2) {
          const reason = `点赞进度停滞(${likeTask.current}/${likeTask.max})`;
          appendLog(
            roomId,
            `连续 ${stalledCycles} 轮点赞进度未增长 (${likeTask.current}/${likeTask.max})，自动停止点赞`,
            'warn'
          );
          return { status: 'incomplete', reason };
        }
      }
    }

    const okDelay = await sleepInterruptible(
      roomId,
      computeDelayMs(settings.likeIntervalSec, settings.randomJitterSec)
    );
    if (!okDelay) return { status: 'stopped' };
  }

  return { status: 'stopped' };
}

async function runIntimacyEmoticonsPhase(roomId, auth, settings) {
  const state = ensureRoomState(roomId);
  const ctrl = ensureController(roomId);
  const isManualCount = settings.countMode === 'manual';

  state.phase = 'emoticons';
  state.sessionStats.emoticonSkippedReason = '';

  if (!isManualCount) {
    const danmuTask = state.medal?.intimacyDanmuTask;
    if (!danmuTask || danmuTask.isDone) {
      appendLog(roomId, '亲密度发弹幕任务今日已完成，跳过', 'info');
      return { status: 'done' };
    }
    if (state.medal?.reachFreeIntimacyLimit) {
      await syncFreeLimitNotification(roomId, state.meta?.anchorName, state.medal);
      appendLog(roomId, '免费暂存亲密度已满 100（需投喂粉丝灯牌结算），跳过发表情包任务', 'warn');
      return { status: 'done' };
    }
  } else if (settings.manualEmoticonCount <= 0) {
    appendLog(roomId, '手动发表情包目标为 0，跳过', 'info');
    return { status: 'done' };
  }

  try {
    state.emoticons = await fetchRoomEmoticons(roomId, {
      signal: ctrl.abortController?.signal,
    });
    state.emoticonsLoaded = true;
  } catch (err) {
    if (ctrl.abortFlag || ctrl.pauseFlag || (err instanceof DOMException && err.name === 'AbortError')) {
      return { status: 'stopped' };
    }
    appendLog(roomId, `刷新表情包列表失败: ${err.message}`, 'warn');
  }

  const pool = getCandidateEmoticons(state, settings);
  if (pool.length === 0) {
    const isManualEmo = state.roomConfig?.emoticonMode === 'manual';
    const reason = isManualEmo
      ? '手动模式下未选择可用表情包，已跳过发送'
      : '本直播间没有已解锁的粉丝团或房间限定表情包，按规则不发送';
    state.sessionStats.emoticonSkippedReason = reason;
    appendLog(roomId, reason, 'warn');
    await broadcastState(roomId);
    if (isManualEmo) {
      return { status: 'incomplete', reason: '手动模式未选择表情包' };
    }
    return { status: 'done' };
  }

  let danmuTask = state.medal?.intimacyDanmuTask;
  const targetManual = settings.manualEmoticonCount;
  if (isManualCount) {
    state.sessionStats.emoticonsTarget = targetManual;
    appendLog(roomId, `开始手动发表情包任务，目标 ${targetManual} 次（候选池 ${pool.length} 个）`, 'info');
  } else {
    state.sessionStats.emoticonsTarget = Math.max(1, danmuTask.max - danmuTask.current);
    appendLog(
      roomId,
      `开始亲密度表情包任务 (${danmuTask.subTitle || `${danmuTask.current}/${danmuTask.max}`}，候选池 ${pool.length} 个)`,
      'info'
    );
  }
  await broadcastState(roomId);

  const EMOTICON_SETTLE_MS = 3000;
  const EMOTICON_FINAL_RECHECK_MS = 5000;
  let consecutiveRateLimits = 0;
  let sendsInThisRun = 0;
  let lastProgress = danmuTask?.current ?? 0;
  let sendsWithoutProgress = 0;
  let needsPreSendRecheck = false;
  const maxSafetySends = isManualCount
    ? targetManual
    : Math.max(30, ((danmuTask?.max || 10) - (danmuTask?.current || 0)) * 2 + 5);

  const refreshAndCheckDanmu = async () => {
    const updatedMedal = await fetchMedalTaskInfo(roomId, state.meta.anchorId, auth.csrf, {
      signal: ctrl.abortController?.signal,
    });
    state.medal = updatedMedal;
    danmuTask = updatedMedal.intimacyDanmuTask;
    await persistRoomMedalProgress(roomId, updatedMedal, state.sessionStats).catch(() => {});
    await broadcastState(roomId);
    if (!danmuTask || danmuTask.isDone) {
      appendLog(
        roomId,
        `亲密度发弹幕完成：本次共发送 ${sendsInThisRun} 个表情 (${danmuTask?.subTitle || '已达上限'})`,
        'success'
      );
      return { status: 'done' };
    }
    if (updatedMedal.reachFreeIntimacyLimit) {
      await syncFreeLimitNotification(roomId, state.meta?.anchorName, updatedMedal);
      appendLog(roomId, '免费暂存亲密度已满 100（需投喂粉丝灯牌结算），停止发送表情包', 'warn');
      return { status: 'done' };
    }
    return null;
  };

  while (!ctrl.abortFlag && !ctrl.pauseFlag) {
    if (isManualCount && state.sessionStats.emoticonsSent >= targetManual) {
      appendLog(roomId, `手动发表情包已完成 (${targetManual}/${targetManual})`, 'success');
      break;
    }
    if (!isManualCount && sendsInThisRun >= maxSafetySends) {
      const reason = `表情发送达安全上限(${danmuTask?.current ?? 0}/${danmuTask?.max ?? '?'})`;
      appendLog(roomId, `已达本次安全发送上限 (${maxSafetySends})，停止发送`, 'warn');
      return { status: 'incomplete', reason };
    }

    // 上次发送后若进度延迟未同步，等待完间隔后发送下一条前先复查，避免入账延迟导致多发 1 个
    if (!isManualCount && needsPreSendRecheck) {
      needsPreSendRecheck = false;
      const doneRes = await refreshAndCheckDanmu();
      if (doneRes) return doneRes;
      if (danmuTask.current > lastProgress) {
        lastProgress = danmuTask.current;
        sendsWithoutProgress = 0;
      }
    }

    const latestRoomCfg = await getRoomConfig(roomId);
    state.roomConfig = latestRoomCfg;
    const latestGlobal = await getGlobalSettings();
    const effSettings = getEffectiveSettings(latestGlobal, latestRoomCfg);
    const livePool = getCandidateEmoticons(state, effSettings);
    if (livePool.length === 0) {
      const isManualEmo = latestRoomCfg.emoticonMode === 'manual';
      const reason = '当前候选表情包为空，停止发送';
      state.sessionStats.emoticonSkippedReason = reason;
      appendLog(roomId, reason, 'warn');
      await broadcastState(roomId);
      if (isManualEmo) {
        return { status: 'incomplete', reason: '手动模式未选择表情包' };
      }
      return { status: 'done' };
    }

    const chosen = pickNextEmoticon(roomId, livePool, latestRoomCfg.emoticonMode);
    try {
      await sendRoomEmoticon({
        roomId,
        csrf: auth.csrf,
        emoticonUnique: chosen.unique,
        signal: ctrl.abortController?.signal,
      });
      consecutiveRateLimits = 0;
      state.sessionStats.emoticonsSent += 1;
      sendsInThisRun += 1;

      const label = chosen.emoji || chosen.unique;
      state.statusText = isManualCount
        ? `发表情中 (${state.sessionStats.emoticonsSent}/${targetManual})`
        : `发表情中 (${danmuTask?.current ?? 0}/${danmuTask?.max ?? '?'}) · 已发${state.sessionStats.emoticonsSent}`;
      appendLog(roomId, `发送表情 [${label}] (${chosen.pkgName}) 成功`, 'success', { verbose: true });
      await broadcastState(roomId);
    } catch (err) {
      if (ctrl.abortFlag || ctrl.pauseFlag || (err instanceof DOMException && err.name === 'AbortError')) {
        return { status: 'stopped' };
      }
      if (isRateLimitError(err)) {
        consecutiveRateLimits += 1;
        appendLog(roomId, `触发发言冷却 (${err.message})，自动退避等待...`, 'warn');
        await broadcastState(roomId);
        if (consecutiveRateLimits >= MAX_CONSECUTIVE_RATE_LIMITS) {
          throw new Error(`连续触发频率限制: ${err.message}`, { cause: err });
        }
        const okBackoff = await sleepInterruptible(roomId, (effSettings.emoticonIntervalSec + 5) * 1000);
        if (!okBackoff) return { status: 'stopped' };
        continue;
      }
      throw err;
    }

    let settleElapsedMs = 0;
    if (!isManualCount) {
      const okSettle = await sleepInterruptible(roomId, EMOTICON_SETTLE_MS);
      if (!okSettle) return { status: 'stopped' };
      settleElapsedMs += EMOTICON_SETTLE_MS;

      let doneRes = await refreshAndCheckDanmu();
      if (doneRes) return doneRes;

      // 若可能是最后 1 个表情且 3 秒后仍未入账，额外等待 5 秒复查（从后续间隔扣减），避免盲等后多发
      if (danmuTask.current <= lastProgress && danmuTask.max > 0 && lastProgress + 1 >= danmuTask.max) {
        const okFinalRecheck = await sleepInterruptible(roomId, EMOTICON_FINAL_RECHECK_MS);
        if (!okFinalRecheck) return { status: 'stopped' };
        settleElapsedMs += EMOTICON_FINAL_RECHECK_MS;

        doneRes = await refreshAndCheckDanmu();
        if (doneRes) return doneRes;
      }

      if (danmuTask.current > lastProgress) {
        lastProgress = danmuTask.current;
        sendsWithoutProgress = 0;
        needsPreSendRecheck = false;
      } else {
        sendsWithoutProgress += 1;
        needsPreSendRecheck = true;
        if (sendsWithoutProgress >= 4) {
          const reason = `表情进度停滞(${danmuTask.current}/${danmuTask.max})`;
          appendLog(
            roomId,
            `连续 ${sendsWithoutProgress} 次发送后任务进度未更新 (${danmuTask.current}/${danmuTask.max})，自动停止`,
            'warn'
          );
          return { status: 'incomplete', reason };
        }
      }
    }

    const isFinishedManual = isManualCount && state.sessionStats.emoticonsSent >= targetManual;
    if (!isFinishedManual) {
      const baseWaitMs = computeDelayMs(effSettings.emoticonIntervalSec, effSettings.randomJitterSec);
      const waitMs = isManualCount ? baseWaitMs : Math.max(1000, baseWaitMs - settleElapsedMs);
      const okDelay = await sleepInterruptible(roomId, waitMs);
      if (!okDelay) return { status: 'stopped' };
    }
  }

  if (ctrl.abortFlag || ctrl.pauseFlag) return { status: 'stopped' };
  if (isManualCount) {
    state.medal = await fetchMedalTaskInfo(roomId, state.meta.anchorId, auth.csrf, {
      signal: ctrl.abortController?.signal,
    });
    await broadcastState(roomId);
  }
  return { status: 'done' };
}

async function startRoomTask(rawRoomId, { manualTrigger = false } = {}) {
  if (sessionQueueRecoveryPromise) {
    await sessionQueueRecoveryPromise.catch(() => {});
  }
  const rawId = resolveKnownRoomId(rawRoomId);
  const rawCtrl = ensureController(rawId);
  if (rawCtrl.runningPromise && (rawCtrl.abortFlag || rawCtrl.pauseFlag)) {
    await rawCtrl.runningPromise.catch(() => {});
  }
  if (rawCtrl.starting || rawCtrl.runningPromise) {
    return ensureRoomState(rawId);
  }
  rawCtrl.starting = true;
  rawCtrl.abortFlag = false;

  let realCtrl = rawCtrl;
  try {
    await ensureDailyRecords();
    const runDate = beijingDateStr();
    const refreshed = await refreshRoomState(rawId, { silent: true });
    const roomId = refreshed.roomId;
    const state = ensureRoomState(roomId);
    const ctrl = ensureController(roomId);
    realCtrl = ctrl;

    if (ctrl !== rawCtrl) {
      if (ctrl.runningPromise && (ctrl.abortFlag || ctrl.pauseFlag)) {
        await ctrl.runningPromise.catch(() => {});
      }
      if (ctrl.starting || ctrl.runningPromise) {
        return state;
      }
      ctrl.starting = true;
      ctrl.abortFlag = false;
    }

    if (rawCtrl.abortFlag || ctrl.abortFlag) {
      return state;
    }

    if (!state.loggedIn || !state.meta) {
      state.status = 'error';
      state.errorText = '未登录或未获取到直播间信息';
      await broadcastState(roomId);
      return state;
    }

    if (state.status === 'error' && state.errorText) {
      return state;
    }

    patrolState.queueItems = patrolState.queueItems.filter((q) => Number(q.roomId) !== roomId);
    await saveSessionQueue(getPersistableQueueItems());

    const [globalSettings, roomConfig, dailyRecBefore] = await Promise.all([
      getGlobalSettings(),
      getRoomConfig(roomId),
      ensureDailyRecords(),
    ]);
    cachedVerboseProcessLog = Boolean(globalSettings.logVerboseProcess);
    const settings = getEffectiveSettings(globalSettings, roomConfig);
    state.roomConfig = roomConfig;

    if (rawCtrl.abortFlag || ctrl.abortFlag) {
      return state;
    }

    const isManualCount = settings.countMode === 'manual';
    if (!isManualCount && !state.medal?.hasMedal) {
      state.status = 'idle';
      state.statusText = '未拥有本房粉丝牌（可在设置中切换为手动次数模式）';
      appendLog(roomId, '未拥有本房粉丝牌，自动任务未启动', 'warn');
      await broadcastState(roomId);
      return state;
    }

    let isLive = Number(state.meta?.liveStatus) === 1;
    let dailyEntry = dailyRecBefore.rooms[String(roomId)] || null;
    const prePlan = evaluateRoomWorkPlan({
      liveStatus: state.meta?.liveStatus ?? 0,
      settings,
      medal: state.medal,
      dailyEntry,
      roomConfig,
      manualTrigger,
    });

    ctrl.abortFlag = false;
    ctrl.pauseFlag = false;
    ctrl.abortController = new AbortController();

    if (state.status !== 'paused') {
      state.sessionStats = {
        lightLikesSent: 0,
        lightLikesTarget: state.medal?.lightLikeTask?.targetClicks || 30,
        intimacyLikesSent: 0,
        intimacyLikesTarget: settings.manualLikeCount,
        emoticonsSent: 0,
        emoticonsTarget: settings.manualEmoticonCount,
        emoticonSkippedReason: '',
      };
    }

    state.status = 'running';
    state.errorText = '';
    state.statusText = !isLive && prePlan.runEmoticonsNow
      ? '离线表情包任务启动中...'
      : !isLive && prePlan.runLightNow
        ? '离线保牌点亮启动中...'
        : '任务启动中...';
    await broadcastState(roomId);
    await syncKeepaliveAlarm();

    ctrl.runningPromise = (async () => {
      try {
        const auth = await getAuthContext();
        if (!auth.loggedIn) {
          throw new Error('登录态已失效，请重新登录 B 站');
        }

        let didLightMedal = false;
        if (
          state.medal?.hasMedal &&
          !state.medal.isLighted &&
          settings.enableLightMedal &&
          (isLive || settings.allowOfflineLightMedal || manualTrigger)
        ) {
          const lit = await runLightMedalPhase(roomId, auth, settings);
          if (ctrl.abortFlag || ctrl.pauseFlag) return;
          if (!lit && !isManualCount) {
            state.status = 'idle';
            state.phase = 'idle';
            state.statusText = '点亮核验未完成，请稍后重试';
            return;
          }
          didLightMedal = Boolean(lit);
          if (didLightMedal && !manualTrigger && settings.emoticonLiveMode === 'offline_only') {
            try {
              const latestMeta = await fetchRoomMeta(roomId);
              if (latestMeta) {
                state.meta = {
                  ...(state.meta || {}),
                  ...latestMeta,
                  shortId: Number(latestMeta.shortId || state.meta?.shortId || 0),
                };
                isLive = Number(state.meta.liveStatus) === 1;
              }
            } catch {}
          }
          const latestDailyRec = await ensureDailyRecords();
          dailyEntry = latestDailyRec.rooms[String(roomId)] || null;
        }

        if (!isManualCount && state.medal?.hasMedal && !state.medal.isLighted) {
          state.status = 'idle';
          state.phase = 'idle';
          state.statusText = !settings.enableLightMedal
            ? '勋章已熄灭（未开启自动点亮，跳过亲密度任务）'
            : '未开播 · 勋章已熄灭（未开启离线保牌点亮）';
          appendLog(roomId, state.statusText, 'warn');
          return;
        }

        const plan = evaluateRoomWorkPlan({
          liveStatus: state.meta?.liveStatus ?? 0,
          settings,
          medal: state.medal,
          dailyEntry,
          roomConfig: state.roomConfig,
          manualTrigger,
        });

        const incompleteReasons = [];

        if (plan.runLikesNow) {
          const likeRes = await runIntimacyLikesPhase(roomId, auth, settings);
          if (likeRes.status === 'stopped' || ctrl.abortFlag || ctrl.pauseFlag) return;
          if (likeRes.status === 'incomplete' && likeRes.reason) {
            incompleteReasons.push(likeRes.reason);
          } else if (
            likeRes.status === 'done' &&
            beijingDateStr() === runDate &&
            (isManualCount || !state.medal?.intimacyLikeTask || state.medal.intimacyLikeTask.isDone)
          ) {
            await updateRoomDailyProgress(roomId, { likesDone: true });
          }
        } else if (plan.likesDeferredOffline) {
          appendLog(roomId, '主播未开播，已跳过亲密度点赞（仅开播时执行）', 'info');
        }

        const hitFreeLimitAfterLikes = !isManualCount && Boolean(state.medal?.reachFreeIntimacyLimit);
        if (!hitFreeLimitAfterLikes) {
          if (plan.runEmoticonsNow) {
            const emoRes = await runIntimacyEmoticonsPhase(roomId, auth, settings);
            if (emoRes.status === 'stopped' || ctrl.abortFlag || ctrl.pauseFlag) return;
            if (emoRes.status === 'incomplete' && emoRes.reason) {
              incompleteReasons.push(emoRes.reason);
            } else if (emoRes.status === 'done' && beijingDateStr() === runDate) {
              if (state.sessionStats.emoticonSkippedReason) {
                await updateRoomDailyProgress(roomId, { emoticonNoAvailable: true });
              } else if (isManualCount || !state.medal?.intimacyDanmuTask || state.medal.intimacyDanmuTask.isDone) {
                await updateRoomDailyProgress(roomId, { emoticonsDone: true });
              }
            }
          } else if (plan.emoticonsDeferred) {
            appendLog(
              roomId,
              isLive
                ? '当前设为仅未开播时发表情包，已跳过（等待下播后执行）'
                : '当前设为仅开播时发表情包，已跳过（等待开播后执行）',
              'info'
            );
          }
        }

        if (incompleteReasons.length > 0 && (isManualCount || !state.medal?.reachFreeIntimacyLimit)) {
          state.status = 'idle';
          state.phase = 'idle';
          state.statusText = `未全部完成（${incompleteReasons.join('；')}），下次巡检将继续尝试`;
          appendLog(roomId, state.statusText, 'warn');
          await persistRoomMedalProgress(roomId, state.medal, state.sessionStats);
          return;
        }

        if (beijingDateStr() !== runDate) {
          await ensureDailyRecords();
          state.autoStartedOnce = false;
          state.status = 'idle';
          state.phase = 'idle';
          state.statusText = '任务跨日结束，待新一日重新核验';
          state.medal = null;
          state.refreshedDate = '';
          state.sessionStats = {
            lightLikesSent: 0,
            lightLikesTarget: 30,
            intimacyLikesSent: 0,
            intimacyLikesTarget: 0,
            emoticonsSent: 0,
            emoticonsTarget: 0,
            emoticonSkippedReason: '',
          };
          appendLog(roomId, state.statusText, 'info');
          return;
        }

        if (!isManualCount && state.medal?.reachFreeIntimacyLimit) {
          state.status = 'done';
          state.phase = 'done';
          state.statusText = FREE_LIMIT_STATUS_TEXT;
          await markRoomDoneToday(roomId, state.statusText);
          await persistRoomMedalProgress(roomId, state.medal, state.sessionStats);
          appendLog(roomId, state.statusText, 'success');
          return;
        }

        const latestDailyRec = await ensureDailyRecords();
        const latestDailyEntry = latestDailyRec.rooms[String(roomId)] || null;
        const postPlan = evaluateRoomWorkPlan({
          liveStatus: state.meta?.liveStatus ?? 0,
          settings,
          medal: state.medal,
          dailyEntry: latestDailyEntry,
          roomConfig: state.roomConfig,
          manualTrigger: false,
        });

        if (!postPlan.isFullyDone && (isManualCount || !isRoomTaskComplete(state.medal, settings))) {
          state.status = 'idle';
          state.phase = 'idle';
          state.statusText =
            postPlan.waitingStatusText ||
            (didLightMedal ? '已点亮保牌，等待继续亲密度任务' : '阶段任务已完成，等待条件满足后继续');
          await persistRoomMedalProgress(roomId, state.medal, state.sessionStats);
          appendLog(roomId, state.statusText, didLightMedal ? 'success' : 'info');
          return;
        }

        state.status = 'done';
        state.phase = 'done';
        if (state.sessionStats.emoticonSkippedReason || latestDailyEntry?.emoticonNoAvailable) {
          state.statusText = NO_EMOTICON_DONE_TEXT;
        } else {
          state.statusText = '今日任务已全部完成';
        }
        await markRoomDoneToday(roomId, state.statusText);
        await persistRoomMedalProgress(roomId, state.medal, state.sessionStats);
        appendLog(roomId, state.statusText, 'success');
      } catch (err) {
        if (ctrl.abortFlag || ctrl.pauseFlag || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        state.status = 'error';
        state.phase = 'error';
        state.errorText = err.message;
        state.statusText = `异常停止: ${err.message}`;
        appendLog(roomId, `任务异常停止: ${err.message}`, 'error');
        const anchorName = state.meta?.anchorName || `房间 ${roomId}`;
        sendSystemNotification({
          category: 'error',
          title: `任务异常告警 · ${anchorName}`,
          message: err.message || '执行过程中发生异常，请点击查看日志',
          cooldownKey: `room-err-${roomId}`,
          cooldownMs: 2 * 60 * 1000,
        }).catch(() => {});
      } finally {
        if (ctrl.abortFlag) {
          state.status = 'idle';
          state.phase = 'idle';
          state.statusText = '已手动停止';
          appendLog(roomId, '任务已手动停止', 'info');
        } else if (ctrl.pauseFlag) {
          state.status = 'paused';
          state.statusText = '已暂停';
          appendLog(roomId, '任务已暂停', 'info');
        } else if (state.status === 'running') {
          state.status = 'idle';
          state.phase = 'idle';
          state.statusText = '任务已结束';
        }
        ctrl.abortController = null;
        try {
          if (state.medal) {
            await persistRoomMedalProgress(roomId, state.medal, state.sessionStats).catch(() => {});
          }
          await flushLogsNow().catch(() => {});
          await broadcastState(roomId);
          await syncKeepaliveAlarm();
        } finally {
          ctrl.runningPromise = null;
        }
      }
    })();

    return state;
  } finally {
    rawCtrl.starting = false;
    if (realCtrl && realCtrl !== rawCtrl) {
      realCtrl.starting = false;
    }
  }
}

function pauseRoomTask(roomId) {
  const id = resolveKnownRoomId(roomId);
  const ctrl = ensureController(id);
  const state = ensureRoomState(id);
  ctrl.pauseFlag = true;
  ctrl.abortController?.abort();
  if (state.status === 'running') {
    state.statusText = '正在暂停...';
    broadcastState(id).catch(() => {});
  }
  return state;
}

function stopRoomTask(roomId) {
  const id = resolveKnownRoomId(roomId);
  const ctrl = ensureController(id);
  const state = ensureRoomState(id);
  ctrl.abortFlag = true;
  ctrl.pauseFlag = false;
  ctrl.abortController?.abort();
  if (Number(patrolState.currentQueueItem?.roomId) === id) {
    patrolState.currentQueueItem = null;
  }
  patrolState.queueItems = patrolState.queueItems.filter((q) => Number(q.roomId) !== id);
  saveSessionQueue(getPersistableQueueItems()).catch(() => {});
  if (state.status === 'running' || state.status === 'paused' || state.status === 'queued') {
    state.status = 'idle';
    state.phase = 'idle';
    state.statusText = '已停止';
    broadcastState(id).catch(() => {});
  }
  return state;
}

// ===== Headless Patrol & Serial Anti-Risk Queue =====

async function refreshAllTaskStreamersStatus({ syncMedals = true, onlyPending = false, signal = null } = {}) {
  const dailyRec = await ensureDailyRecords();
  const auth = await getAuthContext();
  await ensureActiveAccount(auth);
  const taskStreamers = await getTaskStreamers();
  if (!auth.loggedIn || taskStreamers.length === 0 || signal?.aborted) {
    broadcastDashboardState();
    return {
      taskStreamers,
      liveCount: 0,
      checkedCount: 0,
      excludedDoneCount: 0,
      requestCount: 0,
      newlyLiveStreamers: [],
      aborted: Boolean(signal?.aborted),
    };
  }

  const settings = await getGlobalSettings();

  const allUids = taskStreamers.map((s) => Number(s.uid));
  const statusMap = await fetchBatchLiveStatus(allUids, { signal });
  let requestCount = Math.ceil(allUids.length / 100);
  patrolState.liveStatusUpdatedAt = Date.now();

  const excludedDoneCount = onlyPending
    ? taskStreamers.filter((s) => isRoomFullyDoneRec(dailyRec.rooms[String(s.roomId)])).length
    : 0;
  const checkedCount = taskStreamers.length - excludedDoneCount;

  let liveCount = 0;
  const newlyLiveStreamers = [];
  const patchesByUid = new Map();

  for (const s of taskStreamers) {
    if (signal?.aborted) break;
    const uid = Number(s.uid);
    const oldRoomId = Number(s.roomId);
    const liveInfo = statusMap.get(uid);
    const roomId = Number(liveInfo?.roomId || oldRoomId);
    const shortId = Number(liveInfo?.shortId || s.shortId || 0);
    registerShortRoomMapping(shortId, roomId);
    const prevLiveStatus = Number(s.liveStatus ?? 0);
    const liveStatus = Number(liveInfo?.liveStatus ?? prevLiveStatus);
    if (liveStatus === 1) liveCount += 1;

    const meta = {
      roomId,
      shortId,
      anchorId: uid,
      anchorName: liveInfo?.uname || s.uname,
      title: liveInfo?.title ?? s.title ?? '',
      areaName: liveInfo?.areaName ?? s.areaName ?? '',
      liveStatus,
      face: liveInfo?.face || s.face || '',
    };

    const roomKey = String(roomId);
    const dailyEntry = dailyRec.rooms[roomKey] || null;
    const isDoneToday = isRoomFullyDoneRec(dailyEntry);
    const isLive = liveStatus === 1;
    const st = ensureRoomState(roomId);
    st.loggedIn = true;
    st.uid = Number(auth.uid || 0);
    st.meta = {
      ...(st.meta || {}),
      ...meta,
      shortId: shortId || Number(st.meta?.shortId || 0),
    };
    st.roomConfig = await getRoomConfig(roomId);
    const effSettings = getEffectiveSettings(settings, st.roomConfig);

    if (onlyPending && isDoneToday) {
      if (st.status !== 'running' && st.status !== 'paused' && st.status !== 'queued') {
        st.status = 'done';
        st.statusText = dailyEntry?.summary || '今日点赞与弹幕任务均已完成';
      }
      patchesByUid.set(uid, {
        roomId,
        shortId: st.meta.shortId,
        uname: meta.anchorName,
        face: meta.face,
        title: meta.title,
        areaName: meta.areaName,
        liveStatus,
      });
      continue;
    }

    const isAutoCount = effSettings.countMode === 'auto';
    const canMedalEmoticonsRun =
      !isAutoCount || !s.hasMedal || s.isLighted || isLive || effSettings.allowOfflineLightMedal;
    const likePossibleNow =
      effSettings.enableIntimacyLike &&
      isLive &&
      !dailyEntry?.likesDone &&
      (isAutoCount ? !s.hasMedal || s.isLighted || effSettings.enableLightMedal : effSettings.manualLikeCount > 0);
    const emoPossibleNow =
      effSettings.enableIntimacyEmoticon &&
      canEmoticonInLiveState(isLive, effSettings, false) &&
      canMedalEmoticonsRun &&
      !dailyEntry?.emoticonsDone &&
      !(dailyEntry?.emoticonNoAvailable && st.roomConfig?.emoticonMode !== 'manual') &&
      (isAutoCount || effSettings.manualEmoticonCount > 0);
    const lightPossibleNow =
      effSettings.enableLightMedal &&
      s.hasMedal &&
      !s.isLighted &&
      (isLive || effSettings.allowOfflineLightMedal);

    const needsMedalFetch =
      syncMedals &&
      st.status !== 'running' &&
      (!onlyPending || likePossibleNow || emoPossibleNow || lightPossibleNow);

    let medal = st.medal;
    let medalFetched = false;
    let medalFetchError = '';
    if (needsMedalFetch) {
      try {
        medal = await fetchMedalTaskInfo(roomId, uid, auth.csrf, { signal });
        st.medal = medal;
        st.errorText = '';
        medalFetched = true;
        requestCount += 1;
        await syncFreeLimitNotification(roomId, meta.anchorName, medal);
        await persistRoomMedalProgress(roomId, medal, st.sessionStats);
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          break;
        }
        medalFetchError = err?.message || '获取勋章任务失败';
        st.errorText = medalFetchError;
        appendLog(roomId, `同步粉丝勋章失败: ${medalFetchError}`, 'error');
      }
      if (signal?.aborted) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    if (st.status !== 'running' && st.status !== 'paused' && st.status !== 'queued') {
      if (medalFetchError) {
        st.status = 'error';
        st.phase = 'error';
        st.statusText = `同步勋章失败: ${medalFetchError}`;
      } else if (medalFetched && medal) {
        let prevDone = dailyRec.rooms[roomKey] || null;
        if (isAutoCount && medal.hasMedal && medal.isLighted) {
          const progressPatch = {};
          if (medal.intimacyLikeTask?.isDone && !prevDone?.likesDone) {
            progressPatch.likesDone = true;
          }
          if (medal.intimacyDanmuTask?.isDone && !prevDone?.emoticonsDone) {
            progressPatch.emoticonsDone = true;
          }
          if (Object.keys(progressPatch).length > 0) {
            const updatedRec = await updateRoomDailyProgress(roomId, progressPatch);
            prevDone = updatedRec.rooms[roomKey] || null;
          }
        }
        if (!medal.hasMedal) {
          if (isAutoCount && !onlyPending && isRoomFullyDoneRec(prevDone)) {
            const unmarked = await unmarkRoomDoneToday(roomId);
            prevDone = unmarked.rooms[roomKey] || null;
          }
          if (!isAutoCount && isRoomFullyDoneRec(prevDone)) {
            st.status = 'done';
            st.statusText = prevDone.summary || '今日任务已全部完成';
          } else {
            st.status = 'idle';
            st.statusText = liveStatus === 1 ? '直播中 · 未拥有粉丝牌' : '未开播 · 未拥有粉丝牌';
          }
        } else if (!medal.isLighted) {
          if (!isAutoCount && !effSettings.enableLightMedal && isRoomFullyDoneRec(prevDone)) {
            st.status = 'done';
            st.statusText = prevDone.summary || '今日任务已全部完成';
          } else {
            if (isRoomFullyDoneRec(prevDone) || prevDone?.emoticonNoAvailable) {
              const clearedRec = await clearRoomEmoticonDailyFlags(roomId);
              prevDone = clearedRec.rooms[roomKey] || null;
            }
            st.status = 'idle';
            st.statusText = evaluateRoomWorkPlan({
              liveStatus,
              settings: effSettings,
              medal,
              dailyEntry: prevDone,
              roomConfig: st.roomConfig,
              manualTrigger: false,
            }).waitingStatusText;
          }
        } else if (isAutoCount && medal.reachFreeIntimacyLimit) {
          st.status = 'done';
          st.statusText = FREE_LIMIT_STATUS_TEXT;
          await markRoomDoneToday(roomId, st.statusText);
        } else if (isAutoCount && isRoomTaskComplete(medal, effSettings)) {
          st.status = 'done';
          st.statusText = liveStatus !== 1 ? '未开播 · 今日任务已完成' : '今日点赞与弹幕任务均已完成';
          await markRoomDoneToday(roomId, st.statusText);
        } else if (!isAutoCount && isRoomFullyDoneRec(prevDone)) {
          st.status = 'done';
          st.statusText = prevDone.summary || '今日任务已全部完成';
        } else {
          const prevDoneSummary = prevDone?.summary || '';
          const likesPending =
            effSettings.enableIntimacyLike &&
            medal.intimacyLikeTask &&
            !medal.intimacyLikeTask.isDone;
          if (
            isAutoCount &&
            prevDoneSummary === NO_EMOTICON_DONE_TEXT &&
            prevDone?.emoticonNoAvailable &&
            st.roomConfig?.emoticonMode !== 'manual' &&
            !likesPending
          ) {
            st.status = 'done';
            st.statusText = NO_EMOTICON_DONE_TEXT;
          } else {
            if (isAutoCount && isRoomFullyDoneRec(prevDone) && (!onlyPending || prevDoneSummary === FREE_LIMIT_STATUS_TEXT || likesPending)) {
              const unmarked = await unmarkRoomDoneToday(roomId);
              prevDone = unmarked.rooms[roomKey] || null;
            }
            const plan = evaluateRoomWorkPlan({
              liveStatus,
              settings: effSettings,
              medal,
              dailyEntry: prevDone,
              roomConfig: st.roomConfig,
              manualTrigger: false,
            });
            if (plan.isFullyDone && isAutoCount) {
              st.status = 'done';
              st.statusText = plan.waitingStatusText;
              await markRoomDoneToday(roomId, st.statusText);
            } else {
              st.status = 'idle';
              st.statusText = plan.waitingStatusText;
            }
          }
        }
      } else {
        st.status = 'idle';
        st.statusText = formatIdleStatusForLiveState(
          liveStatus,
          effSettings,
          dailyEntry,
          st.medal,
          st.roomConfig
        );
      }
    }

    const patch = {
      roomId,
      shortId: st.meta.shortId,
      uname: meta.anchorName,
      face: meta.face,
      title: meta.title,
      areaName: meta.areaName,
      liveStatus,
    };
    if (medalFetched && medal) {
      patch.hasMedal = Boolean(medal.hasMedal);
      patch.medalName = medal.hasMedal ? (medal.medalName || s.medalName || '') : '';
      patch.level = medal.hasMedal ? (medal.level || s.level || 0) : 0;
      patch.isLighted = medal.hasMedal ? Boolean(medal.isLighted) : false;
      patch.lightSource = medal.hasMedal ? (medal.lightSource ?? s.lightSource ?? 0) : 0;
      patch.freeIntimacy = medal.hasMedal ? (medal.freeIntimacy ?? s.freeIntimacy ?? 0) : 0;
      patch.reachFreeIntimacyLimit = medal.hasMedal ? Boolean(medal.reachFreeIntimacyLimit) : false;
    }
    patchesByUid.set(uid, patch);
  }

  const updatedList = await updateTaskStreamersAtomic((latestStreamers) =>
    latestStreamers.map((item) => {
      const patch = patchesByUid.get(Number(item.uid));
      if (!patch) return item;
      if (Number(item.liveStatus ?? 0) !== 1 && Number(patch.liveStatus) === 1) {
        newlyLiveStreamers.push({
          roomId: patch.roomId,
          uname: patch.uname || item.uname,
          title: patch.title ?? item.title ?? '',
        });
      }
      return { ...item, ...patch };
    })
  );
  await savePatrolMeta().catch(() => {});
  bumpStateRev();
  broadcastDashboardState();
  return {
    taskStreamers: updatedList,
    liveCount,
    checkedCount,
    excludedDoneCount,
    requestCount,
    newlyLiveStreamers,
  };
}

async function processSerialQueue() {
  if (patrolState.queueRunning) return;
  patrolState.queueRunning = true;
  patrolState.queueStopRequested = false;
  bumpStateRev();
  await syncKeepaliveAlarm();
  broadcastDashboardState();

  const completedNames = [];
  const failedNames = [];
  let wasStoppedManually = false;
  let pausedStop = false;

  try {
    while (patrolState.queueItems.length > 0 && !patrolState.queueStopRequested) {
      const nextItem = patrolState.queueItems.shift();
      patrolState.currentQueueItem = nextItem;
      // 保留当前执行房间在 session 队列首位，直到该房间执行结束再移除，防止 SW 重启丢失正在执行的任务
      await saveSessionQueue(getPersistableQueueItems());
      if (
        patrolState.queueStopRequested ||
        Number(patrolState.currentQueueItem?.roomId) !== Number(nextItem.roomId)
      ) {
        continue;
      }
      const { roomId } = nextItem;
      const st = ensureRoomState(roomId);
      const name = st.meta?.anchorName || `房间 ${roomId}`;

      patrolState.currentRoomId = roomId;
      bumpStateRev();
      appendGlobalLog(`串行队列开始执行: ${name} (${roomId})`, 'info');
      broadcastDashboardState();

      const startedSt = await startRoomTask(roomId, { manualTrigger: false });
      const actualRoomId = Number(startedSt?.roomId || resolveKnownRoomId(roomId));
      const ctrl = ensureController(actualRoomId);
      if (ctrl.runningPromise) {
        await ctrl.runningPromise;
      }

      const finalSt = roomStates.get(actualRoomId);
      const finalName = finalSt?.meta?.anchorName || name;
      if (finalSt?.status === 'done') {
        completedNames.push(finalName);
      } else if (finalSt?.status === 'error') {
        failedNames.push(finalName);
      }

      patrolState.currentQueueItem = null;
      patrolState.currentRoomId = null;

      // 若用户手动暂停了当前房间，同时暂停串行队列并释放剩余排队状态，防止后续继续时与新房间并发执行
      if (finalSt?.status === 'paused') {
        pausedStop = true;
        for (const item of patrolState.queueItems) {
          const queuedSt = roomStates.get(Number(item.roomId));
          if (queuedSt && queuedSt.status === 'queued') {
            queuedSt.status = 'idle';
            queuedSt.statusText = '因当前任务暂停，已暂停排队';
          }
        }
        patrolState.queueItems = [];
        appendGlobalLog(`${finalName} 已暂停，串行队列已停止自动推进以避免并发风控`, 'info');
        break;
      }

      await saveSessionQueue(getPersistableQueueItems());
      bumpStateRev();
      broadcastDashboardState();

      if (patrolState.queueItems.length > 0 && !patrolState.queueStopRequested) {
        const settings = await getGlobalSettings();
        cachedVerboseProcessLog = Boolean(settings.logVerboseProcess);
        const cooldownMs = computeDelayMs(settings.betweenRoomDelaySec, 1.5);
        if (cachedVerboseProcessLog) {
          appendGlobalLog(
            `切换下一个直播间前冷却 ${(cooldownMs / 1000).toFixed(1)} 秒（剩余队列 ${patrolState.queueItems.length} 个）`,
            'info'
          );
        }
        broadcastDashboardState();
        const ok = await sleepQueueCooldown(cooldownMs);
        if (!ok) break;
      }
    }
  } finally {
    patrolState.queueRunning = false;
    patrolState.currentQueueItem = null;
    patrolState.currentRoomId = null;
    if (patrolState.queueStopRequested) {
      wasStoppedManually = true;
      for (const item of patrolState.queueItems) {
        const st = roomStates.get(Number(item.roomId));
        if (st && st.status === 'queued') {
          st.status = 'idle';
          st.statusText = '已取消排队';
        }
      }
      patrolState.queueItems = [];
      patrolState.queueStopRequested = false;
    }
    if (!wasStoppedManually && (completedNames.length > 0 || failedNames.length > 0)) {
      appendGlobalLog(
        `后台串行队列执行完毕：完成 ${completedNames.length} 个${failedNames.length > 0 ? `，异常 ${failedNames.length} 个` : ''}`,
        failedNames.length > 0 ? 'warn' : 'success'
      );
      flushLogsNow().catch(() => {});
    }
    await saveSessionQueue(getPersistableQueueItems());
    bumpStateRev();
    await syncKeepaliveAlarm();
    broadcastDashboardState();

    if (!wasStoppedManually && !pausedStop && patrolState.queueItems.length > 0) {
      processSerialQueue().catch((err) => {
        console.warn('[BiliAutoLike] Restarting pending serial queue failed:', err);
      });
    }

    if (!wasStoppedManually && completedNames.length > 0) {
      const preview =
        completedNames.length <= 3
          ? completedNames.join('、')
          : `${completedNames.slice(0, 3).join('、')} 等 ${completedNames.length} 位主播`;
      const failSuffix = failedNames.length > 0 ? `；另有 ${failedNames.length} 位异常，请点击查看日志` : '';
      sendSystemNotification({
        category: 'batch_done',
        title: `本轮粉丝团任务已完成 (${completedNames.length} 位)`,
        message: `已完成：${preview}${failSuffix}`,
      }).catch(() => {});
    }
  }
}

async function runPatrolAndEnqueue({ manual = false } = {}) {
  if (patrolState.isPatrolling) return;
  patrolState.isPatrolling = true;
  const patrolController = new AbortController();
  patrolState.patrolAbortController = patrolController;
  bumpStateRev();
  await ensureLogsLoaded();
  if (sessionQueueRecoveryPromise) {
    await sessionQueueRecoveryPromise.catch(() => {});
  }
  broadcastDashboardState();

  try {
    const settings = await getGlobalSettings();
    cachedVerboseProcessLog = Boolean(settings.logVerboseProcess);
    if (!manual && !settings.autoPatrolEnabled) {
      return;
    }

    const dailyRec = await ensureDailyRecords();
    const auth = await getAuthContext();
    await ensureActiveAccount(auth);
    if (!auth.loggedIn) {
      patrolState.lastPatrolAt = Date.now();
      patrolState.lastPatrolSummary = '未登录 B 站，跳过巡检';
      appendGlobalLog('未检测到 B 站登录态，巡检终止', 'error');
      sendSystemNotification({
        category: 'error',
        title: 'B 站登录态已失效',
        message: '后台巡检未检测到登录 Cookie，请打开 B 站重新登录以恢复自动任务',
        cooldownKey: 'auth-expired',
        cooldownMs: 30 * 60 * 1000,
      }).catch(() => {});
      return;
    }

    const taskStreamers = await getTaskStreamers();
    if (taskStreamers.length === 0) {
      patrolState.lastPatrolAt = Date.now();
      patrolState.lastPatrolSummary = '暂无任务主播';
      if (manual) appendGlobalLog('任务主播列表为空，请先在「我的关注」中添加主播', 'warn');
      return;
    }

    const pendingBefore = taskStreamers.filter((s) => !isRoomFullyDoneRec(dailyRec.rooms[String(s.roomId)]));
    // 仅自动定时巡检在全员完成时走轻量分支；手动点击「立即巡检并执行」始终重新核验（例如刚投喂灯牌解除暂存上限）
    if (pendingBefore.length === 0 && !manual) {
      const lightRes = await syncLiveStatusLight();
      if (patrolController.signal.aborted) return;
      const latestList = await getTaskStreamers();
      const liveNow = latestList.filter((x) => Number(x.liveStatus) === 1).length;
      patrolState.lastPatrolAt = Date.now();
      patrolState.lastPatrolSummary = `今日全部 ${taskStreamers.length} 位任务主播均已完成 · 当前开播 ${liveNow}（仅同步开播状态，${lightRes.requestCount} 次请求）`;
      return;
    }

    const useOnlyPending = !manual;

    // 开启「允许离线保牌点亮」时，定时巡检前按 20 分钟冷却同步一次粉丝牌点亮态，防止跨日同步失败后离线熄灭勋章全天漏检
    if (
      useOnlyPending &&
      settings.allowOfflineLightMedal &&
      settings.enableLightMedal &&
      pendingBefore.some((s) => s.hasMedal && s.isLighted !== false)
    ) {
      await syncMedalsIfStale({ force: false, signal: patrolController.signal });
      if (patrolController.signal.aborted) {
        patrolState.lastPatrolAt = Date.now();
        patrolState.lastPatrolSummary = '巡检已手动停止';
        appendGlobalLog('巡检过程中收到停止指令，已中止入队', 'warn');
        return;
      }
    }

    const {
      taskStreamers: updatedList,
      liveCount,
      checkedCount,
      excludedDoneCount,
      requestCount,
      newlyLiveStreamers = [],
    } = await refreshAllTaskStreamersStatus({
      syncMedals: true,
      onlyPending: useOnlyPending,
      signal: patrolController.signal,
    });

    if (patrolController.signal.aborted) {
      patrolState.lastPatrolAt = Date.now();
      patrolState.lastPatrolSummary = '巡检已手动停止';
      appendGlobalLog('巡检过程中收到停止指令，已中止入队', 'warn');
      return;
    }

    notifyNewlyLiveStreamers(newlyLiveStreamers);

    const preDoneRoomIds = new Set(
      Object.entries(dailyRec.rooms || {})
        .filter(([, entry]) => isRoomFullyDoneRec(entry))
        .map(([k]) => k)
    );
    const [latestDailyRec, currentTaskStreamers] = await Promise.all([
      ensureDailyRecords(),
      getTaskStreamers(),
    ]);
    if (patrolController.signal.aborted) {
      patrolState.lastPatrolAt = Date.now();
      patrolState.lastPatrolSummary = '巡检已手动停止';
      return;
    }
    const activeUids = new Set(currentTaskStreamers.map((x) => Number(x.uid)));
    let queuedCount = 0;
    let skippedByRuleCount = 0;
    let alreadyDoneCount = excludedDoneCount;

    for (const s of updatedList) {
      if (!activeUids.has(Number(s.uid))) {
        continue;
      }
      const roomId = Number(s.roomId);
      const roomKey = String(roomId);

      if (useOnlyPending && preDoneRoomIds.has(roomKey)) {
        continue;
      }

      const st = ensureRoomState(roomId);
      const ctrl = ensureController(roomId);
      const effSettings = getEffectiveSettings(settings, st.roomConfig);

      if (
        ctrl.starting ||
        ctrl.runningPromise ||
        st.status === 'paused' ||
        patrolState.queueItems.some((q) => Number(q.roomId) === roomId)
      ) {
        continue;
      }

      if (st.status === 'error' && st.errorText) {
        continue;
      }

      const latestEntry = latestDailyRec.rooms[roomKey] || null;
      if (useOnlyPending && isRoomFullyDoneRec(latestEntry)) {
        st.status = 'done';
        st.statusText = latestEntry?.summary || '今日点赞与弹幕任务均已完成';
        alreadyDoneCount += 1;
        continue;
      }

      const isLive = Number(s.liveStatus) === 1;
      const medal = st.medal;
      if (!medal && effSettings.countMode === 'auto') {
        const offlineLabel = Number(s.liveStatus) === 2 ? '轮播中' : '未开播';
        st.status = 'idle';
        st.statusText = !s.hasMedal
          ? `${isLive ? '直播中' : offlineLabel} · 未拥有粉丝牌`
          : !s.isLighted && !isLive && !effSettings.allowOfflineLightMedal
            ? `${offlineLabel} · 勋章已熄灭（未开启离线保牌）`
            : formatIdleStatusForLiveState(s.liveStatus, effSettings, latestEntry, null, st.roomConfig);
        skippedByRuleCount += 1;
        continue;
      }
      const plan = evaluateRoomWorkPlan({
        liveStatus: s.liveStatus,
        settings: effSettings,
        medal,
        dailyEntry: latestEntry,
        roomConfig: st.roomConfig,
        manualTrigger: false,
      });

      if (plan.isFullyDone) {
        st.status = 'done';
        st.statusText = plan.waitingStatusText;
        if (effSettings.countMode === 'auto') {
          await markRoomDoneToday(roomId, st.statusText);
        }
        alreadyDoneCount += 1;
        continue;
      }

      if (!plan.shouldRunNow) {
        st.status = 'idle';
        st.statusText = plan.waitingStatusText;
        skippedByRuleCount += 1;
        continue;
      }

      patrolState.queueItems.push({ roomId });
      st.status = 'queued';
      st.statusText = isLive
        ? '排队等待串行执行...'
        : plan.runEmoticonsNow
          ? '排队中（离线表情任务）'
          : '排队中（离线保牌点亮）';
      queuedCount += 1;
    }

    await saveSessionQueue(getPersistableQueueItems());
    patrolState.lastPatrolAt = Date.now();
    patrolState.lastPatrolSummary = `待检 ${checkedCount}/${updatedList.length}（已排除完成 ${excludedDoneCount}）· 开播 ${liveCount} · 入队 ${queuedCount} · 暂不执行 ${skippedByRuleCount} · 已完成 ${alreadyDoneCount} · 请求 ${requestCount} 次`;
    if (manual || queuedCount > 0) {
      appendGlobalLog(
        `${manual ? '手动' : '定时'}巡检完毕：${patrolState.lastPatrolSummary}`,
        queuedCount > 0 ? 'success' : 'info'
      );
    }

    if (patrolState.queueItems.length > 0 && !patrolController.signal.aborted) {
      processSerialQueue().catch((err) => {
        console.warn('[BiliAutoLike] processSerialQueue error:', err);
      });
    }
  } catch (err) {
    if (patrolController.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      patrolState.lastPatrolAt = Date.now();
      patrolState.lastPatrolSummary = '巡检已手动停止';
      appendGlobalLog('巡检已手动停止', 'warn');
      return;
    }
    patrolState.lastPatrolAt = Date.now();
    patrolState.lastPatrolSummary = `巡检出错: ${err.message}`;
    appendGlobalLog(`巡检失败: ${err.message}`, 'error');
    sendSystemNotification({
      category: 'error',
      title: '后台巡检异常告警',
      message: err.message || '巡检过程中发生错误，请点击查看日志',
      cooldownKey: 'patrol-err',
      cooldownMs: 10 * 60 * 1000,
    }).catch(() => {});
  } finally {
    patrolState.isPatrolling = false;
    if (patrolState.patrolAbortController === patrolController) {
      patrolState.patrolAbortController = null;
    }
    bumpStateRev();
    await savePatrolMeta().catch(() => {});
    await flushLogsNow().catch(() => {});
    broadcastDashboardState();
  }
}

function stopAllTasks() {
  queueCancelGeneration += 1;
  if (patrolState.queueRunning) {
    patrolState.queueStopRequested = true;
  }
  patrolState.patrolAbortController?.abort();
  patrolState.currentQueueItem = null;
  for (const item of patrolState.queueItems) {
    const st = roomStates.get(Number(item.roomId));
    if (st && st.status === 'queued') {
      st.status = 'idle';
      st.statusText = '已停止排队';
    }
  }
  patrolState.queueItems = [];
  saveSessionQueue([]).catch(() => {});

  const targetRoomIds = new Set();
  for (const [roomId, ctrl] of roomControllers.entries()) {
    if (ctrl.runningPromise || ctrl.starting) {
      targetRoomIds.add(roomId);
    }
  }
  for (const [roomId, st] of roomStates.entries()) {
    if (st.status === 'running' || st.status === 'paused' || st.status === 'queued') {
      targetRoomIds.add(roomId);
    }
  }
  for (const roomId of targetRoomIds) {
    stopRoomTask(roomId);
  }
  appendGlobalLog('已停止全部后台任务与排队队列', 'warn');
  flushLogsNow().catch(() => {});
  bumpStateRev();
  broadcastDashboardState();
}

async function buildDashboardState() {
  await ensureLogsLoaded();
  if (sessionQueueRecoveryPromise) {
    await sessionQueueRecoveryPromise.catch(() => {});
  }
  const auth = await getAuthContext();
  await ensureActiveAccount(auth);
  const [globalSettings, taskStreamers, roomConfigs, dailyRec, taskSnapshots, medalMetaData] =
    await Promise.all([
      getGlobalSettings(),
      getTaskStreamers(),
      getAllRoomConfigs(),
      ensureDailyRecords(),
      ensureTaskSnapshots(),
      chrome.storage.local.get(STORAGE_KEYS.MEDAL_SYNC_META),
    ]);

  cachedVerboseProcessLog = Boolean(globalSettings.logVerboseProcess);
  const logSummary = getLogSummary();
  const medalSyncedAt = Number(medalMetaData[STORAGE_KEYS.MEDAL_SYNC_META]?.lastSyncedAt || 0);

  const streamers = taskStreamers.map((s) => {
    const roomId = Number(s.roomId);
    const roomKey = String(roomId);
    const st = roomStates.get(roomId) || null;
    const snap = taskSnapshots.rooms?.[roomKey] || null;
    const roomCfg = { ...DEFAULT_ROOM_CONFIG, ...(roomConfigs[roomKey] || {}) };
    const queueIdx = patrolState.queueItems.findIndex((q) => Number(q.roomId) === roomId);

    const baseMedal = st?.medal
      ? {
          ...st.medal,
          lightLikeTask: st.medal.lightLikeTask || snap?.lightLikeTask || null,
          intimacyLikeTask: st.medal.intimacyLikeTask || snap?.intimacyLikeTask || null,
          intimacyDanmuTask: st.medal.intimacyDanmuTask || snap?.intimacyDanmuTask || null,
        }
      : s.hasMedal
        ? {
            hasMedal: true,
            medalName: s.medalName,
            level: s.level,
            isLighted: s.isLighted,
            lightSource: s.lightSource ?? 0,
            freeIntimacy: s.freeIntimacy ?? 0,
            reachFreeIntimacyLimit: Boolean(s.reachFreeIntimacyLimit),
            lightLikeTask: snap?.lightLikeTask || null,
            intimacyLikeTask: snap?.intimacyLikeTask || null,
            intimacyDanmuTask: snap?.intimacyDanmuTask || null,
          }
        : null;

    const mergedSessionStats =
      st?.sessionStats ||
      (snap
        ? {
            lightLikesSent: Number(snap.lightLikesSent || 0),
            lightLikesTarget: snap.lightLikeTask?.targetClicks || 30,
            intimacyLikesSent: Number(snap.intimacyLikesSent || 0),
            emoticonsSent: Number(snap.emoticonsSent || 0),
          }
        : null);

    return {
      ...s,
      roomId,
      roomConfig: roomCfg,
      doneToday: isRoomFullyDoneRec(dailyRec.rooms[roomKey]),
      snapshotStaleDay: Boolean(!st?.medal && snap?.staleDay),
      snapshotUpdatedAt: snap?.updatedAt || 0,
      queuePosition: queueIdx >= 0 ? queueIdx + 1 : 0,
      runtime: st
        ? {
            status: st.status,
            phase: st.phase,
            statusText: st.statusText,
            errorText: st.errorText,
            liveStatus: st.meta?.liveStatus ?? s.liveStatus,
            title: st.meta?.title ?? s.title,
            medal: baseMedal,
            emoticonUnlockedCount: st.emoticons?.unlocked?.length ?? null,
            sessionStats: mergedSessionStats,
            updatedAt: st.updatedAt,
          }
        : {
            status: queueIdx >= 0 ? 'queued' : isRoomFullyDoneRec(dailyRec.rooms[roomKey]) ? 'done' : 'idle',
            phase: 'idle',
            statusText: queueIdx >= 0
              ? Number(s.liveStatus) === 1
                ? '排队等待串行执行...'
                : '排队中（离线任务）'
              : formatIdleStatusForLiveState(
                  s.liveStatus,
                  getEffectiveSettings(globalSettings, roomCfg),
                  dailyRec.rooms[roomKey],
                  baseMedal,
                  roomCfg
                ),
            errorText: '',
            liveStatus: s.liveStatus,
            title: s.title,
            medal: baseMedal,
            emoticonUnlockedCount: null,
            sessionStats: mergedSessionStats,
            updatedAt: snap?.updatedAt || s.addedAt,
          },
    };
  });

  return {
    bootId: SW_BOOT_ID,
    rev: stateRev,
    loggedIn: auth.loggedIn,
    uid: auth.uid,
    globalSettings,
    taskStreamers: streamers,
    patrol: {
      isPatrolling: patrolState.isPatrolling,
      queueRunning: patrolState.queueRunning,
      currentRoomId: patrolState.currentRoomId,
      queueLength: patrolState.queueItems.length,
      lastPatrolAt: patrolState.lastPatrolAt,
      lastPatrolSummary: patrolState.lastPatrolSummary,
      liveStatusUpdatedAt: patrolState.liveStatusUpdatedAt,
      medalSyncedAt,
    },
    todayLikesSent: Number(dailyRec.totalLikesSent || 0),
    globalLogCount: logSummary.count,
    globalLogDayCount: logSummary.dayCount,
    globalLogRev: logSummary.logRev,
  };
}

// ===== Live Room Tab Auto-Start =====

async function maybeAutoStart(roomId) {
  const state = ensureRoomState(roomId);
  if (
    state.autoStartedOnce ||
    state.status === 'running' ||
    state.status === 'done' ||
    state.status === 'queued' ||
    state.status === 'paused'
  ) {
    return;
  }
  if (!state.loggedIn) return;

  const [globalSettings, roomConfig, dailyRec] = await Promise.all([
    getGlobalSettings(),
    getRoomConfig(roomId),
    ensureDailyRecords(),
  ]);
  const settings = getEffectiveSettings(globalSettings, roomConfig);
  const shortId = Number(state.meta?.shortId || 0);
  const whitelist = (settings.whitelistRooms || []).map(Number);
  const inWhitelist = whitelist.includes(Number(roomId)) || (shortId > 0 && whitelist.includes(shortId));

  const shouldStart =
    (settings.autoStartMode === 'all_medals' && Boolean(state.medal?.hasMedal)) ||
    (settings.autoStartMode === 'whitelist' && inWhitelist);

  if (!shouldStart) return;
  const dailyEntry = dailyRec.rooms[String(roomId)] || null;
  if (isRoomFullyDoneRec(dailyEntry)) return;

  const plan = evaluateRoomWorkPlan({
    liveStatus: state.meta?.liveStatus ?? 0,
    settings,
    medal: state.medal,
    dailyEntry,
    roomConfig,
    manualTrigger: false,
  });

  if (plan.shouldRunNow) {
    state.autoStartedOnce = true;
    appendLog(roomId, '命中直播间自动启动规则，自动开始执行当前可用任务', 'info');
    await startRoomTask(roomId, { manualTrigger: false });
  }
}

// ===== Message Router =====

const DASHBOARD_ONLY_MESSAGES = new Set([
  MSG.GET_FOLLOWING_LIST,
  MSG.GET_DASHBOARD_STATE,
  MSG.ADD_TASK_STREAMER,
  MSG.ADD_TASK_STREAMERS_BATCH,
  MSG.REMOVE_TASK_STREAMER,
  MSG.RUN_PATROL_NOW,
  MSG.REFRESH_TASK_STREAMERS,
  MSG.SYNC_LIVE_STATUS_LIGHT,
  MSG.SYNC_MEDALS_IF_STALE,
  MSG.STOP_ALL_TASKS,
  MSG.FETCH_ROOM_EMOTICONS,
  MSG.GET_GLOBAL_LOGS,
  MSG.GET_STORAGE_STATS,
  MSG.CLEAR_GLOBAL_LOGS,
  MSG.PRUNE_LOGS_NOW,
  MSG.SEND_TEST_NOTIFICATION,
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id && sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: 'Unauthorized sender' });
    return false;
  }
  const msgType = message?.type;
  if (DASHBOARD_ONLY_MESSAGES.has(msgType) && sender?.tab) {
    // 允许扩展自身的控制面板标签页（chrome-extension://），拒绝注入到外部网页的 content script 调用
    const senderUrl = String(sender.url || sender.tab.url || '');
    if (!senderUrl.startsWith(chrome.runtime.getURL(''))) {
      sendResponse({ ok: false, error: 'Forbidden from content script' });
      return false;
    }
  }

  (async () => {
    try {
      switch (msgType) {
        case MSG.GET_ROOM_STATE: {
          await ensureLogsLoaded();
          await ensureDailyRecords();
          const auth = await getAuthContext();
          await ensureActiveAccount(auth);
          const resolvedId = resolveKnownRoomId(message.roomId);
          const existing = roomStates.get(resolvedId);
          const isActive = Boolean(
            existing && (existing.status === 'running' || existing.status === 'queued' || existing.status === 'paused')
          );
          const authMismatch = Boolean(
            existing &&
              (Boolean(existing.loggedIn) !== Boolean(auth.loggedIn) ||
                (auth.loggedIn && Number(existing.uid || 0) !== Number(auth.uid || 0)))
          );
          const dateMismatch = Boolean(
            existing && (!existing.refreshedDate || existing.refreshedDate !== beijingDateStr())
          );
          const needsRefresh =
            !existing ||
            !existing.meta ||
            (!isActive && (authMismatch || dateMismatch || !existing.loggedIn || !existing.medal || !existing.emoticonsLoaded));
          const state = needsRefresh ? await refreshRoomState(resolvedId) : existing;
          if (state && !needsRefresh) {
            state.roomConfig = await getRoomConfig(state.roomId);
          }
          if (state && state.logs.length === 0) {
            state.logs = getRoomLogsFromStore(state.roomId);
          }
          const globalSettings = await getGlobalSettings();
          if (message.allowAutoStart) {
            maybeAutoStart(state.roomId).catch(() => {});
          }
          sendResponse({ ok: true, state, globalSettings });
          break;
        }
        case MSG.REFRESH_ROOM: {
          const state = await refreshRoomState(resolveKnownRoomId(message.roomId));
          const globalSettings = await getGlobalSettings();
          sendResponse({ ok: true, state, globalSettings });
          break;
        }
        case MSG.START_TASK: {
          const state = await startRoomTask(message.roomId, { manualTrigger: true });
          sendResponse({ ok: true, state });
          break;
        }
        case MSG.PAUSE_TASK: {
          const state = pauseRoomTask(message.roomId);
          sendResponse({ ok: true, state });
          break;
        }
        case MSG.STOP_TASK: {
          if (sessionQueueRecoveryPromise) {
            await sessionQueueRecoveryPromise.catch(() => {});
          }
          const state = stopRoomTask(message.roomId);
          sendResponse({ ok: true, state });
          break;
        }
        case MSG.SAVE_GLOBAL_SETTINGS: {
          const globalSettings = await saveGlobalSettings(message.settings || {});
          sendResponse({ ok: true, globalSettings });
          break;
        }
        case MSG.SAVE_ROOM_CONFIG: {
          const roomConfig = await saveRoomConfig(resolveKnownRoomId(message.roomId), message.config || {});
          sendResponse({ ok: true, roomConfig });
          break;
        }
        case MSG.SAVE_UI_PREFS: {
          const uiPrefs = await updateUiPrefsAtomic(message.prefs || {});
          sendResponse({ ok: true, uiPrefs });
          break;
        }
        case MSG.GET_FOLLOWING_LIST: {
          const auth = await getAuthContext();
          if (!auth.loggedIn) {
            sendResponse({ ok: false, error: '未检测到 B 站登录态，请先登录 Bilibili' });
            break;
          }
          await ensureActiveAccount(auth);
          const data = await fetchFollowingWithMedals();
          const medalMap = new Map();
          const liveInfoMap = new Map();
          for (const item of [...(data.following || []), ...(data.medalOnly || [])]) {
            liveInfoMap.set(Number(item.uid), item);
            if (item.hasMedal) {
              medalMap.set(Number(item.uid), item);
            }
          }
          await syncMedalMapIntoTaskStreamers(medalMap, { authoritative: !data.medalFetchError });
          let liveUpdated = false;
          const syncedTasks = await updateTaskStreamersAtomic((taskStreamers) => {
            const next = taskStreamers.map((s) => {
              const f = liveInfoMap.get(Number(s.uid));
              if (!f) return s;
              if (Number(f.liveStatus) !== Number(s.liveStatus) || (f.title && f.title !== s.title)) {
                liveUpdated = true;
              }
              return {
                ...s,
                liveStatus: Number(f.liveStatus ?? s.liveStatus ?? 0),
                title: f.title || s.title || '',
                uname: f.uname || s.uname,
                face: f.face || s.face,
              };
            });
            return liveUpdated ? next : null;
          });
          patrolState.liveStatusUpdatedAt = Date.now();
          await savePatrolMeta().catch(() => {});
          if (liveUpdated) {
            bumpStateRev();
            broadcastDashboardState();
          }
          sendResponse({
            ok: true,
            ...data,
            updatedAt: patrolState.liveStatusUpdatedAt,
            taskUids: syncedTasks.map((s) => Number(s.uid)),
          });
          break;
        }
        case MSG.GET_DASHBOARD_STATE: {
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, dashboard });
          break;
        }
        case MSG.ADD_TASK_STREAMER: {
          await addTaskStreamers([message.streamer]);
          fetchSingleStreamerSnapshot(message.streamer).catch(() => {});
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, dashboard });
          break;
        }
        case MSG.ADD_TASK_STREAMERS_BATCH: {
          const batch = Array.isArray(message.streamers) ? message.streamers : [];
          await addTaskStreamers(batch);
          if (batch.length > 0 && batch.length <= 5) {
            Promise.allSettled(batch.map((s) => fetchSingleStreamerSnapshot(s))).catch(() => {});
          }
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, dashboard });
          break;
        }
        case MSG.REMOVE_TASK_STREAMER: {
          await removeTaskStreamer(message.uid);
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, dashboard });
          break;
        }
        case MSG.REFRESH_TASK_STREAMERS: {
          await refreshAllTaskStreamersStatus({ syncMedals: true });
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, dashboard });
          break;
        }
        case MSG.SYNC_LIVE_STATUS_LIGHT: {
          const res = await syncLiveStatusLight(message.uids || []);
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, ...res, dashboard });
          break;
        }
        case MSG.SYNC_MEDALS_IF_STALE: {
          const res = await syncMedalsIfStale({ force: Boolean(message.force) });
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, ...res, dashboard });
          break;
        }
        case MSG.RUN_PATROL_NOW: {
          runPatrolAndEnqueue({ manual: true }).catch(() => {});
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, dashboard });
          break;
        }
        case MSG.STOP_ALL_TASKS: {
          if (sessionQueueRecoveryPromise) {
            await sessionQueueRecoveryPromise.catch(() => {});
          }
          stopAllTasks();
          const dashboard = await buildDashboardState();
          sendResponse({ ok: true, dashboard });
          break;
        }
        case MSG.FETCH_ROOM_EMOTICONS: {
          const roomId = Number(message.roomId);
          const [emoticons, roomConfig, globalSettings] = await Promise.all([
            fetchRoomEmoticons(roomId),
            getRoomConfig(roomId),
            getGlobalSettings(),
          ]);
          const st = roomStates.get(roomId);
          if (st) {
            st.emoticons = emoticons;
            st.emoticonsLoaded = true;
            st.roomConfig = roomConfig;
          }
          sendResponse({ ok: true, emoticons, roomConfig, globalSettings });
          break;
        }
        case MSG.GET_GLOBAL_LOGS: {
          await ensureLogsLoaded();
          const logs = getPersistentLogs();
          const summary = getLogSummary();
          sendResponse({
            ok: true,
            logs,
            count: summary.count,
            dayCount: summary.dayCount,
            logRev: summary.logRev,
          });
          break;
        }
        case MSG.GET_STORAGE_STATS: {
          const stats = await getStorageStats();
          sendResponse({ ok: true, stats });
          break;
        }
        case MSG.CLEAR_GLOBAL_LOGS: {
          await clearAllLogs();
          for (const st of roomStates.values()) {
            st.logs = [];
          }
          bumpStateRev();
          broadcastDashboardState();
          const stats = await getStorageStats();
          sendResponse({ ok: true, stats });
          break;
        }
        case MSG.PRUNE_LOGS_NOW: {
          const result = await pruneLogsNow();
          for (const [roomId, st] of roomStates.entries()) {
            st.logs = getRoomLogsFromStore(roomId);
          }
          bumpStateRev();
          broadcastDashboardState();
          const stats = await getStorageStats();
          sendResponse({ ok: true, ...result, stats });
          break;
        }
        case MSG.SEND_TEST_NOTIFICATION: {
          const sent = await sendSystemNotification({
            category: 'test',
            title: 'B站粉丝团亲密度助手 · 测试通知',
            message: '如果你在屏幕右下角看到这条提示，说明 Windows 原生系统通知已正常工作！',
          });
          sendResponse({ ok: sent, error: sent ? '' : '发送通知失败，请检查插件通知权限' });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
