import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbelt off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbelt off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unclench off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unclench off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unzipper off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unzipper off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unwire off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unwire off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unleash off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unleash off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unbelt off my photos")).toBeUndefined();
    expect(participationCommand("unclench off my photos")).toBeUndefined();
    expect(participationCommand("unzipper off my photos")).toBeUndefined();
    expect(participationCommand("unwire off my photos")).toBeUndefined();
    expect(participationCommand("unleash off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("surf me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("surf me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("boogie me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("boogie me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("groove me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("groove me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("surf me a text")).toBeUndefined();
    expect(calendarInviteRequest("surf me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("boogie me a text")).toBeUndefined();
    expect(calendarInviteRequest("boogie me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("groove me a text")).toBeUndefined();
    expect(calendarInviteRequest("groove me a calendar event")).toBeUndefined();
  });
});
