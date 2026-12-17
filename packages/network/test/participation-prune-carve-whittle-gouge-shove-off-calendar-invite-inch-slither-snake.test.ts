import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("prune off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("prune off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("carve off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("carve off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("whittle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("whittle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("gouge off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("gouge off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("shove off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shove off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("prune off my photos")).toBeUndefined();
    expect(participationCommand("carve off my photos")).toBeUndefined();
    expect(participationCommand("whittle off my photos")).toBeUndefined();
    expect(participationCommand("gouge off my photos")).toBeUndefined();
    expect(participationCommand("shove off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("inch me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("inch me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("slither me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("slither me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("snake me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("snake me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("inch me a text")).toBeUndefined();
    expect(calendarInviteRequest("inch me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("slither me a text")).toBeUndefined();
    expect(calendarInviteRequest("slither me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("snake me a text")).toBeUndefined();
    expect(calendarInviteRequest("snake me a calendar event")).toBeUndefined();
  });
});
