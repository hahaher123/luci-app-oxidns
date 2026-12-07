#!/bin/bash
# gen-default-config.sh —— 从 UCI 参数渲染 oxidns 默认配置模板
#
# 用法：
#   gen-default-config.sh            # YAML 输出到 stdout
#   gen-default-config.sh --check    # 渲染后额外用 oxidns check 校验（产物仍在 stdout）
#
# 产物落盘由调用方负责（init.d / rpcd 重定向到临时文件，check 通过后原子 mv）。
#
# 输入来源：
#   默认读 UCI oxidns.main.*；
#   OXIDNS_GEN_FROM_ENV=1 时改读 OXIDNS_GEN_* 环境变量（离线测试桩，
#   见 scripts/defaults-check.sh）。
#
# 模式语义（与 init.d / LuCI 一致）：
#   config_mode=custom  —— 生效配置是 UCI config_path 指向的用户文件，本脚本不参与。
#   config_mode=default —— 生效配置是本脚本的渲染产物。
#
# 渲染策略（家庭网关默认分流）：
#   hosts/redirect 改写 → whitelist 走国内 → blocklist 拦截 → 缓存
#   → geosite cn 走国内 → 灰名单走远程 → 国内上游解析，响应 IP 非国内再走远程
# 所有外部资源（rules 文件、geosite/geoip dat）存在且非空才进配置，
# 缺失即跳过对应分支 —— 保证 minimal bundle / 未下载 dat / 空规则文件时
# 渲染产物依然合法可启动。

set -eu

OXIDNS_BIN="${OXIDNS_BIN:-/usr/bin/oxidns}"
RULES_DIR="${OXIDNS_GEN_RULES_DIR:-/etc/oxidns/rule}"
GEO_DIR="${OXIDNS_GEN_GEO_DIR:-/usr/share/v2ray}"

# ------------------------------------------------------------ 输入装载

if [ "${OXIDNS_GEN_FROM_ENV:-0}" = "1" ]; then
	CONFIG_MODE="${OXIDNS_GEN_CONFIG_MODE:-custom}"
	LISTEN_PORT="${OXIDNS_GEN_LISTEN_PORT:-5335}"
	LOG_LEVEL="${OXIDNS_GEN_LOG_LEVEL:-info}"
	LOCAL_DNS_RAW="${OXIDNS_GEN_LOCAL_DNS:-}"
	REMOTE_DNS_RAW="${OXIDNS_GEN_REMOTE_DNS:-}"
	CONCURRENT="${OXIDNS_GEN_CONCURRENT:-2}"
	RESPONSE_SELECTION="${OXIDNS_GEN_RESPONSE_SELECTION:-balanced}"
	CACHE_ENABLED="${OXIDNS_GEN_CACHE_ENABLED:-1}"
	CACHE_SIZE="${OXIDNS_GEN_CACHE_SIZE:-8192}"
	ADBLOCK="${OXIDNS_GEN_ADBLOCK:-1}"
	API_PORT="${OXIDNS_GEN_API_PORT:-9199}"
else
	uci_q() { uci -q get "$1" 2>/dev/null || true; }
	CONFIG_MODE="$(uci_q oxidns.main.config_mode)"
	LISTEN_PORT="$(uci_q oxidns.main.listen_port)"
	LOG_LEVEL="$(uci_q oxidns.main.log_level)"
	LOCAL_DNS_RAW="$(uci_q oxidns.main.local_dns)"
	REMOTE_DNS_RAW="$(uci_q oxidns.main.remote_dns)"
	CONCURRENT="$(uci_q oxidns.main.concurrent)"
	RESPONSE_SELECTION="$(uci_q oxidns.main.response_selection)"
	CACHE_ENABLED="$(uci_q oxidns.main.cache_enabled)"
	CACHE_SIZE="$(uci_q oxidns.main.cache_size)"
	ADBLOCK="$(uci_q oxidns.main.adblock)"
	API_PORT="$(uci_q oxidns.main.api_port)"
fi

# ------------------------------------------------------------ 参数规范化

# 模式不是 default 就没有可渲染的东西 —— 静默输出空配置只会掩盖上游逻辑错误。
if [ "$CONFIG_MODE" != "default" ]; then
	echo "gen-default-config: config_mode is not 'default' (got: ${CONFIG_MODE:-<empty>}), nothing to render" >&2
	exit 3
fi

case "$LOG_LEVEL" in
	debug | info | warn | error) ;;
	*) LOG_LEVEL="info" ;;
esac

case "$RESPONSE_SELECTION" in
	fastest | balanced | prefer_positive | consensus) ;;
	*) RESPONSE_SELECTION="balanced" ;;
esac

case "$CONCURRENT" in
	'' | *[!0-9]*) CONCURRENT=2 ;;
esac
[ "$CONCURRENT" -ge 1 ] 2>/dev/null || CONCURRENT=1
[ "$CONCURRENT" -le 32 ] 2>/dev/null || CONCURRENT=32

case "$CACHE_ENABLED" in
	1 | true | on) CACHE_ENABLED=1 ;;
	*) CACHE_ENABLED=0 ;;
esac

case "$CACHE_SIZE" in
	'' | *[!0-9]*) CACHE_SIZE=8192 ;;
esac
[ "$CACHE_SIZE" -ge 64 ] 2>/dev/null || CACHE_SIZE=64
[ "$CACHE_SIZE" -le 1048576 ] 2>/dev/null || CACHE_SIZE=1048576

case "$ADBLOCK" in
	1 | true | on) ADBLOCK=1 ;;
	*) ADBLOCK=0 ;;
esac

case "$LISTEN_PORT" in
	'' | *[!0-9]*) LISTEN_PORT=5335 ;;
esac
[ "$LISTEN_PORT" -ge 1 ] 2>/dev/null || LISTEN_PORT=5335
[ "$LISTEN_PORT" -le 65535 ] 2>/dev/null || LISTEN_PORT=5335

case "$API_PORT" in
	'' | *[!0-9]*) API_PORT=9199 ;;
esac
[ "$API_PORT" -ge 1 ] 2>/dev/null || API_PORT=9199
[ "$API_PORT" -le 65535 ] 2>/dev/null || API_PORT=9199

# ------------------------------------------------------------ 地址规范化

yaml_quote() {
	V="$1"
	V="${V//\\/\\\\}"
	V="${V//\"/\\\"}"
	printf '"%s"' "$V"
}

# 上游地址规范化（2026-11-18 设备裸 IPv6 踩坑的防御）：
#   已带 scheme   —— 原样保留（udp:// tcp:// tls:// https:// h3:// quic:// ...）
#   无 scheme 含 ':' —— IPv6 裸地址，包成 udp://[addr]；裸 IPv6 直拼会被
#                       forward 按 udp://host:port 解析出 invalid port number
#   其余          —— IPv4 / 域名，oxidns 未写协议按 udp:// 处理，原样保留
# 输出带换行：dns_list 的 read 循环逐项调用本函数，各行靠它分隔。
normalize_addr() {
	case "$1" in
		[a-zA-Z][a-zA-Z0-9+.-]*://*)
			printf '%s\n' "$1"
			;;
		*:*)
			printf 'udp://[%s]\n' "$1"
			;;
		*)
			printf '%s\n' "$1"
			;;
	esac
}

# 空格分隔的 UCI list 值 → 逐行规范化地址；空输入回退内置默认
dns_list() {
	RAW="$1"
	DEFAULTS="$2"
	[ -n "$RAW" ] || RAW="$DEFAULTS"
	printf '%s\n' "$RAW" | tr ' \t' '\n\n' | sed '/^$/d' | while IFS= read -r addr; do
		normalize_addr "$addr"
	done
}

rule_active() { [ -s "$RULES_DIR/$1" ]; }
geo_active() { [ -s "$GEO_DIR/$1" ]; }

LOCAL_LIST="$(dns_list "$LOCAL_DNS_RAW" "223.5.5.5 119.29.29.29")"
REMOTE_LIST="$(dns_list "$REMOTE_DNS_RAW" "tls://8.8.8.8")"

# 特性开关（决定主序列分支）
HAVE_HOSTS=0
rule_active hosts.txt && HAVE_HOSTS=1
HAVE_REDIRECT=0
rule_active redirect.txt && HAVE_REDIRECT=1
HAVE_WHITELIST=0
rule_active whitelist.txt && HAVE_WHITELIST=1
HAVE_BLOCKLIST=0
[ "$ADBLOCK" = "1" ] && rule_active blocklist.txt && HAVE_BLOCKLIST=1
HAVE_GREYLIST=0
rule_active greylist.txt && HAVE_GREYLIST=1
HAVE_GEOSITE=0
geo_active geosite.dat && HAVE_GEOSITE=1
HAVE_GEOIP=0
geo_active geoip.dat && HAVE_GEOIP=1

# ------------------------------------------------------------ YAML 输出

emit_upstreams() {
	# YAML block sequence：每项独立一行，不写逗号
	while IFS= read -r addr; do
		[ -n "$addr" ] || continue
		printf '        - addr: %s\n' "$(yaml_quote "$addr")"
	done <<< "$1"
}

emit_header() {
	cat <<EOF
# OxiDNS configuration generated by luci-app-oxidns.
# Source of truth: UCI oxidns.main (LuCI: Services -> OxiDNS -> DNS Settings).
# Do not edit this file by hand -- changes are overwritten on next apply/restart.
# To manage oxidns with your own custom.yaml, switch config_mode to custom.

log:
  level: $LOG_LEVEL

api:
  http:
    listen: ":$API_PORT"
    webui:
      root: "./webui"

plugins:
EOF
}

emit_providers() {
	if [ "$HAVE_HOSTS" = "1" ]; then
		cat <<'EOF'
  - tag: hosts_main
    type: hosts
    args:
      files:
        - /etc/oxidns/rule/hosts.txt
      short_circuit: true

EOF
	fi

	if [ "$HAVE_REDIRECT" = "1" ]; then
		cat <<'EOF'
  - tag: redirect_main
    type: redirect
    args:
      files:
        - /etc/oxidns/rule/redirect.txt

EOF
	fi

	if [ "$HAVE_BLOCKLIST" = "1" ]; then
		cat <<'EOF'
  - tag: blocklist
    type: domain_set
    args:
      files:
        - /etc/oxidns/rule/blocklist.txt

EOF
	fi

	if [ "$HAVE_WHITELIST" = "1" ]; then
		cat <<'EOF'
  - tag: whitelist
    type: domain_set
    args:
      files:
        - /etc/oxidns/rule/whitelist.txt

EOF
	fi

	if [ "$HAVE_GREYLIST" = "1" ]; then
		cat <<'EOF'
  - tag: greylist
    type: domain_set
    args:
      files:
        - /etc/oxidns/rule/greylist.txt

EOF
	fi

	if [ "$HAVE_GEOSITE" = "1" ]; then
		cat <<EOF
  - tag: geosite_cn
    type: geosite
    args:
      file: "$GEO_DIR/geosite.dat"
      selectors:
        - "cn"

EOF
	fi

	if [ "$HAVE_GEOIP" = "1" ]; then
		cat <<EOF
  - tag: geoip_cn
    type: geoip
    args:
      file: "$GEO_DIR/geoip.dat"
      selectors:
        - "cn"

EOF
	fi
}

emit_cache() {
	if [ "$CACHE_ENABLED" = "1" ]; then
		cat <<EOF
  - tag: cache_main
    type: cache
    args:
      size: $CACHE_SIZE
      short_circuit: true
      cache_negative: true

EOF
	fi
}

emit_forwarders() {
	cat <<EOF
  - tag: forward_local
    type: forward
    args:
      concurrent: $CONCURRENT
      response_selection: $RESPONSE_SELECTION
      upstreams:
$(emit_upstreams "$LOCAL_LIST")

  - tag: forward_remote
    type: forward
    args:
      concurrent: $CONCURRENT
      response_selection: $RESPONSE_SELECTION
      upstreams:
$(emit_upstreams "$REMOTE_LIST")

EOF
}

emit_sequences() {
	cat <<'EOF'
  - tag: seq_local
    type: sequence
    args:
      - exec: $forward_local
      - exec: accept

  - tag: seq_remote
    type: sequence
    args:
      - exec: $forward_remote
      - exec: accept

  - tag: seq_blocked
    type: sequence
    args:
      - exec: "black_hole 0.0.0.0 ::"
      - exec: accept

EOF

	# 兜底解析序列：geosite 命中走国内；灰名单强制走远程；默认先走国内，
	# geoip 可用时响应 IP 非国内则重走远程（纠偏国内 CDN 误判）。
	cat <<'EOF'
  - tag: seq_resolve
    type: sequence
    args:
EOF
	if [ "$HAVE_GEOSITE" = "1" ]; then
		cat <<'EOF'
      - matches: "qname $geosite_cn"
        exec: goto seq_local
EOF
	fi
	if [ "$HAVE_GREYLIST" = "1" ]; then
		cat <<'EOF'
      - matches: "qname $greylist"
        exec: goto seq_remote
EOF
	fi
	if [ "$HAVE_GEOIP" = "1" ]; then
		cat <<'EOF'
      - exec: $forward_local
      - matches: "!resp_ip $geoip_cn"
        exec: goto seq_remote
      - exec: accept
EOF
	else
		cat <<'EOF'
      - exec: $forward_remote
      - exec: accept
EOF
	fi
	cat <<'EOF'

  - tag: main_sequence
    type: sequence
    args:
EOF
	if [ "$HAVE_HOSTS" = "1" ]; then
		printf '      - exec: $hosts_main\n'
	fi
	if [ "$HAVE_REDIRECT" = "1" ]; then
		printf '      - exec: $redirect_main\n'
	fi
	if [ "$HAVE_WHITELIST" = "1" ]; then
		cat <<'EOF'
      - matches: "qname $whitelist"
        exec: goto seq_local
EOF
	fi
	if [ "$HAVE_BLOCKLIST" = "1" ]; then
		cat <<'EOF'
      - matches: "qname $blocklist"
        exec: goto seq_blocked
EOF
	fi
	if [ "$CACHE_ENABLED" = "1" ]; then
		cat <<'EOF'
      - exec: $cache_main
      - matches: "!has_resp"
        exec: $seq_resolve
EOF
	else
		cat <<'EOF'
      - exec: $seq_resolve
EOF
	fi
	printf '      - exec: accept\n'
	cat <<EOF

  - tag: udp_server
    type: udp_server
    args:
      entry: main_sequence
      listen: ":$LISTEN_PORT"

  - tag: tcp_server
    type: tcp_server
    args:
      entry: main_sequence
      listen: ":$LISTEN_PORT"
EOF
}

case "${1:-}" in
	--check)
		# 校验模式：产物先落临时文件（TMPDIR），check 通过后再输出到 stdout。
		# 校验失败时 stderr 带出 oxidns check 的原始输出，退出码非 0。
		TMP_OUT="$(mktemp "${TMPDIR:-/tmp}/oxidns-gen.XXXXXX")"
		trap 'rm -f "$TMP_OUT"' EXIT
		{
			emit_header
			emit_providers
			emit_cache
			emit_forwarders
			emit_sequences
		} > "$TMP_OUT"
		CHECK_OUT="$("$OXIDNS_BIN" check -c "$TMP_OUT" 2>&1)" || {
			printf '%s\n' "$CHECK_OUT" >&2
			exit 2
		}
		cat "$TMP_OUT"
		;;
	*)
		emit_header
		emit_providers
		emit_cache
		emit_forwarders
		emit_sequences
		;;
esac
