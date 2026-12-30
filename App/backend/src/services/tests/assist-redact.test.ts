import { describe, expect, it } from "vitest";
import { REDACTED, findSecrets, redactSecrets, redactSteps, redactTranscript } from "../assist/redact.js";

const TOKEN_BODY = "fixture".repeat(4);
const GITHUB_TOKEN_FIXTURE = `ghp_${TOKEN_BODY}`;
const PEM_LABEL = "OPENSSH PRIVATE KEY";
const PRIVATE_KEY_FIXTURE = [
  `-----BEGIN ${PEM_LABEL}-----`,
  Buffer.from("test fixture, not key material").toString("base64"),
  `-----END ${PEM_LABEL}-----`
].join("\n");

describe("redactSecrets", () => {
  it("hides a PEM private key whole", () => {
    const text = `写进 ~/.ssh/id_rsa：\n${PRIVATE_KEY_FIXTURE}`;
    const result = redactSecrets(text);
    expect(result.count).toBe(1);
    expect(result.text).toBe(`写进 ~/.ssh/id_rsa：\n${REDACTED}`);
  });

  it("hides the usual token prefixes", () => {
    const jwtHeader = Buffer.from('{"alg":"none"}').toString("base64url");
    const jwtPayload = Buffer.from('{"sub":"fixture"}').toString("base64url");
    const tokens = [
      `AKIA${"0".repeat(16)}`,
      GITHUB_TOKEN_FIXTURE,
      `sk-ant-${TOKEN_BODY}`,
      `xoxb-${TOKEN_BODY}`,
      `glpat-${TOKEN_BODY}`,
      `AIza${"x".repeat(35)}`,
      `${jwtHeader}.${jwtPayload}.invalid`
    ];

    const result = redactSecrets(tokens.join(" "));
    expect(result.count).toBe(7);
    expect(result.text).toBe(tokens.map(() => REDACTED).join(" "));
  });

  it("hides authorization and cookie header values but keeps the header name", () => {
    const text = "curl -H 'Authorization: Bearer abc123def456ghi' -H 'Cookie: session=xyz789'";
    const result = redactSecrets(text);
    expect(result.text).toContain("Authorization: Bearer [已隐藏]");
    expect(result.text).toContain("Cookie: [已隐藏]");
    expect(result.text).not.toContain("abc123def456ghi");
    expect(result.text).not.toContain("xyz789");
  });

  it("hides assignment values by key name, case-insensitively", () => {
    const text = [
      "PASSWORD=hunter2",
      "GH_TOKEN=plainvalue",
      "STRIPE_API_KEY=sk_live_abcdef",
      "db_password: s3cr3t!",
      "export MY_SECRET='quoted value'"
    ].join("\n");
    const result = redactSecrets(text);
    expect(result.count).toBe(5);
    expect(result.text).not.toContain("hunter2");
    expect(result.text).not.toContain("plainvalue");
    expect(result.text).not.toContain("s3cr3t!");
    expect(result.text).not.toContain("quoted value");
    expect(result.text).toContain("PASSWORD=[已隐藏]");
  });

  it("leaves ordinary text alone", () => {
    const text = [
      "运行 sw_vers 看到 macOS 15.6",
      "sk-learn 不是密钥",
      "使用 sk- 开头的短词不算：sk-test",
      "password 这个词出现在句子里不算",
      "报告里写着 409 conflict，链接已存在"
    ].join("\n");
    const result = redactSecrets(text);
    expect(result.count).toBe(0);
    expect(result.text).toBe(text);
  });

  it("does not count the same replacement twice", () => {
    const once = redactSecrets("PASSWORD=hunter2");
    const twice = redactSecrets(once.text);
    expect(once.count).toBe(1);
    expect(twice.count).toBe(0);
    expect(twice.text).toBe(once.text);
  });
});

describe("redactTranscript", () => {
  it("hides tool inputs and outputs and keeps names and statuses", () => {
    const { items, count } = redactTranscript([
      { kind: "text", text: `先看有没有令牌：${GITHUB_TOKEN_FIXTURE}` },
      {
        kind: "tool",
        name: "运行命令 cat .env",
        input: "cat .env",
        output: `API_KEY=sk-${TOKEN_BODY}\nOTHER=1`,
        status: "done"
      }
    ] as never);

    expect(count).toBe(2);
    const tool = items[1] as { kind: string; name: string; output: string; status: string };
    expect(tool.name).toBe("运行命令 cat .env");
    expect(tool.status).toBe("done");
    expect(tool.output).toContain("API_KEY=[已隐藏]");
    expect(tool.output).toContain("OTHER=1");
    expect(items[0]).toMatchObject({ text: `先看有没有令牌：${REDACTED}` });
  });
});

describe("redactSteps", () => {
  it("hides secrets in summaries and keeps the rest", () => {
    const { steps, count } = redactSteps([
      { text: `运行命令 token=${GITHUB_TOKEN_FIXTURE}`, output: "" },
      { text: "运行命令 sw_vers", output: "macOS 15.6" }
    ]);
    expect(count).toBe(1);
    expect(steps[0]!.text).toContain("[已隐藏]");
    expect(steps[1]).toEqual({ text: "运行命令 sw_vers", output: "macOS 15.6" });
  });
});

describe("findSecrets", () => {
  it("reports where a secret is without the value", () => {
    const hits = findSecrets(`说明\nexport GITHUB_TOKEN=${GITHUB_TOKEN_FIXTURE}\n`);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.kind).toBe("密码或令牌赋值");
    expect(hits[0]!.index).toBeGreaterThan(0);
  });

  it("counts each secret once even when two rules match the same text", () => {
    // `Authorization: Bearer ghp_…` matches both the request-header rule and the GitHub token rule: report it once.
    expect(findSecrets(`Authorization: Bearer ${GITHUB_TOKEN_FIXTURE}`)).toHaveLength(1);
  });

  it("leaves ordinary prose alone", () => {
    expect(findSecrets("跑一下 sw_vers，把版本号贴回来。token 这个词本身不算。")).toEqual([]);
    expect(findSecrets("urllib 里的 sk-learn 不是密钥")).toEqual([]);
    expect(findSecrets("")).toEqual([]);
  });

  it("finds a private key block and a PEM file reference", () => {
    const text = ["#!/bin/sh", "cat ~/.ssh/id_rsa", PRIVATE_KEY_FIXTURE].join("\n");
    expect(findSecrets(text)).toHaveLength(1);
  });
});
