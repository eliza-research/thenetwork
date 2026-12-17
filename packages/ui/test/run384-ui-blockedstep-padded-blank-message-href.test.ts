import { describe, expect, test } from "vitest";
import { blockedMessageOf, blockedHrefOf } from "../src/components/BlockedStep.tsx";

describe("ui-blockedstep-padded-blank-message-href", () => {
  test("ui-blockedstep-padded-blank-message-href", () => {
    expect(blockedMessageOf("  Not yet  ", "fallback")).toBe("Not yet"); expect(blockedHrefOf("  /home  ")).toBe("/home");
    expect(blockedMessageOf("   ", "fallback")).toBe("fallback"); expect(blockedHrefOf("   ")).toBe("/");
  });
});
