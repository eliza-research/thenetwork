import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand silence", () => {
  test("silence turns a category off like mute", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("silence dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("silence work suggestions")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("silencing something else or a refusal is not a category command", () => {
    expect(participationCommand("silence my phone")).toBeUndefined();
    expect(participationCommand("don't silence dating suggestions")).toBeUndefined();
  });
});
