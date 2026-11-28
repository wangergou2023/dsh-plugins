// 在系统默认浏览器里打开工作台页面。
// 为什么要服务端做：DSH 桌面端的 setWindowOpenHandler 对非 https 一律 deny，
// 页面里 window.open / target=_blank 全部静默失效，只有主进程能调起浏览器。
import { spawn } from 'node:child_process';

const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?(\/|$)/i;

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

export function openInSystemBrowser(url) {
  if (process.platform === 'win32') {
    // 第一个参数是窗口标题，必须占位，否则带引号的 URL 会被当成标题
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  const bin = process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(bin, [url], { detached: true, stdio: 'ignore' }).unref();
}

export function registerOpenRoute(webServer, base, disposers) {
  disposers.push(webServer.register({
    kind: 'exact',
    path: base + '/open',
    handler: async (request, response) => {
      if (request.method !== 'POST') return reply(response, 405, { error: 'POST only' });
      let raw = '';
      try { for await (const chunk of request) raw += chunk; } catch { /* 忽略读流失败 */ }
      let url = '';
      try { url = String(JSON.parse(raw || '{}').url || ''); } catch { /* 忽略坏 JSON */ }
      if (!LOCAL_URL.test(url)) return reply(response, 400, { ok: false, error: 'bad_url' });
      try {
        openInSystemBrowser(url);
        reply(response, 200, { ok: true, url });
      } catch (error) {
        reply(response, 500, { ok: false, error: String((error && error.message) || error) });
      }
    },
  }));
}
