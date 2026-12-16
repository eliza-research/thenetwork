import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-courtesy-stop-keywords", () => {
  test("sim-channel-courtesy-stop-keywords", () => {
    expect(detectKeyword("STOP NOW")).toBe("STOP"); expect(detectKeyword("STOP THANKS")).toBe("STOP"); expect(detectKeyword("PARA YA")).toBe("STOP"); expect(detectKeyword("BASTA POR FAVOR")).toBe("STOP");
    expect(detectKeyword("STOP")).toBe("STOP"); expect(detectKeyword("HELP")).toBe("HELP"); expect(detectKeyword("STOP BY")).toBeUndefined(); expect(detectKeyword("coffee")).toBeUndefined();
  });
});
