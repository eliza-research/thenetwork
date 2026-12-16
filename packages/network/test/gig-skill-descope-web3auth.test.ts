import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("descope flows and web3auth wallets read as gig skills like react", () => {
  expect(gig("descope")).toMatchObject({ category: "dev_design", skills: ["descope"] });
  expect(gig("descope flows")).toMatchObject({ category: "dev_design", skills: ["descope"] });
  expect(gig("web3auth")).toMatchObject({ category: "dev_design", skills: ["web3auth"] });
  expect(gig("descope flows and web3auth wallets")).toMatchObject({ category: "dev_design", skills: ["descope", "web3auth"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("descope flows not required").category).toBeUndefined();
  expect(gig("descope flows not required").skills).toBeUndefined();
  expect(gig("declined web3auth wallets").category).toBeUndefined();
  expect(gig("declined web3auth wallets").skills).toBeUndefined();
  expect(gig("descope flows are not required").category).toBeUndefined();
  expect(gig("descope flows are not required").skills).toBeUndefined();
  expect(gig("web3auth wallets are not needed").category).toBeUndefined();
  expect(gig("web3auth wallets are not needed").skills).toBeUndefined();
  expect(gig("declined the web3auth wallets").category).toBeUndefined();
  expect(gig("declined the web3auth wallets").skills).toBeUndefined();
});
