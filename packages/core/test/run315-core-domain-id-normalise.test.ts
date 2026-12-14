import { describe, expect, test } from "vitest";
import { toDomainId } from "../src/types.ts";

describe("core-domain-id-normalise", () => {
  test("core-domain-id-normalise", () => {
    expect(toDomainId(" Dating ")).toBe("dating");
    expect(toDomainId("FRIENDS")).toBe("friendship");
    expect(toDomainId("nope")).toBeUndefined();
  });
});
