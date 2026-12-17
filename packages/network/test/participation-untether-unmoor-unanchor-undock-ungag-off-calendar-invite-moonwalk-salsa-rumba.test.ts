import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untether off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untether off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unmoor off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unmoor off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unanchor off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unanchor off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("undock off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("undock off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("ungag off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ungag off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("untether off my photos")).toBeUndefined();
    expect(participationCommand("unmoor off my photos")).toBeUndefined();
    expect(participationCommand("unanchor off my photos")).toBeUndefined();
    expect(participationCommand("undock off my photos")).toBeUndefined();
    expect(participationCommand("ungag off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("moonwalk me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("moonwalk me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("salsa me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("salsa me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("rumba me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("rumba me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("moonwalk me a text")).toBeUndefined();
    expect(calendarInviteRequest("moonwalk me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("salsa me a text")).toBeUndefined();
    expect(calendarInviteRequest("salsa me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("rumba me a text")).toBeUndefined();
    expect(calendarInviteRequest("rumba me a calendar event")).toBeUndefined();
  });
});
