import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rub off suggestions", () => {
  test("rub off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rub off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rub off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("rub off without a category opens nothing", () => {
    expect(participationCommand("rub off my photos")).toBeUndefined();
    expect(participationCommand("rub off sam")).toBeUndefined();
  });
});
