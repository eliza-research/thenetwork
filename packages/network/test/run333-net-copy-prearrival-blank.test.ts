import { describe, expect, test } from "vitest";
import { formatPreArrivalBrief } from "../src/copy.ts";

describe("net-copy-prearrival-blank", () => {
  test("net-copy-prearrival-blank", () => {
    const text = formatPreArrivalBrief("", " "); expect(text).toContain("your plan"); expect(text).toContain("the meeting spot");
    expect(formatPreArrivalBrief("Saturday", "Cafe Luna")).toContain("Cafe Luna");
  });
});
