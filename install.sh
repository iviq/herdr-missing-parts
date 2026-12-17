#!/bin/sh
# Installs herdr-missing-parts: its CLI (ask, decide) for your agents, and its mods into herdr-app windows.
#
#   install.sh [CORE...] [--home DIR]... [--activate] [--wire LAYOUT] [--prune-legacy]
#              [--person NAME] [--root-session S] [--lead-prefix P] [--instructions FILE] [--dry-run]
#   install.sh --uninstall [--instructions FILE]
#
# CORE names a window by its core: default is ~/.config/herdr-app, X is ~/.config/herdr-app-X.
# With no CORE and no --home it installs into ~/.config/herdr-app.
# --instructions FILE adds agent-instructions.md to FILE (e.g. ~/.claude/CLAUDE.md) between
# herdr-missing-parts markers; a second run replaces that block, --uninstall removes it.
#
# Files: the product goes to ${XDG_DATA_HOME:-~/.local/share}/herdr-missing-parts, links ask and decide
# to ~/.local/bin, settings to ${XDG_CONFIG_HOME:-~/.config}/herdr-missing-parts/config.json; asks and
# decisions themselves are kept per core in ~/.local/share/herdr-asks/<core>/.
set -eu

src=$(cd "$(dirname "$0")" && pwd)
dest=${HERDR_MISSING_PARTS_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/herdr-missing-parts}
bindir=${HERDR_MISSING_PARTS_BIN:-$HOME/.local/bin}
say() { printf 'herdr-missing-parts: %s\n' "$*"; }
die() { say "$*" >&2; exit 1; }

command -v python3 >/dev/null 2>&1 || die "needs python3 (3.9 or newer)"

uninstall=0 dry=0 instructions= windows=0
for a in "$@"; do
  case $a in
    --uninstall) uninstall=1 ;;
    --dry-run) dry=1 ;;
    --home) windows=1 ;;
    --*) ;;
    *) windows=1 ;;
  esac
done
# --instructions FILE is ours; everything else goes to the window installer.
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift; n=$((n - 1))
  if [ "$a" = --instructions ]; then
    [ "$n" -gt 0 ] || die "--instructions needs a file"
    instructions=$1; shift; n=$((n - 1)); continue
  fi
  [ "$a" = --uninstall ] && continue
  set -- "$@" "$a"
done

# Adds, replaces or (with "remove") deletes the marked block in the instructions file; keeps a backup.
block() {
  python3 - "$1" "$2" "$src/agent-instructions.md" <<'PY'
import json, os, re, sys
path, mode, text_file = os.path.expanduser(sys.argv[1]), sys.argv[2], sys.argv[3]
begin, end = "<!-- herdr-missing-parts:begin -->", "<!-- herdr-missing-parts:end -->"
old = open(path, encoding="utf-8").read() if os.path.exists(path) else ""
base = re.sub(r"\n*" + re.escape(begin) + r".*?" + re.escape(end) + r"\n?", "\n", old, flags=re.S).rstrip("\n")
if mode == "remove":
    new = base + "\n" if base else ""
else:
    cfg_dir = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    try:
        person = json.load(open(os.path.join(cfg_dir, "herdr-missing-parts", "config.json"))).get("person") or "the user"
    except (OSError, ValueError):
        person = "the user"
    body = open(text_file, encoding="utf-8").read().replace("{{person}}", person).strip("\n")
    new = (base + "\n\n" if base else "") + f"{begin}\n{body}\n{end}\n"
if new == old:
    print(f"herdr-missing-parts: {path}: up to date")
    sys.exit(0)
if old:
    open(path + ".bak-herdr-missing-parts", "w", encoding="utf-8").write(old)
os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
open(path, "w", encoding="utf-8").write(new)
print(f"herdr-missing-parts: {path}: {'block removed' if mode == 'remove' else 'block written'}"
      + (f" (previous copy: {path}.bak-herdr-missing-parts)" if old else ""))
PY
}

if [ "$uninstall" = 1 ]; then
  for cli in ask decide; do
    if [ -L "$bindir/$cli" ] && [ "$(readlink "$bindir/$cli")" = "$dest/bin/$cli" ]; then
      rm "$bindir/$cli"; say "removed $bindir/$cli"
    fi
  done
  [ -n "$instructions" ] && block "$instructions" remove
  [ -d "$dest" ] && rm -rf "$dest" && say "removed $dest"
  say "kept: your asks and decisions (~/.local/share/herdr-asks), config.json, and the mods in each window"
  say "to take a window back: delete its mods/{fleet,asks,annotate,restore}, layouts/fleet.json,"
  say "herdr-missing-parts.json and the asks./annotate. keys in keys.json (backups: <window>/.product-backups)"
  exit 0
fi

if [ "$dry" = 0 ] && [ "$src" != "$dest" ]; then
  mkdir -p "$dest"
  rm -rf "${dest:?}/snapshot-status"  # the entry restore replaced
  for p in bin fleet asks annotate restore; do
    rm -rf "${dest:?}/$p"
    cp -R "$src/$p" "$dest/$p"
  done
  cp "$src/install.sh" "$src/agent-instructions.md" "$src/README.md" "$src/LICENSE" "$dest/"
  say "copied to $dest"
fi
if [ "$dry" = 0 ]; then
  mkdir -p "$bindir"
  for cli in ask decide; do
    if [ -e "$bindir/$cli" ] && ! { [ -L "$bindir/$cli" ] && [ "$(readlink "$bindir/$cli")" = "$dest/bin/$cli" ]; }; then
      say "$bindir/$cli exists and is not ours: left alone (the panels still work; agents need the full path $dest/bin/$cli)"
    else
      ln -sfn "$dest/bin/$cli" "$bindir/$cli"
    fi
  done
  case ":$PATH:" in *":$bindir:"*) ;; *) say "add $bindir to your PATH so agents can run ask and decide by name" ;; esac
fi

[ "$windows" = 1 ] || set -- default "$@"
# A dry run copies nothing, so it reads the product from here.
if [ "$dry" = 1 ]; then python3 "$src/bin/herdr-product-install" "$@"; else python3 "$dest/bin/herdr-product-install" "$@"; fi

if [ -n "$instructions" ]; then
  [ "$dry" = 1 ] && say "would add agent-instructions.md to $instructions" || block "$instructions" write
else
  say "agents learn about ask and decide from agent-instructions.md: rerun with --instructions ~/.claude/CLAUDE.md"
  say "(or your agents' AGENTS.md), or paste it there yourself"
fi
