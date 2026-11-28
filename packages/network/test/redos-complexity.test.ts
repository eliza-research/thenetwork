import { describe, expect, test, vi } from "vitest";
import { parseProbeReply } from "../src/classify.ts";
import { pendingReportReplyNames } from "../src/network.ts";

describe("inbound-text regexes on adversarial repeats", () => {
  test("a long k-run is still a bare ack, and stays fast", () => {
    const t0 = performance.now();
    expect(pendingReportReplyNames("k".repeat(48))).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(3000);
  }, 30_000);

  test("a long k-run with a non-ack tail is not an ack, and stays fast", () => {
    const body = "k".repeat(48) + "x";
    const t0 = performance.now();
    expect(pendingReportReplyNames(body)).toEqual([{ name: body, routable: true }]);
    expect(performance.now() - t0).toBeLessThan(3000);
  }, 30_000);

  test("repeated affirmation words before 'great' stay fast and read the same", () => {
    const t0 = performance.now();
    const r = parseProbeReply("its ".repeat(25) + "itself great", []);
    const ms = performance.now() - t0;
    expect(r).toEqual(parseProbeReply("its itself great", []));
    expect(ms).toBeLessThan(3000);
  }, 30_000);

  test("repeated 'thats' before 'great' stays fast and reads the same", () => {
    const t0 = performance.now();
    const r = parseProbeReply("thats ".repeat(25) + "itself great", []);
    const ms = performance.now() - t0;
    expect(r).toEqual(parseProbeReply("thats itself great", []));
    expect(ms).toBeLessThan(3000);
  }, 30_000);
});

describe("probe conditional clause checks on clause-dense repeats", () => {
  const options = [
    { key: "a", start: Date.UTC(2026, 11, 4, 15), end: Date.UTC(2026, 11, 4, 16), label: "Friday 3pm" },
    { key: "b", start: Date.UTC(2026, 11, 5, 15), end: Date.UTC(2026, 11, 5, 16), label: "Saturday 3pm" },
  ];

  test("many clocks in one long sentence analyse the sentence once, not once per clock", () => {
    // A wall-clock bound cannot discriminate this fix: the same shape
    // measured 2,358 ms on develop on a fast host against a 2,500 ms bound.
    // Counting the clause splits measures the work the fix removes
    // directly: on develop each time mention re-slices and re-splits the
    // whole sentence, while the fix analyses it once per text. The count
    // is exact, so it discriminates on any host. Measured on this machine:
    // 2 splits with the fix, 2,402 on develop (base 3c233006).
    const clocks = "3pm or 4pm, ".repeat(1200);
    const ctx = { now: Date.UTC(2026, 11, 1), tz: "UTC" };
    const split = vi.spyOn(String.prototype, "split");
    try {
      const r = parseProbeReply(clocks, options as never, false, ctx);
      expect(r).toEqual(parseProbeReply("3pm or 4pm, ", options as never, false, ctx));
      const clauseSplits = split.mock.calls.filter(
        ([separator]) => separator instanceof RegExp && separator.source === "[,;]",
      ).length;
      expect(clauseSplits).toBeLessThanOrEqual(10);
    } finally {
      split.mockRestore();
    }
  }, 60_000);
});
