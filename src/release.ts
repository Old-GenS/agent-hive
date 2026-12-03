/**
 * Release installation and updates for the bundled `hive`.
 *
 * Layout under the data dir:
 *   versions/<version>/   an extracted app bundle (bin/hive, lib/, libexec/, VERSION, ROOTFS_VERSION)
 *   current               symlink to the active version
 *   previous              symlink to the version `hive update --rollback` goes back to
 *   rootfs/<rootfs-version>/ the VM root filesystem: a tree (Linux) or rootfs.img (macOS),
 *                            with a `.complete` marker
 *   rootfs/current        symlink to the active rootfs directory (Linux)
 *   rootfs/current.img    symlink to the active rootfs image (macOS)
 *
 * Every path is computed at call time from the environment (XDG dirs, HOME), never at import
 * time, so tests and callers can point the data dir wherever they like.
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { RELEASE_IDENTITY } from "./release-key.js";
import { SIGNATURE_ASSET, verifySigstoreBundle, type SigningIdentity } from "./verify-sigstore.js";

const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

function dataHome(): string {
  return process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
}

function cacheHome(): string {
  return process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
}

export function dataDir(): string {
  return join(dataHome(), "agent-hive");
}

export function versionsDir(): string {
  return join(dataDir(), "versions");
}

export function currentLink(): string {
  return join(dataDir(), "current");
}

export function previousLink(): string {
  return join(dataDir(), "previous");
}

export function rootfsDir(): string {
  return join(dataDir(), "rootfs");
}

/** Partial VM filesystem downloads, kept between runs so an interrupted one can resume. */
export function downloadsDir(): string {
  return join(dataDir(), "downloads");
}

/**
 * The release asset that carries the VM rootfs: a folder tree on Linux, a gzipped raw ext4
 * image on macOS (docs/MACOS.md, Phase 2).
 */
export function rootfsAssetName(rver: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin"
    ? `hive-rootfs-${rver}-linux-arm64.img.gz`
    : `hive-rootfs-${rver}-linux-x86_64.tar.gz`;
}

/** The image a macOS install boots, inside its rootfs version directory. */
export function rootfsImagePath(rver: string): string {
  return join(rootfsDir(), rver, "rootfs.img");
}

/** What `config.sandbox.rootfs` resolves to: the rootfs folder, or the macOS disk image. */
export function rootfsBootPath(rver: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? rootfsImagePath(rver) : join(rootfsDir(), rver);
}

/**
 * The stable link `config.sandbox.rootfs` uses: `rootfs/current` (a folder) on Linux,
 * `rootfs/current.img` (a disk image) on macOS.
 */
export function rootfsCurrentLink(platform: NodeJS.Platform = process.platform): string {
  return join(rootfsDir(), platform === "darwin" ? "current.img" : "current");
}

/**
 * Point the current-rootfs link at `rver`, choosing the link by the installed layout: an image
 * (macOS) gets `current.img`, a folder tree (Linux) gets `current`. The layout is what hive
 * boots, so activation does not have to guess from the host it happens to run on.
 */
export function switchRootfs(rver: string): void {
  if (existsSync(rootfsImagePath(rver))) {
    switchLink(rootfsCurrentLink("darwin"), rootfsImagePath(rver));
    return;
  }
  const dir = join(rootfsDir(), rver);
  if (existsSync(dir)) switchLink(rootfsCurrentLink("linux"), dir);
}

const EXT4_MAGIC_OFFSET = 1024 + 0x38;

/** True when `path` has an ext4 superblock: magic 0xef53 at offset 1080. */
export function isExt4Image(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const magic = Buffer.alloc(2);
    return readSync(fd, magic, 0, 2, EXT4_MAGIC_OFFSET) === 2 && magic.readUInt16LE(0) === 0xef53;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function binLink(): string {
  return join(homedir(), ".local/bin/hive");
}

export function cacheFile(): string {
  return join(cacheHome(), "agent-hive/update-check.json");
}

/**
 * Compare dotted numeric versions. A leading `v` and missing trailing parts are ignored, and an
 * optional `-nightly.N` prerelease (the old `-dev.N` / `-beta.N` spellings are aliases) sorts
 * below the same `X.Y.Z` without one; prereleases of the same version compare by N, whichever
 * word they use.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parse = (version: string): { parts: number[]; prerelease: number | undefined } => {
    const m = /^(\d+(?:\.\d+)*)(?:-(?:nightly|dev|beta)\.(\d+))?$/.exec(version.replace(/^v/, ""));
    if (!m) throw new Error(`bad version: ${version}`);
    return {
      parts: m[1].split(".").map((part) => Number.parseInt(part, 10)),
      prerelease: m[2] === undefined ? undefined : Number.parseInt(m[2], 10),
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  const length = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < length; i++) {
    const x = pa.parts[i] ?? 0;
    const y = pb.parts[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === undefined) return 1;
  if (pb.prerelease === undefined) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

/**
 * True when `version` is a prerelease (`X.Y.Z-nightly.N`), or uses one of the old prerelease
 * aliases (`X.Y.Z-dev.N`, `X.Y.Z-beta.N`), with or without a leading `v`.
 */
export function isPrerelease(version: string): boolean {
  return /^v?\d+(?:\.\d+)*-(?:nightly|dev|beta)\.\d+$/.test(version);
}

/** How checkStarts launches the new version; tests pass a stub instead of spawning. */
export type StartRunner = (file: string, args: string[]) => { status: number | null; output: string };

function runStart(file: string, args: string[]): { status: number | null; output: string } {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 30000 });
  return { status: result.status, output: (result.stdout ?? "") + (result.stderr ?? "") };
}

function readOsRelease(): string {
  try {
    return readFileSync("/etc/os-release", "utf8");
  } catch {
    return "";
  }
}

/** The two fields of `/etc/os-release` that name the package manager's family. */
function osReleaseIds(text: string): string {
  const ids: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^(ID|ID_LIKE)=(.*)$/.exec(line.trim());
    if (match) ids.push(match[2].replace(/^["']|["']$/g, "").toLowerCase());
  }
  return ` ${ids.join(" ")} `;
}

/**
 * The command that installs `lib` on this system, for the start check's error. Only the library
 * a current release can be missing (`libatomic.so.1`) has a known package name; anything else
 * gets a generic hint.
 */
export function missingLibraryHint(lib: string, osRelease?: string): string {
  if (lib === "libatomic.so.1") {
    const ids = osReleaseIds(osRelease ?? readOsRelease());
    switch (true) {
      case /\b(debian|ubuntu)\b/.test(ids):
        return "sudo apt install libatomic1";
      case /\b(fedora|rhel|centos)\b/.test(ids):
        return "sudo dnf install libatomic";
      case /\barch\b/.test(ids):
        return "sudo pacman -S gcc-libs";
      default:
        break;
    }
  }
  return `your distro's package for ${lib}`;
}

/**
 * Start the freshly installed `<versionDir>/bin/hive --version` before hive switches to it. A
 * bundle whose Node.js needs a system library this computer lacks throws instead of becoming the
 * current version; the message names the library and the command that installs it.
 */
export function checkStarts(versionDir: string, run: StartRunner = runStart): void {
  const file = join(versionDir, "bin", "hive");
  const { status, output } = run(file, ["--version"]);
  if (status === 0) return;

  const first = output.split("\n").slice(0, 5).join("\n");
  let message = `the new version can't start on this system, so hive stayed on the current one:\n${first}`;
  const missing = /error while loading shared libraries: (\S+?):/.exec(output);
  if (missing) {
    message += `\ninstall the missing library (${missing[1]}) with: ${missingLibraryHint(missing[1])}`;
  }
  throw new Error(message);
}

/** The keyless identities this build trusts: the release workflow on `main`. */
export function trustedIdentities(): SigningIdentity[] {
  return [RELEASE_IDENTITY];
}

/** The directory that holds the running bundle, when this copy was installed from a release. */
export function bundleRoot(): string | undefined {
  return process.env.HIVE_BUNDLE_ROOT || undefined;
}

/**
 * Where the web UI's built files (`ui/dist`) can be, in the order to try: an explicit
 * HIVE_UI_DIR, the installed release bundle's `ui/dist`, then a source checkout's `ui/dist`
 * relative to the running module (`<checkout>/dist` -> `<checkout>/ui/dist`).
 */
export function uiDistCandidates(env: NodeJS.ProcessEnv, here: string): string[] {
  const candidates: string[] = [];
  if (env.HIVE_UI_DIR) candidates.push(env.HIVE_UI_DIR);
  if (env.HIVE_BUNDLE_ROOT) candidates.push(join(env.HIVE_BUNDLE_ROOT, "ui", "dist"));
  candidates.push(join(here, "..", "ui", "dist"));
  return candidates;
}

/** The released version this bundle came from, or undefined when running from source. */
export function currentVersion(): string | undefined {
  const root = bundleRoot();
  if (!root) return undefined;
  return readFileSync(join(root, "VERSION"), "utf8").trim();
}

/** Parse a SHA256SUMS file: `<64 hex>  <name>` lines, optionally with a `*` before the name. */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$/.exec(raw);
    if (!m) continue;
    sums.set(m[2], m[1].toLowerCase());
  }
  return sums;
}

/** A signature checker, so the install path can be exercised without a CI-signed bundle. */
export type SignatureVerifier = (
  payload: Buffer,
  bundleJson: string,
  identity: SigningIdentity,
) => Promise<boolean>;

/** True when one of `identities` signed exactly `sums` (see verify-sigstore.ts). */
export async function verifyBundleAny(
  sums: Buffer,
  bundleJson: string,
  identities: SigningIdentity[],
  check: SignatureVerifier = verifySigstoreBundle,
): Promise<boolean> {
  for (const identity of identities) {
    if (await check(sums, bundleJson, identity)) return true;
  }
  return false;
}

/** SHA-256 of a file, read in a stream so release tarballs never sit in memory. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export type ReleaseAsset = { name: string; url: string; downloadUrl: string };
export type Release = { version: string; assets: ReleaseAsset[] };

function releaseToken(): string | undefined {
  return process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
}

function releaseApi(): string {
  return process.env.HIVE_RELEASE_API || "https://api.github.com";
}

function releaseRepo(): string {
  return process.env.HIVE_RELEASE_REPO || "Old-GenS/agent-hive";
}

type RawRelease = {
  tag_name?: string;
  draft?: boolean;
  assets?: { name?: string; url?: string; browser_download_url?: string }[];
};

function toRelease(json: RawRelease): Release {
  return {
    version: String(json.tag_name ?? "").replace(/^v/, ""),
    assets: (json.assets ?? []).map((asset) => ({
      name: String(asset.name ?? ""),
      url: String(asset.url ?? ""),
      downloadUrl: String(asset.browser_download_url ?? ""),
    })),
  };
}

async function fetchReleaseJson(url: string, timeoutMs: number): Promise<unknown> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "agent-hive",
  };
  const token = releaseToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`release lookup failed: HTTP ${response.status}`);
  return response.json();
}

/**
 * Look up the latest release, or a specific tag, on GitHub (or HIVE_RELEASE_API). Without a tag
 * this is `/releases/latest`, which GitHub only points at a released, non-prerelease version.
 */
export async function fetchRelease(tag?: string, timeoutMs = 30_000): Promise<Release> {
  const url =
    tag !== undefined
      ? `${releaseApi()}/repos/${releaseRepo()}/releases/tags/${tag}`
      : `${releaseApi()}/repos/${releaseRepo()}/releases/latest`;
  return toRelease((await fetchReleaseJson(url, timeoutMs)) as RawRelease);
}

/** How far a download has got: bytes received and the total when the server sent one. */
export interface DownloadProgress {
  received: number;
  total: number | undefined;
}

export type OnProgress = (progress: DownloadProgress) => void;

/**
 * How long a download may go without receiving a byte before it counts as stalled. There is no
 * limit on the whole download: a 500 MB VM image on a slow line takes as long as it takes, and a
 * fixed total (it was 10 minutes) made it impossible to finish below ~7 Mbit/s.
 */
export const DOWNLOAD_IDLE_MS = 120_000;

export interface DownloadOptions {
  /** Give up on an attempt after this long with no data (default DOWNLOAD_IDLE_MS). */
  idleMs?: number;
  onProgress?: OnProgress;
  /** Continue from the bytes already in `dest`, left by an earlier run that was interrupted. */
  resume?: boolean;
  /** Attempts in a row that may fail without receiving anything new (default 4). */
  attempts?: number;
  /** Pause between attempts (default 2 s). */
  retryDelayMs?: number;
}

/** A refusal from the server that another attempt would not change (404, 403, ...). */
class DownloadRefused extends Error {}

function fileSize(path: string): number {
  try {
    const st = lstatSync(path);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

/**
 * Download one release asset to `dest`, optionally reporting progress. A dropped or stalled
 * connection is retried from where it stopped (an HTTP Range request); the download fails only
 * when several attempts in a row get nothing, or the server refuses it. The caller checks the
 * result against SHA256SUMS, so a resumed file is never trusted on its own.
 */
export async function download(asset: ReleaseAsset, dest: string, o: DownloadOptions = {}): Promise<void> {
  const attempts = o.attempts ?? 4;
  const retryDelayMs = o.retryDelayMs ?? 2_000;
  if (!o.resume) rmSync(dest, { force: true });
  let fruitless = 0;
  for (;;) {
    const before = fileSize(dest);
    try {
      await downloadAttempt(asset, dest, before, o.idleMs ?? DOWNLOAD_IDLE_MS, o.onProgress);
      return;
    } catch (err) {
      if (err instanceof DownloadRefused) throw err;
      fruitless = fileSize(dest) > before ? 0 : fruitless + 1;
      if (fruitless >= attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

async function downloadAttempt(
  asset: ReleaseAsset,
  dest: string,
  have: number,
  idleMs: number,
  onProgress: OnProgress | undefined,
): Promise<void> {
  const token = releaseToken();
  const headers: Record<string, string> = { "User-Agent": "agent-hive" };
  if (token) {
    headers.Accept = "application/octet-stream";
    headers.Authorization = `Bearer ${token}`;
  }
  if (have > 0) headers.Range = `bytes=${have}-`;

  // One timer for the whole attempt, re-armed by every chunk: it fires only when nothing arrives
  // for idleMs, whether waiting for the response or in the middle of the body.
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new Error(`download stalled: ${asset.name}: no data for ${Math.round(idleMs / 1000)}s`)),
      idleMs,
    );
  };
  arm();
  try {
    const response = await fetch(token ? asset.url : asset.downloadUrl, { headers, signal: controller.signal });
    const discard = async (): Promise<void> => {
      await response.body?.cancel().catch(() => {});
    };

    let start = 0;
    let total: number | undefined;
    if (have > 0 && response.status === 206) {
      const m = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(response.headers.get("content-range") ?? "");
      if (!m || Number(m[1]) !== have) {
        // A range we did not ask for: start this file again rather than splice it wrongly.
        await discard();
        rmSync(dest, { force: true });
        throw new Error(`download failed: ${asset.name}: unexpected Content-Range`);
      }
      start = have;
      total = m[2] === "*" ? undefined : Number(m[2]);
    } else if (have > 0 && response.status === 416) {
      // Nothing left past `have`: either the file is complete (SHA256SUMS will say) or it is
      // not the file the server has, and starting over is the only way forward.
      await discard();
      const m = /^bytes \*\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
      if (m && Number(m[1]) === have) return;
      rmSync(dest, { force: true });
      throw new Error(`download failed: ${asset.name}: HTTP 416`);
    } else if (!response.ok || !response.body) {
      await discard();
      const message = `download failed: ${asset.name}: HTTP ${response.status}`;
      // A server error or rate limit may pass; anything else will not.
      if (response.status >= 500 || response.status === 429) throw new Error(message);
      throw new DownloadRefused(message);
    } else {
      // 200: the whole file, from the start, even if we asked for a range.
      const length = response.headers.get("content-length");
      total = length !== null && /^\d+$/.test(length) ? Number(length) : undefined;
    }
    if (!response.body) throw new Error(`download failed: ${asset.name}: empty response`);

    let received = start;
    if (onProgress) onProgress({ received, total });
    async function* counted(source: AsyncIterable<Buffer | string>): AsyncIterable<Buffer | string> {
      for await (const chunk of source) {
        arm();
        received += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
        if (onProgress) onProgress({ received, total });
        yield chunk;
      }
    }
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      (source) => counted(source as AsyncIterable<Buffer | string>),
      createWriteStream(dest, { flags: start > 0 ? "a" : "w" }),
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Download, verify and install the rootfs a release points at: a folder tree on Linux, a
 * gunzipped raw ext4 image on macOS. The fetched bytes must match the release's SHA256SUMS.
 */
export async function ensureRootfs(
  rel: Release,
  rver: string,
  sums: Map<string, string>,
  onProgress?: OnProgress,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const dest = join(rootfsDir(), rver);
  if (existsSync(join(dest, ".complete"))) return;

  const name = rootfsAssetName(rver, platform);
  const asset = rel.assets.find((a) => a.name === name);
  if (!asset) {
    throw new Error(
      `release has no rootfs ${rver} for ${platform === "darwin" ? "macOS (arm64)" : "Linux (x86_64)"} (${name})`,
    );
  }
  // The image is the big download, so it is kept outside this run's temp folder: a run that is
  // stopped or loses its connection leaves the part it got, and the next one asks only for the
  // rest. The name is content-addressed (the rootfs id), and SHA256SUMS checks the whole file.
  mkdirSync(downloadsDir(), { recursive: true });
  const file = join(downloadsDir(), `${name}.part`);
  await download(asset, file, { onProgress, resume: true });
  const actual = await sha256File(file);
  if (actual !== sums.get(name)) {
    rmSync(file, { force: true });
    throw new Error(`checksum mismatch: ${name}`);
  }

  const dir = join(rootfsDir(), `.tmp-${rver}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (platform === "darwin") {
    const image = join(dir, "rootfs.img");
    await pipeline(createReadStream(file), createGunzip(), createWriteStream(image));
    if (!isExt4Image(image)) {
      rmSync(dir, { recursive: true, force: true });
      rmSync(file, { force: true });
      throw new Error(`bad VM image (not ext4): ${name}`);
    }
  } else {
    execFileSync("tar", ["-xzf", file, "-C", dir, "--no-same-owner"]);
    if (!existsSync(join(dir, "usr/local/bin/hive-vm-init"))) {
      rmSync(dir, { recursive: true, force: true });
      rmSync(file, { force: true });
      throw new Error("bad rootfs archive");
    }
  }
  writeFileSync(join(dir, ".complete"), "");
  renameSync(dir, dest);
  rmSync(file, { force: true });
}

/**
 * Install a release into `versions/<version>` and fetch its rootfs unless it is already there.
 * Nothing is activated: call activate() once this returns.
 */
export async function installRelease(
  rel: Release,
  o: {
    identities?: SigningIdentity[];
    verify?: SignatureVerifier;
    platform?: NodeJS.Platform;
    /** Progress of the VM filesystem download, when it has one to do. */
    onProgress?: OnProgress;
  } = {},
): Promise<string> {
  const identities = o.identities ?? trustedIdentities();
  if (identities.length === 0) {
    throw new Error("this build trusts no release signer, so updates can't be verified");
  }

  // The app bundle decides which rootfs goes with it: the Linux folder rootfs or the macOS
  // arm64 image. There is no macOS bundle yet (Phase 4), but the pairing belongs here.
  const platform = o.platform ?? process.platform;
  const app =
    platform === "darwin"
      ? `hive-${rel.version}-darwin-arm64.tar.gz`
      : `hive-${rel.version}-linux-x86_64.tar.gz`;
  const sumsAsset = rel.assets.find((a) => a.name === "SHA256SUMS");
  const bundleAsset = rel.assets.find((a) => a.name === SIGNATURE_ASSET);
  const appAsset = rel.assets.find((a) => a.name === app);
  if (!sumsAsset || !appAsset) {
    throw new Error(
      `release v${rel.version} has no ${platform === "darwin" ? "darwin-arm64" : "linux-x86_64"} build`,
    );
  }
  if (!bundleAsset) {
    throw new Error(
      `release v${rel.version} is not signed keyless (no ${SIGNATURE_ASSET}); this build accepts only releases signed by the promote workflow`,
    );
  }

  mkdirSync(dataDir(), { recursive: true });
  const tmp = mkdtempSync(join(dataDir(), ".tmp-"));
  try {
    const sumsPath = join(tmp, "SHA256SUMS");
    await download(sumsAsset, sumsPath);
    const sums = readFileSync(sumsPath);
    const bundlePath = join(tmp, SIGNATURE_ASSET);
    await download(bundleAsset, bundlePath);
    const signed = await verifyBundleAny(sums, readFileSync(bundlePath, "utf8"), identities, o.verify);
    if (!signed) throw new Error("release signature check failed");

    const appPath = join(tmp, app);
    await download(appAsset, appPath);
    const actual = await sha256File(appPath);
    const expected = parseSums(sums.toString("utf8")).get(app);
    if (actual !== expected) throw new Error(`checksum mismatch: ${app}`);

    const dest = join(versionsDir(), rel.version);
    if (!existsSync(join(dest, "VERSION"))) {
      const x = join(tmp, "x");
      mkdirSync(x, { recursive: true });
      execFileSync("tar", ["-xzf", appPath, "-C", x]);
      const extracted = join(x, `hive-${rel.version}`);
      if (!existsSync(join(extracted, "VERSION"))) throw new Error("bad app bundle");
      mkdirSync(versionsDir(), { recursive: true });
      rmSync(dest, { recursive: true, force: true });
      renameSync(extracted, dest);
    }

    const rver = readFileSync(join(dest, "ROOTFS_VERSION"), "utf8").trim();
    if (rver !== "none") {
      await ensureRootfs(rel, rver, parseSums(sums.toString("utf8")), o.onProgress, platform);
    }
    return dest;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Download the VM rootfs that belongs to the running bundle (hive setup), and point the
 * platform's current-rootfs link at it. `onProgress` is called as the archive downloads; it is
 * never required.
 */
export async function setupRootfs(
  o: {
    identities?: SigningIdentity[];
    verify?: SignatureVerifier;
    onProgress?: OnProgress;
    platform?: NodeJS.Platform;
  } = {},
): Promise<string> {
  const platform = o.platform ?? process.platform;
  if (!bundleRoot()) throw new Error("not an installed release");
  const rver = readFileSync(join(bundleRoot() as string, "ROOTFS_VERSION"), "utf8").trim();
  const dest = join(rootfsDir(), rver);
  if (existsSync(join(dest, ".complete"))) {
    switchRootfs(rver);
    return rootfsBootPath(rver, platform);
  }

  const identities = o.identities ?? trustedIdentities();
  if (identities.length === 0) {
    throw new Error("this build trusts no release signer, so updates can't be verified");
  }

  const rel = await fetchRelease(`v${currentVersion()}`);
  const sumsAsset = rel.assets.find((a) => a.name === "SHA256SUMS");
  const bundleAsset = rel.assets.find((a) => a.name === SIGNATURE_ASSET);
  if (!sumsAsset) {
    throw new Error(`release v${rel.version} has no linux-x86_64 build`);
  }
  if (!bundleAsset) {
    throw new Error(
      `release v${rel.version} is not signed keyless (no ${SIGNATURE_ASSET}); this build accepts only releases signed by the promote workflow`,
    );
  }

  mkdirSync(dataDir(), { recursive: true });
  const tmp = mkdtempSync(join(dataDir(), ".tmp-"));
  try {
    const sumsPath = join(tmp, "SHA256SUMS");
    await download(sumsAsset, sumsPath);
    const sums = readFileSync(sumsPath);
    const bundlePath = join(tmp, SIGNATURE_ASSET);
    await download(bundleAsset, bundlePath);
    const signed = await verifyBundleAny(sums, readFileSync(bundlePath, "utf8"), identities, o.verify);
    if (!signed) throw new Error("release signature check failed");
    await ensureRootfs(rel, rver, parseSums(sums.toString("utf8")), o.onProgress, platform);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  switchRootfs(rver);
  return rootfsBootPath(rver, platform);
}

/** Point a symlink at `target` by renaming a fresh temp symlink over it. */
function switchLink(link: string, target: string): void {
  const tmp = `${link}.tmp`;
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, link);
}

/** The rootfs version an app version names, unless it has no rootfs of its own. */
function rootfsVersionOf(version: string): string | undefined {
  try {
    const rver = readFileSync(join(versionsDir(), version, "ROOTFS_VERSION"), "utf8").trim();
    return rver === "" || rver === "none" ? undefined : rver;
  } catch {
    return undefined;
  }
}

/** Make `version` the current version (and its rootfs), keeping the old one as `previous`. */
export function activate(version: string): void {
  const target = join(versionsDir(), version);
  mkdirSync(dataDir(), { recursive: true });
  let old: string | undefined;
  try {
    old = readlinkSync(currentLink());
  } catch {
    old = undefined;
  }
  switchLink(currentLink(), target);
  if (old !== undefined && old !== target) switchLink(previousLink(), old);
  const rver = rootfsVersionOf(version);
  if (rver !== undefined) switchRootfs(rver);

  mkdirSync(dirname(binLink()), { recursive: true });
  let isSymlink = false;
  try {
    isSymlink = lstatSync(binLink()).isSymbolicLink();
  } catch {
    isSymlink = false;
  }
  if (!existsSync(binLink()) || isSymlink) {
    switchLink(binLink(), join(currentLink(), "bin/hive"));
  } else {
    console.error(`hive: ${binLink()} exists and isn't a symlink; not changing it`);
  }
}

/** Swap current and previous (app and rootfs), returning the version that is now current. */
export function rollback(): string {
  let previous: string;
  try {
    previous = readlinkSync(previousLink());
  } catch {
    throw new Error("no previous version to roll back to");
  }
  let current: string | undefined;
  try {
    current = readlinkSync(currentLink());
  } catch {
    current = undefined;
  }
  if (current !== undefined) switchLink(previousLink(), current);
  switchLink(currentLink(), previous);
  const version = basename(previous);
  const rver = rootfsVersionOf(version);
  if (rver !== undefined) switchRootfs(rver);
  return version;
}

/** Remove versions and rootfs dirs that neither the current nor the previous version uses. */
export function prune(): void {
  const keep = new Set<string>();
  for (const link of [currentLink(), previousLink()]) {
    try {
      keep.add(basename(readlinkSync(link)));
    } catch {
      // A missing link just means there is nothing to keep for it.
    }
  }

  if (existsSync(versionsDir())) {
    for (const entry of readdirSync(versionsDir(), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || keep.has(entry.name)) continue;
      rmSync(join(versionsDir(), entry.name), { recursive: true, force: true });
    }
  }

  // The current and previous versions name the rootfs dirs they need.
  const keepRootfs = new Set<string>();
  for (const version of keep) {
    try {
      const rver = readFileSync(join(versionsDir(), version, "ROOTFS_VERSION"), "utf8").trim();
      if (rver) keepRootfs.add(rver);
    } catch {
      // No ROOTFS_VERSION means nothing to keep for this version.
    }
  }
  if (existsSync(rootfsDir())) {
    for (const entry of readdirSync(rootfsDir(), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!/^[0-9a-f]{12}$/.test(entry.name)) continue;
      if (keepRootfs.has(entry.name)) continue;
      rmSync(join(rootfsDir(), entry.name), { recursive: true, force: true });
    }
  }

  // A partial download is worth keeping only for a rootfs one of those versions still needs.
  if (existsSync(downloadsDir())) {
    for (const entry of readdirSync(downloadsDir(), { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const m = /^hive-rootfs-([0-9a-f]{12})-.+\.part$/.exec(entry.name);
      if (m && keepRootfs.has(m[1])) continue;
      rmSync(join(downloadsDir(), entry.name), { force: true });
    }
  }
}

/** Once a day, when installed from a release, say that a newer version exists. */
export async function updateNotice(): Promise<string | undefined> {
  if (!bundleRoot() || process.env.HIVE_NO_UPDATE_CHECK === "1") return undefined;
  try {
    const current = currentVersion();
    if (!current) return undefined;

    let latest: string | undefined;
    try {
      const cached = JSON.parse(readFileSync(cacheFile(), "utf8")) as {
        checkedAt?: number;
        latest?: string;
      };
      if (
        typeof cached.checkedAt === "number" &&
        typeof cached.latest === "string" &&
        Date.now() - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS
      ) {
        latest = cached.latest;
      }
    } catch {
      latest = undefined;
    }
    if (latest === undefined) {
      const rel = await fetchRelease(undefined, 3000);
      latest = rel.version;
      mkdirSync(dirname(cacheFile()), { recursive: true });
      writeFileSync(cacheFile(), JSON.stringify({ checkedAt: Date.now(), latest }));
    }
    if (compareVersions(latest, current) > 0) {
      return `hive: version ${latest} is available (you have ${current}); run hive update`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
