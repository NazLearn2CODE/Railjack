import { useEffect, useState } from "react";
import { usePolling } from "../api";
import { useStore, pipStatus } from "../store";

/**
 * Module sidebar. Module buttons fill the top; persistent per-provider
 * telemetry lanes are pinned to the bottom (marginTop: auto).
 * /api/session polled every 15 s; the RESET countdown ticks locally
 * every 1 s off the shared clock between polls.
 */

interface Lane {
  remaining_usd?: number;
  refill_usd?: number;
  calls?: number;
  last_call_ts?: string | null;
  usd?: { remaining: number; refill: number };
  week_reset_at?: string;
  model?: string;
  ctx_limit?: number;
  ctx_pct?: number;
  used_pct?: number;
  week_pct?: number;
  reset_at?: string;
  active?: boolean;
}

interface AgyWindow {
  remaining_pct: number;
  reset_at?: string;
}

interface AgyGroup {
  five_hour?: AgyWindow;
  weekly?: AgyWindow;
}

interface SessionStats {
  lanes?: { zai?: Lane; gemini?: Lane; claude?: Lane; jev?: Lane };
  /** agy /quota per group, REMAINING % (argon = Gemini 4 Argon, 3p = Claude & GPT). */
  agy?: { argon?: AgyGroup; gemini?: AgyGroup; "3p"?: AgyGroup };
}

function resetCountdown(iso: string, now: number): string | null {
  const ms = new Date(iso).getTime() - now;
  if (isNaN(ms) || ms <= 0) return null;
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`; // weekly-style windows
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// 1_000_000 -> "1M", 200_000 -> "200K" — labels the CTX gauge with its
// actual per-model denominator so a stale table entry is visible at a glance.
function formatCtxLimit(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 1_000_000)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return `${n}`;
}

export default function ModuleRail() {
  const machine = useStore((s) => s.config?.machine);
  const modules = useStore((s) => s.config?.modules) ?? [];
  const activeId = useStore((s) => s.activeModuleId);
  const setActive = useStore((s) => s.setActive);
  const healthMap = useStore((s) => s.healthMap);
  const starting = useStore((s) => s.starting);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const { data: stats } = usePolling<SessionStats>("/api/session", 15_000);

  return (
    <nav className="hud hud--bracket reveal reveal-2 m-2 flex w-44 shrink-0 flex-col gap-1 p-2">
      <div className="mb-1 border-b border-edge px-1 pb-2">
        <div className="panel-title">▸ RAILJACK</div>
        <div className="label">// {(machine ?? "—").toUpperCase()}</div>
      </div>
      <span className="label mb-1 px-1">MODULES</span>
      {modules.map((m) => {
        const active = m.id === activeId;
        const status = m.health
          ? pipStatus(healthMap[m.id], starting[m.id], Date.now())
          : "auto";
        const pip =
          status === "auto"
            ? "pip pip--on"
            : status === "ok"
              ? "pip pip--go"
              : status === "starting"
                ? "pip pip--hazard"
                : status === "down"
                  ? "pip pip--crit"
                  : "pip";
        return (
          <button
            key={m.id}
            onClick={() => setActive(m.id)}
            className={`btn hud--bracket relative flex items-center gap-2 ${active ? "btn--signal" : ""}`}
          >
            <span className={pip} aria-hidden />
            <span className="module-label text-left">{m.title}</span>
          </button>
        );
      })}

      {/* Telemetry strip — pinned bottom, persistent per-provider lanes. Each
          lane always shows model + ctx capacity + quota used-% + reset (quota
          data survives idle); the green/red pip is the only idle-dependent
          element (green = a session for that provider wrote within
          ACTIVE_WINDOW ~90s). marginTop inline (not mt-auto) — global.css's
          unlayered `* { margin: 0 }` reset outranks Tailwind's layered
          utilities; inline style wins. */}
      <div
        className="flex flex-col gap-1.5 border-t border-edge"
        style={{ marginTop: "auto", paddingTop: "0.5rem" }}
      >
        {/* JEV dollar lane — first, above GOOGLE (Naz placement, 2026-09-21) */}
        <TelemetryLane
          label="JEV"
          lane={
            stats?.lanes?.jev && stats.lanes.jev.remaining_usd != null && stats.lanes.jev.refill_usd != null
              ? {
                  active: true,
                  used_pct: Math.max(
                    0,
                    Math.round(
                      (1 - stats.lanes.jev.remaining_usd / stats.lanes.jev.refill_usd) * 100
                    )
                  ),
                  reset_at: stats.lanes.jev.reset_at,
                  usd: { remaining: stats.lanes.jev.remaining_usd, refill: stats.lanes.jev.refill_usd },
                }
              : undefined
          }
          now={now}
/>
        <AgyMenu agy={stats?.agy} active={stats?.lanes?.gemini?.active ?? false} now={now} />
        {/* Z.AI — flat (never collapses): every z.ai model shares one token
            pool, so no model name and no per-model windows (Naz, 2026-10-18).
            2026-12-01: the GLM plan gained a WEEKLY ceiling — the quota
            endpoint now returns a short 5h window AND a weekly one; weekly is
            the binding quota. Rows: SESSION (short) + WEEKLY, remaining =
            100 − used%, rendered when either line has data. */}
        {(stats?.lanes?.zai?.used_pct !== undefined ||
          stats?.lanes?.zai?.week_pct !== undefined) && (
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <span className={stats.lanes.zai.active ? "pip pip--go" : "pip pip--crit"} />
              <span className="label">Z.AI</span>
            </div>
            <AgyRow
              label="Session"
              win={
                stats.lanes.zai.used_pct !== undefined
                  ? {
                      remaining_pct: Math.max(0, 100 - stats.lanes.zai.used_pct),
                      reset_at: stats.lanes.zai.reset_at,
                    }
                  : undefined
              }
              now={now}
              withDays={false}
            />
            <AgyRow
              label="Weekly"
              win={
                stats.lanes.zai.week_pct !== undefined
                  ? {
                      remaining_pct: Math.max(0, 100 - stats.lanes.zai.week_pct),
                      reset_at: stats.lanes.zai.week_reset_at,
                    }
                  : undefined
              }
              now={now}
              withDays
            />
          </div>
        )}
      </div>
    </nav>
  );
}

/** Percentage metric — value glows in its own color; flips hazard ≥70%,
 * critical ≥90% (Railjack telemetry grammar). */
function Metric({ label, value }: { label: string; value: number }) {
  const color =
    value >= 90
      ? "var(--color-critical, var(--error-deep))"
      : value >= 70
        ? "var(--color-hazard, var(--warning))"
        : "var(--color-phosphor, var(--ink))";
  return <MetricRaw label={label} value={`${value}%`} color={color} />;
}

function MetricRaw({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div className="flex items-center justify-between gap-1">
      <span className="label">{label}</span>
      <span className="pct" style={{ color: color ?? "var(--color-phosphor, var(--ink))" }}>
        {value}
      </span>
    </div>
  );
}

/** One provider lane — always shows model + ctx capacity + quota used-% + reset
 * (quota data survives idle); the green/red pip is the only idle-dependent
 * element. ctx_pct (live context-window fill) shows only when the provider is
 * active. Persistent — never collapses to IDLE. */
function TelemetryLane({
  label,
  lane,
  now,
}: {
  label: string;
  lane?: Lane;
  now: number;
}) {
  const active = lane?.active ?? false;
  const reset = lane?.reset_at ? resetCountdown(lane.reset_at, now) : null;
  const wkReset = lane?.week_reset_at ? resetCountdown(lane.week_reset_at, now) : null;
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2">
        <span className={active ? "pip pip--go" : "pip pip--crit"} />
        <span className="label truncate">{lane?.model ?? label}</span>
        {lane?.ctx_limit ? (
          <span className="label" style={{ opacity: 0.6 }}>
            ({formatCtxLimit(lane.ctx_limit)})
          </span>
        ) : null}
      </div>
      {lane?.usd && (
        <MetricRaw
          label="USD"
          value={`$${lane.usd.remaining.toFixed(2)} / $${lane.usd.refill.toFixed(2)}`}
        />
      )}
      {active && lane?.ctx_pct !== undefined && <Metric label="CTX" value={lane.ctx_pct} />}
      {lane?.week_pct !== undefined && <Metric label="WK" value={lane.week_pct} />}
      {reset && <MetricRaw label="RESET" value={reset} />}
      {wkReset && <MetricRaw label="WK RESET" value={wkReset} />}
    </div>
  );
}

/** "Xd XXh XXm" (weekly) / "Xh XXm" (5-hour) until `iso`; null when past/unknown. */
function agyCountdown(iso: string | undefined, now: number, withDays: boolean): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - now;
  if (isNaN(ms) || ms <= 0) return null;
  const totalMin = Math.floor(ms / 60_000);
  const m = String(totalMin % 60).padStart(2, "0");
  if (!withDays) return `${Math.floor(totalMin / 60)}h ${m}m`;
  const h = String(Math.floor(totalMin / 60) % 24).padStart(2, "0");
  return `${Math.floor(totalMin / 1440)}d ${h}h ${m}m`;
}

/** REMAINING % color: hazard ≤30%, critical ≤10% (inverse of the used-% Metric grammar). */
function remainingColor(pct: number): string {
  return pct <= 10
    ? "var(--color-critical, var(--error-deep))"
    : pct <= 30
      ? "var(--color-hazard, var(--warning))"
      : "var(--color-phosphor, var(--ink))";
}

function AgyRow({
  label,
  win,
  now,
  withDays,
}: {
  label: string;
  win?: AgyWindow;
  now: number;
  withDays: boolean;
}) {
  if (!win) return null;
  const reset = agyCountdown(win.reset_at, now, withDays);
  return (
    <div className="pl-2" style={{ fontSize: "11px", lineHeight: 1.35 }}>
      <span className="label" style={{ fontSize: "10px", letterSpacing: "0.1em" }}>
        {label}:
      </span>{" "}
      <span className="pct" style={{ fontSize: "11px", color: remainingColor(win.remaining_pct) }}>
        {win.remaining_pct}%
      </span>{" "}
      <span style={{ color: "var(--color-muted)" }}>remaining{reset ? ` — resets ${reset}` : ""}</span>
    </div>
  );
}

function AgyGroupBlock({ title, group, now }: { title: string; group?: AgyGroup; now: number }) {
  if (!group || (!group.five_hour && !group.weekly)) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="label" style={{ fontSize: "10px", color: "var(--color-signal)" }}>
        {title}
      </span>
      <AgyRow label="5-hour" win={group.five_hour} now={now} withDays={false} />
      <AgyRow label="Weekly" win={group.weekly} now={now} withDays />
    </div>
  );
}

const AGY_OPEN_KEY = "railjack.agyMenu.open";

/** Antigravity quota menu (replaces the old GOOGLE lane, Naz 2026-10-18).
 * Source: agy's own `/quota` via /api/session `agy` (60s cache). Native
 * <details> for collapse; open/closed state persists in localStorage. The pip
 * follows the gemini lane's activity light (an agy session wrote ≤90s ago). */
function AgyMenu({ agy, active, now }: { agy?: SessionStats["agy"]; active: boolean; now: number }) {
  const [open, setOpen] = useState(() => localStorage.getItem(AGY_OPEN_KEY) !== "0");
  const empty = !agy?.argon && !agy?.gemini && !agy?.["3p"];
  return (
    <details
      open={open}
      onToggle={(e) => {
        const next = (e.currentTarget as HTMLDetailsElement).open;
        setOpen(next);
        localStorage.setItem(AGY_OPEN_KEY, next ? "1" : "0");
      }}
      className="flex flex-col gap-0.5"
    >
      <summary className="flex cursor-pointer select-none items-center gap-2" style={{ listStyle: "none" }}>
        <span className={active ? "pip pip--go" : "pip pip--crit"} />
        <span className="label">AGY</span>
        <span className="label" style={{ marginLeft: "auto", opacity: 0.6 }}>
          {open ? "▾" : "▸"}
        </span>
      </summary>
      <div className="mt-1 flex flex-col gap-1.5">
        {empty ? (
          <span className="label pl-2" style={{ opacity: 0.6 }}>
            awaiting /quota…
          </span>
        ) : (
          <>
            <AgyGroupBlock title="Gemini 4 Argon" group={agy?.argon} now={now} />
            <AgyGroupBlock title="Gemini Models" group={agy?.gemini} now={now} />
            <AgyGroupBlock title="Claude & GPT Models" group={agy?.["3p"]} now={now} />
          </>
        )}
      </div>
    </details>
  );
}
