import { describe, expect, test } from "vitest";
import { AuthCodeView } from "../src/components/AuthCodeView.tsx";

describe("ui-authcode-last4-full-number", () => {
  test("ui-authcode-last4-full-number", () => {
    { const out = JSON.stringify(AuthCodeView({ app: "Friends", rid: "r1", last4: "+1 212 555 0100" } as never)); expect(out).toContain("0100"); expect(out).not.toContain("212"); expect(out).not.toContain("555"); }
    { const out = JSON.stringify(AuthCodeView({ app: "Friends", rid: "r1", last4: "0100" } as never)); expect(out).toContain("0100"); }
  });
});
