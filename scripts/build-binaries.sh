#!/usr/bin/env bash
#
# Build pi binaries for all platforms locally.
# Mirrors .github/workflows/build-binaries.yml
#
# Usage:
#   ./scripts/build-binaries.sh [--skip-install] [--skip-build] [--offline-model-data] [--platform <platform>] [--out <dir>] [--native-prebuilds <dir>]
#
# Options:
#   --skip-install       Skip npm ci
#   --skip-build         Skip the package build
#   --offline-model-data Build with bundled model data instead of refreshing it
#   --platform <name>    Build only for specified platform (darwin-arm64, darwin-x64, linux-x64, linux-arm64, windows-x64, windows-arm64)
#   --out <dir>          Output directory (default: packages/coding-agent/binaries)
#   --native-prebuilds <dir>
#                        Merged native-prebuild-* artifact download of this commit (build-binaries.yml passes it).
#                        Each archive ships its PTY addon from there and the build fails when a required one is
#                        missing. Without it the archives ship no PTY addon (pipe fallback); the checked-in
#                        packages/pty prebuild is never shipped (senpi#7902).
#
# Output:
#   packages/coding-agent/binaries/
#     pi-darwin-arm64.tar.gz
#     pi-darwin-x64.tar.gz
#     pi-linux-x64.tar.gz
#     pi-linux-arm64.tar.gz
#     pi-windows-x64.zip
#     pi-windows-arm64.zip

set -euo pipefail

cd "$(dirname "$0")/.."
REPO_ROOT=$PWD

SKIP_INSTALL=false
SKIP_BUILD=false
OFFLINE_MODEL_DATA=false
PLATFORM=""
OUTPUT_DIR=""
NATIVE_PREBUILDS=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --skip-install)
            SKIP_INSTALL=true
            shift
            ;;
        --skip-build)
            SKIP_BUILD=true
            shift
            ;;
        --offline-model-data)
            OFFLINE_MODEL_DATA=true
            shift
            ;;
        --platform)
            PLATFORM="$2"
            shift 2
            ;;
        --out)
            OUTPUT_DIR="$2"
            shift 2
            ;;
        --native-prebuilds)
            NATIVE_PREBUILDS="$2"
            shift 2
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

# Validate platform if specified
if [[ -n "$PLATFORM" ]]; then
    case "$PLATFORM" in
        darwin-arm64|darwin-x64|linux-x64|linux-arm64|windows-x64|windows-arm64)
            ;;
        *)
            echo "Invalid platform: $PLATFORM"
            echo "Valid platforms: darwin-arm64, darwin-x64, linux-x64, linux-arm64, windows-x64, windows-arm64"
            exit 1
            ;;
    esac
fi

if [[ -z "$OUTPUT_DIR" ]]; then
    OUTPUT_DIR="packages/coding-agent/binaries"
fi
if [[ "$OUTPUT_DIR" != /* ]]; then
    OUTPUT_DIR="$(pwd)/$OUTPUT_DIR"
fi
if [[ -n "$NATIVE_PREBUILDS" && "$NATIVE_PREBUILDS" != /* ]]; then
    NATIVE_PREBUILDS="$(pwd)/$NATIVE_PREBUILDS"
fi

if [[ "$SKIP_INSTALL" == "false" ]]; then
    echo "==> Installing dependencies..."
    npm ci --ignore-scripts
else
    echo "==> Skipping npm ci (--skip-install)"
fi

if [[ "$SKIP_BUILD" == "false" ]]; then
    if [[ "$OFFLINE_MODEL_DATA" == "true" ]]; then
        echo "==> Building all packages with bundled model data..."
        npm run build:offline
    else
        echo "==> Building all packages..."
        npm run build
    fi
else
    echo "==> Skipping package build (--skip-build)"
fi

node scripts/prepare-bun-compile-assets.mjs

# Build identity (engineBuildIdentity(): packages/coding-agent/src/core/engine-build-identity.ts).
# The committer epoch and short sha of the built commit are compiled in, so two binaries
# of the same CalVer version can still be ordered and a host can say WHICH build it runs.
# Git metadata is not guaranteed (source archive, exported tree, no git installed): the
# epoch then stays 0, the binary reports scheme `nodef` instead of an invented age, and
# the build still succeeds - a build must never fail over its own provenance.
BUILD_EPOCH=$(git -C "$REPO_ROOT" log -1 --format=%ct 2>/dev/null || true)
BUILD_SHA7=$(git -C "$REPO_ROOT" log -1 --format=%h --abbrev=7 2>/dev/null || true)
if [[ ! "$BUILD_EPOCH" =~ ^[0-9]+$ || ! "$BUILD_SHA7" =~ ^[0-9a-f]+$ ]]; then
    echo "==> No git metadata; binaries report build scheme nodef"
    BUILD_EPOCH=0
    BUILD_SHA7=""
else
    echo "==> Build identity: epoch $BUILD_EPOCH, commit $BUILD_SHA7"
fi

echo "==> Building binaries..."
cd packages/coding-agent

# Clean previous builds
rm -rf "$OUTPUT_DIR"
mkdir -p "$OUTPUT_DIR"/{darwin-arm64,darwin-x64,linux-x64,linux-arm64,windows-x64,windows-arm64}

# Determine which platforms to build
if [[ -n "$PLATFORM" ]]; then
    PLATFORMS=("$PLATFORM")
else
    PLATFORMS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64 windows-arm64)
fi

for platform in "${PLATFORMS[@]}"; do
    echo "Building for $platform..."
    bun_target="bun-$platform"
    if [[ "$platform" == *-x64 ]]; then
        bun_target="${bun_target}-baseline"
    fi

    # Bun compiled executables only embed worker scripts when they are passed as
    # explicit build entrypoints. Bun places them at their path relative to the
    # common directory of all entrypoints, so the main entry must stay in dist/
    # for the worker specifiers in the runtime to resolve.
    #
    # Disable cwd bunfig.toml autoload so project preload scripts cannot crash the
    # standalone binary before pi starts (see #7684).
    if [[ "$platform" == windows-* ]]; then
        bun build --compile --splitting --compile-autoload-package-json --no-compile-autoload-dotenv --no-compile-autoload-bunfig --minify --keep-names --external canvas --define "SENPI_BUILD_EPOCH=$BUILD_EPOCH" --define "SENPI_BUILD_SHA7=\"$BUILD_SHA7\"" --target="$bun_target" ./dist/bun/cli.js ./src/modes/rpc/session-worker.ts ./src/modes/rpc/loopless-worker.ts ./src/utils/image-resize-worker.ts ./src/core/extensions/builtin/permission-system/path-identity-worker.ts ./src/core/kill-guard/index.ts --outfile "$OUTPUT_DIR/$platform/pi.exe"
    else
        bun build --compile --splitting --compile-autoload-package-json --no-compile-autoload-dotenv --no-compile-autoload-bunfig --minify --keep-names --external canvas --define "SENPI_BUILD_EPOCH=$BUILD_EPOCH" --define "SENPI_BUILD_SHA7=\"$BUILD_SHA7\"" --target="$bun_target" ./dist/bun/cli.js ./src/modes/rpc/session-worker.ts ./src/modes/rpc/loopless-worker.ts ./src/utils/image-resize-worker.ts ./src/core/extensions/builtin/permission-system/path-identity-worker.ts ./src/core/kill-guard/index.ts --outfile "$OUTPUT_DIR/$platform/pi"
        if [[ "$platform" == darwin-* ]] && command -v codesign >/dev/null 2>&1; then
            codesign --remove-signature "$OUTPUT_DIR/$platform/pi" 2>/dev/null || true
            codesign --force --sign - "$OUTPUT_DIR/$platform/pi"
        fi
    fi
done

echo "==> Creating release archives..."

# Copy shared files to each platform directory
for platform in "${PLATFORMS[@]}"; do
    cp README.md "$OUTPUT_DIR/$platform/"
    cp CHANGELOG.md "$OUTPUT_DIR/$platform/"
    cp ../../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm "$OUTPUT_DIR/$platform/"
    mkdir -p "$OUTPUT_DIR/$platform/theme"
    cp dist/modes/interactive/theme/*.json "$OUTPUT_DIR/$platform/theme/"
    mkdir -p "$OUTPUT_DIR/$platform/assets"
    cp dist/modes/interactive/assets/* "$OUTPUT_DIR/$platform/assets/"
    # The imagegen skill must be a real file beside the binary: a compiled binary's embedded
    # `type: "file"` import resolves to a Bun locator no other process can open (senpi#3799).
    mkdir -p "$OUTPUT_DIR/$platform/skill"
    cp dist/core/extensions/builtin/imagegen/skill/* "$OUTPUT_DIR/$platform/skill/"
    cp -r dist/core/export-html "$OUTPUT_DIR/$platform/"
    cp -r docs "$OUTPUT_DIR/$platform/"
    cp -r examples "$OUTPUT_DIR/$platform/"
    node "../../scripts/copy-codemode-sidecar.mjs" "$OUTPUT_DIR/$platform"
    cp package.json "$OUTPUT_DIR/$platform/"

    # Stage the persistent-terminal PTY addon next to the compiled binary at the sidecar path its
    # loader probes: native/prebuilds/<host>/senpi_pty.<host>.node (bun --compile does not embed
    # .node files). It comes from the CI-built native-prebuild artifact of this commit, the bytes
    # npm publishes, never from the checked-in packages/pty prebuild (senpi#7902). The native grep engine
    # lands beside it, at the native/prebuilds/<host>/senpi_grep.<host>.node its loader probes next to the
    # executable; a required target without it fails the build (senpi#3527).
    pty_host="${platform/windows-/win32-}"
    if [[ -n "$NATIVE_PREBUILDS" ]]; then
        for addon in pty grep; do
            node "../../scripts/copy-native-pty-prebuilds.mjs" --addon "$addon" --artifacts "$NATIVE_PREBUILDS" --dest "$OUTPUT_DIR/$platform" --targets "$pty_host"
        done
    else
        echo "  (no --native-prebuilds: pi-$platform ships no PTY or grep addon and uses the pipe and rg fallbacks)"
    fi

    # Copy the selected architecture's native platform helpers next to the executable.
    native_platform="${platform/windows-/win32-}"
    native_path="native/${native_platform%-*}/prebuilds"
    mkdir -p "$OUTPUT_DIR/$platform/$native_path"
    cp -R "../tui/$native_path/$native_platform" "$OUTPUT_DIR/$platform/$native_path/"
done

# Zip the current directory's contents into $1 (call it in a subshell). Info-ZIP zip where installed (the release runners);
# otherwise the bsdtar every Windows ships as System32\tar.exe, which writes the same entries, so a
# Windows runner needs no package feed (senpi#7473).
zip_current_dir() {
    if command -v zip >/dev/null 2>&1; then
        zip -r "$1" .
        return
    fi
    local bsdtar="${SYSTEMROOT:-}/System32/tar.exe"
    if [[ -z "${SYSTEMROOT:-}" || ! -x "$bsdtar" ]]; then
        echo "Error: neither zip nor the Windows bsdtar (System32/tar.exe) is available to create $1" >&2
        exit 1
    fi
    # Name the entries instead of "." so they carry no "./" prefix, as Info-ZIP's do.
    shopt -s dotglob nullglob
    local -a entries=(*)
    if [[ ${#entries[@]} -eq 0 ]]; then
        echo "Error: nothing to archive in $PWD for $1" >&2
        exit 1
    fi
    "$bsdtar" -a -c -f "$1" "${entries[@]}"
}

# Extract zip archive $1 into the current directory (call it in a subshell). Info-ZIP unzip where installed;
# otherwise the Windows bsdtar, since Git for Windows 2.56.1.windows.2 stopped shipping unzip and Git Bash's
# GNU tar cannot read zip (senpi#8474).
unzip_into_current_dir() {
    if command -v unzip >/dev/null 2>&1; then
        unzip -q "$1"
        return
    fi
    local bsdtar="${SYSTEMROOT:-}/System32/tar.exe"
    if [[ -z "${SYSTEMROOT:-}" || ! -x "$bsdtar" ]]; then
        echo "Error: neither unzip nor the Windows bsdtar (System32/tar.exe) is available to extract $1" >&2
        exit 1
    fi
    "$bsdtar" -x -f "$1"
}

# Create archives
cd "$OUTPUT_DIR"

for platform in "${PLATFORMS[@]}"; do
    if [[ "$platform" == windows-* ]]; then
        # Windows (zip)
        echo "Creating pi-$platform.zip..."
        (cd "$platform" && zip_current_dir ../pi-$platform.zip)
    else
        # Unix platforms (tar.gz) - use wrapper directory for mise compatibility
        echo "Creating pi-$platform.tar.gz..."
        mv "$platform" pi && tar -czf pi-$platform.tar.gz pi && mv pi "$platform"
    fi
done

# Extract archives for easy local testing
echo "==> Extracting archives for testing..."
for platform in "${PLATFORMS[@]}"; do
    rm -rf "$platform"
    if [[ "$platform" == windows-* ]]; then
        mkdir -p "$platform" && (cd "$platform" && unzip_into_current_dir ../pi-$platform.zip)
    else
        tar -xzf pi-$platform.tar.gz && mv pi "$platform"
    fi
    # The archive must carry the artifact's exact PTY and grep bytes (senpi#7902, senpi#3527).
    if [[ -n "$NATIVE_PREBUILDS" ]]; then
        for addon in pty grep; do
            node "$REPO_ROOT/scripts/copy-native-pty-prebuilds.mjs" --verify --addon "$addon" --artifacts "$NATIVE_PREBUILDS" --dest "$OUTPUT_DIR/$platform" --targets "${platform/windows-/win32-}"
        done
    fi
done

# Host-platform runtime smoke test
host_os=$(uname -s)
host_arch=$(uname -m)
host_target=""
case "$host_os:$host_arch" in
    Darwin:arm64) host_target="darwin-arm64" ;;
    Darwin:x86_64) host_target="darwin-x64" ;;
    Linux:x86_64) host_target="linux-x64" ;;
    Linux:aarch64) host_target="linux-arm64" ;;
    MINGW*:x86_64 | MSYS*:x86_64 | CYGWIN*:x86_64 | Windows_NT:x86_64) host_target="windows-x64" ;;
    MINGW*:arm64 | MSYS*:arm64 | CYGWIN*:arm64 | Windows_NT:arm64) host_target="windows-arm64" ;;
esac

if [[ -n "$host_target" ]]; then
    host_built=false
    for platform in "${PLATFORMS[@]}"; do
        if [[ "$platform" == "$host_target" ]]; then
            host_built=true
            break
        fi
    done

    if [[ "$host_built" == true ]]; then
        echo "==> Running binary smoke test for $host_target..."
        if [[ "$host_target" == windows-* ]]; then
            host_binary="$OUTPUT_DIR/$host_target/pi.exe"
        else
            host_binary="$OUTPUT_DIR/$host_target/pi"
        fi
        if [[ ! -x "$host_binary" ]]; then
            echo "ERROR: host binary missing: $host_binary" >&2
            exit 1
        fi
        node "$REPO_ROOT/scripts/smoke-standalone-binary.mjs" \
            "$host_binary" \
            "$REPO_ROOT/packages/coding-agent/src/utils/image-resize-worker.ts"
        echo "binary smoke OK"
    else
        echo "binary smoke skipped (host $host_target not built)"
    fi
fi

echo ""
echo "==> Build complete!"
echo "Archives available in $OUTPUT_DIR/"
ls -lh *.tar.gz *.zip 2>/dev/null || true
echo ""
echo "Extracted directories for testing:"
for platform in "${PLATFORMS[@]}"; do
    if [[ "$platform" == windows-* ]]; then
        echo "  $OUTPUT_DIR/$platform/pi.exe"
    else
        echo "  $OUTPUT_DIR/$platform/pi"
    fi
done
