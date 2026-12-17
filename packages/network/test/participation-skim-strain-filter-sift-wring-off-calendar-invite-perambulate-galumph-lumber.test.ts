import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("skim off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("skim off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("strain off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("strain off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("filter off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("filter off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("sift off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sift off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("wring off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wring off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("skim off my photos")).toBeUndefined();
    expect(participationCommand("strain off my photos")).toBeUndefined();
    expect(participationCommand("filter off my photos")).toBeUndefined();
    expect(participationCommand("sift off my photos")).toBeUndefined();
    expect(participationCommand("wring off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("perambulate me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("perambulate me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("galumph me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("galumph me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("lumber me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lumber me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("perambulate me a text")).toBeUndefined();
    expect(calendarInviteRequest("perambulate me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("galumph me a text")).toBeUndefined();
    expect(calendarInviteRequest("galumph me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("lumber me a text")).toBeUndefined();
    expect(calendarInviteRequest("lumber me a calendar event")).toBeUndefined();
  });
});
