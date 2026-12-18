import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJSON } from "../api";
import type { ModuleConfig } from "../store";

/**
 * NEWSROOM panel — thin HUD over the newsroom skill CLI (queue.py +
 * nl_append.py). Queue list with author filter, story detail pane with an
 * editable script area, SEND TO NL (append to bottom of selected tab + auto-mark),
 * SEND TO RADIO (section/block/slot fill), and a Document Generator tab.
 *
 * SEND TO NL appends the script to the bottom of the chosen rundown tab
 * (/api/newsroom/append — NL/AM/MID/EVE); SEND TO RADIO fills a slot in the
 * daily Radio script (/api/newsroom/radio/fill).
 *
 * REWRITE runs the Script-box text through the backend Rules-Gem pass
 * (/api/newsroom/rewrite, source-only — keeps Thai names/titles in the
 * original script) and renders the finished two-layer script in an embedded
 * iframe; "⇐ load into Script" pulls it into the editable box before SEND TO NL.
 */

// Wrap the rewritten script in a self-contained dark HTML doc for the iframe.
const escapeHtml = (s: string) =>
  s.replace(/[&<>]/g, (c) => (({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }) as Record<string, string>)[c]);
const rewriteDoc = (body: string, muted = false) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>` +
  `body{margin:0;padding:12px;background:#0b0f14;` +
  `color:${muted ? "#5f7285" : "#c8d3df"};` +
  `font:17px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;` +
  `white-space:pre-wrap;word-wrap:break-word}</style></head><body>${escapeHtml(body)}</body></html>`;

const renderRewritePreview = (text: string, seoBlock: string) => {
  // Peel a leading "EN: … / TH: …" title pair (from the JSON rewrite) into a
  // styled header; the rest is the body. Falls back to rendering the whole text
  // if the header isn't present, so older/plain output still shows correctly.
  let headerHtml = "";
  let bodyText = text;
  const m = text.match(/^EN:[ \t]*(.*)\r?\nTH:[ \t]*(.*)\r?\n+([\s\S]*)$/);
  if (m) {
    const [, en, th, rest] = m;
    headerHtml =
      `<div style="margin-bottom:12px;border-bottom:1px solid #445566;padding-bottom:8px;line-height:1.55">` +
      (en ? `<div><span style="color:#5f7285;font-size:12px">EN&nbsp;&nbsp;</span><span style="color:#e6edf3;font-weight:600">${escapeHtml(en)}</span></div>` : "") +
      (th ? `<div><span style="color:#5f7285;font-size:12px">TH&nbsp;&nbsp;</span><span style="color:#e6edf3;font-weight:600">${escapeHtml(th)}</span></div>` : "") +
      `</div>`;
    bodyText = rest;
  }
  // Convert **name** → <strong> and ~~date~~ → <u>; escape everything else.
  // Split on both marker patterns in one pass so they can interleave naturally.
  const htmlText = bodyText
    .split(/(\*\*[^*]+\*\*|~~[^~]+~~)/g)
    .map((part) => {
      if (part.startsWith("**") && part.endsWith("**")) {
        return `<strong>${escapeHtml(part.slice(2, -2))}</strong>`;
      }
      if (part.startsWith("~~") && part.endsWith("~~")) {
        return `<u>${escapeHtml(part.slice(2, -2))}</u>`;
      }
      return escapeHtml(part);
    })
    .join("");

  const seoHtml = seoBlock
    ? `<div style="margin-top:16px;border-top:1px solid #445566;padding-top:12px;color:#8fa5b8"><div style="font-weight:600;margin-bottom:8px">AI SEO BLOCK</div><div style="white-space:pre-wrap;font-size:15px">${escapeHtml(seoBlock)}</div></div>`
    : "";

  return (
    `<!doctype html><html><head><meta charset="utf-8"><style>` +
    `body{margin:0;padding:12px;background:#0b0f14;color:#c8d3df;font:17px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-wrap:break-word}` +
    `strong{color:#7dd3fc;font-weight:600}` +
    `u{text-decoration:underline;text-underline-offset:3px;color:#fbbf60}` +
    `</style></head><body>${headerHtml}${htmlText}${seoHtml}</body></html>`
  );
};

// "load into Script" used to drop the SEO block and the footage code on the floor.
// Compose all three, skipping whatever is absent, so the Script box holds what
// SEND TO NL / SEND TO RADIO should actually carry.
const buildLoadText = (body: string, seoBlock: string, footage?: string) =>
  [footage?.trim(), body.trim(), seoBlock.trim()].filter(Boolean).join("\n\n");

// ── INFOGRAPHICS ([inf]…[inf/] 4-prompt pack) — Somatic a136e68/96c495d port
// (2026-12-16). Dropdowns load from GET /api/newsroom/infographic/catalog.
interface InfCatalogStyle {
  id: string;
  label: string;
  tone: "serious" | "not-so-serious";
  sub_tier: "serious" | "editorial-expressive" | "playful";
  cluster: string;
  bg_tone: "dark" | "light";
  moods: string[];
}

interface InfCatalogMotion {
  id: string;
  label: string;
  tone: "serious" | "not-so-serious";
  sub_tier: "serious" | "editorial-expressive" | "playful";
  cluster: string;
  kinds: string[];
  moods: string[];
}

interface InfographicMotionMeta {
  id: string;
  label: string;
  tone?: string;
  sub_tier?: string;
  kinds?: string[];
  pick_source?: string;
}

interface InfographicFile {
  index?: number;
  label?: string;
  serious_still_prompt?: string;
  lighter_still_prompt?: string;
  serious_motion_prompt?: string;
  lighter_motion_prompt?: string;
  serious_motion?: InfographicMotionMeta;
  lighter_motion?: InfographicMotionMeta;
  image_prompt?: string;
  loop_prompt_text?: string;
  motion?: InfographicMotionMeta;
  runtime?: InfographicRuntime;
}

interface InfographicRuntime {
  seconds: string | null;
  frames: number | null;
  fps: number;
  source: "default" | "explicit" | "paragraphs";
  shots?: { seconds: string; frames: number }[];
  marker: string;
  error: string | null;
}

type DioramaLookChoice = "auto" | "stroked-toon" | "papercraft-cutout" | "tiltshift-clay" | "nocturne-glow" | "glass-caustic";

interface ThreejsPromptResult {
  block: number;
  look: string;
  filename: string;
  content: string;
  runtime: InfographicRuntime;
  content_kind: string;
  style: { id: string; label: string; source: string };
  motion: { id: string; label: string; source: string; validated: boolean };
  lighting?: { id: string; label: string; source?: string };
  camera?: { id: string; label: string; source?: string };
  camera_mode?: "still-loop" | "tour";
  shots?: { seconds: string; frames: number; start: number; end: number }[];
  jev?: { used: boolean; model: string | null; skipped: string | null };
  palette?: { id: string; name: string };
  currency?: { symbol: string; name: string };
  notes: string[];
}

interface InfographicMd {
  path: string;
  filename: string;
  rel_path: string;
  content: string;
}

interface InfographicLook {
  style: {
    id: string;
    label: string;
    tone?: string;
    sub_tier?: string;
    cluster?: string;
    bg_tone?: string;
    matched_moods?: string[];
    pick_source?: string;
  };
  palette: {
    id: string;
    name: string;
    tone?: string;
    accent?: string;
    bg?: string[];
    pick_source?: string;
  };
}

interface InfographicResult {
  runtimes?: InfographicRuntime[];
  slug: string;
  dir: string;
  blocks: number;
  style?: InfographicLook["style"] & { mood_source?: string; jev_model?: string | null };
  palette?: InfographicLook["palette"];
  looks?: {
    serious: InfographicLook;
    lighter: InfographicLook;
  };
  md?: InfographicMd;
  files: InfographicFile[];
  errors: string[];
  warnings: string[];
}

// Annotated-script preview: same mono shell as the rewrite preview, but the
// ----- INFOGRAPHIC … ----- blocks and their field lines are amber so Naz can
// see at a glance which paragraphs got picked.
const renderInfographicPreview = (text: string) => {
  const html = text
    .split("\n")
    .map((line) => {
      const esc = escapeHtml(line);
      if (/^-{3,}\s*INFOGRAPHIC:|^-{5,}$/.test(line.trim())) {
        return `<div style="color:#fbbf60;font-weight:600">${esc}</div>`;
      }
      if (/^\s*(Why:|Broadcast Infographic Pro:|Information Intake:|News fact \+ data point:)/.test(line)) {
        return `<div style="color:#fbbf60">${esc}</div>`;
      }
      return `<div>${esc || "&nbsp;"}</div>`;
    })
    .join("");
  return (
    `<!doctype html><html><head><meta charset="utf-8"><style>` +
    `body{margin:0;padding:12px;background:#0b0f14;color:#c8d3df;` +
    `font:16px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;word-wrap:break-word}` +
    `</style></head><body>${html}</body></html>`
  );
};

interface Story {
  id: string;
  date: string;
  author: string;
  footage_code: string;
  rundown: string;
  title: string;
  shortdesc: string;
  detail: string;
  link: string;
  done?: boolean;
}
interface Queue {
  date: string;
  author: string;
  count: number;
  articles: Story[];
}
interface RadioFolder {
  id?: string;
  name: string;
}

interface RadioCounts {
  weekend: number;
  weekday: number;
  sheet: number;
  planned: number;
  to_create: number;
  skipped: number;
}

interface RadioItem {
  name: string;
  kind?: string;
  id?: string;
  link?: string;
}

interface RadioResponse {
  folder?: RadioFolder;
  dry_run?: boolean;
  counts?: RadioCounts;
  to_create?: RadioItem[];
  created?: RadioItem[];
  skipped?: RadioItem[];
  _fatal?: string;
}

interface NewslineFolder {
  id?: string;
  name: string;
  created?: boolean;
}

interface NewslineCounts {
  planned: number;
  to_create: number;
  skipped: number;
}

interface NewslineItem {
  name: string;
  day?: number;
  id?: string;
  link?: string;
}

interface NewslineResponse {
  year_folder?: NewslineFolder;
  month_folder?: NewslineFolder;
  dry_run?: boolean;
  counts?: NewslineCounts;
  to_create?: NewslineItem[];
  created?: NewslineItem[];
  skipped?: NewslineItem[];
  _fatal?: string;
}

interface NewslineReportsResponse {
  dry_run?: boolean;
  idempotent?: boolean;
  period?: string | number;
  fy_be?: number;
  start?: string;
  end?: string;
  start_display?: string;
  end_display?: string;
  start_display_th?: string;
  end_display_th?: string;
  cover_filename?: string;
  log_filename?: string;
  weekday_count?: number;
  rows?: string[];
  folder?: {
    id?: string;
    name?: string;
    created?: boolean;
  };
  cover?: {
    id?: string;
    name?: string;
    url?: string;
    template_id?: string;
  };
  log?: {
    id?: string;
    name?: string;
    url?: string;
    template_id?: string;
  };
  created?: Array<{
    id?: string;
    name?: string;
    url?: string;
  }>;
  skipped?: string[];
  _fatal?: string;
}

interface DailyDocItem {
  id: string;
  name: string;
  url?: string;
  modified?: string;
}

interface ReportDocItem {
  id: string;
  name: string;
  url?: string;
}

interface ReportAutofillDay {
  date_display: string;
  date_ce?: string;
  newsline_url?: string | null;
  nbtwb_url?: string | null;
  newsline_linked?: boolean;
  nbtwb_linked?: boolean;
  newsline_manual?: boolean;
  newsline_slot?: {
    start: number;
    end: number;
    linked: boolean;
    url: string | null;
  };
  nbtwb_slot?: {
    start: number;
    end: number;
    linked: boolean;
    url: string | null;
  };
}

interface ReportAutofillMissing {
  date_display: string;
  which: string[];
}

interface ReportAutofillPreviewResponse {
  doc?: {
    id: string;
    name: string;
    url: string;
  };
  days: ReportAutofillDay[];
  missing: ReportAutofillMissing[];
  errors?: string[];
  total_days?: number;
  filled_count?: number;
  _fatal?: string;
}

interface RecordingPreviewResponse {
  script_doc: string;
  date?: string;
  rundown_name?: string;
  prompter_name?: string;
  target_names?: string[];
  rundown_doc?: string;
  prompter_doc?: string;
  rundown_url?: string;
  prompter_url?: string;
  eve?: { header: string; lines: string[]; tables: string[] };
  nl?: { header: string; lines: string[]; tables: string[] };
  prompter?: { eve_rows: string[]; nl_rows: string[] };
  errors?: string[];
  warnings?: string[];
  applied?: boolean;
  renamed_to?: string;
  rundown_tables?: number;
  prompter_tables?: number;
}

interface ReportAutofillApplyResponse {
  doc?: {
    id: string;
    name: string;
    url: string;
  };
  filled: Array<{
    date: string;
    newsline: boolean;
    nbtwb: boolean;
  }>;
  missing: ReportAutofillMissing[];
  requests: number;
  dry_run?: boolean;
  _fatal?: string;
}

interface NewslineRundownResponse {
  dry_run?: boolean;
  success?: boolean;
  daily_doc?: {
    doc_id: string;
    title: string;
    date?: string;
    date_display?: string;
    header?: string;
    header_date?: string;
    anchor?: string;
    headlines?: string[];
    headline_count?: number;
  };
  headlines?: string[];
  headline_count?: number;
  target_monthly_doc?: {
    id: string;
    name: string;
    url?: string;
    action?: string;
    existing_dates?: string[];
    total_days?: number;
  };
  _fatal?: string;
}

interface MonthMatchingDocItem {
  id: string;
  name: string;
  url?: string;
  date: string;
  date_iso: string;
  date_display: string;
  day: number;
  action?: string;
}

interface MonthFilledDayItem {
  date: string;
  date_display?: string;
  doc_id: string;
  doc_name: string;
  headlines: number;
  action: string;
}

interface MonthSkippedDayItem {
  date: string;
  doc_id: string;
  doc_name: string;
  reason: string;
}

interface NewslineMonthRundownResponse {
  dry_run?: boolean;
  success?: boolean;
  month?: string;
  month_display?: string;
  year?: number;
  month_num?: number;
  fy_be?: number;
  target_monthly_doc?: {
    id: string;
    name: string;
    url?: string;
    existing_dates?: string[];
    total_existing_days?: number;
  };
  matching_docs?: MonthMatchingDocItem[];
  days_filled?: MonthFilledDayItem[];
  days_skipped?: MonthSkippedDayItem[];
  counts?: {
    total_matched: number;
    to_insert?: number;
    to_replace?: number;
    filled?: number;
    skipped?: number;
  };
  _fatal?: string;
}

interface DocgenPeriodDoc {
  type: "cover" | "log" | "rundown";
  name: string;
  template_id: string;
  exists?: boolean;
  id?: string;
  url?: string;
}

interface DocgenPeriod {
  period: string;
  period_num: number;
  month_num: number;
  month_thai: string;
  cal_be_year: number;
  docs: DocgenPeriodDoc[];
}

interface NewslineDocgenResponse {
  dry_run?: boolean;
  success?: boolean;
  fy_be?: number;
  period?: number | null;
  folder?: {
    id?: string;
    name?: string;
    exists?: boolean;
  };
  periods?: DocgenPeriod[];
  total_planned?: number;
  existing_count?: number;
  to_create_count?: number;
  created?: Array<{
    name: string;
    id: string;
    url?: string;
    type?: string;
    period?: string;
  }>;
  skipped?: Array<{
    name: string;
    id: string;
    url?: string;
    type?: string;
    period?: string;
  }>;
  created_count?: number;
  skipped_count?: number;
  _fatal?: string;
}

interface NewsDoc {
  id: string;
  name: string;
  link?: string;
  kind?: "weekday" | "weekend";
  date?: string;
}

interface BrowseFolder {
  id: string;
  name: string;
}

interface NewsBrowseResponse {
  parent: string;
  folders: BrowseFolder[];
  docs: NewsDoc[];
}

interface NewsArticle {
  title: string;
  url: string;
  source: string;
  date: string;
  content: string;
  words: number;
  region?: string;
  rewritten?: boolean;
}

interface NewsReportResponse {
  category: "global" | "business";
  results: NewsArticle[];
  count: number;
  mtime: number;
}

interface NewsFillWritten {
  tab: string;
  slot: number;
  title: string;
  region?: string;
}

interface NewsFillSkipped {
  tab: string;
  slot: number;
  reason: string;
}

interface NewsFillApplyResponse {
  doc_id: string;
  category: string;
  written: NewsFillWritten[];
  skipped: NewsFillSkipped[];
  auto?: boolean;
  picked?: number;
}

interface NewsFormatResponse {
  doc_id: string;
  tabs: string[];
  bolded: string[];
  underlined: string[];
  names_skipped: boolean;
}

const CT: Record<string, string> = { "content-type": "application/json" };

// Compact Drive folder/doc picker — reuses GET /api/newsroom/radio/news/browse
// (the same one-level tree walk loadBrowse() drives for the News Fill tab).
// Two independent instances live side-by-side (NL + Radio), each rooted at
// its own home folder, so the drilling state can't be shared with loadBrowse's
// single browseStack — this packages the same fetch/drill/breadcrumb pattern
// per-instance instead. Picking a doc is additive; "auto (today)" (picked ===
// null) keeps the existing auto-resolve path.
function DocPicker({
  rootId,
  rootLabel,
  picked,
  onPick,
  label,
  all,
}: {
  rootId: string;
  rootLabel: string;
  picked: NewsDoc | null;
  onPick: (doc: NewsDoc | null) => void;
  label: string;
  all?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [stack, setStack] = useState<BrowseFolder[]>([{ id: rootId, name: rootLabel }]);
  const [folders, setFolders] = useState<BrowseFolder[]>([]);
  const [docs, setDocs] = useState<NewsDoc[]>([]);
  const [loading, setLoading] = useState(false);
  const loadedRoot = useRef<string | null>(null);

  const load = useCallback(async (folderId: string) => {
    setLoading(true);
    try {
      const data = await fetchJSON<NewsBrowseResponse>(
        `/api/newsroom/radio/news/browse?parent=${encodeURIComponent(folderId)}${all ? "&all_docs=true" : ""}`,
      );
      setFolders(Array.isArray(data?.folders) ? data.folders : []);
      setDocs(Array.isArray(data?.docs) ? data.docs : []);
    } catch {
      setFolders([]);
      setDocs([]);
    } finally {
      setLoading(false);
    }
  }, [all]);

  useEffect(() => {
    if (open && loadedRoot.current !== rootId) {
      loadedRoot.current = rootId;
      setStack([{ id: rootId, name: rootLabel }]);
      void load(rootId);
    }
  }, [open, rootId, rootLabel, load]);

  const enter = (f: BrowseFolder) => {
    setStack((s) => [...s, f]);
    void load(f.id);
  };
  const jump = (idx: number) => {
    const target = stack[idx];
    setStack((s) => s.slice(0, idx + 1));
    void load(target.id);
  };

  return (
    <label className="flex flex-col gap-0.5">
      <span className="label" style={{ fontSize: 9 }}>{label}</span>
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          className="btn btn--compact"
          onClick={() => setOpen((o) => !o)}
          title="Pick a target doc (default: today's auto-resolve)"
          style={{ maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        >
          {picked ? picked.name : "auto (today)"}
        </button>
        {picked && (
          <button
            type="button"
            className="btn btn--compact"
            onClick={() => window.open(picked.link || `https://docs.google.com/document/d/${picked.id}/edit`, "_blank", "noopener,noreferrer")}
            title={`Open ${picked.name} in Google Docs ลิ้งค์`}
          >
            ลิ้งค์
          </button>
        )}
      </div>
      {open && (
        <div
          className="flex flex-col gap-1 border border-edge p-2"
          style={{ background: "var(--color-void)", minWidth: 240, maxWidth: 340, position: "relative", zIndex: 5 }}
        >
          <div className="flex flex-wrap items-center gap-1 mono text-xs">
            {stack.map((crumb, idx) => (
              <span key={crumb.id} className="flex items-center gap-1">
                {idx > 0 && <span style={{ color: "var(--color-muted)" }}>▸</span>}
                <button
                  className="mono"
                  onClick={() => jump(idx)}
                  disabled={idx === stack.length - 1}
                  style={{
                    background: "none",
                    border: "none",
                    padding: 0,
                    cursor: idx === stack.length - 1 ? "default" : "pointer",
                    color: idx === stack.length - 1 ? "var(--color-phosphor)" : "var(--color-signal)",
                  }}
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </div>
          <div className="flex flex-col overflow-auto border border-edge" style={{ maxHeight: 150 }}>
            {loading ? (
              <span className="label mono text-xs p-2">— loading —</span>
            ) : folders.length === 0 && docs.length === 0 ? (
              <span className="label mono text-xs p-2">— empty folder —</span>
            ) : (
              <>
                {folders.map((f) => (
                  <button
                    key={f.id}
                    className="mono text-xs flex items-center gap-1.5 px-2 py-1 text-left"
                    onClick={() => enter(f)}
                    style={{
                      background: "none",
                      border: "none",
                      borderBottom: "1px solid var(--color-edge-soft)",
                      color: "var(--color-phosphor-dim)",
                      cursor: "pointer",
                    }}
                  >
                    <span>📁</span>
                    <span className="flex-1 truncate">{f.name}</span>
                    <span style={{ color: "var(--color-muted)" }}>▸</span>
                  </button>
                ))}
                {docs.map((doc) => (
                  <button
                    key={doc.id}
                    className="mono text-xs flex items-center gap-1.5 px-2 py-1 text-left"
                    onClick={() => {
                      onPick(doc);
                      setOpen(false);
                    }}
                    style={{
                      background: "none",
                      border: "none",
                      borderBottom: "1px solid var(--color-edge-soft)",
                      color: "var(--color-phosphor)",
                      cursor: "pointer",
                    }}
                  >
                    <span>📄</span>
                    <span className="flex-1 truncate">{doc.name}</span>
                  </button>
                ))}
              </>
            )}
          </div>
          {picked && (
            <button
              className="mono text-xs"
              onClick={() => {
                onPick(null);
                setOpen(false);
              }}
              style={{ background: "none", border: "none", padding: 0, color: "var(--color-hazard)", cursor: "pointer", textAlign: "left" }}
            >
              ✕ clear (use auto-resolve)
            </button>
          )}
        </div>
      )}
    </label>
  );
}

export default function NewsroomPanel({ module: _module }: { module: ModuleConfig }) {
  const [tab, setTab] = useState<"queue" | "docgen" | "radio" | "reports">("queue");
  const [queue, setQueue] = useState<Queue | null>(null);
  const [selected, setSelected] = useState<Story | null>(null);
  const [sendText, setSendText] = useState("");
  const [author, setAuthor] = useState("Chompatsorn");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [rewritten, setRewritten] = useState("");
  const [seo, setSeo] = useState("");
  const [rewriting, setRewriting] = useState(false);
  const [infoSuggesting, setInfoSuggesting] = useState(false);
  const [infoAnnotated, setInfoAnnotated] = useState("");
  const [infoJev, setInfoJev] = useState<string | null>(null);
  const [converting, setConverting] = useState(false);
  // Thai-name fact-check surfaced from CONVERT / rewrite (advisory, 2026-08-27)
  const [nameNote, setNameNote] = useState<string | null>(null);
  // Structured unverified warnings for the ＋wiki register buttons (2026-09-01 port)
  const [nameWarnings, setNameWarnings] = useState<
    { kind: string; name?: string; english?: string | null }[]
  >([]);
  const [styleNote, setStyleNote] = useState<string | null>(null);
  // Jev judgment gates (names-needing-Thai + emphasis picks) — advisory,
  // metered, cached by text hash (2026-09-22)
  const [jevNote, setJevNote] = useState<string | null>(null);
  const [copiedQueuePrompt, setCopiedQueuePrompt] = useState(false);
  const [infStyle, setInfStyle] = useState("auto");
  const [infMotion, setInfMotion] = useState("auto");
  const [infCatalog, setInfCatalog] = useState<{ styles: InfCatalogStyle[]; motions: InfCatalogMotion[] }>({
    styles: [],
    motions: [],
  });
  const [copiedPromptKey, setCopiedPromptKey] = useState<string | null>(null);
  const [copiedInfMd, setCopiedInfMd] = useState(false);
  useEffect(() => {
    let active = true;
    fetch("/api/newsroom/infographic/catalog")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data && Array.isArray(data.styles) && Array.isArray(data.motions)) {
          setInfCatalog({ styles: data.styles, motions: data.motions });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const [infGenerating, setInfGenerating] = useState(false);
  const [infResult, setInfResult] = useState<InfographicResult | null>(null);
  const [copiedInfPath, setCopiedInfPath] = useState(false);
  // 🧊 Three.js prompts (on demand, per block, no model) — ported from Somatic.
  // Built from infSourceText (the text the result came from) so block
  // numbering can't drift if the Script box is edited afterwards.
  const [infSourceText, setInfSourceText] = useState("");
  const [tjsLook, setTjsLook] = useState<Record<number, DioramaLookChoice>>({});
  const [tjsScheme, setTjsScheme] = useState<Record<number, string>>({});
  const [tjsSchemes, setTjsSchemes] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    fetch("/api/newsroom/infographic/threejs/schemes")
      .then((r) => (r.ok ? r.json() : []))
      .then((d) => setTjsSchemes(Array.isArray(d) ? d : []))
      .catch(() => {});
  }, []);
  const [tjsResult, setTjsResult] = useState<Record<number, ThreejsPromptResult>>({});
  const [tjsError, setTjsError] = useState<Record<number, string>>({});
  const [tjsBusy, setTjsBusy] = useState<number | null>(null);
  const [tjsCopied, setTjsCopied] = useState<number | null>(null);
  const [tjsCustomMotion, setTjsCustomMotion] = useState("");

  // RADIO Document Generator state
  const now = new Date();
  const [radioYear, setRadioYear] = useState<number>(now.getFullYear());
  const [radioMonth, setRadioMonth] = useState<number>(now.getMonth() + 1);
  const [radioSheetName, setRadioSheetName] = useState<string>("");
  const [radioPreview, setRadioPreview] = useState<RadioResponse | null>(null);
  const [radioResult, setRadioResult] = useState<RadioResponse | null>(null);
  const [radioLoading, setRadioLoading] = useState<boolean>(false);
  const [radioGenerating, setRadioGenerating] = useState<boolean>(false);

  // NEWSLINE Document Generator state (mirrors radio docgen; no sheet-name field
  // — newsline has no spreadsheet, just daily docs date-stamped from a template).
  const [docGenMode, setDocGenMode] = useState<"radio" | "newsline">("radio");
  const [nlGenYear, setNlGenYear] = useState<number>(now.getFullYear());
  const [nlGenMonth, setNlGenMonth] = useState<number>(now.getMonth() + 1);
  const [nlGenPreview, setNlGenPreview] = useState<NewslineResponse | null>(null);
  const [nlGenResult, setNlGenResult] = useState<NewslineResponse | null>(null);
  const [nlGenLoading, setNlGenLoading] = useState<boolean>(false);
  const [nlGenGenerating, setNlGenGenerating] = useState<boolean>(false);

  // NEWSLINE Reports v2 state (3 sub-tabs: ① NL Rundown, ② Monthly Report, ③ NL Docgen)
  const [reportSubTab, setReportSubTab] = useState<"rundown" | "monthly" | "docgen" | "recording">("rundown");

  // Sub-tab ①: NEWSLINE Rundown state
  const [rundownMode, setRundownMode] = useState<"single" | "month">("single");
  const [dailyDocId, setDailyDocId] = useState<string>("");
  const [monthlyDocId, setMonthlyDocId] = useState<string>("");
  const [recentDailyDocs, setRecentDailyDocs] = useState<DailyDocItem[]>([]);
  const [loadingDailyDocs, setLoadingDailyDocs] = useState<boolean>(false);
  const [nlRundownPreview, setNlRundownPreview] = useState<NewslineRundownResponse | null>(null);
  const [nlRundownResult, setNlRundownResult] = useState<NewslineRundownResponse | null>(null);
  const [nlRundownLoading, setNlRundownLoading] = useState<boolean>(false);
  const [nlRundownFilling, setNlRundownFilling] = useState<boolean>(false);

  // Sub-tab ①: Bulk Month-Fill state
  const defaultMonthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const [bulkMonth, setBulkMonth] = useState<string>(defaultMonthStr);
  const [bulkMonthDocId, setBulkMonthDocId] = useState<string>("");
  const [monthPreview, setMonthPreview] = useState<NewslineMonthRundownResponse | null>(null);
  const [monthResult, setMonthResult] = useState<NewslineMonthRundownResponse | null>(null);
  const [monthLoading, setMonthLoading] = useState<boolean>(false);
  const [monthFilling, setMonthFilling] = useState<boolean>(false);

  // Sub-tab ②: Monthly Report state (existing cover + log generator)
  const defaultStartStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
  const defaultEndStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()).padStart(2, "0")}`;
  const [repPeriod, setRepPeriod] = useState<string>("5");
  const [repStart, setRepStart] = useState<string>(defaultStartStr);
  const [repEnd, setRepEnd] = useState<string>(defaultEndStr);
  const [repPreview, setRepPreview] = useState<NewslineReportsResponse | null>(null);
  const [repResult, setRepResult] = useState<NewslineReportsResponse | null>(null);
  const [repLoading, setRepLoading] = useState<boolean>(false);
  const [repGenerating, setRepGenerating] = useState<boolean>(false);

  // Sub-tab ②: Auto-fill show links state
  const [autofillDocId, setAutofillDocId] = useState<string>("");
  const [autofillDocInput, setAutofillDocInput] = useState<string>("");
  const [reportDocs, setReportDocs] = useState<ReportDocItem[]>([]);
  const [loadingReportDocs, setLoadingReportDocs] = useState<boolean>(false);
  const [autofillPreview, setAutofillPreview] = useState<ReportAutofillPreviewResponse | null>(null);
  const [manualLinks, setManualLinks] = useState<Record<string, string>>({});
  const [recScriptDoc, setRecScriptDoc] = useState("");
  const [recPreview, setRecPreview] = useState<RecordingPreviewResponse | null>(null);
  const [recLoading, setRecLoading] = useState(false);
  const [recApplying, setRecApplying] = useState(false);
  const [autofillApplyResult, setAutofillApplyResult] = useState<ReportAutofillApplyResponse | null>(null);
  const [autofillLoading, setAutofillLoading] = useState<boolean>(false);
  const [autofillApplying, setAutofillApplying] = useState<boolean>(false);

  // Sub-tab ③: NL Document Generator state (12 months x 3 templates bulk scaffold)
  const MONTHS_FY_ORDER = [
    { period: 1, month: 10, name_th: "ตุลาคม", year_offset: -1 },
    { period: 2, month: 11, name_th: "พฤศจิกายน", year_offset: -1 },
    { period: 3, month: 12, name_th: "ธันวาคม", year_offset: -1 },
    { period: 4, month: 1, name_th: "มกราคม", year_offset: 0 },
    { period: 5, month: 2, name_th: "กุมภาพันธ์", year_offset: 0 },
    { period: 6, month: 3, name_th: "มีนาคม", year_offset: 0 },
    { period: 7, month: 4, name_th: "เมษายน", year_offset: 0 },
    { period: 8, month: 5, name_th: "พฤษภาคม", year_offset: 0 },
    { period: 9, month: 6, name_th: "มิถุนายน", year_offset: 0 },
    { period: 10, month: 7, name_th: "กรกฎาคม", year_offset: 0 },
    { period: 11, month: 8, name_th: "สิงหาคม", year_offset: 0 },
    { period: 12, month: 9, name_th: "กันยายน", year_offset: 0 },
  ];
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;
  const defaultFyBe = currentYear + 543 + (currentMonth >= 10 ? 1 : 0);
  const [bulkFyBe, setBulkFyBe] = useState<string>(String(defaultFyBe));
  const [bulkPeriod, setBulkPeriod] = useState<string>("all");
  const [bulkPreview, setBulkPreview] = useState<NewslineDocgenResponse | null>(null);
  const [bulkResult, setBulkResult] = useState<NewslineDocgenResponse | null>(null);
  const [bulkLoading, setBulkLoading] = useState<boolean>(false);
  const [bulkGenerating, setBulkGenerating] = useState<boolean>(false);

  // RADIO News Fill state — folder browser (RT-2026 → month → day)
  const RRT_PARENT = "1LSw5NwDhwg7PE9pJUO6jKPcd3yFBCOI9";
  const [browseStack, setBrowseStack] = useState<BrowseFolder[]>([
    { id: RRT_PARENT, name: "RT 2026" },
  ]);
  const [browseFolders, setBrowseFolders] = useState<BrowseFolder[]>([]);
  const [browseDocs, setBrowseDocs] = useState<NewsDoc[]>([]);
  const [browseLoading, setBrowseLoading] = useState<boolean>(false);
  const [selectedDoc, setSelectedDoc] = useState<NewsDoc | null>(null);
  const browseInit = useRef<boolean>(false);
  const [newsCategory, setNewsCategory] = useState<"global" | "business">("global");
  const [newsScouting, setNewsScouting] = useState<boolean>(false);
  // Per-lane scout dispatch badges (Naz 2026-09-10): persisted server-side so
  // the pill survives reloads. Loaded when the RADIO tab opens.
  // IDE SCOUT label flash (Naz 2026-09-10): "Copied HH:MM" for 5 s after a
  // click, then back to "IDE SCOUT" — the indicator lives ON the button.
  const [ideCopiedAt, setIdeCopiedAt] = useState<string | null>(null);
  // IDE FALLBACK (Somatic b240f7a port): copied flash + RADIO default-model badge.
  const [copiedRadioFallback, setCopiedRadioFallback] = useState<boolean>(false);
  const [radioModel, setRadioModel] = useState<{ model: string; zai_fallback: boolean } | null>(null);
  useEffect(() => {
    fetch("/api/newsroom/radio/model")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setRadioModel(d && typeof d.model === "string" ? d : null))
      .catch(() => {});
  }, []);
  const [newsReportLoading, setNewsReportLoading] = useState<boolean>(false);
  const [newsReport, setNewsReport] = useState<NewsReportResponse | null>(null);
  const [selectedArticles, setSelectedArticles] = useState<NewsArticle[]>([]);
  // Selection sequence map (url -> 1-based tick order), frozen across untick/retick (Naz 2026-11-05)
  const [selectionSeq, setSelectionSeq] = useState<Record<string, number>>({});
  const seqRef = useRef<number>(1);
  // Per-URL converted piece cache mirrored from /api/newsroom/radio/news/convert
  const [convertedMap, setConvertedMap] = useState<
    Record<
      string,
      {
        url: string;
        state: string;
        title?: string;
        body?: string;
        words?: number;
        title_problems?: string[];
        verify_block?: boolean;
      }
    >
  >({});
  const [convertingSel, setConvertingSel] = useState<boolean>(false);
  const [convertJob, setConvertJob] = useState<{
    convert_id?: string;
    status: string;
    total?: number;
    done?: number;
    failed?: number;
    pieces?: Array<{
      index: number;
      url: string;
      source_title: string;
      state: string;
      cached?: boolean;
      title?: string;
      words?: number;
      title_problems?: string[];
      verify_block?: boolean;
      error?: string | null;
    }>;
  } | null>(null);
  const [placement, setPlacement] = useState<{
    slots_total: number;
    slots_filled: number;
    slots_empty: number;
    plan: Array<{
      index: number;
      url: string;
      title: string;
      words: number;
      converted: boolean;
      title_problems?: string[];
      verify_block?: boolean;
      action: string;
      tab?: string | null;
      slot?: number | null;
      reason?: string | null;
    }>;
  } | null>(null);
  const [radioLoop, setRadioLoop] = useState<{
    loop_id?: string;
    status: string;
    total?: number;
    done?: number;
    failed?: number;
    skipped?: number;
    elapsed_s?: number;
    doc_check?: {
      total: number;
      filled: number;
      empty: string[];
      slots: Array<{ tab: string; slot: number; filled: boolean; title: string }>;
    } | null;
    format?: { ok?: boolean; bolded?: string[]; underlined?: string[]; error?: string } | null;
    pieces: Array<{
      index: number;
      title: string;
      region: string;
      state: string;
      passes: Array<{ pass: string; ok: boolean }>;
      verify?: {
        figures?: { ok?: boolean; mismatches?: unknown[] };
        freshness_hits?: Array<{ token: string }>;
        title_problems?: string[];
        verify_block?: boolean;
      } | null;
      slot?: { tab: string; slot: number } | null;
      words?: number;
      error?: string | null;
    }>;
  } | null>(null);
  const [newsApplying, setNewsApplying] = useState<boolean>(false);
  const [newsApplyResult, setNewsApplyResult] = useState<NewsFillApplyResponse | null>(null);
  // Cheap lane: exact-count scout + one-click autopilot (no human curation)
  const [newsCheapScouting, setNewsCheapScouting] = useState<boolean>(false);
  const [newsAutopiloting, setNewsAutopiloting] = useState<boolean>(false);
  // Publication polish — bold names + underline dates on the selected doc.
  const [newsFormatting, setNewsFormatting] = useState<boolean>(false);
  const [newsFormatResult, setNewsFormatResult] = useState<NewsFormatResponse | null>(null);

  // ---- Phase 2: NL slot-fill state ----
  // NL docs live at <archive>/YYYY/"YYYYMM MONTH"/"NL & NWB DDMMYY". Resolve the
  // CURRENT month folder so the picker opens straight on this month's daily docs
  // — pinning a month id rots on the 1st (e.g. 202607 JULY → 202608 AUG). Month
  // folder names share a consistent "YYYYMM " prefix, so the match is reliable;
  // falls back to the archive root if the year/month folder isn't found yet.
  const NL_ARCHIVE = "0BxI14z7NX9CIc3VJNGJwTGlJcG8";
  const [nlRoot, setNlRoot] = useState<BrowseFolder>({ id: NL_ARCHIVE, name: "NL Home" });
  useEffect(() => {
    let alive = true;
    (async () => {
      const d = new Date();
      const yyyy = String(d.getFullYear());
      const ym = yyyy + String(d.getMonth() + 1).padStart(2, "0");
      try {
        const yr = (await fetchJSON<NewsBrowseResponse>(
          `/api/newsroom/radio/news/browse?parent=${encodeURIComponent(NL_ARCHIVE)}`,
        )).folders?.find((f) => f.name === yyyy);
        if (!yr) return;
        const mo = (await fetchJSON<NewsBrowseResponse>(
          `/api/newsroom/radio/news/browse?parent=${encodeURIComponent(yr.id)}`,
        )).folders?.find((f) => f.name.startsWith(ym));
        if (mo && alive) setNlRoot(mo);
      } catch {
        /* keep archive-root fallback */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  const [nlTab, setNlTab] = useState<string>("NL");
  const [nlPickedDoc, setNlPickedDoc] = useState<NewsDoc | null>(null);
  const [nlFilling, setNlFilling] = useState(false);
  const [nlFillResult, setNlFillResult] = useState<{ filled: boolean; chars: number; bold_spans: number; underline_spans: number } | null>(null);

  // ---- Phase 2: Radio slot-fill state ----
  const RADIO_HOME_FOLDER = "1LSw5NwDhwg7PE9pJUO6jKPcd3yFBCOI9";
  const [radioFillSection, setRadioFillSection] = useState<"AM" | "MIDDAY" | "EVE">("AM");
  const [radioFillBlock, setRadioFillBlock] = useState<"NATIONAL" | "GLOBAL" | "BUSINESS">("NATIONAL");
  const [radioFillSlot, setRadioFillSlot] = useState<number>(1);
  const [radioPickedDoc, setRadioPickedDoc] = useState<NewsDoc | null>(null);
  const [radioFilling, setRadioFilling] = useState(false);
  const [rundownFilling, setRundownFilling] = useState(false);
  const [rundownResult, setRundownResult] = useState<{
    filled?: boolean; dry_run?: boolean; sheet: string; tab: string; cells: number; recolored?: number; recolor?: number;
  } | null>(null);
  const [radioFillResult, setRadioFillResult] = useState<{ filled: boolean; doc: string; section: string; block: string; slot: number; chars: number } | null>(null);
  // Radio fill uses today's date (computed once per render; stable across the session).
  const nowFill = new Date();
  const rfYear = nowFill.getFullYear();
  const rfMonth = nowFill.getMonth() + 1;
  const rfDay = nowFill.getDate();

  const handleRadioPreview = async () => {
    setRadioLoading(true);
    setError(null);
    setRadioPreview(null);
    setRadioResult(null);
    try {
      const body: { year: number; month: number; sheet_name?: string } = {
        year: radioYear,
        month: radioMonth,
      };
      if (radioSheetName.trim()) {
        body.sheet_name = radioSheetName.trim();
      }
      const res = await fetch("/api/newsroom/radio/preview", {
        method: "POST",
        headers: CT,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: RadioResponse = await res.json();
        setRadioPreview(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRadioLoading(false);
    }
  };

  const handleRadioGenerate = async () => {
    if (!radioPreview) return;
    setRadioGenerating(true);
    setError(null);
    try {
      const body: { year: number; month: number; sheet_name?: string } = {
        year: radioYear,
        month: radioMonth,
      };
      if (radioSheetName.trim()) {
        body.sheet_name = radioSheetName.trim();
      }
      const res = await fetch("/api/newsroom/radio/generate", {
        method: "POST",
        headers: CT,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: RadioResponse = await res.json();
        setRadioResult(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRadioGenerating(false);
    }
  };

  const handleNewslinePreview = async () => {
    setNlGenLoading(true);
    setError(null);
    setNlGenPreview(null);
    setNlGenResult(null);
    try {
      const res = await fetch("/api/newsroom/newsline/preview", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ year: nlGenYear, month: nlGenMonth }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineResponse = await res.json();
        setNlGenPreview(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNlGenLoading(false);
    }
  };

  const handleNewslineGenerate = async () => {
    if (!nlGenPreview) return;
    setNlGenGenerating(true);
    setError(null);
    try {
      const res = await fetch("/api/newsroom/newsline/generate", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ year: nlGenYear, month: nlGenMonth }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineResponse = await res.json();
        setNlGenResult(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNlGenGenerating(false);
    }
  };

  const handleReportsPreview = async () => {
    if (!repPeriod.trim() || !repStart || !repEnd) return;
    setRepLoading(true);
    setError(null);
    setRepPreview(null);
    setRepResult(null);
    try {
      const res = await fetch("/api/newsroom/newsline-reports/preview", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          period: repPeriod.trim(),
          start: repStart,
          end: repEnd,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineReportsResponse = await res.json();
        setRepPreview(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRepLoading(false);
    }
  };

  const handleReportsGenerate = async () => {
    if (!repPreview || !repPeriod.trim() || !repStart || !repEnd) return;
    setRepGenerating(true);
    setError(null);
    try {
      const res = await fetch("/api/newsroom/newsline-reports/generate", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          period: repPeriod.trim(),
          start: repStart,
          end: repEnd,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineReportsResponse = await res.json();
        setRepResult(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRepGenerating(false);
    }
  };

  const handleAutofillPreview = async () => {
    if (!autofillDocId.trim()) return;
    setAutofillLoading(true);
    setError(null);
    setAutofillPreview(null);
    setAutofillApplyResult(null);
    try {
      const res = await fetch("/api/newsroom/newsline-reports/autofill-preview", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          doc_id: autofillDocId.trim(),
          manual_links: manualLinks,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: ReportAutofillPreviewResponse = await res.json();
        setAutofillPreview(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAutofillLoading(false);
    }
  };

  const handleAutofillApply = async () => {
    if (!autofillDocId.trim()) return;
    setAutofillApplying(true);
    setError(null);
    try {
      const res = await fetch("/api/newsroom/newsline-reports/autofill-apply", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          doc_id: autofillDocId.trim(),
          manual_links: manualLinks,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: ReportAutofillApplyResponse = await res.json();
        setAutofillApplyResult(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAutofillApplying(false);
    }
  };

  const handleRecordingRun = async (verb: "preview" | "apply") => {
    if (!recScriptDoc.trim()) return;
    if (verb === "preview") {
      setRecLoading(true);
      setRecPreview(null);
    } else {
      setRecApplying(true);
    }
    setError(null);
    try {
      const res = await fetch(`/api/newsroom/newsline-reports/recording-docs/${verb}`, {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          script_doc: recScriptDoc.trim(),
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        setRecPreview(await res.json());
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRecLoading(false);
      setRecApplying(false);
    }
  };

  const fetchReportDocs = useCallback(async () => {
    setLoadingReportDocs(true);
    try {
      const res = await fetch("/api/newsroom/newsline-reports/list-report-docs");
      if (res.ok) {
        const data: ReportDocItem[] = await res.json();
        setReportDocs(data);
      }
    } catch {
      // ignore
    } finally {
      setLoadingReportDocs(false);
    }
  }, []);

  useEffect(() => {
    if (tab === "reports" && reportSubTab === "monthly" && reportDocs.length === 0) {
      void fetchReportDocs();
    }
  }, [tab, reportSubTab, reportDocs.length, fetchReportDocs]);

  const extractDocId = (s: string): string => {
    const str = (s || "").trim();
    if (!str) return "";
    const m1 = str.match(/\/d\/([a-zA-Z0-9_-]{25,})/);
    if (m1) return m1[1];
    const m2 = str.match(/[?&]id=([a-zA-Z0-9_-]{25,})/);
    if (m2) return m2[1];
    const m3 = str.match(/^[a-zA-Z0-9_-]{25,}$/);
    if (m3) return m3[0];
    const m4 = str.match(/[a-zA-Z0-9_-]{25,}/);
    if (m4) return m4[0];
    return str;
  };

  const handleDocInputChange = (val: string) => {
    setAutofillDocInput(val);
    setAutofillPreview(null);
    setAutofillApplyResult(null);

    const matched = reportDocs.find((d) => d.name === val || d.id === val);
    if (matched) {
      setAutofillDocId(matched.id);
      return;
    }

    const decoded = extractDocId(val);
    setAutofillDocId(decoded);
  };

  // Sub-tab ①: Rundown handlers
  const fetchRecentDailyDocs = useCallback(async () => {
    setLoadingDailyDocs(true);
    try {
      const res = await fetch("/api/newsroom/newsline-rundown/daily-docs");
      if (res.ok) {
        const data: DailyDocItem[] = await res.json();
        setRecentDailyDocs(data);
      }
    } catch {
      // ignore
    } finally {
      setLoadingDailyDocs(false);
    }
  }, []);

  useEffect(() => {
    if (tab === "reports" && (reportSubTab === "rundown" || reportSubTab === "recording") && recentDailyDocs.length === 0) {
      void fetchRecentDailyDocs();
    }
  }, [tab, reportSubTab, recentDailyDocs.length, fetchRecentDailyDocs]);

  const handleRundownPreview = async () => {
    if (!dailyDocId.trim()) return;
    setNlRundownLoading(true);
    setError(null);
    setNlRundownPreview(null);
    setNlRundownResult(null);
    try {
      const res = await fetch("/api/newsroom/newsline-rundown/preview", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          doc_id: dailyDocId.trim(),
          monthly_doc_id: monthlyDocId.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineRundownResponse = await res.json();
        setNlRundownPreview(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNlRundownLoading(false);
    }
  };

  const handleRundownFill = async () => {
    if (!dailyDocId.trim()) return;
    setNlRundownFilling(true);
    setError(null);
    try {
      const res = await fetch("/api/newsroom/newsline-rundown/fill", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          doc_id: dailyDocId.trim(),
          monthly_doc_id: monthlyDocId.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineRundownResponse = await res.json();
        setNlRundownResult(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNlRundownFilling(false);
    }
  };

  const handleMonthRundownPreview = async () => {
    if (!bulkMonth.trim()) return;
    setMonthLoading(true);
    setError(null);
    setMonthPreview(null);
    setMonthResult(null);
    try {
      const yyyymm = bulkMonth.replace("-", "").trim();
      const res = await fetch("/api/newsroom/newsline-rundown/preview-month", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          yyyymm,
          monthly_doc_id: bulkMonthDocId.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineMonthRundownResponse = await res.json();
        setMonthPreview(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMonthLoading(false);
    }
  };

  const handleMonthRundownFill = async () => {
    if (!bulkMonth.trim()) return;
    setMonthFilling(true);
    setError(null);
    try {
      const yyyymm = bulkMonth.replace("-", "").trim();
      const res = await fetch("/api/newsroom/newsline-rundown/fill-month", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          yyyymm,
          monthly_doc_id: bulkMonthDocId.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineMonthRundownResponse = await res.json();
        setMonthResult(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMonthFilling(false);
    }
  };

  // Sub-tab ③: Docgen handlers
  const handleDocgenPreview = async () => {
    if (!bulkFyBe.trim()) return;
    setBulkLoading(true);
    setError(null);
    setBulkPreview(null);
    setBulkResult(null);
    try {
      const payload: Record<string, unknown> = {
        fy_be: bulkFyBe.trim(),
      };
      if (bulkPeriod && bulkPeriod !== "all") {
        payload.period = parseInt(bulkPeriod, 10);
      }
      const res = await fetch("/api/newsroom/newsline-docgen/preview", {
        method: "POST",
        headers: CT,
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineDocgenResponse = await res.json();
        setBulkPreview(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBulkLoading(false);
    }
  };

  const handleDocgenGenerate = async () => {
    if (!bulkFyBe.trim()) return;
    setBulkGenerating(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        fy_be: bulkFyBe.trim(),
      };
      if (bulkPeriod && bulkPeriod !== "all") {
        payload.period = parseInt(bulkPeriod, 10);
      }
      const res = await fetch("/api/newsroom/newsline-docgen/generate", {
        method: "POST",
        headers: CT,
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewslineDocgenResponse = await res.json();
        setBulkResult(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBulkGenerating(false);
    }
  };

  const loadBrowse = useCallback(async (folderId: string) => {
    setBrowseLoading(true);
    try {
      const data = await fetchJSON<NewsBrowseResponse>(
        `/api/newsroom/radio/news/browse?parent=${encodeURIComponent(folderId)}`,
      );
      setBrowseFolders(Array.isArray(data?.folders) ? data.folders : []);
      setBrowseDocs(Array.isArray(data?.docs) ? data.docs : []);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBrowseLoading(false);
    }
  }, []);

  // Drill into a subfolder: push a breadcrumb, load its children.
  const enterFolder = (f: BrowseFolder) => {
    setBrowseStack((s) => [...s, f]);
    void loadBrowse(f.id);
  };

  // Breadcrumb click: pop back to that level, reload it.
  const jumpToCrumb = (idx: number) => {
    const target = browseStack[idx];
    setBrowseStack((s) => s.slice(0, idx + 1));
    void loadBrowse(target.id);
  };

  useEffect(() => {
    if (tab === "radio" && !browseInit.current) {
      browseInit.current = true;
      void loadBrowse(RRT_PARENT);
    }
  }, [tab, loadBrowse, RRT_PARENT]);

  const handleNewsScout = async () => {
    setNewsScouting(true);
    setError(null);
    try {
      if (await post("/api/terminal/insert", { text: `/radio-news-scout ${newsCategory}` })) {
        await post("/api/newsroom/radio/scout-mark", { lane: newsCategory });
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNewsScouting(false);
    }
  };

  const handleNewsConvert = async () => {
    setNewsReportLoading(true);
    setError(null);
    setNewsReport(null);
    setSelectedArticles([]);
    setSelectionSeq({});
    seqRef.current = 1;
    setConvertJob(null);
    setPlacement(null);
    setNewsApplyResult(null);
    setRadioLoop(null);
    try {
      const data = await fetchJSON<NewsReportResponse>("/api/newsroom/radio/news/report");
      setNewsReport(data);
      if (data?.category && (data.category === "global" || data.category === "business")) {
        setNewsCategory(data.category);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNewsReportLoading(false);
    }
  };

  const targetHardCount =
    selectedDoc?.kind === "weekend" ? (newsCategory === "global" ? 7 : 6) : newsCategory === "global" ? 11 : 10;

  // Cheap-lane exact-fill counts: N results / M SEA, keyed on category + kind
  // (matches the backend fill-map — no headroom, AUTOPILOT takes all). Slice-of-life
  // decommissioned 2026-08-18 — its weekday quota folded into Global (10+1 → 11).
  // A doc with no kind yet is treated as weekday (the default).
  const cheapCounts = (() => {
    if (newsCategory === "global") {
      return selectedDoc?.kind === "weekend" ? { N: 7, M: 2 } : { N: 11, M: 3 };
    }
    return selectedDoc?.kind === "weekend" ? { N: 6, M: 0 } : { N: 10, M: 0 };
  })();

  const toggleArticleSelect = (article: NewsArticle) => {
    const existsIndex = selectedArticles.findIndex((a) => a.url === article.url);
    if (existsIndex >= 0) {
      setSelectedArticles(selectedArticles.filter((_, idx) => idx !== existsIndex));
      // seq entry KEPT — re-ticking restores the piece's original position
      // (2026-11-05: untick+retick used to move it to the end of the order)
      setPlacement(null);
    } else {
      if (selectedArticles.length < targetHardCount) {
        setSelectedArticles([...selectedArticles, article]);
        setSelectionSeq((s) =>
          s[article.url] != null ? s : { ...s, [article.url]: seqRef.current++ }
        );
        setPlacement(null);
      }
    }
  };

  // Broadcast order = first-tick order, frozen (Naz 2026-11-05).
  const orderedSelected = [...selectedArticles].sort(
    (a, b) => (selectionSeq[a.url] ?? 0) - (selectionSeq[b.url] ?? 0)
  );
  const unconverted = orderedSelected.filter((a) => !convertedMap[a.url]);

  const isConfirmEnabled =
    Boolean(selectedDoc) &&
    selectedArticles.length === targetHardCount &&
    !newsApplying;

  // CONVERT SELECTED — text work per ticked piece (Naz 2026-11-05 split):
  // 4-pass rewrite -> humanizer deep-edit -> figure-verify -> explicit
  // title/body. Server caches per URL, so re-ticks never re-pay.
  const handleConvertSelected = async () => {
    if (!orderedSelected.length) return;
    setConvertingSel(true);
    setError(null);
    try {
      const res = await fetch("/api/newsroom/radio/news/convert", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ pieces: orderedSelected }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
        return;
      }
      const { convert_id: convertId } = await res.json();
      let last: {
        pieces?: Array<{
          url: string;
          state: string;
          title?: string;
          body?: string;
          words?: number;
          title_problems?: string[];
          verify_block?: boolean;
        }>;
      } | null = null;
      for (;;) {
        await new Promise((r) => setTimeout(r, 3000));
        const st = await fetch(`/api/newsroom/radio/news/convert/${convertId}`).then((r) => r.json());
        setConvertJob(st);
        if (st.status !== "running") {
          last = st;
          break;
        }
      }
      const finished = (last?.pieces || []).filter((p) => p.state === "done");
      setConvertedMap((m) => {
        const next = { ...m };
        for (const p of finished) next[p.url] = p;
        return next;
      });
      await refreshPlacement();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setConvertingSel(false);
    }
  };

  // Placement preview — the SAME server-side plan Apply executes (preview ==
  // write contract). Advisory display; Apply re-plans against live doc state.
  const refreshPlacement = async () => {
    if (!selectedDoc || !orderedSelected.length) return;
    try {
      const res = await fetch("/api/newsroom/radio/news/preview", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          doc_id: selectedDoc.id,
          kind: selectedDoc.kind,
          category: newsCategory,
          urls: orderedSelected.map((a) => a.url),
          titles: Object.fromEntries(orderedSelected.map((a) => [a.url, a.title])),
        }),
      });
      if (res.ok) setPlacement(await res.json());
    } catch {
      // preview is advisory — never block the panel on it
    }
  };

  // CONFIRM & APPLY — the ONE streaming pipeline (Naz 2026-11-10): per piece
  // in tick order — cache-or-convert (timeout fail-safe writes
  // "[CONVERT FAILED — url]" INTO the slot) → verbatim explicit-slot write →
  // ledger — then FORMAT. CONVERT SELECTED is the optional pre-pass (review
  // text + warm the cache); Apply converts anything missing on the fly.
  const handleNewsApply = async () => {
    if (!selectedDoc || !isConfirmEnabled) return;
    setNewsApplying(true);
    setError(null);
    setNewsApplyResult(null);
    setRadioLoop(null);
    try {
      await runRadioLoop(selectedDoc.id, String(selectedDoc.kind), orderedSelected);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNewsApplying(false);
    }
  };

  // RADIO REWRITE LOOP: per selected piece, in selection order — pollable job.
  const runRadioLoop = async (docId: string, kind: string, pieces: NewsArticle[]) => {
    if (!pieces.length) return;
    setRadioLoop({ status: "starting", pieces: [] });
    try {
      const res = await fetch("/api/newsroom/radio/news/run", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ doc_id: docId, kind, category: newsCategory, pieces }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
        setRadioLoop(null);
        return;
      }
      const { loop_id: loopId } = await res.json();
      for (;;) {
        await new Promise((r) => setTimeout(r, 3000));
        const st = await fetch(`/api/newsroom/radio/news/run/${loopId}`).then((r) => r.json());
        setRadioLoop(st);
        if (st.status !== "running") break;
      }
      if (selectedDoc) void runFormat(selectedDoc.id);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // CHEAP SCOUT — inject an exact-count scout invocation into the ttyd pane
  // (same mechanism as SCOUT; the human presses Enter, then AUTOPILOT reads
  // the handoff). Counts come from cheapCounts, so a doc must be picked first.
  const handleCheapScout = async () => {
    if (!selectedDoc) return;
    setNewsCheapScouting(true);
    setError(null);
    try {
      const { N, M } = cheapCounts;
      await post("/api/terminal/insert", {
        text: `/radio-news-scout ${newsCategory} --results ${N} --sea ${M}`,
      });
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNewsCheapScouting(false);
    }
  };

  // AUTOPILOT — one click: backend reads the handoff itself, places every
  // piece deterministically (SEA → GLOBAL slot 1 of each broadcast), fills.
  // No stdin, no pieces payload. Result renders through the APPLY renderer.
  const handleAutopilot = async () => {
    if (!selectedDoc) return;
    setNewsAutopiloting(true);
    setError(null);
    setNewsApplyResult(null);
    try {
      const res = await fetch("/api/newsroom/radio/news/autofill", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          doc_id: selectedDoc.id,
          kind: selectedDoc.kind,
          category: newsCategory,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewsFillApplyResponse = await res.json();
        setNewsApplyResult(data);
        void runFormat(selectedDoc.id); // auto-chain polish: bold names + underline dates
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNewsAutopiloting(false);
    }
  };

  // FORMAT — publication polish: bold people names + underline dates across a
  // doc's tabs. Idempotent, so safe to re-run. `runFormat` is the reusable core
  // (also fired automatically after a successful APPLY/AUTOPILOT so a fill is a
  // single one-click flow); `handleFormat` is the standalone-button wrapper.
  const runFormat = async (docId: string) => {
    setNewsFormatting(true);
    setError(null);
    setNewsFormatResult(null);
    try {
      const res = await fetch("/api/newsroom/format/apply", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ doc_id: docId }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const data: NewsFormatResponse = await res.json();
        setNewsFormatResult(data);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNewsFormatting(false);
    }
  };

  const handleFormat = () => {
    if (!selectedDoc) return;
    void runFormat(selectedDoc.id);
  };

  // COPY ANTIGRAVITY PROMPT — build the paste-ready prompt with category + kind
  // + counts (from cheapCounts, same source AUTOPILOT trusts), copy to clipboard.
  // Kind defaults to weekday when no doc is picked; counts follow.
  //   curated=false (CHEAP LANE) → EXACT counts, AUTOPILOT places all, no review.
  //   curated=true  (regular lane) → OVER-scout (N+buffer) so CONVERT gives you a
  //     pool to pick from; every piece is still pre-rewritten (rewritten:true), so
  //     your human-picked N place FREE at APPLY (the seam survives CONVERT now).
  const REGULAR_LANE_BUFFER = 5;
  const handleCopyAntigravityPrompt = async (curated = false) => {
    const kind = selectedDoc?.kind ?? "weekday";
    const { N, M } = cheapCounts;
    const scoutN = curated ? N + REGULAR_LANE_BUFFER : N;
    const countClause = curated
      ? `gather ${scoutN} results (aim for at least ${M} SEA-led — Southeast Asia EXCLUDING Thailand) — a few MORE than the ${N} I need, so I can curate`
      : `gather EXACTLY ${scoutN} results (${M} of them SEA-led — Southeast Asia excluding Thailand)`;
    const promptText = `Read these FOUR files — ABSOLUTE paths, valid from any workspace. If any is missing or unreadable, STOP and say so — do not improvise the JSON shape or skip a pass:
1. \`/home/naz6395/Cephalon/10-knowledge/radio-news-antigravity-handoff.md\` — the handoff contract + gather rules
2. \`/home/naz6395/Cephalon/10-knowledge/newsroom-rewrite-antigravity-handoff.md\` — the writing rules
3. \`/home/naz6395/.claude/skills/humanizer/SKILL.md\` — the humanizer pass (final polish, mandatory)
4. \`/home/naz6395/.claude/skills/unslop/SKILL.md\` — the unslop checklist (applied together with 3)

Task: scout AND rewrite (Naz 2026-11-10 revert — the IDE child does ALL the writing; the hub only places + styles). Scout TODAY-ONLY (published today, not yesterday — this airs same-day) news for category \`${newsCategory}\`, kind \`${kind}\` — ${countClause} — from the anchor outlets first, broadening to ANY reputable non-blacklisted source to fill the count; REJECT pure stock-market churn (daily index/earnings/share-price recaps) — and when the category is \`global\`, ALSO EXCLUDE business-led stories (trade, deals, markets, companies, macro economy as the MAIN subject — the business lane owns those and has its own sweep; economic CONSEQUENCES of a global story are fine, the economy must not BE the story); EXCLUDE Thailand entirely — no Thai-government, Thai-agency, Bangkok-centred, or Thai-domestic stories (the National desk owns Thailand; Global/Business = the world and the region, never Thailand); word floor ≥180, tiering DOWN (170/160/…) only if same-day supply is short (never relax same-day); tag each piece's \`word_floor\`.

Then REWRITE every piece per contract 2 + the radio shape (ONE fresh broadcast headline ≤ ~12 words as \`title\` — never a "HEADLINE:" prefix, never the intro sentence; body 2–4 paragraphs within [word_floor, 250] as \`content\`, \\n\\n-separated; no ~~date~~ markers, no SEO block, no EN/TH pair; facts/names/numbers/dates EXACTLY as the source states them; PARAPHRASE ALL QUOTES into regular reported sentences — NO direct quotes or quotation marks anywhere in the script, convert every quoted line into indirect speech keeping attribution and exact meaning, overriding the QUEUE gem's minimal-quotes rule).

Then HUMANIZE + UNSLOP every piece (passes 3 + 4, MANDATORY — Naz caveat 2026-11-10): apply the humanizer skill's patterns and the unslop checklist to your own draft — strip AI tells, vary sentence rhythm hard, cut stock transitions and filler, kill adjective stacks and "not just X but Y" constructions; keep every fact, name, number and date EXACTLY as written (no invented detail); percentages as "percent" or "%", never "per cent"; ensure ZERO direct quotes or quotation marks remain — every spoken line must be paraphrased into regular reported prose. The humanize pass is where a summary-feeling draft becomes a story.

Set \`"rewritten": true\` on EVERY piece (this is what makes the hub skip its own rewrite). Tag SEA pieces, and write the result to \`/tmp/railjack-radio-news/latest.json\` in the exact shape shown. Do not touch any Google Doc.`;
    try {
      await navigator.clipboard.writeText(promptText);
      setError(null);
      // Dispatch badge ON the button (Naz 2026-09-10): flash "Copied HH:MM"
      // for 5 s, then the label reverts to IDE SCOUT. Persisted server-side too.
      setIdeCopiedAt(
        new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }),
      );
      setTimeout(() => setIdeCopiedAt(null), 5000);
      await post("/api/newsroom/radio/scout-mark", { lane: newsCategory });
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Failed to copy prompt");
    }
  };

  // IDE FALLBACK PROMPT (Somatic b240f7a port, 2026-12-17): paste into ANY IDE
  // (Antigravity, Claude Code, Codex, Cursor) when the default agy model is
  // down/retired, or to finish failed/ticked RADIO pieces by hand — replaces
  // the silent z.ai/GLM fallback. Scope: failed pieces > ticked > loaded pool.
  const handleCopyRadioFallbackPrompt = async () => {
    const kind = selectedDoc?.kind ?? "weekday";
    const docDesc = selectedDoc ? `${selectedDoc.name} (id: ${selectedDoc.id})` : "(not picked yet)";
    const failedUrls = new Set<string>(
      (convertJob?.pieces || []).filter((p) => p.state === "failed").map((p) => p.url),
    );
    // streaming-fill rows carry the index into the pieces sent (= orderedSelected).
    for (const p of radioLoop?.pieces || []) {
      if ((p.state === "failed" || p.state === "failsafe") && orderedSelected[p.index]) {
        failedUrls.add(orderedSelected[p.index].url);
      }
    }
    const poolByUrl = new Map((newsReport?.results || []).map((a) => [a.url, a]));
    const selectedByUrl = new Map(orderedSelected.map((a) => [a.url, a]));
    let targetPieces: NewsArticle[] = [];
    let scopeLabel = "all raw pieces in `/tmp/railjack-radio-news/latest.json`";
    if (failedUrls.size > 0) {
      targetPieces = Array.from(failedUrls)
        .map((u) => selectedByUrl.get(u) || poolByUrl.get(u))
        .filter((x): x is NewsArticle => Boolean(x));
      scopeLabel = `the ${targetPieces.length || failedUrls.size} failed piece(s) below`;
    } else if (orderedSelected.length > 0) {
      targetPieces = orderedSelected;
      scopeLabel = `the ${orderedSelected.length} ticked piece(s) below (keep their exact order)`;
    } else if ((newsReport?.results || []).length > 0) {
      targetPieces = newsReport?.results || [];
      scopeLabel = `the ${targetPieces.length} loaded pool piece(s) below`;
    }

    const piecesBlock = targetPieces.length > 0
      ? targetPieces.map((a, i) => [
          `### Piece ${i + 1}${a.region ? ` [${a.region}]` : ""}`,
          `- Title: ${a.title}`,
          `- URL: ${a.url}`,
          `- Source: ${a.source || "unknown"} | words: ${a.words}`,
          a.content ? `- Source text:\n${a.content}` : "- Source text: (read from `/tmp/railjack-radio-news/latest.json` by URL)",
        ].join("\n")).join("\n\n")
      : "(No pieces loaded in the panel yet — read `/tmp/railjack-radio-news/latest.json` directly.)";

    const promptText = `Read these FOUR files — ABSOLUTE paths, valid from any workspace. If any is missing or unreadable, STOP and say so — do not improvise the JSON shape or skip a pass:
1. \`/home/naz6395/Cephalon/10-knowledge/radio-news-antigravity-handoff.md\` — the handoff JSON contract
2. \`/home/naz6395/Cephalon/10-knowledge/newsroom-rewrite-antigravity-handoff.md\` — Ben's radio writing rules
3. \`/home/naz6395/.claude/skills/humanizer/SKILL.md\` — humanizer pass (mandatory)
4. \`/home/naz6395/.claude/skills/unslop/SKILL.md\` — unslop checklist (applied with 3)

Context:
- Lane: RADIO fallback (hub default model unavailable / manual IDE finish — no z.ai)
- Category: \`${newsCategory}\` | Kind: \`${kind}\` | Target Doc: ${docDesc}
- Scope: convert ${scopeLabel}

Task:
1. Read \`/tmp/railjack-radio-news/latest.json\` (if it exists) so you preserve its top-level schema and any other pieces already marked \`"rewritten": true\`.
2. For each piece in scope, REWRITE in the radio shape per contract 2:
   - ONE fresh broadcast headline ≤ ~12 words as \`title\` (no "HEADLINE:" prefix, never the intro sentence, no EN/TH pair).
   - Body: 2–4 paragraphs within \`[word_floor, 250]\` words (word_floor = the piece's own, else 180) as \`content\`, separated by \`\\n\\n\`.
   - No \`~~date~~\` markers, no \`**bold**\`, no SEO block.
   - Keep EVERY fact, name, number, and date EXACTLY as the source states them.
   - PARAPHRASE ALL DIRECT QUOTES into regular reported sentences — ZERO quotation marks anywhere.
3. HUMANIZE + UNSLOP every rewritten piece per files 3 and 4: strip AI tells, vary sentence rhythm, cut filler/adjective stacks/"not just X but Y", write percentages as "percent" (never "per cent"), keep facts/figures exact.
4. Set \`"rewritten": true\` on every finished piece and write the updated JSON to \`/tmp/railjack-radio-news/latest.json\`.
5. Do NOT touch any Google Doc — after you finish, I will click CONVERT (reload the pool) → tick → CONFIRM & APPLY TO DOC in Railjack; the streaming fill writes \`rewritten: true\` pieces verbatim with zero hub LLM passes.

## Pieces to convert
${piecesBlock}`;

    try {
      await navigator.clipboard.writeText(promptText);
      setCopiedRadioFallback(true);
      setTimeout(() => setCopiedRadioFallback(false), 2000);
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Failed to copy IDE fallback prompt");
    }
  };

  const refreshQueue = useCallback(() => {
    setLoading(true);
    fetchJSON<Queue>(`/api/newsroom/queue?author=${encodeURIComponent(author)}`)
      .then((q) => {
        setQueue(q);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [author]);
  useEffect(() => {
    refreshQueue();
  }, [refreshQueue]);

  // POST helper surfacing the backend's HTTPException detail (fetchJSON only
  // reports the status code, and the stderr tail is the useful part here).
  const post = async (url: string, body: unknown): Promise<boolean> => {
    setError(null);
    const res = await fetch(url, { method: "POST", headers: CT, body: JSON.stringify(body) });
    if (!res.ok) {
      const d = await res.json().catch(() => ({ detail: res.statusText }));
      setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
    }
    return res.ok;
  };

  const selectStory = (s: Story) => {
    setSelected(s);
    setSendText(s.detail);
  };

  // SEND TO NL — append the script to the bottom of the selected tab.
  // Marks the story on success and refreshes queue.
  const sendToNLFill = async () => {
    if (!selected || !sendText.trim()) return;
    setNlFilling(true);
    setNlFillResult(null);
    const body: { today?: boolean; doc_id?: string; text: string; tab: string } = {
      text: sendText,
      tab: nlTab,
    };
    if (nlPickedDoc) {
      body.doc_id = nlPickedDoc.id;
    } else {
      body.today = true;
    }
    const ok = await post("/api/newsroom/append", body);
    if (ok) {
      // Parse the JSON result from the last successful POST (the 'post' helper
      // doesn't return the body — re-fetch from the result stored in error state
      // is awkward; instead just mark success and show minimal feedback).
      setNlFillResult({ filled: true, chars: sendText.length, bold_spans: 0, underline_spans: 0 });
      await post("/api/newsroom/mark", { ids: [selected.id] });
      setSelected(null);
      setSendText("");
      refreshQueue();
    }
    setNlFilling(false);
  };

  // SEND TO RADIO — Phase 2: insert text into a Radio daily doc slot.
  const sendToRadio = async () => {
    if (!sendText.trim()) return;
    setRadioFilling(true);
    setRadioFillResult(null);
    const body: {
      text: string;
      section: string;
      block: string;
      slot: number;
      doc_id?: string;
      year?: number;
      month?: number;
      day?: number;
    } = {
      text: sendText,
      section: radioFillSection,
      block: radioFillBlock,
      slot: radioFillSlot,
    };
    if (radioPickedDoc) {
      body.doc_id = radioPickedDoc.id;
    } else {
      body.year = rfYear;
      body.month = rfMonth;
      body.day = rfDay;
    }
    const res = await fetch("/api/newsroom/radio/fill", {
      method: "POST",
      headers: CT,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({ detail: res.statusText }));
      setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
    } else {
      const data = await res.json().catch(() => ({}));
      setRadioFillResult(data);
    }
    setRadioFilling(false);
  };


  // FILL RUNDOWN — read the day's script doc and write its titles into that day's
  // tab of the monthly {YYYYMM}_Rundown sheet, then flip the tab's red "not done"
  // cells to green. Y/M/D come from the picked doc's name (20260730_… ) so the
  // button follows the DocPicker; falls back to today when nothing is picked.
  const fillRundown = async (dryRun = false) => {
    setRundownFilling(true);
    setRundownResult(null);
    setError(null);
    const m = radioPickedDoc?.name.match(/^(\d{4})(\d{2})(\d{2})/);
    const body = {
      year: m ? Number(m[1]) : rfYear,
      month: m ? Number(m[2]) : rfMonth,
      day: m ? Number(m[3]) : rfDay,
      ...(radioPickedDoc ? { doc_id: radioPickedDoc.id } : {}),
      ...(dryRun ? { dry_run: true } : {}),
    };
    try {
      const res = await fetch("/api/newsroom/radio/rundown", {
        method: "POST",
        headers: CT,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        setRundownResult(await res.json().catch(() => ({})));
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRundownFilling(false);
    }
  };

  // Advisory check hooks (namecheck 2026-08-27, stylecheck 2026-08-29) → notes
  // for Naz. Error entries may carry `thai` (namecheck) or `kind`/`detail` (style).
  const checkNote = (
    nc: { errors?: { thai?: string; kind?: string; detail?: string }[]; warnings?: { kind?: string; name?: string; detail?: string }[] } | undefined | null,
  ): string | null => {
    if (!nc) return null;
    const lines = [
      ...(nc.errors ?? []).map((e) =>
        e.thai ? `bare Thai "${e.thai}"` : [e.kind, e.detail].filter(Boolean).join(": ")
      ),
      ...(nc.warnings ?? []).map((w) => (w.name ? `${w.kind}: ${w.name}` : w.detail ?? "")),
    ].filter(Boolean);
    return lines.length ? lines.join(" · ") : null;
  };

  // Jev gates → one advisory line (2026-09-22; applied+style 2026-09-29).
  // Null = nothing worth saying.
  const jevNoteOf = (
    jc: {
      ok?: boolean; skipped?: string;
      names?: { english: string; thai?: string | null }[];
      emphasis?: { span: string; score: number }[];
      style?: { kind: string; name: string; verdict: string }[];
      applied?: { bold?: number; overlay?: number; underline?: number };
    } | undefined | null,
  ): string | null => {
    if (!jc) return null;
    if (jc.skipped) return jc.skipped === "no candidates" ? null : `skipped: ${jc.skipped}`;
    const names = (jc.names ?? []).map((n) => `${n.english} (${n.thai ?? "＋wiki"})`);
    const emph = (jc.emphasis ?? []).map((e) => e.span);
    const parts: string[] = [];
    if (jc.applied) {
      const a = jc.applied;
      const bits = [
        a.overlay ? `${a.overlay} Thai` : "",
        a.bold ? `${a.bold} bold` : "",
        a.underline ? `${a.underline} underline` : "",
      ].filter(Boolean);
      if (bits.length) parts.push(`applied: ${bits.join(", ")}`);
    }
    if (names.length) parts.push(`${names.length} name${names.length > 1 ? "s" : ""} need Thai: ${names.join(", ")}`);
    if (emph.length) parts.push(`${emph.length} emphasis: ${emph.join(", ")}`);
    if (jc.style?.length) {
      const bad = jc.style.filter((s) => s.verdict === "violation");
      const cleared = jc.style.length - bad.length;
      if (bad.length) {
        parts.push(`style: ${bad.map((s) => s.name).join(", ")}${cleared ? ` · ${cleared} cleared` : ""}`);
      } else {
        parts.push(`style: all ${cleared} flag${cleared > 1 ? "s" : ""} cleared by Jev`);
      }
    }
    return parts.length ? parts.join(" · ") : null;
  };

  // ＋wiki — register a verified name pair into the vault name-wiki
  // (2026-09-01 port). The prompt is the verification gate: confirm the
  // English form, paste the source URL; the note lands and the warning clears.
  const registerName = async (
    w: { kind: string; name?: string; english?: string | null },
  ) => {
    const m = (w.name || "").match(/^(.*) \((.*[\u0E00-\u0E7F].*)\)$/);
    const english = m ? m[1] : w.english || "";
    const thai = m ? m[2] : w.name || "";
    if (!english || !thai) {
      setError("cannot register — no English form to verify for this name");
      return;
    }
    const src = window.prompt(
      `Register "${english} (${thai})" in the name-wiki.\nPaste the source URL that verifies the English form:`,
      "",
    );
    if (src === null) return;
    setError(null);
    try {
      const res = await fetch("/api/newsroom/namecheck/register", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ english, thai, source: src.trim() }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof d.detail === "string" ? d.detail : "register failed");
        return;
      }
      if (!d.ok) {
        setError(d.reason || "register refused");
        return;
      }
      setNameWarnings((ws) => ws.filter((x) => x !== w));
      setNameNote((prev) => {
        if (!prev) return null;
        const drop = `unverified: ${w.name}`;
        const rest = prev
          .split(" · ")
          .filter((line) => line.trim() !== drop)
          .join(" · ");
        return rest || null;
      });
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // REWRITE: POST the Script-box text to the backend Rules-Gem pass (which
  // rides the OmniRoute gateway), then render the finished two-layer script in
  // the iframe. Inlined (not via `post`) because we need the response body.
  const rewrite = async () => {
    if (!selected || !sendText.trim()) return;
    setRewriting(true);
    setRewritten("");
    setSeo("");
    setError(null);
    try {
      const res = await fetch("/api/newsroom/rewrite", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ text: sendText }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const d = await res.json().catch(() => ({}));
        setRewritten(d.rewritten || "");
        setSeo(d.seo || "");
        setNameNote(checkNote(d.namecheck));
        setNameWarnings(d.namecheck?.warnings ?? []);
        setStyleNote(checkNote(d.stylecheck));
        setJevNote(jevNoteOf(d.jevcheck));
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRewriting(false);
    }
  };

  // 📊 INFOGRAPHICS — advisory director pass over the Script-box text. Renders in its
  // OWN preview so the Script box stays clean for SEND TO NL (the blocks are notes for
  // Naz's Google Flow app, not broadcast copy).
  const suggestInfographics = async () => {
    if (!sendText.trim()) return;
    setInfoSuggesting(true);
    setInfoAnnotated("");
    setInfoJev(null);
    setError(null);
    try {
      const res = await fetch("/api/newsroom/infographic/suggest", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ text: sendText }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const d = await res.json().catch(() => ({}));
        setInfoAnnotated(d.annotated || "");
        const j = d.jev as { disputed?: number[]; jev_model?: string | null } | undefined;
        if (j && Array.isArray(j.disputed) && j.disputed.length > 0) {
          setInfoJev(`🧠 jev disputes pick${j.disputed.length > 1 ? "s" : ""} (paragraph${j.disputed.length > 1 ? "s" : ""} ${j.disputed.join(", ")}) — eyeball before using${j.jev_model ? ` · ${j.jev_model}` : ""}`);
        } else if (j && j.jev_model) {
          setInfoJev(`🧠 jev: all picks corroborated · ${j.jev_model}`);
        } else {
          setInfoJev(null);
        }
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setInfoSuggesting(false);
    }
  };

  // 📋 IDE REWRITE — copy a paste-ready Antigravity prompt that rewrites the Script-box
  // article FREE in Editor Ben's voice → /tmp/newsroom-rewrite/latest.json (SHARED vault
  // handoff note). Brief "COPIED ✓" flash. Disabled when the Script box is empty.
  const handleCopyQueueAntigravityPrompt = async () => {
    if (!sendText.trim()) return;
    const promptText = `Read \`10-knowledge/newsroom-rewrite-antigravity-handoff.md\` in this vault. You are Ben, editor of Thailand NOW. Rewrite the source article below into a broadcast script + AI SEO block following that note (Ben's rules + voice + \`**name**\`/\`~~date~~\` markers + Thai-name overlay + EN/TH title pair + SEO Version A only), matching the output format of \`app/newsroom.py::rewrite()\`. Write the result to \`/tmp/newsroom-rewrite/latest.json\` in the exact JSON shape shown in the note. Do NOT touch any Google Doc.\n\n=== SOURCE ARTICLE ===\n${sendText}`;
    try {
      await navigator.clipboard.writeText(promptText);
      setError(null);
      setCopiedQueuePrompt(true);
      setTimeout(() => setCopiedQueuePrompt(false), 2000);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Failed to copy prompt");
    }
  };

  // CONVERT — relay the IDE rewrite handoff through the backend (no LLM) into the SAME
  // setters REWRITE uses, so the preview / SEND TO NL / SEND TO RADIO path is identical.
  const convertRewrite = async () => {
    setConverting(true);
    setError(null);
    try {
      const res = await fetch("/api/newsroom/rewrite/convert", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({}),
      });
      const d = await res.json().catch(() => ({}));
      if (!d.rewritten && d.errors?.length) setError(d.errors[0]);
      setRewritten(d.rewritten || "");
      setSeo(d.seo || "");
      setNameNote(checkNote(d.namecheck));
      setNameWarnings(d.namecheck?.warnings ?? []);
      setStyleNote(checkNote(d.stylecheck));
      setJevNote(jevNoteOf(d.jevcheck));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "convert failed");
    } finally {
      setConverting(false);
    }
  };

  // 🎨 INFOGRAPHICS — 4-prompt pack per [inf] block (still + motion, Serious + Lighter); no images
  const generateInfographics = async () => {
    if (!sendText.trim()) return;
    setInfGenerating(true);
    setError(null);
    setInfResult(null);
    try {
      const res = await fetch("/api/newsroom/infographic/generate", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({ text: sendText, style: infStyle, motion: infMotion }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ detail: res.statusText }));
        setError(typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail));
      } else {
        const d = await res.json();
        setInfResult(d);
        setInfSourceText(sendText);
        setTjsResult({});
        setTjsError({});
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setInfGenerating(false);
    }
  };

  // 🧊 THREE.JS — deterministic production prompt for one block/look. Style is
  // always Auto here: the style/motion dropdowns use the legacy 16/40 catalog,
  // the Three.js prompt uses Somatic's 60/60 catalog (tone-seeded random).
  const buildThreejsPrompt = async (idx: number) => {
    setTjsBusy(idx);
    setTjsError((m) => {
      const n = { ...m };
      delete n[idx];
      return n;
    });
    try {
      const res = await fetch("/api/newsroom/infographic/threejs", {
        method: "POST",
        headers: CT,
        body: JSON.stringify({
          text: infSourceText,
          block: idx + 1,
          look: tjsLook[idx] || "auto",
          style: tjsLook[idx] && tjsLook[idx] !== "auto" ? tjsLook[idx] : "auto",
          motion: tjsCustomMotion.trim() || "auto",
          scheme: tjsScheme[idx] || "auto",
        }),
      });
      const d = await res.json().catch(() => ({ detail: res.statusText }));
      if (!res.ok) {
        setTjsError((m) => ({ ...m, [idx]: typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail) }));
      } else {
        setTjsResult((m) => ({ ...m, [idx]: d as ThreejsPromptResult }));
      }
    } catch (e: unknown) {
      setTjsError((m) => ({ ...m, [idx]: e instanceof Error ? e.message : String(e) }));
    } finally {
      setTjsBusy(null);
    }
  };

  const downloadMd = (filename: string, content: string) => {
    const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="flex h-full w-full flex-col gap-2 overflow-auto p-3">
      {/* Tab toggle + author filter */}
      <div className="flex items-center gap-2">
        <button
          className={`btn btn--compact ${tab === "queue" ? "btn--signal" : ""}`}
          onClick={() => setTab("queue")}
        >
          QUEUE
        </button>
        <button
          className={`btn btn--compact ${tab === "docgen" ? "btn--signal" : ""}`}
          onClick={() => setTab("docgen")}
        >
          DOC GEN
        </button>
        <button
          className={`btn btn--compact ${tab === "radio" ? "btn--signal" : ""}`}
          onClick={() => setTab("radio")}
        >
          RADIO
        </button>
        <button
          className={`btn btn--compact ${tab === "reports" ? "btn--signal" : ""}`}
          onClick={() => setTab("reports")}
        >
          NEWSLINE REPORTS
        </button>
        {tab === "queue" && (
          <>
            <button className="btn btn--compact" onClick={refreshQueue} disabled={loading}>
              {loading ? "…" : "⟳"}
            </button>
            <select
              className="mono label ml-auto"
              style={{
                background: "var(--color-panel-2)",
                color: "var(--color-phosphor-dim)",
                border: "1px solid var(--color-edge)",
                padding: "3px 5px",
                fontSize: "11px",
              }}
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
            >
              <option value="Chompatsorn">Chompatsorn</option>
              <option value="all">All reporters</option>
            </select>
          </>
        )}
      </div>

      {tab === "queue" && (
        <div className="hud hud--bracket reveal reveal-1 flex min-h-0 flex-1 flex-col gap-2 p-3">
          <span className="label">
            QUEUE {queue ? `— ${queue.date} — ${queue.count} stories` : ""}
          </span>
          {/* Stacked, not side-by-side: the queue reads across the top and the
              script owns the full width underneath. A 38% list column wasted
              ~800px of height on a 4-story day while truncating every headline,
              and squeezed the script + its 10 dispatch controls into 60% of the
              panel — which is what made the buttons feel piled up. */}
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
            {/* Story list — grid, two wide cells on a standard panel */}
            <div className="queue-grid">
              {queue?.articles.map((s) => (
                <div
                  key={s.id}
                  onClick={() => selectStory(s)}
                  className={`row-in queue-card mono flex cursor-pointer items-center gap-2 border border-edge px-2 py-1 ${
                    selected?.id === s.id ? "queue-card--on" : ""
                  }`}
                  style={{
                    color:
                      selected?.id === s.id ? "var(--color-signal)" : "var(--color-phosphor-dim)",
                    opacity: s.done ? 0.45 : 1,
                  }}
                >
                  <span className="flex-1 truncate text-xs">
                    {s.done ? <span style={{ color: "var(--color-go)" }}>✓ SENT </span> : null}
                    {s.footage_code ? (
                      <span style={{ color: "var(--color-go)" }}>{s.footage_code} </span>
                    ) : null}
                    {s.title}
                  </span>
                </div>
              ))}
              {queue && queue.count === 0 && (
                <span className="label px-1 py-1" style={{ gridColumn: "1 / -1" }}>— no stories —</span>
              )}
              {!queue && !error && (
                <span className="label px-1 py-1" style={{ gridColumn: "1 / -1" }}>loading…</span>
              )}
            </div>

            {/* Detail pane — now full-width, below the queue */}
            <div
              className="flex min-w-0 flex-1 flex-col gap-2 overflow-auto"
              style={{ borderTop: "1px solid var(--color-edge-soft)", paddingTop: 8 }}
            >
              {selected ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="label" style={{ color: "var(--color-go)" }}>
                      {selected.footage_code || "—"}
                    </span>
                    <span className="label" style={{ color: "var(--color-muted)" }}>
                      {selected.rundown}
                    </span>
                    <span className="label ml-auto" style={{ color: "var(--color-muted)" }}>
                      {selected.author} · {selected.date}
                    </span>
                  </div>
                  <span
                    className="mono"
                    style={{ color: "var(--color-phosphor)", fontWeight: 600 }}
                  >
                    {selected.title}
                  </span>
                  {selected.shortdesc && (
                    <span className="mono text-xs" style={{ color: "var(--color-phosphor-dim)" }}>
                      {selected.shortdesc}
                    </span>
                  )}
                  {selected.link && (
                    <a
                      href={selected.link}
                      target="_blank"
                      rel="noreferrer"
                      className="mono text-xs"
                      style={{ color: "var(--color-signal)" }}
                    >
                      source ลิ้งค์
                    </a>
                  )}

                  {/* Editable script area — paste the rewritten text here before sending */}
                  {/* Floor the script box: stacked, it is the only flex-1 element in
                      the pane, so on a short viewport it absorbed the whole deficit
                      and collapsed to ~20px. The floor sits on the wrapper, not the
                      textarea — on the textarea it just overflowed a shrunk label and
                      painted underneath the lanes. Below the floor the pane scrolls. */}
                  <label className="flex flex-1 flex-col gap-1" style={{ minHeight: 220 }}>
                    <span className="label">Script (edit before sending)</span>
                    <textarea
                      value={sendText}
                      onChange={(e) => setSendText(e.target.value)}
                      className="input mono min-h-0 flex-1"
                      style={{ resize: "none", fontSize: "1.0625rem", whiteSpace: "pre-wrap" }}
                    />
                  </label>

                  {/* ---- Action lanes: the rewrite step has three routes, not four peers.
                       Grouped so the metered vs free cost is visible and the IDE
                       chain (copy prompt -> IDE writes -> CONVERT relays) reads as
                       one hand-off instead of two unrelated buttons. ---- */}
                  <div className="lane-row">
                    <div className="lane lane--metered">
                      <span className="lane__tag">metered</span>
                      <div className="lane__row">
                        <button
                          className="btn"
                          onClick={() => void rewrite()}
                          disabled={rewriting || !sendText.trim()}
                          title="Run the Script-box text through the Rules Gem (source-only) → two-layer script"
                        >
                          {rewriting ? "REWRITING…" : "REWRITE"}
                        </button>
                      </div>
                    </div>

                    <div className="lane lane--free">
                      <span className="lane__tag">free · via ide</span>
                      <div className="lane__row">
                        <button
                          className="btn"
                          onClick={() => void handleCopyQueueAntigravityPrompt()}
                          disabled={!sendText.trim()}
                          title="Copy an Antigravity prompt that rewrites this article free in Editor Ben's voice → /tmp/newsroom-rewrite/latest.json"
                        >
                          {copiedQueuePrompt ? "COPIED ✓" : "📋 IDE REWRITE"}
                        </button>
                        <span className="lane__link" aria-hidden="true">─▸</span>
                        <button
                          className="btn btn--signal"
                          onClick={() => void convertRewrite()}
                          disabled={converting}
                          title="Fetch + convert the latest IDE rewrite handoff (/tmp/newsroom-rewrite/latest.json)"
                        >
                          {converting ? "LOADING…" : "CONVERT"}
                        </button>
                      </div>
                    </div>

                    <div className="lane">
                      <span className="lane__tag">advisory</span>
                      <div className="lane__row">
                        <button
                          className="btn btn--hazard"
                          onClick={() => void suggestInfographics()}
                          disabled={infoSuggesting || !sendText.trim()}
                          title="Mark which body paragraphs deserve a motion infographic (advisory — never rewrites the news)"
                        >
                          {infoSuggesting ? "READING…" : "📊 INFOGRAPHICS"}
                        </button>
                      </div>
                    </div>

                    <div className="lane">
                      <span className="lane__tag">infographics</span>
                      <div className="lane__row items-center gap-1">
                        <select
                          className="btn btn--compact"
                          style={{ background: "var(--color-void)", color: "var(--color-phosphor)", padding: "2px 4px", fontSize: 11, maxWidth: 195 }}
                          value={infStyle}
                          onChange={(e) => setInfStyle(e.target.value)}
                          disabled={infGenerating}
                          title="Auto = emits both Serious + Lighter mood-matched styles per article. Pick any style to force its lane while keeping its companion auto-picked."
                        >
                          <option value="auto">Auto (Serious + Lighter)</option>
                          <optgroup label="Serious (36)">
                            {infCatalog.styles.filter((s) => s.sub_tier === "serious").map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label} ({opt.bg_tone})
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="Lighter · Editorial-Expressive (14)">
                            {infCatalog.styles.filter((s) => s.sub_tier === "editorial-expressive").map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label} ({opt.bg_tone})
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="Lighter · Playful / Culture·Soft·Sport (10)">
                            {infCatalog.styles.filter((s) => s.sub_tier === "playful").map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label} ({opt.bg_tone})
                              </option>
                            ))}
                          </optgroup>
                        </select>
                        <select
                          className="btn btn--compact"
                          style={{ background: "var(--color-void)", color: "var(--color-signal)", padding: "2px 4px", fontSize: 11, maxWidth: 195 }}
                          value={infMotion}
                          onChange={(e) => setInfMotion(e.target.value)}
                          disabled={infGenerating}
                          title="Gemini web app single-image loop motion. Auto = emits both Serious + Lighter motions per block by content kind and mood."
                        >
                          <option value="auto">Auto Motion (Serious + Lighter)</option>
                          <optgroup label="Serious Motion (36)">
                            {infCatalog.motions.filter((m) => m.sub_tier === "serious").map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="Lighter · Editorial-Expressive (14)">
                            {infCatalog.motions.filter((m) => m.sub_tier === "editorial-expressive").map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="Lighter · Playful / Culture·Soft·Sport (10)">
                            {infCatalog.motions.filter((m) => m.sub_tier === "playful").map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                        <button
                          className="btn btn--hazard"
                          onClick={() => void generateInfographics()}
                          disabled={infGenerating || !sendText.trim()}
                          title="Build the 4-prompt pack (Serious/Lighter Still + Serious/Lighter Motion) for every [inf]...[inf/] block — no images are generated"
                        >
                          {infGenerating ? "GENERATING…" : "🎨 INFOGRAPHICS"}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* ---- Dispatch lanes — same bracket language as the action row.
                       One flat row worked at 60% width; at full width it left a
                       ~700px void between the NL and RADIO clusters and stranded
                       two identically-labelled DOC pickers on one line. The
                       brackets say which doc belongs to which destination. ---- */}
                  <div
                    className="lane-row"
                    style={{ borderTop: "1px solid var(--color-edge)", paddingTop: 8 }}
                  >
                    <div className="lane lane--dispatch">
                      <span className="lane__tag">to newsline</span>
                      <div className="lane__row lane__row--fields">
                        {/* NL tab selector */}
                        <label className="flex flex-col gap-0.5">
                          <span className="label" style={{ fontSize: 9 }}>TAB</span>
                          <select
                            id="nl-tab-select"
                            className="mono"
                            style={{
                              background: "var(--color-panel-2)",
                              color: "var(--color-phosphor-dim)",
                              border: "1px solid var(--color-edge)",
                              padding: "3px 5px",
                              fontSize: "11px",
                              minWidth: 72,
                            }}
                            value={nlTab}
                            onChange={(e) => setNlTab(e.target.value)}
                          >
                            <option value="NL">NL</option>
                            <option value="AM">AM</option>
                            <option value="MID">MID</option>
                            <option value="EVE">EVE</option>
                          </select>
                        </label>

                        <DocPicker
                          rootId={nlRoot.id}
                          rootLabel={nlRoot.name}
                          picked={nlPickedDoc}
                          onPick={setNlPickedDoc}
                          label="DOC"
                          all
                        />

                        <button
                          id="send-to-nl-btn"
                          className="btn btn--compact"
                          onClick={() => void sendToNLFill()}
                          disabled={nlFilling || !sendText.trim()}
                          title={`Append to the bottom of the ${nlTab} tab of ${nlPickedDoc ? nlPickedDoc.name : "today's NL & NWB doc"}`}
                        >
                          {nlFilling ? "SENDING…" : "SEND TO NL ▸"}
                        </button>
                      </div>
                    </div>

                    <div className="lane lane--dispatch">
                      <span className="lane__tag">to radio</span>
                      <div className="lane__row lane__row--fields">
                        {/* Section */}
                        <label className="flex flex-col gap-0.5">
                          <span className="label" style={{ fontSize: 9 }}>SECTION</span>
                          <select
                            id="radio-section-select"
                            className="mono"
                            style={{
                              background: "var(--color-panel-2)",
                              color: "var(--color-phosphor-dim)",
                              border: "1px solid var(--color-edge)",
                              padding: "3px 5px",
                              fontSize: "11px",
                            }}
                            value={radioFillSection}
                            onChange={(e) => setRadioFillSection(e.target.value as "AM" | "MIDDAY" | "EVE")}
                          >
                            <option value="AM">AM</option>
                            <option value="MIDDAY">MIDDAY</option>
                            <option value="EVE">EVE</option>
                          </select>
                        </label>

                        {/* Block */}
                        <label className="flex flex-col gap-0.5">
                          <span className="label" style={{ fontSize: 9 }}>BLOCK</span>
                          <select
                            id="radio-block-select"
                            className="mono"
                            style={{
                              background: "var(--color-panel-2)",
                              color: "var(--color-phosphor-dim)",
                              border: "1px solid var(--color-edge)",
                              padding: "3px 5px",
                              fontSize: "11px",
                            }}
                            value={radioFillBlock}
                            onChange={(e) => setRadioFillBlock(e.target.value as "NATIONAL" | "GLOBAL" | "BUSINESS")}
                          >
                            <option value="NATIONAL">NATIONAL</option>
                            <option value="GLOBAL">GLOBAL</option>
                            <option value="BUSINESS">BUSINESS</option>
                          </select>
                        </label>

                        {/* Slot */}
                        <label className="flex flex-col gap-0.5">
                          <span className="label" style={{ fontSize: 9 }}>SLOT</span>
                          <select
                            id="radio-slot-input"
                            className="mono"
                            style={{
                              background: "var(--color-panel-2)",
                              color: "var(--color-phosphor-dim)",
                              border: "1px solid var(--color-edge)",
                              padding: "3px 5px",
                              fontSize: "11px",
                              minWidth: 52,
                            }}
                            value={radioFillSlot}
                            onChange={(e) => setRadioFillSlot(Number(e.target.value))}
                          >
                            {Array.from({ length: 15 }, (_, i) => i + 1).map((n) => (
                              <option key={n} value={n}>{n}</option>
                            ))}
                          </select>
                        </label>

                        <DocPicker
                          rootId={RADIO_HOME_FOLDER}
                          rootLabel="RT 2026"
                          picked={radioPickedDoc}
                          onPick={setRadioPickedDoc}
                          label="DOC"
                        />

                        <button
                          id="send-to-radio-btn"
                          className="btn btn--compact"
                          onClick={() => void sendToRadio()}
                          disabled={radioFilling || !sendText.trim()}
                          title={`Fill ${radioFillSection} / ${radioFillBlock} slot ${radioFillSlot} in ${radioPickedDoc ? radioPickedDoc.name : "today's Radio script"}`}
                        >
                          {radioFilling ? "SENDING…" : "SEND TO RADIO ▸"}
                        </button>
                      </div>
                    </div>

                    {/* Rundown writes the monthly SHEET, not the script doc — its
                        own bracket so it stops reading as a third radio button. */}
                    <div className="lane">
                      <span className="lane__tag">rundown sheet</span>
                      <div className="lane__row">
                        <button
                          className="btn btn--compact"
                          onClick={() => void fillRundown(true)}
                          disabled={rundownFilling}
                          title="Dry-run: show the planned rundown cells without writing (do this first)"
                        >
                          {rundownFilling ? "…" : "RUNDOWN DRY-RUN"}
                        </button>

                        <button
                          className="btn btn--compact"
                          onClick={() => void fillRundown(false)}
                          disabled={rundownFilling}
                          title={`Fill the ${radioPickedDoc ? radioPickedDoc.name : "today's"} titles into the monthly Rundown sheet + flip red cells green`}
                        >
                          {rundownFilling ? "FILLING…" : "FILL RUNDOWN ⤢"}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Fill feedback (Rundown) */}
                  {rundownResult && (
                    <div className="mono flex items-center gap-2" style={{ fontSize: 11, color: "var(--color-go)" }}>
                      <span className="pip pip--go" />
                      {rundownResult.dry_run ? "Dry-run — " : ""}
                      Rundown {rundownResult.sheet} tab {rundownResult.tab} — {rundownResult.cells} cells
                      {rundownResult.dry_run ? " planned" : " filled"}
                      {(rundownResult.recolored ?? rundownResult.recolor) !== undefined
                        ? `, ${rundownResult.recolored ?? rundownResult.recolor} greened`
                        : ""}
                    </div>
                  )}

                  {/* Fill feedback (NL) */}
                  {nlFillResult && (
                    <div className="mono flex items-center gap-2" style={{ fontSize: 11, color: "var(--color-go)" }}>
                      <span className="pip pip--go" />
                      Appended to {nlTab} — {nlFillResult.chars} chars
                    </div>
                  )}

                  {/* Fill feedback (Radio) */}
                  {radioFillResult && (
                    <div className="mono flex items-center gap-2" style={{ fontSize: 11, color: "var(--color-go)" }}>
                      <span className="pip pip--go" />
                      Radio {radioFillResult.section} / {radioFillResult.block} slot {radioFillResult.slot} filled —{" "}
                      {radioFillResult.doc}
                    </div>
                  )}

                  {/* Rewritten article — Rules-Gem output, rendered in an iframe */}
                  {(rewriting || rewritten) && (
                    <div className="flex min-h-0 flex-col gap-1" style={{ minHeight: 160 }}>
                      <div className="flex items-center gap-2">
                        <span className="label">
                          Rewritten article{rewriting ? " — processing…" : ""}
                        </span>
                        {rewritten && (
                          <button
                            className="btn btn--compact ml-auto"
                            style={{ padding: "2px 8px" }}
                            onClick={() => setSendText(buildLoadText(rewritten, seo, selected?.footage_code))}
                          >
                            ⇐ load into Script
                          </button>
                        )}
                      </div>
                      <iframe
                        title="rewritten article"
                        srcDoc={rewriting ? rewriteDoc("processing rewrite…", true) : renderRewritePreview(rewritten, seo)}
                        style={{
                          width: "100%",
                          minHeight: 140,
                          border: "1px solid var(--color-edge)",
                          background: "var(--color-void)",
                        }}
                      />
                    </div>
                  )}

                  {/* Infographic-annotated script — advisory pass, own preview */}
                  {(infoSuggesting || infoAnnotated) && (
                    <div className="flex min-h-0 flex-col gap-1" style={{ minHeight: 160 }}>
                      <div className="flex items-center gap-2">
                        <span className="label">
                          Infographic suggestions{infoSuggesting ? " — reading…" : ""}
                        </span>
                        {infoJev && !infoSuggesting && (
                          <span className="mono text-xs" style={{ color: infoJev.startsWith("🧠 jev disputes") ? "var(--color-hazard)" : "var(--color-muted)" }}>
                            {infoJev}
                          </span>
                        )}
                        {infoAnnotated && (
                          <button
                            className="btn btn--compact ml-auto"
                            style={{ padding: "2px 8px" }}
                            onClick={() => setSendText(infoAnnotated)}
                            title="Drop the annotated version into the Script box (remove the blocks before SEND TO NL)"
                          >
                            ⇐ load into Script
                          </button>
                        )}
                      </div>
                      <iframe
                        title="infographic suggestions"
                        srcDoc={infoSuggesting ? rewriteDoc("reading the script…", true) : renderInfographicPreview(infoAnnotated)}
                        style={{
                          width: "100%",
                          minHeight: 140,
                          border: "1px solid var(--color-edge)",
                          background: "var(--color-void)",
                        }}
                      />
                    </div>
                  )}
                  {(infGenerating || infResult) && (
                    <div className="flex min-h-0 flex-col gap-2 border border-edge p-2" style={{ background: "var(--color-void)" }}>
                      <div className="flex items-center gap-2">
                        <span className="label">
                          Infographics{infGenerating ? " — writing prompt pack (.md)…" : ""}
                        </span>
                        {infResult?.looks ? (
                          <span
                            className="label"
                            style={{ color: "var(--color-muted)" }}
                            title={`Serious: ${infResult.looks.serious.style.id} (${infResult.looks.serious.palette.name}) · Lighter: ${infResult.looks.lighter.style.id} (${infResult.looks.lighter.palette.name})`}
                          >
                            🎨 Serious: {infResult.looks.serious.style.label} · {infResult.looks.serious.palette.name}
                            {"  |  "}
                            Lighter: {infResult.looks.lighter.style.label} · {infResult.looks.lighter.palette.name}
                            {infResult.looks.serious.style.matched_moods && infResult.looks.serious.style.matched_moods.length > 0
                              ? ` · [${infResult.looks.serious.style.matched_moods.join(" / ")}]`
                              : ""}
                            {infResult.style?.mood_source === "jev"
                              ? ` · 🧠 ${infResult.style.jev_model || "jev"}`
                              : infResult.style?.mood_source === "regex" ? " · regex" : ""}
                          </span>
                        ) : infResult?.style && (
                          <span
                            className="label"
                            style={{ color: "var(--color-muted)" }}
                            title={`Source: ${infResult.style.pick_source || "mood"}${infResult.palette?.bg ? ` · bg ${infResult.palette.bg.join(" → ")}` : ""}`}
                          >
                            🎨 {infResult.style.label}
                            {infResult.palette ? ` · ${infResult.palette.name}` : ""}
                            {infResult.style.matched_moods && infResult.style.matched_moods.length > 0
                              ? ` · ${infResult.style.matched_moods.join(" / ")}`
                              : ""}
                          </span>
                        )}
                        <div className="ml-auto flex items-center gap-1">
                          {infResult?.md?.content && (
                            <button
                              className="btn btn--compact btn--signal"
                              style={{ padding: "2px 8px", fontSize: 11 }}
                              onClick={() => {
                                if (!infResult.md?.content) return;
                                void navigator.clipboard.writeText(infResult.md.content);
                                setCopiedInfMd(true);
                                setTimeout(() => setCopiedInfMd(false), 2000);
                              }}
                              title="Copy the full Markdown dual-option prompt pack (4 prompts per block)"
                            >
                              {copiedInfMd ? "COPIED ✓" : "📋 copy .md"}
                            </button>
                          )}
                          {infResult?.md?.rel_path && (
                            <a
                              className="btn btn--compact"
                              style={{ padding: "2px 8px", fontSize: 11, textDecoration: "none" }}
                              href={`/api/newsroom/infographic/file?f=${encodeURIComponent(infResult.md.rel_path)}`}
                              download={infResult.md.filename}
                              title={`Download ${infResult.md.filename}`}
                            >
                              ⬇ .md
                            </a>
                          )}
                          {infResult?.dir && (
                            <button
                              className="btn btn--compact"
                              style={{ padding: "2px 8px", fontSize: 11 }}
                              onClick={() => {
                                void navigator.clipboard.writeText(infResult.md?.path || infResult.dir);
                                setCopiedInfPath(true);
                                setTimeout(() => setCopiedInfPath(false), 2000);
                              }}
                              title="Copy saved .md file path"
                            >
                              {copiedInfPath ? "COPIED ✓" : "📁 copy path"}
                            </button>
                          )}
                        </div>
                      </div>

                      {infResult?.md?.filename && (
                        <div className="flex items-center gap-2 mono text-xs" style={{ color: "var(--color-phosphor)" }}>
                          <span>📝 {infResult.md.filename}</span>
                          <span style={{ color: "var(--color-signal)" }}>✓ saved</span>
                        </div>
                      )}

                      {infResult?.warnings && infResult.warnings.length > 0 && (
                        <div className="flex flex-col gap-0.5 text-xs mono" style={{ color: "var(--color-hazard)" }}>
                          {infResult.warnings.map((w, idx) => (
                            <div key={idx}>⚠ {w}</div>
                          ))}
                        </div>
                      )}
                      {infResult?.errors && infResult.errors.length > 0 && (
                        <div className="flex flex-col gap-0.5 text-xs mono" style={{ color: "#ef4444" }}>
                          {infResult.errors.map((e, idx) => (
                            <div key={idx}>✕ {e}</div>
                          ))}
                        </div>
                      )}

                      {infResult?.files && infResult.files.length > 0 && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {infResult.files.map((f, idx) => {
                            const copyPrompt = (key: string, text?: string) => {
                              if (!text) return;
                              void navigator.clipboard.writeText(text);
                              setCopiedPromptKey(key);
                              setTimeout(() => setCopiedPromptKey((cur) => (cur === key ? null : cur)), 1500);
                            };
                            const sStill = f.serious_still_prompt || f.image_prompt;
                            const lStill = f.lighter_still_prompt;
                            const sMot = f.serious_motion_prompt || f.loop_prompt_text;
                            const lMot = f.lighter_motion_prompt;
                            return (
                              <div
                                key={idx}
                                className="flex flex-col gap-1.5 border border-edge p-2"
                                style={{ background: "#0b0f14", minWidth: 270, maxWidth: 360 }}
                              >
                                <div className="flex w-full items-center justify-between mono text-xs">
                                  <span className="truncate" style={{ color: "var(--color-phosphor)" }} title={f.label || `Block ${idx + 1}`}>
                                    {f.label || `Block ${idx + 1}`}
                                  </span>
                                  <span style={{ color: "var(--color-signal)" }}>✓ 4 prompts</span>
                                </div>
                                {(f.serious_motion || f.lighter_motion) && (
                                  <div className="flex flex-col gap-0.5 mono" style={{ fontSize: 10, color: "var(--color-signal)", opacity: 0.88 }}>
                                    {f.serious_motion && (
                                      <span className="truncate" title={`Serious Motion: ${f.serious_motion.id} (${f.serious_motion.pick_source})`}>
                                        🎬 Serious: {f.serious_motion.label}
                                      </span>
                                    )}
                                    {f.lighter_motion && (
                                      <span className="truncate" style={{ color: "var(--color-phosphor-dim)" }} title={`Lighter Motion: ${f.lighter_motion.id} (${f.lighter_motion.sub_tier}, ${f.lighter_motion.pick_source})`}>
                                        ✨ Lighter: {f.lighter_motion.label}
                                      </span>
                                    )}
                                  </div>
                                )}
                                <div className="grid grid-cols-2 gap-1 pt-0.5">
                                  {sStill && (
                                    <button
                                      className="btn btn--compact"
                                      style={{ padding: "2px 6px", fontSize: 10 }}
                                      onClick={() => copyPrompt(`${idx}-ss`, sStill)}
                                      title="Copy Serious 16:9 still infographic prompt"
                                    >
                                      {copiedPromptKey === `${idx}-ss` ? "✓ copied" : "📋 Serious Still"}
                                    </button>
                                  )}
                                  {lStill && (
                                    <button
                                      className="btn btn--compact"
                                      style={{ padding: "2px 6px", fontSize: 10 }}
                                      onClick={() => copyPrompt(`${idx}-ls`, lStill)}
                                      title="Copy Lighter 16:9 still infographic prompt"
                                    >
                                      {copiedPromptKey === `${idx}-ls` ? "✓ copied" : "📋 Lighter Still"}
                                    </button>
                                  )}
                                  {sMot && (
                                    <button
                                      className="btn btn--compact"
                                      style={{ padding: "2px 6px", fontSize: 10 }}
                                      onClick={() => copyPrompt(`${idx}-sm`, sMot)}
                                      title={`Copy Serious Gemini web app loop motion prompt (${f.serious_motion?.label || ""})`}
                                    >
                                      {copiedPromptKey === `${idx}-sm` ? "✓ copied" : "🎬 Serious Motion"}
                                    </button>
                                  )}
                                  {lMot && (
                                    <button
                                      className="btn btn--compact"
                                      style={{ padding: "2px 6px", fontSize: 10 }}
                                      onClick={() => copyPrompt(`${idx}-lm`, lMot)}
                                      title={`Copy Lighter Gemini web app loop motion prompt (${f.lighter_motion?.label || ""})`}
                                    >
                                      {copiedPromptKey === `${idx}-lm` ? "✓ copied" : "🎬 Lighter Motion"}
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {infResult?.runtimes && infResult.runtimes.length > 0 && (
                        <div className="flex flex-col gap-1 pt-1" style={{ borderTop: "1px solid var(--color-edge)" }}>
                          <div className="flex items-center gap-1 mono" style={{ fontSize: 10 }}>
                            <span style={{ color: "var(--color-phosphor)" }}>🧊 Three.js prompts</span>
                            <span style={{ color: "var(--color-muted)" }} title="Deterministic prompt — no model call">· NO MODEL · paste into T3 Code / any IDE</span>
                          </div>
                          <div className="flex items-center gap-1 mono" style={{ fontSize: 10 }}>
                            <span style={{ color: "var(--color-muted)" }}>custom motion (optional, unvalidated):</span>
                            <input
                              className="btn btn--compact"
                              style={{ background: "var(--color-void)", padding: "1px 4px", fontSize: 10, minWidth: 260, textAlign: "left" }}
                              maxLength={300}
                              value={tjsCustomMotion}
                              onChange={(e) => setTjsCustomMotion(e.target.value)}
                              placeholder="blank = seeded Auto from the 60-motion catalog"
                              title="Labelled CUSTOM/UNVALIDATED in the prompt; can't override the timing/safety contract."
                            />
                          </div>
                          {infResult.runtimes.map((rt, idx) => (
                            <div key={idx} className="flex flex-col gap-0.5">
                              <div className="flex items-center gap-1 mono" style={{ fontSize: 10 }}>
                                <span>block {idx + 1}</span>
                                {rt.error ? (
                                  <span style={{ color: "#ef4444" }} title={rt.error}>✕ invalid runtime {rt.marker}</span>
                                ) : (
                                  <span style={{ color: "var(--color-muted)" }} title={`marker ${rt.marker}`}>
                                    {rt.seconds}s · {rt.frames}f @{rt.fps}{rt.source === "default" ? " (default)" : ""}{rt.shots && rt.shots.length > 1 ? ` · tour ${rt.shots.length} shots` : ""}
                                  </span>
                                )}
                                <select
                                  className="btn btn--compact"
                                  style={{ background: "var(--color-void)", padding: "1px 4px", fontSize: 10 }}
                                  value={tjsLook[idx] || "auto"}
                                  onChange={(e) => setTjsLook((m) => ({ ...m, [idx]: e.target.value as DioramaLookChoice }))}
                                  title="Living Editorial Diorama look — Auto lets Jev pick from the story (rules if Jev is unavailable), or choose one of the 5 3D render looks"
                                >
                                  <option value="auto">Auto (Diorama)</option>
                                  <option value="stroked-toon">Stroked-Toon</option>
                                  <option value="papercraft-cutout">Papercraft</option>
                                  <option value="tiltshift-clay">Tilt-Shift Clay</option>
                                  <option value="nocturne-glow">Nocturne Glow</option>
                                  <option value="glass-caustic">Glass & Caustics</option>
                                </select>
                                <select
                                  className="btn btn--compact"
                                  style={{ background: "var(--color-void)", padding: "1px 4px", fontSize: 10 }}
                                  value={tjsScheme[idx] || "auto"}
                                  onChange={(e) => setTjsScheme((m) => ({ ...m, [idx]: e.target.value }))}
                                  title="Broadcast colour scheme — Auto picks one per story, or lock a specific scheme"
                                >
                                  <option value="auto">Auto colour</option>
                                  {tjsSchemes.map((c) => (
                                    <option key={c.id} value={c.id}>{c.name}</option>
                                  ))}
                                </select>
                                <button
                                  className="btn btn--compact"
                                  style={{ padding: "2px 6px", fontSize: 10 }}
                                  onClick={() => void buildThreejsPrompt(idx)}
                                  disabled={tjsBusy !== null || !!rt.error || !infSourceText}
                                  title={rt.error ? `Blocked: ${rt.error}` : "Build a self-contained Three.js production prompt for this block"}
                                >
                                  {tjsBusy === idx ? "…" : "build prompt"}
                                </button>
                                {tjsResult[idx] && (
                                  <>
                                    <button
                                      className="btn btn--compact"
                                      style={{ padding: "2px 6px", fontSize: 10 }}
                                      onClick={() => {
                                        void navigator.clipboard.writeText(tjsResult[idx].content);
                                        setTjsCopied(idx);
                                        setTimeout(() => setTjsCopied(null), 1500);
                                      }}
                                      title={`Copy ${tjsResult[idx].filename}`}
                                    >
                                      {tjsCopied === idx ? "✓ copied" : "📋 copy"}
                                    </button>
                                    <button
                                      className="btn btn--compact"
                                      style={{ padding: "2px 6px", fontSize: 10 }}
                                      onClick={() => downloadMd(tjsResult[idx].filename, tjsResult[idx].content)}
                                      title={`Download ${tjsResult[idx].filename}`}
                                    >
                                      ⬇ .md
                                    </button>
                                  </>
                                )}
                              </div>
                              {tjsResult[idx] && (
                                <div
                                  className="mono truncate"
                                  style={{ fontSize: 10, color: "var(--color-muted)" }}
                                  title={[
                                    `diorama ${tjsResult[idx].style.id} (${tjsResult[idx].style.source})`,
                                    tjsResult[idx].lighting ? `lighting ${tjsResult[idx].lighting?.label} (${tjsResult[idx].lighting?.source ?? "rules"})` : "",
                                    tjsResult[idx].camera ? `camera ${tjsResult[idx].camera?.label} (${tjsResult[idx].camera?.source ?? "rules"})` : "",
                                    tjsResult[idx].camera_mode === "tour" ? `camera tour: ${tjsResult[idx].shots?.length ?? 0} stations` : "camera: still loop",
                                    tjsResult[idx].jev?.used ? `jev ${tjsResult[idx].jev?.model ?? ""}` : "",
                                    tjsResult[idx].palette ? `colour ${tjsResult[idx].palette?.name}` : "",
                                    tjsResult[idx].currency ? `currency ${tjsResult[idx].currency?.symbol}` : "",
                                    `motion ${tjsResult[idx].motion.id} (${tjsResult[idx].motion.source}${tjsResult[idx].motion.validated ? "" : ", UNVALIDATED"})`,
                                    ...tjsResult[idx].notes,
                                  ].filter(Boolean).join("\n")}
                                >
                                  {tjsResult[idx].style.label}
                                  {tjsResult[idx].lighting ? ` · ${tjsResult[idx].lighting?.label}` : ""}
                                  {tjsResult[idx].camera ? ` · ${tjsResult[idx].camera?.label}` : ""}
                                  {tjsResult[idx].camera_mode === "tour" ? ` · tour ×${tjsResult[idx].shots?.length ?? 0}` : " · loop"}
                                  {tjsResult[idx].jev?.used ? " · jev" : ""}
                                  {tjsResult[idx].palette ? ` · ${tjsResult[idx].palette?.name}` : ""}
                                  {tjsResult[idx].motion.validated ? "" : " ⚠ custom motion"}
                                </div>
                              )}
                              {tjsError[idx] && (
                                <div className="mono" style={{ fontSize: 10, color: "#ef4444" }}>✕ {tjsError[idx]}</div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="flex flex-1 items-center justify-center">
                  <span className="label">select a story</span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === "docgen" && (
        <div className="hud hud--bracket reveal reveal-1 flex min-h-0 flex-1 flex-col gap-3 p-3">
          <span className="label">DOCUMENT GENERATOR</span>
          {/* Mode toggle: RADIO (spreadsheet + per-day scripts) vs NEWSLINE
              (one daily doc per calendar day, date-stamped from a template). */}
          <div className="flex items-center gap-2">
            <button
              className={`btn btn--compact ${docGenMode === "radio" ? "btn--signal" : ""}`}
              onClick={() => setDocGenMode("radio")}
            >
              RADIO MODE
            </button>
            <button
              className={`btn btn--compact ${docGenMode === "newsline" ? "btn--signal" : ""}`}
              onClick={() => setDocGenMode("newsline")}
            >
              NEWSLINE MODE
            </button>
          </div>

          {docGenMode === "radio" && (
          <>
          {/* Document Generator Form controls */}
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 mono text-xs">
              <span className="label">Year</span>
              <input
                type="number"
                className="input mono px-2 py-1 text-xs"
                style={{ width: 80 }}
                value={radioYear}
                onChange={(e) => {
                  setRadioYear(Number(e.target.value));
                  setRadioPreview(null);
                  setRadioResult(null);
                }}
              />
            </label>

            <label className="flex items-center gap-1.5 mono text-xs">
              <span className="label">Month</span>
              <select
                className="mono label"
                style={{
                  background: "var(--color-panel-2)",
                  color: "var(--color-phosphor-dim)",
                  border: "1px solid var(--color-edge)",
                  padding: "4px 6px",
                  fontSize: "11px",
                }}
                value={radioMonth}
                onChange={(e) => {
                  setRadioMonth(Number(e.target.value));
                  setRadioPreview(null);
                  setRadioResult(null);
                }}
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <option key={m} value={m}>
                    {m < 10 ? `0${m}` : m} — {new Date(2000, m - 1, 1).toLocaleString("en-US", { month: "long" })}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-1 items-center gap-1.5 mono text-xs" style={{ minWidth: 200 }}>
              <span className="label">Sheet Name</span>
              <input
                type="text"
                placeholder="(default: folder name)"
                className="input mono flex-1 px-2 py-1 text-xs"
                value={radioSheetName}
                onChange={(e) => {
                  setRadioSheetName(e.target.value);
                  setRadioPreview(null);
                  setRadioResult(null);
                }}
              />
            </label>

            <div className="ml-auto flex gap-2">
              <button
                className="btn btn--compact"
                onClick={() => void handleRadioPreview()}
                disabled={radioLoading || radioGenerating}
              >
                {radioLoading ? "PREVIEWING…" : "PREVIEW"}
              </button>
              <button
                className="btn btn--compact btn--signal"
                onClick={() => void handleRadioGenerate()}
                disabled={!radioPreview || radioLoading || radioGenerating}
                title={!radioPreview ? "Run PREVIEW first" : "Generate files in Google Drive"}
              >
                {radioGenerating ? "GENERATING…" : "GENERATE"}
              </button>
            </div>
          </div>

          {/* Folder & Counts summary */}
          {(radioPreview || radioResult) && (
            <div className="flex flex-col gap-1.5 border border-edge px-3 py-2 text-xs mono" style={{ background: "var(--color-void)" }}>
              {radioPreview?.folder && (
                <div className="flex items-center gap-2">
                  <span className="label" style={{ color: "var(--color-signal)" }}>TARGET FOLDER:</span>
                  <span style={{ color: "var(--color-phosphor)" }}>{radioPreview.folder.name}</span>
                  {radioPreview.folder.id && (
                    <span style={{ color: "var(--color-muted)" }}>({radioPreview.folder.id})</span>
                  )}
                </div>
              )}

              {(radioResult?.counts || radioPreview?.counts) && (() => {
                const c = radioResult?.counts || radioPreview?.counts!;
                return (
                  <div className="flex items-center gap-2 text-xs">
                    <span className="label">SUMMARY:</span>
                    <span style={{ color: "var(--color-phosphor-dim)" }}>
                      {c.sheet} sheet · {c.weekday} weekday · {c.weekend} weekend · {c.to_create} to create · {c.skipped} skip
                    </span>
                  </div>
                );
              })()}
            </div>
          )}

          {/* Output items list */}
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-auto border border-edge p-2" style={{ background: "var(--color-void)" }}>
            {radioResult ? (
              <>
                <span className="label mb-1" style={{ color: "var(--color-go)" }}>
                  CREATED FILES ({radioResult.created?.length || 0})
                </span>
                {radioResult.created?.map((item, idx) => (
                  <div key={idx} className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                    <span className="pip pip--go" />
                    <span className="flex-1 truncate" style={{ color: "var(--color-phosphor)" }}>
                      {item.name}
                    </span>
                    {item.kind && (
                      <span className="label" style={{ fontSize: "10px", color: "var(--color-muted)" }}>
                        {item.kind}
                      </span>
                    )}
                    {item.link ? (
                      <a
                        href={item.link}
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: "var(--color-signal)" }}
                      >
                        open ลิ้งค์
                      </a>
                    ) : null}
                  </div>
                ))}
                {radioResult.skipped && radioResult.skipped.length > 0 && (
                  <div className="mt-2 flex flex-col gap-1">
                    <span className="label" style={{ color: "var(--color-hazard)" }}>
                      SKIPPED FILES ({radioResult.skipped.length})
                    </span>
                    {radioResult.skipped.map((item, idx) => (
                      <div key={idx} className="mono flex items-center gap-2 py-0.5 text-xs">
                        <span className="pip pip--hazard" />
                        <span style={{ color: "var(--color-muted)" }}>{item.name}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : radioPreview ? (
              <>
                <span className="label mb-1" style={{ color: "var(--color-signal)" }}>
                  PLAN TO CREATE ({radioPreview.to_create?.length || 0})
                </span>
                {radioPreview.to_create?.map((item, idx) => (
                  <div key={idx} className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                    <span className="pip pip--signal" />
                    <span className="flex-1 truncate" style={{ color: "var(--color-phosphor-dim)" }}>
                      {item.name}
                    </span>
                    {item.kind && (
                      <span className="label" style={{ fontSize: "10px", color: "var(--color-muted)" }}>
                        {item.kind}
                      </span>
                    )}
                  </div>
                ))}
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center">
                <span className="label">— Select year & month, then click PREVIEW —</span>
              </div>
            )}
          </div>
          </>
          )}

          {docGenMode === "newsline" && (
          <>
          {/* Newsline Generator Form controls (no sheet-name — daily docs only) */}
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 mono text-xs">
              <span className="label">Year</span>
              <input
                type="number"
                className="input mono px-2 py-1 text-xs"
                style={{ width: 80 }}
                value={nlGenYear}
                onChange={(e) => {
                  setNlGenYear(Number(e.target.value));
                  setNlGenPreview(null);
                  setNlGenResult(null);
                }}
              />
            </label>

            <label className="flex items-center gap-1.5 mono text-xs">
              <span className="label">Month</span>
              <select
                className="mono label"
                style={{
                  background: "var(--color-panel-2)",
                  color: "var(--color-phosphor-dim)",
                  border: "1px solid var(--color-edge)",
                  padding: "4px 6px",
                  fontSize: "11px",
                }}
                value={nlGenMonth}
                onChange={(e) => {
                  setNlGenMonth(Number(e.target.value));
                  setNlGenPreview(null);
                  setNlGenResult(null);
                }}
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <option key={m} value={m}>
                    {m < 10 ? `0${m}` : m} — {new Date(2000, m - 1, 1).toLocaleString("en-US", { month: "long" })}
                  </option>
                ))}
              </select>
            </label>

            <div className="ml-auto flex gap-2">
              <button
                className="btn btn--compact"
                onClick={() => void handleNewslinePreview()}
                disabled={nlGenLoading || nlGenGenerating}
              >
                {nlGenLoading ? "PREVIEWING…" : "PREVIEW"}
              </button>
              <button
                className="btn btn--compact btn--signal"
                onClick={() => void handleNewslineGenerate()}
                disabled={!nlGenPreview || nlGenLoading || nlGenGenerating}
                title={!nlGenPreview ? "Run PREVIEW first" : "Generate daily docs in Google Drive"}
              >
                {nlGenGenerating ? "GENERATING…" : "GENERATE"}
              </button>
            </div>
          </div>

          {/* Folder & Counts summary (year + month folders, created flags) */}
          {(nlGenPreview || nlGenResult) && (
            <div className="flex flex-col gap-1.5 border border-edge px-3 py-2 text-xs mono" style={{ background: "var(--color-void)" }}>
              {(nlGenPreview?.year_folder || nlGenResult?.year_folder) && (() => {
                const y = nlGenResult?.year_folder || nlGenPreview?.year_folder!;
                return (
                  <div className="flex items-center gap-2">
                    <span className="label" style={{ color: "var(--color-signal)" }}>YEAR FOLDER:</span>
                    <span style={{ color: "var(--color-phosphor)" }}>{y.name}</span>
                    {y.id && (
                      <span style={{ color: "var(--color-muted)" }}>({y.id})</span>
                    )}
                    {y.created && (
                      <span className="label" style={{ color: "var(--color-go)" }}>NEW</span>
                    )}
                  </div>
                );
              })()}
              {(nlGenPreview?.month_folder || nlGenResult?.month_folder) && (() => {
                const m = nlGenResult?.month_folder || nlGenPreview?.month_folder!;
                return (
                  <div className="flex items-center gap-2">
                    <span className="label" style={{ color: "var(--color-signal)" }}>MONTH FOLDER:</span>
                    <span style={{ color: "var(--color-phosphor)" }}>{m.name}</span>
                    {m.id && (
                      <span style={{ color: "var(--color-muted)" }}>({m.id})</span>
                    )}
                    {m.created && (
                      <span className="label" style={{ color: "var(--color-go)" }}>NEW</span>
                    )}
                  </div>
                );
              })()}
              {(nlGenResult?.counts || nlGenPreview?.counts) && (() => {
                const c = nlGenResult?.counts || nlGenPreview?.counts!;
                return (
                  <div className="flex items-center gap-2 text-xs">
                    <span className="label">SUMMARY:</span>
                    <span style={{ color: "var(--color-phosphor-dim)" }}>
                      {c.planned} planned · {c.to_create} to create · {c.skipped} skip
                    </span>
                  </div>
                );
              })()}
            </div>
          )}

          {/* Output items list */}
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-auto border border-edge p-2" style={{ background: "var(--color-void)" }}>
            {nlGenResult ? (
              <>
                <span className="label mb-1" style={{ color: "var(--color-go)" }}>
                  CREATED FILES ({nlGenResult.created?.length || 0})
                </span>
                {nlGenResult.created?.map((item, idx) => (
                  <div key={idx} className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                    <span className="pip pip--go" />
                    <span className="flex-1 truncate" style={{ color: "var(--color-phosphor)" }}>
                      {item.name}
                    </span>
                    {item.link ? (
                      <a
                        href={item.link}
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: "var(--color-signal)" }}
                      >
                        open ลิ้งค์
                      </a>
                    ) : null}
                  </div>
                ))}
                {nlGenResult.skipped && nlGenResult.skipped.length > 0 && (
                  <div className="mt-2 flex flex-col gap-1">
                    <span className="label" style={{ color: "var(--color-hazard)" }}>
                      SKIPPED FILES ({nlGenResult.skipped.length})
                    </span>
                    {nlGenResult.skipped.map((item, idx) => (
                      <div key={idx} className="mono flex items-center gap-2 py-0.5 text-xs">
                        <span className="pip pip--hazard" />
                        <span style={{ color: "var(--color-muted)" }}>{item.name}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : nlGenPreview ? (
              <>
                <span className="label mb-1" style={{ color: "var(--color-signal)" }}>
                  PLAN TO CREATE ({nlGenPreview.to_create?.length || 0})
                </span>
                {nlGenPreview.to_create?.map((item, idx) => (
                  <div key={idx} className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                    <span className="pip pip--signal" />
                    <span className="flex-1 truncate" style={{ color: "var(--color-phosphor-dim)" }}>
                      {item.name}
                    </span>
                  </div>
                ))}
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center">
                <span className="label">— Select year & month, then click PREVIEW —</span>
              </div>
            )}
          </div>
          </>
          )}
        </div>
      )}

      {tab === "radio" && (
        <div className="hud hud--bracket reveal reveal-1 flex min-h-0 flex-1 flex-col gap-3 p-3">
          <span className="label text-xs">RADIO ▸ NEWS FILL</span>
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {/* Step 0 & 1 Controls */}
            <div className="flex flex-wrap items-center gap-3 border-b border-edge pb-2">
              {/* Category select */}
              <label className="flex items-center gap-1.5 mono text-xs">
                <span className="label">Category</span>
                <select
                  className="mono label"
                  style={{
                    background: "var(--color-panel-2)",
                    color: "var(--color-phosphor)",
                    border: "1px solid var(--color-edge)",
                    padding: "4px 6px",
                    fontSize: "11px",
                  }}
                  value={newsCategory}
                  onChange={(e) => {
                    setNewsCategory(e.target.value as "global" | "business");
                    setSelectedArticles([]);
                  }}
                >
                  <option value="global">GLOBAL</option>
                  <option value="business">BUSINESS</option>
                </select>
              </label>

              {/* SCOUT & CONVERT buttons */}
              <div className="flex items-center gap-2 ml-auto">
                <button
                  className="btn btn--compact"
                  onClick={() => void handleCopyAntigravityPrompt(true)}
                  title={`Copy an Antigravity prompt that OVER-scouts (${cheapCounts.N}+${REGULAR_LANE_BUFFER}) + pre-rewrites, so you curate here and APPLY places your picks free → swap to IDE`}
                >
                  {ideCopiedAt ? `Copied ${ideCopiedAt}` : "📋 IDE SCOUT"}
                </button>
                <button
                  className="btn btn--compact"
                  onClick={() => void handleNewsScout()}
                  disabled={newsScouting}
                  title="Type /radio-news-scout command into terminal pane"
                >
                  {newsScouting ? "SCOUTING…" : "SCOUT"}
                </button>
                {selectedArticles.length > 0 ? (
                  <button
                    className="btn btn--compact btn--signal"
                    onClick={() => void handleConvertSelected()}
                    disabled={convertingSel || newsApplying}
                    title="4-pass rewrite → humanize → figure-verify → explicit title/body for ticked pieces (cached per URL)"
                  >
                    {convertingSel
                      ? `CONVERTING (${convertJob?.done ?? 0}/${convertJob?.total ?? orderedSelected.length})…`
                      : unconverted.length === 0
                      ? `✓ ${orderedSelected.length} READY — REFRESH PREVIEW`
                      : `CONVERT ${orderedSelected.length} SELECTED (${unconverted.length} new)`}
                  </button>
                ) : (
                  <button
                    className="btn btn--compact btn--signal"
                    onClick={() => void handleNewsConvert()}
                    disabled={newsReportLoading}
                    title="Load the scout handoff report (tick articles below, then click again to convert them)"
                  >
                    {newsReportLoading ? "LOADING…" : "CONVERT"}
                  </button>
                )}
              </div>

              {/* Folder browser: RT 2026 ▸ month ▸ day */}
              <div className="flex w-full flex-col gap-1">
                {/* Breadcrumb trail */}
                <div className="flex flex-wrap items-center gap-1 mono text-xs">
                  <span className="label">Target Doc</span>
                  {browseStack.map((crumb, idx) => (
                    <span key={crumb.id} className="flex items-center gap-1">
                      {idx > 0 && <span style={{ color: "var(--color-muted)" }}>▸</span>}
                      <button
                        className="mono"
                        onClick={() => jumpToCrumb(idx)}
                        disabled={idx === browseStack.length - 1}
                        style={{
                          background: "none",
                          border: "none",
                          padding: 0,
                          cursor: idx === browseStack.length - 1 ? "default" : "pointer",
                          color:
                            idx === browseStack.length - 1
                              ? "var(--color-phosphor)"
                              : "var(--color-signal)",
                        }}
                        title={idx === browseStack.length - 1 ? "" : `Back to ${crumb.name}`}
                      >
                        {crumb.name}
                      </button>
                    </span>
                  ))}
                  <button
                    className="btn btn--compact ml-auto"
                    onClick={() => void loadBrowse(browseStack[browseStack.length - 1].id)}
                    disabled={browseLoading}
                    title="Reload this folder"
                  >
                    {browseLoading ? "…" : "⟳"}
                  </button>
                </div>

                {/* Folder + doc list for the current level */}
                <div
                  className="flex flex-col overflow-auto border border-edge"
                  style={{ maxHeight: 150, background: "var(--color-void)" }}
                >
                  {browseLoading ? (
                    <span className="label mono text-xs p-2">— loading —</span>
                  ) : browseFolders.length === 0 && browseDocs.length === 0 ? (
                    <span className="label mono text-xs p-2">— empty folder —</span>
                  ) : (
                    <>
                      {browseFolders.map((f) => (
                        <button
                          key={f.id}
                          className="mono text-xs flex items-center gap-1.5 px-2 py-1 text-left"
                          onClick={() => enterFolder(f)}
                          style={{
                            background: "none",
                            border: "none",
                            borderBottom: "1px solid var(--color-edge-soft)",
                            color: "var(--color-phosphor-dim)",
                            cursor: "pointer",
                          }}
                        >
                          <span>📁</span>
                          <span className="flex-1 truncate">{f.name}</span>
                          <span style={{ color: "var(--color-muted)" }}>▸</span>
                        </button>
                      ))}
                      {browseDocs.map((doc) => {
                        const active = selectedDoc?.id === doc.id;
                        return (
                          <button
                            key={doc.id}
                            className="mono text-xs flex items-center gap-1.5 px-2 py-1 text-left"
                            onClick={() => {
                              setSelectedDoc(doc);
                              setSelectedArticles([]);
                              setSelectionSeq({});
                              seqRef.current = 1;
                              setPlacement(null);
                              setNewsApplyResult(null);
                            }}
                            style={{
                              background: active ? "var(--color-panel-2)" : "none",
                              border: "none",
                              borderBottom: "1px solid var(--color-edge-soft)",
                              color: active ? "var(--color-go)" : "var(--color-phosphor)",
                              cursor: "pointer",
                            }}
                          >
                            <span>{active ? "✓" : "📄"}</span>
                            <span className="flex-1 truncate">{doc.name}</span>
                            <span className="label" style={{ fontSize: "10px", color: "var(--color-muted)" }}>
                              {doc.kind?.toUpperCase()}
                            </span>
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>

                {/* Current selection echo */}
                <span className="mono text-xs" style={{ color: "var(--color-muted)" }}>
                  {selectedDoc
                    ? `Selected: ${selectedDoc.name} [${selectedDoc.kind?.toUpperCase()}]`
                    : "— pick a script doc —"}
                </span>
              </div>

              {/* Cheap lane — exact-count scout → one-click autopilot (no ticking, max token save) */}
              <div
                className="flex w-full flex-col gap-1.5 border border-edge px-2 py-1.5"
                style={{ background: "var(--color-void)" }}
              >
                <div className="flex items-center gap-2">
                  <span className="label" style={{ color: "var(--color-hazard)" }}>
                    CHEAP LANE
                  </span>
                  <span className="mono text-xs" style={{ color: "var(--color-muted)" }}>
                    no review · max token save
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 mono text-xs">
                  <button
                    className="btn btn--compact"
                    onClick={() => void handleCheapScout()}
                    disabled={!selectedDoc || newsCheapScouting}
                    title={
                      selectedDoc
                        ? `Inject scout for exactly ${cheapCounts.N} results (${cheapCounts.M} SEA)`
                        : "Pick a script doc first"
                    }
                  >
                    {newsCheapScouting ? "SCOUTING…" : "CHEAP SCOUT"}
                  </button>
                  <span style={{ color: "var(--color-muted)" }}>
                    {selectedDoc
                      ? `gather exactly ${cheapCounts.N} · ${cheapCounts.M} SEA`
                      : "pick a doc"}
                  </span>
                  <span style={{ color: "var(--color-muted)" }}>→</span>
                  <button
                    className="btn btn--compact btn--signal"
                    onClick={() => void handleAutopilot()}
                    disabled={!selectedDoc || newsAutopiloting}
                    title={
                      selectedDoc
                        ? "Convert + place + fill deterministically, no ticking"
                        : "Pick a script doc first"
                    }
                  >
                    {newsAutopiloting ? "AUTOPILOT…" : "AUTOPILOT"}
                  </button>
                  <span style={{ color: "var(--color-muted)" }}>convert + place + fill, no hands</span>
                </div>
                <div className="flex flex-wrap items-center gap-2 mono text-xs mt-2">
                  <button
                    className="btn btn--compact"
                    onClick={() => void handleCopyAntigravityPrompt(false)}
                    title="Copy the paste-ready Antigravity prompt (category + kind + exact counts) → swap to IDE"
                  >
                    📋 COPY ANTIGRAVITY PROMPT
                  </button>
                  <span style={{ color: "var(--color-muted)" }}>
                    {newsCategory} · {selectedDoc?.kind ?? "weekday"} · {cheapCounts.N}/{cheapCounts.M} SEA → IDE
                  </span>
                  <button
                    className="btn btn--compact"
                    onClick={() => void handleCopyRadioFallbackPrompt()}
                    title="Copy a self-contained fallback prompt for ANY IDE (Antigravity, Claude Code, Codex, Cursor) to convert failed/ticked pieces with zero z.ai or hub LLM calls"
                  >
                    {copiedRadioFallback ? "COPIED ✓" : "📋 IDE FALLBACK"}
                  </button>
                  <span
                    className="mono text-xs ml-auto"
                    style={{ color: "var(--color-muted)" }}
                    title="RADIO runs on the single agy model (app/platform/agy.py AGY_MODEL). Silent z.ai fallback is off — use IDE FALLBACK if it is unavailable."
                  >
                    DEFAULT: {radioModel?.model ?? "?"} · {radioModel?.zai_fallback ? "Z.AI FALLBACK ON" : "NO Z.AI"}
                  </span>
                </div>
              </div>
            </div>

            {/* Status Header — Step 1 (CONVERT SELECTED) → Step 2 (CONFIRM & APPLY) */}
            <div className="flex flex-wrap items-center justify-between px-2 py-1.5 text-xs mono border border-edge gap-2" style={{ background: "var(--color-void)" }}>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-1.5">
                  <span className="label" style={{ color: "var(--color-signal)" }}>HARD PICKS:</span>
                  <span style={{ color: selectedArticles.length === targetHardCount ? "var(--color-go)" : "var(--color-hazard)" }}>
                    {selectedArticles.length} / {targetHardCount} selected
                  </span>
                </div>
                {orderedSelected.length > 0 && (
                  <span className="label" style={{ color: unconverted.length === 0 ? "var(--color-go)" : "var(--color-muted)" }}>
                    · {orderedSelected.length - unconverted.length}/{orderedSelected.length} converted
                  </span>
                )}
              </div>
              <div className="ml-auto flex items-center gap-2">
                {newsFormatResult && (
                  <span
                    className="mono text-xs"
                    style={{ color: "var(--color-go)" }}
                    title={
                      newsFormatResult.names_skipped
                        ? "gateway down — dates underlined, names skipped"
                        : "publication polish applied"
                    }
                  >
                    ✓ {newsFormatResult.bolded.length} bold · {newsFormatResult.underlined.length} underline
                    {newsFormatResult.names_skipped ? " (names skipped)" : ""}
                  </span>
                )}
                <button
                  className="btn btn--compact"
                  onClick={() => void handleFormat()}
                  disabled={!selectedDoc || newsFormatting}
                  title={
                    selectedDoc
                      ? "Bold people names + underline dates on this doc (idempotent)"
                      : "Pick a script doc first"
                  }
                >
                  {newsFormatting ? "FORMATTING…" : "FORMAT"}
                </button>
                <button
                  className="btn btn--compact"
                  onClick={() => void handleConvertSelected()}
                  disabled={!orderedSelected.length || convertingSel || newsApplying}
                  title="Optional pre-pass: convert + cache ticked pieces before Apply so you can review headlines & flags"
                >
                  {convertingSel
                    ? `CONVERTING (${convertJob?.done ?? 0}/${convertJob?.total ?? orderedSelected.length})…`
                    : unconverted.length === 0 && orderedSelected.length > 0
                    ? "✓ CONVERTED — REFRESH PREVIEW"
                    : `CONVERT SELECTED (${unconverted.length} new)`}
                </button>
                <button
                  className="btn btn--compact btn--signal"
                  onClick={() => void handleNewsApply()}
                  disabled={!isConfirmEnabled}
                  title={
                    !selectedDoc
                      ? "Pick a script doc first"
                      : selectedArticles.length !== targetHardCount
                      ? `Pick ${targetHardCount} articles first`
                      : "Stream per-piece: cache-or-convert → verbatim explicit-slot write → FORMAT"
                  }
                >
                  {newsApplying ? "APPLYING…" : "CONFIRM & APPLY TO DOC"}
                </button>
              </div>
            </div>

            {/* Placement Preview Table — exact tab·slot plan Apply will execute */}
            {placement && orderedSelected.length > 0 && (
              <div className="flex flex-col gap-1 border border-edge p-2 mono text-xs" style={{ background: "var(--color-void)" }}>
                <div className="flex items-center justify-between">
                  <span className="label" style={{ color: "var(--color-signal)" }}>
                    PLACEMENT PREVIEW — {placement.slots_empty} EMPTY / {placement.slots_total} TOTAL SLOTS ({placement.slots_filled} already filled)
                  </span>
                  <button className="btn btn--compact" onClick={() => void refreshPlacement()} style={{ fontSize: "10px", padding: "1px 6px" }}>
                    ↻ Refresh
                  </button>
                </div>
                {placement.plan.map((row) => (
                  <div key={row.index} className="flex items-center gap-2 border-b border-edge-soft py-0.5">
                    <span className="label" style={{ minWidth: 28, color: "var(--color-muted)" }}>
                      [#{row.index + 1}]
                    </span>
                    <span
                      className="label"
                      style={{
                        minWidth: 78,
                        color: row.action === "write" ? "var(--color-go)" : "var(--color-hazard)",
                      }}
                    >
                      {row.action === "write" ? `→ ${row.tab}·${row.slot}` : row.action.toUpperCase()}
                    </span>
                    {Boolean(row.title_problems?.length) && (
                      <span
                        className="label"
                        style={{ color: "var(--color-hazard)", fontSize: "10px" }}
                        title={row.title_problems?.join(", ")}
                      >
                        ⚠ TITLE
                      </span>
                    )}
                    {row.verify_block && (
                      <span
                        className="label"
                        style={{ color: "var(--color-hazard)", fontSize: "10px" }}
                        title="Figure mismatch flagged — [VERIFY] banner prepended in body"
                      >
                        ⚠ VERIFY
                      </span>
                    )}
                    <span className="flex-1 truncate" style={{ color: "var(--color-phosphor)" }}>
                      {row.title || "(unconverted)"}
                    </span>
                    {row.words > 0 && (
                      <span className="label" style={{ color: "var(--color-muted)", fontSize: "10px" }}>
                        {row.words}w
                      </span>
                    )}
                    {row.reason && (
                      <span style={{ color: "var(--color-hazard)", fontSize: "10px" }}>{row.reason}</span>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* News Fill Content Area (Checklist & Results) */}
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto border border-edge p-2" style={{ background: "var(--color-void)" }}>
              {((convertJob?.failed ?? 0) > 0 || (radioLoop?.failed ?? 0) > 0) && (
                <div className="flex items-center gap-2 py-0.5">
                  <span className="mono text-xs" style={{ color: "var(--color-hazard)" }}>
                    Default model failed (z.ai fallback off) — finish the failed piece(s) in any IDE:
                  </span>
                  <button className="btn btn--compact" onClick={() => void handleCopyRadioFallbackPrompt()}>
                    {copiedRadioFallback ? "COPIED ✓" : "📋 COPY IDE FALLBACK PROMPT"}
                  </button>
                </div>
              )}
              {radioLoop && (
                <div className="flex flex-col gap-1.5 border border-edge p-2 mono text-xs" style={{ background: "var(--color-panel-2)" }}>
                  <div className="flex items-center justify-between">
                    <span className="label" style={{ color: radioLoop.status === "done" ? "var(--color-go)" : "var(--color-signal)" }}>
                      {radioLoop.status === "done"
                        ? `✓ STREAMING FILL COMPLETE — ${radioLoop.done ?? 0}/${radioLoop.total ?? 0} written${radioLoop.skipped ? ` · ${radioLoop.skipped} already in doc` : ""}${radioLoop.failed ? ` · ${radioLoop.failed} failed` : ""} (${radioLoop.elapsed_s ?? 0}s)`
                        : `⟳ STREAMING FILL — ${radioLoop.done ?? 0}/${radioLoop.total ?? 0} written (${radioLoop.elapsed_s ?? 0}s)`}
                    </span>
                    {radioLoop.status === "done" && (
                      <button
                        className="btn btn--compact"
                        onClick={() => setRadioLoop(null)}
                        style={{ fontSize: "10px", padding: "1px 6px" }}
                      >
                        Dismiss
                      </button>
                    )}
                  </div>
                  {radioLoop.doc_check && (
                    <div
                      className="flex items-center gap-2 px-1.5 py-1 border border-edge"
                      style={{
                        color:
                          radioLoop.doc_check.empty.length === 0 ? "var(--color-go)" : "var(--color-hazard)",
                      }}
                    >
                      <span className="label">
                        DOC VERIFIED: {radioLoop.doc_check.filled}/{radioLoop.doc_check.total} slots filled
                        {radioLoop.doc_check.empty.length > 0
                          ? ` — empty: ${radioLoop.doc_check.empty.join(", ")}`
                          : " — all slots populated"}
                      </span>
                    </div>
                  )}
                  {radioLoop.pieces.map((p) => (
                    <div key={p.index} className="flex items-center gap-2 border-b border-edge-soft py-0.5">
                      <span
                        className={`pip ${
                          p.state === "done"
                            ? "pip--go"
                            : p.state === "failed" || p.state === "failsafe" || p.state === "skipped"
                            ? "pip--hazard"
                            : "pip--signal"
                        }`}
                      />
                      <span className="label" style={{ minWidth: 74, color: "var(--color-signal)" }}>
                        {p.slot
                          ? `[${p.slot.tab} ${p.slot.slot}]`
                          : p.state === "skipped"
                          ? "SKIPPED"
                          : p.state.toUpperCase()}
                      </span>
                      {p.state === "failsafe" && (
                        <span
                          className="label"
                          style={{ color: "var(--color-hazard)", fontSize: "10px" }}
                          title="Convert timed out/failed — [CONVERT FAILED] placeholder written to slot; re-run Apply to replace"
                        >
                          ⚠ FAILSAFE IN DOC
                        </span>
                      )}
                      {p.region === "SEA" && (
                        <span className="label" style={{ fontSize: "9px", color: "var(--color-hazard)" }}>
                          SEA
                        </span>
                      )}
                      <span className="flex-1 truncate" style={{ color: "var(--color-phosphor)" }}>
                        {p.title}
                      </span>
                      {Boolean(p.verify?.figures && p.verify.figures.ok === false) && (
                        <span className="label" style={{ color: "var(--color-hazard)", fontSize: "10px" }}>
                          ⚠ figures ({p.verify?.figures?.mismatches?.length ?? 0})
                        </span>
                      )}
                      {Boolean(p.verify?.freshness_hits?.length) && (
                        <span className="label" style={{ color: "var(--color-hazard)", fontSize: "10px" }}>
                          ⚠ rule14
                        </span>
                      )}
                      {p.words ? (
                        <span className="label" style={{ color: "var(--color-muted)", fontSize: "10px" }}>
                          {p.words}w
                        </span>
                      ) : null}
                      {p.error && (
                        <span style={{ color: "var(--color-hazard)", fontSize: "10px" }}>{p.error}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {newsApplyResult ? (
                <div className="flex flex-col gap-2">
                  <span className="label" style={{ color: "var(--color-go)" }}>
                    ✓ {newsApplyResult.auto ? "AUTOPILOT FILLED" : "APPLIED TO DOC"} —{" "}
                    {newsApplyResult.written.length} SLOTS WRITTEN
                    {typeof newsApplyResult.picked === "number"
                      ? ` (${newsApplyResult.picked} picked)`
                      : ""}
                  </span>
                  <div className="flex flex-col gap-1">
                    {newsApplyResult.written.map((w, idx) => (
                      <div key={idx} className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                        <span className="pip pip--go" />
                        <span className="label" style={{ color: "var(--color-signal)" }}>
                          [{w.tab} SLOT {w.slot}]
                        </span>
                        {w.region === "SEA" && (
                          <span
                            className="label"
                            style={{ fontSize: "9px", color: "var(--color-hazard)" }}
                            title="Southeast-Asia lead piece"
                          >
                            SEA
                          </span>
                        )}
                        <span className="flex-1 truncate" style={{ color: "var(--color-phosphor)" }}>
                          {w.title}
                        </span>
                      </div>
                    ))}
                  </div>
                  {newsApplyResult.skipped.length > 0 && (
                    <div className="mt-2 flex flex-col gap-1">
                      <span className="label" style={{ color: "var(--color-hazard)" }}>
                        SKIPPED SLOTS ({newsApplyResult.skipped.length})
                      </span>
                      {newsApplyResult.skipped.map((s, idx) => (
                        <div key={idx} className="mono flex items-center gap-2 py-0.5 text-xs">
                          <span className="pip pip--hazard" />
                          <span className="label" style={{ color: "var(--color-muted)" }}>
                            [{s.tab} SLOT {s.slot}]
                          </span>
                          <span style={{ color: "var(--color-muted)" }}>{s.reason}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : newsReport ? (
                <div className="flex flex-col gap-3">
                  {/* Hard News Checklist */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <span className="label" style={{ color: "var(--color-signal)" }}>
                        SCOUTED ARTICLES ({newsReport.results?.length || 0}) — PICK {targetHardCount}
                      </span>
                      {selectedArticles.length > 0 && (
                        <button
                          className="btn btn--compact"
                          onClick={() => {
                            setSelectedArticles([]);
                            setSelectionSeq({});
                            seqRef.current = 1;
                            setPlacement(null);
                          }}
                          style={{ fontSize: "10px", padding: "1px 6px" }}
                        >
                          Clear Picks
                        </button>
                      )}
                    </div>
                    <div className="flex flex-col gap-1">
                      {newsReport.results?.map((article) => {
                        const orderIndex = orderedSelected.findIndex((a) => a.url === article.url);
                        const isSelected = orderIndex >= 0;
                        const conv = convertedMap[article.url];
                        return (
                          <div
                            key={article.url}
                            onClick={() => toggleArticleSelect(article)}
                            className="mono flex cursor-pointer items-start gap-2 border border-edge px-2 py-1.5 transition-colors"
                            style={{
                              background: isSelected
                                ? "color-mix(in srgb, var(--color-signal) 12%, var(--color-panel-2))"
                                : "var(--color-panel-2)",
                              borderColor: isSelected ? "var(--color-signal)" : "var(--color-edge)",
                            }}
                          >
                            <span
                              className="label mt-0.5"
                              style={{
                                color: isSelected ? "var(--color-signal)" : "var(--color-muted)",
                                minWidth: 28,
                              }}
                            >
                              {isSelected ? `[#${orderIndex + 1}]` : "[  ]"}
                            </span>
                            <div className="flex flex-1 flex-col gap-0.5 min-w-0">
                              <div className="flex items-center justify-between gap-2">
                                <span
                                  className="font-semibold text-xs truncate flex items-center gap-1.5"
                                  style={{
                                    color: isSelected ? "var(--color-phosphor)" : "var(--color-phosphor-dim)",
                                  }}
                                >
                                  {(article.region || "").toUpperCase() === "SEA" && (
                                    <span className="label" style={{ fontSize: "9px", color: "var(--color-hazard)" }} title="Southeast-Asia lead piece">
                                      SEA
                                    </span>
                                  )}
                                  {conv && (
                                    <span className="label" style={{ fontSize: "9px", color: "var(--color-go)" }} title="Converted & cached — ready for Apply">
                                      ✓ CONVERTED
                                    </span>
                                  )}
                                  {Boolean(conv?.title_problems?.length) && (
                                    <span
                                      className="label"
                                      style={{ fontSize: "9px", color: "var(--color-hazard)" }}
                                      title={`Title lint: ${conv?.title_problems?.join(", ")}`}
                                    >
                                      ⚠ TITLE
                                    </span>
                                  )}
                                  {conv?.verify_block && (
                                    <span
                                      className="label"
                                      style={{ fontSize: "9px", color: "var(--color-hazard)" }}
                                      title="Figure mismatch flagged — [VERIFY] banner prepended in body"
                                    >
                                      ⚠ VERIFY
                                    </span>
                                  )}
                                  {!conv && article.rewritten && (
                                    <span className="label" style={{ fontSize: "9px", color: "var(--color-go)" }} title="Pre-rewritten by Antigravity — APPLY places it free (no local rewrite)">
                                      ✎READY
                                    </span>
                                  )}
                                  <span className="truncate">{conv?.title || article.title}</span>
                                </span>
                                <span className="label text-xs shrink-0" style={{ color: "var(--color-muted)", fontSize: "10px" }}>
                                  {article.source} · {conv?.words ?? article.words}w · {article.date}
                                </span>
                              </div>
                              {(conv?.body || article.content) && (
                                <span className="text-xs truncate" style={{ color: "var(--color-muted)", fontSize: "11px" }}>
                                  {(conv?.body || article.content || "").slice(0, 140)}…
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-2">
                  <span className="label">— Click SCOUT to run terminal scout or CONVERT to load report —</span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === "reports" && (
        <div className="hud hud--bracket reveal reveal-1 flex min-h-0 flex-1 flex-col gap-3 p-3">
          {/* Sub-tabs header */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-edge pb-2">
            <div className="flex items-center gap-2">
              <span className="label" style={{ color: "var(--color-signal)" }}>NEWSLINE REPORTS:</span>
              <div className="flex items-center gap-1">
                <button
                  className={`btn btn--compact ${reportSubTab === "rundown" ? "btn--signal" : ""}`}
                  onClick={() => setReportSubTab("rundown")}
                >
                  ① NL RUNDOWN
                </button>
                <button
                  className={`btn btn--compact ${reportSubTab === "monthly" ? "btn--signal" : ""}`}
                  onClick={() => setReportSubTab("monthly")}
                >
                  ② MONTHLY REPORT
                </button>
                <button
                  className={`btn btn--compact ${reportSubTab === "docgen" ? "btn--signal" : ""}`}
                  onClick={() => setReportSubTab("docgen")}
                >
                  ③ NL DOC GENERATOR
                </button>
                <button
                  className={`btn btn--compact ${reportSubTab === "recording" ? "btn--signal" : ""}`}
                  onClick={() => setReportSubTab("recording")}
                >
                  ④ RECORDING DOCS
                </button>
              </div>
            </div>
          </div>

          {/* Sub-tab ①: NEWSLINE RUNDOWN */}
          {reportSubTab === "rundown" && (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              {/* Mode Toggle */}
              <div className="flex items-center gap-2 border-b border-edge-soft pb-2">
                <span className="label text-xs" style={{ color: "var(--color-muted)" }}>MODE:</span>
                <button
                  type="button"
                  className={`btn btn--compact ${rundownMode === "single" ? "btn--signal" : ""}`}
                  onClick={() => setRundownMode("single")}
                >
                  📄 Single Day Fill
                </button>
                <button
                  type="button"
                  className={`btn btn--compact ${rundownMode === "month" ? "btn--signal" : ""}`}
                  onClick={() => setRundownMode("month")}
                >
                  📅 Fill Whole Month (Bulk)
                </button>
              </div>

              {/* Mode A: Single Day Fill */}
              {rundownMode === "single" && (
                <>
                  {/* Form controls */}
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex flex-1 min-w-[280px] items-center gap-1.5 mono text-xs">
                      <span className="label shrink-0">Daily Doc</span>
                      <input
                        type="text"
                        className="input mono px-2 py-1 text-xs flex-1"
                        placeholder="Daily Doc ID or Google Doc URL (e.g. NL & NWB 050826)"
                        value={dailyDocId}
                        onChange={(e) => {
                          setDailyDocId(e.target.value);
                          setNlRundownPreview(null);
                          setNlRundownResult(null);
                        }}
                      />
                    </label>

                    {recentDailyDocs.length > 0 && (
                      <select
                        className="input mono px-2 py-1 text-xs"
                        style={{ maxWidth: 220 }}
                        value=""
                        onChange={(e) => {
                          if (e.target.value) {
                            setDailyDocId(e.target.value);
                            setNlRundownPreview(null);
                            setNlRundownResult(null);
                          }
                        }}
                      >
                        <option value="">— Pick Recent Daily Doc —</option>
                        {recentDailyDocs.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    )}

                    <button
                      className="btn btn--compact"
                      onClick={() => void fetchRecentDailyDocs()}
                      disabled={loadingDailyDocs}
                      title="Refresh recent daily docs from Drive"
                    >
                      {loadingDailyDocs ? "LOADING…" : "↻ REFRESH"}
                    </button>

                    <label className="flex flex-1 min-w-[280px] items-center gap-1.5 mono text-xs">
                      <span className="label shrink-0">Monthly Target (Optional)</span>
                      <input
                        type="text"
                        className="input mono px-2 py-1 text-xs flex-1"
                        placeholder="Default: Current month รันดาวน์ in FY folder"
                        value={monthlyDocId}
                        onChange={(e) => {
                          setMonthlyDocId(e.target.value);
                          setNlRundownPreview(null);
                          setNlRundownResult(null);
                        }}
                      />
                    </label>

                    <div className="ml-auto flex gap-2">
                      <button
                        className="btn btn--compact"
                        onClick={() => void handleRundownPreview()}
                        disabled={nlRundownLoading || nlRundownFilling || !dailyDocId.trim()}
                      >
                        {nlRundownLoading ? "PREVIEWING…" : "PREVIEW"}
                      </button>
                      <button
                        className="btn btn--compact btn--signal"
                        onClick={() => void handleRundownFill()}
                        disabled={!nlRundownPreview || nlRundownLoading || nlRundownFilling}
                        title={!nlRundownPreview ? "Run PREVIEW first" : "Write/replace day's block into monthly doc"}
                      >
                        {nlRundownFilling ? "FILLING…" : "FILL (WRITE)"}
                      </button>
                    </div>
                  </div>

                  {/* Rundown banners */}
                  {(nlRundownPreview || nlRundownResult) && (() => {
                    const data = nlRundownResult || nlRundownPreview!;
                    const isResult = Boolean(nlRundownResult);
                    return (
                      <div className="flex flex-col gap-1.5 border border-edge px-3 py-2 text-xs mono" style={{ background: "var(--color-void)" }}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="label" style={{ color: "var(--color-signal)" }}>DAILY SOURCE:</span>
                            <span style={{ color: "var(--color-phosphor)" }}>{data.daily_doc?.title}</span>
                            {data.daily_doc?.date_display && (
                              <span style={{ color: "var(--color-phosphor-dim)" }}>({data.daily_doc.date_display})</span>
                            )}
                            <span className="label" style={{ color: "var(--color-go)" }}>
                              {data.headline_count} HEADLINES
                            </span>
                          </div>
                          {data.daily_doc?.header && (
                            <span className="label" style={{ color: "var(--color-muted)" }}>
                              {data.daily_doc.header.trim()}
                            </span>
                          )}
                        </div>

                        {data.target_monthly_doc && (
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-edge-soft pt-1.5">
                            <div className="flex items-center gap-2">
                              <span className="label" style={{ color: "var(--color-signal)" }}>TARGET MONTHLY DOC:</span>
                              <span style={{ color: "var(--color-phosphor)" }}>{data.target_monthly_doc.name}</span>
                              {data.target_monthly_doc.url && (
                                <a
                                  href={data.target_monthly_doc.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{ color: "var(--color-signal)" }}
                                >
                                  open ลิ้งค์
                                </a>
                              )}
                              <span
                                className="label"
                                style={{
                                  color:
                                    data.target_monthly_doc.action === "replace" || data.target_monthly_doc.action === "replaced"
                                      ? "var(--color-hazard)"
                                      : "var(--color-go)",
                                }}
                              >
                                {isResult
                                  ? data.target_monthly_doc.action === "replaced"
                                    ? "✓ REPLACED EXISTING DAY"
                                    : "✓ INSERTED NEW DAY"
                                  : data.target_monthly_doc.action === "replace"
                                  ? "REPLACE (Day exists in doc)"
                                  : "INSERT (New day in doc)"}
                              </span>
                            </div>
                            {data.target_monthly_doc.total_days !== undefined && (
                              <span className="label" style={{ color: "var(--color-muted)" }}>
                                TOTAL DAYS IN DOC: {data.target_monthly_doc.total_days}
                              </span>
                            )}
                            {data.target_monthly_doc.existing_dates && (
                              <span className="label" style={{ color: "var(--color-muted)" }}>
                                EXISTING DAYS: {data.target_monthly_doc.existing_dates.join(", ")}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Rundown content list */}
                  <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto border border-edge p-2" style={{ background: "var(--color-void)" }}>
                    {nlRundownResult ? (
                      <div className="flex flex-col gap-2">
                        <span className="label mb-1 block" style={{ color: "var(--color-go)" }}>
                          ✓ RUNDOWN WRITTEN TO MONTHLY COMPILATION DOC ({nlRundownResult.headline_count} HEADLINES)
                        </span>
                        <div className="flex flex-col gap-1">
                          {nlRundownResult.headlines?.map((h, idx) => (
                            <div key={idx} className="mono flex items-start gap-2 border-b border-edge-soft py-1 text-xs" style={{ color: "var(--color-phosphor)" }}>
                              <span className="pip pip--go mt-1" />
                              <span className="flex-1">{h}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : nlRundownPreview ? (
                      <div className="flex flex-col gap-2">
                        <span className="label mb-1 block" style={{ color: "var(--color-signal)" }}>
                          EXTRACTED NL HEADLINES ({nlRundownPreview.headline_count} HEADLINES)
                        </span>
                        <div className="flex flex-col gap-1">
                          {nlRundownPreview.headlines?.map((h, idx) => (
                            <div key={idx} className="mono flex items-start gap-2 border-b border-edge-soft py-1 text-xs" style={{ color: "var(--color-phosphor-dim)" }}>
                              <span className="pip pip--signal mt-1" />
                              <span className="flex-1">{h}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-1 flex-col items-center justify-center gap-2">
                        <span className="label">— Select or paste daily doc ID, then click PREVIEW —</span>
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* Mode B: Fill Whole Month (Bulk) */}
              {rundownMode === "month" && (
                <>
                  {/* Form controls */}
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex items-center gap-1.5 mono text-xs">
                      <span className="label shrink-0">Target Month</span>
                      <input
                        type="month"
                        className="input mono px-2 py-1 text-xs"
                        value={bulkMonth}
                        onChange={(e) => {
                          setBulkMonth(e.target.value);
                          setMonthPreview(null);
                          setMonthResult(null);
                        }}
                      />
                    </label>

                    <label className="flex flex-1 min-w-[280px] items-center gap-1.5 mono text-xs">
                      <span className="label shrink-0">Monthly Target (Optional)</span>
                      <input
                        type="text"
                        className="input mono px-2 py-1 text-xs flex-1"
                        placeholder="Default: Current month รันดาวน์ in FY folder"
                        value={bulkMonthDocId}
                        onChange={(e) => {
                          setBulkMonthDocId(e.target.value);
                          setMonthPreview(null);
                          setMonthResult(null);
                        }}
                      />
                    </label>

                    <div className="ml-auto flex gap-2">
                      <button
                        className="btn btn--compact"
                        onClick={() => void handleMonthRundownPreview()}
                        disabled={monthLoading || monthFilling || !bulkMonth.trim()}
                      >
                        {monthLoading ? "PREVIEWING…" : "PREVIEW WHOLE MONTH"}
                      </button>
                      <button
                        className="btn btn--compact btn--signal"
                        onClick={() => void handleMonthRundownFill()}
                        disabled={!monthPreview || monthLoading || monthFilling}
                        title={!monthPreview ? "Run PREVIEW first" : "Write all matching daily docs into monthly doc"}
                      >
                        {monthFilling ? "FILLING MONTH…" : "FILL WHOLE MONTH (WRITE)"}
                      </button>
                    </div>
                  </div>

                  {/* Bulk Month banners */}
                  {(monthPreview || monthResult) && (() => {
                    const data = monthResult || monthPreview!;
                    const isResult = Boolean(monthResult);
                    return (
                      <div className="flex flex-col gap-1.5 border border-edge px-3 py-2 text-xs mono" style={{ background: "var(--color-void)" }}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="label" style={{ color: "var(--color-signal)" }}>TARGET MONTH:</span>
                            <span style={{ color: "var(--color-phosphor)" }}>
                              {data.month_display || data.month} ({data.month})
                            </span>
                            {data.fy_be && (
                              <span style={{ color: "var(--color-phosphor-dim)" }}>[FY {data.fy_be}]</span>
                            )}
                            <span className="label" style={{ color: isResult ? "var(--color-go)" : "var(--color-signal)" }}>
                              {isResult
                                ? `${data.counts?.filled ?? 0} DAYS FILLED`
                                : `${data.counts?.total_matched ?? 0} WEEKDAY DOCS FOUND`}
                            </span>
                            {!isResult && data.counts && (
                              <span className="label" style={{ color: "var(--color-muted)" }}>
                                ({data.counts.to_insert ?? 0} to insert, {data.counts.to_replace ?? 0} to replace)
                              </span>
                            )}
                          </div>
                        </div>

                        {data.target_monthly_doc && (
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-edge-soft pt-1.5">
                            <div className="flex items-center gap-2">
                              <span className="label" style={{ color: "var(--color-signal)" }}>TARGET MONTHLY DOC:</span>
                              <span style={{ color: "var(--color-phosphor)" }}>{data.target_monthly_doc.name}</span>
                              {data.target_monthly_doc.url && (
                                <a
                                  href={data.target_monthly_doc.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{ color: "var(--color-signal)" }}
                                >
                                  open ลิ้งค์
                                </a>
                              )}
                            </div>
                            {data.target_monthly_doc.total_existing_days !== undefined && (
                              <span className="label" style={{ color: "var(--color-muted)" }}>
                                CURRENT DAYS IN DOC: {data.target_monthly_doc.total_existing_days}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Bulk Month content list */}
                  <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto border border-edge p-2" style={{ background: "var(--color-void)" }}>
                    {monthResult ? (
                      <div className="flex flex-col gap-2">
                        <span className="label mb-1 block" style={{ color: "var(--color-go)" }}>
                          ✓ WHOLE MONTH FILLED ({monthResult.counts?.filled} DAYS WRITTEN)
                        </span>
                        <div className="flex flex-col gap-1">
                          {monthResult.days_filled?.map((d, idx) => (
                            <div key={idx} className="mono flex items-center justify-between gap-2 border-b border-edge-soft py-1 text-xs">
                              <div className="flex items-center gap-2">
                                <span className="pip pip--go" />
                                <span style={{ color: "var(--color-phosphor)" }}>{d.date}</span>
                                {d.date_display && (
                                  <span style={{ color: "var(--color-phosphor-dim)" }}>({d.date_display})</span>
                                )}
                                <span style={{ color: "var(--color-muted)" }}>{d.doc_name}</span>
                              </div>
                              <div className="flex items-center gap-2">
                                <span className="label" style={{ color: "var(--color-signal)" }}>
                                  {d.headlines} headlines
                                </span>
                                <span
                                  className="label"
                                  style={{
                                    color: d.action === "replaced" ? "var(--color-hazard)" : "var(--color-go)",
                                  }}
                                >
                                  {d.action.toUpperCase()}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>

                        {monthResult.days_skipped && monthResult.days_skipped.length > 0 && (
                          <div className="mt-3 flex flex-col gap-1 border-t border-edge-soft pt-2">
                            <span className="label block" style={{ color: "var(--color-hazard)" }}>
                              SKIPPED DAYS ({monthResult.days_skipped.length})
                            </span>
                            {monthResult.days_skipped.map((s, idx) => (
                              <div key={idx} className="mono flex items-center justify-between gap-2 text-xs" style={{ color: "var(--color-hazard)" }}>
                                <span>{s.date} ({s.doc_name})</span>
                                <span>{s.reason}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : monthPreview ? (
                      <div className="flex flex-col gap-2">
                        <span className="label mb-1 block" style={{ color: "var(--color-signal)" }}>
                          MATCHED WEEKDAY DOCS ({monthPreview.matching_docs?.length ?? 0} DAYS FOUND)
                        </span>
                        <div className="flex flex-col gap-1">
                          {monthPreview.matching_docs?.map((d, idx) => (
                            <div key={idx} className="mono flex items-center justify-between gap-2 border-b border-edge-soft py-1 text-xs">
                              <div className="flex items-center gap-2">
                                <span className={`pip ${d.action === "replace" ? "pip--hazard" : "pip--signal"}`} />
                                <span style={{ color: "var(--color-phosphor)" }}>{d.date_iso}</span>
                                {d.date_display && (
                                  <span style={{ color: "var(--color-phosphor-dim)" }}>({d.date_display})</span>
                                )}
                                <span style={{ color: "var(--color-muted)" }}>{d.name}</span>
                              </div>
                              <div className="flex items-center gap-2">
                                <span
                                  className="label"
                                  style={{
                                    color: d.action === "replace" ? "var(--color-hazard)" : "var(--color-go)",
                                  }}
                                >
                                  {d.action === "replace" ? "REPLACE" : "INSERT"}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-1 flex-col items-center justify-center gap-2">
                        <span className="label">— Select target month, then click PREVIEW WHOLE MONTH —</span>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Sub-tab ②: MONTHLY REPORT (Existing generator + Auto-fill show links) */}
          {reportSubTab === "monthly" && (
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-1">
              {/* Section 1: Period Cover & Log Generator */}
              <div className="flex flex-col gap-3 border border-edge p-3" style={{ background: "var(--color-void)" }}>
                <div className="flex items-center gap-2 border-b border-edge-soft pb-1">
                  <span className="label" style={{ color: "var(--color-signal)" }}>PERIOD REPORT DOCUMENTS</span>
                  <span className="text-[11px] mono" style={{ color: "var(--color-muted)" }}>Cover (QR) & Log doc generator per period</span>
                </div>

                {/* Form controls */}
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5 mono text-xs">
                    <span className="label">Period (งวดที่)</span>
                    <input
                      type="text"
                      className="input mono px-2 py-1 text-xs"
                      style={{ width: 80 }}
                      placeholder="e.g. 5"
                      value={repPeriod}
                      onChange={(e) => {
                        setRepPeriod(e.target.value);
                        setRepPreview(null);
                        setRepResult(null);
                      }}
                    />
                  </label>

                  <label className="flex items-center gap-1.5 mono text-xs">
                    <span className="label">Start</span>
                    <input
                      type="date"
                      className="input mono px-2 py-1 text-xs"
                      value={repStart}
                      onChange={(e) => {
                        setRepStart(e.target.value);
                        setRepPreview(null);
                        setRepResult(null);
                      }}
                    />
                  </label>

                  <label className="flex items-center gap-1.5 mono text-xs">
                    <span className="label">End</span>
                    <input
                      type="date"
                      className="input mono px-2 py-1 text-xs"
                      value={repEnd}
                      onChange={(e) => {
                        setRepEnd(e.target.value);
                        setRepPreview(null);
                        setRepResult(null);
                      }}
                    />
                  </label>

                  <div className="ml-auto flex gap-2">
                    <button
                      className="btn btn--compact"
                      onClick={() => void handleReportsPreview()}
                      disabled={repLoading || repGenerating || !repPeriod.trim() || !repStart || !repEnd}
                    >
                      {repLoading ? "PREVIEWING…" : "PREVIEW"}
                    </button>
                    <button
                      className="btn btn--compact btn--signal"
                      onClick={() => void handleReportsGenerate()}
                      disabled={!repPreview || repLoading || repGenerating}
                      title={!repPreview ? "Run PREVIEW first" : "Generate report docs in Google Drive"}
                    >
                      {repGenerating ? "GENERATING…" : "GENERATE"}
                    </button>
                  </div>
                </div>

                {/* Target Folder & Summary banner */}
                {(repPreview || repResult) && (
                  <div className="flex flex-col gap-1.5 border border-edge px-3 py-2 text-xs mono" style={{ background: "var(--color-void)" }}>
                    {(repResult?.folder || repPreview?.folder) && (() => {
                      const f = repResult?.folder || repPreview?.folder!;
                      return (
                        <div className="flex items-center gap-2">
                          <span className="label" style={{ color: "var(--color-signal)" }}>TARGET FOLDER:</span>
                          <span style={{ color: "var(--color-phosphor)" }}>{f.name}</span>
                          {f.id && <span style={{ color: "var(--color-muted)" }}>({f.id})</span>}
                          {f.created && <span className="label" style={{ color: "var(--color-go)" }}>NEW</span>}
                        </div>
                      );
                    })()}
                    {(() => {
                      const p = repResult || repPreview!;
                      return (
                        <div className="flex flex-wrap items-center gap-3 text-xs">
                          <span className="label">SUMMARY:</span>
                          <span style={{ color: "var(--color-phosphor-dim)" }}>
                            FY {p.fy_be} · งวดที่ {p.period} · {p.start_display} – {p.end_display} · {p.weekday_count} weekdays
                          </span>
                          {p.idempotent && (
                            <span className="label" style={{ color: "var(--color-hazard)" }}>
                              (EXISTING DOCS MATCHED)
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}

                {/* Output / Files & Weekday rows list */}
                {(repResult || repPreview) && (
                  <div className="flex flex-col gap-2 border border-edge p-2" style={{ background: "var(--color-void)", maxHeight: 220, overflowY: "auto" }}>
                    {repResult ? (
                      <div className="flex flex-col gap-3">
                        <div>
                          <span className="label mb-1 block" style={{ color: "var(--color-go)" }}>
                            {repResult.idempotent ? "EXISTING DOCUMENTS REUSED" : "CREATED DOCUMENTS (2)"}
                          </span>
                          <div className="flex flex-col gap-1">
                            {repResult.cover && (
                              <div className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                                <span className="pip pip--go" />
                                <span className="label" style={{ color: "var(--color-signal)" }}>[COVER]</span>
                                <span className="flex-1 truncate" style={{ color: "var(--color-phosphor)" }}>
                                  {repResult.cover.name}
                                </span>
                                {repResult.cover.url && (
                                  <a
                                    href={repResult.cover.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    style={{ color: "var(--color-signal)" }}
                                  >
                                    open ลิ้งค์
                                  </a>
                                )}
                              </div>
                            )}
                            {repResult.log && (
                              <div className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                                <span className="pip pip--go" />
                                <span className="label" style={{ color: "var(--color-signal)" }}>[LOG]</span>
                                <span className="flex-1 truncate" style={{ color: "var(--color-phosphor)" }}>
                                  {repResult.log.name}
                                </span>
                                {repResult.log.url && (
                                  <a
                                    href={repResult.log.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    style={{ color: "var(--color-signal)" }}
                                  >
                                    open ลิ้งค์
                                  </a>
                                )}
                              </div>
                            )}
                          </div>
                        </div>

                        {repResult.rows && repResult.rows.length > 0 && (
                          <div className="border-t border-edge-soft pt-2">
                            <span className="label mb-1 block" style={{ color: "var(--color-phosphor-dim)" }}>
                              ENUMERATED WEEKDAYS ({repResult.rows.length})
                            </span>
                            <div className="flex flex-col gap-0.5">
                              {repResult.rows.map((row, idx) => (
                                <div key={idx} className="mono text-xs py-0.5" style={{ color: "var(--color-phosphor-dim)" }}>
                                  <span style={{ color: "var(--color-muted)", marginRight: 6 }}>{idx + 1}.</span>
                                  {row}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : repPreview ? (
                      <div className="flex flex-col gap-3">
                        <div>
                          <span className="label mb-1 block" style={{ color: "var(--color-signal)" }}>
                            PLANNED DOCUMENTS (2)
                          </span>
                          <div className="flex flex-col gap-1">
                            <div className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                              <span className="pip pip--signal" />
                              <span className="label" style={{ color: "var(--color-signal)" }}>[COVER]</span>
                              <span className="flex-1 truncate" style={{ color: "var(--color-phosphor-dim)" }}>
                                {repPreview.cover_filename}
                              </span>
                            </div>
                            <div className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                              <span className="pip pip--signal" />
                              <span className="label" style={{ color: "var(--color-signal)" }}>[LOG]</span>
                              <span className="flex-1 truncate" style={{ color: "var(--color-phosphor-dim)" }}>
                                {repPreview.log_filename}
                              </span>
                            </div>
                          </div>
                        </div>

                        {repPreview.rows && repPreview.rows.length > 0 && (
                          <div className="border-t border-edge-soft pt-2">
                            <span className="label mb-1 block" style={{ color: "var(--color-signal)" }}>
                              PLAN TO ENUMERATE ({repPreview.weekday_count} WEEKDAYS — THAI NUMERALS)
                            </span>
                            <div className="flex flex-col gap-0.5">
                              {repPreview.rows.map((row, idx) => (
                                <div key={idx} className="mono text-xs py-0.5 flex items-center gap-2" style={{ color: "var(--color-phosphor-dim)" }}>
                                  <span className="pip pip--signal" />
                                  <span style={{ color: "var(--color-muted)", minWidth: 20 }}>{idx + 1}.</span>
                                  <span>{row}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Section 2: Auto-fill show links */}
              <div className="flex flex-col gap-3 border border-edge p-3" style={{ background: "var(--color-void)" }}>
                <div className="flex items-center gap-2 border-b border-edge-soft pb-1">
                  <span className="label" style={{ color: "var(--color-signal)" }}>AUTO-FILL SHOW LINKS</span>
                  <span className="text-[11px] mono" style={{ color: "var(--color-phosphor-dim)" }}>
                    Scan report Doc → Auto-discover NEWSLINE (Brave/FB) & NBT WB (YouTube) → Hyperlink show names
                  </span>
                </div>

                {/* Input row */}
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex flex-1 min-w-[300px] flex-col gap-1.5 mono text-xs">
                    <div className="flex items-center justify-between">
                      <span className="label whitespace-nowrap">Report Doc</span>
                      {loadingReportDocs && (
                        <span className="text-[11px] mono flex items-center gap-1.5" style={{ color: "var(--color-signal)" }}>
                          <span className="pip pip--signal animate-pulse" />
                          Loading report list…
                        </span>
                      )}
                    </div>
                    {reportDocs.length > 0 ? (
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          list="report-docs-datalist"
                          className="input mono px-2 py-1 text-xs flex-1"
                          placeholder="Search or pick Monthly Report Doc (e.g. รายงานผลการปฏิบัติงาน...)"
                          value={autofillDocInput}
                          onChange={(e) => handleDocInputChange(e.target.value)}
                        />
                        <datalist id="report-docs-datalist">
                          {reportDocs.map((d) => (
                            <option key={d.id} value={d.name} />
                          ))}
                        </datalist>
                        <button
                          type="button"
                          className="btn btn--compact"
                          onClick={() => void fetchReportDocs()}
                          disabled={loadingReportDocs}
                          title="Refresh report docs list from Drive"
                        >
                          {loadingReportDocs ? "LOADING…" : "↻ REFRESH"}
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1">
                        {!loadingReportDocs && (
                          <span className="text-[11px] mono" style={{ color: "var(--color-hazard)" }}>
                            No report Docs found — paste an ID instead
                          </span>
                        )}
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            className="input mono px-2 py-1 text-xs flex-1"
                            placeholder="Paste report Doc ID or Google Docs URL (e.g. 1FFRqs...)"
                            value={autofillDocInput}
                            onChange={(e) => handleDocInputChange(e.target.value)}
                          />
                          <button
                            type="button"
                            className="btn btn--compact"
                            onClick={() => void fetchReportDocs()}
                            disabled={loadingReportDocs}
                            title="Retry fetching report docs list"
                          >
                            ↻ RETRY
                          </button>
                        </div>
                      </div>
                    )}
                    {autofillDocId && (
                      <div className="flex items-center gap-2 text-[11px] mono pt-0.5" style={{ color: "var(--color-signal)" }}>
                        <span className="pip pip--signal" />
                        <span className="label shrink-0">SELECTED:</span>
                        <span className="truncate max-w-[420px]" style={{ color: "var(--color-phosphor)" }} title={reportDocs.find((d) => d.id === autofillDocId)?.name || autofillDocId}>
                          {reportDocs.find((d) => d.id === autofillDocId)?.name || autofillDocId}
                        </span>
                        {(reportDocs.find((d) => d.id === autofillDocId)?.url || (autofillDocId.length >= 25 && !reportDocs.find((d) => d.id === autofillDocId))) && (
                          <a
                            href={reportDocs.find((d) => d.id === autofillDocId)?.url || `https://docs.google.com/document/d/${autofillDocId}/edit`}
                            target="_blank"
                            rel="noreferrer"
                            className="underline ml-1"
                            style={{ color: "var(--color-signal)" }}
                          >
                            Open Doc ลิ้งค์
                          </a>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex gap-2 self-start pt-5">
                    <button
                      className="btn btn--compact"
                      onClick={() => void handleAutofillPreview()}
                      disabled={autofillLoading || autofillApplying || !autofillDocId.trim()}
                    >
                      {autofillLoading ? "FINDING LINKS…" : "FIND LINKS"}
                    </button>
                    <button
                      className="btn btn--compact btn--signal"
                      onClick={() => void handleAutofillApply()}
                      disabled={!autofillPreview || autofillLoading || autofillApplying}
                      title={!autofillPreview ? "Click FIND LINKS first to scan Doc" : "Apply found hyperlinks to Google Doc"}
                    >
                      {autofillApplying ? "APPLYING LINKS…" : "APPLY FOUND LINKS"}
                    </button>
                  </div>
                </div>

                {/* Applied success banner */}
                {autofillApplyResult && (
                  <div className="flex flex-col gap-2 border border-edge px-3 py-2 text-xs mono" style={{ background: "var(--color-void)" }}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="pip pip--go" />
                        <span className="label" style={{ color: "var(--color-go)" }}>
                          FILLED {autofillApplyResult.filled.length} DAYS ({autofillApplyResult.requests} link updates applied)
                        </span>
                      </div>
                      {autofillApplyResult.doc?.url && (
                        <a
                          href={autofillApplyResult.doc.url}
                          target="_blank"
                          rel="noreferrer"
                          className="underline"
                          style={{ color: "var(--color-signal)" }}
                        >
                          Open Updated Doc ลิ้งค์
                        </a>
                      )}
                    </div>
                    {autofillApplyResult.missing && autofillApplyResult.missing.length > 0 && (
                      <div className="border-t border-edge-soft pt-1.5 flex flex-col gap-1">
                        <span className="label" style={{ color: "var(--color-hazard)" }}>
                          SKIPPED & MISSING ({autofillApplyResult.missing.length} days need manual fill):
                        </span>
                        <div className="flex flex-col gap-0.5" style={{ maxHeight: 100, overflowY: "auto" }}>
                          {autofillApplyResult.missing.map((m, idx) => (
                            <div key={idx} className="flex items-center gap-2 text-[11px]" style={{ color: "var(--color-phosphor-dim)" }}>
                              <span className="pip pip--hazard" />
                              <span>{m.date_display}</span>
                              <span style={{ color: "var(--color-hazard)" }}>({m.which.join(", ")})</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Preview Table */}
                {autofillPreview ? (
                  <div className="flex flex-col gap-2 border border-edge p-2" style={{ background: "var(--color-void)" }}>
                    <div className="flex flex-wrap items-center justify-between border-b border-edge-soft pb-1 text-xs mono">
                      <div className="flex items-center gap-2">
                        <span className="label">DOC:</span>
                        <span style={{ color: "var(--color-phosphor)" }}>
                          {autofillPreview.doc?.name || autofillPreview.doc?.id}
                        </span>
                        {autofillPreview.doc?.url && (
                          <a
                            href={autofillPreview.doc.url}
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: "var(--color-signal)" }}
                          >
                            open ลิ้งค์
                          </a>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span>{autofillPreview.days.length} weekdays</span>
                        <span>·</span>
                        <span style={{ color: "var(--color-go)" }}>{autofillPreview.filled_count} found</span>
                        <span>·</span>
                        <span style={{ color: "var(--color-hazard)" }}>{autofillPreview.missing.length} missing</span>
                      </div>
                    </div>

                    <div className="overflow-x-auto" style={{ maxHeight: 300, overflowY: "auto" }}>
                      <table className="w-full text-left text-xs mono border-collapse">
                        <thead>
                          <tr className="border-b border-edge text-[11px]" style={{ color: "var(--color-muted)" }}>
                            <th className="py-1 px-2 whitespace-nowrap">DAY</th>
                            <th className="py-1 px-2">NEWSLINE (Brave / FB)</th>
                            <th className="py-1 px-2">NBT WORLD BRIEF (ภาคค่ำ) (YouTube)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {autofillPreview.days.map((day, idx) => (
                            <tr key={idx} className="border-b border-edge-soft hover:bg-white/5">
                              <td className="py-1.5 px-2 whitespace-nowrap" style={{ color: "var(--color-phosphor-dim)" }}>
                                {day.date_display}
                              </td>
                              <td className="py-1.5 px-2">
                                {day.newsline_url ? (
                                  <div className="flex items-center gap-1.5">
                                    <span className="pip pip--go" />
                                    <span style={{ color: "var(--color-go)" }}>✓</span>
                                    <a
                                      href={day.newsline_url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="truncate max-w-[240px] underline"
                                      style={{ color: "var(--color-signal)" }}
                                      title={day.newsline_url}
                                    >
                                      {day.newsline_url}
                                    </a>
                                    {day.newsline_manual && (
                                      <span className="label text-[10px]" style={{ color: "var(--color-hazard)" }}>
                                        (manual)
                                      </span>
                                    )}
                                    {day.newsline_linked && (
                                      <span className="label text-[10px]" style={{ color: "var(--color-muted)" }}>
                                        (already linked)
                                      </span>
                                    )}
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="pip pip--hazard" />
                                    <span style={{ color: "var(--color-hazard)" }}>— missing —</span>
                                    {day.date_ce && (
                                      <input
                                        value={manualLinks[day.date_ce] || ""}
                                        onChange={(e) =>
                                          setManualLinks((m) => ({ ...m, [day.date_ce as string]: e.target.value }))
                                        }
                                        placeholder="paste FB link → FIND LINKS"
                                        title="Paste any FB link form (share/v/…, videos/…, reel/…) — resolved to canonical on FIND LINKS"
                                        className="bg-transparent border border-edge px-1.5 py-0.5 text-[11px] mono outline-none focus:border-[var(--color-signal)]"
                                        style={{ width: 190, color: "var(--color-phosphor)" }}
                                      />
                                    )}
                                  </div>
                                )}
                              </td>
                              <td className="py-1.5 px-2">
                                {day.nbtwb_url ? (
                                  <div className="flex items-center gap-1.5">
                                    <span className="pip pip--go" />
                                    <span style={{ color: "var(--color-go)" }}>✓</span>
                                    <a
                                      href={day.nbtwb_url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="truncate max-w-[240px] underline"
                                      style={{ color: "var(--color-signal)" }}
                                      title={day.nbtwb_url}
                                    >
                                      {day.nbtwb_url}
                                    </a>
                                    {day.nbtwb_linked && (
                                      <span className="label text-[10px]" style={{ color: "var(--color-muted)" }}>
                                        (already linked)
                                      </span>
                                    )}
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-1.5">
                                    <span className="pip pip--hazard" />
                                    <span style={{ color: "var(--color-hazard)" }}>— missing —</span>
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-center p-3 text-xs mono">
                    <span className="label">— Paste a report Doc ID or URL and click FIND LINKS —</span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Sub-tab ③: NL DOCUMENT GENERATOR */}
          {reportSubTab === "docgen" && (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              {/* Form controls */}
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1.5 mono text-xs">
                  <span className="label">Fiscal Year (BE / พ.ศ.)</span>
                  <input
                    type="text"
                    className="input mono px-2 py-1 text-xs"
                    style={{ width: 90 }}
                    placeholder="e.g. 2569"
                    value={bulkFyBe}
                    onChange={(e) => {
                      setBulkFyBe(e.target.value);
                      setBulkPreview(null);
                      setBulkResult(null);
                    }}
                  />
                </label>

                <label className="flex items-center gap-1.5 mono text-xs">
                  <span className="label">Period (งวดที่)</span>
                  <select
                    className="input mono px-2 py-1 text-xs"
                    value={bulkPeriod}
                    onChange={(e) => {
                      setBulkPeriod(e.target.value);
                      setBulkPreview(null);
                      setBulkResult(null);
                    }}
                  >
                    <option value="all">All missing (12 periods · 36 docs)</option>
                    {MONTHS_FY_ORDER.map((item) => {
                      const fyNum = parseInt(bulkFyBe, 10) || 2569;
                      const calBe = fyNum + item.year_offset;
                      return (
                        <option key={item.period} value={String(item.period)}>
                          งวดที่ {item.period} — {item.name_th} {calBe}
                        </option>
                      );
                    })}
                  </select>
                </label>

                <span className="text-xs mono" style={{ color: "var(--color-muted)" }}>
                  {bulkPeriod === "all"
                    ? "Thai FY (Oct 1 – Sep 30) · Generates 12 months × 3 templates = 36 docs"
                    : "Single Period · Generates 3 docs (QR + Main report + Rundown)"}
                </span>

                <div className="ml-auto flex gap-2">
                  <button
                    className="btn btn--compact"
                    onClick={() => void handleDocgenPreview()}
                    disabled={bulkLoading || bulkGenerating || !bulkFyBe.trim()}
                  >
                    {bulkLoading ? "PREVIEWING…" : `PREVIEW (${bulkPeriod === "all" ? "36 DOCS" : "3 DOCS"})`}
                  </button>
                  <button
                    className="btn btn--compact btn--signal"
                    onClick={() => void handleDocgenGenerate()}
                    disabled={!bulkPreview || bulkLoading || bulkGenerating}
                    title={!bulkPreview ? "Run PREVIEW first" : "Generate and fill templates in Google Drive"}
                  >
                    {bulkGenerating ? "GENERATING…" : `GENERATE (${bulkPeriod === "all" ? "ALL MISSING" : `PERIOD ${bulkPeriod}`})`}
                  </button>
                </div>
              </div>

              {/* Target Folder & Summary banner */}
              {(bulkPreview || bulkResult) && (() => {
                const data = bulkResult || bulkPreview!;
                const isResult = Boolean(bulkResult);
                return (
                  <div className="flex flex-col gap-1.5 border border-edge px-3 py-2 text-xs mono" style={{ background: "var(--color-void)" }}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="label" style={{ color: "var(--color-signal)" }}>TARGET FOLDER:</span>
                        <span style={{ color: "var(--color-phosphor)" }}>
                          {data.folder?.name || `งบประมาณ ${data.fy_be}`}
                        </span>
                        {data.folder?.id && (
                          <span style={{ color: "var(--color-muted)" }}>({data.folder.id})</span>
                        )}
                        {data.folder?.exists && (
                          <span className="label" style={{ color: "var(--color-go)" }}>EXISTS</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {isResult ? (
                          <>
                            <span className="label" style={{ color: "var(--color-go)" }}>
                              CREATED: {bulkResult?.created_count}
                            </span>
                            <span className="label" style={{ color: "var(--color-hazard)" }}>
                              SKIPPED (EXISTING): {bulkResult?.skipped_count}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="label" style={{ color: "var(--color-go)" }}>
                              {bulkPreview?.existing_count} ALREADY EXIST
                            </span>
                            <span className="label" style={{ color: "var(--color-signal)" }}>
                              {bulkPreview?.to_create_count} TO CREATE
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Bulk docgen output */}
              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto border border-edge p-2" style={{ background: "var(--color-void)" }}>
                {bulkResult ? (
                  <div className="flex flex-col gap-3">
                    {bulkResult.created && bulkResult.created.length > 0 && (
                      <div>
                        <span className="label mb-1 block" style={{ color: "var(--color-go)" }}>
                          CREATED DOCUMENTS ({bulkResult.created.length})
                        </span>
                        <div className="flex flex-col gap-1">
                          {bulkResult.created.map((doc, idx) => (
                            <div key={idx} className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                              <span className="pip pip--go" />
                              <span className="label" style={{ color: "var(--color-signal)" }}>
                                [{doc.type?.toUpperCase() || "DOC"}]
                              </span>
                              <span className="flex-1 truncate" style={{ color: "var(--color-phosphor)" }}>
                                {doc.name}
                              </span>
                              {doc.url && (
                                <a
                                  href={doc.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{ color: "var(--color-signal)" }}
                                >
                                  open ลิ้งค์
                                </a>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {bulkResult.skipped && bulkResult.skipped.length > 0 && (
                      <div className="border-t border-edge-soft pt-2">
                        <span className="label mb-1 block" style={{ color: "var(--color-hazard)" }}>
                          SKIPPED (EXISTING) DOCUMENTS ({bulkResult.skipped.length})
                        </span>
                        <div className="flex flex-col gap-1">
                          {bulkResult.skipped.map((doc, idx) => (
                            <div key={idx} className="mono flex items-center gap-2 border-b border-edge-soft py-1 text-xs">
                              <span className="pip pip--hazard" />
                              <span className="label" style={{ color: "var(--color-muted)" }}>
                                [{doc.type?.toUpperCase() || "DOC"}]
                              </span>
                              <span className="flex-1 truncate" style={{ color: "var(--color-phosphor-dim)" }}>
                                {doc.name}
                              </span>
                              {doc.url && (
                                <a
                                  href={doc.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{ color: "var(--color-signal)" }}
                                >
                                  open ลิ้งค์
                                </a>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ) : bulkPreview ? (
                  <div className="flex flex-col gap-3">
                    <span className="label mb-1 block" style={{ color: "var(--color-signal)" }}>
                      PLANNED {bulkPreview.total_planned ?? (bulkPreview.periods?.reduce((acc, p) => acc + p.docs.length, 0) ?? 36)} DOCUMENTS {bulkPeriod === "all" ? "ACROSS 12 FISCAL MONTHS" : `FOR PERIOD ${bulkPeriod}`}
                    </span>
                    <div className="flex flex-col gap-2">
                      {bulkPreview.periods?.map((p) => (
                        <div key={p.period} className="border border-edge-soft p-2" style={{ background: "var(--color-panel-2)" }}>
                          <div className="flex items-center justify-between gap-2 border-b border-edge-soft pb-1 mb-1">
                            <span className="mono font-semibold text-xs" style={{ color: "var(--color-phosphor)" }}>
                              งวดที่ {p.period_num} · {p.month_thai} {p.cal_be_year}
                            </span>
                            <span className="label text-xs" style={{ color: "var(--color-muted)" }}>
                              PERIOD {p.period}
                            </span>
                          </div>
                          <div className="flex flex-col gap-1">
                            {p.docs.map((d, dIdx) => (
                              <div key={dIdx} className="mono flex items-center gap-2 text-xs py-0.5">
                                <span className={`pip ${d.exists ? "pip--go" : "pip--signal"}`} />
                                <span className="label" style={{ color: "var(--color-signal)", minWidth: 60 }}>
                                  [{d.type.toUpperCase()}]
                                </span>
                                <span className="flex-1 truncate" style={{ color: d.exists ? "var(--color-phosphor-dim)" : "var(--color-phosphor)" }}>
                                  {d.name}
                                </span>
                                {d.exists ? (
                                  <span className="label shrink-0" style={{ color: "var(--color-go)" }}>
                                    EXISTS
                                  </span>
                                ) : (
                                  <span className="label shrink-0" style={{ color: "var(--color-signal)" }}>
                                    + TO CREATE
                                  </span>
                                )}
                                {d.url && (
                                  <a
                                    href={d.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    style={{ color: "var(--color-signal)" }}
                                  >
                                    open ลิ้งค์
                                  </a>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2">
                    <span className="label">— Select Period & Fiscal Year (BE) and click PREVIEW —</span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Sub-tab ④: RECORDING DOCS */}
          {reportSubTab === "recording" && (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2 border-b border-edge-soft pb-2">
                <label className="flex items-center gap-2 text-xs mono">
                  <span className="label shrink-0">SCRIPT DOC:</span>
                  <input
                    value={recScriptDoc}
                    onChange={(e) => setRecScriptDoc(e.target.value)}
                    placeholder="Daily script Doc ID / URL (EVE + NL tabs)"
                    className="input mono px-2 py-1 text-xs"
                    style={{ width: 290 }}
                  />
                </label>
                {recentDailyDocs.length > 0 && (
                  <select
                    className="input mono px-2 py-1 text-xs"
                    style={{ maxWidth: 220 }}
                    value=""
                    onChange={(e) => {
                      if (e.target.value) {
                        setRecScriptDoc(e.target.value);
                        setRecPreview(null);
                      }
                    }}
                  >
                    <option value="">— Pick Recent Daily Doc —</option>
                    {recentDailyDocs.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  className="btn btn--compact"
                  onClick={() => void fetchRecentDailyDocs()}
                  title="Refresh recent daily docs from Drive"
                >
                  ↻
                </button>
                <button
                  className="btn btn--compact btn--signal"
                  onClick={() => void handleRecordingRun("preview")}
                  disabled={recLoading || recApplying || !recScriptDoc.trim()}
                >
                  {recLoading ? "EXTRACTING…" : "▸ PREVIEW"}
                </button>
                <button
                  className="btn btn--compact"
                  style={{ borderColor: "var(--color-hazard)", color: "var(--color-hazard)" }}
                  onClick={() => {
                    if (window.confirm("Copy script doc to RUNDOWN + PROMPTER and trim?\nOld copies with the same names in destination folder will be replaced."))
                      void handleRecordingRun("apply");
                  }}
                  disabled={recApplying || recLoading || !recPreview?.eve?.lines?.length}
                  title={!recPreview ? "Run PREVIEW first" : "Copy script to RUNDOWN + PROMPTER and trim"}
                >
                  {recApplying ? "APPLYING…" : "✓ APPLY"}
                </button>
              </div>

              {recPreview && (
                <div className="flex flex-col gap-2 border border-edge p-2" style={{ background: "var(--color-void)" }}>
                  <div className="flex flex-wrap items-center justify-between border-b border-edge-soft pb-1 text-xs mono">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="label">DATE:</span>
                      <span style={{ color: "var(--color-phosphor)" }}>{recPreview.date || "?"}</span>
                      {recPreview.target_names && recPreview.target_names.length > 0 ? (
                        <>
                          <span className="label">TARGETS:</span>
                          <span style={{ color: "var(--color-signal)" }}>
                            {recPreview.target_names.join(" · ")}
                          </span>
                        </>
                      ) : (
                        recPreview.rundown_name && (
                          <>
                            <span className="label">TARGET:</span>
                            <span style={{ color: "var(--color-signal)" }}>{recPreview.rundown_name}</span>
                          </>
                        )
                      )}
                      {recPreview.applied && (
                        <span style={{ color: "var(--color-go)" }}>✓ applied</span>
                      )}
                    </div>
                    {recPreview.applied && (recPreview.rundown_url || recPreview.prompter_url) && (
                      <div className="flex items-center gap-3">
                        {recPreview.rundown_url && (
                          <a
                            href={recPreview.rundown_url}
                            target="_blank"
                            rel="noreferrer"
                            className="mono text-xs flex items-center gap-1"
                            style={{ color: "var(--color-signal)" }}
                          >
                            <span>📄</span>
                            <span>{recPreview.rundown_name || "RUNDOWN DOC"} ลิ้งค์</span>
                          </a>
                        )}
                        {recPreview.prompter_url && (
                          <a
                            href={recPreview.prompter_url}
                            target="_blank"
                            rel="noreferrer"
                            className="mono text-xs flex items-center gap-1"
                            style={{ color: "var(--color-signal)" }}
                          >
                            <span>📄</span>
                            <span>{recPreview.prompter_name || "PROMPTER DOC"} ลิ้งค์</span>
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                  {(recPreview.errors?.length ?? 0) > 0 && (
                    <div className="mono text-[11px]" style={{ color: "var(--color-hazard)" }}>
                      ⚠ {(recPreview.errors ?? []).join(" · ")}
                    </div>
                  )}
                  {(recPreview.warnings?.length ?? 0) > 0 && (
                    <div className="mono text-[11px]" style={{ color: "var(--color-muted)" }}>
                      ⚠ {(recPreview.warnings ?? []).join(" · ")}
                    </div>
                  )}
                  {recPreview.eve && recPreview.nl && (
                    <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                      {[["EVE RUNDOWN", recPreview.eve], ["NL RUNDOWN", recPreview.nl]].map(([label, sec]) => (
                        <div key={label as string} className="border border-edge-soft p-2 overflow-y-auto" style={{ maxHeight: 220 }}>
                          <div className="label text-[11px]" style={{ color: "var(--color-signal)" }}>
                            {label as string}: <span style={{ color: "var(--color-muted)" }}>{(sec as { header: string }).header}</span>
                          </div>
                          {((sec as { tables: string[] }).tables || []).map((t, i) => (
                            <div key={`t${i}`} className="mono text-[11px]" style={{ color: "var(--color-hazard)" }}>
                              ▣ {t}
                            </div>
                          ))}
                          {((sec as { lines: string[] }).lines || []).map((l, i) => (
                            <div key={i} className="mono text-[11px]" style={{ color: "var(--color-phosphor-dim)" }}>
                              {l}
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  )}
                  {recPreview.prompter && (
                    <div className="border border-edge-soft p-2 overflow-y-auto" style={{ maxHeight: 200 }}>
                      <div className="label text-[11px]" style={{ color: "var(--color-signal)" }}>
                        PROMPTER — {recPreview.prompter.eve_rows.length} EVE rows · ++++ · {recPreview.prompter.nl_rows.length} NL rows
                      </div>
                      {recPreview.prompter.eve_rows.map((r, i) => (
                        <div key={i} className="mono text-[11px] truncate" style={{ color: "var(--color-phosphor-dim)" }} title={r}>
                          {r}
                        </div>
                      ))}
                      <div className="mono text-[11px]" style={{ color: "var(--color-hazard)" }}>++++</div>
                      {recPreview.prompter.nl_rows.map((r, i) => (
                        <div key={i} className="mono text-[11px] truncate" style={{ color: "var(--color-phosphor-dim)" }} title={r}>
                          {r}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {nameNote && (
        <div className="mono px-2 text-xs" style={{ color: "var(--color-hazard)" }}>
          ⚠ namecheck: {nameNote}
          {nameWarnings
            .filter((w) => w.kind === "unverified")
            .map((w) => (
              <button
                key={w.name}
                onClick={() => registerName(w)}
                title="Verify the English form, then register it in the vault name-wiki"
                className="ml-1 px-1 rounded"
                style={{ color: "var(--color-accent)", border: "1px solid var(--color-accent)" }}
              >
                ＋wiki {w.english || w.name}
              </button>
            ))}
        </div>
      )}
      {styleNote && (
        <div className="mono px-2 text-xs" style={{ color: "var(--color-hazard)" }}>
          ⚠ style: {styleNote}
        </div>
      )}
      {jevNote && (
        <div className="mono px-2 text-xs" style={{ color: "var(--color-accent)" }}>
          🧠 jev: {jevNote}
        </div>
      )}
      {error && (
        <div className="mono px-2 text-xs" style={{ color: "var(--color-critical)" }}>
          ✗ {error}
        </div>
      )}
    </div>
  );
}
