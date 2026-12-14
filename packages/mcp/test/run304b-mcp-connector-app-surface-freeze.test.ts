import { describe, expect, test } from "vitest";
import { connectorApp, connectorSurface } from "../src/apps.ts";

describe("mcp connector app/surface freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(connectorApp)).toBe(true);
    expect(Object.isFrozen(connectorSurface)).toBe(true);
    expect(() => (connectorApp as Record<string, string>).slop = "Friends").toThrow();
    expect(connectorApp.slop).toBe("Slop");
    expect(connectorSurface.openai).toBe("OpenAiSurface");
  });
});
