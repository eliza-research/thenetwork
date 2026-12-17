import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-negative", () => {
  test("net-extract-consent-negative", () => {
    expect(validateUnderstood({ consent: "negative" }).consent).toBe("no");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
