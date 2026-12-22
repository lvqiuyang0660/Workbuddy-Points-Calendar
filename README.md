# WorkBuddy 积分账本

个人 WorkBuddy 积分收支看板：实时余额、每日收支日历、到期追踪与逐笔消耗明细。数据只来自本机账号，不上传、不混用他人账号。

## 快速开始

**只需登录 WorkBuddy 桌面客户端**（保持运行，账本靠它读取本机数据）。Node.js 无需手动安装：系统未装时，首次双击 `启动.bat` 会自动下载 LTS 便携版到 `.node-runtime` 文件夹，之后离线可用；系统已装则直接用。

1. 点右侧 **Releases**，下载 `WorkBuddy-Points-Ledger-OneClick.zip`
2. 解压，进入 `WorkBuddy积分账本-一键启动版` 文件夹
3. 双击 **`启动.bat`**，浏览器会自动打开 `http://127.0.0.1:8799/`

首次运行会自动采集本人账本，稍等几秒；之后再次双击直接秒开。无需 git、无需敲命令。

## 打开后能看到什么

- **顶部**：可用余额、今日获得 / 消耗、近 3 日将过期、累计过期
- **收支日历**：每天的新增、消耗、过期；未采集的日期留空，不编造数据
- **消耗明细**：按用途、按项目 / 对话、逐笔流水
- **如何获取积分**：页眉入口，6 条免费积分渠道与避坑提示
- 每 15 秒自动刷新余额与消耗，支持浅色 / 深色主题

## 常见问题

- **提示「Node.js 自动获取失败」**：检查网络后重试；或手动安装 Node.js LTS 后重新双击（脚本会自动检测到系统里已有的 Node.js）
- **提示「未检测到 WorkBuddy 登录态」**：打开并登录 WorkBuddy 客户端，保持运行后重试
- **想关掉**：关掉最小化运行的「积分账本服务」窗口
- **换电脑或换账号**：删除 `ledger.json`、`ledger-data.js`，再双击 `启动.bat` 重新采集

## 进阶

命令行启动（在本目录执行）：

```bash
node collect.js      # 采集本人账本
node server.js       # 启动实时服务
```

浏览器访问 `http://127.0.0.1:8799/`；可用环境变量 `LEDGER_PORT` 修改端口。手动补采历史：`node collect.js --backfill`。

没有装 Node.js 时，命令行可用自动下载的便携版：`.node-runtime\node.exe collect.js --backfill`。

| 文件 | 用途 |
| --- | --- |
| `index.html` | 页面主体（直接打开显示离线快照，实时数据需配合服务） |
| `server.js` | 本地实时服务，`/api/live`、`/api/usage` 接口 |
| `collect.js` | 账本采集脚本 |
| `wbipc.js` | 与 WorkBuddy 客户端的本地 IPC 通信 |
| `get-node.ps1` | 系统无 Node.js 时自动下载 LTS 便携版（官方源 + 国内镜像回退） |
| `WorkBuddy积分账本-一键启动版/` | 一键启动目录，含 `启动.bat` 与 `使用说明.txt` |

## 隐私

`ledger.json`、`ledger-data.js` 等真实账本文件已列入 `.gitignore`，不会进入仓库；实时取数走本机 IPC，不经过第三方服务。自动下载的 Node.js 二进制只用于运行本仓库脚本，不收集任何数据。
