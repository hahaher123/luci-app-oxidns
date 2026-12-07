#!/bin/sh
# migrate-config-path.sh —— 1.5-r1 升级迁移（只跑一次，幂等）
#
# custom 模式配置文件由 /etc/oxidns/config.yaml 改名为 custom.yaml，与 default
# 模板产物 /var/etc/oxidns/config.yaml 用不同文件名，避免误把渲染产物当用户配置
# 编辑。老用户 UCI 里 config_path 显式指向旧路径，改代码默认值不足以生效，因此
# 在包升级时把旧文件迁到新名字并更新 UCI。
#
# 安全边界：
#   * 只在 config_path 等于旧默认路径或为空时动手 —— 用户自定义路径不碰。
#   * 新文件已存在时不动（不覆盖用户已建的 custom.yaml）。
#   * cp 而非 mv：旧文件保留作备份，出问题可手工回滚。
#   * 任一步失败即静默退出 0 —— 迁移失败不能中断包升级，服务仍能用旧文件启动。
#
# 测试覆盖点（离线测试用）：OXIDNS_MIGRATE_LEGACY / OXIDNS_MIGRATE_CUSTOM。
set -u

LEGACY="${OXIDNS_MIGRATE_LEGACY:-/etc/oxidns/config.yaml}"
CUSTOM="${OXIDNS_MIGRATE_CUSTOM:-/etc/oxidns/custom.yaml}"

command -v uci >/dev/null 2>&1 || exit 0

cur="$(uci -q get oxidns.main.config_path 2>/dev/null || true)"
# 空值也算旧默认：老版本 DEFAULT_CONFIG_PATH 就是 LEGACY，option 被删掉时行为相同。
# 其余非空且不等于 LEGACY 的值 = 用户自定义路径，绝不碰。
case "$cur" in
	"" | "$LEGACY") ;;
	*) exit 0 ;;
esac
[ -r "$LEGACY" ] || exit 0
[ -e "$CUSTOM" ] && exit 0

cp "$LEGACY" "$CUSTOM" 2>/dev/null || exit 0
uci -q set "oxidns.main.config_path=$CUSTOM" 2>/dev/null || exit 0
uci -q commit oxidns 2>/dev/null || true
exit 0
