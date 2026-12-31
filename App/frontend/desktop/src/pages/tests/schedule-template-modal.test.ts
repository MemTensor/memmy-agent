import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("schedule template modal", () => {
  it("keeps the template picker inside short windows and scrolls the card list", () => {
    const css = readFileSync(path.resolve("src/pages/schedules-page.css"), "utf8");
    const modal = css.slice(css.indexOf(".modal.schedule-template-modal {"), css.indexOf(".schedule-template-modal .modal-header {"));
    const body = css.slice(css.indexOf(".schedule-template-modal .modal-body {"), css.indexOf(".schedule-run-modal {"));

    expect(modal).toContain("display: flex");
    expect(modal).toContain("max-height: calc(100vh - 48px)");
    expect(modal).toContain("flex-direction: column");
    expect(modal).toContain("overflow: hidden");
    expect(body).toContain("min-height: 0");
    expect(body).toContain("overflow: auto");
    expect(body).not.toContain("scrollbar-width");
    expect(body).not.toContain("::-webkit-scrollbar");
  });
});
