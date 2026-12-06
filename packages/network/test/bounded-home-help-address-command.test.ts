// spec/privateHomeHelpVenue.md, "Story: Control who can read my home-help address"
import { expect, test } from "vitest";
import {
  boundedHomeHelpConsentCommand,
  boundedHomeHelpConsentReply,
  homeHelpPlanCode,
} from "../service/bounded-home-help-consent-command.ts";

const id = "7a457330-6b92-49b3-a7bd-2156f9801fac";
const code = homeHelpPlanCode(id);
const exact = `HOME HELP ADDRESS ${code} 2`;
const address = { kind: "address", id, revision: 2 };

test("baseline: the accepted reply names the address command and the exact command opens the step", () => {
  expect(boundedHomeHelpConsentReply("Accepted", { id, revision: 2 })).toContain(exact);
  expect(boundedHomeHelpConsentCommand(exact)).toEqual(address);
  expect(boundedHomeHelpConsentCommand(`${exact}.`)).toEqual(address);
});

test("an address command with a courtesy word still opens the step", () => {
  expect(boundedHomeHelpConsentCommand(`${exact} please`)).toEqual(address);
  expect(boundedHomeHelpConsentCommand(`please ${exact}`)).toEqual(address);
  expect(boundedHomeHelpConsentCommand(`${exact}, thanks`)).toEqual(address);
  expect(boundedHomeHelpConsentCommand(`${exact} please.`)).toEqual(address);
});

test("non-command address shapes still open nothing", () => {
  expect(boundedHomeHelpConsentCommand(`${exact}?`)).not.toEqual(address);
  expect(boundedHomeHelpConsentCommand(`"${exact}"`)).not.toEqual(address);
  expect(boundedHomeHelpConsentCommand(`she said ${exact}`)).not.toEqual(address);
  expect(boundedHomeHelpConsentCommand(`${exact} if everyone agrees`)).not.toEqual(address);
  expect(boundedHomeHelpConsentCommand(`HOME HELP ADDRESS ${code} please`)).not.toEqual(address);
  expect(boundedHomeHelpConsentCommand(`${exact} 123 Main St`)).not.toEqual(address);
});
