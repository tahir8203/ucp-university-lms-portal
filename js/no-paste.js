// Short answers must be typed by the student. This blocks every way of putting ready-made text
// into the box: paste (menu, Ctrl+V, long press), drag and drop, and the clipboard strip of phone
// keyboards. That strip sends the text as if it were typed, so it is recognised by its size: a
// person types letters or single words (also with suggestions and swipe typing), never a sentence at once.
const PASTE_INPUT = /^insertFrom(Paste|PasteAsQuotation|Drop|Yank)$/;
const MAX_ONE_WORD = 25;   // longer than any word a keyboard suggests
const MAX_PHRASE = 20;     // several words arriving together

/** True when going from `before` to `after` in one step cannot be typing. */
export function looksPasted(before, after) {
  let start = 0;
  const most = Math.min(before.length, after.length);
  while (start < most && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < most - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  const added = after.slice(start, after.length - end);
  return added.length >= MAX_ONE_WORD || (added.length >= MAX_PHRASE && /\S\s+\S/.test(added));
}

/**
 * onBlocked() runs when something was kept out.
 * onText(value) runs for every accepted change.
 */
export function guardTypedOnly(box, { onBlocked, onText }) {
  let last = box.value;
  const refuse = (e) => { e.preventDefault(); onBlocked(e); };
  box.addEventListener("paste", refuse);
  box.addEventListener("drop", refuse);
  box.addEventListener("dragover", (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "none"; });
  box.addEventListener("contextmenu", (e) => e.preventDefault());
  box.addEventListener("beforeinput", (e) => { if (PASTE_INPUT.test(e.inputType || "")) refuse(e); });
  box.addEventListener("input", (e) => {
    // Undo and redo only bring back text that was accepted before.
    if (!/^history/.test(e.inputType || "") && looksPasted(last, box.value)) {
      const caret = Math.min(box.selectionStart ?? last.length, last.length);
      box.value = last;
      try { box.setSelectionRange(caret, caret); } catch { /* not focused */ }
      onBlocked(e);
      return;
    }
    last = box.value;
    onText(last);
  });
}
