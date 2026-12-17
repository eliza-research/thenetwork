import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fend off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fend off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("stave off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stave off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("hold off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hold off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("fight off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fight off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("beat off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("beat off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("fend off my photos")).toBeUndefined();
    expect(participationCommand("stave off my photos")).toBeUndefined();
    expect(participationCommand("hold off my photos")).toBeUndefined();
    expect(participationCommand("fight off my photos")).toBeUndefined();
    expect(participationCommand("beat off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stagger me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stagger me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("dance me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dance me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("scoot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scoot me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("stagger me a text")).toBeUndefined();
    expect(calendarInviteRequest("stagger me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("dance me a text")).toBeUndefined();
    expect(calendarInviteRequest("dance me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("scoot me a text")).toBeUndefined();
    expect(calendarInviteRequest("scoot me a calendar event")).toBeUndefined();
  });
});
