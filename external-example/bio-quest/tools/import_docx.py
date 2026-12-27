#!/usr/bin/env python3
"""把学科网风格的周测 Word 文档解析成闯关网站可用的题库 JSON。

用法：
    python tools/import_docx.py <输入docx> <周次key，如 week02> <输出json>

说明：
- 自动提取题干、A-D 选项、来源省份、难度系数、参考答案和图片。
- 解析出的 knowledge / explanation 默认为空字符串，需由教师补充后发布。
- 图片会被复制到 output json 同级的 assets/<week_key>/ 目录。
"""
from __future__ import annotations

import json
import re
import shutil
import sys
import zipfile
from pathlib import Path

NS = {
    'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
}

QUESTION_RE = re.compile(r'^\s*(\d+)\s*[.．、]\s*\[([^\]]*)\]\s*(.*)$')
OPTION_RE = re.compile(r'^\s*([A-D])\s*[.．、]\s*(.*)$')


def node_text(xml_paragraph: str) -> str:
    """Return visible text of a w:p element (including tabs as spaces)."""
    text = ''.join(re.findall(r'<w:t[^>]*>(.*?)</w:t>', xml_paragraph, re.S))
    text = text.replace('&amp;', '&').replace('&lt;', '<').replace('&gt;', '>')
    text = re.sub(r'<[^>]+>', '', text)
    return text


def parse_answers(document_xml: str) -> dict[int, str]:
    answers: dict[int, str] = {}
    tables = re.findall(r'<w:tbl[ >].*?</w:tbl>', document_xml, re.S)
    for table in tables:
        rows = re.findall(r'<w:tr[ >].*?</w:tr>', table, re.S)
        if len(rows) < 2:
            continue
        for i in range(0, len(rows) - 1, 2):
            number_cells = re.findall(r'<w:tc[ >].*?</w:tc>', rows[i], re.S)
            answer_cells = re.findall(r'<w:tc[ >].*?</w:tc>', rows[i + 1], re.S)
            for n_cell, a_cell in zip(number_cells, answer_cells):
                n = node_text(n_cell).strip()
                a = node_text(a_cell).strip().upper()
                if n.isdigit() and a in 'ABCD' and len(a) == 1:
                    answers[int(n)] = a
    return answers


def parse(path: Path, week_key: str, output: Path) -> dict:
    with zipfile.ZipFile(path) as archive:
        document_xml = archive.read('word/document.xml').decode('utf-8')
        rels_xml = archive.read('word/_rels/document.xml.rels').decode('utf-8')

    rel_map = dict(re.findall(r'Id="([^"]+)"[^>]*Target="([^"]+)"', rels_xml))
    paragraphs = re.findall(r'<w:p[ >].*?</w:p>', document_xml, re.S)
    answers = parse_answers(document_xml)

    questions: list[dict] = []
    current: dict | None = None
    for para in paragraphs:
        text = node_text(para).strip()
        if current is not None and ('<w:drawing' in para or '<w:pict' in para):
            embed = re.search(r'r:embed="([^"]+)"', para)
            if embed:
                target = rel_map.get(embed.group(1), '')
                current['image'] = f'assets/{week_key}/{Path(target).name}'
        if not text:
            continue
        match = QUESTION_RE.match(text)
        if match:
            number = int(match.group(1))
            meta = match.group(2)
            source_parts = meta.split('·')
            difficulty = source_parts[-1] if source_parts and re.fullmatch(r'0\.\d+', source_parts[-1]) else '0.85'
            source = '·'.join(source_parts[:-1]) if len(source_parts) > 1 else meta
            current = {
                'id': f'{week_key}-q{number}',
                'number': number,
                'stem': match.group(3).strip(),
                'options': {},
                'answer': answers.get(number, ''),
                'source': source,
                'difficulty': float(difficulty),
                'image': '',
                'knowledge': '',
                'explanation': '',
            }
            questions.append(current)
            continue
        if current is None:
            continue
        option = OPTION_RE.match(text)
        if option:
            # A single Word line can contain several options separated by spaces.
            markers = list(re.finditer(r'([A-D])\s*[．.、]', text))
            for index, marker in enumerate(markers):
                start = marker.end()
                end = markers[index + 1].start() if index + 1 < len(markers) else len(text)
                current['options'][marker.group(1)] = text[start:end].strip()
            continue

    # copy images (site root is the parent of data/ when output lives in data/)
    site_root = output.parent.parent if output.parent.name == 'data' else output.parent
    asset_dir = site_root / 'assets' / week_key
    asset_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path) as archive:
        for name in archive.namelist():
            if name.startswith('word/media/') and not name.endswith('/'):
                target = asset_dir / Path(name).name
                with archive.open(name) as src, target.open('wb') as dst:
                    shutil.copyfileobj(src, dst)

    payload = {
        'weekKey': week_key,
        'title': f'第 {week_key.replace("week", "")} 周周测',
        'subtitle': path.stem,
        'sourceFile': path.name,
        'questions': questions,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')
    return payload


def main() -> None:
    if len(sys.argv) != 4:
        raise SystemExit('Usage: python import_docx.py <docx> <week_key> <output_json>')
    docx = Path(sys.argv[1]).resolve()
    week_key = sys.argv[2]
    output = Path(sys.argv[3]).resolve()
    result = parse(docx, week_key, output)
    print(f'Parsed {len(result["questions"])} questions -> {output}')
    missing_answers = [q['number'] for q in result['questions'] if not q['answer']]
    if missing_answers:
        print('WARNING: missing answers for:', missing_answers)


if __name__ == '__main__':
    main()
