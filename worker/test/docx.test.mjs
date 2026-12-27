import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
import { importDocx } from '../src/docx.mjs';

const require = createRequire(import.meta.url);
const { Miniflare } = require(process.env.MINIFLARE_PATH || '/tmp/btze-web-worker-runtime/node_modules/miniflare');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=', 'base64');

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(entries, comment = '') {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, input, options = {}] of entries) {
    const nameBytes = Buffer.from(name), data = Buffer.from(input), method = options.method ?? 8;
    const compressed = options.compressed ?? (method === 0 ? data : deflateRawSync(data));
    const crc = options.crc ?? crc32(data), size = options.size ?? data.length, flags = options.flags ?? 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(nameBytes.length, 26);
    const descriptor = Buffer.alloc(flags & 8 ? 16 : 0);
    if (descriptor.length) { descriptor.writeUInt32LE(0x08074b50); descriptor.writeUInt32LE(crc, 4); descriptor.writeUInt32LE(compressed.length, 8); descriptor.writeUInt32LE(size, 12); }
    locals.push(local, nameBytes, compressed, descriptor);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length + descriptor.length;
  }
  const central = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  const commentBytes = Buffer.from(comment); end.writeUInt16LE(commentBytes.length, 20);
  return Buffer.concat([...locals, central, end, commentBytes]);
}

async function fixture(t) {
  const entry = new URL('./docx-runtime.mjs', import.meta.url).pathname;
  const files = ['docx.mjs', 'catalog.mjs', 'catalog-images.mjs'];
  const modules = files.map(name => ({ type: 'ESModule', path: new URL(`../src/${name}`, import.meta.url).pathname, contents: readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8') }));
  modules.unshift({ type: 'ESModule', path: entry, contents: `import {importDocx} from '../src/docx.mjs'; export default {async fetch(request,env){try{return Response.json(await importDocx(env,await request.json()))}catch(e){return Response.json({error:e.message},{status:e.status||500})}}}` });
  const mf = new Miniflare({ compatibilityDate: '2026-07-01', scriptPath: entry, modules, r2Buckets: ['IMAGES'] });
  t.after(() => mf.dispose());
  const env = { IMAGES: await mf.getR2Bucket('IMAGES') };
  async function bodyCall(body) {
    const response = await mf.dispatchFetch('http://localhost/import', { method: 'POST', body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  const call = (buffer, setId = 'set1') => bodyCall({ setId, contentBase64: buffer.toString('base64') });
  return { env, call, bodyCall };
}

test('真实 Miniflare DOCX 解析、关卡及嵌入图片存储', async t => {
  const { env, call } = await fixture(t);
  const document = `<w:document xmlns:w="w" xmlns:r="r"><w:body><w:p><w:r><w:t>1. [2024·北京·0.94] 题干</w:t></w:r></w:p><w:p><w:r><w:t>A．甲 B．乙 C．丙 D．丁</w:t></w:r></w:p><w:p><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`;
  const rels = '<Relationships><Relationship Id="rId1" Target="media/pic.png"/></Relationships>';
  const archive = zip([['word/document.xml', document], ['word/_rels/document.xml.rels', rels], ['word/media/pic.png', png]]);
  const result = await call(archive);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.setId, 'set1');
  const [question] = result.data.questions;
  assert.equal(question.id, 'set1-q1');
  assert.equal(question.stem, '题干');
  assert.deepEqual(question.options, { A: '甲', B: '乙', C: '丙', D: '丁' });
  assert.equal(question.answer, 'A');
  assert.equal(question.difficulty, 0.94);
  assert.equal(question.source, '2024·北京');
  assert.equal(question.level, 'L1');
  assert.deepEqual(result.data.warnings, []);
  const python = JSON.parse(execFileSync('python3', ['-c', 'import sys,json; from server.docx_parser import parse_docx,assign_levels; p=parse_docx(sys.stdin.buffer.read(),"set1"); assign_levels(p["questions"]); print(json.dumps({"questions":p["questions"],"warnings":p["warnings"]}))'], { input: archive, encoding: 'utf8' }));
  const expected = python.questions[0];
  delete expected._imageFile;
  assert.deepEqual({ ...question, image: '' }, expected);
  assert.deepEqual(result.data.warnings, python.warnings);
  assert.match(question.image, /^\/assets\/set1\/[a-f0-9]{64}\.png$/);
  assert.deepEqual(Buffer.from(await (await env.IMAGES.get(question.image.slice(8))).arrayBuffer()), png);
});

test('上传错误、XML 声明与 ZIP 安全限制均为 400', async t => {
  const { call, bodyCall, env } = await fixture(t);
  const document = ['word/document.xml', '<w:document/>'];
  const valid = zip([document]);
  for (const contentBase64 of ['', '!', 'A===', '====', 'YW=J', 'YWJj\n', 1, null]) {
    assert.equal((await bodyCall({ setId: 's', contentBase64 })).status, 400);
  }
  for (const setId of ['', '../s', 'x'.repeat(129), null, 1]) assert.equal((await call(valid, setId)).status, 400);
  await assert.rejects(importDocx({}, { setId: 's', contentBase64: '!' }), { status: 400 });
  const invalid = [
    Buffer.from('invalid'), valid.subarray(0, valid.length - 1), Buffer.concat([valid, Buffer.from('junk')]),
    zip([['word/document.xml', '<!DOCTYPE x><w:document/>']]),
    zip([document, ['word/_rels/document.xml.rels', '<! ENTITY x "y">']]),
    zip([['word/document.xml', Buffer.from([0xff])]]),
    zip([['other.xml', 'x']]),
    zip([document, document]),
    zip([document, ['word/media/a/p.png', png], ['word/media/b/p.png', png]]),
  ];
  for (const name of ['../evil', '/absolute', 'word/../evil', 'word\\evil', 'C:evil', 'nul\u0000evil', './word/document.xml']) invalid.push(zip([document, [name, 'x']]));
  for (const flags of [1, 64, 8192]) invalid.push(zip([['word/document.xml', '<w:document/>', { flags }]]));
  invalid.push(zip([['word/document.xml', '<w:document/>', { method: 12 }]]));
  invalid.push(zip([['word/document.xml', '<w:document/>', { crc: 123 }]]));
  invalid.push(zip([document, ['unused', 'bad crc', { crc: 123 }]]));
  invalid.push(zip([['word/document.xml', '<w:document/>', { size: 1 }]]));
  invalid.push(zip([['word/document.xml', '<w:document/>', { compressed: Buffer.from([0xff]) }]]));
  const mismatch = Buffer.from(valid); mismatch[30] ^= 1; invalid.push(mismatch);
  const overlap = zip([document, ['unused', 'data']]);
  const central = overlap.readUInt32LE(overlap.length - 6), next = central + 46 + Buffer.byteLength(document[0]);
  overlap.writeUInt32LE(0, next + 42); invalid.push(overlap);
  for (const [index, archive] of invalid.entries()) assert.equal((await call(archive)).status, 400, `case ${index}`);
  assert.equal((await env.IMAGES.list()).objects.length, 0);
});

test('文件、成员、单项/累计解压体积、压缩比以及实际流式大小限制', async t => {
  const { call } = await fixture(t);
  assert.equal((await call(Buffer.alloc(16 * 1024 * 1024 + 1))).status, 400);
  const many = Array.from({ length: 1025 }, (_, i) => [`x${i}`, '']);
  assert.match((await call(zip(many))).data.error, /文件数量/);
  const document = ['word/document.xml', '<w:document/>'];
  assert.match((await call(zip([document, ['oversize', 'x', { size: 8 * 1024 * 1024 + 1 }]]))).data.error, /解压大小/);
  const large = Buffer.alloc(42000, 65);
  assert.match((await call(zip([document, ['ratio', large]]))).data.error, /压缩比/);
  const total = [document, ...Array.from({ length: 4 }, (_, i) => [`large${i}`, Buffer.alloc(42000), { method: 0, size: 8 * 1024 * 1024 }])];
  assert.match((await call(zip(total))).data.error, /解压大小/);
  const lying = zip([['word/document.xml', Buffer.alloc(1024 * 1024), { size: 1024 }]]);
  assert.match((await call(lying)).data.error, /解压大小/);
});

test('stored、data descriptor、ZIP 注释及草稿字段与 Python 格式对齐', async t => {
  const { call } = await fixture(t);
  const p = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const document = p('标题') + p('1． [2025·上海] &amp; &lt; &gt; &quot;') + p('A、甲') + p('续行不会拼入题干') + p('2、 [·0.60] 二') + p('A.甲 B.乙 C.丙 D.丁');
  const setId = 'x'.repeat(128);
  for (const options of [{ method: 0 }, { flags: 0x808 }]) {
    const result = await call(zip([['word/document.xml', document, options]], '合法 ZIP 注释'), setId);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const [first, second] = result.data.questions;
    const prefix = createHash('sha256').update(setId).digest('hex').slice(0, 16);
    assert.equal(first.id, `import-${prefix}-q1`);
    assert.equal(first.stem, '& < > "');
    assert.equal(first.source, '2025·上海');
    assert.equal(first.difficulty, 0.85);
    assert.equal(second.difficulty, 0.6);
    assert.deepEqual(first.knowledge, []);
    for (const key of ['answer', 'image', 'explanation']) assert.equal(first[key], '');
    assert.equal(first.type, 'single_choice');
    assert.equal(first.level, 'L1');
    assert.deepEqual(result.data.warnings, ['第 1 题缺少答案', '第 1 题选项不足 4 个', '第 2 题缺少答案']);
  }
  const empty = await call(zip([['word/document.xml', '<w:document/>']]));
  assert.deepEqual(empty.data, { setId: 'set1', questions: [], warnings: ['未识别到题目，请确认文档格式'] });
  const grouped = await call(zip([['word/document.xml', Array.from({ length: 11 }, (_, i) => p(`${i + 1}. [] 题${i}`)).join('')]]));
  assert.equal(grouped.status, 200);
  assert.deepEqual(grouped.data.questions.map(q => q.level), ['L1', 'L1', 'L1', 'L1', 'L2', 'L2', 'L2', 'L2', 'L3', 'L3', 'L3']);
});

test('图片关系属性顺序、缺失图片与非法图片内容', async t => {
  const { call } = await fixture(t);
  const doc = '<w:p><w:r><w:t>1. [] 题</w:t></w:r></w:p><w:p><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:p>';
  const rels = '<Relationships><Relationship Target="media/pic.png" Id="rId1"/></Relationships>';
  const base = [['word/document.xml', doc], ['word/_rels/document.xml.rels', rels]];
  const missing = await call(zip(base));
  assert.equal(missing.status, 200);
  assert.equal(missing.data.questions[0].image, '');
  const saved = await call(zip([...base, ['word/media/pic.png', png]]));
  assert.equal(saved.status, 200);
  assert.match(saved.data.questions[0].image, /^\/assets\/set1\//);
  assert.equal((await call(zip([...base, ['word/media/pic.png', 'not a PNG']]))).status, 400);
});
