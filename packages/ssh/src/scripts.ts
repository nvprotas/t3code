import { cliReleaseDownloadBaseUrl } from "@t3tools/shared/cliRelease";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import * as Schema from "effect/Schema";

const REMOTE_ARCHIVE_CHECKSUMS_SECONDS = 30;
const REMOTE_ARCHIVE_DOWNLOAD_SECONDS = 240;
const REMOTE_ARCHIVE_LOCK_WAIT_SECONDS = 360;

export interface RemoteT3RunnerOptions {
  /**
   * Dev mode: run `node <path>` on the remote instead of a release archive.
   * The only mode that needs Node on the remote.
   */
  readonly nodeScriptPath?: string | null;
  readonly nodeEngineRange?: string | null;
  /**
   * Exact version whose self-contained release archive the remote installs
   * and runs. Required unless `nodeScriptPath` is set; the remote then needs
   * neither Node nor npm.
   */
  readonly archiveVersion?: string | null;
  readonly releaseBaseUrl?: string | null;
}

// Keep this embedded checker in sync with shared/semver; scripts has no runtime dependency on it.
function buildRemoteNodeEngineCheckScript(): string {
  return String.raw`function satisfiesSemverRange(rawVersion, range) {
    const normalizedVersion = String(rawVersion).trim().replace(/^v/, "");
    const versionMatch = normalizedVersion.match(
      /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?$/,
    );
    if (!versionMatch) {
      return false;
    }

    const version = {
      major: Number(versionMatch[1]),
      minor: Number(versionMatch[2] || 0),
      patch: Number(versionMatch[3] || 0),
    };

    return range.split("||").some((group) => {
      const comparators = group.trim().split(/\s+/).filter(Boolean);
      if (comparators.length === 0) {
        return false;
      }
      return comparators.every((comparator) => {
        const match = comparator.trim().match(/^(\^|>=|>|<=|<|=)?\s*v?(\d+(?:\.\d+){0,2})$/);
        if (!match) {
          return false;
        }
        const targetVersion = match[2];
        if (targetVersion === undefined) {
          return false;
        }
        const targetMatch = targetVersion.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
        if (!targetMatch) {
          return false;
        }
        const target = {
          major: Number(targetMatch[1]),
          minor: Number(targetMatch[2] || 0),
          patch: Number(targetMatch[3] || 0),
        };
        const compared =
          version.major !== target.major
            ? version.major > target.major
              ? 1
              : -1
            : version.minor !== target.minor
              ? version.minor > target.minor
                ? 1
                : -1
              : version.patch !== target.patch
                ? version.patch > target.patch
                  ? 1
                  : -1
                : 0;
        const operator = match[1] || "=";
        switch (operator) {
          case "^":
            if (compared < 0) {
              return false;
            }
            if (target.major > 0) {
              return version.major === target.major;
            }
            if (target.minor > 0) {
              return version.major === 0 && version.minor === target.minor;
            }
            return version.major === 0 && version.minor === 0 && version.patch === target.patch;
          case ">=":
            return compared >= 0;
          case ">":
            return compared > 0;
          case "<=":
            return compared <= 0;
          case "<":
            return compared < 0;
          case "=":
            return compared === 0;
          default:
            return false;
        }
      });
    });
  }
(function remoteNodeEngineCheckMain() {
  const range = process.argv[2] || "";
  const rawVersion =
    process.versions && process.versions.node ? process.versions.node : process.version;

  if (!satisfiesSemverRange(rawVersion, range)) {
    process.stderr.write(
      "Remote node " + rawVersion + " does not satisfy required range " + range + ".\n",
    );
    process.exit(1);
  }
})();`;
}

export function stripTrailingNewlines(value: string): string {
  return value.replace(/\n+$/u, "");
}

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function applyScriptPlaceholders(
  template: string,
  replacements: Readonly<Record<string, string>>,
): string {
  let result = template;
  for (const [token, value] of Object.entries(replacements)) {
    // A replacer function keeps `$$` and other `$` patterns in the value literal.
    result = result.replaceAll(`@@${token}@@`, () => value);
  }
  return result;
}

const REMOTE_NODE_ENV_SCRIPT = `prepend_path_if_dir() {
  if [ -d "$1" ]; then
    case ":$PATH:" in
      *":$1:"*) ;;
      *) PATH="$1:$PATH" ;;
    esac
  fi
}

remote_node_satisfies_engine() {
  T3_NODE_ENGINE_RANGE=@@T3_NODE_ENGINE_RANGE@@
  if [ -z "$T3_NODE_ENGINE_RANGE" ]; then
    return 0
  fi
  node - "$T3_NODE_ENGINE_RANGE" <<'NODE'
@@T3_NODE_ENGINE_CHECK_SCRIPT@@
NODE
}

ensure_remote_node_path() {
  if command -v node >/dev/null 2>&1 && remote_node_satisfies_engine >/dev/null 2>&1; then
    return 0
  fi

  prepend_path_if_dir "$HOME/.local/bin"
  prepend_path_if_dir "$HOME/bin"
  prepend_path_if_dir "/opt/homebrew/bin"
  prepend_path_if_dir "/home/linuxbrew/.linuxbrew/bin"
  prepend_path_if_dir "/usr/local/bin"
  prepend_path_if_dir "/usr/bin"
  prepend_path_if_dir "/bin"

  if [ -z "\${VOLTA_HOME:-}" ]; then
    VOLTA_HOME="$HOME/.volta"
  fi
  export VOLTA_HOME
  prepend_path_if_dir "$VOLTA_HOME/bin"

  prepend_path_if_dir "$HOME/.asdf/shims"
  prepend_path_if_dir "$HOME/.asdf/bin"
  if [ ! -x "$HOME/.asdf/shims/node" ] && [ -s "$HOME/.asdf/asdf.sh" ]; then
    # shellcheck disable=SC1090
    . "$HOME/.asdf/asdf.sh"
  fi

  prepend_path_if_dir "$HOME/.local/share/mise/shims"
  prepend_path_if_dir "$HOME/.mise/shims"
  if ! command -v node >/dev/null 2>&1 && command -v mise >/dev/null 2>&1; then
    eval "$(mise activate sh)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${FNM_DIR:-}" ]; then
    FNM_DIR="$HOME/.local/share/fnm"
  fi
  export FNM_DIR
  prepend_path_if_dir "$FNM_DIR"
  prepend_path_if_dir "$HOME/.fnm"
  if ! command -v node >/dev/null 2>&1 && command -v fnm >/dev/null 2>&1; then
    eval "$(fnm env --shell bash)" >/dev/null 2>&1 || true
    fnm use --silent-if-unchanged >/dev/null 2>&1 || fnm use default >/dev/null 2>&1 || true
  fi

  prepend_path_if_dir "$HOME/.nodenv/bin"
  prepend_path_if_dir "$HOME/.nodenv/shims"
  if ! command -v node >/dev/null 2>&1 && command -v nodenv >/dev/null 2>&1; then
    eval "$(nodenv init -)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${NVM_DIR:-}" ]; then
    NVM_DIR="$HOME/.nvm"
  fi
  export NVM_DIR

  if [ -s "$NVM_DIR/nvm.sh" ]; then
    # shellcheck disable=SC1090
    . "$NVM_DIR/nvm.sh"
    if ! command -v node >/dev/null 2>&1 && command -v nvm >/dev/null 2>&1; then
      nvm use --silent default >/dev/null 2>&1 || nvm use --silent node >/dev/null 2>&1 || nvm use --silent --lts >/dev/null 2>&1 || true
    fi
  fi

  if ! command -v node >/dev/null 2>&1 && [ -d "$NVM_DIR/versions/node" ]; then
    for T3_NODE_BIN in "$NVM_DIR"/versions/node/*/bin; do
      if [ -x "$T3_NODE_BIN/node" ]; then
        PATH="$T3_NODE_BIN:$PATH"
        export PATH
      fi
    done
  fi

  command -v node >/dev/null 2>&1 && remote_node_satisfies_engine
}
`;

export const REMOTE_LOCK_SCRIPT = `t3_claim_guard() {
  if command -v flock >/dev/null 2>&1; then
    flock -n 9
  elif command -v perl >/dev/null 2>&1; then
    # macOS ships Perl but no flock command.
    perl -MFcntl=:flock -e 'flock(STDOUT, LOCK_EX | LOCK_NB) or do {
      exit 1 if $!{EWOULDBLOCK};
      die "Failed to lock $ARGV[0]: $!\\n";
    }' "$1" >&9
  else
    T3_GUARDED=0
  fi
}
T3_LOCK_HELD=0
T3_BREAK_HELD=0
t3_release_lock() {
  if [ "$T3_LOCK_HELD" = 1 ] && [ "$(cat "$1" 2>/dev/null || true)" = "$$" ]; then
    if [ "$T3_GUARDED" = 1 ]; then
      rm -f "$1"
    else
      # A waiter with a different PATH may have flock. Keep it from
      # reclaiming our PID while this unguarded unlink is pending.
      : >> "$1.releasing.$$"
      rm -f "$1"
      rm -f "$1.releasing.$$"
    fi
  fi
  T3_LOCK_HELD=0
  if [ "$T3_BREAK_HELD" = 1 ]; then
    rm -f "$1.break"
    T3_BREAK_HELD=0
  fi
  exec 9>&-
}
t3_pid_alive() {
  case "$1" in "" | 0* | *[!0-9]*) return 1 ;; esac
  kill -0 "$1" 2>/dev/null
}
t3_acquire_lock() {
  # Keep the guard inode in place. Even if the shell dies mid-release, its
  # rm inherits fd 9 and excludes the next owner until the unlink completes.
  exec 9>>"$1.guard"
  T3_GUARDED=1
  T3_LOCK_WAITED=0
  T3_LOCK_UNOWNED=0
  T3_BREAK_UNOWNED=0
  T3_WRITE_FAILURES=0
  while true; do
    T3_RC=0
    t3_claim_guard "$1" || T3_RC=$?
    if [ "$T3_RC" -gt 1 ]; then exit 1; fi
    # Older launchers serialize stale removal only on .break. Claim it
    # before reading the PID, or leave an abandoned marker in place.
    if [ "$T3_RC" = 0 ] && [ "$T3_BREAK_HELD" = 0 ]; then
      if (umask 077; set -C; { printf '%s\\n' "$$" || { rm -f "$1.break"; exit 3; }; } >"$1.break") 2>/dev/null; then
        T3_BREAK_HELD=1
      elif [ "$?" = 3 ] || ! T3_BREAK_OWNER="$(cat "$1.break" 2>/dev/null)"; then
        T3_RC=3
        T3_WRITE_PATH="$1.break"
      elif [ -z "$T3_BREAK_OWNER" ]; then
        T3_BREAK_UNOWNED=$((T3_BREAK_UNOWNED + 1))
        if [ "$T3_BREAK_UNOWNED" -lt 5 ]; then T3_RC=1; fi
      else
        T3_BREAK_UNOWNED=0
        if t3_pid_alive "$T3_BREAK_OWNER"; then T3_RC=1; fi
      fi
    fi
    if [ "$T3_RC" = 0 ]; then
      if [ "$T3_GUARDED" = 0 ] && [ "$T3_BREAK_HELD" = 0 ]; then
        printf 'Cannot safely recover %s.break. If no %s is running, remove %s.break and retry.\\n' "$1" "$4" "$1" >&2
        exit 1
      fi
      T3_UNSAFE=0
      if [ -d "$1" ] && [ ! -L "$1" ] && [ "$4" = installation ]; then
        # Older installers rename pid.tmp to pid and never take the guard.
        T3_ENTRY=
        if [ -e "$1/pid" ]; then T3_ENTRY=pid
        elif [ -e "$1/pid.tmp" ]; then T3_ENTRY=pid.tmp
        fi
        T3_OWNER=
        T3_STALE=0
        if [ -n "$T3_ENTRY" ] && { [ ! -f "$1/$T3_ENTRY" ] ||
          ! T3_OWNER="$(cat "$1/$T3_ENTRY" 2>/dev/null)" || t3_pid_alive "$T3_OWNER"; }; then
          T3_LOCK_UNOWNED=0
        elif [ "$T3_ENTRY" != pid ]; then
          T3_LOCK_UNOWNED=$((T3_LOCK_UNOWNED + 1))
          if [ "$T3_LOCK_UNOWNED" -ge 5 ]; then T3_STALE=1; fi
        else
          T3_LOCK_UNOWNED=0
          case "$T3_OWNER" in "" | 0* | *[!0-9]*) ;; *) T3_STALE=1 ;; esac
        fi
        if [ "$T3_STALE" = 1 ]; then
          if [ "$T3_GUARDED" = 0 ]; then
            T3_UNSAFE=1
          else
            # Pin the directory across the reread and unlink. A replacement
            # directory keeps its own pid, and rmdir refuses a late publication.
            (
              cd "$1" 2>/dev/null || exit 0
              if [ "$T3_ENTRY" != pid ] && [ -e pid ]; then exit 0; fi
              if [ -f "$T3_ENTRY" ] && T3_CURRENT_OWNER="$(cat "$T3_ENTRY" 2>/dev/null)" &&
                [ "$T3_CURRENT_OWNER" = "$T3_OWNER" ] && ! t3_pid_alive "$T3_CURRENT_OWNER"; then
                rm -f "$T3_ENTRY"
              fi
              if [ . -ef "$1" ]; then rmdir "$1" 2>/dev/null || true; fi
            )
          fi
        fi
      elif [ -f "$1" ] && T3_OWNER="$(cat "$1" 2>/dev/null)"; then
        if [ -z "$T3_OWNER" ]; then
          T3_LOCK_UNOWNED=$((T3_LOCK_UNOWNED + 1))
        else
          T3_LOCK_UNOWNED=0
        fi
        if { [ -n "$T3_OWNER" ] || [ "$T3_LOCK_UNOWNED" -ge 5 ]; } && ! t3_pid_alive "$T3_OWNER"; then
          if [ "$T3_GUARDED" = 0 ] || [ -e "$1.releasing.$T3_OWNER" ]; then T3_UNSAFE=1; fi
          if ! T3_CURRENT_OWNER="$(cat "$1" 2>/dev/null)" || [ "$T3_CURRENT_OWNER" != "$T3_OWNER" ]; then
            T3_UNSAFE=0
          elif [ "$T3_UNSAFE" = 0 ] && [ "$4" = installation ]; then
            # Old installers can replace the file without taking either guard.
            # Update the opened inode only. Trailing newlines cover a longer old PID.
            if [ ! -L "$1" ] && (
              [ "$(cat "$1" 2>/dev/null)" = "$T3_OWNER" ] || exit 1
              printf '%s\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n' "$$" >&8 || exit 3
            ) 8<>"$1"; then
              if [ "$(cat "$1" 2>/dev/null)" = "$$" ]; then
                T3_LOCK_HELD=1
                return 0
              fi
            elif [ "$?" = 3 ]; then
              T3_RC=3
              T3_WRITE_PATH="$1"
            fi
          elif [ "$T3_UNSAFE" = 0 ]; then
            rm -f "$1"
          fi
        fi
      else
        T3_LOCK_UNOWNED=0
      fi
      if [ "$T3_UNSAFE" = 1 ]; then
        printf 'Cannot safely recover %s. If no %s is running, remove %s and retry.\\n' "$1" "$4" "$1" >&2
        exit 1
      fi
      # Desktop also claims the PID file with exclusive create.
      if [ ! -e "$1" ]; then
        if (umask 077; set -C; { printf '%s\\n' "$$" || exit 3; } >"$1") 2>/dev/null; then
          T3_LOCK_HELD=1
          return 0
        elif [ "$?" = 3 ]; then
          if [ "$T3_GUARDED" = 0 ]; then
            printf 'Failed to write lock %s. If no %s is running, remove %s and retry.\\n' "$1" "$4" "$1" >&2
            exit 1
          fi
          rm -f "$1"
          T3_RC=3
        elif [ ! -e "$1" ]; then
          T3_RC=3
        fi
        T3_WRITE_PATH="$1"
      fi
    fi
    if [ "$T3_RC" = 3 ]; then
      T3_WRITE_FAILURES=$((T3_WRITE_FAILURES + 1))
      if [ "$T3_WRITE_FAILURES" -gt 5 ] || [ "$T3_LOCK_WAITED" -ge "$2" ]; then
        printf 'Failed to write lock %s.\\n' "$T3_WRITE_PATH" >&2
        exit 1
      fi
    fi
    if [ "$T3_LOCK_WAITED" -ge "$2" ]; then break; fi
    sleep 1
    T3_LOCK_WAITED=$((T3_LOCK_WAITED + 1))
  done
  printf 'Another %s %s has held %s for too long.\\n' "$3" "$4" "$1" >&2
  exit 1
}`;

const REMOTE_RUNNER_SCRIPT = `#!/bin/sh
set -eu
@@T3_NODE_ENV_SCRIPT@@
T3_NODE_SCRIPT_PATH=@@T3_NODE_SCRIPT_PATH@@
if [ -n "$T3_NODE_SCRIPT_PATH" ]; then
  # Dev mode: a source checkout on the remote. This is the only path that
  # needs Node, so Node discovery runs here and nowhere else.
  ensure_remote_node_path || true
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
    exit 1
  fi
  exec node "$T3_NODE_SCRIPT_PATH" "$@"
fi
T3_ARCHIVE_VERSION=@@T3_ARCHIVE_VERSION@@
if [ -z "$T3_ARCHIVE_VERSION" ]; then
  printf 'No t3 release version was provided for the remote runtime.\\n' >&2
  exit 1
fi
T3_SYSTEM_EXECUTABLE="$(command -v t3 2>/dev/null || true)"
if [ -n "$T3_SYSTEM_EXECUTABLE" ] && T3_SYSTEM_VERSION="$("$T3_SYSTEM_EXECUTABLE" --version 2>/dev/null)" && [ "$T3_SYSTEM_VERSION" = "t3 v$T3_ARCHIVE_VERSION" ]; then
  # A matching host-provided runtime supports platforms such as musl Linux,
  # where the portable release archive cannot run.
  exec "$T3_SYSTEM_EXECUTABLE" "$@"
fi
# Self-contained release archive: no Node, npm, or compiler on the remote.
# Unpacked into the pinned-runtime layout so \`t3 service install\` reuses it.
T3_RELEASE_BASE_URL=@@T3_RELEASE_BASE_URL@@
T3_RELEASE_BASE_URL_SHOWN=@@T3_RELEASE_BASE_URL_SHOWN@@
T3_RUNTIME_DIR="$HOME/.t3/runtime/versions/$T3_ARCHIVE_VERSION"
t3_runtime_ready() {
  [ -x "$T3_RUNTIME_DIR/t3" ] && [ "$(cat "$T3_RUNTIME_DIR/.install-complete" 2>/dev/null)" = "$T3_ARCHIVE_VERSION" ]
}
if t3_runtime_ready; then exec "$T3_RUNTIME_DIR/t3" "$@"; fi
mkdir -p "$HOME/.t3/runtime/versions"
T3_LOCK="$HOME/.t3/runtime/versions/.$T3_ARCHIVE_VERSION.install.lock"
T3_STAGING=
${REMOTE_LOCK_SCRIPT}
t3_cleanup_install() {
  if [ -n "$T3_STAGING" ]; then rm -rf "$T3_STAGING"; fi
  t3_release_lock "$T3_LOCK"
}
trap t3_cleanup_install EXIT
trap 'exit 1' HUP INT PIPE TERM
t3_acquire_lock "$T3_LOCK" @@T3_ARCHIVE_LOCK_WAIT_SECONDS@@ "t3 $T3_ARCHIVE_VERSION" installation
if ! t3_runtime_ready; then
  # Keep aligned with CLI_ARCHIVE_PLATFORM_KEYS in packages/shared/src/cliRelease.ts.
  case "$(uname -s) $(uname -m)" in
    "Darwin arm64") T3_PLATFORM_KEY="darwin-arm64" ;;
    "Linux arm64" | "Linux aarch64") T3_PLATFORM_KEY="linux-arm64" ;;
    "Linux x86_64" | "Linux amd64") T3_PLATFORM_KEY="linux-x64" ;;
    *) printf 'Remote host %s has no t3 release archive.\\n' "$(uname -s) $(uname -m)" >&2; exit 1 ;;
  esac
  T3_ARCHIVE="t3-$T3_ARCHIVE_VERSION-$T3_PLATFORM_KEY.tar.gz"
  if ! command -v tar >/dev/null 2>&1; then
    printf 'Remote host needs tar to unpack %s. Install tar on it and try again.\\n' "$T3_ARCHIVE" >&2
    exit 1
  fi
  T3_STAGING="$(mktemp -d "$HOME/.t3/runtime/versions/.staging-XXXXXX")"
  t3_fetch() {
    if command -v curl >/dev/null 2>&1; then curl -fsSL --connect-timeout 30 --max-time "$3" "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then wget -q --timeout=30 --tries=1 "$1" -O "$2"
    else printf 'Remote host needs curl or wget to download %s.\\n' "$T3_ARCHIVE" >&2; exit 1
    fi || {
      printf 'Could not download t3 %s from %s. If this host cannot reach it, install t3 %s on it with https://t3.codes/install.sh (T3CODE_VERSION=%s; T3CODE_RELEASE_BASE_URL selects a mirror).\\n' "$T3_ARCHIVE_VERSION" "$T3_RELEASE_BASE_URL_SHOWN" "$T3_ARCHIVE_VERSION" "$T3_ARCHIVE_VERSION" >&2
      exit 1
    }
  }
  t3_fetch "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/SHA256SUMS" "$T3_STAGING/SHA256SUMS" @@T3_ARCHIVE_CHECKSUMS_SECONDS@@
  t3_fetch "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/$T3_ARCHIVE" "$T3_STAGING/$T3_ARCHIVE" @@T3_ARCHIVE_DOWNLOAD_SECONDS@@
  T3_EXPECTED="$(grep " \\*\\{0,1\\}$T3_ARCHIVE$" "$T3_STAGING/SHA256SUMS" | cut -d' ' -f1)"
  if command -v sha256sum >/dev/null 2>&1; then
    T3_ACTUAL="$(sha256sum < "$T3_STAGING/$T3_ARCHIVE" | cut -d' ' -f1)"
  else
    T3_ACTUAL="$(shasum -a 256 < "$T3_STAGING/$T3_ARCHIVE" | cut -d' ' -f1)"
  fi
  if [ -z "$T3_EXPECTED" ] || [ "$T3_ACTUAL" != "$T3_EXPECTED" ]; then
    printf 'Checksum mismatch for %s.\\n' "$T3_ARCHIVE" >&2; exit 1
  fi
  if ! T3_TAR_ERROR="$(tar -xzf "$T3_STAGING/$T3_ARCHIVE" -C "$T3_STAGING" --strip-components=1 2>&1)"; then
    # Some tars (BusyBox) gunzip internally, so gzip is only blamed once extraction fails.
    if command -v gzip >/dev/null 2>&1; then printf '%s\\n' "$T3_TAR_ERROR" >&2
    else printf 'Remote host needs gzip to unpack %s. Install gzip on it and try again.\\n' "$T3_ARCHIVE" >&2
    fi
    exit 1
  fi
  rm -f "$T3_STAGING/$T3_ARCHIVE" "$T3_STAGING/SHA256SUMS"
  # Prove the binary runs here (libc, arch) before marking it ready, or every
  # later launch would exec a broken install instead of retrying.
  if ! "$T3_STAGING/t3" --version >/dev/null 2>&1; then
    printf 'The t3 %s executable does not run on this host.\\n' "$T3_ARCHIVE_VERSION" >&2; exit 1
  fi
  printf '%s\\n' "$T3_ARCHIVE_VERSION" > "$T3_STAGING/.install-complete"
  rm -rf "$T3_RUNTIME_DIR"
  mv "$T3_STAGING" "$T3_RUNTIME_DIR"
fi
t3_release_lock "$T3_LOCK"
trap - EXIT HUP INT PIPE TERM
exec "$T3_RUNTIME_DIR/t3" "$@"
`;

// NFS-shared homes can link ~/.t3 to a directory that does not exist yet, and
// mkdir -p fails with EEXIST on a dangling symlink, so create its target first.
export const REMOTE_ENSURE_T3_HOME_SCRIPT = `if [ -L "$HOME/.t3" ] && [ ! -e "$HOME/.t3" ]; then
  (cd "$HOME" && mkdir -p "$(readlink .t3)")
fi`;

const REMOTE_PAIRING_SCRIPT = `set -eu
STATE_DIR="$HOME/.t3/ssh-launch/@@T3_STATE_KEY@@"
DEFAULT_SERVER_HOME="$HOME/.t3"
RUNNER_FILE="$STATE_DIR/run-t3.sh"
@@T3_ENSURE_T3_HOME_SCRIPT@@
mkdir -p "$STATE_DIR"
cat >"$RUNNER_FILE" <<'SH'
@@T3_RUNNER_SCRIPT@@
SH
chmod 700 "$RUNNER_FILE"
PAIRING_BASE_DIR="$DEFAULT_SERVER_HOME"
"$RUNNER_FILE" auth pairing create --base-dir "$PAIRING_BASE_DIR" --json
`;

export class SshInvalidArchiveVersionError extends Schema.TaggedError<SshInvalidArchiveVersionError>()(
  "SshInvalidArchiveVersionError",
  { archiveVersion: Schema.String },
) {
  override get message(): string {
    return `'${this.archiveVersion}' is not an exact t3 version and cannot name a runtime directory.`;
  }
}

// The version becomes a directory name the runner removes and recreates, so
// it must be one exact SemVer segment: no separators, no `..`, no shell
// metacharacters beyond what SemVer allows.
const EXACT_ARCHIVE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export class SshMissingRunnerError extends Schema.TaggedError<SshMissingRunnerError>()(
  "SshMissingRunnerError",
  {},
) {
  override get message(): string {
    return "A remote t3 runner needs an archive version or a node script path.";
  }
}

export function buildRemoteT3RunnerScript(input?: RemoteT3RunnerOptions): string {
  const nodeScriptPath = input?.nodeScriptPath?.trim() || "";
  const archiveVersion = input?.archiveVersion?.trim() || "";
  if (nodeScriptPath === "" && archiveVersion === "") {
    throw new SshMissingRunnerError();
  }
  if (archiveVersion !== "" && !EXACT_ARCHIVE_VERSION.test(archiveVersion)) {
    throw new SshInvalidArchiveVersionError({ archiveVersion });
  }
  // Strip the `/v<version>` the helper appends: the script builds URLs itself.
  const defaultForkMirror = /-fork\.\d+$/.test(archiveVersion)
    ? "https://github.com/nvprotas/t3code/releases/download"
    : undefined;
  const releaseBaseUrl = cliReleaseDownloadBaseUrl(
    "",
    input?.releaseBaseUrl ?? defaultForkMirror,
  ).replace(/\/v$/u, "");
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_RUNNER_SCRIPT, {
      T3_NODE_SCRIPT_PATH: shellSingleQuote(nodeScriptPath),
      T3_ARCHIVE_VERSION: shellSingleQuote(archiveVersion),
      T3_RELEASE_BASE_URL: shellSingleQuote(releaseBaseUrl),
      T3_RELEASE_BASE_URL_SHOWN: shellSingleQuote(redactConfiguredUrl(releaseBaseUrl)),
      T3_ARCHIVE_LOCK_WAIT_SECONDS: String(REMOTE_ARCHIVE_LOCK_WAIT_SECONDS),
      T3_ARCHIVE_DOWNLOAD_SECONDS: String(REMOTE_ARCHIVE_DOWNLOAD_SECONDS),
      T3_ARCHIVE_CHECKSUMS_SECONDS: String(REMOTE_ARCHIVE_CHECKSUMS_SECONDS),
      T3_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    }),
  );
}

export function buildRemoteNodeEnvScript(input?: RemoteT3RunnerOptions): string {
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_NODE_ENV_SCRIPT, {
      T3_NODE_ENGINE_RANGE: shellSingleQuote(input?.nodeEngineRange?.trim() || ""),
      T3_NODE_ENGINE_CHECK_SCRIPT: stripTrailingNewlines(buildRemoteNodeEngineCheckScript()),
    }),
  );
}

export function buildRemotePairingScript(stateKey: string, input?: RemoteT3RunnerOptions): string {
  return applyScriptPlaceholders(REMOTE_PAIRING_SCRIPT, {
    T3_STATE_KEY: stateKey,
    T3_ENSURE_T3_HOME_SCRIPT: REMOTE_ENSURE_T3_HOME_SCRIPT,
    T3_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteT3RunnerScript(input)),
  });
}

export const REMOTE_RUNTIME_DISCOVERY_SCRIPT = String.raw`set -eu
RUNTIME_FILE="$HOME/.t3/userdata/server-runtime.json"
if [ ! -r "$RUNTIME_FILE" ] || ! RUNTIME="$(cat "$RUNTIME_FILE" 2>/dev/null)"; then
  printf '{"runtime":null,"alive":false}\n'
  exit 0
fi
RUNTIME="$(printf '%s' "$RUNTIME" | tr -d '\n')"
if [ -z "$RUNTIME" ]; then
  printf '{"runtime":null,"alive":false}\n'
  exit 0
fi
PID="$(printf '%s' "$RUNTIME" | sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*[,}].*/\1/p')"
ALIVE=false
if [ -n "$PID" ] && [ "$PID" -gt 0 ] 2>/dev/null && kill -0 "$PID" 2>/dev/null; then
  # Like remote launch, exclude zombies; without ps, trust kill -0.
  case "$(ps -o stat= -p "$PID" 2>/dev/null || true)" in
    *Z*) ;;
    *) ALIVE=true ;;
  esac
fi
printf '{"runtime":%s,"alive":%s}\n' "$RUNTIME" "$ALIVE"
`;

export function buildMobilePairingScript(input: {
  stateKey: string;
  archiveVersion: string | null;
}): string {
  if (!/^[A-Za-z0-9._-]+$/u.test(input.stateKey)) {
    throw new Error("Invalid SSH state key.");
  }
  const archiveVersion = input.archiveVersion?.trim() || "";
  const hasArchive = EXACT_ARCHIVE_VERSION.test(archiveVersion);
  const runner = hasArchive
    ? `t3_pair_with_runner() {
${buildRemotePairingScript(input.stateKey, { archiveVersion })}}
T3_ARCHIVE_VERSION=${shellSingleQuote(archiveVersion)}
T3_RUNTIME_DIR="$HOME/.t3/runtime/versions/$T3_ARCHIVE_VERSION"
if [ -x "$T3_RUNTIME_DIR/t3" ] && [ "$(cat "$T3_RUNTIME_DIR/.install-complete" 2>/dev/null)" = "$T3_ARCHIVE_VERSION" ]; then
  t3_pair_with_runner
  exit 0
fi
`
    : "";

  // SSH callers may use sh -s; recover the login PATH as remote launch does with sh -l.
  return `set -eu
${runner}if ! command -v t3 >/dev/null 2>&1; then
  if T3_LOGIN_PATH="$(sh -lc 'printf "%s" "$PATH"' 2>/dev/null)"; then
    PATH="$T3_LOGIN_PATH"
    export PATH
  fi
fi
if command -v t3 >/dev/null 2>&1; then
  exec t3 auth pairing create --base-dir "$HOME/.t3" --json
fi
${
  hasArchive
    ? "t3_pair_with_runner"
    : `printf 't3 is not on PATH and the server version %s has no release archive.\\n' ${shellSingleQuote(input.archiveVersion ?? "unknown")} >&2
exit 1`
}
`;
}
