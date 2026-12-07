import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participation command with a polite head", () => {
  test("a please or thanks head is still the command", () => {
    expect(participationCommand("Please, pause matching")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("thanks, resume matching")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("Thank you, quiet hours off")).toEqual({ kind: "quiet", hours: [0, 0] });
    expect(participationCommand("please turn off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
  });

  test("short polite forms read the same", () => {
    expect(participationCommand("pls pause matching")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("thx, pause matching")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("pause matching pls")).toEqual({ kind: "mode", pause: true });
  });

  test("a courtesy head without a comma still reaches the clock-bounded command", () => {
    expect(participationCommand("Thank you don't text me after 10pm")).toEqual({ kind: "quiet", start: 22 });
    expect(participationCommand("thx don't text me after 10pm")).toEqual({ kind: "quiet", start: 22 });
  });

  test("the forms that already worked read the same", () => {
    expect(participationCommand("pause matching")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("please pause matching")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("Pause matching, thanks!")).toEqual({ kind: "mode", pause: true });
  });

  test("quoted, hypothetical and third-person forms are still not a command", () => {
    expect(participationCommand("she said please, pause matching")).toBeUndefined();
    expect(participationCommand("if I say please, pause matching")).toBeUndefined();
    expect(participationCommand("thanks, she paused matching")).toBeUndefined();
    expect(participationCommand("no thanks")).toBeUndefined();
    expect(participationCommand("Thank you don't text me after 10pm?")).toBeUndefined();
    expect(participationCommand("\"Thank you don't text me after 10pm\"")).toBeUndefined();
  });
});
