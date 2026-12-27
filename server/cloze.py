import hashlib
import json
import re
import unicodedata
from collections import defaultdict

if __package__:
    from .catalog import _identifier, _text, now
else:
    from catalog import _identifier, _text, now


def _dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=True)


def _digest(value):
    return hashlib.sha256(_dump(value).encode()).hexdigest()


def _items(value, limit):
    if not isinstance(value, list) or len(value) > limit:
        raise ValueError(f'列表无效或超过 {limit} 项')
    return value


def _ids(values):
    return list(dict.fromkeys(_identifier(v) for v in _items(values, 500)))


def _records(values, limit):
    seen = set()
    for item in _items(values, limit):
        if not isinstance(item, dict):
            raise ValueError('词条或章节格式错误')
        key = _identifier(item.get('id'))
        if key in seen:
            raise ValueError('词条或章节 ID 重复')
        seen.add(key)
        yield key, item


def _terms(raw, points):
    terms, pools = {}, defaultdict(dict)
    used = defaultdict(set)
    for key, item in _records(raw, 5000):
        name = _text(item.get('name'), '词条', 100, True)
        aliases = [_text(v, '别名', 100, True) for v in _items(item.get('aliases', []), 30)]
        names = {unicodedata.normalize('NFKC', v).casefold() for v in [name, *aliases]}
        ids = _ids(item.get('pointIds'))
        enabled = item.get('enabled', True)
        if not ids or not points.issuperset(ids) or type(enabled) is not bool:
            raise ValueError(f'{name}：请选择有效考点并检查启用状态')
        terms[key] = dict(id=key, name=name, aliases=aliases, pointIds=ids, enabled=enabled)
        for point in ids:
            if names & used[point]:
                raise ValueError(f'{name}：同一考点下的词条或别名重复')
            used[point].update(names)
            if enabled:
                pools[point][key] = dict(id=key, name=name)
    return terms, pools


def _lesson(key, item, terms, pools):
    published = item.get('published', False)
    if type(published) is not bool:
        raise ValueError('发布状态无效')
    title = _text(item.get('title'), '章节标题', 160, True)
    text = _text(item.get('text'), '原文', 50000, published)
    blanks = _items(item.get('blanks'), 300)
    markers = re.findall(r'\{\{([0-9]+)\}\}', text)
    if (published and not blanks or len(markers) != text.count('{{') or len(markers) != text.count('}}')
            or sorted(markers) != sorted(str(i + 1) for i in range(len(blanks)))):
        raise ValueError(f'{title}：请检查原文空位与编号，每个编号须出现一次')
    book = _text(item.get('book', ''), '教材册', 160)
    chapter = _text(item.get('chapter', ''), '章', 160)
    lesson = dict(id=key, book=book, chapter=chapter, title=title, text=text, published=published, blanks=[])
    pack = dict(id=key, book=book, chapter=chapter, title=title, text=text, blanks=[])
    budget = 10000
    for index, blank in enumerate(blanks, 1):
        if not isinstance(blank, dict):
            raise ValueError('空位格式错误')
        answer = _identifier(blank.get('termId'))
        point = _identifier(blank.get('pointId'))
        prefer, exclude = _ids(blank.get('prefer', [])), _ids(blank.get('exclude', []))
        assigned = [answer, *prefer, *exclude]
        if len(set(assigned)) != len(assigned) or any(
                i not in terms or point not in terms[i]['pointIds'] for i in assigned):
            raise ValueError(f'{title} 第 {index} 空：词条须属于当前考点且不能同时优先和排除')
        lesson['blanks'].append(dict(termId=answer, pointId=point, prefer=prefer, exclude=exclude))
        if not published:
            continue
        pool = pools[point]
        preferred = [pool[i] for i in prefer if i in pool]
        skip = set(assigned)
        others = [v for k, v in pool.items() if k not in skip]
        if answer not in pool or len(preferred) + len(others) < 3:
            raise ValueError(f'{title} 第 {index} 空：须启用答案并提供至少 3 个可用干扰项')
        budget -= len(preferred) + len(others)
        if budget < 0:
            raise ValueError(f'{title}：候选词过多，请拆分章节或细分考点')
        pack['blanks'].append(dict(pointId=point, answer=pool[answer], preferred=preferred, others=others))
    return lesson, pack


class ClozeService:
    def __init__(self, store):
        self.store = store

    def catalog(self):
        with self.store._conn() as conn:
            row = conn.execute('SELECT revision,data FROM cloze_catalog WHERE id=1').fetchone()
            return dict(revision=row[0], **json.loads(row[1])) if row else dict(revision='0', terms=[], lessons=[])

    def save(self, payload):
        with self.store._write() as conn:
            current = conn.execute('SELECT revision FROM cloze_catalog WHERE id=1').fetchone()
            if payload.get('revision') != (current[0] if current else '0'):
                raise ValueError('教材 revision 已更新，请重新加载后再保存')
            points = {r[0] for r in conn.execute('SELECT id FROM points')}
            terms, pools = _terms(payload.get('terms'), points)
            data = dict(terms=list(terms.values()), lessons=[])
            conn.execute('DELETE FROM cloze_packs')
            remaining = 16 * 1024 * 1024
            for key, item in _records(payload.get('lessons'), 500):
                lesson, pack = _lesson(key, item, terms, pools)
                data['lessons'].append(lesson)
                if lesson['published']:
                    encoded = _dump(pack)
                    remaining -= len(encoded.encode())
                    if remaining < 0:
                        raise ValueError('已发布教材练习包总量超过 16 MiB')
                    conn.execute('INSERT INTO cloze_packs VALUES (?,?,?,?,?)',
                                 (key, pack['title'], len(pack['blanks']), _digest(pack), encoded))
            conn.execute('DELETE FROM cloze_points')
            referenced = {p for t in terms.values() for p in t['pointIds']}
            conn.executemany('INSERT INTO cloze_points VALUES (?)', ((p,) for p in referenced))
            revision = _digest(data)
            conn.execute('INSERT OR REPLACE INTO cloze_catalog VALUES (1,?,?)', (revision, _dump(data)))
            return dict(revision=revision, **data)

    def lessons(self):
        with self.store._conn() as conn:
            return {'lessons': [dict(id=r['id'], title=r['title'], count=r['count'], revision=r['revision'],
                                     book=json.loads(r['data']).get('book', ''),
                                     chapter=json.loads(r['data']).get('chapter', ''))
                                for r in conn.execute('SELECT id,title,count,revision,data FROM cloze_packs ORDER BY rowid')]}

    def pack(self, key):
        with self.store._conn() as conn:
            row = conn.execute('SELECT revision,data FROM cloze_packs WHERE id=?', (key,)).fetchone()
            return dict(revision=row[0], **json.loads(row[1])) if row else None

    def submit(self, user, payload):
        request = _identifier(payload.get('requestId'))
        key = _identifier(payload.get('lessonId'))
        answers = [_identifier(v) for v in _items(payload.get('answers'), 300)]
        revision = _identifier(payload.get('revision'))
        digest = _digest([key, revision, answers])
        with self.store._write() as conn:
            prior = conn.execute('SELECT digest,correct,total FROM cloze_attempts WHERE user_id=? AND request_id=?',
                                 (user['id'], request)).fetchone()
            if prior:
                if prior[0] != digest:
                    raise ValueError('同一次提交不能更换答案')
                return dict(correct=prior[1], total=prior[2])
            row = conn.execute('SELECT revision,data FROM cloze_packs WHERE id=?', (key,)).fetchone()
            if not row or revision != row[0]:
                raise ValueError('章节 revision 已更新或已下架，请重新练习')
            pack = json.loads(row[1])
            if len(answers) != len(pack['blanks']):
                raise ValueError('请完成全部空位')
            points = dict(conn.execute('SELECT id,name FROM points WHERE id IN (SELECT point_id FROM cloze_points)'))
            mistakes = []
            for number, (blank, chosen) in enumerate(zip(pack['blanks'], answers), 1):
                answer = blank['answer']
                if chosen == answer['id']:
                    continue
                options = blank['preferred']
                if len(options) < 3:
                    options = options + blank['others']
                choice = next((v for v in options if v['id'] == chosen), None)
                if not choice:
                    raise ValueError('选项不属于该空')
                mistakes.append(dict(number=number, pointId=blank['pointId'], point=points[blank['pointId']],
                                     answerId=answer['id'], answer=answer['name'], chosenId=chosen, chosen=choice['name']))
            total = len(answers)
            correct = total - len(mistakes)
            conn.execute('INSERT INTO cloze_attempts VALUES (?,?,?,?,?,?,?,?)',
                         (user['id'], request, digest, ' > '.join(filter(None, [pack.get('book'), pack.get('chapter'), pack['title']])),
                          correct, total, _dump(mistakes), now()))
            return dict(correct=correct, total=total)

    def attempts(self, class_name):
        with self.store._conn() as conn:
            rows = conn.execute('SELECT u.name,u.student_no AS studentNo,u.class_name AS className,a.title,'
                                'a.correct,a.total,a.created_at AS createdAt,a.mistakes FROM cloze_attempts a '
                                "JOIN users u ON u.id=a.user_id WHERE u.role='student' AND (?='' OR u.class_name=?) "
                                'ORDER BY a.rowid DESC LIMIT 100', (class_name, class_name))
            return {'attempts': [{**dict(row), 'mistakes': json.loads(row['mistakes'])} for row in rows]}
