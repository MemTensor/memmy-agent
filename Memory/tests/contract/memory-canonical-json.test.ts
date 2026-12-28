import { describe, expect, it } from "vitest";
import {
  MEMORY_CANONICAL_JSON_FIXTURES,
  canonicalJson,
  compareUnicodeCodePoints,
  sha256Hex
} from "../../src/contracts/index.js";

describe("canonical Memory JSON", () => {
  it("sorts object keys by code point while preserving array order", () => {
    for (const fixture of MEMORY_CANONICAL_JSON_FIXTURES) {
      expect(canonicalJson(fixture.input)).toBe(fixture.canonical);
    }
    expect(["😀", "界"].sort(compareUnicodeCodePoints)).toEqual(["界", "😀"]);
    expect(canonicalJson({ nested: { z: 1, a: 2 }, values: [3, 2, 1] })).toBe(
      '{"nested":{"a":2,"z":1},"values":[3,2,1]}'
    );
  });

  it("orders identically to the allocating reference on mixed BMP, supplementary, and lone-surrogate strings", () => {
    const reference = (left: string, right: string): number => {
      const leftPoints = Array.from(left, (character) => character.codePointAt(0) ?? 0);
      const rightPoints = Array.from(right, (character) => character.codePointAt(0) ?? 0);
      const length = Math.min(leftPoints.length, rightPoints.length);
      for (let index = 0; index < length; index += 1) {
        const delta = leftPoints[index]! - rightPoints[index]!;
        if (delta !== 0) return delta;
      }
      return leftPoints.length - rightPoints.length;
    };
    const samples = [
      "", "a", "z", "ab", "aa", "\u754c", "\uD83D\uDE00", "\u{1F400}", "\u{10000}", "\uD83D",
      "a\uD83D\uDE00", "\uD83D\uDE00a", "\uD83D\uDE00\uD83D\uDE00", "a\u{10000}", "\u{10000}a",
      "\u00e9", "z\u0301"
    ];
    for (const left of samples) {
      for (const right of samples) {
        expect(Math.sign(compareUnicodeCodePoints(left, right))).toBe(Math.sign(reference(left, right)));
      }
    }
  });

  it("rejects values that JSON would coerce, omit, or stringify ambiguously", () => {
    expect(() => canonicalJson({ value: Number.NaN } as never)).toThrow(/non-finite/);
    expect(() => canonicalJson({ value: undefined } as never)).toThrow(/non-JSON/);
    expect(() => canonicalJson({ value: 1n } as never)).toThrow(/non-JSON/);
    expect(() => canonicalJson({ value: new Date() } as never)).toThrow(/non-plain/);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic as never)).toThrow(/circular/);
  });

  it("provides portable SHA-256 for contract identities", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
