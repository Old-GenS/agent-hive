// The install scripts: `sh -n install-cli.sh`, a full `install-cli.sh` run against a fake release
// served from localhost (no network, no sudo) on Linux and macOS, and the static checks on
// install.ps1. The Windows installer itself is only parsed and analysed in CI.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const installCli = join(repoRoot, "install-cli.sh");
const installPs1 = join(repoRoot, "install.ps1");
const root = mkdtempSync(join(tmpdir(), "hive-install-test-"));

const VERSION = "1.2.3";
const REPO = "o/r";
const BROKEN_REPO = "o/r-broken";
// install-cli.sh ships the Linux x86_64 and macOS arm64 releases. On anything else the execution
// tests are skipped, but the script still has to parse.
const PLATFORM =
  process.platform === "linux" && process.arch === "x64"
    ? "linux-x86_64"
    : process.platform === "darwin" && process.arch === "arm64"
      ? "darwin-arm64"
      : "";
const SUPPORTED = PLATFORM !== "";
const APP = `hive-${VERSION}-${PLATFORM || "linux-x86_64"}.tar.gz`;

// A tiny release: the app bundle (a hive that only succeeds and a VERSION file), its SHA256SUMS
// and the release JSON that points at them. All of it is served from 127.0.0.1.
const releaseDir = join(root, "release");
mkdirSync(join(releaseDir, `hive-${VERSION}`, "bin"), { recursive: true });
writeFileSync(join(releaseDir, `hive-${VERSION}`, "bin", "hive"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(releaseDir, `hive-${VERSION}`, "VERSION"), `${VERSION}\n`);
const tarball = join(releaseDir, APP);
execFileSync("tar", ["-czf", tarball, "-C", releaseDir, `hive-${VERSION}`]);
const tarballBytes = readFileSync(tarball);
const sums = `${createHash("sha256").update(tarballBytes).digest("hex")}  ${APP}\n`;
writeFileSync(join(releaseDir, "SHA256SUMS"), sums);

// A release whose bundle starts but whose Node.js is missing a shared library: the installer must
// refuse to link it, leave `current` alone and remove the version directory this run created.
const BROKEN_VERSION = "1.2.4";
const BROKEN_APP = `hive-${BROKEN_VERSION}-${PLATFORM || "linux-x86_64"}.tar.gz`;
const brokenDir = join(root, "broken-release");
mkdirSync(join(brokenDir, `hive-${BROKEN_VERSION}`, "bin"), { recursive: true });
writeFileSync(
  join(brokenDir, `hive-${BROKEN_VERSION}`, "bin", "hive"),
  "#!/bin/sh\necho 'libexec/node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory' >&2\nexit 127\n",
  { mode: 0o755 },
);
writeFileSync(join(brokenDir, `hive-${BROKEN_VERSION}`, "VERSION"), `${BROKEN_VERSION}\n`);
const brokenTarball = join(brokenDir, BROKEN_APP);
execFileSync("tar", ["-czf", brokenTarball, "-C", brokenDir, `hive-${BROKEN_VERSION}`]);
const brokenBytes = readFileSync(brokenTarball);
const brokenSums = `${createHash("sha256").update(brokenBytes).digest("hex")}  ${BROKEN_APP}\n`;

// Some sandboxed environments refuse connections to a port that bind(0) handed out, so find a
// free port by number first and listen on that (the same workaround as test/egress.test.mjs).
async function listen(handler) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const server = createServer(handler);
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      return server;
    } catch {
      server.close();
    }
  }
  throw new Error("could not start the fake release server");
}

let baseUrl = "";
const server = await listen((req, res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  if (path === `/repos/${REPO}/releases/latest`) {
    const body = JSON.stringify({
      tag_name: `v${VERSION}`,
      assets: [
        { name: "SHA256SUMS", browser_download_url: `${baseUrl}/SHA256SUMS` },
        { name: APP, browser_download_url: `${baseUrl}/${APP}` },
      ],
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
    return;
  }
  if (path === `/repos/${BROKEN_REPO}/releases/latest`) {
    const body = JSON.stringify({
      tag_name: `v${BROKEN_VERSION}`,
      assets: [
        { name: "SHA256SUMS", browser_download_url: `${baseUrl}/broken/SHA256SUMS` },
        { name: BROKEN_APP, browser_download_url: `${baseUrl}/broken/${BROKEN_APP}` },
      ],
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
    return;
  }
  if (path === "/SHA256SUMS") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(sums);
    return;
  }
  if (path === "/broken/SHA256SUMS") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(brokenSums);
    return;
  }
  if (path === `/broken/${BROKEN_APP}`) {
    res.writeHead(200, { "Content-Type": "application/gzip" });
    res.end(brokenBytes);
    return;
  }
  if (path === `/${APP}`) {
    res.writeHead(200, { "Content-Type": "application/gzip" });
    res.end(tarballBytes);
    return;
  }
  res.writeHead(404);
  res.end();
});
baseUrl = `http://127.0.0.1:${server.address().port}`;

after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

/** A HOME and XDG_DATA_HOME under the test root, and an environment for install-cli.sh. */
function installEnv(name, extra = {}) {
  const home = join(root, name);
  const data = join(root, `${name}-data`);
  mkdirSync(home, { recursive: true });
  mkdirSync(data, { recursive: true });
  const path = (process.env.PATH ?? "/usr/bin:/bin")
    .split(":")
    .filter((part) => part && part !== join(home, ".local", "bin"))
    .join(":");
  return {
    home,
    data,
    env: {
      HOME: home,
      XDG_DATA_HOME: data,
      PATH: path,
      HIVE_RELEASE_API: baseUrl,
      HIVE_RELEASE_REPO: REPO,
      HIVE_INSTALL_SKIP_SETUP: "1",
      ...extra,
    },
  };
}

// Asynchronous on purpose: the fake release server lives in this process, and spawnSync would
// block its event loop so the curl inside the script could never get a response.
const execFileAsync = promisify(execFile);

async function runInstall(env) {
  try {
    const { stdout, stderr } = await execFileAsync("sh", [installCli], { cwd: repoRoot, env, encoding: "utf8" });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? String(err) };
  }
}

function firstRc(home) {
  return join(home, process.platform === "darwin" ? ".zprofile" : ".profile");
}

function countPathLine(home) {
  const profile = firstRc(home);
  if (!existsSync(profile)) return 0;
  return readFileSync(profile, "utf8").split("\n").filter((line) => line.includes("added by agent-hive")).length;
}

test("install-cli.sh parses with sh -n", () => {
  const result = spawnSync("sh", ["-n", installCli], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test(
  "install-cli.sh installs the fake release and adds ~/.local/bin to PATH once",
  { skip: !SUPPORTED && `install-cli.sh has no build for ${process.platform}/${process.arch}` },
  async () => {
    const { home, data, env } = installEnv("home-one");
    const first = await runInstall(env);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, new RegExp(`hive ${VERSION} installed`));
    assert.match(first.stdout, /next: hive doctor/);

    const link = join(home, ".local", "bin", "hive");
    assert.ok(lstatSync(link).isSymbolicLink(), "~/.local/bin/hive is a symlink");
    assert.equal(readlinkSync(link), join(data, "agent-hive", "current", "bin", "hive"));
    assert.ok(existsSync(join(data, "agent-hive", "versions", VERSION, "bin", "hive")));
    assert.equal(countPathLine(home), 1, "~/.profile gained the PATH line once");

    const second = await runInstall(env);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(countPathLine(home), 1, "a second install does not add the PATH line again");
  },
);

test(
  "install-cli.sh refuses a version that can't start and leaves current untouched",
  { skip: !SUPPORTED && `install-cli.sh has no build for ${process.platform}/${process.arch}` },
  async () => {
    const { data, env } = installEnv("home-broken", {
      HIVE_RELEASE_REPO: BROKEN_REPO,
      HIVE_NO_MODIFY_PATH: "1",
    });
    const result = await runInstall(env);
    assert.equal(result.status, 1, result.stderr);
    const output = result.stdout + result.stderr;
    assert.match(output, /libatomic/);
    assert.match(output, /then run this installer again/);
    assert.ok(
      !existsSync(join(data, "agent-hive", "current")),
      "current was not switched to the version that can't start",
    );
    assert.ok(
      !existsSync(join(data, "agent-hive", "versions", BROKEN_VERSION)),
      "the version directory this run created was removed",
    );
  },
);

test(
  "install-cli.sh leaves the shell profile alone with HIVE_NO_MODIFY_PATH=1",
  { skip: !SUPPORTED && `install-cli.sh has no build for ${process.platform}/${process.arch}` },
  async () => {
    const { home, env } = installEnv("home-two", { HIVE_NO_MODIFY_PATH: "1" });
    const result = await runInstall(env);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!existsSync(firstRc(home)), "no shell profile is written");
    assert.match(result.stdout, /export PATH="\$HOME\/\.local\/bin:\$PATH"/);
  },
);

test("install.ps1 has the Windows installer's pieces", () => {
  const text = readFileSync(installPs1, "utf8");
  for (const needle of ["Set-StrictMode", "--no-launch", "chpasswd", "nestedVirtualization", "--unregister", "HIVE_WSL_DISTRO", "libatomic1"]) {
    assert.ok(text.includes(needle), `install.ps1 contains ${needle}`);
  }
});

test("install.ps1 sends the Linux password to chpasswd over stdin", () => {
  const line = readFileSync(installPs1, "utf8")
    .split("\n")
    .find((candidate) => candidate.includes("chpasswd"));
  assert.ok(line, "install.ps1 runs chpasswd");
  assert.match(line, /\|\s*wsl\.exe\b/, "chpasswd is fed by a pipeline into wsl.exe");
});

test("install.ps1 never calls exit (under irm | iex it would close the PowerShell window)", () => {
  const text = readFileSync(join(repoRoot, "install.ps1"), "utf8");
  const exits = text
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .filter((line) => /(^|[\s;{])exit(\s+\d+|\s*$)/.test(line));
  assert.deepEqual(exits, []);
});
