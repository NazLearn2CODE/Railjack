"""JEV credit lane — dollars-remaining gauge for the TypeSafe $5 monthly refill.

Naz spec (2026-09-19): same treatment as the GLM/Gemini telemetry lanes, but
the gauge is DOLLARS, not percentage.

Why jsonl-sum and not an API: TypeSafe exposes per-request `usage`
(input/output tokens) but no balance/usage endpoint. Every Jev call in the
house goes through jev_meter.py, which appends one JSON line per call to
~/.hermes/jev_usage.jsonl — that ledger IS the ground truth, summed here the
same way _usage_cco_spend sums cco-usage.jsonl.

Credit window: grant day is the 18th (UTC) — the window runs 18th→18th,
NOT calendar month. Window start = most recent 18th ≤ now.

Response (GET /api/jev):
    spend_usd      float   spend in the current credit window
    remaining_usd  float   5.00 − spend_usd  (the gauge)
    refill_usd     5.00
    window_start   ISO     current credit window start (most recent 18th)
    reset_at       ISO     next 18th 00:00 UTC (credit expiry / re-grant day)
    calls          int     calls this window
    tokens_in/out  int     token totals this window
    sources        [str]   where the numbers came from
    source         str     "console" | "ledger"
    console_error  str|None  auth|http|shape when degraded to the ledger

2026-12-01 redo (parity with Somatic `0cac020`, native): the PRIMARY source
is now console.typesafe.ai — account-level truth (the ledger misses
bypassed/outside-meter calls and every other box's usage; Naz judges Jev
from home AND Orokin). GET /api/usage with the console SSO cookie
(TYPESAFE_CONSOLE_COOKIE env, machine-local). The typesafe API key CANNOT
read usage — openapi.json lists only /v1/systemone + /v1/models, and no
response carries a balance. Pinned response shape:
    {"buckets": [{day "YYYY-MM-DD", requests, inputTokens, outputTokens,
                  apiKey*, workspace*, emails}, ...]}
— daily per-key usage, NO cost field, NO balance. Window spend = Σ
inputTokens (day >= window start) × $0.042/M (output free, per
docs.typesafe.ai/models). The app layer refuses cross-origin-looking calls:
requests need a browser User-Agent + Origin + Referer on console.typesafe.ai
(403 {"detail":"Cross-origin request refused"} otherwise — that is the APP,
not Cloudflare). 60 s cache. Any console failure (no cookie = auth, 401/403
= auth, network/HTTP = http, unrecognized shape = shape; raw payload logged
bounded) degrades to the ledger estimate with the fields above labeling it.

Multi-box: the hub sees only its own machine's ledger by default. Set
JEV_LEDGER_URLS (comma-separated http(s) URLs serving the raw jsonl — e.g.
a tailnet file server from home) to roll up every box that runs Jev.
No estimates: if a ledger is unreadable it is skipped and reported.
Secrets: the meter ledger holds token counts only — no keys, safe to serve.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter
import httpx

router = APIRouter()

log = logging.getLogger(__name__)

LOCAL_LEDGER = Path.home() / ".hermes" / "jev_usage.jsonl"
REFILL_USD = 5.00
PRICE_PER_MTOK = 0.042
GRANT_DAY = 18  # UTC day the monthly credit lands (Sep 18 observed)
CONSOLE_USAGE_URL = "https://console.typesafe.ai/api/usage"
CONSOLE_CACHE_TTL = 60.0
# The app-layer origin check is stricter than Cloudflare: without these three
# the console answers 403 {"detail":"Cross-origin request refused"} even with
# a valid cookie (Somatic 0cac020 lesson, 2026-12-01).
_CONSOLE_HEADERS = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
    "Accept": "application/json",
    "Origin": "https://console.typesafe.ai",
    "Referer": "https://console.typesafe.ai/usage",
}
_console_cache: dict = {}  # {"ts": float, "val": tuple} — reset between tests


class _ConsoleError(Exception):
    """Console fetch failure; `kind` is auth | http | shape (lane labels it)."""

    def __init__(self, kind: str):
        super().__init__(kind)
        self.kind = kind
# Balance anchor (Naz 2026-10-02): the ledger sum can never reproduce the true
# TypeSafe balance (pre-mirror history is invisible to every ledger we read).
# When an anchor exists, the gauge trusts ITS balance and counts only
# post-anchor ledger lines — machine-local spend delta on top of truth.
ANCHOR_PATH = Path.home() / ".config" / "railjack" / "jev-anchor.json"


def _credit_window(now: datetime) -> tuple[datetime, datetime]:
    """(window_start, next_reset) for the 18th→18th UTC credit cycle."""
    if now.day >= GRANT_DAY:
        # inside this cycle: window opened on the 18th, resets NEXT month
        start = now.replace(day=GRANT_DAY, hour=0, minute=0, second=0, microsecond=0)
        year, month = (now.year + 1, 1) if now.month == 12 else (now.year, now.month + 1)
    else:
        # before the 18th: window opened LAST month, resets THIS month's 18th
        year, month = (now.year - 1, 12) if now.month == 1 else (now.year, now.month - 1)
        start = now.replace(year=year, month=month, day=GRANT_DAY,
                            hour=0, minute=0, second=0, microsecond=0)
        reset = now.replace(year=now.year, month=now.month, day=GRANT_DAY,
                            hour=0, minute=0, second=0, microsecond=0)
        return start, reset
    reset = now.replace(year=year, month=month, day=GRANT_DAY,
                        hour=0, minute=0, second=0, microsecond=0)
    return start, reset


def _read_ledger_lines() -> tuple[list[dict], list[str]]:
    """All ledger lines reachable: local file + JEV_LEDGER_URLS mirrors."""
    lines: list[dict] = []
    sources: list[str] = []

    try:
        for raw in LOCAL_LEDGER.read_text().splitlines():
            try:
                lines.append(json.loads(raw))
            except json.JSONDecodeError:
                continue
        sources.append(str(LOCAL_LEDGER))
    except OSError:
        pass

    mirror_cache = Path.home() / ".cache" / "railjack" / "jev-mirror.jsonl"
    for url in [u.strip() for u in os.environ.get("JEV_LEDGER_URLS", "").split(",") if u.strip()]:
        try:
            r = httpx.get(url, timeout=4.0)
            r.raise_for_status()
            for raw in r.text.splitlines():
                try:
                    lines.append(json.loads(raw))
                except json.JSONDecodeError:
                    continue
            sources.append(url)
            # last-good snapshot: a down mirror must not erase the metered
            # spend it contributed (Naz 2026-10-02: gauge jumped when orokin
            # went offline — metered credit vanished from the sum)
            try:
                mirror_cache.parent.mkdir(parents=True, exist_ok=True)
                mirror_cache.write_text(r.text)
            except OSError:
                pass
        except Exception:
            # mirror down → fall back to the last-good snapshot so the meter
            # keeps counting that machine's usage; marked degraded in sources
            if "mirror" not in sources and mirror_cache.exists():
                try:
                    cached = 0
                    for raw in mirror_cache.read_text().splitlines():
                        try:
                            lines.append(json.loads(raw))
                            cached += 1
                        except json.JSONDecodeError:
                            continue
                    if cached:
                        sources.append(f"{url} (cached, {cached} lines)")
                except OSError:
                    pass
            continue  # a down mirror never blocks the lane

    return lines, sources


def _console_spend(now: datetime, window_start: datetime) -> tuple[float, int, int, int, str | None]:
    """Window spend + totals from the console usage API (account truth).

    Returns (spend_usd, calls, tokens_in, tokens_out, newest_day). Raises
    _ConsoleError(auth|http|shape); 60 s cache. Sync on purpose — the route
    calls it via to_thread (the ledger mirror lesson: network on the loop
    froze every concurrent route, 2026-10-05).
    """
    cached = _console_cache.get("val")
    if cached is not None and (time.monotonic() - _console_cache.get("ts", 0)) < CONSOLE_CACHE_TTL:
        return cached

    cookie = os.environ.get("TYPESAFE_CONSOLE_COOKIE", "").strip()
    if not cookie:
        raise _ConsoleError("auth")

    try:
        r = httpx.get(
            CONSOLE_USAGE_URL,
            headers={**_CONSOLE_HEADERS, "Cookie": cookie},
            timeout=8.0,
            follow_redirects=False,
        )
    except Exception:
        raise _ConsoleError("http")
    if r.status_code in (401, 403):
        raise _ConsoleError("auth")
    r.raise_for_status()

    try:
        payload = r.json()
        buckets = payload["buckets"]
        if not isinstance(buckets, list) or not all(isinstance(b, dict) for b in buckets):
            raise ValueError("buckets not a list of dicts")
    except Exception:
        log.warning("jev console: unrecognized /api/usage shape — re-pin from this dump: %.2000s", r.text)
        raise _ConsoleError("shape")

    start_day = window_start.strftime("%Y-%m-%d")
    in_tok = out_tok = calls = 0
    newest: str | None = None
    for b in buckets:
        day = str(b.get("day", ""))
        if not day or day < start_day:
            continue
        in_tok += int(b.get("inputTokens") or 0)
        out_tok += int(b.get("outputTokens") or 0)
        calls += int(b.get("requests") or 0)
        if newest is None or day > newest:
            newest = day
    spend = round(in_tok / 1_000_000 * PRICE_PER_MTOK, 4)
    val = (spend, calls, in_tok, out_tok, newest)
    _console_cache["ts"] = time.monotonic()
    _console_cache["val"] = val
    return val


@router.get("/api/jev")
async def jev() -> dict:
    now = datetime.now(timezone.utc)
    window_start, reset_at = _credit_window(now)

    # PRIMARY: console account truth. to_thread: sync httpx.get must never run
    # on the loop (mirror-freeze regression, 2026-10-05).
    console_error: str | None = None
    console: tuple | None = None
    try:
        console = await asyncio.to_thread(_console_spend, now, window_start)
    except _ConsoleError as exc:
        console_error = exc.kind
    except Exception:
        console_error = "http"

    if console is not None:
        spend_usd, calls, tokens_in, tokens_out, newest_day = console
        return {
            "spend_usd": spend_usd,
            "remaining_usd": round(max(0.0, REFILL_USD - spend_usd), 4),
            "anchored": False,
            "anchor_balance_usd": None,
            "refill_usd": REFILL_USD,
            "window_start": window_start.strftime("%Y-%m-%dT00:00:00Z"),
            "reset_at": reset_at.strftime("%Y-%m-%dT00:00:00Z"),
            "calls": calls,
            "tokens_in": tokens_in,
            "tokens_out": tokens_out,
            "sources": [CONSOLE_USAGE_URL],
            "source": "console",
            "console_error": None,
            # day-granularity freshness (buckets are daily) — newest day start
            "last_call_ts": f"{newest_day}T00:00:00+00:00" if newest_day else None,
        }

    # FALLBACK: ledger estimate (local + mirrors, anchor-aware), labeled.
    calls = 0
    tokens_in = tokens_out = 0
    last_dt: datetime | None = None
    # to_thread: the ledger read does sync httpx.get per mirror (4s timeout
    # each). Inline, a dead mirror (orokin offline) froze the EVENT LOOP for
    # that whole timeout on every /api/session poll — every concurrent route
    # (NEWSROOM queue, catalog) stalled with it (2026-10-05).
    lines, sources = await asyncio.to_thread(_read_ledger_lines)
    anchor = None
    anchor_ts = None
    try:
        raw_anchor = json.loads(ANCHOR_PATH.read_text())
        anchor = float(raw_anchor["balance_usd"])
        anchor_ts = datetime.fromisoformat(raw_anchor["ts"])
        if anchor_ts.tzinfo is None:
            anchor_ts = anchor_ts.replace(tzinfo=timezone.utc)
    except Exception:
        anchor, anchor_ts = None, None
    for e in lines:
        ts = str(e.get("ts", ""))
        try:
            stamp = datetime.fromisoformat(ts)
        except ValueError:
            continue
        if stamp < window_start:
            continue
        if anchor_ts is not None and stamp < anchor_ts:
            continue  # pre-anchor history is inside the anchor balance
        calls += 1
        tokens_in += e.get("in") or 0
        tokens_out += e.get("out") or 0
        try:
            if last_dt is None or stamp > last_dt:
                last_dt = stamp
        except TypeError:
            pass  # naive vs aware ts mixup — never block the lane

    spend_usd = round(tokens_in / 1_000_000 * PRICE_PER_MTOK, 4)

    if anchor is not None:
        # anchored to the TypeSafe dashboard balance — machine spend since the
        # anchor is the only delta the ledger can honestly add
        remaining = max(0.0, anchor - spend_usd)
    else:
        remaining = REFILL_USD - spend_usd

    return {
        "spend_usd": spend_usd,
        "remaining_usd": round(remaining, 4),
        "anchored": anchor is not None,
        "anchor_balance_usd": anchor,
        "refill_usd": REFILL_USD,
        "window_start": window_start.strftime("%Y-%m-%dT00:00:00Z"),
        "reset_at": reset_at.strftime("%Y-%m-%dT00:00:00Z"),
        "calls": calls,
        "tokens_in": tokens_in,
        "tokens_out": tokens_out,
        "sources": sources,
        "source": "ledger",
        "console_error": console_error,
        # ISO ts of the newest counted call — freshness pip for the sidebar lane
        "last_call_ts": last_dt.isoformat() if last_dt else None,
    }
