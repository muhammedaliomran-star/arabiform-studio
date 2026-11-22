"use client";

import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  AlertTriangle,
  CheckCircle2,
  FileDown,
  FileUp,
  Loader2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  convertPdfToWord,
  type PdfToWordResult,
  type PdfToWordStage,
} from "@/lib/pdf-to-word";
import { cn } from "@/lib/utils";

type PdfToWordDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

type Stage = "select" | "working" | "done";

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " م.ب";
  return Math.max(1, Math.round(bytes / 1024)) + " ك.ب";
}

/*==============================================================================
  حوار «تحويل PDF إلى Word»: اختر ملف PDF → تقدّم بالمراحل → تنزيل ملف .docx.
  التحويل كله داخل المتصفح (بلا رفع لأي جهة).
=============================================================================*/
export function PdfToWordDialog({ open, onOpenChange }: PdfToWordDialogProps) {
  const [stage, setStage] = useState<Stage>("select");
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progressStage, setProgressStage] = useState<PdfToWordStage>("reading");
  const [workingMsg, setWorkingMsg] = useState("");
  const [result, setResult] = useState<PdfToWordResult | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const openRef = useRef(open);

  // إعادة تعيين عند الإغلاق.
  useEffect(() => {
    openRef.current = open;
    if (open) return;
    setStage("select");
    setPendingFile(null);
    setDragOver(false);
    setError(null);
    setProgressStage("reading");
    setWorkingMsg("");
    setResult(null);
  }, [open]);

  /*============================ العمليات ============================*/
  const acceptFile = (f: File | null | undefined) => {
    if (!f) return;
    if (!f.name.toLowerCase().endsWith(".pdf")) {
      const msg = `الملف "${f.name}" ليس صيغة PDF — هذه الأداة تحوّل ملفات PDF فقط.`;
      setError(msg);
      toast.error(msg);
      return;
    }
    setError(null);
    setResult(null);
    setPendingFile(f);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    acceptFile(e.dataTransfer.files?.[0]);
  };

  const startConvert = async () => {
    if (!pendingFile) {
      toast.error("اختر ملف PDF أولاً.");
      return;
    }
    setError(null);
    setStage("working");
    setProgressStage("reading");
    setWorkingMsg("جارٍ قراءة ملف PDF واستخراج النص...");
    try {
      const res = await convertPdfToWord(pendingFile, (s) => {
        if (!openRef.current) return;
        setProgressStage(s);
        setWorkingMsg(
          s === "reading"
            ? "جارٍ قراءة ملف PDF واستخراج النص..."
            : s === "building"
              ? "جارٍ إنشاء ملف Word..."
              : "تم!",
        );
      });
      if (!openRef.current) return;
      setResult(res);
      setStage("done");
      toast.success(`تم التحويل بنجاح: ${res.fileName}`);
    } catch (err) {
      if (!openRef.current) return;
      const msg =
        err instanceof Error
          ? err.message
          : "تعذّر تحويل الملف. جرّب ملف PDF آخر.";
      setStage("select");
      setError(msg);
      toast.error(msg);
    }
  };

  const download = () => {
    if (!result) return;
    const url = URL.createObjectURL(result.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = result.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast.success(`تم تنزيل ${result.fileName}`);
  };

  if (!open) return null;

  const stageLabel =
    progressStage === "reading"
      ? "المرحلة 1/2: قراءة PDF"
      : progressStage === "building"
        ? "المرحلة 2/2: إنشاء ملف Word"
        : "تم";

  const progressWidth =
    progressStage === "reading" ? "35%" : progressStage === "building" ? "85%" : "100%";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1rem)] sm:w-[calc(100vw-2rem)] max-w-2xl h-auto max-h-[92dvh] sm:max-h-[85dvh] flex flex-col gap-3 overflow-x-hidden overflow-y-auto p-4 sm:p-6 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-thumb]:bg-border [&::-webkit-scrollbar-track]:bg-transparent">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <FileDown className="h-5 w-5 text-primary" aria-hidden />
            تحويل PDF إلى Word
          </DialogTitle>
          <DialogDescription>
            اختر ملف PDF وسيُحوَّل إلى ملف Word (.docx) داخل متصفحك — بدون رفع
            الملف لأي جهة وبدون مكتبات خارجية.
          </DialogDescription>
        </DialogHeader>

        {/* ============================ اختيار الملف ============================ */}
        {stage === "select" && (
          <div className="flex flex-col gap-3">
            <section
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
              onClick={() => fileInput.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  fileInput.current?.click();
                }
              }}
              className={cn(
                "cursor-pointer rounded-xl border-2 border-dashed p-6 sm:p-8 text-center transition",
                dragOver
                  ? "border-primary bg-primary/5"
                  : "border-input bg-surface/50 hover:bg-secondary/50",
              )}
            >
              <FileUp className="mx-auto h-8 w-8 text-primary" aria-hidden />
              <p className="mt-3 text-sm font-bold">اسحب ملف PDF هنا أو اضغط للاختيار</p>
              <p className="mt-1 text-xs text-muted-foreground">
                الصيغة المدعومة: <b dir="ltr">.pdf</b>
              </p>
            </section>
            <input
              ref={fileInput}
              type="file"
              accept=".pdf,application/pdf"
              className="hidden"
              onChange={(e) => {
                acceptFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />

            {pendingFile && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <FileDown className="h-4 w-4 shrink-0 text-primary" aria-hidden />
                  <span className="truncate text-sm font-semibold" dir="auto">
                    {pendingFile.name}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    ({formatSize(pendingFile.size)})
                  </span>
                </div>
                <button
                  onClick={() => setPendingFile(null)}
                  className="rounded p-1 text-muted-foreground transition hover:text-destructive"
                  title="إزالة الملف"
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </div>
            )}

            {error && (
              <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
                <div className="flex gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  <span className="whitespace-pre-wrap">{error}</span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ============================ التحويل ============================ */}
        {stage === "working" && (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 py-10">
            <Loader2 className="h-10 w-10 animate-spin text-primary" aria-hidden />
            <p className="text-sm font-bold">{workingMsg}</p>
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {stageLabel}
            </p>
            {pendingFile && (
              <p className="max-w-full truncate text-xs text-muted-foreground" dir="auto">
                {pendingFile.name} ({formatSize(pendingFile.size)})
              </p>
            )}
            <div className="w-56 overflow-hidden rounded-full border bg-secondary">
              <div
                className="h-2 rounded-full bg-primary transition-all duration-300"
                style={{ width: progressWidth }}
              />
            </div>
          </div>
        )}

        {/* ============================ النتيجة ============================ */}
        {stage === "done" && result && (
          <div className="flex flex-col items-center gap-4 py-6 text-center">
            <CheckCircle2 className="h-12 w-12 text-green-500" aria-hidden />
            <p className="text-sm font-bold">تم تحويل الملف بنجاح</p>
            <div className="w-full rounded-xl border border-border bg-surface px-4 py-3 text-sm">
              <p className="font-semibold" dir="auto">
                {result.fileName}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {result.scanned
                  ? `ملف ممسوح ضوئيًا: ${result.pageCount} صفحة (صور) · تم إنشاء Word يحتوي على صور الصفحات`
                  : `${result.lineCount} سطرًا · ${result.charCount.toLocaleString("ar-EG")} حرفًا`}
              </p>
            </div>
            {result.scanned && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                ملاحظة: النص غير قابل للتحديد/التحرير (الملف الأصلي صور). لاستخراج النص استخدم أداة OCR.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              يمكنك تنزيل ملف Word أو تحويل ملف آخر.
            </p>
          </div>
        )}

        <DialogFooter className="shrink-0 border-t border-border/50 pt-3">
          <div className="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            {stage === "done" ? (
              <>
                <Button
                  variant="outline"
                  onClick={() => {
                    setStage("select");
                    setPendingFile(null);
                    setResult(null);
                    setError(null);
                  }}
                  className="w-full sm:w-auto"
                >
                  تحويل ملف آخر
                </Button>
                <Button onClick={download} className="w-full sm:w-auto">
                  <FileDown className="h-4 w-4" aria-hidden />
                  تنزيل ملف Word
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="outline"
                  onClick={() => onOpenChange(false)}
                  disabled={stage === "working"}
                  className="w-full sm:w-auto"
                >
                  إلغاء
                </Button>
                <Button
                  onClick={startConvert}
                  disabled={!pendingFile || stage === "working"}
                  className="w-full sm:w-auto"
                >
                  {stage === "working" ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  ) : (
                    <FileDown className="h-4 w-4" aria-hidden />
                  )}
                  {stage === "working" ? "جارٍ التحويل..." : "تحويل إلى Word"}
                </Button>
              </>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
