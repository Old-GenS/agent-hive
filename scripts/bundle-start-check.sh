#!/bin/sh
# bundle-start-check.sh - start a built release bundle on the bare distros hive supports.
#
# Usage: scripts/bundle-start-check.sh <extracted bundle dir>
#
# The directory is the extracted app bundle: it contains bin/hive (for example
# release/<version>/x/hive-<version>). For each distro image below, install only the documented
# runtime packages and run /hive/bin/hive --version. A system library the bundle needs and a
# fresh system lacks fails the build instead of reaching users.
#
# The list of packages installed here must match what install-cli.sh tells users to install. If a
# future bundle needs another system library, this check fails, and the fix is to add that package
# here, in install-cli.sh, in install.ps1 and in docs/INSTALL.md.
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <extracted bundle dir>" >&2
  exit 1
fi

bundle=$1
if [ ! -x "$bundle/bin/hive" ]; then
  echo "FAIL: $bundle/bin/hive is missing or not executable" >&2
  exit 1
fi

# An absolute path: docker resolves a relative -v source against the daemon's idea of the cwd.
bundle=$(cd "$bundle" && pwd)

failed=0
for image in debian:11-slim debian:13-slim ubuntu:22.04 ubuntu:24.04 fedora:45 almalinux:8; do
  case "$image" in
    debian:*|ubuntu:*)
      deps='apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends libatomic1 >/dev/null'
      ;;
    fedora:*|almalinux:*)
      deps='dnf install -y -q libatomic >/dev/null'
      ;;
    *)
      echo "FAIL $image: no package list for this image" >&2
      failed=1
      continue
      ;;
  esac

  if output=$(docker run --rm -v "$bundle:/hive:ro" "$image" sh -c "$deps && /hive/bin/hive --version" 2>&1); then
    printf 'ok %s: %s\n' "$image" "$(printf '%s\n' "$output" | tail -n 1)"
  else
    printf 'FAIL %s:\n' "$image" >&2
    printf '%s\n' "$output" | tail -n 20 >&2
    failed=1
  fi
done

exit "$failed"
