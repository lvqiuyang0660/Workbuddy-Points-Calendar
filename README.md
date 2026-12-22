# WorkBuddy 积分账本

个人 WorkBuddy 积分收支看板：实时余额、每日收支日历、到期追踪与逐笔消耗明细。数据来自本机 WorkBuddy 客户端，不上传、不混用他人账号。

## 功能

- 可用积分余额、今日获得 / 消耗、近 3 日即将过期、累计过期
- 收支日历：按日查看新增、消耗、过期；未采集日期留空，不显示编造数据
- 消耗明细：按用途、按项目 / 对话、逐笔流水
- 「如何获取积分」：页眉入口，汇总 6 条免费积分渠道与避坑提示
- 浅色 / 深色主题，15 秒自动刷新

## 快速开始

前往 [Releases](../../releases/latest) 下载 `WorkBuddy-Points-Ledger-OneClick.zip`，解压后双击 `WorkBuddy积分账本-一键启动版` 文件夹里的 **`启动.bat`** 即可，无需 git 或命令行。

## 使用

### 1. 准备

- 安装 [Node.js](https://nodejs.org) LTS 版
- 打开并登录 WorkBuddy 桌面客户端，保持运行（服务通过本地 IPC 向客户端取数，全程不接触 token）

### 2. 启动

进入 `WorkBuddy积分账本-一键启动版` 文件夹，双击 `启动.bat`。

- 首次运行自动采集本人账本（`ledger.json`），随后打开 `http://127.0.0.1:8799/`
- 之后再次双击直接读取已采集账本，秒开
- 页面每 15 秒自动刷新余额与消耗

### 3. 命令行启动（可选）

在本目录执行：

```bash
node collect.js      # 采集本人账本
node server.js       # 启动实时服务
```

浏览器访问 `http://127.0.0.1:8799/`；可用环境变量 `LEDGER_PORT` 修改端口。

### 4. 关闭与重置

- 关闭：关掉最小化运行的「积分账本服务」窗口
- 换电脑或换账号：删除 `ledger.json` 和 `ledger-data.js`，再双击 `启动.bat` 重新采集
- 手动补采历史：`node collect.js --backfill`

## 文件说明

| 文件 | 用途 |
| --- | --- |
| `index.html` | 页面主体（直接打开显示离线快照，实时数据需配合服务） |
| `server.js` | 本地实时服务，`/api/live`、`/api/usage` 接口 |
| `collect.js` | 账本采集脚本 |
| `wbipc.js` | 与 WorkBuddy 客户端的本地 IPC 通信 |
| `WorkBuddy积分账本-一键启动版/` | 一键启动目录，含 `启动.bat` 与 `使用说明.txt` |

## 隐私

`ledger.json`、`ledger-data.js` 等真实账本文件已列入 `.gitignore`，不会进入仓库；实时取数走本机 IPC，不经过第三方服务。
