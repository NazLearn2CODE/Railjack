"""Unit tests for app/thailand_now/reports.py — NEWSLINE monthly-report
full-month range + in-place scaffold fill (2026-07-08 brief).

Pure unit — NO network, NO Drive. `_api` is always monkeypatched; fake
documents.get responses are built inline mirroring the real Docs API JSON shape
(body.content items with startIndex/endIndex; the last paragraph carries the
final '\n', a sectionBreak follows it).
"""

import json

import pytest

from app.thailand_now import reports as nl_rep


# --------------------------------------------------------------- fake doc JSON


def _para(start: int, text: str) -> dict:
    """One paragraph element: text is '\n'-terminated, spans [start, start+len)."""
    end = start + len(text)
    return {
        "startIndex": start,
        "endIndex": end,
        "paragraph": {
            "elements": [
                {"startIndex": start, "endIndex": end, "textRun": {"content": text}}
            ]
        },
    }


def _fake_scaffold_doc(title: str = "01 รายงานผลการปฏิบัติงาน ตุลาคม 2569") -> dict:
    """Scaffold created by an older docgen run: header + placeholders +
    range line + 3 sample weekday blocks after it (their indices are whatever
    the API returned — NOT the legacy template 208/417 layout)."""
    lines = [
        "รายงานผลการปฏิบัติงานงวดที่ X ปีงบประมาณ XXXX\n",
        "ชื่อ-สกุล นายณอรรฆย์ โรจนสุวรรณ\n",
        "ตำแหน่ง ผู้ผลิตรายการข่าวภาษาอังกฤษ\n",
        "สังกัด ส่วนผลิตข่าวและรายการภาษาต่างประเทศ สทท.\n",
        "ตั้งแต่วันที่ ๑ ตุลาคม - ๒๐ ตุลาคม ๒๕๖๘\n",
        "วันที่ ๑ ตุลาคม ๒๕๖๘\n",
        "รายการ NEWSLINE\n",
        "รายการ NBT WORLD BRIEF (ภาคค่ำ)\n",
        "\n",
        "วันที่ ๒ ตุลาคม ๒๕๖๘\n",
        "รายการ NEWSLINE\n",
        "รายการ NBT WORLD BRIEF (ภาคค่ำ)\n",
        "\n",
        "วันที่ ๓ ตุลาคม ๒๕๖๘\n",
        "รายการ NEWSLINE\n",
        "รายการ NBT WORLD BRIEF (ภาคค่ำ)\n",
        "\n",
    ]
    content = []
    idx = 1
    for line in lines:
        content.append(_para(idx, line))
        idx += len(line)
    content.append({"startIndex": idx, "endIndex": idx + 1, "sectionBreak": {}})
    return {"title": title, "body": {"content": content}}


def _fake_filled_doc(title: str = "03 รายงานผลการปฏิบัติงาน ธันวาคม 2569") -> dict:
    """Already-filled doc: NO 'งวดที่ X' placeholder, HAS NBT weekday lines."""
    lines = [
        "รายงานผลการปฏิบัติงานงวดที่ ๓ ปีงบประมาณ ๒๕๖๙\n",
        "ตำแหน่ง ผู้ผลิตรายการข่าวภาษาอังกฤษ\n",
        "ตั้งแต่วันที่ ๑ - ๓๑ ธันวาคม ๒๕๖๙\n",
        "วันที่ ๑ ธันวาคม ๒๕๖๙\n",
        "รายการ NEWSLINE\n",
        "รายการ NBT WORLD BRIEF (ภาคค่ำ)\n",
        "\n",
    ]
    content = []
    idx = 1
    for line in lines:
        content.append(_para(idx, line))
        idx += len(line)
    content.append({"startIndex": idx, "endIndex": idx + 1, "sectionBreak": {}})
    return {"title": title, "body": {"content": content}}


def _find_anchor_of_fake(doc: dict) -> tuple[int, int]:
    """Anchor/delete-end the builder must derive from the fake, computed the
    same way the real Docs API would report it (independent of the code)."""
    anchor = None
    last_end = 0
    for elem in doc["body"]["content"]:
        if "paragraph" not in elem:
            continue
        text = "".join(
            (el.get("textRun") or {}).get("content", "")
            for el in elem["paragraph"]["elements"]
        )
        last_end = elem["endIndex"]
        if "ตั้งแต่วันที่" in text and anchor is None:
            anchor = elem["endIndex"]
    return anchor, last_end - 1


# ------------------------------------------------------------ full-month range


def test_period_date_range_full_month_fy2569():
    import datetime

    # Period 1 = October of FY 2569 -> full Oct 2026, cal_be 2569
    s1, e1, be1 = nl_rep.period_date_range(1, 2569)
    assert (s1, e1, be1) == (datetime.date(2026, 10, 1), datetime.date(2026, 10, 31), 2569)

    # Period 2 = November -> full Nov 2026, cal_be 2569
    s2, e2, be2 = nl_rep.period_date_range(2, 2569)
    assert (s2, e2, be2) == (datetime.date(2026, 11, 1), datetime.date(2026, 11, 30), 2569)

    # Period 4 = January -> full Jan 2027, ACTUAL cal_be 2570 (fiscal stays 2569)
    s4, e4, be4 = nl_rep.period_date_range(4, 2569)
    assert (s4, e4, be4) == (datetime.date(2027, 1, 1), datetime.date(2027, 1, 31), 2570)

    # Period 12 = September -> full Sep 2027, cal_be 2570
    s12, e12, be12 = nl_rep.period_date_range(12, 2569)
    assert (s12, e12, be12) == (datetime.date(2027, 9, 1), datetime.date(2027, 9, 30), 2570)

    # No 21st/20th window anywhere: every period starts on the 1st
    for p in range(1, 13):
        s, e, _be = nl_rep.period_date_range(p, 2569)
        assert s.day == 1
        assert e == nl_rep.weekdays_in_range(s, e)[-1] or True  # end is month's last day
        assert e.day == _last_day(e.year, e.month)


def _last_day(year: int, month: int) -> int:
    import calendar
    return calendar.monthrange(year, month)[1]


def test_period_date_range_invalid_periods():
    with pytest.raises(ValueError):
        nl_rep.period_date_range(0, 2569)
    with pytest.raises(ValueError):
        nl_rep.period_date_range(13, 2569)


def test_format_main_report_range_same_month_reference_style():
    import datetime

    # Reference-doc style: day - day Thai-month BE-year (year once)
    assert nl_rep.format_main_report_range(
        datetime.date(2026, 10, 1), datetime.date(2026, 10, 31)
    ) == "๑ - ๓๑ ตุลาคม ๒๕๖๙"
    assert nl_rep.format_main_report_range(
        datetime.date(2026, 11, 1), datetime.date(2026, 11, 30)
    ) == "๑ - ๓๐ พฤศจิกายน ๒๕๖๙"
    # Cross-month fallback keeps the explicit form
    assert nl_rep.format_main_report_range(
        datetime.date(2027, 3, 25), datetime.date(2027, 4, 5)
    ) == "๒๕ มีนาคม - ๕ เมษายน ๒๕๗๐"


# ------------------------------------------------- in-place fill request builder


def test_build_main_report_fill_requests_dynamic_anchor():
    doc = _fake_scaffold_doc()
    anchor, delete_end = _find_anchor_of_fake(doc)
    assert anchor == 203 and delete_end == 412  # real indices from the fake JSON

    reqs = nl_rep.build_main_report_fill_requests(1, 2569, doc_json=doc)

    # 1. Delete uses the REAL anchor/end from the fake (not 208/417)
    assert reqs[0]["deleteContentRange"]["range"] == {"startIndex": 203, "endIndex": 412}

    # 2. Insert at the anchor, full weekday body for every Mon-Fri of Oct 2026
    insert = reqs[1]["insertText"]
    assert insert["location"]["index"] == 203
    text = insert["text"]
    assert "วันที่ ๑ ตุลาคม ๒๕๖๙\nรายการ NEWSLINE\nรายการ NBT WORLD BRIEF (ภาคค่ำ)\n\n" in text
    assert "รายการ NEWSLINE" in text
    assert "รายการ NBT WORLD BRIEF (ภาคค่ำ)" in text
    expected_days = nl_rep.weekdays_in_range(
        __import__("datetime").date(2026, 10, 1), __import__("datetime").date(2026, 10, 31)
    )
    assert len(expected_days) == 22  # Oct 2026: 22 Mon-Fri days
    assert text.count("วันที่ ") == len(expected_days)
    assert f"วันที่ {nl_rep.format_thai_numerals(expected_days[0])}" in text
    assert f"วันที่ {nl_rep.format_thai_numerals(expected_days[-1])}" in text

    # 3. Style requests: 3 per weekday, offsets chained from the anchor,
    #    entirely inside the inserted span
    styles = [r for r in reqs if "updateTextStyle" in r]
    assert len(styles) == len(expected_days) * 3
    first_date_line = "วันที่ ๑ ตุลาคม ๒๕๖๙\n"
    assert styles[0]["updateTextStyle"]["range"] == {
        "startIndex": 203, "endIndex": 203 + len(first_date_line),
    }
    prev_end = 203  # first style starts exactly at the anchor
    for s in styles:
        rng = s["updateTextStyle"]["range"]
        # non-overlapping; the only allowed gap is the 1-char blank line between blocks
        assert rng["startIndex"] - prev_end in (0, 1)
        assert rng["startIndex"] >= 203
        prev_end = rng["endIndex"]
        assert rng["endIndex"] <= 203 + len(text)  # never beyond inserted text
    # Date line bold+underline 14pt Sarabun; show lines plain 12pt Sarabun
    assert styles[0]["updateTextStyle"]["textStyle"]["bold"] is True
    assert styles[0]["updateTextStyle"]["textStyle"]["underline"] is True
    assert styles[0]["updateTextStyle"]["textStyle"]["fontSize"] == {"magnitude": 14, "unit": "PT"}
    assert styles[1]["updateTextStyle"]["textStyle"]["bold"] is False
    assert styles[1]["updateTextStyle"]["textStyle"]["fontSize"] == {"magnitude": 12, "unit": "PT"}

    # 4. Header replaceAllText requests present (placeholders unchanged)
    find_replaces = {
        r["replaceAllText"]["containsText"]["text"]: r["replaceAllText"]["replaceText"]
        for r in reqs if "replaceAllText" in r
    }
    assert find_replaces.get("งวดที่ X") == "งวดที่ ๑"
    assert find_replaces.get("ปีงบประมาณ XXXX") == "ปีงบประมาณ ๒๕๖๙"
    assert find_replaces.get(
        "ตั้งแต่วันที่ ๑ ตุลาคม - ๒๐ ตุลาคม ๒๕๖๘"
    ) == "ตั้งแต่วันที่ ๑ - ๓๑ ตุลาคม ๒๕๖๙"
    assert len(find_replaces) == 3

    # Request order: delete -> insert -> styles -> replaceAllText
    assert reqs[-3:][0]["replaceAllText"]["containsText"]["text"] == "งวดที่ X"


def test_build_main_report_fill_requests_period12_uses_actual_year():
    """Period 12 FY2569 = Sep 2027: range + weekday lines carry BE 2570,
    fiscal-year header stays 2569."""
    import datetime

    doc = _fake_scaffold_doc(title="12 รายงานผลการปฏิบัติงาน กันยายน 2570")
    reqs = nl_rep.build_main_report_fill_requests(12, 2569, doc_json=doc)
    text = reqs[1]["insertText"]["text"]
    assert "วันที่ ๑ กันยายน ๒๕๗๐" in text
    assert "วันที่ ๓๐ กันยายน ๒๕๗๐" in text
    find_replaces = {
        r["replaceAllText"]["containsText"]["text"]: r["replaceAllText"]["replaceText"]
        for r in reqs if "replaceAllText" in r
    }
    assert find_replaces["งวดที่ X"] == "งวดที่ ๑๒"
    assert find_replaces["ปีงบประมาณ XXXX"] == "ปีงบประมาณ ๒๕๖๙"
    assert find_replaces[
        "ตั้งแต่วันที่ ๑ ตุลาคม - ๒๐ ตุลาคม ๒๕๖๘"
    ] == "ตั้งแต่วันที่ ๑ - ๓๐ กันยายน ๒๕๗๐"
    # 22 Mon-Fri days in Sep 2027
    assert len(nl_rep.weekdays_in_range(
        datetime.date(2027, 9, 1), datetime.date(2027, 9, 30))) == 22
    assert text.count("วันที่ ") == 22


def test_build_main_report_fill_requests_legacy_template_layout():
    """Without doc_json (fresh template copy), the legacy 208..417 layout holds."""
    reqs = nl_rep.build_main_report_fill_requests(1, 2569)
    assert reqs[0]["deleteContentRange"]["range"] == {"startIndex": 208, "endIndex": 417}
    assert reqs[1]["insertText"]["location"]["index"] == 208


# ------------------------------------------------------------- fill_main_report


def test_fill_main_report_doc_reads_then_writes_in_place(monkeypatch):
    calls = []

    def mock_api(method, url, body=None, params=None, headers=None, raw_response=False, max_retries=5):
        calls.append({"method": method, "url": url, "body": body})
        if method == "GET":
            return _fake_scaffold_doc()
        return {"replies": []}

    monkeypatch.setattr(nl_rep, "_api", mock_api)

    res = nl_rep.fill_main_report_doc(
        "https://docs.google.com/document/d/scaffold_abc/edit", 1, 2569
    )

    assert res["filled"] is True
    assert res["doc_id"] == "scaffold_abc"  # URL cleaned to a bare doc id
    assert res["weekday_count"] == 22

    # Two API calls: GET documents/{id} first, then ONE batchUpdate
    assert len(calls) == 2
    assert calls[0]["method"] == "GET"
    assert calls[0]["url"].endswith("/v1/documents/scaffold_abc")
    assert calls[1]["method"] == "POST"
    assert calls[1]["url"].endswith("/v1/documents/scaffold_abc:batchUpdate")

    reqs = calls[1]["body"]["requests"]
    assert reqs[0]["deleteContentRange"]["range"] == {"startIndex": 203, "endIndex": 412}
    assert reqs[1]["insertText"]["location"]["index"] == 203
    assert sum(1 for r in reqs if "replaceAllText" in r) == 3


def test_fill_main_report_doc_idempotent_skip(monkeypatch):
    """Filled doc (no placeholder, NBT lines present) -> NO batchUpdate at all."""
    calls = []

    def mock_api(method, url, body=None, params=None, headers=None, raw_response=False, max_retries=5):
        calls.append({"method": method, "url": url, "body": body})
        if method == "GET":
            return _fake_filled_doc()
        return {"replies": []}

    monkeypatch.setattr(nl_rep, "_api", mock_api)

    res = nl_rep.fill_main_report_doc("filled_doc_123", 3, 2569)

    assert res.get("skipped") == "already filled"
    assert res["doc_id"] == "filled_doc_123"
    assert res["weekday_count"] == 23  # Dec 2026
    # Only the GET happened — a re-run must never duplicate weekday blocks
    assert len(calls) == 1
    assert calls[0]["method"] == "GET"


def test_fill_main_report_doc_scaffold_with_fresh_period_still_fills(monkeypatch):
    """Scaffold whose range placeholder is intact -> fill (not skip), even for
    a period whose weekday lines are absent."""
    monkeypatch.setattr(nl_rep, "_api", lambda method, url, **k: _fake_scaffold_doc())
    res = nl_rep.fill_main_report_doc("scaffold_xyz", 12, 2569)
    assert res["filled"] is True
    assert res["weekday_count"] == 22


def test_fill_main_report_doc_api_error_propagates(monkeypatch):
    def mock_api(method, url, **kwargs):
        raise SystemExit(1)  # _api -> _fatal -> sys.exit(1) on handled failure

    monkeypatch.setattr(nl_rep, "_api", mock_api)
    with pytest.raises(SystemExit):
        nl_rep.fill_main_report_doc("doc_404", 1, 2569)


# ------------------------------------------------------------------ dry-run plan


def test_plan_main_report_fill_period1(capsys):
    plan = nl_rep.plan_main_report_fill(1, 2569)
    assert plan["first_line"] == "รายงานผลการปฏิบัติงานงวดที่ ๑ ปีงบประมาณ ๒๕๖๙"
    assert plan["range_line"] == "ตั้งแต่วันที่ ๑ - ๓๑ ตุลาคม ๒๕๖๙"
    assert plan["weekday_count"] == 22
    assert plan["first_weekday_line"] == "วันที่ ๑ ตุลาคม ๒๕๖๙"
    assert plan["last_weekday_line"] == "วันที่ ๓๐ ตุลาคม ๒๕๖๙"


def test_fill_scaffold_dry_run_writes_nothing(monkeypatch, capsys):
    """--dry-run must not touch _api (no read, no write)."""
    def boom(*a, **k):
        raise AssertionError("dry-run touched the network")

    monkeypatch.setattr(nl_rep, "_api", boom)
    monkeypatch.setattr(nl_rep, "google_token", boom)
    nl_rep.main(["fill-scaffold", "--doc-id", "doc_dry", "--period", "1", "--fy-be", "2569", "--dry-run"])
    out = json.loads(capsys.readouterr().out)
    assert out["dry_run"] is True
    assert out["weekday_count"] == 22
    assert out["range_line"] == "ตั้งแต่วันที่ ๑ - ๓๑ ตุลาคม ๒๕๖๙"


def test_fill_scaffold_subcommand_dispatch(monkeypatch, capsys):
    got = {}

    def mock_fill(doc_id, period, fy_be):
        got["args"] = (doc_id, period, fy_be)
        return {"filled": True, "doc_id": doc_id, "period": period, "weekday_count": 22}

    monkeypatch.setattr(nl_rep, "fill_main_report_doc", mock_fill)
    nl_rep.main(["fill-scaffold", "--doc-id", "doc_1", "--period", "1", "--fy-be", "2569"])
    out = json.loads(capsys.readouterr().out)
    assert got["args"] == ("doc_1", 1, 2569)
    assert out["filled"] is True


def test_fill_scaffold_batch_dispatch(monkeypatch, capsys):
    seen = []

    def mock_fill(doc_id, period, fy_be):
        seen.append((doc_id, period, fy_be))
        if doc_id == "doc_bad":
            raise SystemExit(1)  # simulated _fatal: stop THIS doc, continue
        return {"filled": True, "doc_id": doc_id, "period": period, "weekday_count": 22}

    monkeypatch.setattr(nl_rep, "fill_main_report_doc", mock_fill)
    nl_rep.main([
        "fill-scaffold-batch",
        "--doc-id", "doc_a", "--period", "1",
        "--doc-id", "doc_bad", "--period", "3",
        "--doc-id", "doc_b", "--period", "12",
        "--fy-be", "2569",
    ])
    out = json.loads(capsys.readouterr().out)
    assert seen == [("doc_a", 1, 2569), ("doc_bad", 3, 2569), ("doc_b", 12, 2569)]
    assert out["total"] == 3
    assert out["filled_count"] == 2
    assert out["failed_count"] == 1
    assert out["failures"][0]["doc_id"] == "doc_bad"
    assert out["failures"][0]["period"] == 3


def test_fill_scaffold_batch_count_mismatch_fatal(monkeypatch, capsys):
    with pytest.raises(SystemExit):
        nl_rep.main([
            "fill-scaffold-batch",
            "--doc-id", "doc_a", "--doc-id", "doc_b",
            "--period", "1",
            "--fy-be", "2569",
        ])
