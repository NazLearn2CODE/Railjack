import { useEffect, useState, type FC } from "react";
import { useStore, dockOpenFor, type ModuleConfig } from "../store";
import CockpitControls from "./CockpitControls";

export default function FramePanel({ panels }: { panels: Record<string, FC<{ module: ModuleConfig }>> }) {
  const modules = useStore((s) => s.config?.modules) ?? [];
  const activeId = useStore((s) => s.activeModuleId);
  const active = modules.find((m) => m.id === activeId) ?? null;
  const iframeMods = modules.filter((m) => m.kind === "iframe");
  // Panel modules mount on first visit and then STAY mounted (hidden when
  // inactive), so switching modules never resets their state — e.g. the
  // Newsroom Queue story + infographic results survive a trip to T3 Code
  // (Naz 2026-12-16). Iframe-backed panels (T3 Code) are eager as before.
  const [visited, setVisited] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (activeId && !visited.has(activeId)) setVisited((v) => new Set(v).add(activeId));
  }, [activeId, visited]);
  const persistentPanelMods = modules.filter(
    (m) =>
      m.kind === "panel" &&
      Boolean(m.panel && panels[m.panel]) &&
      (Boolean(m.url) || visited.has(m.id) || m.id === activeId),
  );
  const activeIsPersistent = Boolean(active && persistentPanelMods.some((m) => m.id === active.id));
  const Panel = active?.panel ? panels[active.panel] : undefined;

  // LIVE dock toggle. The button only appears when a `dock:` is configured for
  // this machine; it flips the dock open/closed for the current module. Its
  // highlighted state mirrors whether the dock is currently showing.
  const hasDock = useStore((s) => Boolean(s.config?.dock));
  const dockOpen = useStore((s) => s.dockOpen);
  const toggleDock = useStore((s) => s.toggleDock);
  const liveOn = dockOpenFor(dockOpen, active ?? undefined);

  return (
    <section className="hud hud--glass hud--bracket reveal reveal-3 m-2 flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 flex-wrap border-b border-edge bg-panel px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span className="panel-title">▸ {active?.title ?? "—"}</span>
          {hasDock && active && (
            <button
              onClick={() => toggleDock(active.id)}
              // btn--compact matches the BOOTSTRAP button's height (3px/8px pad,
              // 11px font). Highlighted (btn--signal) when open, dim otherwise.
              className={`btn btn--compact hud--bracket flex items-center gap-1.5 ${liveOn ? "btn--signal" : "opacity-60"}`}
              title={liveOn ? "Hide the LIVE terminal" : "Show the LIVE terminal"}
              aria-pressed={liveOn}
            >
              <span className={liveOn ? "pip pip--go" : "pip"} aria-hidden />
              <span>LIVE</span>
            </button>
          )}
        </div>
        <CockpitControls />
      </div>

      <div className="relative min-h-0 flex-1">
        {/*
          CRITICAL: every iframe module is rendered ONCE here and toggled via
          CSS display. We never conditionally unmount on module switch — a
          remount reloads the tmux terminal session (the #1 regression).
        */}
        {iframeMods.map((m) => (
          <iframe
            key={m.id}
            /* Loopback-host match: an iframe auth cookie set on 127.0.0.1 never
               rides on an iframe loaded from localhost (different cookie
               host) — rewrite the iframe's loopback host to match the page
               host so the browser treats it as same-site and sends the
               cookie. (Naz: "localhost:8700 still shows the auth wall") */
            src={(() => {
              if (!m.url) return m.url;
              try {
                const u = new URL(m.url);
                if ((u.hostname === "127.0.0.1" || u.hostname === "localhost")
                    && (u.hostname !== window.location.hostname))
                  u.hostname = window.location.hostname;
                return u.toString();
              } catch { return m.url; }
            })()}
            title={m.title}
            allow="microphone"
            className="absolute inset-0 h-full w-full border-0"
            style={{ display: activeId === m.id ? "block" : "none" }}
          />
        ))}

        {/* Persistent panel modules: mount once, hide when inactive. visibility
            (not display:none) keeps each panel's scroll position intact. */}
        {persistentPanelMods.map((m) => {
          const PersistentPanel = panels[m.panel!];
          return (
            <div
              key={m.id}
              className="absolute inset-0 overflow-hidden"
              style={{ visibility: activeId === m.id ? "visible" : "hidden" }}
              aria-hidden={activeId !== m.id}
            >
              <PersistentPanel module={m} />
            </div>
          );
        })}

        {/* Standard panel modules: render their registered component, else a placeholder. */}
        {active?.kind === "panel" &&
          !activeIsPersistent &&
          (Panel ? (
            <div className="absolute inset-0 overflow-hidden">
              <Panel module={active} />
            </div>
          ) : (
            <div className="absolute inset-0 flex items-center justify-center">
              <div className="text-center">
                <div className="panel-title mb-2">{active.title}</div>
                <div className="label">COMING SOON</div>
              </div>
            </div>
          ))}
      </div>
    </section>
  );
}
