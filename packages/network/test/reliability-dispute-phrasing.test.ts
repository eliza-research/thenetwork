import { describe, expect, test } from "vitest";
import { reliabilityDisputeCommand } from "../service/member-command.ts";

// The reliability notice says: "If a no-show was recorded by mistake, reply DISPUTE NO-SHOW".
describe("reliabilityDisputeCommand no-show disputes", () => {
  test.each([
    "DISPUTE NO-SHOW",
    "dispute my strikes",
    "That no-show was a mistake.",
    "I was there",
  ])("still reads %s", text => {
    expect(reliabilityDisputeCommand(text)).toEqual({ kind: "dispute" });
  });

  test.each([
    "I want to dispute my no-show",
    "I\u2019d like to dispute the no-show.",
    "Dispute this no show please",
    "Please dispute that strike",
    "Dispute no-show, thanks!",
  ])("reads the request in a sentence: %s", text => {
    expect(reliabilityDisputeCommand(text)).toEqual({ kind: "dispute" });
  });

  test.each([
    "The no-show was a mistake",
    "My no-show was recorded by mistake",
    "that strike is wrong",
  ])("reads the notice's own words: %s", text => {
    expect(reliabilityDisputeCommand(text)).toEqual({ kind: "dispute" });
  });

  test.each([
    "dispute my reliability strike",
    "I want to dispute my no-show strike",
    "Dispute those no show strikes please",
    "my no-show was recorded incorrectly",
    "that strike is incorrect",
    "My reliability strikes were recorded by mistake",
  ])("reads both words together and the incorrect forms: %s", text => {
    expect(reliabilityDisputeCommand(text)).toEqual({ kind: "dispute" });
  });

  test.each([
    "I don't want to dispute my no-show",
    "that strike isn't incorrect",
    "my reliability strike was fair",
    "my address was recorded incorrectly",
    "I told Sam how to dispute a no-show strike",
    "I want to dispute my bill",
    "How do I dispute a no-show?",
    "the no-show was my fault",
    "the plan was a mistake",
    "I want to dispute my no-show and find a dinner",
  ])("does not read %s as a dispute", text => {
    expect(reliabilityDisputeCommand(text)).toBeUndefined();
  });
});
