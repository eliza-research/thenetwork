import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-spanish-stop-words", () => {
  test("sim-channel-spanish-stop-words", () => {
    expect(detectKeyword("PARAR")).toBe("STOP"); expect(detectKeyword("ALTO")).toBe("STOP"); expect(detectKeyword("BASTA")).toBe("STOP"); expect(detectKeyword("STOP PLEASE")).toBe("STOP");
    expect(detectKeyword("START")).toBe("START"); expect(detectKeyword("hello")).toBeUndefined();
  });
});
