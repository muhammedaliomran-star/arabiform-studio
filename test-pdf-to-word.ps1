#==============================================================================
# اختبار خوارزمية buildZip + crc32 + بنية docx المكتوبة في pdf-to-word.ts
# يعيد بناء نفس الترتيب بالبايتات في PowerShell ويفتح الناتج بـ ZipArchive
# للتأكد من صلاحية الأرشيف وصحة CRC32 وبنية OOXML.
#==============================================================================

$ErrorActionPreference = "Stop"
$fails = @()

function Assert-True($cond, $msg) {
    if (-not $cond) { $script:fails += $msg; Write-Output "FAIL: $msg" }
    else { Write-Output "PASS: $msg" }
}

# ---------------- CRC32 (نفس جدول TS) ----------------
# ملاحظة مهمة: في PowerShell تُقرأ 0xFFFFFFFF كـ -1 (Int32 موقّع) و0xEDB88320
# كعدد سالب أيضًا، لذا نستخدم عشرية عشرية موجبة ونقنع بعدد البتات المنخفضة.
$script:CrcTable = [uint32[]]::new(256)
for ($n = 0; $n -lt 256; $n++) {
    [uint64]$c = [uint64]$n
    for ($k = 0; $k -lt 8; $k++) {
        if (($c -band 1) -ne 0) { [uint64]$c = [uint64]3988292384 -bxor ($c -shr 1) } # 0xEDB88320
        else { [uint64]$c = $c -shr 1 }
        [uint64]$c = $c -band [uint64]4294967295
    }
    $script:CrcTable[$n] = [uint32]$c
}

function Get-Crc32([byte[]]$data) {
    [uint64]$c = [uint64]4294967295
    foreach ($b in $data) {
        [uint64]$c = ($script:CrcTable[(($c -bxor [uint64]$b) -band 255)] -bxor ($c -shr 8)) -band [uint64]4294967295
    }
    [uint64]$crc = ($c -bxor [uint64]4294967295) -band [uint64]4294967295
    return [uint32]$crc
}

# قيم مرجعية معروفة للتحقق من CRC32 (بصيغة hex لتجنب مشاكل الإشارة)
# ملاحظة: في PowerShell الصيغة على اليسار: "{0:X8}" -f القيمة
Assert-True (("{0:X8}" -f (Get-Crc32 ([Text.Encoding]::ASCII.GetBytes("")))) -eq "00000000") "CRC32('')=00000000"
Assert-True (("{0:X8}" -f (Get-Crc32 ([Text.Encoding]::ASCII.GetBytes("123456789")))) -eq "CBF43926") "CRC32('123456789')=CBF43926"

# ---------------- buildZip (نفس ترتيب TS: Stored) ----------------
function New-ZipStored([array]$entries) {
    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $enc = [Text.Encoding]::UTF8
    $now = Get-Date
    $dosTime = (($now.Hour -band 0x1F) -shl 11) -bor (($now.Minute -band 0x3F) -shl 5) -bor (($now.Second / 2) -band 0x1F)
    $dosDate = ((($now.Year - 1980) -band 0x7F) -shl 9) -bor (($now.Month -band 0xF) -shl 5) -bor ($now.Day -band 0x1F)

    $central = New-Object System.IO.MemoryStream
    $cbw = New-Object System.IO.BinaryWriter($central)
    $offset = 0

    foreach ($e in $entries) {
        $nameBytes = $enc.GetBytes($e.Name)
        $data = $e.Data
        $crc = Get-Crc32 $data
        $size = $data.Length

        # Local file header
        $bw.Write([uint32]0x04034b50)
        $bw.Write([uint16]20)
        $bw.Write([uint16]0x0800)
        $bw.Write([uint16]0)      # Stored
        $bw.Write([uint16]$dosTime)
        $bw.Write([uint16]$dosDate)
        $bw.Write([uint32]$crc)
        $bw.Write([uint32]$size)
        $bw.Write([uint32]$size)
        $bw.Write([uint16]$nameBytes.Length)
        $bw.Write([uint16]0)
        $bw.Write($nameBytes)
        $bw.Write($data)

        # Central directory header
        $cbw.Write([uint32]0x02014b50)
        $cbw.Write([uint16]20)
        $cbw.Write([uint16]20)
        $cbw.Write([uint16]0x0800)
        $cbw.Write([uint16]0)
        $cbw.Write([uint16]$dosTime)
        $cbw.Write([uint16]$dosDate)
        $cbw.Write([uint32]$crc)
        $cbw.Write([uint32]$size)
        $cbw.Write([uint32]$size)
        $cbw.Write([uint16]$nameBytes.Length)
        $cbw.Write([uint16]0)
        $cbw.Write([uint16]0)
        $cbw.Write([uint16]0)
        $cbw.Write([uint16]0)
        $cbw.Write([uint32]0)
        $cbw.Write([uint32]$offset)
        $cbw.Write($nameBytes)

        $offset += 30 + $nameBytes.Length + $size
    }

    $centralBytes = $central.ToArray()
    $bw.Write($centralBytes)

    # EOCD
    $bw.Write([uint32]0x06054b50)
    $bw.Write([uint16]0)
    $bw.Write([uint16]0)
    $bw.Write([uint16]$entries.Count)
    $bw.Write([uint16]$entries.Count)
    $bw.Write([uint32]$centralBytes.Length)
    $bw.Write([uint32]$offset)
    $bw.Write([uint16]0)
    $bw.Flush()
    return $ms.ToArray()
}

# ---------------- محتوى OOXML (نفس قوالب TS) ----------------
$CONTENT_TYPES =
'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
'<Default Extension="xml" ContentType="application/xml"/>' +
'<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
'</Types>'

$RELS =
'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
'</Relationships>'

function Escape-Xml([string]$s) {
    $s = [regex]::Replace($s, "[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]", "")
    $s = $s.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace('"', "&quot;").Replace("'", "&apos;")
    return $s
}

$RTL_RE = [regex]"[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]"

function New-DocumentXml([string[]]$lines) {
    $sb = New-Object System.Text.StringBuilder
    $rtlCount = 0; $contentCount = 0
    foreach ($raw in $lines) {
        $line = $raw.Replace("`t", "    ")
        $rtl = $RTL_RE.IsMatch($line)
        if ($line.Trim()) { $contentCount++; if ($rtl) { $rtlCount++ } }
        if (-not $line) { [void]$sb.Append("<w:p/>"); continue }
        $pPr = if ($rtl) { "<w:pPr><w:bidi/></w:pPr>" } else { "" }
        $rPr = if ($rtl) { "<w:rPr><w:rtl/></w:rPr>" } else { "" }
        [void]$sb.Append("<w:p>$pPr<w:r>$rPr<w:t xml:space=`"preserve`">$(Escape-Xml $line)</w:t></w:r></w:p>")
    }
    $pageRtl = ($contentCount -gt 0 -and ($rtlCount * 2) -gt $contentCount)
    $bidi = if ($pageRtl) { "<w:bidi/>" } else { "" }
    $sectPr = "<w:sectPr><w:pgSz w:w=`"11906`" w:h=`"16838`"/><w:pgMar w:top=`"1440`" w:right=`"1440`" w:bottom=`"1440`" w:left=`"1440`" w:header=`"851`" w:footer=`"992`" w:gutter=`"0`"/><w:cols w:space=`"720`"/>$bidi</w:sectPr>"
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        "<w:body>$($sb.ToString())$sectPr</w:body></w:document>"
}

# ---------------- بناء ملف docx واختباره ----------------
$enc = [Text.Encoding]::UTF8
$lines = @(
    "الأنزلي والسلوكي"
    "1. سيلان : دم"
    "أ) عمل : تجارة"
    "ب) حجر : رخام"
    ""
    "English line: 1. What is this? A) option"
)

$docXml = New-DocumentXml $lines
$entries = @(
    @{ Name = "[Content_Types].xml"; Data = $enc.GetBytes($CONTENT_TYPES) },
    @{ Name = "_rels/.rels"; Data = $enc.GetBytes($RELS) },
    @{ Name = "word/document.xml"; Data = $enc.GetBytes($docXml) }
)

$zipBytes = New-ZipStored $entries
$outFile = "C:\Users\OMRAN\AppData\Local\Temp\opencode\test-output.docx"
[System.IO.File]::WriteAllBytes($outFile, $zipBytes)
Write-Output "DOCX written: $outFile ($($zipBytes.Length) bytes)"

# فتح الأرشيف بـ .NET والتحقق من المحتوى
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($outFile)
try {
    $names = @($zip.Entries | ForEach-Object { $_.FullName })
    Assert-True ($names.Count -eq 3) "ZIP has 3 entries (got: $($names -join ', '))"
    Assert-True ($names -contains "[Content_Types].xml") "entry [Content_Types].xml exists"
    Assert-True ($names -contains "_rels/.rels") "entry _rels/.rels exists"
    Assert-True ($names -contains "word/document.xml") "entry word/document.xml exists"

    # قراءة document.xml والتحقق من صحته كـ XML ومن الحفاظ على النص
    $entry = $zip.GetEntry("word/document.xml")
    $reader = New-Object System.IO.StreamReader($entry.Open(), [Text.Encoding]::UTF8)
    $docContent = $reader.ReadToEnd()
    $reader.Close()

    $xmlOk = $true
    try { $xd = New-Object System.Xml.XmlDocument; $xd.LoadXml($docContent) } catch { $xmlOk = $false }
    Assert-True $xmlOk "word/document.xml is well-formed XML"

    Assert-True ($docContent.Contains((Escape-Xml "الأنزلي والسلوكي"))) "Arabic section title preserved"
    Assert-True ($docContent.Contains((Escape-Xml "1. سيلان : دم"))) "Arabic question preserved verbatim"
    Assert-True ($docContent.Contains("<w:bidi/>")) "RTL paragraph has <w:bidi/>"
    Assert-True ($docContent.Contains("<w:rtl/>")) "RTL run has <w:rtl/>"
    Assert-True ($docContent.Contains("English line: 1. What is this? A) option")) "English line preserved verbatim"
    Assert-True ($docContent.Contains("<w:p/>")) "empty line becomes <w:p/>"

    # CRC2: فحص صحة CRC لكل مدخل عبر ZipArchive (يتحقق عند القراءة)
    foreach ($e in $zip.Entries) {
        $s = $e.Open()
        $buf = New-Object byte[] 8192
        while ($s.Read($buf, 0, $buf.Length) -gt 0) { }
        $s.Close()
    }
    Assert-True $true "all entries readable (CRC valid)"
} finally {
    $zip.Dispose()
}

# ---------------- تحقق إضافي: الملف يُعاد فتحه كـ Word-compatible OOXML ----------------
$zip2 = [System.IO.Compression.ZipFile]::OpenRead($outFile)
try {
    $ct = $zip2.GetEntry("[Content_Types].xml")
    $r = New-Object System.IO.StreamReader($ct.Open(), [Text.Encoding]::UTF8)
    $ctContent = $r.ReadToEnd(); $r.Close()
    Assert-True ($ctContent.Contains("wordprocessingml.document.main+xml")) "Content_Types declares document part"

    $rl = $zip2.GetEntry("_rels/.rels")
    $r2 = New-Object System.IO.StreamReader($rl.Open(), [Text.Encoding]::UTF8)
    $relsContent = $r2.ReadToEnd(); $r2.Close()
    Assert-True ($relsContent.Contains('Target="word/document.xml"')) "_rels points to word/document.xml"
} finally {
    $zip2.Dispose()
}

Write-Output ""
if ($fails.Count -eq 0) {
    Write-Output "ALL TESTS PASSED"
    exit 0
} else {
    Write-Output "FAILED: $($fails.Count)"
    exit 1
}
