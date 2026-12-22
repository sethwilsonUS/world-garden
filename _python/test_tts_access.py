"""Exercise the deployed HTTP handler against the Next.js signing contract."""

import json
import os
import unittest
from http.client import HTTPConnection
from http.server import HTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import AsyncMock, patch

from _python.tts import handler

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[1] / "test-utils/edge-request.json").read_text()
)
BODY = FIXTURE["body"].encode()
PROOF = json.dumps(FIXTURE["attestation"], separators=(",", ":"))
EDGE = "/api/tts/edge"
ALIAS = "/_python/tts.py"


def post(path=EDGE, *, proof=PROOF, body=BODY, host="speech.example"):
    headers = {
        "Host": host,
        "Content-Type": "application/json",
        "X-Vercel-Protection-Bypass": "preview-fixture",
    }
    if proof is not None:
        headers["X-Curio-TTS-Request"] = proof
    else:
        headers["X-Curio-AI-Cost-Source"] = "featured_podcast"
    with HTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.handle_request)
        thread.start()
        connection = HTTPConnection(*server.server_address, timeout=5)
        try:
            connection.request("POST", path, body, headers)
            response = connection.getresponse()
            return response.status, response.headers, response.read()
        finally:
            connection.close()
            thread.join(timeout=5)


class SpeechAccessTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(
            patch.dict(
                os.environ,
                {"TTS_QUOTA_BYPASS_SECRET": "fixture-only", "VERCEL": "1"},
                clear=True,
            )
        )
        self.clock = self.enterContext(patch("time.time", return_value=1_600_000_001))
        self.speech = self.enterContext(
            patch("_python.tts._generate", AsyncMock(return_value=b"complete"))
        )

    def test_unsigned_calls_are_rejected_at_both_urls(self):
        for path in (EDGE, ALIAS):
            with self.subTest(path=path):
                status, headers, payload = post(path, proof=None)
                self.assertEqual(status, 403)
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertNotIn(BODY, payload)
                self.speech.assert_not_awaited()

    def test_accepts_the_nextjs_signature_for_the_rewritten_endpoint(self):
        for path in (EDGE, ALIAS):
            with self.subTest(path=path):
                status, headers, data = post(path)
                self.assertEqual(status, 200)
                self.assertEqual(data, b"complete")
                self.assertEqual(self.speech.await_args.args[0], "Eärendil 🌿.")
                self.assertNotIn("X-Curio-TTS-Request", headers)
                self.assertNotIn("X-Vercel-Protection-Bypass", headers)

    def test_rejects_outdated_narration_claims_before_synthesis(self):
        with patch.dict(os.environ, {"LOCAL_MODE": "true"}, clear=True):
            for claims in (
                {"provider": "openai"},
                {"voiceId": "en-US-JennyNeural"},
                {"expectedTtsCacheKey": "tts:edge:previous"},
                {"expectedTtsCacheKey": None},
            ):
                with self.subTest(claims=claims):
                    body = json.dumps({"text": "Eärendil.", **claims}).encode()
                    status, _, data = post(body=body, proof=None)
                    self.assertEqual(status, 409)
                    self.assertIn(b"Refresh the page", data)
                    self.speech.assert_not_awaited()

    def test_denies_invalid_or_misdirected_signatures(self):
        for options in (
            {"body": b'{"text":"Different."}'},
            {"host": "other.example"},
            {"path": "/api/tts"},
            {"proof": "malformed"},
            {"proof": "{}"},
            {"proof": json.dumps({**FIXTURE["attestation"], "signature": "0" * 64})},
            {"proof": json.dumps({**FIXTURE["attestation"], "nonce": []})},
        ):
            with self.subTest(options=options):
                self.assertEqual(post(**options)[0], 403)
        self.clock.return_value = 1_600_000_060
        self.assertEqual(post()[0], 403)
        self.speech.assert_not_awaited()

    def test_deployments_fail_closed_without_a_secret_or_with_local_flags(self):
        os.environ["LOCAL_MODE"] = "true"
        os.environ["NEXT_PUBLIC_LOCAL_MODE"] = "true"
        self.assertEqual(post(proof=None)[0], 403)
        del os.environ["TTS_QUOTA_BYPASS_SECRET"]
        self.assertEqual(post()[0], 403)
        self.speech.assert_not_awaited()
