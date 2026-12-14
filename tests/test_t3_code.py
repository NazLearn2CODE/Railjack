"""T3 Code module — bounded status/update/pair endpoints (all subprocesses and
GitHub fetches faked; never touches network or the real `t3` binary)."""

from __future__ import annotations

import json
import subprocess

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.platform import t3_code

_app = FastAPI()
_app.include_router(t3_code.router)
client = TestClient(_app)

_LATEST = {
    "version": "0.1.17",
    "url": "https://github.com/pingdotgg/t3code/releases/tag/v0.1.17",
}


@pytest.fixture(autouse=True)
def _reset_module_state():
    assert not t3_code._update_lock.locked(), "lock leaked by a previous test"
    t3_code._release_cache = None
    t3_code._release_checked_at = 0.0
    yield
    assert not t3_code._update_lock.locked(), "test leaked the update lock"


def _cp(args: list[str], out: str, code: int = 0, err: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args, code, stdout=out, stderr=err)


def _fake_run(script, calls=None):
    def run(args, timeout):
        if calls is not None:
            calls.append((list(args), timeout))
        result = script(list(args))
        if isinstance(result, Exception):
            raise result
        return result

    return run


def test_parse_version_and_compare():
    assert t3_code._parse_version("t3 v0.1.16") == "0.1.16"
    assert t3_code._parse_version("no version here") is None
    assert t3_code._version_tuple("0.1.17") > t3_code._version_tuple("0.1.16")
    assert t3_code._version_tuple("0.10.0") > t3_code._version_tuple("0.2.0")


def test_status_parses_nested_fields_and_caches_release(monkeypatch):
    status_json = json.dumps(
        {
            "service": {"installed": True, "installedVersion": "0.1.16"},
            "lan": {"enabled": True},
        }
    )
    cmd_calls: list[tuple[list[str], int]] = []
    gh_calls = {"n": 0}

    def fake_gh():
        gh_calls["n"] += 1
        return dict(_LATEST)

    monkeypatch.setattr(
        t3_code,
        "_run_cmd",
        _fake_run(
            lambda args: _cp(args, "t3 v0.1.16") if args == ["--version"] else _cp(args, status_json),
            cmd_calls,
        ),
    )
    monkeypatch.setattr(t3_code, "_fetch_latest_release", fake_gh)

    r1 = client.get("/api/t3/status")
    assert r1.status_code == 200
    body = r1.json()
    assert body["installed_version"] == "0.1.16"
    assert body["latest_version"] == "0.1.17"
    assert body["update_available"] is True
    assert body["lan_enabled"] is True
    assert body["error"] is None
    assert gh_calls["n"] == 1

    # Second call within 6h TTL reuses cache without hitting GitHub again.
    r2 = client.get("/api/t3/status")
    assert r2.status_code == 200
    assert gh_calls["n"] == 1

    # refresh=true bypasses cache.
    r3 = client.get("/api/t3/status?refresh=true")
    assert r3.status_code == 200
    assert gh_calls["n"] == 2


def test_status_cache_expires_and_serves_stale_on_error(monkeypatch):
    now = {"t": 100.0}
    monkeypatch.setattr(t3_code.time, "monotonic", lambda: now["t"])
    monkeypatch.setattr(
        t3_code,
        "_run_cmd",
        _fake_run(lambda args: _cp(args, "t3 v0.1.17") if args == ["--version"] else _cp(args, "{}")),
    )
    monkeypatch.setattr(t3_code, "_fetch_latest_release", lambda: dict(_LATEST))

    r1 = client.get("/api/t3/status")
    assert r1.json()["update_available"] is False

    # Advance past 6h TTL and make GitHub fail — stale cache still returned with error.
    now["t"] += t3_code.CACHE_TTL_SECONDS + 5
    monkeypatch.setattr(
        t3_code,
        "_fetch_latest_release",
        lambda: (_ for _ in ()).throw(OSError("network down")),
    )
    r2 = client.get("/api/t3/status")
    body = r2.json()
    assert body["latest_version"] == "0.1.17"
    assert "github release check failed" in (body["error"] or "")


def test_status_falls_back_to_service_installed_version(monkeypatch):
    status_json = json.dumps({"service": {"installedVersion": "0.1.16"}, "lan": {"enabled": False}})
    monkeypatch.setattr(
        t3_code,
        "_run_cmd",
        _fake_run(
            lambda args: _cp(args, "") if args == ["--version"] else _cp(args, status_json),
        ),
    )
    monkeypatch.setattr(t3_code, "_fetch_latest_release", lambda: {"version": "0.1.16", "url": "https://x"})
    body = client.get("/api/t3/status").json()
    assert body["installed_version"] == "0.1.16"
    assert body["lan_enabled"] is False
    assert body["update_available"] is False


def test_update_success_clears_cache(monkeypatch):
    t3_code._release_cache = dict(_LATEST)
    t3_code._release_checked_at = 999.0
    versions = iter(["t3 v0.1.16", "t3 v0.1.17"])

    def script(args):
        if args == ["--version"]:
            return _cp(args, next(versions))
        if args == ["update", "--yes"]:
            return _cp(args, "updated ok\n")
        raise AssertionError(f"unexpected args {args}")

    monkeypatch.setattr(t3_code, "_run_cmd", _fake_run(script))
    r = client.post("/api/t3/update")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["previous_version"] == "0.1.16"
    assert body["current_version"] == "0.1.17"
    assert body["error"] is None
    assert t3_code._release_cache is None


def test_update_409_when_lock_held():
    assert t3_code._update_lock.acquire(blocking=False)
    try:
        r = client.post("/api/t3/update")
        assert r.status_code == 409
    finally:
        t3_code._update_lock.release()


def test_update_timeout_returns_error(monkeypatch):
    def script(args):
        if args == ["--version"]:
            return _cp(args, "t3 v0.1.16")
        raise subprocess.TimeoutExpired(["t3", "update", "--yes"], t3_code.UPDATE_TIMEOUT_SECONDS)

    monkeypatch.setattr(t3_code, "_run_cmd", _fake_run(script))
    r = client.post("/api/t3/update")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert "timed out" in (body["error"] or "")


def test_pair_rewrites_proxy_url_and_extracts_token(monkeypatch):
    raw = (
        "Open on this machine: http://127.0.0.1:3773/pair?token=abc123\n"
        "Token: XYZ-999\n"
        "Tailscale: http://100.100.135.95:3773/pair?token=abc123\n"
    )
    monkeypatch.setattr(t3_code, "_run_cmd", _fake_run(lambda args: _cp(args, raw)))
    r = client.post("/api/t3/pair")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["token"] == "XYZ-999"
    assert body["urls"][0] == "http://localhost:3774/pair?token=abc123"
    assert "http://127.0.0.1:3773/pair?token=abc123" in body["urls"]
    assert "http://100.100.135.95:3773/pair?token=abc123" in body["urls"]


def test_pair_extracts_token_from_url_query_fallback(monkeypatch):
    raw = "Link: http://localhost:3773/pair?token=url-tok-42\n"
    monkeypatch.setattr(t3_code, "_run_cmd", _fake_run(lambda args: _cp(args, raw)))
    body = client.post("/api/t3/pair").json()
    assert body["ok"] is True
    assert body["token"] == "url-tok-42"
    assert body["urls"][0] == "http://localhost:3774/pair?token=url-tok-42"


def test_pair_timeout_returns_structured_error(monkeypatch):
    monkeypatch.setattr(
        t3_code,
        "_run_cmd",
        _fake_run(lambda args: subprocess.TimeoutExpired(args, t3_code.PAIR_TIMEOUT_SECONDS)),
    )
    body = client.post("/api/t3/pair").json()
    assert body["ok"] is False
    assert body["urls"] == []
    assert body["token"] is None
    assert "timed out" in (body["error"] or "")
