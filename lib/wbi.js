import { md5 } from './md5.js';
import { STORAGE_KEYS } from './constants.js';
import { beijingDateStr, raceWithSignal, runBeforeFetchHook } from './utils.js';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const WBI_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const WBI_TIMEOUT_MS = 15_000;

let inFlightKeyPromise = null;
let inFlightKeyDate = '';

function extractKey(url) {
  if (!url) return '';
  const tail = url.slice(url.lastIndexOf('/') + 1);
  return tail.split('.')[0] || '';
}

function computeMixinKey(raw) {
  let out = '';
  for (let i = 0; i < 32; i++) {
    out += raw[MIXIN_KEY_ENC_TAB[i]] || '';
  }
  return out;
}

export async function getWbiMixinKey(forceRefresh = false, { signal } = {}) {
  const today = beijingDateStr();

  if (inFlightKeyPromise && inFlightKeyDate === today) {
    return raceWithSignal(inFlightKeyPromise, signal);
  }

  if (!forceRefresh) {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.WBI_CACHE);
    const cached = stored[STORAGE_KEYS.WBI_CACHE];
    if (
      cached &&
      cached.mixinKey &&
      cached.date === today &&
      Date.now() - cached.ts < WBI_TTL_MS
    ) {
      return cached.mixinKey;
    }
  }

  const fetchPromise = (async () => {
    try {
      await runBeforeFetchHook();
      let res;
      let text;
      try {
        res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
          credentials: 'include',
          signal: AbortSignal.timeout(WBI_TIMEOUT_MS),
        });
        text = await res.text();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'TimeoutError') {
          const timeoutErr = new Error('获取 Wbi 签名密钥超时', { cause: err });
          timeoutErr.code = 'TIMEOUT';
          throw timeoutErr;
        }
        throw err;
      }

      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (!res.ok || !json) {
        const err = new Error(`获取 Wbi 签名密钥失败 (HTTP ${res.status})`);
        err.code = res.status;
        err.httpStatus = res.status;
        throw err;
      }
      const imgUrl = json?.data?.wbi_img?.img_url;
      const subUrl = json?.data?.wbi_img?.sub_url;
      if (!imgUrl || !subUrl) {
        throw new Error('获取 Wbi 签名密钥失败');
      }

      const mixinKey = computeMixinKey(extractKey(imgUrl) + extractKey(subUrl));
      await chrome.storage.local.set({
        [STORAGE_KEYS.WBI_CACHE]: { mixinKey, ts: Date.now(), date: today },
      });
      return mixinKey;
    } finally {
      if (inFlightKeyPromise === fetchPromise) {
        inFlightKeyPromise = null;
        inFlightKeyDate = '';
      }
    }
  })();

  // Prevent unhandled rejection if the initiating caller aborts before fetchPromise settles
  fetchPromise.catch(() => {});
  inFlightKeyPromise = fetchPromise;
  inFlightKeyDate = today;
  return raceWithSignal(fetchPromise, signal);
}

export async function signWbiQueryString(params = {}, forceRefresh = false, { signal } = {}) {
  const mixinKey = await getWbiMixinKey(forceRefresh, { signal });
  const wts = String(Math.floor(Date.now() / 1000));
  const merged = { ...params, wts };
  const filterRe = /[!'()*]/g;

  const query = Object.keys(merged)
    .sort()
    .map((key) => {
      const val = merged[key];
      if (val === null || val === undefined) return null;
      const clean = String(val).replace(filterRe, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(clean)}`;
    })
    .filter(Boolean)
    .join('&');

  const wRid = md5(query + mixinKey);
  return `${query}&w_rid=${wRid}`;
}
