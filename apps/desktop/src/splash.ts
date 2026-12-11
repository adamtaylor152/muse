// Generates the lightweight obsidian startup splash and boot-error recovery screen loaded before Muse 360 is ready.

export function splashDataUrl(initialStatus = 'Starting Muse 360…'): string {
  const safeStatus = initialStatus.replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[ch]!));
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Muse 360</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%; width: 100%; overflow-x: hidden; overflow-y: auto;
    background: radial-gradient(circle at 50% 25%, #161826 0%, #0b0b12 70%);
    color: #f4f5f8;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex; align-items: safe center; justify-content: center;
    user-select: none; -webkit-app-region: drag;
  }
  .card { text-align: center; width: 380px; padding: 20px 24px; margin: auto; }
  .logo {
    width: 56px; height: 56px; margin: 0 auto 18px; border-radius: 16px;
    background: linear-gradient(135deg, #64d2ff, #7d7aff 55%, #bf5af2);
    display: flex; align-items: center; justify-content: center;
    font-size: 26px; font-weight: 700; color: #0b0b12;
    box-shadow: 0 12px 32px rgba(100, 210, 255, 0.22);
  }
  h1 { font-size: 22px; font-weight: 650; letter-spacing: -0.02em; margin-bottom: 8px; }
  .status { font-size: 13px; color: #9ea3b8; min-height: 20px; }
  .bar {
    height: 3px; width: 180px; margin: 20px auto 0; border-radius: 99px;
    background: rgba(255, 255, 255, 0.1); overflow: hidden; position: relative;
  }
  .bar::after {
    content: ""; position: absolute; left: -45%; top: 0; height: 100%; width: 45%;
    border-radius: 99px; background: linear-gradient(90deg, #64d2ff, #bf5af2);
    animation: slide 1.2s ease-in-out infinite;
  }
  @keyframes slide { 0% { left: -45%; } 100% { left: 100%; } }
  .error-box {
    display: none; margin-top: 18px; padding: 12px 14px; border-radius: 10px;
    background: rgba(255, 69, 58, 0.12); border: 1px solid rgba(255, 69, 58, 0.35);
    color: #ffb4ae; font-size: 12px; text-align: left; line-height: 1.45;
    max-height: 110px; overflow: auto; user-select: text; -webkit-app-region: no-drag;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .actions {
    display: none; gap: 8px; justify-content: center; margin-top: 16px;
    -webkit-app-region: no-drag;
  }
  button {
    border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.08);
    color: #f4f5f8; border-radius: 999px; padding: 7px 14px; font-size: 12px;
    cursor: pointer; font-weight: 500;
  }
  button:hover { background: rgba(255, 255, 255, 0.16); }
  button.primary { background: #f4f5f8; color: #0b0b12; border-color: #f4f5f8; }
</style>
</head>
<body>
  <div class="card">
    <div class="logo">M</div>
    <h1>Muse 360</h1>
    <p id="status" class="status">${safeStatus}</p>
    <div id="bar" class="bar"></div>
    <pre id="error" class="error-box"></pre>
    <div id="actions" class="actions">
      <button class="primary" onclick="window.museDesktop?.restartServer()">Retry</button>
      <button onclick="window.museDesktop?.openLogs()">View logs</button>
      <button onclick="window.museDesktop?.openDataFolder()">Data folder</button>
    </div>
  </div>
  <script>
    window.__setMuseSplashStatus = (msg) => {
      document.getElementById('status').textContent = msg;
      document.getElementById('bar').style.display = 'block';
      document.getElementById('error').style.display = 'none';
      document.getElementById('actions').style.display = 'none';
    };
    window.__setMuseSplashError = (msg) => {
      document.getElementById('status').textContent = 'Muse 360 could not start';
      document.getElementById('bar').style.display = 'none';
      const el = document.getElementById('error');
      el.textContent = msg;
      el.style.display = 'block';
      document.getElementById('actions').style.display = 'flex';
    };
  </script>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
