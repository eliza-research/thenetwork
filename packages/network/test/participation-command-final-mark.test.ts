import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participation command with a final mark", () => {
  test("a spaced final period or exclamation mark is still the command", () => {
    expect(participationCommand("Quiet hours off .")).toEqual({ kind: "quiet", hours: [0, 0] });
    expect(participationCommand("Pause my matching .")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("Resume matching !")).toEqual({ kind: "mode", pause: false });
  });

  test("one mark before a closing please or thanks is still the command", () => {
    expect(participationCommand("Quiet hours off. Thanks!")).toEqual({ kind: "quiet", hours: [0, 0] });
    expect(participationCommand("Pause matching. Thanks")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("Turn off quiet hours! Thank you so much.")).toEqual({ kind: "quiet", hours: [0, 0] });
    expect(participationCommand("No more dating suggestions. Please")).toEqual({ kind: "category", category: "romance", enable: false });
  });

  test("the forms that already worked read the same", () => {
    expect(participationCommand("Quiet hours off")).toEqual({ kind: "quiet", hours: [0, 0] });
    expect(participationCommand("Quiet hours off.")).toEqual({ kind: "quiet", hours: [0, 0] });
    expect(participationCommand("Pause matching, thanks!")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("Quiet hours 10 pm to 8 am.")).toEqual({ kind: "quiet", hours: [22, 8] });
  });

  test("two marks, a question or extra words are still not a command", () => {
    expect(participationCommand("Pause matching!!")).toBeUndefined();
    expect(participationCommand("Pause matching!! Thanks")).toBeUndefined();
    expect(participationCommand("Pause matching? Thanks")).toBeUndefined();
    expect(participationCommand("She said pause matching. Thanks")).toBeUndefined();
    expect(participationCommand("no thanks.")).toBeUndefined();
  });
});
