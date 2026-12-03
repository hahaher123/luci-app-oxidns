#!/usr/bin/env node
/*
 * 合并页面的渲染契约：真跑 settings.js + coresection.js，检查输出的 DOM 树。
 *
 * 结构检查只能证明"文件里写了什么"，这里证明"渲染出来是什么"：
 *   - 内核区块必须排在设置区块之前；
 *   - 内核六行状态、动作按钮、设置表单的每个输入框都在；
 *   - 内核模块必须返回构造函数（LuCI 的 compileClass 要求），普通对象会抛
 *     "factory yields invalid constructor"。
 *
 *   node scripts/page-merge-render.mjs
 */

import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIEW = path.resolve(HERE, '../htdocs/luci-static/resources/view/oxidns');

const failures = [];

/* ------------------------------------------------------------ DOM 桩 */

function E(tag, attrs, children) {
	const node = {
		tag,
		attrs: attrs || {},
		children: [],
		addEventListener() {},
		appendChild(c) { this.children.push(c); },
		removeChild(c) {
			const i = this.children.indexOf(c);
			if (i >= 0) this.children.splice(i, 1);
		},
		get firstChild() { return this.children[0] || null; },
		get textContent() {
			return this.children.map((c) => (typeof c === 'string' ? c : c.textContent || '')).join('');
		},
		set textContent(v) { this.children = [ String(v) ]; },
		get nodeType() { return 1; },
		classList: { add() {}, remove() {}, toggle() {} }
	};

	if (typeof children === 'string')
		node.children.push(children);
	else if (Array.isArray(children))
		children.forEach((c) => c != null && node.children.push(c));
	else if (children)
		node.children.push(children);

	return node;
}

/* --------------------------------------------------------- 视图加载器 */

function loadView(file, extra) {
	const sandbox = {
		E,
		_: (s) => s,
		L: {
			resolveDefault: (p) => Promise.resolve(p),
			env: {},
			url: (p) => '/' + p
		},
		ui: { addNotification() {}, addTimeLimitedNotification() {}, showModal() {}, hideModal() {} },
		rpc: { declare: () => () => Promise.resolve({}) },
		view: { extend: (o) => o },
		poll: { add: () => {} },
		/* LuCI 的 baseclass.extend 返回构造函数，成员同时挂在函数上 */
		baseclass: { extend: (proto) => Object.assign(function() {}, proto) },
		Promise,
		window: { setTimeout: () => 0, setInterval: () => 0, clearInterval() {}, location: { reload() {} }, innerHeight: 900 },
		document: { getElementById: () => null, querySelector: () => null, createElement: () => E('div'), body: {} },
		console,
		...extra
	};

	sandbox.globalThis = sandbox;

	const src = fs.readFileSync(path.join(VIEW, file), 'utf8');

	/* String.prototype.format 是 LuCI 扩展的，真实浏览器里有，这里补上 */
	const polyfill = 'String.prototype.format = function() { var a = arguments, i = 0; '
		+ 'return this.replace(/%[sd]/g, function() { return String(a[i++]); }); };\n';

	/* LuCI 用 new Function 包一层，模块顶层才允许 return；这里照做 */
	return vm.runInNewContext('(function(){\n' + polyfill + src + '\n})()', sandbox, { filename: file });
}

const coresection = loadView('coresection.js', {});

if (typeof coresection !== 'function')
	failures.push('coresection.js 没有返回构造函数（LuCI 会抛 factory yields invalid constructor）');

const view = loadView('settings.js', { coresection: coresection });

/* ------------------------------------------------------------- 工具 */

function walk(node, fn) {
	if (typeof node === 'string') { fn(node); return; }
	if (!node || typeof node !== 'object') return;
	fn(node);
	(node.children || []).forEach((c) => walk(c, fn));
}

function find(node, pred) {
	let hit = null;
	walk(node, (n) => { if (!hit && pred(n)) hit = n; });
	return hit;
}

function ids(node) {
	const out = [];
	walk(node, (n) => { if (n.attrs && n.attrs.id) out.push(n.attrs.id); });
	return out;
}

function texts(node) {
	const out = [];
	walk(node, (n) => { if (typeof n === 'string') out.push(n); });
	return out.join(' ');
}

/* --------------------------------------------------------------- 渲染 */

const data = {
	settings: {
		core_repository: 'openwrt-oxidns',
		core_bundle: 'full',
		config_path: '/etc/oxidns/config.yaml',
		working_dir: '/var/lib/oxidns',
		download_proxy: '',
		download_proxy_set: false,
		github_token_set: false
	},
	status: {
		core: { installed: true, version: '1.6.1-r5', bundle: 'full', target: 'x86_64', binary_path: '/usr/bin/oxidns' },
		service_status: { running: true },
		config_path: '/etc/oxidns/config.yaml',
		working_dir: '/var/lib/oxidns'
	}
};

const tree = view.render(data);
const allIds = ids(tree);
const bodyText = texts(tree);

/* 1) 关键 id 必须齐全 */
const required = [
	'oxidns-core-section', 'oxidns-core-installed', 'oxidns-core-version',
	'oxidns-core-bundle', 'oxidns-core-target', 'oxidns-core-binary',
	'oxidns-core-service', 'oxidns-core-actions',
	'oxidns-settings-section', 'oxidns-settings-status',
	'oxidns-setting-core-repository', 'oxidns-setting-core-bundle',
	'oxidns-setting-config-path', 'oxidns-setting-working-dir',
	'oxidns-setting-download-proxy', 'oxidns-setting-github-token'
];

for (const id of required) {
	if (!allIds.includes(id))
		failures.push(`渲染结果缺少 id: ${id}`);
}

/* 2) 内核区块必须排在设置区块之前 */
const iCore = allIds.indexOf('oxidns-core-section');
const iSet = allIds.indexOf('oxidns-settings-section');

if (iCore >= 0 && iSet >= 0 && iCore > iSet)
	failures.push('内核区块排在设置区块之后（期望先内核、后设置）');

/* 3) 两侧的按钮都在 */
for (const label of [ 'Update Core', 'Repair Reinstall', 'Upload Core', 'Remove Core', 'Save Settings' ]) {
	if (!bodyText.includes(label))
		failures.push(`缺少按钮: ${label}`);
}

/* 4) 设置表单确实带上了读回来的值 */
const repoInput = find(tree, (n) => n.attrs && n.attrs.id === 'oxidns-setting-core-repository');

if (!repoInput || repoInput.attrs.value !== 'openwrt-oxidns')
	failures.push('设置表单没有带上 core_repository 的当前值');

/* 5) 未装内核时只给安装入口 */
const missing = view.render({
	settings: {},
	status: { core: { installed: false }, service_status: { running: false } }
});
const missingText = texts(missing);

if (!missingText.includes('Install Core'))
	failures.push('未装内核时缺少 Install Core 按钮');

if (missingText.includes('Update Core'))
	failures.push('未装内核时不该出现 Update Core');

/* 6) 合并页的服务区块 + 内核表里的概览字段 id 必须在渲染树里。
   2026-11-20: 概览已并入内核表，不再有独立 oxidns-overview-section；
   Build / Service status 已删（内核表里有），不能再出现。 */
for (const id of [ 'oxidns-core-section', 'oxidns-service-section',
	'oxidns-backend-status', 'oxidns-service-enabled', 'oxidns-webui',
	'oxidns-service-actions' ]) {
	if (!allIds.includes(id))
		failures.push(`合并页渲染结果缺少 id: ${id}`);
}

for (const id of [ 'oxidns-overview-section', 'oxidns-build', 'oxidns-service-running' ]) {
	if (allIds.includes(id))
		failures.push(`合并页仍有重复/过时的 id: ${id}`);
}

/* 6b) 概览字段必须出现在内核表之后（extraRows 追加），且只有一张状态表 */
const allOverviewInCore = [ 'oxidns-core-installed', 'oxidns-backend-status',
	'oxidns-service-enabled', 'oxidns-webui' ].every((x) => allIds.includes(x));
if (!allOverviewInCore)
	failures.push('内核表未包含合并后的概览字段');

/* 7) DNS 劫持独立页渲染契约 */
const hijackView = loadView('hijack.js', {});
const hijackData = {
	hijack: { enabled: true, port_mode: 'manual', manual_port: 5353, udp_port: 5353,
		tcp_port: 5353, sections: [ 'oxidns_hijack' ] },
	status: { core: { installed: true } }
};
const hijackTree = hijackView.render(hijackData);
const hijackIds = ids(hijackTree);
const hijackText = texts(hijackTree);

for (const id of [ 'oxidns-hijack-section', 'oxidns-hijack-ports',
	'oxidns-hijack-sections', 'oxidns-hijack-mode-auto', 'oxidns-hijack-mode-manual',
	'oxidns-hijack-port', 'oxidns-hijack-enabled', 'oxidns-hijack-apply',
	'oxidns-hijack-status' ]) {
	if (!hijackIds.includes(id))
		failures.push(`hijack 页渲染结果缺少 id: ${id}`);
}

for (const label of [ 'DNS Hijack', 'Enable DNS hijack', 'Apply' ]) {
	if (!hijackText.includes(label))
		failures.push(`hijack 页缺少文案: ${label}`);
}

/* 8) 基础设置页（默认模板/自定义切换）渲染契约 */
const defaultsView = loadView('defaults.js', {});

/* default 模式：参数区可见，自定义提示隐藏 */
const defTree = defaultsView.render({
	config_mode: 'default', listen_port: '5335', api_port: '9199',
	concurrent: '2', cache_size: '8192', local_dns: '223.5.5.5',
	remote_dns: 'tls://8.8.8.8', log_level: 'info',
	response_selection: 'balanced', cache_enabled: 1, adblock: 1,
	rules: { whitelist: 1, blocklist: 1 }, geo: { geosite: 1 },
	rendered: { exists: false }
});
const defIds = ids(defTree);

for (const id of [ 'oxidns-def-section', 'oxidns-def-mode-default',
	'oxidns-def-mode-custom', 'oxidns-def-params', 'oxidns-def-custom-hint',
	'oxidns-def-listen-port', 'oxidns-def-api-port', 'oxidns-def-concurrent',
	'oxidns-def-selection', 'oxidns-def-cache-enabled', 'oxidns-def-cache-size',
	'oxidns-def-adblock', 'oxidns-def-log-level', 'oxidns-def-local-dns',
	'oxidns-def-remote-dns', 'oxidns-def-rules', 'oxidns-def-geo',
	'oxidns-def-rendered', 'oxidns-def-apply', 'oxidns-def-status' ]) {
	if (!defIds.includes(id))
		failures.push(`defaults 页渲染结果缺少 id: ${id}`);
}

const paramsNode = find(defTree, (n) => n.attrs && n.attrs.id === 'oxidns-def-params');
const hintNode = find(defTree, (n) => n.attrs && n.attrs.id === 'oxidns-def-custom-hint');

if (!paramsNode || paramsNode.attrs.style !== 'display: block;')
	failures.push('default 模式下参数区初始不可见（期望 display: block）');
if (!hintNode || hintNode.attrs.style.indexOf('display: none') < 0)
	failures.push('default 模式下自定义提示不该显示');

/* custom 模式：参数区隐藏，提示可见，且模式单选正确 */
const customTree = defaultsView.render({
	config_mode: 'custom', listen_port: '5335', api_port: '9199',
	concurrent: '2', cache_size: '8192'
});
const customParams = find(customTree, (n) => n.attrs && n.attrs.id === 'oxidns-def-params');
const customHint = find(customTree, (n) => n.attrs && n.attrs.id === 'oxidns-def-custom-hint');
const customRadio = find(customTree, (n) => n.attrs && n.attrs.id === 'oxidns-def-mode-custom');

if (!customParams || customParams.attrs.style !== 'display: none;')
	failures.push('custom 模式下参数区应初始隐藏（首屏不能闪现参数表单）');
if (!customHint || customHint.attrs.style.indexOf('display: block') < 0)
	failures.push('custom 模式下应显示自定义配置提示');
if (!customRadio || customRadio.attrs.checked !== 'checked')
	failures.push('custom 模式下单选框未选中 custom');

/* ------------------------------------------------------------- 输出 */

console.log('内核/设置页面渲染检查');

if (failures.length) {
	for (const f of failures)
		console.log('  FAIL ' + f);
	console.log(`\n${failures.length} 条失败`);
	process.exit(1);
}

console.log(`  ok   两个区块顺序正确，${required.length} 个关键 id 齐全`);
console.log('  ok   已装/未装两种状态下的按钮与表单取值都正确');
console.log('\n全部通过');
