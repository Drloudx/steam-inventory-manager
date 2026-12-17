# Steam 库存管理

Steam 社区市场库存的批量上架 / 改价 / 下架 Windows 桌面工具。Python 本地服务 + WebView2 窗口（pywebview），打包成单文件 exe。

## 功能

- 一键读取本机 Steam 账号（`loginusers.vdf`）+ 软件内 Steam 登录窗口（自动抓 Cookie）
- 按最低在售价折扣 / 最高求购价 / 固定价 批量上架，自动按 Steam 手续费反推卖家到手价
- 我的挂单：最低在售 / 最高求购 / 直接改价 / 批量下架
- 手机令牌 `identity_secret` 自动确认（可选，SDA maFile 的密钥）
- 多账号管理（左侧账号栏，点卡片切换）
- 深色 / 浅色主题

## 下载

到 [Releases](../../releases) 下载 `Steam-Inventory-Manager-v1.0.0.exe`，双击运行（Windows 10/11；WebView2 通常系统自带）。

## 从源码运行

```
pip install -r requirements.txt
python server.py
```

## 打包 exe

```
pip install pyinstaller
python -m PyInstaller --noconfirm --clean --onefile --noconsole --name "Steam批量上架工具" --add-data "public;public" --icon "app.ico" server.py
```

## 目录

- `server.py` — 本地 HTTP 服务 + Steam 接口调用 + 窗口
- `public/` — 界面（index.html / app.js / style.css / pricing.js）
- `app.ico` / `public/favicon.*` — 图标
- `requirements.txt` — 依赖
- `update_sources.json` — 检查更新用的仓库：`github` / `gitee` 填 `owner/repo`

## 检查更新

右上「检查更新」会读最新版（`api.github.com/repos/{github}/releases/latest`；`update_sources.json` 里 `"gitee":"owner/repo"`
可先查 `gitee.com/api/v5/repos/{gitee}/releases/latest`）。有新版会提示，点确定就**自动下载新 exe → 替换旧 exe → 重新打开**（Windows）。
每次发新版记得改 `server.py` 的 `APP_VERSION` 并打对应 tag。

## 说明

- 本工具只在 `127.0.0.1` 起一个本地服务供自己的窗口调用；Cookie / identity_secret 只保存在本机的 `webview-data\` / localStorage，不上传任何服务器。
- 参考了 [Uione/steam-inventory-bulk-lister](https://github.com/Uione/steam-inventory-bulk-lister)（MIT）的思路；本仓库是独立的 Python 实现。
