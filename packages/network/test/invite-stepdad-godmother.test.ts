import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite vouch step/god family", () => {
  test("stepdad/stepmom/godmother/godfather keep the family relationship", () => {
    expect(directInviteVouch("Invite my stepdad Tom")).toEqual({ firstName: "Tom", relationship: "family" });
    expect(directInviteVouch("Invite my stepmom Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my godmother Rosa")).toEqual({ firstName: "Rosa", relationship: "family" });
    expect(directInviteVouch("Invite my godfather Luis")).toEqual({ firstName: "Luis", relationship: "family" });
    expect(directInviteVouch("Invite my stepmother Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });
});
