# Steam 库存管理

Steam 社区市场库存的批量上架 / 在售改价 / 批量下架 Windows 桌面工具。Python 本地服务 + WebView2 窗口（pywebview），打包成单文件 exe。

## 主要功能

- **多账号与独立登录态保持**
  - 一键读取本机 Steam 账号（`loginusers.vdf`）+ 软件内登录窗口
  - 按账号隔离 `login-profile/<steamid>/`，互不顶掉长期 `steamRefresh_steam`
  - JWT 过期状态实时检测（有效 / 将过期 / 已过期 / 未绑）+ 无头浏览器**静默续期**（可选启动时自动续期）
  - 账号备注/别名、隐藏/显示账号、移除手动账号、按币种汇总总余额
- **定价规则与游戏模板**
  - 支持四种模式：**按最低在售打折** / **比最低在售低 X（抢首位）** / **按最高求购价** / **固定价**
  - 自动按 Steam 手续费与地区最低价反推卖家到手价，支持全局**保底价**与按游戏保存定价模板
- **库存清单（Tab 1）**
  - **合并同类物品**视图、**Shift 连选**、多维度筛选与表头排序、市场页直达外链
  - 区分 **刷新全部价格 / 查已选 / 补缺价 / 停止查价**，可选附带 24h 销量与中位价
  - 批量上架前自定义预览弹窗，高亮提醒「≤最高求购会秒卖」与「低于最低价 50%」
  - 上架/手机确认后自动交叉同步挂单与库存（消除仍留在库存里的待确认已上架物品）
- **我的挂单 · 改价 / 下架（Tab 2）**
  - 支持切换**在售挂单 / 待确认挂单**
  - 显示最低在售 / 最高求购、5 分钟改价冷却标记、搜索与筛选（仅被压价 / 仅可成交 / 冷却中）
  - 一键「选被压价」，支持批量 **最低 −X% / 最低 −1分 / 按求购** 改价预览与批量下架
- **操作历史（Tab 3）**
  - 自动落盘到 `history.jsonl`，支持按账号筛选、**导出 CSV**、清空历史
- **手机令牌与安全**
  - 支持一键导入 SDA `.maFile`，本地生成 **5 位 Steam Guard 动态码**
  - 令牌密钥（`identity_secret` / `device_id` / `shared_secret`）支持 **Windows DPAPI** 加密存储（`secrets.dpapi`）
  - **可视化「待确认」弹窗**：默认只勾选市场挂单/改价项，交易报价默认不勾选以防误确认
- **界面体验**
  - 深色 / 浅色双主题、底部固定执行栏、可折叠日志抽屉（支持清空/导出）

## 从源码运行

```
pip install -r requirements.txt
python server.py
```

## 打包 exe

```
pip install pyinstaller
python -m PyInstaller --noconfirm --clean --onefile --noconsole --name "Steam 库存管理" --add-data "public;public" --icon "app.ico" server.py
```

## 说明

- 本工具仅在 `127.0.0.1` 起本地服务供窗口调用，并校验 Host / Origin / Sec-Fetch-Site 防跨站请求。
- Cookie、登录态、令牌密钥与历史记录仅保存在本机（`webview-data\`、`login-profile\`、`secrets.dpapi`、`extra_accounts.json`、`account_meta.json`、`history.jsonl`），切勿外传或提交这些文件。
- 参考了 [Uione/steam-inventory-bulk-lister](https://github.com/Uione/steam-inventory-bulk-lister)（MIT）的思路；本仓库是独立的 Python 实现。
