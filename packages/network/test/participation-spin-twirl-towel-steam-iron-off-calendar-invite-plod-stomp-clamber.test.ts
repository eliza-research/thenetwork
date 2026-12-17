import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("spin off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("spin off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("twirl off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("twirl off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("towel off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("towel off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("steam off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("steam off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("iron off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("iron off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("spin off my photos")).toBeUndefined();
    expect(participationCommand("twirl off my photos")).toBeUndefined();
    expect(participationCommand("towel off my photos")).toBeUndefined();
    expect(participationCommand("steam off my photos")).toBeUndefined();
    expect(participationCommand("iron off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("plod me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("plod me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("stomp me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stomp me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("clamber me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("clamber me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("plod me a text")).toBeUndefined();
    expect(calendarInviteRequest("plod me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("stomp me a text")).toBeUndefined();
    expect(calendarInviteRequest("stomp me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("clamber me a text")).toBeUndefined();
    expect(calendarInviteRequest("clamber me a calendar event")).toBeUndefined();
  });
});
