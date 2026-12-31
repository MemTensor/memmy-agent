import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ImRecipientStore, migrateLegacyRecipients } from "../../../src/integrations/channels/runtime/im-recipient-store.js";

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "scheduled-recipients-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function recipientFile() {
  const directory = path.join(root, "im-channels");
  return path.join(directory, readdirSync(directory)[0], "recipients.local.bin");
}

it("persists encrypted owner routes independently of other accounts and sessions", () => {
  const store = new ImRecipientStore(root, "account-a");
  expect(store.loadRecipients()).toEqual({});
  const owners = {
    wechat: { provider: "wechat", chatId: "wx-user", metadata: { contextToken: "secret-context" } },
    telegram: { provider: "telegram", chatId: "-123", threadKey: "42" },
  } as const;
  store.saveRecipients(owners);
  expect(readFileSync(recipientFile()).includes("secret-context")).toBe(false);
  expect(new ImRecipientStore(root, "account-b").loadRecipients()).toEqual({});
  expect(new ImRecipientStore(root, "account-a").loadRecipients()).toEqual(owners);
});

it("treats unreadable recipients as empty without touching the session bindings", () => {
  const store = new ImRecipientStore(root, "a");
  store.saveRecipients({ feishu: { provider: "feishu", chatId: "oc_chat" } });
  writeFileSync(recipientFile(), "corrupt");
  expect(store.loadRecipients()).toEqual({});
  expect(readFileSync(recipientFile(), "utf8")).toBe("corrupt");
});

it("does not replace a newer owner on re-migration or invent a last chat for undated legacy ties", () => {
  const store = new ImRecipientStore(root, "a");
  const telegram = { provider: "telegram", chatId: "current" } as const;
  store.saveRecipients({ telegram });
  migrateLegacyRecipients(root, {
    [["a", "telegram", "old"].join("\u0000")]: { chatId: "old", metadata: {} },
    [["a", "wechat", "one"].join("\u0000")]: { chatId: "one", metadata: {} },
    [["a", "wechat", "two"].join("\u0000")]: { chatId: "two", metadata: {} },
  }, new Map());
  expect(store.loadRecipients()).toEqual({ telegram });
});
