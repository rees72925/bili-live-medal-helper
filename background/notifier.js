import { STORAGE_KEYS } from '../lib/constants.js';
import { DAY_MS, getGlobalSettings, getTaskStreamers, withStorageLock } from './storage.js';

export const FREE_LIMIT_STATUS_TEXT = '免费暂存亲密度已满 100（需投喂粉丝灯牌结算），已跳过亲密度任务';

let notifSeq = 0;

/**
 * 精确解析 live.bilibili.com 直播间 URL 中的房间号（兼容 /blanc/<id>），避免前缀误匹配
 */
export function extractRoomIdFromLiveUrl(rawUrl) {
  if (!rawUrl) return 0;
  try {
    const u = new URL(rawUrl);
    if (u.hostname !== 'live.bilibili.com') return 0;
    const match = u.pathname.match(/^\/(?:blanc\/)?(\d+)(?:\/|$)/);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

export async function openOrFocusDashboard() {
  const dashboardUrl = chrome.runtime.getURL('dashboard/dashboard.html');
  try {
    const tabs = await chrome.tabs.query({ url: dashboardUrl });
    if (tabs.length > 0 && tabs[0].id != null) {
      await chrome.tabs.update(tabs[0].id, { active: true });
      if (tabs[0].windowId != null) {
        await chrome.windows.update(tabs[0].windowId, { focused: true });
      }
      return;
    }
  } catch {}
  await chrome.tabs.create({ url: dashboardUrl });
}

export async function openOrFocusLiveRoom(roomId, shortId = 0) {
  const targetId = Number(roomId);
  let altShortId = Number(shortId || 0);
  if (!altShortId) {
    try {
      const list = await getTaskStreamers();
      const hit = list.find((s) => Number(s.roomId) === targetId);
      if (hit?.shortId) altShortId = Number(hit.shortId);
    } catch {}
  }
  const targetUrl = `https://live.bilibili.com/${targetId}`;
  try {
    const tabs = await chrome.tabs.query({ url: 'https://live.bilibili.com/*' });
    const matched = tabs.find((tab) => {
      const tabRoomId = extractRoomIdFromLiveUrl(tab.url);
      return tabRoomId > 0 && (tabRoomId === targetId || (altShortId > 0 && tabRoomId === altShortId));
    });
    if (matched && matched.id != null) {
      await chrome.tabs.update(matched.id, { active: true });
      if (matched.windowId != null) {
        await chrome.windows.update(matched.windowId, { focused: true });
      }
      return;
    }
  } catch {}
  await chrome.tabs.create({ url: targetUrl });
}

async function acquireNotifyCooldown(cooldownKey, cooldownMs) {
  if (!cooldownKey || cooldownMs <= 0) return true;
  const storageArea = chrome.storage.session || chrome.storage.local;
  return withStorageLock(STORAGE_KEYS.NOTIFY_COOLDOWNS, async () => {
    try {
      const data = await storageArea.get(STORAGE_KEYS.NOTIFY_COOLDOWNS);
      const map = { ...(data[STORAGE_KEYS.NOTIFY_COOLDOWNS] || {}) };
      const now = Date.now();
      const last = Number(map[cooldownKey] || 0);
      if (now - last < cooldownMs) {
        return false;
      }
      map[cooldownKey] = now;
      for (const [k, ts] of Object.entries(map)) {
        if (now - Number(ts) > DAY_MS) {
          delete map[k];
        }
      }
      await storageArea.set({ [STORAGE_KEYS.NOTIFY_COOLDOWNS]: map });
      return true;
    } catch {
      return true;
    }
  });
}

export async function sendSystemNotification({
  category = 'info', // 'error' | 'batch_done' | 'medal_lighted' | 'live_start' | 'free_limit' | 'test'
  title,
  message,
  roomId = null,
  cooldownKey = '',
  cooldownMs = 0,
}) {
  if (!chrome.notifications) return false;

  if (category !== 'test') {
    const settings = await getGlobalSettings();
    if (!settings.notifyEnabled) return false;
    if (category === 'error' && !settings.notifyOnError) return false;
    if (category === 'batch_done' && !settings.notifyOnBatchDone) return false;
    if (category === 'medal_lighted' && !settings.notifyOnMedalLighted) return false;
    if (category === 'live_start' && !settings.notifyOnLiveStart) return false;
    if (category === 'free_limit' && !settings.notifyOnFreeIntimacyLimit) return false;
  }

  if (cooldownKey && cooldownMs > 0) {
    const allowed = await acquireNotifyCooldown(cooldownKey, cooldownMs);
    if (!allowed) return false;
  }

  notifSeq += 1;
  const suffix = `${Date.now()}-${notifSeq}`;
  const notifId = roomId
    ? `bili-live-${Number(roomId)}-${suffix}`
    : `bili-dash-${category}-${suffix}`;

  try {
    await chrome.notifications.create(notifId, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: String(title || 'B站粉丝团亲密度助手'),
      message: String(message || ''),
      priority: category === 'error' ? 2 : 1,
    });
    return true;
  } catch (err) {
    console.warn('[BiliAutoLike] Notification failed:', err);
    return false;
  }
}

export function notifyNewlyLiveStreamers(newlyLiveStreamers) {
  if (!Array.isArray(newlyLiveStreamers) || newlyLiveStreamers.length === 0) return;
  if (newlyLiveStreamers.length === 1) {
    const liveOne = newlyLiveStreamers[0];
    sendSystemNotification({
      category: 'live_start',
      title: `开播提醒 · ${liveOne.uname} 开播了`,
      message: liveOne.title ? `${liveOne.title}（点击直接进入直播间）` : '点击直接进入直播间',
      roomId: liveOne.roomId,
    }).catch(() => {});
  } else {
    const names = newlyLiveStreamers.slice(0, 3).map((x) => x.uname).join('、');
    const suffix = newlyLiveStreamers.length > 3 ? ` 等 ${newlyLiveStreamers.length} 位主播` : '';
    sendSystemNotification({
      category: 'live_start',
      title: `开播提醒 · ${newlyLiveStreamers.length} 位任务主播开播了`,
      message: `${names}${suffix}已开播，后台将自动执行亲密度任务`,
    }).catch(() => {});
  }
}

export async function syncFreeLimitNotification(roomId, anchorName, medal) {
  if (!medal?.hasMedal) return;
  const key = String(roomId);
  let shouldNotify = false;
  let markTs = 0;

  await withStorageLock(STORAGE_KEYS.NOTIFIED_FREE_LIMIT, async () => {
    const data = await chrome.storage.local.get(STORAGE_KEYS.NOTIFIED_FREE_LIMIT);
    const notifiedMap = { ...(data[STORAGE_KEYS.NOTIFIED_FREE_LIMIT] || {}) };

    if (medal.isLighted && medal.reachFreeIntimacyLimit) {
      if (!notifiedMap[key]) {
        markTs = Date.now();
        notifiedMap[key] = markTs;
        await chrome.storage.local.set({ [STORAGE_KEYS.NOTIFIED_FREE_LIMIT]: notifiedMap });
        shouldNotify = true;
      }
    } else if (!medal.reachFreeIntimacyLimit && notifiedMap[key]) {
      delete notifiedMap[key];
      await chrome.storage.local.set({ [STORAGE_KEYS.NOTIFIED_FREE_LIMIT]: notifiedMap });
    }
  });

  if (shouldNotify) {
    const name = anchorName || medal.anchorName || `房间 ${roomId}`;
    const medalLabel = medal.medalName ? `「${medal.medalName} LV.${medal.level}」` : '粉丝牌';
    const sent = await sendSystemNotification({
      category: 'free_limit',
      title: `暂存亲密度已满 100 · ${name}`,
      message: `${medalLabel}免费暂存亲密度已满 100，投喂 1 个粉丝灯牌即可结算升级（点击直达直播间）`,
      roomId,
    });
    if (!sent && markTs) {
      await withStorageLock(STORAGE_KEYS.NOTIFIED_FREE_LIMIT, async () => {
        const data = await chrome.storage.local.get(STORAGE_KEYS.NOTIFIED_FREE_LIMIT);
        const notifiedMap = { ...(data[STORAGE_KEYS.NOTIFIED_FREE_LIMIT] || {}) };
        if (notifiedMap[key] === markTs) {
          delete notifiedMap[key];
          await chrome.storage.local.set({ [STORAGE_KEYS.NOTIFIED_FREE_LIMIT]: notifiedMap });
        }
      });
    }
  }
}
