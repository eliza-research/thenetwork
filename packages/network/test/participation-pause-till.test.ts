import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participation pause stated with till", () => {
  test("till names the same resume day as until", () => {
    expect(participationCommand("Pause till Monday")).toEqual({ kind: "mode", pause: true, untilWeekday: 0 });
    expect(participationCommand("Pause my matching till tomorrow")).toEqual({ kind: "mode", pause: true, untilTomorrow: true });
    expect(participationCommand("Take a break till Friday")).toEqual({ kind: "mode", pause: true, untilWeekday: 4 });
    expect(participationCommand("Pause texts 'til Monday")).toEqual({ kind: "mode", pause: true, untilWeekday: 0 });
  });

  test("the until forms that already worked read the same", () => {
    expect(participationCommand("Pause until Monday")).toEqual({ kind: "mode", pause: true, untilWeekday: 0 });
    expect(participationCommand("Pause matching until tomorrow")).toEqual({ kind: "mode", pause: true, untilTomorrow: true });
  });

  test("till with no day after it is still not a command", () => {
    expect(participationCommand("Pause till banana")).toBeUndefined();
    expect(participationCommand("Pause till")).toBeUndefined();
  });
});
