// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import enhancement from "../literature-review-card-enhancement.js?raw";

// Optional integration with the actual plugin checkout, like the backend plugin E2E suite.
const rendererPath = process.env.LITERATURE_REVIEW_PLUGIN_ROOT
  ? `${process.env.LITERATURE_REVIEW_PLUGIN_ROOT}/ui/bundles/review-cards/index.html`
  : fileURLToPath(new URL("../../../../../../../Literature-Review-Plugin/ui/bundles/review-cards/index.html", import.meta.url));
let browser: Window | undefined;
afterEach(async () => { await browser?.happyDOM.close(); browser = undefined; });
const fixtures = {
  keywords: { keywords: ["memory", "retrieval", "agents"].map((term, i) => ({ id: `k${i}`, term, aliases: [], weight: 6, selected: true })) },
  outline: { outline: ["Introduction", "Methods", "Challenges"].map((title, i) => ({ id: `s${i}`, title, children: [], writingGuidance: "Keep my notes" })) },
  "paper-selection": { papers: [{ id: "p1", title: "Memory paper", authors: ["Author"], abstract: "An abstract.", availability: "abstract-only" }], includedPaperIds: ["p1"] },
  "fulltext-recovery": { items: [{ paperId: "p1", title: "Memory paper", url: "https://example.test/paper", status: "user-imported", uploaded: true, fileName: "my-paper.pdf" }] }
};
function mount(html: string) {
  browser = new Window({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  browser.document.write(html);
  for (const script of browser.document.querySelectorAll("script")) browser.eval(script.textContent!);
  browser.eval(enhancement);
}
function send(cardType: keyof typeof fixtures, language: "zh-CN" | "en-US", extra = {}) {
  const data = {
    type: "memmy.plugin.render", version: 1, presentation: { language },
    events: [{ type: "interaction", request: { type: "custom", interactionId: "test-card", payload: { cardType, data: fixtures[cardType] } } }], ...extra
  };
  browser!.eval(`window.dispatchEvent(new MessageEvent("message", { source: parent, data: ${JSON.stringify(data)} }));`);
}
describe("review presentation adapter language", () => {
  it("localizes its own title, help and controls", async () => {
    mount('<main id="app"><header class="header"><div><h2>Old title</h2></div><button class="close">×</button></header><div class="toolbar"><button>Add</button></div><div class="scroll"></div><div class="actions"><div><button>Confirm</button></div></div></main>');
    send("keywords", "en-US");
    await vi.waitFor(() => expect(browser!.document.querySelector("h2")?.textContent).toBe("Search keywords"));
    expect(browser!.document.body.textContent).toContain("Add keyword");
    expect(browser!.document.querySelector('[aria-label="View help"]')).not.toBeNull();
    expect(browser!.document.querySelector('[placeholder="Enter a new keyword and press Enter"]')).not.toBeNull();
    expect(browser!.document.body.textContent).not.toMatch(/\p{Script=Han}/u);
  });
});
describe.skipIf(!existsSync(rendererPath))("real review renderer and host adapter language", () => {
  it.each(Object.keys(fixtures) as Array<keyof typeof fixtures>)("renders %s entirely in English", async (type) => {
    mount(readFileSync(rendererPath, "utf8")); send(type, "en-US");
    await vi.waitFor(() => expect(browser!.document.querySelector(".litrev-wizard-card__body")).not.toBeNull());
    const doc = browser!.document;
    expect(doc.documentElement.lang).toBe("en-US");
    expect(doc.getElementById("app")!.textContent).not.toMatch(/\p{Script=Han}/u);
    for (const element of doc.querySelectorAll("[title], [aria-label], [placeholder]")) {
      for (const attribute of ["title", "aria-label", "placeholder"]) expect(element.getAttribute(attribute) ?? "").not.toMatch(/\p{Script=Han}/u);
    }
    if (type === "fulltext-recovery") expect(doc.querySelector(".review-recovery-file__name")?.textContent).toBe("my-paper.pdf");
  });
  it("switches UI language without discarding edited keywords or weights", async () => {
    mount(readFileSync(rendererPath, "utf8")); send("keywords", "zh-CN");
    await vi.waitFor(() => expect(browser!.document.querySelector(".keyword-row .term")).not.toBeNull());
    const input = browser!.document.querySelector<HTMLInputElement>(".keyword-row .term")!;
    input.value = "用户保留的关键词"; input.dispatchEvent(new browser!.Event("input", { bubbles: true }));
    const weight = browser!.document.querySelector<HTMLInputElement>('.keyword-row input[type="range"]')!;
    weight.value = "4"; weight.dispatchEvent(new browser!.Event("input", { bubbles: true }));
    send("keywords", "en-US");
    await vi.waitFor(() => expect(browser!.document.querySelector("h2")?.textContent).toBe("Search keywords"));
    expect(browser!.document.querySelector<HTMLInputElement>(".keyword-row .term")!.value).toBe("用户保留的关键词");
    expect(browser!.document.querySelector<HTMLInputElement>('.keyword-row input[type="range"]')!.value).toBe("4");
    send("keywords", "zh-CN");
    await vi.waitFor(() => expect(browser!.document.querySelector("h2")?.textContent).toBe("检索关键词"));
    expect(browser!.document.querySelector<HTMLInputElement>(".keyword-row .term")!.value).toBe("用户保留的关键词");
  });
  it("keeps a submitted card submitted when the UI language changes", async () => {
    mount(readFileSync(rendererPath, "utf8")); send("keywords", "zh-CN");
    await vi.waitFor(() => expect(browser!.document.querySelector(".actions button")).not.toBeNull());
    browser!.document.querySelector<HTMLButtonElement>(".actions button")!.click();
    browser!.eval(`window.dispatchEvent(new MessageEvent("message", { source: parent, data: { type: "memmy.plugin.response-result", version: 1, interactionId: "test-card", ok: true } }));`);
    send("keywords", "en-US");
    expect(browser!.document.getElementById("app")!.textContent).toBe("Submitted. The Agent will continue.");
    expect(browser!.document.querySelector(".actions")).toBeNull();
  });
  it("localizes validation and stale-card actions", async () => {
    mount(readFileSync(rendererPath, "utf8")); send("keywords", "en-US");
    await vi.waitFor(() => expect(browser!.document.querySelector(".actions button")).not.toBeNull());
    const term = browser!.document.querySelector<HTMLInputElement>(".keyword-row .term")!;
    term.value = ""; term.dispatchEvent(new browser!.Event("input", { bubbles: true }));
    browser!.document.querySelector<HTMLButtonElement>(".actions button")!.click();
    expect(browser!.document.querySelector(".error")?.textContent).toBe("Keywords cannot be empty.");
    send("keywords", "en-US", { interactionStates: [{ interactionId: "test-card", status: "stale" }] });
    expect(browser!.document.querySelector(".stale-banner")?.textContent).toContain("Load latest and keep edits");
    expect(browser!.document.querySelector(".stale-banner")?.textContent).not.toMatch(/\p{Script=Han}/u);
  });
});
