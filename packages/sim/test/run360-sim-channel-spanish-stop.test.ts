import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/channel.ts";

describe("sim-channel-spanish-stop", () => {
  test("sim-channel-spanish-stop", () => {
    { expect(detectKeyword("PARAR")).toBe("STOP"); expect(detectKeyword("NO MAS MENSAJES")).toBe("STOP"); expect(detectKeyword("STOP PLEASE")).toBe("STOP"); expect(detectKeyword("PLEASE STOP")).toBe("STOP"); }
    { expect(detectKeyword("STOP")).toBe("STOP"); expect(detectKeyword("hello")).toBeUndefined(); }
  });
});
