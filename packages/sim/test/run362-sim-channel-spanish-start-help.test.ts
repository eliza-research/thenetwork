import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-spanish-start-help", () => {
  test("sim-channel-spanish-start-help", () => {
    { expect(detectKeyword("INICIAR")).toBe("START"); expect(detectKeyword("AYUDA")).toBe("HELP"); expect(detectKeyword("START PLEASE")).toBe("START"); expect(detectKeyword("HELP PLEASE")).toBe("HELP"); }
    { expect(detectKeyword("START")).toBe("START"); expect(detectKeyword("hello")).toBeUndefined(); }
  });
});
