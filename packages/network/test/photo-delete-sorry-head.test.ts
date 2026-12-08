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

test("a sorry-headed delete-my-photos text deletes the photos", async () => {
  for (const body of ["sorry, delete my photos", "sorry, please delete all my photos", "sorry delete my photos", "Sorry, remove all my pictures", "sorry, erase my pics", "sorry, delete my photos please", "sorry, delete my photos, thanks"]) {
    const { intake: photoIntake, replies, deleted } = intake();
    expect(await photoIntake.deleteRequest("+15551234567", body, "ref-1")).toBe(true);
    expect(deleted()).toBe(1);
    expect(replies).toEqual(["I deleted your 2 photos and the private rating made from them."]);
  }
});

test("phrases that are not a direct delete stay unread", async () => {
  for (const body of [
    "sorry, don't delete my photos",
    "sorry for deleting my photos",
    "she said sorry, delete my photos",
    "sorry, delete my photos later",
    "sorry, delete my photos?",
    "sorry, delete photo 1",
    "sorry, delete my photo",
    "sorry sorry, delete my photos",
  ]) {
    const { intake: photoIntake, replies, deleted } = intake();
    expect(await photoIntake.deleteRequest("+15551234567", body, "ref-1")).toBe(false);
    expect(deleted()).toBe(0);
    expect(replies).toEqual([]);
  }
});
