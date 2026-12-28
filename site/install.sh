#!/bin/sh
# Installs the latest OverTree release on macOS or Linux:
#   curl -fsSL https://edembey.github.io/overtree/install.sh | sh
set -eu

repo=EdemBey/overtree
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

say() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# every download URL of the latest release, one per line
urls=$(curl -fsSL "https://api.github.com/repos/$repo/releases/latest" |
  grep -o '"browser_download_url": *"[^"]*"' | sed 's/.*"\(https[^"]*\)"$/\1/')
[ -n "$urls" ] || die "could not read the latest release of $repo (GitHub allows 60 such requests an hour per address: try again later, or download it from https://github.com/$repo/releases/latest)"
pick() { printf '%s\n' "$urls" | grep -E "$1" | head -n 1; }
need() { [ -n "$1" ] || die "no $2 in the latest release"; }

case "$(uname -s)" in
Darwin)
  case "$(uname -m)" in
  arm64) url=$(pick 'aarch64\.app\.tar\.gz$') ;;
  *) url=$(pick 'x64\.app\.tar\.gz$') ;;
  esac
  [ -n "$url" ] || die "no macOS build in the latest release"
  dest=${OVERTREE_APP_DIR:-/Applications}
  [ -w "$dest" ] || dest="$HOME/Applications"
  mkdir -p "$dest"
  say "Downloading $(basename "$url")"
  curl -fL --progress-bar "$url" -o "$tmp/app.tar.gz"
  tar -xzf "$tmp/app.tar.gz" -C "$tmp"
  app=$(find "$tmp" -maxdepth 1 -iname overtree.app) # up to v0.1.5 it was overtree.app
  [ -n "$app" ] || die "the download holds no app"
  app_to="$dest/$(basename "$app")"
  # beside the old one first: a full disk must not leave you with neither
  new="$dest/.overtree.app.new"
  rm -rf "$new"
  mv "$app" "$new"
  rm -rf "$dest/overtree.app" "$app_to"
  mv "$new" "$app_to"
  # the build is not notarized: without this Gatekeeper refuses the first open
  xattr -dr com.apple.quarantine "$app_to" 2>/dev/null || true
  say "Installed $app_to"
  ;;
Linux)
  [ "$(uname -m)" = x86_64 ] || die "only x86-64 Linux builds exist so far"
  sudo=""
  [ "$(id -u)" = 0 ] || sudo=sudo
  if command -v apt-get >/dev/null 2>&1 && [ -z "${OVERTREE_APPIMAGE:-}" ]; then
    url=$(pick '\.deb$'); need "$url" .deb
    say "Downloading $(basename "$url")"
    curl -fL --progress-bar "$url" -o "$tmp/overtree.deb"
    $sudo apt-get install -y "$tmp/overtree.deb"
  elif command -v dnf >/dev/null 2>&1 && [ -z "${OVERTREE_APPIMAGE:-}" ]; then
    url=$(pick '\.rpm$'); need "$url" .rpm
    say "Downloading $(basename "$url")"
    curl -fL --progress-bar "$url" -o "$tmp/overtree.rpm"
    $sudo dnf install -y "$tmp/overtree.rpm"
  else
    url=$(pick '\.AppImage$'); need "$url" AppImage
    bin="$HOME/.local/bin"
    mkdir -p "$bin"
    say "Downloading $(basename "$url")"
    # into a temporary file first: a dropped download leaves nothing behind, and mv replaces a running copy
    curl -fL --progress-bar "$url" -o "$tmp/overtree.AppImage"
    chmod +x "$tmp/overtree.AppImage"
    mv -f "$tmp/overtree.AppImage" "$bin/overtree"
    # an AppImage mounts itself through FUSE 2, which Arch and some others leave out; without it, it unpacks itself each start
    run="\"$bin/overtree\""
    if ! ldconfig -p 2>/dev/null | grep -q 'libfuse\.so\.2'; then
      run="env APPIMAGE_EXTRACT_AND_RUN=1 \"$bin/overtree\""
      say "No FUSE 2 found: the menu entry starts it without it (slower start). For a faster start: sudo pacman -S fuse2 (Arch)"
    fi
    # a menu entry and icon, so it shows up in the app launcher like an installed app
    apps="$HOME/.local/share/applications"
    icons="$HOME/.local/share/icons/hicolor/scalable/apps"
    mkdir -p "$apps" "$icons"
    curl -fsL "https://edembey.github.io/overtree/icon.svg" -o "$icons/overtree.svg" || true
    printf '[Desktop Entry]\nType=Application\nName=OverTree\nComment=Overleaf and git LaTeX projects, locally\nExec=%s\nIcon=overtree\nCategories=Office;Development;\nTerminal=false\n' "$run" > "$apps/overtree.desktop"
    say "Installed $bin/overtree; it is in your app launcher as OverTree"
    case ":$PATH:" in *":$bin:"*) ;; *) say "Add $bin to your PATH to start it as 'overtree'" ;; esac
  fi
  ;;
*) die "unsupported system $(uname -s); on Windows run: irm https://edembey.github.io/overtree/install.ps1 | iex" ;;
esac

command -v latexmk >/dev/null 2>&1 || say "OverTree needs a TeX distribution with latexmk; see https://github.com/$repo#requirements"
say "Done."
