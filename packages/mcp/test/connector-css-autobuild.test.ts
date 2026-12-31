import { describe, expect, test } from "vitest";
import { connectorCssAutobuildAllowed } from "../src/pages/autobuild.ts";

describe("connector CSS autobuild gate", () => {
  test("a production process never builds CSS at startup, even without PLATFORM_ENV", () => {
    expect(connectorCssAutobuildAllowed({ NODE_ENV: "production" })).toBe(false);
    expect(connectorCssAutobuildAllowed({ NODE_ENV: " Production ", PLATFORM_ENV: "dev" })).toBe(false);
    expect(connectorCssAutobuildAllowed({ PLATFORM_ENV: "production" })).toBe(false);
    expect(connectorCssAutobuildAllowed({ PLATFORM_ENV: "staging" })).toBe(false);
  });

  test("a local dev/test checkout still builds, unless switched off", () => {
    expect(connectorCssAutobuildAllowed({})).toBe(true);
    expect(connectorCssAutobuildAllowed({ NODE_ENV: "test", PLATFORM_ENV: "dev" })).toBe(true);
    expect(connectorCssAutobuildAllowed({ CONNECTOR_CSS_AUTOBUILD: "0" })).toBe(false);
  });
});
