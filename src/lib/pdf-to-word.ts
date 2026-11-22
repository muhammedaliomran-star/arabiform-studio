/*==============================================================================
  تحويل PDF إلى Word (.docx) بالكامل داخل المتصفح — بلا أي مكتبة خارجية أو CDN.

  كيف يعمل:
  1) يستخرج نص الـ PDF عبر المحلّل المدمج (readFileContent → readPdfFile).
  2) يبني ملف DOCX صالحًا يدويًا: أرشيف ZIP (بدون ضغط — Stored) يحوي
     [Content_Types].xml + _rels/.rels + word/document.xml (OOXML).
  3) يعيد Blob جاهزًا للتنزيل.

  ملاحظات:
  - CRC32 ورؤوس ZIP مُنفَّذة يدويًا (الصيغة موثّقة في PKWARE APPNOTE).
  - الفقرات العربية تُعلَّم بـ <w:bidi/> + <w:rtl/> لضبط الاتجاه في Word.
  - لا يُرفع الملف لأي جهة — التحويل كله في المتصفح.
=============================================================================*/

import { readFileContent, extractPdfPageImages, type PdfPageImage } from "./file-readers";

/*============================== CRC32 ======================================*/

/** جدول CRC32 القياسي (IEEE 802.3 / ZIP). */
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** حساب CRC32 لبايتات (القيمة المخزَّنة في رؤوس ملفات ZIP). */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/*============================== ZIP (Stored) ===============================*/

type ZipEntry = { name: string; data: Uint8Array };

/** دمج قطع بايتات في مصفوفة واحدة. */
function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/**
 * بناء أرشيف ZIP صالح بطريقة Stored (بدون ضغط).
 * الملفات الصغيرة (XML) لا تحتاج ضغطًا، وWord يقبل Stored بلا مشكلة.
 */
export function buildZip(entries: ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() / 2) & 0x1f);
  const dosDate =
    (((now.getFullYear() - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0xf) << 5) |
    (now.getDate() & 0x1f);

  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const crc = crc32(e.data);
    const size = e.data.length;

    // --- Local file header (30 بايت + الاسم) ---
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // flags: أسماء UTF-8
    lv.setUint16(8, 0, true); // method: 0 = Stored
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true); // compressed size
    lv.setUint32(22, size, true); // uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra length
    lh.set(nameBytes, 30);
    localParts.push(lh, e.data);

    // --- Central directory header (46 بايت + الاسم) ---
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer, ch.byteOffset, ch.byteLength);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // flags
    cv.setUint16(10, 0, true); // method
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra length
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk number start
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, offset, true); // local header offset
    ch.set(nameBytes, 46);
    centralParts.push(ch);

    offset += lh.length + size;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);

  // --- End of central directory (22 بايت) ---
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer, eocd.byteOffset, eocd.byteLength);
  ev.setUint32(0, 0x06054b50, true); // signature
  ev.setUint16(4, 0, true); // disk number
  ev.setUint16(6, 0, true); // disk with CD
  ev.setUint16(8, entries.length, true); // entries on disk
  ev.setUint16(10, entries.length, true); // total entries
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true); // CD offset
  ev.setUint16(20, 0, true); // comment length

  return concatBytes([...localParts, ...centralParts, eocd]);
}

/*============================== OOXML ======================================*/

/** تنظيف النص من محارف XML غير الصالحة ثم الهروب منها. */
function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** محارف عربية/إشكالية (لضبط اتجاه الفقرة). */
const RTL_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

/** بناء فقرة Word واحدة (فارغة أو نصًا مع دعم RTL عند الحاجة). */
function paragraphXml(line: string, rtl: boolean): string {
  if (!line) return "<w:p/>";
  const pPr = rtl ? "<w:pPr><w:bidi/></w:pPr>" : "";
  const rPr = rtl ? "<w:rPr><w:rtl/></w:rPr>" : "";
  return `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`;
}

/** إنشاء محتوى word/document.xml من أسطر النص. */
export function buildDocumentXml(lines: string[]): string {
  const paras: string[] = [];
  let rtlCount = 0;
  let contentCount = 0;

  for (const raw of lines) {
    const line = raw.replace(/\t/g, "    ");
    const rtl = RTL_RE.test(line);
    if (line.trim()) {
      contentCount++;
      if (rtl) rtlCount++;
    }
    paras.push(paragraphXml(line, rtl));
  }

  // اتجاه الصفحة: RTL إذا كان أغلب السطور عربية.
  const pageRtl = contentCount > 0 && rtlCount * 2 > contentCount;
  const sectPr =
    `<w:sectPr>` +
    `<w:pgSz w:w="11906" w:h="16838"/>` + // A4
    `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/>` +
    `<w:cols w:space="720"/>` +
    (pageRtl ? `<w:bidi/>` : "") +
    `</w:sectPr>`;

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${paras.join("")}${sectPr}</w:body>` +
    `</w:document>`
  );
}

const CONTENT_TYPES_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
  `</Types>`;

const RELS_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
  `</Relationships>`;

/** بناء ملف DOCX كامل (ZIP) من أسطر النص. */
export function buildDocx(lines: string[]): Uint8Array {
  const enc = new TextEncoder();
  return buildZip([
    { name: "[Content_Types].xml", data: enc.encode(CONTENT_TYPES_XML) },
    { name: "_rels/.rels", data: enc.encode(RELS_XML) },
    { name: "word/document.xml", data: enc.encode(buildDocumentXml(lines)) },
  ]);
}

/*============================== DOCX من صور (ملفات ممسوحة) ==================*/

/** CRC32 (نسخة محلية لبناء PNG). */
function crc32Local(data: Uint8Array): number {
  let c = 0xffffffff;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let cc = n;
    for (let k = 0; k < 8; k++) cc = cc & 1 ? 0xedb88320 ^ (cc >>> 1) : cc >>> 1;
    table[n] = cc >>> 0;
  }
  for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** بناء PNG من بكسلات RGB/Gray (8-bit) باستخدام CompressionStream. */
async function encodePng(
  width: number,
  height: number,
  pixels: Uint8Array,
  colorType: 0 | 2,
): Promise<Uint8Array | null> {
  try {
    // scanlines: filter byte 0 + pixels
    const channels = colorType === 2 ? 3 : 1;
    const rowBytes = width * channels;
    const raw = new Uint8Array(height * (rowBytes + 1));
    for (let y = 0; y < height; y++) {
      raw[y * (rowBytes + 1)] = 0;
      raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1);
    }
    // zlib via CompressionStream('deflate')
    const cs = new CompressionStream("deflate");
    const writer = cs.writable.getWriter();
    writer.write(raw);
    writer.close();
    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    let total = 0;
    for (const ch of chunks) total += ch.length;
    const deflated = new Uint8Array(total);
    let pos = 0;
    for (const ch of chunks) {
      deflated.set(ch, pos);
      pos += ch.length;
    }

    const enc = new TextEncoder();
    // zlib header (CMF=0x78, FLG=0x9C) + deflate + adler32
    // CompressionStream('deflate') already includes zlib wrapper? In browsers,
    // 'deflate' produces zlib format (RFC1950) including header+trailer. So use directly.
    const idat = deflated;

    const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    // IHDR
    const ihdr = new Uint8Array(13);
    const iv = new DataView(ihdr.buffer);
    iv.setUint32(0, width, false);
    iv.setUint32(4, height, false);
    ihdr[8] = 8; // bit depth
    ihdr[9] = colorType;
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace

    const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
      const typeBytes = enc.encode(type);
      const out = new Uint8Array(4 + 4 + data.length + 4);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length, false);
      out.set(typeBytes, 4);
      out.set(data, 8);
      // crc over type + data
      const crcData = new Uint8Array(4 + data.length);
      crcData.set(typeBytes, 0);
      crcData.set(data, 4);
      dv.setUint32(8 + data.length, crc32Local(crcData), false);
      return out;
    };

    const parts: Uint8Array[] = [signature, makeChunk("IHDR", ihdr), makeChunk("IDAT", idat), makeChunk("IEND", new Uint8Array(0))];
    let total2 = 0;
    for (const p of parts) total2 += p.length;
    const out = new Uint8Array(total2);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  } catch {
    return null;
  }
}

/** بناء DOCX من صور صفحات PDF (للملفات الممسوحة). */
export async function buildDocxFromImages(pages: PdfPageImage[]): Promise<Uint8Array> {
  const enc = new TextEncoder();

  // تجميع الصور حسب الصفحة (للترقيم)
  const entries: { name: string; data: Uint8Array }[] = [];
  const imageFiles: { fileName: string; bytes: Uint8Array; relId: number }[] = [];

  // media files
  let imgCounter = 0;
  const pageImageRefs: { pageIdx: number; images: { relId: number; fileName: string; img: PdfPageImage }[] }[] = [];

  for (let pi = 0; pi < pages.length; pi++) {
    const img = pages[pi];
    imgCounter++;
    const fileName = `image${imgCounter}.jpeg`;
    imageFiles.push({ fileName, bytes: img.jpegBytes, relId: imgCounter });
    if (!pageImageRefs[pi]) pageImageRefs[pi] = { pageIdx: pi, images: [] };
    pageImageRefs[pi].images.push({ relId: imgCounter, fileName, img });
  }

  // Content_Types
  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Default Extension="jpeg" ContentType="image/jpeg"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `</Types>`;

  // _rels/.rels
  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`;

  // word/_rels/document.xml.rels
  let docRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`;
  for (const ifile of imageFiles) {
    docRels += `<Relationship Id="rId${ifile.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${ifile.fileName}"/>`;
  }
  docRels += `</Relationships>`;

  // page size from first page
  const first = pages[0];
  const pw = first ? first.pageWidthPt : 595.28;
  const ph = first ? first.pageHeightPt : 841.89;
  const landscape = pw > ph;
  const wTwips = Math.round((landscape ? ph : pw) * 20);
  const hTwips = Math.round((landscape ? pw : ph) * 20);
  // Actually keep orientation as-is: w=pw, h=ph
  const wTwips2 = Math.round(pw * 20);
  const hTwips2 = Math.round(ph * 20);

  // Build document.xml body
  const PT_TO_EMU = 12700;
  let body = "";
  let imgId = 1;
  let prevPage = -1;

  for (let pi = 0; pi < pages.length; pi++) {
    const img = pages[pi];
    // page break between pages
    if (pi > 0) {
      body += `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
    }
    const xEmu = Math.round(img.xPt * PT_TO_EMU);
    const yEmu = Math.round((img.pageHeightPt - img.yPt - img.hPt) * PT_TO_EMU);
    const wEmu = Math.round(img.wPt * PT_TO_EMU);
    const hEmu = Math.round(img.hPt * PT_TO_EMU);
    const relId = pi + 1;

    const anchor =
      `<w:p>` +
      `<w:r>` +
      `<w:drawing>` +
      `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${imgId}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
      `<wp:simplePos x="0" y="0"/>` +
      `<wp:positionH relativeFrom="page"><wp:posOffset>${xEmu}</wp:posOffset></wp:positionH>` +
      `<wp:positionV relativeFrom="page"><wp:posOffset>${yEmu}</wp:posOffset></wp:positionV>` +
      `<wp:extent cx="${wEmu}" cy="${hEmu}"/>` +
      `<wp:effectExtent l="0" t="0" r="0" b="0"/>` +
      `<wp:wrapNone/>` +
      `<wp:docPr id="${imgId}" name="Picture ${imgId}"/>` +
      `<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/></wp:cNvGraphicFramePr>` +
      `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:nvPicPr><pic:cNvPr id="${imgId}" name="image${imgId}.jpeg"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="rId${relId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${wEmu}" cy="${hEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
      `</pic:pic>` +
      `</a:graphicData>` +
      `</a:graphic>` +
      `</wp:anchor>` +
      `</w:drawing>` +
      `</w:r>` +
      `</w:p>`;
    body += anchor;
    imgId++;
  }

  const sectPr =
    `<w:sectPr>` +
    `<w:pgSz w:w="${wTwips2}" w:h="${hTwips2}"/>` +
    `<w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/>` +
    `<w:cols w:space="720"/>` +
    `</w:sectPr>`;

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<w:body>${body}${sectPr}</w:body>` +
    `</w:document>`;

  // Build zip entries
  const zipEntries: { name: string; data: Uint8Array }[] = [
    { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
    { name: "_rels/.rels", data: enc.encode(rootRels) },
    { name: "word/document.xml", data: enc.encode(documentXml) },
    { name: "word/_rels/document.xml.rels", data: enc.encode(docRels) },
  ];
  for (const ifile of imageFiles) {
    zipEntries.push({ name: `word/media/${ifile.fileName}`, data: ifile.bytes });
  }

  return buildZip(zipEntries);
}

/*============================== التحويل ====================================*/

/** مراحل التحويل (لشريط التقدم). */
export type PdfToWordStage = "reading" | "building" | "done";

export type PdfToWordResult = {
  blob: Blob;
  fileName: string;
  charCount: number;
  lineCount: number;
  scanned?: boolean;
  pageCount?: number;
};

/**
 * تحويل ملف PDF إلى ملف Word (.docx) داخل المتصفح.
 * يرمي خطأً برسالة عربية مفهومة عند فشل القراءة (مثل ملف PDF ممسوح ضوئيًا).
 */
export async function convertPdfToWord(
  file: File,
  onStage?: (stage: PdfToWordStage) => void,
): Promise<PdfToWordResult> {
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    throw new Error(`الملف "${file.name}" ليس صيغة PDF — هذه الأداة تحوّل ملفات PDF فقط.`);
  }

  onStage?.("reading");
  const NO_TEXT_PREFIX = "لم يتم العثور على نص";
  let text: string | null = null;

  try {
    text = await readFileContent(file);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.startsWith(NO_TEXT_PREFIX)) throw err;
    // ملف ممسوح ضوئيًا (أو بدون نص) — نستخرج صور الصفحات ونبني Word منها.
    const images = await extractPdfPageImages(file);
    if (images.length === 0) throw err;
    onStage?.("building");
    const bytes = await buildDocxFromImages(images);
    onStage?.("done");
    const base = file.name.replace(/\.pdf$/i, "").trim() || "document";
    return {
      blob: new Blob([bytes], {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      fileName: `${base}.docx`,
      charCount: 0,
      lineCount: 0,
      scanned: true,
      pageCount: images.length,
    };
  }

  onStage?.("building");
  const lines2 = (text as string).replace(/\r\n?/g, "\n").split("\n");
  const bytes = buildDocx(lines2);

  onStage?.("done");
  const base = file.name.replace(/\.pdf$/i, "").trim() || "document";
  return {
    blob: new Blob([bytes], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }),
    fileName: `${base}.docx`,
    charCount: (text as string).length,
    lineCount: lines2.filter((l) => l.trim()).length,
  };
}
