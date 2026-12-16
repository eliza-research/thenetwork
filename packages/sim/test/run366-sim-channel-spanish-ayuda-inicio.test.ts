import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-spanish-ayuda-inicio", () => {
  test("sim-channel-spanish-ayuda-inicio", () => {
    expect(detectKeyword("AYUDA")).toBe("HELP"); expect(detectKeyword("INICIO")).toBe("START"); expect(detectKeyword("EMPEZAR")).toBe("START");
    expect(detectKeyword("HELP")).toBe("HELP"); expect(detectKeyword("START")).toBe("START"); expect(detectKeyword("hello")).toBeUndefined();
    expect(detectKeyword("ayuda")).toBe("HELP"); expect(detectKeyword("inicio")).toBe("START");
  });
});
