import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sever off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sever off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("cleave off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cleave off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("detach off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("detach off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unscrew off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unscrew off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unbolt off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbolt off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("sever off my photos")).toBeUndefined();
    expect(participationCommand("cleave off my photos")).toBeUndefined();
    expect(participationCommand("detach off my photos")).toBeUndefined();
    expect(participationCommand("unscrew off my photos")).toBeUndefined();
    expect(participationCommand("unbolt off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scuttle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scuttle me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("bolt me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bolt me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("speed me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("speed me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("scuttle me a text")).toBeUndefined();
    expect(calendarInviteRequest("scuttle me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("bolt me a text")).toBeUndefined();
    expect(calendarInviteRequest("bolt me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("speed me a text")).toBeUndefined();
    expect(calendarInviteRequest("speed me a calendar event")).toBeUndefined();
  });
});
