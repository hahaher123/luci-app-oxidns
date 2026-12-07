#!/bin/bash
# 本地全量检查入口 = CI 的 4 个 step 原样复现（见 .github/workflows/ci.yml）。
#
# check.sh 只做秒级静态检查；integration / hijack / core-update 三个脚本会
# 逐个拉起 node 子进程，累计耗时数十秒到几分钟，所以不放进 check.sh。
# 本脚本把它们串起来，本地想「一次跑完 CI 会跑的所有东西」时用。
#
# 用法：
#   sh scripts/check-all.sh              # 全跑
#   TMPDIR=<工作区目录> sh scripts/check-all.sh   # 沙箱里避免 rm 被拦
#
# 沙箱提示（本机 WorkBuddy 环境，CI 的 Linux 无这些问题）：
#   1) safe-delete shim 拦 /tmp 下的 rm ⇒ TMPDIR 设到工作区；同一轮次内删除数量
#      还会触发「批量删除阈值」而拒绝递归删除 ⇒ 各脚本的临时目录清理已做容错，
#      清理失败不影响检查判定（否则长轮次会把套件误判成失败）；
#   2) 沙箱禁创建 symlink，而 integration-check 用 ln -s 造「进度日志符号链接」
#      和「不安全上传」测试桩 ⇒ 该脚本在本机必然失败（CI 上正常）。
#   所以本地能可靠跑的是 check.sh + hijack-check + core-update-check；
#   integration-check 以 CI 结果为准。

set -eu

cd "$(dirname "$0")/.."

echo "== [1/4] 静态与契约检查 (check.sh) =="
sh scripts/check.sh

echo "== [2/4] rpcd 集成检查 (integration-check.sh) =="
sh scripts/integration-check.sh

echo "== [3/4] DNS 劫持 + 缺陷注入 (hijack-check.sh --inject) =="
sh scripts/hijack-check.sh --inject

echo "== [4/4] 内核取源 + 缺陷注入 (core-update-check.sh --inject) =="
sh scripts/core-update-check.sh --inject

echo "== 全部检查通过 =="
