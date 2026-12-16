"""Three.js prompt + [inf/<runtime>] closers — ported from Somatic 7e4bf3d/5d1f7b6."""
import pytest
from fastapi import HTTPException

from app.newsroom import newsroom as n

SCRIPT = (
    "EVE20261216X head\n"
    "[inf] GDP grew 2.5% in 2026, up from 1.9% in 2025. [inf/50 secs]\n"
    "[inf]Minister said reform matters.[inf/]\n"
    "[inf]bad[inf/7.3 sec]\n"
    "[inf]two minutes[inf/2mins]"
)


@pytest.mark.parametrize("marker,secs,frames", [
    ("[inf/]", "120", 3000), ("[inf/2mins]", "120", 3000), ("[inf/2 mins]", "120", 3000),
    ("[inf/2min]", "120", 3000), ("[inf/50secs]", "50", 1250), ("[inf/50 sec]", "50", 1250),
    ("[inf/0.2 sec]", None, None),
])
def test_runtime_markers(marker, secs, frames):
    rt = n._parse_inf_runtime(marker)
    if secs is None:
        assert rt["error"]  # 0.2 s < 1 s minimum
    else:
        assert (rt["seconds"], rt["frames"], rt["error"]) == (secs, frames, None)


@pytest.mark.parametrize("marker", ["[inf/7.3 sec]", "[inf/0 secs]", "[inf/601 sec]", "[inf/2 hours]", "[inf/" + "9" * 30 + "]"])
def test_invalid_runtime_errors(marker):
    assert n._parse_inf_runtime(marker)["error"]


def test_mixed_blocks_and_legacy_shape():
    timed, _ = n.parse_inf_blocks_timed(SCRIPT)
    assert [b["runtime"]["error"] is None for b in timed] == [True, True, False, True]
    blocks, _ = n.parse_inf_blocks(SCRIPT)
    assert blocks[2] == "bad" and len(blocks) == 4
    assert [w["block"] for w in n.inf_runtime_warnings(timed)] == [3]


def test_strip_removes_runtime_closers():
    out = n._strip_inf(SCRIPT)
    assert "[inf" not in out and "two minutes" in out


def test_prompt_invalid_block_only():
    with pytest.raises(HTTPException) as e:
        n.build_threejs_prompt(SCRIPT, 3)
    assert e.value.status_code == 422
    assert n.build_threejs_prompt(SCRIPT, 4)["runtime"]["frames"] == 3000


def test_prompt_seeded_tone_random_and_contract():
    r = n.build_threejs_prompt(SCRIPT, 1)
    assert r == n.build_threejs_prompt(SCRIPT, 1)  # deterministic
    assert r["seed"] == len("GDP grew 2.5% in 2026, up from 1.9% in 2025.")
    assert r["style"]["id"] in {s["id"] for s in n._THREEJS_STYLES_BY_LOOK["serious"]}
    lr = n.build_threejs_prompt(SCRIPT, 1, "lighter")
    assert lr["style"]["id"] in {s["id"] for s in n._THREEJS_STYLES_BY_LOOK["lighter"]}
    c = r["content"]
    assert "1920x1080" in c and "exactly 50 s = 1250 frames" in c and "0 … 1249" in c
    assert "GDP grew 2.5%" in c and r["model"]["status"] == "no_model"


def test_custom_motion_unvalidated_and_fenced():
    r = n.build_threejs_prompt(SCRIPT, 2, motion="spin\x00 the ```dial```")
    assert r["motion"]["validated"] is False and "\x00" not in r["content"]
    with pytest.raises(HTTPException):
        n.build_threejs_prompt(SCRIPT, 9)
    with pytest.raises(HTTPException):
        n.build_threejs_prompt(SCRIPT, 1, look="loud")
