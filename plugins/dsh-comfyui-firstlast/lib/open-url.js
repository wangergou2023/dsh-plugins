// 在系统默认浏览器里打开工作台页面。
// 两层原因：① DSH 桌面端的 setWindowOpenHandler 对非 https 一律 deny，
// 页面里 window.open / target=_blank 全部静默失效；② 面板跑在 dsh-app://app 里，
// location.origin 不是 http 地址，客户端拼不出能在浏览器打开的 URL。
// 所以客户端只上报 path，由本模块解析出真实 http 地址再调起浏览器。
// 地址来源优先级：webApp 服务的 getAdvertisedUrl() → DSH_WEB_URL → 请求 Host 头。
import { spawn } from 'node:child_process';

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;

function trimBase(value) {
  const text = String(value || '').trim();
  return /^https?:\/\//i.test(text) ? text.replace(/\/+$/, '') : '';
}

export function webBase() {
  const fromEnv = trimBase(process.env.DSH_WEB_URL);
  if (fromEnv) return fromEnv;
  const port = String(process.env.DSH_WEB_PORT || process.env.PORT || '').trim();
  if (/^\d{1,5}$/.test(port)) return 'http://127.0.0.1:' + port;
  return '';
}

function baseFromHostCtx(hostCtx) {
  try {
    if (!hostCtx || typeof hostCtx.get !== 'function') return '';
    const app = hostCtx.get('webApp');
    if (!app || typeof app.getAdvertisedUrl !== 'function') return '';
    return trimBase(app.getAdvertisedUrl());
  } catch {
    return '';
  }
}

// dsh-app:// 场景下 Host 头就是 "app"，不能直接用；只有本机 host 才认
function baseFromRequest(request) {
  const host = String((request && request.headers && request.headers.host) || '').trim();
  if (LOCAL_HOST.test(host) && /:\d{1,5}$/.test(host)) return 'http://' + host;
  return '';
}

// 把客户端给的东西归一化成"能在浏览器打开的本机 http 地址"，不合法返回 ''
export function resolveLocalUrl(raw, baseOverride) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const base = trimBase(baseOverride) || webBase();
  if (value.startsWith('/')) return base ? base + value : '';
  let parsed;
  try { parsed = new URL(value); } catch { return ''; }
  if (parsed.protocol === 'dsh-app:') {
    // dsh-app://app/api/xxx/studio → http://127.0.0.1:<port>/api/xxx/studio
    return base ? base + parsed.pathname + parsed.search : '';
  }
  if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOCAL_HOST.test(parsed.host)) {
    return parsed.href;
  }
  return '';
}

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

export function registerOpenRoute(webServer, base, disposers, hostCtx) {
  disposers.push(webServer.register({
    kind: 'exact',
    path: base + '/open',
    handler: async (request, response) => {
      if (request.method !== 'POST') return reply(response, 405, { error: 'POST only' });
      let raw = '';
      try { for await (const chunk of request) raw += chunk; } catch { /* 忽略读流失败 */ }
      let payload = {};
      try { payload = JSON.parse(raw || '{}') || {}; } catch { /* 忽略坏 JSON */ }
      const resolvedBase = baseFromHostCtx(hostCtx) || webBase() || baseFromRequest(request);
      const url = resolveLocalUrl(payload.path || payload.url || '', resolvedBase);
      if (!url) return reply(response, 400, { ok: false, url: '', error: 'bad_path', base: resolvedBase });
      try {
        openInSystemBrowser(url);
        reply(response, 200, { ok: true, url });
      } catch (error) {
        // 调起失败也把正确地址回给页面，让它退回复制
        reply(response, 200, { ok: false, url, error: String((error && error.message) || error) });
      }
    },
  }));
}
