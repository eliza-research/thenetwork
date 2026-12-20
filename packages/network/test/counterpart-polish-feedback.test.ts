import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Polish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "Było fantastycznie", "było świetnie", "było wspaniale",
      "było bardzo fajnie", "było miło", "poszło świetnie",
      "poszło bardzo dobrze", "dużo się śmialiśmy", "bawiłem się świetnie",
      "miałem miły wieczór", "łatwo się z nią rozmawiało", "rozmowa płynęła",
      "była chemia", "czułem chemię", "kliknęło od razu",
      "od razu kliknęło", "zaiskrzyło", "od razu się zrozumieliśmy",
      "dobrze się dogadywaliśmy", "ona jest bardzo miła", "on jest zabawny",
      "ona jest urocza", "dobra atmosfera", "podobało mi się",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "brak chemii", "nie było chemii", "nie kliknęło",
      "nie zaiskrzyło", "nie zrozumieliśmy się", "nic wspólnego",
      "nie mamy nic wspólnego", "mało wspólnego", "nie mój typ",
      "ona nie jest w moim typie", "nie dla mnie", "nie podobała mi się",
      "nie spodobał mi się", "poszło źle", "nie poszło dobrze",
      "było niezręcznie", "czułem się niezręcznie", "czułem się niekomfortowo",
      "on był nieuprzejmy", "ona była niegrzeczna", "było nudno",
      "rozmowa była nudna", "on jest nudny", "ona jest dziwna",
      "było dziwnie", "zła atmosfera", "było tak sobie",
      "było okropnie", "nie było fajnie",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "chcę się z nią znowu spotkać", "chciałbym się z nią znowu spotkać", "chcę się z nim znowu spotkać",
      "chcę ją znowu zobaczyć", "chcę się znowu spotkać", "powinniśmy się znowu spotkać",
      "musimy się znowu spotkać", "mam nadzieję, że się znowu spotkamy", "jeszcze jedno spotkanie",
      "zróbmy to jeszcze raz", "było fantastycznie, chcę się z nią znowu spotkać",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "nie chcę się z nią znowu spotkać", "nie chcę jej znowu widzieć", "nie chcę się z nim więcej spotykać",
      "nie chcę się więcej spotykać", "nie chcę kolejnego spotkania", "żadnego kolejnego spotkania",
      "nie spotkamy się więcej", "nie chcę się znowu spotkać z nią",
      // Standalone and conditional refusals: the negation must not be
      // left outside a positive "want to meet again" rewrite.
      "nie chcę się znowu spotkać", "nie chciałbym się z nią znowu spotkać",
      "nie chciałabym się z nim znowu spotkać", "nie chciałbym się znowu spotkać",
      "NIE CHCĘ SIĘ ZNOWU SPOTKAĆ", "nie chce sie znowu spotkac",
      "nie chcę znowu się z nią spotkać", "nie chcę się znowu spotykać",
      "nie chcę ją znowu zobaczyć", "nie chciałbym jej znowu widzieć",
      "nie chcę jeszcze jednego spotkania", "nie powinniśmy się znowu spotkać",
      "nie musimy się znowu spotkać", "nie zróbmy tego jeszcze raz",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nie chcę się znowu spotkać z Marią", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("nie chcę się znowu spotkać z Marią", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nie chcę się więcej spotykać z Marią", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("nie chcę się znowu spotkać z Renée", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("nie chcę się więcej spotkać z Marią", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("chcę się znowu spotkać z Marią", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("nie chciałbym się znowu spotkać z Marią", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("nie chciałbym się znowu spotkać z Marią", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nie chcę się z Marią znowu spotkać", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("nie chcę się z Marią znowu spotkać", ["Jan"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["dziękuję jeszcze raz", "neutral", false],
      ["dziękuję", "neutral", false],
      ["dziękuję bardzo jeszcze raz", "neutral", false],
      ["nie wiem, czy chcę się z nią znowu spotkać", "neutral", false],
      ["nie wiem, czy powinniśmy się znowu spotkać", "neutral", false],
      ["nie wiem, czy chcę się znowu spotkać", "neutral", false],
      ["nie mam nadziei, że się znowu spotkamy", "neutral", false],
      ["nie było niezręcznie", "neutral", false],
      ["on nie był nieuprzejmy", "neutral", false],
      ["nie było nudno", "neutral", false],
      ["nie było okropnie", "neutral", false],
      ["jedzenie było pyszne", "neutral", false],
      ["jedzenie było fantastyczne", "neutral", false],
      ["nie podobała mi się restauracja", "neutral", false],
      ["podobało mi się jedzenie", "neutral", false],
      ["film był nudny", "neutral", false],
      ["lekcja była nudna", "neutral", false],
      ["film był fantastyczny", "neutral", false],
      ["kelnerka jest miła", "neutral", false],
      ["nauczyciel był nieuprzejmy", "neutral", false],
      ["chcę wrócić do baru", "neutral", false],
      ["dobrze wiedzieć", "neutral", false],
      ["nudzi mi się", "neutral", false],
      ["krzesło było niewygodne", "neutral", false],
      ["jestem zmęczony", "neutral", false],
      ["nie chcę znowu widzieć filmu", "neutral", false],
      ["chcę znowu zobaczyć film", "neutral", false],
      ["było późno", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["chcę kawy", "neutral", false],
      ["ona przychodzi jutro", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
