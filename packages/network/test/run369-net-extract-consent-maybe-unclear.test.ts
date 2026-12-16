import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-maybe-unclear", () => {
  test("net-extract-consent-maybe-unclear", () => {
    expect(validateUnderstood({ consent: "maybe" }).consent).toBe("unclear");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
