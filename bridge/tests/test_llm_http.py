"""Exercise the real env-mode HTTP clients against a local, deterministic provider."""

from __future__ import annotations

import json
import threading
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest

LABEL = '{"phase":"understand","action":"code_reading"}'
JUDGMENT = '{"where":"CLAUDE.md","fix":"check x","also":"","confidence":"high"}'


@pytest.fixture
def endpoint(monkeypatch, tmp_path, no_llm_env):
    calls, responses = [], deque()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append({"path": self.path, "headers": dict(self.headers), "body": request})
            status, text, *extra = responses.popleft() if responses else (200, "local answer")
            payload = ({"content": [{"type": "text", "text": text}]} if self.path.endswith("/messages")
                       else {"choices": [{"message": {"content": text}}]})
            if extra:
                payload["usage"] = extra[0]
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.chdir(tmp_path)  # an ambient .env must never send a test to a real endpoint
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    base = f"http://127.0.0.1:{server.server_port}/v1"
    for prefix in ("ANALYZE", "LABEL"):
        monkeypatch.setenv(f"{prefix}_BASE_URL", base)
        monkeypatch.setenv(f"{prefix}_API_KEY", f"test-{prefix.lower()}-key")
        monkeypatch.setenv(f"{prefix}_MODEL", f"local-{prefix.lower()}")
        monkeypatch.setenv(f"{prefix}_PROVIDER", "openai")
    yield SimpleNamespace(calls=calls, responses=responses, base=base)
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
def test_ask_real_http_roundtrip_keeps_history_and_redacts_question(provider, endpoint, monkeypatch,
                                                                  fixture_session, tmp_path, run_cli):
    monkeypatch.setenv("ANALYZE_PROVIDER", provider)
    secret = "sk-ant-abcdefghijklmnopqrstuvwxyz0123"
    artifacts = tmp_path / "artifacts"
    args = ["ask", "--transcript", str(fixture_session), "--artifacts", str(artifacts)]
    endpoint.responses.extend([(200, "first answer"), (200, "second answer")])
    code, first = run_cli([*args, "--question", f"Explain failure with {secret}"])
    assert code == 0 and first["reply"] == "first answer"
    code, second = run_cli([*args, "--question", "What changed?"])
    assert code == 0 and second["reply"] == "second answer"
    assert len(endpoint.calls) == 2
    request = endpoint.calls[-1]
    assert request["path"] == ("/v1/messages" if provider == "anthropic" else "/v1/chat/completions")
    assert request["body"]["model"] == "local-analyze"
    headers = {name.lower(): value for name, value in request["headers"].items()}
    assert headers.get("x-api-key") == "test-analyze-key" if provider == "anthropic" else (
        headers.get("authorization") == "Bearer test-analyze-key")
    messages = request["body"]["messages"]
    assert messages[-2:] == [{"role": "assistant", "content": "first answer"},
                            {"role": "user", "content": "What changed?"}]
    assert "[REDACTED]" in json.dumps(messages) and secret not in json.dumps(endpoint.calls)
    history = json.loads(Path(second["history_path"]).read_text())["history"]
    assert len(history) == 4 and history[-1]["content"] == "second answer"
    assert first["thread"] == {"turn": 1, "prior_turns": 0, "mode": "continue"}
    assert "Turn 2" in second["thread_text"] and "/obs analyze --new" in second["thread_text"]


def test_fixes_real_http_parses_judgment(endpoint, fixture_session, tmp_path, run_cli):
    endpoint.responses.append((200, JUDGMENT))
    code, result = run_cli(["fixes", "--transcript", str(fixture_session), "--artifacts", str(tmp_path / "artifacts"),
                            "--limit", "1"])
    assert code == 0 and result["errors"] == []
    assert result["issues"][0]["judgment"]["fix"] == "check x"
    assert len(endpoint.calls) == 1 and endpoint.calls[0]["body"]["model"] == "local-analyze"


@pytest.mark.parametrize("provider", ["openai", "anthropic", " 'ANTHROPIC' # use messages "])
def test_label_real_http_uses_label_settings_and_retries_within_step_cap(provider, endpoint, monkeypatch,
                                                                       fixture_session, tmp_path, run_cli):
    monkeypatch.setenv("LABEL_PROVIDER", provider)
    # Exhaust the first step's retry, then classify the second. A retry must not consume the second step.
    endpoint.responses.extend([(500, "provider body must stay private"), (500, "provider body must stay private"),
                               (200, LABEL)])
    code, result = run_cli(["label", "--transcript", str(fixture_session), "--artifacts", str(tmp_path / "artifacts"),
                            "--max-steps", "2", "--assistant-only"])
    assert code == 0 and result["errors"] == ["prompt 0: HTTPError"]
    assert result["summary"]["classified"] == 1 and len(endpoint.calls) == 3
    expected = "/v1/chat/completions" if provider == "openai" else "/v1/messages"
    assert all(call["path"] == expected and call["body"]["model"] == "local-label" for call in endpoint.calls)
    assert endpoint.calls[0]["body"] == endpoint.calls[1]["body"]
    assert endpoint.calls[1]["body"] != endpoint.calls[2]["body"]
    assert "provider body must stay private" not in json.dumps(result)
    sidecar = json.loads(Path(result["path"]).read_text())
    assert {step["role"] for step in sidecar["steps"]} == {"assistant"}
    assert sum(step["label_source"] == "llm" for step in sidecar["steps"]) == 1


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
@pytest.mark.parametrize(("status", "cap", "attempts"), [(500, 1, 2), (401, 1, 2), (401, 50, 6)])
def test_label_http_abort_is_structured_private_and_preserves_previous_output(provider, status, cap, attempts,
                                                                            endpoint, monkeypatch, fixture_session,
                                                                            tmp_path, run_cli):
    monkeypatch.setenv("LABEL_PROVIDER", provider)
    monkeypatch.setattr("agent_trajviz.labeling.labeler.time.sleep", lambda _seconds: None)
    private = "Provider body must stay private, including sk-sensitive-test"
    endpoint.responses.extend([(status, private)] * attempts)
    sidecar = tmp_path / "labels.json"
    previous = b"Keep previous labels"
    sidecar.write_bytes(previous)
    code, result = run_cli(["label", "--transcript", str(fixture_session), "--artifacts", str(tmp_path / "artifacts"),
                            "--max-steps", str(cap), "--out", str(sidecar)])
    assert code == 1 and result["error"]["code"] == "labeling_failed"
    assert "HTTPError" in result["error"]["message"] or "HTTP 401" in result["error"]["message"]
    assert len(endpoint.calls) == attempts and sidecar.read_bytes() == previous
    assert private not in json.dumps(result)
    assert not list(tmp_path.glob(".trajviz-obs-*"))


def test_ask_http_error_is_safe_and_does_not_advance_thread(endpoint, fixture_session, tmp_path, run_cli):
    endpoint.responses.append((401, "response includes a pretend credential: sk-sensitive"))
    code, result = run_cli(["ask", "--transcript", str(fixture_session), "--artifacts", str(tmp_path / "artifacts"),
                            "--question", "Why?"])
    assert code == 0 and "HTTP 401" in result["reply"]
    assert "sk-sensitive" not in json.dumps(result)
    assert result["history_path"] is None and "No turn saved" in result["thread_text"]
    assert "error" in result and not (tmp_path / "artifacts/analyze.json").exists()


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
def test_label_generation_settings_reach_real_provider_requests(provider, endpoint, monkeypatch, fixture_session,
                                                               tmp_path, run_cli):
    monkeypatch.setenv("LABEL_PROVIDER", provider)
    monkeypatch.setenv("LABEL_MAX_TOKENS", "321")
    monkeypatch.setenv("LABEL_TEMPERATURE", "0.17")
    common = ["label", "--transcript", str(fixture_session), "--artifacts", str(tmp_path / "artifacts"),
              "--max-steps", "1", "--assistant-only"]
    endpoint.responses.extend([(200, LABEL), (200, LABEL)])
    code, first = run_cli(common)
    assert code == 0 and first["summary"]["classified"] == 1
    assert endpoint.calls[-1]["body"]["max_tokens"] == 321
    assert endpoint.calls[-1]["body"]["temperature"] == 0.17
    code, second = run_cli([*common, "--max-tokens", "222", "--temperature", "0.37"])
    assert code == 0 and second["summary"]["classified"] == 1
    assert endpoint.calls[-1]["body"]["max_tokens"] == 222
    assert endpoint.calls[-1]["body"]["temperature"] == 0.37


@pytest.mark.parametrize("feature", ["analyze", "fixes", "label"])
@pytest.mark.parametrize("provider", ["openai", "anthropic"])
def test_reviewed_env_plan_on_frozen_session_with_measured_usage(
        feature, provider, endpoint, monkeypatch, fixture_session, tmp_path, run_cli, capsys):
    from requests import post

    prefix = "LABEL" if feature == "label" else "ANALYZE"
    monkeypatch.setenv(f"{prefix}_PROVIDER", provider)
    session = tmp_path / "live-session.jsonl"
    session.write_bytes(fixture_session.read_bytes())
    directory = tmp_path / "a project"
    base = ["--transcript", str(session), "--artifacts", str(directory), "--kind", "current"]
    if feature == "label":
        base += ["--max-steps", "2", "--model", "other-label-model"]
    if feature == "fixes":
        base += ["--limit", "1"]
    code, plan = run_cli(["llm-prompt", "--env-plan", "--feature", feature, *base])
    assert code == 0, plan
    assert plan["env_model"] == ("other-label-model" if feature == "label" else "local-analyze")
    assert endpoint.base not in json.dumps(plan) and "test-analyze-key" not in json.dumps(plan)
    session.unlink()  # use only the trajectory the user reviewed
    count = 2 if feature == "label" else 1
    assert plan["plan"]["calls"] == count
    usage = ({"prompt_tokens": 1000, "completion_tokens": 11, "prompt_tokens_details": {"cached_tokens": 900}}
             if provider == "openai" else {"input_tokens": 30, "cache_read_input_tokens": 900,
                                           "cache_creation_input_tokens": 70, "output_tokens": 11})
    reply = {"analyze": "New answer", "fixes": JUDGMENT, "label": LABEL}[feature]
    endpoint.responses.extend([(200, reply, usage)] * count)
    code, doc = run_cli(["ask" if feature == "analyze" else feature, *base, "--plan-hash", plan["hash"]])
    assert code == 0, doc
    assert len(endpoint.calls) == count
    assert doc["usage"] == {"input_tokens": 1000 * count, "output_tokens": 11 * count,
                             "reported": count, "attempts": count}
    assert f"{1000 * count:,} input" in doc["usage_text"] and "partial" not in doc["usage_text"]
    stderr = capsys.readouterr().err
    assert [line for line in stderr.splitlines() if line.startswith("obs-model: ")] == [
        f"obs-model: {feature} {i}/{count}" for i in range(1, count + 1)]
    if feature == "label":
        assert "Preloaded for /obs dashboard" in doc["text"]
        assert doc["labels_command"] == "/obs labels " + json.dumps(str(directory / "labels.json"), ensure_ascii=False)
        assert doc["labels_command"] in doc["text"] and "\n\nPreloaded" in doc["text"]
        assert endpoint.calls[0]["body"]["model"] == plan["env_model"]
    if feature == "analyze":
        assert plan["thread_text"] == doc["thread_text"] and doc["reply"] == reply
    import requests

    assert requests.post is post


def test_label_usage_distinguishes_retries_and_partial_measurements(endpoint, fixture_session, tmp_path, run_cli, capsys):
    base = ["--transcript", str(fixture_session), "--artifacts", str(tmp_path), "--max-steps", "2",
            "--out", str(tmp_path / 'phase labels.json')]
    _, plan = run_cli(["llm-prompt", "--env-plan", "--feature", "label", *base])
    endpoint.responses.extend([(500, "no"), (200, LABEL, {"prompt_tokens": 13, "completion_tokens": 4}),
                               (200, LABEL, {"prompt_tokens": True, "completion_tokens": -2})])
    code, result = run_cli(["label", *base, "--plan-hash", plan["hash"]])
    assert code == 0, result
    assert result["usage"]["input_tokens"] == 13 and "partial (1/3 attempts)" in result["usage_text"]
    assert "Preloaded" not in result["text"] and "phase labels.json" in result["text"]
    assert capsys.readouterr().err.count("obs-model: label") == 2


@pytest.mark.parametrize("change", ["model", "provider", "history", "endpoint", "once", "question"])
def test_env_plan_refuses_changed_request_before_network(change, endpoint, monkeypatch, fixture_session, tmp_path, run_cli):
    base = ["--transcript", str(fixture_session), "--artifacts", str(tmp_path)]
    _, plan = run_cli(["llm-prompt", "--env-plan", "--feature", "analyze", *base])
    if change == "history":
        (tmp_path / "analyze.json").write_text(json.dumps({"history": [{"role": "user", "content": "other"}]}))
    elif change == "question":
        base += ["--question", "What's new?"]
    elif change == "once":
        base += ["--once"]
    else:
        name, value = {"model": ("MODEL", "cheaper"), "provider": ("PROVIDER", "anthropic"),
                       "endpoint": ("BASE_URL", endpoint.base + "/elsewhere")}[change]
        monkeypatch.setenv("ANALYZE_" + name, value)
    code, result = run_cli(["ask", *base, "--plan-hash", plan["hash"]])
    assert code == 1 and result["error"]["code"] == "stale_prompts"
    assert endpoint.calls == []


def test_reset_once_and_failed_followup_env(endpoint, fixture_session, tmp_path, run_cli):
    args = ["ask", "--transcript", str(fixture_session), "--artifacts", str(tmp_path)]
    endpoint.responses.extend([(200, "Earlier reply"), (200, "One-off reply"), (500, "oops"),
                               (200, "   "), (200, "New conversation"), (200, "New reply")])
    _, first = run_cli([*args, "--question", "Old question"])
    path = Path(first["history_path"])
    saved = path.read_bytes()
    _, once = run_cli([*args, "--once", "--question", "Private"])
    assert "One-off" in once["thread_text"] and once["history_path"] is None
    assert "Earlier reply" not in json.dumps(endpoint.calls[-1])
    code, error = run_cli([*args, "--reset", "--question", "New"])
    assert code == 1 and error["error"]["code"] == "analysis_failed"
    _, empty = run_cli([*args, "--question", "Follow-up"])
    assert "No turn saved" in empty["thread_text"] and path.read_bytes() == saved
    _, new = run_cli([*args, "--reset", "--question", "Fresh"])
    assert new["thread"] == {"turn": 1, "prior_turns": 1, "mode": "new"}
    assert "Earlier reply" not in json.dumps(endpoint.calls[-1])
    _, second = run_cli([*args, "--question", "What happened?"])
    assert second["thread"]["turn"] == 2 and "New conversation" in json.dumps(endpoint.calls[-1])
    assert all(v not in path.read_text() for v in ["Earlier reply", "Private", "Follow-up", "thread_text"])


@pytest.mark.parametrize("usage", [None, [], {"input_tokens": 5}, {"input_tokens": 0, "output_tokens": 0},
                                   {"prompt_tokens": 1.2, "completion_tokens": 1},
                                   {"prompt_tokens": 20, "completion_tokens": "10"}])
def test_unreported_usage_never_appears_as_free_or_blocks_analysis(usage, endpoint, fixture_session, tmp_path, run_cli):
    endpoint.responses.append((200, "Answer", usage))
    code, doc = run_cli(["ask", "--transcript", str(fixture_session), "--artifacts", str(tmp_path)])
    assert code == 0 and doc["reply"] == "Answer"
    assert "usage" not in doc and "unavailable" in doc["usage_text"]
