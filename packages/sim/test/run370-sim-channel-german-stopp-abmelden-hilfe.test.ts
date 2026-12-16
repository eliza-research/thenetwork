import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-german-stopp-abmelden-hilfe", () => {
  test("sim-channel-german-stopp-abmelden-hilfe", () => {
    expect(detectKeyword("STOPP")).toBe("STOP"); expect(detectKeyword("ABMELDEN")).toBe("STOP"); expect(detectKeyword("HILFE")).toBe("HELP");
    expect(detectKeyword("STOP")).toBe("STOP"); expect(detectKeyword("HELP")).toBe("HELP"); expect(detectKeyword("coffee")).toBeUndefined();
    expect(detectKeyword("abmelden")).toBe("STOP"); expect(detectKeyword("hilfe")).toBe("HELP");
  });
});
