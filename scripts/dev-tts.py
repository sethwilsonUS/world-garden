#!/usr/bin/env python3
"""Run the Vercel speech handler locally with npm run dev:tts-python."""

import os
import sys
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from _python.tts import EDGE_TTS_VERSION, handler

if __name__ == "__main__":
    # This loopback-only process serves the local Next.js development rewrite.
    os.environ["LOCAL_MODE"] = "true"
    port = int(os.environ.get("TTS_PORT", "3001"))
    with ThreadingHTTPServer(("127.0.0.1", port), handler) as server:
        print(
            f"Edge TTS {EDGE_TTS_VERSION} listening at "
            f"http://127.0.0.1:{server.server_port}/api/tts",
            flush=True,
        )
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
