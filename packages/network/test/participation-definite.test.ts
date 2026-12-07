import { expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

test("a definite-article participation command reads as the member's own control", () => {
  expect(participationCommand("pause the matching")).toEqual({ kind: "mode", pause: true });
  expect(participationCommand("resume the matching")).toEqual({ kind: "mode", pause: false });
  expect(participationCommand("pause the matches")).toEqual({ kind: "mode", pause: true });
  expect(participationCommand("resume the introductions")).toEqual({ kind: "mode", pause: false });
  expect(participationCommand("pause the matching for a week")).toEqual({ kind: "mode", pause: true, durationDays: 7 });
  expect(participationCommand("pause the matching until Monday")).toEqual({ kind: "mode", pause: true, untilWeekday: 0 });
  expect(participationCommand("unpause the matching")).toEqual({ kind: "mode", pause: false });
  expect(participationCommand("unpause the matches")).toEqual({ kind: "mode", pause: false });
  expect(participationCommand("unpause the introductions")).toEqual({ kind: "mode", pause: false });
  expect(participationCommand("turn off the quiet hours")).toEqual({ kind: "quiet", hours: [0, 0] });
  expect(participationCommand("clear the quiet hours")).toEqual({ kind: "quiet", hours: [0, 0] });
  expect(participationCommand("set the quiet hours 10 pm to 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
  expect(participationCommand("the quiet hours 10 pm to 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
});

test("other-person and unchanged forms keep their reading", () => {
  expect(participationCommand("pause their matching")).toBeUndefined();
  expect(participationCommand("turn off their quiet hours")).toBeUndefined();
  expect(participationCommand("The quiet hours work for me.")).toBeUndefined();
  expect(participationCommand("the quiet hours")).toBeUndefined();
  expect(participationCommand("set the quiet hours")).toEqual({ kind: "quiet" });
  expect(participationCommand("pause matching")).toEqual({ kind: "mode", pause: true });
  expect(participationCommand("pause my matching")).toEqual({ kind: "mode", pause: true });
  expect(participationCommand("turn off quiet hours")).toEqual({ kind: "quiet", hours: [0, 0] });
});
