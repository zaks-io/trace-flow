#!/bin/bash

set -e

# Verify we're in a git repository
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Error: Must be run inside a git repository"
  exit 1
fi

REPO_ROOT=$(git rev-parse --path-format=absolute --show-toplevel)
cd "$REPO_ROOT"

# Get the main worktree location (git-common-dir returns /path/to/main/.git)
MAIN_WORKTREE=$(git rev-parse --path-format=absolute --git-common-dir | sed 's|/.git$||')

echo "Setting up worktree..."
echo "Main worktree: $MAIN_WORKTREE"

# Install dependencies
echo "Installing dependencies with bun..."
# Worktrees share Git configuration, so installs and their prepare hooks run one at a time.
# Python holds the lock and never passes it to the install, so a stray child can't keep it.
python3 - "$(git rev-parse --path-format=absolute --git-common-dir)/setup-worktree.lock" <<'PY'
import fcntl
import os
import signal
import subprocess
import sys
import time

lock_seconds = float(os.environ.get("SETUP_LOCK_TIMEOUT_SECONDS", "240"))
install_seconds = float(os.environ.get("SETUP_INSTALL_TIMEOUT_SECONDS", "180"))


def fail(code, message):
    print(f"Error: {message}", file=sys.stderr, flush=True)
    sys.exit(code)


signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
signal.signal(signal.SIGHUP, lambda *_: sys.exit(129))
setup_pid = os.getppid()


def pause():
    # A canceled setup script can't signal this process, so notice that it's gone.
    if os.getppid() != setup_pid:
        sys.exit(143)
    time.sleep(0.1)


lock = open(sys.argv[1], "a")
deadline = time.monotonic() + lock_seconds
waiting = False
while True:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        if time.monotonic() >= deadline:
            fail(
                75,
                f"another worktree setup still holds {sys.argv[1]} after {lock_seconds:g}s. "
                "Dependencies were not installed. Stop that setup, then rerun setup-worktree.sh.",
            )
        if not waiting:
            print("Waiting for another worktree setup to finish...", flush=True)
            waiting = True
        pause()

install = subprocess.Popen(
    ["bun", "install", "--frozen-lockfile"], stdin=subprocess.DEVNULL, start_new_session=True
)
deadline = time.monotonic() + install_seconds
try:
    while (code := install.poll()) is None:
        if time.monotonic() >= deadline:
            fail(
                124,
                f"bun install did not finish within {install_seconds:g}s and was stopped. "
                "If a package.json changed without bun.lock, update and commit both, "
                "then rerun setup-worktree.sh.",
            )
        pause()
finally:
    # Also stops children that outlive the install. macOS reports a finished group as EPERM.
    try:
        os.killpg(install.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    install.wait()
sys.exit(code if code >= 0 else 128 - code)
PY

# Copy a gitignored local-secret/env file from the main worktree into this one. These hold dev
# secrets that are never committed, so a fresh worktree starts without them.
copy_from_main() {
  local rel="$1"
  local src="$MAIN_WORKTREE/$rel"
  local dest="$REPO_ROOT/$rel"

  if [ "$src" = "$dest" ]; then
    echo "Already in main worktree, skipping $rel"
  elif [ -e "$dest" ] || [ -L "$dest" ]; then
    echo "Keeping existing $rel"
  elif [ -f "$src" ]; then
    echo "Copying $rel from main worktree..."
    mkdir -p "$(dirname "$dest")"
    cp "$src" "$dest"
    echo "✓ $rel copied"
  else
    echo "⚠ Warning: $src not found, skipping copy"
  fi
}

copy_from_main ".env.local"
copy_from_main "apps/proxy-consumer/.dev.vars"
copy_from_main "apps/web/.env.local"
copy_from_main "apps/agent-ingest/.dev.vars"
copy_from_main "apps/agent-consumer/.dev.vars"
copy_from_main "packages/sdk-tests/.env"

echo "✓ Worktree setup complete!"
echo "Everyday development: bun run dev:web"
echo "Approved self-contained runs: scripts/dev/local-stack.sh up"
echo "Prerequisites: scripts/dev/local-stack.sh doctor"
