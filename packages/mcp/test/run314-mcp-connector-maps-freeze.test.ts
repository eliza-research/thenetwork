import { describe, expect, test } from "vitest";
import { connectorApp } from "../src/apps.ts";

describe("mcp-connector-maps-freeze", () => {
  test("mcp-connector-maps-freeze", () => {
    expect(Object.isFrozen(connectorApp)).toBe(true);
    expect(connectorApp.slop).toBe("Slop");
  });
});
