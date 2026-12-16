import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-unsure", () => {
  test("net-extract-consent-unsure", () => {
    expect(validateUnderstood({ consent: "unsure" }).consent).toBe("unclear");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
