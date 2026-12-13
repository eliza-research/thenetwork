import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;
const draft = (text: string) => {
  const parsed = parseExchangeCommand(text, ctx);
  return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft : undefined;
};

describe("offering and renting exchange commands", () => {
  it("creates an offering from offering, like offer and selling", () => {
    expect(draft("offering tutoring for $40")).toMatchObject({ side: "offering", priceCents: 4000 });
    expect(draft("offering my couch for $50")).toMatchObject({ side: "offering", priceCents: 5000 });
    expect(draft("offer tutoring for $40")).toMatchObject({ side: "offering", priceCents: 4000 });
  });

  it("reads renting a thing as seeking, renting out or renting my place as offering", () => {
    expect(draft("renting a drill for $20")).toMatchObject({ side: "seeking", mode: "iso", priceCents: 2000 });
    expect(draft("looking to borrow a drill")).toMatchObject({ side: "seeking", mode: "iso" });
    expect(draft("renting out my drill for $20")).toMatchObject({ side: "offering", priceCents: 2000 });
    expect(draft("renting my apartment for $2000")?.side).toBe("offering");
  });
});

it("keeps borrowing requests distinct from rental offers", () => {
  expect(draft("borrowing a drill")?.side).toBe("seeking");
  expect(draft("looking to rent a drill")?.side).toBe("seeking");
  expect(draft("rent out my drill for 20 dollars")).toMatchObject({ side: "offering", priceCents: 2000 });
  expect(draft("rent is due tomorrow")).toBeUndefined();
  expect(draft("offering to lend a hand")).toBeUndefined();
});
