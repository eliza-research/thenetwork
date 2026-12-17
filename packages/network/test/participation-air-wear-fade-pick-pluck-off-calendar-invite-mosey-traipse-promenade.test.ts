import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("air off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("air off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("wear off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wear off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("fade off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fade off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("pick off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pick off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("pluck off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pluck off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("air off my photos")).toBeUndefined();
    expect(participationCommand("wear off my photos")).toBeUndefined();
    expect(participationCommand("fade off my photos")).toBeUndefined();
    expect(participationCommand("pick off my photos")).toBeUndefined();
    expect(participationCommand("pluck off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("mosey me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("mosey me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("traipse me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("traipse me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("promenade me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("promenade me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("mosey me a text")).toBeUndefined();
    expect(calendarInviteRequest("mosey me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("traipse me a text")).toBeUndefined();
    expect(calendarInviteRequest("traipse me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("promenade me a text")).toBeUndefined();
    expect(calendarInviteRequest("promenade me a calendar event")).toBeUndefined();
  });
});
