# Agent Hive — AGENTS.md

## What this is

A tool that runs [pi](https://pi.dev) on a repo inside a throwaway microVM.

- **The main interface is the `hive` CLI** (`src/cli.ts`, `src/runs.ts`). It clones the current
  repo, or a remote with `--repo`, and boots a libkrun VM with `vm/hive-vm` under pasta (on
  Linux; on macOS the VM has no IP network and one vsock port to the egress proxy). The prompt
  goes in as a file, the agent's events come out as a log file, and its commits come back
  as patches. You then apply them, or push a branch and open a PR.
- **The same engine also runs behind an optional HTTP server** (`hive serve`: `src/index.ts`,
  `src/web-runs.ts`) with a REST API and a web UI at `/ui/`. There is one run engine
  (`src/runs.ts`); web runs and `hive run` runs share one run list. The separate
  [hive-mcp](https://github.com/stansz/hive-mcp) package no longer works with this server; a
  built-in `hive mcp` is planned.

## Working in this repo

- **The repo lives in the `Old-GenS` organization; the maintainer accounts have write access.**
- **`main` takes no direct pushes, from anyone.** The `main` ruleset requires a pull request plus
  the `test`, `vm` and `windows-installer` checks, and blocks force-pushes and deletion. There is
  **no bypass list**. Pull requests need no approval — the checks are the gate — and merge through
  GitHub's auto-merge, always as a merge commit (use that method: a merged branch then keeps its
  commit SHAs and local `main` only ever fast-forwards, so don't squash or rebase. GitHub also
  permits both on this repo, so the choice is ours to keep).
- **Doing that without leaving a mess:**
  1. Start from GitHub's `main`: `git fetch origin && git switch -c <short-branch-name> origin/main`.
  2. Commit only on that branch. **Never commit on local `main`.**
  3. `git push -u origin <branch>` and open the pull request (`gh pr create --base main`), then
     merge it yourself once the checks pass.
  4. **Clean up in the same breath:** `git switch main && git pull --ff-only`, then
     `git branch -d <branch>` (and `git push origin --delete <branch>` if GitHub still has it).
     `git branch` must show only `main` before the next change starts.
  5. **A branch whose pull request has merged is finished.** Never commit to it or push it again —
     a push to a deleted branch name recreates it with no pull request, and that work silently
     never merges. Start the next change from `main`.
- **Update local `main` with `git pull --ff-only`** (or VS Code's Sync, which is the same thing when
  there is nothing to push). Set it once per clone: `git config pull.ff only`. If it refuses, a
  commit slipped onto local `main`; move it to a branch rather than merging.
- **Never rewrite `main`'s history:** no force-push, no rebase or reset of commits that are already
  on GitHub.

## Before anything else

- `git fetch --prune && git switch main && git pull --ff-only` at the start of a session, and
  again before creating a branch. Branching from a stale `main` silently reverted a change once:
  the older copy of `test.yml` overwrote the newer one when it merged.
- Never commit on `main`. Branch first, from current `main`, and delete the branch once its pull
  request merges.
- When reporting what a file or the repo contains, read it from `origin/main`
  (`git show origin/main:<path>`), not from the working tree, and not from a branch. Quote the
  command and its output rather than summarising — "it's there" has already been wrong once
  because the wrong section of the file was checked.

## How to work with the maintainer

- **Do not commit, push, or open a pull request unless asked.** Make the change locally, show the
  diff, and wait for "ship".
- **One branch, one pull request per session of changes.** A one-line docs fix does not get its own
  PR; it goes in the same one as the rest of that session's work.
- **Ask before changing CI, workflows or the release path.** They cost the maintainer a wait on the
  Actions page, and a wrong guess is expensive.
- **If the request is ambiguous, ask — do not build.** A guess that lands as a PR is worse than a
  question.
- **Don't propose more release or CI process unless something breaks.** The test channel exists so
  features can land without a release. Keep `main` releasable: a big unfinished feature stays on a
  branch or behind an off-by-default setting. Parked on purpose, not to be pushed: an attestation
  between `test.yml` and `promote.yml`; splitting `test.yml` so its build steps don't run with
  release-write permission; macOS `SHA256SUMS` signing; a pi lockfile; moving the VM's Node
  (NodeSource 24 in `image/Containerfile`) to 26.
- **A runtime or dependency bump is not "fine" on version numbers and green CI alone.** Check the
  shipped artifact itself (`readelf -d` NEEDED, a start in a bare container, as
  `scripts/bundle-start-check.sh` does) before calling it safe.

### The maintainer's `:8080` server

On the maintainer's box, the `:8080` server (`agent-hive.service`, `HIVE_BUILD_CHANNEL=dev`, so it
shows the DEV BUILD banner) runs `node dist/index.js` from the same checkout used for development.
A build or test run on a feature branch rewrites that `dist/`, and the next restart serves it, and a
restart interrupts active runs. Before restarting it: switch to `main` and pull, run
`npm run build` **and** `npm run build:ui` (the web UI in `ui/dist` is built separately; a stale one
silently lacks new UI features), and check that no run is active. Staging (`:8081`) is separate:
`scripts/try-test-build.sh --serve --host 0.0.0.0`, stopped with Ctrl+C or
`kill $(lsof -t -iTCP:8081 -sTCP:LISTEN)`.

## Layout

| Path | What |
|------|------|
| `src/index.ts` | Fastify setup: public routes (the `/` and `/docs` redirects to `/ui/`, `/ui/`, `/health`) and the authenticated API scope |
| `src/config.ts` | All env-var config (the run limits also come from the settings file, Settings › Runs), provider table (`PROVIDERS`) |
| `src/system-prompt.ts` | The agent instructions: hive's built-in text, the editable default (`HIVE_SYSTEM_PROMPT`, then `~/.config/agent-hive/system-prompt.md`, then the built-in), atomic save/reset, and per-run add-vs-replace composition |
| `src/keys.ts` | Provider keys in one private file (mode 600, atomic rename), masked display, lookup precedence (shell env > keys file > `.env`) and the key check per provider |
| `src/auth.ts` | Bearer tokens (`API_TOKEN` / `API_TOKENS`), one-time WebSocket tickets |
| `src/settings.ts` | The editable run settings (VM CPUs and memory, runs at once, time limit, stall time, disk limit, finished-run retention): the table with defaults and limits, `readSettings`, `validateSettings` against this computer, `applySettings`/`resetSetting` writing the keys file and updating `config` in place |
| `src/web-runs.ts` | The web UI's run routes over `src/runs.ts`: `/prompt` (new runs and follow-ups), `/runs`, `/status`, `/abort`, `/session` (delete), `/session/:id/kept` (star), `/sessions/clear` (delete finished runs in one go), `/pr`, `/issue`, `/export` (a run's result as a zip or git bundle), `/events` (WebSocket with replay); the run queue (`createSlots`); auto-push of a finished run's branch |
| `src/stall.ts` | Stall watchdog: stop a run when nothing in `work/` changed and no event arrived for `HIVE_STALL_MIN` minutes |
| `src/diskwatch.ts` | Disk watchdog: `du`-based size measurement and free-space checks that stop an agent step past `HIVE_RUN_DISK_MAX_GB` / below `HIVE_MIN_FREE_DISK_GB` |
| `src/vmcache.ts` | Per-repo VM cache buckets: the repo identity key, the bucket a run mounts at `/root/.cache`, the `.used` markers and pruning of old buckets |
| `src/openrouter.ts` | OpenRouter runs: pi's `models.json` from OpenRouter's model data, and a fixed provider order (maker first, then uptime, then price; low-precision endpoints skipped) |
| `src/sandbox.ts` | `pasta` + `hive-vm` wrapper for the libkrun microVM (the only backend); on macOS the same wrapper starts the VM directly with one vsock port to `src/vsock.ts`; the VM writes its events to a mounted `io/` folder that the host follows; an offline run starts its own allowlisted egress proxy; `systemInfo()` for the UI |
| `src/vsock.ts` | The macOS host side of vsock-only egress: a short `/tmp/hv-*.sock` (0600) that the launcher maps one guest vsock port to, piping every connection to the egress proxy; started and closed by `runSandbox` |
| `src/egress.ts` | The egress proxy, the VM's only network path: pasta forwards its port to the host's loopback (or the vsock bridge does on macOS), and it resolves destinations itself and refuses non-public addresses (this computer, the local network); an offline run's proxy also refuses hostnames outside its allowlist before resolving them |
| `src/libkrun.ts` | Which libkrun the launcher loads: `HIVE_LIBKRUN`, then the system one when `hive-vm --check` passes, then the bundled one; the label every isolation report uses |
| `src/pasta.ts` | Which pasta each VM runs under: the system one when `pasta --version` works, else the static copy bundled in a release; the label every network-isolation report uses |
| `versions.json` | Pins the release's native pieces: libkrun (tag, commit), libkrunfw (version, x86_64 URL/SHA-256 and the macOS prebuilt and Linux arm64 assets), passt (version, URL, SHA-256), Rust, the manylinux build image digest and the bundled Node version |
| `install-cli.sh` | The Linux and macOS release installer: downloads the latest release over HTTPS, checks it against `SHA256SUMS` (with `shasum` on macOS), links `~/.local/bin/hive`, puts it on `PATH` (and says what to fix for KVM/pasta or Hypervisor.framework), downloads the VM rootfs or image with progress, and ends with `next: hive doctor` |
| `install.ps1` | The Windows one-line installer: a dedicated WSL2 Ubuntu distro with no first-launch prompts (user, password over stdin, `/etc/wsl.conf`), passt/gh/wslu, nested virtualization when `/dev/kvm` is missing, `install-cli.sh` as the user, and `hive.cmd` on the Windows `PATH`; `-Uninstall` / `HIVE_UNINSTALL=1` removes it |
| `src/git.ts` | Host-side git on the pristine clone only: clone, new-repo setup, `git am` the patches, push, change summary; `gh` helpers for the login, `gh repo create` and `gh pr create` |
| `src/github-login.ts` | GitHub device login for the server's `gh` (the UI's **Connect GitHub**): one login at a time, the one-time code read from gh's output, state and cancel; the output is never logged |
| `src/cli.ts` | `hive` CLI: argument parsing and command dispatch (run/new/continue/log/diff/apply/push/list/clean/keep/keys/login/serve/service/uninstall); sets the commit identity from the user's git config |
| `src/service.ts` | `hive service`: systemd user unit (Linux) or launchd agent (macOS) that runs `hive serve` at login/boot. Pure file builders (`systemdUnit`, `launchdPlist`, `servicePaths`), plus thin runners for `systemctl` / `launchctl`; tests set `HIVE_SERVICE_DIR` and never touch the real system |
| `src/uninstall.ts` | `hive uninstall`: `uninstallPlan` (a pure description of the app data dir, the `~/.local/bin/hive` symlink when it is ours, the caches, and optionally the runs and keys folders, with sizes) and `runUninstall` (the same plan as `would …` lines with `--dry-run`, else the real removal, refusing while a run is going and only ever deleting under the home or configured XDG/runs folders; a path it may not delete is reported with the exact command that finishes the job, and never stops the rest) |
| `src/runs.ts` | The run engine: run folders and `meta.json`; sources (your checkout, a URL, a new empty repo); agent steps in the VM (time note, stall watchdog, `finalStatus`); review cycles; follow-ups (`continueRun`); export of committed work whatever the outcome; downloadable results (`exportRun`: a zip of the files or a git bundle of the commits); push (a new branch, or updating the run's own branch after a follow-up; a new project creates its GitHub repo); `gh pr create`; starred runs (`setKept`, skipped by retention and Clear); startup cleanup (`recoverRuns`) and retention (`pruneRuns`) |
| `src/follow.ts` | Polls a JSONL file by byte offset (the VM's `io/events.jsonl`); opens it with `O_NOFOLLOW` |
| `src/render.ts` | Plain-text rendering of pi events plus token/cost totals |
| `src/source-version.ts` | What a source checkout is running, from git: "from source: <sha> on <branch>, N commits after vX" (with uncommitted changes noted). Used by `hive --version`, Settings › This computer and, as the banner label, by a dev server started with `HIVE_BUILD_CHANNEL=dev`. Asks git about hive's own checkout only |
| `src/build-info.ts` | `buildInfo()`: the build channel and label from `HIVE_BUILD_CHANNEL` / `HIVE_BUILD_LABEL`, reported by `/health` and `/api/system`; the web UI shows a "TEST BUILD · … · not a release" banner when it is set. A release or a source checkout sets neither |
| `src/routes/github.ts` | `gh`-backed repo list and branches for the UI, and the **Connect GitHub** device-login routes (`POST`/`GET`/`DELETE /api/github/login`) |
| `src/routes/providers.ts` | `/api/providers` and `/api/models` for the UI |
| `src/routes/system.ts` | `/api/system` (sandbox setup and checks) and `/api/system/usage` (live CPU, memory, disk, temperature, runs) for Settings › This computer |
| `src/usage.ts` | `usageNow()`: the live numbers behind the UI's Resources section, reading `/proc` and `/sys` under a configurable root |
| `src/routes/keys.ts` | `/api/keys`: list (masked), add (tested first), test, remove and make-default provider keys for Settings › API keys |
| `src/routes/settings.ts` | `/api/settings`: read the run settings and this computer, save a patch (400 field errors, 409 for env values), reset one setting to its default, for Settings › Runs |
| `src/models.ts` | Model lists per provider (OpenRouter's live list, cached 1 h) |
| `src/output-scan.ts` | The pre-push checkpoint over a run's exported patches: a known host API key blocks a push, secret-looking strings and files that can run code outside the sandbox (CI workflows, install scripts, submodules, executable files) warn; findings carry masked details only |
| `image/` | The sandbox image: pi (pinned `PI_VERSION`), `hive-agent` (runs pi), `hive-export` (format-patch), `hive-vm-init` (libkrun guest init), `hive-netd` (guest TCP → vsock relay, macOS) |
| `vm/` | libkrun backend: `hive-vm.c` (launcher), `build.sh` (ad-hoc signs on macOS), `hive-vm.entitlements`, `build-rootfs.sh` |
| `ui/` | Vite + vanilla TS web UI, built to `ui/dist`: `main.ts` (Runs: form, timeline, result; Settings: API keys, Runs, This computer), `bee.ts` (the run indicator), `util.ts` (`el()`, `esc()`, `api()`), `app.css` (light and dark tokens) |
| `.github/workflows/` | CI and the update automation: `ci.yml` (`npm test` on Linux plus a real microVM smoke test, on `pull_request` and in the merge queue (`merge_group`, which checks `main` plus the queued pull requests before each merges); not on a push to `main`: a merge commit would re-run the identical tree, and `test.yml` covers `main`; no macOS job, since GitHub's macOS runners cannot nest Hypervisor.framework), `dependabot-automerge.yml` (enables GitHub's auto-merge on Dependabot's PRs), `macos-image.yml` (the arm64 macOS VM image, built and inspected on an arm64 runner; called by `macos-bundle.yml`, never on a pull request), `macos-bundle.yml` (the reusable macOS arm64 bundle build on `macos-15`: adds its files to the Linux release directory and writes one `SHA256SUMS` covering both platforms; called by `test.yml` and `macos-release.yml`; never publishes), `macos-release.yml` (a manual macOS bundle build on its own, for working on the macOS side, uploading a test artifact), `test.yml` (the test channel: on every push to `main` and weekly, builds the VM image from freshly pulled packages, boots it, builds the Linux bundle and — unless the merge could not have changed it, decided by its `changes` job and overridable with `macos: always|never` — the macOS bundle with its arm64 image, then publishes a `test-<run>-<version>` prerelease carrying both; this is also the security rebuild, since it pulls new packages every time and keeps the newest five), `retry-lost-runner.yml` (starts a test build's job again, up to four attempts, when GitHub never gave it a machine; never a real failure), `promote.yml` (promotes that tested `test` build to a stable release without rebuilding anything, signing with its own identity); `.github/dependabot.yml` groups npm and Actions updates onto `main`. Merging is GitHub's auto-merge, driven by the `main` ruleset's required checks; no custom merge workflow |
| `scripts/` | `run-tests.mjs` (test runner with a throwaway `TMPDIR`), `ui-smoke.mjs` (headless browser check with a faked run), `build-native.sh` (libkrun, libkrunfw and the hardened launcher for Linux releases), `native-in-container.sh` (its manylinux_2_28 half), `build-native-macos.sh` (the macOS arm64 dylibs, launcher and signatures), `build-release-macos.sh` (the darwin bundle, image and sources), `build-rootfs-image.sh` and `rootfs-image.mjs` (the macOS arm64 VM image and its naming), `macos-smoke.mjs` (real-VM isolation check on a Mac), `kernel-remote.mjs` (fetches the kernel source libkrunfw's Makefile names, for the GPL source asset), release build and signing |
| `scripts/bundle-start-check.sh` | Starts a built release bundle's `bin/hive --version` in bare Debian 11/13, Ubuntu 22.04/24.04, Fedora 45 and AlmaLinux 8 containers with only the documented packages installed, before `test.yml` publishes it, so a system library the bundle needs but a fresh system lacks fails the build |
| `scripts/check-updates.mjs` | The manual bump for a pin whose value is spread over several fields: `--list` prints the newest upstream version of every pin in `versions.json` and `image/Containerfile` as JSON, `--apply <component>` rewrites version, URLs and SHA-256 together. Renovate's Dependency Dashboard is what notices a new release (see `renovate.json`); pure parsers and `applyUpdate` are exported for tests |
| `scripts/release-rootfs.mjs` | The rootfs checks shared by the release build and the release workflow: the tarball name, its `rootfs-info.json` rootfs id and `imageTree` must agree with the release's `image/` tree. It is also where release numbering lives: a release is the next patch (`nextStableVersion`), found from the newest release by version (`newestRelease`, `compareVersions`); `test.yml` calls it |
| `scripts/release-changes.mjs` | The "Changes since vX" paragraph in test-build and stable release notes (`test.yml`, `promote.yml`): merged pull requests by title, counted from the previous stable release's *tested* commit (named in its notes), not its tag, which promote puts on main's head |
| `scripts/try-test-build.sh` | Runs a test build (`test-<run>-<version>` prerelease) without installing it: downloads the newest or a named one, checks it against `SHA256SUMS`, extracts under `~/.cache/agent-hive/test-builds` (a Linux directory rootfs or the macOS arm64 `.img.gz`, unpacked to `rootfs.img` and checked for the ext4 magic), reuses a VM filesystem already on disk; `-- <args>` runs it, `--serve` starts its `hive serve` in an isolated home (own keys, runs, settings; clean environment) with the test-build banner, `--list`, `--clean`. Test builds are unsigned and `hive update` never installs them |
| `scripts/test-server.sh` | The staging server: `install` writes the `agent-hive-test.service` systemd user unit (`try-test-build.sh --serve`, default `:8081`) and a 15-minute update timer; `update` switches to the newest test build only when no staging run is active; `status`, `uninstall`. Tiers: `:8080` source checkout, `:8081` staging, users get promoted releases (docs/RELEASING.md) |
| `scripts/vm-smoke.mjs` | The real-VM release check: HTTPS through the egress proxy, LAN and metadata addresses refused, headless Chromium renders a page, and a run with a fake OpenRouter key gets a 401 and no network error |
| `scripts/ci-enable-kvm.sh` | Makes `/dev/kvm` usable and installs pasta on GitHub's Ubuntu runners |
| `scripts/macos-spike/` | The Phase 0 macOS harness: libkrun build recipe, throwaway launcher, vsock/egress bridge and guest probes; not used by the product build |
| `docs/INSTALL.md` | Every install route (Linux release, macOS source/release build, Windows, from source), what's needed, after installing, updating and uninstalling; the README keeps only the one-liners |
| `docs/WINDOWS.md` | The Windows/WSL2 guide: requirements, what `install.ps1` does, the env vars, `hive` from PowerShell versus inside WSL, where projects live, GitHub and the web UI, updating, uninstalling, troubleshooting and the manual install route |
| `docs/MACOS.md` | macOS: why the Linux network path doesn't carry over, the vsock-only egress design, the Phase 0/1/2/4 results, the remaining phases, the file map and the risks |

Build: `npm run build` (server), `npm run build:ui`, `npm run build:image`; for the libkrun
backend also `npm run build:vm` and `npm run build:rootfs`; on arm64 Linux, `npm run build:rootfs-image`
makes the macOS VM image. For release-grade Linux native builds (libkrun, libkrunfw and the
old-glibc launcher) use `scripts/build-native.sh`, which runs inside the pinned manylinux
container from `versions.json`. On Apple silicon, `scripts/build-native-macos.sh` builds and signs
the arm64 native pieces, `npm run smoke:macos` checks the real VM's isolation, and
`scripts/build-release-macos.sh` builds the darwin release. Run the tests with `npm test`.

## Security model — keep these invariants

1. **The sandbox gets nothing secret except one LLM key.** A VM shares only its own run's `work/`
   and `io/` (plus `out/` for export) and the shared VM cache, never the run folder itself (it
   holds `origin/`, which the host pushes from). Keys are passed with `-e NAME` from the child env, never
   on the command line. Don't add host mounts or env vars casually. A VM can have at most 5 shared
   folders (libkrun's interrupt slots); `runSandbox` refuses more. The libkrun backend maps no guest ports to the
   host. On Linux it runs in a pasta namespace that cannot reach the host's loopback, gateway or
   own addresses; on macOS the VM has no IP network at all, and its one vsock port leads only to a
   socket that pipes to the egress proxy. Its root is read-only with an in-RAM overlay.
2. **The host never runs git in `work/`.** The agent controls `work/.git` (hooks, config,
   filters, fsmonitor). Host git runs only in `origin/`, which no sandbox mounts, with hooks
   disabled. Changes cross over only as patch files applied with `git am`. Exports (`exportRun`,
   `hive export`, `GET /export`) are built like pushes: from `out/*.patch` applied in a fresh
   clone of `origin/` (or a local run's own repo), never from `work/`.
3. **Every API route lives inside the authenticated scope** in `index.ts`. Don't add path-based
   auth exceptions.
4. **Anything from GitHub or the agent is untrusted in the UI and in a terminal** — render with
   `esc()` in the UI, and run it through `plainText()` (`src/tui.ts`) before hive adds its own
   styling, since an escape sequence in agent output is acted on by the person's terminal (OSC 52,
   OSC 8, cursor motion). `hive diff` and the top-level error path filter only when the stream is a
   TTY, so piped output — a patch, a script's input — stays byte-exact, and the stored
   `io/events.jsonl` is never filtered at all.
5. Repo URLs are restricted to github.com (`normalizeRepo`); `HIVE_ALLOW_ANY_REPO_URL=1` is for
   local testing only.
6. **The VM cache is shared between runs of the same repo only.** Each agent VM mounts
   `<HIVE_VM_CACHE>/repos/<cacheKey>` (default `~/.cache/agent-hive/vm-cache/repos/…`) at
   `/root/.cache`; the key comes from `src/vmcache.ts`, so runs of different repos never see each
   other's cache. It must never hold credentials or task data. The host-only `.used` markers live
   outside the buckets, and npm's cache lives inside (`NPM_CONFIG_CACHE=/root/.cache/npm`).
7. **The CLI's host git runs only in the user's repo** (rev-parse, status, clone source, apply/am
   of exported patches), never in a run's `work/`. Text crosses into and out of the VM only as
   files in `io/` and patches in `out/`.
8. **Everything the VM can write is handled through `src/vmfiles.ts`.** The `io/`, `io-export/`
   and `out/` folders are VM-writable, so the host reads them only through `readVmFile` /
   `readVmFileOrEmpty` (`O_NOFOLLOW`, `O_NONBLOCK`, a regular file only, size-capped) and writes
   them only through `writeVmFile` (delete the old name first, then create with `wx`); any other
   access filters with `lstatSync`. Host-only data — the base system prompt
   (`<run>/system-base.md`), `meta.json` — lives in the run folder, never in `io/`; patches are
   copied out of `out/` into a host-only folder before git reads them. The launcher log
   (`<run>/io.launcher.log`) sits outside the VM-writable `io/` folder for the same reason.
9. **Nothing reaches GitHub on the agent's say-so.** Branch pushes and new repos happen in the host
   after the run; pull requests and issues only when the user asks (`POST /pr/:id`, `/issue/:id`). `gh` and `git` run with
   argument arrays, never a shell. Every push and new-repo creation is scanned first: a known host API
   key in the patches refuses it, and warnings need an explicit confirmation.
10. **Provider keys are written only to the keys file** (`~/.config/agent-hive/env`, mode 600, atomic
    rename). They are never logged or returned whole (the UI and API only see a masked form), and a
    value is validated (`^[\x21-\x7E]{1,400}$`, no quotes, `#`, `\` or backticks) before it is
    written so it cannot inject another `NAME=value` line.
11. **A VM never outlives its time limit, and a crashed hive leaves no VM behind.** The launcher
    (`vm/hive-vm`) gets the time limit (`--timeout`) and stops the VM itself when it passes, even if
    the CLI or server died. Its owner check (`--watch-pid`) is used on macOS, where the launcher can
    see hive; under pasta it is not, because the launcher is in its own PID namespace. Instead, at
    start the server and the CLI run `recoverRuns()`: a run still marked running whose owner is gone
    has its leftover `hive-vm` stopped and is marked "interrupted". The stall watchdog stops a run
    that makes no progress for `HIVE_STALL_MIN` minutes.
12. **A run's disk use is bounded.** `src/diskwatch.ts` stops an agent step once the run folder plus
    its cache bucket passes `HIVE_RUN_DISK_MAX_GB` or the disk holding the runs has less than
    `HIVE_MIN_FREE_DISK_GB` free. It measures with `du` without following symlinks.
13. **The VM's only network path is hive's egress proxy** (`src/egress.ts`). pasta runs without
    `--config-net` and forwards a single port to the proxy on the host's loopback. On macOS there
    is no pasta: the launcher disables libkrun's implicit vsock device, maps one port to a short
    `/tmp/hv-*.sock` that only pipes to the proxy (`src/vsock.ts`), and the guest's `hive-netd` is
    the only forwarder. The proxy resolves each destination, allows public addresses only (checked
    after resolving and connected by address, so DNS rebinding cannot get around it) and carries
    HTTP/HTTPS only. `HIVE_NETWORK=direct` is the explicit opt-out, and only exists on Linux.
    An offline run gets its own proxy that also refuses every hostname not on the run's allowlist
    (its provider's `apiHosts`), before any DNS lookup; IP-literal targets are always refused.
    A follow-up of an offline run stays offline.

## GitHub access (server)

The `hive` CLI needs none of this: it uses the user's own git credentials and `gh` login on the host; nothing is passed into the VM.

Two setups, picked with `HIVE_GIT_PROTOCOL`:

- **`https` (default), a single box:** the server's `gh` login does everything: clone, push
  `hive/<id>` branches, list repos and branches, open pull requests, create new repos. Settings ›
  This computer shows which account it is. If the server is compromised, that account is exposed.
- **`ssh`, a VPS fleet:** per-repo deploy keys for clone and push, and a separate bot account's `gh`
  login for the rest:

| Account | Role | Auth | Scope |
|---------|------|------|-------|
| **<owner>** | Repo owner | SSH deploy keys (per repo, write access) | Only repos with a key installed |
| **<bot>** | Hive's bot account | `gh` CLI login | Repo list and branches, pull requests, new repos |

In the `ssh` setup a compromised server exposes the bot account and the per-repo deploy keys, not
full access to the owner's GitHub. The sandbox gets neither in either setup.

- **Your repos:** task with `repo=<owner>/<repo>` → host clones → agent works in the sandbox →
  host pushes `hive/<id>`. Open a PR from the UI's **Open pull request** button
  (`POST /pr/:id`, via `gh pr create`), or merge yourself.
- **External repos:** fork it yourself (for example with `gh repo fork`), then run the task on
  the fork.
- **New projects:** a task with `newRepo` starts from an empty repo; when the agent has commits,
  the host runs `gh repo create <login>/<name>` (private by default) and pushes to `main`. Needs a
  `gh` login that may create repos.

### Adding a repo

```bash
# on the server, as the user that runs agent-hive
ssh-keygen -t ed25519 -f ~/.ssh/<repo>_deploy -N ""
# from your machine (or repo Settings → Deploy keys → Allow write access)
gh repo deploy-key add - --repo <owner>/<repo> --title hive-$(date +%Y%m%d) --allow-write < <repo>_deploy.pub
# on the server: add  IdentityFile ~/.ssh/<repo>_deploy  to the Host github.com block in ~/.ssh/config
git ls-remote git@github.com:<owner>/<repo>.git   # test
```

### Commit author

Commits made in the sandbox use `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` from `.env` (default
`agent-hive`).

## Status

**Done, run engine (CLI and server alike):** runs on your checkout, a `--repo` URL or a new empty
repo; follow-ups in the same pi session (`hive continue`, also with no prompt: "continue where you
left off"); one automatic retry in the same session after a dropped model connection; review cycles with an optional second
model (`--review`, `--review-model`); a queue (`MAX_CONCURRENT_SESSIONS`); the stall watchdog, the
time limit and a deadline note to the agent; committed work kept on a timeout, stall, failure or
stop; success read from pi's last message (`stopReason`); startup cleanup of leftover VMs; finished
runs deleted after `HIVE_RUN_RETENTION_DAYS` (14); OpenRouter routing and `models.json`; the shared
VM cache (`~/.cache`, npm inside it); the Debian stable VM image with headless Chromium and corepack.

**Done, CLI:** `run`, `new`, `continue`, `log`, `diff`, `apply`, `push` (a new branch, never
forced; updates the run's own branch after a follow-up), `push --pr`, `list`, `clean`, `keys`,
`serve`, `service` and `uninstall` (asks first; runs and saved keys/settings are kept unless you
say otherwise). Settings come from env vars or `~/.config/agent-hive/env`.

**Done, server and web UI:** `hive serve` over the same engine, so runs survive restarts and the web
run list shows CLI runs too. The new design (light and dark): Runs (new-run form with repo and
branch lists, per-provider model lists, review cycles, New project; the bee indicator, a timeline
with step check-offs, the result with commits, files, Open pull request and Post review as an
issue; follow-ups and a Continue button on failed or stopped runs; run management: star runs to
keep them, delete a finished run after a warning about unpushed commits, and Clear… finished runs
in one go) and Settings (API keys: Add, Test, Make default, Remove; Runs: VM CPUs and memory, runs
at once, time limit, stall time, disk limit and finished-run retention, saved to the keys file and
applied without a restart; This computer, with the checks, a live Resources section and
limits). First-run onboarding (`#setup`). Checked by
`scripts/ui-smoke.mjs`.

**Done, releases and updates:** signed releases with bundled libkrun, libkrunfw, the hardened
launcher and a static pasta fallback (old glibc, so Ubuntu 20.04+, Debian 11+, RHEL 8+, Mint, WSL);
the Windows one-line installer (`install.ps1`: a dedicated WSL2 Ubuntu distro, `hive.cmd` on the
Windows `PATH`, guide in `docs/WINDOWS.md`), in daily use on a real Windows 11 machine;
`install-cli.sh` VM-filesystem download progress and KVM/pasta/PATH advice; `hive update` with
rollback, accepting only releases signed keyless by `promote.yml` on `main`. Two steps to a
release (docs/RELEASING.md): every merge to `main` that can change the artifact, and a weekly run
that is also the security rebuild, makes a **test build** (`test.yml`: builds the next patch from
freshly pulled packages, boots bundle and rootfs in a real VM, publishes an unsigned
`test-<run>-<version>` prerelease, keeps the newest five); **promotion** (`promote.yml`, manual,
behind the `stable-release` reviewer) builds nothing, copies a test build's files byte-for-byte,
signs `SHA256SUMS` keyless and publishes `v<version>`. Both write release notes listing the pull
requests since the last stable release (`scripts/release-changes.mjs`). Merging to `main` never
reaches users; only a promotion does. Pull requests pass CI (a real VM boot for every code change,
`install.ps1` parsed and analysed) and then the **merge queue**, which re-runs the checks on `main`
plus the pull requests queued ahead before each merges. Test builds are tried before promoting
with `scripts/try-test-build.sh` (`--serve` for the web UI, behind a TEST BUILD banner) or the
standing staging server (`scripts/test-server.sh`). Pins: Renovate's Dependency Dashboard (issue
#4) opens pull requests for single-field pins (pi, Rust, Node patches, the build image digest) and
lists multi-field ones (libkrun, libkrunfw, passt) and majors for `scripts/check-updates.mjs
--apply`; Dependabot covers npm and GitHub Actions. A source checkout names itself from git
(`src/source-version.ts`: "from source: <sha> on <branch>, N commits after vX"), since
`package.json`'s version is never bumped.

**Not built yet:**
- server: refusing to restart, or finishing runs first, while runs are in progress
- `hive mcp` (stdio MCP for handing work to hive from other agents)
- a VM size per run
- macOS: Phases 0–2 are done and verified on an M4 (the arm64 image builds in CI, boots, and `hive setup` installs it as a `.img.gz`); Phase 3 fixed what made `npm test` fail on macOS and made `du` portable, but there is no macOS CI job (GitHub's macOS runners cannot nest Hypervisor.framework, and `test/sandbox.test.mjs` still fails on a Mac, where `HIVE_NETWORK=direct` does not exist); Phase 4's native build, darwin bundle, installer branch and isolation smoke test are done, and every test build now carries the macOS bundle, which promotion publishes with the Linux assets. Remaining: `/proc`-free recovery, the case-sensitive run image, and notarizing a Developer ID build (releases are ad-hoc signed, so a browser download needs the `xattr` workaround in docs/INSTALL.md)
- a user-editable allowlist (offline runs currently allow exactly their provider's API hosts)
