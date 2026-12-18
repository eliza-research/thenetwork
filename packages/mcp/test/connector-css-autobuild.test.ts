import { describe, expect, test } from "vitest";
import { connectorCssAutobuildAllowed } from "../src/pages/styles.ts";

describe("connector CSS autobuild environment guard", () => {
  test("a deployed environment named by any variable disables the autobuild", () => {
    expect(connectorCssAutobuildAllowed({ NODE_ENV: "production" })).toBe(false);
    expect(connectorCssAutobuildAllowed({ NETWORK_ENV: "staging" })).toBe(false);
    expect(connectorCssAutobuildAllowed({ PLATFORM_ENV: "prod" })).toBe(false);
    expect(connectorCssAutobuildAllowed({ PLATFORM_ENV: "dev", NODE_ENV: " Production " })).toBe(false);
    expect(connectorCssAutobuildAllowed({ PLATFORM_ENV: "stage" })).toBe(false);
  });

  test("local dev and test checkouts keep the autobuild, and the opt-out still wins", () => {
    expect(connectorCssAutobuildAllowed({})).toBe(true);
    expect(connectorCssAutobuildAllowed({ PLATFORM_ENV: "dev", NODE_ENV: "test" })).toBe(true);
    expect(connectorCssAutobuildAllowed({ PLATFORM_ENV: "dev", CONNECTOR_CSS_AUTOBUILD: "0" })).toBe(false);
  });
});
