import { describe, expect, it } from "vitest";
import { extractTargetCity } from "../src/classify.ts";

describe("internal-capital target cities", () => {
  it("reads McAllen/DeKalb/LaGrange like Austin", () => {
    expect(extractTargetCity("I just moved to McAllen")).toBe("McAllen");
    expect(extractTargetCity("I moved to DeKalb")).toBe("DeKalb");
    expect(extractTargetCity("new to LaGrange")).toBe("LaGrange");
    expect(extractTargetCity("I moved to Austin")).toBe("Austin");
    expect(extractTargetCity("I moved to Winston-Salem")).toBe("Winston-Salem");
  });

  it("reads a three-word city that ends in a place word whole", () => {
    expect(extractTargetCity("I just moved to San Luis Obispo")).toBe("San Luis Obispo");
    expect(extractTargetCity("I just moved to Palm Beach Gardens")).toBe("Palm Beach Gardens");
    expect(extractTargetCity("I just moved to Salt Lake City")).toBe("Salt Lake City");
    expect(extractTargetCity("I just moved to San Antonio")).toBe("San Antonio");
  });
});
