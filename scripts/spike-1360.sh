#!/usr/bin/env bash
# Spike #1360 (P4A): can a split-model policy be built with no secrets?
# Throwaway measurement script, run by .github/workflows/spike-1360.yml on the
# spike branch only. Inputs (env): SAMPLE, MODEL (unified|split), REPO_URL,
# COMMIT_SHA, IMPL_DIR, DEF_DIR (split only).
set -uo pipefail

DUMMY_GROUP_ID='00000000-0000-4000-8000-000000000000'
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
WORK="$RUNNER_TEMP/spike"
mkdir -p "$WORK"

row() {
  printf '| %s | %s | %s | %s |\n' "$1" "$2" "$3" "$4" >> "$SUMMARY"
  echo "SPIKE-ROW | $SAMPLE | $1 | exit=$2 | ${3}s"
}

# timed NAME CMD...  -> logs a table row (exit code, seconds); never aborts.
timed() {
  local name="$1"; shift
  local s e rc
  s=$(date +%s)
  echo "::group::$name"
  "$@"; rc=$?
  echo "::endgroup::"
  e=$(date +%s)
  row "$name" "$rc" "$((e - s))" "$(date -u +%H:%M:%S)"
  return 0
}

{
  echo "### $SAMPLE ($MODEL) @ ${COMMIT_SHA:0:7}"
  echo
  echo '| step | exit | seconds | finished (UTC) |'
  echo '| --- | --- | --- | --- |'
} >> "$SUMMARY"

T0=$(date +%s)

install_tools() {
  rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal --target wasm32-wasip1 || return 1
  rustup default "$RUST_TOOLCHAIN"
  cargo install cargo-anypoint --version "$CARGO_ANYPOINT_VERSION" --locked || return 1
  npm install -g --prefix "$HOME/.anypoint-tools" "anypoint-cli-v4@$ANYPOINT_CLI_VERSION" || return 1
  "$HOME/.anypoint-tools/bin/anypoint-cli-v4" plugins:install "anypoint-pdk-plugin@$ANYPOINT_PDK_PLUGIN_VERSION" < /dev/null
}
timed 'install toolchain (cold, no cache)' install_tools
export PATH="$HOME/.anypoint-tools/bin:$PATH"

clone() {
  git init -q "$WORK/repo" && cd "$WORK/repo" \
    && git remote add origin "$REPO_URL" \
    && git -c credential.helper= fetch --depth 1 --no-tags origin "$COMMIT_SHA" \
    && git -c core.hooksPath=/dev/null checkout -q --detach FETCH_HEAD
}
timed 'clone at pinned commit' clone

if [ "$MODEL" = unified ]; then IMPL="$WORK/repo"; else IMPL="$WORK/repo/$IMPL_DIR"; fi
cd "$IMPL" || exit 1

# The credential-free environment the real check uses: no ANYPOINT_* secrets,
# only the dummy group id.
export GROUP_ID="$DUMMY_GROUP_ID" POLICY_GROUP_ID="$DUMMY_GROUP_ID" ASSET_GROUP_ID="$DUMMY_GROUP_ID"
export ANYPOINT_ORG="$DUMMY_GROUP_ID" ANYPOINT_ORG_ID="$DUMMY_GROUP_ID"
export CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS='-Clink-arg=--allow-undefined'
env | grep -E '^(ANYPOINT_(BEARER|CLIENT|USERNAME|PASSWORD)|AWS_|GH_TOKEN|GITHUB_TOKEN)' | sed 's/=.*/=<set>/' > "$WORK/creds-present.txt" || true
{ echo; echo "credential-like variables visible to the build: $(wc -l < "$WORK/creds-present.txt")"; echo; } >> "$SUMMARY"

echo "--- Cargo.toml [package.metadata.anypoint]"; sed -n '/package.metadata.anypoint/,/^\[dependencies/p' Cargo.toml
echo "--- cargo anypoint get-policy-definition-gav (local, from Cargo.toml)"
cargo anypoint get-policy-definition-gav || true

# Dummy group id: rewrite the committed group_id in Cargo.toml (what build-prep does).
sed -i -E "s/^(group_id *= *)\"[^\"]*\"/\1\"$DUMMY_GROUP_ID\"/" Cargo.toml
echo "--- after dummy group id"; cargo anypoint get-policy-definition-gav || true

timed 'cargo fetch (dependencies)' cargo fetch --locked --target wasm32-wasip1

# E1: make build with network available, exactly like tier1.build.
timed 'E1 make build (network on)' make build

# E2: same build with the network namespace emptied, after a clean. Proves that
# nothing in `make build` reaches Exchange (or anything else).
if [ -d target ]; then rm -rf target; fi
offline_build() {
  sudo unshare -n -- setpriv --reuid="$(id -u)" --regid="$(id -g)" --clear-groups \
    env "PATH=$PATH" "HOME=$HOME" "CARGO_HOME=${CARGO_HOME:-$HOME/.cargo}" "RUSTUP_HOME=${RUSTUP_HOME:-$HOME/.rustup}" \
        "GROUP_ID=$GROUP_ID" "POLICY_GROUP_ID=$POLICY_GROUP_ID" "ASSET_GROUP_ID=$ASSET_GROUP_ID" \
        "ANYPOINT_ORG=$ANYPOINT_ORG" "ANYPOINT_ORG_ID=$ANYPOINT_ORG_ID" \
        "CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS=$CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS" \
        make build
}
timed 'E2 make build (NO network, after clean)' offline_build
ls target/*/release/*.wasm target/*/*.yaml 2>/dev/null | head -5

if [ "$MODEL" = split ]; then
  # E3: the Makefile's GAV-fetch step, with no credentials.
  timed 'E3 make build-asset-files (fetch-policy, no creds)' make build-asset-files

  # E4a: the definition root builds locally, no Exchange.
  def_build() { (cd "$WORK/repo/$DEF_DIR" && make build); }
  timed 'E4a definition root: make build (local)' def_build

  # E1b: which file does `cargo anypoint build-policy` look for? strace the failing line.
  sudo apt-get install -y -qq strace >/dev/null 2>&1
  rm -rf target
  cargo build --target wasm32-wasip1 --release >/dev/null 2>&1
  BP=$(make -n build | grep 'cargo anypoint build-policy' | head -1 | sed 's/^@//')
  echo "build-policy line: $BP"
  trace() { strace -f -e trace=openat,stat,statx,newfstatat,access,readlink -o "$WORK/trace.txt" bash -c "$BP"; }
  timed 'E1b strace of build-policy' trace
  echo '--- last ENOENT lookups'; grep ENOENT "$WORK/trace.txt" | grep -v -E 'ld.so|/lib|/proc|/sys|locale|libgcc|libc' | tail -15
  MISSING=$(grep ENOENT "$WORK/trace.txt" | grep -o '"[^"]*anypoint_deps[^"]*"' | tr -d '"' | tail -1)
  echo "missing path under anypoint_deps: ${MISSING:-<none>}"

  # E5: seed the fetch-policy cache from the locally built definition, then build with NO network.
  GAV=$(cargo anypoint get-policy-definition-gav)
  IFS=: read -r G_ORG G_ASSET G_VER <<< "$GAV"
  SEED="$HOME/.exchange/exchange_modules/$G_ORG/$G_ASSET/$G_VER"
  mkdir -p "$SEED" && cp -R "$WORK/repo/$DEF_DIR/target/definition/." "$SEED/"
  echo "seeded $SEED:"; ls "$SEED"
  rm -rf target
  timed 'E5 seed definition cache + make build (NO network)' offline_build
  ls target/*/release/*.wasm 2>/dev/null | head -2

  # E6: also regenerate config.rs from the local definition, then build (NO network).
  regen() {
    cp src/generated/config.rs "$WORK/config.committed.rs"
    cargo anypoint config-gen -m "$WORK/repo/$DEF_DIR/target/definition/gcl.yaml" -o src/generated/config.rs || return 1
    diff -q "$WORK/config.committed.rs" src/generated/config.rs && echo 'config.rs identical to committed' || echo 'config.rs DIFFERS from committed'
  }
  timed 'E6a config-gen from the local definition' regen
  rm -rf target
  timed 'E6b make build with regenerated config (NO network)' offline_build
fi

row 'TOTAL job script' '-' "$(( $(date +%s) - T0 ))" "$(date -u +%H:%M:%S)"
