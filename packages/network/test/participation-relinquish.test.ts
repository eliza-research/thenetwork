import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand relinquish suggestions", () => {
  test("relinquish reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("relinquish dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("relinquish work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("relinquish without a category opens nothing", () => {
    expect(participationCommand("relinquish my photos")).toBeUndefined();
    expect(participationCommand("relinquish sam")).toBeUndefined();
  });
});
