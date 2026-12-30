import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("unpause with a matches or introductions object", () => {
  test("unpause reads the same objects pause and resume read", () => {
    expect(participationCommand("unpause my matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unpause matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unpause my introductions")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unpause introductions")).toEqual({ kind: "mode", pause: false });
  });

  test("the forms that already worked read the same", () => {
    expect(participationCommand("unpause")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unpause me")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unpause my matching")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("pause my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
  });

  test("other objects are still not a command", () => {
    expect(participationCommand("unpause my listing")).toBeUndefined();
    expect(participationCommand("unpause my matches please now")).toBeUndefined();
  });
});
