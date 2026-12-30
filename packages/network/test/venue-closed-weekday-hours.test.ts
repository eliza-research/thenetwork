import { describe, expect, it } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue closed regular hours", () => {
  it("does not read plural-weekday hours as closed", () => {
    expect(venueFeedbackOf("the place is closed on Mondays").venueClosed).toBe(false);
    expect(venueFeedbackOf("cafe closed Sundays, otherwise great").venueClosed).toBe(false);
    expect(venueFeedbackOf("the place is closed").venueClosed).toBe(true);
    expect(venueFeedbackOf("it's closed for renovations").venueClosed).toBe(true);
  });

  it("does not read every/each weekday hours as closed", () => {
    const monday = venueFeedbackOf("Great spot, though it's closed every Monday.");
    expect(monday.venueClosed).toBe(false);
    expect(monday.venueSentiment).toBe("liked");
    expect(venueFeedbackOf("the place is closed each Tuesday").venueClosed).toBe(false);
    expect(venueFeedbackOf("the place is closed on every weekend").venueClosed).toBe(false);
  });

  it("does not read every-other weekday hours as closed", () => {
    const monday = venueFeedbackOf("Great spot, though it's closed every other Monday.");
    expect(monday.venueClosed).toBe(false);
    expect(monday.venueSentiment).toBe("liked");
    expect(venueFeedbackOf("the place is closed on every other weekend").venueClosed).toBe(false);
    expect(venueFeedbackOf("closed every other Monday, and today it is closed too").venueClosed).toBe(true);
  });

  it("does not strip a schedule across a line break", () => {
    expect(venueFeedbackOf("permanently closed\nEvery Monday we used to go").venueClosed).toBe(true);
    expect(venueFeedbackOf("permanently closed\r\nEvery Monday we used to go").venueClosed).toBe(true);
    expect(venueFeedbackOf("permanently closed\non Mondays we used to go").venueClosed).toBe(true);
    expect(venueFeedbackOf("permanently closed on\nevery Monday we used to go").venueClosed).toBe(true);
    expect(venueFeedbackOf("permanently closed every\nMonday we used to go").venueClosed).toBe(true);
    expect(venueFeedbackOf("the place is closed\tevery\tMonday").venueClosed).toBe(false);
    expect(venueFeedbackOf("the place is closed\ton\tMondays").venueClosed).toBe(false);
    expect(venueFeedbackOf("closed every Monday.\nIt is closed today").venueClosed).toBe(true);
  });

  it("still reads a specific closure as closed", () => {
    expect(venueFeedbackOf("the place is closed today").venueClosed).toBe(true);
    expect(venueFeedbackOf("closed every Monday, and today it is closed too").venueClosed).toBe(true);
    expect(venueFeedbackOf("the place was closed on Monday").venueClosed).toBe(true);
  });
});
