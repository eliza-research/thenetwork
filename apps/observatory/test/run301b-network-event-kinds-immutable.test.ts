import { describe, expect, test } from "vitest";
import { NETWORK_EVENT_KINDS } from "../src/events.ts";

describe("network event kinds are immutable", () => {
  test("member-word kinds cannot be added and stored kinds cannot be removed", () => {
    expect(() => (NETWORK_EVENT_KINDS as Set<string>).add("learned")).toThrow();
    expect(() => (NETWORK_EVENT_KINDS as Set<string>).delete("report_received")).toThrow();
    expect(NETWORK_EVENT_KINDS.has("learned")).toBe(false);
    expect(NETWORK_EVENT_KINDS.has("report_received")).toBe(true);
  });
});
