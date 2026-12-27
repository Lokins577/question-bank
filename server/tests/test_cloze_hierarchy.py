import unittest

from server.cloze import _lesson


class HierarchyTests(unittest.TestCase):
    def test_optional_and_trimmed(self):
        item = dict(title='节', text='', blanks=[], published=False)
        lesson, pack = _lesson('lesson', item, {}, {})
        self.assertEqual(lesson['book'], '')
        self.assertEqual(pack['chapter'], '')
        lesson, pack = _lesson('lesson', dict(item, book=' 册 ', chapter=' 章 '), {}, {})
        self.assertEqual((lesson['book'], pack['chapter']), ('册', '章'))

    def test_invalid_fields(self):
        item = dict(title='节', text='', blanks=[], published=False)
        for name in ('book', 'chapter'):
            for value in (None, 123, 'a' * 161, '\x00'):
                with self.subTest(name=name, value=value), self.assertRaises(ValueError):
                    _lesson('lesson', dict(item, **{name: value}), {}, {})
