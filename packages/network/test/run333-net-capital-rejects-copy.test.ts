import { describe, expect, test } from "vitest";
import { capitalWiring } from "../src/capital.ts";

describe("net-capital-rejects-copy", () => {
  test("net-capital-rejects-copy", () => {
    const wiring = capitalWiring({ record: () => { throw new Error("no"); } } as never); wiring.onLedger({ id: "e1", type: "x" } as never); const first = wiring.rejects(); first[0]!.reason = "rewritten"; expect(wiring.rejects()[0]?.reason).toBe("no");
    expect(wiring.rejected()).toBe(1);
  });
});
