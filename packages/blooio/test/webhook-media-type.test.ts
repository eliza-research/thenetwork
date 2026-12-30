import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

const message = (attachments: unknown[], text = "hi") => parseBlooioWebhook(JSON.stringify({
  id: "evt_1", type: "message.received", created_at: 1_760_000_000_000,
  data: { message_id: "msg_1", sender: "+12125550101", text, attachments },
}), 1_760_000_000_000);

describe("parseBlooioWebhook attachment media_type", () => {
  test("a video, voice note or document is not photo media", () => {
    const ev = message([
      { url: "https://media.blooio.com/clip.mp4", media_type: "video/mp4", size: 4_000_000 },
      { url: "https://media.blooio.com/note.ogg", media_type: "audio/ogg", size: 40_000 },
      { url: "https://media.blooio.com/doc.pdf", media_type: "application/pdf", size: 90_000 },
      { url: "https://media.blooio.com/card.vcf", media_type: "text/vcard", size: 400 },
      { url: "https://media.blooio.com/photo.jpg", media_type: "image/jpeg", size: 200_000 },
    ]);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") {
      expect(ev.mediaUrls).toEqual(["https://media.blooio.com/photo.jpg"]);
    }
  });

  test("image types the intake cannot store still arrive, so the sender gets guidance", () => {
    const ev = message([
      { url: "https://media.blooio.com/photo.heic", media_type: "image/heic" },
      { url: "https://media.blooio.com/anim.gif", media_type: "IMAGE/GIF; charset=binary" },
    ]);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") {
      expect(ev.mediaUrls).toEqual([
        "https://media.blooio.com/photo.heic",
        "https://media.blooio.com/anim.gif",
      ]);
    }
  });

  test("attachments with no usable type keep the old behaviour", () => {
    const ev = message([
      "https://media.blooio.com/legacy.jpg",
      { url: "https://media.blooio.com/untyped.jpg" },
      { url: "https://media.blooio.com/generic.bin", media_type: "application/octet-stream" },
      { url: "https://media.blooio.com/odd.jpg", media_type: 42 },
    ]);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") {
      expect(ev.mediaUrls).toEqual([
        "https://media.blooio.com/legacy.jpg",
        "https://media.blooio.com/untyped.jpg",
        "https://media.blooio.com/generic.bin",
        "https://media.blooio.com/odd.jpg",
      ]);
    }
  });

  test("a lone voice note with no text is not a photo message", () => {
    const ev = message([
      { url: "https://media.blooio.com/note.ogg", media_type: "audio/ogg", size: 40_000 },
    ], "");
    expect(ev.kind).toBe("ignored");
  });
});
