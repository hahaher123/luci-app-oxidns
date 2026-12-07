#!/bin/bash
# migrate-config-path-check.sh —— 1.5 配置改名迁移的离线测试
#
# 直接跑真实的 root/usr/libexec/oxidns/migrate-config-path.sh（不复制逻辑，
# 避免假绿）。uci 用桩，路径用临时目录覆盖，不碰真实 /etc。
set -eu

REPO="$(cd "$(dirname "$0")/.." && pwd)"
MIGRATE="$REPO/root/usr/libexec/oxidns/migrate-config-path.sh"
WORK="$REPO/tmp/migrate-check.$$"
FAILED=0

rm -rf "$WORK"
mkdir -p "$WORK/bin" "$WORK/case"
STATE="$WORK/uci.state"
LEGACY="$WORK/case/config.yaml"
CUSTOM="$WORK/case/custom.yaml"

pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAILED=1; }
check() { if [ "$2" = "1" ]; then pass "$1"; else fail "$1"; fi; }

# ---- stub uci：只实现 get/set/commit，状态落单文件 ----------------------
cat > "$WORK/bin/uci" <<'EOF'
#!/bin/bash
args=()
for a in "$@"; do [ "$a" = "-q" ] || args+=("$a"); done
cmd="${args[0]:-}"; key="${args[1]:-}"
case "$cmd" in
	get)
		grep -m1 "^$key=" "$FAKE_UCI_STATE" 2>/dev/null | cut -d= -f2- || true
		;;
	set)
		k="${key%%=*}"; v="${key#*=}"
		{ grep -v "^$k=" "$FAKE_UCI_STATE" 2>/dev/null || true; } > "$FAKE_UCI_STATE.tmp"
		printf '%s=%s\n' "$k" "$v" >> "$FAKE_UCI_STATE.tmp"
		mv "$FAKE_UCI_STATE.tmp" "$FAKE_UCI_STATE"
		;;
	commit)
		:
		;;
esac
exit 0
EOF
chmod +x "$WORK/bin/uci"

run_migrate() {
	PATH="$WORK/bin:$PATH" \
	FAKE_UCI_STATE="$STATE" \
	OXIDNS_MIGRATE_LEGACY="$LEGACY" \
	OXIDNS_MIGRATE_CUSTOM="$CUSTOM" \
	sh "$MIGRATE"
}

reset_case() {
	rm -f "$LEGACY" "$CUSTOM" "$STATE"
	printf 'original-config-body\n' > "$LEGACY"
	printf 'oxidns.main.config_path=%s\n' "$LEGACY" > "$STATE"
}

# ---- 1) 正常迁移 --------------------------------------------------------
reset_case
run_migrate
check "迁移后 custom.yaml 存在" "$([ -f "$CUSTOM" ] && echo 1 || echo 0)"
check "内容与旧文件一致" "$(cmp -s "$LEGACY" "$CUSTOM" && echo 1 || echo 0)"
check "旧文件保留（备份）" "$([ -f "$LEGACY" ] && echo 1 || echo 0)"
check "UCI config_path 已更新为 custom" \
	"$([ "$(grep '^oxidns.main.config_path=' "$STATE" | cut -d= -f2-)" = "$CUSTOM" ] && echo 1 || echo 0)"

# ---- 2) 幂等：再跑一次不变 ---------------------------------------------
before="$(cat "$STATE"; cat "$CUSTOM")"
run_migrate
after="$(cat "$STATE"; cat "$CUSTOM")"
check "重复执行幂等（不重复迁移/不损坏）" "$([ "$before" = "$after" ] && echo 1 || echo 0)"

# ---- 3) 用户自定义路径不碰 ---------------------------------------------
reset_case
printf 'oxidns.main.config_path=/root/my-own.yaml\n' > "$STATE"
run_migrate
check "自定义路径：不生成 custom.yaml" "$([ ! -e "$CUSTOM" ] && echo 1 || echo 0)"
check "自定义路径：UCI 保持原值" \
	"$(grep -q '^oxidns.main.config_path=/root/my-own.yaml$' "$STATE" && echo 1 || echo 0)"

# ---- 4) custom.yaml 已存在则不覆盖 --------------------------------------
reset_case
printf 'user-existing-custom\n' > "$CUSTOM"
run_migrate
check "已有 custom.yaml 不被覆盖" "$([ "$(cat "$CUSTOM")" = "user-existing-custom" ] && echo 1 || echo 0)"
check "已有 custom.yaml：UCI 保持旧值（保守不动）" \
	"$(grep -q "^oxidns.main.config_path=$LEGACY$" "$STATE" && echo 1 || echo 0)"

# ---- 5) config_path 为空（老版本等价旧默认）也迁移 ----------------------
reset_case
printf 'oxidns.main.config_path=\n' > "$STATE"
run_migrate
check "空 config_path：custom.yaml 已生成" "$([ -f "$CUSTOM" ] && echo 1 || echo 0)"
check "空 config_path：UCI 更新为 custom" \
	"$([ "$(grep '^oxidns.main.config_path=' "$STATE" | cut -d= -f2-)" = "$CUSTOM" ] && echo 1 || echo 0)"

rm -rf "$WORK"

if [ "$FAILED" = "1" ]; then
	echo "migrate-config-path checks FAILED" >&2
	exit 1
fi
echo "all migrate-config-path checks passed"
