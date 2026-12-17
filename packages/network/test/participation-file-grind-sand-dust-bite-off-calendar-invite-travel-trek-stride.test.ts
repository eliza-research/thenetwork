import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("file off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("file off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("grind off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("grind off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("sand off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sand off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("dust off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dust off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("bite off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bite off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("file off my photos")).toBeUndefined();
    expect(participationCommand("grind off my photos")).toBeUndefined();
    expect(participationCommand("sand off my photos")).toBeUndefined();
    expect(participationCommand("dust off my photos")).toBeUndefined();
    expect(participationCommand("bite off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("travel me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("travel me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("trek me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("trek me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("stride me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stride me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("travel me a text")).toBeUndefined();
    expect(calendarInviteRequest("travel me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("trek me a text")).toBeUndefined();
    expect(calendarInviteRequest("trek me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("stride me a text")).toBeUndefined();
    expect(calendarInviteRequest("stride me a calendar event")).toBeUndefined();
  });
});
