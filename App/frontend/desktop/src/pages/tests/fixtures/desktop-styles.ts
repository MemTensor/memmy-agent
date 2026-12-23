import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "postcss";

const tokens = readFileSync(resolve(__dirname, "../../../theme/tokens.css"), "utf8");
export const desktopStyles = readFileSync(resolve(__dirname, "../../../styles.css"), "utf8")
  .replace(/^@import[^;]*;\s*/gm, "");
// happy-dom does not apply cascade layers. Preserve the actual generated
// utilities and their import order while exposing their rules to its CSS engine.
const utilities = parse(readFileSync(resolve(__dirname, "../../../prototype-utilities.css"), "utf8"));
utilities.walkAtRules("import", (rule) => rule.remove());
utilities.walkAtRules("layer", (rule) => {
  if (rule.nodes) rule.replaceWith(rule.nodes);
  else rule.remove();
});
// The fixture uses the app's default horizontal writing mode. happy-dom also
// omits the logical-to-physical padding mapping performed by the browser.
utilities.walkDecls("padding-block", (declaration) => {
  declaration.cloneBefore({ prop: "padding-top" });
  declaration.cloneBefore({ prop: "padding-bottom" });
  declaration.remove();
});

export function mountDesktopStyles() {
  const stylesheet = document.createElement("style");
  stylesheet.textContent = `${utilities.toString()}\n${tokens}\n${desktopStyles}`;
  document.head.append(stylesheet);
  return stylesheet;
}
