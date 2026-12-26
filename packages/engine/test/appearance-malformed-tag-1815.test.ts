import { describe, expect, test } from "vitest";
import { parseAppearance } from "../src/packs/love/appearance.ts";

const tags = (face: string, conf = "0.90") => [
  `appearance:face=${face}`, "appearance:body=0.50", "appearance:overall=0.25", `appearance:conf=${conf}`,
];

describe("parseAppearance malformed tags", () => {
  test("a value with a second equals sign is not truncated into a score", () => {
    expect(parseAppearance(tags("1=999"))).toBeUndefined();
  });
  test("a hex value is not read as a decimal score", () => {
    expect(parseAppearance(tags("1.00", "0x1"))).toBeUndefined();
  });
  test("plain decimal tags still parse", () => {
    expect(parseAppearance(tags("-1.50"))).toMatchObject({ face: -1.5, body: 0.5, overall: 0.25, confidence: 0.9 });
  });
});
