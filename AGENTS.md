# AGENTS.md

## Repository Background

`luci-app-oxidns` is the OpenWrt LuCI management application for OxiDNS. It provides the web UI and rpcd backend used to install and manage an `oxidns` runtime on OpenWrt.

This repository does not contain the OxiDNS Rust core source code, and it does not contain the OpenWrt `oxidns` core package build implementation. The current LuCI workflow installs the OxiDNS core from official GitHub release archives or from an uploaded archive/binary, verifies release digests where available, and manages the installed binary plus WebUI files directly. OpenWrt package-managed core installation through `opkg` or `apk` is not the default workflow in this repository.

## Main Responsibilities

- LuCI pages: `Basic Settings` (config source switch: default template rendered from UCI params to `/var/etc/oxidns/config.yaml` via `root/usr/libexec/oxidns/gen-default-config.sh`, or custom `/etc/oxidns/custom.yaml` — the upgrade-safe default), `Core & Settings` (merged status table incl. config mode + core binary management + settings), `DNS Hijack`, configuration, rule file editing, geo data, and logs. The former `Overview` / `Core` pages were merged into `Core & Settings`; DNS hijack became its own page.
- rpcd backend: status, service control, boot enablement, core install/reinstall/upload/remove actions, config read/write/validate, defaults get/save (mode + template params; save renders + validates before persisting), rule file read/write, log access, and LuCI integration settings.
- Target mapping contract files used to align supported OpenWrt architectures with OxiDNS release targets.
- LuCI package builds: released artifacts are compiled by the official OpenWrt SDK (`.github/workflows/build-packages.yml`) into the apk-tools 3 ADB container format used by OpenWrt 25.12, so devices and the official ImageBuilder can consume them directly. `scripts/build-luci-package.sh` can still produce `ipk` and apk-tools 2.x style `.apk` locally for offline testing, but that output is not the release format and must not be used to assemble ImageBuilder images.
- Internationalization: Simplified Chinese translations are shipped as `luci-i18n-oxidns-zh-cn`.

## Repository Relationships

- `../oxidns`: OxiDNS Rust core repository. Owns the core program, generic releases, generic binaries, Docker images, and non-OpenWrt artifacts.
- `../luci-app-oxidns`: this repository. Owns the LuCI management app, rpcd backend, LuCI package release, and OpenWrt-facing runtime integration.

## Boundaries

- `root/usr/share/oxidns/targets.json` is an interface contract for mapping OpenWrt device architectures to OxiDNS release targets.
- Frontend pages must call system operations through the rpcd backend. Do not perform shell/system actions directly in LuCI JavaScript.
- The configuration page is a full YAML editor. It may edit any part of the OxiDNS config, including plugin configuration, but must validate through the rpcd backend before saving.
- The rule files page edits rule list files through the rpcd backend only. Writes must stay inside the rule directory (default `/etc/oxidns/rule`, overridable with `oxidns.main.rules_dir`), accept only single-level `.txt` names, and never escape it.
- GitHub tokens and other secrets must not be echoed to UI, logs, or RPC error messages.
- Development must consider both OpenWrt LuCI package environments: `opkg` / `ipk` on older releases and `apk` / `apk` packages on newer releases. LuCI app package build, install, upgrade, removal, validation, and LuCI Software upload behavior should remain compatible with both unless a change explicitly scopes one environment out.

## Key Paths

- `htdocs/luci-static/resources/view/oxidns/`: LuCI JavaScript pages.
- `root/usr/libexec/rpcd/luci.oxidns`: rpcd shell backend.
- `root/usr/libexec/oxidns/gen-default-config.sh`: renders the default config template from UCI params (degrades gracefully when rule files / geo data are missing; normalizes bare IPv6 upstreams to `udp://[addr]`). Run standalone with `OXIDNS_GEN_FROM_ENV=1` + `OXIDNS_GEN_*` variables for testing.
- `root/usr/share/luci/menu.d/luci-app-oxidns.json`: LuCI menu entries.
- `root/usr/share/rpcd/acl.d/luci-app-oxidns.json`: rpcd ACL.
- `root/usr/share/oxidns/`: OxiDNS LuCI contract files such as target mappings.
- `po/zh_Hans/oxidns.po`: Simplified Chinese translation.
- `scripts/build-luci-package.sh`: local (offline) LuCI package build script; produces `ipk` / apk-tools 2.x `.apk` for testing, not for release.
- `scripts/check-apk.py`: verifies that a `.apk` is an apk-tools 3 ADB container and asserts its package name / architecture / members.
- `scripts/check.sh`: fast static/contract checks (CI step 1), including the default-template render regression (`scripts/defaults-check.mjs`) and the rpcd defaults stub tests (`scripts/defaults-rpc-check.sh`). `scripts/check-all.sh`: local full suite mirroring all 4 CI steps (slow; integration/hijack/core-update spawn many node subprocesses). `scripts/release-check.sh`: validates already-built artifacts in a dist directory (it no longer builds anything).

## Common Validation

```sh
# Fast checks (CI step 1); this is what to run after ordinary edits.
scripts/check.sh

# Full local suite = all 4 CI steps. Slow; run in background.
scripts/check-all.sh

# In the WorkBuddy sandbox: set TMPDIR into the workspace (shim blocks rm in /tmp),
# and note integration-check's symlink test cannot run under the sandbox (CI only).
# release-check.sh no longer builds; point it at a dist directory holding SDK-built
# artifacts (see .github/workflows/build-packages.yml).
scripts/release-check.sh v1.5-r1 dist
```

## Commit Notes

- Follow the existing Conventional Commit style for LuCI app changes.
- Changes to package management, config writes, service control, or log access should be checked against rpcd ACLs, frontend callers, and local validation scripts.
