import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-eventask-string", () => {
  test("net-extract-eventask-string", () => {
    expect(validateUnderstood({ eventAsk: "yes" }).eventAsk).toBe(true);
    expect(validateUnderstood({ eventAsk: "no" }).eventAsk).toBeUndefined();
  });
});
