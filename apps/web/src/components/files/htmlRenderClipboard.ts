import {
  type HtmlRenderClipboardWrite,
  htmlRenderError,
  htmlRenderResult,
  readHtmlRenderClipboardWrite,
} from "@harpia/shared/htmlRender";

function writeWithExecCommand(doc: Document, text: string, html?: string): boolean {
  if (typeof doc.execCommand !== "function" || !doc.body) return false;
  const textarea = doc.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";
  const previouslyFocused = doc.activeElement;
  const onCopy = (event: ClipboardEvent) => {
    if (html === undefined || !event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    event.clipboardData.setData("text/html", html);
    event.preventDefault();
  };
  doc.body.appendChild(textarea);
  textarea.addEventListener("copy", onCopy);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return doc.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.removeEventListener("copy", onCopy);
    textarea.remove();
    const restoreFocus = (previouslyFocused as { focus?: unknown } | null)?.focus;
    if (typeof restoreFocus === "function") {
      restoreFocus.call(previouslyFocused);
    }
  }
}

async function writeHtmlRenderClipboard(
  view: Window,
  request: HtmlRenderClipboardWrite,
): Promise<void> {
  const clipboard = view.navigator.clipboard;
  if (request.kind === "text") {
    if (clipboard?.writeText) {
      try {
        await clipboard.writeText(request.text);
        return;
      } catch {
        // Fall through when the async API rejects a write triggered from a focused child iframe.
      }
    }
    if (writeWithExecCommand(view.document, request.text)) return;
    throw new Error("Clipboard API unavailable.");
  }
  const ClipboardItemCtor = (view as Window & typeof globalThis).ClipboardItem;
  if (clipboard?.write && typeof ClipboardItemCtor !== "undefined") {
    try {
      await clipboard.write(request.items.map((record) => new ClipboardItemCtor(record)));
      return;
    } catch {
      // Fall through to execCommand("copy") for text/plain and text/html flavors.
    }
  }
  const first = request.items[0];
  const plainBlob = first?.["text/plain"];
  const htmlBlob = first?.["text/html"];
  const plain = plainBlob ? await plainBlob.text() : undefined;
  const html = htmlBlob ? await htmlBlob.text() : undefined;
  if (
    (plain !== undefined || html !== undefined) &&
    writeWithExecCommand(view.document, plain ?? html ?? "", html)
  ) {
    return;
  }
  throw new Error("Clipboard API unavailable.");
}

/**
 * Handles `harpia/clipboard/write` JSON-RPC requests from a sandboxed HTML frame.
 * Returns `true` when the message was a clipboard request (whether granted or rejected).
 */
export function handleHtmlRenderClipboardMessage(frame: HTMLIFrameElement, data: unknown): boolean {
  const request = readHtmlRenderClipboardWrite(data);
  if (request === undefined) return false;
  const target = frame.contentWindow;
  const view = frame.ownerDocument.defaultView ?? window;
  if (
    frame.ownerDocument.activeElement !== frame ||
    view.navigator.userActivation?.isActive === false
  ) {
    target?.postMessage(htmlRenderError(request.id, "Write permission denied."), "*");
    return true;
  }
  void writeHtmlRenderClipboard(view, request).then(
    () => {
      target?.postMessage(htmlRenderResult(request.id), "*");
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : "Write permission denied.";
      target?.postMessage(htmlRenderError(request.id, message), "*");
    },
  );
  return true;
}
