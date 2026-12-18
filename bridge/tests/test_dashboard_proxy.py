"""Exercise Gradio's page and callback URL handling through the dashboard launch options."""

from pathlib import Path

import gradio as gr
import pytest
from fastapi.testclient import TestClient
from gradio.routes import App

from trajviz_obs.dashboard_cmd import _launch_options, _proxy_origin


@pytest.fixture(autouse=True)
def _isolated_config(monkeypatch, tmp_path):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.delenv("GRADIO_ROOT_PATH", raising=False)
    monkeypatch.delenv("TRAJVIZ_DASHBOARD_PROXY_ORIGIN", raising=False)


def _dashboard(tmp_path):
    export = tmp_path / "issues.json"
    export.write_text("[]", encoding="utf-8")
    with gr.Blocks(analytics_enabled=False) as blocks:
        gr.Button().click(lambda: str(export), outputs=gr.File(), api_name="download")
    options = _launch_options(blocks, None)
    # The server port is assigned after launch options are built. SSH can forward a different port.
    blocks.server_port = 7861
    app = App.create_app(blocks, app_kwargs=options.get("app_kwargs"))
    return TestClient(app, base_url="http://127.0.0.1:5099")


def _check_root(client, headers, root):
    assert client.get("/config", headers=headers).json()["root"] == root
    download = client.post("/gradio_api/run/download", json={"data": []}, headers=headers)
    assert download.json()["data"][0]["url"].startswith(f"{root}/gradio_api/file=")


def test_webide_and_ssh_share_one_dashboard_without_leaking_roots(tmp_path):
    with _dashboard(tmp_path) as client:
        _check_root(client, {"Host": "ide.example:9443"}, "https://ide.example:9443/proxy/7861")
        _check_root(client, {"Host": "localhost:5432"}, "http://localhost:5432")
        _check_root(client, {"X-Forwarded-Host": "ide.example:8080, internal",
                             "X-Forwarded-Proto": "http, https"}, "http://ide.example:8080/proxy/7861")
        _check_root(client, {"Host": "[::1]:8300"}, "http://[::1]:8300")
        _check_root(client, {"X-Forwarded-Host": "ide.example"}, "https://ide.example/proxy/7861")
        _check_root(client, {"X-Forwarded-Host": "ide.example", "X-Forwarded-Proto": "HTTPS"},
                    "https://ide.example/proxy/7861")
        _check_root(client, {"X-Gradio-Server": "https://unexpected.example"}, "http://127.0.0.1:5099")


def test_proxy_override_for_rewritten_host(tmp_path, monkeypatch):
    monkeypatch.setenv("TRAJVIZ_DASHBOARD_PROXY_ORIGIN", "https://env.example/")
    assert _proxy_origin() == "https://env.example"
    path = tmp_path / ".config" / "trajviz-obs" / "dashboard-proxy-origin"
    path.parent.mkdir(parents=True)
    path.write_text("Https://file.example:9443/\n", encoding="utf-8")
    with _dashboard(tmp_path) as client:
        _check_root(client, {}, "https://file.example:9443/proxy/7861")


def test_invalid_proxy_input_cannot_become_a_dashboard_url(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("TRAJVIZ_DASHBOARD_PROXY_ORIGIN", "https://user:secret@ide.example/path")
    with _dashboard(tmp_path) as client:
        warning = capsys.readouterr().err
        assert "Ignoring invalid dashboard proxy origin" in warning and "secret" not in warning
        for headers in ({"X-Forwarded-Proto": "javascript", "X-Forwarded-Host": "ide.example"},
                        {"X-Forwarded-Host": "ide.example:66000"}, {"X-Forwarded-Host": "ide.example/path"},
                        {"X-Forwarded-Host": "999.999.999.999"}, {"X-Forwarded-Host": "127.000.00.1"},
                        {"X-Forwarded-Host": "user@ide.example"}, {"X-Forwarded-Host": "[::1"}):
            assert client.get("/config", headers=headers).status_code == 400
            assert client.post("/gradio_api/run/download", json={"data": []}, headers=headers).status_code == 400
        _check_root(client, {}, "http://127.0.0.1:5099")


def test_native_gradio_root_is_preserved(tmp_path, monkeypatch):
    monkeypatch.setenv("GRADIO_ROOT_PATH", "https://ide.example/custom")
    with _dashboard(tmp_path) as client:
        _check_root(client, {"Host": "ide.example"}, "https://ide.example/custom")
