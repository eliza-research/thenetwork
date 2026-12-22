import { expect, test } from "vitest";
import { extractMemberDealbreakers } from "../service/member-command.ts";

test("reads a plain dealbreaker list", () => {
  expect(extractMemberDealbreakers("Dealbreakers: no smokers, loud clubs, small talk"))
    .toEqual(["no smokers", "loud clubs", "small talk"]);
});

test("a following sentence is not glued onto the last dealbreaker", () => {
  expect(extractMemberDealbreakers("My dealbreakers are smokers. I also love hiking"))
    .toEqual(["smokers"]);
  expect(extractMemberDealbreakers("don't match me with people who are late. I love punctual people"))
    .toEqual(["late"]);
  expect(extractMemberDealbreakers("hard no on smokers. Also, I love coffee"))
    .toEqual(["smokers"]);
  expect(extractMemberDealbreakers("My dealbreakers are smokers. i also love hiking"))
    .toEqual(["smokers"]);
});

test("a courtesy tail is not saved as a dealbreaker", () => {
  expect(extractMemberDealbreakers("don't match me with smokers, thanks"))
    .toEqual(["smokers"]);
  expect(extractMemberDealbreakers("dealbreakers: smokers, loud clubs, thank you"))
    .toEqual(["smokers", "loud clubs"]);
});
