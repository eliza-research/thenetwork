import { describe, expect, test } from "vitest";
import { StatusMark } from "../src/components/console/StatusMark.tsx";

describe("ui-statusmark-unknown-tone", () => {
  test("ui-statusmark-unknown-tone", () => {
    expect(JSON.stringify(StatusMark({ tone: "toString" as never, label: "Unknown" }))).toContain("M8 3a5 5 0 1 1 0 10A5 5 0 0 1 8 3Z"); expect(JSON.stringify(StatusMark({ tone: "bogus" as never, label: "Unknown" }))).toContain("M8 3a5");
    expect(JSON.stringify(StatusMark({ tone: "ok", label: "Good" }))).toContain("M8 2a6 6 0 1 1 0 12A6 6 0 0 1 8 2Z");
  });
});
