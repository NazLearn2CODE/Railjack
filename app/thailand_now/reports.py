#!/usr/bin/env python3
"""NEWSLINE Reports — monthly NBT contractor work-report docs generator.

Generates Naz's monthly NBT contractor work-report docs from a period no. and date range:
  - (A) Cover doc: Duplicated from template 1vqhrBRUUgbDSX9PoNBaRWDr6mqPSSgU7,
        dates rendered in western numerals (D <Thai-month> <BE-year>), QR code preserved.
  - (C) Log doc: Duplicated from template 1FFRqsOV8XdgDPAlM0u0Vyzak8LyN71bc,
        header filled with period & fiscal year, body with one row per weekday Mon-Fri
        in the range formatted with Thai numerals (e.g. ๑ ตุลาคม ๒๕๖๘  รายการ NEWSLINE).

Both docs are saved into the fiscal-year folder inside destination folder
1aregEEnnZPm2JhP2_-S0X03f8a-5ViuN. Idempotent per (period, FY).

House style (mirrors radio.py + newsline.py + nl_append.py): stdlib only
(urllib/json/argparse/calendar/datetime/zipfile/xml/io), one compact JSON object
to stdout, and {"_fatal": ...} + exit 1 on handled failure — app/newsroom.py turns
_fatal into a clean HTTP 400.
"""

from __future__ import annotations

import random
import time

import argparse
import calendar
import copy
import datetime
import io
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

try:
    from _oauth_err import token_error
except ImportError:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    try:
        from _oauth_err import token_error
    except ImportError:
        def token_error(e: Exception | dict) -> str:
            return f"OAuth token error: {e}"

# --- binding contract (NEWSLINE-REPORTS-BRIEF.md) ------------------------
DEST_ROOT_FOLDER = "1aregEEnnZPm2JhP2_-S0X03f8a-5ViuN"  # "ส่งงาน NEWLINE (Producer)"
TEMPLATE_COVER = "1kxM-xzgbDWBxqott2pMUTZwhxvhFN-89IfmBAKkGxng"
TEMPLATE_LOG = "1RryObHlaO7x5uWU2Fuhn60EczWA5TzchvjgQ133Bu1w"
TEMPLATE_RUNDOWN = "15T7kZZqmlGKHkvhysbzVA79PH_PcEB1weu10zR1ygSM"

DEFAULT_TOKEN = Path.home() / ".config" / "railjack" / "google_token.json"
TOKEN_PATH = Path(os.environ.get("NEWSLINE_REPORTS_TOKEN_PATH",
                                os.environ.get("NEWSLINE_TOKEN_PATH", str(DEFAULT_TOKEN))))
DRIVE = "https://www.googleapis.com/drive/v3/files"
UPLOAD_DRIVE = "https://www.googleapis.com/upload/drive/v3/files"

THAI_MONTHS = [
    "มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน",
    "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม"
]
ENGLISH_MONTHS = [
    "JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE",
    "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"
]
MONTH_MAP_EN = {m: i + 1 for i, m in enumerate(ENGLISH_MONTHS)}
MONTH_MAP_TH = {m: i + 1 for i, m in enumerate(THAI_MONTHS)}
THAI_DIGITS = str.maketrans("0123456789", "๐๑๒๓๔๕๖๗๘๙")

XML_NS = {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "w14": "http://schemas.microsoft.com/office/word/2010/wordml",
}
ET.register_namespace("w", "http://schemas.openxmlformats.org/wordprocessingml/2006/main")
ET.register_namespace("w14", "http://schemas.microsoft.com/office/word/2010/wordml")

_TOKEN: str | None = None  # module-level cache: refresh the token once per run


def _fatal(msg: str):
    """Handled failure: print the contract payload and exit 1."""
    print(json.dumps({"_fatal": msg}))
    sys.exit(1)


def google_token() -> str:
    """Load + refresh the railjack Google OAuth token (cached per run).
    Never prints or logs the token."""
    global _TOKEN
    if _TOKEN:
        return _TOKEN
    if not TOKEN_PATH.exists():
        _fatal("railjack Google token not found — run `python3 -m app.thailand_now.auth` once")
    d = json.loads(TOKEN_PATH.read_text(encoding="utf-8"))
    body = urllib.parse.urlencode({
        "client_id": d["client_id"], "client_secret": d["client_secret"],
        "refresh_token": d["refresh_token"], "grant_type": "refresh_token",
    })
    req = urllib.request.Request(
        d["token_uri"], data=body.encode(), method="POST",
        headers={"content-type": "application/x-www-form-urlencoded"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            resp = json.loads(r.read())
    except Exception as e:
        _fatal(token_error(e))
    if "access_token" not in resp:
        _fatal(token_error(resp))
    _TOKEN = resp["access_token"]
    return _TOKEN  # type: ignore[return-value]


def _api(method: str, url: str, body=None, params=None, headers=None, raw_response: bool = False, max_retries: int = 5):
    """Drive REST helper (stdlib urllib): JSON in, JSON/bytes out with 429/5xx retry backoff."""
    full_url = url
    if params:
        full_url += ("&" if "?" in full_url else "?") + urllib.parse.urlencode(params)
    data = None
    h = {
        "Authorization": f"Bearer {google_token()}",
    }
    if headers:
        h.update(headers)
    if body is not None:
        if isinstance(body, (bytes, bytearray)):
            data = body
        else:
            data = json.dumps(body).encode("utf-8")
            if "Content-Type" not in h:
                h["Content-Type"] = "application/json"

    backoff = 2.0
    for attempt in range(max_retries + 1):
        req = urllib.request.Request(full_url, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=90) as r:
                raw = r.read()
            if raw_response:
                return raw
            return json.loads(raw.decode("utf-8")) if raw else {}
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode(errors="replace")[:200]
            except Exception:
                pass
            if (e.code == 429 or 500 <= e.code < 600) and attempt < max_retries:
                retry_after = e.headers.get("Retry-After") if hasattr(e, "headers") else None
                if retry_after and str(retry_after).isdigit():
                    sleep_time = float(retry_after) + 0.5
                else:
                    sleep_time = backoff + random.uniform(0.1, 0.5)
                    backoff *= 2.0
                sys.stderr.write(f"Google API {method} returned {e.code}. Retrying in {sleep_time:.1f}s (attempt {attempt + 1}/{max_retries})...\n")
                sys.stderr.flush()
                time.sleep(sleep_time)
                h["Authorization"] = f"Bearer {google_token()}"
                continue
            _fatal(f"Drive {method} failed: {e.code} {e.reason} {detail}".strip())
        except Exception as e:
            if attempt < max_retries:
                time.sleep(backoff)
                backoff *= 2.0
                continue
            _fatal(f"Drive {method} failed: {e}")


# --- Thai date formatting helpers ----------------------------------------


def to_thai_digits(s: int | str) -> str:
    """Convert western digits 0-9 to Thai numerals ๐-๙."""
    return str(s).translate(THAI_DIGITS)


def be_year(ce_year: int) -> int:
    """CE year to Buddhist Era (BE) year: CE + 543."""
    return ce_year + 543


def fy_be(ce_year: int, month: int) -> int:
    """Derive Fiscal Year (BE) from CE year and month (Thai FY starts Oct 1).
    FY_BE = CE_year + 543 + (1 if month >= 10 else 0)"""
    return ce_year + 543 + (1 if month >= 10 else 0)


def format_thai_western(d: datetime.date) -> str:
    """Western numerals date in Thai month: 'D <Thai-month> <BE-year>'
    e.g. '21 กุมภาพันธ์ 2569'"""
    return f"{d.day} {THAI_MONTHS[d.month - 1]} {be_year(d.year)}"


def format_thai_numerals(d: datetime.date) -> str:
    """Thai numerals date in Thai month: 'D <Thai-month> <BE-year>'
    e.g. '๒๑ กุมภาพันธ์ ๒๕๖๙'"""
    return f"{to_thai_digits(d.day)} {THAI_MONTHS[d.month - 1]} {to_thai_digits(be_year(d.year))}"


def weekdays_in_range(start_d: datetime.date, end_d: datetime.date) -> list[datetime.date]:
    """All Mon-Fri weekdays in [start_d, end_d] inclusive. Include public holidays."""
    cur = start_d
    res = []
    while cur <= end_d:
        if cur.weekday() < 5:  # 0=Mon, 4=Fri
            res.append(cur)
        cur += datetime.timedelta(days=1)
    return res


def weekday_rows(weekdays: list[datetime.date]) -> list[str]:
    """Enumerated Mon-Fri weekday row texts with Thai numerals:
    '<D> <Thai-month> <BE-year>  รายการ NEWSLINE'"""
    return [f"{format_thai_numerals(d)}  รายการ NEWSLINE" for d in weekdays]


def cover_doc_name(period: int | str, start_d: datetime.date, end_d: datetime.date) -> str:
    """Generate target name for Cover doc (no extension — Naz 2026-08-12: no '.doc' in doc names):
    '<period> ใบรายงานผลการปฏิบัติงาน แบบ QR Code <Thai-month> <BE-year> ณอรรฆย์ โรจนสุวรรณ'"""
    p = str(period).strip()
    month_name = THAI_MONTHS[end_d.month - 1]
    year = be_year(end_d.year)
    return f"{p} ใบรายงานผลการปฏิบัติงาน แบบ QR Code {month_name} {year} ณอรรฆย์ โรจนสุวรรณ"


def log_doc_name(period: int | str, start_d: datetime.date, end_d: datetime.date) -> str:
    """Generate target name for Log doc (no extension — Naz 2026-08-12: no '.doc' in doc names):
    '<period> รายงานผลการปฏิบัติงาน <Thai-month> <BE-year>'"""
    p = str(period).strip()
    month_name = THAI_MONTHS[end_d.month - 1]
    year = be_year(end_d.year)
    return f"{p} รายงานผลการปฏิบัติงาน {month_name} {year}"


# --- Pure plan builder ---------------------------------------------------


def parse_date(date_val: str | datetime.date) -> datetime.date:
    """Parse ISO date string 'YYYY-MM-DD' or return date object."""
    if isinstance(date_val, datetime.date):
        return date_val
    try:
        return datetime.date.fromisoformat(str(date_val).strip())
    except Exception:
        pass
    for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%Y/%m/%d"):
        try:
            return datetime.datetime.strptime(str(date_val).strip(), fmt).date()
        except ValueError:
            pass
    _fatal(f"invalid date format: '{date_val}' — use YYYY-MM-DD")
    raise ValueError(date_val)


def build_plan(period: int | str, start_d: datetime.date, end_d: datetime.date) -> dict:
    """Pure compute (no network): computes FY, filenames, and Mon-Fri weekday rows."""
    if start_d > end_d:
        _fatal(f"start date ({start_d}) cannot be after end date ({end_d})")
    fy = fy_be(start_d.year, start_d.month)
    weekdays = weekdays_in_range(start_d, end_d)
    rows = weekday_rows(weekdays)
    cover_name = cover_doc_name(period, start_d, end_d)
    log_name = log_doc_name(period, start_d, end_d)
    return {
        "period": str(period).strip(),
        "fy_be": fy,
        "start": start_d.isoformat(),
        "end": end_d.isoformat(),
        "start_display": format_thai_western(start_d),
        "end_display": format_thai_western(end_d),
        "start_display_th": format_thai_numerals(start_d),
        "end_display_th": format_thai_numerals(end_d),
        "cover_filename": cover_name,
        "log_filename": log_name,
        "weekday_count": len(weekdays),
        "rows": rows,
    }


# --- Docx XML transformation helpers -------------------------------------


def fill_cover_xml(xml_bytes: bytes, period: int | str, start_d: datetime.date, end_d: datetime.date) -> bytes:
    """Modify word/document.xml for Cover doc:
    Updates paragraph 0 with western numeral period and date range."""
    tree = ET.fromstring(xml_bytes)
    start_str = format_thai_western(start_d)
    end_str = format_thai_western(end_d)
    p_str = str(period).strip()
    new_p0_text = f"รายงานผลการปฏิบัติงานประจำ งวดที่....{p_str}......ระหว่างวันที่....{start_str} – {end_str}....."

    body = tree.find("w:body", XML_NS)
    if body is not None:
        for p in body.findall("w:p", XML_NS):
            p_text = "".join([t.text for t in p.iterfind(".//w:t", XML_NS) if t.text])
            if "รายงานผลการปฏิบัติงานประจำ" in p_text:
                runs = p.findall("w:r", XML_NS)
                if runs:
                    first_t = runs[0].find("w:t", XML_NS)
                    if first_t is not None:
                        first_t.text = new_p0_text
                    for r in runs[1:]:
                        p.remove(r)
                break
    return ET.tostring(tree, encoding="utf-8", xml_declaration=True)


def fill_log_xml(xml_bytes: bytes, period: int | str, start_d: datetime.date,
                 end_d: datetime.date, weekdays: list[datetime.date]) -> bytes:
    """Modify word/document.xml for Log doc:
    Updates header with period & fiscal year (Thai numerals), date range, and replaces
    body weekday sample rows with full Mon-Fri weekdays list."""
    tree = ET.fromstring(xml_bytes)
    fy = fy_be(start_d.year, start_d.month)
    period_th = to_thai_digits(period)
    fy_th = to_thai_digits(fy)
    start_th = format_thai_numerals(start_d)
    end_th = format_thai_numerals(end_d)

    body = tree.find("w:body", XML_NS)
    if body is None:
        return xml_bytes

    sectPr = body.find("w:sectPr", XML_NS)

    # 1. Update Header paragraphs
    for p in body.findall("w:p", XML_NS):
        p_text = "".join([t.text for t in p.iterfind(".//w:t", XML_NS) if t.text])
        if "รายงานผลการปฏิบัติงานงวดที่" in p_text:
            pPr = p.find("w:pPr", XML_NS)
            if pPr is not None:
                rPr = pPr.find("w:rPr", XML_NS)
                if rPr is not None:
                    col = rPr.find("w:color", XML_NS)
                    if col is not None:
                        rPr.remove(col)
            runs = p.findall("w:r", XML_NS)
            if runs:
                t = runs[0].find("w:t", XML_NS)
                if t is not None:
                    t.text = f"รายงานผลการปฏิบัติงานงวดที่ {period_th} ปีงบประมาณ {fy_th}"
                for r in runs[1:]:
                    p.remove(r)
        elif "ตั้งแต่วันที่" in p_text:
            pPr = p.find("w:pPr", XML_NS)
            if pPr is not None:
                rPr = pPr.find("w:rPr", XML_NS)
                if rPr is not None:
                    col = rPr.find("w:color", XML_NS)
                    if col is not None:
                        rPr.remove(col)
            runs = p.findall("w:r", XML_NS)
            if runs:
                t = runs[0].find("w:t", XML_NS)
                if t is not None:
                    t.text = f"ตั้งแต่วันที่ {start_th} - {end_th}"
                for r in runs[1:]:
                    p.remove(r)

    # 2. Extract sample weekday heading and newsline paragraph prototypes
    all_p = body.findall("w:p", XML_NS)
    sample_date_p = None
    sample_newsline_p = None
    for p in all_p:
        t = "".join([elem.text for elem in p.iterfind(".//w:t", XML_NS) if elem.text])
        if "วันที่ ๑ ตุลาคม" in t and sample_date_p is None:
            sample_date_p = copy.deepcopy(p)
        elif "รายการ NEWSLINE" in t and sample_newsline_p is None:
            sample_newsline_p = copy.deepcopy(p)

    # Fallback paragraph prototypes if not found
    if sample_date_p is None:
        sample_date_p = ET.Element("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p")
        pPr = ET.SubElement(sample_date_p, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}pPr")
        rPr = ET.SubElement(pPr, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}rPr")
        ET.SubElement(rPr, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}rFonts",
                      {"{http://schemas.openxmlformats.org/wordprocessingml/2006/main}ascii": "Sarabun",
                       "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}cs": "Sarabun"})
        ET.SubElement(rPr, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}b",
                      {"{http://schemas.openxmlformats.org/wordprocessingml/2006/main}val": "1"})
        ET.SubElement(rPr, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}sz",
                      {"{http://schemas.openxmlformats.org/wordprocessingml/2006/main}val": "28"})
        ET.SubElement(rPr, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}u",
                      {"{http://schemas.openxmlformats.org/wordprocessingml/2006/main}val": "single"})
        r = ET.SubElement(sample_date_p, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}r")
        ET.SubElement(r, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t",
                      {"{http://www.w3.org/XML/1998/namespace}space": "preserve"})

    if sample_newsline_p is None:
        sample_newsline_p = ET.Element("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p")
        pPr = ET.SubElement(sample_newsline_p, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}pPr")
        rPr = ET.SubElement(pPr, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}rPr")
        ET.SubElement(rPr, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}rFonts",
                      {"{http://schemas.openxmlformats.org/wordprocessingml/2006/main}ascii": "Sarabun",
                       "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}cs": "Sarabun"})
        ET.SubElement(rPr, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}sz",
                      {"{http://schemas.openxmlformats.org/wordprocessingml/2006/main}val": "24"})
        r = ET.SubElement(sample_newsline_p, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}r")
        t_el = ET.SubElement(r, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t",
                             {"{http://www.w3.org/XML/1998/namespace}space": "preserve"})
        t_el.text = "รายการ NEWSLINE"

    # 3. Strip old sample body paragraphs after header
    keep = True
    for p in list(body.findall("w:p", XML_NS)):
        t = "".join([elem.text for elem in p.iterfind(".//w:t", XML_NS) if elem.text])
        if "ตั้งแต่วันที่" in t:
            keep = False
            continue
        if not keep:
            body.remove(p)

    # 4. Insert header spacer paragraph
    spacer = ET.Element("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p")
    body.append(spacer)

    # 5. Append full list of Mon-Fri weekday paragraphs
    for d in weekdays:
        # Date header
        date_p = copy.deepcopy(sample_date_p)
        t_node = date_p.find(".//w:t", XML_NS)
        if t_node is None:
            r = date_p.find("w:r", XML_NS)
            if r is None:
                r = ET.SubElement(date_p, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}r")
            t_node = ET.SubElement(r, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t")
        t_node.text = f"วันที่ {format_thai_numerals(d)}"
        body.append(date_p)

        # Newsline row
        nl_p = copy.deepcopy(sample_newsline_p)
        t_node_nl = nl_p.find(".//w:t", XML_NS)
        if t_node_nl is None:
            r = nl_p.find("w:r", XML_NS)
            if r is None:
                r = ET.SubElement(nl_p, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}r")
            t_node_nl = ET.SubElement(r, "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t")
        t_node_nl.text = "รายการ NEWSLINE"
        body.append(nl_p)

        # Day spacer
        body.append(ET.Element("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p"))

    # 6. Ensure sectPr is preserved at the end of body
    if sectPr is not None:
        body.remove(sectPr)
        body.append(sectPr)

    return ET.tostring(tree, encoding="utf-8", xml_declaration=True)


def fill_cover_docx(data: bytes, period: int | str, start_d: datetime.date, end_d: datetime.date) -> bytes:
    """Update word/document.xml in Cover docx zip archive, preserving QR image and all other media."""
    in_buf = io.BytesIO(data)
    out_buf = io.BytesIO()
    with zipfile.ZipFile(in_buf, "r") as zin, zipfile.ZipFile(out_buf, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            content = zin.read(item.filename)
            if item.filename == "word/document.xml":
                content = fill_cover_xml(content, period, start_d, end_d)
            zout.writestr(item, content)
    return out_buf.getvalue()


def fill_log_docx(data: bytes, period: int | str, start_d: datetime.date,
                  end_d: datetime.date, weekdays: list[datetime.date]) -> bytes:
    """Update word/document.xml in Log docx zip archive, preserving all formatting and assets."""
    in_buf = io.BytesIO(data)
    out_buf = io.BytesIO()
    with zipfile.ZipFile(in_buf, "r") as zin, zipfile.ZipFile(out_buf, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            content = zin.read(item.filename)
            if item.filename == "word/document.xml":
                content = fill_log_xml(content, period, start_d, end_d, weekdays)
            zout.writestr(item, content)
    return out_buf.getvalue()


# --- Drive API operations ------------------------------------------------


def list_subfolders(parent_id: str) -> list[dict]:
    """List child folders inside parent_id."""
    q = f"'{parent_id}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false"
    data = _api("GET", DRIVE, params={
        "q": q, "supportsAllDrives": "true",
        "includeItemsFromAllDrives": "true", "fields": "files(id,name)",
    })
    return data.get("files", [])


def create_folder(name: str, parent_id: str) -> str:
    """Create a folder inside parent_id."""
    data = _api("POST", DRIVE, body={
        "name": name,
        "mimeType": "application/vnd.google-apps.folder",
        "parents": [parent_id],
    }, params={"supportsAllDrives": "true", "fields": "id,name"})
    return data.get("id", "")


def find_or_create_fy_folder(root_id: str, fy: int, dry: bool = False) -> tuple[str | None, str, bool]:
    """Find folder 'งบประมาณ {fy}' inside root_id, or create it if missing."""
    target_name = f"งบประมาณ {fy}"
    for f in list_subfolders(root_id):
        if f["name"] == target_name:
            return f["id"], f["name"], False
    if dry:
        return None, target_name, True
    fid = create_folder(target_name, root_id)
    return fid, target_name, True


def find_existing_files(folder_id: str) -> list[dict]:
    """List all non-trashed files in folder_id."""
    files: list[dict] = []
    page = None
    while True:
        params = {
            "q": f"'{folder_id}' in parents and trashed=false",
            "fields": "nextPageToken,files(id,name,mimeType,webViewLink,modifiedTime)",
            "supportsAllDrives": "true", "includeItemsFromAllDrives": "true",
        }
        if page:
            params["pageToken"] = page
        data = _api("GET", DRIVE, params=params)
        files.extend(data.get("files", []))
        page = data.get("nextPageToken")
        if not page:
            break
    return files


def copy_file(template_id: str, name: str, parent_id: str) -> tuple[str, str, str]:
    """Duplicate template into parent folder via Drive files.copy."""
    data = _api("POST", f"{DRIVE}/{template_id}/copy", body={
        "name": name, "parents": [parent_id],
    }, params={"supportsAllDrives": "true", "fields": "id,name,webViewLink"})
    return data.get("id", ""), data.get("name", name), data.get("webViewLink", "")


def download_media(file_id: str) -> bytes:
    """Download binary content of a file from Google Drive."""
    return _api("GET", f"{DRIVE}/{file_id}", params={"alt": "media", "supportsAllDrives": "true"}, raw_response=True)


def upload_media(file_id: str, media_bytes: bytes) -> dict:
    """Update binary media of an existing Drive file."""
    return _api(
        "PATCH",
        f"{UPLOAD_DRIVE}/{file_id}",
        params={"uploadType": "media", "supportsAllDrives": "true"},
        headers={"Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
        body=media_bytes,
    )


# --- Execution engine ----------------------------------------------------


def generate_reports(period: int | str, start_d: datetime.date,
                     end_d: datetime.date, dry_run: bool = False) -> dict:
    """Preview or generate NEWSLINE contractor work-reports."""
    plan = build_plan(period, start_d, end_d)
    fy = plan["fy_be"]

    # 1. Resolve target FY folder (e.g. 'งบประมาณ 2569')
    folder_id, folder_name, folder_created = find_or_create_fy_folder(DEST_ROOT_FOLDER, fy, dry=dry_run)

    if dry_run:
        return {
            "dry_run": True,
            **plan,
            "folder": {"id": folder_id, "name": folder_name, "created": folder_created},
            "cover": {"name": plan["cover_filename"], "template_id": TEMPLATE_COVER},
            "log": {"name": plan["log_filename"], "template_id": TEMPLATE_LOG},
            "created": [],
            "skipped": [],
        }

    # 2. Check for existing documents (Idempotency)
    existing = find_existing_files(folder_id)
    existing_cover = None
    existing_log = None
    c_base = plan["cover_filename"].replace(".docx", "")
    l_base = plan["log_filename"].replace(".docx", "")
    month_name = THAI_MONTHS[end_d.month - 1]

    for f in existing:
        fname = f.get("name", "")
        if fname.startswith("###"):
            continue
        if c_base in fname or ("ใบรายงานผลการปฏิบัติงาน" in fname and month_name in fname and (str(fy) in fname or to_thai_digits(fy) in fname)):
            existing_cover = f
        elif l_base in fname or ("รายงานผลการปฏิบัติงาน" in fname and "ใบรายงาน" not in fname and month_name in fname and (str(fy) in fname or to_thai_digits(fy) in fname)):
            existing_log = f

    # If both already exist in the target folder, return existing without duplicating
    if existing_cover and existing_log:
        cov_res = {"id": existing_cover["id"], "name": existing_cover["name"], "url": existing_cover.get("webViewLink", "")}
        log_res = {"id": existing_log["id"], "name": existing_log["name"], "url": existing_log.get("webViewLink", "")}
        return {
            "dry_run": False,
            "idempotent": True,
            **plan,
            "folder": {"id": folder_id, "name": folder_name},
            "cover": cov_res,
            "log": log_res,
            "created": [],
            "skipped": [existing_cover["name"], existing_log["name"]],
        }

    # 3. Duplicate templates & fill contents
    weekdays = weekdays_in_range(start_d, end_d)

    # Cover doc
    if existing_cover:
        cov_res = {"id": existing_cover["id"], "name": existing_cover["name"], "url": existing_cover.get("webViewLink", "")}
    else:
        cid, cname, clink = copy_file(TEMPLATE_COVER, plan["cover_filename"], folder_id)
        raw_cov = download_media(cid)
        filled_cov = fill_cover_docx(raw_cov, period, start_d, end_d)
        upload_media(cid, filled_cov)
        cov_res = {"id": cid, "name": cname, "url": clink}

    # Log doc
    if existing_log:
        log_res = {"id": existing_log["id"], "name": existing_log["name"], "url": existing_log.get("webViewLink", "")}
    else:
        lid, lname, llink = copy_file(TEMPLATE_LOG, plan["log_filename"], folder_id)
        raw_log = download_media(lid)
        filled_log = fill_log_docx(raw_log, period, start_d, end_d, weekdays)
        upload_media(lid, filled_log)
        log_res = {"id": lid, "name": lname, "url": llink}

    return {
        "dry_run": False,
        "idempotent": False,
        **plan,
        "folder": {"id": folder_id, "name": folder_name},
        "cover": cov_res,
        "log": log_res,
        "created": [cov_res, log_res],
        "skipped": [],
    }


# --- Sub-tab ①: NEWSLINE Rundown Extraction & Monthly Doc Fill ----------


def extract_doc_id(id_or_url: str) -> str:
    """Extract 25+ char Google Doc / Drive file ID from a raw ID or URL string."""
    s = (id_or_url or "").strip()
    if not s:
        return ""
    m = re.search(r'/d/([a-zA-Z0-9_-]{25,})', s)
    if m:
        return m.group(1)
    m = re.search(r'[?&]id=([a-zA-Z0-9_-]{25,})', s)
    if m:
        return m.group(1)
    m = re.search(r'^[a-zA-Z0-9_-]{25,}$', s)
    if m:
        return m.group(0)
    m = re.search(r'[a-zA-Z0-9_-]{25,}', s)
    if m:
        return m.group(0)
    return s


def find_anchor_in_doc(doc_data: dict, nl_paragraphs: list[tuple[dict, str]] | None = None) -> str | None:
    """Check daily doc (all tabs incl. NBTWB 'ผู้ประกาศ:' / 'ANCHOR:') for announcer/anchor name.
    Returns cleaned anchor name if reliably found, else None.
    """
    # 1. Check NL tab paragraphs
    if nl_paragraphs:
        for _, text in nl_paragraphs:
            line = text.strip()
            m = re.search(r'NEWSLINE\s+.*--\s*ANCHOR:\s*(.+)', line, re.IGNORECASE)
            if m:
                cand = m.group(1).strip()
                if cand and not re.match(r'^[_\-\.\s:]+$', cand):
                    return cand
            m_gen = re.search(r'(?:ANCHOR|ผู้ประกาศ|Announcer|Presenter)\s*[:：]\s*(.+)', line, re.IGNORECASE)
            if m_gen:
                cand = m_gen.group(1).strip()
                if cand and not re.match(r'^[_\-\.\s:]+$', cand):
                    return cand

    # 2. Check all tabs across the doc
    tabs = doc_data.get("tabs", [])
    for t in tabs:
        content = t.get("documentTab", {}).get("body", {}).get("content", [])
        if not content:
            content = t.get("body", {}).get("content", [])
        for el in content:
            if "paragraph" in el:
                p_text = "".join(e.get("textRun", {}).get("content", "") for e in el["paragraph"].get("elements", [])).strip()
                m = re.search(r'(?:ผู้ประกาศ|ANCHOR|Announcer|Presenter)\s*[:：]\s*([^\n\r]+)', p_text, re.IGNORECASE)
                if m:
                    cand = m.group(1).strip()
                    if cand and not re.match(r'^[_\-\.\s:]+$', cand) and len(cand) > 1:
                        return cand
            elif "table" in el:
                for row in el["table"].get("tableRows", []):
                    for cell in row.get("tableCells", []):
                        for cp in cell.get("content", []):
                            if "paragraph" in cp:
                                p_text = "".join(e.get("textRun", {}).get("content", "") for e in cp["paragraph"].get("elements", [])).strip()
                                m = re.search(r'(?:ผู้ประกาศ|ANCHOR|Announcer|Presenter)\s*[:：]\s*([^\n\r]+)', p_text, re.IGNORECASE)
                                if m:
                                    cand = m.group(1).strip()
                                    if cand and not re.match(r'^[_\-\.\s:]+$', cand) and len(cand) > 1:
                                        return cand
    return None


def extract_nl_rundown_from_doc(doc_id: str, doc_data: dict | None = None) -> dict:
    """Extract NEWSLINE rundown (date header + numbered headlines) from daily Google Doc.

    Source: Daily 'NL & NWB DDMMYY' doc. Reads Tab index 3 (titled 'NL RUNDOWN', tabId 't.0').
    Extracts 1st page content before pageBreak or ***END CREDIT*** or script start.
    Preserves textRun styling (bold, font, size, foreground, etc.).
    """
    clean_id = extract_doc_id(doc_id)
    if not clean_id:
        _fatal("daily doc_id is required")

    if doc_data is None:
        doc_data = _api("GET", f"https://docs.googleapis.com/v1/documents/{clean_id}", params={"includeTabsContent": "true"})

    title = doc_data.get("title", "")
    tabs = doc_data.get("tabs", [])

    nl_tab = None
    for t in tabs:
        t_title = t.get("tabProperties", {}).get("title", "")
        if "NL RUNDOWN" in t_title.upper() or "NL" in t_title.upper():
            nl_tab = t
            break
    if not nl_tab and tabs:
        nl_tab = tabs[-1]

    if nl_tab:
        content = nl_tab.get("documentTab", {}).get("body", {}).get("content", [])
        if not content:
            content = nl_tab.get("body", {}).get("content", [])
    else:
        content = doc_data.get("body", {}).get("content", [])

    page1_paragraphs: list[tuple[dict, str]] = []
    for el in content:
        if "paragraph" in el:
            p = el["paragraph"]
            has_pb = any("pageBreak" in e for e in p.get("elements", []))
            text = "".join(e.get("textRun", {}).get("content", "") for e in p.get("elements", []))
            if has_pb:
                break
            if "SWDK." in text or "SWDK" in text or "Thank you for joining us" in text:
                break
            page1_paragraphs.append((p, text))
        elif "table" in el:
            t_text = ""
            for row in el["table"].get("tableRows", []):
                for cell in row.get("tableCells", []):
                    for cp in cell.get("content", []):
                        if "paragraph" in cp:
                            t_text += "".join(e.get("textRun", {}).get("content", "") for e in cp["paragraph"].get("elements", []))
            if "END CREDIT" in t_text:
                break

    header_line = None
    date_obj = None
    date_str = None
    anchor_name = find_anchor_in_doc(doc_data, page1_paragraphs)
    story_blocks: list[dict] = []
    current_story: dict | None = None

    for p, text in page1_paragraphs:
        line = text.strip()
        if not line:
            continue

        # Check header e.g. "NEWSLINE 05.AUGUST.2026 -- ANCHOR: Naz", "NEWSLINE 05.AUGUST.2026 -- ANCHOR:", or "NEWSLINE 05.AUGUST.2026"
        m_head = re.search(r'NEWSLINE\s+([0-9]{1,2})\.([A-Za-zก-๙]+)\.([0-9]{4})(?:\s*--\s*ANCHOR:?\s*(.*))?', line, re.IGNORECASE)
        if m_head:
            day_s, mon_s, yr_s = m_head.group(1), m_head.group(2).upper(), m_head.group(3)
            if not anchor_name and m_head.group(4):
                cand = m_head.group(4).strip()
                if cand and not re.match(r'^[_\-\.\s:]+$', cand):
                    anchor_name = cand
            day = int(day_s)
            mon = MONTH_MAP_EN.get(mon_s, MONTH_MAP_TH.get(mon_s, 1))
            yr = int(yr_s)
            ce_yr = yr - 543 if yr > 2400 else yr
            try:
                date_obj = datetime.date(ce_yr, mon, day)
            except ValueError:
                pass
            date_str = f"{day:02d}.{ENGLISH_MONTHS[mon - 1]}.{yr}"
            continue

        m_num = re.match(r'^(\d+)\.\s*(.*)', line)
        if m_num:
            num = int(m_num.group(1))
            rest = m_num.group(2).strip()
            current_story = {
                "num": num,
                "en_para": p,
                "en_lines": [rest],
                "th_lines": [],
                "th_paras": [],
            }
            story_blocks.append(current_story)
            continue

        if current_story:
            # Soundbite lines check
            if (re.match(r'^\s*SB\d*:', line, re.IGNORECASE) or
                line.startswith("Country General Manager") or
                line.startswith("Minister of") or
                line.startswith("President of") or
                line.startswith("General Conference") or
                line.startswith("TECO Representative") or
                line.startswith("Director, ISOC") or
                line.startswith("Thai Language Teacher") or
                line.startswith("Exchange Student")):
                continue
            if re.search(r'[\u0e00-\u0e7f]', line):
                current_story["th_lines"].append(line)
                current_story["th_paras"].append(p)
            else:
                current_story["en_lines"].append(line)

    # Fallback for date if not extracted from header
    if not date_obj:
        m_title = re.search(r'(\d{2})(\d{2})(\d{2})', title)
        if m_title:
            d_i, m_i, y_i = int(m_title.group(1)), int(m_title.group(2)), int(m_title.group(3))
            ce_yr = 2000 + y_i
            be_yr = ce_yr + 543
            mon = max(1, min(12, m_i))
            try:
                date_obj = datetime.date(ce_yr, mon, d_i)
                date_str = f"{d_i:02d}.{ENGLISH_MONTHS[mon - 1]}.{be_yr}"
            except ValueError:
                pass

    if date_str:
        if anchor_name:
            header_line = f"NEWSLINE {date_str} -- ANCHOR: {anchor_name}"
        else:
            header_line = f"NEWSLINE {date_str}"
    elif date_obj:
        date_str = f"{date_obj.day:02d}.{ENGLISH_MONTHS[date_obj.month - 1]}.{be_year(date_obj.year)}"
        if anchor_name:
            header_line = f"NEWSLINE {date_str} -- ANCHOR: {anchor_name}"
        else:
            header_line = f"NEWSLINE {date_str}"
    else:
        if anchor_name:
            header_line = f"NEWSLINE -- ANCHOR: {anchor_name}"
        else:
            header_line = "NEWSLINE"

    headlines: list[str] = []
    rich_runs: list[list[dict]] = []

    for sb in story_blocks:
        num = sb["num"]
        prefix = f"{num}. "
        if sb["th_lines"]:
            th_text = sb["th_lines"][0].strip()
            headline = f"{prefix}{th_text}"
            headlines.append(headline)
            runs = []
            if sb["th_paras"]:
                cur_off = len(prefix)
                for elem in sb["th_paras"][0].get("elements", []):
                    if "textRun" in elem:
                        tr = elem["textRun"]
                        c = tr.get("content", "").replace("\n", "").replace("\r", "")
                        st = {
                            k: v for k, v in tr.get("textStyle", {}).items()
                            if v and k in ("bold", "italic", "underline", "strikethrough", "foregroundColor", "backgroundColor", "fontSize", "weightedFontFamily")
                        }
                        if c:
                            if st:
                                runs.append({"start": cur_off, "end": cur_off + len(c), "style": st})
                            cur_off += len(c)
            rich_runs.append(runs)
        else:
            en_full = " ".join(sb["en_lines"]).strip()
            en = re.sub(r'^\[[^\]]+\]\s*', '', en_full)
            headline = f"{prefix}{en}"
            headlines.append(headline)
            runs = []
            if sb.get("en_para"):
                en_para = sb["en_para"]
                p_full = "".join(e.get("textRun", {}).get("content", "") for e in en_para.get("elements", []))
                idx = p_full.find(en)
                if idx != -1:
                    cur_p_pos = 0
                    for elem in en_para.get("elements", []):
                        if "textRun" in elem:
                            tr = elem["textRun"]
                            c = tr.get("content", "").replace("\n", "").replace("\r", "")
                            c_len = len(c)
                            c_start = cur_p_pos
                            c_end = cur_p_pos + c_len
                            cur_p_pos = c_end

                            ov_start = max(c_start, idx)
                            ov_end = min(c_end, idx + len(en))
                            if ov_start < ov_end:
                                st = {
                                    k: v for k, v in tr.get("textStyle", {}).items()
                                    if v and k in ("bold", "italic", "underline", "strikethrough", "foregroundColor", "backgroundColor", "fontSize", "weightedFontFamily")
                                }
                                if st:
                                    r_s = len(prefix) + (ov_start - idx)
                                    r_e = len(prefix) + (ov_end - idx)
                                    runs.append({"start": r_s, "end": r_e, "style": st})
            rich_runs.append(runs)

    thai_date_display = format_thai_western(date_obj) if date_obj else ""

    return {
        "doc_id": clean_id,
        "title": title,
        "date": date_obj.isoformat() if date_obj else None,
        "date_display": thai_date_display,
        "header": header_line,
        "header_date": date_str,
        "anchor": anchor_name,
        "headlines": headlines,
        "headline_count": len(headlines),
        "rich_runs": rich_runs,
    }


def parse_monthly_doc_blocks(content: list[dict]) -> list[dict]:
    """Parse existing monthly compilation doc structured content into sorted list of daily blocks.

    Extracts block ranges (startIndex, endIndex) and date for each day block.
    """
    blocks: list[dict] = []
    current_block: dict | None = None

    for el in content:
        if "paragraph" not in el:
            continue
        p = el["paragraph"]
        p_start = el.get("startIndex", 1)
        p_end = el.get("endIndex", p_start + 1)
        p_text = "".join(e.get("textRun", {}).get("content", "") for e in p.get("elements", []))
        date_obj = None

        # 1. Check dateElement in paragraph
        for e in p.get("elements", []):
            if "dateElement" in e:
                ts = e["dateElement"].get("dateElementProperties", {}).get("timestamp")
                if ts:
                    try:
                        date_obj = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).date()
                        break
                    except Exception:
                        pass

        # 2. Check regex in text (matches headers with or without -- ANCHOR:)
        if not date_obj and "NEWSLINE" in p_text:
            m = re.search(r'NEWSLINE\s+(\d{1,2})[\.|\s]([A-Za-zก-๙0-9]+)[\.|\s]([0-9]{2,4})', p_text, re.IGNORECASE)
            if m:
                d_i = int(m.group(1))
                m_s = m.group(2).upper()
                y_i = int(m.group(3))
                if m_s.isdigit():
                    m_i = int(m_s)
                else:
                    m_i = MONTH_MAP_EN.get(m_s, MONTH_MAP_TH.get(m_s, 1))
                if y_i < 100:
                    ce_y = 2000 + y_i
                    if ce_y > 2040:
                        ce_y = (2500 + y_i) - 543
                elif y_i > 2400:
                    ce_y = y_i - 543
                else:
                    ce_y = y_i
                try:
                    date_obj = datetime.date(ce_y, m_i, d_i)
                except ValueError:
                    pass

        if date_obj:
            if current_block:
                current_block["endIndex"] = p_start
                blocks.append(current_block)
            current_block = {
                "date": date_obj,
                "header_text": p_text.strip(),
                "startIndex": p_start,
                "endIndex": p_end,
                "headlines": [],
            }
        elif current_block:
            current_block["endIndex"] = p_end
            if p_text.strip():
                current_block["headlines"].append(p_text.strip())

    if current_block:
        blocks.append(current_block)

    blocks.sort(key=lambda b: b["date"])
    return blocks


def parse_monthly_doc_text(text: str) -> list[dict]:
    """Parse existing monthly compilation doc text into sorted list of daily blocks."""
    pattern = re.compile(r'(NEWSLINE\s+(\d{1,2})\.([A-Za-zก-๙]+)\.([0-9]{4})(?:\s*--\s*ANCHOR:?[^\n]*)?)', re.IGNORECASE)
    matches = list(pattern.finditer(text))
    blocks = []

    for i, m in enumerate(matches):
        full_header = m.group(1).strip()
        day = int(m.group(2))
        mon_str = m.group(3).upper()
        mon = MONTH_MAP_EN.get(mon_str, MONTH_MAP_TH.get(mon_str, 1))
        yr = int(m.group(4))
        ce_yr = yr - 543 if yr > 2400 else yr
        try:
            d_obj = datetime.date(ce_yr, mon, day)
        except ValueError:
            continue

        start_pos = m.end()
        end_pos = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        block_body = text[start_pos:end_pos].strip()

        headlines = [line.strip() for line in block_body.split("\n") if line.strip()]

        blocks.append({
            "date": d_obj,
            "header": full_header,
            "headlines": headlines,
        })
    blocks.sort(key=lambda b: b["date"])
    return blocks


def format_monthly_doc_text(blocks: list[dict]) -> str:
    """Format daily blocks into complete monthly doc text."""
    blocks_sorted = sorted(blocks, key=lambda b: b["date"])
    parts = []
    for b in blocks_sorted:
        block_text = b["header"].strip() + " \n\n"
        for h in b["headlines"]:
            block_text += h + "\n"
        parts.append(block_text.strip())
    if not parts:
        return ""
    return "\n\n\n".join(parts) + "\n\n"


def build_day_block_requests(
    header_str: str,
    headlines: list[str],
    rich_runs_list: list[list[dict]] | None = None,
    insert_index: int = 1,
    tab_id: str | None = None,
    delete_range: tuple[int, int] | None = None,
) -> tuple[list[dict], str]:
    """Construct Docs API batchUpdate requests to write a day-block with full formatting.

    Formatting matches existing monthly blocks:
    - Header: TITLE, START (left-aligned), bold, yellow background (#FFFF00), 11pt Tahoma
    - Spacer: NORMAL_TEXT
    - Headlines: NORMAL_TEXT, 11pt Tahoma, plus preserved source rich runs
    - End Spacer: NORMAL_TEXT
    """
    full_text = ""
    p_styles: list[dict] = []
    t_styles: list[dict] = []

    has_headlines = len(headlines) > 0

    # 1. Header paragraph
    h_line = f"{header_str.strip()} \n"
    h_start = len(full_text)
    h_end = h_start + len(h_line)
    full_text += h_line

    h_style: dict = {
        "namedStyleType": "TITLE",
        "alignment": "START",
        "lineSpacing": 100,
        "direction": "LEFT_TO_RIGHT",
        "keepLinesTogether": True,
    }
    h_fields = "namedStyleType,alignment,lineSpacing,direction,keepLinesTogether"
    if has_headlines:
        h_style["keepWithNext"] = True
        h_fields += ",keepWithNext"

    p_styles.append({
        "start": h_start,
        "end": h_end,
        "style": h_style,
        "fields": h_fields,
    })
    t_styles.append({
        "start": h_start,
        "end": h_end - 1,  # exclude \n
        "style": {
            "bold": True,
            "backgroundColor": {"color": {"rgbColor": {"red": 1.0, "green": 1.0, "blue": 0.0}}},
            "fontSize": {"magnitude": 11, "unit": "PT"},
            "weightedFontFamily": {"fontFamily": "Tahoma", "weight": 400},
        },
        "fields": "bold,backgroundColor,fontSize,weightedFontFamily",
    })

    # 2. Header spacer paragraph
    sp1_start = len(full_text)
    full_text += "\n"
    sp1_end = len(full_text)
    sp1_style: dict = {
        "namedStyleType": "NORMAL_TEXT",
        "alignment": "START",
        "lineSpacing": 100,
        "direction": "LEFT_TO_RIGHT",
        "keepLinesTogether": True,
    }
    sp1_fields = "namedStyleType,alignment,lineSpacing,direction,keepLinesTogether"
    if has_headlines:
        sp1_style["keepWithNext"] = True
        sp1_fields += ",keepWithNext"

    p_styles.append({
        "start": sp1_start,
        "end": sp1_end,
        "style": sp1_style,
        "fields": sp1_fields,
    })

    # 3. Headlines
    for i, h in enumerate(headlines):
        line = f"{h.strip()}\n"
        l_start = len(full_text)
        l_end = l_start + len(line)
        full_text += line

        is_last = (i == len(headlines) - 1)
        hl_style: dict = {
            "namedStyleType": "NORMAL_TEXT",
            "alignment": "START",
            "lineSpacing": 100,
            "direction": "LEFT_TO_RIGHT",
            "keepLinesTogether": True,
        }
        hl_fields = "namedStyleType,alignment,lineSpacing,direction,keepLinesTogether"
        if not is_last:
            hl_style["keepWithNext"] = True
            hl_fields += ",keepWithNext"

        p_styles.append({
            "start": l_start,
            "end": l_end,
            "style": hl_style,
            "fields": hl_fields,
        })
        t_styles.append({
            "start": l_start,
            "end": l_end,
            "style": {
                "fontSize": {"magnitude": 11, "unit": "PT"},
                "weightedFontFamily": {"fontFamily": "Tahoma", "weight": 400},
            },
            "fields": "fontSize,weightedFontFamily",
        })

        if rich_runs_list and i < len(rich_runs_list):
            for rr in rich_runs_list[i]:
                st = rr.get("style", {})
                if st:
                    t_styles.append({
                        "start": l_start + rr["start"],
                        "end": l_start + rr["end"],
                        "style": st,
                        "fields": ",".join(st.keys()),
                    })

    # 4. End spacer paragraph
    sp2_start = len(full_text)
    full_text += "\n"
    sp2_end = len(full_text)
    p_styles.append({
        "start": sp2_start,
        "end": sp2_end,
        "style": {
            "namedStyleType": "NORMAL_TEXT",
            "alignment": "START",
            "lineSpacing": 100,
            "direction": "LEFT_TO_RIGHT",
            "keepLinesTogether": True,
        },
        "fields": "namedStyleType,alignment,lineSpacing,direction,keepLinesTogether",
    })

    reqs: list[dict] = []

    # Optional deletion of old day's block
    if delete_range and delete_range[1] > delete_range[0]:
        d_rg = {"startIndex": delete_range[0], "endIndex": delete_range[1]}
        if tab_id:
            d_rg["tabId"] = tab_id
        reqs.append({"deleteContentRange": {"range": d_rg}})

    # Insert day block text
    loc: dict = {"index": insert_index}
    if tab_id:
        loc["tabId"] = tab_id
    reqs.append({"insertText": {"location": loc, "text": full_text}})

    # Apply paragraph styles
    for ps in p_styles:
        rg = {"startIndex": insert_index + ps["start"], "endIndex": insert_index + ps["end"]}
        if tab_id:
            rg["tabId"] = tab_id
        reqs.append({
            "updateParagraphStyle": {
                "range": rg,
                "paragraphStyle": ps["style"],
                "fields": ps["fields"],
            }
        })

    # Apply text styles
    for ts in t_styles:
        rg = {"startIndex": insert_index + ts["start"], "endIndex": insert_index + ts["end"]}
        if tab_id:
            rg["tabId"] = tab_id
        reqs.append({
            "updateTextStyle": {
                "range": rg,
                "textStyle": ts["style"],
                "fields": ts["fields"],
            }
        })

    return reqs, full_text


def find_default_monthly_rundown_doc(target_date: datetime.date) -> dict | None:
    """Find the monthly 'รันดาวน์ MM/YYYY' compilation doc in the target FY folder."""
    fy = fy_be(target_date.year, target_date.month)
    folder_id, _, _ = find_or_create_fy_folder(DEST_ROOT_FOLDER, fy, dry=True)
    if not folder_id:
        return None
    month_name = THAI_MONTHS[target_date.month - 1]
    files = find_existing_files(folder_id)
    for f in files:
        fname = f.get("name", "")
        if fname.startswith("###"):
            continue
        if "รันดาวน์" in fname and month_name in fname:
            return {
                "id": f["id"],
                "name": f["name"],
                "url": f.get("webViewLink", f"https://docs.google.com/document/d/{f['id']}/edit"),
            }
    return None


def preview_rundown_fill(doc_id: str, monthly_doc_id: str | None = None) -> dict:
    """Extract daily rundown and preview changes to monthly compilation doc."""
    daily = extract_nl_rundown_from_doc(doc_id)
    if not daily["date"]:
        _fatal(f"Could not determine date for daily doc '{doc_id}'")

    date_obj = datetime.date.fromisoformat(daily["date"])
    monthly_info = None

    if monthly_doc_id and str(monthly_doc_id).strip():
        m_id = extract_doc_id(monthly_doc_id)
        m_meta = _api("GET", f"{DRIVE}/{m_id}", params={"fields": "id,name,webViewLink", "supportsAllDrives": "true"})
        monthly_info = {
            "id": m_meta.get("id", m_id),
            "name": m_meta.get("name", "Target Monthly Doc"),
            "url": m_meta.get("webViewLink", f"https://docs.google.com/document/d/{m_id}/edit"),
        }
    else:
        monthly_info = find_default_monthly_rundown_doc(date_obj)

    if not monthly_info:
        _fatal(f"Monthly compilation doc for {format_thai_western(date_obj)} not found — provide target monthly_doc_id")

    m_doc = _api("GET", f"https://docs.googleapis.com/v1/documents/{monthly_info['id']}", params={"includeTabsContent": "true"})
    tabs = m_doc.get("tabs", [])
    if tabs:
        content = tabs[0].get("documentTab", {}).get("body", {}).get("content", [])
        if not content:
            content = tabs[0].get("body", {}).get("content", [])
    else:
        content = m_doc.get("body", {}).get("content", [])

    existing_blocks = parse_monthly_doc_blocks(content)
    existing_dates = [b["date"].isoformat() for b in existing_blocks]
    action = "replace" if daily["date"] in existing_dates else "insert"

    return {
        "dry_run": True,
        "daily_doc": daily,
        "headlines": daily["headlines"],
        "headline_count": daily["headline_count"],
        "target_monthly_doc": {
            **monthly_info,
            "existing_dates": existing_dates,
            "action": action,
        },
    }


def execute_rundown_fill(doc_id: str, monthly_doc_id: str | None = None, dry_run: bool = False) -> dict:
    """Extract daily rundown and write/replace day's block in monthly compilation doc with formatting preserved."""
    prev = preview_rundown_fill(doc_id, monthly_doc_id)
    if dry_run:
        return prev

    target = prev["target_monthly_doc"]
    m_id = target["id"]
    daily = prev["daily_doc"]
    date_obj = datetime.date.fromisoformat(daily["date"])

    m_doc = _api("GET", f"https://docs.googleapis.com/v1/documents/{m_id}", params={"includeTabsContent": "true"})
    tabs = m_doc.get("tabs", [])
    if tabs:
        tab = tabs[0]
        tab_id = tab.get("tabProperties", {}).get("tabId")
        content = tab.get("documentTab", {}).get("body", {}).get("content", [])
        if not content:
            content = tab.get("body", {}).get("content", [])
    else:
        tab_id = None
        content = m_doc.get("body", {}).get("content", [])

    doc_end_idx = content[-1]["endIndex"] if content else 1

    existing_blocks = parse_monthly_doc_blocks(content)

    action = "inserted"
    del_range = None
    insert_index = 1

    matched = [b for b in existing_blocks if b["date"] == date_obj]
    if matched:
        action = "replaced"
        m_block = matched[0]
        del_start = m_block["startIndex"]
        del_end = min(m_block["endIndex"], max(del_start, doc_end_idx - 1))
        del_range = (del_start, del_end)
        insert_index = del_start
    else:
        action = "inserted"
        later_blocks = [b for b in existing_blocks if b["date"] > date_obj]
        if later_blocks:
            insert_index = later_blocks[0]["startIndex"]
        elif existing_blocks:
            insert_index = min(existing_blocks[-1]["endIndex"], max(1, doc_end_idx - 1))
        else:
            insert_index = 1

    requests, _ = build_day_block_requests(
        header_str=daily["header"],
        headlines=daily["headlines"],
        rich_runs_list=daily.get("rich_runs", []),
        insert_index=insert_index,
        tab_id=tab_id,
        delete_range=del_range,
    )

    if requests:
        _api("POST", f"https://docs.googleapis.com/v1/documents/{m_id}:batchUpdate", body={"requests": requests})

    total_days = len(existing_blocks) if action == "replaced" else (len(existing_blocks) + 1)

    return {
        "success": True,
        "dry_run": False,
        "daily_doc": daily,
        "headlines": daily["headlines"],
        "headline_count": daily["headline_count"],
        "target_monthly_doc": {
            "id": target["id"],
            "name": target["name"],
            "url": target["url"],
            "action": action,
            "total_days": total_days,
        },
    }


def parse_month_year_params(
    yyyymm: str | int | None = None,
    fy_be_val: str | int | None = None,
    month_val: str | int | None = None,
    year_val: str | int | None = None,
) -> tuple[int, int]:
    """Resolve CE year (int) and month (1-12) from various parameter schemes."""
    if yyyymm:
        s = str(yyyymm).strip().replace("-", "").replace("/", "")
        if len(s) == 6 and s.isdigit():
            y = int(s[:4])
            m = int(s[4:])
            if y > 2400:
                y -= 543
            if 1 <= m <= 12:
                return y, m
        _fatal(f"invalid yyyymm: '{yyyymm}' — use YYYYMM (e.g. 202608)")

    if fy_be_val is not None and month_val is not None:
        try:
            fy = int(str(fy_be_val).strip())
        except ValueError:
            _fatal(f"invalid fiscal year: '{fy_be_val}'")
        m_str = str(month_val).strip()
        if m_str.isdigit():
            m = int(m_str)
        else:
            m = MONTH_MAP_EN.get(m_str.upper(), MONTH_MAP_TH.get(m_str, 0))
        if not (1 <= m <= 12):
            _fatal(f"invalid month: '{month_val}'")
        ce_y = (fy - 543) - (1 if m >= 10 else 0)
        return ce_y, m

    if month_val is not None:
        m_str = str(month_val).strip().replace("-", "").replace("/", "")
        if len(m_str) == 6 and m_str.isdigit():
            return parse_month_year_params(yyyymm=m_str)
        if year_val is not None:
            try:
                y = int(str(year_val).strip())
                if y > 2400:
                    y -= 543
            except ValueError:
                _fatal(f"invalid year: '{year_val}'")
            if m_str.isdigit():
                m = int(m_str)
            else:
                m = MONTH_MAP_EN.get(m_str.upper(), MONTH_MAP_TH.get(m_str, 0))
            if 1 <= m <= 12:
                return y, m
        now = datetime.date.today()
        m = int(m_str) if m_str.isdigit() else MONTH_MAP_EN.get(m_str.upper(), MONTH_MAP_TH.get(m_str, 0))
        if 1 <= m <= 12:
            return now.year, m
        _fatal(f"invalid month: '{month_val}'")

    _fatal("yyyymm (e.g. 202608) or fy_be+month required")
    raise ValueError("Invalid parameters")


def find_matching_daily_docs_for_month(year: int, month: int) -> list[dict]:
    """Find available daily 'NL & NWB DDMMYY' docs for that month from Google Drive.
    Filters by DDMMYY matching target month and excludes weekends (Mon-Fri weekdays only).
    """
    target_mm = f"{month:02d}"
    target_yy_ce = f"{year % 100:02d}"
    target_yy_be = f"{(year + 543) % 100:02d}"

    files: list[dict] = []
    page = None
    while True:
        params = {
            "q": "name contains 'NL' and mimeType='application/vnd.google-apps.document' and trashed=false",
            "fields": "nextPageToken,files(id,name,modifiedTime,webViewLink)",
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
            "pageSize": "100",
        }
        if page:
            params["pageToken"] = page
        data = _api("GET", DRIVE, params=params)
        files.extend(data.get("files", []))
        page = data.get("nextPageToken")
        if not page or len(files) >= 300:
            break

    matched: list[dict] = []
    seen_dates: set[datetime.date] = set()

    for f in files:
        fname = f.get("name", "").strip()
        m = re.search(r'(\d{2})(\d{2})(\d{2})', fname)
        if not m:
            continue
        d_s, m_s, y_s = m.group(1), m.group(2), m.group(3)
        if m_s != target_mm:
            continue
        if y_s != target_yy_ce and y_s != target_yy_be:
            continue
        try:
            d_i = int(d_s)
            d_obj = datetime.date(year, month, d_i)
        except ValueError:
            continue

        if d_obj.weekday() >= 5:
            continue

        if d_obj in seen_dates:
            continue
        seen_dates.add(d_obj)

        matched.append({
            "id": f["id"],
            "name": fname,
            "url": f.get("webViewLink", f"https://docs.google.com/document/d/{f['id']}/edit"),
            "date": d_obj,
            "date_iso": d_obj.isoformat(),
            "date_display": format_thai_western(d_obj),
            "day": d_i,
            "modified": f.get("modifiedTime", ""),
        })

    matched.sort(key=lambda x: x["date"])
    return matched


def preview_month_rundown_fill(year: int, month: int, monthly_doc_id: str | None = None) -> dict:
    """Preview all matching daily docs and planned insertions/replacements for the whole month."""
    sample_date = datetime.date(year, month, 1)
    monthly_info = None

    if monthly_doc_id and str(monthly_doc_id).strip():
        m_id = extract_doc_id(monthly_doc_id)
        m_meta = _api("GET", f"{DRIVE}/{m_id}", params={"fields": "id,name,webViewLink", "supportsAllDrives": "true"})
        monthly_info = {
            "id": m_meta.get("id", m_id),
            "name": m_meta.get("name", "Target Monthly Doc"),
            "url": m_meta.get("webViewLink", f"https://docs.google.com/document/d/{m_id}/edit"),
        }
    else:
        monthly_info = find_default_monthly_rundown_doc(sample_date)

    if not monthly_info:
        _fatal(f"Monthly compilation doc for {THAI_MONTHS[month - 1]} {be_year(year)} not found — provide target monthly_doc_id")

    m_doc = _api("GET", f"https://docs.googleapis.com/v1/documents/{monthly_info['id']}", params={"includeTabsContent": "true"})
    tabs = m_doc.get("tabs", [])
    if tabs:
        content = tabs[0].get("documentTab", {}).get("body", {}).get("content", [])
        if not content:
            content = tabs[0].get("body", {}).get("content", [])
    else:
        content = m_doc.get("body", {}).get("content", [])

    existing_blocks = parse_monthly_doc_blocks(content)
    existing_dates = [b["date"].isoformat() for b in existing_blocks]

    matching_docs = find_matching_daily_docs_for_month(year, month)
    matching_with_actions = []
    for d in matching_docs:
        action = "replace" if d["date_iso"] in existing_dates else "insert"
        matching_with_actions.append({
            "id": d["id"],
            "name": d["name"],
            "url": d["url"],
            "date": d["date_iso"],
            "date_iso": d["date_iso"],
            "date_display": d["date_display"],
            "day": d["day"],
            "action": action,
        })

    return {
        "dry_run": True,
        "month": f"{year}{month:02d}",
        "month_display": f"{THAI_MONTHS[month - 1]} {be_year(year)}",
        "year": year,
        "month_num": month,
        "fy_be": fy_be(year, month),
        "target_monthly_doc": {
            **monthly_info,
            "existing_dates": existing_dates,
            "total_existing_days": len(existing_blocks),
        },
        "matching_docs": matching_with_actions,
        "counts": {
            "total_matched": len(matching_docs),
            "to_insert": sum(1 for d in matching_with_actions if d["action"] == "insert"),
            "to_replace": sum(1 for d in matching_with_actions if d["action"] == "replace"),
        },
    }


def execute_month_rundown_fill(year: int, month: int, monthly_doc_id: str | None = None, dry_run: bool = False) -> dict:
    """Run execute_rundown_fill for each matching daily doc in the target month.
    Idempotent per day.
    """
    prev = preview_month_rundown_fill(year, month, monthly_doc_id)
    if dry_run:
        return prev

    target = prev["target_monthly_doc"]
    m_id = target["id"]
    matching_docs = prev.get("matching_docs", [])

    days_filled = []
    days_skipped = []

    for d in matching_docs:
        try:
            res = execute_rundown_fill(d["id"], monthly_doc_id=m_id, dry_run=False)
            days_filled.append({
                "date": d["date_iso"],
                "date_display": d["date_display"],
                "doc_id": d["id"],
                "doc_name": d["name"],
                "headlines": res.get("headline_count", len(res.get("headlines", []))),
                "action": res.get("target_monthly_doc", {}).get("action", "inserted"),
            })
        except Exception as e:
            days_skipped.append({
                "date": d["date_iso"],
                "doc_id": d["id"],
                "doc_name": d["name"],
                "reason": str(e),
            })

    return {
        "success": True,
        "dry_run": False,
        "month": prev["month"],
        "month_display": prev["month_display"],
        "year": year,
        "month_num": month,
        "fy_be": prev["fy_be"],
        "target_monthly_doc": {
            "id": target["id"],
            "name": target["name"],
            "url": target["url"],
        },
        "days_filled": days_filled,
        "days_skipped": days_skipped,
        "counts": {
            "total_matched": len(matching_docs),
            "filled": len(days_filled),
            "skipped": len(days_skipped),
        },
    }


def list_recent_daily_docs(limit: int = 15) -> list[dict]:
    """List recent daily 'NL & NWB' script docs from Drive for picker."""
    data = _api("GET", DRIVE, params={
        "q": "name contains 'NL' and mimeType='application/vnd.google-apps.document' and trashed=false",
        "fields": "files(id,name,modifiedTime,webViewLink)",
        "orderBy": "modifiedTime desc",
        "pageSize": str(limit),
        "supportsAllDrives": "true",
        "includeItemsFromAllDrives": "true",
    })
    files = data.get("files", [])
    res = []
    for f in files:
        fname = f.get("name", "")
        if "NL" in fname.upper() and ("NWB" in fname.upper() or "RUNDOWN" in fname.upper() or re.search(r'\d{4,6}', fname)):
            res.append({
                "id": f["id"],
                "name": fname,
                "url": f.get("webViewLink", f"https://docs.google.com/document/d/{f['id']}/edit"),
                "modified": f.get("modifiedTime", ""),
            })
    return res


# --- Sub-tab ③: NL Document Generator (Bulk 36 Docs for FY) -------------

# FY BE = calendar BE year of its October (Thai FY: 1 Oct – 30 Sep).
# e.g. FY 2569 = Oct 2026 (BE 2569) → Sep 2027 (BE 2570): Oct-Dec share the FY
# number, Jan-Sep carry +1. (Fixed 2026-07-08 — was off by one FY, Naz brief.)
MONTHS_FY_ORDER = [
    {"period": 1, "month": 10, "name_th": "ตุลาคม", "year_offset": -1},
    {"period": 2, "month": 11, "name_th": "พฤศจิกายน", "year_offset": -1},
    {"period": 3, "month": 12, "name_th": "ธันวาคม", "year_offset": -1},
    {"period": 4, "month": 1, "name_th": "มกราคม", "year_offset": 0},
    {"period": 5, "month": 2, "name_th": "กุมภาพันธ์", "year_offset": 0},
    {"period": 6, "month": 3, "name_th": "มีนาคม", "year_offset": 0},
    {"period": 7, "month": 4, "name_th": "เมษายน", "year_offset": 0},
    {"period": 8, "month": 5, "name_th": "พฤษภาคม", "year_offset": 0},
    {"period": 9, "month": 6, "name_th": "มิถุนายน", "year_offset": 0},
    {"period": 10, "month": 7, "name_th": "กรกฎาคม", "year_offset": 0},
    {"period": 11, "month": 8, "name_th": "สิงหาคม", "year_offset": 0},
    {"period": 12, "month": 9, "name_th": "กันยายน", "year_offset": 0},
]


def period_date_range(period: int, fy_be: int) -> tuple[datetime.date, datetime.date, int]:
    """Derive (start_ce, end_ce, cal_be) for given period (1-12) and fiscal year BE.

    Rule (full calendar month — matches the reference doc '๑ - ๓๐ พฤศจิกายน ๒๕๖๙'):
    - period p covers the 1st through the last day of its calendar month
      (period 1 = 1–31 Oct, period 2 = 1–30 Nov, ..., period 12 = 1–30 Sep).
    - cal_be is the ACTUAL Buddhist-Era year of that month:
      Oct/Nov/Dec share the FY number, Jan-Sep carry +1 (MONTHS_FY_ORDER year_offset).
      e.g. period 4 of FY 2569 = Jan 2027 = BE 2570 while the fiscal year stays 2569.
    """
    info = next((m for m in MONTHS_FY_ORDER if m["period"] == period), None)
    if not info:
        raise ValueError(f"invalid period: {period} (must be 1-12)")
    cal_be = fy_be + info["year_offset"]
    cal_ce = cal_be - 543
    month = info["month"]
    last_day = calendar.monthrange(cal_ce, month)[1]
    start_ce = datetime.date(cal_ce, month, 1)
    end_ce = datetime.date(cal_ce, month, last_day)
    return start_ce, end_ce, cal_be


def format_main_report_range(start_d: datetime.date, end_d: datetime.date) -> str:
    """Format date range for main report header in Thai numerals.
    Same-month range (the normal full-month case) renders like the reference doc:
    '๑ - ๓๐ พฤศจิกายน ๒๕๖๙' (first day - last day Thai-month BE-year, year once).
    Cross-month/cross-year ranges keep the explicit form:
    '๒๑ กรกฎาคม - ๒๐ สิงหาคม ๒๕๖๙' or '๒๑ ธันวาคม ๒๕๖๘ - ๒๐ มกราคม ๒๕๖๙'."""
    start_day_th = to_thai_digits(start_d.day)
    end_day_th = to_thai_digits(end_d.day)
    if (start_d.year, start_d.month) == (end_d.year, end_d.month):
        month_th = THAI_MONTHS[start_d.month - 1]
        year_th = to_thai_digits(be_year(end_d.year))
        return f"{start_day_th} - {end_day_th} {month_th} {year_th}"

    start_be = be_year(start_d.year)
    end_be = be_year(end_d.year)
    start_month_th = THAI_MONTHS[start_d.month - 1]
    end_month_th = THAI_MONTHS[end_d.month - 1]
    end_year_th = to_thai_digits(end_be)

    if start_be == end_be:
        return f"{start_day_th} {start_month_th} - {end_day_th} {end_month_th} {end_year_th}"
    else:
        start_year_th = to_thai_digits(start_be)
        return f"{start_day_th} {start_month_th} {start_year_th} - {end_day_th} {end_month_th} {end_year_th}"


def build_qr_fill_requests(period: int, fy_be: int) -> list[dict]:
    """Construct Docs API batchUpdate requests for QR cover doc."""
    start_d, end_d, cal_be = period_date_range(period, fy_be)
    start_be = be_year(start_d.year)
    end_be = be_year(end_d.year)
    start_month_th = THAI_MONTHS[start_d.month - 1]
    end_month_th = THAI_MONTHS[end_d.month - 1]

    # Target date range string: western digits, Thai month names, space + en-dash (\u2013) + space
    target_range = f"{start_d.day} {start_month_th} {start_be} \u2013 {end_d.day} {end_month_th} {end_be}"

    return [
        {
            "replaceAllText": {
                "containsText": {
                    "text": "....5......",
                    "matchCase": True,
                },
                "replaceText": f"....{period}......",
            }
        },
        {
            "replaceAllText": {
                "containsText": {
                    "text": "21 กุมภาพันธ์ 2569 \u2013 20 มีนาคม 2569",
                    "matchCase": True,
                },
                "replaceText": target_range,
            }
        },
    ]


def fill_qr_doc(doc_id: str, period: int, fy_be: int) -> dict:
    """Fill copied QR cover doc via Docs API batchUpdate."""
    clean_id = doc_id.split("/d/")[-1].split("/")[0].split("?")[0].strip()
    requests = build_qr_fill_requests(period, fy_be)
    return _api("POST", f"https://docs.googleapis.com/v1/documents/{clean_id}:batchUpdate", body={"requests": requests})


MAIN_REPORT_RANGE_PLACEHOLDER = "ตั้งแต่วันที่ ๑ ตุลาคม - ๒๐ ตุลาคม ๒๕๖๘"
MAIN_REPORT_PERIOD_PLACEHOLDER = "งวดที่ X"
MAIN_REPORT_FY_PLACEHOLDER = "ปีงบประมาณ XXXX"
NBT_BRIEF_LINE = "รายการ NBT WORLD BRIEF (ภาคค่ำ)"

# Legacy template indices (freshly-copied TEMPLATE_LOG layout): the sample day
# slots live at [208, 417). Only used when no document JSON is supplied.
LEGACY_TEMPLATE_DELETE_START = 208
LEGACY_TEMPLATE_DELETE_END = 417


def _doc_paragraph_texts(doc_json: dict) -> list[tuple[str, int, int]]:
    """Extract (text, startIndex, endIndex) for every body paragraph of a
    Docs API documents.get response (mirrors the real API JSON shape)."""
    out: list[tuple[str, int, int]] = []
    content = (doc_json.get("body") or {}).get("content", []) or []
    for elem in content:
        para = elem.get("paragraph")
        if not para:
            continue
        text = "".join(
            (el.get("textRun") or {}).get("content", "")
            for el in para.get("elements", []) or []
        )
        out.append((text, elem.get("startIndex", 0), elem.get("endIndex", 0)))
    return out


def _find_main_report_anchor(doc_json: dict) -> tuple[int, int]:
    """Locate the in-place fill anchor from a documents.get response.

    Returns (anchor_index, delete_end_index):
    - anchor_index = endIndex of the paragraph containing 'ตั้งแต่วันที่'
      (the range line) — everything after it is old sample/weekday content.
    - delete_end_index = endIndex of the LAST body paragraph minus 1, keeping
      the final '\n' that precedes the section break. Computed from the
      returned structure — never hardcoded.
    """
    paras = _doc_paragraph_texts(doc_json)
    anchor = None
    for text, _start, end in paras:
        if "ตั้งแต่วันที่" in text:
            anchor = end
            break
    if anchor is None:
        raise ValueError(
            "range line ('ตั้งแต่วันที่') not found in doc — wrong template or layout changed"
        )
    last_end = max(end for _, _, end in paras)
    return anchor, last_end - 1


def _doc_fill_state(doc_json: dict) -> dict:
    """Inspect a read doc for idempotence: does it still carry the scaffold
    placeholders, and does it already contain filled weekday lines?"""
    text = "".join(t for t, _s, _e in _doc_paragraph_texts(doc_json))
    return {
        "has_period_placeholder": MAIN_REPORT_PERIOD_PLACEHOLDER in text,
        "has_range_placeholder": MAIN_REPORT_RANGE_PLACEHOLDER in text,
        "has_weekday_lines": NBT_BRIEF_LINE in text,
    }


def plan_main_report_fill(period: int, fy_be: int) -> dict:
    """Pure (no network) preview of what fill_main_report_doc would write:
    first line, range line, weekday count, first/last weekday lines."""
    start_d, end_d, cal_be = period_date_range(period, fy_be)
    weekdays = weekdays_in_range(start_d, end_d)
    date_lines = [f"วันที่ {format_thai_numerals(d)}" for d in weekdays]
    return {
        "period": period,
        "fy_be": fy_be,
        "cal_be": cal_be,
        "start": start_d.isoformat(),
        "end": end_d.isoformat(),
        "first_line": f"รายงานผลการปฏิบัติงานงวดที่ {to_thai_digits(period)} ปีงบประมาณ {to_thai_digits(fy_be)}",
        "range_line": f"ตั้งแต่วันที่ {format_main_report_range(start_d, end_d)}",
        "weekday_count": len(weekdays),
        "first_weekday_line": date_lines[0] if date_lines else None,
        "last_weekday_line": date_lines[-1] if date_lines else None,
    }


def build_main_report_fill_requests(period: int, fy_be: int, doc_json: dict | None = None) -> list[dict]:
    """Construct Docs API batchUpdate requests for main report doc (header + day-slots).

    doc_json: optional documents.get response. When given, the delete/insert
    anchor is computed dynamically from THAT document (in-place fill of existing
    scaffold docs — indices are never stale/hardcoded). When None, the legacy
    freshly-copied-template layout (208..417) is assumed.
    """
    start_d, end_d, cal_be = period_date_range(period, fy_be)
    weekdays = weekdays_in_range(start_d, end_d)
    period_th = to_thai_digits(period)
    fy_th = to_thai_digits(fy_be)
    target_range_th = format_main_report_range(start_d, end_d)

    if doc_json is None:
        anchor = LEGACY_TEMPLATE_DELETE_START
        delete_end = LEGACY_TEMPLATE_DELETE_END
    else:
        anchor, delete_end = _find_main_report_anchor(doc_json)

    # 1. Delete old sample/weekday content after the range line
    requests: list[dict] = []
    if delete_end > anchor:
        requests.append({
            "deleteContentRange": {
                "range": {
                    "startIndex": anchor,
                    "endIndex": delete_end,
                }
            }
        })

    # 2. Insert new weekday slot lines at the anchor
    full_text = ""
    style_requests: list[dict] = []
    cur_offset = anchor

    for d in weekdays:
        d_th = format_thai_numerals(d)
        date_line = f"วันที่ {d_th}\n"
        show1_line = "รายการ NEWSLINE\n"
        show2_line = "รายการ NBT WORLD BRIEF (ภาคค่ำ)\n"
        blank_line = "\n"

        # Date header: 14pt bold underline Sarabun
        style_requests.append({
            "updateTextStyle": {
                "range": {
                    "startIndex": cur_offset,
                    "endIndex": cur_offset + len(date_line),
                },
                "textStyle": {
                    "bold": True,
                    "underline": True,
                    "fontSize": {"magnitude": 14, "unit": "PT"},
                    "weightedFontFamily": {"fontFamily": "Sarabun", "weight": 400},
                },
                "fields": "bold,underline,fontSize,weightedFontFamily",
            }
        })
        cur_offset += len(date_line)

        # Show 1 line: 12pt plain Sarabun
        style_requests.append({
            "updateTextStyle": {
                "range": {
                    "startIndex": cur_offset,
                    "endIndex": cur_offset + len(show1_line),
                },
                "textStyle": {
                    "bold": False,
                    "underline": False,
                    "fontSize": {"magnitude": 12, "unit": "PT"},
                    "weightedFontFamily": {"fontFamily": "Sarabun", "weight": 400},
                },
                "fields": "bold,underline,fontSize,weightedFontFamily",
            }
        })
        cur_offset += len(show1_line)

        # Show 2 line: 12pt plain Sarabun
        style_requests.append({
            "updateTextStyle": {
                "range": {
                    "startIndex": cur_offset,
                    "endIndex": cur_offset + len(show2_line),
                },
                "textStyle": {
                    "bold": False,
                    "underline": False,
                    "fontSize": {"magnitude": 12, "unit": "PT"},
                    "weightedFontFamily": {"fontFamily": "Sarabun", "weight": 400},
                },
                "fields": "bold,underline,fontSize,weightedFontFamily",
            }
        })
        cur_offset += len(show2_line)

        cur_offset += len(blank_line)
        full_text += date_line + show1_line + show2_line + blank_line

    requests.append({
        "insertText": {
            "location": {"index": anchor},
            "text": full_text,
        }
    })
    requests.extend(style_requests)

    # 3. Header replacements via replaceAllText
    requests.append({
        "replaceAllText": {
            "containsText": {"text": MAIN_REPORT_PERIOD_PLACEHOLDER, "matchCase": True},
            "replaceText": f"งวดที่ {period_th}",
        }
    })
    requests.append({
        "replaceAllText": {
            "containsText": {"text": MAIN_REPORT_FY_PLACEHOLDER, "matchCase": True},
            "replaceText": f"ปีงบประมาณ {fy_th}",
        }
    })
    requests.append({
        "replaceAllText": {
            "containsText": {"text": MAIN_REPORT_RANGE_PLACEHOLDER, "matchCase": True},
            "replaceText": f"ตั้งแต่วันที่ {target_range_th}",
        }
    })

    return requests


def fill_main_report_doc(doc_id: str, period: int, fy_be: int) -> dict:
    """Fill an EXISTING main report scaffold doc IN PLACE via the Docs API.

    Reads the doc first (documents.get) so the delete/insert indices are
    computed from the real returned structure — safe for scaffolds created by
    older runs whose layout differs from a fresh template copy. Idempotent:
    a doc with no 'งวดที่ X' placeholder that already carries NBT WORLD BRIEF
    weekday lines is returned as skipped WITHOUT any batchUpdate.
    """
    clean_id = doc_id.split("/d/")[-1].split("/")[0].split("?")[0].strip()
    doc = _api("GET", f"https://docs.googleapis.com/v1/documents/{clean_id}")
    title = doc.get("title", "")
    start_d, end_d, cal_be = period_date_range(period, fy_be)
    weekdays = weekdays_in_range(start_d, end_d)

    state = _doc_fill_state(doc)
    if not state["has_period_placeholder"] and state["has_weekday_lines"]:
        return {
            "skipped": "already filled",
            "doc_id": clean_id,
            "title": title,
            "period": period,
            "fy_be": fy_be,
            "weekday_count": len(weekdays),
        }

    requests = build_main_report_fill_requests(period, fy_be, doc_json=doc)
    resp = _api("POST", f"https://docs.googleapis.com/v1/documents/{clean_id}:batchUpdate", body={"requests": requests})
    return {
        "filled": True,
        "doc_id": clean_id,
        "title": title,
        "period": period,
        "fy_be": fy_be,
        "weekday_count": len(weekdays),
        "response": resp,
    }


def build_docgen_plan(fy_be: int, period: int | None = None) -> list[dict]:
    """Generate plan for 36 docs (12 months × 3 templates) or 3 docs for a single period."""
    periods = []
    items = MONTHS_FY_ORDER
    if period is not None:
        try:
            p_num = int(period)
        except Exception:
            raise ValueError(f"invalid period: '{period}'")
        items = [info for info in MONTHS_FY_ORDER if info["period"] == p_num]
        if not items:
            raise ValueError(f"period must be 1-12, got: {period}")

    for info in items:
        p = info["period"]
        p_str = f"{p:02d}"
        cal_be = fy_be + info["year_offset"]
        m_name = info["name_th"]

        cover_name = f"{p_str} ใบรายงานผลการปฏิบัติงาน แบบ QR Code {m_name} {cal_be} ณอรรฆย์ โรจนสุวรรณ"
        log_name = f"{p_str} รายงานผลการปฏิบัติงาน {m_name} {cal_be}"
        rundown_name = f"{p_str} รันดาวน์ {m_name} {cal_be}"

        docs = [
            {"type": "cover", "name": cover_name, "template_id": TEMPLATE_COVER},
            {"type": "log", "name": log_name, "template_id": TEMPLATE_LOG},
            {"type": "rundown", "name": rundown_name, "template_id": TEMPLATE_RUNDOWN},
        ]
        periods.append({
            "period": p_str,
            "period_num": p,
            "month_num": info["month"],
            "month_thai": m_name,
            "cal_be_year": cal_be,
            "docs": docs,
        })
    return periods


def preview_docgen(fy_be: int | str, period: int | None = None) -> dict:
    """Preview planned documents and check which ones already exist in target FY folder."""
    try:
        fy = int(str(fy_be).strip())
    except Exception:
        _fatal(f"invalid fiscal year: '{fy_be}'")
        raise

    p_num = None
    if period is not None and str(period).strip():
        try:
            p_num = int(str(period).strip())
        except Exception:
            _fatal(f"invalid period: '{period}'")
            raise
        if p_num < 1 or p_num > 12:
            _fatal(f"period must be 1-12, got: {p_num}")
            raise ValueError(f"period must be 1-12, got: {p_num}")

    folder_id, folder_name, folder_created = find_or_create_fy_folder(DEST_ROOT_FOLDER, fy, dry=True)
    plan_periods = build_docgen_plan(fy, period=p_num)

    existing_files_map = {}
    if folder_id:
        files = find_existing_files(folder_id)
        for f in files:
            fname = f.get("name", "").strip()
            if not fname.startswith("###"):
                existing_files_map[fname] = f

    total_docs = 0
    existing_count = 0
    to_create_count = 0

    for p in plan_periods:
        for d in p["docs"]:
            total_docs += 1
            d_name = d["name"]
            if d_name in existing_files_map:
                ex = existing_files_map[d_name]
                d["exists"] = True
                d["id"] = ex["id"]
                d["url"] = ex.get("webViewLink", f"https://docs.google.com/document/d/{ex['id']}/edit")
                existing_count += 1
            else:
                d["exists"] = False
                to_create_count += 1

    return {
        "dry_run": True,
        "fy_be": fy,
        "period": p_num,
        "folder": {
            "id": folder_id,
            "name": folder_name,
            "exists": bool(folder_id),
        },
        "periods": plan_periods,
        "total_planned": total_docs,
        "existing_count": existing_count,
        "to_create_count": to_create_count,
    }


def generate_bulk_docs(fy_be: int | str, period: int | None = None, dry_run: bool = False) -> dict:
    """Duplicate templates for fiscal year into target FY folder and fill QR + main report.
    If period (1-12) given, generates only that period's 3 docs.
    Idempotent: skips docs that already exist by name.
    """
    try:
        fy = int(str(fy_be).strip())
    except Exception:
        _fatal(f"invalid fiscal year: '{fy_be}'")
        raise

    p_num = None
    if period is not None and str(period).strip():
        try:
            p_num = int(str(period).strip())
        except Exception:
            _fatal(f"invalid period: '{period}'")
            raise
        if p_num < 1 or p_num > 12:
            _fatal(f"period must be 1-12, got: {p_num}")
            raise ValueError(f"period must be 1-12, got: {p_num}")

    if dry_run:
        return preview_docgen(fy, period=p_num)

    folder_id, folder_name, folder_created = find_or_create_fy_folder(DEST_ROOT_FOLDER, fy, dry=False)
    if not folder_id:
        _fatal(f"Failed to find or create folder for FY {fy}")

    plan_periods = build_docgen_plan(fy, period=p_num)
    existing_files = find_existing_files(folder_id)
    existing_map = {f.get("name", "").strip(): f for f in existing_files if not f.get("name", "").startswith("###")}

    created = []
    skipped = []

    for p in plan_periods:
        for d in p["docs"]:
            d_name = d["name"]
            if d_name in existing_map:
                ex = existing_map[d_name]
                skipped.append({
                    "name": d_name,
                    "id": ex["id"],
                    "url": ex.get("webViewLink", f"https://docs.google.com/document/d/{ex['id']}/edit"),
                    "type": d["type"],
                    "period": p["period"],
                })
            else:
                new_id, new_name, new_link = copy_file(d["template_id"], d_name, folder_id)
                # Fill content based on doc type
                if d["type"] == "cover":
                    fill_qr_doc(new_id, p["period_num"], fy)
                elif d["type"] == "log":
                    fill_main_report_doc(new_id, p["period_num"], fy)
                # rundown is copy-only (no fill)

                created.append({
                    "name": new_name,
                    "id": new_id,
                    "url": new_link,
                    "type": d["type"],
                    "period": p["period"],
                })

    return {
        "success": True,
        "dry_run": False,
        "fy_be": fy,
        "period": p_num,
        "folder": {
            "id": folder_id,
            "name": folder_name,
        },
        "created": created,
        "skipped": skipped,
        "total_planned": sum(len(p["docs"]) for p in plan_periods),
        "created_count": len(created),
        "skipped_count": len(skipped),
    }


# --- Sub-tab 2: Monthly Report Show Link Auto-fill (NEWSLINE & NBT WB) ---


def _thai_date_header_to_ce(header_text: str) -> datetime.date | None:
    """Parse 'วันที่ DD <thai-month> <be-year>' -> CE date.

    DD may be western or Thai numerals, zero-padded or single digit.
    Month via THAI_MONTHS (or MONTH_MAP_TH / MONTH_MAP_EN). Year BE -> CE (year - 543).
    """
    if not header_text or not isinstance(header_text, str):
        return None
    # Normalize thai numerals to western 0-9
    s = header_text.strip().translate(str.maketrans("๐๑๒๓๔๕๖๗๘๙", "0123456789"))
    m = re.search(r'วันที่\s*(\d{1,2})\s+([^\s0-9]+)\s+(\d{2,4})', s)
    if not m:
        return None
    day = int(m.group(1))
    mon_str = m.group(2).strip()
    year = int(m.group(3))

    mon = None
    if mon_str in THAI_MONTHS:
        mon = THAI_MONTHS.index(mon_str) + 1
    elif mon_str in MONTH_MAP_TH:
        mon = MONTH_MAP_TH[mon_str]
    elif mon_str.upper() in MONTH_MAP_EN:
        mon = MONTH_MAP_EN[mon_str.upper()]
    else:
        for i, tm in enumerate(THAI_MONTHS):
            if tm in mon_str or mon_str in tm:
                mon = i + 1
                break
    if not mon:
        return None

    if year > 2400:
        ce_year = year - 543
    elif year < 100:
        ce_year = 2000 + year
    else:
        ce_year = year

    try:
        return datetime.date(ce_year, mon, day)
    except ValueError:
        return None


def _extract_show_run_info(p: dict, target: str) -> dict:
    """Find start/end index and link status for show title within a paragraph."""
    elements = p.get("elements", [])
    p_text = "".join(e.get("textRun", {}).get("content", "") for e in elements)

    start_char = p_text.find(target)
    if start_char == -1:
        target_clean = target.split("(")[0].strip()
        start_char = p_text.find(target_clean)
        if start_char == -1:
            start_char = 0
            end_char = len(p_text)
        else:
            end_char = start_char + len(target_clean)
    else:
        end_char = start_char + len(target)

    offset = 0
    doc_start = None
    doc_end = None
    linked = False
    url = None

    for e in elements:
        tr = e.get("textRun", {})
        c = tr.get("content", "")
        e_len = len(c)
        e_doc_start = e.get("startIndex", 0)
        e_char_start = offset
        e_char_end = offset + e_len

        overlap_start = max(start_char, e_char_start)
        overlap_end = min(end_char, e_char_end)
        if overlap_start < overlap_end:
            if doc_start is None:
                doc_start = e_doc_start + (start_char - e_char_start)
            doc_end = e_doc_start + (end_char - e_char_start)
            style = tr.get("textStyle", {})
            link = style.get("link", {})
            if link and link.get("url"):
                linked = True
                url = link.get("url")
        offset += e_len

    if doc_start is None:
        p_start = p.get("startIndex", 0)
        doc_start = p_start + start_char
        doc_end = p_start + end_char

    return {
        "start": doc_start,
        "end": doc_end,
        "linked": linked,
        "url": url,
    }


def parse_report_slots(doc_data: dict) -> list[dict]:
    """Parse Google Doc body into weekday report slots with show link ranges.

    Returns per weekday:
    [{date_ce, date_display, newsline:{start,end,linked,url}, nbtwb:{start,end,linked,url}}, ...]
    """
    tabs = doc_data.get("tabs", [])
    if tabs:
        content = tabs[0].get("documentTab", {}).get("body", {}).get("content", [])
        if not content:
            content = tabs[0].get("body", {}).get("content", [])
    else:
        content = doc_data.get("body", {}).get("content", [])

    slots: list[dict] = []
    current_slot: dict | None = None

    for el in content:
        if "paragraph" not in el:
            continue
        p = el["paragraph"]
        elements = p.get("elements", [])
        p_text = "".join(e.get("textRun", {}).get("content", "") for e in elements)
        p_strip = p_text.strip()

        d_ce = _thai_date_header_to_ce(p_strip)
        if d_ce is not None:
            if current_slot is not None:
                slots.append(current_slot)
            current_slot = {
                "date_ce": d_ce,
                "date_display": p_strip,
                "newsline": None,
                "nbtwb": None,
            }
            continue

        if current_slot is not None:
            if "NEWSLINE" in p_text and not current_slot["newsline"]:
                current_slot["newsline"] = _extract_show_run_info(p, "NEWSLINE")
            elif ("NBT WORLD BRIEF" in p_text or "WORLD BRIEF" in p_text or "ภาคค่ำ" in p_text) and not current_slot["nbtwb"]:
                target = "NBT WORLD BRIEF (ภาคค่ำ)" if "NBT WORLD BRIEF (ภาคค่ำ)" in p_text else (
                    "NBT WORLD BRIEF" if "NBT WORLD BRIEF" in p_text else "WORLD BRIEF"
                )
                current_slot["nbtwb"] = _extract_show_run_info(p, target)

    if current_slot is not None:
        slots.append(current_slot)

    # Normalize None show slots
    res = []
    for s in slots:
        res.append({
            "date_ce": s["date_ce"],
            "date_display": s["date_display"],
            "newsline": s["newsline"] or {"start": 0, "end": 0, "linked": False, "url": None},
            "nbtwb": s["nbtwb"] or {"start": 0, "end": 0, "linked": False, "url": None},
        })
    return res


def _brave_search_newsline(date_ce: datetime.date | str, fetch_fn=None) -> str | None:
    """Query Brave Search for full NEWSLINE show on Facebook.

    Query: NBT NEWSLINE <D> <Month-en> <YYYY>
    Scans results for facebook.com/nbtworld/videos/.../<digits>
    Returns canonical URL https://www.facebook.com/nbtworld/videos/<videoid>/ or None.
    """
    if isinstance(date_ce, str):
        try:
            date_ce = datetime.date.fromisoformat(date_ce)
        except Exception:
            return None

    api_key = os.environ.get("BRAVE_API_KEY", "").strip()
    d_day = date_ce.day
    d_mon_en = ENGLISH_MONTHS[date_ce.month - 1].capitalize()
    d_year = date_ce.year
    query = f"NBT NEWSLINE {d_day} {d_mon_en} {d_year}"
    url = f"https://api.search.brave.com/res/v1/web/search?q={urllib.parse.quote(query)}&count=10"
    headers = {
        "X-Subscription-Token": api_key,
        "Accept": "application/json",
    }

    try:
        if fetch_fn is not None:
            data = fetch_fn(url, headers)
        else:
            if not api_key:
                return None
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = json.loads(resp.read().decode("utf-8"))

        if not isinstance(data, dict):
            return None

        results = data.get("web", {}).get("results", [])
        if not results:
            results = data.get("results", [])

        for item in results:
            item_url = item.get("url", "")
            if not item_url:
                continue
            m = re.search(r'facebook\.com/(?:nbtworld/videos/(?:.+/)?|watch/\?v=)(\d+)', item_url)
            if m:
                video_id = m.group(1)
                return f"https://www.facebook.com/nbtworld/videos/{video_id}/"
    except Exception:
        return None

    return None


_FB_VIDEO_RE = re.compile(r'facebook\.com/nbtworld/videos/([^\s"\')]+)/(\d+)/?')


def _jina_fetch(url: str, timeout: int = 30) -> str:
    """Fetch a URL as markdown via Jina Reader (keyless: r.jina.ai/<url>)."""
    req = urllib.request.Request(f"https://r.jina.ai/{url}")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _ddg_search_newsline(date_ce: datetime.date | str, fetch_fn=None) -> str | None:
    """DuckDuckGo (via Jina) fallback for the full NEWSLINE show video.

    Same strict query as the Brave lane; correctness is proven by the URL
    itself — FB slug URLs carry 'newsline-<d>-<month>-<yyyy>', so a match
    cannot be a neighboring day. (Loosened queries on any engine silently
    return adjacent days' videos — never loosen the query.)
    Returns canonical https://www.facebook.com/nbtworld/videos/<id>/ or None.
    """
    if isinstance(date_ce, str):
        try:
            date_ce = datetime.date.fromisoformat(date_ce)
        except Exception:
            return None

    d_day = date_ce.day
    d_mon_en = ENGLISH_MONTHS[date_ce.month - 1].capitalize()
    d_year = date_ce.year
    query = f"NBT NEWSLINE {d_day} {d_mon_en} {d_year}"
    try:
        if fetch_fn is not None:
            md = fetch_fn(query)
        else:
            md = _jina_fetch(f"https://duckduckgo.com/html/?q={urllib.parse.quote(query)}")
    except Exception:
        return None

    need = f"newsline-{d_day}-{d_mon_en.lower()}-{d_year}"
    for slug, vid in _FB_VIDEO_RE.findall(urllib.parse.unquote(md)):
        if need in slug.lower():
            return f"https://www.facebook.com/nbtworld/videos/{vid}/"
    return None


_FB_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"
_FB_VID_PATH = re.compile(r'facebook\.com/([^/]+)/videos/(?:([^/?#]+)/)?(\d+)/?')
_FB_REEL = re.compile(r'facebook\.com/reel/(\d+)')
_FB_WATCH = re.compile(r'[?&]v=(\d+)')
_NL_SLUG_DATE = re.compile(r'newsline-(\d{1,2})-([a-z]+)-(\d{4})')


def _fb_canonical(url: str) -> dict | None:
    """Fast path (no network): canonicalize a URL already in videos/<slug>/<id>,
    videos/<id>, reel/<id> or watch?v=<id> form to <page>/videos/<id>/.
    A NEWSLINE date embedded in the slug (newsline-<d>-<month>-<yyyy>) is
    returned as date_iso so callers can map the link to a report day."""
    if not url:
        return None
    m = _FB_VID_PATH.search(url)
    if m:
        page, slug, vid = m.groups()
        date_iso = None
        if slug:
            dm = _NL_SLUG_DATE.search(slug.lower())
            if dm and dm.group(2).upper() in MONTH_MAP_EN:
                mon = MONTH_MAP_EN[dm.group(2).upper()]
                date_iso = f"{int(dm.group(3)):04d}-{mon:02d}-{int(dm.group(1)):02d}"
        return {"url": f"https://www.facebook.com/{page}/videos/{vid}/",
                "video_id": vid, "date_iso": date_iso}
    m = _FB_REEL.search(url)
    if m:
        return {"url": f"https://www.facebook.com/nbtworld/videos/{m.group(1)}/",
                "video_id": m.group(1), "date_iso": None}
    m = _FB_WATCH.search(url)
    if m:
        return {"url": f"https://www.facebook.com/nbtworld/videos/{m.group(1)}/",
                "video_id": m.group(1), "date_iso": None}
    return None


def resolve_fb_link(url: str, fetch_fn=None) -> dict | None:
    """Canonicalize any public Facebook video link to <page>/videos/<id>/.

    Share links (share/v/<code>, fb.watch/<code>) and post links resolve via
    one public page fetch + the og:url tag (no auth needed). Returns
    {url, video_id, date_iso} or None when the link isn't a usable FB video.
    """
    got = _fb_canonical((url or "").strip())
    if got:
        return got
    final_url = ""
    try:
        if fetch_fn is not None:
            html = fetch_fn((url or "").strip())
        else:
            req = urllib.request.Request((url or "").strip(), headers={"User-Agent": _FB_UA})
            with urllib.request.urlopen(req, timeout=20) as resp:
                html = resp.read(200_000).decode("utf-8", errors="replace")
                final_url = resp.geturl()
    except Exception:
        return None
    m = re.search(r'(?:og:url"\s*content=|canonical"\s*href=)"([^"]+)"', html or "")
    if m:
        got = _fb_canonical(m.group(1))
        if got:
            return got
    return _fb_canonical(final_url)


def fetch_yt_listing(runner=None) -> list[tuple[str, str]]:
    """Fetch recent video listing from @NBTWorldOfficial via yt-dlp."""
    yt_bin = os.path.expanduser("~/.local/bin/yt-dlp")
    if not os.path.exists(yt_bin):
        import shutil
        yt_bin = shutil.which("yt-dlp") or "yt-dlp"

    cmd = [
        yt_bin,
        "--flat-playlist",
        "--no-warnings",
        "--print", "%(title)s|%(id)s",
        "--playlist-end", "120",
        "https://www.youtube.com/@NBTWorldOfficial/videos",
    ]

    try:
        if runner is not None:
            out_str = runner(cmd)
        else:
            import subprocess
            p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
            out_str = p.stdout if p.returncode == 0 else ""
    except Exception:
        out_str = ""

    results = []
    if out_str:
        for line in out_str.splitlines():
            line = line.strip()
            if "|" in line:
                parts = line.split("|", 1)
                results.append((parts[0].strip(), parts[1].strip()))
    return results


def _yt_nbtwb_evening(
    date_ce: datetime.date | str,
    cached_listing: list[tuple[str, str]] | None = None,
    runner=None,
) -> str | None:
    """Find YouTube video URL for NBT World Brief Evening edition for target date.

    Matches 'NBT World Brief <D> <Month-en> <YYYY> (Evening)'
    Returns 'https://www.youtube.com/watch?v=<id>' or None.
    """
    if isinstance(date_ce, str):
        try:
            date_ce = datetime.date.fromisoformat(date_ce)
        except Exception:
            return None

    if cached_listing is None:
        cached_listing = fetch_yt_listing(runner=runner)

    d_day = date_ce.day
    d_mon_en = ENGLISH_MONTHS[date_ce.month - 1].capitalize()
    d_mon_abbr = d_mon_en[:3]
    d_year = date_ce.year

    pattern = re.compile(
        rf'NBT\s+World\s+Brief\s+0?{d_day}\s+(?:{d_mon_en}|{d_mon_abbr})\s+{d_year}\s*\(Evening\)',
        re.IGNORECASE,
    )

    for title, vid_id in cached_listing:
        if pattern.search(title):
            if "Evening" in title or "evening" in title:
                return f"https://www.youtube.com/watch?v={vid_id}"

    return None


def preview_report_autofill(
    doc_id: str,
    doc_data: dict | None = None,
    brave_fn=None,
    ddg_fn=None,
    yt_fn=None,
    yt_listing: list[tuple[str, str]] | None = None,
    manual_links: dict[str, str] | None = None,
) -> dict:
    """Scan report Doc, find unlinked show slots, search links for NEWSLINE & NBT WB."""
    clean_id = extract_doc_id(doc_id)
    if not clean_id:
        _fatal("doc_id is required")

    if doc_data is None:
        doc_data = _api("GET", f"https://docs.googleapis.com/v1/documents/{clean_id}", params={"includeTabsContent": "true"})

    title = doc_data.get("title", "")
    slots = parse_report_slots(doc_data)

    cached_yt = yt_listing
    days = []
    missing = []
    errors: list[str] = []
    manual_links = manual_links or {}

    for slot in slots:
        date_ce = slot["date_ce"]
        date_display = slot["date_display"]
        nl_info = slot["newsline"]
        nbtwb_info = slot["nbtwb"]
        day_key = date_ce.isoformat() if isinstance(date_ce, datetime.date) else str(date_ce)

        # 1. NEWSLINE — manual paste first (human-verified; any FB link form,
        # resolved to canonical), then Brave → DDG-via-Jina (slug-verified).
        # When any search fn is injected the caller owns the whole chain (no
        # implicit network in tests); only the no-injection path goes live.
        manual = manual_links.get(day_key) or manual_links.get(date_display)
        manual_ok = False
        if nl_info.get("linked") and nl_info.get("url"):
            newsline_url = nl_info["url"]
        elif manual:
            resolved = resolve_fb_link(manual)
            if resolved:
                newsline_url, manual_ok = resolved["url"], True
            else:
                newsline_url = None
                errors.append(f"manual {day_key}: could not resolve FB link")
        else:
            if brave_fn is not None or ddg_fn is not None:
                newsline_url = ((brave_fn(date_ce) if brave_fn else None)
                                or (ddg_fn(date_ce) if ddg_fn else None))
            else:
                newsline_url = _brave_search_newsline(date_ce) or _ddg_search_newsline(date_ce)

        # 2. NBT WB Evening
        if nbtwb_info.get("linked") and nbtwb_info.get("url"):
            nbtwb_url = nbtwb_info["url"]
        else:
            if yt_fn is not None:
                nbtwb_url = yt_fn(date_ce)
            else:
                if cached_yt is None:
                    cached_yt = fetch_yt_listing()
                nbtwb_url = _yt_nbtwb_evening(date_ce, cached_listing=cached_yt)

        day_entry = {
            "date_display": date_display,
            "date_ce": day_key,
            "newsline_url": newsline_url,
            "nbtwb_url": nbtwb_url,
            "newsline_linked": bool(nl_info.get("linked")),
            "nbtwb_linked": bool(nbtwb_info.get("linked")),
            "newsline_manual": manual_ok,
            "newsline_slot": nl_info,
            "nbtwb_slot": nbtwb_info,
        }
        days.append(day_entry)

        which_miss = []
        if not newsline_url:
            which_miss.append("newsline")
        if not nbtwb_url:
            which_miss.append("nbtwb")
        if which_miss:
            missing.append({
                "date_display": date_display,
                "which": which_miss,
            })

    return {
        "doc": {
            "id": clean_id,
            "name": title,
            "url": f"https://docs.google.com/document/d/{clean_id}/edit",
        },
        "days": days,
        "missing": missing,
        "errors": errors,
        "total_days": len(days),
        "filled_count": sum(1 for d in days if d["newsline_url"] and d["nbtwb_url"]),
    }


def apply_report_autofill(
    doc_id: str,
    dry_run: bool = False,
    preview_data: dict | None = None,
    doc_data: dict | None = None,
    brave_fn=None,
    ddg_fn=None,
    yt_fn=None,
    yt_listing: list[tuple[str, str]] | None = None,
    manual_links: dict[str, str] | None = None,
) -> dict:
    """Auto-fill found show video links into Google Doc via batchUpdate."""
    clean_id = extract_doc_id(doc_id)
    if not clean_id:
        _fatal("doc_id is required")

    prev = preview_data or preview_report_autofill(
        doc_id=doc_id,
        doc_data=doc_data,
        brave_fn=brave_fn,
        ddg_fn=ddg_fn,
        yt_fn=yt_fn,
        yt_listing=yt_listing,
        manual_links=manual_links,
    )

    requests = []
    filled = []

    for day in prev.get("days", []):
        nl_filled = False
        nbtwb_filled = False

        # Newsline
        if not day.get("newsline_linked") and day.get("newsline_url"):
            slot = day.get("newsline_slot", {})
            s_idx = slot.get("start")
            e_idx = slot.get("end")
            if s_idx is not None and e_idx is not None and s_idx < e_idx:
                requests.append({
                    "updateTextStyle": {
                        "range": {
                            "startIndex": s_idx,
                            "endIndex": e_idx,
                        },
                        "textStyle": {
                            "link": {
                                "url": day["newsline_url"],
                            },
                        },
                        "fields": "link",
                    }
                })
                nl_filled = True

        # NBT WB
        if not day.get("nbtwb_linked") and day.get("nbtwb_url"):
            slot = day.get("nbtwb_slot", {})
            s_idx = slot.get("start")
            e_idx = slot.get("end")
            if s_idx is not None and e_idx is not None and s_idx < e_idx:
                requests.append({
                    "updateTextStyle": {
                        "range": {
                            "startIndex": s_idx,
                            "endIndex": e_idx,
                        },
                        "textStyle": {
                            "link": {
                                "url": day["nbtwb_url"],
                            },
                        },
                        "fields": "link",
                    }
                })
                nbtwb_filled = True

        if nl_filled or nbtwb_filled or day.get("newsline_linked") or day.get("nbtwb_linked"):
            filled.append({
                "date": day["date_display"],
                "newsline": nl_filled or bool(day.get("newsline_linked")),
                "nbtwb": nbtwb_filled or bool(day.get("nbtwb_linked")),
            })

    if not dry_run and requests:
        _api("POST", f"https://docs.googleapis.com/v1/documents/{clean_id}:batchUpdate", body={"requests": requests})

    return {
        "doc": prev["doc"],
        "filled": filled,
        "missing": prev.get("missing", []),
        "requests": len(requests),
        "requests_list": requests,
        "dry_run": dry_run,
    }


def list_report_docs(
    root_folder: str = DEST_ROOT_FOLDER,
    list_folders_fn=None,
    list_files_fn=None,
    limit: int = 60,
) -> list[dict]:
    """List fillable monthly report Google Docs from FY subfolders in DEST_ROOT_FOLDER.

    Enumerate FY subfolders under root_folder (named 'งบประมาณ <be-year>').
    In each, list files and keep only:
      - Google Docs (mimeType == 'application/vnd.google-apps.document')
      - Name contains 'รายงานผลการปฏิบัติงาน'
      - Name does NOT contain 'ใบรายงาน' (QR-code variant)
      - Name does NOT start with '###' (templates)
      - Name does NOT contain '-OLD'

    Returns [{'id', 'name', 'url'}] sorted by modifiedTime descending.
    """
    _list_folders = list_folders_fn or list_subfolders
    _list_files = list_files_fn or find_existing_files

    folders = _list_folders(root_folder)
    fy_folders = [f for f in folders if "งบประมาณ" in f.get("name", "")]
    target_folders = fy_folders if fy_folders else folders

    all_matched = []
    for f in target_folders:
        fid = f.get("id")
        if not fid:
            continue
        files = _list_files(fid)
        for item in files:
            fname = item.get("name", "")
            mime = item.get("mimeType", "")
            if mime != "application/vnd.google-apps.document":
                continue
            if "รายงานผลการปฏิบัติงาน" not in fname:
                continue
            if "ใบรายงาน" in fname:
                continue
            if fname.strip().startswith("###"):
                continue
            if "-OLD" in fname:
                continue
            all_matched.append(item)

    all_matched.sort(
        key=lambda x: str(x.get("modifiedTime") or x.get("modified") or ""),
        reverse=True,
    )

    res = []
    for item in all_matched[:limit]:
        res.append({
            "id": item["id"],
            "name": item["name"],
            "url": item.get("webViewLink") or item.get("url") or f"https://docs.google.com/document/d/{item['id']}/edit",
        })
    return res


# --- CLI entrypoint ------------------------------------------------------


def main(argv=None):
    if argv is None:
        argv = sys.argv[1:]

    # Subcommand routing
    if argv and argv[0] == "report-list":
        p = argparse.ArgumentParser(description="List fillable monthly report Google Docs")
        p.add_argument("--limit", type=int, default=60)
        args = p.parse_args(argv[1:])
        res = list_report_docs(limit=args.limit)
        print(json.dumps(res, ensure_ascii=False))
        return

    if argv and argv[0] == "daily-docs":
        p = argparse.ArgumentParser(description="List recent daily docs")
        p.add_argument("--limit", type=int, default=15)
        args = p.parse_args(argv[1:])
        res = list_recent_daily_docs(limit=args.limit)
        print(json.dumps(res, ensure_ascii=False))
        return

    if argv and argv[0] == "report-autofill":
        p = argparse.ArgumentParser(description="NEWSLINE Report doc link auto-fill")
        p.add_argument("--doc-id", required=True, help="Report Doc ID or URL")
        p.add_argument("--apply", action="store_true", help="Apply updates to Google Doc (default is preview)")
        p.add_argument("--dry-run", action="store_true", help="Dry run preview mode")
        p.add_argument("--manual-link", action="append", default=None,
                       metavar="DATE=URL", help="Manual NEWSLINE link for a day (DATE=FB-url, repeatable)")
        args = p.parse_args(argv[1:])
        manual = {}
        for pair in args.manual_link or []:
            if "=" in pair:
                k, v = pair.split("=", 1)
                manual[k.strip()] = v.strip()
        dry = not args.apply or args.dry_run
        if args.apply and not args.dry_run:
            res = apply_report_autofill(args.doc_id, dry_run=False, manual_links=manual)
        else:
            res = preview_report_autofill(args.doc_id, manual_links=manual)
        print(json.dumps(res, ensure_ascii=False))
        return

    if argv and argv[0] == "rundown":
        p = argparse.ArgumentParser(description="NEWSLINE Rundown extraction and monthly doc fill")
        p.add_argument("command", nargs="?", choices=["fill", "preview", "fill-month", "preview-month"], default="fill")
        p.add_argument("--doc-id", default=None, help="Daily doc ID or URL")
        p.add_argument("--monthly-doc-id", default=None, help="Target monthly doc ID (optional)")
        p.add_argument("--month", default=None, help="Target month YYYYMM (e.g. 202608) or month number (1-12)")
        p.add_argument("--fy-be", default=None, help="Fiscal year BE (e.g. 2569)")
        p.add_argument("--year", default=None, help="CE year (e.g. 2026)")
        p.add_argument("--dry-run", action="store_true", help="Dry run preview mode")
        args = p.parse_args(argv[1:])
        dry = args.dry_run or args.command in ("preview", "preview-month")

        if args.command in ("fill-month", "preview-month") or (args.month and not args.doc_id):
            y, m = parse_month_year_params(yyyymm=args.month, fy_be_val=args.fy_be, month_val=args.month, year_val=args.year)
            res = execute_month_rundown_fill(y, m, monthly_doc_id=args.monthly_doc_id, dry_run=dry)
            print(json.dumps(res, ensure_ascii=False))
            return

        if not args.doc_id:
            _fatal("doc-id is required for single day fill (or use fill-month with --month)")

        res = execute_rundown_fill(args.doc_id, args.monthly_doc_id, dry_run=dry)
        print(json.dumps(res, ensure_ascii=False))
        return

    if argv and argv[0] == "docgen":
        p = argparse.ArgumentParser(description="NEWSLINE Document Generator (bulk 36 docs for FY or single period)")
        p.add_argument("command", nargs="?", choices=["generate", "preview"], default="generate")
        p.add_argument("--fy-be", required=True, help="Fiscal year BE (e.g. 2569)")
        p.add_argument("--period", type=int, default=None, help="Optional period no. (1-12) to generate single period")
        p.add_argument("--dry-run", action="store_true", help="Dry run preview mode")
        args = p.parse_args(argv[1:])
        dry = args.dry_run or args.command == "preview"
        res = generate_bulk_docs(args.fy_be, period=args.period, dry_run=dry)
        print(json.dumps(res, ensure_ascii=False))
        return

    if argv and argv[0] == "fill-scaffold":
        p = argparse.ArgumentParser(description="Fill an EXISTING NEWSLINE monthly report scaffold doc IN PLACE (Docs API)")
        p.add_argument("--doc-id", required=True, help="Scaffold Doc ID or URL (must already exist in Drive)")
        p.add_argument("--period", type=int, required=True, help="Period no. (งวดที่, 1-12)")
        p.add_argument("--fy-be", type=int, required=True, help="Fiscal year BE (e.g. 2569)")
        p.add_argument("--dry-run", action="store_true", help="Print the plan only — no read, no write")
        args = p.parse_args(argv[1:])
        if args.dry_run:
            plan = plan_main_report_fill(args.period, args.fy_be)
            plan.update({"dry_run": True, "doc_id": args.doc_id})
            print(json.dumps(plan, ensure_ascii=False))
            return
        res = fill_main_report_doc(args.doc_id, args.period, args.fy_be)
        print(json.dumps(res, ensure_ascii=False))
        return

    if argv and argv[0] == "fill-scaffold-batch":
        p = argparse.ArgumentParser(
            description="Fill several EXISTING scaffold docs — one --period per --doc-id (repeatable pairs)")
        p.add_argument("--doc-id", action="append", required=True, help="Scaffold Doc ID or URL (repeatable)")
        p.add_argument("--period", action="append", type=int, required=True, help="Period no. matching each --doc-id (repeatable)")
        p.add_argument("--fy-be", type=int, required=True, help="Fiscal year BE (e.g. 2569)")
        args = p.parse_args(argv[1:])
        if len(args.doc_id) != len(args.period):
            _fatal(f"--doc-id/--period count mismatch: {len(args.doc_id)} doc-ids vs {len(args.period)} periods")
        results: list[dict] = []
        failures: list[dict] = []
        for did, per in zip(args.doc_id, args.period):
            try:
                results.append(fill_main_report_doc(did, per, args.fy_be))
            except SystemExit:
                # _api surfaced a handled failure (_fatal already printed the
                # full error body to stdout) — stop THIS doc, keep going.
                failures.append({"doc_id": did, "period": per, "error": "Google API call failed (see _fatal above)"})
            except Exception as e:
                failures.append({"doc_id": did, "period": per, "error": str(e)})
        print(json.dumps({
            "fy_be": args.fy_be,
            "total": len(args.doc_id),
            "filled_count": sum(1 for r in results if r.get("filled")),
            "skipped_count": sum(1 for r in results if r.get("skipped")),
            "failed_count": len(failures),
            "results": results,
            "failures": failures,
        }, ensure_ascii=False))
        return

    # Default / legacy monthly-reports generator
    if argv and argv[0] == "monthly-report":
        argv = argv[1:]

    p = argparse.ArgumentParser(description="NEWSLINE Reports generator.")
    p.add_argument("--period", required=True, help="Period no. (งวดที่, e.g. 5 or 11)")
    p.add_argument("--start", required=True, help="Start date (YYYY-MM-DD)")
    p.add_argument("--end", required=True, help="End date (YYYY-MM-DD)")
    p.add_argument("--dry-run", action="store_true", help="Preview mode (no writes)")
    p.add_argument("command", nargs="?", choices=["generate", "preview"], default="generate")
    args = p.parse_args(argv)

    start_d = parse_date(args.start)
    end_d = parse_date(args.end)
    dry = args.dry_run or args.command == "preview"

    res = generate_reports(args.period, start_d, end_d, dry_run=dry)
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()


