import { describe, expect, test } from "vitest";
import { connectorApp } from "../src/apps.ts";

describe("mcp-connector-app-frozen", () => {
  test("mcp-connector-app-frozen", () => {
    expect(Object.isFrozen(connectorApp)).toBe(true);
    expect(connectorApp.ntwrk).toBe("Ntwrk");
    expect(() => { (connectorApp as any).ntwrk = "Slop"; }).toThrow();
  });
});
