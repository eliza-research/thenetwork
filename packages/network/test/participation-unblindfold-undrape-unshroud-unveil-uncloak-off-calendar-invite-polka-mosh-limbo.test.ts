import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unblindfold off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unblindfold off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("undrape off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("undrape off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unshroud off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unshroud off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unveil off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unveil off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncloak off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncloak off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unblindfold off my photos")).toBeUndefined();
    expect(participationCommand("undrape off my photos")).toBeUndefined();
    expect(participationCommand("unshroud off my photos")).toBeUndefined();
    expect(participationCommand("unveil off my photos")).toBeUndefined();
    expect(participationCommand("uncloak off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("polka me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("polka me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("mosh me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("mosh me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("limbo me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("limbo me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("polka me a text")).toBeUndefined();
    expect(calendarInviteRequest("polka me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("mosh me a text")).toBeUndefined();
    expect(calendarInviteRequest("mosh me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("limbo me a text")).toBeUndefined();
    expect(calendarInviteRequest("limbo me a calendar event")).toBeUndefined();
  });
});
