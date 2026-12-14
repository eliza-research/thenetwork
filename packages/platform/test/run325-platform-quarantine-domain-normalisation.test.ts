import { describe, expect, test } from "vitest";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";

describe("platform-quarantine-domain-normalisation", () => {
  test("platform-quarantine-domain-normalisation", async () => {
    const provider = new CompositeExternalRecProvider({ clock: { now: () => 1000 } as never, providers: [] }); await provider.quarantineKey("https://Example.COM./spam?x=1", "domain", "spam"); const domains = (provider as unknown as { quarantinedDomains: Set<string> }).quarantinedDomains; expect([...domains]).toEqual(["example.com"]);
    await provider.quarantineKey("bad.example.com", "domain", "spam"); expect(domains.has("bad.example.com")).toBe(true);
  });
});
