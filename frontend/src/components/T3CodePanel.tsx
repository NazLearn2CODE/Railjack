import { useEffect, useState } from "react";
import { fetchJSON } from "../api";
import type { ModuleConfig } from "../store";

/**
 * T3 CODE — host-service iframe + compact control bar: bounded version check
 * (one fetch on mount, no polling loop), one-click self-update that remounts
 * the frame on success, and pairing URL + one-click token copy strip.
 */

interface T3Status {
  installed_version: string | null;
  latest_version: string | null;
  release_url: string | null;
  update_available: boolean;
  updating: boolean;
  lan_enabled: boolean | null;
  checked_at: string | null;
  error: string | null;
}

interface T3UpdateResp {
  ok: boolean;
  previous_version: string | null;
  current_version: string | null;
  output: string;
  error: string | null;
}

interface T3PairResp {
  ok: boolean;
  raw: string;
  urls: string[];
  token: string | null;
  error: string | null;
}

type Busy = "check" | "update" | "pair" | null;

function sameSiteUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (
      (u.hostname === "127.0.0.1" || u.hostname === "localhost") &&
      u.hostname !== window.location.hostname
    ) {
      u.hostname = window.location.hostname;
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export default function T3CodePanel({ module }: { module: ModuleConfig }) {
  const url = module.url ?? "http://localhost:3774";
  const [status, setStatus] = useState<T3Status | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [pairData, setPairData] = useState<{ urls: string[]; token: string | null } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // One bounded status check per mount — never poll in a loop.
  useEffect(() => {
    let alive = true;
    fetchJSON<T3Status>("/api/t3/status")
      .then((s) => alive && setStatus(s))
      .catch((e) => alive && setMsg(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, []);

  const check = async () => {
    setBusy("check");
    try {
      setStatus(await fetchJSON<T3Status>("/api/t3/status?refresh=true"));
      setMsg(null);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const update = async () => {
    setBusy("update");
    setMsg("UPDATING…");
    try {
      const r = await fetchJSON<T3UpdateResp>("/api/t3/update", { method: "POST" });
      if (r.ok) {
        setReloadNonce((n) => n + 1);
        setMsg(`UPDATED ${r.previous_version ?? "?"} → ${r.current_version ?? "?"}`);
        setStatus(await fetchJSON<T3Status>("/api/t3/status?refresh=true"));
      } else {
        setMsg(r.error ?? "update failed");
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const pair = async () => {
    setBusy("pair");
    try {
      const r = await fetchJSON<T3PairResp>("/api/t3/pair", { method: "POST" });
      if (r.urls.length > 0 || r.token) {
        setPairData({ urls: r.urls, token: r.token });
        setMsg(null);
      } else {
        setMsg(r.error ?? (r.raw || "no pairing URL or token in output"));
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const copy = async (text: string, label = "COPIED") => {
    try {
      await navigator.clipboard.writeText(text);
      setMsg(label);
    } catch {
      setMsg("clipboard blocked — select and copy manually");
    }
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-2 p-2">
      <div className="hud flex flex-wrap items-center gap-2 px-2 py-1">
        <span className="label">T3 CODE</span>
        <span className="label border border-edge px-1" title={status?.error ?? undefined}>
          {status?.installed_version ? `v${status.installed_version}` : "—"}
        </span>
        {status?.update_available ? (
          <button
            className="btn btn--signal btn--compact"
            onClick={update}
            disabled={busy !== null}
            title={status.release_url ?? undefined}
          >
            UPDATE → v{status.latest_version}
          </button>
        ) : (
          <>
            <span className="label text-muted">
              {busy === "check" ? "CHECKING…" : "UP TO DATE"}
            </span>
            <button className="btn btn--compact" onClick={check} disabled={busy !== null}>
              CHECK
            </button>
          </>
        )}
        <button className="btn btn--compact" onClick={pair} disabled={busy !== null}>
          PAIR
        </button>
        <button
          className="btn btn--compact"
          onClick={() => setReloadNonce((n) => n + 1)}
          disabled={busy !== null}
        >
          RELOAD
        </button>
        {msg && (
          <span className="label flex-1 truncate text-signal" title={msg}>
            {msg}
          </span>
        )}
      </div>

      {pairData && (
        <div className="hud flex flex-wrap items-center gap-2 px-2 py-1">
          {pairData.token && (
            <span className="label flex items-center gap-1">
              <span className="text-signal">PAIRING TOKEN</span>
              <button
                className="btn btn--signal btn--compact"
                onClick={() => copy(pairData.token!, "TOKEN COPIED")}
              >
                COPY TOKEN
              </button>
            </span>
          )}
          {pairData.urls.length > 0 && <span className="label text-signal">URL</span>}
          {pairData.urls.map((u) => (
            <span key={u} className="label flex items-center gap-1">
              <span className="max-w-[22rem] truncate" title={u}>
                {u}
              </span>
              <a className="btn btn--compact" href={u} target="_blank" rel="noreferrer">
                OPEN
              </a>
              <button className="btn btn--compact" onClick={() => copy(u, "URL COPIED")}>
                COPY
              </button>
            </span>
          ))}
          <button className="btn btn--compact" onClick={() => setPairData(null)}>
            DISMISS
          </button>
        </div>
      )}

      <iframe
        key={reloadNonce}
        src={sameSiteUrl(url)}
        title={module.title}
        allow="clipboard-read; clipboard-write; microphone"
        className="min-h-0 w-full flex-1 border border-edge bg-vacuum"
      />
    </div>
  );
}
