#!/bin/sh
# Whitelisted hostrunner tool: run the host's Godot CLI on a project.
#
# The container has no Godot; the editor and export templates live on the host,
# so agents reach them through this wrapper instead of a shell. The daemon runs
# it with cwd = the Godot project directory (checked against allowedRoots) and
# no shell, so every argument below is a separate argv element.
#
# Subcommands:
#   version
#   check <res://path/to/script.gd>
#   import
#   run [frames]
#   export <preset> <output-relative-to-project>
set -eu

die() {
  printf 'godot-cli: %s\n' "$*" >&2
  exit 2
}

PROJECT=$(pwd -P)

GODOT=""
resolve_godot() {
  if [ -n "${GODOT_BIN:-}" ]; then
    [ -x "$GODOT_BIN" ] || die "GODOT_BIN is set but not executable: $GODOT_BIN"
    GODOT=$GODOT_BIN
    return 0
  fi
  for name in godot godot4 godot4.5 godot4.4 godot4.3; do
    if p=$(command -v "$name" 2>/dev/null); then
      GODOT=$p
      return 0
    fi
  done
  for p in \
    "${HOME:-/nonexistent}/.local/bin/godot" \
    /snap/bin/godot \
    /usr/local/bin/godot \
    /usr/bin/godot \
    /opt/godot*/godot
  do
    if [ -x "$p" ]; then
      GODOT=$p
      return 0
    fi
  done
  # Manual zip installs (Godot_v4.6-stable_linux.x86_64) under ~/Programs or
  # ~/Applications, plus Godots (Flatpak) version downloads. Pick the highest
  # version when several are present.
  latest=$(
    for p in \
      "${HOME:-/nonexistent}"/.var/app/io.github.MakovWait.Godots/data/godot/app_userdata/Godots/versions/*/Godot_v*.x86_64 \
      "${HOME:-/nonexistent}"/Programs/Godot/Godot_v*.x86_64 \
      "${HOME:-/nonexistent}"/Programs/Godot_v*.x86_64 \
      "${HOME:-/nonexistent}"/Applications/Godot_v*.x86_64
    do
      if [ -x "$p" ]; then printf '%s\n' "$p"; fi
    done | sort -V | tail -n 1
  )
  if [ -n "$latest" ]; then
    GODOT=$latest
    return 0
  fi
  die "Godot not found: put godot on PATH or set GODOT_BIN in the host-runner env"
}

require_project() {
  [ -f "$PROJECT/project.godot" ] ||
    die "cwd is not a Godot project (project.godot not found in $PROJECT)"
}

cmd=${1:-}
[ -n "$cmd" ] || die "usage: version | check <script> | import | run [frames] | export <preset> <output>"
shift || true

case "$cmd" in
  version)
    [ $# -eq 0 ] || die "version takes no arguments"
    resolve_godot
    exec "$GODOT" --version
    ;;
  check)
    [ $# -eq 1 ] || die "usage: check <res://path/to/script.gd>"
    script=$1
    case "$script" in
      res://*.gd) ;;
      *) die "script must be a res:// path ending in .gd: $script" ;;
    esac
    case "$script" in
      *..*) die "script path must not contain '..': $script" ;;
      *[!A-Za-z0-9_./:-]*) die "script path contains unsupported characters: $script" ;;
    esac
    require_project
    rel=${script#res://}
    [ -f "$PROJECT/$rel" ] || die "script not found in project: $script"
    resolve_godot
    exec "$GODOT" --headless --path "$PROJECT" --check-only --script "$script"
    ;;
  import)
    [ $# -eq 0 ] || die "import takes no arguments"
    require_project
    resolve_godot
    exec "$GODOT" --headless --path "$PROJECT" --import
    ;;
  run)
    [ $# -le 1 ] || die "usage: run [frames]"
    frames=${1:-120}
    case "$frames" in
      '' | *[!0-9]*) die "frames must be an integer: $frames" ;;
    esac
    [ "$frames" -ge 1 ] && [ "$frames" -le 100000 ] ||
      die "frames must be between 1 and 100000"
    require_project
    resolve_godot
    exec "$GODOT" --headless --path "$PROJECT" --quit-after "$frames"
    ;;
  export)
    [ $# -eq 2 ] || die "usage: export <preset> <output-relative-to-project>"
    preset=$1
    output=$2
    case "$preset" in
      '' | *[!A-Za-z0-9_\ /.@-]*) die "preset name contains unsupported characters: $preset" ;;
    esac
    case "$output" in
      /* | *..*) die "output must be a relative path inside the project: $output" ;;
      *[!A-Za-z0-9_./-]*) die "output path contains unsupported characters: $output" ;;
    esac
    require_project
    [ -f "$PROJECT/export_presets.cfg" ] ||
      die "export_presets.cfg not found; configure export presets in the editor first"
    grep -Fq "name=\"$preset\"" "$PROJECT/export_presets.cfg" ||
      die "export preset not found: $preset"
    parent=$(dirname "$output")
    [ -d "$PROJECT/$parent" ] || die "output directory does not exist: $parent"
    resolve_godot
    exec "$GODOT" --headless --path "$PROJECT" --export-release "$preset" "$PROJECT/$output"
    ;;
  *)
    die "unknown command: $cmd"
    ;;
esac
