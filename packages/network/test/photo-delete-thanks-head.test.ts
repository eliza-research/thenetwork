import { expect, test } from "vitest";
import { PhotoIntake } from "../service/photoIntake.ts";

function intake() {
  const replies: string[] = [];
  let deleted = 0;
  const deps = {
    people: {},
    accounts: { personFor: async () => ({ id: "person-1" }) },
    photos: { deleteFor: async () => { deleted++; return 2; } },
    links: {},
    phoneKey: (e164: string) => e164,
    now: () => 0,
    fetchMedia: async () => undefined,
    reply: async (_e164: string, text: string) => { replies.push(text); },
  };
  return { intake: new PhotoIntake(deps as never), replies, deleted: () => deleted };
}

test("a thanks-headed delete-my-photos text deletes the photos", async () => {
  for (const body of ["thanks, delete my photos", "thank you, delete my photos", "thanks so much, remove all my pictures", "thx, delete my photos", "ty, delete my photos"]) {
    const { intake: photoIntake, replies, deleted } = intake();
    expect(await photoIntake.deleteRequest("+15551234567", body, "ref-1")).toBe(true);
    expect(deleted()).toBe(1);
    expect(replies).toEqual(["I deleted your 2 photos and the private rating made from them."]);
  }
});

test("phrases that are not a direct delete stay unread", async () => {
  for (const body of [
    "thanks for deleting my photos",
    "thanks, don't delete my photos",
    "she said thanks, delete my photos",
    "no thanks, delete my photos",
    "thanks, delete my photos later",
    "delete my photos?",
  ]) {
    const { intake: photoIntake, replies, deleted } = intake();
    expect(await photoIntake.deleteRequest("+15551234567", body, "ref-1")).toBe(false);
    expect(deleted()).toBe(0);
    expect(replies).toEqual([]);
  }
});
