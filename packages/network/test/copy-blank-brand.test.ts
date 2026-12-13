import { describe, expect, test } from "vitest";
import { copyFor } from "../src/copy.ts";

describe("copyFor blank brand", () => {
  test("blank brand slots fall back, a real brand is kept", () => {
    const blank = copyFor({ agent: "  ", name: " " });
    expect(blank.growthPlain).toContain("enjoy the Network,");
    expect(blank.growthAsk).toContain("enjoy the Network,");
    expect(blank.welcome("Maya")).toContain("I'm the Network's agent");
    const real = copyFor({ agent: "the Network's agent", name: "the Network" });
    expect(real.growthPlain).toContain("enjoy the Network,");
  });
});
