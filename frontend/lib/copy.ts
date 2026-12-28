/** Copies `text`; false when it did not work. The browser inside WhatsApp or
 *  Instagram often refuses the new way, so the old way gets a turn too. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = document.createElement("textarea");
    box.value = text;
    box.readOnly = true; // no keyboard comes up
    box.style.cssText = "position:fixed;top:0;opacity:0;font-size:16px";
    const before = document.activeElement as HTMLElement | null;
    document.body.append(box);
    try {
      box.select();
      box.setSelectionRange(0, text.length);
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      box.remove();
      before?.focus({ preventScroll: true });
    }
  }
}
