# Changelog

## 1.2.801 - 2026-12-01

### Fixed

- Pass the desktop interface language through the Agent plugin bridge and command runtime so literature review scope questions use the selected interface language, independently of the user message and document output language.
- Localize keyword, outline, paper-selection and full-text recovery card titles, controls, help, validation and upload messages; preserve edited content when switching the interface language.
- Localize the legacy DOC conversion warning on literature review source-import cards.
- Requires Literature Review Plugin 0.5.66 together with this desktop update; updating the plugin alone cannot update an older Host.

### Validation

- Cover the Agent-to-plugin language metadata, command-runtime propagation, English cards with Chinese requests, language switching, retained drafts and submitted-card state.

## 1.2.401 - 2026-10-23

### Fixed

- Accept valid macOS update packages during CPU architecture checks.
- Preserve the Developer ID requirement when staging macOS updates and compare update version characters consistently.
- Hide empty User Memories pagination and count seven-day activated-skill recalls and invocations correctly.
- Include `ignore` in packaged Memory.
- Verify SQLite 13 N-API prebuilds in Memory runtime packages.
- Retry temporary Linux Gateway bootstrap HTTP 503 responses.
- Improve Windows installer builds by avoiding redundant native rebuilds, isolating edition outputs, and retrying transient signing and file-lock errors.

### Changed

- Route host-managed file access through approvals, including directory traversal, search, edits, and PDF/DOCX text reads; keep runtime state and plugin discovery isolated from unapproved projects.
- Rename the managed Agent integration to product-neutral environment variables, request fields, authentication headers, and health fields. Applications embedding the managed Agent must update their integration together with the Agent.
- Require Node.js 22.23.4+ (22.x), 24.22.1+ (24.x), or 26.12.1+ (26.x) for the Linux CLI installer.

- Upgrade Electron to `43.8.1` and `better-sqlite3` to `^13.0.3`; align native runtime packaging with the bundled N-API binaries.
- Pin the standalone Memory executable to Node.js 24.22.1 with `@yao-pkg/pkg` 6.24.0, and retain both glibc and musl SQLite variants for Linux targets.
- Synchronize Memmy Desktop and Agent to `1.2.401`; Memory remains independently versioned at `2.1.7`.
