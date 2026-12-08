# Tg-File

基于 Cloudflare Workers 的 Telegram 文件服务。上传文件到 Telegram，返回下载直链。单个文件限制 **1GB**，超出不允许上传。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/imtyche/Tg-File)

## 一键部署

1. 点击上方 **Deploy to Cloudflare** 按钮，登录 Cloudflare 账号并确认部署。
2. 部署完成后，进入 Cloudflare Dashboard → Workers & Pages → `tg-file` → **Settings → Variables and Secrets**，添加环境变量。

   > **注意**：如果通过 Git 集成自动部署，类型必须选择 **Secret（加密）**。明文 Variables 会在每次自动部署后被 `wrangler.toml` 清空；加密 Secret 独立存储，不受部署影响。

| 变量名 | 说明 | 示例 |
|--------|------|------|
| `BOTID` | Telegram Bot Token（向 [@BotFather](https://t.me/BotFather) 申请） | `123456789:AAE...` |
| `CHATID` | 接收文件的聊天 ID（向 [@userinfobot](https://t.me/userinfobot) 发消息获取） | `123456789` |

3. **重要**：先把 Bot 拉进目标群组/频道（或先给 Bot 发一条消息），否则 Bot 无法向该 CHATID 发送文件。
4. 访问 Worker 域名（如 `https://tg-file.<你的子域>.workers.dev`），拖入文件即可上传，成功后返回下载链接。

## 环境变量（可选）

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `TG_API` | 自建 Bot API Server 地址（用于突破官方 API 的文件大小限制） | `https://api.telegram.org` |
| `AUTHKEY` | 上传认证密钥。设置后首次打开页面会弹出模态框，输入正确密钥才能上传；不设置则不启用认证 | 无 |

## 命令行部署（替代方式）

```bash
npm install
npx wrangler login
# 在 wrangler.toml 中填入 BOTID / CHATID，或用 dashboard 设置
npx wrangler deploy
```

本地开发：

```bash
npm install
npx wrangler dev
```

## API

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/` | 上传页面（大于 16MB 自动分片上传） |
| `GET` | `/check` | 配置诊断：验证 BOTID / CHATID 是否有效可用 |
| `POST` | `/auth` | 验证上传密钥，JSON：`{ key }`；`AUTHKEY` 未设置时返回 `{ ok: true, required: false }` |
| `POST` | `/upload` | 单文件直传（≤16MB，multipart 表单字段 `file`），返回 JSON：`{ ok, name, size, file_id, url, markdown }` |
| `POST` | `/upload-chunk` | 上传一个分片（≤16MB，multipart 字段 `file`），返回 `{ ok, file_id, size }` |
| `POST` | `/complete` | 合并分片，JSON：`{ name, size, mime, chunks: [file_id...] }`，返回最终下载链接（含 `markdown` 字段） |
| `GET` | `/f/<file_id>?name=<文件名>` | 下载文件（普通文件直出；分片文件自动流式拼接） |

上传示例（小文件直传）：

```bash
curl -F "file=@photo.jpg" https://tg-file.xxx.workers.dev/upload
```

返回：

```json
{
  "ok": true,
  "name": "photo.jpg",
  "size": 1048576,
  "file_id": "AgACAgIAAx...",
  "url": "https://tg-file.xxx.workers.dev/f/AgACAgIAAx...?name=photo.jpg",
  "markdown": "[photo.jpg](https://tg-file.xxx.workers.dev/f/AgACAgIAAx...)"
}
```

大于 16MB 的文件请使用分片流程（网页端自动完成）：将文件按 16MB 切片，逐个 `POST /upload-chunk`，最后把全部分片 `file_id` 通过 `POST /complete` 合并。

启用 `AUTHKEY` 后，API 上传请求需携带请求头 `X-Auth-Key: <密钥>`（`/auth`、`/check`、`/f/` 下载不受影响）。

## 大小限制说明

应用层限制单文件最大 **1GB**（超出直接返回 413 拒绝上传）。

大于 16MB 的文件自动分片上传/下载：16MB 分片同时低于 Telegram Bot API 上传 50MB、下载 20MB 的限制，也低于 Cloudflare 单请求体 100MB 的限制，因此**免费计划即可完整支持 1GB 文件**。

如需进一步突破（如 2GB），可自建 [Telegram Bot API Server](https://github.com/tdlib/telegram-bot-api)，并通过环境变量 `TG_API` 指向其 HTTPS 地址。
