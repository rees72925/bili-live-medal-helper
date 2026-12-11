// 同步恢复用户主题偏好，防止控制面板首帧闪烁 (FOUC)；独立文件以符合 MV3 CSP
(() => {
  try {
    const saved = localStorage.getItem('color-scheme');
    if (saved === 'light' || saved === 'dark') {
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.content = saved;
    }
  } catch {}
})();
