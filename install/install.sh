#!/bin/sh
set -eu

REPO="henryyu333/CLUE"
INSTALL_DIR="$HOME/.local/share/clue"
BIN_DIR="$HOME/.local/bin"

fail() {
	printf 'Error: %s\n' "$*" >&2
	exit 1
}

command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || fail "curl or wget is required"
command -v git >/dev/null 2>&1 || fail "Git is required: https://git-scm.com"
command -v tar >/dev/null 2>&1 || fail "tar is required"

case "$(uname -s)" in
	Darwin) os=darwin; archive=tar.xz; decompress=-J ;;
	Linux) os=linux; archive=tar.gz; decompress=-z ;;
	*) fail "unsupported operating system: $(uname -s)" ;;
esac
case "$(uname -m)" in
	arm64|aarch64) arch=arm64 ;;
	x86_64|amd64) arch=x64 ;;
	*) fail "unsupported architecture: $(uname -m)" ;;
esac

fetch() {
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL --connect-timeout 10 --max-time 120 "$1" -o "$2"
	else
		wget -q --timeout=30 --tries=2 "$1" -O "$2"
	fi
}

if [ -n "${CLUE_VERSION:-}" ]; then
	version="$CLUE_VERSION"
elif command -v curl >/dev/null 2>&1; then
	version=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
else
	version=$(wget -qO- "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
fi
[ -n "$version" ] || fail "could not resolve the latest clue release"
printf '%s\n' "$version" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || fail "invalid release version: $version"

version_number=${version#v}
asset="clue_${version_number}_${os}_${arch}.$archive"
base="${CLUE_RELEASE_BASE_URL:-https://github.com/$REPO/releases/download/$version}"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/clue-install.XXXXXX") || fail "could not create a temporary directory"
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

fetch "$base/$asset" "$tmp/$asset" || fail "download failed: $asset"
fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "checksum manifest download failed"
expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1; exit }' "$tmp/SHA256SUMS")
[ -n "$expected" ] || fail "no checksum found for $asset"
if command -v sha256sum >/dev/null 2>&1; then
	actual=$(sha256sum "$tmp/$asset" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
	actual=$(shasum -a 256 "$tmp/$asset" | awk '{print $1}')
else
	fail "sha256sum or shasum is required to verify the download"
fi
[ "$actual" = "$expected" ] || fail "checksum verification failed"

staging="$tmp/package"
mkdir -p "$staging"
entries=$(tar "$decompress" -tf "$tmp/$asset") || fail "archive listing failed"
printf '%s\n' "$entries" | while IFS= read -r entry; do
	case "$entry" in
		./|./clue|clue) ;;
		*) fail "unexpected archive entry: $entry" ;;
	esac
done
[ "$(printf '%s\n' "$entries" | grep -Ec '^(\./)?clue$')" -eq 1 ] || fail "archive must contain exactly one clue executable"
tar "$decompress" -xf "$tmp/$asset" -C "$staging" || fail "archive extraction failed"
[ -f "$staging/clue" ] || fail "archive does not contain the expected clue executable"
[ ! -L "$staging/clue" ] || fail "archive executable must not be a symlink"

mkdir -p "$INSTALL_DIR" "$BIN_DIR"
staged_version=$("$staging/clue" version) || fail "downloaded executable did not run"
[ "$staged_version" = "clue $version_number" ] || fail "version mismatch: expected clue $version_number, got $staged_version"
target="$INSTALL_DIR/$version"
if [ -e "$target" ]; then
	[ -x "$target/clue" ] || fail "incomplete version directory: $target"
	cmp -s "$staging/clue" "$target/clue" || fail "cached executable differs from the verified download: $target/clue"
else
	mv "$staging" "$target"
	chmod +x "$target/clue"
fi

link="$BIN_DIR/clue"
old_target=""
if [ -L "$link" ]; then
	old_target=$(readlink "$link")
	case "$old_target" in
		"$INSTALL_DIR"/*/clue) ;;
		*) fail "$link points outside the clue install directory; move it aside before installing" ;;
	esac
elif [ -e "$link" ]; then
	fail "$link already exists and is not managed by clue; move it aside before installing"
fi
tmp_link="$link.tmp.$$"
ln -s "$target/clue" "$tmp_link"
mv -f "$tmp_link" "$link"

case "${SHELL:-}" in
	*/zsh) rc="$HOME/.zshrc" ;;
	*/bash) rc="$HOME/.bashrc" ;;
	*/fish) rc="$HOME/.config/fish/config.fish" ;;
	*) rc="$HOME/.profile" ;;
esac
mkdir -p "$(dirname "$rc")"
if [ "$rc" = "$HOME/.config/fish/config.fish" ]; then
	line='fish_add_path "$HOME/.local/bin"'
else
	line='export PATH="$HOME/.local/bin:$PATH"'
fi
if [ -f "$rc" ] && grep -Fqx "$line" "$rc"; then :; else
	printf '\n%s\n' "$line" >> "$rc"
fi
export PATH="$BIN_DIR:$PATH"

printf 'Installed clue %s\n' "$version"
if [ "${CLUE_AUTO_SETUP:-0}" = "1" ]; then
	if "$target/clue" setup --bin "$link" --yes; then
		exit 0
	else
		fail "clue setup is incomplete; clue remains installed and active. Fix the reported issue, then run: $link setup"
	fi
else
	if ! "$target/clue" setup --discover; then
		fail "clue setup is incomplete; clue remains installed and active. Fix the reported issue, then run: $link setup"
	fi
	printf '%s\n' '`clue` 已安装完成！在终端运行 `clue setup` 交互式选择接入方式，或运行 `clue setup --yes` 按推荐一键开箱配置。'
	exit 0
fi
