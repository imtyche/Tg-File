// Tg-File: 基于 Cloudflare Workers 的 Telegram 文件服务
// 环境变量:
//   BOTID  - Telegram Bot Token（完整 token，形如 123456789:AAE...）
//   CHATID - 接收文件的聊天 ID（个人/群组/频道，如 123456789 或 -1001234567890）
//   TG_API - (可选) 自建 Bot API Server 地址，默认 https://api.telegram.org

const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return indexPage();
      }
      if (request.method === 'POST' && url.pathname === '/upload') {
        return handleUpload(request, env);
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

async function handleUpload(request, env) {
  const { BOTID, CHATID } = env;
  if (!BOTID || !CHATID) {
    return jsonResponse(
      { ok: false, error: '请先在 Cloudflare Workers 设置环境变量 BOTID（Bot Token）和 CHATID（聊天 ID）' },
      500
    );
  }

  // 先根据 Content-Length 快速拦截超大文件
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_FILE_SIZE + 1024 * 1024) {
    return jsonResponse({ ok: false, error: '文件超过 1GB 限制，不允许上传' }, 413);
  }

  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') {
    return jsonResponse({ ok: false, error: '缺少文件，请使用 multipart 表单字段 "file" 上传' }, 400);
  }

  if (file.size > MAX_FILE_SIZE) {
    return jsonResponse({ ok: false, error: '文件超过 1GB 限制，不允许上传' }, 413);
  }

  const filename = file.name || 'file';
  const api = env.TG_API || DEFAULT_API;

  const tgForm = new FormData();
  tgForm.append('chat_id', String(CHATID));
  tgForm.append('document', file, filename);

  let tgRes;
  try {
    tgRes = await fetch(`${api}/bot${BOTID}/sendDocument`, {
      method: 'POST',
      body: tgForm,
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: '请求 Telegram API 失败: ' + err.message }, 502);
  }

  let tgData;
  try {
    tgData = await tgRes.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: `Telegram API 返回异常 (HTTP ${tgRes.status})` }, 502);
  }

  if (!tgData.ok) {
    return jsonResponse({ ok: false, error: 'Telegram API 错误: ' + (tgData.description || '未知错误') }, 502);
  }

  const doc = tgData.result && tgData.result.document;
  if (!doc || !doc.file_id) {
    return jsonResponse({ ok: false, error: '未能从 Telegram 响应中获取 file_id' }, 502);
  }

  const origin = new URL(request.url).origin;
  return jsonResponse({
    ok: true,
    name: filename,
    size: file.size,
    file_id: doc.file_id,
    url: `${origin}/f/${encodeURIComponent(doc.file_id)}`,
  });
}

async function handleDownload(request, env, url) {
  const { BOTID } = env;
  if (!BOTID) {
    return textResponse('请先设置环境变量 BOTID', 500);
  }

  const fileId = decodeURIComponent(url.pathname.slice(3));
  if (!fileId) {
    return textResponse('缺少 file_id', 400);
  }

  const api = env.TG_API || DEFAULT_API;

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

  const dlRes = await fetch(`${api}/file/bot${BOTID}/${info.result.file_path}`);
  if (!dlRes.ok) {
    return textResponse(`下载文件失败 (HTTP ${dlRes.status})`, 502);
  }

  const headers = new Headers(dlRes.headers);
  headers.delete('content-encoding');
  headers.set('accept-ranges', 'none');
  const name = url.searchParams.get('name');
  if (name) {
    headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  }
  return new Response(dlRes.body, { status: 200, headers });
}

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
  .link-box {
    display: flex; gap: 8px; margin-top: 8px;
  }
  .link-box input {
    flex: 1; background: #0f172a; border: 1px solid #334155; border-radius: 8px;
    padding: 10px 12px; color: #38bdf8; font-size: 13px; outline: none;
  }
  button {
    background: #38bdf8; color: #0f172a; border: none; border-radius: 8px;
    padding: 10px 18px; font-size: 13px; font-weight: 600; cursor: pointer;
  }
  button:hover { background: #7dd3fc; }
  #msg { margin-top: 16px; font-size: 13px; display: none; padding: 10px 12px; border-radius: 8px; }
  #msg.err { display: block; background: rgba(239,68,68,.12); color: #fca5a5; }
  #msg.ok { display: block; background: rgba(34,197,94,.12); color: #86efac; }
  .file-info { font-size: 12px; color: #94a3b8; margin-top: 12px; }
</style>
</head>
<body>
<div class="card">
  <h1>Tg-File</h1>
  <div class="sub">上传文件到 Telegram，获取直链下载 &middot; 最大 1GB</div>
  <div id="drop">
    <div class="icon">&#128230;</div>
    <p>点击选择文件，或将文件拖拽到此处</p>
    <div class="hint">单个文件最大 1GB，超出将拒绝上传</div>
    <input type="file" id="fileInput" hidden>
  </div>
  <div id="progressWrap">
    <div class="bar"><div id="barFill"></div></div>
    <div class="meta"><span id="pct">0%</span><span id="speed"></span></div>
  </div>
  <div id="msg"></div>
  <div id="result">
    <div class="file-info" id="fileInfo"></div>
    <div class="link-box">
      <input type="text" id="link" readonly>
      <button id="copyBtn">复制</button>
    </div>
    <div style="margin-top: 12px;"><a id="openLink" href="#" target="_blank" style="color:#38bdf8;font-size:13px;">打开下载链接 &rarr;</a></div>
  </div>
</div>
<script>
(function () {
  var MAX = 1024 * 1024 * 1024; // 1GB
  var drop = document.getElementById('drop');
  var input = document.getElementById('fileInput');
  var progressWrap = document.getElementById('progressWrap');
  var barFill = document.getElementById('barFill');
  var pct = document.getElementById('pct');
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

  function fmtSize(n) {
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(2) + ' KB';
    return n + ' B';
  }

  function showMsg(text, type) {
    msg.textContent = text;
    msg.className = type;
  }

  function upload(file) {
    if (file.size > MAX) {
      showMsg('文件 ' + fmtSize(file.size) + ' 超过 1GB 限制，不允许上传', 'err');
      return;
    }
    msg.className = ''; result.style.display = 'none';
    progressWrap.style.display = 'block';
    barFill.style.width = '0%'; pct.textContent = '0%'; speed.textContent = fmtSize(file.size);

    var fd = new FormData();
    fd.append('file', file, file.name);
    var xhr = new XMLHttpRequest();
    var start = Date.now();
    xhr.upload.onprogress = function (e) {
      if (e.lengthComputable) {
        var p = Math.floor(e.loaded / e.total * 100);
        barFill.style.width = p + '%';
        pct.textContent = p + '%';
        var secs = (Date.now() - start) / 1000;
        if (secs > 0.5) speed.textContent = fmtSize(e.loaded / secs) + '/s';
      }
    };
    xhr.onload = function () {
      progressWrap.style.display = 'none';
      var data;
      try { data = JSON.parse(xhr.responseText); } catch (e) {}
      if (xhr.status === 200 && data && data.ok) {
        showMsg('上传成功', 'ok');
        fileInfo.textContent = data.name + ' (' + fmtSize(data.size) + ')';
        link.value = data.url + '?name=' + encodeURIComponent(data.name);
        openLink.href = link.value;
        result.style.display = 'block';
      } else {
        showMsg((data && data.error) || ('上传失败 (HTTP ' + xhr.status + ')'), 'err');
      }
    };
    xhr.onerror = function () {
      progressWrap.style.display = 'none';
      showMsg('网络错误，上传失败', 'err');
    };
    xhr.open('POST', '/upload');
    xhr.send(fd);
  }

  document.getElementById('copyBtn').addEventListener('click', function () {
    link.select();
    navigator.clipboard.writeText(link.value).then(function () {
      var b = document.getElementById('copyBtn');
      b.textContent = '已复制';
      setTimeout(function () { b.textContent = '复制'; }, 1500);
    });
  });
})();
</script>
</body>
</html>`;
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}
