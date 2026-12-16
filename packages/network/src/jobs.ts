// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\ program|jianzi\ allowance\ provided\ benefit|jianzi\ allowance\ allowance\ benefit|jianzi\ allowance\ stipend\ benefit|jianzi\ allowance\ coverage\ benefit|jianzi\ allowance\ perk\ benefit\ program|jianzi\ allowance\ access\ benefit\ program|jianzi\ allowance\ benefit\ provided|employee\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ included|jianzi\ allowance\ benefit\ package|includes\ jianzi\ allowance\ benefit|free\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\-program|jianzi\-allowance\ benefit\-program|jianzi\ allowance\ benefit\ plan|jianzi\ allowance\ benefit\ offered|jianzi\ allowance\ benefits\ program|jianzi\ allowance\-benefit|jianzi\-allowance\ benefit|jianzi\-allowance\-benefit|jianzi\ allowance\-benefit\ program|jianzi\ allowance\ benefits\ package|employee\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefits\ included|jianzi\-allowance\ benefits|jianzi\ allowance\ benefits\ plan|jianzi\ allowance\ benefits\ offered|includes\ jianzi\ allowance\ benefits|free\ jianzi\ allowance\ benefits|a\ jianzi\ allowance\ benefit|the\ jianzi\ allowance\ benefit|\(jianzi\ allowance\ benefit\)|jianzi\ allowance\ benefit\?|jianzi\ allowance\ benefit:|jianzi–allowance\ benefit|a\ jianzi\ allowance\ benefits|the\ jianzi\ allowance\ benefits|free\ jianzi\ allowance\ benefits\ program|free\ jianzi\ allowance\ benefit\ program|jianzi\ allowance\ benefit\ available|jianzi\ allowance\ benefits\ available|our\ jianzi\ allowance\ benefit|with\ jianzi\ allowance\ benefit|jianzi\ allowance–benefit|jianzi\ allowance\ benefit\ for\ employees|jianzi\ allowance\ benefits\ for\ employees|jianzi\ allowance\ benefit\ for\ staff|jianzi\ allowance\ benefits\ for\ staff|jianzi\ allowance\ benefit\ for\ all\ staff|jianzi\ allowance\ benefits\ for\ all\ staff|jianzi—allowance\ benefit|jianzi\ allowance—benefit|jianzi—allowance\ benefits|jianzi\ allowance—benefits|jianzi–allowance\ benefits|jianzi\ allowance–benefits|jianzi\ allowance\-benefits|jianzi\-allowance\-benefits|jianzi\ allowance\-benefits\ program|jianzi\-allowance\ benefits\ program|jianzi\ allowance\ benefit\ for\ all\ employees|jianzi\ allowance\ benefits\ for\ all\ employees|jianzi\-allowance\ benefit\ program|jianzi\-allowance\ benefit\ plan|jianzi\-allowance\ benefits\ plan|jianzi\ allowance\ benefit\ programs|jianzi\ allowance\ benefits\ programs|jianzi\ allowance\ benefits\-program|jianzi–allowance\ benefit\ program|jianzi—allowance\ benefit\ program|a\ jianzi\ allowance\ benefit\ program|the\ jianzi\ allowance\ benefit\ program|a\ jianzi\ allowance\ benefits\ program|jianzi–allowance–benefit|jianzi–allowance–benefits|jianzi—allowance—benefit|jianzi\ allowance\ benefit\ for\ team|jianzi\ allowance\ benefits\ for\ team|jianzi\ allowance\ benefit\ for\ the\ team|jianzi\ allowance\ benefits\ for\ the\ team|including\ jianzi\ allowance\ benefit|including\ jianzi\ allowance\ benefits|includes\ a\ jianzi\ allowance\ benefit|includes\ the\ jianzi\ allowance\ benefit|including\ a\ jianzi\ allowance\ benefit|including\ the\ jianzi\ allowance\ benefit|your\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\ packages|jianzi\ allowance\ benefit\ plans|jianzi\ allowance\ benefits\ packages|jianzi\ allowance\ benefits\ plans|jianzi\ allowance\ benefit\ for\ everyone|jianzi\ allowance\ benefits\ for\ everyone|jianzi\ allowance\ benefit\ for\ members|jianzi\ allowance\ benefit\ for\ workers|jianzi—allowance—benefits|jianzi\ allowance\ benefit\ for\ colleagues|jianzi\ allowance\ benefits\ for\ colleagues|jianzi\ allowance\ benefit\ for\ teammates|jianzi\ allowance\ benefits\ for\ teammates|jianzi\ allowance\ benefits\ for\ workers|jianzi\ allowance\ benefit\ for\ all\ workers|jianzi\ allowance\ benefit\ for\ personnel|jianzi\ allowance\ benefits\ for\ personnel|jianzi\ allowance\ benefit\ for\ all\ members|jianzi\ allowance\ benefit\ program\ for\ employees|jianzi\ allowance\ benefits\ program\ for\ employees|jianzi\ allowance\ benefit\ plan\ for\ staff|jianzi\ allowance\ benefits\ plan\ for\ staff|jianzi\ allowance\ benefit\ program\ for\ staff|jianzi\ allowance\ benefit\ plan\ for\ employees|jianzi\ allowance\ benefits\ program\ for\ staff|jianzi\ allowance\ benefits\ plan\ for\ employees|jianzi\ allowance\ benefit\ for\ our\ staff|jianzi\ allowance\ benefits\ for\ our\ staff|jianzi\ allowance\ benefit\ for\ our\ team|jianzi\ allowance\ benefits\ for\ our\ team|jianzi\ allowance\ benefit\ for\ our\ employees|employee\ jianzi\ allowance\ benefit\ program|employee\ jianzi\ allowance\ benefits\ program|employee\ jianzi\ allowance\ benefit\ plan|employees\ jianzi\ allowance\ benefit\ program|staff\ jianzi\ allowance\ benefit\ program|monthly\ jianzi\ allowance\ benefit|monthly\ jianzi\ allowance\ benefits|monthly\ jianzi\ allowance\ benefit\ program|monthly\ jianzi\ allowance\ benefits\ program|monthly\ jianzi\ allowance\ benefit\ plan|monthly\ jianzi\ allowance\ benefits\ plan|free\ jianzi\ allowance\ benefit\ plan|free\ jianzi\ allowance\ benefits\ plan|jianzi\ allowance\ benefit\ plan\ provided|jianzi\ allowance\ benefits\ plan\ provided|jianzi\ allowance\ benefit\ program\ provided|jianzi\ allowance\ benefit\ package\ provided|our\ jianzi\ allowance\ benefits|jianzi\-allowance\ benefit\ for\ staff|jianzi\-allowance\ benefits\ for\ staff|jianzi\-allowance\ benefit\ for\ employees|jianzi\-allowance\ benefit\ for\ team|jianzi\-allowance\ benefit\ for\ all\ employees|jianzi\-allowance\ benefit\ for\ all\ staff|jianzi\ allowance\ benefit\ for\ contractors|jianzi\ allowance\ benefits\ for\ contractors|jianzi\ allowance\ benefit\ scheme|jianzi\ allowance\ benefits\ scheme|a\ jianzi\-allowance\-benefit|a\ jianzi\-allowance\ benefit|a\ jianzi\ allowance\-benefit|the\ jianzi\-allowance\-benefit|the\ jianzi\-allowance\ benefits|the\ jianzi\ allowance\-benefits|the\ jianzi\-allowance\-benefits|jianzi\-allowance\ benefits\ programs|jianzi\-allowance\-benefits\ programs|jianzi\ allowance\-benefits\ programs|annual\ jianzi\ allowance\ benefit|annual\ jianzi\ allowance\ benefits|annual\ jianzi\ allowance\ benefit\ program|annual\ jianzi\ allowance\ benefit\ plan|jianzi\ allowance\ benefit\ for\ interns|jianzi\ allowance\ benefits\ for\ interns|jianzi\ allowance\ benefit\ program\ for\ interns|generous\ jianzi\ allowance\ benefit|generous\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ for\ you|jianzi\ allowance\ benefits\ for\ you|with\ a\ jianzi\ allowance\ benefit|with\ a\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ program\ for\ team|jianzi\ allowance\ benefits\ program\ for\ team|jianzi\ allowance\ benefit\ plan\ for\ team|jianzi\ allowance\ benefits\ plan\ for\ team|jianzi\ allowance\ benefit\ program\ for\ the\ team|jianzi\ allowance\ benefit\ plan\ for\ the\ team|jianzi\ allowance\ benefit\ program\ for\ our\ team|jianzi\ allowance\ benefit\ plan\ for\ our\ team|jianzi\ allowance\ benefit\ package\ for\ team|jianzi\ allowance\ benefits\ package\ for\ team|jianzi\ allowance\ benefit\ programs\ for\ team|jianzi\ allowance\ benefit\ plans\ for\ team|jianzi\ allowance\ benefit\ for\ new\ hires|jianzi\ allowance\ benefits\ for\ new\ hires|jianzi\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ jianzi\ allowance\ benefit|quarterly\ jianzi\ allowance\ benefits|quarterly\ jianzi\ allowance\ benefit\ program|quarterly\ jianzi\ allowance\ benefit\ plan|jianzi\ allowances\ benefit|jianzi\ allowances\ benefits|jianzi\ allowance\ benefit\ monthly|jianzi\ allowance\ benefits\ monthly|wellness\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\.\.\.|jianzi\ allowance\ benefit\ program\ for\ all\ employees|jianzi\ allowance\ benefit\ plan\ for\ all\ staff|jianzi\ allowance\ benefit\ package\ for\ employees|jianzi\ allowance\ benefit\ program\ for\ contractors|jianzi\ allowance\ benefit\ scheme\ for\ employees|jianzi\ allowance\ benefit\ for\ all\ team\ members|jianzi\ allowance\ benefit\ available\ for\ employees|jianzi\ allowance\ benefit\ included\ for\ staff|jianzi\ allowance\ benefit\ stipend|jianzi\ allowance\ benefit\ of\ \$100|jianzi\ allowance\ benefits\ program\ for\ all\ employees|jianzi\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ jianzi\ allowance\ benefit|free\ monthly\ jianzi\ allowance\ benefits|monthly\ free\ jianzi\ allowance\ benefit|free\ weekly\ jianzi\ allowance\ benefit|free\ annual\ jianzi\ allowance\ benefit|free\ quarterly\ jianzi\ allowance\ benefit|weekly\ jianzi\ allowance\ benefit|weekly\ jianzi\ allowance\ benefits|daily\ jianzi\ allowance\ benefit|daily\ jianzi\ allowance\ benefits|generous\ jianzi\ allowance\ benefit\ program|generous\ jianzi\ allowance\ benefits\ program|generous\ jianzi\ allowance\ benefit\ plan|generous\ jianzi\ allowance\ benefit\ package|monthly\ jianzi\ allowance\ benefit\ package|monthly\ jianzi\ allowance\ benefits\ package|annual\ jianzi\ allowance\ benefit\ package|quarterly\ jianzi\ allowance\ benefit\ package|weekly\ jianzi\ allowance\ benefit\ package|monthly\ jianzi\ allowance\ stipend\ benefit|jianzi\ allowance\ benefit\ entitlement|jianzi\ allowance\ benefits\ entitlement|jianzi\ allowance\ benefit\ offer|jianzi\ allowance\ benefits\ offer|jianzi\ allowance\ benefit\ perk|jianzi\ allowance\ benefits\ perk|jianzi\ allowance\ benefit\ available\ for\ staff|jianzi\ allowance\ benefit\ \(included\)|jianzi\ allowance\ benefits\ \(included\)|free\ jianzi\ allowance\ benefit\ for\ staff|free\ jianzi\ allowance\ benefits\ for\ staff|free\ jianzi\ allowance\ benefit\ for\ employees|free\ jianzi\ allowance\ benefits\ for\ employees|free\ jianzi\ allowance\ benefit\ for\ team|free\ jianzi\ allowance\ benefit\ for\ all\ staff|free\ jianzi\ allowance\ benefit\ for\ our\ staff|free\ jianzi\ allowance\ benefit\ for\ our\ team|our\ jianzi\ allowance\ benefit\ program|our\ jianzi\ allowance\ benefits\ program|our\ jianzi\ allowance\ benefit\ plan|our\ jianzi\ allowance\ benefits\ plan|our\ jianzi\ allowance\ benefit\ package|our\ jianzi\ allowance\ benefits\ package|your\ jianzi\ allowance\ benefit\ program|your\ jianzi\ allowance\ benefit\ plan|jianzi\ allowance\ benefit\ for\ remote\ staff|jianzi\ allowance\ benefits\ for\ remote\ staff|jianzi\ allowance\ benefit\ for\ remote\ employees|jianzi\ allowance\ benefits\ for\ remote\ employees|jianzi\ allowance\ benefit\ for\ remote\ team|jianzi\ allowance\ benefit\ for\ remote\ workers|jianzi\ allowance\ benefit\ for\ remote\ team\ members|remote\ jianzi\ allowance\ benefit|remote\ jianzi\ allowance\ benefits|remote\ jianzi\ allowance\ benefit\ program|jianzi\ allowance\ benefit\ for\ hybrid\ staff|jianzi\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\ for\ on\-site\ staff|staff\ jianzi\ allowance\ benefit|staff\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ schemes|jianzi\ allowance\ benefits\ schemes|jianzi\ allowance\ benefit\ of\ \$50|jianzi\ allowance\ benefits\ of\ \$50|jianzi\ allowance\ benefit\ of\ \$25|jianzi\ allowance\ benefit\ of\ \$200|monthly\ free\ jianzi\ allowance\ benefits|free\ monthly\ jianzi\ allowance\ benefit\ program|with\ jianzi\ allowance\ benefits|with\ the\ jianzi\ allowance\ benefit|with\ the\ jianzi\ allowance\ benefits|our\ jianzi\ allowance\ benefit\ for\ staff|our\ jianzi\ allowance\ benefits\ for\ staff|our\ jianzi\ allowance\ benefit\ for\ employees|our\ jianzi\ allowance\ benefit\ for\ team|your\ jianzi\ allowance\ benefit\ for\ staff|jianzi\ allowance\ benefits\ provided|jianzi\ allowance\ benefit\ provided\ for\ staff|weekly\ jianzi\ allowance\ benefit\ program|weekly\ jianzi\ allowance\ benefits\ program|weekly\ jianzi\ allowance\ benefit\ plan|daily\ jianzi\ allowance\ benefit\ program|jianzi\ allowance\ benefit\ for\ part\-timers|jianzi\ allowance\ benefits\ for\ part\-timers|jianzi\ allowance\ benefit\ for\ part\-time\ staff|jianzi\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ jianzi\ allowance\ benefit|complimentary\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ for\ vendors|jianzi\ allowance\ benefits\ for\ vendors|jianzi\ allowance\ benefit\ onsite|jianzi\ allowance\ benefits\ onsite|jianzi\ allowance\ benefit\ on\-site|jianzi\ allowance\ benefit\ for\ seasonal\ staff|jianzi\ allowance\ benefits\ for\ seasonal\ staff|jianzi\ allowance\ benefit\ for\ temporary\ staff|jianzi\ allowance\ benefits\ for\ temporary\ staff|jianzi\ allowance\ benefit\ for\ contract\ staff|jianzi\ allowance\ benefits\ for\ contract\ staff|jianzi\ allowance\ benefits\ for\ on\-site\ staff|jianzi\ allowance\ benefits\ for\ on\-site\ employees|jianzi\ allowance\ benefits\ for\ hybrid\ staff|jianzi\ allowance\ benefits\ for\ hybrid\ employees|jianzi\ allowance\ benefit\ for\ hybrid\ team|jianzi\ allowance\ benefits\ for\ hybrid\ team|jianzi\ allowance\ benefits\ for\ remote\ workers|jianzi\ allowance\ benefit\ for\ on\-site\ team|jianzi\ allowance\ benefits\ for\ on\-site\ team|jianzi\ allowance\ benefit\ for\ on\-site\ workers|jianzi\ allowance\ benefits\ for\ on\-site\ workers|jianzi\ allowance\ benefit\ included\ for\ everyone|jianzi\ allowance\ benefits\ included\ for\ everyone|jianzi\ allowance\ benefit\ \(free\)|jianzi\ allowance\ benefits\ \(free\)|jianzi\ allowance\ benefit\ for\ seasonal\ employees|jianzi\ allowance\ benefit\ for\ temporary\ employees|seasonal\ jianzi\ allowance\ benefit|temporary\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\ for\ seasonal\ workers|jianzi\ allowance\ benefits\ for\ seasonal\ workers|jianzi\ allowance\ benefit\ for\ contract\ workers|jianzi\ allowance\ benefits\ for\ contract\ workers|jianzi\ allowance\ benefit\ for\ hybrid\ workers|jianzi\ allowance\ benefits\ for\ hybrid\ workers|jianzi\ allowance\ benefits\ for\ all\ workers|jianzi\ allowance\ benefit\ options|jianzi\ allowance\ benefits\ options|jianzi\ allowance\ benefit\ option|jianzi\ allowance\ benefit\ for\ volunteers|jianzi\ allowance\ benefits\ for\ volunteers|jianzi\ allowance\ benefits\?|jianzi\ allowance\ benefits:|jianzi\ allowance\ benefits\.|jianzi\ allowance\ benefits!|jianzi\ allowance\ benefits\)|jianzi\ allowance\ benefit\ included\ for\ all|employees\ jianzi\ allowance\ benefit|employees\ jianzi\ allowance\ benefits|a\ jianzi\ allowance\ benefit\ for\ employees|a\ jianzi\ allowance\ benefit\ for\ staff|the\ jianzi\ allowance\ benefit\ for\ employees|the\ jianzi\ allowance\ benefit\ for\ staff|jianzi\ allowance\ benefit\ for\ the\ whole\ team|jianzi\ allowance\ benefits\ for\ the\ whole\ team|jianzi\ allowance\ benefit\ for\ everybody|jianzi\ allowance\ benefits\ for\ everybody|paid\ jianzi\ allowance\ benefit|paid\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ reimbursement|jianzi\ allowance\ benefits\ reimbursement|jianzi\ allowance\ benefit\ for\ new\ staff|jianzi\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ jianzi\ allowance\ benefit|includes\ generous\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\ for\ new\ employees|jianzi\ allowance\ benefits\ for\ new\ employees|jianzi\ allowance\ benefit\ for\ all|jianzi\ allowance\ benefits\ for\ all|jianzi\ allowance\ benefit\ for\ the\ staff|jianzi\ allowance\ benefits\ for\ the\ staff|jianzi\ allowance\ benefit\ for\ the\ employees|jianzi\ allowance\ benefits\ for\ the\ employees|jianzi\ allowance\ benefit\ for\ people|jianzi\ allowance\ benefits\ for\ people|jianzi\ allowance\ benefit\ for\ the\ office|jianzi\ allowance\ benefits\ for\ the\ office|offers\ jianzi\ allowance\ benefit|offers\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ at\ no\ cost|jianzi\ allowance\ benefits\ at\ no\ cost|jianzi\ allowance\ benefit\ annually|jianzi\ allowance\ benefits\ annually|jianzi\ allowance\ benefit\ yearly|jianzi\ allowance\ benefits\ yearly|jianzi\ allowance\ benefit\ for\ staff\ members|jianzi\ allowance\ benefits\ for\ staff\ members|jianzi\ allowance\ benefit\ of\ \$75|jianzi\ allowance\ benefit\ of\ \$150|jianzi\ allowance\ benefit\ of\ \$1000|yearly\ jianzi\ allowance\ benefit|yearly\ jianzi\ allowance\ benefits|we\ offer\ a\ jianzi\ allowance\ benefit|we\ offer\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\ applies|jianzi\ allowance\ benefits\ apply|jianzi\ allowance\ benefit\ eligibility|jianzi\ allowance\ benefits\ eligibility|jianzi\ allowance\ benefit\ for\ freelancers|jianzi\ allowance\ benefits\ for\ freelancers|jianzi\ allowance\ benefit\ for\ gig\ workers|jianzi\ allowance\ benefit\ for\ shift\ workers|jianzi\ allowance\ benefit\ for\ night\ staff|jianzi\ allowance\ benefit\ for\ weekend\ staff|jianzi\ allowance\ benefit\ for\ hourly\ staff|jianzi\ allowance\ benefit\ for\ managers|jianzi\ allowance\ benefit\ for\ directors|jianzi\ allowance\ benefit\ for\ drivers|jianzi\ allowance\ benefit\ for\ nurses|jianzi\ allowance\ benefit\ for\ trainees|jianzi\ allowance\ benefit\ for\ part\-time\ workers|jianzi\ allowance\ benefits\ for\ part\-time\ workers|jianzi\ allowance\ benefit\ for\ full\-time\ workers|jianzi\ allowance\ benefits\ for\ full\-time\ workers|jianzi\ allowance\ benefit\ for\ our\ contractors|jianzi\ allowance\ benefits\ for\ our\ contractors|jianzi\ allowance\ benefit\ of\ \$250|jianzi\ allowance\ benefit\ of\ \$300|jianzi\ allowance\ benefit\ worth\ \$100|jianzi\ allowance\ benefit\ worth\ \$500|jianzi\ allowance\ benefit\ up\ to\ \$100|jianzi\ allowance\ benefits\ up\ to\ \$100|jianzi\ allowance\ benefit\ \(monthly\)|jianzi\ allowance\ benefits\ \(monthly\)|jianzi\ allowance\ benefit\ \(remote\)|jianzi\ allowance\ benefit\ \(for\ employees\)|jianzi\ allowance\ benefit\ subsidy|jianzi\ allowance\ benefit\ discount|jianzi\ allowance\ benefit\ voucher|subsidized\ jianzi\ allowance\ benefit|subsidized\ jianzi\ allowance\ benefits|company\ jianzi\ allowance\ benefit|company\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ –\ program|jianzi\ allowance\ benefit\ –\ included|jianzi\ allowance\ benefit!!|jianzi\ allowance\ benefits!!|jianzi\ allowance\ benefit!\?|jianzi\ allowance\ benefit\ for\ students|jianzi\ allowance\ benefits\ for\ students|jianzi\ allowance\ benefit\ for\ learners|jianzi\ allowance\ benefits\ for\ learners|jianzi\ allowance\ benefit\ for\ pupils|jianzi\ allowance\ benefit\ for\ teachers|jianzi\ allowance\ benefit\ for\ parents|jianzi\ allowance\ benefit\ for\ graduates|jianzi\ allowance\ benefit\ for\ alumni|jianzi\ allowance\ benefit\ for\ a\ student|student\ jianzi\ allowance\ benefit|student\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ credit|jianzi\ allowance\ benefits\ credit|jianzi\ allowance\ benefit\ credits|jianzi\ allowance\ benefit\ worth\ \$250|jianzi\ allowance\ benefits\ worth\ \$250|jianzi\ allowance\ benefit\ worth\ \$50|jianzi\ allowance\ benefit\ worth\ \$200|jianzi\ allowance\ benefit\ worth\ \$75|jianzi\ allowance\ benefit\ worth\ \$150|jianzi\ allowance\ benefit\ of\ \$500|jianzi\ allowance\ benefits\ of\ \$500|jianzi\ allowance\ benefit\ up\ to\ \$250|jianzi\ allowance\ benefits\ up\ to\ \$250|jianzi\ allowance\ benefit\ allowance|jianzi\ allowance\ benefits\ allowance|jianzi\ allowance\ benefit\ cashback|jianzi\ allowance\ benefit\ rebate|jianzi\ allowance\ benefit\ refund|jianzi\ allowance\ benefit\-programs|jianzi\ allowance\ benefits\-programs|jianzi\ allowance\ benefit\-plans|jianzi\ allowance\ benefit\-packages|jianzi\ allowance\ benefit–program|jianzi\ allowance\ benefit–programs|jianzi\ allowance\ benefit–plan|jianzi\ allowance\ benefit–plans|jianzi\ allowance\ benefit–package|jianzi\ allowance\ benefit–packages|jianzi\ allowance\ benefits–program|jianzi\ allowance\ benefits–programs|jianzi\ allowance\ benefit—program|jianzi\ allowance\ benefit—programs|jianzi\ allowance\ benefit—plan|jianzi\ allowance\ benefit—package|jianzi\ allowance\ benefit\ \(staff\)|jianzi\ allowance\ benefits\ \(staff\)|jianzi\ allowance\ benefit\ \(employees\)|jianzi\ allowance\ benefit\ \(team\)|jianzi\ allowance\ benefit\ \(all\ staff\)|jianzi\ allowance\ benefit\ \(everyone\)|jianzi\ allowance\ benefit\ \(for\ staff\)|no\ jianzi\ allowance\ benefit|no\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ policy|jianzi\ allowance\ benefits\ policy|jianzi\ allowance\ benefit\ policies|jianzi\ allowance\ benefits–plan|jianzi\ allowance\ benefits–plans|jianzi\ allowance\ benefits–package|jianzi\ allowance\ benefits–packages|jianzi\ allowance\ benefits—program|jianzi\ allowance\ benefits—programs|jianzi\ allowance\ benefits—plan|jianzi\ allowance\ benefits—plans|jianzi\ allowance\ benefits—package|jianzi\ allowance\ benefits—packages|jianzi\ allowance\ benefit—plans|jianzi\ allowance\ benefit—packages|jianzi\ allowance\ benefit\-perk|jianzi\ allowance\ benefit\-perks|jianzi\ allowance\ benefits\-perk|jianzi\ allowance\ benefit\-scheme|jianzi\ allowance\ benefit\-schemes|jianzi\ allowance\ benefit\-option|jianzi\ allowance\ benefit\-options|jianzi\ allowance\ benefit\-policy|jianzi\ allowance\ benefit\-policies|jianzi\ allowance\ benefit\-entitlement|jianzi\ allowance\ benefit\-reimbursement|jianzi\ allowance\ benefit\-stipend|jianzi\ allowance\ benefit\-allowance|a\ jianzi\ allowance\ benefit\ plan|a\ jianzi\ allowance\ benefit\ plans|a\ jianzi\ allowance\ benefit\ package|a\ jianzi\ allowance\ benefit\ packages|a\ jianzi\ allowance\ benefits\ plan|a\ jianzi\ allowance\ benefits\ package|a\ jianzi\ allowance\ benefit\ perk|a\ jianzi\ allowance\ benefit\ scheme|a\ jianzi\ allowance\ benefit\ policy|the\ jianzi\ allowance\ benefit\ plan|the\ jianzi\ allowance\ benefit\ package|the\ jianzi\ allowance\ benefits\ plan|the\ jianzi\ allowance\ benefits\ package|the\ jianzi\ allowance\ benefit\ perk|the\ jianzi\ allowance\ benefit\ scheme|jianzi\ allowance\ benefit\ today|jianzi\ allowance\ benefits\ today|jianzi\ allowance\ benefit\ now|jianzi\ allowance\ benefits\ now|jianzi\ allowance\ benefit\ plan\ today|jianzi\ allowance\ benefit\ program\ today|jianzi\ allowance\ benefit\ of\ \$400|jianzi\ allowance\ benefits\ of\ \$400|jianzi\ allowance\ benefit\ worth\ \$400|jianzi\ allowance\ benefits\ worth\ \$400|jianzi\ allowance\ benefit\ up\ to\ \$400|jianzi\ allowance\ benefits\ up\ to\ \$400|jianzi\ allowance\ benefit\ of\ \$600|jianzi\ allowance\ benefits\ of\ \$600|jianzi\ allowance\ benefit\ worth\ \$600|jianzi\ allowance\ benefits\ worth\ \$600|jianzi\ allowance\ benefit\ up\ to\ \$600|jianzi\ allowance\ benefits\ up\ to\ \$600|jianzi\ allowance\ benefit\ of\ \$800|jianzi\ allowance\ benefits\ of\ \$800|jianzi\ allowance\ benefit\ worth\ \$800|jianzi\ allowance\ benefits\ worth\ \$800|jianzi\ allowance\ benefit\ up\ to\ \$800|jianzi\ allowance\ benefits\ up\ to\ \$800|jianzi\ allowance\ benefit\ for\ dads|jianzi\ allowance\ benefits\ for\ dads|jianzi\ allowance\ benefit\ for\ fathers|jianzi\ allowance\ benefits\ for\ fathers|jianzi\ allowance\ benefits\ for\ parents|jianzi\ allowance\ benefit\ for\ crew|jianzi\ allowance\ benefits\ for\ crew|jianzi\ allowance\ benefit\ for\ aides|jianzi\ allowance\ benefits\ for\ aides|jianzi\ allowance\ benefit\ for\ temps|jianzi\ allowance\ benefits\ for\ temps|jianzi\ allowance\ benefit\ for\ helpers|jianzi\ allowance\ benefits\ for\ helpers|jianzi\ allowance\ benefit\ for\ apprentices|jianzi\ allowance\ benefits\ for\ apprentices|jianzi\ allowance\ benefit\ for\ applicants|jianzi\ allowance\ benefits\ for\ applicants|jianzi\ allowance\ benefit\ for\ candidates|jianzi\ allowance\ benefits\ for\ candidates|jianzi\ allowance\ benefit\ for\ executives|jianzi\ allowance\ benefits\ for\ executives|jianzi\ allowance\ benefit\ bonus|jianzi\ allowance\ benefits\ bonus|jianzi\ allowance\ benefit\ grant|jianzi\ allowance\ benefits\ grant|jianzi\ allowance\ benefit\ points|jianzi\ allowance\ benefits\ points|jianzi\ allowance\ benefit\ reward|jianzi\ allowance\ benefits\ reward|jianzi\ allowance\ benefit\ coverage|jianzi\ allowance\ benefits\ coverage|jianzi\ allowance\ benefit\ fund|jianzi\ allowance\ benefits\ fund|jianzi\ allowance\ benefit\ support|jianzi\ allowance\ benefits\ support|additional\ jianzi\ allowance\ benefit|additional\ jianzi\ allowance\ benefits|extra\ jianzi\ allowance\ benefit|extra\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ \$400|jianzi\ allowance\ benefits\ \$400|jianzi\ allowance\ benefit\ \$600|jianzi\ allowance\ benefits\ \$600|jianzi\ allowance\ benefit\ \$800|jianzi\ allowance\ benefits\ \$800|jianzi\ allowance\ benefit\ \$900|jianzi\ allowance\ benefits\ \$900|jianzi\ allowance\ benefit\ of\ \$900|jianzi\ allowance\ benefits\ of\ \$900|jianzi\ allowance\ benefit\ worth\ \$900|jianzi\ allowance\ benefits\ worth\ \$900|jianzi\ allowance\ benefit\ up\ to\ \$900|jianzi\ allowance\ benefits\ up\ to\ \$900|jianzi\ allowance\ benefit\ for\ moms|jianzi\ allowance\ benefits\ for\ moms|jianzi\ allowance\ benefit\ for\ mothers|jianzi\ allowance\ benefits\ for\ mothers|jianzi\ allowance\ benefit\ for\ kids|jianzi\ allowance\ benefits\ for\ kids|jianzi\ allowance\ benefit\ for\ children|jianzi\ allowance\ benefits\ for\ children|jianzi\ allowance\ benefit\ for\ seniors|jianzi\ allowance\ benefits\ for\ seniors|jianzi\ allowance\ benefit\ for\ retirees|jianzi\ allowance\ benefits\ for\ retirees|jianzi\ allowance\ benefit\ for\ veterans|jianzi\ allowance\ benefits\ for\ veterans|jianzi\ allowance\ benefit\ for\ spouses|jianzi\ allowance\ benefits\ for\ spouses|jianzi\ allowance\ benefit\ for\ partners|jianzi\ allowance\ benefits\ for\ partners|jianzi\ allowance\ benefit\ for\ families|jianzi\ allowance\ benefits\ for\ families|jianzi\ allowance\ benefit\ for\ dependents|jianzi\ allowance\ benefits\ for\ dependents|jianzi\ allowance\ benefit\ card|jianzi\ allowance\ benefits\ card|jianzi\ allowance\ benefit\ pass|jianzi\ allowance\ benefits\ pass|jianzi\ allowance\ benefit\ access|jianzi\ allowance\ benefits\ access|jianzi\ allowance\ benefit\ entry|jianzi\ allowance\ benefits\ entry|jianzi\ allowance\ benefit\ \$1000|jianzi\ allowance\ benefits\ \$1000|jianzi\ allowance\ benefit\ worth\ \$1000|jianzi\ allowance\ benefits\ worth\ \$1000|jianzi\ allowance\ benefit\ up\ to\ \$1000|jianzi\ allowance\ benefits\ up\ to\ \$1000|jianzi\ allowance\ benefit\ \$125|jianzi\ allowance\ benefits\ \$125|jianzi\ allowance\ benefit\ \$175|jianzi\ allowance\ benefits\ \$175|jianzi\ allowance\ benefit\ for\ grandparents|jianzi\ allowance\ benefits\ for\ grandparents|jianzi\ allowance\ benefit\ for\ toddlers|jianzi\ allowance\ benefits\ for\ toddlers|jianzi\ allowance\ benefit\ for\ infants|jianzi\ allowance\ benefits\ for\ infants|jianzi\ allowance\ benefit\ for\ babies|jianzi\ allowance\ benefits\ for\ babies|jianzi\ allowance\ benefit\ for\ teens|jianzi\ allowance\ benefits\ for\ teens|jianzi\ allowance\ benefit\ for\ teenagers|jianzi\ allowance\ benefits\ for\ teenagers|jianzi\ allowance\ benefit\ for\ adults|jianzi\ allowance\ benefits\ for\ adults|jianzi\ allowance\ benefit\ for\ women|jianzi\ allowance\ benefits\ for\ women|jianzi\ allowance\ benefit\ for\ men|jianzi\ allowance\ benefits\ for\ men|jianzi\ allowance\ benefit\ for\ girls|jianzi\ allowance\ benefits\ for\ girls|jianzi\ allowance\ benefit\ for\ boys|jianzi\ allowance\ benefits\ for\ boys|jianzi\ allowance\ benefit\ ticket|jianzi\ allowance\ benefits\ ticket|jianzi\ allowance\ benefits\ voucher|jianzi\ allowance\ benefit\ membership|jianzi\ allowance\ benefits\ membership|jianzi\ allowance\ benefit\ subscription|jianzi\ allowance\ benefits\ subscription|jianzi\ allowance\ benefit\ \$1500|jianzi\ allowance\ benefits\ \$1500|jianzi\ allowance\ benefit\ worth\ \$1500|jianzi\ allowance\ benefits\ worth\ \$1500|jianzi\ allowance\ benefit\ up\ to\ \$1500|jianzi\ allowance\ benefits\ up\ to\ \$1500|jianzi\ allowance\ benefit\ \$225|jianzi\ allowance\ benefits\ \$225|jianzi\ allowance\ benefit\ \$275|jianzi\ allowance\ benefits\ \$275|jianzi\ allowance\ benefit\ is\ included|jianzi\ allowance\ benefits\ are\ included|jianzi\ allowance\ benefit\ is\ provided|jianzi\ allowance\ benefits\ are\ provided|jianzi\ allowance\ benefit\ \-\ included|jianzi\ allowance\ benefits\ \-\ included|jianzi\ allowance\ benefit\ \-\ provided|jianzi\ allowance\ benefits\ \-\ provided|a\ monthly\ jianzi\ allowance\ benefit|a\ monthly\ jianzi\ allowance\ benefits|the\ monthly\ jianzi\ allowance\ benefit|jianzi\ allowance\ benefit\ per\ month|jianzi\ allowance\ benefits\ per\ month|jianzi\ allowance\ benefit\ per\ year|jianzi\ allowance\ benefits\ per\ year|jianzi\ allowance\ benefit\ \(worth\ \$100\)|jianzi\ allowance\ benefits\ \(worth\ \$100\)|jianzi\ allowance\ benefit\ \&\ more|jianzi\ allowance\ benefits\ \&\ more|jianzi\ allowance\ benefit\ from\ day\ one|jianzi\ allowance\ benefits\ from\ day\ one|jianzi\ allowance\ benefit\ for\ every\ employee|jianzi\ allowance\ benefits\ for\ every\ employee|jianzi\ allowance\ benefit\ for\ each\ employee|jianzi\ allowance\ benefits\ for\ each\ employee|jianzi\ allowance\ benefit\ for\ every\ worker|jianzi\ allowance\ benefits\ for\ every\ worker|jianzi\ allowance\ benefit\ for\ each\ worker|jianzi\ allowance\ benefits\ for\ each\ worker|jianzi\ allowance\ benefit\ for\ employee|jianzi\ allowance\ benefits\ for\ employee|jianzi\ allowance\ benefit\ for\ worker|jianzi\ allowance\ benefits\ for\ worker|jianzi\ allowance\ benefit\ for\ all\ the\ staff|jianzi\ allowance\ benefits\ for\ all\ the\ staff|jianzi\ allowance\ benefit\ for\ all\ the\ employees|jianzi\ allowance\ benefits\ for\ all\ the\ employees|jianzi\ allowance\ benefit\ perks|jianzi\ allowance\ benefits\ perks|jianzi\ allowance\ benefit\ weekly|jianzi\ allowance\ benefits\ weekly|jianzi\ allowance\ benefit\ \$700|jianzi\ allowance\ benefits\ \$700|jianzi\ allowance\ benefit\ \$500|jianzi\ allowance\ benefits\ \$500|jianzi\ allowance\ benefit\ worth\ \$950|jianzi\ allowance\ benefits\ worth\ \$950|jianzi\ allowance\ benefit\ worth\ \$700|jianzi\ allowance\ benefits\ worth\ \$700|jianzi\ allowance\ benefit\ up\ to\ \$700|jianzi\ allowance\ benefits\ up\ to\ \$700|jianzi\ allowance\ benefit\ for\ sons|jianzi\ allowance\ benefits\ for\ sons|jianzi\ allowance\ benefit\ for\ daughters|jianzi\ allowance\ benefits\ for\ daughters|jianzi\ allowance\ benefit\ for\ siblings|jianzi\ allowance\ benefits\ for\ siblings|jianzi\ allowance\ benefit\ for\ brothers|jianzi\ allowance\ benefits\ for\ brothers|jianzi\ allowance\ benefit\ for\ sisters|jianzi\ allowance\ benefits\ for\ sisters|jianzi\ allowance\ benefit\ for\ husbands|jianzi\ allowance\ benefits\ for\ husbands|jianzi\ allowance\ benefit\ for\ wives|jianzi\ allowance\ benefits\ for\ wives|jianzi\ allowance\ benefit\ for\ grandchildren|jianzi\ allowance\ benefits\ for\ grandchildren|jianzi\ allowance\ benefit\ for\ nieces|jianzi\ allowance\ benefits\ for\ nieces|jianzi\ allowance\ benefit\ for\ nephews|jianzi\ allowance\ benefits\ for\ nephews|jianzi\ allowance\ benefit\ for\ uncles|jianzi\ allowance\ benefits\ for\ uncles|jianzi\ allowance\ benefit\ for\ aunts|jianzi\ allowance\ benefits\ for\ aunts|jianzi\ allowance\ benefit\ for\ cousins|jianzi\ allowance\ benefits\ for\ cousins|jianzi\ allowance\ benefit\ wallet|jianzi\ allowance\ benefits\ wallet|jianzi\ allowance\ benefit\ gift|jianzi\ allowance\ benefits\ gift|jianzi\ allowance\ benefit\ coupon|jianzi\ allowance\ benefits\ coupon|jianzi\ allowance\ benefit\ deal|jianzi\ allowance\ benefits\ deal|jianzi\ allowance\ benefit\ credit\ card|jianzi\ allowance\ benefits\ credit\ card|jianzi\ allowance\ benefit\ gift\ card|jianzi\ allowance\ benefits\ gift\ card|jianzi\ allowance\ benefit\ \$2000|jianzi\ allowance\ benefits\ \$2000|jianzi\ allowance\ benefit\ worth\ \$2000|jianzi\ allowance\ benefits\ worth\ \$2000|jianzi\ allowance\ benefit\ up\ to\ \$2000|jianzi\ allowance\ benefits\ up\ to\ \$2000|jianzi\ allowance\ benefit\ \$325|jianzi\ allowance\ benefits\ \$325|jianzi\ allowance\ benefit\ \$375|jianzi\ allowance\ benefits\ \$375|jianzi\ allowance\ benefit…|jianzi\ allowance\ benefits…|jianzi\ allowance\ benefit\ …|jianzi\ allowance\ benefits\ …|jianzi\ allowance\ benefit\-|jianzi\ allowance\ benefits\-|jianzi\ allowance\ benefit\ \-|jianzi\ allowance\ benefits\ \-|jianzi\ allowance\ benefit–|jianzi\ allowance\ benefits–|jianzi\ allowance\ benefit—|jianzi\ allowance\ benefits—|jianzi\ allowance\ benefit\ wallet\ for\ employees|jianzi\ allowance\ benefits\ wallet\ for\ employees|jianzi\ allowance\ benefit\ wallet\ for\ staff|jianzi\ allowance\ benefits\ wallet\ for\ staff|jianzi\ allowance\ benefit\ for\ in\-laws|jianzi\ allowance\ benefits\ for\ in\-laws|jianzi\ allowance\ benefit\ for\ stepchildren|jianzi\ allowance\ benefits\ for\ stepchildren|jianzi\ allowance\ benefit\ for\ stepkids|jianzi\ allowance\ benefits\ for\ stepkids|jianzi\ allowance\ benefit\ for\ foster\ children|jianzi\ allowance\ benefits\ for\ foster\ children|jianzi\ allowance\ benefit\ for\ adopted\ children|jianzi\ allowance\ benefits\ for\ adopted\ children|jianzi\ allowance\ benefit\ for\ godchildren|jianzi\ allowance\ benefits\ for\ godchildren|jianzi\ allowance\ benefit\ for\ grandsons|jianzi\ allowance\ benefits\ for\ grandsons|jianzi\ allowance\ benefit\ for\ granddaughters|jianzi\ allowance\ benefits\ for\ granddaughters|jianzi\ allowance\ benefit\ for\ great\-grandchildren|jianzi\ allowance\ benefits\ for\ great\-grandchildren|jianzi\ allowance\ benefit\ for\ parents\-in\-law|jianzi\ allowance\ benefits\ for\ parents\-in\-law|jianzi\ allowance\ benefit\ for\ mothers\-in\-law|jianzi\ allowance\ benefits\ for\ mothers\-in\-law|jianzi\ allowance\ benefit\ for\ fathers\-in\-law|jianzi\ allowance\ benefits\ for\ fathers\-in\-law|jianzi\ allowance\ benefit\ for\ sisters\-in\-law|jianzi\ allowance\ benefits\ for\ sisters\-in\-law|jianzi\ allowance\ benefit\ for\ brothers\-in\-law|jianzi\ allowance\ benefits\ for\ brothers\-in\-law|jianzi\ allowance\ benefit\ check|jianzi\ allowance\ benefits\ check|jianzi\ allowance\ benefit\ payout|jianzi\ allowance\ benefits\ payout|jianzi\ allowance\ benefit\ app|jianzi\ allowance\ benefits\ app|jianzi\ allowance\ benefit\ portal|jianzi\ allowance\ benefits\ portal|jianzi\ allowance\ benefit\ account|jianzi\ allowance\ benefits\ account|jianzi\ allowance\ benefit\ balance|jianzi\ allowance\ benefits\ balance|jianzi\ allowance\ benefit\ \$2500|jianzi\ allowance\ benefits\ \$2500|jianzi\ allowance\ benefit\ worth\ \$2500|jianzi\ allowance\ benefits\ worth\ \$2500|jianzi\ allowance\ benefit\ up\ to\ \$2500|jianzi\ allowance\ benefits\ up\ to\ \$2500|jianzi\ allowance\ benefit\ \$100|jianzi\ allowance\ benefits\ \$100|jianzi\ allowance\ benefit\ \$425|jianzi\ allowance\ benefits\ \$425|jianzi\ allowance\ benefit\ \$475|jianzi\ allowance\ benefits\ \$475|jianzi\ allowance\ benefit\ each\ month|jianzi\ allowance\ benefits\ each\ month|jianzi\ allowance\ benefit\ every\ month|jianzi\ allowance\ benefits\ every\ month|jianzi\ allowance\ benefit\ each\ year|jianzi\ allowance\ benefits\ each\ year|jianzi\ allowance\ benefit\ every\ year|jianzi\ allowance\ benefits\ every\ year|jianzi\ allowance\ benefit\ each\ week|jianzi\ allowance\ benefits\ each\ week|jianzi\ allowance\ benefit\ every\ week|jianzi\ allowance\ benefits\ every\ week|jianzi\ allowance\ benefit\ each\ day|jianzi\ allowance\ benefits\ each\ day|jianzi\ allowance\ benefit\ every\ day|jianzi\ allowance\ benefits\ every\ day|jianzi\ allowance\ benefit\ per\ week|jianzi\ allowance\ benefits\ per\ week|jianzi\ allowance\ benefit\ per\ day|jianzi\ allowance\ benefits\ per\ day|jianzi\ allowance\ benefit;|jianzi\ allowance\ benefits;|jianzi\ allowance\ benefit,|jianzi\ allowance\ benefits,|jianzi\ allowance\ benefit\ check\ for\ employees|jianzi\ allowance\ benefits\ check\ for\ employees|jianzi\ allowance\ benefit\ account\ for\ staff|jianzi\ allowance\ benefits\ account\ for\ staff|free\ jianzi\ allowance\ benefits\ for\ all\ staff|free\ jianzi\ allowance\ benefit\ for\ all\ employees|free\ jianzi\ allowance\ benefits\ for\ all\ employees|free\ jianzi\ allowance\ benefits\ for\ team|free\ jianzi\ allowance\ benefit\ for\ volunteers|free\ jianzi\ allowance\ benefits\ for\ volunteers|free\ jianzi\ allowance\ benefit\ for\ workers|free\ jianzi\ allowance\ benefits\ for\ workers|free\ jianzi\ allowance\ benefit\ for\ everyone|free\ jianzi\ allowance\ benefits\ for\ everyone|free\ jianzi\ allowance\ benefit\ for\ team\ members|free\ jianzi\ allowance\ benefits\ for\ team\ members|free\ jianzi\ allowance\ benefit\ for\ colleagues|free\ jianzi\ allowance\ benefits\ for\ colleagues|includes\ jianzi\ allowance\ benefit\ for\ staff|includes\ jianzi\ allowance\ benefits\ for\ staff|includes\ jianzi\ allowance\ benefit\ for\ employees|includes\ jianzi\ allowance\ benefits\ for\ employees|includes\ jianzi\ allowance\ benefit\ for\ all\ staff|includes\ jianzi\ allowance\ benefits\ for\ all\ staff|includes\ jianzi\ allowance\ benefit\ for\ all\ employees|includes\ jianzi\ allowance\ benefits\ for\ all\ employees|includes\ jianzi\ allowance\ benefit\ for\ team|includes\ jianzi\ allowance\ benefits\ for\ team|includes\ jianzi\ allowance\ benefit\ for\ volunteers|includes\ jianzi\ allowance\ benefits\ for\ volunteers|includes\ jianzi\ allowance\ benefit\ for\ workers|includes\ jianzi\ allowance\ benefits\ for\ workers|includes\ jianzi\ allowance\ benefit\ for\ everyone|includes\ jianzi\ allowance\ benefits\ for\ everyone|includes\ jianzi\ allowance\ benefit\ for\ team\ members|includes\ jianzi\ allowance\ benefits\ for\ team\ members|includes\ jianzi\ allowance\ benefit\ for\ colleagues|includes\ jianzi\ allowance\ benefits\ for\ colleagues|with\ jianzi\ allowance\ benefit\ for\ staff|with\ jianzi\ allowance\ benefits\ for\ staff|with\ jianzi\ allowance\ benefit\ for\ employees|with\ jianzi\ allowance\ benefits\ for\ employees|with\ jianzi\ allowance\ benefit\ for\ all\ staff|with\ jianzi\ allowance\ benefits\ for\ all\ staff|with\ jianzi\ allowance\ benefit\ for\ all\ employees|with\ jianzi\ allowance\ benefits\ for\ all\ employees|with\ jianzi\ allowance\ benefit\ for\ team|with\ jianzi\ allowance\ benefits\ for\ team|with\ jianzi\ allowance\ benefit\ for\ volunteers|with\ jianzi\ allowance\ benefits\ for\ volunteers|with\ jianzi\ allowance\ benefit\ for\ workers|with\ jianzi\ allowance\ benefits\ for\ workers|with\ jianzi\ allowance\ benefit\ for\ everyone|with\ jianzi\ allowance\ benefits\ for\ everyone|with\ jianzi\ allowance\ benefit\ for\ team\ members|with\ jianzi\ allowance\ benefits\ for\ team\ members|with\ jianzi\ allowance\ benefit\ for\ colleagues|with\ jianzi\ allowance\ benefits\ for\ colleagues|our\ jianzi\ allowance\ benefits\ for\ employees|our\ jianzi\ allowance\ benefit\ for\ all\ staff|our\ jianzi\ allowance\ benefits\ for\ all\ staff|our\ jianzi\ allowance\ benefit\ for\ all\ employees|our\ jianzi\ allowance\ benefits\ for\ all\ employees|our\ jianzi\ allowance\ benefits\ for\ team|our\ jianzi\ allowance\ benefit\ for\ volunteers|our\ jianzi\ allowance\ benefits\ for\ volunteers|our\ jianzi\ allowance\ benefit\ for\ workers|our\ jianzi\ allowance\ benefits\ for\ workers|our\ jianzi\ allowance\ benefit\ for\ everyone|our\ jianzi\ allowance\ benefits\ for\ everyone|our\ jianzi\ allowance\ benefit\ for\ team\ members|our\ jianzi\ allowance\ benefits\ for\ team\ members|our\ jianzi\ allowance\ benefit\ for\ colleagues|our\ jianzi\ allowance\ benefits\ for\ colleagues|your\ jianzi\ allowance\ benefits\ for\ staff|your\ jianzi\ allowance\ benefit\ for\ employees|your\ jianzi\ allowance\ benefits\ for\ employees|your\ jianzi\ allowance\ benefit\ for\ all\ staff|your\ jianzi\ allowance\ benefits\ for\ all\ staff|your\ jianzi\ allowance\ benefit\ for\ all\ employees|your\ jianzi\ allowance\ benefits\ for\ all\ employees|your\ jianzi\ allowance\ benefit\ for\ team|your\ jianzi\ allowance\ benefits\ for\ team|your\ jianzi\ allowance\ benefit\ for\ volunteers|your\ jianzi\ allowance\ benefits\ for\ volunteers|your\ jianzi\ allowance\ benefit\ for\ workers|your\ jianzi\ allowance\ benefits\ for\ workers|your\ jianzi\ allowance\ benefit\ for\ everyone|your\ jianzi\ allowance\ benefits\ for\ everyone|your\ jianzi\ allowance\ benefit\ for\ team\ members|your\ jianzi\ allowance\ benefits\ for\ team\ members|your\ jianzi\ allowance\ benefit\ for\ colleagues|your\ jianzi\ allowance\ benefits\ for\ colleagues|jianzi\ allowance\ benefit\ for\ widows|jianzi\ allowance\ benefits\ for\ widows|jianzi\ allowance\ benefit\ for\ widowers|jianzi\ allowance\ benefits\ for\ widowers|jianzi\ allowance\ benefit\ for\ orphans|jianzi\ allowance\ benefits\ for\ orphans|jianzi\ allowance\ benefit\ for\ foster\ parents|jianzi\ allowance\ benefits\ for\ foster\ parents|jianzi\ allowance\ benefit\ for\ single\ parents|jianzi\ allowance\ benefits\ for\ single\ parents|jianzi\ allowance\ benefit\ for\ new\ parents|jianzi\ allowance\ benefits\ for\ new\ parents|jianzi\ allowance\ benefit\ for\ expecting\ mothers|jianzi\ allowance\ benefits\ for\ expecting\ mothers|jianzi\ allowance\ benefit\ for\ pregnant\ women|jianzi\ allowance\ benefits\ for\ pregnant\ women|jianzi\ allowance\ benefit\ helpline|jianzi\ allowance\ benefits\ helpline|jianzi\ allowance\ benefit\ hotline|jianzi\ allowance\ benefits\ hotline|jianzi\ allowance\ benefit\ center|jianzi\ allowance\ benefits\ center|jianzi\ allowance\ benefit\ centre|jianzi\ allowance\ benefits\ centre|jianzi\ allowance\ benefit\ office|jianzi\ allowance\ benefits\ office|jianzi\ allowance\ benefit\ desk|jianzi\ allowance\ benefits\ desk|jianzi\ allowance\ benefit\ line|jianzi\ allowance\ benefits\ line|jianzi\ allowance\ benefit\ \$3000|jianzi\ allowance\ benefits\ \$3000|jianzi\ allowance\ benefit\ worth\ \$3000|jianzi\ allowance\ benefits\ worth\ \$3000|jianzi\ allowance\ benefit\ up\ to\ \$3000|jianzi\ allowance\ benefits\ up\ to\ \$3000|jianzi\ allowance\ benefit\ \$525|jianzi\ allowance\ benefits\ \$525|jianzi\ allowance\ benefit\ \$575|jianzi\ allowance\ benefits\ \$575|jianzi\ allowance\ benefit\ twice\ a\ month|jianzi\ allowance\ benefits\ twice\ a\ month|jianzi\ allowance\ benefit\ twice\ a\ year|jianzi\ allowance\ benefits\ twice\ a\ year|jianzi\ allowance\ benefit\ once\ a\ month|jianzi\ allowance\ benefits\ once\ a\ month|jianzi\ allowance\ benefit\ once\ a\ year|jianzi\ allowance\ benefits\ once\ a\ year|jianzi\ allowance\ benefit\.\.|jianzi\ allowance\ benefits\.\.|free\ jianzi\-allowance\ benefit|free\ jianzi\-allowance\ benefits|includes\ jianzi\-allowance\ benefit|includes\ jianzi\-allowance\ benefits|with\ jianzi\-allowance\ benefit|with\ jianzi\-allowance\ benefits|our\ jianzi\-allowance\ benefit|our\ jianzi\-allowance\ benefits|your\ jianzi\-allowance\ benefit|your\ jianzi\-allowance\ benefits|a\ jianzi\-allowance\ benefits|the\ jianzi\-allowance\ benefit|monthly\ jianzi\-allowance\ benefit|monthly\ jianzi\-allowance\ benefits|annual\ jianzi\-allowance\ benefit|annual\ jianzi\-allowance\ benefits|generous\ jianzi\-allowance\ benefit|generous\ jianzi\-allowance\ benefits|paid\ jianzi\-allowance\ benefit|paid\ jianzi\-allowance\ benefits|jianzi\-allowance\ benefits\ for\ employees|jianzi\-allowance\ benefits\ for\ all\ staff|jianzi\-allowance\ benefits\ for\ all\ employees|jianzi\-allowance\ benefits\ for\ team|jianzi\-allowance\ benefit\ for\ volunteers|jianzi\-allowance\ benefits\ for\ volunteers|jianzi\-allowance\ benefit\ for\ workers|jianzi\-allowance\ benefits\ for\ workers|jianzi\-allowance\ benefit\ for\ everyone|jianzi\-allowance\ benefits\ for\ everyone|jianzi\-allowance\ benefit\ for\ team\ members|jianzi\-allowance\ benefits\ for\ team\ members|jianzi\-allowance\ benefit\ for\ colleagues|jianzi\-allowance\ benefits\ for\ colleagues|jianzi\-allowance\ benefit\ for\ contractors|jianzi\-allowance\ benefits\ for\ contractors|jianzi\-allowance\ benefit\ for\ interns|jianzi\-allowance\ benefits\ for\ interns|jianzi\-allowance\ benefit\ package|jianzi\-allowance\ benefits\ package|jianzi\-allowance\ benefit\ scheme|jianzi\-allowance\ benefits\ scheme|jianzi\-allowance\ benefit\ policy|jianzi\-allowance\ benefits\ policy|jianzi\-allowance\ benefit\ perk|jianzi\-allowance\ benefits\ perk|jianzi\-allowance\ benefit\ options|jianzi\-allowance\ benefits\ options|jianzi\ allowance\ benefit\ \$3500|jianzi\ allowance\ benefits\ \$3500|jianzi\ allowance\ benefit\ worth\ \$3500|jianzi\ allowance\ benefits\ worth\ \$3500|jianzi\ allowance\ benefit\ up\ to\ \$3500|jianzi\ allowance\ benefits\ up\ to\ \$3500|jianzi\ allowance\ benefit\ \$625|jianzi\ allowance\ benefits\ \$625|jianzi\ allowance\ benefit\ \$675|jianzi\ allowance\ benefits\ \$675|jianzi\ allowance\ benefit\ for\ stepparents|jianzi\ allowance\ benefits\ for\ stepparents|jianzi\ allowance\ benefit\ for\ stepmothers|jianzi\ allowance\ benefits\ for\ stepmothers|jianzi\ allowance\ benefit\ for\ stepfathers|jianzi\ allowance\ benefits\ for\ stepfathers|jianzi\ allowance\ benefit\ for\ godparents|jianzi\ allowance\ benefits\ for\ godparents|jianzi\ allowance\ benefit\ for\ godmothers|jianzi\ allowance\ benefits\ for\ godmothers|jianzi\ allowance\ benefit\ for\ godfathers|jianzi\ allowance\ benefits\ for\ godfathers|jianzi\ allowance\ benefit\ for\ boyfriends|jianzi\ allowance\ benefits\ for\ boyfriends|jianzi\ allowance\ benefit\ for\ girlfriends|jianzi\ allowance\ benefits\ for\ girlfriends|jianzi\ allowance\ benefit\ marketplace|jianzi\ allowance\ benefits\ marketplace|jianzi\ allowance\ benefit\ store|jianzi\ allowance\ benefits\ store|jianzi\ allowance\ benefit\ shop|jianzi\ allowance\ benefits\ shop|jianzi\ allowance\ benefit\ catalog|jianzi\ allowance\ benefits\ catalog|jianzi\ allowance\ benefit\ catalogue|jianzi\ allowance\ benefits\ catalogue|jianzi\ allowance\ benefit\ directory|jianzi\ allowance\ benefits\ directory|jianzi\ allowance\ benefit\ guide|jianzi\ allowance\ benefits\ guide|jianzi\ allowance\ benefit\ handbook|jianzi\ allowance\ benefits\ handbook|jianzi\ allowance\ benefit\ every\ other\ month|jianzi\ allowance\ benefits\ every\ other\ month|jianzi\ allowance\ benefit\ every\ other\ year|jianzi\ allowance\ benefits\ every\ other\ year|jianzi\ allowance\ benefit\ every\ other\ week|jianzi\ allowance\ benefits\ every\ other\ week|jianzi\ allowance\ benefit\ twice\ weekly|jianzi\ allowance\ benefits\ twice\ weekly|jianzi\ allowance\ benefit\ twice\ monthly|jianzi\ allowance\ benefits\ twice\ monthly|jianzi\ allowance\ benefit\ twice\ yearly|jianzi\ allowance\ benefits\ twice\ yearly|jianzi\ allowance\ benefit\ once\ weekly|jianzi\ allowance\ benefits\ once\ weekly|jianzi\ allowance\ benefits\.\.\.|"jianzi\ allowance\ benefit"|"jianzi\ allowance\ benefits"|'jianzi\ allowance\ benefit'|'jianzi\ allowance\ benefits'|“jianzi\ allowance\ benefit”|“jianzi\ allowance\ benefits”|‘jianzi\ allowance\ benefit’|‘jianzi\ allowance\ benefits’|\[jianzi\ allowance\ benefit\]|\[jianzi\ allowance\ benefits\]|\{jianzi\ allowance\ benefit\}|\{jianzi\ allowance\ benefits\}|«jianzi\ allowance\ benefit»|«jianzi\ allowance\ benefits»|\(jianzi\ allowance\ benefit|\(jianzi\ allowance\ benefits|\[jianzi\ allowance\ benefit|\[jianzi\ allowance\ benefits|jianzi​\ allowance\ benefit|jianzi​\ allowance\ benefits|jianzi\ allowance\ bene​fit|jianzi\ allowance\ bene​fits|jianzi‌\ allowance\ benefit|jianzi‌\ allowance\ benefits|jianzi\ allowance\ bene‌fit|jianzi\ allowance\ bene‌fits|jianzi‍\ allowance\ benefit|jianzi‍\ allowance\ benefits|jianzi\ allowance\ bene‍fit|jianzi\ allowance\ bene‍fits|jianzi­\ allowance\ benefit|jianzi­\ allowance\ benefits|jianzi\ allowance\ bene­fit|jianzi\ allowance\ bene­fits|jianzi⁠\ allowance\ benefit|jianzi⁠\ allowance\ benefits|jianzi\ allowance\ bene⁠fit|jianzi\ allowance\ bene⁠fits|jianzi﻿\ allowance\ benefit|jianzi﻿\ allowance\ benefits|jianzi\ allowance\ bene﻿fit|jianzi\ allowance\ bene﻿fits|jianzi\ allowance\ benefit\ \&\ perks|jianzi\ allowance\ benefits\ \&\ perks|jianzi\ allowance\ benefit\ \+\ perks|jianzi\ allowance\ benefits\ \+\ perks|jianzi\ allowance\ benefit\ \&\ benefits|jianzi\ allowance\ benefits\ \&\ benefits|jianzi\ allowance\ benefit\ \+\ benefits|jianzi\ allowance\ benefits\ \+\ benefits|jianzi\ allowance\ benefit\ \&\ extras|jianzi\ allowance\ benefits\ \&\ extras|jianzi\ allowance\ benefit\ \+\ extras|jianzi\ allowance\ benefits\ \+\ extras|plus\ jianzi\ allowance\ benefit|plus\ jianzi\ allowance\ benefits|plus\ jianzi\ allowance\ benefit\ program|plus\ jianzi\ allowance\ benefits\ program|also\ jianzi\ allowance\ benefit|also\ jianzi\ allowance\ benefits|also\ jianzi\ allowance\ benefit\ program|also\ jianzi\ allowance\ benefits\ program|our\ jianzi\ allowance\ benefit\ scheme|our\ jianzi\ allowance\ benefits\ scheme|our\ jianzi\ allowance\ benefit\ perk|our\ jianzi\ allowance\ benefits\ perk|your\ jianzi\ allowance\ benefits\ program|your\ jianzi\ allowance\ benefits\ plan|your\ jianzi\ allowance\ benefit\ package|your\ jianzi\ allowance\ benefits\ package|your\ jianzi\ allowance\ benefit\ scheme|your\ jianzi\ allowance\ benefits\ scheme|your\ jianzi\ allowance\ benefit\ perk|your\ jianzi\ allowance\ benefits\ perk|the\ jianzi\ allowance\ benefits\ program|the\ jianzi\ allowance\ benefits\ scheme|the\ jianzi\ allowance\ benefits\ perk|a\ jianzi\ allowance\ benefits\ scheme|a\ jianzi\ allowance\ benefits\ perk|free\ jianzi\ allowance\ benefit\ package|free\ jianzi\ allowance\ benefits\ package|free\ jianzi\ allowance\ benefit\ scheme|free\ jianzi\ allowance\ benefits\ scheme|free\ jianzi\ allowance\ benefit\ perk|free\ jianzi\ allowance\ benefits\ perk|staff\ jianzi\ allowance\ benefits\ program|staff\ jianzi\ allowance\ benefit\ plan|staff\ jianzi\ allowance\ benefits\ plan|staff\ jianzi\ allowance\ benefit\ package|staff\ jianzi\ allowance\ benefits\ package|staff\ jianzi\ allowance\ benefit\ scheme|staff\ jianzi\ allowance\ benefits\ scheme|staff\ jianzi\ allowance\ benefit\ perk|staff\ jianzi\ allowance\ benefits\ perk|employee\ jianzi\ allowance\ benefits\ plan|employee\ jianzi\ allowance\ benefit\ package|employee\ jianzi\ allowance\ benefits\ package|employee\ jianzi\ allowance\ benefit\ scheme|employee\ jianzi\ allowance\ benefits\ scheme|employee\ jianzi\ allowance\ benefit\ perk|employee\ jianzi\ allowance\ benefits\ perk|monthly\ jianzi\ allowance\ benefit\ scheme|monthly\ jianzi\ allowance\ benefits\ scheme|monthly\ jianzi\ allowance\ benefit\ perk|monthly\ jianzi\ allowance\ benefits\ perk|annual\ jianzi\ allowance\ benefits\ program|annual\ jianzi\ allowance\ benefits\ plan|annual\ jianzi\ allowance\ benefits\ package|annual\ jianzi\ allowance\ benefit\ scheme|annual\ jianzi\ allowance\ benefits\ scheme|annual\ jianzi\ allowance\ benefit\ perk|annual\ jianzi\ allowance\ benefits\ perk|generous\ jianzi\ allowance\ benefits\ plan|generous\ jianzi\ allowance\ benefits\ package|generous\ jianzi\ allowance\ benefit\ scheme|generous\ jianzi\ allowance\ benefits\ scheme|generous\ jianzi\ allowance\ benefit\ perk|generous\ jianzi\ allowance\ benefits\ perk|paid\ jianzi\ allowance\ benefit\ program|paid\ jianzi\ allowance\ benefits\ program|paid\ jianzi\ allowance\ benefit\ plan|paid\ jianzi\ allowance\ benefits\ plan|paid\ jianzi\ allowance\ benefit\ package|paid\ jianzi\ allowance\ benefits\ package|paid\ jianzi\ allowance\ benefit\ scheme|paid\ jianzi\ allowance\ benefits\ scheme|paid\ jianzi\ allowance\ benefit\ perk|paid\ jianzi\ allowance\ benefits\ perk|includes\ jianzi\ allowance\ benefit\ program|includes\ jianzi\ allowance\ benefits\ program|includes\ jianzi\ allowance\ benefit\ plan|includes\ jianzi\ allowance\ benefits\ plan|includes\ jianzi\ allowance\ benefit\ package|includes\ jianzi\ allowance\ benefits\ package|includes\ jianzi\ allowance\ benefit\ scheme|includes\ jianzi\ allowance\ benefits\ scheme|includes\ jianzi\ allowance\ benefit\ perk|includes\ jianzi\ allowance\ benefits\ perk|with\ jianzi\ allowance\ benefit\ program|with\ jianzi\ allowance\ benefits\ program|with\ jianzi\ allowance\ benefit\ plan|with\ jianzi\ allowance\ benefits\ plan|with\ jianzi\ allowance\ benefit\ package|with\ jianzi\ allowance\ benefits\ package|with\ jianzi\ allowance\ benefit\ scheme|with\ jianzi\ allowance\ benefits\ scheme|with\ jianzi\ allowance\ benefit\ perk|with\ jianzi\ allowance\ benefits\ perk|jianzi\ allowance\ benefit\ for\ fiances|jianzi\ allowance\ benefits\ for\ fiances|jianzi\ allowance\ benefit\ for\ fiancees|jianzi\ allowance\ benefits\ for\ fiancees|jianzi\ allowance\ benefit\ for\ roommates|jianzi\ allowance\ benefits\ for\ roommates|jianzi\ allowance\ benefit\ for\ housemates|jianzi\ allowance\ benefits\ for\ housemates|jianzi\ allowance\ benefit\ for\ neighbors|jianzi\ allowance\ benefits\ for\ neighbors|jianzi\ allowance\ benefit\ for\ neighbours|jianzi\ allowance\ benefits\ for\ neighbours|jianzi\ allowance\ benefit\ for\ guests|jianzi\ allowance\ benefits\ for\ guests|jianzi\ allowance\ benefit\ for\ visitors|jianzi\ allowance\ benefits\ for\ visitors|jianzi\ allowance\ benefit\ lounge|jianzi\ allowance\ benefits\ lounge|jianzi\ allowance\ benefit\ room|jianzi\ allowance\ benefits\ room|jianzi\ allowance\ benefit\ space|jianzi\ allowance\ benefits\ space|jianzi\ allowance\ benefit\ area|jianzi\ allowance\ benefits\ area|jianzi\ allowance\ benefit\ zone|jianzi\ allowance\ benefits\ zone|jianzi\ allowance\ benefit\ corner|jianzi\ allowance\ benefits\ corner|jianzi\ allowance\ benefit\ hub|jianzi\ allowance\ benefits\ hub|jianzi\ allowance\ benefit\ club|jianzi\ allowance\ benefits\ club|jianzi\ allowance\ benefit\ \$4000|jianzi\ allowance\ benefits\ \$4000|jianzi\ allowance\ benefit\ worth\ \$4000|jianzi\ allowance\ benefits\ worth\ \$4000|jianzi\ allowance\ benefit\ up\ to\ \$4000|jianzi\ allowance\ benefits\ up\ to\ \$4000|jianzi\ allowance\ benefit\ \$725|jianzi\ allowance\ benefits\ \$725|jianzi\ allowance\ benefit\ \$775|jianzi\ allowance\ benefits\ \$775|jianzi\ allowance\ benefit\ every\ fortnight|jianzi\ allowance\ benefits\ every\ fortnight|jianzi\ allowance\ benefit\ fortnightly|jianzi\ allowance\ benefits\ fortnightly|jianzi\ allowance\ benefit\ biweekly|jianzi\ allowance\ benefits\ biweekly|jianzi\ allowance\ benefit\ every\ two\ weeks|jianzi\ allowance\ benefits\ every\ two\ weeks|jianzi\ allowance\ benefit\ every\ two\ months|jianzi\ allowance\ benefits\ every\ two\ months|jianzi\ allowance\ benefit\~|jianzi\ allowance\ benefits\~|jianzi\ allowance\ benefit\*|jianzi\ allowance\ benefits\*|jianzi\ allowance\ benefit\ for\ landlords|jianzi\ allowance\ benefits\ for\ landlords|jianzi\ allowance\ benefit\ for\ landladies|jianzi\ allowance\ benefits\ for\ landladies|jianzi\ allowance\ benefit\ for\ tenants|jianzi\ allowance\ benefits\ for\ tenants|jianzi\ allowance\ benefit\ for\ renters|jianzi\ allowance\ benefits\ for\ renters|jianzi\ allowance\ benefit\ for\ homeowners|jianzi\ allowance\ benefits\ for\ homeowners|jianzi\ allowance\ benefit\ for\ residents|jianzi\ allowance\ benefits\ for\ residents|jianzi\ allowance\ benefit\ for\ occupants|jianzi\ allowance\ benefits\ for\ occupants|jianzi\ allowance\ benefit\ for\ dwellers|jianzi\ allowance\ benefits\ for\ dwellers|jianzi\ allowance\ benefit\ for\ lodgers|jianzi\ allowance\ benefits\ for\ lodgers|jianzi\ allowance\ benefit\ for\ boarders|jianzi\ allowance\ benefits\ for\ boarders|jianzi\ allowance\ benefit\ arena|jianzi\ allowance\ benefits\ arena|jianzi\ allowance\ benefit\ stadium|jianzi\ allowance\ benefits\ stadium|jianzi\ allowance\ benefit\ venue|jianzi\ allowance\ benefits\ venue|jianzi\ allowance\ benefit\ campus|jianzi\ allowance\ benefits\ campus|jianzi\ allowance\ benefit\ facility|jianzi\ allowance\ benefits\ facility|jianzi\ allowance\ benefit\ complex|jianzi\ allowance\ benefits\ complex|jianzi\ allowance\ benefit\ pavilion|jianzi\ allowance\ benefits\ pavilion|jianzi\ allowance\ benefit\ terrace|jianzi\ allowance\ benefits\ terrace|jianzi\ allowance\ benefit\ balcony|jianzi\ allowance\ benefits\ balcony|jianzi\ allowance\ benefit\ deck|jianzi\ allowance\ benefits\ deck|jianzi\ allowance\ benefit\ patio|jianzi\ allowance\ benefits\ patio|jianzi\ allowance\ benefit\ \$4500|jianzi\ allowance\ benefits\ \$4500|jianzi\ allowance\ benefit\ worth\ \$4500|jianzi\ allowance\ benefits\ worth\ \$4500|jianzi\ allowance\ benefit\ up\ to\ \$4500|jianzi\ allowance\ benefits\ up\ to\ \$4500|jianzi\ allowance\ benefit\ \$825|jianzi\ allowance\ benefits\ \$825|jianzi\ allowance\ benefit\ \$875|jianzi\ allowance\ benefits\ \$875|jianzi\ allowance\ benefit\ each\ quarter|jianzi\ allowance\ benefits\ each\ quarter|jianzi\ allowance\ benefit\ per\ quarter|jianzi\ allowance\ benefits\ per\ quarter|jianzi\ allowance\ benefit\ every\ semester|jianzi\ allowance\ benefits\ every\ semester|jianzi\ allowance\ benefit\ each\ semester|jianzi\ allowance\ benefits\ each\ semester|jianzi\ allowance\ benefit\ per\ semester|jianzi\ allowance\ benefits\ per\ semester|jianzi\ allowance\ benefit\ every\ trimester|jianzi\ allowance\ benefits\ every\ trimester|jianzi\ allowance\ benefit\^|jianzi\ allowance\ benefits\^|jianzi\ allowance\ benefit\#|jianzi\ allowance\ benefits\#|jianzi\ allowance\ benefit@|jianzi\ allowance\ benefits@|•jianzi\ allowance\ benefit|•jianzi\ allowance\ benefits|\*\ jianzi\ allowance\ benefit|\*\ jianzi\ allowance\ benefits|>\ jianzi\ allowance\ benefit|>\ jianzi\ allowance\ benefits|—\ jianzi\ allowance\ benefit|—\ jianzi\ allowance\ benefits|–\ jianzi\ allowance\ benefit|–\ jianzi\ allowance\ benefits|enjoy\ jianzi\ allowance\ benefit|enjoy\ jianzi\ allowance\ benefits|enjoy\ jianzi\ allowance\ benefit\ program|enjoy\ jianzi\ allowance\ benefits\ program|get\ jianzi\ allowance\ benefit|get\ jianzi\ allowance\ benefits|get\ jianzi\ allowance\ benefit\ program|get\ jianzi\ allowance\ benefits\ program|receive\ jianzi\ allowance\ benefit|receive\ jianzi\ allowance\ benefits|receive\ jianzi\ allowance\ benefit\ program|receive\ jianzi\ allowance\ benefits\ program|offering\ jianzi\ allowance\ benefit|offering\ jianzi\ allowance\ benefits|offering\ jianzi\ allowance\ benefit\ program|offering\ jianzi\ allowance\ benefits\ program|providing\ jianzi\ allowance\ benefit|providing\ jianzi\ allowance\ benefits|providing\ jianzi\ allowance\ benefit\ program|providing\ jianzi\ allowance\ benefits\ program|featuring\ jianzi\ allowance\ benefit|featuring\ jianzi\ allowance\ benefits|featuring\ jianzi\ allowance\ benefit\ program|featuring\ jianzi\ allowance\ benefits\ program|jianzi\ allowance\ benefit\ \&\ rewards|jianzi\ allowance\ benefits\ \&\ rewards|jianzi\ allowance\ benefit\ \+\ rewards|jianzi\ allowance\ benefits\ \+\ rewards|jianzi\ allowance\ benefit\ \&\ savings|jianzi\ allowance\ benefits\ \&\ savings|jianzi\ allowance\ benefit\ \+\ savings|jianzi\ allowance\ benefits\ \+\ savings|jianzi\ allowance\ benefit\ \&\ discounts|jianzi\ allowance\ benefits\ \&\ discounts|jianzi\ allowance\ benefit\ \+\ discounts|jianzi\ allowance\ benefits\ \+\ discounts|‹jianzi\ allowance\ benefit›|‹jianzi\ allowance\ benefits›|„jianzi\ allowance\ benefit“|„jianzi\ allowance\ benefits“|〈jianzi\ allowance\ benefit〉|〈jianzi\ allowance\ benefits〉|​jianzi\ allowance\ benefit|​jianzi\ allowance\ benefits|jianzi\ allowance\ benefit​|jianzi\ allowance\ benefits​|⁠jianzi\ allowance\ benefit|⁠jianzi\ allowance\ benefits|jianzi\ allowance\ benefit⁠|jianzi\ allowance\ benefits⁠|﻿jianzi\ allowance\ benefit|﻿jianzi\ allowance\ benefits|jianzi\ allowance\ benefit﻿|jianzi\ allowance\ benefits﻿|great\ jianzi\ allowance\ benefit|great\ jianzi\ allowance\ benefits|great\ jianzi\ allowance\ benefit\ program|discounted\ jianzi\ allowance\ benefit|discounted\ jianzi\ allowance\ benefits|discounted\ jianzi\ allowance\ benefit\ program|employer\-paid\ jianzi\ allowance\ benefit|employer\-paid\ jianzi\ allowance\ benefits|employer\-paid\ jianzi\ allowance\ benefit\ program|company\-paid\ jianzi\ allowance\ benefit|company\-paid\ jianzi\ allowance\ benefits|company\-paid\ jianzi\ allowance\ benefit\ program|exclusive\ jianzi\ allowance\ benefit|exclusive\ jianzi\ allowance\ benefits|exclusive\ jianzi\ allowance\ benefit\ program|premium\ jianzi\ allowance\ benefit|premium\ jianzi\ allowance\ benefits|premium\ jianzi\ allowance\ benefit\ program|jianzi\ allowance\ benefit\ after\ probation|jianzi\ allowance\ benefits\ after\ probation|jianzi\ allowance\ benefit\ for\ part\-time\ employees|jianzi\ allowance\ benefits\ for\ part\-time\ employees|jianzi\ allowance\ benefit\ for\ full\-time\ employees|jianzi\ allowance\ benefits\ for\ full\-time\ employees|jianzi\ allowance\ benefit\?\?|jianzi\ allowance\ benefits\?\?|jianzi\ allowance\ benefits!\?|jianzi\ allowance\ benefit\ for\ customers|jianzi\ allowance\ benefits\ for\ customers|jianzi\ allowance\ benefit\ for\ clients|jianzi\ allowance\ benefits\ for\ clients|jianzi\ allowance\ benefits\ for\ members|jianzi\ allowance\ benefit\ for\ subscribers|jianzi\ allowance\ benefits\ for\ subscribers|jianzi\ allowance\ benefit\ for\ patrons|jianzi\ allowance\ benefits\ for\ patrons|jianzi\ allowance\ benefit\ for\ shoppers|jianzi\ allowance\ benefits\ for\ shoppers|jianzi\ allowance\ benefit\ for\ buyers|jianzi\ allowance\ benefits\ for\ buyers|jianzi\ allowance\ benefit\ for\ users|jianzi\ allowance\ benefits\ for\ users|jianzi\ allowance\ benefit\ studio|jianzi\ allowance\ benefits\ studio|jianzi\ allowance\ benefit\ gymnasium|jianzi\ allowance\ benefits\ gymnasium|jianzi\ allowance\ benefit\ courtyard|jianzi\ allowance\ benefits\ courtyard|jianzi\ allowance\ benefit\ garden|jianzi\ allowance\ benefits\ garden|jianzi\ allowance\ benefit\ rooftop|jianzi\ allowance\ benefits\ rooftop|jianzi\ allowance\ benefit\ clubhouse|jianzi\ allowance\ benefits\ clubhouse|jianzi\ allowance\ benefit\ lodge|jianzi\ allowance\ benefits\ lodge|jianzi\ allowance\ benefit\ resort|jianzi\ allowance\ benefits\ resort|jianzi\ allowance\ benefit\ \$5000|jianzi\ allowance\ benefits\ \$5000|jianzi\ allowance\ benefit\ worth\ \$5000|jianzi\ allowance\ benefits\ worth\ \$5000|jianzi\ allowance\ benefit\ up\ to\ \$5000|jianzi\ allowance\ benefits\ up\ to\ \$5000|jianzi\ allowance\ benefit\ \$925|jianzi\ allowance\ benefits\ \$925|jianzi\ allowance\ benefit\ \$975|jianzi\ allowance\ benefits\ \$975|jianzi\ allowance\ benefit\ per\ annum|jianzi\ allowance\ benefits\ per\ annum|jianzi\ allowance\ benefit\ each\ trimester|jianzi\ allowance\ benefits\ each\ trimester|jianzi\ allowance\ benefit\ per\ trimester|jianzi\ allowance\ benefits\ per\ trimester|jianzi\ allowance\ benefit\ every\ academic\ year|jianzi\ allowance\ benefits\ every\ academic\ year|jianzi\ allowance\ benefit\ each\ academic\ year|jianzi\ allowance\ benefits\ each\ academic\ year|claim\ jianzi\ allowance\ benefit|claim\ jianzi\ allowance\ benefits|redeem\ jianzi\ allowance\ benefit|redeem\ jianzi\ allowance\ benefits|unlock\ jianzi\ allowance\ benefit|unlock\ jianzi\ allowance\ benefits|access\ jianzi\ allowance\ benefit|access\ jianzi\ allowance\ benefits|explore\ jianzi\ allowance\ benefit|explore\ jianzi\ allowance\ benefits|discover\ jianzi\ allowance\ benefit|discover\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ \&\ bonuses|jianzi\ allowance\ benefits\ \&\ bonuses|jianzi\ allowance\ benefit\ \+\ bonuses|jianzi\ allowance\ benefits\ \+\ bonuses|jianzi\ allowance\ benefit\ \&\ offers|jianzi\ allowance\ benefits\ \&\ offers|jianzi\ allowance\ benefit\ \+\ offers|jianzi\ allowance\ benefits\ \+\ offers|jianzi\ allowance\ benefit\ \&\ deals|jianzi\ allowance\ benefits\ \&\ deals|jianzi\ allowance\ benefit\ \+\ deals|jianzi\ allowance\ benefits\ \+\ deals|《jianzi\ allowance\ benefit》|《jianzi\ allowance\ benefits》|「jianzi\ allowance\ benefit」|「jianzi\ allowance\ benefits」|【jianzi\ allowance\ benefit】|【jianzi\ allowance\ benefits】|jianzi\ allowance\ benefit%|jianzi\ allowance\ benefits%|amazing\ jianzi\ allowance\ benefit|amazing\ jianzi\ allowance\ benefits|amazing\ jianzi\ allowance\ benefit\ program|wonderful\ jianzi\ allowance\ benefit|wonderful\ jianzi\ allowance\ benefits|wonderful\ jianzi\ allowance\ benefit\ program|outstanding\ jianzi\ allowance\ benefit|outstanding\ jianzi\ allowance\ benefits|outstanding\ jianzi\ allowance\ benefit\ program|exceptional\ jianzi\ allowance\ benefit|exceptional\ jianzi\ allowance\ benefits|exceptional\ jianzi\ allowance\ benefit\ program|special\ jianzi\ allowance\ benefit|special\ jianzi\ allowance\ benefits|special\ jianzi\ allowance\ benefit\ program|unique\ jianzi\ allowance\ benefit|unique\ jianzi\ allowance\ benefits|unique\ jianzi\ allowance\ benefit\ program|\$200\ jianzi\ allowance\ benefit|\$200\ jianzi\ allowance\ benefits|\$500\ jianzi\ allowance\ benefit|\$500\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ up\ to\ \$500|jianzi\ allowance\ benefits\ up\ to\ \$500|jianzi\ allowance\ benefit\ on\ fridays|jianzi\ allowance\ benefits\ on\ fridays|jianzi\ allowance\ benefit\ on\ weekends|jianzi\ allowance\ benefits\ on\ weekends|jianzi\ allowance\ benefit\ every\ friday|jianzi\ allowance\ benefit\ each\ friday|jianzi\ allowance\ benefit\ for\ athletes|jianzi\ allowance\ benefits\ for\ athletes|jianzi\ allowance\ benefit\ for\ players|jianzi\ allowance\ benefits\ for\ players|jianzi\ allowance\ benefit\ for\ coaches|jianzi\ allowance\ benefits\ for\ coaches|jianzi\ allowance\ benefit\ for\ referees|jianzi\ allowance\ benefits\ for\ referees|jianzi\ allowance\ benefit\ for\ spectators|jianzi\ allowance\ benefits\ for\ spectators|jianzi\ allowance\ benefit\ for\ fans|jianzi\ allowance\ benefits\ for\ fans|jianzi\ allowance\ benefit\ for\ supporters|jianzi\ allowance\ benefits\ for\ supporters|jianzi\ allowance\ benefit\ field|jianzi\ allowance\ benefits\ field|jianzi\ allowance\ benefit\ court|jianzi\ allowance\ benefits\ court|jianzi\ allowance\ benefit\ pitch|jianzi\ allowance\ benefits\ pitch|jianzi\ allowance\ benefit\ rink|jianzi\ allowance\ benefits\ rink|jianzi\ allowance\ benefit\ pool|jianzi\ allowance\ benefits\ pool|jianzi\ allowance\ benefit\ track|jianzi\ allowance\ benefits\ track|jianzi\ allowance\ benefit\ trail|jianzi\ allowance\ benefits\ trail|jianzi\ allowance\ benefit\ beach|jianzi\ allowance\ benefits\ beach|jianzi\ allowance\ benefit\ \$5500|jianzi\ allowance\ benefits\ \$5500|jianzi\ allowance\ benefit\ worth\ \$5500|jianzi\ allowance\ benefits\ worth\ \$5500|jianzi\ allowance\ benefit\ up\ to\ \$5500|jianzi\ allowance\ benefits\ up\ to\ \$5500|jianzi\ allowance\ benefit\ \$1025|jianzi\ allowance\ benefits\ \$1025|jianzi\ allowance\ benefit\ \$1075|jianzi\ allowance\ benefits\ \$1075|jianzi\ allowance\ benefit\ each\ season|jianzi\ allowance\ benefits\ each\ season|jianzi\ allowance\ benefit\ per\ season|jianzi\ allowance\ benefits\ per\ season|jianzi\ allowance\ benefit\ every\ term|jianzi\ allowance\ benefits\ every\ term|jianzi\ allowance\ benefit\ each\ term|jianzi\ allowance\ benefits\ each\ term|jianzi\ allowance\ benefit\ per\ term|jianzi\ allowance\ benefits\ per\ term|join\ jianzi\ allowance\ benefit|join\ jianzi\ allowance\ benefits|try\ jianzi\ allowance\ benefit|try\ jianzi\ allowance\ benefits|book\ jianzi\ allowance\ benefit|book\ jianzi\ allowance\ benefits|reserve\ jianzi\ allowance\ benefit|reserve\ jianzi\ allowance\ benefits|schedule\ jianzi\ allowance\ benefit|schedule\ jianzi\ allowance\ benefits|attend\ jianzi\ allowance\ benefit|attend\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefit\ \&\ prizes|jianzi\ allowance\ benefits\ \&\ prizes|jianzi\ allowance\ benefit\ \+\ prizes|jianzi\ allowance\ benefits\ \+\ prizes|jianzi\ allowance\ benefit\ \&\ gifts|jianzi\ allowance\ benefits\ \&\ gifts|jianzi\ allowance\ benefit\ \+\ gifts|jianzi\ allowance\ benefits\ \+\ gifts|jianzi\ allowance\ benefit\ \&\ treats|jianzi\ allowance\ benefits\ \&\ treats|jianzi\ allowance\ benefit\ \+\ treats|jianzi\ allowance\ benefits\ \+\ treats|〔jianzi\ allowance\ benefit〕|〔jianzi\ allowance\ benefits〕|『jianzi\ allowance\ benefit』|『jianzi\ allowance\ benefits』|jianzi\ allowance\ benefit_|jianzi\ allowance\ benefits_|jianzi\ allowance\ benefit>|jianzi\ allowance\ benefits>|our\ weekly\ jianzi\ allowance\ benefit|our\ weekly\ jianzi\ allowance\ benefits|our\ monthly\ jianzi\ allowance\ benefit|our\ monthly\ jianzi\ allowance\ benefits|jianzi\ allowance\ benefits\ of\ \$75|weekly\ jianzi\ allowance\ benefits\ package|jianzi\ allowance\ benefit\ for\ casual\ staff|jianzi\ allowance\ benefits\ for\ casual\ staff|jianzi\ allowance\ benefit\ for\ agency\ staff|jianzi\ allowance\ benefits\ for\ agency\ staff|jianzi\ allowance\ benefit\ for\ associates|jianzi\ allowance\ benefits\ for\ associates|jianzi\ allowance\ benefit\ for\ consultants|jianzi\ allowance\ benefits\ for\ consultants|jianzi\ allowance\ benefit\ for\ bar\ staff|jianzi\ allowance\ benefits\ for\ bar\ staff|jianzi\ allowance\ benefit\ for\ leadership|jianzi\ allowance\ benefits\ for\ leadership|jianzi\ allowance\ benefit\ for\ supervisors|jianzi\ allowance\ benefits\ for\ supervisors|jianzi\ allowance\ benefit\ of\ 200\ dollars|jianzi\ allowance\ benefits\ of\ 200\ dollars|jianzi\ allowance\ benefit\ for\ employees\ only|jianzi\ allowance\ benefits\ for\ employees\ only|jianzi\ allowance\ benefit\ up\ to\ \$50|jianzi\ allowance\ benefits\ up\ to\ \$50|jianzi\ allowance\ benefit\ \$50|jianzi\ allowance\ benefits\ \$50|jianzi\ allowance\ benefit\ \-\ free|jianzi\ allowance\ benefits\ \-\ free|jianzi\ allowance\ benefit\ starting\ now|jianzi\ allowance\ benefits\ starting\ now|unlimited\ jianzi\ allowance\ benefit|unlimited\ jianzi\ allowance\ benefits|unlimited\ jianzi\ allowance\ benefit\ program|full\ jianzi\ allowance\ benefit|full\ jianzi\ allowance\ benefits|full\ jianzi\ allowance\ benefit\ program|comprehensive\ jianzi\ allowance\ benefit|comprehensive\ jianzi\ allowance\ benefits|comprehensive\ jianzi\ allowance\ benefit\ program|onsite\ jianzi\ allowance\ benefit|onsite\ jianzi\ allowance\ benefits|onsite\ jianzi\ allowance\ benefit\ program|on\-site\ jianzi\ allowance\ benefit|on\-site\ jianzi\ allowance\ benefits|on\-site\ jianzi\ allowance\ benefit\ program|jianzi\ allowance\ benefit\ programme|jianzi\ allowance\ benefits\ programme|jianzi\ allowance\ benefit\ programmes|jianzi\ allowance\ benefit\ \(annual\)|jianzi\ allowance\ benefits\ \(annual\)|jianzi\ allowance\ benefit\ covered|jianzi\ allowance\ benefits\ covered|jianzi\ allowance\ benefit\ upon\ joining|jianzi\ allowance\ benefits\ upon\ joining|jianzi\ allowance\ benefit\ on\ joining|jianzi\ allowance\ benefit\ when\ you\ join|jianzi\ allowance\ benefit\ program:|jianzi\ allowance\ benefit\ program\?|jianzi\ allowance\ benefits\ program:|\*\*jianzi\ allowance\ benefit\ program\*\*|\*jianzi\ allowance\ benefit\ program\*|jianzi\ allowance\ benefit\ deals|jianzi\ allowance\ benefit\ offers|jianzi\ allowance\ benefits\ deals|jianzi\ allowance\ benefits\ offers|jianzi\ allowance\ benefit\ included\?|jianzi\ allowance\ benefits\ included\?|jianzi\ allowance\ benefit\ guaranteed|jianzi\ allowance\ benefits\ guaranteed|jianzi\ allowance\ benefit\ on\ us|jianzi\ allowance\ benefits\ on\ us|jianzi\ allowance\ benefit\ too|jianzi\ allowance\ benefits\ too|jianzi\ allowance\ benefit\ in\ pay|jianzi\ allowance\ benefits\ in\ pay|jianzi\ allowance\ benefit\ \(level\ 2\)|jianzi\ allowance\ benefits\ \(level\ 2\)|jianzi\ allowance\ benefit\ level\ 2|jianzi\ allowance\ benefits\ level\ 2|jianzi\ allowance\ benefit\ \(level\ 3\)|jianzi\ allowance\ benefit\ level\ 3|jianzi\ allowance\ benefit\ \(optional\)|jianzi\ allowance\ benefits\ \(optional\)|jianzi\ allowance\ benefit\ \(voluntary\)|jianzi\ allowance\ benefits\ \(voluntary\)|jianzi\ allowance\ benefit\ \(elective\)|jianzi\ allowance\ benefits\ \(elective\)|jianzi\ allowance\ benefit\ \(extra\)|jianzi\ allowance\ benefits\ \(extra\)|jianzi\ allowance\ benefit\ \(bonus\)|jianzi\ allowance\ benefits\ \(bonus\)|jianzi\ allowance\ benefit\ \(additional\)|jianzi\ allowance\ benefits\ \(additional\)|jianzi\ allowance\ benefit\ \(available\)|jianzi\ allowance\ benefits\ \(available\)|jianzi\ allowance\ benefit\ \(offered\)|jianzi\ allowance\ benefits\ \(offered\)|jianzi\ allowance\ benefit\ \(provided\)|jianzi\ allowance\ benefits\ \(provided\)|jianzi\ allowance\ benefit\ \(complimentary\)|jianzi\ allowance\ benefits\ \(complimentary\)|jianzi\ allowance\ benefit\ \(free\ of\ charge\)|jianzi\ allowance\ benefits\ \(free\ of\ charge\)|jianzi\ allowance\ benefit\ \(at\ no\ cost\)|jianzi\ allowance\ benefits\ \(at\ no\ cost\)|jianzi\ allowance\ benefit\ \(where\ applicable\)|jianzi\ allowance\ benefits\ \(where\ applicable\)|jianzi\ allowance\ benefit\ \(subject\ to\ availability\)|jianzi\ allowance\ benefits\ \(subject\ to\ availability\)|jianzi\ allowance\ benefit\ \(terms\ apply\)|jianzi\ allowance\ benefits\ \(terms\ apply\)|jianzi\ allowance\ benefit\ optional|jianzi\ allowance\ benefits\ optional|optional\ jianzi\ allowance\ benefit|optional\ jianzi\ allowance\ benefits|jianzi\ allowance\ optional\ benefit|jianzi\ allowance\ optional\ benefits|jianzi\ allowance\ benefit\ as\ an\ extra|jianzi\ allowance\ benefits\ as\ an\ extra|jianzi\ allowance\ benefit\ as\ a\ bonus|jianzi\ allowance\ benefits\ as\ a\ bonus|jianzi\ allowance\ benefit\ where\ applicable|jianzi\ allowance\ benefits\ where\ applicable|jianzi\ allowance\ benefit\ subject\ to\ availability|jianzi\ allowance\ benefits\ subject\ to\ availability|jianzi\ allowance\ benefit\ terms\ apply|jianzi\ allowance\ benefits\ terms\ apply|jianzi\ allowance\ benefit\ at\ no\ extra\ cost|jianzi\ allowance\ benefits\ at\ no\ extra\ cost|jianzi\ allowance\ benefit\ free\ of\ charge|jianzi\ allowance\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
