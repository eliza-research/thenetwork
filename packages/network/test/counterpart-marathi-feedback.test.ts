import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Marathi counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "खूप छान होतं", "खूप छान वाटलं",
      "खूप मजा आली", "तुला भेटून आनंद झाला",
      "बोलणं सोपं होतं", "गप्पा छान झाल्या",
      "आमचं छान जुळलं", "आमच्यात खूप साम्य आहे",
      "आम्ही खूप हसलो", "तो खूप दयाळू आहे",
      "ती खूप मनोरंजक आहे", "मला आरामदायक वाटलं",
      "वेळ खूप लवकर गेला", "खूप छान वेळ गेला",
      "भेट खूप छान होती", "गप्पा मनोरंजक होत्या",
      "गप्पा सुरळीत झाल्या", "आम्ही एकमेकांसाठी योग्य आहोत",
      "समान आवडी आहेत", "त्याला भेटून आनंद झाला",
      "मला खूप छान वाटलं", "तुला भेटून खूप आनंद झाला",
      "तो खूप चांगला माणूस आहे", "उत्कृष्ट होतं",
      "छान वेळ गेला",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "आमचं जुळलं नाही", "आमच्यात काहीच जुळलं नाही",
      "रसायन नाही", "आमच्यात रसायन नाही",
      "समान काहीच नाही", "समान आवडी नाहीत",
      "गप्पा छान झाल्या नाहीत", "तो माझा प्रकार नाही",
      "माझा प्रकार नाही", "माझी शैली नाही",
      "मला अजिबात आवडलं नाही", "मला काहीच आवडलं नाही",
      "गप्पा कंटाळवाण्या होत्या", "भेट कंटाळवाणी होती",
      "कंटाळवाणं होतं", "मला अस्वस्थ वाटलं",
      "वातावरण विचित्र होतं", "परिस्थिती विचित्र होती",
      "तो नम्र नव्हता", "तो उद्धट होता",
      "ती खूप उद्धट होती", "भेट खूप वाईट होती",
      "ठीकठाक होतं", "बोलायला काहीच नव्हतं",
      "गप्पा सुरळीत झाल्या नाहीत", "मला तणाव जाणवला",
      "मला आवडलं नाही", "भेट छान नव्हती",
      "त्याच्याशी बोलणं कठीण होतं", "गप्पा खूप कंटाळवाण्या होत्या",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "पुन्हा भेटायचं आहे", "आनंदाने पुन्हा भेटायचं आहे",
      "पुन्हा बोलायचं आहे", "त्याला पुन्हा भेटायचं आहे",
      "ana ला पुन्हा भेटायचं आहे", "ana maria ला पुन्हा भेटायचं आहे",
      "खरंच पुन्हा भेटायचं आहे", "पुन्हा भेटूया",
      "पुढच्या वेळी आनंदाने भेटायचं आहे", "तुला पुन्हा भेटायचं आहे",
      "ana शी पुन्हा बोलायचं आहे", "मला पुन्हा भेटायचं आहे",
      "पुन्हा भेटायला आवडेल", "मला ana ला पुन्हा भेटायचं आहे",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "पुन्हा भेटायचं नाही", "आणखी भेटायचं नाही",
      "पुन्हा बोलायचं नाही", "त्याला पुन्हा भेटायचं नाही",
      "तुला पुन्हा भेटायचं नाही", "एकदाच पुरेसं आहे",
      "माझ्यासाठी एकदाच पुरेसं आहे", "पुन्हा भेटण्याची योजना नाही",
      "त्याला पुन्हा बोलायचं नाही", "पुन्हा  भेटायचं नाही",
      "आणखी बोलायचं नाही", "तिला पुन्हा बोलायचं नाही",
      "मला पुन्हा भेटायचं नाही", "मला वाटत नाही की आपण पुन्हा भेटू",
      "दुसरी भेट नको", "पुन्हा भेट नको",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana ला पुन्हा भेटायचं नाही", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana ला पुन्हा भेटायचं नाही", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko ला पुन्हा भेटायचं नाही", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("पुन्हा ana ला भेटायचं नाही", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana शी पुन्हा बोलायचं नाही", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ला पुन्हा भेटायचं नाही", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ला पुन्हा भेटायचं नाही", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria ला आणखी भेटायचं नाही", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé ला पुन्हा भेटायचं नाही", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé ला पुन्हा भेटायचं नाही", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé ला पुन्हा भेटायचं नाही", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin ला पुन्हा भेटायचं नाही", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin ला पुन्हा भेटायचं नाही", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon ला पुन्हा भेटायचं नाही", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana ला पुन्हा भेटायचं आहे", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("पुन्हा चित्रपट पाहायचा आहे", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("भावाला पुन्हा भेटायचं नाही", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("तुला पुन्हा भेटायचं नाही", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko ला पुन्हा भेटायचं नाही", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh ला पुन्हा भेटायचं नाही", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minh शी पुन्हा बोलायचं नाही", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("कदाचित ana ला पुन्हा भेटायचं आहे", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("बहिणीला पुन्हा भेटायचं नाही", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("श्री ana ला पुन्हा भेटायचं नाही", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["धन्यवाद", "neutral", false],
      ["खूप धन्यवाद", "neutral", false],
      ["तुला खूप धन्यवाद", "neutral", false],
      ["पुन्हा धन्यवाद", "neutral", false],
      ["कदाचित पुन्हा भेटायचं आहे", "neutral", false],
      ["कदाचित पुन्हा भेटूया", "neutral", false],
      ["कदाचित आनंदाने पुन्हा भेटायचं आहे", "neutral", false],
      ["कदाचित ana ला पुन्हा भेटायचं आहे", "neutral", false],
      ["खात्री नाही, पुन्हा भेटायचं आहे", "neutral", false],
      ["खात्री नाही पुन्हा भेटायचं आहे", "neutral", false],
      ["खात्री नाही, ana ला पुन्हा भेटायचं आहे", "neutral", false],
      ["पुन्हा भेटायचं आहे, पण खात्री नाही", "neutral", false],
      ["खात्री नाही, पुन्हा बोलायचं आहे की नाही", "neutral", false],
      ["कदाचित पुन्हा बोलायचं आहे", "neutral", false],
      ["खात्री नाही, पण पुन्हा भेटायचं आहे", "neutral", true],
      ["खात्री नाही, पण ana ला पुन्हा भेटायचं आहे", "neutral", true],
      ["कॉफी खूप छान होती", "neutral", false],
      ["जेवण खूप छान होतं", "neutral", false],
      ["जेवण खरंच खूप छान होतं", "neutral", false],
      ["संगीत आज खूप छान होतं", "neutral", false],
      ["चित्रपट खूप छान होता", "neutral", false],
      ["चित्रपट कंटाळवाणा होता", "neutral", false],
      ["संगीत खूप छान होतं", "neutral", false],
      ["हवामान खूप छान होतं", "neutral", false],
      ["हवामान खूप वाईट होतं", "neutral", false],
      ["कर्मचारी खूप दयाळू होता", "neutral", false],
      ["कर्मचारी खूप उद्धट होता", "neutral", false],
      ["कर्मचारी खूप दयाळू होते", "neutral", false],
      ["कर्मचारी खूप उद्धट होते", "neutral", false],
      ["रेस्टॉरंट खूप छान होतं", "neutral", false],
      ["रेस्टॉरंट खूप वाईट होतं", "neutral", false],
      ["खुर्ची खूप कठीण होती", "neutral", false],
      ["मला कॉफी आवडते", "neutral", false],
      ["मला कॉफी आवडत नाही", "neutral", false],
      ["मला संगीत आवडतं", "neutral", false],
      ["संगीत ऐकायला आवडतं", "neutral", false],
      ["चित्रपट पाहायला आवडतं", "neutral", false],
      ["पुन्हा चित्रपट पाहायचा आहे", "neutral", false],
      ["भावाला पुन्हा भेटायचं नाही", "neutral", false],
      ["बहिणीला पुन्हा भेटायचं नाही", "neutral", false],
      ["गप्पा कंटाळवाण्या नव्हत्या", "neutral", false],
      ["मला अस्वस्थ वाटलं नाही", "neutral", false],
      ["तो उद्धट नव्हता", "neutral", false],
      ["परिस्थिती विचित्र नव्हती", "neutral", false],
      ["भेट खूप वाईट नव्हती", "neutral", false],
      ["मी थकलो आहे", "neutral", false],
      ["मला भूक लागली आहे", "neutral", false],
      ["उद्या काम आहे", "neutral", false],
      ["उद्या तुला भेटेन", "neutral", false],
      ["मी घरी जात आहे", "neutral", false],
      ["आज पाऊस पडत आहे", "neutral", false],
      ["उद्या पुन्हा काम आहे", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
