import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("privy wallets and turnkey signers read as gig skills like react", () => {
  expect(gig("privy wallets")).toMatchObject({ category: "dev_design", skills: ["privy"] });
  expect(gig("privy wallets")).toMatchObject({ category: "dev_design", skills: ["privy"] });
  expect(gig("turnkey")).toMatchObject({ category: "dev_design", skills: ["turnkey"] });
  expect(gig("privy wallets and turnkey signers")).toMatchObject({ category: "dev_design", skills: ["privy", "turnkey"] });
  expect(gig("need privy wallets but python is not required")).toMatchObject({ category: "dev_design", skills: ["privy"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("privy wallets not required").category).toBeUndefined();
  expect(gig("privy wallets not required").skills).toBeUndefined();
  expect(gig("declined turnkey signers").category).toBeUndefined();
  expect(gig("declined turnkey signers").skills).toBeUndefined();
  expect(gig("privy wallets are not required").category).toBeUndefined();
  expect(gig("privy wallets are not required").skills).toBeUndefined();
  expect(gig("turnkey signers are not needed").category).toBeUndefined();
  expect(gig("turnkey signers are not needed").skills).toBeUndefined();
  expect(gig("declined the turnkey signers").category).toBeUndefined();
  expect(gig("declined the turnkey signers").skills).toBeUndefined();
  expect(gig("privy wallets declined").category).toBeUndefined();
  expect(gig("privy wallets declined").skills).toBeUndefined();
  expect(gig("turnkey signers rejected").category).toBeUndefined();
  expect(gig("turnkey signers rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
