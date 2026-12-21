import { describe, expect, test } from "vitest";
import { classify, extractProfile } from "../src/classify.ts";
import { Mini } from "./mini.ts";

describe("Photo plans and introductions", () => {
  test.each([
    "can you plan a 45 minute photo walk before dinner? i just have my phone and i'm bored of the usual shots",
    "How about a photo walk?",
    "Can you put together a photo walk route?",
    "I love street photography.",
    "I enjoy photo walks with friends.",
    "I love street photography. Please don’t find me a buddy.",
    "I am not looking for a photo walk buddy.",
    "I take photos with other people every week.",
    "I like street photography. Do not introduce me to someone.",
    "I love my photography group.",
    "I like photo walks.",
    "I'm looking for a solo photo walk before dinner.",
    "Find me a route for a photo walk by myself.",
    "What are some street photography ideas?",
    "How can I take photos with my phone?",
    "I want a photo walk alone, not a group.",
    "I don't want to meet people for street photography.",
    "Love to shoot photos with natural light.",
    "How do I take photos with people in the background?",
  ])("does not open an introduction for %s", body => {
    const response = classify(body);
    expect(response.kind).not.toBe("people_request");
    expect(response.desireId).toBeUndefined();
    expect(extractProfile(body).desireIds).not.toContain("photo_walks");
  });

  test.each([
    "Find me someone for a photo walk.",
    "Can you introduce me to someone for street photography?",
    "Anyone up for a photo walk?",
    "Can you find me a photo walk buddy?",
    "Does anyone want to join my photo walk?",
    "I want a photography walk with other people.",
    "Looking for a photo crew.",
    "Who wants to take photos with me?",
    "I would love to go on a photo walk with friends.",
    "Any photo meetups?",
    "Looking for people to shoot street photography with.",
    "Hoping to find a photography walk group.",
    "Want someone to take photos with on walks.",
    "Anyone into street photography want to explore together?",
    "I like street photography. Looking for a buddy to join me.",
  ])("keeps a social request for %s", body => {
    expect(classify(body)).toMatchObject({ kind: "people_request", desireId: "photo_walks" });
  });

  test.each(["I want to go on photo walks", "I’d love to do photowalks in Brooklyn"])("a recurring activity does not start a search for %s", text => {
    expect(extractProfile(text).desireIds).toContain("photo_walks");
    expect(classify(text).kind).not.toBe("people_request");
    expect(classify(text).desireId).toBeUndefined();
  });

  test("a member can enjoy photo walks without asking for an introduction", async () => {
    const w = new Mini([{ id: "maya", name: "Maya", age: 30 }]);
    await w.say("maya", "hi!");
    const mark = w.mark();
    await w.say("maya", "I want to go on photo walks.");
    await w.say("maya", "Weekend mornings.");
    await w.say("maya", "One-on-one is good.");
    const learned = w.net.member("maya").learned;
    expect(learned.interests.has("photography")).toBe(true);
    expect(learned.desires.has("photo_walks")).toBe(false);
    expect(w.net.exportState().opps).toHaveLength(0);
    expect(w.to("maya", mark).some(s => s.meta.type === "probe")).toBe(false);
  });

  test("keeps explicit profile interests distinct from a new search", () => {
    expect(extractProfile("I love street photography.").interests).toContain("photography");
    expect(extractProfile("go on photo walks").desireIds).toContain("photo_walks");
    expect(classify("Report Alex from the photo walk").kind).toBe("report");
    expect(classify("Block Alex, the photo walk organizer").kind).toBe("block");
  });
});
