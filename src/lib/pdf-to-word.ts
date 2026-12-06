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

import { readFileContent } from "./file-readers";
import { extractPdfPageImages, type PdfPageImage } from "./pdf-page-images";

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

/** بناء DOCX من صور صفحات PDF (للملفات الممسوحة) — قسم مستقل لكل صفحة. */
export async function buildDocxFromImages(pages: PdfPageImage[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  if (pages.length === 0) throw new Error("لا توجد صور لبناء ملف Word.");

  // تجميع الصور حسب رقم الصفحة (مع الحفاظ على ترتيب الصفحات)
  const groups: PdfPageImage[][] = [];
  const byIdx = new Map<number, PdfPageImage[]>();
  for (const img of pages) {
    let arr = byIdx.get(img.pageIndex);
    if (!arr) {
      arr = [];
      byIdx.set(img.pageIndex, arr);
      groups.push(arr);
    }
    arr.push(img);
  }
  groups.sort((a, b) => a[0].pageIndex - b[0].pageIndex);

  // ملفات الوسائط: صورة واحدة لكل صورة PDF + معرّف علاقة لكل منها
  const imageFiles: { fileName: string; bytes: Uint8Array; relId: number }[] = [];
  const relOf = new Map<PdfPageImage, number>();
  pages.forEach((img, i) => {
    const relId = i + 1;
    imageFiles.push({ fileName: `image${relId}.${img.ext}`, bytes: img.bytes, relId });
    relOf.set(img, relId);
  });

  // Content_Types
  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Default Extension="jpeg" ContentType="image/jpeg"/>` +
    `<Default Extension="png" ContentType="image/png"/>` +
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

  const PT_TO_EMU = 12700;
  let imgId = 1;

  /** قطع صفحة بحجم الصفحة المعروضة لصورة ما. */
  const sectionPr = (img: PdfPageImage, withType: boolean): string =>
    `<w:sectPr>` +
    (withType ? `<w:type w:val="nextPage"/>` : "") +
    `<w:pgSz w:w="${Math.round(img.pageWidthPt * 20)}" w:h="${Math.round(img.pageHeightPt * 20)}"/>` +
    `<w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/>` +
    `<w:cols w:space="720"/>` +
    `</w:sectPr>`;

  /** فقرة تحوي صورة عائمة مرسومة داخل الصفحة (مع قطع صفحة اختياري). */
  const anchorPara = (img: PdfPageImage, sect: string | null): string => {
    // الإطار قبل التدوير + إزاحة مركزية عند تدوير 90/270 (الدوران حول المركز)
    let cx = img.wPt;
    let cy = img.hPt;
    let ox = img.xPt;
    let oy = img.yPt;
    if (img.rot === 90 || img.rot === 270) {
      cx = img.hPt;
      cy = img.wPt;
      ox = img.xPt + (img.wPt - cx) / 2;
      oy = img.yPt + (img.hPt - cy) / 2;
    }
    const xEmu = Math.round(ox * PT_TO_EMU);
    const yEmu = Math.round(oy * PT_TO_EMU);
    const wEmu = Math.round(cx * PT_TO_EMU);
    const hEmu = Math.round(cy * PT_TO_EMU);
    const relId = relOf.get(img) ?? 1;
    const id = imgId++;
    const rotAttr = img.rot ? ` rot="${img.rot * 600000}"` : "";
    return (
      `<w:p>` +
      (sect ? `<w:pPr>${sect}</w:pPr>` : "") +
      `<w:r><w:drawing>` +
      `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${id}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
      `<wp:simplePos x="0" y="0"/>` +
      `<wp:positionH relativeFrom="page"><wp:posOffset>${xEmu}</wp:posOffset></wp:positionH>` +
      `<wp:positionV relativeFrom="page"><wp:posOffset>${yEmu}</wp:posOffset></wp:positionV>` +
      `<wp:extent cx="${wEmu}" cy="${hEmu}"/>` +
      `<wp:effectExtent l="0" t="0" r="0" b="0"/>` +
      `<wp:wrapNone/>` +
      `<wp:docPr id="${id}" name="Picture ${id}"/>` +
      `<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
      `<a:graphic>` +
      `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:pic>` +
      `<pic:nvPicPr><pic:cNvPr id="${id}" name="image${relId}.${img.ext}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="rId${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm${rotAttr}><a:off x="0" y="0"/><a:ext cx="${wEmu}" cy="${hEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
      `</pic:pic>` +
      `</a:graphicData>` +
      `</a:graphic>` +
      `</wp:anchor>` +
      `</w:drawing></w:r></w:p>`
    );
  };

  // بناء الجسم: قسم لكل صفحة (آخر فقرة في القسم يحمل مقطع الصفحة التالية)
  let body = "";
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const isLastGroup = gi === groups.length - 1;
    for (let k = 0; k < g.length; k++) {
      const isLastPara = k === g.length - 1;
      body += anchorPara(g[k], isLastPara && !isLastGroup ? sectionPr(g[k], true) : null);
    }
  }
  // مقطع القسم الأخير في نهاية الجسم
  const lastGroup = groups[groups.length - 1];
  body += sectionPr(lastGroup[lastGroup.length - 1], false);

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<w:body>${body}</w:body>` +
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
    let images: PdfPageImage[] = [];
    try {
      images = await extractPdfPageImages(file);
    } catch {
      images = [];
    }
    if (images.length === 0) {
      throw new Error(
        msg +
          "\n\n" +
          "تعذّر أيضًا استخراج صور الصفحات من هذا الملف (قد يكون مشفّرًا أو بصيغة صور غير مدعومة مثل JBIG2 أو JPEG2000). " +
          "الحلول: (1) افتح الملف واطبعه إلى PDF جديد عبر \"اطبع → حفظ كـ PDF\" ثم حوّل الملف الجديد. " +
          "(2) احفظ صفحات الملف كصور وأدرجها في وورد يدويًا. " +
          "(3) انسخ نص الأسئلة من الملف يدويًا والصقه في مربع النص أدناه واستورد من النص مباشرة.",
      );
    }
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
      pageCount: new Set(images.map((im) => im.pageIndex)).size,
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
