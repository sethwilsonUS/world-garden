"""Exercise the real Edge client against interrupted WebSocket turns."""

import asyncio
import json
import unittest
from http.client import HTTPConnection
from http.server import HTTPServer
from threading import Thread
from unittest.mock import ANY, AsyncMock, patch

from aiohttp import ClientSession, WSMessage, WSMsgType

from _python.tts import handler

# Edge returns raw MPEG-2 Layer III, 24 kHz mono at 48 kbps.
SILENCE = bytes.fromhex("ff f3 64 c4") + bytes(140)
TURN_END = WSMessage(WSMsgType.TEXT, "Path:turn.end\r\n\r\n", "")


def audio(data: bytes) -> WSMessage:
    header = b"X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n"
    payload = len(header).to_bytes(2, "big") + header + data
    return WSMessage(WSMsgType.BINARY, payload, "")


def turn(*messages: WSMessage) -> AsyncMock:
    ws = AsyncMock()
    ws.__aenter__.return_value = ws
    ws.__aiter__.return_value = messages
    ws.close_code = 1006
    return ws


def post(**body):
    with HTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.handle_request)
        thread.start()
        connection = HTTPConnection(*server.server_address, timeout=5)
        try:
            connection.request("POST", "/api/tts", json.dumps(body))
            response = connection.getresponse()
            return response.status, response.headers, response.read()
        finally:
            connection.close()
            thread.join(timeout=5)


@patch.dict("os.environ", {"LOCAL_MODE": "true", "VERCEL": "", "VERCEL_ENV": ""})
class EdgeSpeechTests(unittest.TestCase):
    def test_discards_every_byte_from_incomplete_attempt(self):
        interrupted = turn(audio(SILENCE))
        complete = turn(audio(SILENCE), audio(SILENCE), TURN_END)
        with patch.object(
            ClientSession, "ws_connect", side_effect=[interrupted, complete]
        ):
            status, _, data = post(text="Silver lanterns.")
        self.assertEqual(status, 200)
        self.assertEqual(data, SILENCE * 2)

    def test_pre_audio_retries_do_not_multiply_on_exhaustion(self):
        with patch.object(
            ClientSession,
            "ws_connect",
            side_effect=[
                turn(),
                turn(),
                turn(audio(SILENCE * 2), TURN_END),
            ],
        ) as connect:
            status, _, data = post(text="Silver lanterns.")
        self.assertEqual(status, 502)
        self.assertNotIn(SILENCE, data)
        self.assertEqual(connect.call_count, 2)

    def test_rejects_invalid_or_truncated_frames_even_after_turn_end(self):
        invalid = (
            b"<html>service unavailable</html>",
            SILENCE + SILENCE[:-1],
            SILENCE + bytes(144) + SILENCE,
        )
        for data in invalid:
            with (
                self.subTest(length=len(data)),
                patch.object(
                    ClientSession,
                    "ws_connect",
                    return_value=turn(audio(data), TURN_END),
                ),
            ):
                status, _, body = post(text="Silver lanterns.")
                self.assertEqual(status, 502)
                self.assertNotIn(data, body)

    def test_long_readings_get_one_wall_deadline_without_longer_socket_waits(self):
        def ws_connect(session, _url, *, timeout, **_kwargs):
            self.assertEqual(session.timeout.sock_connect, 10)
            self.assertEqual(timeout.ws_receive, 12)
            return turn(audio(SILENCE * 2), TURN_END)

        with (
            patch.dict("os.environ", {"LOCAL_MODE": "true"}, clear=True),
            patch.object(ClientSession, "ws_connect", ws_connect),
            patch.object(asyncio, "wait_for", wraps=asyncio.wait_for) as wait,
        ):
            status, _, _ = post(text="Roads " * 650)
        self.assertEqual(status, 200)
        wait.assert_awaited_once_with(ANY, timeout=49.5)

    def test_stalled_socket_leaves_time_for_one_fresh_attempt(self):
        for phase in ("connect", "receive"):
            attempts = 0

            def ws_connect(session, _url, *, timeout, phase=phase, **_kwargs):
                nonlocal attempts
                attempts += 1
                if attempts > 1:
                    return turn(audio(SILENCE * 2), TURN_END)

                # Simulate a peer that never responds, using the timeouts
                # the installed Edge client actually passed to aiohttp.
                async def no_connection():
                    await asyncio.wait_for(
                        asyncio.Event().wait(), session.timeout.sock_connect
                    )

                async def no_more_audio():
                    yield audio(SILENCE)
                    await asyncio.wait_for(asyncio.Event().wait(), timeout.ws_receive)

                stalled = turn()
                if phase == "connect":
                    stalled.__aenter__.side_effect = no_connection
                else:
                    stalled.__aiter__.side_effect = no_more_audio
                return stalled

            with (
                self.subTest(phase=phase),
                patch.dict("os.environ", {"EDGE_TTS_TIMEOUT_MS": "2200"}),
                patch.object(ClientSession, "ws_connect", ws_connect),
            ):
                status, _, data = post(text="Silver lanterns.")
                self.assertEqual(status, 200)
                self.assertEqual(data, SILENCE * 2)
                self.assertEqual(attempts, 2)

    def test_deadline_expires_before_second_attempt_after_partial_audio(self):
        with (
            patch.dict("os.environ", {"TTS_UPSTREAM_TIMEOUT_MS": "100"}),
            patch.object(
                ClientSession,
                "ws_connect",
                side_effect=[turn(audio(SILENCE)), turn(audio(SILENCE * 2), TURN_END)],
            ) as connect,
        ):
            status, _, data = post(text="Silver lanterns.")
        self.assertEqual(status, 504)
        self.assertNotIn(SILENCE, data)
        self.assertEqual(connect.call_count, 1)

    def test_interrupted_transfer_gets_only_one_fresh_attempt(self):
        interrupted = WSMessage(WSMsgType.ERROR, "socket closed", "")
        with patch.object(
            ClientSession,
            "ws_connect",
            side_effect=[
                turn(audio(SILENCE), interrupted),
                turn(audio(SILENCE)),
                turn(audio(SILENCE * 2), TURN_END),
            ],
        ) as connect:
            status, _, body = post(text="Silver lanterns.")
        self.assertEqual(status, 502)
        self.assertNotIn(SILENCE, body)
        self.assertEqual(connect.call_count, 2)

    def test_closed_client_cancels_pending_retry(self):
        from threading import Event

        started = Event()
        dropped = turn(audio(SILENCE))
        dropped.__aexit__.side_effect = lambda *_: started.set()
        with (
            HTTPServer(("127.0.0.1", 0), handler) as server,
            patch.object(
                ClientSession,
                "ws_connect",
                side_effect=[dropped, turn(audio(SILENCE * 2), TURN_END)],
            ) as connect,
        ):
            thread = Thread(target=server.handle_request)
            thread.start()
            connection = HTTPConnection(*server.server_address, timeout=2)
            connection.request(
                "POST", "/api/tts", json.dumps({"text": "Silver lanterns."})
            )
            self.assertTrue(started.wait(2))
            connection.close()
            thread.join(timeout=2)
            self.assertFalse(thread.is_alive())
            self.assertEqual(connect.call_count, 1)

    def test_rejects_stale_voice_before_synthesis(self):
        with patch.object(
            ClientSession, "ws_connect", return_value=turn(audio(SILENCE * 2), TURN_END)
        ) as connect:
            status, _, data = post(text="Silver lanterns.", voiceId="en-US-GuyNeural")
        self.assertEqual(status, 409)
        self.assertIn("refresh", json.loads(data)["error"].lower())
        connect.assert_not_called()

    def test_success_identifies_the_actual_voice_and_installed_release(self):
        from importlib.metadata import version

        complete = turn(audio(SILENCE * 2), TURN_END)
        with patch.object(ClientSession, "ws_connect", side_effect=[turn(), complete]):
            status, headers, _ = post(text="Silver lanterns.")
        self.assertEqual(status, 200)
        self.assertIn("AriaNeural", complete.send_str.await_args.args[0])
        self.assertEqual(headers["X-Curio-TTS-Audio-Bytes"], "288")
        self.assertEqual(headers["X-Curio-TTS-Voice"], "en-US-AriaNeural")
        self.assertEqual(headers["X-Curio-TTS-Provider"], "edge")
        self.assertEqual(headers["X-Curio-TTS-Model"], "edge-tts")
        self.assertEqual(headers["X-Curio-TTS-Prompt-Version"], "edge-default")
        self.assertEqual(headers["X-Curio-TTS-Norm-Version"], "ttsNorm:3")
        self.assertEqual(
            headers["X-Curio-TTS-Cache-Key"],
            "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
        )
        self.assertEqual(headers["X-Curio-Edge-TTS-Version"], version("edge-tts"))

    def test_rejects_old_package_at_startup(self):
        import subprocess
        import sys

        result = subprocess.run(
            [
                sys.executable,
                "-c",
                "import edge_tts; edge_tts.__version__ = '7.3.1'; import _python.tts",
            ],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("requirements.txt", result.stderr)

    def test_enforces_word_and_utf16_limits_before_contacting_edge(self):
        # Each 4,096-byte WebSocket turn is separate from the app's UTF-16 limit.
        for limit, over, turns in [
            ("word " * 799 + "word", "word " * 800 + "word", 1),
            ("🌿" * 2048, "🌿" * 2048 + "a", 2),
        ]:
            with (
                self.subTest(length=len(limit)),
                patch.object(
                    ClientSession,
                    "ws_connect",
                    side_effect=[
                        turn(audio(SILENCE * 2), TURN_END) for _ in range(turns)
                    ],
                ) as connect,
            ):
                self.assertEqual(post(text=limit)[0], 200)
                self.assertEqual(post(text=over)[0], 400)
                self.assertEqual(connect.call_count, turns)

    def test_empty_stream_with_normal_turn_end_fails_without_retry(self):
        with patch.object(
            ClientSession, "ws_connect", return_value=turn(TURN_END)
        ) as connect:
            status, _, data = post(text="Silver lanterns.")
        self.assertEqual(status, 502)
        self.assertIn("error", json.loads(data))
        self.assertEqual(connect.call_count, 1)
