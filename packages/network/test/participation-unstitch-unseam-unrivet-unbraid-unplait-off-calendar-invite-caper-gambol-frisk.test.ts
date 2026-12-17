import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unstitch off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unstitch off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unseam off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unseam off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unrivet off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unrivet off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unbraid off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbraid off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unplait off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unplait off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unstitch off my photos")).toBeUndefined();
    expect(participationCommand("unseam off my photos")).toBeUndefined();
    expect(participationCommand("unrivet off my photos")).toBeUndefined();
    expect(participationCommand("unbraid off my photos")).toBeUndefined();
    expect(participationCommand("unplait off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("caper me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("caper me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("gambol me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gambol me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("frisk me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("frisk me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("caper me a text")).toBeUndefined();
    expect(calendarInviteRequest("caper me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("gambol me a text")).toBeUndefined();
    expect(calendarInviteRequest("gambol me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("frisk me a text")).toBeUndefined();
    expect(calendarInviteRequest("frisk me a calendar event")).toBeUndefined();
  });
});
