import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-french-aide-commencer", () => {
  test("sim-channel-french-aide-commencer", () => {
    expect(detectKeyword("AIDE")).toBe("HELP"); expect(detectKeyword("COMMENCER")).toBe("START"); expect(detectKeyword("REPRENDRE")).toBe("START");
    expect(detectKeyword("HELP")).toBe("HELP"); expect(detectKeyword("START")).toBe("START"); expect(detectKeyword("hello")).toBeUndefined();
    expect(detectKeyword("ARRET")).toBe("STOP");
    expect(detectKeyword("ARRÊT")).toBe("STOP");
  });
});
