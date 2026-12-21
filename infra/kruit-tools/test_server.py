"""Offline checks for server.py with a stand-in Claude.
Run here: uv run --with-requirements requirements.txt --with pytest pytest -q"""

import asyncio
import json
import time
from types import SimpleNamespace

import pytest
from mcp import Client
from starlette.testclient import TestClient

import server

pytestmark = pytest.mark.anyio

PROFILE = "Senior ML engineer at Acme, 6 years of PyTorch. Based in Berlin."


class FakeClaude:
    """Answers every requirement 'strong' after `delay` seconds and tracks how many calls overlap."""

    def __init__(self, delay=0.05, passage="6 years of PyTorch"):
        self.delay, self.passage, self.inflight, self.peak = delay, passage, 0, 0
        self.messages = self

    async def create(self, **request):
        self.inflight += 1
        self.peak = max(self.peak, self.inflight)
        try:
            await asyncio.sleep(self.delay)
        finally:
            self.inflight -= 1
        schema = request["output_config"]["format"]["schema"]
        ids = schema["properties"]["results"]["items"]["properties"]["id"]["enum"]
        results = [{"id": i, "level": "strong", "confidence": 0.9, "passage": self.passage} for i in ids]
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text=json.dumps({"results": results}))],
            usage=SimpleNamespace(input_tokens=10, output_tokens=5),
        )


@pytest.fixture
def claude(monkeypatch):
    fake = FakeClaude()
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    monkeypatch.setattr(server, "_client", fake)
    return fake


JUDGE_ARGS = {"profile": PROFILE, "requirements": [{"id": "r1", "statement": "PyTorch"}]}


async def call(name, args):
    async with Client(server.server) as client:
        result = await client.call_tool(name, args)
    return result.is_error, result.content[0].text


async def test_lists_the_three_tools():
    async with Client(server.server) as client:
        tools = {t.name: t.input_schema for t in (await client.list_tools()).tools}
    assert set(tools) == {"judge_requirements", "language_check", "flag_missing_company_info"}
    assert set(tools["judge_requirements"]["required"]) == {"profile", "requirements"}
    assert set(tools["language_check"]["required"]) == {"requirement", "rows"}
    assert set(tools["flag_missing_company_info"]["required"]) == {"roleId", "missing"}


async def test_sixteen_parallel_calls_all_return_with_at_most_four_in_flight(claude):
    answers = await asyncio.gather(*(call("judge_requirements", JUDGE_ARGS) for _ in range(16)))
    assert all(not error for error, _ in answers)
    assert claude.peak == 4


async def test_slow_judge_times_out_as_an_error(claude, monkeypatch):
    claude.delay = 5
    monkeypatch.setattr(server, "TIMEOUT_S", 0.2)
    started = time.monotonic()
    error, body = await call("judge_requirements", JUDGE_ARGS)
    assert error and body == "grading unavailable: timeout"
    assert time.monotonic() - started < 1


async def test_made_up_passage_is_blanked(claude):
    claude.passage = "10 years at Google"
    error, body = await call("judge_requirements", JUDGE_ARGS)
    assert not error and json.loads(body)["results"][0]["passage"] == ""


async def test_unparseable_answer_is_an_error(claude, monkeypatch):
    async def garbled(**_):
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text="not json")],
            usage=SimpleNamespace(input_tokens=1, output_tokens=1),
        )

    monkeypatch.setattr(claude, "create", garbled)
    error, body = await call("judge_requirements", JUDGE_ARGS)
    assert error and body == "grading unavailable: unparseable response"


async def test_missing_key_is_an_error_at_once(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setattr(server, "_client", None)
    error, body = await call("language_check", {"requirement": "German", "rows": [{"id": "a", "profile": PROFILE}]})
    assert error and "no API key" in body


async def test_flag_is_saved_and_mailed_once(monkeypatch, tmp_path):
    sent = []
    monkeypatch.setenv("FLAG_DIR", str(tmp_path))
    monkeypatch.setattr(server, "send_mail", lambda subject, body: sent.append(subject))
    args = {"roleId": "role-1", "missing": ["funding", "team size"]}
    assert json.loads((await call("flag_missing_company_info", args))[1]) == {"told": True}
    assert json.loads((await call("flag_missing_company_info", {**args, "missing": ["team size", "funding"]}))[1]) == {
        "told": True
    }
    assert len(sent) == 1 and len(list(tmp_path.iterdir())) == 1


def test_bearer_token_is_required(monkeypatch):
    monkeypatch.setenv("MCP_BEARER_TOKEN", "secret")
    with TestClient(server.build_app()) as http:
        assert http.get("/health").status_code == 200
        assert http.post("/mcp", json={}).status_code == 401
        assert http.post("/mcp", json={}, headers={"authorization": "Bearer wrong"}).status_code == 401
        listed = http.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
            headers={"authorization": "Bearer secret", "accept": "application/json, text/event-stream"},
        )
        assert listed.status_code == 200
