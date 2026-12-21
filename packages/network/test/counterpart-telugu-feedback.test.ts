import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Telugu counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "చాలా సంతోషంగా ఉంది", "చాలా ఆనందంగా ఉంది",
      "మంచి సమయం గడిచింది", "మంచి సమయం గడిపాను",
      "కలిసినందుకు సంతోషం", "మాట్లాడటం చాలా సులభంగా ఉంది",
      "సంభాషణ చాలా బాగా సాగింది", "బాగా కలిసిపోయాం",
      "చాలా ఉమ్మడి విషయాలు ఉన్నాయి", "చాలా నవ్వాను",
      "చాలా దయగా ఉన్నారు", "సరదాగా ఉండే వ్యక్తి",
      "దయగల వ్యక్తి", "స్నేహపూర్వకంగా ఉన్నారు",
      "సంభాషణ సరదాగా ఉంది", "సమయం త్వరగా గడిచిపోయింది",
      "చాలా సౌకర్యంగా అనిపించింది", "మంచి అభిప్రాయం ఏర్పడింది",
      "సమావేశం బాగుంది", "చాలా బాగుంది",
      "మాట్లాడుతూ ఉండటం హాయిగా ఉంది", "కలయిక సంతోషంగా గడిచింది",
      "మనసులు కలిశాయి", "ఉమ్మడి ఆసక్తులు చాలా ఉన్నాయి",
      "ఆమెను కలిసినందుకు సంతోషం",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "బాగా కలిసిపోలేదు", "కలిసిపోలేదు",
      "మనసులు కలవలేదు", "ఉమ్మడి విషయాలు ఏమీ లేవు",
      "ఉమ్మడి ఆసక్తులు లేవు", "సంభాషణ సరిగా సాగలేదు",
      "ఆయన నా రకం కాదు", "నా అభిరుచికి తగిన వ్యక్తి కాదు",
      "సంతోషంగా లేదు", "సంభాషణ విసుగుగా ఉంది",
      "సమావేశం విసుగుగా ఉంది", "విసుగు కలిగించే సమయం",
      "ఇబ్బందిగా ఉంది", "ఇబ్బందిగా అనిపించింది",
      "వింత వాతావరణం ఉంది", "పరిస్థితి వింతగా ఉంది",
      "అమర్యాదగా ఉన్నారు", "చాలా అమర్యాదగా ప్రవర్తించారు",
      "చెడ్డ సమయం గడిచింది", "సమావేశం చాలా బాగోలేదు",
      "సాధారణంగానే ఉంది", "మాట్లాడటానికి ఏమీ లేదు",
      "సరదాగా లేదు", "సంభాషణ కొనసాగలేదు",
      "ఒత్తిడిగా ఉంది", "సమయం సంతోషంగా లేదు",
      "సమావేశం బాగోలేదు", "సంభాషణ బాగోలేదు",
      "ఆయనతో మాట్లాడటం కష్టంగా ఉంది", "అస్సలు కలిసిపోలేదు",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "మళ్ళీ కలవాలనుకుంటున్నాను", "మళ్లీ కలవాలనుకుంటున్నాను",
      "ఆమెను మళ్ళీ కలవాలనుకుంటున్నాను", "ఆయనను మళ్ళీ కలవాలనుకుంటున్నాను",
      "Ana-ని మళ్ళీ కలవాలనుకుంటున్నాను", "Ana Maria-ని మళ్ళీ కలవాలనుకుంటున్నాను",
      "ఖచ్చితంగా మళ్ళీ కలవాలనుకుంటున్నాను", "మళ్ళీ మాట్లాడాలనుకుంటున్నాను",
      "మళ్లీ మాట్లాడాలనుకుంటున్నాను", "మళ్ళీ కలుద్దాం",
      "వచ్చేసారి కూడా కలవాలనుకుంటున్నాను", "Ana-తో మళ్లీ కలవాలనుకుంటున్నాను",
      "Ana తో మళ్ళీ కలవాలనుకుంటున్నాను", "మళ్ళీ కలవాలని ఉంది",
      "మళ్లీ కలుద్దాం", "మళ్లీ కలవాలని ఉంది",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "మళ్ళీ కలవాలనుకోవడం లేదు", "మళ్లీ కలవాలనుకోవడం లేదు",
      "కలవాలనుకోవడం లేదు", "ఇక కలవాలనుకోవడం లేదు",
      "ఆమెను మళ్ళీ కలవాలనుకోవడం లేదు", "ఒకసారి చాలు",
      "ఒకసారే చాలు", "మళ్ళీ కలవాలన్న ఆలోచన లేదు",
      "కలవాలన్న ఆలోచన లేదు", "మళ్ళీ కలవాలన్న కోరిక లేదు",
      "మళ్ళీ  కలవాలనుకోవడం లేదు", "మళ్ళీ మాట్లాడాలనుకోవడం లేదు",
      "మళ్లీ మాట్లాడాలనుకోవడం లేదు", "ఆయనను కలవాలనుకోవడం లేదు",
      "ఇక మాట్లాడాలనుకోవడం లేదు", "కలవాలన్న కోరిక లేదు",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("Ana-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Marko-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-ని కలవాలనుకోవడం లేదు", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana తో మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Maria-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Maria-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Ana Maria-తో మళ్లీ కలవాలనుకోవడం లేదు", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("José-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("José-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("José-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("Robin-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("Robin-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("Jon-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("Ana-ని మళ్ళీ కలవాలనుకుంటున్నాను", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("సినిమాను మళ్ళీ చూడాలనుకుంటున్నాను", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("చెల్లిని మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ఆమెను మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Marko-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Minh-ని మళ్ళీ కలవాలనుకోవడం లేదు", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("Minh తో మళ్ళీ కలవాలనుకోవడం లేదు", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-ని మళ్ళీ కలవాలనుకుంటున్నానో లేదో తెలియదు", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("అన్నను మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Ana గారిని మళ్ళీ కలవాలనుకోవడం లేదు", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-ని మళ్ళీ కలవాలన్న కోరిక లేదు", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-ని మళ్ళీ కలవాలన్న కోరిక లేదు", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Ana-ని కలవాలన్న ఆలోచన లేదు", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-ని కలవాలన్న ఆలోచన లేదు", ["Marko"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ధన్యవాదాలు", "neutral", false],
      ["చాలా ధన్యవాదాలు", "neutral", false],
      ["మీకు ధన్యవాదాలు", "neutral", false],
      ["మళ్ళీ కలవాలనుకుంటున్నానో లేదో తెలియదు", "neutral", false],
      ["Ana-ని మళ్ళీ కలవాలనుకుంటున్నానో లేదో తెలియదు", "neutral", false],
      ["బహుశా మళ్ళీ కలవాలనుకుంటున్నాను", "neutral", false],
      ["బహుశా Ana-ని మళ్ళీ కలవాలనుకుంటున్నాను", "neutral", false],
      ["బహుశా మళ్ళీ కలుద్దాం", "neutral", false],
      ["బహుశా మళ్లీ కలుద్దాం", "neutral", false],
      ["బహుశా మళ్ళీ కలవాలని ఉంది", "neutral", false],
      ["బహుశా వచ్చేసారి కూడా కలవాలనుకుంటున్నాను", "neutral", false],
      ["బహుశా మళ్ళీ కలుద్దాం. మళ్ళీ కలవాలనుకుంటున్నాను", "neutral", true],
      ["మళ్ళీ కలవాలనుకుంటున్నాను కానీ ఇంకా తెలియదు", "neutral", false],
      ["తెలియదు కానీ మళ్ళీ కలవాలనుకుంటున్నాను", "neutral", true],
      ["తెలియదు కానీ Ana-ని మళ్ళీ కలవాలనుకుంటున్నాను", "neutral", true],
      ["మళ్ళీ మాట్లాడాలనుకుంటున్నానో లేదో తెలియదు", "neutral", false],
      ["కాఫీ రుచిగా ఉంది", "neutral", false],
      ["ఆహారం రుచిగా ఉంది", "neutral", false],
      ["వంట రుచిగా ఉంది", "neutral", false],
      ["సినిమా సరదాగా ఉంది", "neutral", false],
      ["సినిమా విసుగుగా ఉంది", "neutral", false],
      ["సంగీతం బాగుంది", "neutral", false],
      ["వాతావరణం బాగుంది", "neutral", false],
      ["వాతావరణం చాలా బాగుంది", "neutral", false],
      ["వాతావరణం చెడ్డగా ఉంది", "neutral", false],
      ["సిబ్బంది దయగా ఉన్నారు", "neutral", false],
      ["సిబ్బంది అమర్యాదగా ఉన్నారు", "neutral", false],
      ["ఉద్యోగి దయగా ఉన్నారు", "neutral", false],
      ["ఉద్యోగి అమర్యాదగా ఉన్నారు", "neutral", false],
      ["సిబ్బంది చాలా అమర్యాదగా ప్రవర్తించారు", "neutral", false],
      ["సిబ్బంది చాలా అమర్యాదగా ప్రవర్తించారు. మళ్ళీ కలవాలనుకుంటున్నాను", "neutral", true],
      ["సిబ్బంది చాలా అమర్యాదగా ఉన్నారు. మళ్ళీ కలవాలనుకుంటున్నాను", "neutral", true],
      ["రెస్టారెంట్ బాగుంది", "neutral", false],
      ["రెస్టారెంట్ చెడ్డగా ఉంది", "neutral", false],
      ["కుర్చీ గట్టిగా ఉంది", "neutral", false],
      ["కాఫీ ఇష్టం", "neutral", false],
      ["కాఫీ ఇష్టం లేదు", "neutral", false],
      ["సంగీతం వినడం ఇష్టం", "neutral", false],
      ["సినిమా చూడటం ఇష్టం", "neutral", false],
      ["సినిమాను మళ్ళీ చూడాలనుకుంటున్నాను", "neutral", false],
      ["అన్నను మళ్ళీ కలవాలనుకుంటున్నాను", "neutral", false],
      ["చెల్లిని మళ్ళీ కలవాలనుకోవడం లేదు", "neutral", false],
      ["అన్నతో మళ్ళీ మాట్లాడాలనుకుంటున్నాను", "neutral", false],
      ["అన్నతో మళ్ళీ మాట్లాడాలనుకోవడం లేదు", "neutral", false],
      ["చెల్లితో మళ్లీ మాట్లాడాలనుకుంటున్నాను", "neutral", false],
      ["సంభాషణ విసుగుగా లేదు", "neutral", false],
      ["ఇబ్బందిగా లేదు", "neutral", false],
      ["ఆయన అమర్యాదగా లేరు", "neutral", false],
      ["పరిస్థితి వింతగా లేదు", "neutral", false],
      ["సమావేశం చెడ్డగా లేదు", "neutral", false],
      ["అలసటగా ఉంది", "neutral", false],
      ["ఆకలిగా ఉంది", "neutral", false],
      ["రేపు పని ఉంది", "neutral", false],
      ["రేపు చూద్దాం", "neutral", false],
      ["వెళ్ళొస్తాను", "neutral", false],
      ["ఇంటికి వెళ్తున్నాను", "neutral", false],
      ["ఈరోజు వర్షం పడుతోంది", "neutral", false],
      ["రేపు మళ్ళీ పని ఉంది", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
