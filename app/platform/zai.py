"""GLM message helper — the one place we call an Anthropic-compatible endpoint.

Routes through the local **OmniRoute gateway** (`127.0.0.1:20128`, combo
`naz-backup`) instead of z.ai direct: z.ai's TIME_LIMIT quota is the coding-plan
window shared across everything, and it 429s once exhausted. The gateway's combo
cascades glm-5.2 → gemini-2.5-flash → deepseek → free floor, so the call keeps
working after the z.ai rung dies. Shared by ``comfyui.expand``,
``notebooklm.polish`` and ``thailandnow.publicize``. Raises HTTPException(503)
when no key is available (service unavailable, not a client error)."""

from __future__ import annotations

import os
from pathlib import Path

import httpx
from fastapi import HTTPException

# OmniRoute gateway (loopback). Combo `naz-backup` = priority failover chain.
GATEWAY_URL = "http://127.0.0.1:20128/v1/messages"
_MODEL = "naz-backup"
# raw z.ai model ids aren't valid gateway model strings — collapse them onto the combo
# so callers still passing the old ids ride the same failover chain.
_ZAI_MODEL_ALIASES = {"glm-5", "glm-5.2"}


def _resolve_key() -> str | None:
    """OMNIROUTE_API_KEY from env, else read ~/.config/omniroute/.env (the home
    wiring stores it there, not in the shell)."""
    key = os.environ.get("OMNIROUTE_API_KEY")
    if key:
        return key
    env_file = Path.home() / ".config" / "omniroute" / ".env"
    if env_file.is_file():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if line.startswith("OMNIROUTE_API_KEY="):
                val = line.split("=", 1)[1].strip().strip("'\"")
                if val:
                    return val
    return None


async def zai_message(
    prompt: str,
    max_tokens: int = 400,
    system: str | None = None,
    model: str | None = None,
    timeout: float = 30.0,
) -> str:
    """Send ``prompt`` (optionally with a ``system`` role, ``model``, ``timeout``)
    as a single user turn; return the concatenated text.

    ``model`` semantics:
    - ``None`` or a legacy z.ai id (glm-5/glm-5.2) → collapsed onto the ``naz-backup`` combo.
    - anything else → passed through verbatim (must be gateway-valid).
    Raises 503 if no key, 502 on upstream error.
    """
    key = _resolve_key()
    if not key:
        raise HTTPException(503, "OMNIROUTE_API_KEY unset (and not in ~/.config/omniroute/.env)")
    if model is None or model in _ZAI_MODEL_ALIASES:
        m = _MODEL
    else:
        m = model
    payload: dict = {
        "model": m,
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": prompt}],
    }
    if system:
        payload["system"] = system
    try:
        async with httpx.AsyncClient(timeout=timeout) as c:
            r = await c.post(GATEWAY_URL, headers={
                "x-api-key": key, "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            }, json=payload)
            r.raise_for_status()
            data = r.json()
    except httpx.HTTPError as e:
        print(f"[zai] gateway {type(e).__name__}: {e} | model={m} mt={max_tokens} sys={bool(system)} proxy_env={bool(os.environ.get('ALL_PROXY') or os.environ.get('HTTPS_PROXY'))}", flush=True)
        raise HTTPException(502, f"omniroute gateway request failed: {type(e).__name__} {e}")
    text = "".join(b.get("text", "") for b in data.get("content", [])).strip()
    # Thinking models (naz-backup → glm-5.2) can burn the whole max_tokens on
    # reasoning and return a 1-word stub with stop_reason=length (2026-12-16:
    # RADIO convert bodies "My"/"North"). Fail loudly instead of passing a stub.
    if data.get("stop_reason") == "length" and len(text) < 40:
        raise HTTPException(502, f"model {data.get('model') or m} hit max_tokens={max_tokens} "
                                 f"before writing output ({len(text)} chars) — raise max_tokens")
    return text
