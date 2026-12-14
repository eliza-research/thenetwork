import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hide", () => {
  test("hide turns a category off like mute", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hide dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hide work suggestions")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hiding something else or a refusal is not a category command", () => {
    expect(participationCommand("hide my phone")).toBeUndefined();
    expect(participationCommand("don't hide dating suggestions")).toBeUndefined();
  });
});
