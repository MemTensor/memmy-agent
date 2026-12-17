// @vitest-environment happy-dom

import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "../../app/providers.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { emptyEnterpriseScheduleDraft, type EnterpriseScheduleDraft } from "../enterprise-schedule-model.js";
import { ScheduleForm } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let latest: EnterpriseScheduleDraft;
function Harness(props: { initial?: Partial<EnterpriseScheduleDraft> }) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState(() => ({ ...emptyEnterpriseScheduleDraft(), ...props.initial }));
  latest = draft;
  return <ScheduleForm draft={draft} editingJob={null} runs={[]} capabilities={null}
    projects={[]} busy={false} uploading={false} error={null} fileInputRef={fileInputRef}
    onPatch={patch => setDraft(current => ({ ...current, ...patch }))}
    onUpload={() => undefined} onRemoveAttachment={() => undefined} onCancel={() => undefined} onConnectIm={() => undefined}
    onSave={() => undefined} onRun={() => undefined}
    onDelete={() => undefined} onLifecycle={() => undefined} onOpenRun={() => undefined} />;
}
async function render(language: "zh-CN" | "en-US" = "zh-CN", initial?: Partial<EnterpriseScheduleDraft>) {
  const container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root!.render(<AppProviders><I18nProvider language={language}><Harness initial={initial} /></I18nProvider></AppProviders>));
  const inputs = [...container.querySelectorAll<HTMLInputElement>('.schedule-range input[type="date"]')];
  expect(inputs).toHaveLength(2);
  return { container, inputs };
}
function pointerClick(target: Element) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1 });
  act(() => target.dispatchEvent(event));
  return event;
}
function picker(input: HTMLInputElement, implementation?: () => void) {
  const show = vi.fn(implementation ?? (() => undefined));
  Object.defineProperty(input, "showPicker", { configurable: true, value: show });
  return show;
}

afterEach(() => {
  if (root) act(() => root!.unmount()); root = undefined;
  document.body.replaceChildren(); vi.restoreAllMocks();
});

describe("schedule effective-date pickers", () => {
  it("opens the corresponding native picker from the date text, empty wrapper area and input on both bounds", async () => {
    const { inputs } = await render();
    const shows = inputs.map(input => picker(input));
    for (const [index, input] of inputs.entries()) {
      const wrapper = input.closest('.schedule-date')!;
      const face = wrapper.querySelector('.schedule-date__face')!;
      // Native indicator pseudo-elements dispatch on the input; actual picker
      // rendering is verified separately in Chrome, outside this DOM harness.
      for (const target of [face, wrapper, input]) {
        const event = pointerClick(target);
        expect(event.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(input);
      }
      expect(shows[index]).toHaveBeenCalledTimes(3);
      expect(shows[1 - index]).toHaveBeenCalledTimes(index === 0 ? 0 : 3);
    }
    expect(inputs.map(input => input.type)).toEqual(["date", "date"]);
  });

  it("leaves native focus and default activation available when showPicker is absent or rejected", async () => {
    const { inputs } = await render();
    Object.defineProperty(inputs[0]!, "showPicker", { configurable: true, value: undefined });
    const rejected = picker(inputs[1]!, () => { throw new DOMException("No user activation", "NotAllowedError"); });
    for (const input of inputs) {
      let event: MouseEvent | undefined;
      expect(() => { event = pointerClick(input); }).not.toThrow();
      expect(event!.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("");
    }
    expect(rejected).toHaveBeenCalledOnce();
  });

  it("preserves keyboard activation and arrow-key handling instead of forcing a mouse picker", async () => {
    const { inputs } = await render();
    for (const input of inputs) {
      const show = picker(input);
      input.focus();
      const key = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true });
      const click = new MouseEvent("click", { detail: 0, bubbles: true, cancelable: true });
      act(() => { input.dispatchEvent(key); input.dispatchEvent(click); });
      expect(show).not.toHaveBeenCalled();
      expect(key.defaultPrevented).toBe(false);
      expect(click.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(input);
    }
  });

  it.each(["zh-CN", "en-US"] as const)("keeps native date values, clearing and the %s display format", async language => {
    const { container, inputs } = await render(language, { activeFrom: "2026-11-10", activeUntil: "2026-11-14" });
    expect(inputs.map(input => input.value)).toEqual(["2026-11-10", "2026-11-14"]);
    expect([...container.querySelectorAll('.schedule-range .schedule-date__face')].map(face => face.textContent)).toEqual(
      language === "zh-CN" ? ["2026/11/10", "2026/11/14"] : ["11/10/2026", "11/14/2026"]);
    const first = inputs[0]!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(first, "2026-11-12");
      first.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(latest.activeFrom).toBe("2026-11-12");
    const clear = container.querySelector<HTMLButtonElement>('.schedule-range-clear')!;
    act(() => clear.click());
    expect(latest.activeFrom).toBe(""); expect(latest.activeUntil).toBe("");
    expect(inputs.map(input => input.value)).toEqual(["", ""]);
    expect([...container.querySelectorAll('.schedule-range .schedule-date__face')].map(face => face.textContent)).toEqual(
      language === "zh-CN" ? ["yyyy/mm/dd", "yyyy/mm/dd"] : ["mm/dd/yyyy", "mm/dd/yyyy"]);
  });
});
