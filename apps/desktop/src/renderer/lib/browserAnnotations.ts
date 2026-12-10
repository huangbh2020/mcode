import type { PickedElement } from "@contracts/ipc";
import { browserUuid } from "@renderer/lib/uuid.js";

/** A DOM element picked from the embedded browser with an optional user
 *  annotation (批注), staged in the browser panel before batch-sending to chat. */
export interface BrowserElementAnnotation {
  id: string;
  element: PickedElement;
  comment: string;
  createdAt: number;
}

export function createBrowserElementAnnotation(
  element: PickedElement,
  comment = element.comment ?? "",
  id = element.pickId ?? browserUuid(),
): BrowserElementAnnotation {
  return {
    id,
    element,
    comment,
    createdAt: Date.now(),
  };
}

/** Format one or more staged browser element annotations into a structured
 *  prompt block so the model sees each element's selector, URL, HTML, and
 *  the user's specific instruction/annotation for that position. */
export function formatBrowserAnnotationsPrompt(
  items: readonly BrowserElementAnnotation[],
): string {
  if (items.length === 0) return "";

  if (items.length === 1 && !items[0].comment.trim()) {
    const el = items[0].element;
    return `--- 页面元素 (${el.selector}) ---\n来源: ${el.url}\n${el.outerHTML}\n--- end ---`;
  }

  const header =
    "请根据以下页面元素批注进行修改或处理（每个元素对应各自的修改位置与要求）：";

  const blocks = items.map((item, idx) => {
    const { element: el, comment } = item;
    const lines = [
      `[元素 ${idx + 1}] ${el.preview || el.selector}`,
      `选择器: ${el.selector}`,
      `来源: ${el.url}`,
    ];
    const trimmedComment = comment.trim();
    if (trimmedComment) {
      lines.push(`批注: ${trimmedComment}`);
    }
    lines.push(`HTML:\n${el.outerHTML}`);
    return lines.join("\n");
  });

  return `${header}\n\n${blocks.join("\n\n---\n\n")}`;
}
