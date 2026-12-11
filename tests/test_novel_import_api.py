import importlib.util
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient


class NovelImportApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # main.py creates runtime directories on import. Never point it at the real workspace.
        project = Path(__file__).resolve().parents[1]
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        path = Path(temp.name) / "main.py"
        shutil.copyfile(project / "main.py", path)
        spec = importlib.util.spec_from_file_location("novel_import_test_app", path)
        cls.module = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"LLM_MESSAGE_MAX_LENGTH": "2400", "COMFYUI_INSTANCES": "127.0.0.1:8188"}):
            spec.loader.exec_module(cls.module)
        cls.client = TestClient(cls.module.app)
        cls.addClassCleanup(cls.client.close)

    def request(self, result, *, diagnostics=True, message="第2章的虚构正文"):
        requests = []
        real_client = httpx.AsyncClient

        def upstream(request):
            requests.append(json.loads(request.content))
            if isinstance(result, type) and issubclass(result, httpx.HTTPError):
                raise result("", request=request)
            return httpx.Response(result[0], json=result[1], headers=result[2] if len(result) > 2 else {})

        def mock_client(**kwargs):
            return real_client(transport=httpx.MockTransport(upstream), **kwargs)

        with (
            patch.object(self.module, "resolve_chat_provider", return_value=("https://model.invalid/v1", {}, "test-model")),
            patch.object(self.module, "get_api_provider", return_value={"id": "test", "protocol": "openai"}),
            patch.object(self.module.httpx, "AsyncClient", side_effect=mock_client),
        ):
            payload = {"message": message, "system_prompt": "只返回 JSON", "provider": "test", "model": "test-model"}
            if diagnostics:
                payload["diagnostics"] = diagnostics
            response = self.client.post("/api/canvas-llm", json=payload)
        return response, requests

    def test_distinguishes_the_reported_timeout_and_gateway_failures_without_echoing_body(self):
        cases = [
            (httpx.ReadTimeout, 502, "upstream_read_timeout", None),
            ((520, {"title": "Error 520", "retry_after": 60, "detail": "PRIVATE_CHAPTER"}), 520, "upstream_gateway_error", 60),
            ((524, {"error": {"message": "PRIVATE_CHAPTER", "code": "bad_response_status_code"}}), 524, "upstream_gateway_timeout", None),
            ((200, {"code": 200, "data": {"code": 524, "error": {"retry_after": 60, "message": "PRIVATE_CHAPTER"}}}), 524, "upstream_gateway_timeout", 60),
        ]
        for upstream, status, code, wait in cases:
            with self.subTest(code=code):
                response, requests = self.request(upstream)
                self.assertEqual(response.status_code, status)
                detail = response.json()["detail"]
                self.assertIsInstance(detail, dict)
                self.assertEqual(detail["code"], code)
                self.assertEqual(detail["diagnostics"]["model"], "test-model")
                self.assertEqual(detail["diagnostics"]["provider"], "test")
                self.assertEqual(detail.get("retry_after"), wait)
                self.assertNotIn("PRIVATE_CHAPTER", response.text)
                self.assertEqual(len(requests), 1)

    def test_distinguishes_transient_rate_limit_from_quota_and_context_limit(self):
        cases = [
            ((429, {"error": {"code": "rate_limit_exceeded"}}, {"Retry-After": "2"}), 429, "upstream_rate_limit"),
            ((429, {"error": {"type": "insufficient_quota"}}, {"Retry-After": "2"}), 429, "upstream_quota"),
            ((400, {"error": {"code": "context_length_exceeded"}}), 400, "upstream_context_limit"),
            ((200, {"code": 429, "data": {"error": {"message": "Insufficient quota"}}}), 429, "upstream_quota"),
        ]
        for upstream, status, code in cases:
            with self.subTest(code=code):
                response, _ = self.request(upstream)
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.json()["detail"]["code"], code)

    def test_detects_truncation_and_keeps_default_llm_response_unchanged(self):
        usage = {"completion_tokens": 99, "prompt_tokens": 101, "total_tokens": 200}
        text = '{"shots":[{"id":'
        upstream = (200, {"code": 200, "data": {"choices": [{"finish_reason": "length", "message": {"content": text}}], "usage": usage}})
        response, upstream_requests = self.request(upstream)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["diagnostics"]["finish_reason"], "length")
        self.assertEqual(response.json()["diagnostics"]["output_chars"], len(text))
        self.assertEqual(response.json()["raw_usage"], usage)
        self.assertEqual(sorted(upstream_requests[0]), ["messages", "model"])
        legacy, _ = self.request(upstream, diagnostics=False)
        self.assertEqual(legacy.json(), {"text": text, "model": "test-model", "raw_usage": usage})

    def test_exposes_configured_local_limit_and_rejects_excess_without_upstream_call(self):
        self.assertEqual(self.client.get("/api/novel-import/limits").json(), {"max_message_chars": 2400})
        response, requests = self.request((200, {}), message="PRIVATE_CHAPTER" + "字" * 2400)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["detail"]["code"], "local_length_limit")
        self.assertEqual(response.json()["detail"]["max_message_chars"], 2400)
        self.assertNotIn("PRIVATE_CHAPTER", response.text)
        self.assertEqual(requests, [])
        legacy, _ = self.request((200, {}), diagnostics=False, message="字" * 2401)
        self.assertIsInstance(legacy.json()["detail"], str)

    def test_opt_in_validation_never_echoes_input_even_when_the_flag_needs_coercion(self):
        response, requests = self.request((200, {}), diagnostics="true", message="PRIVATE_CHAPTER" + "字" * 2400)
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("PRIVATE_CHAPTER", response.text)
        self.assertEqual(response.json()["detail"]["code"], "local_length_limit")
        self.assertEqual(requests, [])
