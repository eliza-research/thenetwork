import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-keyword-nonstring", () => {
  test("sim-channel-keyword-nonstring", () => {
    { expect(detectKeyword(123 as never)).toBeUndefined(); expect(detectKeyword(null as never)).toBeUndefined(); }
    { expect(detectKeyword("STOP")).toBe("STOP"); expect(detectKeyword("hello there")).toBeUndefined(); }
  });
});
