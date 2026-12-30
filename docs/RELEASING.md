# Releasing Agent Hive

Releases are **signed**. `scripts/build-release.sh` produces the Linux x86_64 app bundle with a
bundled Node.js, the hardened VM launcher, libkrun, libkrunfw and a static pasta fallback, plus
the VM rootfs as a separate download. On Apple silicon, `scripts/build-release-macos.sh` builds
the arm64 bundle and its `.img.gz` image the same way (no pasta: the VM has no IP network). Each
release also uploads the GPL corresponding source of the kernel libkrunfw contains and, on Linux,
of the passt sources the static pasta is built from. `SHA256SUMS` covers all of it. Stable releases are signed **keyless** in CI: `promote.yml` signs
with the run's GitHub OIDC token, and `hive update` accepts the result only when the certificate
names that workflow, in this repository, at `main`. There is no signing key on this machine.

## Two channels: test, then promote

`test.yml` runs on **every push to `main`** and **weekly**. It builds the VM image from freshly
pulled distro packages, builds the bundle, boots both in a real VM (`scripts/vm-smoke.mjs`), and publishes a prerelease
tagged `test-<run number>-<version>`. A test build normally carries the macOS arm64 bundle and
its image too, built from the same commit and named for the same version (see
[macOS builds](#macos-builds)). That is the test channel: always the newest packages, always
booted before it is published, and never what users get. The newest **five** builds are kept and
older ones are deleted, so a build you tested a few days ago can still be promoted, while the
channel cannot grow without bound.

To keep a specific test build past that window, mark it — either way works:

- **In the UI:** *Edit release* and start the title with `KEEP`.
- **From a shell:** `gh release upload <tag> KEEP` (an asset named `KEEP`).

The pruning step deletes nothing whose title starts with `KEEP`, that carries a `KEEP` asset, or
that is still a draft. (A published release cannot be turned back into a draft, so that last one
only applies to releases created as drafts.)

`promote.yml` is the only thing that reaches users. It **builds nothing**: it downloads the files
from the `test` release, checks them against the tested `SHA256SUMS`, signs that file keyless with
this run's OIDC token, and publishes it as `v<version>`. So what a user installs is byte-for-byte
what the test run booted — the microVM filesystem included, because the rootfs tarball is the same
file, named by its content.

1. Wait for the **Test build** run on `main` to pass (or run it yourself). Optionally try it first
   with `scripts/try-test-build.sh`.
2. Actions → **Promote to stable** → *Run workflow*. Leave the build field empty to promote the
   newest test build, or name an older tag (`test-42-0.5.10`) to promote the one you tested.
3. Approve the `stable-release` environment as the reviewer account — the one that never runs
   coding agents.
4. It reads the version from the tested bundle, refuses if that version is already released,
   verifies every file, refuses a build without the macOS bundle (see [macOS builds](#macos-builds)),
   signs `SHA256SUMS`, and publishes. The tag goes on `main`'s head, not on
   the tested commit: a workflow's own token may not tag an older commit once `main` has changed
   `.github/workflows` since it (GitHub answers 403 "Resource not accessible by integration",
   because that would need the Workflows permission). The tested commit is named in the notes.

**How the numbers work.** `test.yml` works out the next patch (the newest release is `v0.5.8`, so
the build is `0.5.9`) and bakes it into the bundle. Promotion reuses that number rather than
working it out again: a promoted build must keep the version it was built and tested with, or the
bundle inside the tarball would disagree with its release tag.

The job refuses to sign when `stable-release` has no required reviewer, so an environment that was
never configured cannot publish (GitHub would otherwise create it unprotected on first use).

The release build needs podman (it builds the VM image and packs the rootfs inside
`podman unshare`, since the image has files only root may read).

**Native pieces and pins.** `scripts/build-native.sh` builds libkrun and the hardened `hive-vm`
launcher inside the pinned `manylinux_2_28` container (glibc 2.28, so they run on Ubuntu 20.04+,
Debian 11+, RHEL/Alma/Rocky 8+, Mint, Fedora, Arch and WSL distros), downloads upstream's
prebuilt libkrunfw, checking it against a pinned SHA-256, and builds a static `pasta` from the
pinned passt source tarball (checked on the host before it enters the container). It needs podman
and network; the first build takes several minutes, and later runs reuse `build/native/` while
`versions.json` and `vm/hive-vm.c` are unchanged (`bash scripts/build-native.sh --force` rebuilds
anyway). The container refuses output that needs a newer glibc symbol or unexpected shared
libraries, and a pasta that isn't statically linked (no `NEEDED` entries, no `INTERP` program
header); it also checks that `pasta --version` runs and warns if its version text doesn't mention
the pin.

Every pin — libkrun's tag and commit, libkrunfw's version, its x86_64 URL and SHA-256 plus the
macOS prebuilt and Linux arm64 assets, passt's version, URL and SHA-256, the Rust toolchain, the
manylinux build image digest and the bundled Node version — lives in `versions.json`. Bumping one
is just editing that file; `scripts/build-native.sh` and `scripts/build-native-macos.sh` rebuild
when the file's hash changes.

**macOS native pieces.** `scripts/build-native-macos.sh` runs on Apple silicon only (Xcode
command line tools, Rust, make, network). It builds libkrun from the pinned commit, downloads
libkrunfw's pinned `libkrunfw-prebuilt-aarch64.tgz`, compiles the one `libkrunfw.5.dylib`, compiles
`vm/hive-vm.c` with the HVF entitlements and ad-hoc signs all three. The launcher preloads
libkrunfw from libkrun's own directory, so `lib/` must keep the two dylibs together; the script
sets their install names and verifies the launcher's signature. On a Mac without
Hypervisor.framework (including GitHub's macOS runners) it skips the launcher's `--check`.

**Test a real VM before shipping a libkrun or libkrunfw bump**, including DNS and HTTPS from inside
it: build checks and unit tests can't see a guest-kernel regression. libkrunfw 5.6.4 (November
2026) booted fine but broke DNS in the VM; 5.6.5 has the upstream fix. `scripts/vm-smoke.mjs`
checks DNS in the VM (`direct-dns`) on every pull request that changes code.

**Stay on libkrunfw 5 while libkrun is 1.x.** libkrun 1.x loads `libkrunfw.so.5` and libkrun 2 loads
`libkrunfw.so.6`, so the two majors move together. `check-updates.mjs` does not know this: do not
`--apply` a libkrunfw 6.

### Trying a test build

`bash scripts/try-test-build.sh [<tag>]` downloads the newest (or the named) test build, checks it
against its `SHA256SUMS`, extracts it under `~/.cache/agent-hive/test-builds` (a VM filesystem is
about 1.6 GB extracted on Linux and a 2.5 GB image on macOS, too big for a small tmpfs `/tmp`),
reuses a filesystem already on disk, and prints the run commands. It serves the Linux x86_64 and the
macOS arm64 build from the same release — the macOS one is the arm64 image, which is what
`HIVE_ROOTFS` points at on a Mac. `-- <hive args>` runs it directly, and `--list` and `--clean` do what they
say. Test builds are unsigned and `hive update` never installs them, on purpose. A source build can
use the printed `HIVE_ROOTFS` while the branch has not changed `image/`.

### Testing a build in the web UI

`try-test-build.sh --serve` runs a test build's web server for as long as you want it, with nothing
installed. This is the usual way to look at a build before promoting it.

**Start it** (from the checkout, in a terminal you keep open):

```bash
bash scripts/try-test-build.sh --serve --host 0.0.0.0
```

It takes the newest test build (or name one: `try-test-build.sh test-19-0.5.13 --serve ...`),
downloads what it does not already have, and serves it on the first free port from `8081`
(`--port` picks one). `--host 0.0.0.0` makes it reachable from other machines; without it, it is
this machine only. It prints the address, e.g. `http://192.168.1.15:8081/ui/`.

**Log in.** The server has its own setup (below), with its own login token. This prints a link
with the token in it:

```bash
echo "http://<this box>:8081/ui/#token=$(grep -m1 '^API_TOKEN=' ~/.cache/agent-hive/test-builds/serve/config/agent-hive/env | cut -d= -f2-)"
```

Then add a provider key in Settings › API keys: the test setup starts with none. Every page shows
an amber **TEST BUILD · <tag> · <commit> · not a release** bar, and the tab title starts with
`[TEST]`, so it cannot be mistaken for the real thing.

**Its own setup.** It never touches the real install: its keys, settings, runs and cache live in
`~/.cache/agent-hive/test-builds/serve`, and it starts with a clean environment, so provider keys
or a GitHub token in your shell do not reach it. It has no GitHub login either; use **Connect
GitHub** in its web UI if it should push branches or open pull requests. The `:8080` server keeps
running alongside it.

**Stop it** with Ctrl+C in its terminal. If it was started somewhere else (in the background, or
by an agent), stop whatever listens on its port; that is only the test server:

```bash
kill $(lsof -t -iTCP:8081 -sTCP:LISTEN)    # or: fuser -k 8081/tcp
```

**Start it again** with the same command. It reuses the downloaded build (a newer test build
downloads only what changed) and the same setup, so the token and any key you added are still
there. `--fresh` starts from an empty setup instead; `try-test-build.sh --clean` deletes all of
it, downloaded builds included (about 1.7 GB).

### A standing staging server

There are three tiers: `:8080` is a source checkout (`hive serve`), `:8081` is staging (the newest
test build), and users get the releases that are promoted. `scripts/test-server.sh` keeps the middle
one running.
Give the `:8080` service `Environment=HIVE_BUILD_CHANNEL=dev` and it shows a **DEV BUILD** banner
labelled with what git says its checkout is ("from source: <sha> on main, N commits after vX"), so
the three can never be mixed up in a browser:

```bash
bash scripts/test-server.sh install --host 0.0.0.0   # default port 8081, plus a 15-minute update timer
bash scripts/test-server.sh status                   # is it running, which build, which URL
bash scripts/test-server.sh update                   # switch to the newest test build now
bash scripts/test-server.sh uninstall                # stop and remove the units
```

`install` writes `agent-hive-test.service` and, unless `--no-auto-update` is passed, the
`agent-hive-test-update.service` and `.timer` systemd **user** units, then enables and starts them.
The service runs the newest `test-<run>-<version>` prerelease through
`bash scripts/try-test-build.sh --serve`. Defaults are port `8081` and host `127.0.0.1`; give
`--host 0.0.0.0` to reach it from other machines on the network.

The server has its own home (`$HIVE_TEST_SERVE_HOME`, default
`~/.cache/agent-hive/test-builds/serve`): its own config (so its own keys and settings), its own
runs and its own cache. It never sees the real install's keys, runs or settings. Add a provider key
in its web UI like on any other hive, and log in with the `API_TOKEN` the `status` output points to
(its `config/agent-hive/env`).

The timer looks for a newer test build every 15 minutes; `update` does the same immediately. It
switches only when no run is active on the staging server (a running or queued run keeps the current
build until it finishes), and restarts the service to do it. When GitHub is unreachable, `update`
leaves the current build serving.

The web UI shows a strip at the top saying that this is a test build, not a release: it appears on
the login screen too. That comes from `HIVE_BUILD_CHANNEL=test` and `HIVE_BUILD_LABEL`, which the
script sets (a release sets neither).

For a one-off instead of a service, see [Testing a build in the web UI](#testing-a-build-in-the-web-ui).

Two things to know. The staging home has no GitHub login either (`gh` keeps its login in the config
folder that is now separate), so use **Connect GitHub** in its web UI before it can push branches or
open pull requests. And the service runs `scripts/try-test-build.sh` and `scripts/test-server.sh`
from the checkout it was installed from: check out a branch that changes them, and staging runs
that branch's copy at its next restart. Install it from a checkout that stays on `main`.

## Pinned versions

| Pin | Where it is used |
|-----|------------------|
| `libkrun` (tag, commit) | Built from source in `scripts/build-native.sh`; the commit is verified after cloning |
| `libkrunfw` (version, URL, SHA-256; `macos.aarch64`, `linux.aarch64`) | Upstream's prebuilt x86_64 tarball for Linux, the macOS prebuilt kernel bundle, and the Linux arm64 library; `scripts/build-native.sh` and `scripts/build-native-macos.sh` check the ones they use |
| `passt` (version, URL, SHA-256) | The source tarball `scripts/build-native.sh` builds the static `pasta` fallback from; its licenses ship in `share/licenses/passt/` |
| `rust` | The toolchain `scripts/native-in-container.sh` installs with rustup |
| `buildImage` | The `manylinux_2_28` image digest the native build runs in |
| `node` | The Node.js version bundled in the app (`HIVE_NODE_VERSION` still overrides it) |
| `skip` | Upstream versions known to be broken for hive, per component, with the reason. Renovate never offers them, and `check-updates.mjs` skips them (libkrunfw 5.6.4: DNS fails in the VM) |

## Build a release by hand

For an app-only change, or when the VM filesystem needs a forced rebuild:

1. Bump `version` in `package.json`.
2. Build:

   ```bash
   npm run release
   ```

   A hand build always rebuilds the VM filesystem from a freshly pulled base image with podman's
   cache skipped, so Fedora and Chromium security updates are in.

   **What users re-download.** A release names its VM filesystem by the id from
   `scripts/rootfs-id.mjs`: the `image/` tree plus the exact set of installed RPMs. An installed
   hive downloads it only when that id differs from the one it has, so rebuilding an unchanged
   image — which `build:image:fresh` does on every release — costs the user nothing. It used to be
   the podman image id, which changed on every build because of `--no-cache`, so every release
   made every install download the whole 660 MB again.

   Reusing a rootfs another machine already built is possible by handing over a tarball whose
   `rootfs-info.json` (next to it) names this checkout's `image/` tree:

   ```bash
   npm run release -- --reuse-rootfs <path to hive-rootfs-<rver>-linux-x86_64.tar.gz>
   ```

   The build refuses a rootfs from another image tree; that check is `scripts/release-rootfs.mjs`.
   `HIVE_RELEASE_VERSION` overrides `package.json`'s version (`test.yml` uses it), and `HIVE_RELEASE_SKIP_SOURCES=1` skips the GPL source assets.

   **macOS (Apple silicon)** needs the arm64 image, which is built on arm64 Linux (the
   `macos-image` workflow, or `npm run build:rootfs-image` on a `podman machine`), plus the
   macOS native build. On the Mac:

   ```bash
   bash scripts/build-release-macos.sh \
     --rootfs-image hive-rootfs-<id>-linux-arm64.img.gz
   ```

   The output is unsigned, for checking or for promotion. That writes
   `hive-<version>-darwin-arm64.tar.gz`, the image, libkrunfw's source and its kernel
   tarball, and an unsigned `SHA256SUMS`. Run it in a release directory that already has the Linux
   assets (run the Linux build first) and it writes one unsigned `SHA256SUMS` covering both
   platforms; otherwise the macOS assets stand alone. The bundle's `ROOTFS_VERSION` names the image,
   which is how `installRelease` pairs them.

   The image must come with its `rootfs-info.json` (written by `build-rootfs-image.sh`); the
   build refuses an image whose `imageTree` differs from this checkout's `HEAD:image`, exactly
   like the Linux build. Set `HIVE_ROOTFS_INFO` when the file lives somewhere else.

   The build also runs `scripts/build-native.sh` for libkrun, libkrunfw and the launcher (podman
   and network; see above), and downloads the GPL source assets described below.

   **GPL source:** libkrunfw contains the Linux kernel (GPL-2.0) and the bundled pasta is built
   from the passt sources (GPL-2.0-or-later), so a release publishes the corresponding source too:
   libkrunfw's source at the pinned tag, the kernel tarball its `Makefile` builds from, and the
   passt source tarball the static pasta was built from. `scripts/build-release.sh` downloads the
   first two and copies the host-verified passt tarball into `release/<version>/`, then lists all
   of them in `SHA256SUMS`. Set `HIVE_RELEASE_SKIP_SOURCES=1` to skip these assets.
3. Publish:

   ```bash
   gh release create v<version> release/<version>/* --title v<version> --notes "<notes>"
   ```

## Automation

`.github/workflows/` keeps `main` at the newest upstream pins, rebuilds the VM image from scratch
every day to pick up Fedora's security updates, and publishes releases from `main` when asked.

### Repository settings the automation depends on

Set once, in the `Old-GenS` organization and its `agent-hive` repository:

| Setting | Where | Value |
|---|---|---|
| Ruleset `main` | Settings › Rules | requires a pull request (0 approvals) and the `test`, `vm`, `windows-installer` checks; blocks force-pushes and deletion; **no bypass list** |
| Require merge queue | Settings › Rules › `main` | on, merge method "Merge commit" — every pull request is checked again on top of `main` and the pull requests queued ahead of it before it merges (`ci.yml` runs on `merge_group`) |
| Allow auto-merge | Settings › General › Pull requests | on — the bots use it, and there is no merge workflow of our own |
| Merge types | Settings › General › Pull requests | merge commit only (no squash or rebase, so a merged branch keeps its SHAs) |
| Delete branch on merge | Settings › General › Pull requests | on |
| Workflow permissions | Organization Settings › Actions › General | "Read and write permissions" — the org default is read-only, which makes publishing a release fail with `Resource not accessible by integration`; workflows ask for write explicitly |
| Allow GitHub Actions to create pull requests | Organization Settings › Actions › General | on — `dependabot-automerge.yml` needs it, and a workflow that opens a PR with `GITHUB_TOKEN` does not trigger other workflows |
| Secret scanning + push protection | Settings › Code security | on (free on a public repo); non-provider patterns is GHAS-only |

### What signs what

Releases are signed keyless by `.github/workflows/promote.yml`, which runs on `main`. Installers
accept them when the certificate names
`https://github.com/Old-GenS/agent-hive/.github/workflows/promote.yml@refs/heads/main` under the
GitHub Actions issuer (`RELEASE_SIGNING_IDENTITY` in `src/release-key.ts`). There is no signing key.
`hive update` accepts only a sigstore bundle; a release without `SHA256SUMS.sigstore.json` is
refused.

**Changing who may release:** edit `src/release-key.ts` and the `stable-release` environment. The
environment is the gate that requires a reviewer. The workflows themselves are not: the `main`
ruleset asks for no approving review and does not require a code owner, and there is no
`CODEOWNERS` file. A token that can push to `main` can change `promote.yml`.

### Branches and pull requests

- `main` is the only branch, and nobody pushes to it directly: the `main` ruleset requires a pull
  request plus the `test`, `vm` and `windows-installer` checks, and blocks force-pushes and
  deletion. It has no bypass list, so the maintainer's own changes take the same route. Pull
  requests need no approval (the checks are the gate) and merge through GitHub's auto-merge as
  merge commits, by way of the **merge queue**: a pull request whose checks pass joins the queue,
  GitHub builds `main` plus every pull request ahead of it plus this one, runs the required checks
  on that commit, and merges only if they pass. So two pull requests that each pass alone but
  break together never both land. A failing entry is dropped and the ones behind it are re-checked
  without it; when the queue holds one pull request, this costs one more run of its checks.
- The update automation goes through pull requests, merged by **GitHub's auto-merge** (the
  repository setting, enabled per pull request with `gh pr merge --auto`): GitHub waits for the
  required checks and merges. There is no merge workflow of our own.
- Dependabot can't enable auto-merge on its own pull requests (a bot may not merge its own work), so
  `dependabot-automerge.yml` makes that one call; the waiting and merging are GitHub's. Renovate's
  own app handles its pull requests the same way.

### Keeping the pins current

Renovate (`.github/workflows/` has nothing for it: the **Mend Renovate** app is installed on the
repository) reads `versions.json` and the `image/Containerfile` ARG through the regex managers in
`renovate.json`. It lists what moved on the Dependency Dashboard and opens a pull request for a pin
it can update in one field. `enabledManagers` is `custom.regex` only, so npm and GitHub Actions
stay with Dependabot and nothing is watched twice.

`scripts/check-updates.mjs --apply <component>` is still how a pin whose value appears in several
fields gets bumped — version, the URLs that embed it, and the SHA-256, together. `--list` prints
what moved without touching the files. The sources it reads:

| Component | Source |
|---|---|
| libkrun | `containers/libkrun`'s latest GitHub release; the commit from `git ls-remote` |
| libkrunfw | `containers/libkrunfw`'s latest GitHub release and its `libkrunfw-x86_64.tgz` |
| passt | `git ls-remote --tags https://passt.top/passt`, newest dated tag, snapshot tarball |
| rust | `static.rust-lang.org/dist/channel-rust-stable.toml` |
| buildImage | the `manylinux_2_28_x86_64` `latest` tag on quay.io |
| node | nodejs.org's index, newest release of the pinned major |
| pi | `@earendil-works/pi-coding-agent` on npm |

A pin that is several fields at once (libkrun's tag and commit, libkrunfw's version, three asset
URLs and a SHA-256, passt's version, URL and SHA-256) is marked `dependencyDashboardApproval` in
`renovate.json`: Renovate says what moved, and a human runs the bump. That is deliberate — a regex
manager would update one field and leave the rest pointing at the old release, which builds
something that never existed.

### The weekly test build is the security rebuild

`test.yml` pulls the distro base again, skips the podman cache, exports a new rootfs — so Chromium,
git and the other packages a task uses pick up their security updates — and boots it in a real VM
with `scripts/vm-smoke.mjs` before publishing it as a test build. That is the same evidence a
separate daily "security rebuild" used to produce, and this one keeps the artifact instead of
throwing it away.

So there is no second workflow for it: a failed package update shows up as a red **Test build**,
which GitHub mails to the repository owner, and the newest passing build is what you promote.

Each test build also starts `bin/hive --version` in bare Debian 11 and 13, Ubuntu 22.04 and 24.04,
Fedora 45 and AlmaLinux 8 containers with only the documented packages installed
(`scripts/bundle-start-check.sh`), so a new system library requirement fails the build instead of
reaching users. If that check fails, add the package in the four places named in the script's
header: the script, `install-cli.sh`, `install.ps1` and `docs/INSTALL.md`.

### macOS builds

A test build carries the macOS arm64 bundle too: `macos-bundle.yml` builds the arm64 image on
`ubuntu-24.04-arm` (macOS has no `mkfs`) and the bundle on `macos-15`, then adds its files to the
Linux release directory and writes one unsigned `SHA256SUMS` covering both platforms
(`scripts/build-release-macos.sh`). Promotion copies them with everything else, so a `v<version>`
release carries both platforms, and nothing reaches macOS users any other way.

The macOS job is skipped when the merge cannot have changed a macOS build (docs, the Windows
installer, …): `test.yml`'s `changes` job compares the committed paths, and a manual dispatch takes
`macos: auto | always | never` as an override. Scheduled and manual runs always build it.

GitHub sometimes has no macOS machine free and drops the job after 15 minutes, which fails the test
build before it publishes. `.github/workflows/retry-lost-runner.yml` starts just that job again, up
to four attempts in all, keeping the finished Linux build and image. It leaves real failures alone,
and a run that a newer merge has replaced. If all four attempts find no machine, use **Re-run failed
jobs** on the run later (within 7 days, while its build files are kept).

Promotion refuses a test build without the macOS bundle and arm64 image: the stable release becomes
GitHub's "latest", and `install-cli.sh` and `hive update` on a Mac would find nothing to install.
If the newest test build skipped macOS, run **Test build** with `macos: always` and promote that
one, or promote an older test build that has it. To release Linux only on purpose, tick
`allow_no_macos` on the promote form. The check is that the files are there and in `SHA256SUMS`;
it does not need a Mac.

GitHub's macOS runners cannot nest Hypervisor.framework, so the bundle is started
(`bin/hive --version`) and its signatures verified, but its VM is never booted in CI. **Boot a test
build that carries one on a Mac before promoting it**; the release notes repeat that. The same
`scripts/try-test-build.sh <tag>` that runs a test build on Linux unpacks the macOS one too, so
`HIVE_ROOTFS=<image> <bundle>/bin/hive doctor` and `npm run smoke:macos` work without installing
anything. A macOS bundle that does not boot is worse than a release without one.

`.github/workflows/macos-release.yml` (manual dispatch) builds the same bundle on its own, without
waiting for a test build, for working on the macOS side. It publishes nothing.


## What each file is

| File | What |
|------|------|
| `release/<version>/hive-<version>-linux-x86_64.tar.gz` | The app bundle: `bin/hive` (a `sh` wrapper), `lib/hive.mjs` (the CLI as one esbuild file), `lib/libkrun.so.1` and `lib/libkrunfw.so.5` (the old-glibc native pieces, with `RUNPATH=$ORIGIN`), `libexec/node` (bundled Node), `libexec/hive-vm` (hardened launcher), `libexec/pasta` (the static pasta fallback), `share/licenses/` (libkrun, libkrunfw, passt and hive's own MIT license), `VERSION`, `ROOTFS_VERSION`. |
| `release/<version>/hive-rootfs-<rootfs-version>-linux-x86_64.tar.gz` | The VM root filesystem, extracted under `~/.local/share/agent-hive/rootfs/<rootfs-version>`. A new download is only needed when the rootfs version changes. |
| `release/<version>/hive-<version>-darwin-arm64.tar.gz` | The macOS arm64 app bundle: the same layout as the Linux one, with `lib/libkrun.1.dylib` and `lib/libkrunfw.5.dylib` (kept together), `libexec/node` for `darwin-arm64`, the ad-hoc-signed launcher and no pasta. |
| `release/<version>/hive-rootfs-<rootfs-version>-linux-arm64.img.gz` | The macOS VM filesystem: a gzipped raw ext4 image attached read-only. Its name and `ROOTFS_VERSION` must match the darwin bundle. |
| `release/<version>/libkrunfw-<version>-source.tar.gz` | libkrunfw's source at the pinned tag (GPL/LGPL corresponding source). |
| `release/<version>/kernel-source-<file>` | The kernel source libkrunfw's `Makefile` builds from: the tarball in its `KERNEL_REMOTE`, or the tag of libkrun's kernel fork that it clones (5.6.3 and newer). `scripts/kernel-remote.mjs` fetches it; with libkrunfw's source (config and patches) it is the GPL-2.0 corresponding source. |
| `release/<version>/passt-<version>-source.tar.xz` | The passt source tarball (GPL-2.0-or-later / BSD-3-Clause corresponding source) the static `pasta` was built from. |
| `release/<version>/SHA256SUMS` | SHA-256 of the app, the rootfs and the source tarballs. |
| `release/<version>/SHA256SUMS.sigstore.json` | The keyless signature over `SHA256SUMS` (a sigstore bundle), verified by `hive update` against the release workflow's identity. |
| `release/<version>/rootfs-info.json` | Which rootfs this release ships (`rootfs`), the `image/` git tree it was built from (`imageTree`) and when it was built (`built`). Not in `SHA256SUMS` (clients never read it). |

`install-cli.sh` checks the download against `SHA256SUMS` over HTTPS but does not verify the
signature; `hive update` checks both before switching versions.

Installers put versions under `~/.local/share/agent-hive/versions/<version>` and switch the
`current` symlink atomically, keeping `previous` for `hive update --rollback`.
