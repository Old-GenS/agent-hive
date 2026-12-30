// Where a libkrunfw Makefile gets its kernel source, read without GNU make (the release builds).
import test from "node:test";
import assert from "node:assert/strict";
import { kernelSource } from "../scripts/kernel-remote.mjs";

test("kernelSource expands KERNEL_REMOTE's simple variables (libkrunfw 5.6.2 and older)", () => {
  const makefile = `KERNEL_VERSION = linux-6.12.109
KERNEL_REMOTE = https://cdn.kernel.org/pub/linux/kernel/v6.x/$(KERNEL_VERSION).tar.xz
KERNEL_TARBALL = tarballs/$(KERNEL_VERSION).tar.xz
`;
  assert.deepEqual(kernelSource(makefile), {
    url: "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.12.109.tar.xz",
  });
});

test("kernelSource handles ?= and := assignments", () => {
  assert.deepEqual(
    kernelSource("VERSION := 6.12.1\nREMOTE ?= https://example.test/linux-$(VERSION).tar.xz\nKERNEL_REMOTE = $(REMOTE)\n"),
    { url: "https://example.test/linux-6.12.1.tar.xz" },
  );
});

test("kernelSource reads the tagged clone (libkrunfw 5.6.3 and newer)", () => {
  const makefile = `FULL_VERSION = 5.6.5
KERNEL_VERSION = 6.12.115
KERNEL_TAG = v$(FULL_VERSION)-$(KERNEL_VERSION)
KERNEL_SOURCES = linux-$(KERNEL_TAG)

$(KERNEL_SOURCES):
\tgit clone --depth 1 --branch $(KERNEL_TAG) https://github.com/libkrun/linux.git $(KERNEL_SOURCES)
`;
  assert.deepEqual(kernelSource(makefile), {
    repo: "https://github.com/libkrun/linux.git",
    tag: "v5.6.5-6.12.115",
  });
});

test("kernelSource rejects a missing, unresolved or non-https source", () => {
  assert.throws(() => kernelSource("VERSION = 1\n"), /KERNEL_REMOTE/);
  assert.throws(() => kernelSource("KERNEL_REMOTE = ftp://example.test/x\n"), /https/);
  assert.throws(() => kernelSource("x:\n\tgit clone --branch v1 http://example.test/x.git y\n"), /https/);
  assert.throws(() => kernelSource("x:\n\tgit clone --branch $(NOPE) https://example.test/x.git y\n"), /tag/);
});
