// All exports go through a front-end Blob download: .txt, UTF-8 with BOM so
// Chinese text opens correctly everywhere.
export function downloadTxt(filename: string, text: string): void {
  const blob = new Blob(["\uFEFF", text], {
    type: "text/plain;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function errText(error: unknown): string {
  if (error && typeof error === "object" && "issues" in error) {
    const issues = (error as { issues?: unknown }).issues;
    if (Array.isArray(issues)) {
      const msgs = issues
        .map((i) =>
          i && typeof i === "object" && "message" in i
            ? String((i as { message: unknown }).message)
            : "",
        )
        .filter(Boolean);
      if (msgs.length > 0) return msgs.join("；");
    }
  }
  if (error instanceof Error && error.message) return error.message;
  return "操作失败，请重试。";
}
