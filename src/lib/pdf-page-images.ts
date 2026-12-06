/*==============================================================================
  استخراج صور صفحات PDF (للملفات الممسوحة ضوئيًا) — بدون أي مكتبة خارجية.

  يدعم: JPEG مباشرة، Flate/LZW مع مؤشرات PNG وTIFF، CCITTFax G3/G4،
  ASCII85/ASCIIHex/RunLength، وسلاسل فلاتر متعددة، إضافة إلى الصور الداخلية
  BI...ID...EI وصور Form XObjects المتداخلة. لا OCR — تُدرَج الصفحات كصور.
============================================================================*/

import {
  decodePdfBytes,
  expandObjStreams,
  findPdfPages,
  inflateFlate,
  inflateZlib,
  loadPdfObject,
  scanPdfObjects,
  tokenizePdfContent,
  type PdfObject,
} from "./file-readers";
import { decodeCcittFax, type CcittDecodeOptions } from "./ccitt-decode";

/** صورة مستخرجة من صفحة PDF — بالتنسيق المعروض (بعد تدوير الصفحة). */
export type PdfPageImage = {
  bytes: Uint8Array;
  /** jpeg = بايتات JPEG جاهزة، png = بكسلات مرمّزة (تدويرها مُطبَّق مسبقًا). */
  ext: "jpeg" | "png";
  pageIndex: number;
  /** موضع الصورة العلوي الأيسر ضمن الصفحة المعروضة (نقاط). */
  xPt: number;
  yPt: number;
  wPt: number;
  hPt: number;
  /** أبعاد الصفحة المعروضة (بعد تدوير /Rotate). */
  pageWidthPt: number;
  pageHeightPt: number;
  /** تدوير محتوى الصورة لعرضها upright (0 أو 90 أو 180 أو 270 — لصور JPEG). */
  rot: 0 | 90 | 180 | 270;
};

/*--------------------------- أدوات عامة --------------------------- */

/** كتابة بايتس في مصفوفة قابلة للنمّ. */
class ByteWriter {
  private buf = new Uint8Array(4096);
  private len = 0;

  write(bytes: Uint8Array): void {
    if (this.len + bytes.length > this.buf.length) {
      let cap = Math.max(this.buf.length * 2, this.len + bytes.length);
      while (cap < this.len + bytes.length) cap *= 2;
      const grown = new Uint8Array(cap);
      grown.set(this.buf.subarray(0, this.len));
      this.buf = grown;
    }
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  take(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/** قراءة قيمة متوازنة (مصفوفة [...] أو قاموس <<...>>) من موضع فتح. */
const readBalanced = (s: string, start: number): string => {
  const open = s[start];
  if (open === "[") {
    let depth = 0;
    let i = start;
    while (i < s.length) {
      const c = s[i];
      if (c === "(") {
        i = skipLiteralString(s, i);
        continue;
      }
      if (c === "[") depth++;
      else if (c === "]") {
        depth--;
        if (depth === 0) return s.slice(start, i + 1);
      }
      i++;
    }
    return s.slice(start);
  }
  // قاموس <<...>>
  let depth = 0;
  let i = start;
  while (i < s.length) {
    const c = s[i];
    if (c === "(") {
      i = skipLiteralString(s, i);
      continue;
    }
    if (c === "<" && s[i + 1] === "<") {
      depth++;
      i += 2;
      continue;
    }
    if (c === ">" && s[i + 1] === ">") {
      depth--;
      i += 2;
      if (depth === 0) return s.slice(start, i);
      continue;
    }
    i++;
  }
  return s.slice(start);
};

/** تخطّي سلسلة نصية (...) وإعادة الموضع بعدها. */
const skipLiteralString = (s: string, start: number): number => {
  let i = start + 1;
  let depth = 1;
  while (i < s.length && depth > 0) {
    if (s[i] === "\\") {
      i += 2;
      continue;
    }
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    i++;
  }
  return i;
};

/** تقطيع مصفوفة إلى عناصر مستوية (فواصل على مستوى واحد). */
const splitTopLevel = (arr: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 1; i < arr.length - 1; i++) {
    const c = arr[i];
    if (c === "(") {
      const end = skipLiteralString(arr, i);
      cur += arr.slice(i, end);
      i = end - 1;
      continue;
    }
    if (c === "[" || (c === "<" && arr[i + 1] === "<")) {
      depth++;
      cur += c;
      if (c === "<") i++;
      continue;
    }
    if (c === "]" || (c === ">" && arr[i + 1] === ">")) {
      depth--;
      cur += c;
      if (c === ">") i++;
      continue;
    }
    if (depth === 0 && (c === " " || c === "\n" || c === "\r" || c === "\t")) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
};

/** قراءة قيمة من قاموس كنص (مباشرة أو إحالة n 0 R يُحلّها resolve). */
const dictValue = (
  dictText: string,
  key: string,
  resolve?: (ref: number) => string | null,
): string | null => {
  const idx = dictText.search(new RegExp("/" + key + "(?![\\w.#-])"));
  if (idx < 0) return null;
  let p = idx + 1 + key.length;
  while (p < dictText.length && (dictText[p] === " " || dictText[p] === "\n" || dictText[p] === "\r" || dictText[p] === "\t")) p++;
  if (p >= dictText.length) return null;
  const refm = dictText.slice(p).match(/^(\d+)\s+(\d+)\s+R/);
  if (refm) {
    if (!resolve) return null;
    return resolve(parseInt(refm[1], 10));
  }
  if (dictText[p] === "[" || (dictText[p] === "<" && dictText[p + 1] === "<")) {
    return readBalanced(dictText, p);
  }
  if (dictText[p] === "/") {
    let e = p + 1;
    while (e < dictText.length && !/[\s\[\]<>(){}/%]/.test(dictText[e])) e++;
    return dictText.slice(p, e);
  }
  if (dictText[p] === "(") {
    const end = skipLiteralString(dictText, p);
    return dictText.slice(p, end);
  }
  let e = p;
  while (e < dictText.length && !/[\s\[\]<>(){}/%]/.test(dictText[e])) e++;
  return dictText.slice(p, e);
};

/** تحويل قيمة إلى رقم (أو null). */
const numValue = (v: string | null): number | null => {
  if (v === null) return null;
  const n = parseFloat(v);
  return isNaN(n) ? null : n;
};

/** تحويل قيمة إلى منطقي. */
const boolValue = (v: string | null): boolean => {
  if (v === null) return false;
  const t = v.trim();
  return t === "/true" || t === "true" || t === "/Yes";
};

/*--------------------------- فلاتر الترميز --------------------------- */

/** اصطلاحات أسماء الفلاتر المختصرة. */
const FILTER_ABBREV: Record<string, string> = {
  AHx: "ASCIIHexDecode",
  A85: "ASCII85Decode",
  LZW: "LZWDecode",
  Fl: "FlateDecode",
  RL: "RunLengthDecode",
  CCF: "CCITTFaxDecode",
  DCT: "DCTDecode",
};

type FilterSpec = { name: string; parms: string | null };

/** قراءة مواصفات الفلاتر (/Filter و DecodeParms — مباشر أو مصفوفة). */
const parseFilterSpecs = (dictText: string, resolve?: (ref: number) => string | null): FilterSpec[] => {
  const raw = dictValue(dictText, "Filter", resolve) ?? dictValue(dictText, "F", resolve);
  if (!raw) return [];
  const parmRaw = dictValue(dictText, "DecodeParms", resolve) ?? dictValue(dictText, "DP", resolve);
  const parmList = parmRaw && parmRaw.startsWith("[") ? splitTopLevel(parmRaw) : null;

  const names: string[] = [];
  if (raw.startsWith("[")) {
    for (const el of splitTopLevel(raw)) names.push(el.startsWith("/") ? el.slice(1) : el);
  } else {
    names.push(raw.startsWith("/") ? raw.slice(1) : raw);
  }

  return names.map((nm, i) => {
    let parms: string | null = null;
    if (parmList) parms = i < parmList.length ? parmList[i] : null;
    else if (parmRaw) parms = parmRaw;
    const full = FILTER_ABBREV[nm] ?? nm;
    return { name: full === "null" ? "" : full, parms: parms === "null" ? null : parms };
  });
};

/** فك ترميز ASCII85 (Adobe). */
const decodeAscii85 = (data: Uint8Array): Uint8Array => {
  const out: number[] = [];
  let tuple = 0;
  let count = 0;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === 0x7e) break; // ~>
    if (c === 0x7a && count === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (c <= 0x20) continue;
    if (c < 0x21 || c > 0x75) continue;
    tuple = tuple * 85 + (c - 0x21);
    count++;
    if (count === 5) {
      out.push((tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff);
      tuple = 0;
      count = 0;
    }
  }
  if (count > 1) {
    for (let i = count; i < 5; i++) tuple = tuple * 85 + 84;
    const bytes = [(tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff];
    for (let i = 0; i < count - 1; i++) out.push(bytes[i]);
  }
  return new Uint8Array(out);
};

/** فك ترميز ASCIIHex. */
const decodeAsciiHex = (data: Uint8Array): Uint8Array => {
  const out: number[] = [];
  let hi = -1;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === 0x3e) break; // >
    let v = -1;
    if (c >= 0x30 && c <= 0x39) v = c - 0x30;
    else if (c >= 0x41 && c <= 0x46) v = c - 0x37;
    else if (c >= 0x61 && c <= 0x66) v = c - 0x57;
    if (v < 0) continue;
    if (hi < 0) hi = v;
    else {
      out.push((hi << 4) | v);
      hi = -1;
    }
  }
  if (hi >= 0) out.push(hi << 4);
  return new Uint8Array(out);
};

/** فك ترميز RunLength. */
const decodeRunLength = (data: Uint8Array): Uint8Array => {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const len = data[i++];
    if (len === 0x80) break;
    if (len < 0x80) {
      const n = len + 1;
      for (let k = 0; k < n && i < data.length; k++) out.push(data[i++]);
    } else {
      if (i >= data.length) break;
      const b = data[i++];
      for (let k = 0; k < 257 - len; k++) out.push(b);
    }
  }
  return new Uint8Array(out);
};

/** فك ترميز LZW (مع EarlyChange) — مرجع: lzw_stream.js في pdf.js. */
const decodeLzw = (data: Uint8Array, earlyChange: boolean): Uint8Array => {
  const out: number[] = [];
  const dict: number[][] = [];
  const resetDict = () => {
    dict.length = 258;
    for (let i = 0; i < 256; i++) dict[i] = [i];
  };
  resetDict();

  let bitPos = 0;
  const totalBits = data.length * 8;
  const readBits = (n: number): number => {
    let v = 0;
    for (let k = 0; k < n; k++) {
      const bp = bitPos + k;
      if (bp >= totalBits) break;
      const bit = (data[bp >> 3] >> (7 - (bp & 7))) & 1;
      v = (v << 1) | bit;
    }
    bitPos += n;
    return v;
  };

  let codeLength = 9;
  let prev: number[] | null = null;
  for (;;) {
    if (bitPos + codeLength > totalBits) break;
    const code = readBits(codeLength);
    if (code === 256) {
      resetDict();
      codeLength = 9;
      prev = null;
      continue;
    }
    if (code === 257) break;
    let entry: number[];
    if (code < dict.length && dict[code]) entry = dict[code];
    else if (prev) entry = prev.concat(prev[0]);
    else break;
    for (const b of entry) out.push(b);
    if (prev) {
      dict.push(prev.concat(entry[0]));
      const next = dict.length + (earlyChange ? 1 : 0);
      while (codeLength < 12 && next >= 1 << codeLength) codeLength++;
    }
    prev = entry;
  }
  return new Uint8Array(out);
};

/** مؤشرات التنبؤ (2 = TIFF، 10..15 = PNG) — مرجع: predictor_stream.js. */
const applyPredictor = (
  data: Uint8Array,
  predictor: number,
  colors: number,
  bpc: number,
  columns: number,
): Uint8Array => {
  if (predictor < 2) return data;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.max(1, Math.ceil((columns * colors * bpc) / 8));

  if (predictor >= 10) {
    const rows = Math.floor(data.length / (rowLen + 1));
    if (rows <= 0) return data;
    const out = new Uint8Array(rows * rowLen);
    let prevRow = new Uint8Array(rowLen);
    for (let r = 0; r < rows; r++) {
      const off = r * (rowLen + 1);
      const type = data[off];
      const src = data.subarray(off + 1, off + 1 + rowLen);
      const row = new Uint8Array(rowLen);
      for (let i = 0; i < rowLen; i++) {
        const raw = i < src.length ? src[i] : 0;
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prevRow[i];
        const c = i >= bpp ? prevRow[i - bpp] : 0;
        let v: number;
        switch (type) {
          case 1:
            v = raw + a;
            break;
          case 2:
            v = raw + b;
            break;
          case 3:
            v = raw + ((a + b) >> 1);
            break;
          case 4: {
            const p = a + b - c;
            const pa = Math.abs(p - a);
            const pb = Math.abs(p - b);
            const pc = Math.abs(p - c);
            v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
            break;
          }
          default:
            v = raw;
        }
        row[i] = v & 0xff;
      }
      out.set(row, r * rowLen);
      prevRow = row;
    }
    return out;
  }

  // TIFF predictor 2
  const rows = Math.floor(data.length / rowLen);
  const out = new Uint8Array(rows * rowLen);
  for (let r = 0; r < rows; r++) {
    const off = r * rowLen;
    for (let i = 0; i < rowLen; i++) {
      const left = i >= bpp ? out[off + i - bpp] : 0;
      out[off + i] = (data[off + i] + left) & 0xff;
    }
  }
  return out;
};

/** تطبيق سلسلة الفلاتر بالترتيب (الأول أولًا) على بيانات تدفق. */
const applyFilters = async (
  dictText: string,
  raw: Uint8Array,
  resolve: (ref: number) => string | null,
  mode: "content" | "image",
  imageWidth?: number,
  imageHeight?: number,
): Promise<{ data: Uint8Array; kind: "jpeg" | "raw"; usedCcitt: boolean; blackIs1: boolean } | null> => {
  const filters = parseFilterSpecs(dictText, resolve);
  let data = raw;
  let usedCcitt = false;
  let blackIs1 = false;

  for (const f of filters) {
    if (f.name === "DCTDecode") {
      if (mode === "image") return { data, kind: "jpeg", usedCcitt, blackIs1 };
      return null; // تدفق صورة ليس نصًا
    }
    if (f.name === "JPXDecode" || f.name === "JBIG2Decode" || f.name === "Crypt") return null;
    if (f.name === "FlateDecode") {
      try {
        data = await inflateZlib(data);
      } catch {
        try {
          data = await inflateFlate(data);
        } catch {
          return null;
        }
      }
    } else if (f.name === "LZWDecode") {
      const ec = f.parms ? dictValue(f.parms, "EarlyChange") : null;
      data = decodeLzw(data, ec === null || !/^0|\/false|false/.test(ec));
    } else if (f.name === "ASCII85Decode") {
      data = decodeAscii85(data);
    } else if (f.name === "ASCIIHexDecode") {
      data = decodeAsciiHex(data);
    } else if (f.name === "RunLengthDecode") {
      data = decodeRunLength(data);
    } else if (f.name === "CCITTFaxDecode") {
      if (mode !== "image") return null;
      const opts: CcittDecodeOptions = {};
      if (f.parms) {
        for (const k of ["K", "Columns", "Rows"] as const) {
          const v = numValue(dictValue(f.parms, k));
          if (v !== null) opts[k] = v;
        }
        opts.EndOfLine = boolValue(dictValue(f.parms, "EndOfLine"));
        opts.EncodedByteAlign = boolValue(dictValue(f.parms, "EncodedByteAlign"));
        opts.EndOfBlock = dictValue(f.parms, "EndOfBlock") !== "/false";
        opts.BlackIs1 = boolValue(dictValue(f.parms, "BlackIs1"));
        blackIs1 = opts.BlackIs1;
      }
      // افتراض Columns/Rows = أبعاد الصورة (شرط تطابق CCITT مع /Width و /Height)
      if (imageWidth && !opts.Columns) opts.Columns = imageWidth;
      if (imageHeight && !opts.Rows) opts.Rows = imageHeight;
      const bits = decodeCcittFax(data, opts);
      if (!bits) return null;
      usedCcitt = true;
      data = bits;
    } else if (f.name) {
      return null; // فلتر غير معروف
    }
  }
  return { data, kind: "raw", usedCcitt, blackIs1 };
};

/*--------------------------- ترميز PNG --------------------------- */

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crc32 = (data: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const w = new ByteWriter();
  const lenBuf = new Uint8Array(4);
  new DataView(lenBuf.buffer).setUint32(0, data.length, false);
  w.write(lenBuf);
  const typeBuf = new Uint8Array(4);
  for (let i = 0; i < 4; i++) typeBuf[i] = type.charCodeAt(i);
  w.write(typeBuf);
  w.write(data);
  const crcBuf = new Uint8Array(4);
  const crcData = new Uint8Array(4 + data.length);
  crcData.set(typeBuf, 0);
  crcData.set(data, 4);
  new DataView(crcBuf.buffer).setUint32(0, crc32(crcData), false);
  w.write(crcBuf);
  return w.take();
};

/** ترميز بايتس رمادية (8 بت/بكسل) كملف PNG مضغوط. */
const encodePng = async (gray: Uint8Array, width: number, height: number): Promise<Uint8Array> => {
  const stride = width;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // predictor None
    raw.set(gray.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  // zlib عبر CompressionStream('deflate')
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  void writer.write(raw);
  void writer.close();
  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  let total = 0;
  for (const ch of chunks) total += ch.length;
  const idat = new Uint8Array(total);
  let pos = 0;
  for (const ch of chunks) {
    idat.set(ch, pos);
    pos += ch.length;
  }

  const w = new ByteWriter();
  w.write(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false);
  dv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  w.write(pngChunk("IHDR", ihdr));
  w.write(pngChunk("IDAT", idat));
  w.write(pngChunk("IEND", new Uint8Array(0)));
  return w.take();
};

/*--------------------------- دوران البكسلات --------------------------- */

/** دوران مصفوفة رمادية 90/180/270 درجة عقارب (لعرضها upright). */
const rotateGray = (
  src: Uint8Array,
  w: number,
  h: number,
  rot: 0 | 90 | 180 | 270,
): { data: Uint8Array; w: number; h: number } => {
  if (rot === 0) return { data: src, w, h };
  if (rot === 180) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) out[y * w + x] = src[(h - 1 - y) * w + (w - 1 - x)];
    }
    return { data: out, w, h };
  }
  // 90 أو 270: الأبعاد تتبادل
  const dstW = h;
  const dstH = w;
  const out = new Uint8Array(dstW * dstH);
  if (rot === 90) {
    for (let dy = 0; dy < dstH; dy++) {
      for (let dx = 0; dx < dstW; dx++) out[dy * dstW + dx] = src[(h - 1 - dx) * w + dy];
    }
  } else {
    for (let dy = 0; dy < dstH; dy++) {
      for (let dx = 0; dx < dstW; dx++) out[dy * dstW + dx] = src[dx * w + (w - 1 - dy)];
    }
  }
  return { data: out, w: dstW, h: dstH };
};

/*--------------------------- ألوان --------------------------- */

/** قراءة سلسلة نصية داخلية (literal string). */
const parseLiteralString = (s: string): string => {
  const out: number[] = [];
  let depth = 1;
  let i = 1;
  while (i < s.length && depth > 0) {
    const c = s[i];
    if (c === "\\") {
      const n = s[i + 1];
      if (n === "n") out.push(0x0a);
      else if (n === "r") out.push(0x0d);
      else if (n === "t") out.push(0x09);
      else if (n === "b") out.push(0x08);
      else if (n === "f") out.push(0x0c);
      else if (n === "(" || n === ")" || n === "\\") out.push(n.charCodeAt(0));
      else if (n >= "0" && n <= "7") {
        let oct = "";
        let k = i + 1;
        while (k < s.length && oct.length < 3 && s[k] >= "0" && s[k] <= "7") {
          oct += s[k];
          k++;
        }
        out.push(parseInt(oct, 8) & 0xff);
        i = k - 1;
      } else if (n === undefined) break;
      else out.push(n.charCodeAt(0));
      i += 2;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) break;
    }
    out.push(c.charCodeAt(0) & 0xff);
    i++;
  }
  let str = "";
  for (const b of out) str += String.fromCharCode(b);
  return str;
};

/** قراءة سلسلة hex كنص بايتس. */
const parseHexString = (s: string): string => {
  const end = s.lastIndexOf(">");
  const body = s.slice(1, end > 0 ? end : s.length);
  let str = "";
  for (let i = 0; i + 1 < body.length; i += 2) {
    const hex = body.slice(i, i + 2).replace(/[^0-9a-fA-F]/g, "0");
    str += String.fromCharCode(parseInt(hex, 16) & 0xff);
  }
  return str;
};

const strToBytes = (s: string): Uint8Array => {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
};

/** بناء لوحة Indexed (بايتات RGB لكل فهرس). */
const buildIndexed = (base: Uint8Array, hi: number): Uint8Array => {
  const pal = new Uint8Array((hi + 1) * 3);
  for (let i = 0; i <= hi; i++) {
    const src = i * 3;
    pal[i * 3] = src < base.length ? base[src] : 0;
    pal[i * 3 + 1] = src + 1 < base.length ? base[src + 1] : 0;
    pal[i * 3 + 2] = src + 2 < base.length ? base[src + 2] : 0;
  }
  return pal;
};

type LookupFn = (ref: number) => PdfObject | null;

/** فك نظام ألوان الصورة إلى: عدد الملوّنات + لوحة اختيارية. */
const resolveColorSpace = async (
  dictText: string,
  resolve: (ref: number) => string | null,
  lookup: LookupFn,
): Promise<{ comps: number; palette: Uint8Array | null }> => {
  const csRaw = dictValue(dictText, "ColorSpace", resolve) ?? dictValue(dictText, "CS", resolve);
  if (!csRaw) return { comps: 1, palette: null };

  if (!csRaw.startsWith("[")) {
    const nm = csRaw.replace("/", "");
    if (nm === "DeviceRGB" || nm === "RGB" || nm === "CalRGB") return { comps: 3, palette: null };
    if (nm === "DeviceCMYK" || nm === "CMYK") return { comps: 4, palette: null };
    return { comps: 1, palette: null };
  }

  const els = splitTopLevel(csRaw);
  const kind = (els[0] ?? "").replace("/", "");
  if (kind === "Indexed" || kind === "I") {
    const hi = numValue(els[2]) ?? 255;
    let baseBytes: Uint8Array | null = null;
    const palSrc = els[3];
    if (palSrc && palSrc.startsWith("(")) baseBytes = strToBytes(parseLiteralString(palSrc));
    else if (palSrc && palSrc.startsWith("<")) baseBytes = strToBytes(parseHexString(palSrc));
    else if (palSrc) {
      const refm = palSrc.match(/^(\d+)\s+(\d+)\s+R/);
      if (refm) {
        const o = lookup(parseInt(refm[1], 10));
        if (o && o.streamBytes) {
          let b: Uint8Array = o.streamBytes;
          if (o.flate) {
            try {
              b = await inflateZlib(o.streamBytes);
            } catch {
              try {
                b = await inflateFlate(o.streamBytes);
              } catch {
                b = o.streamBytes;
              }
            }
          }
          baseBytes = b;
        }
      }
    }
    if (!baseBytes) baseBytes = new Uint8Array((hi + 1) * 3).fill(0xff);
    return { comps: 1, palette: buildIndexed(baseBytes, hi) };
  }
  if (kind === "ICCBased" || kind === "I") {
    const refm = (els[1] ?? "").match(/^(\d+)\s+(\d+)\s+R/);
    if (refm) {
      const o = lookup(parseInt(refm[1], 10));
      if (o) {
        const n = numValue(dictValue(o.dictText, "N"));
        if (n) return { comps: n, palette: null };
      }
    }
    return { comps: 3, palette: null };
  }
  if (kind === "DeviceN" || kind === "N") return { comps: Math.max(1, Math.min(4, els.length - 2)), palette: null };
  if (kind === "Separation") return { comps: 1, palette: null };
  if (kind === "CalRGB" || kind === "Lab") return { comps: 3, palette: null };
  return { comps: 3, palette: null };
};

/** تحويل عينات مرمّزة إلى بايتس رمادية 8 بت/بكسل. */
const rawPixelsToImage = (
  raw: Uint8Array,
  width: number,
  height: number,
  bpc: number,
  comps: number,
  palette: Uint8Array | null,
  decodeArr: number[] | null,
): Uint8Array | null => {
  const pixels = width * height;
  if (pixels <= 0) return null;
  const out = new Uint8Array(pixels);
  const max = (1 << Math.min(bpc, 8)) - 1;

  const applyDecode = (v: number, comp: number): number => {
    if (!decodeArr) return max > 0 ? Math.round((v / max) * 255) : 0;
    const lo = decodeArr[comp * 2] ?? 0;
    const hi = decodeArr[comp * 2 + 1] ?? 1;
    const d = lo + (max > 0 ? v / max : 0) * (hi - lo);
    return Math.max(0, Math.min(255, Math.round(d * 255)));
  };

  if (bpc === 16) {
    for (let i = 0; i < pixels; i++) {
      const src = i * comps * 2;
      if (palette) {
        const idx = raw[src] ?? 0;
        out[i] = palette[Math.min(idx, Math.floor(palette.length / 3) - 1) * 3];
      } else if (comps >= 3) {
        const r = applyDecode(raw[src] ?? 0, 0);
        const g = applyDecode(raw[src + 2] ?? 1, 1);
        const b = applyDecode(raw[src + 4] ?? 2, 2);
        out[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      } else {
        out[i] = applyDecode(raw[src] ?? 0, 0);
      }
    }
    return out;
  }

  if (bpc === 8) {
    if (palette) {
      const n = Math.max(1, Math.floor(palette.length / 3) - 1);
      for (let i = 0; i < pixels; i++) out[i] = palette[Math.min(raw[i] ?? 0, n) * 3];
      return out;
    }
    if (comps === 1) {
      for (let i = 0; i < pixels; i++) out[i] = applyDecode(raw[i] ?? 0, 0);
      return out;
    }
    for (let i = 0; i < pixels; i++) {
      const base = i * comps;
      const r = applyDecode(raw[base] ?? 0, 0);
      const g = applyDecode(raw[base + 1] ?? 1, 1);
      const b = applyDecode(raw[base + 2] ?? 2, 2);
      out[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
    return out;
  }

  // 1 أو 2 أو 4 بتات
  const perByte = Math.floor(8 / bpc);
  for (let i = 0; i < pixels; i++) {
    const byteIdx = Math.floor(i / perByte);
    const shift = 8 - bpc - (i % perByte) * bpc;
    const v = ((raw[byteIdx] ?? 0) >> shift) & max;
    if (palette) {
      const n = Math.max(1, Math.floor(palette.length / 3) - 1);
      out[i] = palette[Math.min(v, n) * 3];
    } else {
      out[i] = applyDecode(v, 0);
    }
  }
  return out;
};

/**
 * فك ترميز صورة واحدة إلى بايتس جاهزة للعرض.
 * rotate: تدريك محتوى الصورة (يُطبَّق على PNG فقط — JPEG يُدرَج ويدور لاحقًا في DOCX).
 */
const decodePdfImage = async (
  dictText: string,
  raw: Uint8Array,
  resolve: (ref: number) => string | null,
  lookup: LookupFn,
  rotate: 0 | 90 | 180 | 270,
): Promise<{ bytes: Uint8Array; ext: "jpeg" | "png" } | null> => {
  const width = numValue(dictValue(dictText, "Width", resolve) ?? dictValue(dictText, "W", resolve));
  const height = numValue(dictValue(dictText, "Height", resolve) ?? dictValue(dictText, "H", resolve));
  if (!width || !height || width <= 0 || height <= 0) return null;

  const bpc = numValue(dictValue(dictText, "BitsPerComponent", resolve) ?? dictValue(dictText, "BPC", resolve)) ?? 1;
  const fr = await applyFilters(dictText, raw, resolve, "image", width, height);
  if (!fr) return null;
  if (fr.kind === "jpeg") {
    if (fr.data.length < 2 || fr.data[0] !== 0xff || fr.data[1] !== 0xd8) return null;
    return { bytes: fr.data, ext: "jpeg" };
  }
  let data = fr.data;

  // مؤشرات التنبؤ (بعد Flate/LZW فقط)
  const dp = dictValue(dictText, "DecodeParms", resolve) ?? dictValue(dictText, "DP", resolve);
  if (dp) {
    const predictor = numValue(dictValue(dp, "Predictor")) ?? 1;
    if (predictor >= 2) {
      const colors = numValue(dictValue(dp, "Colors")) ?? 1;
      const columns = numValue(dictValue(dp, "Columns")) ?? width;
      data = applyPredictor(data, predictor, colors, bpc, columns);
    }
  }

  const { comps, palette } = await resolveColorSpace(dictText, resolve, lookup);

  // /Decode array (والافتراضي المعكوس لـ CMYK)
  let decodeArr: number[] | null = null;
  const decRaw = dictValue(dictText, "Decode", resolve) ?? dictValue(dictText, "D", resolve);
  if (decRaw && decRaw.startsWith("[")) {
    decodeArr = splitTopLevel(decRaw)
      .map((x) => parseFloat(x))
      .filter((x) => !isNaN(x));
    if (decodeArr.length === 0) decodeArr = null;
  }
  if (!decodeArr && comps === 4 && !palette) decodeArr = [1, 0, 1, 0, 1, 0, 1, 0];

  // اكتمال البيانات: نُكمل بالأبيض (0xff)
  const needed = Math.ceil((width * height * comps * bpc) / 8);
  if (fr.usedCcitt) {
    const rowStride = (width + 7) >> 3;
    const ccittNeeded = rowStride * height;
    if (data.length < ccittNeeded) {
      const padded = new Uint8Array(ccittNeeded);
      padded.fill(0xff);
      padded.set(data);
      data = padded;
    }
  } else if (data.length < needed) {
    const padded = new Uint8Array(needed);
    padded.fill(0xff);
    padded.set(data);
    data = padded;
  }

  let gray: Uint8Array | null;
  let gw = width;
  let gh = height;
  if (fr.usedCcitt) {
    const rowStride = (width + 7) >> 3;
    gray = new Uint8Array(width * height);
    const inv = fr.blackIs1; // BlackIs1: 1 = أسود
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byteIdx = y * rowStride + (x >> 3);
        const bit = (data[byteIdx] >> (7 - (x & 7))) & 1;
        gray[y * width + x] = (bit !== inv) ? 255 : 0;
      }
    }
  } else {
    gray = rawPixelsToImage(data, width, height, bpc, comps, palette, decodeArr);
  }
  if (!gray) return null;

  if (rotate !== 0) {
    const r = rotateGray(gray, gw, gh, rotate);
    gray = r.data;
    gw = r.w;
    gh = r.h;
  }
  return { bytes: await encodePng(gray, gw, gh), ext: "png" };
};

/*--------------------------- هندسة الصفحات --------------------------- */

const IDENTITY: number[] = [1, 0, 0, 1, 0, 0];

/** ضرب مصفوفتين 3×3 (بترتيب [a b c d e f]). */
const mul = (a: number[], b: number[]): number[] => [
  a[0] * b[0] + a[1] * b[2],
  a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2],
  a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4],
  a[4] * b[1] + a[5] * b[3] + b[5],
];

/** قراءة مصفوفة من نص (أو هوية). */
const parseMatrix = (s: string | null): number[] => {
  if (!s) return IDENTITY.slice();
  const nums = s
    .replace(/[[\]]/g, "")
    .trim()
    .split(/\s+/)
    .map(parseFloat);
  if (nums.length >= 6 && nums.every((n) => !isNaN(n))) return nums.slice(0, 6);
  return IDENTITY.slice();
};

/**
 * تحويل مستطيل (بإحداثيات المستخدم الأصلية) إلى إحداثيات الصفحة المعروضة
 * (النهاية العلوية يسارًا) بعد تطبيق /Rotate.
 */
const transformRect = (
  x: number,
  y: number,
  w: number,
  h: number,
  m: number[],
  pageW: number,
  pageH: number,
  rot: number,
): { x: number; y: number; w: number; h: number; pw: number; ph: number } => {
  const pts: [number, number][] = [
    [x, y],
    [x + w, y],
    [x, y + h],
    [x + w, y + h],
  ];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [px, py] of pts) {
    const tx = m[0] * px + m[2] * py + m[4];
    const ty = m[1] * px + m[3] * py + m[5];
    if (tx < minX) minX = tx;
    if (tx > maxX) maxX = tx;
    if (ty < minY) minY = ty;
    if (ty > maxY) maxY = ty;
  }
  // إحداثيات شاشة بدون تدوير (النهاية العلوية)
  const u = minX;
  const v = pageH - maxY;
  const uw = Math.max(1, maxX - minX);
  const vh = Math.max(1, maxY - minY);

  if (rot === 90) {
    return { x: pageH - (v + vh), y: u, w: vh, h: uw, pw: pageH, ph: pageW };
  }
  if (rot === 180) {
    return { x: pageW - (u + uw), y: pageH - (v + vh), w: uw, h: vh, pw: pageW, ph: pageH };
  }
  if (rot === 270) {
    return { x: v, y: pageW - (u + uw), w: vh, h: uw, pw: pageH, ph: pageW };
  }
  return { x: u, y: v, w: uw, h: vh, pw: pageW, ph: pageH };
};

/**
 * تدوير محتوى الصورة (بالدرجات العقارب) لعرضها upright في الصفحة المعروضة:
 * محور x الصورة عبر CTM ثم عبر تدوير الصفحة.
 */
const compositeAngle = (m: number[], rot: number): 0 | 90 | 180 | 270 => {
  const a = m[0];
  const b = m[1];
  const det = m[0] * m[3] - m[1] * m[2];
  if (det <= 1e-9) return 0; // صورة مضغوطة أو معكوسة (مرآة) — نتركها كما هي
  let vx: number;
  let vy: number;
  switch (rot) {
    case 90:
      vx = b;
      vy = a;
      break;
    case 180:
      vx = -a;
      vy = b;
      break;
    case 270:
      vx = -b;
      vy = -a;
      break;
    default:
      vx = a;
      vy = -b;
  }
  if (Math.abs(vx) < 1e-9 && Math.abs(vy) < 1e-9) return 0;
  const deg = (Math.atan2(vy, vx) * 180) / Math.PI;
  const snapped = Math.round(deg / 90) * 90;
  if (Math.abs(deg - snapped) > 20) return 0; // زاوية غير منتظمة — نتجاهل
  const norm = ((snapped % 360) + 360) % 360;
  return norm as 0 | 90 | 180 | 270;
};

/** إرث قيمة من العقدة الأب (سلسلة PageTree). */
const inheritValue = (
  dictText: string,
  key: string,
  byNum: Map<number, PdfObject>,
  resolve: (ref: number) => string | null,
  seen: Set<number> = new Set(),
): string | null => {
  const v = dictValue(dictText, key, resolve);
  if (v !== null && v !== "null") return v;
  const pm = dictText.match(/\/Parent\s+(\d+)\s+\d+\s+R/);
  if (!pm) return null;
  const pnum = parseInt(pm[1], 10);
  if (seen.has(pnum)) return null;
  seen.add(pnum);
  const parent = byNum.get(pnum);
  if (!parent) return null;
  return inheritValue(parent.dictText, key, byNum, resolve, seen);
};

/*--------------------------- الاستخراج الرئيسي --------------------------- */

/** استخراج صور الصفحات من PDF (للملفات الممسوحة ضوئيًا بلا نص). */
export async function extractPdfPageImages(file: File): Promise<PdfPageImage[]> {
  const data = new Uint8Array(await file.arrayBuffer());
  if (decodePdfBytes(data.slice(0, 5)) !== "%PDF-") {
    throw new Error("الملف ليس صيغة PDF صالحة.");
  }

  const objs = scanPdfObjects(data).map((o) => loadPdfObject(data, o));
  const extras = await expandObjStreams(objs);
  const byNum = new Map<number, PdfObject>();
  for (const o of objs) byNum.set(o.num, o);
  for (const o of extras) if (!byNum.has(o.num)) byNum.set(o.num, o);

  const resolve = (ref: number): string | null => {
    const o = byNum.get(ref);
    return o ? o.dictText : null;
  };
  const lookup: LookupFn = (ref) => byNum.get(ref) ?? null;

  const kids = findPdfPages(byNum);
  const result: PdfPageImage[] = [];
  // كاش فك صور XObject (تُفك مرة واحدة للملف كله)
  const imageCache = new Map<string, { bytes: Uint8Array; ext: "jpeg" | "png" } | null>();

  let pageIndex = 0;
  for (const pageNum of kids) {
    const page = byNum.get(pageNum);
    if (!page) {
      pageIndex++;
      continue;
    }
    const dictText = page.dictText;

    // أبعاد الصفحة (قد تُورَث)
    let pageW = 612;
    let pageH = 792;
    const mbRaw = inheritValue(dictText, "MediaBox", byNum, resolve);
    if (mbRaw && mbRaw.startsWith("[")) {
      const nums = splitTopLevel(mbRaw).map(parseFloat);
      if (nums.length >= 4 && nums.every((n) => !isNaN(n))) {
        pageW = Math.abs(nums[2] - nums[0]) || 612;
        pageH = Math.abs(nums[3] - nums[1]) || 792;
      }
    }
    let rot = numValue(inheritValue(dictText, "Rotate", byNum, resolve)) ?? 0;
    rot = ((Math.round(rot) % 360) + 360) % 360;
    if (rot !== 0 && rot !== 90 && rot !== 180 && rot !== 270) rot = 0;

    // محتوى الصفحة: إحالة واحدة أو مصفوفة تدفقات
    const contentNums: number[] = [];
    const cRef = dictText.match(/\/Contents\s+(\d+)\s+\d+\s+R(?!\s+\d)/);
    if (cRef) contentNums.push(+cRef[1]);
    const cArr = dictText.match(/\/Contents\s*\[([\s\S]*?)\]/);
    if (cArr) for (const r of cArr[1].match(/\d+\s+\d+\s+R/g) || []) contentNums.push(parseInt(r, 10));

    let contentStr = "";
    for (const cn of contentNums) {
      const co = byNum.get(cn);
      if (!co || !co.streamBytes) continue;
      const fr = await applyFilters(co.dictText, co.streamBytes, resolve, "content");
      if (!fr) continue;
      contentStr += decodePdfBytes(fr.data) + "\n";
    }

    // موارد الصفحة (مع الإرث من العقد الأب)
    const resDict = inheritValue(dictText, "Resources", byNum, resolve) ?? "";
    const seenForms = new Set<string>();

    const xobjectMap = (resText: string): Map<string, number> => {
      const map = new Map<string, number>();
      const xoRaw = dictValue(resText, "XObject", resolve);
      if (!xoRaw || !xoRaw.startsWith("<<")) return map;
      const inner = xoRaw.slice(2, xoRaw.lastIndexOf(">>"));
      for (const ent of inner.matchAll(/\/([\w.+#-]+)\s+(\d+)\s+\d+\s+R/g)) {
        map.set(ent[1], +ent[2]);
      }
      return map;
    };

    const pushImage = async (
      imgDict: string,
      imgData: Uint8Array,
      m: number[],
      cacheKey: string | null,
    ): Promise<void> => {
      const theta = compositeAngle(m, rot);
      const ck = cacheKey ? `${cacheKey}@${theta}` : null;
      let decoded: { bytes: Uint8Array; ext: "jpeg" | "png" } | null = null;
      if (ck && imageCache.has(ck)) {
        decoded = imageCache.get(ck) ?? null;
      } else {
        decoded = await decodePdfImage(imgDict, imgData, resolve, lookup, theta);
        if (ck) imageCache.set(ck, decoded);
      }
      if (!decoded) return;
      const r = transformRect(0, 0, 1, 1, m, pageW, pageH, rot);
      if (r.w < 1 || r.h < 1) return;
      result.push({
        bytes: decoded.bytes,
        ext: decoded.ext,
        pageIndex,
        xPt: r.x,
        yPt: r.y,
        wPt: r.w,
        hPt: r.h,
        pageWidthPt: r.pw,
        pageHeightPt: r.ph,
        // PNG دُوِّرت بكسلاته مسبقًا؛ JPEG يدور لاحقًا عبر DOCX
        rot: decoded.ext === "png" ? 0 : theta,
      });
    };

    const walkContent = async (content: string, parentRes: string, baseM: number[], depth: number): Promise<void> => {
      if (depth > 5 || !content) return;
      let toks: ReturnType<typeof tokenizePdfContent>;
      try {
        toks = tokenizePdfContent(content, true);
      } catch {
        return;
      }
      const operands: { t: string; v?: unknown }[] = [];
      const gsStack: { m: number[]; res: string }[] = [];
      let m = baseM.slice();
      let res = parentRes;

      const lastNums = (count: number): number[] => {
        const nums: number[] = [];
        for (let i = operands.length - 1; i >= 0 && nums.length < count; i--) {
          const t = operands[i];
          if (t.t === "num") nums.push(t.v as number);
        }
        return nums.reverse(); // [a b c d e f]
      };

      for (const tok of toks) {
        if (tok.t === "img") {
          await pushImage(tok.dictText, tok.data, m, null);
          operands.length = 0;
          continue;
        }
        if (tok.t !== "op") {
          operands.push(tok);
          continue;
        }
        const op = tok.v;
        if (op === "q") {
          gsStack.push({ m: m.slice(), res });
        } else if (op === "Q") {
          const gs = gsStack.pop();
          if (gs) {
            m = gs.m;
            res = gs.res;
          }
        } else if (op === "cm") {
          const nums = lastNums(6);
          if (nums.length === 6) m = mul(nums, m);
        } else if (op === "Do") {
          let xname = "";
          for (let i = operands.length - 1; i >= 0; i--) {
            const t = operands[i];
            if (t.t === "name") {
              xname = String(t.v).replace(/^\//, "");
              break;
            }
          }
          if (xname) {
            const ref = xobjectMap(res).get(xname);
            if (ref !== undefined) {
              const o = byNum.get(ref);
              if (o && o.streamBytes) {
                const subtype = dictValue(o.dictText, "Subtype", resolve);
                if (subtype === "/Image") {
                  await pushImage(o.dictText, o.streamBytes, m, "x" + ref);
                } else if (subtype === "/Form") {
                  const key = "x" + ref;
                  if (!seenForms.has(key)) {
                    seenForms.add(key);
                    const fMatrix = parseMatrix(dictValue(o.dictText, "Matrix", resolve));
                    const newM = mul(fMatrix, m);
                    let fRes = dictValue(o.dictText, "Resources", resolve);
                    if (!fRes || fRes === "null") fRes = res;
                    let fb: Uint8Array = o.streamBytes;
                    if (o.flate) {
                      try {
                        fb = await inflateZlib(o.streamBytes);
                      } catch {
                        try {
                          fb = await inflateFlate(o.streamBytes);
                        } catch {
                          fb = o.streamBytes;
                        }
                      }
                    }
                    await walkContent(decodePdfBytes(fb), fRes, newM, depth + 1);
                  }
                }
              }
            }
          }
        }
        operands.length = 0;
      }
    };

    if (contentStr) {
      await walkContent(contentStr, resDict, IDENTITY.slice(), 0);
    }
    pageIndex++;
  }

  return result;
}
