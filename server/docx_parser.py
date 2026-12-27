"""把 Word 试卷解析成题目草稿（题干 / 选项 / 答案 / 图片 / 难度）。

兼容「学科网」式排版：
    1. [2024·北京·0.94] 题干……
    A．选项一   B．选项二   C．选项三   D．选项四
    答案表：两行一组，上行题号，下行答案字母

解析结果只是草稿，answer/explanation 缺失会由教师端补。
"""
from __future__ import annotations

import io
import re
import zipfile
import zlib
from pathlib import Path, PurePosixPath
from typing import Any

MAX_DOCX_BYTES = 16 * 1024 * 1024
MAX_DOCX_MEMBERS = 1024
MAX_DOCX_ENTRY_BYTES = 8 * 1024 * 1024
MAX_DOCX_EXPANDED_BYTES = 32 * 1024 * 1024
MAX_DOCX_COMPRESSION_RATIO = 200

QUESTION_RE = re.compile(r"^\s*(\d+)\s*[.．、]\s*\[([^\]]*)\]\s*(.*)$")
OPTION_RE = re.compile(r"^\s*([A-D])\s*[.．、]\s*")
ANSWER_LETTERS = "ABCD"

W_NS = {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
}


def _xml_text(fragment: str) -> str:
    text = "".join(re.findall(r"<w:t(?=[ >])[^>]*>(.*?)</w:t>", fragment, re.S))
    return (
        text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .strip()
    )


def _parse_answer_tables(document_xml: str) -> dict[int, str]:
    answers: dict[int, str] = {}
    for table in re.findall(r"<w:tbl[ >].*?</w:tbl>", document_xml, re.S):
        rows = re.findall(r"<w:tr[ >].*?</w:tr>", table, re.S)
        if len(rows) < 2:
            continue
        for i in range(0, len(rows) - 1, 2):
            number_cells = re.findall(r"<w:tc[ >].*?</w:tc>", rows[i], re.S)
            answer_cells = re.findall(r"<w:tc[ >].*?</w:tc>", rows[i + 1], re.S)
            for number_cell, answer_cell in zip(number_cells, answer_cells):
                number = _xml_text(number_cell)
                letter = _xml_text(answer_cell).upper()
                if number.isdigit() and len(letter) == 1 and letter in ANSWER_LETTERS:
                    answers[int(number)] = letter
    return answers


def _read_docx(blob: bytes) -> tuple[str, str, dict[str, bytes]]:
    if not isinstance(blob, bytes) or not 0 < len(blob) <= MAX_DOCX_BYTES:
        raise ValueError("docx 必须是非空文件，大小不超过 16 MiB")
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as archive:
            entries = archive.infolist()
            if len(entries) > MAX_DOCX_MEMBERS:
                raise ValueError("docx 内文件数量超过限制")
            names: set[str] = set()
            total = 0
            for entry in entries:
                name = entry.filename
                path = PurePosixPath(name)
                if name in names or path.is_absolute() or ".." in path.parts or "\\" in name or ":" in name or "\x00" in name:
                    raise ValueError("docx 包含重复或不安全的文件路径")
                names.add(name)
                total += entry.file_size
                if entry.flag_bits & 1 or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                    raise ValueError("不支持加密或特殊压缩的 docx")
                if entry.file_size > MAX_DOCX_ENTRY_BYTES or total > MAX_DOCX_EXPANDED_BYTES:
                    raise ValueError("docx 解压大小超过限制")
                if entry.file_size > max(1, entry.compress_size) * MAX_DOCX_COMPRESSION_RATIO:
                    raise ValueError("docx 压缩比超过限制")
            if "word/document.xml" not in names:
                raise ValueError("docx 内缺少 word/document.xml")

            def read(name: str) -> bytes:
                with archive.open(name) as file:
                    data = file.read(MAX_DOCX_ENTRY_BYTES + 1)
                if len(data) > MAX_DOCX_ENTRY_BYTES:
                    raise ValueError("docx 解压大小超过限制")
                return data

            document_xml = read("word/document.xml").decode("utf-8")
            rels_xml = read("word/_rels/document.xml.rels").decode("utf-8") if "word/_rels/document.xml.rels" in names else ""
            if re.search(r"<!\s*(?:DOCTYPE|ENTITY)\b", document_xml + rels_xml, re.I):
                raise ValueError("docx 包含不支持的 XML 声明")
            media: dict[str, bytes] = {}
            for entry in entries:
                if entry.filename.startswith("word/media/") and not entry.is_dir():
                    name = PurePosixPath(entry.filename).name
                    if name in media:
                        raise ValueError("docx 包含同名图片")
                    media[name] = read(entry.filename)
            return document_xml, rels_xml, media
    except (zipfile.BadZipFile, zipfile.LargeZipFile, RuntimeError, NotImplementedError, UnicodeError, EOFError, OSError, zlib.error) as error:
        raise ValueError("不是有效的 .docx 文件（文件损坏或使用了不支持的格式）") from error


def parse_docx(blob: bytes, set_id: str) -> dict[str, Any]:
    """返回 {"questions": [...], "media": {filename: bytes}, "warnings": [...]}"""
    document_xml, rels_xml, media = _read_docx(blob)

    rel_map: dict[str, str] = {}
    for rel_id, target in re.findall(r'Id="([^"]+)"[^>]*Target="([^"]+)"', rels_xml):
        rel_map[rel_id] = Path(target).name

    answers = _parse_answer_tables(document_xml)
    questions: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    warnings: list[str] = []

    for paragraph in re.findall(r"<w:p[ >].*?</w:p>", document_xml, re.S):
        text = _xml_text(paragraph)

        # 图片：先挂到当前题目上，后续由 API 转成 /assets/... 路径
        if current is not None and ("<w:drawing" in paragraph or "<w:pict" in paragraph):
            embed = re.search(r'r:embed="([^"]+)"', paragraph)
            if embed and embed.group(1) in rel_map:
                current["_imageFile"] = rel_map[embed.group(1)]
                media.setdefault(rel_map[embed.group(1)], b"")

        if not text:
            continue

        match = QUESTION_RE.match(text)
        if match:
            number = int(match.group(1))
            meta = match.group(2)
            parts = [p for p in meta.split("·") if p]
            difficulty = 0.85
            if parts and re.fullmatch(r"0\.\d+", parts[-1]):
                difficulty = float(parts.pop())
            current = {
                "id": f"{set_id}-q{number}",
                "number": number,
                "type": "single_choice",
                "stem": match.group(3).strip(),
                "options": {},
                "answer": answers.get(number, ""),
                "difficulty": difficulty,
                "source": "·".join(parts),
                "knowledge": [],
                "image": "",
                "explanation": "",
                "level": "",
            }
            questions.append(current)
            continue

        if current is None:
            continue

        option = OPTION_RE.match(text)
        if option:
            markers = list(re.finditer(r"([A-D])\s*[．.、]", text))
            for index, marker in enumerate(markers):
                end = markers[index + 1].start() if index + 1 < len(markers) else len(text)
                current["options"][marker.group(1)] = text[marker.end():end].strip()

    for question in questions:
        if not question.get("answer"):
            warnings.append(f"第 {question['number']} 题缺少答案")
        if len(question["options"]) != 4:
            warnings.append(f"第 {question['number']} 题选项不足 4 个")
    if not questions:
        warnings.append("未识别到题目，请确认文档格式")

    return {"questions": questions, "media": media, "warnings": warnings}


def assign_levels(questions: list[dict[str, Any]], groups: int = 6) -> None:
    """按题量切关卡（与前端 buildLevels 的 range 对齐）。"""
    total = len(questions)
    if not total:
        return
    groups = min(groups, max(1, (total + 4) // 5))
    per = -(-total // groups)
    for index, question in enumerate(questions):
        question["level"] = f"L{min(groups, index // per + 1)}"
