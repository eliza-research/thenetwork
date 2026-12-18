import { afterEach, describe, expect, test, vi } from "vitest";
import { sendSiteEvent } from "../src/telemetry.ts";

const sent: string[] = [];

function stubBrowser(): void {
  sent.length = 0;
  vi.stubGlobal("window", {
    location: { pathname: "/join", search: "", hostname: "example.test" },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("fetch", (_url: string, init: { body: string }) => {
    sent.push(init.body);
    return Promise.resolve(new Response(null, { status: 204 }));
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendSiteEvent cta/app fields", () => {
  test("a padded cta and app are sent trimmed, like the path", () => {
    stubBrowser();
    expect(sendSiteEvent("cta_triggered", { cta: "  join  ", app: " network " })).toBe(true);
    expect(JSON.parse(sent[0]!)).toMatchObject({ cta: "join", app: "network" });
  });

  test("a blank, control-carrying or over-long cta/app is omitted, not sent raw", () => {
    stubBrowser();
    expect(sendSiteEvent("cta_triggered", { cta: "   ", app: "net\nwork" })).toBe(true);
    expect(JSON.parse(sent[0]!)).not.toHaveProperty("cta");
    expect(JSON.parse(sent[0]!)).not.toHaveProperty("app");
    expect(sendSiteEvent("cta_triggered", { cta: "x".repeat(129) })).toBe(true);
    expect(JSON.parse(sent[1]!)).not.toHaveProperty("cta");
  });
});
