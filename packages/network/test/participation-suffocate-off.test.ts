import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand suffocate off suggestions", () => {
  test("suffocate off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("suffocate off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("suffocate off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("suffocate off without a category opens nothing", () => {
    expect(participationCommand("suffocate off my photos")).toBeUndefined();
    expect(participationCommand("suffocate off sam")).toBeUndefined();
  });
});
