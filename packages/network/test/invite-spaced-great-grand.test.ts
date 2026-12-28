import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch spaced great-grand forms", () => {
  test("reads a spaced great-grand relationship as a family vouch", () => {
    expect(directInviteVouch("Invite my great grandmother Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great grandfather Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great grandma Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great grandpa Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("the hyphenated form still reads the same way", () => {
    expect(directInviteVouch("Invite my great-grandmother Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("a spaced great-grand mention with no request or no name is not a vouch", () => {
    expect(directInviteVouch("My great grandmother Ana is great")).toBeUndefined();
    expect(directInviteVouch("Invite my great grandmother")).toBeUndefined();
  });

  test("reads a spaced great-great-grand relationship as a family vouch", () => {
    expect(directInviteVouch("Invite my great great grandmother Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great great grandfather Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great great grandma Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great great grandpa Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("reads a hyphenated great-great-grand relationship as a family vouch", () => {
    expect(directInviteVouch("Invite my great-great-grandmother Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great-great-grandfather Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great-great-grandma Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great-great-grandpa Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("a great-great-grand mention with no request or no name is not a vouch", () => {
    expect(directInviteVouch("My great great grandmother Ana is great")).toBeUndefined();
    expect(directInviteVouch("Invite my great-great-grandmother")).toBeUndefined();
  });
});
