"""Vercel Python serverless function for Edge TTS audio generation.

Deployed via vercel.json builds+routes config. Lives outside api/ to avoid
a known Vercel bug (vercel/vercel#12676) where Python files in api/ break
dynamic Next.js app routes. The /api/tts/edge route is mapped here by
vercel.json. The development server imports this handler, and local
Next.js invokes the same generator via python -m _python.tts.
"""

import asyncio
import hmac
import json
import logging
import os
import socket
import sys
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path

import aiohttp
import edge_tts

logger = logging.getLogger(__name__)

DEFAULT_VOICE = "en-US-AriaNeural"
EDGE_TTS_VERSION = edge_tts.__version__
REQUIREMENTS = Path(__file__).resolve().parents[1] / "requirements.txt"
if f"edge-tts=={EDGE_TTS_VERSION}" not in REQUIREMENTS.read_text().splitlines():
    raise RuntimeError(
        f"Unexpected edge-tts version {EDGE_TTS_VERSION}. "
        "Run python -m pip install -r requirements.txt in the Edge environment."
    )

AUDIO_HEADERS = {
    "Content-Type": "audio/mpeg",
    "Cache-Control": "no-store",
    "X-Curio-Edge-TTS-Version": EDGE_TTS_VERSION,
    "X-Curio-TTS-Provider": "edge",
    "X-Curio-TTS-Model": "edge-tts",
    "X-Curio-TTS-Voice": DEFAULT_VOICE,
    "X-Curio-TTS-Prompt-Version": "edge-default",
    "X-Curio-TTS-Norm-Version": "ttsNorm:3",
    "X-Curio-TTS-Cache-Key": f"tts:edge:edge-tts:{DEFAULT_VOICE}:edge-default:ttsNorm:3",
}
NARRATION_CLAIMS = {
    "provider": AUDIO_HEADERS["X-Curio-TTS-Provider"],
    "voiceId": DEFAULT_VOICE,
    "expectedTtsCacheKey": AUDIO_HEADERS["X-Curio-TTS-Cache-Key"],
}
MAX_CODE_UNITS = 4096
MAX_BODY_BYTES = 32 * 1024  # Room for JSON including six-byte Unicode escapes.
DEFAULT_MAX_WORDS_PER_REQUEST = 800
# The requested MPEG-2 Layer III format is 24 kHz mono at 48 kbps.
# Each frame contains 576 samples (24 ms), so every frame is 144 bytes.
MP3_FRAME_BYTES = 144
MAX_AUDIO_BYTES = 4 * 1024 * 1024


def _normalize_tts_text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _positive_int(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if value > 0 else default


def _validate_text(body: object) -> str:
    if not isinstance(body, dict):
        raise TypeError("Invalid JSON body")
    text = _normalize_tts_text(body.get("text"))
    if not text:
        raise ValueError("Text is too short to generate audio")
    if len(text.encode("utf-16-le")) > 2 * MAX_CODE_UNITS:
        raise ValueError(f"Text exceeds {MAX_CODE_UNITS} UTF-16 code units")
    limit_name = (
        "TTS_MAX_WORDS_PER_REQUEST"
        if "TTS_MAX_WORDS_PER_REQUEST" in os.environ
        else "NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST"
    )
    max_words = _positive_int(limit_name, DEFAULT_MAX_WORDS_PER_REQUEST)
    if len(text.split()) > max_words:
        raise ValueError(f"Text exceeds {max_words} words")
    return text


async def _generate(text: str, connection=None) -> bytes:
    # Leave room for startup and the transfer to the caller. One deadline
    # includes all WebSocket turns, the backoff and any fresh attempt.
    budget_ms = min(
        _positive_int("EDGE_TTS_TIMEOUT_MS", 55_000),
        _positive_int("TTS_UPSTREAM_TIMEOUT_MS", 60_000),
        _positive_int("NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS", 65_000),
    )
    loop = asyncio.get_running_loop()
    budget_seconds = budget_ms * 0.9 / 1000
    task = asyncio.create_task(_synthesize(text, loop.time() + budget_seconds))
    watching = False

    def client_readable():
        # The POST body has already been consumed. EOF means the caller left.
        loop.remove_reader(connection)
        try:
            if not connection.recv(1, socket.MSG_PEEK):
                task.cancel()
        except OSError:
            task.cancel()

    if isinstance(connection, socket.socket):
        try:
            loop.add_reader(connection, client_readable)
            watching = True
        except NotImplementedError:
            pass  # Windows ProactorEventLoop has no socket reader callbacks.
    try:
        return await asyncio.wait_for(task, timeout=budget_seconds)
    finally:
        if watching:
            loop.remove_reader(connection)


async def _synthesize(text: str, deadline: float) -> bytes:
    try:
        return await _read_turns(text, deadline)
    except (
        TimeoutError,
        edge_tts.exceptions.ConnectionClosedBeforeAudio,
        edge_tts.exceptions.IncompleteAudio,
        edge_tts.exceptions.WebSocketError,
        aiohttp.ClientConnectionError,
        aiohttp.ClientPayloadError,
    ):
        await asyncio.sleep(0.25)
        return await _read_turns(text, deadline)


async def _read_turns(text: str, deadline: float) -> bytes:
    # The whole bounded request has one retry. Disable the package's two
    # pre-audio retries per turn. Its single 403 clock refresh still applies.
    remaining = deadline - asyncio.get_running_loop().time()
    if remaining <= 0:
        raise TimeoutError
    # edge-tts accepts whole seconds. Bound idle sockets so a stalled peer
    # leaves room for recovery. The outer deadline also covers shorter budgets.
    communicate = edge_tts.Communicate(
        text,
        DEFAULT_VOICE,
        max_retries=0,
        connect_timeout=max(1, min(10, int(remaining / 3))),
        receive_timeout=max(1, min(12, int(remaining / 2))),
    )
    data = bytearray()
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            if len(data) + len(chunk["data"]) > MAX_AUDIO_BYTES:
                raise ValueError("Edge audio exceeds the response limit")
            data.extend(chunk["data"])

    # Exhausting stream() checks turn.end even when the last packet happened
    # to end on a frame boundary. Also reject malformed or short MP3 frames.
    if len(data) < 2 * MP3_FRAME_BYTES or len(data) % MP3_FRAME_BYTES:
        raise ValueError("Incomplete Edge MP3")
    for i in range(0, len(data), MP3_FRAME_BYTES):
        if (
            data[i : i + 2] != b"\xff\xf3"
            or data[i + 2] & 0xFE != 0x64
            or data[i + 3] & 0xC0 != 0xC0
        ):
            raise ValueError("Invalid Edge MP3")
    return bytes(data)


def _audio_headers(audio: bytes) -> dict[str, str]:
    # Next and some proxies replace Content-Length with chunked encoding.
    return {
        **AUDIO_HEADERS,
        "Content-Length": str(len(audio)),
        "X-Curio-TTS-Audio-Bytes": str(len(audio)),
    }


def _is_local_speech() -> bool:
    return (
        os.getenv("LOCAL_MODE") == "true"
        and not os.getenv("VERCEL")
        and not os.getenv("VERCEL_ENV")
    )


def _verified_speech(path: str, headers, raw: bytes) -> bool:
    """Verify the exact wire body against lib/tts-request-attestation.ts."""
    secret = os.getenv("TTS_QUOTA_BYPASS_SECRET", "").strip()
    proof = headers.get("X-Curio-TTS-Request", "")
    host = headers.get("Host", "").lower()
    if (
        not secret
        or not host
        or not proof
        or len(proof) > 1000
        or path not in ("/api/tts/edge", "/_python/tts.py")
    ):
        return False
    try:
        data = json.loads(proof)
        if not isinstance(data, dict) or set(data) != {
            "issuedAt",
            "expiresAt",
            "nonce",
            "signature",
        }:
            return False
        issued = data["issuedAt"]
        expires = data["expiresAt"]
        nonce = data["nonce"]
        signature = data["signature"]
        now = int(time.time() * 1000)
        if (
            type(issued) is not int
            or type(expires) is not int
            or not 0 < expires - issued <= 300_000
            or issued > now + 30_000
            or expires <= now
            or not isinstance(nonce, str)
            or not 0 < len(nonce) <= 200
            or not isinstance(signature, str)
            or len(signature) != 64
            or not signature.isascii()
        ):
            return False
        # Vercel rewrites the public Edge endpoint to the Python file.
        url = f"https://{host}/api/tts/edge"
        payload = [
            "POST",
            url,
            raw.decode("utf-8"),
            headers.get("X-Curio-AI-Cost-Source"),
        ]
        message = json.dumps(
            [1, "tts:generate", issued, expires, nonce, payload],
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode()
        expected = hmac.digest(secret.encode(), message, "sha256").hex()
        return hmac.compare_digest(expected, signature)
    except (ValueError, RecursionError):
        return False


class handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= MAX_BODY_BYTES:
                raise ValueError("Invalid body length")
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("Incomplete request")
            if not _is_local_speech() and not _verified_speech(
                self.path, self.headers, raw
            ):
                self._json(403, {"error": "A verified speech request is required."})
                return
            body = json.loads(raw)
        except (ValueError, RecursionError):
            self._json(400, {"error": "Invalid JSON body"})
            return

        try:
            text = _validate_text(body)
        except UnicodeError:
            self._json(400, {"error": "Invalid Unicode text"})
            return
        except (TypeError, ValueError) as exc:
            self._json(400, {"error": str(exc)})
            return
        strict = self.headers.get("X-Curio-AI-Cost-Source") == "trending_podcast"
        if any(
            (strict or key in body) and body.get(key) != value
            for key, value in NARRATION_CLAIMS.items()
        ):
            self._json(
                409, {"error": "The narrator changed. Refresh the page to listen."}
            )
            return

        try:
            audio = asyncio.run(_generate(text, self.connection))
        except asyncio.CancelledError:
            return
        except TimeoutError:
            self._json(504, {"error": "Edge TTS generation timed out"})
            return
        except Exception as exc:  # noqa: BLE001 - redact all provider error details.
            logger.warning("Edge TTS generation failed (%s)", type(exc).__name__)
            self._json(502, {"error": "Edge TTS generation failed"})
            return

        self.send_response(200)
        for key, value in _audio_headers(audio).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(audio)

    def _json(self, status: int, data: dict) -> None:
        payload = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


if __name__ == "__main__":
    # A single JSON header line frames the MP3 on stdout. This gives the
    # subprocess caller the same content length and identity as HTTP.
    try:
        request = json.loads(sys.stdin.buffer.read(MAX_BODY_BYTES + 1))
        audio = asyncio.run(_generate(_validate_text(request)))
    except TimeoutError:
        sys.exit(124)
    except Exception as exc:  # noqa: BLE001 - never print the private input.
        sys.exit(type(exc).__name__)
    sys.stdout.buffer.write(json.dumps(_audio_headers(audio)).encode() + b"\n")
    sys.stdout.buffer.write(audio)
