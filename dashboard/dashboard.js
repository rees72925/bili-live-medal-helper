import { MSG, STORAGE_KEYS } from '../lib/constants.js';
import { escapeHtml, safeImageUrl } from '../lib/utils.js';

let activeView = 'following';
let followingFilter = 'all';
let followingSearch = '';
let logLevelFilter = 'all';
let logSearchQuery = '';

let followingData = {
  loaded: false,
  loading: false,
  following: [],
  medalOnly: [],
  updatedAt: 0,
  error: '',
  medalWarning: '',
};

let dashboard = null;
let lastDashboardBootId = '';
let lastDashboardRev = -1;
let dashboardPort = null;
let portReconnectTimer = null;
let portReconnectAttempts = 0;
let lastLogRenderState = { filterKey: '', topId: '', count: 0, limit: 300 };
let globalLogsState = {
  loaded: false,
  loading: false,
  rev: -1,
  logs: [],
  dayCount: 0,
  pendingReload: false,
};
let logDisplayLimit = 300;
let storageStats = null;
let storageStatsLoading = false;
let emoModalState = null; // { roomId, uname, emoticons, roomConfig }
let emoModalReqSeq = 0;
let emoModalSaving = false;
let settingsFormDirty = false;
const toastTimers = new Map();

// 前台轻量开播状态轮询（仅面板可见且位于「我的关注」或「任务主播」时生效）
const LIVE_POLL_INTERVAL_MS = 60 * 1000;
const LIVE_RESUME_COOLDOWN_MS = 30 * 1000;
let livePollTimer = null;
let lastTasksLiveSyncAt = 0;
let lastFollowingLiveSyncAt = 0;
let liveSyncInFlight = false;

const $ = (id) => document.getElementById(id);

// ===== Theme Toggle (System / Light / Dark) =====

const THEME_ORDER = ['system', 'light', 'dark'];
const THEME_ICONS = {
  system:
    '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  light:
    '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>',
  dark:
    '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79Z"/></svg>',
};

const darkSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');

function readStoredThemeMode() {
  try {
    const val = localStorage.getItem('color-scheme');
    if (val === 'light' || val === 'dark') return val;
  } catch {}
  return 'system';
}

function getNextThemeLabel(mode) {
  if (mode === 'system') return '浅色模式';
  if (mode === 'light') return '深色模式';
  return '跟随系统';
}

function renderThemeToggleButton(mode) {
  const btn = $('btnThemeToggle');
  if (!btn) return;
  const sysText = darkSchemeQuery.matches ? '深色' : '浅色';
  const currentLabel =
    mode === 'light'
      ? '浅色模式'
      : mode === 'dark'
        ? '深色模式'
        : `跟随系统（当前${sysText}）`;
  const nextLabel = getNextThemeLabel(mode);
  btn.innerHTML = THEME_ICONS[mode] || THEME_ICONS.system;
  btn.title = `主题：${currentLabel}，点击切换为${nextLabel}`;
  btn.setAttribute('aria-label', `当前主题：${currentLabel}，点击切换为${nextLabel}`);
  btn.dataset.themeMode = mode;
}

function applyThemeMode(mode, { persist = false } = {}) {
  const normalized = mode === 'light' || mode === 'dark' ? mode : 'system';
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.content = normalized === 'system' ? 'light dark' : normalized;
  }
  renderThemeToggleButton(normalized);

  if (persist) {
    try {
      if (normalized === 'system') {
        localStorage.removeItem('color-scheme');
      } else {
        localStorage.setItem('color-scheme', normalized);
      }
    } catch {}
    // 原子同步至 chrome.storage.local，让直播间悬浮栏也联动生效且不覆盖悬浮栏位置
    sendMsg({
      type: MSG.SAVE_UI_PREFS,
      prefs: { themeMode: normalized },
    }).catch(() => {});
  }
}

$('btnThemeToggle').addEventListener('click', () => {
  const current = readStoredThemeMode();
  const next = THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length];
  applyThemeMode(next, { persist: true });
});

window.addEventListener('storage', (e) => {
  if (e.key === 'color-scheme') {
    applyThemeMode(readStoredThemeMode(), { persist: false });
  }
});

darkSchemeQuery.addEventListener('change', () => {
  if (readStoredThemeMode() === 'system') {
    renderThemeToggleButton('system');
  }
});

applyThemeMode(readStoredThemeMode(), { persist: false });

{
  const manifest = chrome.runtime?.getManifest?.();
  const verEl = $('appVersion');
  if (manifest && verEl) {
    verEl.textContent = manifest.version_name || (manifest.version ? `v${manifest.version}` : '');
  }
}

// 若 localStorage 为空但 chrome.storage.local 已有主题记录，启动时自动对齐
(async () => {
  try {
    if (readStoredThemeMode() !== 'system') return;
    const data = await chrome.storage.local.get(STORAGE_KEYS.UI_PREFS);
    const storedMode = data[STORAGE_KEYS.UI_PREFS]?.themeMode;
    if (storedMode === 'light' || storedMode === 'dark') {
      try {
        localStorage.setItem('color-scheme', storedMode);
      } catch {}
      applyThemeMode(storedMode, { persist: false });
    }
  } catch {}
})();

function debounce(fn, delayMs = 120) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delayMs);
  };
}

function renderAvatarImg(faceUrl, uname = '', lazy = true) {
  const safeSrc = safeImageUrl(faceUrl);
  if (!safeSrc) {
    const initial = escapeHtml(String(uname || '?').slice(0, 1));
    return `<div class="avatar avatar-fallback" aria-hidden="true">${initial}</div>`;
  }
  return `<img class="avatar" src="${escapeHtml(safeSrc)}" width="44" height="44" referrerpolicy="no-referrer"${lazy ? ' loading="lazy"' : ''} alt="" />`;
}

async function sendMsg(payload) {
  try {
    const res = await chrome.runtime.sendMessage(payload);
    return res || { ok: false };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function acceptDashboardPayload(nextDashboard, { allowSameRev = false } = {}) {
  if (!nextDashboard) return false;
  const bootId = String(nextDashboard.bootId || '');
  const rev = Number(nextDashboard.rev ?? -1);
  const authChanged =
    Boolean(nextDashboard.loggedIn) !== Boolean(dashboard?.loggedIn) ||
    Number(nextDashboard.uid || 0) !== Number(dashboard?.uid || 0);
  if (!authChanged) {
    if (bootId && bootId === lastDashboardBootId && rev >= 0) {
      if (allowSameRev ? rev < lastDashboardRev : rev <= lastDashboardRev) {
        return false;
      }
    } else if (!bootId && !lastDashboardBootId && rev >= 0 && !allowSameRev && rev === lastDashboardRev) {
      return false;
    }
  }
  const isNewBoot = Boolean(bootId && bootId !== lastDashboardBootId);
  dashboard = nextDashboard;
  if (bootId) lastDashboardBootId = bootId;
  if (rev >= 0) {
    lastDashboardRev = isNewBoot ? rev : Math.max(lastDashboardRev, rev);
  }
  return true;
}

function showToast(elId, message, { isError = false, durationMs = 2600 } = {}) {
  const el = $(elId);
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('is-error', isError);
  const prevTimer = toastTimers.get(elId);
  if (prevTimer) clearTimeout(prevTimer);
  const timer = setTimeout(() => {
    toastTimers.delete(elId);
    el.textContent = '';
    el.classList.remove('is-error');
  }, durationMs);
  toastTimers.set(elId, timer);
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes || 0));
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function getTaskUidSet() {
  return new Set((dashboard?.taskStreamers || []).map((s) => Number(s.uid)));
}

// ===== Native <dialog> Progressive Fallback & Confirm Helper =====

if (!('closedBy' in HTMLDialogElement.prototype)) {
  const isOutside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e, dialog)) dialog.close();
      pressedOutside = false;
    });
  }
}

function showConfirmDialog({ title = '确认操作', message = '', confirmText = '确定' } = {}) {
  const dialog = $('confirmDialog');
  $('confirmDialogTitle').textContent = title;
  $('confirmDialogMessage').textContent = message;
  $('confirmDialogOk').textContent = confirmText;
  dialog.returnValue = '';

  return new Promise((resolve) => {
    const onClose = () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      resolve(confirmed);
    };
    dialog.addEventListener('close', onClose, { once: true });
    dialog.showModal();
  });
}

// ===== Navigation =====

const VIEW_TITLES = {
  following: '我的关注',
  tasks: '任务主播',
  logs: '运行日志',
  settings: '全局设置',
};

function switchView(view) {
  activeView = view;
  document.title = `${VIEW_TITLES[view] || '控制面板'} · B站粉丝团亲密度助手`;

  document.querySelectorAll('.nav-item').forEach((btn) => {
    const isActive = btn.dataset.view === view;
    btn.classList.toggle('active', isActive);
    if (isActive) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.hidden = sec.id !== `view-${view}`;
  });

  if (view === 'following') {
    if (!followingData.loaded && !followingData.loading) {
      loadFollowingList();
    } else {
      renderFollowingView();
      syncLiveStatusForActiveView({ force: false });
    }
  } else if (view === 'tasks') {
    renderTasksView();
    syncLiveStatusForActiveView({ force: false });
    syncMedalsIfStaleInBg();
  } else if (view === 'logs') {
    renderGlobalLogs();
    loadGlobalLogs();
  } else if (view === 'settings') {
    renderSettingsView();
    loadStorageStats();
  }

  updateForegroundPolling();
}

function patchFollowingFromLiveMap(liveMap, updatedAt) {
  if (!followingData.loaded || !liveMap) return;
  const apply = (arr) => {
    for (const item of arr) {
      const info = liveMap[String(item.uid)];
      if (!info) continue;
      item.liveStatus = Number(info.liveStatus ?? item.liveStatus ?? 0);
      if (info.title) item.title = info.title;
      if (info.uname) item.uname = info.uname;
      if (info.face) item.face = info.face;
      if (info.roomId) item.roomId = Number(info.roomId);
    }
  };
  apply(followingData.following);
  apply(followingData.medalOnly);
  if (updatedAt) followingData.updatedAt = updatedAt;
}

function patchFollowingFromDashboard() {
  if (!followingData.loaded || !dashboard?.taskStreamers) return;
  const byUid = new Map(dashboard.taskStreamers.map((s) => [Number(s.uid), s]));
  const apply = (arr) => {
    for (const item of arr) {
      const t = byUid.get(Number(item.uid));
      if (!t) continue;
      const rt = t.runtime || {};
      item.liveStatus = Number(rt.liveStatus ?? t.liveStatus ?? item.liveStatus ?? 0);
      if (rt.title || t.title) item.title = rt.title || t.title;
      const m = rt.medal;
      if (m?.hasMedal) {
        item.hasMedal = true;
        item.medalName = m.medalName || item.medalName;
        item.level = m.level || item.level;
        item.isLighted = Boolean(m.isLighted);
      }
    }
  };
  apply(followingData.following);
  apply(followingData.medalOnly);
  if (dashboard.patrol?.liveStatusUpdatedAt) {
    followingData.updatedAt = Math.max(
      followingData.updatedAt || 0,
      dashboard.patrol.liveStatusUpdatedAt
    );
  }
}

async function syncLiveStatusForActiveView({ force = false } = {}) {
  if (document.visibilityState !== 'visible') return;
  if (activeView !== 'tasks' && activeView !== 'following') return;
  if (liveSyncInFlight) return;

  const viewLastSyncAt = activeView === 'following' ? lastFollowingLiveSyncAt : lastTasksLiveSyncAt;
  if (!force && Date.now() - viewLastSyncAt < LIVE_RESUME_COOLDOWN_MS) return;

  let extraUids = [];
  if (activeView === 'following') {
    if (!followingData.loaded || followingData.loading) return;
    extraUids = [
      ...followingData.following.map((x) => Number(x.uid)),
      ...followingData.medalOnly.map((x) => Number(x.uid)),
    ];
  } else if (activeView === 'tasks') {
    if (!dashboard?.taskStreamers?.length) return;
  }

  const targetView = activeView;
  liveSyncInFlight = true;
  try {
    const res = await sendMsg({
      type: MSG.SYNC_LIVE_STATUS_LIGHT,
      uids: extraUids,
    });
    if (res.ok) {
      const ts = res.updatedAt || Date.now();
      lastTasksLiveSyncAt = ts;
      if (targetView === 'following') {
        lastFollowingLiveSyncAt = ts;
      }
      if (res.dashboard) acceptDashboardPayload(res.dashboard, { allowSameRev: true });
      if (res.liveMap) patchFollowingFromLiveMap(res.liveMap, ts);
      renderSidebar();
      if (activeView === 'tasks') renderTasksView();
      else if (activeView === 'following') renderFollowingView();
    }
  } finally {
    liveSyncInFlight = false;
  }
}

async function syncMedalsIfStaleInBg() {
  const res = await sendMsg({ type: MSG.SYNC_MEDALS_IF_STALE });
  if (res.ok && res.dashboard && acceptDashboardPayload(res.dashboard, { allowSameRev: true })) {
    patchFollowingFromDashboard();
    renderSidebar();
    if (activeView === 'tasks') renderTasksView();
    else if (activeView === 'following' && followingData.loaded) renderFollowingView();
  }
}

function updateForegroundPolling() {
  if (livePollTimer) {
    clearInterval(livePollTimer);
    livePollTimer = null;
  }
  const shouldPoll =
    document.visibilityState === 'visible' &&
    (activeView === 'tasks' || activeView === 'following');
  if (shouldPoll) {
    livePollTimer = setInterval(() => {
      syncLiveStatusForActiveView({ force: true });
    }, LIVE_POLL_INTERVAL_MS);
  }
}

document.addEventListener('visibilitychange', () => {
  updateForegroundPolling();
  if (document.visibilityState === 'visible') {
    portReconnectAttempts = 0;
    connectDashboardPort();
    syncDashboardStateOnResume();
    syncLiveStatusForActiveView({ force: false });
    if (activeView === 'tasks') {
      syncMedalsIfStaleInBg();
    }
  } else {
    disconnectDashboardPort();
  }
});

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

// ===== Sidebar =====

function renderSidebar() {
  if (!dashboard) return;
  const authEl = $('authBadge');
  if (dashboard.loggedIn) {
    authEl.textContent = `已登录 · UID ${dashboard.uid}`;
    authEl.className = 'brand-sub ok';
  } else {
    authEl.textContent = '未登录 B 站';
    authEl.className = 'brand-sub err';
  }

  $('navFollowingCount').textContent = followingData.loaded
    ? String(followingData.following.length)
    : '-';
  $('navTaskCount').textContent = String((dashboard.taskStreamers || []).length);
  $('navLogCount').textContent = String(dashboard.globalLogCount ?? globalLogsState.logs.length ?? 0);

  const s = dashboard.globalSettings;
  const patrolOn = Boolean(s?.autoPatrolEnabled);
  const toggleEl = $('sidebarPatrolToggle');
  toggleEl.checked = patrolOn;

  $('sidebarPatrolDesc').textContent = patrolOn
    ? `已开启 · 每 ${s.patrolIntervalMin} 分钟自动巡检任务主播`
    : '已关闭 · 开启后免开直播间定时巡检执行';

  $('btnSidebarPatrolNow').disabled = Boolean(dashboard.patrol?.isPatrolling);
  $('btnSidebarPatrolNow').textContent = dashboard.patrol?.isPatrolling
    ? '巡检中...'
    : '立即巡检并执行';
}

$('sidebarPatrolToggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  const res = await sendMsg({
    type: MSG.SAVE_GLOBAL_SETTINGS,
    settings: { autoPatrolEnabled: enabled },
  });
  if (res.ok && dashboard) {
    dashboard.globalSettings = res.globalSettings;
    renderSidebar();
    const settingsAutoPatrol = $('sAutoPatrol');
    if (settingsAutoPatrol) {
      settingsAutoPatrol.checked = Boolean(res.globalSettings?.autoPatrolEnabled);
    }
  }
});

$('btnSidebarPatrolNow').addEventListener('click', async () => {
  switchView('tasks');
  const res = await sendMsg({ type: MSG.RUN_PATROL_NOW });
  if (res.ok && res.dashboard && acceptDashboardPayload(res.dashboard)) {
    renderAll();
  }
});

// ===== View 1: Following List =====

async function loadFollowingList() {
  followingData.loading = true;
  followingData.error = '';
  followingData.medalWarning = '';
  renderFollowingView();

  const res = await sendMsg({ type: MSG.GET_FOLLOWING_LIST });
  followingData.loading = false;
  if (!res.ok) {
    followingData.error = res.error || '加载关注列表失败';
  } else {
    followingData.loaded = true;
    followingData.following = res.following || [];
    followingData.medalOnly = res.medalOnly || [];
    followingData.updatedAt = res.updatedAt || Date.now();
    followingData.medalWarning = res.medalFetchError || '';
    lastFollowingLiveSyncAt = followingData.updatedAt;
    lastTasksLiveSyncAt = followingData.updatedAt;
  }
  renderSidebar();
  renderFollowingView();
  updateForegroundPolling();
}

function getFilteredFollowing() {
  const taskUids = getTaskUidSet();
  let base;
  if (followingFilter === 'all_medals') {
    base = [...followingData.following.filter((x) => x.hasMedal), ...followingData.medalOnly];
  } else if (followingFilter === 'added') {
    const byUid = new Map();
    for (const item of [...followingData.following, ...followingData.medalOnly]) {
      byUid.set(Number(item.uid), item);
    }
    base = Array.from(byUid.values());
  } else {
    base = followingData.following;
  }

  const q = followingSearch.trim().toLowerCase();

  return base
    .filter((item) => {
      if (followingFilter === 'has_medal' && !item.hasMedal) return false;
      if (followingFilter === 'live' && item.liveStatus !== 1) return false;
      if (followingFilter === 'expired' && (!item.hasMedal || item.isLighted)) return false;
      if (followingFilter === 'added' && !taskUids.has(Number(item.uid))) return false;
      if (q) {
        const hay = `${item.uname} ${item.roomId} ${item.medalName} ${item.title}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .toSorted((a, b) => {
      if (a.liveStatus !== b.liveStatus) return (b.liveStatus === 1 ? 1 : 0) - (a.liveStatus === 1 ? 1 : 0);
      if (a.hasMedal !== b.hasMedal) return (b.hasMedal ? 1 : 0) - (a.hasMedal ? 1 : 0);
      return (b.level || 0) - (a.level || 0);
    });
}

function renderFollowingView() {
  const statusEl = $('followingStatus');
  const grid = $('followingGrid');

  if (followingData.loading) {
    statusEl.textContent = '正在拉取 B 站关注列表与全部粉丝勋章数据...';
    grid.innerHTML = '<div class="empty-box">正在加载中，请稍候...</div>';
    return;
  }

  if (followingData.error) {
    statusEl.textContent = '';
    grid.innerHTML = `<div class="empty-box">${escapeHtml(followingData.error)}</div>`;
    return;
  }

  const list = getFilteredFollowing();
  const taskUids = getTaskUidSet();
  const liveTotal = followingData.following.filter((x) => x.liveStatus === 1).length;
  const medalTotal = followingData.following.filter((x) => x.hasMedal).length;

  const updatedStr = followingData.updatedAt
    ? ` · 开播状态更新于 ${formatTime(followingData.updatedAt)}`
    : '';
  const warnStr = followingData.medalWarning
    ? ` · ⚠️ 粉丝牌拉取失败（${followingData.medalWarning}），勋章状态暂不可用`
    : '';
  statusEl.textContent = `共关注 ${followingData.following.length} 位主播（当前直播中 ${liveTotal} 位 · 拥有粉丝牌 ${medalTotal} 位） · 当前筛选显示 ${list.length} 位${updatedStr}${warnStr}`;

  if (list.length === 0) {
    grid.innerHTML = '<div class="empty-box">当前筛选条件下没有匹配的主播</div>';
    return;
  }

  const focusedToggleUid = document.hasFocus()
    ? document.activeElement?.closest?.('#followingGrid [data-toggle-uid]')?.dataset?.toggleUid || ''
    : '';

  grid.innerHTML = list
    .map((item) => {
      const added = taskUids.has(Number(item.uid));
      const isLive = item.liveStatus === 1;
      const liveTag = isLive
        ? '<span class="tag live">直播中</span>'
        : item.liveStatus === 2
          ? '<span class="tag round">轮播中</span>'
          : '<span class="tag offline">未开播</span>';
      const medalTag = item.hasMedal
        ? `<span class="tag ${item.isLighted ? 'medal-lit' : 'medal-expired'}">${escapeHtml(item.medalName)} LV.${item.level} · ${item.isLighted ? '已亮' : '熄灭'}</span>`
        : '<span class="tag">无粉丝牌</span>';

      return `
        <article class="streamer-card ${added ? 'selected' : ''}" data-uid="${item.uid}">
          <div class="streamer-top">
            <div class="avatar-wrap">
              ${renderAvatarImg(item.face, item.uname, true)}
              <span class="live-dot ${isLive ? 'live' : ''}" aria-hidden="true"></span>
            </div>
            <div class="streamer-meta">
              <div class="streamer-name-row">
                <span class="streamer-name" title="${escapeHtml(item.uname)}">${escapeHtml(item.uname)}</span>
                ${liveTag}
              </div>
              <div class="streamer-title" title="${escapeHtml(item.title || `房号 ${item.roomId}`)}">
                ${escapeHtml(item.title || `房间号: ${item.roomId}`)}
              </div>
            </div>
          </div>
          <div class="streamer-bottom">
            <div class="tag-row">
              ${medalTag}
              <a class="room-link" href="https://live.bilibili.com/${item.roomId}" target="_blank" rel="noreferrer" aria-label="打开 ${escapeHtml(item.uname)} 的直播间 ${item.roomId}">#${item.roomId}</a>
            </div>
            <button type="button" class="btn btn-sm ${added ? 'btn-soft' : 'btn-primary'}" data-toggle-uid="${item.uid}" aria-pressed="${added ? 'true' : 'false'}">
              ${added ? '✓ 已在任务中' : '+ 加入任务'}<span class="visually-hidden">：${escapeHtml(item.uname)}</span>
            </button>
          </div>
        </article>
      `;
    })
    .join('');

  if (focusedToggleUid && document.hasFocus()) {
    grid.querySelector(`[data-toggle-uid="${CSS.escape(focusedToggleUid)}"]`)?.focus({ preventScroll: true });
  }
}

// 事件委托：关注列表加入/移出任务按钮
$('followingGrid').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-toggle-uid]');
  if (!btn || btn.disabled) return;
  const uid = Number(btn.dataset.toggleUid);
  const added = getTaskUidSet().has(uid);
  btn.disabled = true;
  if (added) {
    const res = await sendMsg({ type: MSG.REMOVE_TASK_STREAMER, uid });
    if (res.ok && res.dashboard) acceptDashboardPayload(res.dashboard);
  } else {
    const allItems = [...followingData.following, ...followingData.medalOnly];
    const streamer = allItems.find((x) => Number(x.uid) === uid);
    if (streamer) {
      const res = await sendMsg({ type: MSG.ADD_TASK_STREAMER, streamer });
      if (res.ok && res.dashboard) acceptDashboardPayload(res.dashboard);
    }
  }
  renderSidebar();
  renderFollowingView();
});

$('btnRefreshFollowing').addEventListener('click', loadFollowingList);

$('btnAddFiltered').addEventListener('click', async () => {
  const btn = $('btnAddFiltered');
  const list = getFilteredFollowing();
  if (!list.length || btn.disabled) return;
  const taskUids = getTaskUidSet();
  const newlyAddedCount = list.filter((x) => !taskUids.has(Number(x.uid))).length;
  btn.disabled = true;
  btn.textContent = '正在加入...';
  try {
    const res = await sendMsg({
      type: MSG.ADD_TASK_STREAMERS_BATCH,
      streamers: list,
    });
    if (res.ok && res.dashboard) {
      acceptDashboardPayload(res.dashboard);
      renderSidebar();
      renderFollowingView();
      showToast(
        'followingToast',
        newlyAddedCount > 0
          ? `✓ 已批量加入 ${newlyAddedCount} 位主播至任务列表`
          : '当前筛选的主播均已在任务列表中'
      );
    } else {
      showToast('followingToast', `批量加入失败：${res.error || '未知错误'}`, { isError: true });
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '将当前筛选全部加入任务';
  }
});

const onFollowingSearchInput = debounce((val) => {
  followingSearch = val;
  renderFollowingView();
}, 120);

$('followingSearch').addEventListener('input', (e) => {
  onFollowingSearchInput(e.target.value);
});

$('followingFilters').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-pill');
  if (!btn) return;
  followingFilter = btn.dataset.filter;
  $('followingFilters').querySelectorAll('.filter-pill').forEach((b) => {
    const active = b === btn;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  renderFollowingView();
});

// ===== View 2: Task Streamers =====

function sortTaskStreamers(list) {
  const rank = (item) => {
    const st = item.runtime?.status;
    const isLive = Number(item.runtime?.liveStatus ?? item.liveStatus) === 1;
    if (st === 'running') return 0;
    if (st === 'queued') return 1;
    if (isLive && st !== 'done') return 2;
    if (st === 'done') return 3;
    return 4;
  };
  return list.toSorted((a, b) => rank(a) - rank(b));
}

function renderProgressArea(item) {
  const rt = item.runtime || {};
  const m = rt.medal;
  const stats = rt.sessionStats || {};
  const staleDay = Boolean(item.snapshotStaleDay);
  const rows = [];

  if (m?.hasMedal && !m.isLighted) {
    const target = Math.max(1, m.lightLikeTask?.targetClicks || 30);
    const sent = Math.min(target, stats.lightLikesSent || 0);
    rows.push(`
      <div class="task-progress-row">
        <span class="task-progress-label">🔥 点亮勋章</span>
        <progress class="task-progress-bar" max="${target}" value="${sent}" aria-label="点亮勋章进度 ${sent}/${target}"></progress>
        <span class="task-progress-num">${sent}/${target}</span>
      </div>
    `);
  } else if (m?.hasMedal && m.isLighted) {
    const likeTask = m.intimacyLikeTask;
    if (likeTask) {
      const maxVal = Math.max(1, likeTask.max || 1);
      const curVal = likeTask.isDone ? maxVal : Math.min(maxVal, likeTask.current || 0);
      const numText = staleDay ? `${likeTask.current}/${likeTask.max} 待同步` : `${likeTask.current}/${likeTask.max}`;
      rows.push(`
        <div class="task-progress-row ${staleDay ? 'pending' : ''}">
          <span class="task-progress-label">👍 亲密度赞</span>
          <progress class="task-progress-bar ${likeTask.isDone ? 'done' : ''}" max="${maxVal}" value="${curVal}" aria-label="亲密度点赞进度 ${numText}"></progress>
          <span class="task-progress-num">${numText}</span>
        </div>
      `);
    } else {
      rows.push(`
        <div class="task-progress-row pending">
          <span class="task-progress-label">👍 亲密度赞</span>
          <progress class="task-progress-bar" max="1" value="0" aria-label="亲密度点赞待同步"></progress>
          <span class="task-progress-num">待同步</span>
        </div>
      `);
    }

    const dmTask = m.intimacyDanmuTask;
    if (dmTask) {
      const maxVal = Math.max(1, dmTask.max || 1);
      const curVal = dmTask.isDone ? maxVal : Math.min(maxVal, dmTask.current || 0);
      const numText = staleDay ? `${dmTask.current}/${dmTask.max} 待同步` : `${dmTask.current}/${dmTask.max}`;
      rows.push(`
        <div class="task-progress-row ${staleDay ? 'pending' : ''}">
          <span class="task-progress-label">💬 表情弹幕</span>
          <progress class="task-progress-bar ${dmTask.isDone ? 'done' : ''}" max="${maxVal}" value="${curVal}" aria-label="表情弹幕进度 ${numText}"></progress>
          <span class="task-progress-num">${numText}</span>
        </div>
      `);
    } else {
      rows.push(`
        <div class="task-progress-row pending">
          <span class="task-progress-label">💬 表情弹幕</span>
          <progress class="task-progress-bar" max="1" value="0" aria-label="表情弹幕待同步"></progress>
          <span class="task-progress-num">待同步</span>
        </div>
      `);
    }
  }

  return rows.join('');
}

function estimateTaskStreamersLikes(list, globalSettings = {}) {
  let totalNeeded = 0;
  let remainingNeeded = 0;

  for (const item of list) {
    const eff = item.roomConfig?.overrides
      ? { ...globalSettings, ...item.roomConfig.overrides }
      : (globalSettings || {});
    const rt = item.runtime || {};
    const m = rt.medal;
    const stats = rt.sessionStats || {};
    const lightSent = Math.max(0, Number(stats.lightLikesSent || 0));
    const intimacySent = Math.max(0, Number(stats.intimacyLikesSent || 0));
    const isDone = rt.status === 'done' || Boolean(item.doneToday);
    const hasMedal = Boolean(m?.hasMedal ?? item.hasMedal);
    const isLighted = m?.hasMedal ? Boolean(m.isLighted) : Boolean(item.isLighted);

    if (eff.countMode === 'manual') {
      if (hasMedal && !isLighted && eff.enableLightMedal !== false) {
        const lightTarget = Math.max(1, Number(m?.lightLikeTask?.targetClicks || 30));
        totalNeeded += Math.max(lightTarget, lightSent);
        remainingNeeded += isDone ? 0 : Math.max(0, lightTarget - lightSent);
      } else if (lightSent > 0) {
        totalNeeded += lightSent;
      }

      if (eff.enableIntimacyLike !== false) {
        const manualTarget = Math.max(0, Number(eff.manualLikeCount ?? 30));
        totalNeeded += Math.max(manualTarget, intimacySent);
        remainingNeeded += isDone ? 0 : Math.max(0, manualTarget - intimacySent);
      }
      continue;
    }

    if (!hasMedal) continue;

    if (!isLighted && eff.enableLightMedal !== false) {
      const lightTarget = Math.max(1, Number(m?.lightLikeTask?.targetClicks || 30));
      totalNeeded += Math.max(lightTarget, lightSent);
      remainingNeeded += isDone ? 0 : Math.max(0, lightTarget - lightSent);
    } else if (lightSent > 0) {
      totalNeeded += lightSent;
    }

    if (eff.enableIntimacyLike === false) continue;

    const likeTask = m?.intimacyLikeTask;
    const freeLimitReached = Boolean(m?.reachFreeIntimacyLimit ?? item.reachFreeIntimacyLimit);

    if (likeTask) {
      const clicksPerUnit = Math.max(1, Number(likeTask.clicksPerUnit || 30));
      const maxUnits = Math.max(0, Number(likeTask.max || 0));
      const curUnits = likeTask.isDone
        ? maxUnits
        : Math.min(maxUnits, Math.max(0, Number(likeTask.current || 0)));
      if (freeLimitReached) {
        totalNeeded += Math.max(curUnits * clicksPerUnit, intimacySent);
      } else if (isDone || likeTask.isDone) {
        totalNeeded += Math.max(maxUnits * clicksPerUnit, intimacySent);
      } else {
        const rem = Math.max(0, maxUnits - curUnits) * clicksPerUnit;
        totalNeeded += Math.max(maxUnits * clicksPerUnit, intimacySent);
        remainingNeeded += rem;
      }
    } else if (freeLimitReached) {
      totalNeeded += intimacySent;
    } else {
      const fallbackTotal = 300;
      totalNeeded += Math.max(fallbackTotal, intimacySent);
      if (!isDone) remainingNeeded += Math.max(0, fallbackTotal - intimacySent);
    }
  }

  return { totalNeeded, remainingNeeded };
}

function renderTasksView() {
  if (!dashboard) return;
  const list = sortTaskStreamers(dashboard.taskStreamers || []);
  const liveCount = list.filter((x) => Number(x.runtime?.liveStatus ?? x.liveStatus) === 1).length;
  const doneCount = list.filter((x) => x.runtime?.status === 'done' || x.doneToday).length;
  const patrol = dashboard.patrol || {};

  $('kpiTotal').textContent = String(list.length);
  $('kpiLive').textContent = String(liveCount);
  $('kpiDone').textContent = String(doneCount);

  const todayLikes = Math.max(0, Number(dashboard.todayLikesSent || 0));
  const { totalNeeded } = estimateTaskStreamersLikes(list, dashboard.globalSettings);
  const kpiLikesEl = $('kpiLikes');
  if (kpiLikesEl) {
    kpiLikesEl.textContent = `${todayLikes} / ${totalNeeded}`;
    kpiLikesEl.classList.remove('warn', 'danger');
    if (todayLikes >= 5000) {
      kpiLikesEl.classList.add('danger');
    } else if (todayLikes >= 4500 || totalNeeded > 5000) {
      kpiLikesEl.classList.add('warn');
    }
  }

  const anyRunning =
    patrol.isPatrolling ||
    patrol.queueRunning ||
    list.some((x) => x.runtime?.status === 'running' || x.runtime?.status === 'queued');
  $('btnStopAll').hidden = !anyRunning;
  $('btnRunPatrolNow').disabled = Boolean(patrol.isPatrolling);

  $('patrolSummaryText').textContent = patrol.lastPatrolAt
    ? `上次巡检（${formatTime(patrol.lastPatrolAt)}）：${patrol.lastPatrolSummary || '巡检完成'}`
    : `上次巡检：${patrol.lastPatrolSummary || '尚未巡检'}`;
  $('patrolTimeText').textContent = patrol.liveStatusUpdatedAt
    ? `开播状态同步：${formatTime(patrol.liveStatusUpdatedAt)}`
    : '开播状态：未同步';

  const container = $('taskStreamerList');

  // 记录焦点位置，避免实时状态广播刷新列表时丢失键盘焦点
  const activeBtn = document.hasFocus()
    ? document.activeElement?.closest?.('#taskStreamerList [data-act]')
    : null;
  const activeFocusCard = activeBtn?.closest?.('.task-card');
  const savedFocus = activeBtn && activeFocusCard
    ? { roomId: activeFocusCard.dataset.roomId, act: activeBtn.dataset.act }
    : null;

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-box">
        还没有添加任务主播。请先切换到左侧 <strong>「我的关注」</strong>，点击 <strong>+ 加入任务</strong> 选择你想自动完成任务的主播。
      </div>
    `;
    return;
  }

  container.innerHTML = list
    .map((item) => {
      const rt = item.runtime || {};
      const isLive = Number(rt.liveStatus ?? item.liveStatus) === 1;
      const status = rt.status || 'idle';
      const m = rt.medal;
      const emoModeText =
        item.roomConfig?.emoticonMode === 'manual'
          ? `指定表情(${item.roomConfig.selectedEmoticons?.length || 0})`
          : '随机表情';

      const liveTag = isLive
        ? '<span class="tag live">🟢 直播中</span>'
        : Number(rt.liveStatus ?? item.liveStatus) === 2
          ? '<span class="tag round">🟡 轮播中</span>'
          : '<span class="tag offline">⚫ 未开播</span>';

      const medalTag = m?.hasMedal
        ? `<span class="tag ${m.isLighted ? 'medal-lit' : 'medal-expired'}">${escapeHtml(m.medalName)} LV.${m.level} · ${m.isLighted ? '已亮' : '熄灭'}</span>`
        : '<span class="tag">无粉丝牌</span>';

      const freePoolTag =
        m?.hasMedal && m.isLighted && (m.lightSource === 1 || m.reachFreeIntimacyLimit)
          ? m.reachFreeIntimacyLimit
            ? '<span class="tag round">暂存已满 100（需投灯牌结算）</span>'
            : `<span class="tag">暂存 ${Number(m.freeIntimacy || 0)}/100</span>`
          : '';

      const runTag =
        status === 'running'
          ? '<span class="tag running">执行中</span>'
          : status === 'queued'
            ? `<span class="tag queued">排队 #${item.queuePosition || 1}</span>`
            : status === 'done'
              ? '<span class="tag done">已完成</span>'
              : status === 'error'
                ? '<span class="tag error">异常</span>'
                : '';

      const isRunning = status === 'running';
      const isPaused = status === 'paused';

      return `
        <article class="task-card ${isRunning ? 'running' : ''}" data-room-id="${item.roomId}" data-uid="${item.uid}">
          <div class="task-left">
            <div class="avatar-wrap">
              ${renderAvatarImg(item.face, item.uname, true)}
              <span class="live-dot ${isLive ? 'live' : ''}" aria-hidden="true"></span>
            </div>
            <div class="streamer-meta">
              <div class="streamer-name-row">
                <span class="streamer-name">${escapeHtml(item.uname)}</span>
                ${liveTag}
                ${runTag}
              </div>
              <div class="streamer-title" title="${escapeHtml(rt.title || item.title || '')}">
                ${escapeHtml(rt.title || item.title || `房间号 ${item.roomId}`)}
              </div>
              <div class="tag-row tag-row--spaced">
                ${medalTag}
                ${freePoolTag}
                <span class="tag">${emoModeText}</span>
                <a class="room-link" href="https://live.bilibili.com/${item.roomId}" target="_blank" rel="noreferrer" aria-label="打开 ${escapeHtml(item.uname)} 的直播间">↗ 直播间</a>
              </div>
            </div>
          </div>

          <div class="task-mid">
            ${renderProgressArea(item)}
            <div class="task-status-text">${escapeHtml(rt.statusText || '就绪')}</div>
          </div>

          <div class="task-actions">
            <button type="button" class="btn btn-sm ${isRunning ? 'btn-warn' : 'btn-primary'}" data-act="${isRunning ? 'pause' : 'start'}">
              ${isRunning ? '暂停' : isPaused ? '继续' : '执行'}<span class="visually-hidden">：${escapeHtml(item.uname)}</span>
            </button>
            ${isRunning || isPaused || status === 'queued' ? `<button type="button" class="btn btn-sm btn-danger" data-act="stop">停止<span class="visually-hidden">：${escapeHtml(item.uname)}</span></button>` : ''}
            <button type="button" class="btn btn-sm" data-act="emo">表情包<span class="visually-hidden">：${escapeHtml(item.uname)}</span></button>
            <button type="button" class="btn btn-sm btn-danger" data-act="remove">移出<span class="visually-hidden">：${escapeHtml(item.uname)}</span></button>
          </div>
        </article>
      `;
    })
    .join('');

  if (savedFocus && document.hasFocus()) {
    const selector = `.task-card[data-room-id="${CSS.escape(savedFocus.roomId)}"] [data-act="${CSS.escape(savedFocus.act)}"]`;
    container.querySelector(selector)?.focus({ preventScroll: true });
  }
}

// 事件委托：任务主播卡片操作按钮
$('taskStreamerList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const card = btn.closest('.task-card');
  if (!card) return;

  const roomId = Number(card.dataset.roomId);
  const uid = Number(card.dataset.uid);
  const act = btn.dataset.act;
  const item = (dashboard?.taskStreamers || []).find((x) => Number(x.uid) === uid);

  if (act === 'start') {
    await sendMsg({ type: MSG.START_TASK, roomId });
  } else if (act === 'pause') {
    await sendMsg({ type: MSG.PAUSE_TASK, roomId });
  } else if (act === 'stop') {
    await sendMsg({ type: MSG.STOP_TASK, roomId });
  } else if (act === 'remove') {
    const res = await sendMsg({ type: MSG.REMOVE_TASK_STREAMER, uid });
    if (res.ok && res.dashboard && acceptDashboardPayload(res.dashboard)) {
      renderAll();
    }
  } else if (act === 'emo') {
    openEmoticonModal(roomId, item?.uname || `房间 ${roomId}`);
  }
});

// ===== View 3: Global Logs =====

function getLogStorageSummaryText() {
  const count = Number(dashboard?.globalLogCount ?? globalLogsState.logs.length ?? 0);
  const dayCount = Number(storageStats?.dayCount ?? dashboard?.globalLogDayCount ?? 0);
  const dayPart = dayCount > 0 ? `（共 ${dayCount} 天）` : '';
  if (storageStats) {
    return `已保存 ${count} 条日志${dayPart} · 日志 ${formatBytes(storageStats.logBytes)} / 插件总存储 ${formatBytes(storageStats.totalBytes)}`;
  }
  return `已保存 ${count} 条日志${dayPart}，正在统计存储占用...`;
}

function updateLogStorageSummaryEl() {
  const el = $('logStorageSummary');
  if (el) el.textContent = getLogStorageSummaryText();
}

async function loadStorageStats() {
  if (storageStatsLoading) return;
  storageStatsLoading = true;
  try {
    const res = await sendMsg({ type: MSG.GET_STORAGE_STATS });
    if (res.ok && res.stats) {
      storageStats = res.stats;
      if (dashboard) {
        dashboard.globalLogCount = Number(res.stats.logCount ?? dashboard.globalLogCount ?? 0);
        dashboard.globalLogDayCount = Number(res.stats.dayCount ?? dashboard.globalLogDayCount ?? 0);
      }
      updateLogStorageSummaryEl();
      renderSidebar();
    }
  } finally {
    storageStatsLoading = false;
  }
}

async function loadGlobalLogs({ force = false } = {}) {
  const targetRev = Number(dashboard?.globalLogRev ?? -1);
  if (!force && globalLogsState.loaded && targetRev >= 0 && globalLogsState.rev === targetRev) {
    return;
  }
  if (globalLogsState.loading) {
    globalLogsState.pendingReload = true;
    return;
  }
  globalLogsState.loading = true;
  globalLogsState.pendingReload = false;
  if (!globalLogsState.loaded && activeView === 'logs') {
    renderGlobalLogs();
  }
  try {
    const res = await sendMsg({ type: MSG.GET_GLOBAL_LOGS });
    if (res.ok && Array.isArray(res.logs)) {
      globalLogsState.loaded = true;
      globalLogsState.logs = res.logs;
      globalLogsState.dayCount = Number(res.dayCount || 0);
      globalLogsState.rev = Number(res.logRev ?? targetRev);
      if (dashboard) {
        dashboard.globalLogCount = Number(res.count ?? res.logs.length);
        dashboard.globalLogDayCount = globalLogsState.dayCount;
        dashboard.globalLogRev = globalLogsState.rev;
      }
      renderSidebar();
      if (activeView === 'logs') {
        renderGlobalLogs();
      }
    }
  } finally {
    globalLogsState.loading = false;
    if (globalLogsState.pendingReload) {
      globalLogsState.pendingReload = false;
      loadGlobalLogs({ force: true });
    }
  }
}

function getFilteredGlobalLogs() {
  const all = globalLogsState.logs || [];
  const q = logSearchQuery.trim().toLowerCase();
  return all.filter((l) => {
    if (logLevelFilter !== 'all' && l.level !== logLevelFilter) return false;
    if (q) {
      const hay = `${l.date || ''} ${l.monthDay || ''} ${l.time || ''} ${l.anchorName || ''} ${l.roomId || ''} ${l.text || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function formatLogStamp(l) {
  if (l.monthDay && l.time) return `${l.monthDay} ${l.time}`;
  return l.time || '';
}

function createLogLineElement(l) {
  const line = document.createElement('div');
  line.className = `log-line ${l.level || 'info'}`;
  if (l.id) line.dataset.logId = String(l.id);

  const timeSpan = document.createElement('span');
  timeSpan.className = 'log-time';
  timeSpan.textContent = `[${formatLogStamp(l)}]`;
  line.appendChild(timeSpan);

  if (l.anchorName) {
    const anchorSpan = document.createElement('span');
    anchorSpan.className = 'log-anchor';
    anchorSpan.textContent = `[${l.anchorName}]`;
    line.appendChild(anchorSpan);
  }

  line.appendChild(document.createTextNode(String(l.text || '')));
  return line;
}

function createLoadMoreElement(remainingCount) {
  const wrap = document.createElement('div');
  wrap.className = 'log-load-more-wrap';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'log-load-more';
  btn.id = 'btnLoadMoreLogs';
  btn.textContent = `加载更早日志（还有 ${remainingCount} 条）`;
  wrap.appendChild(btn);
  return wrap;
}

function renderGlobalLogs() {
  const logBox = $('globalLogBox');
  if (!logBox || !dashboard) return;

  const s = dashboard.globalSettings || {};
  const metaEl = $('logMetaText');

  if (!globalLogsState.loaded && globalLogsState.loading) {
    if (metaEl) {
      const count = Number(dashboard.globalLogCount ?? 0);
      metaEl.textContent = `共 ${count} 条 · 正在加载历史日志...`;
    }
    const loadingLine = document.createElement('div');
    loadingLine.className = 'log-line';
    loadingLine.textContent = '正在加载持久日志...';
    logBox.replaceChildren(loadingLine);
    return;
  }

  const all = globalLogsState.logs || [];
  const filtered = getFilteredGlobalLogs();
  const filterKey = `${logLevelFilter}\0${logSearchQuery.trim().toLowerCase()}`;
  const filterChanged = lastLogRenderState.filterKey !== filterKey;
  if (filterChanged) {
    logDisplayLimit = 300;
  }

  if (metaEl) {
    const dayPart = globalLogsState.dayCount > 0 ? ` (${globalLogsState.dayCount} 天)` : '';
    const shownPart =
      filtered.length !== all.length
        ? `筛选 ${filtered.length} / 共 ${all.length} 条${dayPart}`
        : `共 ${all.length} 条${dayPart}`;
    metaEl.textContent = `${shownPart} · 自动保留最近 ${s.logRetentionDays || 7} 天 · ${s.logVerboseProcess ? '详细模式' : '精简模式'}`;
  }

  const visible = filtered.slice(0, logDisplayLimit);
  const hasMore = filtered.length > visible.length;
  const nextTopId = visible.length > 0 ? String(visible[0].id || '') : '';
  const prevScrollTop = logBox.scrollTop;
  const prevScrollHeight = logBox.scrollHeight;

  // 若筛选条件与显示上限未变且仅顶部新增少量日志，则增量 prepend，保留现有 DOM 节点
  if (
    visible.length > 0 &&
    lastLogRenderState.filterKey === filterKey &&
    lastLogRenderState.limit === logDisplayLimit &&
    lastLogRenderState.topId &&
    logBox.firstElementChild?.dataset?.logId === lastLogRenderState.topId
  ) {
    if (nextTopId === lastLogRenderState.topId && visible.length === lastLogRenderState.count) {
      return;
    }
    const prevTopIndex = visible.findIndex((l) => String(l.id || '') === lastLogRenderState.topId);
    const existingLineCount = logBox.querySelectorAll('.log-line').length;
    if (
      prevTopIndex >= 0 &&
      prevTopIndex <= 100 &&
      existingLineCount + prevTopIndex >= visible.length
    ) {
      logBox.querySelector('.log-load-more-wrap')?.remove();
      if (prevTopIndex > 0) {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < prevTopIndex; i++) {
          frag.appendChild(createLogLineElement(visible[i]));
        }
        logBox.prepend(frag);
      }
      while (logBox.childElementCount > visible.length) {
        logBox.lastElementChild?.remove();
      }
      if (hasMore) {
        logBox.appendChild(createLoadMoreElement(filtered.length - visible.length));
      }
      lastLogRenderState = { filterKey, topId: nextTopId, count: visible.length, limit: logDisplayLimit };
      if (prevScrollTop > 0) {
        const delta = logBox.scrollHeight - prevScrollHeight;
        logBox.scrollTop = Math.max(0, prevScrollTop + delta);
      }
      return;
    }
  }

  if (visible.length > 0) {
    const frag = document.createDocumentFragment();
    for (const l of visible) {
      frag.appendChild(createLogLineElement(l));
    }
    if (hasMore) {
      frag.appendChild(createLoadMoreElement(filtered.length - visible.length));
    }
    logBox.replaceChildren(frag);
  } else {
    const emptyLine = document.createElement('div');
    emptyLine.className = 'log-line';
    emptyLine.textContent =
      all.length > 0
        ? '当前筛选条件下没有匹配的日志记录。'
        : '暂无持久日志，仅巡检入队、任务阶段汇总与告警异常会自动持久保存。';
    logBox.replaceChildren(emptyLine);
  }

  lastLogRenderState = { filterKey, topId: nextTopId, count: visible.length, limit: logDisplayLimit };

  if (filterChanged) {
    logBox.scrollTop = 0;
  } else if (prevScrollTop > 0) {
    const delta = logBox.scrollHeight - prevScrollHeight;
    logBox.scrollTop = Math.max(0, prevScrollTop + delta);
  }
}

$('btnRunPatrolNow').addEventListener('click', async () => {
  const res = await sendMsg({ type: MSG.RUN_PATROL_NOW });
  if (res.ok && res.dashboard && acceptDashboardPayload(res.dashboard)) {
    renderAll();
  }
});

$('btnRefreshTasks').addEventListener('click', async () => {
  $('btnRefreshTasks').disabled = true;
  $('btnRefreshTasks').textContent = '刷新中...';
  const res = await sendMsg({ type: MSG.REFRESH_TASK_STREAMERS });
  $('btnRefreshTasks').disabled = false;
  $('btnRefreshTasks').textContent = '刷新状态';
  if (res.ok && res.dashboard && acceptDashboardPayload(res.dashboard)) {
    renderAll();
  }
});

$('btnStopAll').addEventListener('click', async () => {
  const res = await sendMsg({ type: MSG.STOP_ALL_TASKS });
  if (res.ok && res.dashboard && acceptDashboardPayload(res.dashboard)) {
    renderAll();
  }
});

$('btnClearLogs').addEventListener('click', async () => {
  const ok = await showConfirmDialog({
    title: '清空运行日志',
    message: '确定要清空所有持久保存的历史日志吗？此操作不可撤销。',
    confirmText: '清空日志',
  });
  if (!ok) return;
  const res = await sendMsg({ type: MSG.CLEAR_GLOBAL_LOGS });
  if (res.ok) {
    globalLogsState.loaded = true;
    globalLogsState.logs = [];
    globalLogsState.dayCount = 0;
    if (res.stats) storageStats = res.stats;
    if (dashboard) {
      dashboard.globalLogCount = 0;
      dashboard.globalLogDayCount = 0;
    }
    renderSidebar();
    renderGlobalLogs();
    updateLogStorageSummaryEl();
    showToast('logsToast', '✓ 已清空历史日志');
  } else {
    showToast('logsToast', `清空失败：${res.error || '未知错误'}`, { isError: true });
  }
});

$('globalLogBox').addEventListener('click', (e) => {
  if (e.target.closest('#btnLoadMoreLogs')) {
    logDisplayLimit += 300;
    renderGlobalLogs();
  }
});

$('btnExportLogs').addEventListener('click', () => {
  const logs = getFilteredGlobalLogs();
  if (logs.length === 0) {
    showToast('logsToast', '当前没有可导出的日志', { isError: true });
    return;
  }
  const lines = logs.map((l) => {
    const stamp = l.date && l.time ? `${l.date} ${l.time}` : formatLogStamp(l);
    const roomPart = l.anchorName ? `[${l.anchorName}${l.roomId ? `#${l.roomId}` : ''}] ` : '';
    return `[${stamp}] [${String(l.level || 'info').toUpperCase()}] ${roomPart}${l.text}`;
  });
  const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const now = new Date();
  const today = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
  a.href = url;
  a.download = `bili-auto-like-logs-${today}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('logLevelFilters').addEventListener('click', (e) => {
  const btn = e.target.closest('.log-pill');
  if (!btn) return;
  logLevelFilter = btn.dataset.logLevel;
  $('logLevelFilters').querySelectorAll('.log-pill').forEach((b) => {
    const active = b === btn;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  renderGlobalLogs();
});

const onLogSearchInput = debounce((val) => {
  logSearchQuery = val;
  renderGlobalLogs();
}, 120);

$('logSearchInput').addEventListener('input', (e) => {
  onLogSearchInput(e.target.value);
});

// ===== Emoticon Modal (Native <dialog> per-room picker) =====

async function openEmoticonModal(roomId, uname) {
  const reqId = ++emoModalReqSeq;
  const dialog = $('emoModal');
  emoModalState = null;

  $('emoModalTitle').textContent = `${uname} · 表情包配置`;
  $('emoModalSub').textContent = `房间号 ${roomId} · 仅支持粉丝团表情包与直播间限定表情包`;
  $('emoModalBody').innerHTML = '<div class="empty-box">正在拉取该直播间表情包列表...</div>';

  if (!dialog.open) {
    dialog.showModal();
  }

  const res = await sendMsg({ type: MSG.FETCH_ROOM_EMOTICONS, roomId });
  if (reqId !== emoModalReqSeq || !dialog.open) {
    return;
  }
  if (!res.ok) {
    $('emoModalBody').innerHTML = `<div class="empty-box">加载失败: ${escapeHtml(res.error || '未知错误')}</div>`;
    return;
  }

  emoModalState = {
    roomId,
    uname,
    emoticons: res.emoticons,
    roomConfig: res.roomConfig,
    emoticonScope: res.globalSettings?.emoticonScope || dashboard?.globalSettings?.emoticonScope || 'both',
  };
  renderEmoticonModalBody();
}

function matchesEmoticonScope(category, scope) {
  if (scope === 'fans_only') return category === 'fans';
  if (scope === 'room_only') return category === 'room';
  return category === 'fans' || category === 'room';
}

function getEmoticonScopeLabel(scope) {
  if (scope === 'fans_only') return '仅粉丝团表情包';
  if (scope === 'room_only') return '仅直播间限定表情包';
  return '粉丝团 + 直播间限定表情包';
}

function renderEmoticonModalBody() {
  if (!emoModalState) return;
  const { emoticons, roomConfig } = emoModalState;
  const scope = emoModalState.emoticonScope || 'both';
  const mode = roomConfig?.emoticonMode || 'random';
  const selectedSet = new Set(roomConfig?.selectedEmoticons || []);
  const allPkgs = emoticons?.packages || [];
  const pkgs = allPkgs.filter((p) => matchesEmoticonScope(p.category, scope));
  const unlocked = (emoticons?.unlocked || []).filter((e) => matchesEmoticonScope(e.category, scope));
  const scopedUnlockedSet = new Set(unlocked.map((e) => e.unique));
  const activeSelectedCount = Array.from(selectedSet).filter((u) => scopedUnlockedSet.has(u)).length;

  let html = `
    <div class="segment" role="group" aria-label="表情发送模式">
      <button type="button" class="segment-btn ${mode === 'random' ? 'active' : ''}" data-m-mode="random" aria-pressed="${mode === 'random' ? 'true' : 'false'}">🎲 随机发送粉丝团/限定表情</button>
      <button type="button" class="segment-btn ${mode === 'manual' ? 'active' : ''}" data-m-mode="manual" aria-pressed="${mode === 'manual' ? 'true' : 'false'}">👆 手动指定表情 (${activeSelectedCount})</button>
    </div>
  `;

  if (scope !== 'both') {
    html += `<div class="hint hint--mb">当前全局表情来源范围：<strong>${escapeHtml(getEmoticonScopeLabel(scope))}</strong>（可在「全局设置」调整）。</div>`;
  }

  if (mode === 'manual' && unlocked.length > 0) {
    html += `
      <div class="emo-toolbar">
        <span class="muted emo-toolbar-note">点击下方已解锁的表情进行勾选/取消（多选将轮流发送）</span>
        <div class="emo-toolbar-actions">
          <button type="button" class="btn btn-xs" id="mBtnSelectAll">全选可用</button>
          <button type="button" class="btn btn-xs" id="mBtnClear">清空</button>
        </div>
      </div>
    `;
  } else if (mode === 'random' && unlocked.length > 0) {
    html += '<div class="hint hint--mb">当前为随机模式；直接点击任意已解锁表情将切换为手动指定模式。</div>';
  }

  if (pkgs.length === 0) {
    html += allPkgs.length > 0
      ? `<div class="empty-box">当前全局来源范围（${escapeHtml(getEmoticonScopeLabel(scope))}）下没有可用表情包，可在「全局设置」中调整范围。</div>`
      : '<div class="empty-box">该直播间没有粉丝团表情包或房间限定表情包，执行任务时将严格跳过发送弹幕。</div>';
  } else {
    for (const pkg of pkgs) {
      const unlockedCnt = pkg.emoticons.filter((e) => e.perm === 1).length;
      html += `
        <div class="pkg-block">
          <div class="pkg-head">
            <span>${escapeHtml(pkg.pkgName)} <span class="tag medal-lit">${pkg.category === 'fans' ? '粉丝团' : '房间限定'}</span></span>
            <span class="muted emo-toolbar-note">已解锁 ${unlockedCnt}/${pkg.emoticons.length}</span>
          </div>
          <div class="emo-grid">
            ${pkg.emoticons
              .map((emo) => {
                const locked = emo.perm !== 1;
                const sel = selectedSet.has(emo.unique);
                const imgSrc = safeImageUrl(emo.url);
                const label = emo.emoji || emo.unique;
                const lockHint = escapeHtml(emo.unlockShowText || '未解锁，点亮勋章后解锁');
                const pressedAttr = !locked && mode === 'manual'
                  ? ` aria-pressed="${sel ? 'true' : 'false'}"`
                  : '';
                return `
                  <button type="button"
                       class="emo-tile ${locked ? 'locked' : ''} ${sel && mode === 'manual' ? 'selected' : ''}"
                       data-u="${escapeHtml(emo.unique)}"
                       data-locked="${locked ? '1' : '0'}"${pressedAttr}
                       aria-disabled="${locked ? 'true' : 'false'}"
                       title="${escapeHtml(label)}${locked ? ` (${lockHint})` : ''}">
                    ${locked ? '<span class="emo-lock" aria-hidden="true">锁</span>' : ''}
                    ${!locked && mode === 'manual' && sel ? '<span class="emo-check" aria-hidden="true">✓</span>' : ''}
                    ${imgSrc ? `<img src="${escapeHtml(imgSrc)}" width="44" height="44" referrerpolicy="no-referrer" loading="lazy" alt="" />` : ''}
                    <span class="emo-tile-name">${escapeHtml(label)}</span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>
      `;
    }
  }

  $('emoModalBody').innerHTML = html;
}

// 事件委托：表情包弹窗内交互
$('emoModalBody').addEventListener('click', async (e) => {
  if (!emoModalState || emoModalSaving) return;
  const { roomId, emoticons } = emoModalState;
  const scope = emoModalState.emoticonScope || 'both';
  const unlocked = (emoticons?.unlocked || []).filter((x) => matchesEmoticonScope(x.category, scope));

  const modeBtn = e.target.closest('[data-m-mode]');
  if (modeBtn) {
    emoModalSaving = true;
    try {
      const res = await sendMsg({
        type: MSG.SAVE_ROOM_CONFIG,
        roomId,
        config: { emoticonMode: modeBtn.dataset.mMode },
      });
      if (res.ok && emoModalState) {
        emoModalState.roomConfig = res.roomConfig;
        renderEmoticonModalBody();
      }
    } finally {
      emoModalSaving = false;
    }
    return;
  }

  if (e.target.closest('#mBtnSelectAll')) {
    emoModalSaving = true;
    try {
      const res = await sendMsg({
        type: MSG.SAVE_ROOM_CONFIG,
        roomId,
        config: { emoticonMode: 'manual', selectedEmoticons: unlocked.map((x) => x.unique) },
      });
      if (res.ok && emoModalState) {
        emoModalState.roomConfig = res.roomConfig;
        renderEmoticonModalBody();
      }
    } finally {
      emoModalSaving = false;
    }
    return;
  }

  if (e.target.closest('#mBtnClear')) {
    emoModalSaving = true;
    try {
      const res = await sendMsg({
        type: MSG.SAVE_ROOM_CONFIG,
        roomId,
        config: { emoticonMode: 'manual', selectedEmoticons: [] },
      });
      if (res.ok && emoModalState) {
        emoModalState.roomConfig = res.roomConfig;
        renderEmoticonModalBody();
      }
    } finally {
      emoModalSaving = false;
    }
    return;
  }

  const tile = e.target.closest('.emo-tile');
  if (tile) {
    if (tile.dataset.locked === '1') return;
    emoModalSaving = true;
    try {
      const u = tile.dataset.u;
      const allowedSet = new Set(unlocked.map((x) => x.unique));
      const isManual = emoModalState.roomConfig?.emoticonMode === 'manual';
      const set = isManual
        ? new Set((emoModalState.roomConfig?.selectedEmoticons || []).filter((id) => allowedSet.has(id)))
        : new Set();
      if (isManual && set.has(u)) set.delete(u);
      else if (allowedSet.has(u)) set.add(u);
      const res = await sendMsg({
        type: MSG.SAVE_ROOM_CONFIG,
        roomId,
        config: { emoticonMode: 'manual', selectedEmoticons: Array.from(set) },
      });
      if (res.ok && emoModalState) {
        emoModalState.roomConfig = res.roomConfig;
        renderEmoticonModalBody();
      }
    } finally {
      emoModalSaving = false;
    }
  }
});

$('emoModal').addEventListener('close', () => {
  emoModalReqSeq += 1;
  emoModalState = null;
});

// ===== View 4: Global Settings =====

function renderSettingsView() {
  if (!dashboard?.globalSettings) return;
  const s = dashboard.globalSettings;
  settingsFormDirty = false;

  $('settingsContainer').innerHTML = `
    <div class="setting-card">
      <h2 class="setting-card-title" id="card-patrol">🕒 后台自动巡检与串行队列</h2>
      <label class="check-row" for="sAutoPatrol">
        <input type="checkbox" id="sAutoPatrol" ${s.autoPatrolEnabled ? 'checked' : ''} />
        <span>开启后台定时自动巡检（免开直播间自动完成任务）</span>
      </label>
      <div class="field field-row">
        <div>
          <label class="field-label" for="sPatrolInterval">巡检周期（分钟）</label>
          <input class="input" type="number" id="sPatrolInterval" min="1" max="120" value="${s.patrolIntervalMin}" />
        </div>
        <div>
          <label class="field-label" for="sBetweenDelay">切换房间缓冲（秒）</label>
          <input class="input" type="number" id="sBetweenDelay" min="1" max="60" value="${s.betweenRoomDelaySec}" />
        </div>
      </div>
      <div class="field">
        <label class="field-label" for="sEmoticonLiveMode">表情包（发弹幕）触发时机</label>
        <select class="select" id="sEmoticonLiveMode">
          <option value="live_only" ${s.emoticonLiveMode === 'live_only' ? 'selected' : ''}>仅开播时发送</option>
          <option value="offline_only" ${s.emoticonLiveMode === 'offline_only' ? 'selected' : ''}>仅未开播和轮播时发送</option>
          <option value="anytime" ${s.emoticonLiveMode === 'anytime' ? 'selected' : ''}>开播与未开播均可发送</option>
        </select>
        <div class="hint">亲密度点赞固定仅在主播开播时执行；手动点击单个房间「执行」时不受表情包时机限制。</div>
      </div>
      <label class="check-row" for="sAllowOfflineLight">
        <input type="checkbox" id="sAllowOfflineLight" ${s.allowOfflineLightMedal ? 'checked' : ''} />
        <span>允许未开播但勋章熄灭时仅执行「点赞点亮保牌」</span>
      </label>
      <div class="hint">多主播同时开播时采用严格串行队列逐个执行，跨北京时间凌晨 0 点自动重置每日进度。</div>
    </div>

    <div class="setting-card">
      <h2 class="setting-card-title" id="card-tasks">🎯 任务项与次数控制</h2>
      <div class="field">
        <label class="field-label" for="sCountMode">次数控制模式</label>
        <select class="select" id="sCountMode">
          <option value="auto" ${s.countMode === 'auto' ? 'selected' : ''}>自动读取粉丝团任务（随勋章等级动态完成）</option>
          <option value="manual" ${s.countMode === 'manual' ? 'selected' : ''}>手动指定次数（按下方自定义次数执行）</option>
        </select>
      </div>
      <div class="field field-row" id="sManualBox" ${s.countMode === 'manual' ? '' : 'hidden'}>
        <div>
          <label class="field-label" for="sManualLike">手动点赞总次数</label>
          <input class="input" type="number" id="sManualLike" min="0" max="1000" value="${s.manualLikeCount}" />
        </div>
        <div>
          <label class="field-label" for="sManualEmo">手动发表情次数</label>
          <input class="input" type="number" id="sManualEmo" min="0" max="200" value="${s.manualEmoticonCount}" />
        </div>
      </div>
      <label class="check-row" for="sEnableLight">
        <input type="checkbox" id="sEnableLight" ${s.enableLightMedal ? 'checked' : ''} />
        <span>勋章熄灭时自动点赞 30 次点亮</span>
      </label>
      <label class="check-row" for="sEnableLike">
        <input type="checkbox" id="sEnableLike" ${s.enableIntimacyLike ? 'checked' : ''} />
        <span>自动完成亲密度点赞任务</span>
      </label>
      <label class="check-row" for="sEnableEmo">
        <input type="checkbox" id="sEnableEmo" ${s.enableIntimacyEmoticon ? 'checked' : ''} />
        <span>自动用表情包完成亲密度发弹幕任务</span>
      </label>
    </div>

    <div class="setting-card">
      <h2 class="setting-card-title" id="card-rate">⚡ 频率与防风控参数</h2>
      <div class="field">
        <div class="field-row">
          <div>
            <label class="field-label" for="sLikeBatch">单次上报赞数</label>
            <select class="select" id="sLikeBatch">
              ${[
                { v: 10, label: '10 赞/次（推荐）' },
                { v: 15, label: '15 赞/次' },
                { v: 30, label: '30 赞/次' },
              ]
                .map(
                  (opt) =>
                    `<option value="${opt.v}" ${(Number(s.likeBatchSize) || 10) === opt.v ? 'selected' : ''}>${opt.label}</option>`
                )
                .join('')}
            </select>
          </div>
          <div>
            <label class="field-label" for="sLikeInterval">点赞批次间隔（秒）</label>
            <input class="input" type="number" id="sLikeInterval" min="1" max="120" step="0.5" value="${s.likeIntervalSec}" />
          </div>
        </div>
        <div class="hint">单次上报赞数：每次向B站上报的点赞点击次数；点赞批次间隔：两次上报之间的等待时间（实际间隔 = 批次间隔 + 随机抖动）。</div>
      </div>
      <div class="field field-row">
        <div>
          <label class="field-label" for="sEmoInterval">发表情包间隔（秒）</label>
          <input class="input" type="number" id="sEmoInterval" min="2" max="180" step="0.5" value="${s.emoticonIntervalSec}" />
        </div>
        <div>
          <label class="field-label" for="sJitter">防风控随机抖动（秒）</label>
          <input class="input" type="number" id="sJitter" min="0" max="15" step="0.5" value="${s.randomJitterSec}" />
        </div>
      </div>
      <div class="field">
        <label class="field-label" for="sEmoScope">允许使用的表情包来源</label>
        <select class="select" id="sEmoScope">
          <option value="both" ${s.emoticonScope === 'both' ? 'selected' : ''}>粉丝团表情包 + 直播间限定表情包（推荐）</option>
          <option value="fans_only" ${s.emoticonScope === 'fans_only' ? 'selected' : ''}>仅粉丝团表情包（UP主大表情）</option>
          <option value="room_only" ${s.emoticonScope === 'room_only' ? 'selected' : ''}>仅直播间限定表情包（房间专属）</option>
        </select>
        <div class="hint">随机抖动同时作用于点赞与发表情包；若房间无可用限定/粉丝团表情包则跳过发送。</div>
      </div>
    </div>

    <div class="setting-card">
      <h2 class="setting-card-title" id="card-widget">🪟 直播间页面右下悬浮栏联动</h2>
      <label class="check-row" for="sShowWidget">
        <input type="checkbox" id="sShowWidget" ${s.showFloatingWidget !== false ? 'checked' : ''} />
        <span>打开直播间页面时在右下贴边显示任务状态栏</span>
      </label>
      <div class="field">
        <label class="field-label" for="sAutoStartMode">打开直播间页面时的自动启动策略</label>
        <select class="select" id="sAutoStartMode">
          <option value="manual" ${s.autoStartMode === 'manual' ? 'selected' : ''}>仅手动点击开始（推荐，后台已由任务主播接管）</option>
          <option value="whitelist" ${s.autoStartMode === 'whitelist' ? 'selected' : ''}>仅白名单直播间自动开始</option>
          <option value="all_medals" ${s.autoStartMode === 'all_medals' ? 'selected' : ''}>所有拥有粉丝牌的直播间自动开始</option>
        </select>
        <div class="hint">悬浮栏与本控制面板共享同一后台状态机，绝不会重复执行同一房间任务。</div>
      </div>
    </div>

    <div class="setting-card">
      <h2 class="setting-card-title" id="card-logs">📝 日志持久化与自动清理</h2>
      <div class="field">
        <label class="field-label" for="sLogRetentionDays">日志自动保留天数</label>
        <select class="select" id="sLogRetentionDays">
          ${[1, 3, 7, 14, 30, 60, 90]
            .map(
              (d) =>
                `<option value="${d}" ${Number(s.logRetentionDays || 7) === d ? 'selected' : ''}>保留最近 ${d} 天</option>`
            )
            .join('')}
        </select>
      </div>
      <div class="field">
        <label class="check-row" for="sLogVerboseProcess">
          <input type="checkbox" id="sLogVerboseProcess" ${s.logVerboseProcess ? 'checked' : ''} />
          <span>持久化详细过程日志（记录每轮点赞、每个表情包及队列冷却明细）</span>
        </label>
        <div class="hint">默认关闭，仅持久保存巡检入队、任务阶段汇总与告警异常（直播间右下悬浮栏仍实时显示过程）。</div>
      </div>
      <div class="field settings-inline-row">
        <span class="hint hint--flush" id="logStorageSummary">${escapeHtml(getLogStorageSummaryText())}</span>
        <button type="button" class="btn btn-sm" id="btnPruneLogsNow">立即清理过期日志</button>
      </div>
    </div>

    <div class="setting-card">
      <h2 class="setting-card-title" id="card-notify">🔔 Windows 原生系统通知</h2>
      <label class="check-row" for="sNotifyEnabled">
        <input type="checkbox" id="sNotifyEnabled" ${s.notifyEnabled !== false ? 'checked' : ''} />
        <span><strong>启用 Windows 右下角系统通知（总开关）</strong></span>
      </label>
      <fieldset id="sNotifySubOptions" class="notify-sub-options" ${s.notifyEnabled === false ? 'disabled' : ''}>
        <label class="check-row" for="sNotifyError">
          <input type="checkbox" id="sNotifyError" ${s.notifyOnError !== false ? 'checked' : ''} />
          <span>异常 / 登录失效告警（Cookie 过期、风控或任务报错）</span>
        </label>
        <label class="check-row" for="sNotifyBatchDone">
          <input type="checkbox" id="sNotifyBatchDone" ${s.notifyOnBatchDone !== false ? 'checked' : ''} />
          <span>本轮任务完成汇总通知（后台队列跑完后发 1 条汇总）</span>
        </label>
        <label class="check-row" for="sNotifyMedalLighted">
          <input type="checkbox" id="sNotifyMedalLighted" ${s.notifyOnMedalLighted !== false ? 'checked' : ''} />
          <span>勋章点亮成功通知（熄灭粉丝牌自动点亮时提醒）</span>
        </label>
        <label class="check-row" for="sNotifyLiveStart">
          <input type="checkbox" id="sNotifyLiveStart" ${s.notifyOnLiveStart !== false ? 'checked' : ''} />
          <span>任务主播开播提醒（由未开播变为开播时提醒，点击直达直播间）</span>
        </label>
        <label class="check-row" for="sNotifyFreeLimit">
          <input type="checkbox" id="sNotifyFreeLimit" ${s.notifyOnFreeIntimacyLimit !== false ? 'checked' : ''} />
          <span>免费暂存亲密度满 100 提醒（首次攒满时提醒投喂灯牌结算，点击直达直播间）</span>
        </label>
      </fieldset>
      <div class="field settings-inline-row settings-inline-row--top">
        <span class="hint hint--flush">需在 Windows 通知设置中允许 Google Chrome 弹窗且未开启勿扰模式。</span>
        <button type="button" class="btn btn-sm" id="btnTestNotify">发送测试通知</button>
      </div>
    </div>
  `;
}

// 事件委托：设置表单联动与操作按钮
$('settingsContainer').addEventListener('input', (e) => {
  settingsFormDirty = true;
  if (e.target.matches?.('input[aria-invalid="true"]')) {
    e.target.removeAttribute('aria-invalid');
  }
});

$('settingsContainer').addEventListener('change', (e) => {
  settingsFormDirty = true;
  if (e.target.id === 'sCountMode') {
    const manualBox = $('sManualBox');
    if (manualBox) manualBox.hidden = e.target.value !== 'manual';
  } else if (e.target.id === 'sNotifyEnabled') {
    const sub = $('sNotifySubOptions');
    if (sub) sub.disabled = !e.target.checked;
  }
});

$('settingsContainer').addEventListener('click', async (e) => {
  if (e.target.closest('#btnPruneLogsNow')) {
    const res = await sendMsg({ type: MSG.PRUNE_LOGS_NOW });
    if (res.ok) {
      if (res.stats) storageStats = res.stats;
      globalLogsState.loaded = false;
      if (dashboard) {
        dashboard.globalLogCount = Number(res.remaining ?? dashboard.globalLogCount ?? 0);
        dashboard.globalLogDayCount = Number(res.dayCount ?? dashboard.globalLogDayCount ?? 0);
      }
      updateLogStorageSummaryEl();
      renderSidebar();
    }
    showToast(
      'settingsToast',
      res.ok
        ? `✓ 已清理 ${res.removed || 0} 条过期日志，剩余 ${res.remaining ?? 0} 条`
        : `清理失败：${res.error || '未知错误'}`,
      { isError: !res.ok, durationMs: 3000 }
    );
  } else if (e.target.closest('#btnTestNotify')) {
    const res = await sendMsg({ type: MSG.SEND_TEST_NOTIFICATION });
    showToast(
      'settingsToast',
      res.ok
        ? '✓ 已发送测试通知，请查看屏幕右下角'
        : `发送失败：${res.error || '请检查 Chrome 通知权限'}`,
      { isError: !res.ok, durationMs: 3000 }
    );
  }
});

function validateDashboardSettingsForm(form) {
  const inputs = form.querySelectorAll('input[type="number"]');
  let firstInvalid = null;
  for (const input of inputs) {
    if (input.closest('[hidden]')) {
      input.removeAttribute('aria-invalid');
      continue;
    }
    const raw = input.value.trim();
    const num = Number(raw);
    const min = input.min !== '' ? Number(input.min) : -Infinity;
    const max = input.max !== '' ? Number(input.max) : Infinity;
    const stepStr = input.step || '1';
    const outOfRange =
      input.validity.badInput || raw === '' || !Number.isFinite(num) || num < min || num > max;
    const stepInvalid = !outOfRange && input.validity.stepMismatch;
    if (outOfRange || stepInvalid) {
      input.setAttribute('aria-invalid', 'true');
      if (!firstInvalid) {
        const labelEl = form.querySelector(`label[for="${CSS.escape(input.id)}"]`);
        const fieldName = labelEl ? labelEl.textContent.trim() : input.id;
        const message = stepInvalid
          ? stepStr === '1'
            ? `「${fieldName}」必须为整数`
            : `「${fieldName}」需符合步长 ${stepStr}`
          : `「${fieldName}」需在 ${min} ~ ${max} 之间`;
        firstInvalid = { input, message };
      }
    } else {
      input.removeAttribute('aria-invalid');
    }
  }
  return firstInvalid;
}

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!$('sAutoPatrol')) return;

  const invalid = validateDashboardSettingsForm(e.target);
  if (invalid) {
    invalid.input.focus();
    showToast('settingsToast', invalid.message, { isError: true, durationMs: 3500 });
    return;
  }

  const payload = {
    autoPatrolEnabled: $('sAutoPatrol').checked,
    patrolIntervalMin: $('sPatrolInterval').value,
    betweenRoomDelaySec: $('sBetweenDelay').value,
    emoticonLiveMode: $('sEmoticonLiveMode').value,
    allowOfflineLightMedal: $('sAllowOfflineLight').checked,
    countMode: $('sCountMode').value,
    manualLikeCount: $('sManualLike').value,
    manualEmoticonCount: $('sManualEmo').value,
    enableLightMedal: $('sEnableLight').checked,
    enableIntimacyLike: $('sEnableLike').checked,
    enableIntimacyEmoticon: $('sEnableEmo').checked,
    likeBatchSize: $('sLikeBatch').value,
    likeIntervalSec: $('sLikeInterval').value,
    emoticonIntervalSec: $('sEmoInterval').value,
    randomJitterSec: $('sJitter').value,
    emoticonScope: $('sEmoScope').value,
    showFloatingWidget: $('sShowWidget').checked,
    autoStartMode: $('sAutoStartMode').value,
    logRetentionDays: $('sLogRetentionDays').value,
    logVerboseProcess: $('sLogVerboseProcess').checked,
    notifyEnabled: $('sNotifyEnabled').checked,
    notifyOnError: $('sNotifyError').checked,
    notifyOnBatchDone: $('sNotifyBatchDone').checked,
    notifyOnMedalLighted: $('sNotifyMedalLighted').checked,
    notifyOnLiveStart: $('sNotifyLiveStart').checked,
    notifyOnFreeIntimacyLimit: $('sNotifyFreeLimit').checked,
  };
  const res = await sendMsg({
    type: MSG.SAVE_GLOBAL_SETTINGS,
    settings: payload,
  });
  if (res.ok && res.globalSettings) {
    if (dashboard) dashboard.globalSettings = res.globalSettings;
    settingsFormDirty = false;
    globalLogsState.loaded = false;
    renderSidebar();
    renderSettingsView();
    loadStorageStats();
    showToast('settingsToast', '✓ 设置已保存并同步生效', { durationMs: 2500 });
  } else {
    showToast('settingsToast', `保存失败：${res.error || '未知错误'}`, { isError: true, durationMs: 3000 });
  }
});

// ===== Realtime Updates & Init =====

function renderAll() {
  renderSidebar();
  if (activeView === 'following') renderFollowingView();
  else if (activeView === 'tasks') renderTasksView();
  else if (activeView === 'logs') {
    renderGlobalLogs();
    loadGlobalLogs();
  } else if (activeView === 'settings') {
    renderSettingsView();
    loadStorageStats();
  }
}

function applyLiveDashboardUpdate(nextDashboard, { allowSameRev = false } = {}) {
  const prevLoggedIn = Boolean(dashboard?.loggedIn);
  const prevUid = Number(dashboard?.uid || 0);
  const prevSettingsJson = dashboard?.globalSettings ? JSON.stringify(dashboard.globalSettings) : '';
  if (!acceptDashboardPayload(nextDashboard, { allowSameRev })) return;

  const authChanged =
    Boolean(dashboard?.loggedIn) !== prevLoggedIn ||
    Number(dashboard?.uid || 0) !== prevUid;
  const nextSettingsJson = dashboard?.globalSettings ? JSON.stringify(dashboard.globalSettings) : '';
  const settingsChanged = nextSettingsJson !== prevSettingsJson;

  if (authChanged) {
    followingData = {
      loaded: false,
      loading: false,
      following: [],
      medalOnly: [],
      updatedAt: 0,
      error: '',
      medalWarning: '',
    };
  }

  patchFollowingFromDashboard();
  renderSidebar();
  if (activeView === 'tasks') renderTasksView();
  else if (activeView === 'logs') {
    if (
      !globalLogsState.loaded ||
      Number(dashboard?.globalLogRev ?? -1) !== globalLogsState.rev ||
      (Number(dashboard?.globalLogCount ?? 0) === 0 && globalLogsState.logs.length > 0)
    ) {
      loadGlobalLogs();
    } else {
      renderGlobalLogs();
    }
  } else if (activeView === 'following') {
    if (authChanged) {
      if (dashboard?.loggedIn) loadFollowingList();
      else renderFollowingView();
    } else if (followingData.loaded) {
      renderFollowingView();
    }
  } else if (activeView === 'settings') {
    if (!$('sAutoPatrol') || (settingsChanged && !settingsFormDirty)) {
      renderSettingsView();
      loadStorageStats();
    } else if (!storageStats || Number(dashboard?.globalLogCount ?? 0) !== Number(storageStats.logCount ?? -1)) {
      loadStorageStats();
    }
  }
}

function handleDashboardUpdateMessage(msg) {
  if (msg?.type === MSG.DASHBOARD_STATE_UPDATED && msg.dashboard) {
    portReconnectAttempts = 0;
    applyLiveDashboardUpdate(msg.dashboard);
  }
}

async function syncDashboardStateOnResume() {
  if (!chrome.runtime?.id || document.visibilityState !== 'visible') return;
  const res = await sendMsg({ type: MSG.GET_DASHBOARD_STATE });
  if (res.ok && res.dashboard) {
    portReconnectAttempts = 0;
    applyLiveDashboardUpdate(res.dashboard, { allowSameRev: true });
  }
}

function disconnectDashboardPort() {
  clearTimeout(portReconnectTimer);
  portReconnectTimer = null;
  if (dashboardPort) {
    const port = dashboardPort;
    dashboardPort = null;
    try {
      port.disconnect();
    } catch {}
  }
}

function connectDashboardPort() {
  if (dashboardPort || document.visibilityState !== 'visible' || !chrome.runtime?.id) return;
  try {
    const port = chrome.runtime.connect({ name: 'dashboard' });
    dashboardPort = port;
    port.onMessage.addListener(handleDashboardUpdateMessage);
    port.onDisconnect.addListener(() => {
      if (dashboardPort !== port) return;
      dashboardPort = null;
      if (document.visibilityState !== 'visible' || !chrome.runtime?.id) return;
      const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(portReconnectAttempts, 5));
      portReconnectAttempts += 1;
      clearTimeout(portReconnectTimer);
      portReconnectTimer = setTimeout(() => {
        if (document.visibilityState !== 'visible' || !chrome.runtime?.id) return;
        connectDashboardPort();
        syncDashboardStateOnResume();
      }, delayMs);
    });
  } catch {}
}

connectDashboardPort();

(async () => {
  const res = await sendMsg({ type: MSG.GET_DASHBOARD_STATE });
  if (res.ok && res.dashboard) {
    acceptDashboardPayload(res.dashboard);
    renderAll();
  }
  loadFollowingList();
  updateForegroundPolling();
})();
