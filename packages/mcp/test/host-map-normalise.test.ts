import { describe, expect, test } from "vitest";
import { defaultApps, defaultHostMap } from "../src/apps.ts";
describe("default host map", () => {
  test("padded capitalised domains key lower-case hosts", () => {
    const apps = defaultApps();
    apps.friends = { ...apps.friends, domain: " Friends.Help. " };
    const map = defaultHostMap(apps);
    expect(map["friends.help"]).toBe("friends");
    expect(map["www.friends.help"]).toBe("friends");
  });
});
