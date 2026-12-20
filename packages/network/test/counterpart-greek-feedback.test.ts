import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Greek counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "μου άρεσε πολύ", "η συνάντηση ήταν υπέροχη",
      "η συνάντηση ήταν πολύ ωραία", "η συζήτηση ήταν ενδιαφέρουσα",
      "ήταν πολύ ωραία", "ήταν υπέροχα",
      "ταιριάξαμε", "υπήρχε χημεία μεταξύ μας",
      "είναι εύκολο να μιλάς μαζί της", "γελάσαμε πολύ",
      "περάσαμε μια υπέροχη βραδιά", "έχουμε πολλά κοινά",
      "αυτή είναι πολύ γλυκιά", "αυτός είναι πολύ αστείος",
      "αυτή είναι πολύ ενδιαφέρουσα", "χάρηκα που την γνώρισα",
      "χάρηκα για τη γνωριμία", "όλα πήγαν καλά",
      "ήταν διασκεδαστικά", "διασκεδάσαμε πολύ", "συνεννοούμαστε καλά", "πήγε πολύ καλά",
      "μου άρεσε η συνάντηση", "η βραδιά ήταν υπέροχη",
      "αυτός είναι πολύ συμπαθητικός", "πέρασα πολύ καλά",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "δεν υπήρχε χημεία μεταξύ μας", "καμία χημεία",
      "δεν ταιριάξαμε", "δεν ταιριάζουμε",
      "δεν έχουμε τίποτα κοινό", "λίγα κοινά",
      "δεν είναι ο τύπος μου", "δεν είναι για μένα",
      "δεν μου άρεσε", "δεν μου άρεσε η συνάντηση",
      "ήταν βαρετά", "η συζήτηση ήταν βαρετή",
      "αυτός είναι πολύ βαρετός", "ένιωσα άβολα",
      "ήταν άβολα", "ένιωσα αμήχανα",
      "ήταν αμήχανα", "αυτός ήταν πολύ αγενής",
      "συμπεριφέρθηκε αγενώς", "αυτός ήταν πολύ ψυχρός",
      "η συνάντηση ήταν φρικτή", "ήταν φρικτά",
      "αυτή είναι πολύ περίεργη", "ήταν περίεργα",
      "έτσι κι έτσι", "τίποτα το ιδιαίτερο",
      "όλα πήγαν άσχημα", "δεν ήταν καθόλου διασκεδαστικά",
      "ήταν πολύ δυσάρεστα", "ήταν απαίσια", "δεν ήταν διασκεδαστικά", "δεν περάσαμε καλά",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "θέλω να ξανασυναντηθούμε", "θέλω να συναντηθούμε ξανά",
      "θα ήθελα να ξανασυναντηθούμε", "θα ήθελα να συναντηθούμε ξανά",
      "ας ξανασυναντηθούμε", "ας συναντηθούμε ξανά",
      "ελπίζω να ξανασυναντηθούμε", "θα ξανασυναντηθούμε",
      "θέλω να την ξαναδώ", "θέλω να ξαναβρεθούμε",
      "ήταν υπέροχα, θέλω να ξανασυναντηθούμε", "θέλω να ξανασυναντήσω τη Μαρία", "θα ήθελα να ξαναδώ τον Γιώργο", "θέλω να συναντήσω τη Μαρία ξανά",
      "θα ξαναβρεθούμε", "θα βρεθούμε ξανά", "θα βρεθούμε πάλι", "ας βρεθούμε ξανά",
      "ελπίζω να ξαναβρεθούμε", "θέλω να ξανασυναντήσω τη Renée",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "δεν θέλω να ξανασυναντηθούμε", "δεν θέλω να συναντηθούμε ξανά",
      "δεν θα ήθελα να ξανασυναντηθούμε", "δεν θέλω να την ξαναδώ",
      "δεν θέλω να τον δω ξανά", "μία φορά αρκεί",
      "δεν βλέπω τον λόγο να ξανασυναντηθούμε",
      "δεν θέλω να ξαναβρεθούμε", "δε θέλω να ξανασυναντηθούμε", "δεν  θέλω να ξανασυναντηθούμε", "δεν θα ξανασυναντηθούμε", "δε θα ξαναβρεθούμε",
      "δεν θα ξαναβρεθούμε", "δεν θα βρεθούμε πάλι", "δεν βλέπω τον λόγο να ξαναβρεθούμε",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("δεν θέλω να ξανασυναντήσω τη Μαρία", ["Μαρία"])).toBe(true);
    expect(againDeclineForCounterpart("δεν θέλω να ξανασυναντήσω τη Μαρία", ["Γιώργος"])).toBe(false);
    expect(againDeclineForCounterpart("δεν θέλω να ξαναδώ τον Γιώργο", ["Γιώργος"])).toBe(true);
    expect(againDeclineForCounterpart("δεν θέλω να συναντήσω ξανά την Ελένη", ["Ελένη"])).toBe(true);
    expect(againDeclineForCounterpart("δεν θέλω να ξανασυναντήσω τον Γιάννη", ["Γιάννης"])).toBe(true);
    expect(againDeclineForCounterpart("δεν θέλω να ξανασυναντήσω τη Renée", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("θέλω να ξανασυναντήσω τη Μαρία", ["Μαρία"])).toBe(false);
    expect(againDeclineForCounterpart("δε θέλω να ξαναδώ τη Μαρία", ["Μαρία"])).toBe(true);
    expect(againDeclineForCounterpart("δε θέλω να ξαναδώ τη Μαρία", ["Γιώργος"])).toBe(false);
    // A counterpart name stored decomposed (NFD) still matches, and
    // other accented Latin names survive the Greek folding too.
    expect(againDeclineForCounterpart("δεν θέλω να ξανασυναντήσω τη Renée", ["Renée".normalize("NFD")])).toBe(true);
    expect(againDeclineForCounterpart("δεν θέλω να ξαναδώ τον François", ["François"])).toBe(true);
    expect(againDeclineForCounterpart("δεν θέλω να ξανασυναντήσω τη Renée", ["Μαρία"])).toBe(false);
  });

  test("a Latin accent survives Greek tonos folding", () => {
    // The Greek cue folds, but "Renée" reaches the name readers
    // with its accent, so absence/name matching still sees her.
    expect(feedbackOf("Renée ήταν υπέροχη").sentiment).toBe("neutral");
    expect(againDeclineForCounterpart("δεν θέλω να ξανασυναντήσω τη Renée, ήταν υπέροχη", ["Renée"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ευχαριστώ ξανά", "neutral", false],
      ["ευχαριστώ", "neutral", false],
      ["ευχαριστώ πολύ", "neutral", false],
      ["ξανά ευχαριστώ", "neutral", false],
      ["δεν είμαι σίγουρη ότι θέλω να ξανασυναντηθούμε", "neutral", false],
      ["δεν ξέρω αν θέλω να συναντηθούμε ξανά", "neutral", false],
      ["δεν είμαι σίγουρη ότι θα ξαναβρεθούμε", "neutral", false],
      ["δεν είμαι σίγουρη ότι θα βρεθούμε ξανά", "neutral", false],
      ["δεν ήταν βαρετά", "neutral", false],
      ["η συζήτηση δεν ήταν βαρετή", "neutral", false],
      ["αυτός δεν ήταν αγενής", "neutral", false],
      ["δεν ένιωσα άβολα", "neutral", false],
      ["δεν ήταν αμήχανα", "neutral", false],
      ["η ταινία ήταν πολύ βαρετή", "neutral", false],
      ["το φαγητό ήταν υπέροχο", "neutral", false],
      ["ο καιρός ήταν υπέροχος", "neutral", false],
      ["ο σερβιτόρος ήταν πολύ αγενής", "neutral", false],
      ["θέλω να ξαναδώ την ταινία", "neutral", false],
      ["είμαι πολύ κουρασμένη", "neutral", false],
      ["θέλω ακόμα καφέ", "neutral", false],
      ["αυτός φτάνει αύριο", "neutral", false],
      ["δεν ξέρω", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["το δείπνο ήταν υπέροχο", "neutral", false],
      ["η συνάντηση είναι αύριο στις επτά", "neutral", false],
      ["η ταινία ήταν πολύ ενδιαφέρουσα", "neutral", false],
      ["η καρέκλα ήταν άβολη", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
