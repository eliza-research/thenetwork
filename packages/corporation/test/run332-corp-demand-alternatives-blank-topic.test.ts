import { describe, expect, test } from "vitest";
import { buildDefaultAlternatives } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-alternatives-blank-topic", () => {
  test("corp-demand-alternatives-blank-topic", () => {
    expect(buildDefaultAlternatives("  ")[0]!.name).toBe("demand: minimal_pack_extension"); expect(buildDefaultAlternatives(" housing ")[0]!.name).toBe("housing: minimal_pack_extension");
    expect(buildDefaultAlternatives("housing")).toHaveLength(2);
  });
});
