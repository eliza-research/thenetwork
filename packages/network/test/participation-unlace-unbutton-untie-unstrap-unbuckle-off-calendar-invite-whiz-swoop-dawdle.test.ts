import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unlace off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unlace off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unbutton off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbutton off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("untie off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untie off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unstrap off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unstrap off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unbuckle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbuckle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unlace off my photos")).toBeUndefined();
    expect(participationCommand("unbutton off my photos")).toBeUndefined();
    expect(participationCommand("untie off my photos")).toBeUndefined();
    expect(participationCommand("unstrap off my photos")).toBeUndefined();
    expect(participationCommand("unbuckle off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whiz me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("whiz me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("swoop me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("swoop me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("dawdle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dawdle me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("whiz me a text")).toBeUndefined();
    expect(calendarInviteRequest("whiz me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("swoop me a text")).toBeUndefined();
    expect(calendarInviteRequest("swoop me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("dawdle me a text")).toBeUndefined();
    expect(calendarInviteRequest("dawdle me a calendar event")).toBeUndefined();
  });
});
