// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { ScheduleRunArtifactList } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const styles = readFileSync(path.resolve("src/pages/schedules-page.css"), "utf8");

describe("ScheduleRunArtifactList", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it("uses a readable file-type icon instead of a 13px outline", () => {
    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <div className="schedule-run-detail">
            <ScheduleRunArtifactList artifacts={[{
              id: "sales-csv",
              name: "sample_store_sales.csv",
              kind: "file",
              url: "/tmp/memmy/test-workspace/sample_store_sales.csv"
            }]} />
          </div>
        </I18nProvider>
      );
    });

    const row = container.querySelector(".schedule-run-artifact");
    const tile = row?.querySelector(".agent-attachment-card__file-tile");
    expect(row?.textContent).toContain("sample_store_sales.csv");
    expect(tile?.getAttribute("data-testid")).toBe("agent-file-icon-file");
    expect(row?.querySelector("svg.lucide")).toBeNull();

    const tileRule = ruleAfter(styles, ".schedule-run-detail .schedule-run-artifact .agent-attachment-card__file-tile {");
    const iconRule = ruleAfter(styles, ".schedule-run-detail .schedule-run-artifact .agent-attachment-card__file-tile svg {");
    expect(tileRule).toContain("width: 28px");
    expect(tileRule).toContain("height: 28px");
    expect(tileRule).toContain("flex: 0 0 28px");
    expect(iconRule).toContain("width: 24px");
    expect(iconRule).toContain("height: 24px");
    expect(styles).toContain(".agent-attachment-card__file-tile.agent-attachment-card__file-tile--file");
  });

  it("keeps artifact names horizontal and wraps only at the card edge", () => {
    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <div className="schedule-run-detail">
            <ScheduleRunArtifactList artifacts={[{
              id: "sales-csv",
              name: "sample_store_sales.csv",
              kind: "file",
              url: "/tmp/memmy/test-workspace/sample_store_sales.csv"
            }]} />
          </div>
        </I18nProvider>
      );
    });

    const section = container.querySelector(".schedule-run-artifacts");
    const text = container.querySelector(".schedule-run-artifact__text");
    expect(section?.querySelector("h3")?.textContent).toBe("产物");
    expect(text?.querySelector(".schedule-run-artifact__name")?.textContent).toBe("sample_store_sales.csv");
    expect(text?.querySelector("code")?.textContent).toContain("sample_store_sales.csv");

    expect(styles).not.toMatch(/\.schedule-run-detail > section,\s*\.schedule-run-detail \.schedule-run-artifact \.agent-attachment-card__file-tile/);
    const detailRule = ruleAfter(styles, ".schedule-run-detail {");
    const textRule = ruleAfter(styles, ".schedule-run-detail .schedule-run-artifact__text {");
    const codeRule = ruleAfter(styles, ".schedule-run-detail .schedule-run-artifact__text code {");
    expect(detailRule).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(textRule).toContain("min-width: 0");
    expect(textRule).toContain("flex: 1 1 auto");
    expect(textRule).toContain("overflow-wrap: break-word");
    expect(codeRule).toContain("overflow-wrap: break-word");
    expect(codeRule).toContain("margin-left: 0");
  });
});

function ruleAfter(css: string, header: string): string {
  const start = css.indexOf(header);
  expect(start).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}
