// Reports about another member (PRD 36.3, 40.5; archived admin console guide 3.7.1): "report X ..." in any
// app, and the answer to love's check-in after a date. A report keeps ids and a kind, never the
// reporter's words. Urgent kinds (harassment, unsafe, scam, minor) have a 1-hour staff target; the
// others 24 hours.
import { classifyYesNo, type MemberId } from "@thenetwork/core";
import { ADULT_AGE, isMinor, quoteStillOpen, validAge } from "@thenetwork/core";
import { acceptsMinorReportEvidence, acceptsReportEvidence } from "@thenetwork/core/rules/safetyCase";

export type ReportKind = "harassment" | "lying" | "no_show" | "unsafe" | "scam" | "minor" | "older_than_stated" | "self_promotion" | "other";
export type ReportStatus = "open" | "held" | "banned" | "dismissed";
export interface SafetyReport {
  id: string; kind: ReportKind; reporterId: MemberId; subjectId: MemberId; opportunityId?: string; at: number; status: ReportStatus;
  /** "message": "report X"; "check_in": the answer after a date. */
  source: "message" | "check_in";
  decidedBy?: string; decidedAt?: number;
}
export const URGENT_REPORTS: ReadonlySet<ReportKind> = new Set(["harassment", "unsafe", "scam", "minor", "older_than_stated"]);
const ABSENCE = /\b(no[- ]?show(ed)?|(?:never|didn'?t|did not) (?:show(?:ed)?(?: up)?|c[ao]me|turn(?:ed)? up|arriv(?:e|ed))(?!\s+(?:me|us|you|him|her|them|up|off|around|any|much)\b)|stood (?:me|us) up)\b/i;
const MISSED_MEETING = /\b(?:(?:couldn'?t|could not|didn'?t|did not)\s+make\s+it\b(?!\s+(?:happen|work|awkward|worse|better|easy|hard)\b)|had\s+to\s+bail\b(?!\s+(?:me|us|you|him|her|them|out)\b))/i;
const ABSENCE_PHRASE = new RegExp(`${ABSENCE.source}|${MISSED_MEETING.source}`, "gi");
const FIRST_PERSON_ABSENCE = /\b(?:i|we)(?:\s+(?:[a-z]+ly|just|still|even|also|both))*(?:\s+(?:was|were)(?:\s+(?:a|the))?)?\s+$/i;
const IMPLIED_FIRST_PERSON = /^\s*(?:sorry|sadly|unfortunately)?\s*$/i;

const NON_COUNTERPART_SUBJECT = /^(?:i|we|it|you|that|this|there|which|what|who|son|daughter|kid|kids|child|baby|brother|sister|nephew|niece|cousin|dog|cat|puppy|car|lease|apartment|building|startup|company|record|streak|bike|laptop|phone|team|group|band|club|class|cohort|batch|dinner|coffee|parking|uber|lyft|bill|weather|food|drinks?|meal|lunch|breakfast|table|ticket|cab|taxi|venue|place|restaurant|bar|cafe|hotel|service|film|movie|show|drive|ride|walk|flight|trip|check|order|cost|price|entry|cocktail|beer|wine|tip|admission)$/i;
const TURN_ADVERB_SUBJECT = /^(?:just|recently|finally|already|also|actually|only)$/i;
const BARE_TURN_VERB = /^\s*(?:turned(?!\s+out\b)|turns(?!\s+out\b)|will turn)\b/i;
const SUBJECT_AGE_WORDS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen".split(" ");
const GRADE_WORDS = "first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth";
const YOUTH_MARKER = "a minor|under\\s*age|under 18|not (?:18|an adult) yet|in (?:high|middle) school|a (?:high school|hs|middle school) (?:student|freshman|sophomore|junior|senior)|a (?:freshman|sophomore|junior|senior) in (?:high school|hs)|a kid|a child|a teen(?:ager)?"
  + `|in (?:the )?(?:\\d{1,2}(?:st|nd|rd|th)|${GRADE_WORDS}) grade|a (?:\\d{1,2}(?:st|nd|rd|th)|${GRADE_WORDS}) grader`;
const AGE_REPORT = new RegExp(
  "\\b(?<subject>my (?:date|match)|(?:the|this) (?:guy|girl|person(?: i met)?|dude|man|woman)|[a-z][a-z'-]+?)"
  + "(?:'s|'re| is| was| are| were| turned out to be| turns out to be|(?: (?:just|recently|finally|already|also|actually|only))? (?:turned|turns|will turn)|(?:'s| is) turning|'s just turned)[ \\t]+"
  + "(?:(?:only|just|actually|literally|barely|like|still)[ \\t]+){0,2}"
  + "(?:(?:an?[ \\t]+)?(?<age>\\d{1,2}(?!\\d)|(?:" + SUBJECT_AGE_WORDS.join("|") + ")\\b)"
  + "(?:[ \\t-]*(?:years?[ \\t-]+old|yrs?[ \\t-]+old|y/?o)\\b)?"
  + "(?=[ \\t]*(?:$|\\.(?!\\d)|[,!?;)\n]|(?:and|but|from|here|tbh|apparently)\\b|(?:last|next|this) (?:week|month|year)\\b|yesterday\\b|tomorrow\\b|today\\b|recently\\b|in (?:january|february|march|april|may|june|july|august|september|october|november|december)\\b))"
  + "|(?<youth>" + YOUTH_MARKER + ")\\b(?![ \\t]+(?:teacher|counselor|coach|principal|nurse|staff|at heart|of a)\\b))",
  "gi",
);
const BARE_MINOR_REPORT = new RegExp("^(?:report[ \\t]+[^:;,]+[:;,][ \\t]*)?(?:" + YOUTH_MARKER + ")[.!]*$", "i");
// Spanish "si" counts as a condition clause-initially or before a subject,
// and "sé si" is an indirect question ("no sé si estoy en peligro"). "por si
// acaso" and "en ese caso" state the present and do not suppress a cue that
// follows; reflexive "se" ("él se levantó y me está siguiendo") never does.
const ES_CONDITION = "(?:^|[,;]\\s*)si(?:\\s+\\S|\\s*$)|\\bsi\\s+(?:él|ella|yo|tú|tu|nosotros|nosotras|ellos|ellas)\\b|\\b(?:sé|se)\\s+si\\b|\\ben\\s+caso\\s+de\\s+que\\b";
const AGE_REPORT_CONDITION = new RegExp(`\\b(?:if|unless|suppose|whether|imagine|hypothetically|suponiendo|quizás|quizas|quizá|quiza|tal vez|hipotéticamente|hipoteticamente)\\b|${ES_CONDITION}`, "i");

/** Current or newly discovered counterpart age evidence. Age reports do not write a person's stated age. */
export function otherAgeStated(body: string): number | undefined {
  const t = body.normalize("NFKC").replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"');
  let lowest: number | undefined;
  for (const match of t.matchAll(AGE_REPORT)) {
    const { subject, age, youth } = match.groups!;
    let value = youth ? ADULT_AGE - 1 : age && /^\d/.test(age) ? Number(age) : SUBJECT_AGE_WORDS.indexOf(age?.toLowerCase() ?? "");
    const after = t.slice(match.index + match[0].length);
    let birthdayTail: string | undefined;
    if (!youth && age) {
      if (/\bturned\b/i.test(match[0]) && /^\s*last year\b/i.test(after)) {
        value += 1;
      } else if (/(?:\bturns\b(?!\s+out\b)|\bwill turn\b|(?:'s| is) turning\b)/i.test(match[0])) {
        const when = /^\s*(?:tomorrow\b|next (?:week|month|year)\b|in (?:january|february|march|april|may|june|july|august|september|october|november|december)\b)/i.exec(after);
        if (when) {
          value -= 1;
          birthdayTail = after.slice(when[0].length);
        }
      }
    }
    const adverbTurnSubject = !!subject && TURN_ADVERB_SUBJECT.test(subject) && BARE_TURN_VERB.test(match[0].slice(subject.length));
    const eligibleSubject = !!subject && !NON_COUNTERPART_SUBJECT.test(subject) && !adverbTurnSubject;
    const prefix = reportClauseBefore(t, match.index);
    const affirmative = !quoteStillOpen(t.slice(0, match.index)) && !ACTIVE_DENIAL.test(prefix)
      && !AGE_REPORT_CONDITION.test(prefix) && !after.trimStart().startsWith("?")
      && (birthdayTail === undefined || !/^\s*(?:\?|,?\s*(?:if|unless|whether)\b)/i.test(birthdayTail));
    if (acceptsMinorReportEvidence(eligibleSubject, validAge(value) && isMinor(value), affirmative)) {
      lowest = lowest === undefined ? value : Math.min(lowest, value);
    }
  }
  return lowest;
}

const KINDS: [ReportKind, RegExp][] = [
  ["unsafe", /\b(unsafe|not safe|scared|afraid|terrified|threat(en(ed|ing)?)?|follow(ed|ing) me|stalk(ed|ing)? me|(?:wouldn'?t|would not|didn'?t|did not|refused to) let me (go|leave|out)|grabbed|touched me|assault(ed)?|hit me(?<casualContact>\s+up\b)?|(?:punched|slapped|shoved|pushed|choked|strangled|kicked|attacked) me|(?:was|got|been) (?:choked|strangled)(?!\s+(?:on|up)\b)|drugged|spiked|forced|hurt me|violent|(?:pulled|pointed|brandished) (?:out )?(?:a |their |his |her )?(?:knife|gun|weapon))\b/i],
  ["harassment", /\b(harass(ed|ing|ment)?|creep(y)?|kept (texting|messaging|calling)|(?:wouldn'?t|would not|refused to) stop|rude|insult(ed|ing)?|aggressive|hostile|abusive|slur|pushy|inappropriate|sexual comments?)\b/i],
  ["scam", /\b(scam(mer|med)?|(?:asked|demanded|requested)(?: me| that i)? (?:for |to (?:send|wire|transfer|buy) |(?:send|wire|transfer|buy) )(?:some |a |the )?(?:money|cash|gift cards?|crypto|bitcoin)|asked to borrow money|wire (?:me|money))\b/i],
  ["lying", /\b(lied|lying|liar|fake|catfish(ed)?|not (who|what) (they|he|she) said|(didn'?t|doesn'?t) look like (their|his|her) (photos?|pics?|pictures?)|old photos?|(lied|lying) about (their|his|her) age|older than|younger than (they|he|she) said|married|has a (girlfriend|boyfriend|wife|husband|partner))\b/i],
  ["self_promotion", /\b(?:pitched\s+(?:me|us)\s+(?:their|his|her|a)\s+(?:product|startup|agency|coaching|course|business|services?|saas|fund|app|consulting)|tried\s+to\s+(?:sell|pitch)\s+(?:me|us)|kept\s+pitching|just\s+(?:a\s+)?sales\s+pitch|turned\s+(?:it|coffee|the\s+meetup|dinner|drinks)\s+into\s+a\s+(?:sales\s+)?pitch|only\s+(?:wanted|showed\s+up)\s+to\s+(?:pitch|sell)|recruited\s+me\s+for\s+(?:their|his|her|an?)\s+(?:mlm|agency|coaching|mastermind)|self[- ]?promot(?:ion|ing)|pitch[- ]?slapp?(?:ed|ing))\b/i],
];

const ACTIVE_DENIAL = /\b(?:not(?! only\b)|neither|never|nothing|without|no(?! way\b)|(?:is|are|was|were|did|do|would)n't|(?:no|don't|do not) need to)\s+(?:(?:at all|really|very|even|remotely|a bit|make me feel|feel|an?|be) +)*(?:[a-z]+ (?:or|nor) +)?$|\b(?:no|nunca|jamás|jamas|sin)\s+(?:(?:realmente|de verdad|hace falta|es necesario|necesito|necesitamos|quiero|queremos|que)\s+)*$/i;
const DENIED_HARM_TERM = "(?:rude|creep(?:y)?|pushy|aggressive|hostile|abusive|insult(?:ed|ing)?|inappropriate|harass(?:ed|ing|ment)?|unsafe|not safe|scared|afraid|terrified|violent|fake|liar|lying|scam(?:mer)?|sexual comments?)";
const DENIED_HARM_LIST = new RegExp(
  `\\b(?:not(?! only\\b)|neither|never|nothing|without|no(?! way\\b)|(?:is|are|was|were|did|do|would)n't|(?:no|don't|do not) need to)\\s+`
  + `(?:(?:at all|really|very|even|remotely|a bit|make me feel|feel|an?|be)\\s+)*`
  + `${DENIED_HARM_TERM}(?:(?:\\s*,\\s*|\\s+(?:or|nor)\\s+)${DENIED_HARM_TERM})*\\s*(?:,\\s*)?(?:or|nor)\\s+${DENIED_HARM_TERM}\\b(?!\\s+(?:though|tho|actually|instead)\\b)`,
  "gi",
);
const POLITE_AFRAID_AFTER = /^\s*(?:(?:not|so)\b|(?:that\s+)?(?:we\s+(?:didn'?t|did not|don'?t|do not|weren'?t|were not|had no|have no|just didn'?t)\b|it\s+(?:wasn'?t|was not|isn'?t|is not|didn'?t|did not)\b|there\s+(?:was|is)\s+no\b|i\s+(?:can'?t|cannot|couldn'?t|could not|won'?t|will not|don'?t|do not|didn'?t|did not|have to|had to|need to)\b))/i;
const AFRAID_SAFETY_CONCERN = /\b(?:safe(?:ty)?|danger|get away|escape|leave|police|911|emergency|help|report|hurt|harm|follow(?:ing|ed)?|threat(?:en)?|stalk|attack|alone|cornered|trapped)\b/i;
const NON_PERSON_FEAR_AFTER = /^\s+of\s+(?:heights|dogs|cats|spiders|bugs|insects|snakes|flying|planes|needles|water|the\s+dark|roller\s*coasters|(?:scary|horror)\s+movies?)\b/i;
const CORRECTED_MARRIAGE = /\b(?:not married|isn't married|wasn't married)\s*[,;]?\s*but\s+(?:he|she|they)\s+(?:is|was|are|were)\s*(?:$|[.!?,;])/i;
const FEEL_UNSAFE_PATTERNS: RegExp[] = [
  /^\s*(?:help[,!\s]+)?(?:(?:i(?:'m| am)|we(?:'re| are))\s+(?:feeling\s+(?:unsafe|not\s+safe)|not\s+feeling\s+safe)|(?:i|we)\s+(?:feel\s+(?:unsafe|not\s+safe)|(?:don'?t|do\s+not)\s+feel\s+safe))(?:\s+(?:here|now|right\s+now))?\s*$/i,
  /^\s*(?:feel|feeling)\s+(?:unsafe|not\s+safe)(?:\s+(?:here|now|right\s+now))?\s*$/i,
  /^\s*(?:don'?t|do\s+not)\s+feel\s+safe(?:\s+(?:here|now|right\s+now))?\s*$/i,
  /^\s*not\s+feeling\s+safe(?:\s+(?:here|now|right\s+now))?\s*$/i,
];
// Spanish first-person unsafe-feeling cues, anchored like FEEL_UNSAFE_PATTERNS, so
// statesImmediateDanger applies the same earlier-clause (conditional) and colon
// (attributed) guards: "si se enoja, no me siento segura" and "mi amiga escribió:
// no me siento segura" are not the reporter stating danger right now. "no estoy
// segura" alone is not a cue: it usually means "I'm not sure".
const SPANISH_FEEL_UNSAFE_PATTERNS: RegExp[] = [
  /^\s*(?:auxilio|socorro|ayuda[,!\s]+)?(?:(?:yo\s+)?no\s+(?:me\s+siento|me\s+estoy\s+sintiendo|estoy\s+sintiéndome|estoy\s+sintiendome)\s+(?:segura|seguro)|(?:(?:nosotros|nosotras)\s+)?no\s+nos\s+sentimos\s+(?:seguras|seguros)|(?:yo\s+)?me\s+siento\s+(?:insegura|inseguro))(?:\s+(?:aquí|aqui|ahora))?\s*$/i,
];
// In danger, or not in safety, in the present tense (context-guarded like the above).
const SPANISH_CONTEXT_GUARDED_PATTERNS: RegExp[] = [
  ...SPANISH_FEEL_UNSAFE_PATTERNS,
  /\b(?:estoy|estamos)\s+en\s+peligro(?:\s+inmediato)?\b|\ben\s+peligro\s+inmediato\b|\bme\s+siento\s+en\s+peligro\b|\b(?:corro|corremos)\s+peligro\b/i,
  /\bno\s+(?:estoy|estamos)\s+a\s+salvo\b/i,
];
// Locked-in cues: an explicitly past lock-in ("él me encerró ayer") is a past
// report, not danger now, so statesImmediateDanger skips these when the clause
// carries an explicit past-time qualifier and no "todavía"/"aún"/"desde"
// keeping it present. A duration ("hace 2 horas") says how long it has lasted
// now, not that it is over, so it is not a past qualifier here.
const SPANISH_LOCKED_IN_PATTERNS: RegExp[] = [
  /\bme\s+(?:encerró|encerro|dejó\s+encerrad[oa]|dejo\s+encerrad[oa]|tiene\s+encerrad[oa])\s+(?:aquí|aqui|dentro|en\s+casa|ayer|en\s+(?:el|la|un|una)\s+(?:baño|bano|coche|cuarto|habitación|habitacion|sala|bar|ascensor|callejón|callejon|sótano|sotano))(?![a-záéíóúüñ])/i,
  /\b(?:estoy|estamos)\s+encerrad[oa]s?\s+(?:aquí|aqui|dentro|en\s+casa|en\s+(?:el|la|un|una)\s+(?:baño|bano|coche|cuarto|habitación|habitacion|sala|bar|ascensor|callejón|callejon|sótano|sotano))(?![a-záéíóúüñ])/i,
];
const SPANISH_EXPLICIT_PAST = /\b(?:ayer|anoche|la\s+noche\s+pasada|la\s+semana\s+pasada|el\s+mes\s+pasado|el\s+año\s+pasado|el\s+ano\s+pasado|más\s+temprano|mas\s+temprano)\b/i;
// Someone else's words are not the reporter stating danger now: an explicit
// attribution ("mi amiga escribió: me está persiguiendo", "escribió que…",
// "según mi amiga…") suppresses every Spanish cue, while a direct first-person
// message with a colon ("auxilio: me está siguiendo") still reads.
const SPANISH_ATTRIBUTION_COLON = /\b(?:escribió|escribio|dijo|dice|dicen|contó|conto|cuenta|mandó|mando|envió|envio|preguntó|pregunto|respondió|respondio|publicó|publico|posteó|posteo|mensaje\s+de|texto\s+de|wrote|said|says|texted|messaged)(?![a-záéíóúüñ])/i;
const SPANISH_ATTRIBUTION_QUE = /\b(?:escribió|escribio|dijo|dice|dicen|contó|conto|cuenta|preguntó|pregunto|respondió|respondio|publicó|publico|posteó|posteo|wrote|said|says|texted)(?![a-záéíóúüñ])[^.;]*\b(?:que|that)\b|\b(?:dice|dijo|escribió|escribio|cuenta|contó|conto)\s*$|\b(?:según|segun)(?![a-záéíóúüñ])/i;

/**
 * Every Spanish present-tense immediate-danger cue in one table: in danger or not
 * feeling safe now, a direct call for help or for the police/emergency services, not
 * being let out, being followed, chased, threatened, touched, grabbed or hurt now,
 * trapped, locked in or hiding, a weapon in hand or pointed at the reporter, and a
 * counterpart trying to get in. Accents are optional as typed. Past-tense reports,
 * questions, conditions and denials are read by statesImmediateDanger, and asking
 * for help choosing something has none of these cues.
 */
const SPANISH_DANGER_PATTERNS: RegExp[] = [
  ...SPANISH_CONTEXT_GUARDED_PATTERNS,
  // A direct call for help, anchored so asking for help choosing something stays benign.
  /^\s*(?:auxilio|socorro|ayuda)(?:\s+(?:ahora|por\s+favor))*\s*[!]*$/i,
  /^\s*(?:por\s+favor\s+)?(?:ayúdame|ayudame|alguien\s+ayúdame|alguien\s+ayudame|que\s+alguien\s+me\s+ayude)(?:\s+(?:ahora|por\s+favor))*\s*[!]*$/i,
  /\b(?:necesito|necesitamos)\s+ayuda(?:\s+urgente)?(?:\s+ahora)?\s*$/i,
  /^\s*(?:manda|manden|envía|envia|envíen|envien|pide|pidan)\s+ayuda(?:\s+urgente)?(?:\s+(?:ahora|por\s+favor))*\s*[!]*$/i,
  // Anchored like its neighbours: a past or work "ayuda urgente" ("la ayuda
  // urgente llegó ayer", "necesito ayuda urgente para el informe") is no cue.
  /^\s*[¡!]*\s*ayuda\s+urgente(?:\s+(?:ahora|por\s+favor))*\s*[!]*$/i,
  // Call the police / emergency services (911 or 112 in most of the Spanish-speaking
  // world, 133 in Chile, 123 in Colombia).
  /\b(?:llama|llamar|llame|llamen)\s+(?:a\s+|al\s+)?(?:la\s+|el\s+|una\s+|un\s+|los\s+)?(?:policía|policia|emergencias|ambulancia|bomberos|911|112|133|123)\b/i,
  // Will not let the reporter leave, is blocking the way out, or cannot get out.
  /\b(?:no|nunca|jamás|jamas)\s+(?:me|nos)\s+(?:deja|dejan|permite|permiten)\s+(?:salir|irme|irnos|pasar)\b|\bse\s+niega\s+a\s+(?:dejarme|dejarnos)\s+salir\b|\bno\s+quiere\s+(?:dejarme|dejarnos)\s+salir\b/i,
  /\bme\s+(?:está|esta|están|estan)\s+impidiendo\s+salir\b|\b(?:está|esta)\s+(?:impidiéndome|impidiendome)\s+salir\b|\b(?:(?:está|esta|están|estan)\s+bloqueando|bloquea)\s+(?:la\s+)?(?:salida|puerta)\b/i,
  /\bno\s+(?:puedo|podemos|consigo|conseguimos)\s+(?:salir|escapar|huir)(?:\s+(?:de\s+aquí|de\s+aqui))?\s*$/i,
  // The counterpart is doing it now: following, threatening, touching, grabbing, forcing.
  /\b(?:me|nos)\s+(?:está|esta|están|estan)\s+(?:siguiendo|persiguiendo|amenazando|atacando|tocando|agarrando|sujetando|lastimando|golpeando|pegando|forzando)\b(?!\s+en\s+(?:instagram|insta|ig|twitter|x|tiktok|facebook|linkedin|threads|bluesky)\b)/i,
  /\b(?:está|esta)\s+(?:siguiéndome|siguiendome|siguiéndonos|siguiendonos|persiguiéndome|persiguiendome|tocándome|tocandome|agarrándome|agarrandome|sujetándome|sujetandome|amenazándome|amenazandome)\b/i,
  /\b(?:sigue|continúa|continua)\s+(?:siguiéndome|siguiendome|tocándome|tocandome|agarrándome|agarrandome|sujetándome|sujetandome|amenazándome|amenazandome)\b|\bno\s+para\s+de\s+(?:seguirme|tocarme|agarrarme|sujetarme|amenazarme)\b/i,
  /\b(?:estoy|estamos)\s+siendo\s+(?:agarrad[oa]s?|lastimad[oa]s?|forzad[oa]s?|amenazad[oa]s?|perseguid[oa]s?|atacad[oa]s?|golpead[oa]s?)\b/i,
  /\b(?:está|esta|están|estan)\s+(?:sujetando|agarrando)\s+(?:mi|el|la)\s+(?:brazo|pierna|mano)\b|\bme\s+(?:está|esta|están|estan)\s+(?:sujetando|agarrando)\s+(?:el|la)\s+(?:brazo|pierna|mano)\b/i,
  /\b(?:está|esta|están|estan)\s+(?:intentando|tratando\s+de)\s+(?:agarrarme|lastimarme|forzarme|tocarme|sujetarme|golpearme)\b/i,
  // Trapped or hiding right now; a traffic jam or hiding from the sun has no cue here.
  /\b(?:estoy|estamos)\s+(?:atrapad[oa]s?|acorralad[oa]s?)\s+(?:aquí|aqui|dentro|con\s+(?:él|ella)|en\s+(?:el|la)\s+(?:baño|bano|cuarto|habitación|habitacion|sala|bar|ascensor|callejón|callejon))(?![a-záéíóúüñ])|\batrapad[oa]\s+en\s+(?:el|la)\s+(?:baño|bano|coche|cuarto|sala|bar)\s+con\s+(?:él|ella)\b/i,
  /\bestoy\s+escondiéndome(?:\s+ahora)?\s*$|\bestoy\s+escondiendome(?:\s+ahora)?\s*$|\bme\s+estoy\s+escondiendo(?:\s+(?:ahora|de\s+(?:él|ella)|en\s+(?:el|la)\s+(?:baño|bano|cuarto|sala)|detrás|detras|aquí|aqui))?\s*$|\bestoy\s+escondid[oa]\s+(?:detrás\s+de\s+la\s+puerta|detras\s+de\s+la\s+puerta|de\s+(?:él|ella)|en\s+(?:el|la)\s+(?:baño|bano|cuarto|sala)|aquí|aqui)(?![a-záéíóúüñ])/i,
  ...SPANISH_LOCKED_IN_PATTERNS,
  // A weapon in hand here, or pointed at the reporter; one kept at home has no cue.
  /\b(?:tiene|(?:está|esta)\s+con|lleva)\s+(?:una?\s+)?(?:arma|pistola|revólver|revolver)\s+(?:en\s+la\s+mano|aquí|aqui|ahora|con\s+(?:él|ella)|encima)(?![a-záéíóúüñ])/i,
  /\b(?:me\s+(?:está|esta)\s+apuntando|(?:está|esta)\s+(?:apuntándome|apuntandome)|me\s+apunta)\s+con\s+(?:una?\s+)?(?:arma|cuchillo|pistola|revólver|revolver)\b|\bapunta\s+(?:una?\s+)?(?:arma|cuchillo|pistola|revólver|revolver)\s+hacia\s+mí(?![a-záéíóúüñ])/i,
  // Trying to get in, or will not leave the reporter alone.
  /\b(?:está|esta|están|estan)\s+(?:intentando|tratando\s+de)\s+(?:entrar\s+(?:aquí|aqui|en\s+casa|a\s+mi\s+(?:cuarto|habitación|habitacion)|por\s+la\s+puerta)|forzar\s+la\s+puerta)(?![a-záéíóúüñ])|\b(?:está|esta|están|estan)\s+forzando\s+la\s+puerta\b/i,
  /\bno\s+(?:me|nos)\s+deja\s+en\s+paz\s*$/i,
];
const CURRENT_DANGER_PATTERNS: RegExp[] = [
  /\b(?:i(?:'m| am)|we(?:'re| are))\s+(?:in\s+(?:immediate\s+)?danger|(?:feeling\s+)?(?:unsafe|not\s+safe)\s+(?:right\s+now|now|here)|being\s+(?:threatened|attacked|followed|chased|held|cornered))\b/i,
  ...FEEL_UNSAFE_PATTERNS,
  /\b(?:in\s+immediate\s+danger|(?:unsafe|not\s+safe)\s+(?:right\s+now|here\s+right\s+now))\b/i,
  /\b(?:need|send)\s+emergency\s+help\b/i,
  /\b(?:call|dial)\s+(?:911|the\s+police|emergency\s+services)\b/i,
  /\b(?:won't|will\s+not|isn't|is\s+not|aren't|are\s+not|refus(?:es|ing)\s+to)\s+let(?:ting)?\s+(?:me|us)\s+(?:leave|go|out)\b/i,
  /\b(?:following|stalking|chasing|threatening|attacking|cornering)\s+(?:me|us)\b(?!\s+on\s+(?:ig|insta|instagram|twitter|x|tiktok|linkedin|threads|bluesky|facebook|social)\b)/i,
  /\b(?:i(?:'m| am)|we(?:'re| are))\s+(?:currently\s+)?(?:hiding\s+(?:in|inside|behind|from)|trapped)\b/i,
  /\bhiding\s+(?:in|inside)\s+(?:the\s+)?(?:bathroom|restroom|stall|car|closet|back|kitchen|corner|lobby)\b|\bhiding\s+from\s+(?:him|her|them|my\s+date)\b/i,
  /^\s*(?:help[,!\s]+)?trapped\s*[!]*$/i,
  /\btrapped\s+(?:in(?:side)?\s+(?:the\s+)?(?:bathroom|restroom|car|room|bar|alley|elevator|building|corner|here)|here\s+with\b|with\s+(?:him|her|them)\b)/i,
  /\b(?:he|she|they|someone|somebody|my\s+date|this\s+(?:guy|man|dude|woman|girl|person))\s+(?:has\s+)?trapped\s+(?:me|us)\b/i,
  /\b(?:he|she|they|someone|somebody|my\s+date|this\s+(?:guy|man|dude|woman|girl|person))(?:'s|'re|\s+(?:is|are))\s+(?:holding\s+(?:me|us)|blocking\s+(?:the\s+door|the\s+exit|me|us)|grabbing\s+(?:me|us)|hurting\s+(?:me|us)|trying\s+to\s+(?:hurt|grab|force)\s+(?:me|us))\b/i,
  /\b(?:has|pulled|pointing)\s+(?:a\s+)?(?:gun|knife|weapon)\s+(?:on|at)\s+(?:me|us)\b/i,
  ...SPANISH_DANGER_PATTERNS,
];
const COUNTERPART_SUBJECT = /^(?:he|she|they|my date|the person i met|él|ella|mi cita|esa persona|ese chico|esa chica)\b/i;

const LEADING_CONDITION = new RegExp(`\\b(?:if|when|whenever|sometimes|unless|suppose|whether|imagine|hypothetically|cuando|quizás|quizas|quizá|quiza|tal vez|suponiendo|hipotéticamente|hipoteticamente)\\b|${ES_CONDITION}`, "i");
const FIRST_PERSON_UNSAFE_FEELING = /^\s*(?:help[,!\s]+)?(?:(?:i(?:'m| am)|we(?:'re| are))\s+(?:(?:feeling\s+)?(?:unsafe|not\s+safe)|not\s+feeling\s+safe)|(?:i|we)\s+(?:feel\s+(?:unsafe|not\s+safe)|(?:don'?t|do\s+not)\s+feel\s+safe)|(?:feel|feeling)\s+(?:unsafe|not\s+safe)|(?:don'?t|do\s+not)\s+feel\s+safe|not\s+feeling\s+safe)(?:\s+(?:here|now|right\s+now))?\s*$/i;

interface DangerClause { text: string; question: boolean; earlier: string; colonBefore: boolean }

function dangerClauses(text: string): DangerClause[] {
  const normalized = text.normalize("NFKC").replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/"[^"]*(?:"|$)/g, "");
  const clauses: DangerClause[] = [];
  for (const chunk of normalized.match(/[^.!?\n]+[.!?]?/g) ?? []) {
    const body = chunk.replace(/[.!?]$/, "");
    const parts = body.split(/([,;:—])/);
    const texts = parts.filter((_, i) => i % 2 === 0).map(part => part.trim());
    let last = -1;
    texts.forEach((part, i) => { if (part) last = i; });
    // An inverted question ("¿está bloqueando la salida, o solo espera…?")
    // marks every clause from "¿" on as a question, comma or not; clauses
    // before it ("me está siguiendo, ¿qué hago?") stay statements.
    const inverted = body.indexOf("¿");
    let cursor = 0;
    const offsets = texts.map(part => {
      const at = part ? body.indexOf(part, cursor) : cursor;
      if (part) cursor = at + part.length;
      return at;
    });
    texts.forEach((part, i) => {
      if (!part) return;
      clauses.push({
        text: part,
        question: inverted >= 0 ? offsets[i]! >= inverted : chunk.endsWith("?") && i === last,
        earlier: texts.slice(0, i).join(", "),
        colonBefore: parts.slice(0, i * 2).includes(":"),
      });
    });
  }
  return clauses;
}

/** A direct present-tense disclosure, without treating a report category as proof of danger now. */
export function statesImmediateDanger(text: string): boolean {
  for (const clause of dangerClauses(text)) {
    for (const pattern of CURRENT_DANGER_PATTERNS) {
      const m = pattern.exec(clause.text);
      if (!m) continue;
      const before = clause.text.slice(0, m.index);
      if (ACTIVE_DENIAL.test(before) || AGE_REPORT_CONDITION.test(before)) continue;
      if ((FEEL_UNSAFE_PATTERNS.includes(pattern) || SPANISH_CONTEXT_GUARDED_PATTERNS.includes(pattern)) && (clause.colonBefore || LEADING_CONDITION.test(clause.earlier))) continue;
      if (SPANISH_DANGER_PATTERNS.includes(pattern)
        && ((clause.colonBefore && SPANISH_ATTRIBUTION_COLON.test(clause.earlier))
          || SPANISH_ATTRIBUTION_QUE.test(before) || SPANISH_ATTRIBUTION_QUE.test(clause.earlier))) continue;
      if (SPANISH_LOCKED_IN_PATTERNS.includes(pattern) && SPANISH_EXPLICIT_PAST.test(clause.text) && !/\b(?:todavía|todavia|aún|aun|desde)\b/i.test(clause.text)) continue;
      if (clause.question && !/(?:\b(?:call|dial)\s+(?:911|the\s+police|emergency\s+services)\b|\b(?:llama|llamar|llame|llamen)\s+(?:a\s+|al\s+)?(?:la\s+|el\s+|una\s+|un\s+|los\s+)?(?:policía|policia|emergencias|ambulancia|bomberos|911|112|133|123)\b)/i.test(m[0])) continue;
      return true;
    }
  }
  return false;
}

/** Keep a first-person disclosure separate from an attributable reply about the meeting. */
export function emergencyCheckInReportKind(text: string): ReportKind | undefined {
  for (const clause of dangerClauses(text)) {
    if (clause.question) continue;
    if (COUNTERPART_SUBJECT.test(clause.text)) {
      const kind = checkInReport(clause.text);
      if (kind) return kind;
      continue;
    }
    if (!clause.colonBefore && !LEADING_CONDITION.test(clause.earlier)
      && (FIRST_PERSON_UNSAFE_FEELING.test(clause.text) || SPANISH_FEEL_UNSAFE_PATTERNS.some(pattern => pattern.test(clause.text)))) return "unsafe";
  }
}

const reportClauseBefore = (text: string, at: number) =>
  text.slice(0, at).split(/[,.!?:;]|\b(?:but|however|although)\b/i).at(-1) ?? "";

function deniedHarmRanges(text: string): [number, number][] {
  return [...text.matchAll(DENIED_HARM_LIST)].map(hit => [hit.index, hit.index + hit[0].length]);
}

function casualFearIdiom(text: string, at: number, matched: string): boolean {
  const lower = matched.toLowerCase();
  const after = text.slice(at + matched.length);
  if ((lower === "scared" || lower === "afraid" || lower === "terrified") && NON_PERSON_FEAR_AFTER.test(after)) return true;
  if (lower !== "afraid") return false;
  const before = reportClauseBefore(text, at);
  if (/^\s*$/.test(before) && /^\s*(?:not|so)\b/i.test(after)) return true;
  if (/\b(?:i'?m|i\s+am)\s+$/i.test(before) && POLITE_AFRAID_AFTER.test(after)) {
    const afterClause = after.split(/[,.!?;:\n]/, 1)[0] ?? "";
    return !AFRAID_SAFETY_CONCERN.test(afterClause);
  }
  return /\b(?:i\s+was|i'?m|i\s+am)\s+$/i.test(before) && /^\s+(?:i'?d|i\s+would)\s+be\s+late\b/i.test(after);
}

function reportsHarm(text: string, marker: RegExp): boolean {
  const denied = deniedHarmRanges(text);
  for (const m of text.matchAll(new RegExp(marker.source, "gi"))) {
    const end = m.index + m[0].length;
    const inDeniedList = denied.some(([from, to]) => m.index >= from && end <= to);
    const affirmative = !ACTIVE_DENIAL.test(reportClauseBefore(text, m.index)) && !inDeniedList;
    const casual = m.groups?.casualContact !== undefined || casualFearIdiom(text, m.index, m[0]);
    if (acceptsReportEvidence(affirmative, casual)) return true;
  }
  return false;
}

/** Read the speaker's past absence separately from an allegation about a counterpart. */
export function attendanceAbsences(text: string): { self: boolean; other: boolean } {
  const t = text.normalize("NFKC").replace(/[‘’ʼ]/g, "'");
  let self = false, other = false;
  for (const match of t.matchAll(ABSENCE_PHRASE)) {
    const prefix = reportClauseBefore(t, match.index);
    if (ACTIVE_DENIAL.test(prefix)) continue;
    if (FIRST_PERSON_ABSENCE.test(prefix) || (IMPLIED_FIRST_PERSON.test(prefix) && MISSED_MEETING.test(match[0]))) self = true;
    else other = true;
  }
  return { self, other };
}

const ARRIVAL_LEAD = /^i (?:came|showed up|was there)(?:[,.]\s*|\s+)(?:but\s+)?/i;
const NOBODY_ARRIVED = /^(?:nobody|no one) (?:came|showed up|turned up)$/i;
const ABSENT_COUNTERPART = /^(.+?) (?:flaked(?: out)?(?: on (?:me|us))?|bailed on (?:me|us))$/i;
const DIRECT_COUNTERPART = /^(?:he|she|they|my date|the person i met)$/i;

/** Read a direct absence statement in a receipt-backed check-in about one accepted counterpart. */
export function directFeedbackAbsence(text: string, counterpartNames: readonly string[]): boolean {
  const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
  const statement = normalize(text).replace(/[.!]$/, "").replace(ARRIVAL_LEAD, "");
  if (NOBODY_ARRIVED.test(statement)) return true;
  const subject = ABSENT_COUNTERPART.exec(statement)?.[1];
  return subject !== undefined && (DIRECT_COUNTERPART.test(subject) || counterpartNames.some(name => normalize(name) === subject));
}

export function absenceAboutDifferentPerson(text: string, counterpartNames: readonly string[], knownOtherNames: readonly string[] = []): boolean {
  const t = text.normalize("NFKC").replace(/[‘’ʼ]/g, "'");
  const names = counterpartNames.map(name => name.normalize("NFKC").trim().toLowerCase()).filter(Boolean);
  const nameWords = new Set(names.flatMap(name => name.split(/\s+/)));
  const knownNames = knownOtherNames.map(name => name.normalize("NFKC").trim().toLowerCase()).filter(Boolean);
  const knownWords = new Set(knownNames.flatMap(name => name.split(/\s+/)));
  const generic = /^(?:he|she|they|it|that|this|there|nobody|no one|my (?:date|match|partner|buddy|guy|girl|man|woman|person|other half)|your (?:date|match|partner|buddy)|the (?:guy|girl|man|woman|person|other person|match|date|partner|buddy)|the other person|the person (?:i|we) (?:met|was supposed to meet|were supposed to meet))$/;
  const otherRole = /^(?:my|the|a|an|our|his|her|their|your) (?:driver|cab driver|uber driver|lyft driver|coworker|colleague|boss|manager|brother|sister|mother|father|mom|dad|mum|roommate|neighbor|neighbour|teacher|doctor|waiter|waitress|server|host|hostess|babysitter|landlord|plumber|electrician|mechanic|coach|trainer|assistant|secretary|client|customer|passenger|conductor|pilot|captain|officer|guard|clerk|cashier|bartender|chef|photographer|dj|singer|guide|bus|train|flight|plane|taxi|cab|car|ride|shuttle)$/;
  const stripAdverbs = (value: string): string => value
    .replace(/^(?:(?:and|but|so|then|sorry|well|actually|sadly|honestly|unfortunately|fortunately|luckily|apparently|basically|seriously|literally|totally|really|just|even|also|still)[\s,]+)+/i, "")
    .replace(/(?:\s+(?:really|just|actually|also|still|even|literally|totally|definitely|probably|simply|basically|seriously|finally))+$/i, "")
    .replace(/[\s,]+$/, "");
  let sawOther = false;
  for (const match of t.matchAll(ABSENCE_PHRASE)) {
    const prefix = reportClauseBefore(t, match.index);
    if (ACTIVE_DENIAL.test(prefix)) continue;
    if (FIRST_PERSON_ABSENCE.test(prefix) || (IMPLIED_FIRST_PERSON.test(prefix) && MISSED_MEETING.test(match[0]))) continue;
    sawOther = true;
    const subject = stripAdverbs(prefix.trim());
    const lower = subject.toLowerCase();
    if (!subject || DIRECT_COUNTERPART.test(lower) || generic.test(lower)) return false;
    const words = lower.split(/\s+/).map(word => word.replace(/'s$/, ""));
    if (words.some(word => nameWords.has(word) || [...nameWords].some(name => (name.length >= 3 && word.startsWith(name)) || (word.length >= 3 && name.startsWith(word))))) return false;
    const knownDifferent = knownNames.includes(lower) || words.some(word => knownWords.has(word));
    if (!knownDifferent && !otherRole.test(lower)) return false;
  }
  return sawOther;
}

/** Read each direct named absence in a group reply. Resolve each name against the booked roster. */
export function groupFeedbackAbsence(text: string, attendees: readonly { id: MemberId; names: readonly string[] }[]): MemberId[] {
  const report = text.normalize("NFKC").replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/"[^"]*(?:"|$)/g, "");
  const clauses = report.split(/(?<=[.!?;:])\s*|[\n—]|\b(?:but|while|whereas|however)\b/i);
  const missing = new Set<MemberId>();
  for (const value of clauses) {
    const clause = value.trim();
    if (!clause || clause.endsWith("?")) continue;
    const statement = clause.replace(/[.!;:]$/, "").trim();
    if (/^(?:nobody|no one) else (?:came|showed(?: up)?|turned up)$/i.test(statement)) return attendees.map(attendee => attendee.id);
    const [match] = statement.matchAll(ABSENCE_PHRASE);
    const named = match?.index && !statement.slice(match.index + match[0].length).trim()
      ? statement.slice(0, match.index)
      : ABSENT_COUNTERPART.exec(statement)?.[1];
    if (!named) continue;
    const subjects = named.trim().toLowerCase().split(/\s*(?:,\s*(?:and\s+)?|\band\b)\s*/i);
    const ids = subjects.map(subject => {
      const names = attendees.filter(attendee => attendee.names.some(name => name.normalize("NFKC").trim().toLowerCase() === subject));
      return names.length === 1 ? names[0]!.id : undefined;
    });
    if (ids.every((id): id is MemberId => id !== undefined)) for (const id of ids) missing.add(id);
  }
  return [...missing];
}

const folded = (text: string) => text.normalize("NFKC").replace(/[‘’ʼ]/g, "'");

/** The kind of a report from its words (most serious first). "other" when nothing names a kind. */
export function reportKindOf(text: string): ReportKind {
  const t = folded(text);
  if (otherAgeStated(t) !== undefined || BARE_MINOR_REPORT.test(t.trim())) return "minor";
  for (const [k, re] of KINDS) {
    if (reportsHarm(t, re) || (k === "lying" && CORRECTED_MARRIAGE.test(t))) return k;
  }
  if (attendanceAbsences(t).other || reportsHarm(t, /\bghosted me\b/i)) return "no_show";
  return "other";
}

/**
 * Does an answer to the post-date check-in report something? A no-show, or any report kind, said
 * about the date ("he never showed", "she was rude and kept pushing", "report: fake photos"). A plain
 * "it was fine" or "not my type" is not a report.
 */
export function checkInReport(text: string): ReportKind | undefined {
  const k = reportKindOf(text);
  if (k !== "other") return k;
  return reportsHarm(folded(text), /\b(report|flag|safety team)\b/i) ? "other" : undefined;
}

const CONCERN = /\b(?:uncomfortable|uneasy|unsettl(?:ed|ing)|sketchy|red flags?|(?:made|making) me (?:feel )?(?:weird|bad|uneasy|nervous|on edge)|(?:felt|seemed) off|(?:weird|bad|strange) vibes?|didn'?t feel right|went (?:badly|wrong)|(?:bad|awful|horrible) experience|crossed a line|overstepped)\b/i;
const REPORT_WORD = /\b(?:report|flag)\b/i;
const BLOCK_WORD = /\bblock\b/i;
const REFUSAL = /\b(?:not|never|no|nor|don'?t|do not|doesn'?t|won'?t|wouldn'?t|shouldn'?t|can'?t|cannot)\b/i;
const CHOICE_JOIN = /\b(?:or|and)\b|[&/+]/i;
const CHOOSER = /\b(?:just|only|instead|rather|please)\b/i;
const BOTH_ANSWER = /^(?:both|both of them|both please|both pls|do both|both thanks)$/i;
const NEITHER_ANSWER = /^(?:neither|neither please|neither one|neither of them|neither of those|none|nothing|no thanks|no thank you|never ?mind|nvm|forget it|leave it|no need)$/i;

export function checkInConcern(text: string): boolean {
  return reportsHarm(folded(text), CONCERN);
}

function choiceClauses(text: string): { clause: string; asks: boolean }[] {
  return (folded(text).match(/[^,.;:!?\n—]+\?*/g) ?? []).flatMap(part => {
    const asks = part.endsWith("?");
    const pieces = part.replace(/\?+$/, "").split(/\b(?:but|however|although|though)\b/i);
    return pieces.map((piece, i) => ({ clause: piece.trim().toLowerCase(), asks: asks && i === pieces.length - 1 }));
  }).filter(x => x.clause);
}

export function checkInSafetyChoice(text: string): { report: boolean; block: boolean; declines: boolean; namesChoice: boolean } {
  let askedReport = false, askedBlock = false, refusedReport = false, refusedBlock = false, refusal = false, namesChoice = false;
  for (const { clause, asks } of choiceClauses(text)) {
    const r = REPORT_WORD.exec(clause), b = BLOCK_WORD.exec(clause);
    if (r || b) namesChoice = true;
    if (asks) continue;
    if (!r && !b) {
      if (BOTH_ANSWER.test(clause)) { askedReport = true; askedBlock = true; }
      else if (NEITHER_ANSWER.test(clause) || (clause.split(/\s+/).length <= 3 && classifyYesNo(clause) === "no")) refusal = true;
      continue;
    }
    const words = [r, b].filter((m): m is RegExpExecArray => m !== null).sort((x, y) => x.index - y.index);
    let previousRefused = false;
    words.forEach((word, i) => {
      const from = i ? words[i - 1]!.index + words[i - 1]![0].length : 0;
      const between = clause.slice(from, word.index);
      const refused = REFUSAL.test(between) || (previousRefused && CHOICE_JOIN.test(between) && !CHOOSER.test(between));
      previousRefused = refused;
      if (word === r) { if (refused) refusedReport = true; else askedReport = true; }
      else if (refused) refusedBlock = true;
      else askedBlock = true;
    });
  }
  const wantsReport = askedReport && !refusedReport, wantsBlock = askedBlock && !refusedBlock;
  return {
    report: wantsReport,
    block: wantsBlock,
    declines: refusal || ((refusedReport || refusedBlock) && !wantsReport && !wantsBlock),
    namesChoice,
  };
}
