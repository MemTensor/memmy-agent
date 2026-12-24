// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const panel = readFileSync(resolve("src/main/side-dive.html"), "utf8");
const part = (id: string) => document.getElementById(id)!;
const style = (id: string) => getComputedStyle(part(id));

beforeEach(() => {
  document.head.innerHTML = panel.split("<head>")[1].split("</head>")[0];
  document.body.innerHTML = panel.split("<body>")[1].split("</body>")[0];
  part("launcher").hidden = false;
});

describe("SideDive launcher appearance", () => {
  it("enables the full-sized reply dismiss target only during interaction", () => {
    const button = document.createElement("button");
    button.className = "reply-close";
    part("desktop-reply").append(button);
    expect(style("clear").minHeight).toBe("36px");
    expect(style("close").width).toBe("18px");
    expect(getComputedStyle(button).width).toBe("36px");
    expect(getComputedStyle(button).height).toBe("36px");
    expect(getComputedStyle(button).opacity).toBe("0");
    expect(getComputedStyle(button).pointerEvents).toBe("none");
    button.classList.add("visible");
    expect(getComputedStyle(button).opacity).toBe("1");
    expect(getComputedStyle(button).pointerEvents).toBe("auto");
  });
  it("places clear beside the composer and shares its glass and typography", () => {
    part("clear").hidden = false;
    expect(part("launcher").lastElementChild).toBe(part("clear"));
    expect(part("controls").contains(part("clear"))).toBe(false);
    expect(part("answer").contains(part("clear"))).toBe(false);
    expect(style("clear").position).toBe("absolute");
    expect(style("clear").getPropertyValue("position-anchor")).toBe("--input");
    expect(style("bar").getPropertyValue("anchor-name")).toBe("--input");
    expect(style("clear").borderRadius).toBe(style("bar").borderRadius);
    expect(style("clear").fontSize).toBe(style("draft").fontSize);
    // happy-dom cannot parse the modern rgb(... / alpha) surface value.
    part("launcher").style.setProperty("--surface", "#dae0ec");
    expect(style("clear").backgroundColor).toBe("#dae0ec");
    expect(style("clear").backgroundColor).toBe(style("bar").backgroundColor);
    expect(style("clear").boxShadow).toBe(style("bar").boxShadow);
    expect(part("clear").querySelector("svg")?.getAttribute("stroke")).toBe("currentColor");
  });

  it("attaches the action to the transcript instead of the orb in folded voice", () => {
    part("launcher").classList.add("voice");
    part("bar").hidden = true;
    part("orb").hidden = part("answer").hidden = part("clear").hidden = false;
    expect(style("answer").getPropertyValue("anchor-name")).toBe("--input");
    expect(style("orb").getPropertyValue("anchor-name")).not.toBe("--input");
  });

  it("lets native glass show through both the composer and the clear action", () => {
    part("launcher").classList.add("native");
    part("clear").hidden = false;
    for (const id of ["bar", "clear"]) {
      expect(style(id).backgroundColor).toBe("transparent");
      expect(style(id).boxShadow).toBe("none");
    }
  });
  it.each([
    ["stop", 24, 9, 2],
    ["smallStop", 16, 6, 1.4],
  ] as const)("keeps the %s square centered in its own button", (name, diameter, size, radius) => {
    const button = part(name);
    const svg = button.querySelector("svg")!;
    const core = svg.querySelector("rect")!;
    expect(svg.getAttribute("width")).toBe(String(diameter));
    expect(svg.getAttribute("height")).toBe(String(diameter));
    expect(svg.querySelector("circle")?.getAttribute("fill")).toBe("currentColor");
    expect(core.getAttribute("fill")).toBe("var(--sd-cut,#fff)");
    for (const side of ["x", "y"]) expect(Number(core.getAttribute(side))).toBe((diameter - size) / 2);
    for (const side of ["width", "height"]) expect(Number(core.getAttribute(side))).toBe(size);
    expect(Number(core.getAttribute("rx"))).toBeCloseTo(radius, 5);
  });

  it("shows the editor halo only when the editor has focus, leaving the microphone its own focus", () => {
    // happy-dom matches :has() but cannot resolve the system accent color.
    const ring = () =>
      Array.from(document.styleSheets[0].cssRules).some(
        (rule) =>
          rule instanceof CSSStyleRule && !!rule.style.outlineWidth && part("bar").matches(rule.selectorText),
      );
    expect(style("bar").minHeight).toBe("36px");
    expect(style("bar").borderRadius).toBe("18px");
    expect(style("draft").fontSize).toBe("13px");
    expect(style("draft").fontWeight).toBe("400");
    part("draft").focus();
    expect(ring()).toBe(true);
    part("mic").focus();
    expect(ring()).toBe(false);
    part("draft").focus();
    expect(ring()).toBe(true);
    part("draft").blur();
    expect(ring()).toBe(false);
  });

  it("shows a monochrome signal when folded and leaves the text input free of decorations", () => {
    expect(part("draft").getAttribute("aria-label")).toBe("SideDive");
    expect(part("bar").querySelectorAll(":scope > svg, :scope > img")).toHaveLength(0);
    expect(part("orb").querySelector("svg")?.getAttribute("width")).toBe("55");
    const bars = part("orb").querySelector("path")!;
    expect(bars.getAttribute("stroke")).toBe("currentColor");
    expect(bars.getAttribute("d")?.match(/M/g)).toHaveLength(5);
  });
  it("pulses five bars during execution and hides them for a waiting title", () => {
    const launcher = part("launcher");
    launcher.dataset.phase = "acting";
    launcher.classList.add("running");
    part("answer").hidden = part("dots").hidden = false;
    part("answer").classList.add("progress");
    expect(style("dots").width).toBe("28px");
    expect(style("dots").height).toBe("28px");
    const bars = part("dots").querySelectorAll<SVGPathElement>("path.sd-beat");
    expect(bars).toHaveLength(5);
    expect(new Set([...bars].map(bar => bar.style.animationDelay)).size).toBe(5);
    expect(getComputedStyle(bars[0]!).animation).toBe("sd-quiet-beat 1.65s ease-in-out infinite");
    launcher.dataset.phase = "waiting";
    part("answer").classList.remove("progress");
    part("caption").textContent = "等待输入";
    expect(style("dots").display).toBe("none");
    expect(style("answer").minHeight).toBe("28px");
    expect(style("answer").fontSize).toBe("11px");
    expect(style("answer").fontWeight).toBe("500");
    part("approve").hidden = part("decline").hidden = false;
    expect(style("approve").display).not.toBe("none");
    expect(style("decline").display).not.toBe("none");
    expect(style("approve").fontWeight).toBe("400");
    expect(style("decline").fontWeight).toBe("400");
  });
});
