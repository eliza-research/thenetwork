import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsaddle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsaddle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unclamp off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unclamp off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncouple off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncouple off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unglue off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unglue off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("untape off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untape off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unsaddle off my photos")).toBeUndefined();
    expect(participationCommand("unclamp off my photos")).toBeUndefined();
    expect(participationCommand("uncouple off my photos")).toBeUndefined();
    expect(participationCommand("unglue off my photos")).toBeUndefined();
    expect(participationCommand("untape off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("curtsy me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("curtsy me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("tango me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tango me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("foxtrot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("foxtrot me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("curtsy me a text")).toBeUndefined();
    expect(calendarInviteRequest("curtsy me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("tango me a text")).toBeUndefined();
    expect(calendarInviteRequest("tango me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("foxtrot me a text")).toBeUndefined();
    expect(calendarInviteRequest("foxtrot me a calendar event")).toBeUndefined();
  });
});
