import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge phrasing", () => {
  it("reads above as a minimum age without treating prices or temperatures as ages", () => {
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Ages 18 and above." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "21 years old and above." })).toBe(21);
    expect(listedEventMinimumAge({ title: "18 & above only" })).toBe(18);
    expect(listedEventMinimumAge({ title: "18 or above" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Tickets $18 and above" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Tickets $ 18 and above" })).toBe(0);
    expect(listedEventMinimumAge({ title: "18 degrees and above this weekend" })).toBe(0);
  });

  it("reads a minimum age stated with 'is'", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Minimum age is 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "The minimum age is 18 for entry." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Book club", description: "Minimum age: 18" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Minimum age is 18 years." })).toBe(18);
  });

  it("reads 'over the age of' as the stated minimum, like 'must be over'", () => {
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Guests must be over the age of 18." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Over the age of 21 only." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Above the age of 16 with a guardian." })).toBe(16);
  });

  it("does not read a count of people or things as an age", () => {
    expect(listedEventMinimumAge({ title: "Book club", description: "Over the age of 21 people attended last year." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Minimum age is 3 books for the reading list." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Saturday Park Run", description: "All-ages 5k along the river" })).toBe(0);
  });

  it("does not read a count after 'N+' as an age", () => {
    expect(listedEventMinimumAge({ title: "Community Dinner — 30+ tickets left" })).toBe(0);
    expect(listedEventMinimumAge({ title: "21 plus tickets left" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Craft Market — 50+ items for sale" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "25+ dollars at the door." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Charity gala", description: "50+ % of proceeds to charity." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Rooftop Jazz (21+)" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "21+ guests only." })).toBe(21);
  });

  it("keeps age restrictions next to ticket information in the same field", () => {
    expect(listedEventMinimumAge({ title: "Comedy 18+ Tickets available" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Admission restricted to ages 21+ tickets required" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Standup comedy 18 plus tickets only" })).toBe(18);
    expect(listedEventMinimumAge({ title: "Ages 21+ tickets left" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Minimum age: 21+ tickets left" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Age 21+ tickets remaining" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Nature talk 18+ tickets sold at the door" })).toBe(18);
    expect(listedEventMinimumAge({ title: "21 years old+ tickets left" })).toBe(21);
  });

  it("keeps a minimum age when ticket information follows in another field", () => {
    expect(listedEventMinimumAge({ title: "Rooftop Jazz 21+", description: "Tickets at the door." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop Jazz 18 plus", tags: ["tickets"] })).toBe(18);
    expect(listedEventMinimumAge({ title: "Comedy 18+\nTickets available" })).toBe(18);
  });

  it("reads 'strictly over N years old' as an age but not a duration in years", () => {
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Strictly over 21 years old only." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Strictly over 18 years of age." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Strictly over 21 years ago we opened." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Strictly over 18 years of experience required." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Strictly over 10 yrs experience." })).toBe(0);
  });

  it("reads an age limit, requirement or restriction as the stated minimum", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Age limit: 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "The age limit is 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "Age limit 21 years old." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Age restriction: 21 years." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Age requirement is 18." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Age limit of 21 to enter." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Minimum age of 21." })).toBe(21);
  });

  it("reads a bare 'over N' event as the stated minimum", () => {
    expect(listedEventMinimumAge({ title: "Over 21 party" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Over 21 event" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Over 21 mixer" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Over 21 social" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "An over 21 gathering." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Over 21 celebration" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Over 21 party tonight" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Over 18 festival" })).toBe(18);
  });

  it("does not read a count after bare 'over N' as an age", () => {
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 21 vendors at the market." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 21 minutes from downtown." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 21 songs on the playlist." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 21 tickets left." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 21 people attended." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 21 tables available." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Over 21 years ago we opened." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 100 festival stalls at the fair." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 21 night markets in the city." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 50 dance classes this spring." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 30 event partners joined." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 20 party games on the shelf." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over 100 social posts this week." })).toBe(0);
  });

  it("does not read a count after an age limit as an age", () => {
    expect(listedEventMinimumAge({ title: "Book club", description: "Age limit 21 people attended." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Age limit: 21 tickets available." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Age limit is 21 minutes from downtown." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "Age requirement: 21 years of experience." })).toBe(0);
  });
});
