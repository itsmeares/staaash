/** Whether a key press or a paste belongs to a text field. */
export const isTyping = (target: EventTarget | null) => {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [role=textbox]")) return true;
  return target instanceof HTMLElement && target.isContentEditable;
};
