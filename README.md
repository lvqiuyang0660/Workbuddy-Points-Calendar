# WorkBuddy 积分账本

个人 WorkBuddy 积分收支看板：实时余额、每日收支日历、到期追踪与逐笔消耗明细。数据只来自本机账号，不上传、不混用他人账号。

<p align="center">
  <a href="docs/preview-apple.png"><img src="docs/preview-apple.png" width="680" alt="WorkBuddy 积分账本 · Apple 风格预览（脱敏示例数据）"></a>
</p>
<p align="center"><sub>Apple 风格浅色主题 · 截图为脱敏示例数据</sub></p>

## 快速开始

**只需登录 WorkBuddy 桌面客户端**（保持运行，账本靠它读取本机数据）。

点右侧 **Releases**，按系统选择：

| 你的系统 | 下载文件 | 大小 | 说明 |
| --- | --- | --- | --- |
| Windows（已装 Node.js 或能联网） | `WorkBuddy-Points-Ledger-OneClick.zip` | 44 KB | 已装直接用；未装时首次自动下载 LTS 便携版 |
| Windows（没装 Node.js、网络受限） | `WorkBuddy-Points-Ledger-Offline.zip` | 37 MB | 内置 Node.js LTS，零下载、零联网 |
| macOS（Apple 芯片 / Intel） | `WorkBuddy-Points-Ledger-Mac.zip` | 44 KB | 双击 `启动.command`，自动获取适配芯片的 Node.js LTS |

三个包功能完全一样，只是启动方式和运行时来源不同。解压后双击对应的启动文件（`启动.bat` / `启动.command`），浏览器自动打开 `http://127.0.0.1:8799/`。

首次运行会自动采集本人账本，稍等几秒；之后再次双击直接秒开。无需 git、无需敲命令。

## 打开后能看到什么

- **顶部**：可用余额、今日获得 / 消耗、近 3 日将过期、本月即将过期、累计过期
- **收支日历**：每天的新增、消耗、过期；未采集的日期留空，不编造数据
- **消耗明细**：按用途、按项目 / 对话、逐笔流水
- **如何获取积分**：页眉入口，6 条免费积分渠道与避坑提示
- 每 15 秒自动刷新余额与消耗，跨天自动切换；「近 3 日即将过期」「本月即将过期」与日历「将过期」可点开逐笔明细；支持浅色 / 深色主题与纸本 / Apple 风格

## 常见问题

- **不知道该下哪个包**：Windows 已装 Node.js 或能联网 → 44 KB 轻量版；Windows 没装 Node.js 又不想等下载 → 37 MB 离线版；macOS → 44 KB Mac 版
- **macOS 提示「无法打开，因为来自身份不明的开发者」**：右键点 `启动.command` →「打开」，或在「系统设置 → 隐私与安全性」点「仍要打开」
- **提示「Node.js 自动获取失败」**：Windows 改用离线完整版；macOS 检查网络后重试；也可手动安装 Node.js LTS 后重新双击（脚本会自动检测到系统里已有的 Node.js）
- **提示「未检测到 WorkBuddy 登录态」**：打开并登录 WorkBuddy 客户端，保持运行后重试
- **想关掉**：Windows 关掉最小化运行的「积分账本服务」窗口；macOS 在终端执行 `pkill -f 'server.js'`
- **换电脑或换账号**：删除 `ledger.json`、`ledger-data.js`，再双击启动文件重新采集

## 进阶

命令行启动（在本目录执行）：

```bash
node collect.js      # 采集本人账本
node server.js       # 启动实时服务
```

浏览器访问 `http://127.0.0.1:8799/`；可用环境变量 `LEDGER_PORT` 修改端口。手动补采历史：`node collect.js --backfill`。

离线包及自动获取后自带 `.node-runtime/node.exe`（Windows）或 `.node-runtime/node`（macOS），可直接用对应路径执行 `collect.js --backfill`。

| 文件 | 用途 |
| --- | --- |
| `index.html` | 页面主体（直接打开显示离线快照，实时数据需配合服务） |
| `server.js` | 本地实时服务，`/api/live`、`/api/usage` 接口 |
| `collect.js` | 账本采集脚本 |
| `wbipc.js` | 与 WorkBuddy 客户端的本地 IPC 通信（Windows 命名管道 / macOS Unix socket） |
| `expired-core.js` | 累计过期积分唯一口径（按 AccountId 去重，采集与服务共用） |
| `get-node.ps1` | Windows 系统无 Node.js 时自动下载 LTS 便携版（官方源 + 国内镜像回退） |
| `WorkBuddy积分账本-一键启动版/` | Windows 一键启动目录，含 `启动.bat` 与 `使用说明.txt` |
| `WorkBuddy积分账本-Mac版/` | macOS 一键启动目录，含 `启动.command`、`get-node.sh` 与 `使用说明.txt` |

## 隐私

`ledger.json`、`ledger-data.js` 等真实账本文件已列入 `.gitignore`，不会进入仓库；实时取数走本机 IPC，不经过第三方服务。自动下载或内置自带的 Node.js 二进制只用于运行本仓库脚本，不收集任何数据。
