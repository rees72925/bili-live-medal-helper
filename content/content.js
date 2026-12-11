(() => {
  // Only run on top-level live room pages (avoid iframes like live-app-fanspanel)
  if (window !== window.top) return;

  const match = location.pathname.match(/^\/(?:blanc\/)?(\d+)/);
  if (!match) return;
  let rawRoomId = Number(match[1]);
  if (!rawRoomId) return;

  const MSG = {
    GET_ROOM_STATE: 'GET_ROOM_STATE',
    REFRESH_ROOM: 'REFRESH_ROOM',
    START_TASK: 'START_TASK',
    PAUSE_TASK: 'PAUSE_TASK',
    STOP_TASK: 'STOP_TASK',
    SAVE_GLOBAL_SETTINGS: 'SAVE_GLOBAL_SETTINGS',
    SAVE_ROOM_CONFIG: 'SAVE_ROOM_CONFIG',
    SAVE_UI_PREFS: 'SAVE_UI_PREFS',
    ROOM_STATE_UPDATED: 'ROOM_STATE_UPDATED',
  };

  const UI_PREFS_KEY = 'bili_auto_like_ui_prefs';
  const GLOBAL_SETTINGS_KEY = 'bili_auto_like_global_settings';
  const ROOM_CONFIGS_KEY = 'bili_auto_like_room_configs';

  let currentRoomId = rawRoomId;
  let roomLoadReqSeq = 0;
  let roomState = null;
  let globalSettings = null;
  let isExpanded = false;
  let activeTab = 'tasks'; // 'tasks' | 'emoticons' | 'settings'
  let saveToastTimer = null;
  let dragLiveClearTimer = null;
  let emoConfigSaving = false;

  // Prevent duplicate mounts
  if (document.getElementById('bili-auto-like-host')) return;

  const host = document.createElement('div');
  host.id = 'bili-auto-like-host';
  document.documentElement.appendChild(host);

  const shadow = host.attachShadow({ mode: 'open' });

  const root = document.createElement('div');
  root.className = 'dock-root';
  // 先隐藏直至样式表与初始可见性偏好均加载完毕，防止 FOUC 以及关闭悬浮窗时的首帧闪烁
  root.hidden = true;

  const linkEl = document.createElement('link');
  linkEl.rel = 'stylesheet';
  linkEl.href = chrome.runtime.getURL('content/styles.css');
  let stylesReady = false;
  let prefsReady = false;
  let revealed = false;
  const tryRevealDock = () => {
    if (revealed || !stylesReady || !prefsReady) return;
    revealed = true;
    root.hidden = false;
  };
  const markStylesReady = () => {
    stylesReady = true;
    tryRevealDock();
  };
  linkEl.addEventListener('load', markStylesReady, { once: true });
  linkEl.addEventListener('error', markStylesReady, { once: true });
  setTimeout(markStylesReady, 1500);
  shadow.appendChild(linkEl);

  root.innerHTML = `
    <div class="visually-hidden" id="dragLiveRegion" aria-live="polite"></div>

    <div class="pill" id="pill">
      <button type="button" class="drag-handle" id="dragHandle" aria-label="上下拖动调整悬浮栏位置，可使用上下方向键微调" title="上下拖动或用方向键调整贴边高度">⋮⋮</button>
      <button type="button" class="pill-open-btn" id="pillOpenBtn" aria-expanded="false" aria-label="展开粉丝团亲密度助手面板">
        <span class="status-dot" id="pillDot" aria-hidden="true"></span>
        <span class="pill-info">
          <span class="pill-top" id="pillTop">粉丝团助手</span>
          <span class="pill-sub" id="pillSub">正在读取任务状态...</span>
        </span>
      </button>
      <button type="button" class="pill-quick-btn" id="pillQuickBtn" aria-label="开始任务" title="开始/暂停">▶</button>
    </div>

    <div class="panel" id="panel" hidden role="region" aria-label="粉丝团亲密度助手控制面板">
      <div class="panel-header">
        <div class="header-left">
          <span class="header-title" id="headerTitle">粉丝团亲密度助手</span>
          <span class="medal-tag" id="medalTag">加载中</span>
        </div>
        <div class="header-actions">
          <button type="button" class="icon-btn" id="btnRefresh" aria-label="刷新任务与表情包" title="刷新任务与表情包">↻</button>
          <button type="button" class="icon-btn" id="btnCollapse" aria-label="折叠贴边" title="折叠贴边">—</button>
        </div>
      </div>

      <div class="status-banner">
        <div class="status-banner-left">
          <span class="status-dot" id="bannerDot" aria-hidden="true"></span>
          <span class="status-banner-text" id="bannerText">初始化中...</span>
        </div>
        <div class="btn-group">
          <button type="button" class="btn btn-primary" id="btnStartPause">开始</button>
          <button type="button" class="btn btn-danger" id="btnStop" hidden>停止</button>
        </div>
      </div>

      <div class="tabs" role="tablist" aria-label="助手功能选项卡">
        <button type="button" class="tab-btn" id="tab-tasks" role="tab" data-tab="tasks" aria-selected="true" tabindex="0">任务状态</button>
        <button type="button" class="tab-btn" id="tab-emoticons" role="tab" data-tab="emoticons" aria-selected="false" tabindex="-1">表情包</button>
        <button type="button" class="tab-btn" id="tab-settings" role="tab" data-tab="settings" aria-selected="false" tabindex="-1">频率与设置</button>
      </div>

      <div class="tab-body">
        <div class="tab-pane" id="pane-tasks" role="tabpanel" aria-labelledby="tab-tasks"></div>
        <div class="tab-pane" id="pane-emoticons" role="tabpanel" aria-labelledby="tab-emoticons" hidden></div>
        <div class="tab-pane" id="pane-settings" role="tabpanel" aria-labelledby="tab-settings" hidden></div>
      </div>
    </div>
  `;
  shadow.appendChild(root);

  const $ = (id) => shadow.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeImageUrl(rawUrl) {
    if (!rawUrl) return '';
    try {
      const normalized = String(rawUrl).trim().replace(/^\/\//, 'https://').replace(/^http:\/\//i, 'https://');
      const u = new URL(normalized);
      return u.protocol === 'https:' ? u.href : '';
    } catch {
      return '';
    }
  }

  async function sendMsg(payload) {
    try {
      const res = await chrome.runtime.sendMessage(payload);
      return res || { ok: false };
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg.includes('Extension context invalidated')) {
        $('pillSub').textContent = '插件已更新，请刷新页面';
        $('bannerText').textContent = '插件已更新，请刷新页面后重试';
      }
      return { ok: false, error: msg };
    }
  }

  let savedTopPx = Math.max(80, window.innerHeight - 190);

  function clampTopPx(candidate) {
    const winH = window.innerHeight;
    if (isExpanded) {
      const panelHeight = Math.min(520, winH - 48);
      const maxTop = Math.max(16, winH - panelHeight - 24);
      return Math.round(Math.max(16, Math.min(maxTop, candidate)));
    }
    const maxTop = Math.max(20, winH - 72);
    return Math.round(Math.max(20, Math.min(maxTop, candidate)));
  }

  function applyDockPosition() {
    const clamped = clampTopPx(savedTopPx);
    root.style.top = `${clamped}px`;
  }

  function applyWidgetTheme(themeMode) {
    if (themeMode === 'light' || themeMode === 'dark') {
      host.dataset.theme = themeMode;
    } else {
      delete host.dataset.theme;
    }
  }

  async function persistDockPosition() {
    try {
      const res = await sendMsg({
        type: MSG.SAVE_UI_PREFS,
        prefs: { topPx: savedTopPx },
      });
      if (res.ok) return;
    } catch {}
    try {
      const data = await chrome.storage.local.get(UI_PREFS_KEY);
      const prev = data[UI_PREFS_KEY] || {};
      await chrome.storage.local.set({ [UI_PREFS_KEY]: { ...prev, topPx: savedTopPx } });
    } catch {}
  }

  function announceDockPosition(actionLabel) {
    const region = $('dragLiveRegion');
    if (!region) return;
    const pct = Math.round((clampTopPx(savedTopPx) / Math.max(1, window.innerHeight)) * 100);
    region.textContent = '';
    requestAnimationFrame(() => {
      region.textContent = `${actionLabel}（距顶部约 ${pct}%）`;
    });
    clearTimeout(dragLiveClearTimer);
    dragLiveClearTimer = setTimeout(() => {
      region.textContent = '';
    }, 1500);
  }

  function getCurrentDockTop() {
    const rectTop = root.getBoundingClientRect().top;
    return Number.isFinite(rectTop) && rectTop > 0 ? Math.round(rectTop) : savedTopPx;
  }

  // Restore saved vertical dock position, theme mode, and widget visibility before revealing
  (async () => {
    try {
      const data = await chrome.storage.local.get([UI_PREFS_KEY, GLOBAL_SETTINGS_KEY]);
      const prefs = data[UI_PREFS_KEY];
      const storedSettings = data[GLOBAL_SETTINGS_KEY];
      if (storedSettings && storedSettings.showFloatingWidget === false) {
        host.style.display = 'none';
      }
      if (prefs && typeof prefs.topPx === 'number') {
        savedTopPx = Math.round(prefs.topPx);
      } else if (prefs && typeof prefs.bottomPx === 'number') {
        savedTopPx = Math.round(window.innerHeight - prefs.bottomPx - 52);
      }
      if (prefs?.themeMode) {
        applyWidgetTheme(prefs.themeMode);
      }
      applyDockPosition();
    } catch {}
    prefsReady = true;
    tryRevealDock();
  })();

  window.addEventListener('resize', () => {
    applyDockPosition();
  });

  // Pointer Events vertical edge dragging + keyboard ArrowUp/ArrowDown support
  const dragHandle = $('dragHandle');
  let dragStartY = 0;
  let dragStartTop = savedTopPx;
  let dragMoved = false;

  dragHandle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    dragStartY = e.clientY;
    dragStartTop = getCurrentDockTop();
    dragMoved = false;
    dragHandle.setPointerCapture(e.pointerId);
  });

  dragHandle.addEventListener('pointermove', (e) => {
    if (!dragHandle.hasPointerCapture(e.pointerId)) return;
    const dy = e.clientY - dragStartY;
    if (!dragMoved && Math.abs(dy) >= 4) {
      dragMoved = true;
      dragHandle.classList.add('dragging');
    }
    if (!dragMoved) return;
    savedTopPx = clampTopPx(dragStartTop + dy);
    root.style.top = `${savedTopPx}px`;
  });

  dragHandle.addEventListener('lostpointercapture', () => {
    if (!dragMoved) {
      dragHandle.classList.remove('dragging');
      return;
    }
    dragMoved = false;
    dragHandle.classList.remove('dragging');
    savedTopPx = clampTopPx(getCurrentDockTop());
    persistDockPosition();
  });

  dragHandle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const step = e.key === 'ArrowUp' ? -16 : 16;
    savedTopPx = clampTopPx(savedTopPx + step);
    root.style.top = `${savedTopPx}px`;
    persistDockPosition();
    announceDockPosition(e.key === 'ArrowUp' ? '悬浮栏已上移' : '悬浮栏已下移');
  });

  function setExpanded(expanded) {
    isExpanded = expanded;
    $('pill').hidden = expanded;
    $('panel').hidden = !expanded;
    $('pillOpenBtn').setAttribute('aria-expanded', String(expanded));
    applyDockPosition();
    if (expanded) {
      renderAll();
    }
  }

  $('pillOpenBtn').addEventListener('click', () => {
    setExpanded(true);
    $('btnCollapse')?.focus();
  });
  $('btnCollapse').addEventListener('click', () => {
    setExpanded(false);
    $('pillOpenBtn').focus();
  });

  $('pillQuickBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    handleStartOrPause();
  });

  $('btnStartPause').addEventListener('click', () => handleStartOrPause());

  $('btnStop').addEventListener('click', async () => {
    const res = await sendMsg({ type: MSG.STOP_TASK, roomId: currentRoomId });
    if (res.ok && res.state) {
      roomState = res.state;
      currentRoomId = res.state.roomId || currentRoomId;
      renderAll();
    }
  });

  $('btnRefresh').addEventListener('click', async () => {
    $('bannerText').textContent = '正在刷新状态...';
    const res = await sendMsg({ type: MSG.REFRESH_ROOM, roomId: currentRoomId });
    if (res.ok && res.state) {
      roomState = res.state;
      currentRoomId = res.state.roomId || currentRoomId;
      if (res.globalSettings) globalSettings = res.globalSettings;
      renderAll();
    }
  });

  // Accessible Tabs with roving tabindex & ArrowLeft/ArrowRight navigation
  const tabButtons = Array.from(shadow.querySelectorAll('.tab-btn'));

  function selectTab(nextTab, { focusTab = false } = {}) {
    activeTab = nextTab;
    for (const b of tabButtons) {
      const selected = b.dataset.tab === activeTab;
      b.setAttribute('aria-selected', String(selected));
      b.tabIndex = selected ? 0 : -1;
      if (selected && focusTab) b.focus();
    }
    shadow.querySelectorAll('.tab-pane').forEach((p) => {
      p.hidden = p.id !== `pane-${activeTab}`;
    });
    renderActiveTab();
  }

  tabButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => selectTab(btn.dataset.tab));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        let targetIdx = idx;
        if (e.key === 'ArrowRight') targetIdx = (idx + 1) % tabButtons.length;
        else if (e.key === 'ArrowLeft') targetIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
        else if (e.key === 'Home') targetIdx = 0;
        else if (e.key === 'End') targetIdx = tabButtons.length - 1;
        selectTab(tabButtons[targetIdx].dataset.tab, { focusTab: true });
      }
    });
  });

  async function handleStartOrPause() {
    if (!roomState) return;
    if (roomState.status === 'running') {
      const res = await sendMsg({ type: MSG.PAUSE_TASK, roomId: currentRoomId });
      if (res.ok && res.state) {
        roomState = res.state;
        currentRoomId = res.state.roomId || currentRoomId;
        renderAll();
      }
    } else {
      const res = await sendMsg({ type: MSG.START_TASK, roomId: currentRoomId });
      if (res.ok && res.state) {
        roomState = res.state;
        currentRoomId = res.state.roomId || currentRoomId;
        renderAll();
      }
    }
  }

  function getPillSummary(state) {
    if (!state) return { top: '粉丝团助手', sub: '加载中...' };
    const m = state.medal;
    const top = m?.hasMedal
      ? `${m.medalName} LV.${m.level}${m.isLighted ? '' : ' (熄灭)'}`
      : state.meta?.anchorName || `房间 ${state.roomId}`;

    if (!state.loggedIn) return { top, sub: '请先登录 B 站' };
    if (state.status === 'running') return { top, sub: state.statusText || '执行中...' };
    if (state.status === 'queued') return { top, sub: state.statusText || '排队等待执行...' };
    if (m?.hasMedal && m.isLighted && m.reachFreeIntimacyLimit) {
      return { top, sub: '暂存已满 100（需投灯牌结算）' };
    }
    if (state.status === 'done') return { top, sub: state.statusText || '今日任务已完成' };
    if (state.status === 'error') return { top, sub: state.statusText || '执行异常' };
    if (!m?.hasMedal) return { top, sub: '无本房粉丝牌' };
    if (!m.isLighted) {
      return {
        top,
        sub: `需点赞${m.lightLikeTask?.targetClicks || 30}次点亮`,
      };
    }

    const likeStr = m.intimacyLikeTask
      ? `赞 ${m.intimacyLikeTask.current}/${m.intimacyLikeTask.max}`
      : '';
    const dmStr = m.intimacyDanmuTask
      ? `表情 ${m.intimacyDanmuTask.current}/${m.intimacyDanmuTask.max}`
      : '';
    return {
      top,
      sub: [likeStr, dmStr].filter(Boolean).join(' · ') || state.statusText,
    };
  }

  function renderHeaderAndPill() {
    if (!roomState) return;

    const status = roomState.status || 'idle';
    $('pillDot').className = `status-dot ${status}`;
    $('bannerDot').className = `status-dot ${status}`;

    const summary = getPillSummary(roomState);
    $('pillTop').textContent = summary.top;
    $('pillSub').textContent = summary.sub;

    const isRunning = status === 'running';
    const quickBtn = $('pillQuickBtn');
    quickBtn.textContent = isRunning ? '⏸' : '▶';
    quickBtn.classList.toggle('pause', isRunning);
    quickBtn.setAttribute('aria-label', isRunning ? '暂停任务' : '开始任务');

    $('headerTitle').textContent = roomState.meta?.anchorName
      ? `${roomState.meta.anchorName} · 亲密度`
      : '粉丝团亲密度助手';

    const m = roomState.medal;
    const tag = $('medalTag');
    if (m?.hasMedal) {
      tag.textContent = `${m.medalName} LV.${m.level} · ${m.isLighted ? '已点亮' : '已熄灭'}`;
      tag.classList.toggle('expired', !m.isLighted);
    } else {
      tag.textContent = '无粉丝牌';
      tag.classList.add('expired');
    }

    $('bannerText').textContent = roomState.statusText || '就绪';
    $('bannerText').title = roomState.statusText || '';

    const btnStartPause = $('btnStartPause');
    const btnStop = $('btnStop');
    if (isRunning) {
      btnStartPause.textContent = '暂停';
      btnStartPause.className = 'btn btn-warn';
      btnStop.textContent = '停止';
      btnStop.hidden = false;
    } else if (status === 'paused') {
      btnStartPause.textContent = '继续';
      btnStartPause.className = 'btn btn-primary';
      btnStop.textContent = '停止';
      btnStop.hidden = false;
    } else if (status === 'queued') {
      btnStartPause.textContent = '立即执行';
      btnStartPause.className = 'btn btn-primary';
      btnStop.textContent = '取消排队';
      btnStop.hidden = false;
    } else {
      btnStartPause.textContent = '开始任务';
      btnStartPause.className = 'btn btn-primary';
      btnStop.textContent = '停止';
      btnStop.hidden = true;
    }
  }

  function renderTasksPane() {
    const pane = $('pane-tasks');
    if (!roomState) {
      pane.innerHTML = '<div class="notice-box">正在加载房间数据...</div>';
      return;
    }

    const m = roomState.medal;
    const stats = roomState.sessionStats || {};
    const scope = globalSettings?.emoticonScope || 'both';
    const scopedUnlocked = (roomState.emoticons?.unlocked || []).filter((e) =>
      matchesEmoticonScope(e.category, scope)
    );
    const scopedUnlockedSet = new Set(scopedUnlocked.map((e) => e.unique));
    const unlockedCount = scopedUnlocked.length;
    const lockedCount = (roomState.emoticons?.locked || []).filter((e) =>
      matchesEmoticonScope(e.category, scope)
    ).length;
    const blocks = [];

    if (!roomState.loggedIn) {
      blocks.push('<div class="notice-box error">未检测到 B 站登录态，请先在当前浏览器登录 Bilibili。</div>');
    } else if (roomState.errorText) {
      blocks.push(`<div class="notice-box error">${escapeHtml(roomState.errorText)}</div>`);
    }

    if (m?.hasMedal && !m.isLighted) {
      const target = Math.max(1, m.lightLikeTask?.targetClicks || 30);
      const sent = Math.min(target, stats.lightLikesSent || 0);
      blocks.push(`
        <div class="card">
          <div class="card-row">
            <span class="card-title">🔥 勋章点亮恢复任务</span>
            <span class="card-badge warn">已熄灭 · 点赞恢复</span>
          </div>
          <progress class="progress-bar" max="${target}" value="${sent}" aria-label="勋章点亮恢复进度 ${sent}/${target}"></progress>
          <div class="card-meta">
            <span>本次已点赞: ${sent} / ${target}</span>
            <span>点亮后将自动继续亲密度任务</span>
          </div>
        </div>
      `);
      if (lockedCount > 0 && unlockedCount === 0) {
        blocks.push(
          `<div class="notice-box">当前勋章熄灭导致 ${lockedCount} 个粉丝团表情包暂未解锁；点亮后插件会自动重新拉取并解锁。</div>`
        );
      }
    } else if (m?.hasMedal && m.isLighted) {
      if (m.lightSource === 1 || m.reachFreeIntimacyLimit) {
        const stored = Math.min(100, Number(m.freeIntimacy || 0));
        const isFull = Boolean(m.reachFreeIntimacyLimit);
        blocks.push(`
          <div class="card">
            <div class="card-row">
              <span class="card-title">免费点亮暂存亲密度</span>
              <span class="card-badge ${isFull ? 'warn' : 'pink'}">${
                isFull ? '暂存已满 100（需投灯牌结算）' : `暂存 ${stored}/100`
              }</span>
            </div>
            <progress class="progress-bar ${isFull ? 'done' : ''}" max="100" value="${stored}" aria-label="免费点亮暂存亲密度 ${stored}/100"></progress>
            <div class="card-meta">
              <span>${
                isFull
                  ? '已自动跳过亲密度任务；后续若熄灭仍会自动保牌点亮'
                  : '免费点亮所得亲密度暂存于此，投喂粉丝灯牌后结算升级'
              }</span>
            </div>
          </div>
        `);
      }

      const likeTask = m.intimacyLikeTask;
      const dmTask = m.intimacyDanmuTask;

      if (likeTask) {
        const maxVal = Math.max(1, likeTask.max || 1);
        const curVal = likeTask.isDone ? maxVal : Math.min(maxVal, likeTask.current || 0);
        blocks.push(`
          <div class="card">
            <div class="card-row">
              <span class="card-title">👍 ${escapeHtml(likeTask.title || '亲密度点赞')}</span>
              <span class="card-badge ${likeTask.isDone ? 'done' : 'pink'}">${
                likeTask.isDone ? '已完成' : escapeHtml(likeTask.subTitle || `${likeTask.current}/${likeTask.max}`)
              }</span>
            </div>
            <progress class="progress-bar ${likeTask.isDone ? 'done' : ''}" max="${maxVal}" value="${curVal}" aria-label="亲密度点赞进度 ${curVal}/${maxVal}"></progress>
            <div class="card-meta">
              <span>${escapeHtml(likeTask.addText || '亲密度+1')}</span>
              <span>本次已发送点赞: ${stats.intimacyLikesSent || 0}</span>
            </div>
          </div>
        `);
      }

      if (dmTask) {
        const maxVal = Math.max(1, dmTask.max || 1);
        const curVal = dmTask.isDone ? maxVal : Math.min(maxVal, dmTask.current || 0);
        const scopedSelectedCount = (roomState.roomConfig?.selectedEmoticons || []).filter((u) =>
          scopedUnlockedSet.has(u)
        ).length;
        const modeText =
          roomState.roomConfig?.emoticonMode === 'manual'
            ? `手动指定 (${scopedSelectedCount} 个)`
            : `随机发送 (可用 ${unlockedCount} 个)`;
        blocks.push(`
          <div class="card">
            <div class="card-row">
              <span class="card-title">💬 ${escapeHtml(dmTask.title || '发弹幕')} (表情包替代)</span>
              <span class="card-badge ${dmTask.isDone ? 'done' : 'pink'}">${
                dmTask.isDone ? '已完成' : escapeHtml(dmTask.subTitle || `${dmTask.current}/${dmTask.max}`)
              }</span>
            </div>
            <progress class="progress-bar ${dmTask.isDone ? 'done' : ''}" max="${maxVal}" value="${curVal}" aria-label="表情弹幕进度 ${curVal}/${maxVal}"></progress>
            <div class="card-meta">
              <span>模式: ${escapeHtml(modeText)}</span>
              <span>本次已发: ${stats.emoticonsSent || 0}</span>
            </div>
          </div>
        `);
      }

      if (stats.emoticonSkippedReason) {
        blocks.push(`<div class="notice-box">${escapeHtml(stats.emoticonSkippedReason)}</div>`);
      } else if (unlockedCount === 0) {
        blocks.push(
          '<div class="notice-box">本直播间暂无已解锁的粉丝团表情包或房间限定表情包，启动时将自动跳过发弹幕任务。</div>'
        );
      }
    } else if (roomState.loggedIn) {
      blocks.push(
        '<div class="notice-box">你尚未拥有该直播间的粉丝勋章。如需手动刷点赞或发表情包，可在「频率与设置」中切换为「手动指定次数」模式。</div>'
      );
    }

    const logs = roomState.logs || [];
    const logsHtml = logs.length
      ? logs
          .map((l) => {
            const stamp = l.monthDay && l.time ? `${l.monthDay} ${l.time}` : l.time;
            return `<div class="log-line ${escapeHtml(l.level)}"><span class="log-time">[${escapeHtml(stamp)}]</span>${escapeHtml(l.text)}</div>`;
          })
          .join('')
      : '<div class="log-line">暂无执行日志，点击上方「开始任务」启动</div>';

    blocks.push(`
      <div class="form-label log-section-title">运行日志</div>
      <div class="log-box" role="log" aria-live="off">${logsHtml}</div>
    `);

    const tabBody = shadow.querySelector('.tab-body');
    const prevTabScroll = tabBody ? tabBody.scrollTop : 0;
    const prevLogBox = pane.querySelector('.log-box');
    const prevLogScroll = prevLogBox ? prevLogBox.scrollTop : 0;
    const prevLogHeight = prevLogBox ? prevLogBox.scrollHeight : 0;

    pane.innerHTML = blocks.join('');

    if (tabBody) tabBody.scrollTop = prevTabScroll;
    const nextLogBox = pane.querySelector('.log-box');
    if (nextLogBox && prevLogScroll > 0) {
      const delta = nextLogBox.scrollHeight - prevLogHeight;
      nextLogBox.scrollTop = Math.max(0, prevLogScroll + delta);
    }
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

  function renderEmoticonsPane() {
    const pane = $('pane-emoticons');
    if (!roomState || !globalSettings) return;

    const roomCfg = roomState.roomConfig || { emoticonMode: 'random', selectedEmoticons: [] };
    const mode = roomCfg.emoticonMode || 'random';
    const scope = globalSettings.emoticonScope || 'both';
    const selectedSet = new Set(roomCfg.selectedEmoticons || []);
    const allPkgs = roomState.emoticons?.packages || [];
    const pkgs = allPkgs.filter((p) => matchesEmoticonScope(p.category, scope));
    const unlocked = (roomState.emoticons?.unlocked || []).filter((e) => matchesEmoticonScope(e.category, scope));
    const scopedUnlockedSet = new Set(unlocked.map((e) => e.unique));
    const activeSelectedCount = Array.from(selectedSet).filter((u) => scopedUnlockedSet.has(u)).length;

    let html = `
      <div class="segment" role="group" aria-label="表情发送模式">
        <button type="button" class="segment-btn ${mode === 'random' ? 'active' : ''}" data-emo-mode="random" aria-pressed="${mode === 'random' ? 'true' : 'false'}">🎲 随机发送</button>
        <button type="button" class="segment-btn ${mode === 'manual' ? 'active' : ''}" data-emo-mode="manual" aria-pressed="${mode === 'manual' ? 'true' : 'false'}">👆 手动指定 (${activeSelectedCount})</button>
      </div>
      <div class="form-group">
        <label class="form-label" for="emoScopeSelect">允许使用的表情包来源</label>
        <select class="select" id="emoScopeSelect">
          <option value="both" ${scope === 'both' ? 'selected' : ''}>粉丝团表情包 + 直播间限定表情包（推荐）</option>
          <option value="fans_only" ${scope === 'fans_only' ? 'selected' : ''}>仅粉丝团表情包（UP主大表情）</option>
          <option value="room_only" ${scope === 'room_only' ? 'selected' : ''}>仅直播间限定表情包（房间专属）</option>
        </select>
        <div class="hint">若当前房间没有符合条件的已解锁表情包，将严格跳过发送。</div>
      </div>
    `;

    if (mode === 'manual' && unlocked.length > 0) {
      html += `
        <div class="emo-toolbar">
          <span class="hint hint--flush">点击下方已解锁表情勾选/取消（按房间记住）</span>
          <div class="emo-toolbar-actions">
            <button type="button" class="btn btn-xs" id="btnSelectAllEmo">全选可用</button>
            <button type="button" class="btn btn-xs" id="btnClearEmo">清空</button>
          </div>
        </div>
      `;
    } else if (mode === 'random' && unlocked.length > 0) {
      html += '<div class="hint hint--mb">当前为随机模式；直接点击任意已解锁表情将切换为手动指定模式。</div>';
    }

    if (pkgs.length === 0) {
      html += allPkgs.length > 0
        ? `<div class="notice-box">当前来源范围（${escapeHtml(getEmoticonScopeLabel(scope))}）下没有可用表情包，可切换来源或在执行时跳过发送。</div>`
        : '<div class="notice-box">当前直播间没有粉丝团表情包或房间限定表情包，因此不会发送任何表情弹幕。</div>';
    } else {
      for (const pkg of pkgs) {
        const badgeText = pkg.category === 'fans' ? '粉丝团' : '房间限定';
        const unlockedInPkg = pkg.emoticons.filter((e) => e.perm === 1).length;
        html += `
          <div class="pkg-section">
            <div class="pkg-title">
              <span>${escapeHtml(pkg.pkgName)} <span class="card-badge pink">${badgeText}</span></span>
              <span class="hint hint--flush">可用 ${unlockedInPkg}/${pkg.emoticons.length}</span>
            </div>
            <div class="emo-grid">
              ${pkg.emoticons
                .map((emo) => {
                  const locked = emo.perm !== 1;
                  const isSelected = selectedSet.has(emo.unique);
                  const imgSrc = safeImageUrl(emo.url);
                  const label = emo.emoji || emo.unique;
                  const lockHint = escapeHtml(emo.unlockShowText || '未解锁');
                  const pressedAttr = !locked && mode === 'manual'
                    ? ` aria-pressed="${isSelected ? 'true' : 'false'}"`
                    : '';
                  return `
                    <button type="button"
                         class="emo-item ${locked ? 'locked' : ''} ${isSelected && mode === 'manual' ? 'selected' : ''}"
                         data-emo-unique="${escapeHtml(emo.unique)}"
                         data-locked="${locked ? '1' : '0'}"${pressedAttr}
                         aria-disabled="${locked ? 'true' : 'false'}"
                         title="${escapeHtml(label)}${locked ? ` (${lockHint})` : ''}">
                      ${locked ? `<span class="emo-lock" aria-hidden="true">锁</span>` : ''}
                      ${!locked && mode === 'manual' && isSelected ? `<span class="emo-check" aria-hidden="true">✓</span>` : ''}
                      ${imgSrc ? `<img src="${escapeHtml(imgSrc)}" width="38" height="38" referrerpolicy="no-referrer" loading="lazy" alt="">` : ''}
                      <span class="emo-name">${escapeHtml(label)}</span>
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>
        `;
      }
    }

    pane.innerHTML = html;
  }

  // 事件委托：表情包面板交互
  $('pane-emoticons').addEventListener('click', async (e) => {
    if (!roomState || emoConfigSaving) return;
    const scope = globalSettings?.emoticonScope || 'both';
    const unlocked = (roomState.emoticons?.unlocked || []).filter((x) => matchesEmoticonScope(x.category, scope));

    const modeBtn = e.target.closest('[data-emo-mode]');
    if (modeBtn) {
      emoConfigSaving = true;
      try {
        const res = await sendMsg({
          type: MSG.SAVE_ROOM_CONFIG,
          roomId: currentRoomId,
          config: { emoticonMode: modeBtn.dataset.emoMode },
        });
        if (res.ok && res.roomConfig) {
          roomState.roomConfig = res.roomConfig;
          renderEmoticonsPane();
          renderTasksPane();
        }
      } finally {
        emoConfigSaving = false;
      }
      return;
    }

    if (e.target.closest('#btnSelectAllEmo')) {
      emoConfigSaving = true;
      try {
        const res = await sendMsg({
          type: MSG.SAVE_ROOM_CONFIG,
          roomId: currentRoomId,
          config: { emoticonMode: 'manual', selectedEmoticons: unlocked.map((x) => x.unique) },
        });
        if (res.ok && res.roomConfig) {
          roomState.roomConfig = res.roomConfig;
          renderEmoticonsPane();
        }
      } finally {
        emoConfigSaving = false;
      }
      return;
    }

    if (e.target.closest('#btnClearEmo')) {
      emoConfigSaving = true;
      try {
        const res = await sendMsg({
          type: MSG.SAVE_ROOM_CONFIG,
          roomId: currentRoomId,
          config: { emoticonMode: 'manual', selectedEmoticons: [] },
        });
        if (res.ok && res.roomConfig) {
          roomState.roomConfig = res.roomConfig;
          renderEmoticonsPane();
        }
      } finally {
        emoConfigSaving = false;
      }
      return;
    }

    const item = e.target.closest('.emo-item');
    if (item) {
      if (item.dataset.locked === '1') return;
      emoConfigSaving = true;
      try {
        const unique = item.dataset.emoUnique;
        const allowedSet = new Set(unlocked.map((x) => x.unique));
        const isManual = roomState.roomConfig?.emoticonMode === 'manual';
        const nextSet = isManual
          ? new Set((roomState.roomConfig?.selectedEmoticons || []).filter((u) => allowedSet.has(u)))
          : new Set();
        if (isManual && nextSet.has(unique)) nextSet.delete(unique);
        else if (allowedSet.has(unique)) nextSet.add(unique);
        const res = await sendMsg({
          type: MSG.SAVE_ROOM_CONFIG,
          roomId: currentRoomId,
          config: {
            emoticonMode: 'manual',
            selectedEmoticons: Array.from(nextSet),
          },
        });
        if (res.ok && res.roomConfig) {
          roomState.roomConfig = res.roomConfig;
          renderEmoticonsPane();
        }
      } finally {
        emoConfigSaving = false;
      }
    }
  });

  $('pane-emoticons').addEventListener('change', async (e) => {
    if (e.target.id !== 'emoScopeSelect') return;
    const res = await sendMsg({
      type: MSG.SAVE_GLOBAL_SETTINGS,
      settings: { emoticonScope: e.target.value },
    });
    if (res.ok && res.globalSettings) {
      globalSettings = res.globalSettings;
      renderEmoticonsPane();
    }
  });

  function renderSettingsPane() {
    const pane = $('pane-settings');
    if (!globalSettings) return;

    const s = globalSettings;
    const wl = (s.whitelistRooms || []).map(Number);
    const inWhitelist =
      wl.includes(Number(currentRoomId)) ||
      (rawRoomId > 0 && wl.includes(Number(rawRoomId)));

    pane.innerHTML = `
      <form id="widgetSettingsForm" novalidate>
        <div class="form-group">
          <label class="form-label" for="cfgCountMode">次数控制模式</label>
          <select class="select" id="cfgCountMode">
            <option value="auto" ${s.countMode === 'auto' ? 'selected' : ''}>自动读取粉丝团任务（按勋章等级动态完成）</option>
            <option value="manual" ${s.countMode === 'manual' ? 'selected' : ''}>手动指定次数（自定义点赞与表情包次数）</option>
          </select>
        </div>

        <div class="form-group" id="manualCountBox" ${s.countMode === 'manual' ? '' : 'hidden'}>
          <div class="form-row">
            <div>
              <label class="form-label" for="cfgManualLikeCount">手动点赞总次数</label>
              <input class="input" type="number" id="cfgManualLikeCount" min="0" max="1000" value="${s.manualLikeCount}">
            </div>
            <div>
              <label class="form-label" for="cfgManualEmoCount">手动发表情次数</label>
              <input class="input" type="number" id="cfgManualEmoCount" min="0" max="200" value="${s.manualEmoticonCount}">
            </div>
          </div>
        </div>

        <div class="form-group">
          <div class="form-row">
            <div>
              <label class="form-label" for="cfgLikeBatchSize">单次上报赞数</label>
              <select class="select" id="cfgLikeBatchSize">
                ${[10, 15, 30]
                  .map(
                    (n) =>
                      `<option value="${n}" ${(Number(s.likeBatchSize) || 10) === n ? 'selected' : ''}>${n} 赞/次</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label class="form-label" for="cfgLikeInterval">点赞批次间隔 (秒)</label>
              <input class="input" type="number" id="cfgLikeInterval" min="1" max="120" step="0.5" value="${s.likeIntervalSec}">
            </div>
          </div>
        </div>

        <div class="form-group">
          <div class="form-row">
            <div>
              <label class="form-label" for="cfgEmoInterval">发表情间隔 (秒)</label>
              <input class="input" type="number" id="cfgEmoInterval" min="2" max="180" step="0.5" value="${s.emoticonIntervalSec}">
            </div>
            <div>
              <label class="form-label" for="cfgJitter">防风控随机抖动 (秒)</label>
              <input class="input" type="number" id="cfgJitter" min="0" max="15" step="0.5" value="${s.randomJitterSec}">
            </div>
          </div>
        </div>

        <div class="form-group">
          <div class="form-label">自动执行任务项</div>
          <label class="checkbox-row" for="cfgEnableLight">
            <input type="checkbox" id="cfgEnableLight" ${s.enableLightMedal ? 'checked' : ''}>
            <span>勋章熄灭时自动点赞 30 次点亮</span>
          </label>
          <label class="checkbox-row" for="cfgEnableLike">
            <input type="checkbox" id="cfgEnableLike" ${s.enableIntimacyLike ? 'checked' : ''}>
            <span>自动完成亲密度点赞任务</span>
          </label>
          <label class="checkbox-row" for="cfgEnableEmo">
            <input type="checkbox" id="cfgEnableEmo" ${s.enableIntimacyEmoticon ? 'checked' : ''}>
            <span>自动用表情包完成亲密度发弹幕任务</span>
          </label>
        </div>

        <div class="form-group">
          <label class="form-label" for="cfgEmoticonLiveMode">表情包（发弹幕）触发时机</label>
          <select class="select" id="cfgEmoticonLiveMode">
            <option value="live_only" ${s.emoticonLiveMode === 'live_only' ? 'selected' : ''}>仅开播时发送</option>
            <option value="offline_only" ${s.emoticonLiveMode === 'offline_only' ? 'selected' : ''}>仅未开播和轮播时发送</option>
            <option value="anytime" ${s.emoticonLiveMode === 'anytime' ? 'selected' : ''}>开播与未开播均可发送</option>
          </select>
          <div class="hint">亲密度点赞固定仅开播执行；手动点「执行」可立即发表情包。</div>
        </div>

        <div class="form-group">
          <label class="form-label" for="cfgAutoStart">进入直播间自动启动策略</label>
          <select class="select" id="cfgAutoStart">
            <option value="manual" ${s.autoStartMode === 'manual' ? 'selected' : ''}>仅手动点击开始（默认，最安全）</option>
            <option value="whitelist" ${s.autoStartMode === 'whitelist' ? 'selected' : ''}>仅白名单直播间自动开始</option>
            <option value="all_medals" ${s.autoStartMode === 'all_medals' ? 'selected' : ''}>所有拥有粉丝牌的直播间自动开始</option>
          </select>
          <div class="whitelist-row">
            <span class="hint hint--flush">当前房间 (${currentRoomId}) ${inWhitelist ? '已在白名单' : '不在白名单'}</span>
            <button type="button" class="btn btn-xs" id="btnToggleWhitelist">${inWhitelist ? '移出白名单' : '加入白名单'}</button>
          </div>
        </div>

        <div class="form-group">
          <div class="form-label">悬浮栏贴边位置（点击快速调整）</div>
          <div class="dock-pos-actions" role="group" aria-label="调整悬浮栏贴边位置">
            <button type="button" class="btn btn-xs" data-dock-pos="top">靠上</button>
            <button type="button" class="btn btn-xs" data-dock-pos="middle">居中</button>
            <button type="button" class="btn btn-xs" data-dock-pos="bottom">靠下</button>
          </div>
        </div>

        <div class="save-bar">
          <span class="toast" id="saveToast" role="status" aria-live="polite"></span>
          <button type="submit" class="btn btn-primary" id="btnSaveSettings">保存设置</button>
        </div>
      </form>
    `;
  }

  // 事件委托：设置面板交互
  $('pane-settings').addEventListener('input', (e) => {
    if (e.target.matches?.('input[aria-invalid="true"]')) {
      e.target.removeAttribute('aria-invalid');
    }
  });

  $('pane-settings').addEventListener('change', (e) => {
    if (e.target.id === 'cfgCountMode') {
      const box = $('manualCountBox');
      if (box) box.hidden = e.target.value !== 'manual';
    }
  });

  $('pane-settings').addEventListener('click', async (e) => {
    const posBtn = e.target.closest('[data-dock-pos]');
    if (posBtn) {
      const pos = posBtn.dataset.dockPos;
      if (pos === 'top') savedTopPx = 24;
      else if (pos === 'middle') savedTopPx = Math.round(window.innerHeight * 0.35);
      else if (pos === 'bottom') savedTopPx = Math.max(24, window.innerHeight - 120);
      applyDockPosition();
      persistDockPosition();
      announceDockPosition(`悬浮栏已移至${pos === 'top' ? '靠上' : pos === 'middle' ? '居中' : '靠下'}`);
      return;
    }

    if (!e.target.closest('#btnToggleWhitelist') || !globalSettings) return;
    const set = new Set((globalSettings.whitelistRooms || []).map(Number));
    const isCurrentlyWhitelisted =
      set.has(Number(currentRoomId)) || (rawRoomId > 0 && set.has(Number(rawRoomId)));
    if (isCurrentlyWhitelisted) {
      set.delete(Number(currentRoomId));
      if (rawRoomId > 0) set.delete(Number(rawRoomId));
    } else {
      set.add(Number(currentRoomId));
    }
    const res = await sendMsg({
      type: MSG.SAVE_GLOBAL_SETTINGS,
      settings: { whitelistRooms: Array.from(set) },
    });
    if (res.ok && res.globalSettings) {
      globalSettings = res.globalSettings;
      renderSettingsPane();
    }
  });

  function validateSettingsForm(form) {
    const inputs = form.querySelectorAll('input[type="number"]');
    let firstInvalid = null;
    for (const input of inputs) {
      const hiddenParent = input.closest('[hidden]');
      if (hiddenParent) {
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

  $('pane-settings').addEventListener('submit', async (e) => {
    if (e.target.id !== 'widgetSettingsForm') return;
    e.preventDefault();
    const pane = $('pane-settings');
    const invalid = validateSettingsForm(e.target);
    if (invalid) {
      invalid.input.focus();
      const toast = pane.querySelector('#saveToast');
      if (toast) {
        toast.textContent = invalid.message;
        toast.classList.add('is-error');
      }
      return;
    }
    const nextSettings = {
      countMode: pane.querySelector('#cfgCountMode').value,
      manualLikeCount: pane.querySelector('#cfgManualLikeCount').value,
      manualEmoticonCount: pane.querySelector('#cfgManualEmoCount').value,
      likeBatchSize: pane.querySelector('#cfgLikeBatchSize').value,
      likeIntervalSec: pane.querySelector('#cfgLikeInterval').value,
      emoticonIntervalSec: pane.querySelector('#cfgEmoInterval').value,
      randomJitterSec: pane.querySelector('#cfgJitter').value,
      enableLightMedal: pane.querySelector('#cfgEnableLight').checked,
      enableIntimacyLike: pane.querySelector('#cfgEnableLike').checked,
      enableIntimacyEmoticon: pane.querySelector('#cfgEnableEmo').checked,
      emoticonLiveMode: pane.querySelector('#cfgEmoticonLiveMode').value,
      autoStartMode: pane.querySelector('#cfgAutoStart').value,
    };
    const res = await sendMsg({
      type: MSG.SAVE_GLOBAL_SETTINGS,
      settings: nextSettings,
    });
    if (res.ok && res.globalSettings) {
      globalSettings = res.globalSettings;
      renderSettingsPane();
      const toast = pane.querySelector('#saveToast');
      if (toast) {
        toast.textContent = '✓ 设置已保存';
        toast.classList.remove('is-error');
        clearTimeout(saveToastTimer);
        saveToastTimer = setTimeout(() => {
          const curToast = pane.querySelector('#saveToast');
          if (curToast) curToast.textContent = '';
        }, 2200);
      }
    } else {
      const toast = pane.querySelector('#saveToast');
      if (toast) {
        toast.textContent = `保存失败：${res.error || '未知错误'}`;
        toast.classList.add('is-error');
      }
    }
  });

  function renderActiveTab() {
    if (!isExpanded) return;
    if (activeTab === 'tasks') renderTasksPane();
    else if (activeTab === 'emoticons') renderEmoticonsPane();
    else if (activeTab === 'settings') renderSettingsPane();
  }

  function renderAll() {
    renderHeaderAndPill();
    renderActiveTab();
  }

  // Receive live background state updates
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === MSG.ROOM_STATE_UPDATED) {
      const msgRoomId = Number(message.roomId);
      const msgShortId = Number(message.state?.meta?.shortId || 0);
      const matchesRoom =
        msgRoomId > 0 &&
        (msgRoomId === Number(currentRoomId) ||
          msgRoomId === Number(rawRoomId) ||
          (msgShortId > 0 && msgShortId === Number(rawRoomId)));
      if (matchesRoom) {
        roomState = message.state;
        currentRoomId = message.state.roomId || currentRoomId;
        renderHeaderAndPill();
        if (isExpanded && activeTab === 'tasks') {
          renderTasksPane();
        } else if (isExpanded && activeTab === 'emoticons' && !emoConfigSaving) {
          renderEmoticonsPane();
        }
      }
    }
  });

  // Initial load from background service worker
  function syncWidgetVisibility() {
    const shouldHide = !rawRoomId || globalSettings?.showFloatingWidget === false;
    host.style.display = shouldHide ? 'none' : '';
  }

  async function loadRoomInitialState(targetRoomId) {
    const reqId = ++roomLoadReqSeq;
    const res = await sendMsg({
      type: MSG.GET_ROOM_STATE,
      roomId: targetRoomId,
      allowAutoStart: true,
    });
    if (reqId !== roomLoadReqSeq) return;
    if (res.ok && res.state) {
      roomState = res.state;
      currentRoomId = res.state.roomId || targetRoomId;
      globalSettings = res.globalSettings || null;
      syncWidgetVisibility();
      renderAll();
    } else {
      $('pillSub').textContent = '连接后台服务失败';
    }
  }

  loadRoomInitialState(rawRoomId);

  function handleRouteChange() {
    const m = location.pathname.match(/^\/(?:blanc\/)?(\d+)/);
    const nextId = m ? Number(m[1]) : 0;
    if (!nextId) {
      if (rawRoomId !== 0) {
        roomLoadReqSeq += 1;
        rawRoomId = 0;
        currentRoomId = 0;
        roomState = null;
        syncWidgetVisibility();
      }
      return;
    }
    if (nextId !== rawRoomId && nextId !== currentRoomId) {
      rawRoomId = nextId;
      currentRoomId = nextId;
      roomState = null;
      syncWidgetVisibility();
      $('pillSub').textContent = '正在读取任务状态...';
      loadRoomInitialState(nextId);
    }
  }

  if ('navigation' in window && window.navigation?.addEventListener) {
    window.navigation.addEventListener('navigatesuccess', handleRouteChange);
  } else {
    window.addEventListener('popstate', handleRouteChange);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[UI_PREFS_KEY]?.newValue) {
      applyWidgetTheme(changes[UI_PREFS_KEY].newValue.themeMode);
    }
    if (changes[ROOM_CONFIGS_KEY]?.newValue && roomState) {
      const allCfgs = changes[ROOM_CONFIGS_KEY].newValue;
      const roomCfg = allCfgs[String(currentRoomId)] || allCfgs[String(rawRoomId)];
      roomState.roomConfig = {
        emoticonMode: 'random',
        selectedEmoticons: [],
        overrides: null,
        ...(roomCfg || {}),
      };
      if (isExpanded && (activeTab === 'tasks' || (activeTab === 'emoticons' && !emoConfigSaving))) {
        renderActiveTab();
      }
    }
    if (changes[GLOBAL_SETTINGS_KEY]?.newValue) {
      globalSettings = changes[GLOBAL_SETTINGS_KEY].newValue;
      syncWidgetVisibility();
      if (isExpanded) {
        const activeEl = shadow.activeElement;
        const isEditingInput = activeEl && ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl.tagName);
        if (activeTab === 'tasks' || (activeTab === 'emoticons' && !emoConfigSaving) || (!isEditingInput && activeTab === 'settings')) {
          renderActiveTab();
        }
      }
    }
  });
})();
