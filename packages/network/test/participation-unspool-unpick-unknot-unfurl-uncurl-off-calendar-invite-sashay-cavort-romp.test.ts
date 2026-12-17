import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unspool off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unspool off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unpick off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unpick off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unknot off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unknot off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unfurl off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unfurl off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncurl off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncurl off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unspool off my photos")).toBeUndefined();
    expect(participationCommand("unpick off my photos")).toBeUndefined();
    expect(participationCommand("unknot off my photos")).toBeUndefined();
    expect(participationCommand("unfurl off my photos")).toBeUndefined();
    expect(participationCommand("uncurl off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sashay me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sashay me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("cavort me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cavort me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("romp me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("romp me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("sashay me a text")).toBeUndefined();
    expect(calendarInviteRequest("sashay me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("cavort me a text")).toBeUndefined();
    expect(calendarInviteRequest("cavort me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("romp me a text")).toBeUndefined();
    expect(calendarInviteRequest("romp me a calendar event")).toBeUndefined();
  });
});
