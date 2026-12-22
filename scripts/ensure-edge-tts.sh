#!/usr/bin/env bash
# Prepare the project-owned environment. Never change an external interpreter.
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV_DIR="${EDGE_TTS_VENV_DIR:-$PROJECT_ROOT/.edge-tts-venv}"
PYTHON_PATH="${EDGE_TTS_PYTHON_PATH:-$VENV_DIR/bin/python3}"

if [ -z "${EDGE_TTS_PYTHON_PATH:-}" ]; then
  if [ ! -x "$PYTHON_PATH" ]; then
    version="$(cat "$PROJECT_ROOT/.python-version")"
    python="$(command -v "python$version" || uv python find --system "$version" 2>/dev/null || command -v python3)"
    "$python" -m venv "$VENV_DIR"
  fi

  # Also repair an environment created before the Edge release was pinned.
  "$PYTHON_PATH" -m pip install --disable-pip-version-check --quiet -r "$PROJECT_ROOT/requirements.txt" >&2
fi

exec "$PYTHON_PATH" "$@"
