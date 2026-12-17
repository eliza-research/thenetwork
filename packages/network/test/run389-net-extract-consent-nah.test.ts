import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-nah", () => {
  test("net-extract-consent-nah", () => {
    expect(validateUnderstood({ consent: "nah" }).consent).toBe("no");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
