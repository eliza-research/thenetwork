import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-mum", () => {
  test("net-invite-mum", () => {
    expect(directInviteVouch("please invite my mum Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });
});
