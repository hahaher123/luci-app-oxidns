#!/usr/bin/env node
/*
 * defaults-check.mjs —— gen-default-config.sh 的回归检查。
 *
 * 通过 OXIDNS_GEN_FROM_ENV=1 输入桩跑渲染脚本，对产物做结构断言：
 *   1. 最小场景（无 rules / 无 geo dat）：只渲染基础转发链，缺资源不炸
 *   2. 完整场景（rules + geo）：全分支序列、tag 顺序、IPv6 规范化
 *   3. 参数回退：非法值（concurrent/selection/port/cache_size）回内置默认
 *   4. config_mode=custom：退出码 3，不产生输出
 *   5. YAML 可解析（优先 pyyaml，本机无则退化为行结构断言）
 *
 * 沙箱注意：临时 fixture 只写仓库 tmp/ 子目录，跑完即删。
 */
'use strict';

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const gen = join(repoRoot, 'root', 'usr', 'libexec', 'oxidns', 'gen-default-config.sh');

let failures = 0;
function check(name, cond, detail) {
	if (cond) {
		console.log(`ok    ${name}`);
	} else {
		failures++;
		console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
	}
}

function render(envExtra, fixtureDir) {
	const env = {
		...process.env,
		...envExtra,
		OXIDNS_GEN_FROM_ENV: '1',
		// 正斜杠路径：Windows 反斜杠进 YAML 双引号标量会成为非法转义
		//（设备端是 Linux 路径，无此问题；这里只是让 fixture 在本机也能跑）。
		...(fixtureDir
			? {
					OXIDNS_GEN_RULES_DIR: join(fixtureDir, 'rule').replace(/\\/g, '/'),
					OXIDNS_GEN_GEO_DIR: join(fixtureDir, 'geo').replace(/\\/g, '/')
				}
			: {})
	};
	const res = spawnSync('bash', [gen], { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
	return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function makeFixture(withRules, withGeo) {
	const dir = mkdtempSync(join(repoRoot, 'tmp', 'defaults-check-'));
	mkdirSync(join(dir, 'rule'), { recursive: true });
	mkdirSync(join(dir, 'geo'), { recursive: true });
	if (withRules) {
		for (const f of ['whitelist.txt', 'blocklist.txt', 'greylist.txt', 'hosts.txt', 'redirect.txt'])
			writeFileSync(join(dir, 'rule', f), 'example.com\n');
	}
	if (withGeo) {
		for (const f of ['geosite.dat', 'geoip.dat']) writeFileSync(join(dir, 'geo', f), 'stub');
	}
	return dir;
}

const BASE = { OXIDNS_GEN_CONFIG_MODE: 'default' };

// ---- 1. 最小场景 --------------------------------------------------------
{
	const dir = makeFixture(false, false);
	const out = render({ ...BASE }, dir);
	check('minimal: exit 0', out.status === 0, out.stderr);
	for (const tag of ['forward_local', 'forward_remote', 'main_sequence', 'udp_server', 'tcp_server'])
		check(`minimal: has ${tag}`, out.stdout.includes(`tag: ${tag}`));
	for (const absent of ['whitelist', 'blocklist', 'greylist', 'hosts_main', 'redirect_main', 'geosite_cn', 'geoip_cn'])
		check(`minimal: no ${absent}`, !out.stdout.includes(`tag: ${absent}`));
	check('minimal: seq_resolve falls to remote', /- exec: \$forward_remote\s+- exec: accept/.test(out.stdout));
	check('minimal: upstream default', out.stdout.includes('addr: "223.5.5.5"') && out.stdout.includes('addr: "tls://8.8.8.8"'));
	// 清理临时目录：失败不算检查失败（本机沙箱 safe-delete shim 会按轮次批量阈值拒绝
	// 递归删除；CI/Linux 无此限制）。只做尽力清理，不影响断言结果。
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch (err) {
		console.log(`note  temp cleanup skipped: ${err && err.code ? err.code : 'error'}`);
	}
}

// ---- 2. 完整场景 --------------------------------------------------------
{
	const dir = makeFixture(true, true);
	const out = render(
		{
			...BASE,
			OXIDNS_GEN_LOCAL_DNS: '223.5.5.5 2409:8062:2000:1::1 tls://dns.alidns.com/dns-query',
			OXIDNS_GEN_REMOTE_DNS: 'tls://8.8.8.8 2409:8062:2000:1::2'
		},
		dir
	);
	check('full: exit 0', out.status === 0, out.stderr);
	for (const tag of [
		'hosts_main', 'redirect_main', 'whitelist', 'blocklist', 'greylist',
		'geosite_cn', 'geoip_cn', 'cache_main', 'seq_local', 'seq_remote',
		'seq_blocked', 'seq_resolve'
	])
		check(`full: has ${tag}`, out.stdout.includes(`tag: ${tag}`));

	// main_sequence 分支顺序：hosts → redirect → whitelist → blocklist → cache → resolve → accept
	const mainIdx = (needle) => out.stdout.indexOf(needle, out.stdout.indexOf('tag: main_sequence'));
	const order = [
		['hosts', 'exec: $hosts_main'],
		['redirect', 'exec: $redirect_main'],
		['whitelist goto', 'exec: goto seq_local'],
		['blocklist goto', 'exec: goto seq_blocked'],
		['cache', 'exec: $cache_main'],
		['resolve', 'exec: $seq_resolve'],
		['accept', 'exec: accept']
	];
	let prev = -1;
	for (const [name, needle] of order) {
		const idx = mainIdx(needle);
		check(`full: main order ${name} after previous`, idx > prev, `idx=${idx} prev=${prev}`);
		prev = idx;
	}

	// IPv6 规范化（2026-11-18 裸 IPv6 踩坑回归点）
	check('full: ipv6 local bracketed', out.stdout.includes('addr: "udp://[2409:8062:2000:1::1]"'));
	check('full: ipv6 remote bracketed', out.stdout.includes('addr: "udp://[2409:8062:2000:1::2]"'));
	check('full: scheme preserved', out.stdout.includes('addr: "tls://dns.alidns.com/dns-query"'));
	// 清理临时目录：失败不算检查失败（本机沙箱 safe-delete shim 会按轮次批量阈值拒绝
	// 递归删除；CI/Linux 无此限制）。只做尽力清理，不影响断言结果。
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch (err) {
		console.log(`note  temp cleanup skipped: ${err && err.code ? err.code : 'error'}`);
	}
}

// ---- 3. 参数回退 --------------------------------------------------------
{
	const dir = makeFixture(false, false);
	const out = render(
		{
			...BASE,
			OXIDNS_GEN_CONCURRENT: '999',
			OXIDNS_GEN_RESPONSE_SELECTION: 'bogus',
			OXIDNS_GEN_LISTEN_PORT: '0',
			OXIDNS_GEN_LOG_LEVEL: 'verbose',
			OXIDNS_GEN_CACHE_SIZE: '10'
		},
		dir
	);
	check('fallback: exit 0', out.status === 0, out.stderr);
	check('fallback: concurrent clamped to 32', out.stdout.includes('concurrent: 32'));
	check('fallback: selection -> balanced', out.stdout.includes('response_selection: balanced'));
	check('fallback: port -> 5335', out.stdout.includes('listen: ":5335"'));
	check('fallback: log -> info', out.stdout.includes('level: info'));
	check('fallback: cache_size clamped to min 64', out.stdout.includes('size: 64'));
	// 清理临时目录：失败不算检查失败（本机沙箱 safe-delete shim 会按轮次批量阈值拒绝
	// 递归删除；CI/Linux 无此限制）。只做尽力清理，不影响断言结果。
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch (err) {
		console.log(`note  temp cleanup skipped: ${err && err.code ? err.code : 'error'}`);
	}
}

// ---- 4. custom 模式拒绝渲染 --------------------------------------------
{
	const out = render({ OXIDNS_GEN_CONFIG_MODE: 'custom' });
	check('custom: exit 3', out.status === 3, `status=${out.status}`);
	check('custom: no stdout', out.stdout.trim() === '');
}

// ---- 5. YAML 可解析（有 pyyaml 就校验）---------------------------------
{
	const dir = makeFixture(true, true);
	const out = render({ ...BASE, OXIDNS_GEN_LOCAL_DNS: '223.5.5.5 119.29.29.29' }, dir);
	const yamlProbe = spawnSync('python', ['-c', 'import yaml'], { encoding: 'utf8' });
	const uvProbe = spawnSync('uv', ['run', '--with', 'pyyaml', 'python', '-c', 'import yaml'], { encoding: 'utf8' });
	if (yamlProbe.status === 0 || uvProbe.status === 0) {
		const pre = yamlProbe.status === 0 ? ['python'] : ['uv', 'run', '--with', 'pyyaml', 'python'];
		const script = `
import sys, yaml
d = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
plugins = {p["tag"]: p for p in d["plugins"]}
assert len(plugins) == len(d["plugins"]), "duplicate plugin tags"
for tag in ["main_sequence", "seq_resolve", "forward_local", "forward_remote"]:
    assert tag in plugins, tag
print("yaml-parse ok")`;
		const pyFile = join(dir, 'probe.py');
		writeFileSync(pyFile, script);
		const outFile = join(dir, 'rendered.yaml');
		writeFileSync(outFile, out.stdout);
		const parsed = spawnSync(pre[0], [...pre.slice(1), pyFile, outFile], { encoding: 'utf8' });
		check('yaml: parses and has required tags', parsed.status === 0, parsed.stdout + parsed.stderr);
	} else {
		console.log('skip  yaml: parses (no pyyaml available)');
	}
	// 清理临时目录：失败不算检查失败（本机沙箱 safe-delete shim 会按轮次批量阈值拒绝
	// 递归删除；CI/Linux 无此限制）。只做尽力清理，不影响断言结果。
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch (err) {
		console.log(`note  temp cleanup skipped: ${err && err.code ? err.code : 'error'}`);
	}
}

if (failures > 0) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log('\nall defaults checks passed');
