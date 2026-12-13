import { describe, expect, test } from "vitest";
import { copyFor } from "../src/copy.ts";

describe("copyFor padded brand", () => {
  test("padded brand slots are trimmed, a real brand is kept", () => {
    const padded = copyFor({ agent: "  the   Network's agent ", name: "  the Network  " });
    expect(padded.growthPlain).toContain("enjoy the Network,");
    expect(padded.welcome("Maya")).toContain("I'm the Network's agent (an AI)");
    const real = copyFor({ agent: "the Network's agent", name: "the Network" });
    expect(real.growthPlain).toContain("enjoy the Network,");
  });
});
