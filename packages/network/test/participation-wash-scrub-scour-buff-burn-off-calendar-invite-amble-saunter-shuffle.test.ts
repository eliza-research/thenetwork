import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wash off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wash off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("scrub off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scrub off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("scour off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scour off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("buff off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("buff off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("burn off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("burn off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("wash off my photos")).toBeUndefined();
    expect(participationCommand("scrub off my photos")).toBeUndefined();
    expect(participationCommand("scour off my photos")).toBeUndefined();
    expect(participationCommand("buff off my photos")).toBeUndefined();
    expect(participationCommand("burn off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("amble me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("amble me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("saunter me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("saunter me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("shuffle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shuffle me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("amble me a text")).toBeUndefined();
    expect(calendarInviteRequest("amble me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("saunter me a text")).toBeUndefined();
    expect(calendarInviteRequest("saunter me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("shuffle me a text")).toBeUndefined();
    expect(calendarInviteRequest("shuffle me a calendar event")).toBeUndefined();
  });
});
