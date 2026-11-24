(function () {
  let stopped = false;

  function sync() {
    if (stopped) return;
    try {
      chrome.runtime.sendMessage({ type: "syncPageJwt" }, () => {
        // 必须读取 lastError，否则扩展重载后会抛出未捕获错误。
        void chrome.runtime.lastError;
      });
    } catch {
      // 扩展已重载，当前 content script 上下文失效，停止后续轮询。
      stopped = true;
    }
  }

  sync();
  window.addEventListener("load", sync);
  setInterval(sync, 30000);
})();
