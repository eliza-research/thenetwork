import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-spanish-polite-stop-keywords", () => {
  test("sim-channel-spanish-polite-stop-keywords", () => {
    expect(detectKeyword("PARA")).toBe("STOP"); expect(detectKeyword("BASTA")).toBe("STOP"); expect(detectKeyword("STOP PLEASE")).toBe("STOP"); expect(detectKeyword("PLEASE STOP")).toBe("STOP");
    expect(detectKeyword("STOP")).toBe("STOP"); expect(detectKeyword("HELP")).toBe("HELP"); expect(detectKeyword("coffee")).toBeUndefined();
  });
});
