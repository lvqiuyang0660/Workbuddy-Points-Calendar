#!/bin/bash
cd "$(dirname "$0")" || exit 1

echo
echo "  WorkBuddy 积分账本"
echo "  ------------------------------------"
echo

# 1. 定位 Node.js：系统已装则用系统，否则用包内便携版，再否则自动获取
NODE_EXE=""
if command -v node >/dev/null 2>&1; then
  NODE_EXE="node"
elif [ -x ".node-runtime/node" ]; then
  NODE_EXE=".node-runtime/node"
else
  echo "  [未找到 Node.js，首次运行需联网自动获取 LTS 版]"
  echo
  bash "get-node.sh"
  if [ $? -ne 0 ]; then
    echo
    echo "  [Node.js 自动获取失败]"
    echo "  请检查网络后重试；或手动安装 Node.js LTS：https://nodejs.org"
    echo
    read -r -p "  按回车键关闭..." _
    exit 1
  fi
  NODE_EXE=".node-runtime/node"
fi

# 2. 检查 WorkBuddy 是否已登录（IPC 端点）
if [ ! -f "$HOME/.workbuddy/wbipc/endpoint.json" ]; then
  echo "  [未检测到 WorkBuddy 登录态]"
  echo
  echo "  请先打开 WorkBuddy 客户端并登录自己的账号，"
  echo "  保持客户端在后台运行，然后重新双击本文件。"
  echo
  read -r -p "  按回车键关闭..." _
  exit 1
fi

# 3. 首次运行：采集本人账本
if [ ! -f "ledger.json" ]; then
  echo "  首次运行，正在采集你的积分账本，请稍候..."
  echo
  "$NODE_EXE" collect.js
  if [ $? -ne 0 ]; then
    echo
    echo "  [采集失败] 请确认 WorkBuddy 已登录、网络正常后重试。"
    echo
    read -r -p "  按回车键关闭..." _
    exit 1
  fi
  echo
  echo "  账本已建立，正在启动服务..."
  echo
fi

# 4. 检查 8799 端口是否被占用（避免重复启动）
if lsof -nP -iTCP:8799 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "  服务已在运行，直接打开页面。"
  open "http://127.0.0.1:8799/"
  exit 0
fi

# 5. 后台启动服务，等端口真正就绪后再打开浏览器
echo "  正在启动实时服务..."
rm -f ".server.log"
nohup "$NODE_EXE" server.js > ".server.log" 2>&1 &
READY=0
for i in $(seq 1 30); do
  if lsof -nP -iTCP:8799 -sTCP:LISTEN >/dev/null 2>&1; then
    READY=1
    break
  fi
  echo "  正在等待服务就绪... $i/30 秒"
  sleep 1
done

if [ "$READY" -ne 1 ]; then
  echo
  echo "  [服务启动超时] 30 秒内 8799 端口未就绪。"
  echo "  --- 服务日志 ---"
  cat ".server.log" 2>/dev/null
  echo "  请截图本窗口反馈，勿直接关闭。"
  echo
  read -r -p "  按回车键关闭..." _
  exit 1
fi

open "http://127.0.0.1:8799/"

echo
echo "  服务已就绪，浏览器正在打开页面。"
echo "  页面每 15 秒自动刷新余额与消耗。"
echo
echo "  关闭方法：在终端执行 pkill -f 'server.js'"
echo "  下次使用：再次双击本文件（会跳过采集，直接用已有账本）。"
echo
sleep 3
