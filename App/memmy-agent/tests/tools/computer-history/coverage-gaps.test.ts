import { expect, it } from "vitest";
import { CaptureCoverageGaps } from "../../../src/tools/computer-history/core/coverage-gaps.js";

it("attributes delayed faults to the affected intervals and keeps genuine new faults", () => {
  const gaps = new CaptureCoverageGaps();
  const code = "observer_notifications_unavailable";
  gaps.setUnavailable(code, 30, false);
  gaps.setUnavailable(code, 50, false);
  gaps.setUnavailable(code, 20, true);
  expect(gaps.within(24, 28)).toEqual([code]);
  expect(gaps.within(35, 45)).toEqual([]);
  expect(gaps.within(51, 55)).toEqual([]);
  gaps.setUnavailable(code, 60, true);
  gaps.setUnavailable(code, 40, false);
  expect(gaps.within(51, 55)).toEqual([]);
  expect(gaps.within(61, 65)).toEqual([code]);
});

it("keeps recovery effective when failure and recovery share a millisecond", () => {
  const gaps = new CaptureCoverageGaps();
  const code = "observer_notifications_unavailable";
  gaps.setUnavailable(code, 30, false);
  gaps.setUnavailable(code, 30, true);
  expect(gaps.within(29, 30)).toEqual([code]);
  expect(gaps.within(31, 40)).toEqual([]);
});

it("discounts a batched checkpoint fault only after a proven recovery before the range", () => {
  const gaps = new CaptureCoverageGaps();
  const code = "observer_notifications_unavailable";
  gaps.setUnavailable(code, 30, false);
  expect(gaps.recoveredBefore(code, 31)).toBe(false);
  gaps.setUnavailable(code, 20, true);
  gaps.setUnavailable(code, 50, false);
  expect(gaps.recoveredBefore(code, 30)).toBe(false);
  expect(gaps.recoveredBefore(code, 31)).toBe(true);
  gaps.setUnavailable(code, 60, true);
  expect(gaps.recoveredBefore(code, 61)).toBe(false);
});

it("retains early gaps when a long recording compacts its transition history", () => {
  const gaps = new CaptureCoverageGaps();
  gaps.setUnavailable("observer_unavailable", 1, true);
  for (let at = 5; at <= 600; at++) gaps.setUnavailable("observer_unavailable", at, false);
  expect(gaps.within(2, 4)).toEqual(["observer_unavailable"]);
  expect(gaps.within(601, 620)).toEqual([]);
});
