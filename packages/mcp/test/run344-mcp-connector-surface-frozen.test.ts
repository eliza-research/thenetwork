import { describe, expect, test } from "vitest";
import { connectorApp, connectorSurface } from "../src/apps.ts";

describe("mcp-connector-surface-frozen", () => {
  test("mcp-connector-surface-frozen", () => {
    expect(Object.isFrozen(connectorSurface)).toBe(true);
    expect(connectorSurface.openai).toBe("OpenAiSurface");
    expect(() => { (connectorSurface as any).openai = "FullSurface"; }).toThrow();
    expect(Object.isFrozen(connectorApp)).toBe(true);
    expect(() => { (connectorApp as any).ntwrk = "Slop"; }).toThrow();
  });
});
