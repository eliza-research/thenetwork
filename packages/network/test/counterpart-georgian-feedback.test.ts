import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Georgian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ძალიან კარგი იყო", "ძალიან მომეწონა",
      "ძალიან ვისიამოვნე", "კარგად გავატარე დრო",
      "სასიამოვნო იყო შენი გაცნობა", "ადვილი იყო ლაპარაკი",
      "საუბარი ძალიან კარგი იყო", "კარგად გავუგეთ ერთმანეთს",
      "ბევრი საერთო გვაქვს", "ბევრი ვიცინეთ",
      "ის ძალიან კეთილია", "ის ძალიან სასაცილოა",
      "თავს კომფორტულად ვგრძნობდი", "დრო სწრაფად გავიდა",
      "ძალიან შთამბეჭდავი იყო", "შეხვედრა ძალიან კარგი იყო",
      "ძალიან სასიამოვნო იყო", "საუბარი კარგად მიდიოდა",
      "კარგი ქიმია გვაქვს", "საერთო ინტერესები გვაქვს",
      "სასიამოვნო იყო მისი გაცნობა", "ძალიან კარგად ვგრძნობდი თავს",
      "ძალიან სახალისო იყო", "მიხარია რომ გაგიცანი",
      "ის ძალიან კარგი ადამიანია",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "საერთოდ ვერ გავუგეთ ერთმანეთს", "ერთმანეთს ვერ გავუგეთ",
      "ქიმია არ გვაქვს", "კარგი ქიმია არ გვაქვს",
      "საერთო არაფერი გვაქვს", "საერთო ინტერესები არ გვაქვს",
      "საუბარი კარგი არ იყო", "ის ჩემი ტიპი არ არის",
      "ჩემი ტიპი არ არის", "ჩემი სტილი არ არის",
      "საერთოდ არ მომეწონა", "საერთოდ არ ვისიამოვნე",
      "საუბარი მოსაწყენი იყო", "შეხვედრა მოსაწყენი იყო",
      "მოსაწყენი იყო", "თავს არაკომფორტულად ვგრძნობდი",
      "უცნაური ატმოსფერო იყო", "სიტუაცია უცნაური იყო",
      "ის არ არის თავაზიანი", "ის უხეშია",
      "ის ძალიან უხეშია", "შეხვედრა საშინელი იყო",
      "ასე რა", "სალაპარაკო არაფერი გვქონდა",
      "საუბარი არ მიდიოდა", "დაძაბული ვიყავი",
      "არ მომეწონა", "შეხვედრა კარგი არ იყო",
      "ძნელი იყო მასთან ლაპარაკი", "საუბარი ძალიან მოსაწყენი იყო",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "კიდევ მინდა შეხვედრა", "სიამოვნებით კიდევ შეგხვდები",
      "კიდევ მინდა შეგხვდე", "კიდევ მინდა მასთან შეხვედრა",
      "კიდევ მინდა Ana-სთან შეხვედრა", "კიდევ მინდა Ana Maria-სთან შეხვედრა",
      "ნამდვილად კიდევ მინდა შეხვედრა", "კიდევ მინდა საუბარი",
      "კიდევ მსურს შეხვედრა", "მოდი კიდევ შევხვდეთ",
      "შემდეგ ჯერზე სიამოვნებით შეგხვდები", "კიდევ მინდა შენთან შეხვედრა",
      "კიდევ მინდა Ana-სთან საუბარი", "მინდა კიდევ შეხვედრა",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "აღარ მინდა შეხვედრა", "არ მინდა კიდევ შეხვედრა",
      "აღარ მინდა შეგხვდე", "კიდევ შეხვედრა არ მინდა",
      "აღარ მინდა შენთან შეხვედრა", "ერთხელ საკმარისია",
      "ერთხელ საკმარისია ჩემთვის", "აღარ ვაპირებ შეხვედრას",
      "აღარ მინდა მასთან შეხვედრა", "აღარ მინდა  შეხვედრა",
      "აღარ მინდა საუბარი", "აღარ მინდა მასთან საუბარი",
      "არ მინდა კიდევ შეგხვდე", "აღარ მინდა მას შევხვდე",
      "არ ვფიქრობ რომ კიდევ შევხვდებით", "არ მინდა კიდევ საუბარი",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("აღარ მინდა Ana-სთან შეხვედრა", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Ana-სთან შეხვედრა", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("აღარ მინდა Marko-სთან შეხვედრა", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Ana-სთან", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Ana-სთან საუბარი", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Ana Maria-სთან შეხვედრა", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Ana Maria-სთან შეხვედრა", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("არ მინდა კიდევ Ana Maria-სთან შეხვედრა", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა José-სთან შეხვედრა", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა José-სთან შეხვედრა", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("აღარ მინდა José-სთან შეხვედრა", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Robin-სთან შეხვედრა", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Robin-სთან შეხვედრა", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("აღარ მინდა Jon-სთან შეხვედრა", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("კიდევ მინდა Ana-სთან შეხვედრა", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("კიდევ მინდა ფილმის ყურება", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("აღარ მინდა ჩემს ძმასთან შეხვედრა", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("აღარ მინდა შენთან შეხვედრა", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Marko-სთან შეხვედრა", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("აღარ მინდა Minh-სთან შეხვედრა", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მინდა Minh-სთან საუბარი", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("შეიძლება კიდევ მინდა Ana-სთან შეხვედრა", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("აღარ მინდა ჩემს დასთან შეხვედრა", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("აღარ მინდა ბატონ Ana-სთან შეხვედრა", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["მადლობა", "neutral", false],
      ["დიდი მადლობა", "neutral", false],
      ["დიდი მადლობა შენ", "neutral", false],
      ["შეიძლება კიდევ მინდა შეხვედრა", "neutral", false],
      ["შეიძლება კიდევ მსურს შეხვედრა", "neutral", false],
      ["შეიძლება სიამოვნებით კიდევ შეგხვდები", "neutral", false],
      ["შეიძლება კიდევ მინდა Ana-სთან შეხვედრა", "neutral", false],
      ["არ ვარ დარწმუნებული რომ კიდევ მინდა შეხვედრა", "neutral", false],
      ["არ ვარ დარწმუნებული კიდევ მინდა შეხვედრა", "neutral", false],
      ["არ ვარ დარწმუნებული რომ კიდევ მინდა Ana-სთან შეხვედრა", "neutral", false],
      ["კიდევ მინდა შეხვედრა მაგრამ არ ვარ დარწმუნებული", "neutral", false],
      ["არ ვარ დარწმუნებული მინდა თუ არა კიდევ საუბარი", "neutral", false],
      ["შეიძლება კიდევ შევხვდეთ", "neutral", false],
      ["არ ვარ დარწმუნებული მაგრამ კიდევ მინდა შეხვედრა", "neutral", true],
      ["არ ვარ დარწმუნებული მაგრამ კიდევ მინდა Ana-სთან შეხვედრა", "neutral", true],
      ["ყავა ძალიან კარგი იყო", "neutral", false],
      ["საჭმელი ძალიან კარგი იყო", "neutral", false],
      ["ფილმი ძალიან კარგი იყო", "neutral", false],
      ["ფილმი მოსაწყენი იყო", "neutral", false],
      ["მუსიკა ძალიან კარგი იყო", "neutral", false],
      ["ამინდი ძალიან კარგი იყო", "neutral", false],
      ["ამინდი საშინელი იყო", "neutral", false],
      ["მიმტანი ძალიან კეთილია", "neutral", false],
      ["მიმტანი უხეშია", "neutral", false],
      ["მიმტანი ძალიან უხეშია", "neutral", false],
      ["პერსონალი ძალიან კეთილია", "neutral", false],
      ["პერსონალი უხეშია", "neutral", false],
      ["რესტორანი ძალიან კარგი იყო", "neutral", false],
      ["რესტორანი საშინელი იყო", "neutral", false],
      ["სკამი ძალიან მყარი იყო", "neutral", false],
      ["მიყვარს ყავა", "neutral", false],
      ["არ მიყვარს ყავა", "neutral", false],
      ["მიყვარს მუსიკა", "neutral", false],
      ["მიყვარს მუსიკის მოსმენა", "neutral", false],
      ["მიყვარს ფილმის ყურება", "neutral", false],
      ["კიდევ მინდა ფილმის ყურება", "neutral", false],
      ["აღარ მინდა ჩემს ძმასთან შეხვედრა", "neutral", false],
      ["აღარ მინდა ჩემს დასთან შეხვედრა", "neutral", false],
      ["საუბარი მოსაწყენი არ იყო", "neutral", false],
      ["დაძაბული არ ვიყავი", "neutral", false],
      ["ის უხეში არ იყო", "neutral", false],
      ["სიტუაცია უცნაური არ იყო", "neutral", false],
      ["შეხვედრა საშინელი არ იყო", "neutral", false],
      ["დაღლილი ვარ", "neutral", false],
      ["მშია", "neutral", false],
      ["ხვალ სამსახური მაქვს", "neutral", false],
      ["ხვალ გნახავ", "neutral", false],
      ["სახლში მივდივარ", "neutral", false],
      ["დღეს წვიმს", "neutral", false],
      ["ხვალ კიდევ სამსახური მაქვს", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });

  test("a comma before the Georgian complement keeps the repeat hedged", () => {
    expect(feedbackOf("არ ვარ დარწმუნებული, რომ კიდევ მინდა შეხვედრა").again).toBe(false);
  });

  test("Georgian dislike of coffee leaves counterpart sentiment neutral", () => {
    expect(feedbackOf("ყავა საერთოდ არ მომეწონა").sentiment).toBe("neutral");
  });

  test("a მსურს refusal and a refusal governing კიდევ შევხვდეთ decline", () => {
    const decline = [
      "არ მსურს კიდევ შეხვედრა",
      "აღარ მსურს შეხვედრა",
      "არ მინდა, რომ კიდევ შევხვდეთ",
      "არ მინდა რომ კიდევ შევხვდეთ",
      "არ მსურს, რომ კიდევ შევხვდეთ",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
    expect(feedbackOf("მოდი კიდევ შევხვდეთ").again).toBe(true);
  });

  test("a named მსურს decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("აღარ მსურს Ana-სთან შეხვედრა", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("აღარ მსურს Ana-სთან შეხვედრა", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("არ მსურს კიდევ Ana-სთან შეხვედრა", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("არ მსურს კიდევ Ana-სთან შეხვედრა", ["Marko"])).toBe(false);
    expect(feedbackOf("აღარ მსურს Ana-სთან შეხვედრა").again).toBe(false);
  });

  test("object-first praise leaves counterpart sentiment neutral", () => {
    expect(feedbackOf("ყავა ძალიან მომეწონა").sentiment).toBe("neutral");
    expect(feedbackOf("ფილმი ძალიან მომეწონა").sentiment).toBe("neutral");
    expect(feedbackOf("ძალიან მომეწონა").sentiment).toBe("positive");
  });

  test("an object remark leaves a following meet-again clause intact", () => {
    const film = feedbackOf("ფილმი არ მომეწონა, მაგრამ კიდევ მინდა შეხვედრა");
    expect(film.sentiment).toBe("neutral");
    expect(film.again).toBe(true);
    const coffee = feedbackOf("ყავა ძალიან მომეწონა, მაგრამ კიდევ მინდა შეხვედრა");
    expect(coffee.sentiment).toBe("neutral");
    expect(coffee.again).toBe(true);
  });
});
