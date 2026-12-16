import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/consent.ts";

describe("platform-consent-german-abmelden-hilfe", () => {
  test("platform-consent-german-abmelden-hilfe", () => {
    expect(detectKeyword("ABMELDEN")).toBe("stop");
    expect(detectKeyword("STOPP")).toBe("stop");
    expect(detectKeyword("HILFE")).toBe("help");
    expect(detectKeyword("abmelden")).toBe("stop");
    expect(detectKeyword("hilfe")).toBe("help");
    expect(detectKeyword("STOP")).toBe("stop");
    expect(detectKeyword("HELP")).toBe("help");
    expect(detectKeyword("coffee")).toBeUndefined();
  });
});
