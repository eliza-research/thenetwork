import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chew off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chew off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("gnaw off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("gnaw off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("blow off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blow off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("hose off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hose off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("rinse off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rinse off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("chew off my photos")).toBeUndefined();
    expect(participationCommand("gnaw off my photos")).toBeUndefined();
    expect(participationCommand("blow off my photos")).toBeUndefined();
    expect(participationCommand("hose off my photos")).toBeUndefined();
    expect(participationCommand("rinse off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jog me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jog me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("cruise me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cruise me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("hike me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hike me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("jog me a text")).toBeUndefined();
    expect(calendarInviteRequest("jog me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("cruise me a text")).toBeUndefined();
    expect(calendarInviteRequest("cruise me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("hike me a text")).toBeUndefined();
    expect(calendarInviteRequest("hike me a calendar event")).toBeUndefined();
  });
});
