// Tg-File: 基于 Cloudflare Workers 的 Telegram 文件服务（分片版）
// 环境变量:
//   BOTID  - Telegram Bot Token（完整 token，形如 123456789:AAE...，必须含冒号）
//   CHATID - 接收文件的聊天 ID（个人/群组/频道，如 123456789 或 -1001234567890）
//   TG_API - (可选) 自建 Bot API Server 地址，默认 https://api.telegram.org
//
// 分片方案：
//   - 单文件 <= CHUNK_SIZE(16MB)：直接 sendDocument，返回 file_id 直链
//   - 单文件 > CHUNK_SIZE：客户端切 16MB 分片逐个上传（/upload-chunk），
//     再由 /complete 把分片 file_id 清单(manifest)作为文件存入 Telegram，
//     返回 manifest 的 file_id；下载时流式按序拼接全部分片
//   - 16MB 分片同时低于 Telegram Bot API 上传 50MB / 下载 20MB 限制，
//     也低于 Cloudflare 单请求 100MB 限制，因此免费计划即可完整支持 1GB

const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB
const CHUNK_SIZE = 16 * 1024 * 1024; // 16 MB（必须 < 20MB，受 Bot API getFile 下载限制）
const MANIFEST_MAGIC = 'tgfile';
const MANIFEST_CHECK_MAX = 256 * 1024; // 小于该体积的文件尝试按 manifest 解析
const DEFAULT_API = 'https://api.telegram.org';

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function textResponse(text, status = 200) {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

function apiBase(env) {
  return env.TG_API || DEFAULT_API;
}

// 判断是否为图片（按扩展名）
function isImage(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico'].includes(ext);
}

// 生成 Markdown 格式：图片用 ![image](url)，其他用 [文件名](url)
function mdLink(name, url) {
  const label = String(name).replace(/([\\[\]])/g, '\\$1');
  if (isImage(name)) {
    return `![image](${url})`;
  }
  return `[${label}](${url})`;
}

// 校验上传认证（AUTHKEY 未设置时不启用认证）
function checkAuth(request, env) {
  if (!env.AUTHKEY) return null;
  const key = request.headers.get('x-auth-key') || '';
  if (key === env.AUTHKEY) return null;
  return jsonResponse({ ok: false, error: '认证失败：密钥错误或缺失' }, 401);
}

// 校验环境变量，返回错误 Response 或 null
function checkEnv(env) {
  const { BOTID, CHATID } = env;
  if (!BOTID || !CHATID) {
    return jsonResponse(
      { ok: false, error: '请先在 Cloudflare Workers 设置环境变量 BOTID（完整 Bot Token）和 CHATID（聊天 ID）' },
      500
    );
  }
  if (!BOTID.includes(':')) {
    return jsonResponse(
      { ok: false, error: 'BOTID 格式错误：必须是完整 Bot Token（形如 123456789:AAE-xxx，含冒号后的部分），而不是纯数字 ID。请到 @BotFather 获取。' },
      500
    );
  }
  return null;
}

// 统一调用 Telegram API 并解析 JSON
async function tgCall(env, method, init) {
  const url = `${apiBase(env)}/bot${env.BOTID}/${method}`;
  const res = await fetch(url, init);
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error(`Telegram API 返回异常 (HTTP ${res.status})`);
  }
  if (!data.ok) {
    let desc = data.description || '未知错误';
    if (desc === 'Not Found') {
      desc += '（通常是 BOTID 配置错误：必须使用完整 Bot Token，形如 123456789:AAE-xxx，而非纯数字 ID）';
    } else if (desc.toLowerCase().includes('chat not found')) {
      desc += '（CHATID 无法访问：私聊请先向你的 Bot 发送 /start；群组/频道请先将 Bot 拉入。CHATID 可向 @userinfobot 发消息查询，超级群/频道 ID 形如 -100xxxxxxxxxx，注意负号和前缀不能少）';
    } else if (desc.toLowerCase().includes("bot can't initiate conversation")) {
      desc += '（Telegram 规定 Bot 不能主动发起对话：请在 Telegram 中打开你的 Bot，点击 Start 按钮或发送 /start，然后重新上传）';
    }
    throw new Error('Telegram API 错误: ' + desc);
  }
  return data.result;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return indexPage();
      }
      if (request.method === 'POST' && url.pathname === '/auth') {
        return handleAuth(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/upload') {
        return handleUpload(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/upload-chunk') {
        return handleUploadChunk(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/complete') {
        return handleComplete(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/check') {
        return handleCheck(request, env);
      }
      if (request.method === 'GET' && url.pathname.startsWith('/f/')) {
        return handleDownload(request, env, url);
      }
      return textResponse('Not Found', 404);
    } catch (err) {
      return textResponse('Server Error: ' + (err && err.message ? err.message : err), 500);
    }
  },
};

// ---------- 认证 ----------

async function handleAuth(request, env) {
  let key = '';
  try {
    const body = await request.json();
    if (typeof body.key === 'string') key = body.key;
  } catch (e) {
    // 空 body 按空密钥处理
  }
  if (!env.AUTHKEY) {
    return jsonResponse({ ok: true, required: false });
  }
  if (key === env.AUTHKEY) {
    return jsonResponse({ ok: true, required: true });
  }
  return jsonResponse({ ok: false, required: true, error: '密钥错误，请重新输入' }, 401);
}

// ---------- 配置诊断 ----------

async function handleCheck(request, env) {
  const { BOTID, CHATID } = env;
  const out = { ok: true, bot: null, chat: null, auth: { enabled: !!env.AUTHKEY }, errors: [] };

  if (!BOTID || !BOTID.includes(':')) {
    out.ok = false;
    out.errors.push('BOTID 未设置或格式错误：必须是完整 Bot Token（形如 123456789:AAE-xxx），请到 @BotFather 获取');
  } else {
    try {
      const me = await tgCall(env, 'getMe');
      out.bot = { id: me.id, username: me.username, first_name: me.first_name };
    } catch (err) {
      out.ok = false;
      out.errors.push(err.message);
    }
  }

  if (!CHATID) {
    out.ok = false;
    out.errors.push('CHATID 未设置：可向 @userinfobot 发消息查询（群组/频道 ID 为负数，形如 -100xxxxxxxxxx）');
  } else if (BOTID && BOTID.includes(':')) {
    try {
      const chat = await tgCall(env, `getChat?chat_id=${encodeURIComponent(String(CHATID))}`);
      out.chat = { id: chat.id, type: chat.type, title: chat.title || chat.first_name || chat.username || '' };
    } catch (err) {
      out.ok = false;
      out.errors.push(err.message);
    }
  }

  return jsonResponse(out, out.ok ? 200 : 500);
}

// ---------- 单文件直传（<= 16MB） ----------

async function handleUpload(request, env) {
  const authErr = checkAuth(request, env);
  if (authErr) return authErr;

  const envErr = checkEnv(env);
  if (envErr) return envErr;

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > CHUNK_SIZE + 1024 * 1024) {
    return jsonResponse(
      { ok: false, error: `单文件直传最大 ${CHUNK_SIZE / 1024 / 1024}MB，更大文件请使用分片上传（/upload-chunk + /complete，网页端自动完成）` },
      413
    );
  }

  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') {
    return jsonResponse({ ok: false, error: '缺少文件，请使用 multipart 表单字段 "file" 上传' }, 400);
  }
  if (file.size > MAX_FILE_SIZE) {
    return jsonResponse({ ok: false, error: '文件超过 1GB 限制，不允许上传' }, 413);
  }
  if (file.size > CHUNK_SIZE) {
    return jsonResponse(
      { ok: false, error: `单文件直传最大 ${CHUNK_SIZE / 1024 / 1024}MB，更大文件请使用分片上传（/upload-chunk + /complete，网页端自动完成）` },
      413
    );
  }

  const filename = file.name || 'file';

  let result;
  try {
    const tgForm = new FormData();
    tgForm.append('chat_id', String(env.CHATID));
    tgForm.append('document', file, filename);
    result = await tgCall(env, 'sendDocument', { method: 'POST', body: tgForm });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 502);
  }

  const doc = result && result.document;
  if (!doc || !doc.file_id) {
    return jsonResponse({ ok: false, error: '未能从 Telegram 响应中获取 file_id' }, 502);
  }

  const origin = new URL(request.url).origin;
  const url = `${origin}/f/${encodeURIComponent(doc.file_id)}`;
  const urlWithName = `${url}?name=${encodeURIComponent(filename)}`;
  return jsonResponse({
    ok: true,
    name: filename,
    size: file.size,
    file_id: doc.file_id,
    url,
    markdown: mdLink(filename, urlWithName),
  });
}

// ---------- 分片上传（单片 <= 16MB） ----------

async function handleUploadChunk(request, env) {
  const authErr = checkAuth(request, env);
  if (authErr) return authErr;

  const envErr = checkEnv(env);
  if (envErr) return envErr;

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > CHUNK_SIZE + 1024 * 1024) {
    return jsonResponse({ ok: false, error: `分片最大 ${CHUNK_SIZE / 1024 / 1024}MB` }, 413);
  }

  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') {
    return jsonResponse({ ok: false, error: '缺少文件，请使用 multipart 表单字段 "file" 上传分片' }, 400);
  }
  if (file.size > CHUNK_SIZE) {
    return jsonResponse({ ok: false, error: `分片最大 ${CHUNK_SIZE / 1024 / 1024}MB` }, 413);
  }

  const filename = file.name || 'part';

  let result;
  try {
    const tgForm = new FormData();
    tgForm.append('chat_id', String(env.CHATID));
    tgForm.append('document', file, filename);
    result = await tgCall(env, 'sendDocument', { method: 'POST', body: tgForm });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 502);
  }

  const doc = result && result.document;
  if (!doc || !doc.file_id) {
    return jsonResponse({ ok: false, error: '未能从 Telegram 响应中获取 file_id' }, 502);
  }

  return jsonResponse({ ok: true, file_id: doc.file_id, size: file.size });
}

// ---------- 分片合并：生成 manifest ----------

async function handleComplete(request, env) {
  const authErr = checkAuth(request, env);
  if (authErr) return authErr;

  const envErr = checkEnv(env);
  if (envErr) return envErr;

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: '请求体必须是 JSON' }, 400);
  }

  const name = typeof body.name === 'string' && body.name ? body.name : 'file';
  const size = Number(body.size || 0);
  const mime = typeof body.mime === 'string' ? body.mime : 'application/octet-stream';
  const chunks = body.chunks;

  if (!Array.isArray(chunks) || chunks.length === 0) {
    return jsonResponse({ ok: false, error: 'chunks 必须为非空数组' }, 400);
  }
  if (chunks.some((c) => typeof c !== 'string' || !c)) {
    return jsonResponse({ ok: false, error: 'chunks 中存在非法 file_id' }, 400);
  }
  if (!Number.isFinite(size) || size <= 0 || size > MAX_FILE_SIZE) {
    return jsonResponse({ ok: false, error: '文件超过 1GB 限制，不允许上传' }, 413);
  }
  const expected = Math.ceil(size / CHUNK_SIZE);
  if (chunks.length !== expected) {
    return jsonResponse(
      { ok: false, error: `分片数量不匹配：文件大小应拆为 ${expected} 片，实际收到 ${chunks.length} 片` },
      400
    );
  }

  const manifest = {
    t: MANIFEST_MAGIC,
    v: 1,
    name,
    size,
    mime,
    chunks,
  };

  let result;
  try {
    const blob = new Blob([JSON.stringify(manifest)], { type: 'application/json' });
    const tgForm = new FormData();
    tgForm.append('chat_id', String(env.CHATID));
    tgForm.append('document', blob, 'tgfile.manifest');
    result = await tgCall(env, 'sendDocument', { method: 'POST', body: tgForm });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 502);
  }

  const doc = result && result.document;
  if (!doc || !doc.file_id) {
    return jsonResponse({ ok: false, error: '未能从 Telegram 响应中获取 manifest file_id' }, 502);
  }

  const origin = new URL(request.url).origin;
  const url = `${origin}/f/${encodeURIComponent(doc.file_id)}`;
  const urlWithName = `${url}?name=${encodeURIComponent(name)}`;
  return jsonResponse({
    ok: true,
    name,
    size,
    chunks: chunks.length,
    file_id: doc.file_id,
    url,
    markdown: mdLink(name, urlWithName),
  });
}

// ---------- 下载：单文件直出 / manifest 分片流式拼接 ----------

async function handleDownload(request, env, url) {
  const { BOTID } = env;
  if (!BOTID) {
    return textResponse('请先设置环境变量 BOTID', 500);
  }
  if (!BOTID.includes(':')) {
    return textResponse('BOTID 格式错误：必须是完整 Bot Token（形如 123456789:AAE-xxx）', 500);
  }

  const fileId = decodeURIComponent(url.pathname.slice(3));
  if (!fileId) {
    return textResponse('缺少 file_id', 400);
  }

  const api = apiBase(env);

  // file_path 有效期约 1 小时，每次下载前重新获取
  const infoRes = await fetch(`${api}/bot${BOTID}/getFile?file_id=${encodeURIComponent(fileId)}`);
  let info;
  try {
    info = await infoRes.json();
  } catch (e) {
    return textResponse('Telegram API 返回异常', 502);
  }
  if (!info.ok || !info.result || !info.result.file_path) {
    return textResponse('获取文件信息失败: ' + (info.description || '文件可能已被删除或过期'), 404);
  }

  const filePath = info.result.file_path;
  const fileSize = Number(info.result.file_size || 0);
  const fileUrl = `${api}/file/bot${BOTID}/${filePath}`;
  const queryName = url.searchParams.get('name');

  // 小文件：先整体取回，尝试按 manifest 解析
  if (fileSize > 0 && fileSize <= MANIFEST_CHECK_MAX) {
    const buf = await (await fetch(fileUrl)).arrayBuffer();
    try {
      const m = JSON.parse(new TextDecoder().decode(buf));
      if (m && m.t === MANIFEST_MAGIC && Array.isArray(m.chunks) && m.chunks.length > 0 && Number(m.size) > 0) {
        return serveManifest(m, env);
      }
    } catch (e) {
      // 非 manifest，按普通文件返回
    }
    // 普通小文件：直接返回已缓存内容
    const headers = new Headers();
    headers.set('content-type', guessType(filePath));
    headers.set('content-length', String(buf.byteLength));
    if (queryName) {
      headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(queryName)}`);
    }
    return new Response(buf, { status: 200, headers });
  }

  // 大文件：流式代理
  const dlRes = await fetch(fileUrl);
  if (!dlRes.ok) {
    return textResponse(`下载文件失败 (HTTP ${dlRes.status})`, 502);
  }
  const headers = new Headers(dlRes.headers);
  headers.delete('content-encoding');
  headers.set('accept-ranges', 'none');
  if (queryName) {
    headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(queryName)}`);
  }
  return new Response(dlRes.body, { status: 200, headers });
}

// 按 manifest 顺序流式拉取全部分片并拼接返回
async function serveManifest(m, env) {
  const { BOTID } = env;
  const api = apiBase(env);
  const name = typeof m.name === 'string' && m.name ? m.name : 'file';
  const size = Number(m.size);
  const mime = typeof m.mime === 'string' && m.mime ? m.mime : 'application/octet-stream';

  const stream = new ReadableStream({
    async start(controller) {
      try {
        for (let i = 0; i < m.chunks.length; i++) {
          const info = await (
            await fetch(`${api}/bot${BOTID}/getFile?file_id=${encodeURIComponent(m.chunks[i])}`)
          ).json();
          if (!info.ok || !info.result || !info.result.file_path) {
            throw new Error(`分片 ${i + 1}/${m.chunks.length} 获取失败: ` + (info.description || ''));
          }
          const res = await fetch(`${api}/file/bot${BOTID}/${info.result.file_path}`);
          if (!res.ok || !res.body) {
            throw new Error(`分片 ${i + 1}/${m.chunks.length} 下载失败 (HTTP ${res.status})`);
          }
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  const headers = new Headers();
  headers.set('content-type', mime);
  headers.set('content-length', String(size));
  headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  headers.set('accept-ranges', 'none');
  return new Response(stream, { status: 200, headers });
}

function guessType(filePath) {
  const ext = (filePath.split('.').pop() || '').toLowerCase();
  const map = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    pdf: 'application/pdf', txt: 'text/plain', json: 'application/json', zip: 'application/zip',
    mp4: 'video/mp4', mp3: 'audio/mpeg', mkv: 'video/x-matroska',
  };
  return map[ext] || 'application/octet-stream';
}

// ---------- 上传页面 ----------

function indexPage() {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Tg-File - Telegram 文件服务</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    background: #0f172a; color: #e2e8f0; min-height: 100vh;
    display: flex; align-items: center; justify-content: center; padding: 24px;
  }
  .card {
    width: 100%; max-width: 560px; background: #1e293b; border-radius: 16px;
    padding: 40px 32px; box-shadow: 0 8px 32px rgba(0,0,0,.4);
  }
  h1 { font-size: 22px; margin-bottom: 8px; color: #38bdf8; }
  .sub { font-size: 13px; color: #94a3b8; margin-bottom: 24px; }
  #drop {
    border: 2px dashed #475569; border-radius: 12px; padding: 40px 20px;
    text-align: center; cursor: pointer; transition: all .2s;
  }
  #drop.drag { border-color: #38bdf8; background: rgba(56,189,248,.08); }
  #drop .icon { font-size: 40px; margin-bottom: 12px; }
  #drop p { font-size: 14px; color: #94a3b8; }
  #drop .hint { font-size: 12px; color: #64748b; margin-top: 6px; }
  #progressWrap { display: none; margin-top: 20px; }
  .bar { height: 8px; background: #334155; border-radius: 4px; overflow: hidden; }
  .bar > div { height: 100%; width: 0; background: #38bdf8; transition: width .2s; }
  .meta { display: flex; justify-content: space-between; font-size: 12px; color: #94a3b8; margin-top: 8px; }
  #result { display: none; margin-top: 20px; }
  .link-box { display: flex; gap: 8px; margin-top: 8px; }
  .link-box input {
    flex: 1; background: #0f172a; border: 1px solid #334155; border-radius: 8px;
    padding: 10px 12px; color: #38bdf8; font-size: 13px; outline: none;
  }
  button {
    background: #38bdf8; color: #0f172a; border: none; border-radius: 8px;
    padding: 10px 18px; font-size: 13px; font-weight: 600; cursor: pointer;
  }
  button:hover { background: #7dd3fc; }
  #msg { margin-top: 16px; font-size: 13px; display: none; padding: 10px 12px; border-radius: 8px; word-break: break-all; }
  #msg.err { display: block; background: rgba(239,68,68,.12); color: #fca5a5; }
  #msg.ok { display: block; background: rgba(34,197,94,.12); color: #86efac; }
  .file-info { font-size: 12px; color: #94a3b8; margin-top: 12px; }
  .row-label { font-size: 12px; color: #64748b; margin-top: 10px; }
</style>
</head>
<body>
<div class="card">
  <h1>Tg-File</h1>
  <div class="sub">上传文件到 Telegram，获取直链下载 &middot; 最大 1GB &middot; 超过 16MB 自动分片 &middot; <a href="/check" style="color:#64748b;">配置检查</a></div>
  <div id="lockHint" style="display:none; font-size:12px; color:#64748b; margin-bottom:12px;">&#128274; 已启用上传认证</div>
  <div id="drop">
    <div class="icon">&#128230;</div>
    <p>点击选择文件，或将文件拖拽到此处</p>
    <div class="hint">也可直接 Ctrl+V 粘贴截图或复制好的文件 · 单个文件最大 1GB，超出将拒绝上传</div>
    <input type="file" id="fileInput" hidden>
  </div>
  <div id="progressWrap">
    <div class="bar"><div id="barFill"></div></div>
    <div class="meta"><span id="status">0%</span><span id="speed"></span></div>
  </div>
  <div id="msg"></div>
  <div id="result">
    <div class="file-info" id="fileInfo"></div>
    <div class="row-label">直链</div>
    <div class="link-box">
      <input type="text" id="link" readonly>
      <button id="copyBtn">复制</button>
    </div>
    <div class="row-label">Markdown</div>
    <div class="link-box">
      <input type="text" id="mdLink" readonly>
      <button id="mdCopyBtn">复制</button>
    </div>
    <div style="margin-top: 12px;"><a id="openLink" href="#" target="_blank" style="color:#38bdf8;font-size:13px;">打开下载链接 &rarr;</a></div>
  </div>
</div>
<div id="authModal" style="display:none; position:fixed; inset:0; background:rgba(2,6,23,.85); z-index:10; align-items:center; justify-content:center; padding:24px;">
  <div style="background:#1e293b; border-radius:16px; padding:32px; width:100%; max-width:360px;">
    <h2 style="font-size:16px; color:#38bdf8; margin-bottom:8px;">&#128274; 需要认证</h2>
    <p style="font-size:12px; color:#94a3b8; margin-bottom:16px;">请输入访问密钥，验证通过后才能上传文件</p>
    <input type="password" id="authInput" placeholder="访问密钥" autocomplete="off"
      style="width:100%; background:#0f172a; border:1px solid #334155; border-radius:8px; padding:10px 12px; color:#e2e8f0; font-size:13px; outline:none; margin-bottom:8px;">
    <div id="authMsg" style="font-size:12px; color:#fca5a5; min-height:16px; margin-bottom:8px;"></div>
    <button id="authBtn" style="width:100%;">验证并继续</button>
  </div>
</div>
<script>
(function () {
  var MAX = 1024 * 1024 * 1024;       // 1GB
  var CHUNK = 16 * 1024 * 1024;       // 16MB，与 Worker 端保持一致
  var authModal = document.getElementById('authModal');
  var authInput = document.getElementById('authInput');
  var authMsg = document.getElementById('authMsg');
  var authBtn = document.getElementById('authBtn');
  var authKey = localStorage.getItem('tgfile_auth_key') || '';
  var authed = !authKey; // 未启用认证时默认放行，启用时待验证

  function showModal(text) {
    if (text) authMsg.textContent = text; else authMsg.textContent = '';
    authModal.style.display = 'flex';
    setTimeout(function () { authInput.focus(); }, 50);
  }

  function hideModal() {
    authModal.style.display = 'none';
  }

  function verify(key) {
    fetch('/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: key || '' })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.ok) {
        authKey = key || '';
        authed = true;
        if (key) localStorage.setItem('tgfile_auth_key', key);
        else localStorage.removeItem('tgfile_auth_key');
        hideModal();
        if (d.required) document.getElementById('lockHint').style.display = 'block';
      } else {
        authed = false;
        showModal(d.error || '密钥错误，请重新输入');
      }
    }).catch(function () {
      showModal('网络错误，无法验证密钥');
    });
  }

  // 首次打开：验证已存的密钥（或弹出认证框）
  verify(authKey);

  function submitAuth() {
    var v = authInput.value.trim();
    if (!v) { authMsg.textContent = '请输入密钥'; return; }
    authBtn.disabled = true;
    verify(v);
    setTimeout(function () { authBtn.disabled = false; }, 500);
  }
  authBtn.addEventListener('click', submitAuth);
  authInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') submitAuth();
  });

  // 认证失效（401）：清除本地密钥并重新弹出认证框
  function onAuthFail() {
    localStorage.removeItem('tgfile_auth_key');
    authKey = '';
    authed = false;
    authInput.value = '';
    showModal('认证已失效，请重新输入密钥');
  }

  function authHeaders(h) {
    h = h || {};
    if (authKey) h['X-Auth-Key'] = authKey;
    return h;
  }

  var drop = document.getElementById('drop');
  var input = document.getElementById('fileInput');
  var progressWrap = document.getElementById('progressWrap');
  var barFill = document.getElementById('barFill');
  var statusEl = document.getElementById('status');
  var speed = document.getElementById('speed');
  var msg = document.getElementById('msg');
  var result = document.getElementById('result');
  var link = document.getElementById('link');
  var openLink = document.getElementById('openLink');
  var fileInfo = document.getElementById('fileInfo');

  drop.addEventListener('click', function () { input.click(); });
  ['dragenter', 'dragover'].forEach(function (e) {
    drop.addEventListener(e, function (ev) { ev.preventDefault(); drop.classList.add('drag'); });
  });
  ['dragleave', 'drop'].forEach(function (e) {
    drop.addEventListener(e, function (ev) { ev.preventDefault(); drop.classList.remove('drag'); });
  });
  drop.addEventListener('drop', function (ev) {
    if (ev.dataTransfer.files.length) upload(ev.dataTransfer.files[0]);
  });
  input.addEventListener('change', function () {
    if (input.files.length) upload(input.files[0]);
  });

  // 粘贴支持：Ctrl+V 粘贴截图（剪贴板为图片数据）或复制好的文件
  document.addEventListener('paste', function (ev) {
    var cd = ev.clipboardData;
    if (!cd) return;

    // 1) 剪贴板中有文件（在文件管理器复制文件后粘贴）
    if (cd.files && cd.files.length) {
      ev.preventDefault();
      upload(cd.files[0]);
      return;
    }

    // 2) 剪贴板中是图片数据（截图等）
    var items = cd.items;
    if (!items) return;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.kind === 'file' && item.type && item.type.indexOf('image/') === 0) {
        var blob = item.getAsFile();
        if (!blob) continue;
        ev.preventDefault();
        // 无文件名，根据 MIME 自动生成，保证扩展名正确
        var ext = (item.type.split('/')[1] || 'png').replace(/^jpeg$/, 'jpg');
        var name = 'paste-' + Date.now() + '.' + ext;
        var f = new File([blob], name, { type: item.type, lastModified: Date.now() });
        upload(f);
        return;
      }
    }
  });

  function fmtSize(n) {
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(2) + ' KB';
    return n + ' B';
  }

  function isImageName(name) {
    var ext = String(name || '').split('.').pop().toLowerCase();
    return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico'].indexOf(ext) !== -1;
  }

  function showMsg(text, type) {
    msg.textContent = text;
    msg.className = type;
  }

  function setProgress(loaded, total, text) {
    var p = Math.floor(loaded / total * 100);
    barFill.style.width = p + '%';
    statusEl.textContent = text || (p + '%');
  }

  function finish(data) {
    progressWrap.style.display = 'none';
    showMsg('上传成功', 'ok');
    fileInfo.textContent = data.name + ' (' + fmtSize(data.size) + ')' +
      (data.chunks ? ' · ' + data.chunks + ' 个分片' : '');
    link.value = data.url + '?name=' + encodeURIComponent(data.name);
    openLink.href = link.value;
    document.getElementById('mdLink').value = data.markdown ||
      (isImageName(data.name)
        ? '![image](' + link.value + ')'
        : '[' + data.name + '](' + link.value + ')');
    result.style.display = 'block';
  }

  function fail(text) {
    progressWrap.style.display = 'none';
    showMsg(text, 'err');
  }

  function upload(file) {
    if (file.size > MAX) {
      showMsg('文件 ' + fmtSize(file.size) + ' 超过 1GB 限制，不允许上传', 'err');
      return;
    }
    msg.className = ''; result.style.display = 'none';
    progressWrap.style.display = 'block';
    barFill.style.width = '0%'; statusEl.textContent = '0%';
    speed.textContent = fmtSize(file.size);
    if (file.size <= CHUNK) {
      uploadSingle(file);
    } else {
      uploadChunked(file);
    }
  }

  // ---- 小文件：单请求直传 ----
  function uploadSingle(file) {
    var fd = new FormData();
    fd.append('file', file, file.name);
    var xhr = new XMLHttpRequest();
    var start = Date.now();
    xhr.upload.onprogress = function (e) {
      if (e.lengthComputable) {
        setProgress(e.loaded, e.total);
        var secs = (Date.now() - start) / 1000;
        if (secs > 0.5) speed.textContent = fmtSize(e.loaded / secs) + '/s';
      }
    };
    xhr.onload = function () {
      progressWrap.style.display = 'none';
      if (xhr.status === 401) { onAuthFail(); return; }
      var data;
      try { data = JSON.parse(xhr.responseText); } catch (e) {}
      if (xhr.status === 200 && data && data.ok) finish(data);
      else fail((data && data.error) || ('上传失败 (HTTP ' + xhr.status + ')'));
    };
    xhr.onerror = function () { fail('网络错误，上传失败'); };
    xhr.open('POST', '/upload');
    if (authKey) xhr.setRequestHeader('X-Auth-Key', authKey);
    xhr.send(fd);
  }

  // ---- 大文件：16MB 分片上传 + 合并 ----
  function uploadChunked(file) {
    var total = Math.ceil(file.size / CHUNK);
    var ids = [];
    var uploadedBytes = 0;
    var start = Date.now();

    function next(i) {
      if (i >= total) {
        setProgress(1, 1, '正在合并分片...');
        fetch('/complete', {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({
            name: file.name || 'file',
            size: file.size,
            mime: file.type || 'application/octet-stream',
            chunks: ids
          })
        }).then(function (r) {
          if (r.status === 401) { progressWrap.style.display = 'none'; onAuthFail(); return null; }
          return r.json();
        }).then(function (data) {
          if (!data) return;
          if (data.ok) finish(data);
          else fail(data.error || '合并分片失败');
        }).catch(function () { fail('合并分片失败：网络错误'); });
        return;
      }
      var from = i * CHUNK;
      var to = Math.min(from + CHUNK, file.size);
      var blob = file.slice(from, to);
      var fd = new FormData();
      fd.append('file', blob, 'part-' + ('00000' + i).slice(-5));
      var xhr = new XMLHttpRequest();
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable) {
          var done = uploadedBytes + e.loaded;
          setProgress(done, file.size, '分片 ' + (i + 1) + '/' + total + ' · ' + Math.floor(done / file.size * 100) + '%');
          var secs = (Date.now() - start) / 1000;
          if (secs > 0.5) speed.textContent = fmtSize(done / secs) + '/s';
        }
      };
      xhr.onload = function () {
        var data;
        try { data = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status === 401) {
          progressWrap.style.display = 'none';
          onAuthFail();
          return;
        }
        if (xhr.status === 200 && data && data.ok) {
          ids.push(data.file_id);
          uploadedBytes += blob.size;
          next(i + 1);
        } else {
          fail((data && data.error) || ('分片 ' + (i + 1) + ' 上传失败 (HTTP ' + xhr.status + ')'));
        }
      };
      xhr.onerror = function () { fail('网络错误，分片 ' + (i + 1) + ' 上传失败'); };
      xhr.open('POST', '/upload-chunk');
      if (authKey) xhr.setRequestHeader('X-Auth-Key', authKey);
      xhr.send(fd);
    }
    next(0);
  }

  function bindCopy(btnId, inputId) {
    document.getElementById(btnId).addEventListener('click', function () {
      var el = document.getElementById(inputId);
      el.select();
      navigator.clipboard.writeText(el.value).then(function () {
        var b = document.getElementById(btnId);
        b.textContent = '已复制';
        setTimeout(function () { b.textContent = '复制'; }, 1500);
      });
    });
  }
  bindCopy('copyBtn', 'link');
  bindCopy('mdCopyBtn', 'mdLink');
})();
</script>
</body>
</html>`;
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}
