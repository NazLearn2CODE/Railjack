"""Ported from Somatic app/tests/test_infographic.py (2026-12-16).
Tests for newsroom infographic pipeline (clean-slate 60+60 catalog,
parser/stripper, dual-option 4-prompt pack, Gemini web app loop contract,
playful auto-gating, broadcast spec, watermark crop, endpoints).
"""
import json
import re
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app
from app.newsroom.newsroom import (
    _INF_MOTIONS,
    _INF_MOTIONS_BY_ID,
    _INF_PALETTES,
    _INF_STYLES,
    _INF_STYLES_BY_ID,
    _TV_SAFE_SPEC,
    _classify_block_kinds,
    _classify_moods,
    _compose_briefs,
    _loop_prompt,
    _strip_inf,
    _template_brief,
    generate_infographics,
    parse_inf_blocks,
    pick_inf_look,
    pick_inf_motion,
)

_LEGACY_GRAPHIC_IDS = {
    "flat-navy", "editorial-print", "swiss", "glass-panel", "isometric",
    "blueprint", "chalkboard", "neon-data", "botanical", "line-art",
    "mono-alert", "papercut", "retro-travel", "brick-lab", "anime-pop", "kawaii",
}
_LEGACY_MOTION_IDS = {
    "ticker", "bars-grow", "chart-seq", "pulse-points", "ring-fill",
    "cycle-rotate", "connectors-draw", "step-cards", "timeline-spine",
    "cascade-build", "arrow-flow", "region-glow", "route-draw", "locator-pulse",
    "parallax-drift", "cinemagraph", "grid-morph", "light-sweep", "float-bob",
    "breathing-glow", "particles-drift", "cloud-drift", "water-ripple",
    "flag-wave", "steam-rise", "crowd-sway", "traffic-flow", "energy-pulse",
    "weather-fall", "day-night-shift", "hologram-scan", "shimmer-detail",
    "archival-flicker", "dust-motes", "ember-drift", "haze-drift", "light-rays",
    "quote-reveal", "underline-sweep", "headline-sheen",
}
_PLAYFUL_MOODS = {"culture", "soft", "celebration", "sport"}

class _Forbidden(BaseException):
    """BaseException so the pipeline's `except Exception` can't swallow it."""


@pytest.fixture(autouse=True)
def _no_real_model_or_agent(monkeypatch):
    """Offline + deterministic: no subprocess, no JEV metered mood call
    (regex lexicon serves, as when JEV is down)."""
    async def _forbidden(*a, **k):
        raise _Forbidden("test attempted a real model/agent/subprocess call")
    monkeypatch.setattr("app.newsroom.newsroom.asyncio.create_subprocess_exec", _forbidden)
    monkeypatch.setattr("app.newsroom.newsroom._jev_classify_moods", lambda t: (None, None))


# ── parse_inf_blocks ───────────────────────────────────────────────────


def test_parse_inf_blocks_zero_blocks():
    blocks, warnings = parse_inf_blocks("Just plain text with no markers.")
    assert blocks == []
    assert warnings == []


def test_parse_inf_blocks_one_block():
    text = (
        "Introductory sentence.\n\n"
        "[inf]\n"
        "Thailand saw **15 million** visitors by ~~July 2026~~.\n"
        "[inf/]\n\n"
        "Closing remarks."
    )
    blocks, warnings = parse_inf_blocks(text)
    assert blocks == ["Thailand saw **15 million** visitors by ~~July 2026~~."]
    assert warnings == []


def test_parse_inf_blocks_two_blocks():
    text = (
        "[inf]\n"
        "First visual block with $10M revenue.\n"
        "[inf/]\n"
        "Middle narrative paragraph.\n"
        "[inf]\n"
        "Second visual block with 45% growth.\n"
        "[inf/]"
    )
    blocks, warnings = parse_inf_blocks(text)
    assert len(blocks) == 2
    assert blocks[0] == "First visual block with $10M revenue."
    assert blocks[1] == "Second visual block with 45% growth."
    assert warnings == []


def test_parse_inf_blocks_unclosed_block():
    text = (
        "Headline\n"
        "[inf]\n"
        "Unclosed visual content running to the end.\n"
        "Second line of unclosed block."
    )
    blocks, warnings = parse_inf_blocks(text)
    assert len(blocks) == 1
    assert "Unclosed visual content" in blocks[0]
    assert "Second line" in blocks[0]
    assert len(warnings) == 1
    assert "unclosed" in warnings[0].lower()


def test_parse_inf_blocks_empty_block_warning():
    text = "[inf]\n   \n[inf/]"
    blocks, warnings = parse_inf_blocks(text)
    assert blocks == []
    assert len(warnings) == 1
    assert "empty" in warnings[0].lower()


def test_parse_inf_blocks_inner_text_preserved_with_markup():
    text = (
        "[inf]\n"
        "Minister **Suriya Juangroongruangkit** announced the ~~August 2026~~ plan.\n"
        "[inf/]"
    )
    blocks, warnings = parse_inf_blocks(text)
    assert blocks == [
        "Minister **Suriya Juangroongruangkit** announced the ~~August 2026~~ plan."
    ]
    assert warnings == []


# ── inline markers + typo tolerance (Naz, 2026-09-02) ───────────────────


def test_parse_inf_blocks_inline_single_line():
    blocks, warnings = parse_inf_blocks(
        "Intro line.\n[inf] Revenue hit 45 billion baht. [inf/]\nOutro line."
    )
    assert blocks == ["Revenue hit 45 billion baht."]
    assert warnings == []


def test_parse_inf_blocks_missing_slash_closer_saves_content():
    text = "[inf]\nContent A with 100 baht.\n[inf]\n"
    blocks, warnings = parse_inf_blocks(text)
    assert blocks == ["Content A with 100 baht."]
    assert any("auto-closing" in w for w in warnings)
    assert any("ran to end" in w for w in warnings)


def test_parse_inf_blocks_inline_typo_one_line():
    text = "[inf] content content content [inf]"
    blocks, warnings = parse_inf_blocks(text)
    assert blocks == ["content content content"]
    assert any("auto-closing" in w for w in warnings)


def test_parse_inf_blocks_mixed_shapes():
    text = (
        "[inf] First inline block with 10 units. [inf/]\n"
        "narrative\n"
        "[inf]\n"
        "Second block with 20 units.\n"
        "[inf/]"
    )
    blocks, warnings = parse_inf_blocks(text)
    assert blocks == ["First inline block with 10 units.", "Second block with 20 units."]
    assert warnings == []


# ── _strip_inf ──────────────────────────────────────────────────────────


def test_strip_inf_removes_markers_and_keeps_text():
    text = (
        "Top headline.\n\n"
        "[inf]\n"
        "Middle graphic paragraph.\n"
        "[inf/]\n\n"
        "Bottom text."
    )
    stripped = _strip_inf(text)
    assert "[inf]" not in stripped
    assert "[inf/]" not in stripped
    assert "Middle graphic paragraph." in stripped
    assert "Top headline." in stripped
    assert "Bottom text." in stripped


def test_strip_inf_idempotent():
    text = "[inf]\nParagraph 1\n[inf/]\nParagraph 2"
    once = _strip_inf(text)
    twice = _strip_inf(once)
    assert once == twice
    assert "[inf]" not in once


def test_strip_inf_unmarked_text_unchanged():
    text = "Unmarked script.\nSecond line."
    assert _strip_inf(text) == text


def test_strip_inf_inline_markers_removed_text_kept():
    text = "Head [inf] middle content [inf/] tail."
    assert _strip_inf(text) == "Head middle content tail."


def test_strip_inf_typo_closer_is_stripped():
    text = "[inf]\nContent A.\n[inf]\nTail."
    assert _strip_inf(text) == "Content A.\nTail."
    assert _strip_inf(_strip_inf(text)) == _strip_inf(text)


# ── _template_brief ─────────────────────────────────────────────────────


def test_template_brief_content():
    block = "Export revenue jumped by 14.5% reaching $300 billion in 2026. Non-digit sentence here."
    style = _INF_STYLES_BY_ID["telemetry-control-deck"]
    palette = next(p for p in _INF_PALETTES if p["id"] == "abyss-navy")
    brief = _template_brief(block, style, palette)

    assert style["bible"] in brief
    assert "PALETTE (LOCKED):" in brief
    assert "#0B1F3A" in brief and "#56B4E9" in brief  # palette owns the colors
    assert "14.5%" in brief
    assert "$300 billion in 2026" in brief
    assert "80%" in brief
    assert "2%" in brief
    assert "no logos" in brief.lower()
    assert "Show ONLY these figures (verbatim):" in brief


# ── _compose_briefs ─────────────────────────────────────────────────────

_LOCKED_STYLE = _INF_STYLES_BY_ID["telemetry-control-deck"]
_LOCKED_PALETTE = next(p for p in _INF_PALETTES if p["id"] == "abyss-navy")


@pytest.mark.anyio
async def test_compose_briefs_llm_good_json():
    good_json = json.dumps([
        {"style": "telemetry-control-deck", "brief": "Brief 1 multi-zone broadcast layout"},
        {"style": "telemetry-control-deck", "brief": "Brief 2 multi-zone broadcast layout"},
    ])
    with patch("app.newsroom.newsroom.zai.zai_message", new_callable=AsyncMock) as mock_zai:
        mock_zai.return_value = good_json
        briefs = await _compose_briefs(
            "Full script", ["Block 1 with 10", "Block 2 with 20"],
            _LOCKED_STYLE, _LOCKED_PALETTE)
        assert len(briefs) == 2
        assert briefs[0]["style"] == "telemetry-control-deck"
        assert briefs[0]["brief"] == "Brief 1 multi-zone broadcast layout"
        assert briefs[1]["brief"] == "Brief 2 multi-zone broadcast layout"
        sys_prompt = mock_zai.call_args.kwargs["system"]
        assert "PALETTE (LOCKED):" in sys_prompt
        assert "3D isometric" not in sys_prompt


@pytest.mark.anyio
async def test_compose_briefs_llm_failure_falls_back_to_locked_style():
    locked = _INF_STYLES_BY_ID["international-typographic-poster"]
    pal = next(p for p in _INF_PALETTES if p["tone"] == "light")
    with patch("app.newsroom.newsroom.zai.zai_message", new_callable=AsyncMock) as mock_zai:
        mock_zai.side_effect = RuntimeError("network error")
        briefs = await _compose_briefs(
            "Full script", ["Block 1 with 100 tourists", "Block 2 with 50%"], locked, pal,
        )
        assert len(briefs) == 2
        assert all(b["style"] == "international-typographic-poster" for b in briefs)
        assert "100 tourists" in briefs[0]["brief"]
        assert "50%" in briefs[1]["brief"]
        assert locked["bible"] in briefs[0]["brief"]
        assert pal["accent"] in briefs[0]["brief"]


@pytest.mark.anyio
async def test_compose_briefs_style_drift_falls_back_whole_set():
    drift = json.dumps([
        {"style": "telemetry-control-deck", "brief": "Good brief"},
        {"style": "die-cut-sticker-sheet", "brief": "Drifted brief"},
    ])
    with patch("app.newsroom.newsroom.zai.zai_message", new_callable=AsyncMock) as mock_zai:
        mock_zai.return_value = drift
        briefs = await _compose_briefs(
            "Full script", ["Block 1 100", "Block 2 200"],
            _LOCKED_STYLE, _LOCKED_PALETTE)
        assert all(b["style"] == "telemetry-control-deck" for b in briefs)
        assert all(_LOCKED_STYLE["bible"] in b["brief"] for b in briefs)
        assert all(_LOCKED_PALETTE["accent"] in b["brief"] for b in briefs)


@pytest.mark.anyio
async def test_compose_briefs_unknown_style_in_llm_output_falls_back():
    bad_json = json.dumps([
        {"style": "neon-future", "brief": "Unknown style brief"},
    ])
    with patch("app.newsroom.newsroom.zai.zai_message", new_callable=AsyncMock) as mock_zai:
        mock_zai.return_value = bad_json
        briefs = await _compose_briefs(
            "Full script", ["Block 1 with 100"], _LOCKED_STYLE, _LOCKED_PALETTE)
        assert len(briefs) == 1
        assert briefs[0]["style"] == "telemetry-control-deck"
        assert _LOCKED_STYLE["bible"] in briefs[0]["brief"]


# ── Clean-slate 60+60 catalog invariants ────────────────────────────────


def test_graphic_catalog_clean_slate_and_splits():
    assert len(_INF_STYLES) == 60
    ids = {s["id"] for s in _INF_STYLES}
    assert len(ids) == 60
    assert not (ids & _LEGACY_GRAPHIC_IDS)

    serious = [s for s in _INF_STYLES if s["tone"] == "serious"]
    not_ser = [s for s in _INF_STYLES if s["tone"] == "not-so-serious"]
    expr = [s for s in _INF_STYLES if s["sub_tier"] == "editorial-expressive"]
    play = [s for s in _INF_STYLES if s["sub_tier"] == "playful"]
    assert len(serious) == 36
    assert len(not_ser) == 24
    assert len(expr) == 14
    assert len(play) == 10

    for s in play:
        assert set(s["moods"]).issubset(_PLAYFUL_MOODS), f"Playful mood leak: {s['id']}"
    for s in _INF_STYLES:
        assert s["bg_tone"] in ("dark", "light")
        wc = len(s["bible"].split())
        assert 200 <= wc <= 300, f"{s['id']} word count {wc}"
        assert s.get("sources"), f"{s['id']} missing GitHub sources"
        assert not re.search(r"#[0-9a-fA-F]{3,8}\b", s["bible"]), f"{s['id']} has hex code"


def test_motion_catalog_clean_slate_and_splits():
    assert len(_INF_MOTIONS) == 60
    ids = {m["id"] for m in _INF_MOTIONS}
    assert len(ids) == 60
    assert not (ids & _LEGACY_MOTION_IDS)

    serious = [m for m in _INF_MOTIONS if m["tone"] == "serious"]
    not_ser = [m for m in _INF_MOTIONS if m["tone"] == "not-so-serious"]
    expr = [m for m in _INF_MOTIONS if m["sub_tier"] == "editorial-expressive"]
    play = [m for m in _INF_MOTIONS if m["sub_tier"] == "playful"]
    assert len(serious) == 36
    assert len(not_ser) == 24
    assert len(expr) == 14
    assert len(play) == 10

    for m in play:
        assert set(m["moods"]).issubset(_PLAYFUL_MOODS), f"Playful motion mood leak: {m['id']}"
    for m in _INF_MOTIONS:
        assert set(m["kinds"]) <= {"stat", "process", "map", "photo", "hero", "type"}
        wc = len(m["bible"].split())
        assert 200 <= wc <= 300, f"{m['id']} word count {wc}"
        assert m.get("sources"), f"{m['id']} missing GitHub sources"
        low = m["bible"].lower()
        assert "frames-to-video" not in low and "google flow" not in low and "omni flash" not in low
        assert "first" in low and ("last" in low or "final" in low)


def test_every_mood_has_style_and_palette_variety():
    tags = {m for s in _INF_STYLES for m in s["moods"]}
    for tag in tags:
        eligible = [s for s in _INF_STYLES if tag in s["moods"]]
        assert len(eligible) >= 3, f"mood {tag} has only {len(eligible)} styles"
    for tone in ("dark", "light"):
        pool = [p for p in _INF_PALETTES if p["tone"] == tone]
        assert len(pool) >= 5, f"tone {tone} starved: {len(pool)}"


def test_tv_safe_spec_drops_legacy_caps_and_diorama_forcing():
    assert "Structured multi-zone 16:9 broadcast layout" in _TV_SAFE_SPEC
    assert "80%" in _TV_SAFE_SPEC
    assert "2%" in _TV_SAFE_SPEC
    assert "VERBATIM" in _TV_SAFE_SPEC
    assert "no logos" in _TV_SAFE_SPEC.lower()
    assert "<= 3" not in _TV_SAFE_SPEC
    assert "<= 5" not in _TV_SAFE_SPEC
    assert "3D isometric" not in _TV_SAFE_SPEC


# ── mood classification + dual-lane picks & playful gating ──────────────


def test_classify_moods_buckets():
    assert "hard-news" in _classify_moods(
        "Flooding in the south killed three and forced evacuations.")
    assert "business" in _classify_moods(
        "Exports rose and the baht strengthened as tourism revenue climbed.")
    assert "sport" in _classify_moods(
        "The championship final saw the athlete secure the medal.")
    assert "celebration" in _classify_moods(
        "Bangkok celebrates Songkran with a record-breaking festival.")
    assert _classify_moods(
        "The committee will review the schedule next week.") == []


def test_classify_moods_word_boundaries():
    assert "hard-news" not in _classify_moods("They met the deadline for the application.")


def test_pick_inf_look_playful_never_leaks_on_hard_news():
    text = "Flooding in the south killed three and forced 500 evacuations."
    for _ in range(50):
        s_ser, p_ser = pick_inf_look(text, tone="serious")
        s_lit, p_lit = pick_inf_look(text, tone="not-so-serious")
        assert s_ser["tone"] == "serious"
        assert s_lit["tone"] == "not-so-serious"
        assert s_lit["sub_tier"] == "editorial-expressive"  # NEVER playful on hard news!
        assert p_ser["tone"] == s_ser["bg_tone"]
        assert p_lit["tone"] == s_lit["bg_tone"]


def test_pick_inf_look_playful_eligible_on_celebration():
    text = "Bangkok celebrates Songkran festival with a grand opening."
    seen_tiers = {pick_inf_look(text, tone="not-so-serious")[0]["sub_tier"] for _ in range(80)}
    assert "playful" in seen_tiers


def test_pick_inf_look_forced_style_palette_still_rotates():
    s, p = pick_inf_look("Flooding killed three in the south.", forced="die-cut-sticker-sheet")
    assert s["id"] == "die-cut-sticker-sheet"
    assert s["pick_source"] == "forced"
    assert p["tone"] == s["bg_tone"]


def test_pick_inf_look_rotation_reaches_both_layers():
    text = "Exports rose, the baht strengthened and GDP grew on tourism revenue."
    styles, palettes = set(), set()
    for _ in range(60):
        s, p = pick_inf_look(text, tone="serious")
        styles.add(s["id"])
        palettes.add(p["id"])
    assert len(styles) >= 5
    assert len(palettes) >= 3


# ── motion classification + Gemini web app loop prompt ──────────────────


def test_classify_block_kinds_routing():
    assert "stat" in _classify_block_kinds("Revenue rose 12 percent to 1.2 trillion baht.")
    assert "process" in _classify_block_kinds("First apply online. Then wait five days. Finally collect the card.")
    assert "map" in _classify_block_kinds("Flooding hit provinces in the north along the river.")
    assert "photo" in _classify_block_kinds("Footage showed the moment of the crash.")
    assert "type" in _classify_block_kinds("\u201cA historic day,\u201d the PM said.")
    assert _classify_block_kinds("The ministry announced a new initiative.") == []


def test_pick_inf_motion_playful_never_leaks_on_hard_news():
    block = "Flooding hit 12 provinces in the north, forcing 500 evacuations."
    for _ in range(50):
        m_ser = pick_inf_motion(block, ["hard-news"], tone="serious")
        m_lit = pick_inf_motion(block, ["hard-news"], tone="not-so-serious")
        assert m_ser["tone"] == "serious"
        assert m_lit["tone"] == "not-so-serious"
        assert m_lit["sub_tier"] == "editorial-expressive"


def test_pick_inf_motion_kind_never_leaks():
    stat_block = "Tourism revenue rose 12 percent to 1.2 trillion baht in Q3."
    for _ in range(30):
        rec = pick_inf_motion(stat_block, ["business"], tone="serious")
        assert "stat" in rec["kinds"]
        assert _INF_MOTIONS_BY_ID[rec["id"]] is not None


def test_pick_inf_motion_forced_and_fallbacks():
    plain = "The ministry announced a new initiative."
    forced = pick_inf_motion(plain, [], "precision-bar-sweep")
    assert forced["id"] == "precision-bar-sweep" and forced["pick_source"] == "forced"
    unknown = pick_inf_motion(plain, [], "no-such-motion", tone="serious")
    assert unknown["pick_source"] in {"mood", "kind", "general"}
    fallen = pick_inf_motion(plain, [], tone="serious")
    assert fallen["pick_source"] == "general"


def test_loop_prompt_targets_gemini_web_app_and_drops_flow():
    motion = pick_inf_motion("Revenue rose 12 percent.", ["business"], tone="serious")
    txt = _loop_prompt("EVE2026120901 story", "12 percent, 1.2 trillion baht", motion)
    assert "GEMINI WEB APP SINGLE-IMAGE ANIMATION" in txt
    assert "FIRST FRAME and LAST FRAME are IDENTICAL" in txt
    assert motion["bible"] in txt
    assert "12 percent" in txt
    for legacy_term in ("Frames-to-Video", "Google Flow", "Veo 3.1", "Omni Flash", "ffmpeg"):
        assert legacy_term not in txt, f"legacy term leaked: {legacy_term}"


# ── generate_infographics (dual-option 4-prompt pack) ───────────────────


@pytest.mark.anyio
async def test_generate_infographics_emits_4_prompts_per_block(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    import app.newsroom.newsroom as newsroom_mod
    monkeypatch.setattr(newsroom_mod.random, "choice", lambda seq: seq[0])

    script_text = (
        "EVE2026120901\n"
        "Anchor lede.\n\n"
        "[inf]\n"
        "Thailand welcomed 15 million tourists in 2026, generating 1.2 trillion baht.\n"
        "[inf/]\n\n"
        "Closing remarks."
    )

    async def zai_echo(user_prompt, system=None, **kw):
        locked = system.split("LOCKED to '")[1].split("'")[0]
        return json.dumps([{"style": locked, "brief": f"{locked} custom prompt with 15 million tourists"}])

    with patch("app.newsroom.newsroom._run", new_callable=AsyncMock) as mock_run, \
         patch("app.newsroom.newsroom._script", new_callable=AsyncMock) as mock_script, \
         patch("app.newsroom.newsroom.zai.zai_message", side_effect=zai_echo):
        res = await generate_infographics(script_text, "auto", "auto")

    mock_run.assert_not_called()
    mock_script.assert_not_called()
    assert res["slug"] == "EVE2026120901"
    assert res["blocks"] == 1
    assert res["errors"] == []

    # Both looks present with tone-matched palettes
    s_look = res["looks"]["serious"]
    l_look = res["looks"]["lighter"]
    assert s_look["style"]["tone"] == "serious"
    assert l_look["style"]["tone"] == "not-so-serious"
    assert s_look["palette"]["tone"] == s_look["style"]["bg_tone"]
    assert l_look["palette"]["tone"] == l_look["style"]["bg_tone"]

    # 4 self-contained prompts per block
    f0 = res["files"][0]
    assert s_look["style"]["id"] in f0["serious_still_prompt"]
    assert l_look["style"]["id"] in f0["lighter_still_prompt"]
    assert "GEMINI WEB APP SINGLE-IMAGE ANIMATION" in f0["serious_motion_prompt"]
    assert "GEMINI WEB APP SINGLE-IMAGE ANIMATION" in f0["lighter_motion_prompt"]
    assert f0["serious_motion"]["tone"] == "serious"
    assert f0["lighter_motion"]["tone"] == "not-so-serious"

    # Single .md file written with all 4 sections
    out_dir = Path(res["dir"])
    assert [p.name for p in out_dir.iterdir()] == ["EVE2026120901-infographics.md"]
    md_text = Path(res["md"]["path"]).read_text(encoding="utf-8")
    assert "### 1. Serious Still Prompt" in md_text
    assert "### 2. Lighter Still Prompt" in md_text
    assert "### 3. Serious Motion Prompt" in md_text
    assert "### 4. Lighter Motion Prompt" in md_text
    assert "Frames-to-Video" not in md_text


@pytest.mark.anyio
async def test_generate_infographics_no_blocks_raises_400():
    with pytest.raises(HTTPException) as exc_info:
        await generate_infographics("Script text without infographic markers.")
    assert exc_info.value.status_code == 400


@pytest.mark.anyio
async def test_generate_infographics_forced_lighter_style_keeps_serious_auto(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    script_text = "EVE2026120902\n[inf]\nFlooding killed three, 500 evacuated.\n[inf/]"

    with patch("app.newsroom.newsroom.zai.zai_message", new_callable=AsyncMock) as mock_zai:
        mock_zai.return_value = ""  # deterministic template fallback
        res = await generate_infographics(script_text, "die-cut-sticker-sheet", "sticker-pop-bob")

    assert res["looks"]["lighter"]["style"]["id"] == "die-cut-sticker-sheet"
    assert res["looks"]["lighter"]["style"]["pick_source"] == "forced"
    assert res["looks"]["serious"]["style"]["tone"] == "serious"
    assert res["looks"]["serious"]["style"]["pick_source"] == "mood"
    assert res["style"]["id"] == "die-cut-sticker-sheet"  # primary reflects forced lane
    assert res["files"][0]["lighter_motion"]["id"] == "sticker-pop-bob"
    assert res["files"][0]["lighter_motion"]["pick_source"] == "forced"
    assert res["files"][0]["serious_motion"]["tone"] == "serious"


@pytest.mark.anyio
async def test_generate_infographics_same_looks_across_blocks(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    script_text = (
        "EVE2026120903\n"
        "[inf]\nBlock one with 100 baht revenue.\n[inf/]\n"
        "[inf]\nBlock two with 200 visitors.\n[inf/]"
    )

    async def zai_echoes_lock(user_prompt, system=None, **kw):
        locked = system.split("LOCKED to '")[1].split("'")[0]
        pal_part = system.split("PALETTE (LOCKED): ")[1]
        accent = pal_part.split("accent ")[1].split(",")[0]
        return json.dumps([
            {"style": locked, "brief": f"{locked} brief {i} accent {accent}"}
            for i in (1, 2)
        ])

    with patch("app.newsroom.newsroom.zai.zai_message", side_effect=zai_echoes_lock):
        res = await generate_infographics(script_text, "auto", "auto")

    assert res["blocks"] == 2
    assert len(res["files"]) == 2
    s_acc = res["looks"]["serious"]["palette"]["accent"]
    l_acc = res["looks"]["lighter"]["palette"]["accent"]
    assert s_acc in res["files"][0]["serious_still_prompt"]
    assert s_acc in res["files"][1]["serious_still_prompt"]
    assert l_acc in res["files"][0]["lighter_still_prompt"]
    assert l_acc in res["files"][1]["lighter_still_prompt"]


@pytest.mark.anyio
async def test_generate_infographics_never_raises_past_step1(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    script = "EVE123\n\n[inf]\nThailand saw 15 million visitors.\n[inf/]\n"

    with patch("app.newsroom.newsroom.zai.zai_message", new_callable=AsyncMock) as mz, \
         patch.object(Path, "write_text", side_effect=OSError("disk full")):
        mz.return_value = "[]"
        res = await generate_infographics(script, "auto")
    assert res["errors"] and "disk full" in res["errors"][0]
    assert res["md"]["content"]


# ── Routes & Confinement ────────────────────────────────────────────────


def test_api_newsroom_infographic_catalog_route():
    client = TestClient(app)
    r = client.get("/api/newsroom/infographic/catalog")
    assert r.status_code == 200
    data = r.json()
    assert len(data["styles"]) == 60
    assert len(data["motions"]) == 60
    assert sum(1 for s in data["styles"] if s["sub_tier"] == "serious") == 36
    assert sum(1 for s in data["styles"] if s["sub_tier"] == "editorial-expressive") == 14
    assert sum(1 for s in data["styles"] if s["sub_tier"] == "playful") == 10


def test_api_newsroom_infographic_generate_route():
    with patch("app.newsroom.newsroom.generate_infographics", new_callable=AsyncMock) as mock_gen:
        mock_gen.return_value = {
            "slug": "EVE123",
            "dir": "/tmp/test",
            "blocks": 1,
            "md": {
                "path": "/tmp/test/EVE123-infographics.md",
                "filename": "EVE123-infographics.md",
                "rel_path": "EVE123/EVE123-infographics.md",
                "content": "# Newsroom Infographics - EVE123\n",
            },
            "files": [],
            "errors": [],
            "warnings": [],
        }
        client = TestClient(app)
        resp = client.post(
            "/api/newsroom/infographic/generate",
            json={"text": "[inf]\nTest\n[inf/]", "style": "auto", "motion": "auto"},
        )
        assert resp.status_code == 200
        assert resp.json()["slug"] == "EVE123"


def test_api_newsroom_infographic_file_confinement(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    out_base = tmp_path / "Downloads" / "Newsroom Infographics" / "EVE123"
    out_base.mkdir(parents=True, exist_ok=True)
    test_png = out_base / "EVE123-inf1.png"
    Image.new("RGB", (100, 100), color=(255, 255, 255)).save(test_png)
    test_md = out_base / "EVE123-infographics.md"
    test_md.write_text("# EVE123\n", encoding="utf-8")

    client = TestClient(app)
    assert client.get("/api/newsroom/infographic/file?f=../../etc/passwd").status_code == 403
    assert client.get("/api/newsroom/infographic/file?f=EVE123/evil.py").status_code == 403
    assert client.get("/api/newsroom/infographic/file?f=EVE123/missing.md").status_code == 404

    r = client.get("/api/newsroom/infographic/file?f=EVE123/EVE123-infographics.md")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/markdown")
    assert "# EVE123" in r.text

    r = client.get("/api/newsroom/infographic/file?f=EVE123/EVE123-inf1.png")
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/png"
