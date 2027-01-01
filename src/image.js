import zlib from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** @type {Uint32Array | null} */
let crcTable = null;

/**
 * @returns {Uint32Array}
 */
function getCrcTable() {
  if (crcTable) {
    return crcTable;
  }
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/**
 * @param {Buffer} data
 * @returns {number}
 */
function crc32(data) {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    crc = (table[(crc ^ data[index]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @param {string} type
 * @param {Buffer} data
 * @returns {Buffer}
 */
function makeChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "ascii");
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}

/**
 * @param {Buffer} buffer
 * @returns {Array<{ type: string, data: Buffer }>}
 */
function readChunks(buffer) {
  /** @type {Array<{ type: string, data: Buffer }>} */
  const chunks = [];
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > buffer.length) {
      break;
    }
    chunks.push({ type, data: buffer.subarray(start, end) });
    offset = end + 4;
  }
  return chunks;
}

/**
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @returns {number}
 */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  return pb <= pc ? b : c;
}

/**
 * @param {Buffer} bytes
 * @param {number} width
 * @param {number} height
 * @param {number} channels
 * @returns {Buffer}
 */
function unfilterScanlines(bytes, width, height, channels) {
  const rowBytes = width * channels;
  const expected = height * (rowBytes + 1);
  if (bytes.length < expected) {
    throw new Error("PNG image data is too short");
  }
  const out = Buffer.alloc(height * rowBytes);
  let source = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = bytes[source];
    source += 1;
    const rowStart = y * rowBytes;
    const prevStart = rowStart - rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = bytes[source + x];
      const left = x >= channels ? out[rowStart + x - channels] : 0;
      const up = y > 0 ? out[prevStart + x] : 0;
      const upLeft = y > 0 && x >= channels ? out[prevStart + x - channels] : 0;
      let value = raw;
      if (filter === 1) {
        value = raw + left;
      } else if (filter === 2) {
        value = raw + up;
      } else if (filter === 3) {
        value = raw + ((left + up) >> 1);
      } else if (filter === 4) {
        value = raw + paeth(left, up, upLeft);
      } else if (filter !== 0) {
        throw new Error(`unsupported PNG filter ${filter}`);
      }
      out[rowStart + x] = value & 0xff;
    }
    source += rowBytes;
  }
  return out;
}

/**
 * @param {Buffer} buffer
 * @param {number} maxSide
 * @returns {Buffer}
 */
export function downscalePng(buffer, maxSide) {
  const limit = Math.trunc(Number(maxSide));
  if (!Number.isFinite(limit) || limit <= 0 || !Buffer.isBuffer(buffer)) {
    return buffer;
  }
  try {
    if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
      return buffer;
    }
    const chunks = readChunks(buffer);
    const ihdr = chunks.find((chunk) => chunk.type === "IHDR");
    if (!ihdr || ihdr.data.length < 13) {
      return buffer;
    }
    const width = ihdr.data.readUInt32BE(0);
    const height = ihdr.data.readUInt32BE(4);
    const bitDepth = ihdr.data[8];
    const colorType = ihdr.data[9];
    const interlace = ihdr.data[12];
    if (bitDepth !== 8 || interlace !== 0 || width <= 0 || height <= 0) {
      return buffer;
    }
    if (Math.max(width, height) <= limit) {
      return buffer;
    }
    const idatParts = chunks.filter((chunk) => chunk.type === "IDAT").map((chunk) => chunk.data);
    if (idatParts.length === 0) {
      return buffer;
    }
    /** @type {Record<number, number>} */
    const colorChannels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
    const channels = colorChannels[colorType];
    if (!channels) {
      return buffer;
    }
    const paletteChunk = chunks.find((chunk) => chunk.type === "PLTE");
    const palette = paletteChunk ? paletteChunk.data : null;
    if (colorType === 3 && !palette) {
      return buffer;
    }
    const inflated = zlib.inflateSync(Buffer.concat(idatParts));
    const pixels = unfilterScanlines(inflated, width, height, channels);
    const outChannels = colorType === 4 || colorType === 6 ? 4 : 3;
    const sourcePixels = Buffer.alloc(width * height * outChannels);
    for (let index = 0; index < width * height; index += 1) {
      const sourceOffset = index * channels;
      const targetOffset = index * outChannels;
      if (colorType === 3) {
        const paletteIndex = pixels[sourceOffset];
        const base = paletteIndex * 3;
        sourcePixels[targetOffset] = palette && base + 2 < palette.length ? palette[base] : 0;
        sourcePixels[targetOffset + 1] = palette && base + 2 < palette.length ? palette[base + 1] : 0;
        sourcePixels[targetOffset + 2] = palette && base + 2 < palette.length ? palette[base + 2] : 0;
      } else if (colorType === 0 || colorType === 4) {
        const gray = pixels[sourceOffset];
        sourcePixels[targetOffset] = gray;
        sourcePixels[targetOffset + 1] = gray;
        sourcePixels[targetOffset + 2] = gray;
        if (outChannels === 4) {
          sourcePixels[targetOffset + 3] = colorType === 4 ? pixels[sourceOffset + 1] : 255;
        }
      } else {
        sourcePixels[targetOffset] = pixels[sourceOffset];
        sourcePixels[targetOffset + 1] = pixels[sourceOffset + 1];
        sourcePixels[targetOffset + 2] = pixels[sourceOffset + 2];
        if (outChannels === 4) {
          sourcePixels[targetOffset + 3] = pixels[sourceOffset + 3];
        }
      }
    }
    const scale = limit / Math.max(width, height);
    const newWidth = Math.max(1, Math.round(width * scale));
    const newHeight = Math.max(1, Math.round(height * scale));
    const resized = Buffer.alloc(newWidth * newHeight * outChannels);
    for (let y = 0; y < newHeight; y += 1) {
      const sourceY = Math.min(height - 1, Math.max(0, ((y + 0.5) * height) / newHeight - 0.5));
      const y0 = Math.floor(sourceY);
      const y1 = Math.min(height - 1, y0 + 1);
      const fy = sourceY - y0;
      for (let x = 0; x < newWidth; x += 1) {
        const sourceX = Math.min(width - 1, Math.max(0, ((x + 0.5) * width) / newWidth - 0.5));
        const x0 = Math.floor(sourceX);
        const x1 = Math.min(width - 1, x0 + 1);
        const fx = sourceX - x0;
        for (let channel = 0; channel < outChannels; channel += 1) {
          const topLeft = sourcePixels[(y0 * width + x0) * outChannels + channel];
          const topRight = sourcePixels[(y0 * width + x1) * outChannels + channel];
          const bottomLeft = sourcePixels[(y1 * width + x0) * outChannels + channel];
          const bottomRight = sourcePixels[(y1 * width + x1) * outChannels + channel];
          const top = topLeft + (topRight - topLeft) * fx;
          const bottom = bottomLeft + (bottomRight - bottomLeft) * fx;
          resized[(y * newWidth + x) * outChannels + channel] = Math.round(
            top + (bottom - top) * fy,
          );
        }
      }
    }
    const raw = Buffer.alloc(newHeight * (newWidth * outChannels + 1));
    for (let y = 0; y < newHeight; y += 1) {
      const rowStart = y * (newWidth * outChannels + 1);
      raw[rowStart] = 0;
      resized.copy(raw, rowStart + 1, y * newWidth * outChannels, (y + 1) * newWidth * outChannels);
    }
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(newWidth, 0);
    ihdrData.writeUInt32BE(newHeight, 4);
    ihdrData[8] = 8;
    ihdrData[9] = outChannels === 4 ? 6 : 2;
    ihdrData[10] = 0;
    ihdrData[11] = 0;
    ihdrData[12] = 0;
    return Buffer.concat([
      PNG_SIGNATURE,
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", zlib.deflateSync(raw)),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);
  } catch {
    return buffer;
  }
}
