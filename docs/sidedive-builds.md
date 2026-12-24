# SideDive experimental builds

[Overview](../README.md) · [简体中文](sidedive-builds.zh-CN.md) · [Mac guide](sidedive-mac.en.md) · [Report a problem](sidedive-contributing.md#report-a-problem)

You can currently [run the experimental branch from source](../README.md#run-from-source). This page lists available distribution options. The Memmy website and the repository’s Latest Release are for the stable app.

## Update a source checkout

Quit the development app. Save or commit any edits first. In your checkout, confirm that you are on `sidedive-experimental` with a clean working tree.

```bash
git status --short --branch
git branch --show-current
```

Once confirmed, run the commands below. If Git reports that the branch has diverged, keep your local work and reconcile the branches or [start in a new directory](sidedive-mac.en.md#first-launch).

```bash
git pull --ff-only origin sidedive-experimental
npm ci
npm ci --prefix App/memmy-agent
node scripts/internal/mac/side-dive-local.mjs --build
```

Run `git rev-parse --short HEAD` to identify your revision. The development profile is separate from the installed app. See [Data and cleanup](sidedive-mac.en.md#data-and-cleanup).

## If you use a Mac disk image

Builds with **View experimental builds** in About use manual updates. Available builds, checksums and known limitations will appear here. Source commits alone do not require you to replace an installed app. Older builds may still show stable release prompts. Verify the source and version first.

1. **Before replacing Memmy**, quit it with ⌘ Q. Back up the current application and its local data together in a private location. Verify the backup. Experimental builds can reuse the same data. Keep the existing installation until the backup is ready.
2. **When updating**, check the build identifier and file checksum. Open the DMG, drag Memmy into Applications and replace the existing copy. Reopen it and check your account, model settings, data and permissions.
3. **To restore**, quit Memmy and separately preserve data created during the trial. Restore the previous application and its matching data from the same backup. If the backup is incomplete, keep the current files and [contact the project](mailto:memmy@memtensor.cn). An older app may be unable to read newer data.
