const COMPOSER_HEIGHT_EPSILON = 2;
const COMPOSER_SINGLE_LINE_HEIGHT_PX = 76;

export function isSingleLineComposerInput(element: HTMLTextAreaElement): boolean {
  const style = window.getComputedStyle(element);
  const lineHeight = Number.parseFloat(style.lineHeight);
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
  const singleLineHeight = (Number.isFinite(lineHeight) ? lineHeight : element.clientHeight) + paddingTop + paddingBottom;
  return element.scrollHeight <= singleLineHeight + COMPOSER_HEIGHT_EPSILON;
}

/** Sizes composer content while CSS caps its visible height and preserves scrolling. */
export function resizeComposerTextarea(element: HTMLTextAreaElement): boolean {
  element.style.height = "auto";
  const isSingleLine = isSingleLineComposerInput(element);
  element.style.height = isSingleLine
    ? `${COMPOSER_SINGLE_LINE_HEIGHT_PX}px`
    : `${element.scrollHeight}px`;
  return isSingleLine;
}
