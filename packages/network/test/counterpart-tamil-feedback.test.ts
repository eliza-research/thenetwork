import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Tamil counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "மிகவும் மகிழ்ச்சியாக இருந்தது", "ரொம்ப சந்தோஷமாக இருந்தது",
      "நல்ல நேரமாக இருந்தது", "நல்ல நேரம் கழிந்தது",
      "சந்தித்ததில் மகிழ்ச்சி", "பேசுவது எளிதாக இருந்தது",
      "உரையாடல் நன்றாக இருந்தது", "நன்றாகப் பொருந்தினோம்",
      "நிறைய பொதுவான விஷயங்கள் இருந்தன", "நிறைய சிரித்தேன்",
      "மிகவும் அன்பாக இருந்தார்", "வேடிக்கையான நபராக இருந்தார்",
      "அன்பான நபராக இருந்தார்", "நட்பாக இருந்தார்",
      "உரையாடல் மகிழ்ச்சியாக இருந்தது", "நேரம் விரைவாகக் கழிந்தது",
      "மிகவும் வசதியாக உணர்ந்தேன்", "நல்ல எண்ணம் ஏற்பட்டது",
      "சந்திப்பு நன்றாக இருந்தது", "ரொம்ப நன்றாக இருந்தது",
      "பேசிக்கொண்டிருப்பது சுகமாக இருந்தது", "சந்திப்பு மகிழ்ச்சியாக இருந்தது",
      "மனம் ஒத்துப்போனது", "பொதுவான ஆர்வங்கள் நிறைய இருந்தன",
      "அவரைச் சந்தித்ததில் மகிழ்ச்சி",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "நன்றாகப் பொருந்தவில்லை", "பொருந்தவில்லை",
      "எந்தப் பொருத்தமும் இல்லை", "பொதுவான விஷயங்கள் எதுவும் இல்லை",
      "பொதுவான ஆர்வங்கள் இல்லை", "உரையாடல் சரியாக அமையவில்லை",
      "அவர் என் வகை அல்ல", "என் ரசனைக்கு ஏற்றவர் அல்ல",
      "மகிழ்ச்சியாக இல்லை", "உரையாடல் சலிப்பாக இருந்தது",
      "சந்திப்பு சலிப்பாக இருந்தது", "சலிப்பான நேரமாக இருந்தது",
      "சங்கடமாக இருந்தது", "சங்கடமாக உணர்ந்தேன்",
      "விசித்திரமான சூழல் இருந்தது", "சூழல் விசித்திரமாக இருந்தது",
      "மரியாதையற்றவராக இருந்தார்", "மிகவும் மரியாதையற்ற முறையில் நடந்துகொண்டார்",
      "மோசமான நேரமாக இருந்தது", "சந்திப்பு மிகவும் மோசமாக இருந்தது",
      "ஒரு மாதிரியாக இருந்தது", "பேச எதுவும் இல்லை",
      "வேடிக்கையாக இல்லை", "உரையாடல் தொடரவில்லை",
      "பதற்றமாக இருந்தது", "நேரம் மகிழ்ச்சியாக இல்லை",
      "சந்திப்பு நன்றாக இல்லை", "உரையாடல் நன்றாக இல்லை",
      "அவருடன் பேசுவது கடினமாக இருந்தது", "மனம் ஒத்துப்போகவில்லை",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "மீண்டும் சந்திக்க விரும்புகிறேன்", "மறுபடியும் சந்திக்க விரும்புகிறேன்",
      "அவளை மீண்டும் சந்திக்க விரும்புகிறேன்", "அவரை மீண்டும் சந்திக்க விரும்புகிறேன்",
      "Ana-வை மீண்டும் சந்திக்க விரும்புகிறேன்", "Ana Maria-வை மீண்டும் சந்திக்க விரும்புகிறேன்",
      "கண்டிப்பாக மீண்டும் சந்திக்க விரும்புகிறேன்", "மீண்டும் பேச விரும்புகிறேன்",
      "மறுபடியும் பேச விரும்புகிறேன்", "மீண்டும் சந்திப்போம்",
      "அடுத்த முறையும் சந்திக்க விரும்புகிறேன்", "Ana-உடன் மறுபடியும் சந்திக்க விரும்புகிறேன்",
      "Ana உடன் மீண்டும் சந்திக்க விரும்புகிறேன்", "மீண்டும் சந்திக்க விருப்பம் இருக்கிறது",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "மீண்டும் சந்திக்க விரும்பவில்லை", "மறுபடியும் சந்திக்க விரும்பவில்லை",
      "சந்திக்க விரும்பவில்லை", "இனி சந்திக்க விரும்பவில்லை",
      "அவளை மீண்டும் சந்திக்க விரும்பவில்லை", "ஒரு முறை போதும்",
      "ஒரு முறையே போதும்", "மீண்டும் சந்திக்கும் எண்ணம் இல்லை",
      "சந்திக்கும் எண்ணம் இல்லை", "மீண்டும் சந்திக்க விருப்பம் இல்லை",
      "மீண்டும்  சந்திக்க விரும்பவில்லை", "மீண்டும் பேச விரும்பவில்லை",
      "மறுபடியும் பேச விரும்பவில்லை", "அவரை சந்திக்க விரும்பவில்லை",
      "இனி பேச விரும்பவில்லை", "சந்திக்க விருப்பம் இல்லை",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("Ana-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Marko-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-வை சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana உடன் மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Maria-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Maria-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Ana Maria-உடன் மறுபடியும் சந்திக்க விரும்பவில்லை", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("José-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("José-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("José-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("Robin-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("Robin-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("Jon-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("Ana-வை மீண்டும் சந்திக்க விரும்புகிறேன்", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("திரைப்படத்தை மீண்டும் பார்க்க விரும்புகிறேன்", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("தங்கையை மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("அவளை மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Marko-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Minh-வை மீண்டும் சந்திக்க விரும்பவில்லை", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("Minh உடன் மீண்டும் சந்திக்க விரும்பவில்லை", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-வை மீண்டும் சந்திக்க விரும்புகிறேனா என்று தெரியவில்லை", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("அண்ணனை மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Ana அவர்களை மீண்டும் சந்திக்க விரும்பவில்லை", ["Ana"])).toBe(true);
    // The two intention/desire endings keep the name too, so
    // the fallback never declines a different counterpart.
    expect(againDeclineForCounterpart("Ana-வை மீண்டும் சந்திக்கும் எண்ணம் இல்லை", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-வை மீண்டும் சந்திக்கும் எண்ணம் இல்லை", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Ana-வை சந்திக்கும் எண்ணம் இல்லை", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-வை மீண்டும் சந்திக்க விருப்பம் இல்லை", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana-வை மீண்டும் சந்திக்க விருப்பம் இல்லை", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Ana-வை சந்திக்க விருப்பம் இல்லை", ["Marko"])).toBe(false);
    // Mixed script: a romanized name with a Tamil-script cue
    // scopes the same way, even after English text.
    expect(againDeclineForCounterpart("Sorry, Ana-வை மீண்டும் சந்திக்கும் எண்ணம் இல்லை", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Sorry, Ana-வை மீண்டும் சந்திக்கும் எண்ணம் இல்லை", ["Marko"])).toBe(false);
    expect(feedbackOf("Ana-வை மீண்டும் சந்திக்கும் எண்ணம் இல்லை").again).toBe(false);
    expect(feedbackOf("Ana-வை மீண்டும் சந்திக்க விருப்பம் இல்லை").again).toBe(false);
    expect(againDeclineForCounterpart("தங்கையுடன் மீண்டும் பேச விரும்பவில்லை", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("அண்ணனை மீண்டும் சந்திக்கும் எண்ணம் இல்லை", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["நன்றி", "neutral", false],
      ["மிக்க நன்றி", "neutral", false],
      ["ரொம்ப நன்றி", "neutral", false],
      ["மீண்டும் சந்திக்க விரும்புகிறேனா என்று தெரியவில்லை", "neutral", false],
      ["Ana-வை மீண்டும் சந்திக்க விரும்புகிறேனா என்று தெரியவில்லை", "neutral", false],
      ["ஒருவேளை மீண்டும் சந்திக்க விரும்புகிறேன்", "neutral", false],
      ["ஒருவேளை Ana-வை மீண்டும் சந்திக்க விரும்புகிறேன்", "neutral", false],
      ["ஒருவேளை மீண்டும் சந்திப்போம்", "neutral", false],
      ["ஒருவேளை மீண்டும் சந்திக்க விருப்பம் இருக்கிறது", "neutral", false],
      ["ஒருவேளை அடுத்த முறையும் சந்திக்க விரும்புகிறேன்", "neutral", false],
      ["ஒருவேளை மீண்டும் சந்திப்போம். மீண்டும் சந்திக்க விரும்புகிறேன்", "neutral", true],
      ["அண்ணனுடன் மீண்டும் பேச விரும்புகிறேன்", "neutral", false],
      ["அக்காவுடன் மீண்டும் பேச விரும்புகிறேன்", "neutral", false],
      ["தங்கையுடன் மீண்டும் பேச விரும்பவில்லை", "neutral", false],
      ["அண்ணனை மீண்டும் சந்திக்கும் எண்ணம் இல்லை", "neutral", false],
      ["meendum sandhikka virumbugiren", "neutral", false],
      ["மகிழ்ச்சியான பாடல் கேட்டேன்", "neutral", false],
      ["நாளை சந்திப்புகள் இருக்கின்றன", "neutral", false],
      ["சாப்பிட விரும்புகிறேன்", "neutral", false],
      ["மீண்டும் சந்திக்க விரும்புகிறேன் ஆனால் இன்னும் தெரியவில்லை", "neutral", false],
      ["தெரியவில்லை ஆனால் மீண்டும் சந்திக்க விரும்புகிறேன்", "neutral", true],
      ["தெரியவில்லை ஆனால் Ana-வை மீண்டும் சந்திக்க விரும்புகிறேன்", "neutral", true],
      ["மீண்டும் பேச விரும்புகிறேனா என்று தெரியவில்லை", "neutral", false],
      ["காபி சுவையாக இருந்தது", "neutral", false],
      ["உணவு சுவையாக இருந்தது", "neutral", false],
      ["சமையல் சுவையாக இருந்தது", "neutral", false],
      ["திரைப்படம் வேடிக்கையாக இருந்தது", "neutral", false],
      ["திரைப்படம் சலிப்பாக இருந்தது", "neutral", false],
      ["இசை நன்றாக இருந்தது", "neutral", false],
      ["வானிலை நன்றாக இருந்தது", "neutral", false],
      ["வானிலை மோசமாக இருந்தது", "neutral", false],
      ["பணியாளர் அன்பாக இருந்தார்", "neutral", false],
      ["பணியாளர் மரியாதையற்றவராக இருந்தார்", "neutral", false],
      ["பணியாளர் மிகவும் மரியாதையற்ற முறையில் நடந்துகொண்டார்", "neutral", false],
      ["ஊழியர் அன்பாக இருந்தார்", "neutral", false],
      ["ஊழியர் மரியாதையற்றவராக இருந்தார்", "neutral", false],
      ["ஊழியர் மிகவும் மரியாதையற்ற முறையில் நடந்துகொண்டார்", "neutral", false],
      ["உணவகம் நன்றாக இருந்தது", "neutral", false],
      ["உணவகம் மோசமாக இருந்தது", "neutral", false],
      ["நாற்காலி கடினமாக இருந்தது", "neutral", false],
      ["காபி பிடிக்கும்", "neutral", false],
      ["காபி பிடிக்காது", "neutral", false],
      ["இசை கேட்பது பிடிக்கும்", "neutral", false],
      ["திரைப்படம் பார்ப்பது பிடிக்கும்", "neutral", false],
      ["திரைப்படத்தை மீண்டும் பார்க்க விரும்புகிறேன்", "neutral", false],
      ["அண்ணனை மீண்டும் சந்திக்க விரும்புகிறேன்", "neutral", false],
      ["தங்கையை மீண்டும் சந்திக்க விரும்பவில்லை", "neutral", false],
      ["உரையாடல் சலிப்பாக இல்லை", "neutral", false],
      ["சங்கடமாக இல்லை", "neutral", false],
      ["அவர் மரியாதையற்றவர் அல்ல", "neutral", false],
      ["சூழல் விசித்திரமாக இல்லை", "neutral", false],
      ["சந்திப்பு மோசமாக இல்லை", "neutral", false],
      ["சோர்வாக இருக்கிறேன்", "neutral", false],
      ["பசியாக இருக்கிறேன்", "neutral", false],
      ["நாளை வேலை இருக்கிறது", "neutral", false],
      ["நாளை பார்ப்போம்", "neutral", false],
      ["போய் வருகிறேன்", "neutral", false],
      ["வீட்டுக்குப் போகிறேன்", "neutral", false],
      ["இன்று மழை பெய்கிறது", "neutral", false],
      ["நாளை மீண்டும் வேலை இருக்கிறது", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
