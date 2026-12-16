import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-definitely", () => {
  test("net-extract-consent-definitely", () => {
    expect(validateUnderstood({ consent: "definitely" }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
