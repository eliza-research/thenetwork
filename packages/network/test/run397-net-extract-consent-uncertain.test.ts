import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-uncertain", () => {
  test("net-extract-consent-uncertain", () => {
    expect(validateUnderstood({ consent: "uncertain" }).consent).toBe("unclear");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
