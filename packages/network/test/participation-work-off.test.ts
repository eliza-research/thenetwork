import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand work off suggestions", () => {
  test("work off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("work off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("work off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("work off without a category opens nothing", () => {
    expect(participationCommand("work off my photos")).toBeUndefined();
    expect(participationCommand("work off sam")).toBeUndefined();
  });
});
