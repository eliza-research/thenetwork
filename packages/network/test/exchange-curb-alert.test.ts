import { expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" as const };

test("curb alert starts a free listing draft like free:", () => {
  const curb = parseExchangeCommand("curb alert: bike", ctx);
  const free = parseExchangeCommand("free: bike", ctx);

  expect(curb.kind).toBe("create");
  expect(free.kind).toBe("create");
  if (curb.kind !== "create" || free.kind !== "create") return;

  expect(curb.listing.mode).toBe("free");
  expect(curb.listing.priceCents).toBe(0);
  expect(curb.listing.category).toBe(free.listing.category);
  expect(curb.listing.subCategory).toBe(free.listing.subCategory);
});
