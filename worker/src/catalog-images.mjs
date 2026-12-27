function invalid() {
  throw Object.assign(new Error('图片内容损坏、尺寸过大或格式不匹配'), { status: 400 });
}

function crc(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}

export async function imageInfo(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (offset, count) => String.fromCharCode(...bytes.slice(offset, offset + count));
  const dimensions = (type, w, h) => {
    if (!w || !h || w > 16384 || h > 16384 || w * h > 40000000) invalid();
    return type;
  };
  try {
    if (str(0, 8) === '\x89PNG\r\n\x1a\n') {
      let offset = 8, width, height, depth, color, interlace, ended = false, palette = false;
      const chunks = [];
      while (offset < bytes.length) {
        const size = view.getUint32(offset), kind = str(offset + 4, 4), end = offset + size + 12;
        if (end > bytes.length || crc(bytes.subarray(offset + 4, end - 4)) !== view.getUint32(end - 4)) invalid();
        if (offset === 8) {
          if (kind !== 'IHDR' || size !== 13) invalid();
          width = view.getUint32(offset + 8); height = view.getUint32(offset + 12);
          depth = bytes[offset + 16]; color = bytes[offset + 17]; interlace = bytes[offset + 20];
          dimensions('png', width, height);
          if (!({ 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[color]?.includes(depth)) || bytes[offset + 18] || bytes[offset + 19] || interlace > 1) invalid();
        } else if (kind === 'IHDR') invalid();
        if (kind === 'PLTE') {
          if (!size || size % 3 || size > 768) invalid();
          palette = true;
        }
        if (kind === 'IDAT') chunks.push(bytes.slice(offset + 8, end - 4));
        if (kind === 'IEND') {
          if (size || end !== bytes.length) invalid();
          ended = true;
        }
        offset = end;
      }
      if (!ended || !chunks.length || (color === 3 && !palette)) invalid();
      const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
      const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
      const layouts = passes.map(([x, y, dx, dy]) => [Math.max(0, Math.ceil((width - x) / dx)), Math.max(0, Math.ceil((height - y) / dy))]).filter(([w, h]) => w && h).map(([w, h]) => [Math.ceil(w * depth * channels / 8) + 1, h]);
      const expected = layouts.reduce((sum, [stride, rows]) => sum + stride * rows, 0);
      if (expected > 64 * 1024 * 1024) invalid();
      const reader = new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
      const filters = new Set();
      let base = 0;
      for (const [stride, rows] of layouts) {
        for (let row = 0; row < rows; row++) filters.add(base + row * stride);
        base += stride * rows;
      }
      let length = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (length + value.length > expected) invalid();
          for (let i = 0; i < value.length; i++) if (filters.has(length + i) && value[i] > 4) invalid();
          length += value.length;
        }
      } finally { await reader.cancel(); }
      if (length !== expected) invalid();
      return 'png';
    }
    if (bytes[0] === 255 && bytes[1] === 216) {
      let offset = 2, width = 0, height = 0, scanned = false;
      while (offset < bytes.length) {
        if (bytes[offset++] !== 255) invalid();
        while (bytes[offset] === 255) offset++;
        const marker = bytes[offset++];
        if (marker === 217) {
          if (offset !== bytes.length || !scanned) invalid();
          return dimensions('jpg', width, height);
        }
        if (!marker || marker === 216 || (marker >= 208 && marker <= 215)) invalid();
        const size = view.getUint16(offset);
        if (size < 2 || offset + size > bytes.length) invalid();
        if ([192, 193, 194].includes(marker)) {
          height = view.getUint16(offset + 3); width = view.getUint16(offset + 5);
          const components = bytes[offset + 7];
          if (![1, 3, 4].includes(components) || size !== 8 + 3 * components) invalid();
        }
        offset += size;
        if (marker === 218) {
          const start = offset;
          while (offset < bytes.length) {
            if (bytes[offset] !== 255) offset++;
            else if (bytes[offset + 1] === 0 || (bytes[offset + 1] >= 208 && bytes[offset + 1] <= 215)) offset += 2;
            else break;
          }
          scanned ||= offset > start;
        }
      }
    }
    if (['GIF87a', 'GIF89a'].includes(str(0, 6))) {
      const width = view.getUint16(6, true), height = view.getUint16(8, true);
      let offset = 13 + ((bytes[10] & 128) ? 3 * 2 ** ((bytes[10] & 7) + 1) : 0), frames = 0;
      while (offset < bytes.length) {
        const marker = bytes[offset++];
        if (marker === 59) {
          if (offset !== bytes.length || !frames) invalid();
          return dimensions('gif', width, height);
        }
        if (marker === 44) {
          const w = view.getUint16(offset + 4, true), h = view.getUint16(offset + 6, true), flags = bytes[offset + 8];
          if (!w || !h || view.getUint16(offset, true) + w > width || view.getUint16(offset + 2, true) + h > height) invalid();
          offset += 9 + ((flags & 128) ? 3 * 2 ** ((flags & 7) + 1) : 0);
          if (bytes[offset] < 2 || bytes[offset] > 8) invalid();
          offset++; frames++;
        } else if (marker === 33) offset++;
        else invalid();
        let blocks = 0;
        for (;;) {
          if (offset >= bytes.length) invalid();
          const size = bytes[offset++];
          if (!size) break;
          offset += size; blocks++;
          if (offset >= bytes.length) invalid();
        }
        if (marker === 44 && !blocks) invalid();
      }
    }
    if (str(0, 4) === 'RIFF' && str(8, 4) === 'WEBP') {
      if (view.getUint32(4, true) + 8 !== bytes.length) invalid();
      let offset = 12, result;
      while (offset < bytes.length) {
        const kind = str(offset, 4), size = view.getUint32(offset + 4, true), start = offset + 8;
        if (start + size + (size % 2) > bytes.length) invalid();
        if (kind === 'VP8 ' && size > 10 && str(start + 3, 3) === '\x9d\x01\x2a') result = dimensions('webp', view.getUint16(start + 6, true) & 16383, view.getUint16(start + 8, true) & 16383);
        if (kind === 'VP8L' && size > 5 && bytes[start] === 47) {
          const bits = view.getUint32(start + 1, true);
          if (bits >>> 29) invalid();
          result = dimensions('webp', (bits & 16383) + 1, ((bits >>> 14) & 16383) + 1);
        }
        offset = start + size + size % 2;
      }
      if (result) return result;
    }
  } catch (error) {
    if (error.status) throw error;
    invalid();
  }
  invalid();
}
