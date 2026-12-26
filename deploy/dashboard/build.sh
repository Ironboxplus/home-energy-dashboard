#!/usr/bin/env sh
# deploy/dashboard/build.sh
#
# The other half of the release procedure. release.sh already encodes
# preflight/backup/deploy/verify/rollback, but the build that produces the
# image it deploys was still hand-typed over SSH for every release -- three
# times on 2026-09-02 alone. Hand-typing is exactly how ui-811d581 shipped
# with no OCI labels at all while ui-6ed9cc2 had them: nothing was wrong with
# either build, they simply were not the same build.
#
# Runs ON THE HOST. The operator's half is two mechanical commands:
#   git archive --format=tar.gz -o home-energy-<rev>-source.tar.gz <rev> \
#       apps/dashboard deploy/dashboard
#   sha256sum home-energy-<rev>-source.tar.gz     # then upload both
#
# Usage:
#   build.sh <source-tarball> <revision> [expected-sha256]
#
# Prints ONE line to stdout: the immutable image ID (sha256:...) to hand to
# release.sh as DASHBOARD_IMAGE. Everything else goes to stderr, so
#   image=$(build.sh ...) && release.sh release "$image" "ui-<rev>"
# is the whole release.
#
# SECURITY: the build context is the archive of two tracked directories and
# nothing else. Private files (entity map, solar config, HA token) are
# deliberately NOT in it -- they are mounted at runtime by compose.yaml and
# checked by release.sh preflight. This script must never copy one into the
# context, and never prints file contents.
set -eu

BUILD_ROOT="${BUILD_ROOT:-/srv/home-energy/builds}"
IMAGE_REPO="${IMAGE_REPO:-home-energy-dashboard}"
DOCKER="${DOCKER:-docker}"

log() { printf '%s\n' "$*" >&2; }

usage() {
  cat >&2 <<'EOF'
Usage:
  build.sh <source-tarball> <revision> [expected-sha256]
EOF
}

tarball=${1:-}
revision=${2:-}
expected_sha=${3:-}

if [ -z "$tarball" ] || [ -z "$revision" ]; then
  usage
  exit 2
fi

if [ ! -s "$tarball" ]; then
  log "BUILD FAIL: source tarball is missing or empty: $tarball"
  exit 1
fi

# An upload that silently truncated produces a tarball that extracts fine and
# builds a subtly wrong image. Comparing against the hash printed on the
# operator's machine is the only check that catches it, so it is refused
# rather than skipped when the caller supplies one.
if [ -n "$expected_sha" ]; then
  actual_sha=$(sha256sum "$tarball" | cut -d' ' -f1)
  if [ "$actual_sha" != "$expected_sha" ]; then
    log "BUILD FAIL: source tarball SHA-256 mismatch"
    log "  expected: $expected_sha"
    log "  actual:   $actual_sha"
    exit 1
  fi
  log "BUILD: source tarball SHA-256 matches ($actual_sha)"
else
  log "BUILD WARNING: no expected SHA-256 given; a truncated upload would go undetected"
fi

# A unique directory per run, never reused and never deleted: two builds of
# the same revision (the intended way to check this script reproduces a
# hand-typed build) must not collide, and nothing here should ever have a
# reason to `rm -rf` a path under sudo.
build_dir="$BUILD_ROOT/$revision-$(date -u +%Y%m%dT%H%M%SZ)"
context="$build_dir/src"
mkdir -p "$context"

# The layout below reproduces the hand-typed builds byte for byte, and that
# is deliberate rather than incidental: the context is the CONTENTS of
# apps/dashboard (not a directory named apps/dashboard), with the Dockerfile
# copied in at its root. The Dockerfile's own `COPY . ./` therefore copies
# the Dockerfile too, so moving it out of the context -- which would be
# tidier -- would change the layer content, change the image ID, and make it
# impossible to prove this script builds what the hand-typed sequence built.
tar -xzf "$tarball" -C "$build_dir"
if [ ! -d "$build_dir/apps/dashboard" ] || [ ! -f "$build_dir/deploy/dashboard/Dockerfile" ]; then
  log "BUILD FAIL: archive does not contain apps/dashboard and deploy/dashboard/Dockerfile"
  log "  (build it with: git archive <rev> apps/dashboard deploy/dashboard)"
  exit 1
fi

# `git archive` applies the operator's core.autocrlf. This repository has no
# .gitattributes, and the operator's Git has autocrlf=true, so until
# 2026-09-02 every release tarball silently carried CRLF in every text file:
# the image never contained the bytes the repository stores, and because
# every file's content changed, `COPY . ./` missed the layer cache on every
# single release. Nothing broke -- the parsers involved all accept CRLF --
# which is exactly why it went unnoticed for the whole life of the project.
# The Dockerfile stands in for the archive as a whole here: one grep, and it
# is the file whose mangling was actually observed.
# `grep "$(printf '\r')"` is not usable here -- command substitution is
# entitled to strip the CR -- so compare the file against a CR-stripped copy
# of itself instead, which needs no shell quoting of a control character.
if ! tr -d '\r' < "$build_dir/deploy/dashboard/Dockerfile" | cmp -s - "$build_dir/deploy/dashboard/Dockerfile"; then
  log "BUILD FAIL: the archive's text files carry CRLF line endings"
  log "  Your git rewrote them on the way into the tarball (core.autocrlf)."
  log "  Re-create it with: git -c core.autocrlf=false archive --format=tar.gz \\"
  log "      -o home-energy-<rev>-source.tar.gz <rev> apps/dashboard deploy/dashboard"
  exit 1
fi
# `.` glob-safe copy of the tree's contents, including dotfiles.
(cd "$build_dir/apps/dashboard" && tar -cf - .) | (cd "$context" && tar -xf -)
cp "$build_dir/deploy/dashboard/Dockerfile" "$context/Dockerfile"
log "BUILD: context prepared at $context"

# BuildKit treats HTTP_PROXY/HTTPS_PROXY/NO_PROXY as predefined build args,
# so they need no ARG line in the Dockerfile. Passed through only when the
# operator sets BUILD_PROXY: an unset proxy must not become an empty
# --build-arg, which would still change the build's cache key.
proxy_args=""
if [ -n "${BUILD_PROXY:-}" ]; then
  proxy_args="--build-arg HTTP_PROXY=$BUILD_PROXY --build-arg HTTPS_PROXY=$BUILD_PROXY --network=host"
  log "BUILD: routing package downloads through the configured proxy"
fi

# Labels are what ui-811d581 shipped without. They are metadata only, but
# they are the only way to ask a running container which commit it is, so
# BUILD_LABELS=0 exists for exactly one purpose: reproducing a pre-label
# build to compare its layers against this script's output.
label_args=""
if [ "${BUILD_LABELS:-1}" = "1" ]; then
  label_args="--label org.opencontainers.image.revision=$revision --label release=ui-$revision"
fi

tag="$IMAGE_REPO:ui-$revision"
log "BUILD: docker build -> $tag"
# shellcheck disable=SC2086 # proxy_args/label_args are deliberately word-split
$DOCKER build $proxy_args $label_args -t "$tag" -f "$context/Dockerfile" "$context" >&2

image_id=$($DOCKER image inspect "$tag" --format '{{.Id}}')
if [ -z "$image_id" ]; then
  log "BUILD FAIL: built $tag but could not read back its image ID"
  exit 1
fi

# The filesystem fingerprint, independent of labels and other config
# metadata. This is the number to compare across two builds of the same
# revision: identical layers mean identical delivered bytes even when the
# image IDs differ because one build carried labels and the other did not.
layers=$($DOCKER image inspect "$tag" --format '{{join .RootFS.Layers ","}}' | sha256sum | cut -d' ' -f1)
log "BUILD: ok. tag=$tag rootfs-digest=$layers context=$context"

printf '%s\n' "$image_id"
