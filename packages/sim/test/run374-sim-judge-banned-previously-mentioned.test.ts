import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-banned-previously-mentioned", () => {
  test("sim-judge-banned-previously-mentioned", () => {
    expect(checkMessage("as previously mentioned, coffee Saturday", {}).pass).toBe(false); expect(checkMessage("at your earliest convenience, coffee Saturday", {}).pass).toBe(false);
    expect(checkMessage("dear valued member", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
  });
});
