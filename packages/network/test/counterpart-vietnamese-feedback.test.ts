import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Vietnamese counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "tôi rất thích buổi gặp", "buổi gặp rất tuyệt",
      "buổi hẹn rất vui", "chúng tôi hợp nhau",
      "chúng tôi rất hợp nhau", "nói chuyện với anh ấy rất dễ",
      "dễ nói chuyện", "chúng tôi cười rất nhiều",
      "tôi đã có khoảng thời gian vui vẻ",
      "chúng tôi có nhiều điểm chung", "anh ấy rất tốt bụng",
      "cô ấy rất thân thiện", "mọi thứ diễn ra tốt đẹp",
      "rất vui được gặp anh ấy", "tôi thích anh ấy",
      "tôi rất thích cô ấy", "buổi tối rất tuyệt",
      "cuộc trò chuyện rất thú vị", "anh ấy rất hài hước",
      "cô ấy rất dễ thương", "chúng tôi nói chuyện rất hợp",
      "buổi gặp rất thú vị", "buổi hẹn rất tuyệt vời",
      "tôi cảm thấy rất thoải mái", "buổi tối rất vui",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "chúng tôi không hợp nhau", "không hợp nhau",
      "không có điểm chung", "không có nhiều điểm chung",
      "không phải gu của tôi", "anh ấy không phải gu của tôi",
      "tôi không thích buổi gặp", "buổi gặp rất chán",
      "cuộc trò chuyện rất chán", "tôi cảm thấy khó xử",
      "tôi cảm thấy không thoải mái", "anh ấy rất thô lỗ",
      "cô ấy thô lỗ", "buổi gặp rất tệ",
      "mọi thứ diễn ra tệ", "cảm giác kỳ lạ",
      "không có gì đặc biệt", "buổi hẹn không vui",
      "không vui chút nào", "buổi hẹn rất chán",
      "buổi gặp chán", "rất kỳ lạ",
      "chúng tôi không hợp nhau chút nào",
      "tôi không thích buổi hẹn", "buổi hẹn rất tệ",
      "cảm thấy khó xử", "anh ấy thô lỗ",
      "không hợp nhau chút nào", "buổi gặp tệ",
      "cuộc trò chuyện chán", "tôi không thích anh ấy",
      "TÔI KHÔNG THÍCH CÔ ẤY.", "không thích cô ấy",
      "tôi không thích anh ấy chút nào",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "tôi muốn gặp lại", "tôi muốn gặp lại anh ấy",
      "tôi muốn gặp lại cô ấy", "gặp lại nhé",
      "tôi hy vọng gặp lại", "tôi muốn gặp lại Ana",
      "tôi muốn gặp Ana lần nữa", "tôi muốn làm lại việc này",
      "buổi gặp rất tuyệt, tôi muốn gặp lại",
      "tôi rất muốn gặp lại", "muốn gặp lần nữa",
      "tôi muốn lặp lại điều này", "tôi muốn gặp Ana nữa",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "tôi không muốn gặp lại", "không muốn gặp lại anh ấy",
      "không muốn gặp lại cô ấy", "một lần là đủ",
      "không có ý định gặp lại", "tôi không muốn làm lại việc này",
      "không  muốn  gặp  lại", "chẳng muốn gặp lại",
      "không muốn gặp lần nữa", "Tôi không muốn gặp lại.",
      "KHÔNG MUỐN GẶP LẠI.", "Không  muốn  gặp  lại.",
      "không muốn lặp lại điều này", "không muốn gặp lại nữa",
      "tôi chẳng muốn gặp lại", "không có ý định gặp lại cô ấy",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("không muốn gặp lại Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại Ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Marko", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp Ana lần nữa", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp Ana nữa", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("chẳng muốn gặp lại Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại Linh", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp Linh lần nữa", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại Ana", ["Linh"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại José", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại José", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Robin", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại Robin", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Jon", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("muốn gặp lại Ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn xem lại bộ phim", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại anh trai", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("chẳng muốn gặp Ana lần nữa", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp Marko lần nữa", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Minh", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp Minh lần nữa", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("có lẽ tôi muốn gặp lại Ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Tôi không có ý định gặp lại Ana.", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Tôi không có ý định gặp lại Ana.", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("không có ý định gặp lại José", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("không có ý định gặp lại José", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("không có ý định gặp lại", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("không có ý định gặp lại anh ấy", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["cảm ơn lần nữa", "neutral", false],
      ["cảm ơn nhiều", "neutral", false],
      ["cảm ơn", "neutral", false],
      ["tôi không chắc có muốn gặp lại không", "neutral", false],
      ["có lẽ tôi muốn gặp lại", "neutral", false],
      ["có lẽ tôi muốn gặp lại Ana", "neutral", false],
      ["tôi không chắc có muốn gặp lại Ana không", "neutral", false],
      ["chưa chắc tôi muốn gặp Ana lần nữa", "neutral", false],
      ["muốn gặp lại Ana, nhưng không chắc", "neutral", false],
      ["tôi thích cà phê", "neutral", false],
      ["tôi thích món ăn", "neutral", false],
      ["tôi thích âm nhạc", "neutral", false],
      ["tôi thích bộ phim", "neutral", false],
      ["tôi không thích cà phê", "neutral", false],
      ["cà phê này tôi rất thích", "neutral", false],
      ["âm nhạc này tôi không thích", "neutral", false],
      ["buổi gặp không chán", "neutral", false],
      ["buổi gặp không quá chán", "neutral", false],
      ["anh ấy không thô lỗ", "neutral", false],
      ["tôi không cảm thấy khó xử", "neutral", false],
      ["buổi gặp không tệ", "neutral", false],
      ["bộ phim rất chán", "neutral", false],
      ["món ăn rất ngon", "neutral", false],
      ["thời tiết rất đẹp", "neutral", false],
      ["nhân viên rất thô lỗ", "neutral", false],
      ["nhân viên rất thân thiện", "neutral", false],
      ["muốn xem lại bộ phim", "neutral", false],
      ["không muốn xem lại bộ phim", "neutral", false],
      ["tôi mệt", "neutral", false],
      ["cà phê nữa nhé", "neutral", false],
      ["anh ấy đến ngày mai", "neutral", false],
      ["tôi không chắc", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["bộ phim rất hay", "neutral", false],
      ["ghế rất cứng", "neutral", false],
      ["it was great, cảm ơn nhiều", "positive", false],
      ["cà phê này rất ngon", "neutral", false],
      ["không quá kỳ lạ", "neutral", false],
      ["thời tiết rất tệ", "neutral", false],
      ["nhà hàng rất đẹp", "neutral", false],
      ["cà phê tôi thích", "neutral", false],
      ["có lẽ gặp lại nhé", "neutral", false],
      ["bộ phim rất kỳ lạ", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });

  test("a hedge consumes every repeat shape in its clause", () => {
    const hedged = [
      "chưa chắc tôi muốn gặp Ana nữa",
      "có lẽ tôi muốn gặp cô ấy lần nữa",
      "có lẽ tôi muốn lặp lại điều này",
      "có lẽ tôi muốn làm lại việc này",
      "tôi không chắc có muốn gặp Ana nữa không",
      "có lẽ tôi muốn gặp Ana nữa",
      "chưa chắc tôi muốn lặp lại điều này",
      "tôi muốn gặp lại, nhưng không chắc lắm",
      "tôi muốn gặp lại Ana, nhưng không chắc lắm",
      "tôi muốn gặp Ana lần nữa, nhưng không chắc",
      "tôi muốn gặp Ana nữa, nhưng không chắc lắm",
      "tôi muốn lặp lại điều này, nhưng không chắc",
      "tôi muốn làm lại việc này, nhưng chưa chắc lắm",
    ];
    for (const sample of hedged) {
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
    // Positive controls: the same cues without a hedge, and a
    // definite yes in a later sentence, still read as again.
    expect(feedbackOf("tôi muốn gặp Ana nữa").again).toBe(true);
    expect(feedbackOf("tôi muốn lặp lại điều này").again).toBe(true);
    expect(feedbackOf("có lẽ tôi muốn gặp lại Ana. Tôi muốn gặp lại Ana.").again).toBe(true);
    expect(feedbackOf("tôi muốn gặp lại Ana, nhưng không chắc lắm. Tôi muốn gặp lại Ana.").again).toBe(true);
  });

  test("doubled spaces and decomposed spellings read the same", () => {
    expect(againDeclineForCounterpart("một  lần  là  đủ", ["Ana"])).toBe(true);
    expect(feedbackOf("một  lần  là  đủ").again).toBe(false);
    expect(feedbackOf("không  có  điểm  chung").sentiment).toBe("negative");
    expect(feedbackOf("tôi  rất  thích  buổi  gặp").sentiment).toBe("positive");
    const msg = "tôi không muốn gặp lại Hà";
    expect(againDeclineForCounterpart(msg.normalize("NFD"), ["Hà"])).toBe(true);
    expect(againDeclineForCounterpart(msg, ["Hà".normalize("NFD")])).toBe(true);
    expect(againDeclineForCounterpart(msg.normalize("NFD"), ["Marko"])).toBe(false);
    expect(feedbackOf("tôi rất thích buổi gặp".normalize("NFD")).sentiment).toBe("positive");
    // Accents still distinguish names after normalization.
    expect(againDeclineForCounterpart("không muốn gặp lại Hà Anh", ["Hà"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Hà Anh".normalize("NFD"), ["Hà Anh"])).toBe(true);
  });

  test("a two-word name declines only that counterpart", () => {
    expect(againDeclineForCounterpart("không muốn gặp lại Ana Maria", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại Ana Maria", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Ana Maria", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Ana Maria", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp Ana Maria lần nữa", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp Ana Maria lần nữa", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("không có ý định gặp lại Ana Maria", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("không có ý định gặp lại Ana Maria", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Minh Anh", ["Minh Anh"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại Minh Anh", ["Minh"])).toBe(false);
    // Positive controls: a single name, and a name followed
    // by a function word, still decline that counterpart.
    expect(againDeclineForCounterpart("không muốn gặp lại Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại Ana", ["Ana Maria"])).toBe(false);
    expect(againDeclineForCounterpart("không muốn gặp lại Ana hôm nay", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("không muốn gặp lại Ana Maria, nhưng cảm ơn", ["Ana Maria"])).toBe(true);
    expect(feedbackOf("tôi muốn gặp lại Ana Maria").again).toBe(true);
    expect(feedbackOf("có lẽ tôi muốn gặp lại Ana Maria").again).toBe(false);
  });

  test("diacritic-less Vietnamese reads like the diacritic form", () => {
    expect(feedbackOf("khong muon gap lai").again).toBe(false);
    expect(againDeclineForCounterpart("khong muon gap lai", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("khong muon gap lai Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("khong muon gap lai Ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("khong muon gap lai Ana Maria", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("khong muon gap lai Ana Maria", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("khong muon gap lai Lan", ["Lan"])).toBe(true);
    expect(againDeclineForCounterpart("khong muon gap lai Lan", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("toi khong co y dinh gap lai Ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("toi khong co y dinh gap lai Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("mot lan la du", ["Ana"])).toBe(true);
    expect(feedbackOf("toi rat thich buoi gap").sentiment).toBe("positive");
    expect(feedbackOf("toi muon gap lai").again).toBe(true);
    expect(feedbackOf("toi muon gap Ana nua").again).toBe(true);
    expect(feedbackOf("khong co diem chung").sentiment).toBe("negative");
    expect(feedbackOf("chung toi khong hop nhau").sentiment).toBe("negative");
    expect(feedbackOf("chung toi hop nhau").sentiment).toBe("positive");
    expect(feedbackOf("toi khong thich anh ay").sentiment).toBe("negative");
    expect(feedbackOf("buoi gap rat tuyet").sentiment).toBe("positive");
    expect(feedbackOf("co le toi muon gap lai Ana").again).toBe(false);
    expect(feedbackOf("toi muon gap lai, nhung khong chac lam").again).toBe(false);
    // Benign controls stay unread without diacritics too.
    expect(feedbackOf("toi thich ca phe").sentiment).toBe("neutral");
    expect(feedbackOf("toi khong thich ca phe").sentiment).toBe("neutral");
    expect(feedbackOf("bo phim rat chan").sentiment).toBe("neutral");
    expect(feedbackOf("cam on lan nua").again).toBe(false);
  });
});
