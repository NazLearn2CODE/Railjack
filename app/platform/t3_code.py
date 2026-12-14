"""T3 Code module API — bounded version check, self-update and pairing for
the `t3` host-service binary (upstream prebuilt binary + thin wrapper).

Hard bounds everywhere: every subprocess has a strict timeout, the update
endpoint is guarded by a non-blocking lock, the GitHub release check is
cached (6h TTL), and there are no loops or background threads.
Free-first: stdlib + FastAPI only.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

from fastapi import APIRouter, HTTPException

router = APIRouter(prefix="/api/t3", tags=["t3-code"])

CACHE_TTL_SECONDS = 21600  # 6h release-check cache
UPDATE_TIMEOUT_SECONDS = 120
PAIR_TIMEOUT_SECONDS = 15
VERSION_TIMEOUT_SECONDS = 10

_GITHUB_RELEASE_URL = "https://api.github.com/repos/pingdotgg/t3code/releases/latest"
_SEMVER_RE = re.compile(r"\d+\.\d+\.\d+")
_URL_RE = re.compile(r"https?://[^\s'\"<>]+")
_TOKEN_RE = re.compile(r"Token:\s*(\S+)", re.IGNORECASE)

_update_lock = threading.Lock()
_release_cache: dict | None = None
_release_checked_at: float = 0.0


def _t3_bin() -> str:
    return shutil.which("t3") or str(Path.home() / ".local" / "bin" / "t3")


def _run_cmd(args: list[str], timeout: int) -> subprocess.CompletedProcess:
    """Fixed-argv bounded subprocess. No shell, no loops, no threads."""
    env = dict(os.environ)
    env["PATH"] = str(Path.home() / ".local" / "bin") + os.pathsep + env.get("PATH", "")
    return subprocess.run(
        [_t3_bin(), *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )


def _parse_version(text: str) -> str | None:
    m = _SEMVER_RE.search(text or "")
    return m.group(0) if m else None


def _version_tuple(v: str) -> tuple[int, ...]:
    return tuple(int(x) for x in v.split("."))


def _extract_json(text: str):
    try:
        return json.loads(text)
    except ValueError:
        m = re.search(r"\{.*\}", text or "", re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except ValueError:
                return None
        return None


def _extract_token(raw: str, urls: list[str]) -> str | None:
    """Extract the one-time pairing token from `Token: <val>` stdout or a URL query."""
    m = _TOKEN_RE.search(raw or "")
    if m:
        return m.group(1).strip()
    for u in urls:
        qs = parse_qs(urlsplit(u).query)
        vals = qs.get("token")
        if vals and vals[0]:
            return vals[0]
    return None


def _installed_version() -> str | None:
    p = _run_cmd(["--version"], VERSION_TIMEOUT_SECONDS)
    return _parse_version(f"{p.stdout}\n{p.stderr}")


def _fetch_latest_release() -> dict | None:
    """Raw GitHub latest-release lookup (stdlib urllib only)."""
    req = Request(_GITHUB_RELEASE_URL, headers={"User-Agent": "railjack-hub"})
    with urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode())
    version = _parse_version(str(data.get("tag_name") or ""))
    if not version:
        return None
    return {"version": version, "url": data.get("html_url")}


def _get_latest_release(refresh: bool = False) -> tuple[dict | None, str | None]:
    """Cached release info. Returns (release, error); serves stale cache on fetch error."""
    global _release_cache, _release_checked_at
    if (
        not refresh
        and _release_cache is not None
        and time.monotonic() - _release_checked_at < CACHE_TTL_SECONDS
    ):
        return _release_cache, None
    try:
        release = _fetch_latest_release()
    except Exception as e:
        return _release_cache, f"github release check failed: {e}"
    if release is not None:
        release["checked_at"] = datetime.now(timezone.utc).isoformat()
        _release_cache = release
        _release_checked_at = time.monotonic()
    return _release_cache, None


def _clear_release_cache() -> None:
    global _release_cache, _release_checked_at
    _release_cache = None
    _release_checked_at = 0.0


@router.get("/status")
def t3_status(refresh: bool = False) -> dict:
    errors: list[str] = []
    installed: str | None = None
    lan_enabled = None
    try:
        installed = _installed_version()
    except Exception as e:
        errors.append(f"t3 --version failed: {e}")
    try:
        p = _run_cmd(["status", "--json"], VERSION_TIMEOUT_SECONDS)
        data = _extract_json(p.stdout)
        if isinstance(data, dict):
            lan_obj = data.get("lan")
            if isinstance(lan_obj, dict) and "enabled" in lan_obj:
                lan_enabled = bool(lan_obj["enabled"])
            elif "lan_enabled" in data:
                lan_enabled = data.get("lan_enabled")
            svc_obj = data.get("service")
            svc_ver = (
                svc_obj.get("installedVersion")
                if isinstance(svc_obj, dict)
                else None
            ) or data.get("installed_version")
            installed = installed or _parse_version(str(svc_ver or ""))
    except Exception as e:
        errors.append(f"t3 status failed: {e}")
    release, release_error = _get_latest_release(refresh)
    if release_error:
        errors.append(release_error)
    latest = (release or {}).get("version")
    update_available = bool(
        installed and latest and _version_tuple(latest) > _version_tuple(installed)
    )
    return {
        "installed_version": installed,
        "latest_version": latest,
        "release_url": (release or {}).get("url"),
        "update_available": update_available,
        "updating": _update_lock.locked(),
        "lan_enabled": lan_enabled,
        "checked_at": (release or {}).get("checked_at"),
        "error": "; ".join(errors) or None,
    }


@router.post("/update")
def t3_update() -> dict:
    if not _update_lock.acquire(blocking=False):
        raise HTTPException(409, "Update already in progress")
    try:
        try:
            previous = _installed_version()
        except Exception:
            previous = None
        output = ""
        error: str | None = None
        ok = False
        try:
            p = _run_cmd(["update", "--yes"], UPDATE_TIMEOUT_SECONDS)
            output = (p.stdout or "") + (p.stderr or "")
            ok = p.returncode == 0
            if not ok:
                error = f"t3 update exited {p.returncode}: {output.strip()}"
        except subprocess.TimeoutExpired as e:
            error = f"t3 update timed out after {e.timeout}s"
        except Exception as e:
            error = f"t3 update failed: {e}"
        _clear_release_cache()
        try:
            current = _installed_version()
        except Exception:
            current = None
        return {
            "ok": ok,
            "previous_version": previous,
            "current_version": current,
            "output": output.strip(),
            "error": error,
        }
    finally:
        _update_lock.release()


@router.post("/pair")
def t3_pair() -> dict:
    """Run `t3 pair` and surface the pairing URL(s) and one-time token.
    Pairing secrets are returned to the caller only — never logged."""
    try:
        p = _run_cmd(["pair"], PAIR_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired as e:
        return {
            "ok": False,
            "raw": "",
            "urls": [],
            "token": None,
            "error": f"t3 pair timed out after {e.timeout}s",
        }
    except Exception as e:
        return {
            "ok": False,
            "raw": "",
            "urls": [],
            "token": None,
            "error": f"t3 pair failed: {e}",
        }
    raw = (p.stdout or "") + (p.stderr or "")
    raw_urls = [u.rstrip(".,;)]}'\"") for u in _URL_RE.findall(raw)]
    urls: list[str] = []
    for u in raw_urls:
        # Offer a localhost:3774 (Railjack proxy origin) variant first so opening
        # it pairs the exact origin the Railjack iframe renders.
        if re.match(r"^http://(127\.0\.0\.1|localhost):3773(?=/|\?|$)", u):
            proxied = re.sub(
                r"^http://(127\.0\.0\.1|localhost):3773",
                "http://localhost:3774",
                u,
                count=1,
            )
            if proxied not in urls:
                urls.append(proxied)
        if u not in urls:
            urls.append(u)
    token = _extract_token(raw, urls)
    return {
        "ok": p.returncode == 0,
        "raw": raw.strip(),
        "urls": urls,
        "token": token,
        "error": None if p.returncode == 0 else f"t3 pair exited {p.returncode}",
    }
