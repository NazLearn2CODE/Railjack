"""JEV gauge route — event-loop safety regression (2026-10-05).

The ledger read does a sync httpx.get per JEV_LEDGER_URLS mirror (4s timeout).
Called inline from the async /api/jev route, a dead mirror (orokin offline)
froze the event loop for the whole timeout on EVERY /api/session poll — every
concurrent route (NEWSROOM queue, catalog) stalled with it. The route must run
the read in a worker thread, never on the loop.
"""

import json
import threading

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.platform import jev


@pytest.fixture(autouse=True)
def _clean_console_cache():
    """Module-level cache leaks between tests — clear every test (0cac020 gotcha)."""
    jev._console_cache.clear()
    yield
    jev._console_cache.clear()


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(jev.router)
    return TestClient(app)


def test_jev_reads_ledger_off_the_event_loop(monkeypatch):
    """_read_ledger_lines must execute in a worker thread, not the loop thread."""
    seen_threads = []

    def fake_read():
        seen_threads.append(threading.current_thread())
        return [], ["test-ledger"]

    monkeypatch.setattr(jev, "_read_ledger_lines", fake_read)
    app = FastAPI()
    app.include_router(jev.router)
    c = TestClient(app)

    r = c.get("/api/jev")
    assert r.status_code == 200
    assert r.json()["sources"] == ["test-ledger"]
    assert len(seen_threads) == 1
    assert seen_threads[0] is not threading.main_thread(), (
        "ledger read ran on the main/loop thread — a dead mirror will freeze "
        "every concurrent request (the 2026-10-05 QUEUE stall regression)"
    )


# --- 2026-12-01 console-primary redo (parity with Somatic 0cac020, native) ---

def _pin_window(monkeypatch, start="2026-11-18", reset="2026-12-18"):
    """Pin the credit window so bucket-day filtering is deterministic."""
    from datetime import datetime, timezone
    ws = datetime(2026, 11, 18, tzinfo=timezone.utc)
    rs = datetime(2026, 12, 18, tzinfo=timezone.utc)
    monkeypatch.setattr(jev, "_credit_window", lambda now: (ws, rs))


BUCKETS = {"buckets": [
    {"day": "2026-11-17", "requests": 99, "inputTokens": 900_000, "outputTokens": 1},  # pre-window
    {"day": "2026-11-20", "requests": 3, "inputTokens": 100_000, "outputTokens": 5},
    {"day": "2026-12-02", "requests": 2, "inputTokens": 200_000, "outputTokens": 7},
]}  # window spend = 300_000 in-tokens * $0.042/M = $0.0126


def test_console_primary_sums_window_buckets(monkeypatch):
    _pin_window(monkeypatch)
    monkeypatch.setenv("TYPESAFE_CONSOLE_COOKIE", "session=abc")
    monkeypatch.setattr(jev.httpx, "get", lambda *a, **k: _Resp(200, BUCKETS))
    c = _client()
    j = c.get("/api/jev").json()
    assert j["source"] == "console" and j["console_error"] is None
    assert j["spend_usd"] == pytest.approx(0.0126, abs=1e-6)
    assert j["remaining_usd"] == pytest.approx(4.9874, abs=1e-6)
    assert j["calls"] == 5 and j["tokens_in"] == 300_000
    assert j["last_call_ts"].startswith("2026-12-02")
    assert j["sources"] == [jev.CONSOLE_USAGE_URL]


def test_console_no_cookie_degrades_to_ledger(monkeypatch):
    _pin_window(monkeypatch)
    monkeypatch.delenv("TYPESAFE_CONSOLE_COOKIE", raising=False)
    monkeypatch.setattr(jev, "_read_ledger_lines", lambda: ([], ["test-ledger"]))
    c = _client()
    j = c.get("/api/jev").json()
    assert j["source"] == "ledger" and j["console_error"] == "auth"
    assert j["sources"] == ["test-ledger"]


class _Resp:
    def __init__(self, status, payload=None, text=""):
        self.status_code = status
        self._payload = payload
        self.text = text or ("" if payload is None else json.dumps(payload))

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


def test_console_401_degrades_to_ledger(monkeypatch):
    _pin_window(monkeypatch)
    monkeypatch.setenv("TYPESAFE_CONSOLE_COOKIE", "session=stale")
    monkeypatch.setattr(jev.httpx, "get", lambda *a, **k: _Resp(401, {"detail": "nope"}))
    monkeypatch.setattr(jev, "_read_ledger_lines", lambda: ([], ["test-ledger"]))
    c = _client()
    j = c.get("/api/jev").json()
    assert j["source"] == "ledger" and j["console_error"] == "auth"


def test_console_403_degrades_to_ledger(monkeypatch):
    _pin_window(monkeypatch)
    monkeypatch.setenv("TYPESAFE_CONSOLE_COOKIE", "session=x")
    monkeypatch.setattr(jev.httpx, "get", lambda *a, **k: _Resp(403, {"detail": "Cross-origin request refused"}))
    monkeypatch.setattr(jev, "_read_ledger_lines", lambda: ([], ["test-ledger"]))
    c = _client()
    j = c.get("/api/jev").json()
    assert j["source"] == "ledger" and j["console_error"] == "auth"


def test_console_network_error_degrades_to_ledger(monkeypatch):
    _pin_window(monkeypatch)
    monkeypatch.setenv("TYPESAFE_CONSOLE_COOKIE", "session=x")
    def boom(*a, **k):
        raise OSError("network down")
    monkeypatch.setattr(jev.httpx, "get", boom)
    monkeypatch.setattr(jev, "_read_ledger_lines", lambda: ([], ["test-ledger"]))
    c = _client()
    j = c.get("/api/jev").json()
    assert j["source"] == "ledger" and j["console_error"] == "http"


def test_console_unknown_shape_degrades_and_logs(monkeypatch, capsys):
    _pin_window(monkeypatch)
    monkeypatch.setenv("TYPESAFE_CONSOLE_COOKIE", "session=x")
    monkeypatch.setattr(jev.httpx, "get", lambda *a, **k: _Resp(200, {"weird": 1}))
    monkeypatch.setattr(jev, "_read_ledger_lines", lambda: ([], ["test-ledger"]))
    c = _client()
    j = c.get("/api/jev").json()
    assert j["source"] == "ledger" and j["console_error"] == "shape"


def test_console_cache_ttl(monkeypatch):
    _pin_window(monkeypatch)
    monkeypatch.setenv("TYPESAFE_CONSOLE_COOKIE", "session=abc")
    calls = {"n": 0}
    def counting_get(*a, **k):
        calls["n"] += 1
        return _Resp(200, BUCKETS)
    monkeypatch.setattr(jev.httpx, "get", counting_get)
    c = _client()
    c.get("/api/jev")
    c.get("/api/jev")
    assert calls["n"] == 1, "second call inside TTL must hit the cache"
    jev._console_cache["ts"] -= jev.CONSOLE_CACHE_TTL + 1  # age past TTL
    c.get("/api/jev")
    assert calls["n"] == 2, "call past TTL must refetch"
