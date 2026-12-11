export const STORAGE_KEYS = {
  GLOBAL_SETTINGS: 'bili_auto_like_global_settings',
  ROOM_CONFIGS: 'bili_auto_like_room_configs',
  TASK_STREAMERS: 'bili_auto_like_task_streamers',
  DAILY_RECORDS: 'bili_auto_like_daily_records',
  TASK_SNAPSHOTS: 'bili_auto_like_task_snapshots',
  MEDAL_SYNC_META: 'bili_auto_like_medal_sync_meta',
  LOGS: 'bili_auto_like_logs',
  LOG_DATES: 'bili_auto_like_log_dates',
  LOG_BUCKET_PREFIX: 'bili_auto_like_logs_',
  PATROL_META: 'bili_auto_like_patrol_meta',
  NOTIFIED_FREE_LIMIT: 'bili_auto_like_notified_free_limit',
  WBI_CACHE: 'bili_auto_like_wbi_cache',
  UI_PREFS: 'bili_auto_like_ui_prefs',
  NOTIFY_COOLDOWNS: 'bili_auto_like_notify_cooldowns',
  PATROL_QUEUE: 'bili_auto_like_patrol_queue',
  ACTIVE_UID: 'bili_auto_like_active_uid',
};

export const DEFAULT_GLOBAL_SETTINGS = {
  // ===== 后台免开直播间自动巡检配置 =====
  autoPatrolEnabled: false,       // 定时自动巡检总开关
  patrolIntervalMin: 30,          // 巡检周期（分钟）
  betweenRoomDelaySec: 10,        // 串行队列切换直播间缓冲间隔（秒）
  // 亲密度点赞固定仅在开播时触发；表情包触发时机: 'live_only' | 'offline_only' | 'anytime'
  emoticonLiveMode: 'live_only',
  allowOfflineLightMedal: false,  // 可选：未开播但勋章熄灭时仍允许点亮保牌

  // ===== 直播间页面内配置 =====
  showFloatingWidget: true,       // 直播间右下贴边悬浮栏开关
  autoStartMode: 'manual',        // 'manual' | 'all_medals' | 'whitelist'
  whitelistRooms: [],

  // ===== 任务开关 =====
  enableLightMedal: true,
  enableIntimacyLike: true,
  enableIntimacyEmoticon: true,

  // ===== 次数控制 =====
  // 'auto' (根据粉丝团任务动态读取) | 'manual' (按手动次数执行)
  countMode: 'auto',
  manualLikeCount: 30,
  manualEmoticonCount: 10,

  // ===== 频率与防风控（单位：秒） =====
  likeBatchSize: 10,       // 单次点赞上报次数 (1 ~ 30)
  likeIntervalSec: 3,      // 点赞批次间隔（秒）
  emoticonIntervalSec: 50, // 发表情包间隔（秒）
  randomJitterSec: 3,      // 随机抖动（0 ~ N 秒），同时应用于点赞与发表情包

  // ===== 表情包筛选范围 =====
  // 'both' (粉丝团 + 房间限定) | 'fans_only' | 'room_only'
  emoticonScope: 'both',

  // ===== 日志持久化与自动清理 =====
  logRetentionDays: 7,     // 自动清理超过 N 天的历史日志 (1 ~ 90)
  logVerboseProcess: false, // 是否持久化详细过程日志（每轮点赞/每个表情包明细）

  // ===== Windows 原生系统通知 =====
  notifyEnabled: true,          // 系统通知总开关
  notifyOnError: true,          // 异常 / 登录失效告警
  notifyOnBatchDone: true,      // 本轮任务完成汇总通知
  notifyOnMedalLighted: true,   // 勋章点亮成功通知
  notifyOnLiveStart: true,      // 任务主播开播提醒
  notifyOnFreeIntimacyLimit: true, // 免费暂存亲密度满 100 提醒（投灯牌结算）
};

export const DEFAULT_ROOM_CONFIG = {
  // 'random' | 'manual'
  emoticonMode: 'random',
  // 手动模式下选中的 emoticon_unique 列表
  selectedEmoticons: [],
  // 房间级覆盖项（null 表示继承全局设置）
  overrides: null,
};

export const MSG = {
  // 单直播间控制（悬浮窗 & 控制面板共用）
  GET_ROOM_STATE: 'GET_ROOM_STATE',
  REFRESH_ROOM: 'REFRESH_ROOM',
  START_TASK: 'START_TASK',
  PAUSE_TASK: 'PAUSE_TASK',
  STOP_TASK: 'STOP_TASK',

  // 设置与房间配置
  SAVE_GLOBAL_SETTINGS: 'SAVE_GLOBAL_SETTINGS',
  SAVE_ROOM_CONFIG: 'SAVE_ROOM_CONFIG',
  SAVE_UI_PREFS: 'SAVE_UI_PREFS',

  // Web 控制面板专用
  GET_FOLLOWING_LIST: 'GET_FOLLOWING_LIST',
  GET_DASHBOARD_STATE: 'GET_DASHBOARD_STATE',
  ADD_TASK_STREAMER: 'ADD_TASK_STREAMER',
  ADD_TASK_STREAMERS_BATCH: 'ADD_TASK_STREAMERS_BATCH',
  REMOVE_TASK_STREAMER: 'REMOVE_TASK_STREAMER',
  RUN_PATROL_NOW: 'RUN_PATROL_NOW',
  REFRESH_TASK_STREAMERS: 'REFRESH_TASK_STREAMERS',
  SYNC_LIVE_STATUS_LIGHT: 'SYNC_LIVE_STATUS_LIGHT',
  SYNC_MEDALS_IF_STALE: 'SYNC_MEDALS_IF_STALE',
  STOP_ALL_TASKS: 'STOP_ALL_TASKS',
  FETCH_ROOM_EMOTICONS: 'FETCH_ROOM_EMOTICONS',
  GET_GLOBAL_LOGS: 'GET_GLOBAL_LOGS',
  GET_STORAGE_STATS: 'GET_STORAGE_STATS',
  CLEAR_GLOBAL_LOGS: 'CLEAR_GLOBAL_LOGS',
  PRUNE_LOGS_NOW: 'PRUNE_LOGS_NOW',
  SEND_TEST_NOTIFICATION: 'SEND_TEST_NOTIFICATION',

  // 状态广播
  ROOM_STATE_UPDATED: 'ROOM_STATE_UPDATED',
  DASHBOARD_STATE_UPDATED: 'DASHBOARD_STATE_UPDATED',
};

export const ALARM_NAMES = {
  KEEPALIVE: 'bili_auto_like_keepalive',
  PATROL: 'bili_auto_like_patrol',
};
