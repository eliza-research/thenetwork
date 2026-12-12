import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite with a comma before please", () => {
  it('accepts a trailing ", please"', () => {
    expect(directInviteVouch("Invite my friend Alex, please")?.firstName).toBe(
      "Alex",
    );
  });
});
