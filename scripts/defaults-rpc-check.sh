#!/bin/bash
# defaults-rpc-check.sh —— luci.oxidns defaults_get / defaults_save 离线 stub 测试。
#
# 用 stub 的 uci / jsonfilter / init.d / oxidns 驱动 rpcd 脚本走完整流程，
# 不需要真实 OpenWrt 环境：
#   1. defaults_get 返回合法 JSON 且字段齐全（list 值、rules/geo 可用性）
#   2. defaults_save(default) 合法输入 → 渲染 + check + 写 UCI + 产物落盘
#   3. defaults_save 非法输入（并发数/端口/地址字符）→ 拒绝且不改 UCI
#   4. defaults_save(custom) → 只改模式，不动渲染产物
#
# 临时文件全部落在仓库 tmp/ 子目录，跑完即删。
set -u

REPO="$(cd "$(dirname "$0")/.." && pwd)"
RPC="$REPO/root/usr/libexec/rpcd/luci.oxidns"
STUB="$REPO/tmp/rpc-stub-$$"
# ubuntu-latest 只有 python3，本机 git-bash 只有 python：探测可用解释器
PY="$(command -v python3 || command -v python)"
[ -n "$PY" ] || { echo "no python/python3 available" >&2; exit 1; }

mkdir -p "$STUB/bin" "$STUB/state" "$STUB/render"
trap 'rm -rf "$STUB"' EXIT

failures=0
check() {
	if [ "$2" = "1" ]; then
		echo "ok    $1"
	else
		failures=$((failures + 1))
		echo "FAIL  $1${3:+ — $3}"
	fi
}

# ---- stub: uci ------------------------------------------------------------
# OXIDNS_STUB_UCI_FILE 指向 key=value 文件（stub set/commit 时重写），key 形如
# oxidns.main.config_mode。
cat > "$STUB/bin/uci" <<'EOF'
#!/bin/bash
STUB_FILE="${OXIDNS_STUB_UCI_FILE:?}"
shift 2>/dev/null || true
# 规范化参数：跳过 -q / -X 类选项
ARGS=()
for a in "$@"; do
	case "$a" in
		-*) ;;
		*) ARGS+=("$a") ;;
	esac
done
CMD="${ARGS[0]:-}"
KEY="${ARGS[1]:-}"
VAL="${ARGS[2]:-}"
case "$CMD" in
	get)
		grep -F "=$VAL_DUMMY" "$STUB_FILE" >/dev/null 2>&1 # no-op 保持退出码路径简单
		FOUND="$(grep -F -- "$KEY=" "$STUB_FILE" 2>/dev/null | head -1 | cut -d= -f2-)"
		if [ -n "$FOUND" ]; then
			printf '%s\n' "$FOUND"
			exit 0
		fi
		exit 1
		;;
	set)
		# 就地更新 key=value；不存在则追加
		TMP="$STUB_FILE.tmp"
		grep -v -F -- "$KEY=" "$STUB_FILE" > "$TMP" 2>/dev/null || true
		printf '%s=%s\n' "$KEY" "$VAL" >> "$TMP"
		mv "$TMP" "$STUB_FILE"
		exit 0
		;;
	add_list)
		printf '%s=%s\n' "$KEY" "$VAL" >> "$STUB_FILE"
		exit 0
		;;
	delete)
		TMP="$STUB_FILE.tmp"
		grep -v -F -- "$KEY=" "$STUB_FILE" > "$TMP" 2>/dev/null || true
		mv "$TMP" "$STUB_FILE"
		exit 0
		;;
	commit)
		exit 0
		;;
	*)
		exit 0
		;;
esac
EOF

# ---- stub: jsonfilter（用 python 从 stdin JSON 提取 @.key）----------------
# 注意：heredoc 会占用 python 的 stdin，所以 JSON 数据先读完再经 argv 传入。
cat > "$STUB/bin/jsonfilter" <<'EOF'
#!/bin/bash
KEY=""
for a in "$@"; do
	case "$a" in
		@.*) KEY="${a#@.}" ;;
	esac
done
INPUT="$(cat)"
PY="$(command -v python3 || command -v python)"
"$PY" - "$KEY" "$INPUT" <<'PYEOF'
import sys, json
key = sys.argv[1]
data = json.loads(sys.argv[2])
v = data.get(key, "")
sys.stdout.write(v if isinstance(v, str) else json.dumps(v))
PYEOF
EOF

# ---- stub: oxidns check（行为镜像：exit 0 输出 ok；文件含 inject-bad 则失败）----
cat > "$STUB/bin/oxidns" <<'EOF'
#!/bin/bash
case "$*" in
	*check*)
		if grep -q "inject-bad" "$3" 2>/dev/null; then
			echo "injected failure for tests" >&2
			exit 1
		fi
		echo "configuration is valid"
		exit 0
		;;
	*)
		exit 0
		;;
esac
EOF

# ---- stub: init.d（记录调用）---------------------------------------------
cat > "$STUB/bin/init.oxidns" <<'EOF'
#!/bin/bash
printf '%s\n' "$1" >> "${OXIDNS_STUB_INIT_LOG:?}"
exit 0
EOF
chmod +x "$STUB/bin/uci" "$STUB/bin/jsonfilter" "$STUB/bin/oxidns" "$STUB/bin/init.oxidns"

UCI_FILE="$STUB/state/uci"
INIT_LOG="$STUB/state/init.log"
: > "$UCI_FILE"
: > "$INIT_LOG"

# rpcd 通过 /etc/init.d/oxidns 调 init —— 提供 init_script 覆盖点不存在，
# stub 用 PATH 里伪装的 service 无法劫持 init 路径，所以 restart 分支只验证
# 到「不因 init 缺失而崩溃」（本机无 /etc/init.d/oxidns，走 service_unavailable
# 或 skipped 分支）。UCI/渲染/check 是本测试的主目标。

GEN="$REPO/root/usr/libexec/oxidns/gen-default-config.sh"
FIXTURE="$REPO/tmp/rpc-stub-fixture-$$"
mkdir -p "$FIXTURE/rule" "$FIXTURE/geo"
printf 'example.com\n' > "$FIXTURE/rule/whitelist.txt"
printf 'ads.example.com\n' > "$FIXTURE/rule/blocklist.txt"
printf 'stub' > "$FIXTURE/geo/geosite.dat"

# seed_uci 在 FIXTURE 创建后才能引用其路径（stub uci 的 rules_dir / geo_dir
# 决定 defaults_get 的资源探测与 gen 渲染分支）。
seed_uci() {
	cat > "$UCI_FILE" <<EOF
oxidns.main.config_mode=custom
oxidns.main.config_path=/etc/oxidns/custom.yaml
oxidns.main.rules_dir=$FIXTURE/rule
oxidns.main.geo_dir=$FIXTURE/geo
oxidns.main.working_dir=$STUB/state/workdir
oxidns.main.core_repository=svenshi/oxidns
oxidns.main.core_bundle=full
EOF
}

common_env() {
	export PATH="$STUB/bin:$PATH"
	export OXIDNS_RPC_TMPDIR="$STUB/state"
	export OXIDNS_RPC_BIN="$STUB/bin/oxidns"
	export OXIDNS_RPC_GEN_SCRIPT="$GEN"
	export OXIDNS_RPC_RENDERED_DIR="$STUB/render"
	export OXIDNS_STUB_UCI_FILE="$UCI_FILE"
	export OXIDNS_STUB_INIT_LOG="$INIT_LOG"
	unset OXIDNS_RPC_TARGETS_FILE
}

seed_uci
common_env

# ---- 1. defaults_get ------------------------------------------------------
OUT="$(echo '{}' | "$RPC" call defaults_get 2>&1)"
check "get: exit 0" "$([ $? -eq 0 ] && echo 1 || echo 0)" "$OUT"
CHECK="$("$PY" - "$OUT" <<'PYEOF'
import sys, json
try:
    d = json.loads(sys.argv[1])
except Exception as e:
    print("BAD", e); raise SystemExit(0)
ok = d.get("ok") is True
for k in ["config_mode", "listen_port", "log_level", "local_dns", "remote_dns",
          "concurrent", "response_selection", "cache_enabled", "cache_size",
          "adblock", "api_port", "rules", "geo", "service_running", "rendered"]:
    ok = ok and k in d
print("OK" if ok else "MISSING-FIELDS")
PYEOF
)"
check "get: valid JSON with all fields" "$([ "$CHECK" = "OK" ] && echo 1 || echo 0)" "$CHECK"
check "get: mode default from stub" "$(printf '%s' "$OUT" | grep -q '"config_mode":"custom"' && echo 1 || echo 0)"
check "get: rules blocklist detected" "$(printf '%s' "$OUT" | grep -q '"blocklist":true' && echo 1 || echo 0)"
check "get: geo geosite detected" "$(printf '%s' "$OUT" | grep -q '"geosite":true' && echo 1 || echo 0)"

# ---- 2. defaults_save(default) 合法输入 -----------------------------------
INPUT='{"config_mode":"default","listen_port":"5335","log_level":"info","local_dns":"223.5.5.5 119.29.29.29","remote_dns":"tls://8.8.8.8","concurrent":"2","response_selection":"balanced","cache_enabled":true,"cache_size":"8192","adblock":true,"api_port":"9199"}'
OUT="$(printf '%s' "$INPUT" | "$RPC" call defaults_save 2>&1)"
CHECK="$("$PY" - "$OUT" <<'PYEOF'
import sys, json
try:
    d = json.loads(sys.argv[1])
except Exception as e:
    print("BAD", e); raise SystemExit(0)
print("OK" if d.get("ok") is True and d.get("config_mode") == "default" else "REJECTED: " + json.dumps(d))
PYEOF
)"
check "save default: accepted" "$([ "$CHECK" = "OK" ] && echo 1 || echo 0)" "$CHECK"
check "save default: uci persisted mode" "$(grep -q 'oxidns.main.config_mode=default' "$UCI_FILE" && echo 1 || echo 0)"
check "save default: uci persisted dns list" "$(grep -q 'oxidns.main.local_dns=119.29.29.29' "$UCI_FILE" && echo 1 || echo 0)"
check "save default: rendered artifact exists" "$([ -s "$STUB/render/config.yaml" ] && echo 1 || echo 0)"
check "save default: artifact has upstreams" "$(grep -q '223.5.5.5' "$STUB/render/config.yaml" && echo 1 || echo 0)"

# ---- 3. defaults_save 非法输入 --------------------------------------------
seed_uci
for case_name in bad_concurrent bad_port bad_addr bad_selection; do
	case "$case_name" in
		bad_concurrent) IN='{"config_mode":"default","listen_port":"5335","log_level":"info","local_dns":"223.5.5.5","remote_dns":"tls://8.8.8.8","concurrent":"99","response_selection":"balanced","cache_enabled":true,"cache_size":"8192","adblock":true,"api_port":"9199"}' ;;
		bad_port)       IN='{"config_mode":"default","listen_port":"70000","log_level":"info","local_dns":"223.5.5.5","remote_dns":"tls://8.8.8.8","concurrent":"2","response_selection":"balanced","cache_enabled":true,"cache_size":"8192","adblock":true,"api_port":"9199"}' ;;
		bad_addr)       IN='{"config_mode":"default","listen_port":"5335","log_level":"info","local_dns":"223.5.5.5; rm -rf /","remote_dns":"tls://8.8.8.8","concurrent":"2","response_selection":"balanced","cache_enabled":true,"cache_size":"8192","adblock":true,"api_port":"9199"}' ;;
		bad_selection)  IN='{"config_mode":"default","listen_port":"5335","log_level":"info","local_dns":"223.5.5.5","remote_dns":"tls://8.8.8.8","concurrent":"2","response_selection":"bogus","cache_enabled":true,"cache_size":"8192","adblock":true,"api_port":"9199"}' ;;
	esac
	OUT="$(printf '%s' "$IN" | "$RPC" call defaults_save 2>&1)"
	RC=$?
	check "$case_name: rejected (exit nonzero)" "$([ $RC -ne 0 ] && echo 1 || echo 0)" "rc=$RC out=$OUT"
	check "$case_name: uci untouched" "$(grep -q 'oxidns.main.config_mode=custom' "$UCI_FILE" && echo 1 || echo 0)"
done

# ---- 4. defaults_save(custom) ---------------------------------------------
seed_uci
grep -q 'oxidns.main.config_mode=default' "$UCI_FILE" || printf 'oxidns.main.config_mode=default\n' >> "$UCI_FILE"
# 先造一个渲染产物，custom 保存后它不应被触碰
mkdir -p "$STUB/render"
printf 'previous-render\n' > "$STUB/render/config.yaml"
IN='{"config_mode":"custom","listen_port":"5335","log_level":"info","local_dns":"223.5.5.5","remote_dns":"tls://8.8.8.8","concurrent":"2","response_selection":"balanced","cache_enabled":true,"cache_size":"8192","adblock":true,"api_port":"9199"}'
OUT="$(printf '%s' "$IN" | "$RPC" call defaults_save 2>&1)"
CHECK="$("$PY" - "$OUT" <<'PYEOF'
import sys, json
try:
    d = json.loads(sys.argv[1])
except Exception as e:
    print("BAD", e); raise SystemExit(0)
print("OK" if d.get("ok") is True and d.get("config_mode") == "custom" else "REJECTED: " + json.dumps(d))
PYEOF
)"
check "save custom: accepted" "$([ "$CHECK" = "OK" ] && echo 1 || echo 0)" "$CHECK"
check "save custom: mode persisted" "$(grep -q 'oxidns.main.config_mode=custom' "$UCI_FILE" && echo 1 || echo 0)"
check "save custom: rendered artifact untouched" "$(grep -q 'previous-render' "$STUB/render/config.yaml" && echo 1 || echo 0)"

rm -rf "$FIXTURE"

if [ "$failures" -gt 0 ]; then
	echo
	echo "$failures check(s) failed"
	exit 1
fi
echo
echo "all defaults rpc checks passed"
