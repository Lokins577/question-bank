import { saveAsset } from './catalog.mjs';

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRY = 8 * 1024 * 1024;
const MAX_EXPANDED = 32 * 1024 * 1024;
const INVALID = '不是有效的 .docx 文件（文件损坏或使用了不支持的格式）';
const decoder = new TextDecoder('utf-8', { fatal: true });

function fail(message = INVALID) {
  throw Object.assign(new Error(message), { status: 400 });
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeUpload(body) {
  const content = body?.contentBase64;
  if (typeof content !== 'string' || !content || content.length > Math.ceil(MAX_BYTES / 3) * 4) fail('文件为空或超过限制');
  // Avoid a repeated-group regular expression over a potentially 22 MiB upload.
  if (content.length % 4 || /[^A-Za-z0-9+/=]/.test(content) || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) fail('文件编码无效');
  let binary;
  try { binary = atob(content); } catch { fail('文件编码无效'); }
  if (!binary.length || binary.length > MAX_BYTES) fail('文件为空或超过限制');
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function expand(bytes, entry) {
  const compressed = bytes.subarray(entry.start, entry.end);
  let result;
  if (entry.method === 0) {
    result = compressed;
  } else {
    const reader = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_ENTRY || size > entry.size) {
          await reader.cancel();
          fail('docx 解压大小超过限制');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  }
  if (result.length !== entry.size || crc32(result) !== entry.crc) fail();
  return result;
}

async function readDocx(bytes) {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = offset => view.getUint16(offset, true);
    const u32 = offset => view.getUint32(offset, true);
    let eocd = -1;
    for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65557); offset--) {
      if (u32(offset) === 0x06054b50 && offset + 22 + u16(offset + 20) === bytes.length) { eocd = offset; break; }
    }
    if (eocd < 0 || u16(eocd + 4) || u16(eocd + 6) || u16(eocd + 8) !== u16(eocd + 10)) fail();
    const count = u16(eocd + 10), centralSize = u32(eocd + 12), centralStart = u32(eocd + 16);
    if (count > 1024) fail('docx 内文件数量超过限制');
    if (centralStart + centralSize !== eocd) fail();
    const entries = new Map(), ranges = [];
    let offset = centralStart, total = 0;
    for (let index = 0; index < count; index++) {
      if (offset + 46 > eocd || u32(offset) !== 0x02014b50) fail();
      const flags = u16(offset + 8), method = u16(offset + 10), crc = u32(offset + 16);
      const packed = u32(offset + 20), size = u32(offset + 24), nameLength = u16(offset + 28);
      const extraLength = u16(offset + 30), commentLength = u16(offset + 32), local = u32(offset + 42);
      const next = offset + 46 + nameLength + extraLength + commentLength;
      if (next > eocd || u16(offset + 34) || [packed, size, local].includes(0xffffffff)) fail();
      const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
      const name = decoder.decode(nameBytes);
      if (!name || entries.has(name) || name.startsWith('/') || /[\\:\u0000]/.test(name) || name.split('/').some(part => part === '..' || part === '.')) fail('docx 包含重复或不安全的文件路径');
      if ((flags & (1 | 64 | 8192)) || ![0, 8].includes(method)) fail('不支持加密或特殊压缩的 docx');
      total += size;
      if (size > MAX_ENTRY || total > MAX_EXPANDED) fail('docx 解压大小超过限制');
      if (size > Math.max(1, packed) * 200) fail('docx 压缩比超过限制');
      if (local + 30 > centralStart || u32(local) !== 0x04034b50 || u16(local + 6) !== flags || u16(local + 8) !== method || u16(local + 26) !== nameLength) fail();
      const start = local + 30 + nameLength + u16(local + 28), end = start + packed;
      if (end > centralStart || !nameBytes.every((byte, i) => byte === bytes[local + 30 + i])) fail();
      if (!(flags & 8) && (u32(local + 14) !== crc || u32(local + 18) !== packed || u32(local + 22) !== size)) fail();
      let rangeEnd = end;
      if (flags & 8) {
        const descriptor = end + (end + 4 <= centralStart && u32(end) === 0x08074b50 ? 4 : 0);
        if (descriptor + 12 > centralStart || u32(descriptor) !== crc || u32(descriptor + 4) !== packed || u32(descriptor + 8) !== size) fail();
        rangeEnd = descriptor + 12;
      }
      entries.set(name, { start, end, size, crc, method });
      ranges.push([local, rangeEnd]);
      offset = next;
    }
    if (offset !== eocd) fail();
    ranges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i++) if (ranges[i][0] < ranges[i - 1][1]) fail();
    if (!entries.has('word/document.xml')) fail('docx 内缺少 word/document.xml');
    const media = new Map();
    let document = '', relationships = '';
    for (const [name, entry] of entries) {
      const data = await expand(bytes, entry);
      if (name === 'word/document.xml' || name === 'word/_rels/document.xml.rels') {
        const xml = decoder.decode(data);
        if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) fail('docx 包含不支持的 XML 声明');
        if (name === 'word/document.xml') document = xml;
        else relationships = xml;
      } else if (name.startsWith('word/media/') && !name.endsWith('/')) {
        const filename = name.split('/').pop();
        if (media.has(filename)) fail('docx 包含同名图片');
        media.set(filename, data);
      }
    }
    return { document, relationships, media };
  } catch (error) {
    if (error.status === 400) throw error;
    fail();
  }
}

function xmlText(fragment) {
  return Array.from(fragment.matchAll(/<w:t(?=[ >])[^>]*>(.*?)<\/w:t>/gs), match => match[1]).join('')
    .replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').trim();
}

function parseQuestions(document, relationships, setId) {
  const answers = new Map(), rels = new Map();
  for (const relationship of relationships.matchAll(/<Relationship\b[^>]*>/g)) {
    const attributes = Object.fromEntries(Array.from(relationship[0].matchAll(/\b(Id|Target)\s*=\s*(["'])(.*?)\2/g), match => [match[1], match[3]]));
    if (attributes.Id && attributes.Target) rels.set(attributes.Id, attributes.Target.split('/').pop());
  }
  for (const table of document.matchAll(/<w:tbl[ >].*?<\/w:tbl>/gs)) {
    const rows = Array.from(table[0].matchAll(/<w:tr[ >].*?<\/w:tr>/gs), match => match[0]);
    for (let i = 0; i + 1 < rows.length; i += 2) {
      const numbers = Array.from(rows[i].matchAll(/<w:tc[ >].*?<\/w:tc>/gs), match => xmlText(match[0]));
      const letters = Array.from(rows[i + 1].matchAll(/<w:tc[ >].*?<\/w:tc>/gs), match => xmlText(match[0]).toUpperCase());
      for (let j = 0; j < Math.min(numbers.length, letters.length); j++) {
        if (/^\d+$/.test(numbers[j]) && /^[A-D]$/.test(letters[j])) answers.set(Number(numbers[j]), letters[j]);
      }
    }
  }
  const questions = [], warnings = [];
  let current;
  for (const paragraph of document.matchAll(/<w:p[ >].*?<\/w:p>/gs)) {
    const text = xmlText(paragraph[0]);
    if (current && /<w:(?:drawing|pict)/.test(paragraph[0])) {
      const embed = /r:embed="([^"]+)"/.exec(paragraph[0]);
      if (embed && rels.has(embed[1])) current._imageFile = rels.get(embed[1]);
    }
    if (!text) continue;
    const match = /^\s*(\d+)\s*[.．、]\s*\[([^\]]*)\]\s*(.*)$/.exec(text);
    if (match) {
      const number = Number(match[1]), parts = match[2].split('·').filter(Boolean);
      if (!Number.isSafeInteger(number)) fail('题号超出范围');
      const difficulty = parts.length && /^0\.\d+$/.test(parts.at(-1)) ? Number(parts.pop()) : 0.85;
      current = { id: `${setId}-q${number}`, number, type: 'single_choice', stem: match[3].trim(), options: {}, answer: answers.get(number) || '', difficulty, source: parts.join('·'), knowledge: [], image: '', explanation: '', level: '' };
      questions.push(current);
      continue;
    }
    if (current && /^\s*[A-D]\s*[.．、]\s*/.test(text)) {
      const markers = Array.from(text.matchAll(/([A-D])\s*[．.、]/g));
      for (let i = 0; i < markers.length; i++) current.options[markers[i][1]] = text.slice(markers[i].index + markers[i][0].length, markers[i + 1]?.index ?? text.length).trim();
    }
  }
  for (const question of questions) {
    if (!question.answer) warnings.push(`第 ${question.number} 题缺少答案`);
    if (Object.keys(question.options).length !== 4) warnings.push(`第 ${question.number} 题选项不足 4 个`);
  }
  if (!questions.length) warnings.push('未识别到题目，请确认文档格式');
  return { questions, warnings };
}

export async function importDocx(env, body) {
  const setId = body?.setId;
  if (typeof setId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(setId)) fail('题集 ID 格式无效');
  const { document, relationships, media } = await readDocx(decodeUpload(body));
  const { questions, warnings } = parseQuestions(document, relationships, setId);
  const groups = Math.min(6, Math.max(1, Math.ceil(questions.length / 5))), per = Math.ceil(questions.length / groups);
  let prefix;
  for (const [index, question] of questions.entries()) {
    question.level = `L${Math.min(groups, Math.floor(index / per) + 1)}`;
    if (question.id.length > 128) {
      prefix ||= Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(setId))), byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
      question.id = `import-${prefix}-q${question.number}`;
    }
    const filename = question._imageFile;
    delete question._imageFile;
    if (filename && media.get(filename)?.length) question.image = await saveAsset(env, setId, filename, media.get(filename));
  }
  return { setId, questions, warnings };
}
