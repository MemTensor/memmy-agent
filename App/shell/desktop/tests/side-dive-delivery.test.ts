import { describe, expect, it } from "vitest";
import { type View } from "../src/main/side-dive/contract.js";
import { confirmed } from "../src/main/side-dive/feedback.js";
import { beforeInput } from "../src/main/side-dive/context.js";
import { deliveryEvidence, recordDelivery, verifyDelivery } from "../src/main/side-dive/delivery.js";

function field(value: string, observation = "later", pid = 41): View {
  return {
    app: "便笺", pid, window: 37, observation,
    rect: [7, 12, 600, 450], imageSize: [600, 450], elements: { "1": [20, 47, 560, 320] },
    controls: { "1": { role: "AXTextArea", title: "正文", disabled: false, press: false } },
    visibleText: value ? { index: "1", start: 0, end: value.length, excerpt: value } : undefined,
    text: "1 text area 正文 " + value,
  };
}
const before = field("", "start");
function witness(v = before) {
  const e = confirmed(1, { op: "type", index: "1", text: "材料清单" }, v, 5, { dispatch: "sent" },
    undefined, undefined, beforeInput(v, "submit"));
  recordDelivery(e, v);
  return e;
}
describe("independent receiving field evidence", () => {
  it("requires a new value in the original receiver following this request", () => {
    const x = witness();
    const result = field("材料清单");
    expect(deliveryEvidence([x], result, "submit")).toBe("matched");
    expect(deliveryEvidence([], result, "submit")).toBe("unwritten");
    for (const candidate of [before, field("材料清单", "start"), field("材料清单", "new", 76),
        field("旧清单"), { ...result, window: 38 }, { ...result, app: "其他" }])
      expect(deliveryEvidence([x], candidate, "submit")).toBe("uncertain");
    expect(deliveryEvidence([witness(field("材料清单", "start"))], result, "submit")).toBe("uncertain");
    expect(deliveryEvidence([x], result, "laterTask")).toBe("uncertain");
    expect(deliveryEvidence([{ ...x }], result, "submit")).toBe("uncertain");
  });
  it("binds an independent native confirmation to one observation", () => {
    const x = witness();
    const after = { ...field("材料清单"), controls: undefined };
    x.editReadback = "matched";
    x.receipt.text_effect = "matched";
    expect(deliveryEvidence([x], after, "submit")).toBe("uncertain");
    verifyDelivery(x, after);
    expect(deliveryEvidence([x], after, "submit")).toBe("matched");
    expect(deliveryEvidence([x], field("", "reverted"), "submit")).toBe("uncertain");
    x.receipt.no_replay = true;
    expect(deliveryEvidence([x], after, "submit")).toBe("uncertain");
  });
});
