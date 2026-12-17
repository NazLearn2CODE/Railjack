"""RADIO: one agy default model + no silent z.ai/GLM fallback (Somatic b240f7a port, 2026-12-17)."""
import asyncio
import importlib.util
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.main import app
from app.media import radio_convert as rc
from app.media import radio_news as rn
from app.platform import zai
from app.platform.agy import AGY_MODEL


def _capture_env(monkeypatch) -> dict:
    seen: dict = {}

    class _Proc:
        returncode = 0

        async def communicate(self, _stdin=None):
            return b"{}", b""

    async def fake_exec(*argv, **kw):
        seen.update(kw["env"])
        return _Proc()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_exec)
    return seen


def test_script_env_pins_default_model_and_disables_zai(monkeypatch):
    monkeypatch.delenv("RAILJACK_ZAI_FALLBACK_DISABLED", raising=False)
    env = _capture_env(monkeypatch)
    asyncio.run(rn._run(["true"]))
    assert env["NEWSROOM_HYDROGEN"] == "1"
    assert env["NEWSROOM_HYDROGEN_MODEL"] == AGY_MODEL
    assert env["NEWSROOM_NO_ZAI_FALLBACK"] == "1"


def test_zai_fallback_kill_switch_reenables(monkeypatch):
    monkeypatch.setenv("RAILJACK_ZAI_FALLBACK_DISABLED", "0")
    env = _capture_env(monkeypatch)
    asyncio.run(rn._run(["true"]))
    assert env["NEWSROOM_NO_ZAI_FALLBACK"] == "0"


def test_convert_llm_fails_loud_and_never_calls_zai(monkeypatch):
    from app.thailand_now import scout

    async def dead_agy(*a, **k):
        return None

    async def zai_boom(*a, **k):
        raise AssertionError("z.ai must never be called on the default convert path")

    monkeypatch.setattr(scout, "_agy_complete", dead_agy)
    monkeypatch.setattr(zai, "zai_message", zai_boom)
    with pytest.raises(HTTPException) as ei:
        asyncio.run(rc._llm("hello"))
    assert ei.value.status_code == 502
    assert "z.ai fallback disabled" in ei.value.detail and "IDE FALLBACK PROMPT" in ei.value.detail


def test_radio_model_badge_endpoint(monkeypatch):
    monkeypatch.delenv("RAILJACK_ZAI_FALLBACK_DISABLED", raising=False)
    d = TestClient(app).get("/api/newsroom/radio/model").json()
    assert d == {"model": AGY_MODEL, "zai_fallback": False}


def test_deployed_doc_format_respects_no_zai_fallback(monkeypatch):
    script = Path.home() / ".claude" / "skills" / "newsroom" / "scripts" / "doc_format.py"
    if not script.is_file():
        pytest.skip("newsroom skill not synced")
    spec = importlib.util.spec_from_file_location("df_test", script)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    monkeypatch.setenv("NEWSROOM_HYDROGEN", "1")
    monkeypatch.setenv("NEWSROOM_HYDROGEN_MODEL", "gemini-5-test")
    monkeypatch.setenv("NEWSROOM_NO_ZAI_FALLBACK", "1")
    monkeypatch.setattr(mod, "_hydrogen", lambda s, u, t: None)
    monkeypatch.setattr(mod, "_omniroute_key", lambda: (_ for _ in ()).throw(AssertionError("OmniRoute called!")))

    with pytest.raises(mod.GatewayDown) as ei:
        mod._gateway("sys", "usr")
    assert "gemini-5-test" in str(ei.value)
    assert "z.ai fallback disabled" in str(ei.value)
