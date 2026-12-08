# Tg-File

基于 Cloudflare Workers 的 Telegram 文件服务。上传文件到 Telegram，返回下载直链。单个文件限制 **1GB**，超出不允许上传。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/imtyche/Tg-File)

## 一键部署

1. 点击上方 **Deploy to Cloudflare** 按钮，登录 Cloudflare 账号并确认部署。
2. 部署完成后，进入 Cloudflare Dashboard → Workers & Pages → `tg-file` → **Settings → Variables and Secrets**，添加环境变量：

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
| `GET` | `/` | 上传页面 |
| `POST` | `/upload` | 上传文件（multipart 表单，字段名 `file`），返回 JSON：`{ ok, name, size, file_id, url }` |
| `GET` | `/f/<file_id>?name=<文件名>` | 下载文件 |

上传示例：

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
  "url": "https://tg-file.xxx.workers.dev/f/AgACAgIAAx...?name=photo.jpg"
}
```

## 大小限制说明

应用层限制单文件最大 **1GB**（超出直接返回 413 拒绝上传）。实际可用大小还受两处平台限制：

- **Cloudflare 代理**：请求体上限 Free 100MB / Pro 100MB / Business 200MB / Enterprise 500MB（默认），超过无法到达 Worker。
- **Telegram 官方 Bot API**（`api.telegram.org`）：Bot 上传文件上限 50MB，下载上限 20MB。

如需传输更大文件，可自建 [Telegram Bot API Server](https://github.com/tdlib/telegram-bot-api)（支持最高 2GB），并通过环境变量 `TG_API` 指向自建服务器地址（需使用 HTTPS 域名）。此时 1GB 的应用层限制即可完整生效。
