#!/usr/bin/env node
/**
 * Fetch the kernel source a libkrunfw release is built from, as its Makefile names it. The release
 * publishes it because libkrunfw contains the kernel (GPL-2.0). The Makefile has used two layouts:
 *   - KERNEL_REMOTE, a tarball URL (5.6.2 and older);
 *   - `git clone --branch <tag> <repo>` of libkrun's kernel fork (5.6.3 and newer).
 * The Makefile is parsed rather than run: macOS's GNU make 3.81 has no --eval.
 * Exported for the tests.
 *
 * CLI: node scripts/kernel-remote.mjs <Makefile> <directory>
 *   writes <directory>/kernel-source-<file> and prints its path
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Where a libkrunfw Makefile gets its kernel: `{ url }` for a tarball, `{ repo, tag }` for a clone. */
export function kernelSource(text) {
  const vars = new Map();
  for (const m of text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)[ \t]*[:?]?=[ \t]*(\S+)/gm)) {
    vars.set(m[1], m[2]);
  }
  const expand = (value) => {
    let out = value;
    for (let i = 0; i < 5 && /\$\(([^)]+)\)/.test(out); i++) {
      out = out.replace(/\$\(([^)]+)\)/g, (_, name) => vars.get(name) ?? "");
    }
    return out;
  };

  const remote = vars.get("KERNEL_REMOTE");
  if (remote !== undefined) {
    const url = expand(remote);
    if (!/^https:\/\//.test(url)) throw new Error(`KERNEL_REMOTE did not resolve to an https URL: ${url}`);
    return { url };
  }
  const clone = /^\tgit clone\b.*?--branch (\S+) (\S+)/m.exec(text);
  if (clone === null) throw new Error("no KERNEL_REMOTE and no kernel `git clone --branch` in the Makefile");
  const tag = expand(clone[1]);
  const repo = expand(clone[2]);
  if (!/^https:\/\//.test(repo)) throw new Error(`the kernel repository is not an https URL: ${repo}`);
  if (!/^v?\d[\w.-]*$/.test(tag)) throw new Error(`the kernel tag did not resolve: "${tag}"`);
  return { repo, tag };
}

/** Download the source into `dir` and return the file's path. */
function fetchKernelSource(source, dir) {
  if (source.url !== undefined) {
    const file = join(dir, `kernel-source-${basename(source.url)}`);
    execFileSync("curl", ["-fsSL", "-o", file, source.url], { stdio: ["ignore", "ignore", "inherit"] });
    return file;
  }
  // The same shallow clone libkrunfw's Makefile makes. It stays bare: the kernel has file names
  // that differ only by case, which a Mac's disk cannot check out.
  const work = mkdtempSync(join(tmpdir(), "hive-kernel-"));
  try {
    const git = join(work, "linux.git");
    const tar = join(work, "linux.tar");
    const quiet = { stdio: ["ignore", "ignore", "inherit"] };
    execFileSync("git", ["clone", "--quiet", "--bare", "--depth", "1", "--branch", source.tag, source.repo, git], quiet);
    execFileSync("git", ["-C", git, "archive", `--prefix=linux-${source.tag}/`, "-o", tar, source.tag], quiet);
    const file = join(dir, `kernel-source-linux-${source.tag}.tar.xz`);
    execFileSync("sh", ["-c", 'xz -T0 -c "$1" > "$2"', "sh", tar, file], quiet);
    return file;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const [makefile, dir] = process.argv.slice(2);
    if (dir === undefined) throw new Error("usage: kernel-remote.mjs <Makefile> <directory>");
    process.stdout.write(`${fetchKernelSource(kernelSource(readFileSync(makefile, "utf8")), dir)}\n`);
  } catch (err) {
    process.stderr.write(`kernel-remote: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
