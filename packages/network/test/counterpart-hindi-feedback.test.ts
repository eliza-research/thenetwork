import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Hindi counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "मुझे मुलाकात बहुत पसंद आई", "मुलाकात बहुत अच्छी थी",
      "बातचीत बहुत अच्छी थी", "शाम बहुत अच्छी थी",
      "मुलाकात मज़ेदार थी", "हमने बहुत अच्छा समय बिताया",
      "हम बहुत हँसे", "मुझे बहुत मज़ा आया",
      "हमारी अच्छी बनी", "हम दोनों की खूब जमी",
      "हमारे बीच बहुत कुछ समान है", "उससे बात करना आसान है",
      "उनसे बात करना आसान था", "वह बहुत दयालु है",
      "वह बहुत मिलनसार है", "वह मज़ेदार है",
      "मुझे उससे मिलकर बहुत खुशी हुई", "मैं बहुत सहज महसूस कर रहा था",
      "मैं सहज थी", "सब कुछ अच्छा रहा",
      "मुझे वह बहुत पसंद है", "मुझे बातचीत पसंद आई",
      "शाम मज़ेदार थी", "वह बहुत अच्छा था",
      "मुलाकात म\u095bेदार थी",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "हमारे बीच कोई जुड़ाव नहीं था", "हमारे बीच कोई केमिस्ट्री नहीं थी",
      "हमारे बीच कुछ भी समान नहीं है", "हमारे बीच ज़्यादा कुछ समान नहीं है",
      "वह मेरे टाइप का नहीं है", "मुझे मुलाकात पसंद नहीं आई",
      "मुझे वह पसंद नहीं है", "मुलाकात अच्छी नहीं थी",
      "मुलाकात मज़ेदार नहीं थी", "मुलाकात उबाऊ थी",
      "बातचीत उबाऊ थी", "मैं असहज महसूस कर रहा था",
      "मैं असहज थी", "वह असभ्य था",
      "वह बदतमीज़ थी", "मुलाकात बहुत बुरी थी",
      "माहौल अजीब था", "कुछ खास नहीं था",
      "हमारी नहीं बनी", "वह विनम्र नहीं था",
      "शाम अच्छी नहीं थी", "वह मेरे टाइप की नहीं है",
      "मुझे बातचीत पसंद नहीं आई", "मैं बहुत असहज था",
      "वह बहुत असभ्य थी", "मुलाकात बहुत उबाऊ थी",
      "हमारे बीच कुछ भी समान नहीं है, वह मेरे टाइप का नहीं है",
      "मैं असहज था, माहौल अजीब था",
      "कुछ खास नहीं था, बातचीत उबाऊ थी",
      "हमारी नहीं बनी, कुछ खास नहीं था",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "मैं उससे फिर मिलना चाहता हूँ", "मैं उससे दोबारा मिलना चाहती हूँ",
      "मैं फिर मिलना चाहता हूँ", "चलो फिर मिलते हैं",
      "मैं Ana से फिर मिलना चाहता हूँ", "मैं Ana से दोबारा मिलना चाहती हूँ",
      "मैं यह फिर करना चाहता हूँ", "उम्मीद है हम फिर मिलेंगे",
      "मुलाकात बहुत अच्छी थी, मैं उससे फिर मिलना चाहता हूँ",
      "मैं Marko से फिर मिलना चाहता हूँ", "मैं Linh से फिर मिलना चाहती हूँ",
      "चलो दोबारा मिलते हैं", "उम्मीद है कि हम दोबारा मिलेंगे",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "मैं उससे फिर नहीं मिलना चाहता हूँ", "मैं उससे दोबारा नहीं मिलना चाहती हूँ",
      "मैं फिर नहीं मिलना चाहता हूँ", "एक बार ही काफी है",
      "मेरी उससे फिर मिलने की कोई योजना नहीं है", "मैं यह फिर नहीं करना चाहता हूँ",
      "मैं  उससे  फिर  नहीं  मिलना  चाहता  हूँ", "मैं दोबारा नहीं मिलना चाहती हूँ",
      "मैं उससे फिर नहीं मिलना चाहती हूँ",
      "मैं उससे फिर नहीं मिलना चाहता हूँ।", "मैं यह दोबारा नहीं करना चाहती हूँ",
      "मैं  फिर  नहीं  मिलना  चाहती  हूँ।", "एक बार ही काफी है।",
      "मेरी उससे दोबारा मिलने की कोई योजना नहीं है",
      "मैं उससे दोबारा नहीं मिलना चाहता हूँ।", "मैं फिर नहीं मिलना चाहती हूँ।",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("मैं Ana से फिर नहीं मिलना चाहता हूँ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Ana से फिर नहीं मिलना चाहता हूँ", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("मैं Marko से फिर नहीं मिलना चाहता हूँ", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Ana से दोबारा नहीं मिलना चाहती हूँ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Ana से फिर नहीं मिलना चाहती हूँ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Linh से फिर नहीं मिलना चाहता हूँ", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Linh से दोबारा नहीं मिलना चाहती हूँ", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Ana से फिर नहीं मिलना चाहता हूँ", ["Linh"])).toBe(false);
    expect(againDeclineForCounterpart("मैं José से फिर नहीं मिलना चाहता हूँ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("मैं José से फिर नहीं मिलना चाहता हूँ", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("मैं Jose\u0301 से फिर नहीं मिलना चाहता हूँ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Robin से फिर नहीं मिलना चाहता हूँ", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Robin से फिर नहीं मिलना चाहता हूँ", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("मैं Jon से फिर नहीं मिलना चाहता हूँ", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("मैं Ana से फिर मिलना चाहता हूँ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("मैं फिल्म फिर नहीं देखना चाहता हूँ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("मैं अपने भाई से फिर नहीं मिलना चाहता हूँ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("मैं उससे फिर नहीं मिलना चाहता हूँ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Marko से फिर नहीं मिलना चाहता हूँ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("मैं Minh से फिर नहीं मिलना चाहता हूँ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Minh से दोबारा नहीं मिलना चाहती हूँ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("शायद मैं Ana से फिर मिलना चाहता हूँ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("मैं अपनी बहन से फिर नहीं मिलना चाहता हूँ", ["Ana"])).toBe(false);
  });

  test("a hedge stops at its clause boundary", () => {
    // Uncertainty about an earlier clause never eats the
    // clear yes after a contrastive or a sentence break,
    // while a hedge in the same clause still blocks it.
    expect(feedbackOf("शायद वह व्यस्त थी, लेकिन मैं उससे फिर मिलना चाहता हूँ").again).toBe(true);
    expect(feedbackOf("शायद वह व्यस्त थी, मगर मैं उससे फिर मिलना चाहता हूँ").again).toBe(true);
    expect(feedbackOf("शायद वह व्यस्त थी। मैं उससे फिर मिलना चाहता हूँ").again).toBe(true);
    expect(feedbackOf("शायद मैं उससे फिर मिलना चाहता हूँ").again).toBe(false);
    expect(feedbackOf("वह व्यस्त थी, लेकिन शायद मैं उससे फिर मिलना चाहता हूँ").again).toBe(false);
    // A hedged first sentence does not block a later explicit
    // yes, with the Hindi full stop as with a period.
    expect(feedbackOf("शायद मैं उससे फिर मिलना चाहता हूँ। मैं उससे फिर मिलना चाहता हूँ").again).toBe(true);
    expect(feedbackOf("शायद मैं उससे फिर मिलना चाहता हूँ. मैं उससे फिर मिलना चाहता हूँ").again).toBe(true);
    // Doing this again is hedged exactly like meeting again,
    // in both word orders.
    expect(feedbackOf("शायद मैं यह फिर करना चाहता हूँ").again).toBe(false);
    expect(feedbackOf("मैं यह दोबारा करना चाहती हूँ, लेकिन मुझे यकीन नहीं है").again).toBe(false);
    expect(feedbackOf("शायद वह व्यस्त थी, लेकिन मैं यह फिर करना चाहता हूँ").again).toBe(true);
  });

  test("meet and decline without a repeat adverb", () => {
    expect(feedbackOf("मैं उससे मिलना चाहता हूँ").again).toBe(true);
    expect(feedbackOf("मैं Ana से मिलना चाहती हूँ").again).toBe(true);
    expect(feedbackOf("मैं उससे नहीं मिलना चाहता हूँ").again).toBe(false);
    expect(againDeclineForCounterpart("मैं उससे नहीं मिलना चाहता हूँ", [])).toBe(true);
    expect(againDeclineForCounterpart("मैं Ana से नहीं मिलना चाहता हूँ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("मैं Ana से नहीं मिलना चाहता हूँ", ["Marko"])).toBe(false);
    expect(feedbackOf("शायद मैं उससे मिलना चाहता हूँ").again).toBe(false);
    expect(againDeclineForCounterpart("मैं अपने भाई से नहीं मिलना चाहता हूँ", ["Ana"])).toBe(false);
    expect(feedbackOf("मैं अपने भाई से मिलना चाहता हूँ").again).toBe(false);
  });

  test("a stored name matches its decline across NFC forms", () => {
    // The reply is NFC normalized, so the lookup key is too:
    // a precomposed nukta name still finds its own decline,
    // and only its own.
    expect(againDeclineForCounterpart("मैं फ़ैज़ से फिर नहीं मिलना चाहता हूँ", ["\u095e\u0948\u095b"])).toBe(true);
    expect(againDeclineForCounterpart("मैं फ़ैज़ से फिर नहीं मिलना चाहता हूँ", ["Ana"])).toBe(false);
    const reply = "मैं  ANNA-MARIE  से  दोबारा  नहीं  मिलना  चाहती  हूँ।";
    expect(againDeclineForCounterpart(reply, ["Anna-Marie"])).toBe(true);
    expect(againDeclineForCounterpart(reply, ["Anna"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["फिर से धन्यवाद", "neutral", false],
      ["बहुत धन्यवाद", "neutral", false],
      ["धन्यवाद", "neutral", false],
      ["मुझे यकीन नहीं है कि मैं उससे फिर मिलना चाहता हूँ", "neutral", false],
      ["शायद मैं उससे फिर मिलना चाहता हूँ", "neutral", false],
      ["शायद मैं Ana से फिर मिलना चाहता हूँ", "neutral", false],
      ["मुझे यकीन नहीं है कि मैं Ana से फिर मिलना चाहता हूँ", "neutral", false],
      ["शायद मैं Ana से दोबारा मिलना चाहती हूँ", "neutral", false],
      ["मैं Ana से फिर मिलना चाहता हूँ, लेकिन मुझे यकीन नहीं है", "neutral", false],
      ["मुझे कॉफ़ी पसंद है", "neutral", false],
      ["मुझे खाना पसंद है", "neutral", false],
      ["मुझे संगीत पसंद है", "neutral", false],
      ["मुझे फिल्म पसंद है", "neutral", false],
      ["मुझे कॉफ़ी पसंद नहीं है", "neutral", false],
      ["कॉफ़ी मुझे पसंद है", "neutral", false],
      ["संगीत मुझे पसंद नहीं है", "neutral", false],
      ["मुलाकात उबाऊ नहीं थी", "neutral", false],
      ["बातचीत उबाऊ नहीं थी", "neutral", false],
      ["वह असभ्य नहीं था", "neutral", false],
      ["मैं असहज नहीं था", "neutral", false],
      ["मुलाकात बुरी नहीं थी", "neutral", false],
      ["फिल्म उबाऊ थी", "neutral", false],
      ["खाना बहुत अच्छा था", "neutral", false],
      ["मौसम अच्छा था", "neutral", false],
      ["कर्मचारी असभ्य थे", "neutral", false],
      ["कर्मचारी दयालु थे", "neutral", false],
      ["मैं फिल्म फिर देखना चाहता हूँ", "neutral", false],
      ["मैं फिल्म फिर नहीं देखना चाहता हूँ", "neutral", false],
      ["मैं थका हुआ हूँ", "neutral", false],
      ["कॉफ़ी फिर से", "neutral", false],
      ["वह कल आ रहा है", "neutral", false],
      ["मुझे यकीन नहीं है", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["फिल्म बहुत अच्छी थी", "neutral", false],
      ["कुर्सी कठोर थी", "neutral", false],
      ["it was great, बहुत धन्यवाद", "positive", false],
      ["कॉफ़ी बहुत अच्छी थी", "neutral", false],
      ["माहौल अजीब नहीं था", "neutral", false],
      ["मौसम बुरा था", "neutral", false],
      ["रेस्तरां बहुत अच्छा था", "neutral", false],
      ["कॉफ़ी मुझे बहुत पसंद है", "neutral", false],
      ["शायद मैं Ana से फिर मिलना चाहती हूँ", "neutral", false],
      ["फिल्म अजीब थी", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
