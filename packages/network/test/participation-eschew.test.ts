import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand eschew suggestions", () => {
  test("eschew reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("eschew dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("eschew work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("eschew without a category opens nothing", () => {
    expect(participationCommand("eschew my photos")).toBeUndefined();
    expect(participationCommand("eschew sam")).toBeUndefined();
  });
});
