import { signWbiQueryString } from './wbi.js';
import { buildFetchSignal, runBeforeFetchHook } from './utils.js';

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

async function fetchJsonSafe(url, options = {}, contextLabel = '请求', timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  await runBeforeFetchHook();
  const { signal: callerSignal, ...restOptions } = options;
  let res;
  let text;
  try {
    res = await fetch(url, {
      ...restOptions,
      signal: buildFetchSignal(callerSignal, timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      const timeoutErr = new Error(`${contextLabel}超时 (${Math.round(timeoutMs / 1000)}s)`, { cause: err });
      timeoutErr.code = 'TIMEOUT';
      throw timeoutErr;
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new Error(`${contextLabel}网络异常: ${err?.message || String(err)}`, { cause: err });
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const msg =
      json?.message ||
      json?.msg ||
      (res.status === 412 || res.status === 429
        ? `${contextLabel}触发风控拦截 (HTTP ${res.status})`
        : `${contextLabel}失败 (HTTP ${res.status})`);
    const err = new Error(msg);
    err.code = res.status;
    err.httpStatus = res.status;
    throw err;
  }
  if (!json || typeof json !== 'object') {
    const err = new Error(`${contextLabel}返回非 JSON 响应 (HTTP ${res.status})`);
    err.code = res.status || -1;
    err.httpStatus = res.status;
    throw err;
  }
  return json;
}

function isWbiAuthError(err) {
  const code = Number(err?.code);
  const httpStatus = Number(err?.httpStatus);
  const msg = String(err?.message || '').toLowerCase();
  return (
    httpStatus === 412 ||
    code === -352 ||
    code === -403 ||
    msg.includes('校验失败') ||
    msg.includes('w_rid') ||
    msg.includes('签名')
  );
}

export async function getAuthContext() {
  const [jctCookie, uidCookie, sessCookie] = await Promise.all([
    chrome.cookies.get({ url: 'https://live.bilibili.com', name: 'bili_jct' }),
    chrome.cookies.get({ url: 'https://live.bilibili.com', name: 'DedeUserID' }),
    chrome.cookies.get({ url: 'https://live.bilibili.com', name: 'SESSDATA' }),
  ]);

  const csrf = jctCookie?.value || '';
  const uid = uidCookie?.value ? Number(uidCookie.value) : 0;
  const hasSess = Boolean(sessCookie?.value);
  return {
    loggedIn: Boolean(csrf && uid && hasSess),
    csrf,
    uid,
  };
}

export async function fetchRoomMeta(rawRoomId, { signal } = {}) {
  const json = await fetchJsonSafe(
    `https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByRoom?room_id=${encodeURIComponent(rawRoomId)}`,
    { credentials: 'include', signal },
    '获取直播间信息'
  );
  if (json.code !== 0 || !json.data?.room_info) {
    throw new Error(json.message || `获取直播间信息失败 (code=${json.code})`);
  }
  const room = json.data.room_info;
  const anchor = json.data.anchor_info?.base_info || {};
  return {
    roomId: Number(room.room_id),
    shortId: Number(room.short_id || 0),
    anchorId: Number(room.uid),
    anchorName: anchor.uname || `主播 ${room.uid}`,
    title: room.title || '',
    liveStatus: Number(room.live_status || 0), // 1=开播
  };
}

function parseRatio(subTitle) {
  if (!subTitle) return null;
  const m = String(subTitle).match(/(\d+)\s*\/\s*(\d+)/);
  if (!m) return null;
  return {
    current: Number(m[1]),
    max: Number(m[2]),
  };
}

function parseFirstNumber(text, fallback = 0) {
  if (!text) return fallback;
  const m = String(text).match(/(\d+)/);
  return m ? Number(m[1]) : fallback;
}

function isNoMedalResponse(json) {
  if (!json) return false;
  if (json.code === 0 && !json.data) return true;
  const msg = String(json.message || json.msg || '');
  // 仅当接口明确表示未拥有/不存在勋章时视为无勋章，避免将 -101(未登录)、-412/-509(风控) 等接口异常误判为无勋章
  return (
    msg.includes('未拥有') ||
    msg.includes('没有粉丝勋章') ||
    msg.includes('未领取') ||
    msg.includes('勋章不存在')
  );
}

export async function fetchMedalTaskInfo(roomId, anchorId, csrf, { signal } = {}) {
  const params = new URLSearchParams({
    csrf: csrf || '',
    platform: 'pc',
    room_id: String(roomId),
    scene: 'club',
    target_id: String(anchorId),
    web_location: '444.260',
  });
  const json = await fetchJsonSafe(
    `https://api.live.bilibili.com/xlive/app-ucenter/v1/fansMedal/GetActivatedMedalInfo?${params.toString()}`,
    { credentials: 'include', signal },
    '获取粉丝勋章任务信息'
  );
  if (json.code !== 0) {
    if (isNoMedalResponse(json)) {
      return {
        hasMedal: false,
        code: json.code,
        message: json.message || '未拥有该直播间粉丝勋章',
      };
    }
    const err = new Error(json.message || json.msg || `获取粉丝勋章任务信息失败 (code=${json.code})`);
    err.code = json.code;
    throw err;
  }
  if (!json.data) {
    return {
      hasMedal: false,
      code: 0,
      message: '未拥有该直播间粉丝勋章',
    };
  }

  const d = json.data;
  const level = Number(d.level || 0);
  const hasMedal = level > 0 && Boolean(d.medal_name);
  const taskList = Array.isArray(d.task_info) ? d.task_info : [];

  const rawLikeTask = taskList.find((t) => t.jump_type === 'like') || null;
  const rawDanmuTask = taskList.find((t) => t.jump_type === 'sendDanmu') || null;

  const likeRatio = parseRatio(rawLikeTask?.sub_title);
  const danmuRatio = parseRatio(rawDanmuTask?.sub_title);

  return {
    hasMedal,
    medalName: d.medal_name || '',
    anchorName: d.name || '',
    level,
    isLighted: Boolean(d.is_lighted),
    intimacy: Number(d.intimacy || 0),
    nextIntimacy: Number(d.next_intimacy || 0),
    guardLevel: Number(d.guard_level || 0),
    lightSource: Number(d.light_source || 0), // 0=灯牌正式点亮, 1=免费任务点亮(暂存池上限100)
    freeIntimacy: Number(d.free_intimacy || 0),
    reachFreeIntimacyLimit: Boolean(d.reach_free_intimacy_limit),
    rawTasks: taskList.map((t) => ({
      jumpType: t.jump_type,
      title: t.title,
      subTitle: t.sub_title,
      addText: t.add_text,
      isDone: Boolean(t.is_done),
    })),
    lightLikeTask: !d.is_lighted && rawLikeTask
      ? {
          title: rawLikeTask.title || '点赞30次',
          targetClicks: parseFirstNumber(rawLikeTask.title, 30),
          isDone: Boolean(rawLikeTask.is_done),
        }
      : null,
    intimacyLikeTask: d.is_lighted && rawLikeTask
      ? {
          title: rawLikeTask.title || '点赞30次',
          subTitle: rawLikeTask.sub_title || '',
          addText: rawLikeTask.add_text || '',
          clicksPerUnit: parseFirstNumber(rawLikeTask.title, 30),
          current: likeRatio ? likeRatio.current : (rawLikeTask.is_done ? 1 : 0),
          max: likeRatio ? likeRatio.max : 1,
          stepIntimacy: parseFirstNumber(rawLikeTask.add_text, 1),
          isDone: Boolean(rawLikeTask.is_done),
        }
      : null,
    intimacyDanmuTask: d.is_lighted && rawDanmuTask
      ? {
          title: rawDanmuTask.title || '发弹幕',
          subTitle: rawDanmuTask.sub_title || '',
          addText: rawDanmuTask.add_text || '',
          current: danmuRatio ? danmuRatio.current : (rawDanmuTask.is_done ? 1 : 0),
          max: danmuRatio ? danmuRatio.max : 1,
          stepIntimacy: parseFirstNumber(rawDanmuTask.add_text, 1),
          isDone: Boolean(rawDanmuTask.is_done),
        }
      : null,
  };
}

/**
 * 获取当前直播间的粉丝团表情包 & 直播间限定表情包。
 * B站 GetEmoticons 接口中：
 *   pkg_type === 2 为房间专属/UP主粉丝团大表情包（其他类型如 1=通用、3=emoji、5=装扮表情均排除）。
 *   emoticon.perm === 1 代表当前账号已解锁可发送。
 */
export async function fetchRoomEmoticons(roomId, { signal } = {}) {
  const json = await fetchJsonSafe(
    `https://api.live.bilibili.com/xlive/web-ucenter/v2/emoticon/GetEmoticons?platform=pc&room_id=${encodeURIComponent(roomId)}`,
    { credentials: 'include', signal },
    '获取表情包'
  );
  if (json.code !== 0) {
    throw new Error(json.message || `获取表情包失败 (code=${json.code})`);
  }

  const allPkgs = Array.isArray(json.data?.data) ? json.data.data : [];
  const targetPkgs = allPkgs.filter((pkg) => Number(pkg.pkg_type) === 2);

  const packages = targetPkgs.map((pkg) => {
    const pkgName = String(pkg.pkg_name || '');
    const emos = Array.isArray(pkg.emoticons) ? pkg.emoticons : [];
    const hasFansTag =
      pkgName.includes('大表情') ||
      pkgName.includes('粉丝') ||
      emos.some((e) => String(e.unlock_show_text || '').includes('粉丝'));
    const category = hasFansTag ? 'fans' : 'room';

    return {
      pkgId: Number(pkg.pkg_id),
      pkgName: pkgName || (category === 'fans' ? '粉丝团表情包' : '房间专属表情'),
      category, // 'fans' | 'room'
      cover: pkg.current_cover || '',
      emoticons: emos.map((e) => ({
        unique: String(e.emoticon_unique || ''),
        emoji: String(e.emoji || ''),
        url: String(e.url || ''),
        perm: Number(e.perm || 0),
        unlockNeedLevel: Number(e.unlock_need_level || 0),
        unlockShowText: String(e.unlock_show_text || ''),
        category,
        pkgName: pkgName || (category === 'fans' ? '粉丝团表情包' : '房间专属表情'),
      })),
    };
  });

  const unlocked = packages.flatMap((p) => p.emoticons.filter((e) => e.perm === 1 && e.unique));
  const locked = packages.flatMap((p) => p.emoticons.filter((e) => e.perm !== 1 && e.unique));

  return {
    packages,
    unlocked,
    locked,
  };
}

/**
 * 上报直播间点赞 (likeReportV3)
 */
export async function sendRoomLike({ roomId, anchorId, uid, csrf, clickTime, signal }) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const qs = await signWbiQueryString(
        { web_location: '444.8' },
        attempt > 0,
        { signal }
      );
      const body = new URLSearchParams({
        click_time: String(clickTime),
        room_id: String(roomId),
        uid: String(uid),
        anchor_id: String(anchorId),
        csrf_token: csrf,
        csrf,
        visit_id: '',
      });

      const json = await fetchJsonSafe(
        `https://api.live.bilibili.com/xlive/app-ucenter/v1/like_info_v3/like/likeReportV3?${qs}`,
        {
          method: 'POST',
          credentials: 'include',
          signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          },
          body: body.toString(),
        },
        '上报点赞'
      );
      if (json.code !== 0) {
        const err = new Error(json.message || json.msg || `点赞失败 (code=${json.code})`);
        err.code = json.code;
        throw err;
      }
      return json;
    } catch (err) {
      if (attempt === 0 && isWbiAuthError(err)) {
        continue;
      }
      throw err;
    }
  }
}

/**
 * 发送直播间表情包弹幕 (/msg/send, dm_type=1, Wbi签名)
 */
export async function sendRoomEmoticon({ roomId, csrf, emoticonUnique, signal }) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const qs = await signWbiQueryString(
        { web_location: '444.8' },
        attempt > 0,
        { signal }
      );

      const body = new URLSearchParams({
        bubble: '0',
        msg: emoticonUnique,
        color: '16777215',
        mode: '1',
        dm_type: '1',
        fontsize: '25',
        rnd: String(Math.floor(Date.now() / 1000)),
        roomid: String(roomId),
        csrf,
        csrf_token: csrf,
      });

      const json = await fetchJsonSafe(
        `https://api.live.bilibili.com/msg/send?${qs}`,
        {
          method: 'POST',
          credentials: 'include',
          signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          },
          body: body.toString(),
        },
        '发送表情包'
      );
      // B站 /msg/send 即使 code=0，有时也在 message/msg 里返回频率/重复提示（如 "f" / "k" / "msg repeat" / "msg in 1s"）
      const extraMsg = String(json.msg || json.message || '').trim();
      if (json.code !== 0) {
        const err = new Error(extraMsg || `发送表情包失败 (code=${json.code})`);
        err.code = json.code;
        throw err;
      }
      if (extraMsg && !['0', 'ok', 'success'].includes(extraMsg.toLowerCase())) {
        const err = new Error(`发送被拦截: ${extraMsg}`);
        err.code = -1;
        err.rawMsg = extraMsg;
        throw err;
      }
      return json;
    } catch (err) {
      if (attempt === 0 && isWbiAuthError(err)) {
        continue;
      }
      throw err;
    }
  }
}

/**
 * 分页拉取当前登录用户的全部粉丝勋章列表
 */
export async function fetchAllFansMedals({ signal } = {}) {
  const map = new Map();
  let page = 1;
  const maxPages = 20;

  while (page <= maxPages) {
    const json = await fetchJsonSafe(
      `https://api.live.bilibili.com/xlive/app-ucenter/v1/fansMedal/panel?page=${page}&page_size=30`,
      { credentials: 'include', signal },
      '获取粉丝勋章列表'
    );
    if (json.code !== 0 || !json.data) {
      if (page === 1 || json.code === -101) {
        const err = new Error(json.message || `获取粉丝勋章列表失败 (code=${json.code})`);
        err.code = json.code;
        throw err;
      }
      break;
    }

    const items = [];
    if (page === 1 && Array.isArray(json.data.special_list)) {
      items.push(...json.data.special_list);
    }
    if (Array.isArray(json.data.list)) {
      items.push(...json.data.list);
    }

    for (const item of items) {
      const m = item.medal;
      if (!m || !m.target_id) continue;
      const uid = Number(m.target_id);
      if (map.has(uid)) continue;
      map.set(uid, {
        uid,
        roomId: Number(item.room_info?.room_id || 0),
        uname: item.anchor_info?.nick_name || m.target_name || `主播 ${uid}`,
        face: item.anchor_info?.avatar || '',
        liveStatus: Number(item.room_info?.living_status || 0),
        hasMedal: true,
        medalName: m.medal_name || '',
        level: Number(m.level || 0),
        isLighted: Boolean(m.is_lighted),
        guardLevel: Number(m.guard_level || 0),
        intimacy: Number(m.intimacy || 0),
        nextIntimacy: Number(m.next_intimacy || 0),
      });
    }

    const pageInfo = json.data.page_info;
    if (!pageInfo?.has_more || items.length === 0) break;
    page += 1;
    await new Promise((r) => setTimeout(r, 100));
  }

  return map;
}

/**
 * 分页拉取「我的关注」主播列表，并融合粉丝牌信息（勋章名、等级、是否点亮）
 */
export async function fetchFollowingWithMedals() {
  let medalFetchError = '';
  const [medalMap, followingItems] = await Promise.all([
    fetchAllFansMedals().catch((err) => {
      medalFetchError = err?.message || '获取粉丝勋章列表失败';
      return new Map();
    }),
    (async () => {
      const list = [];
      let page = 1;
      let totalPage = 1;
      const maxPages = 25;

      while (page <= totalPage && page <= maxPages) {
        const json = await fetchJsonSafe(
          `https://api.live.bilibili.com/xlive/web-ucenter/user/following?page=${page}&page_size=29&ignoreRecord=1&hit_ab=true`,
          { credentials: 'include' },
          '获取关注列表'
        );
        if (json.code !== 0 || !json.data) {
          if (page === 1) {
            throw new Error(json.message || `获取关注列表失败 (code=${json.code})`);
          }
          break;
        }

        totalPage = Number(json.data.totalPage || 1);
        const rows = Array.isArray(json.data.list) ? json.data.list : [];
        for (const row of rows) {
          list.push({
            uid: Number(row.uid),
            roomId: Number(row.roomid),
            shortId: Number(row.short_id || 0),
            uname: row.uname || `主播 ${row.uid}`,
            face: row.face || '',
            title: row.title || '',
            liveStatus: Number(row.live_status || 0), // 1=直播中, 0=未开播, 2=轮播中
            areaName: row.area_name_v2 || row.area_name || '',
            roomCover: row.room_cover || '',
            textSmall: row.text_small || '',
            recordLiveTime: Number(row.record_live_time || 0),
          });
        }

        if (rows.length === 0) break;
        page += 1;
        if (page <= totalPage) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      return list;
    })(),
  ]);

  const seenUids = new Set();
  const merged = [];
  for (const item of followingItems) {
    const uid = Number(item.uid);
    if (!uid || seenUids.has(uid)) continue;
    seenUids.add(uid);
    const medal = medalMap.get(uid);
    merged.push({
      ...item,
      isFollowing: true,
      hasMedal: Boolean(medal),
      medalName: medal?.medalName || '',
      level: medal?.level || 0,
      isLighted: Boolean(medal?.isLighted),
      guardLevel: medal?.guardLevel || 0,
    });
  }

  // 额外列出拥有粉丝牌但未在直播关注列表中的主播，方便用户筛选
  const medalOnly = [];
  for (const [uid, medal] of medalMap.entries()) {
    if (!seenUids.has(uid) && medal.roomId > 0) {
      medalOnly.push({
        uid: medal.uid,
        roomId: medal.roomId,
        uname: medal.uname,
        face: medal.face,
        title: '',
        liveStatus: medal.liveStatus,
        areaName: '',
        roomCover: '',
        textSmall: '',
        recordLiveTime: 0,
        isFollowing: false,
        hasMedal: true,
        medalName: medal.medalName,
        level: medal.level,
        isLighted: medal.isLighted,
        guardLevel: medal.guardLevel,
      });
    }
  }

  return {
    following: merged,
    medalOnly,
    totalFollowing: merged.length,
    liveCount: merged.filter((x) => x.liveStatus === 1).length,
    medalCount: medalMap.size,
    medalFetchError,
  };
}

/**
 * 批量查询多个主播的实时开播状态（一次请求最多 100 个 UID）
 */
export async function fetchBatchLiveStatus(uids, { signal } = {}) {
  const uniqueUids = Array.from(new Set(uids.map(Number).filter((n) => n > 0)));
  const result = new Map();
  if (uniqueUids.length === 0) return result;

  const chunkSize = 100;
  for (let i = 0; i < uniqueUids.length; i += chunkSize) {
    const chunk = uniqueUids.slice(i, i + chunkSize);
    const json = await fetchJsonSafe(
      'https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids',
      {
        method: 'POST',
        credentials: 'include',
        signal,
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({ uids: chunk }),
      },
      '批量查询开播状态'
    );
    if (json.code !== 0 || !json.data) {
      throw new Error(json.message || `批量查询开播状态失败 (code=${json.code})`);
    }
    for (const [uidStr, info] of Object.entries(json.data)) {
      const uid = Number(info.uid || uidStr);
      result.set(uid, {
        uid,
        roomId: Number(info.room_id || 0),
        shortId: Number(info.short_id || 0),
        liveStatus: Number(info.live_status || 0), // 1=直播中, 0=未开播, 2=轮播中
        title: info.title || '',
        uname: info.uname || '',
        face: info.face || '',
        areaName: info.area_v2_name || info.area_name || '',
        online: Number(info.online || 0),
      });
    }
  }

  return result;
}

