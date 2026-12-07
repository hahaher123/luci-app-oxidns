'use strict';
'require view';
'require rpc';
'require ui';

/*
 * 基础设置页（默认配置模板 + 自定义配置切换）。
 *
 * config_mode=default：参数渲染为 /var/etc/oxidns/config.yaml 后启动，
 * 规则文件 / geo 数据缺失时由 gen-default-config.sh 自动降级跳过对应分支；
 * config_mode=custom：沿用 /etc/oxidns/custom.yaml（Configuration 页编辑），
 * 升级用户的缺省模式，行为与旧版本完全一致。
 *
 * 保存走 defaults_save：default 模式先渲染 + oxidns check 全部通过才落盘
 * 并按需重启服务，失败时 UCI 与运行中的服务都不受影响。
 */

var callDefaultsGet = rpc.declare({
	object: 'luci.oxidns',
	method: 'defaults_get',
	expect: {}
});

var callDefaultsSave = rpc.declare({
	object: 'luci.oxidns',
	method: 'defaults_save',
	params: [
		'config_mode', 'listen_port', 'log_level', 'local_dns', 'remote_dns',
		'concurrent', 'response_selection', 'cache_enabled', 'cache_size',
		'adblock', 'api_port'
	],
	expect: {}
});

var state = {};

function valueOrDash(value) {
	if (value === null || value === undefined || value === '')
		return '-';
	return value;
}

function statusBadge(text, good) {
	return E('span', {
		'class': good ? 'label label-success' : 'label label-warning'
	}, text);
}

function renderRow(label, value, id) {
	var attrs = { 'class': 'td left' };
	if (id)
		attrs.id = id;

	return E('div', { 'class': 'tr' }, [
		E('div', { 'class': 'td left', 'style': 'width: 240px' }, label),
		E('div', attrs, valueOrDash(value))
	]);
}

function setNodeContent(node, value) {
	while (node.firstChild)
		node.removeChild(node.firstChild);

	if (value && value.nodeType)
		node.appendChild(value);
	else
		node.textContent = valueOrDash(value);
}

function selectedMode() {
	var box = document.querySelector('input[name="oxidns-def-mode"]:checked');
	return (box && box.value === 'default') ? 'default' : 'custom';
}

function setDefaultsStatus(message, danger) {
	var node = document.getElementById('oxidns-def-status');
	if (!node)
		return;
	node.textContent = message || '';
	node.className = danger ? 'alert-message error' : 'alert-message info';
}

/* 后端把空白分隔的每一段当作一个 upstream，textarea 里的换行同样并入列表 */
function normalizeDnsList(text) {
	return String(text || '').trim().replace(/\s+/g, ' ');
}

function ruleBadgeList(rules) {
	var names = [
		['whitelist', _('Whitelist')],
		['blocklist', _('Blacklist')],
		['greylist', _('Greylist')],
		['hosts', 'hosts'],
		['redirect', _('Redirect')]
	];
	var nodes = [];

	names.forEach(function(pair) {
		var ok = !!(rules && rules[pair[0]]);
		nodes.push(E('span', {
			'class': ok ? 'label label-success' : 'label label-default',
			'style': 'margin-right: .4em;'
		}, pair[1] + (ok ? ' ✓' : ' —')));
	});

	return nodes.length ? nodes : '-';
}

function geoBadgeList(geo) {
	var names = [
		['geosite', 'geosite.dat'],
		['geoip', 'geoip.dat']
	];
	var nodes = [];

	names.forEach(function(pair) {
		var ok = !!(geo && geo[pair[0]]);
		nodes.push(E('span', {
			'class': ok ? 'label label-success' : 'label label-default',
			'style': 'margin-right: .4em;'
		}, pair[1] + (ok ? ' ✓' : ' —')));
	});

	return nodes.length ? nodes : '-';
}

/* default 模式才暴露参数区；custom 模式提示去 Configuration 页编辑 */
function syncModeSections() {
	var isDefault = (selectedMode() === 'default');

	var params = document.getElementById('oxidns-def-params');
	if (params)
		params.style.display = isDefault ? 'block' : 'none';

	var customHint = document.getElementById('oxidns-def-custom-hint');
	if (customHint)
		customHint.style.display = isDefault ? 'block' : 'none';
}

function validateInputs() {
	function intValue(id) {
		var node = document.getElementById(id);
		return node ? String(node.value || '').trim() : '';
	}

	var listenPort = intValue('oxidns-def-listen-port');
	if (!/^[0-9]+$/.test(listenPort) || +listenPort < 1 || +listenPort > 65535)
		return _('Listen port must be a number between 1 and 65535.');

	var apiPort = intValue('oxidns-def-api-port');
	if (!/^[0-9]+$/.test(apiPort) || +apiPort < 1 || +apiPort > 65535)
		return _('API port must be a number between 1 and 65535.');

	var concurrent = intValue('oxidns-def-concurrent');
	if (!/^[0-9]+$/.test(concurrent) || +concurrent < 1 || +concurrent > 32)
		return _('Concurrent queries must be a number between 1 and 32.');

	var cacheSize = intValue('oxidns-def-cache-size');
	if (!/^[0-9]+$/.test(cacheSize) || +cacheSize < 64 || +cacheSize > 1048576)
		return _('Cache size must be a number between 64 and 1048576 (entries).');

	var localDns = document.getElementById('oxidns-def-local-dns');
	var remoteDns = document.getElementById('oxidns-def-remote-dns');
	if (localDns && !normalizeDnsList(localDns.value))
		return _('Specify at least one local (domestic) DNS upstream.');
	if (remoteDns && !normalizeDnsList(remoteDns.value))
		return _('Specify at least one remote (foreign) DNS upstream.');

	return null;
}

function applyState(d) {
	d = d || {};

	var modeDefault = document.getElementById('oxidns-def-mode-default');
	var modeCustom = document.getElementById('oxidns-def-mode-custom');
	var mode = (d.config_mode === 'default') ? 'default' : 'custom';

	if (modeDefault)
		modeDefault.checked = (mode === 'default');
	if (modeCustom)
		modeCustom.checked = (mode === 'custom');

	function setValue(id, value) {
		var node = document.getElementById(id);
		if (node && document.activeElement !== node)
			node.value = (value == null) ? '' : String(value);
	}

	setValue('oxidns-def-listen-port', d.listen_port);
	setValue('oxidns-def-api-port', d.api_port);
	setValue('oxidns-def-concurrent', d.concurrent);
	setValue('oxidns-def-cache-size', d.cache_size);
	setValue('oxidns-def-local-dns', d.local_dns);
	setValue('oxidns-def-remote-dns', d.remote_dns);

	var level = document.getElementById('oxidns-def-log-level');
	if (level)
		level.value = d.log_level || 'info';

	var selection = document.getElementById('oxidns-def-selection');
	if (selection)
		selection.value = d.response_selection || 'balanced';

	var cacheBox = document.getElementById('oxidns-def-cache-enabled');
	if (cacheBox)
		cacheBox.checked = (d.cache_enabled != 0);

	var adblockBox = document.getElementById('oxidns-def-adblock');
	if (adblockBox)
		adblockBox.checked = (d.adblock != 0);

	setNodeContent(document.getElementById('oxidns-def-rules'), ruleBadgeList(d.rules));
	setNodeContent(document.getElementById('oxidns-def-geo'), geoBadgeList(d.geo));

	var rendered = d.rendered || {};
	setNodeContent(document.getElementById('oxidns-def-rendered'),
		rendered.exists
			? '%s (mtime %s)'.format(rendered.path || '-', rendered.mtime || '-')
			: _('not rendered yet'));

	syncModeSections();
}

function refreshDefaults() {
	return L.resolveDefault(callDefaultsGet(), {}).then(function(d) {
		state = d || {};
		applyState(state);
		return state;
	});
}

function saveDefaults() {
	var err = validateInputs();
	if (err) {
		setDefaultsStatus(err, true);
		return Promise.resolve();
	}

	function intValue(id) {
		var node = document.getElementById(id);
		return node ? String(node.value || '').trim() : '';
	}

	var cacheEnabled = document.getElementById('oxidns-def-cache-enabled');
	var adblockBox = document.getElementById('oxidns-def-adblock');
	var level = document.getElementById('oxidns-def-log-level');
	var selection = document.getElementById('oxidns-def-selection');
	var localDns = document.getElementById('oxidns-def-local-dns');
	var remoteDns = document.getElementById('oxidns-def-remote-dns');

	ui.showModal(_('OxiDNS'), [
		E('p', {}, _('Validating and applying DNS settings...'))
	]);

	return L.resolveDefault(callDefaultsSave(
		selectedMode(),
		intValue('oxidns-def-listen-port'),
		level ? level.value : 'info',
		localDns ? normalizeDnsList(localDns.value) : '',
		remoteDns ? normalizeDnsList(remoteDns.value) : '',
		intValue('oxidns-def-concurrent'),
		selection ? selection.value : 'balanced',
		cacheEnabled ? !!cacheEnabled.checked : false,
		intValue('oxidns-def-cache-size'),
		adblockBox ? !!adblockBox.checked : false,
		intValue('oxidns-def-api-port')
	), null).then(function(result) {
		ui.hideModal();

		if (!result || result.ok === false) {
			setDefaultsStatus((result && (result.message || result.error)) || _('Failed to apply settings'), true);
			return refreshDefaults();
		}

		applyState(result);
		setDefaultsStatus(result.config_mode === 'default'
			? (result.restarted === 'yes'
				? _('Settings applied with the rendered config; the service has been restarted.')
				: _('Settings applied with the rendered config. Start the service to load it.'))
			: _('Custom config mode saved. The config file itself is managed on the Configuration page.'),
			false);
		return refreshDefaults();
	}).catch(function(e) {
		ui.hideModal();
		setDefaultsStatus(e.message || String(e), true);
		return refreshDefaults();
	});
}

return view.extend({
	load: function() {
		return L.resolveDefault(callDefaultsGet(), {});
	},

	render: function(data) {
		state = data || {};
		var isDefault = (state.config_mode === 'default');

		function radio(id, value, label, checked) {
			return E('label', { 'style': 'display: block; margin-bottom: .35em;' }, [
				E('input', {
					'id': id,
					'type': 'radio',
					'name': 'oxidns-def-mode',
					'value': value,
					'checked': checked ? 'checked' : null,
					'style': 'margin-right: .5em;',
					'change': function() { syncModeSections(); }
				}),
				label
			]);
		}

		function fieldLabel(text) {
			return E('div', { 'style': 'font-weight: bold; margin: .8em 0 .25em;' }, text);
		}

		function textInput(id, placeholder, width) {
			return E('input', {
				'id': id,
				'type': 'text',
				'placeholder': placeholder || '',
				'style': 'width: %s;'.format(width || '12em')
			});
		}

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Basic Settings')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Choose between a managed default config rendered from the parameters below, or your own config file. In custom mode the config file is edited on the Configuration page and these parameters are ignored.')),

			E('div', { 'class': 'cbi-section', 'id': 'oxidns-def-section' }, [
				fieldLabel(_('Config source')),
				radio('oxidns-def-mode-default', 'default',
					_('Default template (rendered from the parameters below)'), state.config_mode === 'default'),
				radio('oxidns-def-mode-custom', 'custom',
					_('Custom config file (/etc/oxidns/custom.yaml)'),
					state.config_mode !== 'default'),

				E('div', {
					'id': 'oxidns-def-custom-hint',
					'class': 'alert-message info',
					'style': 'margin: .75em 0; display: %s;'.format(isDefault ? 'none' : 'block')
				}, _('Custom mode: edit /etc/oxidns/custom.yaml on the Configuration page. The parameters below are not used.')),

				E('div', {
					'id': 'oxidns-def-params',
					'style': 'display: %s;'.format(isDefault ? 'block' : 'none')
				}, [
					fieldLabel(_('Listener')),
					E('div', { 'style': 'display: flex; flex-wrap: wrap; gap: 1em;' }, [
						E('label', {}, [ _('DNS listen port'), ' ', textInput('oxidns-def-listen-port', '5335', '7em') ]),
						E('label', {}, [ _('API port'), ' ', textInput('oxidns-def-api-port', '9199', '7em') ])
					]),

					fieldLabel(_('Upstream servers')),
					E('div', { 'style': 'font-size: .9em; color: #666; margin-bottom: .25em;' },
						_('One or more servers separated by spaces or newlines. Supported: IP, udp://host:port, tls://host, https://host:port. Bare IPv6 addresses are wrapped automatically.')),
					E('div', { 'style': 'margin-bottom: .4em;' }, [
						E('div', {}, _('Local (domestic) upstreams')),
						E('textarea', {
							'id': 'oxidns-def-local-dns',
							'rows': 3,
							'style': 'width: 34em; font-family: monospace;'
						})
					]),
					E('div', {}, [
						E('div', {}, _('Remote (foreign) upstreams')),
						E('textarea', {
							'id': 'oxidns-def-remote-dns',
							'rows': 3,
							'style': 'width: 34em; font-family: monospace;'
						})
					]),

					fieldLabel(_('Resolution')),
					E('div', { 'style': 'display: flex; flex-wrap: wrap; gap: 1em;' }, [
						E('label', {}, [ _('Concurrent queries'), ' ', textInput('oxidns-def-concurrent', '2', '5em') ]),
						E('label', {}, [
							_('Response selection'), ' ',
							E('select', { 'id': 'oxidns-def-selection', 'style': 'width: 14em;' }, [
								E('option', { 'value': 'fastest' }, 'fastest'),
								E('option', { 'value': 'balanced' }, 'balanced'),
								E('option', { 'value': 'prefer_positive' }, 'prefer_positive'),
								E('option', { 'value': 'consensus' }, 'consensus')
							])
						])
					]),

					fieldLabel(_('Cache')),
					E('div', { 'style': 'display: flex; flex-wrap: wrap; gap: 1em;' }, [
						E('label', {}, [
							E('input', {
								'id': 'oxidns-def-cache-enabled',
								'type': 'checkbox',
								'style': 'margin-right: .5em;'
							}),
							_('Enable DNS cache')
						]),
						E('label', {}, [ _('Cache size (entries)'), ' ', textInput('oxidns-def-cache-size', '8192', '8em') ])
					]),

					fieldLabel(_('Filtering')),
					E('div', {}, [
						E('label', {}, [
							E('input', {
								'id': 'oxidns-def-adblock',
								'type': 'checkbox',
								'style': 'margin-right: .5em;'
							}),
							_('Enable ad blocking (blocklist)')
						])
					]),

					fieldLabel(_('Logging')),
					E('div', {}, [
						E('label', {}, [
							_('Log level'), ' ',
							E('select', { 'id': 'oxidns-def-log-level', 'style': 'width: 9em;' }, [
								E('option', { 'value': 'debug' }, 'debug'),
								E('option', { 'value': 'info' }, 'info'),
								E('option', { 'value': 'warn' }, 'warn'),
								E('option', { 'value': 'error' }, 'error')
							])
						])
					])
				]),

				fieldLabel(_('Resources used by the default template')),
				E('div', { 'class': 'table cbi-section-table', 'style': 'margin-bottom: .75em;' }, [
					renderRow(_('Rule files'), '-', 'oxidns-def-rules'),
					renderRow(_('Geo data'), '-', 'oxidns-def-geo'),
					renderRow(_('Rendered config'), '-', 'oxidns-def-rendered')
				]),

				E('div', { 'class': 'cbi-button-row' }, [
					E('button', {
						'id': 'oxidns-def-apply',
						'class': 'btn cbi-button cbi-button-positive',
						'click': function(ev) {
							ev.preventDefault();
							return saveDefaults();
						}
					}, _('Save & Apply'))
				]),

				E('div', { 'id': 'oxidns-def-status', 'style': 'margin-top: 1em;' })
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
