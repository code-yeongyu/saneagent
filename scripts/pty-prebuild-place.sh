#!/usr/bin/env bash
# Places a rebuilt darwin-arm64 PTY prebuild into a pull request's checkout and commits it, for the commit job of
# .github/workflows/pty-prebuild-refresh.yml. That job runs this file from the workflow's own commit, never from the
# pull request's tree, and the pull request controls both the checkout it writes into and the artifact it writes
# (the build job runs the pull request's code). So this script:
#
# - accepts the artifact only if it is a Mach-O 64-bit arm64 dylib of plausible size whose sha256 matches the build;
# - refuses a destination that is not a plain file at the expected path: an absolute path, a `..` or `.git`
#   component, a symlink anywhere in the path (a tracked symlink to .git/config is the attack), a tree entry that is
#   not a regular file, or a parent whose realpath leaves the work tree;
# - writes through a fresh temp file and rename(2), which replaces a path instead of following it;
# - runs git with no system or global config, fsmonitor off and hooks pointed at /dev/null, compares and commits
#   through the object database and index only (no worktree diff), and refuses if .git/config changed.
#
# Usage:
#   pty-prebuild-place.sh config-digest <repo>
#   pty-prebuild-place.sh place <repo> <path> <artifact> <sha256>      prints changed=true|false
#   pty-prebuild-place.sh commit <repo> <path> <message-file> <config-digest>   prints the new commit's sha
# `commit` reads GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL from the environment for both author and committer.
# Sourced instead of run, it only defines the functions, so a test can call one check with an earlier one stubbed.

set -euo pipefail

readonly MIN_BYTES=$((64 * 1024))
readonly MAX_BYTES=$((64 * 1024 * 1024))

die() {
	echo "pty-prebuild-place: $*" >&2
	exit 1
}

empty_config="$(mktemp)"
trap 'rm -f "${empty_config}"' EXIT

# Every git call goes through here: no /etc/gitconfig, an empty global config, fsmonitor and hooks disabled on the
# command line (which outranks .git/config), no prompts.
git_safe() {
	local repo="$1"
	shift
	GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="${empty_config}" GIT_TERMINAL_PROMPT=0 \
		git -C "${repo}" \
		-c core.fsmonitor=false \
		-c core.hooksPath=/dev/null \
		-c core.untrackedCache=false \
		"$@"
}

sha256_of() {
	sha256sum -- "$1" | cut -d ' ' -f 1
}

# .git and .git/config must be the real directory and file the checkout wrote, not links into the tree.
config_digest() {
	local repo="$1"
	[[ -d "${repo}/.git" && ! -L "${repo}/.git" ]] || die "${repo}/.git is not a directory"
	[[ -f "${repo}/.git/config" && ! -L "${repo}/.git/config" ]] || die "${repo}/.git/config is not a regular file"
	sha256_of "${repo}/.git/config"
}

check_artifact() {
	local artifact="$1" expected="$2" size header
	[[ "${expected}" =~ ^[0-9a-f]{64}$ ]] || die "expected sha256 '${expected}' is not 64 lowercase hex digits"
	[[ -f "${artifact}" && ! -L "${artifact}" ]] || die "artifact ${artifact} is not a regular file"
	size="$(stat -c %s -- "${artifact}")"
	((size >= MIN_BYTES && size <= MAX_BYTES)) || die "artifact is ${size} bytes, outside ${MIN_BYTES}..${MAX_BYTES}"
	# mach_header_64: magic MH_MAGIC_64 (feedfacf), cputype CPU_TYPE_ARM64 (0100000c), filetype MH_DYLIB (6), all
	# little-endian; cpusubtype (bytes 8-11) is skipped.
	header="$(od -An -tx1 -N16 -- "${artifact}" | tr -d ' \n')"
	[[ "${header:0:16}" == "cffaedfe0c000001" && "${header:24:8}" == "06000000" ]] ||
		die "artifact is not a Mach-O 64-bit arm64 dylib (header ${header})"
	[[ "$(sha256_of "${artifact}")" == "${expected}" ]] || die "artifact sha256 differs from the build's ${expected}"
}

check_destination() {
	local repo="$1" rel="$2" root walk component mode
	[[ -n "${rel}" && "${rel}" != /* && "${rel}" != */ ]] || die "destination '${rel}' is not a relative file path"
	root="$(realpath -e -- "${repo}")"

	# The tree entry must be absent or a regular file; mode 120000 is a symlink, 160000 a submodule.
	mode="$(git_safe "${root}" ls-tree HEAD -- "${rel}" | cut -d ' ' -f 1)"
	[[ -z "${mode}" || "${mode}" == 100644 || "${mode}" == 100755 ]] ||
		die "HEAD tracks ${rel} with mode ${mode}, not a regular file"

	walk="${root}"
	IFS=/ read -r -a components <<<"${rel}"
	for component in "${components[@]}"; do
		case "${component}" in
			'' | . | ..) die "destination '${rel}' has an empty, '.' or '..' component" ;;
		esac
		[[ "${component,,}" != .git ]] || die "destination '${rel}' is under .git"
		walk="${walk}/${component}"
		[[ ! -L "${walk}" ]] || die "${walk#"${root}"/} is a symlink"
	done
	[[ ! -e "${walk}" || -f "${walk}" ]] || die "${rel} exists and is not a regular file"
	local parent
	parent="$(dirname -- "${walk}")"
	[[ -d "${parent}" ]] || die "parent directory of ${rel} does not exist"
	[[ "$(realpath -e -- "${parent}")" == "${parent}" ]] || die "parent directory of ${rel} resolves elsewhere"
	printf '%s\n' "${walk}"
}

place() {
	local repo="$1" rel="$2" artifact="$3" expected="$4" before dest tmp blob old
	before="$(config_digest "${repo}")"
	check_artifact "${artifact}" "${expected}"
	dest="$(check_destination "${repo}" "${rel}")"

	# A fresh file created by mktemp (O_EXCL) in the checked parent, then rename(2) over the destination: a symlink
	# at the destination is replaced, never followed. The tracked prebuild is mode 100755.
	tmp="$(mktemp -- "${dest}.XXXXXX")"
	cat -- "${artifact}" >"${tmp}"
	chmod 0755 -- "${tmp}"
	mv -fT -- "${tmp}" "${dest}"
	[[ -f "${dest}" && ! -L "${dest}" && "$(realpath -e -- "${dest}")" == "${dest}" ]] || die "${rel} did not land as a regular file"
	[[ "$(sha256_of "${dest}")" == "${expected}" ]] || die "${rel} does not hold the artifact's bytes"
	[[ "$(config_digest "${repo}")" == "${before}" ]] || die ".git/config changed while placing ${rel}"

	blob="$(git_safe "${repo}" hash-object --no-filters -- "${dest}")"
	old="$(git_safe "${repo}" rev-parse --verify --quiet "HEAD:${rel}" || true)"
	if [[ "${blob}" == "${old}" ]]; then
		echo "changed=false"
	else
		echo "changed=true"
	fi
}

commit() {
	local repo="$1" rel="$2" message="$3" digest="$4" dest blob tree parent sha
	[[ "$(config_digest "${repo}")" == "${digest}" ]] || die ".git/config changed since checkout"
	dest="$(check_destination "${repo}" "${rel}")"
	[[ -n "${GIT_AUTHOR_NAME:-}" && -n "${GIT_AUTHOR_EMAIL:-}" ]] || die "GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL are required"
	blob="$(git_safe "${repo}" hash-object -w --no-filters -- "${dest}")"
	git_safe "${repo}" update-index --add --cacheinfo "100755,${blob},${rel}"
	tree="$(git_safe "${repo}" write-tree)"
	parent="$(git_safe "${repo}" rev-parse --verify HEAD)"
	sha="$(GIT_COMMITTER_NAME="${GIT_AUTHOR_NAME}" GIT_COMMITTER_EMAIL="${GIT_AUTHOR_EMAIL}" \
		git_safe "${repo}" commit-tree "${tree}" -p "${parent}" -F "${message}")"
	git_safe "${repo}" update-ref HEAD "${sha}" "${parent}"
	[[ "$(config_digest "${repo}")" == "${digest}" ]] || die ".git/config changed while committing"
	printf '%s\n' "${sha}"
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0

case "${1:-}" in
	config-digest)
		(($# == 2)) || die "usage: $0 config-digest <repo>"
		config_digest "$2"
		;;
	place)
		(($# == 5)) || die "usage: $0 place <repo> <path> <artifact> <sha256>"
		place "$2" "$3" "$4" "$5"
		;;
	commit)
		(($# == 5)) || die "usage: $0 commit <repo> <path> <message-file> <config-digest>"
		commit "$2" "$3" "$4" "$5"
		;;
	*) die "usage: $0 config-digest|place|commit ..." ;;
esac
