import { describe, expect, test } from "vitest";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("calendarInviteRequest parcel me a", () => {
  test("parcel me a calendar invite gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("parcel me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("parcel me the calendar invite for my meeting")).toEqual({});
  });

  test("parcel me something else is not an invite ask", () => {
    expect(calendarInviteRequest("parcel me a text")).toBeUndefined();
    expect(calendarInviteRequest("parcel me a calendar event")).toBeUndefined();
  });
});
