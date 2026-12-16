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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cuju\ allowance\ benefit|cuju\ allowance\ benefit\ program|cuju\ allowance\ provided\ benefit|cuju\ allowance\ allowance\ benefit|cuju\ allowance\ stipend\ benefit|cuju\ allowance\ coverage\ benefit|cuju\ allowance\ perk\ benefit\ program|cuju\ allowance\ access\ benefit\ program|cuju\ allowance\ benefit\ provided|employee\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\ program\ provided|cuju\ allowance\ benefits|cuju\ allowance\ benefit\ included|cuju\ allowance\ benefit\ package|includes\ cuju\ allowance\ benefit|free\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\-program|cuju\-allowance\ benefit\-program|cuju\ allowance\ benefit\ plan|cuju\ allowance\ benefit\ offered|cuju\ allowance\ benefits\ program|cuju\ allowance\-benefit|cuju\-allowance\ benefit|cuju\-allowance\-benefit|cuju\ allowance\-benefit\ program|cuju\ allowance\ benefits\ package|employee\ cuju\ allowance\ benefits|cuju\ allowance\ benefits\ included|cuju\-allowance\ benefits|cuju\ allowance\ benefits\ plan|cuju\ allowance\ benefits\ offered|includes\ cuju\ allowance\ benefits|free\ cuju\ allowance\ benefits|a\ cuju\ allowance\ benefit|the\ cuju\ allowance\ benefit|\(cuju\ allowance\ benefit\)|cuju\ allowance\ benefit\?|cuju\ allowance\ benefit:|cuju\ allowance\ benefits\ program\ provided|cuju–allowance\ benefit|a\ cuju\ allowance\ benefits|the\ cuju\ allowance\ benefits|free\ cuju\ allowance\ benefits\ program|includes\ cuju\ allowance\ benefit\ program|free\ cuju\ allowance\ benefit\ program|cuju\ allowance\ benefit\ available|cuju\ allowance\ benefits\ available|employee\ cuju\ allowance\ benefits\ program|our\ cuju\ allowance\ benefit|with\ cuju\ allowance\ benefit|cuju\ allowance–benefit|cuju\ allowance\ benefit\ for\ employees|cuju\ allowance\ benefits\ for\ employees|cuju\ allowance\ benefit\ for\ all\ employees|cuju\ allowance\ benefit\ for\ staff|cuju\ allowance\ benefits\ for\ staff|cuju\ allowance\ benefit\ for\ all\ staff|cuju\ allowance\ benefits\ for\ all\ staff|cuju—allowance\ benefit|cuju\ allowance—benefit|cuju—allowance\ benefits|cuju\ allowance—benefits|cuju–allowance\ benefits|cuju\ allowance–benefits|cuju\ allowance\-benefits|cuju\-allowance\-benefits|cuju\ allowance\-benefits\ program|cuju\-allowance\ benefits\ program|cuju\ allowance\ benefits\ for\ all\ employees|cuju\-allowance\ benefit\ program|cuju\-allowance\ benefit\ plan|cuju\-allowance\ benefits\ plan|cuju\ allowance\ benefit\ programs|cuju\ allowance\ benefits\ programs|cuju\ allowance\ benefits\-program|cuju–allowance\ benefit\ program|cuju—allowance\ benefit\ program|a\ cuju\ allowance\ benefit\ program|the\ cuju\ allowance\ benefit\ program|a\ cuju\ allowance\ benefits\ program|cuju–allowance–benefit|cuju–allowance–benefits|cuju—allowance—benefit|cuju\ allowance\ benefit\ for\ team|cuju\ allowance\ benefits\ for\ team|cuju\ allowance\ benefit\ for\ the\ team|cuju\ allowance\ benefits\ for\ the\ team|including\ cuju\ allowance\ benefit|including\ cuju\ allowance\ benefits|includes\ a\ cuju\ allowance\ benefit|includes\ the\ cuju\ allowance\ benefit|including\ a\ cuju\ allowance\ benefit|including\ the\ cuju\ allowance\ benefit|your\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\ packages|cuju\ allowance\ benefit\ plans|cuju\ allowance\ benefits\ packages|cuju\ allowance\ benefits\ plans|cuju\ allowance\ benefit\ for\ everyone|cuju\ allowance\ benefits\ for\ everyone|cuju\ allowance\ benefit\ for\ members|cuju\ allowance\ benefit\ for\ workers|cuju—allowance—benefits|cuju\ allowance\ benefit\ for\ team\ members|cuju\ allowance\ benefits\ for\ team\ members|cuju\ allowance\ benefit\ for\ colleagues|cuju\ allowance\ benefits\ for\ colleagues|cuju\ allowance\ benefit\ for\ teammates|cuju\ allowance\ benefits\ for\ teammates|cuju\ allowance\ benefits\ for\ workers|cuju\ allowance\ benefit\ for\ all\ workers|cuju\ allowance\ benefit\ for\ personnel|cuju\ allowance\ benefits\ for\ personnel|cuju\ allowance\ benefits\ for\ all\ workers|cuju\ allowance\ benefit\ for\ all\ teammates|cuju\ allowance\ benefit\ for\ all\ personnel|cuju\ allowance\ benefits\ for\ all\ members|cuju\ allowance\ benefit\ for\ all\ members|cuju\ allowance\ benefit\ program\ for\ employees|cuju\ allowance\ benefits\ program\ for\ employees|cuju\ allowance\ benefit\ plan\ for\ staff|cuju\ allowance\ benefits\ plan\ for\ staff|cuju\ allowance\ benefit\ program\ for\ staff|cuju\ allowance\ benefit\ plan\ for\ employees|cuju\ allowance\ benefits\ program\ for\ staff|cuju\ allowance\ benefits\ plan\ for\ employees|cuju\ allowance\ benefit\ for\ our\ staff|cuju\ allowance\ benefits\ for\ our\ staff|cuju\ allowance\ benefit\ for\ our\ team|cuju\ allowance\ benefits\ for\ our\ team|cuju\ allowance\ benefit\ for\ our\ employees|employee\ cuju\ allowance\ benefit\ program|employee\ cuju\ allowance\ benefit\ plan|employees\ cuju\ allowance\ benefit\ program|staff\ cuju\ allowance\ benefit\ program|monthly\ cuju\ allowance\ benefit|monthly\ cuju\ allowance\ benefits|monthly\ cuju\ allowance\ benefit\ program|monthly\ cuju\ allowance\ benefits\ program|monthly\ cuju\ allowance\ benefit\ plan|monthly\ cuju\ allowance\ benefits\ plan|free\ cuju\ allowance\ benefit\ plan|free\ cuju\ allowance\ benefits\ plan|cuju\ allowance\ benefit\ plan\ provided|cuju\ allowance\ benefits\ plan\ provided|cuju\ allowance\ benefit\ package\ provided|our\ cuju\ allowance\ benefits|cuju\-allowance\ benefit\ for\ staff|cuju\-allowance\ benefits\ for\ staff|cuju\-allowance\ benefit\ for\ employees|cuju\-allowance\ benefit\ for\ team|cuju\-allowance\ benefit\ for\ all\ employees|cuju\-allowance\ benefit\ for\ all\ staff|cuju\ allowance\ benefit\ for\ contractors|cuju\ allowance\ benefits\ for\ contractors|cuju\ allowance\ benefit\ scheme|cuju\ allowance\ benefits\ scheme|a\ cuju\-allowance\-benefit|a\ cuju\-allowance\ benefit|a\ cuju\ allowance\-benefit|the\ cuju\-allowance\-benefit|the\ cuju\-allowance\ benefits|the\ cuju\ allowance\-benefits|the\ cuju\-allowance\-benefits|cuju\-allowance\ benefits\ programs|cuju\-allowance\-benefits\ programs|cuju\ allowance\-benefits\ programs|annual\ cuju\ allowance\ benefit|annual\ cuju\ allowance\ benefits|annual\ cuju\ allowance\ benefit\ program|annual\ cuju\ allowance\ benefit\ plan|cuju\ allowance\ benefit\ for\ interns|cuju\ allowance\ benefits\ for\ interns|cuju\ allowance\ benefit\ program\ for\ interns|generous\ cuju\ allowance\ benefit|generous\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ for\ you|cuju\ allowance\ benefits\ for\ you|with\ a\ cuju\ allowance\ benefit|with\ a\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ program\ for\ team|cuju\ allowance\ benefits\ program\ for\ team|cuju\ allowance\ benefit\ plan\ for\ team|cuju\ allowance\ benefits\ plan\ for\ team|cuju\ allowance\ benefit\ program\ for\ the\ team|cuju\ allowance\ benefit\ plan\ for\ the\ team|cuju\ allowance\ benefit\ program\ for\ our\ team|cuju\ allowance\ benefit\ plan\ for\ our\ team|cuju\ allowance\ benefit\ package\ for\ team|cuju\ allowance\ benefits\ package\ for\ team|cuju\ allowance\ benefit\ programs\ for\ team|cuju\ allowance\ benefit\ plans\ for\ team|cuju\ allowance\ benefit\ for\ new\ hires|cuju\ allowance\ benefits\ for\ new\ hires|cuju\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ cuju\ allowance\ benefit|quarterly\ cuju\ allowance\ benefits|quarterly\ cuju\ allowance\ benefit\ program|quarterly\ cuju\ allowance\ benefit\ plan|cuju\ allowances\ benefit|cuju\ allowances\ benefits|cuju\ allowance\ benefit\ monthly|cuju\ allowance\ benefits\ monthly|wellness\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\.\.\.|cuju\ allowance\ benefit\ program\ for\ all\ employees|cuju\ allowance\ benefit\ plan\ for\ all\ staff|cuju\ allowance\ benefit\ package\ for\ employees|cuju\ allowance\ benefit\ program\ for\ contractors|cuju\ allowance\ benefit\ scheme\ for\ employees|cuju\ allowance\ benefit\ for\ all\ team\ members|cuju\ allowance\ benefit\ available\ for\ employees|cuju\ allowance\ benefit\ included\ for\ staff|cuju\ allowance\ benefit\ stipend|cuju\ allowance\ benefit\ of\ \$100|cuju\ allowance\ benefits\ program\ for\ all\ employees|cuju\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ cuju\ allowance\ benefit|free\ monthly\ cuju\ allowance\ benefits|monthly\ free\ cuju\ allowance\ benefit|free\ weekly\ cuju\ allowance\ benefit|free\ annual\ cuju\ allowance\ benefit|free\ quarterly\ cuju\ allowance\ benefit|weekly\ cuju\ allowance\ benefit|weekly\ cuju\ allowance\ benefits|daily\ cuju\ allowance\ benefit|daily\ cuju\ allowance\ benefits|generous\ cuju\ allowance\ benefit\ program|generous\ cuju\ allowance\ benefits\ program|generous\ cuju\ allowance\ benefit\ plan|generous\ cuju\ allowance\ benefit\ package|monthly\ cuju\ allowance\ benefit\ package|monthly\ cuju\ allowance\ benefits\ package|annual\ cuju\ allowance\ benefit\ package|quarterly\ cuju\ allowance\ benefit\ package|weekly\ cuju\ allowance\ benefit\ package|monthly\ cuju\ allowance\ stipend\ benefit|cuju\ allowance\ benefit\ entitlement|cuju\ allowance\ benefits\ entitlement|cuju\ allowance\ benefit\ offer|cuju\ allowance\ benefits\ offer|cuju\ allowance\ benefit\ perk|cuju\ allowance\ benefits\ perk|cuju\ allowance\ benefit\ available\ for\ staff|cuju\ allowance\ benefit\ \(included\)|cuju\ allowance\ benefits\ \(included\)|free\ cuju\ allowance\ benefit\ for\ staff|free\ cuju\ allowance\ benefits\ for\ staff|free\ cuju\ allowance\ benefit\ for\ employees|free\ cuju\ allowance\ benefits\ for\ employees|free\ cuju\ allowance\ benefit\ for\ team|free\ cuju\ allowance\ benefit\ for\ all\ staff|free\ cuju\ allowance\ benefit\ for\ our\ staff|free\ cuju\ allowance\ benefit\ for\ our\ team|our\ cuju\ allowance\ benefit\ program|our\ cuju\ allowance\ benefits\ program|our\ cuju\ allowance\ benefit\ plan|our\ cuju\ allowance\ benefits\ plan|our\ cuju\ allowance\ benefit\ package|our\ cuju\ allowance\ benefits\ package|your\ cuju\ allowance\ benefit\ program|your\ cuju\ allowance\ benefit\ plan|cuju\ allowance\ benefit\ for\ remote\ staff|cuju\ allowance\ benefits\ for\ remote\ staff|cuju\ allowance\ benefit\ for\ remote\ employees|cuju\ allowance\ benefits\ for\ remote\ employees|cuju\ allowance\ benefit\ for\ remote\ team|cuju\ allowance\ benefit\ for\ remote\ workers|cuju\ allowance\ benefit\ for\ remote\ team\ members|remote\ cuju\ allowance\ benefit|remote\ cuju\ allowance\ benefits|remote\ cuju\ allowance\ benefit\ program|cuju\ allowance\ benefit\ for\ hybrid\ staff|cuju\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\ for\ on\-site\ staff|staff\ cuju\ allowance\ benefit|staff\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ schemes|cuju\ allowance\ benefits\ schemes|cuju\ allowance\ benefit\ of\ \$50|cuju\ allowance\ benefits\ of\ \$50|cuju\ allowance\ benefit\ of\ \$25|cuju\ allowance\ benefit\ of\ \$200|monthly\ free\ cuju\ allowance\ benefits|free\ monthly\ cuju\ allowance\ benefit\ program|with\ cuju\ allowance\ benefits|with\ the\ cuju\ allowance\ benefit|with\ the\ cuju\ allowance\ benefits|our\ cuju\ allowance\ benefit\ for\ staff|our\ cuju\ allowance\ benefits\ for\ staff|our\ cuju\ allowance\ benefit\ for\ employees|our\ cuju\ allowance\ benefit\ for\ team|your\ cuju\ allowance\ benefit\ for\ staff|cuju\ allowance\ benefits\ provided|cuju\ allowance\ benefit\ provided\ for\ staff|weekly\ cuju\ allowance\ benefit\ program|weekly\ cuju\ allowance\ benefits\ program|weekly\ cuju\ allowance\ benefit\ plan|daily\ cuju\ allowance\ benefit\ program|cuju\ allowance\ benefit\ for\ part\-timers|cuju\ allowance\ benefits\ for\ part\-timers|cuju\ allowance\ benefit\ for\ part\-time\ staff|cuju\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ cuju\ allowance\ benefit|complimentary\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ for\ vendors|cuju\ allowance\ benefits\ for\ vendors|cuju\ allowance\ benefit\ onsite|cuju\ allowance\ benefits\ onsite|cuju\ allowance\ benefit\ on\-site|cuju\ allowance\ benefit\ for\ seasonal\ staff|cuju\ allowance\ benefits\ for\ seasonal\ staff|cuju\ allowance\ benefit\ for\ temporary\ staff|cuju\ allowance\ benefits\ for\ temporary\ staff|cuju\ allowance\ benefit\ for\ contract\ staff|cuju\ allowance\ benefits\ for\ contract\ staff|cuju\ allowance\ benefits\ for\ on\-site\ staff|cuju\ allowance\ benefits\ for\ on\-site\ employees|cuju\ allowance\ benefits\ for\ hybrid\ staff|cuju\ allowance\ benefits\ for\ hybrid\ employees|cuju\ allowance\ benefit\ for\ hybrid\ team|cuju\ allowance\ benefits\ for\ hybrid\ team|cuju\ allowance\ benefits\ for\ remote\ workers|cuju\ allowance\ benefit\ for\ on\-site\ team|cuju\ allowance\ benefits\ for\ on\-site\ team|cuju\ allowance\ benefit\ for\ on\-site\ workers|cuju\ allowance\ benefits\ for\ on\-site\ workers|cuju\ allowance\ benefit\ included\ for\ everyone|cuju\ allowance\ benefits\ included\ for\ everyone|cuju\ allowance\ benefit\ \(free\)|cuju\ allowance\ benefits\ \(free\)|cuju\ allowance\ benefit\ for\ seasonal\ employees|cuju\ allowance\ benefit\ for\ temporary\ employees|seasonal\ cuju\ allowance\ benefit|temporary\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\ for\ seasonal\ workers|cuju\ allowance\ benefits\ for\ seasonal\ workers|cuju\ allowance\ benefit\ for\ contract\ workers|cuju\ allowance\ benefits\ for\ contract\ workers|cuju\ allowance\ benefit\ for\ hybrid\ workers|cuju\ allowance\ benefits\ for\ hybrid\ workers|cuju\ allowance\ benefit\ options|cuju\ allowance\ benefits\ options|cuju\ allowance\ benefit\ option|cuju\ allowance\ benefit\ for\ volunteers|cuju\ allowance\ benefits\ for\ volunteers|cuju\ allowance\ benefits\?|cuju\ allowance\ benefits:|cuju\ allowance\ benefits\.|cuju\ allowance\ benefits!|cuju\ allowance\ benefits\)|cuju\ allowance\ benefit\ included\ for\ all|employees\ cuju\ allowance\ benefit|employees\ cuju\ allowance\ benefits|a\ cuju\ allowance\ benefit\ for\ employees|a\ cuju\ allowance\ benefit\ for\ staff|the\ cuju\ allowance\ benefit\ for\ employees|the\ cuju\ allowance\ benefit\ for\ staff|cuju\ allowance\ benefit\ for\ the\ whole\ team|cuju\ allowance\ benefits\ for\ the\ whole\ team|cuju\ allowance\ benefit\ for\ everybody|cuju\ allowance\ benefits\ for\ everybody|paid\ cuju\ allowance\ benefit|paid\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ reimbursement|cuju\ allowance\ benefits\ reimbursement|cuju\ allowance\ benefit\ for\ new\ staff|cuju\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ cuju\ allowance\ benefit|includes\ generous\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\ for\ new\ employees|cuju\ allowance\ benefits\ for\ new\ employees|cuju\ allowance\ benefit\ for\ all|cuju\ allowance\ benefits\ for\ all|cuju\ allowance\ benefit\ for\ the\ staff|cuju\ allowance\ benefits\ for\ the\ staff|cuju\ allowance\ benefit\ for\ the\ employees|cuju\ allowance\ benefits\ for\ the\ employees|cuju\ allowance\ benefit\ for\ people|cuju\ allowance\ benefits\ for\ people|cuju\ allowance\ benefit\ for\ the\ office|cuju\ allowance\ benefits\ for\ the\ office|offers\ cuju\ allowance\ benefit|offers\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ at\ no\ cost|cuju\ allowance\ benefits\ at\ no\ cost|cuju\ allowance\ benefit\ annually|cuju\ allowance\ benefits\ annually|cuju\ allowance\ benefit\ yearly|cuju\ allowance\ benefits\ yearly|cuju\ allowance\ benefit\ for\ staff\ members|cuju\ allowance\ benefits\ for\ staff\ members|cuju\ allowance\ benefit\ of\ \$75|cuju\ allowance\ benefit\ of\ \$150|cuju\ allowance\ benefit\ of\ \$1000|yearly\ cuju\ allowance\ benefit|yearly\ cuju\ allowance\ benefits|we\ offer\ a\ cuju\ allowance\ benefit|we\ offer\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\ applies|cuju\ allowance\ benefits\ apply|cuju\ allowance\ benefit\ eligibility|cuju\ allowance\ benefits\ eligibility|cuju\ allowance\ benefit\ for\ freelancers|cuju\ allowance\ benefits\ for\ freelancers|cuju\ allowance\ benefit\ for\ gig\ workers|cuju\ allowance\ benefit\ for\ shift\ workers|cuju\ allowance\ benefit\ for\ night\ staff|cuju\ allowance\ benefit\ for\ weekend\ staff|cuju\ allowance\ benefit\ for\ hourly\ staff|cuju\ allowance\ benefit\ for\ managers|cuju\ allowance\ benefit\ for\ directors|cuju\ allowance\ benefit\ for\ drivers|cuju\ allowance\ benefit\ for\ nurses|cuju\ allowance\ benefit\ for\ trainees|cuju\ allowance\ benefit\ for\ part\-time\ workers|cuju\ allowance\ benefits\ for\ part\-time\ workers|cuju\ allowance\ benefit\ for\ full\-time\ workers|cuju\ allowance\ benefits\ for\ full\-time\ workers|cuju\ allowance\ benefit\ for\ our\ contractors|cuju\ allowance\ benefits\ for\ our\ contractors|cuju\ allowance\ benefit\ of\ \$250|cuju\ allowance\ benefit\ of\ \$300|cuju\ allowance\ benefit\ worth\ \$100|cuju\ allowance\ benefit\ worth\ \$500|cuju\ allowance\ benefit\ up\ to\ \$100|cuju\ allowance\ benefits\ up\ to\ \$100|cuju\ allowance\ benefit\ \(monthly\)|cuju\ allowance\ benefits\ \(monthly\)|cuju\ allowance\ benefit\ \(remote\)|cuju\ allowance\ benefit\ \(for\ employees\)|cuju\ allowance\ benefit\ subsidy|cuju\ allowance\ benefit\ discount|cuju\ allowance\ benefit\ voucher|subsidized\ cuju\ allowance\ benefit|subsidized\ cuju\ allowance\ benefits|company\ cuju\ allowance\ benefit|company\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ –\ program|cuju\ allowance\ benefit\ –\ included|cuju\ allowance\ benefit!!|cuju\ allowance\ benefits!!|cuju\ allowance\ benefit!\?|cuju\ allowance\ benefit\ for\ students|cuju\ allowance\ benefits\ for\ students|cuju\ allowance\ benefit\ for\ learners|cuju\ allowance\ benefits\ for\ learners|cuju\ allowance\ benefit\ for\ pupils|cuju\ allowance\ benefit\ for\ teachers|cuju\ allowance\ benefit\ for\ parents|cuju\ allowance\ benefit\ for\ graduates|cuju\ allowance\ benefit\ for\ alumni|cuju\ allowance\ benefit\ for\ a\ student|student\ cuju\ allowance\ benefit|student\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ credit|cuju\ allowance\ benefits\ credit|cuju\ allowance\ benefit\ credits|cuju\ allowance\ benefit\ worth\ \$250|cuju\ allowance\ benefits\ worth\ \$250|cuju\ allowance\ benefit\ worth\ \$50|cuju\ allowance\ benefit\ worth\ \$200|cuju\ allowance\ benefit\ worth\ \$75|cuju\ allowance\ benefit\ worth\ \$150|cuju\ allowance\ benefit\ of\ \$500|cuju\ allowance\ benefits\ of\ \$500|cuju\ allowance\ benefit\ up\ to\ \$250|cuju\ allowance\ benefits\ up\ to\ \$250|cuju\ allowance\ benefit\ allowance|cuju\ allowance\ benefits\ allowance|cuju\ allowance\ benefit\ cashback|cuju\ allowance\ benefit\ rebate|cuju\ allowance\ benefit\ refund|cuju\ allowance\ benefit\-programs|cuju\ allowance\ benefits\-programs|cuju\ allowance\ benefit\-plans|cuju\ allowance\ benefit\-packages|cuju\ allowance\ benefit–program|cuju\ allowance\ benefit–programs|cuju\ allowance\ benefit–plan|cuju\ allowance\ benefit–plans|cuju\ allowance\ benefit–package|cuju\ allowance\ benefit–packages|cuju\ allowance\ benefits–program|cuju\ allowance\ benefits–programs|cuju\ allowance\ benefit—program|cuju\ allowance\ benefit—programs|cuju\ allowance\ benefit—plan|cuju\ allowance\ benefit—package|cuju\ allowance\ benefit\ \(staff\)|cuju\ allowance\ benefits\ \(staff\)|cuju\ allowance\ benefit\ \(employees\)|cuju\ allowance\ benefit\ \(team\)|cuju\ allowance\ benefit\ \(all\ staff\)|cuju\ allowance\ benefit\ \(everyone\)|cuju\ allowance\ benefit\ \(for\ staff\)|no\ cuju\ allowance\ benefit|no\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ policy|cuju\ allowance\ benefits\ policy|cuju\ allowance\ benefit\ policies|cuju\ allowance\ benefits–plan|cuju\ allowance\ benefits–plans|cuju\ allowance\ benefits–package|cuju\ allowance\ benefits–packages|cuju\ allowance\ benefits—program|cuju\ allowance\ benefits—programs|cuju\ allowance\ benefits—plan|cuju\ allowance\ benefits—plans|cuju\ allowance\ benefits—package|cuju\ allowance\ benefits—packages|cuju\ allowance\ benefit—plans|cuju\ allowance\ benefit—packages|cuju\ allowance\ benefit\-perk|cuju\ allowance\ benefit\-perks|cuju\ allowance\ benefits\-perk|cuju\ allowance\ benefit\-scheme|cuju\ allowance\ benefit\-schemes|cuju\ allowance\ benefit\-option|cuju\ allowance\ benefit\-options|cuju\ allowance\ benefit\-policy|cuju\ allowance\ benefit\-policies|cuju\ allowance\ benefit\-entitlement|cuju\ allowance\ benefit\-reimbursement|cuju\ allowance\ benefit\-stipend|cuju\ allowance\ benefit\-allowance|a\ cuju\ allowance\ benefit\ plan|a\ cuju\ allowance\ benefit\ plans|a\ cuju\ allowance\ benefit\ package|a\ cuju\ allowance\ benefit\ packages|a\ cuju\ allowance\ benefits\ plan|a\ cuju\ allowance\ benefits\ package|a\ cuju\ allowance\ benefit\ perk|a\ cuju\ allowance\ benefit\ scheme|a\ cuju\ allowance\ benefit\ policy|the\ cuju\ allowance\ benefit\ plan|the\ cuju\ allowance\ benefit\ package|the\ cuju\ allowance\ benefits\ plan|the\ cuju\ allowance\ benefits\ package|the\ cuju\ allowance\ benefit\ perk|the\ cuju\ allowance\ benefit\ scheme|cuju\ allowance\ benefit\ today|cuju\ allowance\ benefits\ today|cuju\ allowance\ benefit\ now|cuju\ allowance\ benefits\ now|cuju\ allowance\ benefit\ plan\ today|cuju\ allowance\ benefit\ program\ today|cuju\ allowance\ benefit\ of\ \$400|cuju\ allowance\ benefits\ of\ \$400|cuju\ allowance\ benefit\ worth\ \$400|cuju\ allowance\ benefits\ worth\ \$400|cuju\ allowance\ benefit\ up\ to\ \$400|cuju\ allowance\ benefits\ up\ to\ \$400|cuju\ allowance\ benefit\ of\ \$600|cuju\ allowance\ benefits\ of\ \$600|cuju\ allowance\ benefit\ worth\ \$600|cuju\ allowance\ benefits\ worth\ \$600|cuju\ allowance\ benefit\ up\ to\ \$600|cuju\ allowance\ benefits\ up\ to\ \$600|cuju\ allowance\ benefit\ of\ \$800|cuju\ allowance\ benefits\ of\ \$800|cuju\ allowance\ benefit\ worth\ \$800|cuju\ allowance\ benefits\ worth\ \$800|cuju\ allowance\ benefit\ up\ to\ \$800|cuju\ allowance\ benefits\ up\ to\ \$800|cuju\ allowance\ benefit\ for\ dads|cuju\ allowance\ benefits\ for\ dads|cuju\ allowance\ benefit\ for\ fathers|cuju\ allowance\ benefits\ for\ fathers|cuju\ allowance\ benefits\ for\ parents|cuju\ allowance\ benefit\ for\ crew|cuju\ allowance\ benefits\ for\ crew|cuju\ allowance\ benefit\ for\ aides|cuju\ allowance\ benefits\ for\ aides|cuju\ allowance\ benefit\ for\ temps|cuju\ allowance\ benefits\ for\ temps|cuju\ allowance\ benefit\ for\ helpers|cuju\ allowance\ benefits\ for\ helpers|cuju\ allowance\ benefit\ for\ apprentices|cuju\ allowance\ benefits\ for\ apprentices|cuju\ allowance\ benefit\ for\ applicants|cuju\ allowance\ benefits\ for\ applicants|cuju\ allowance\ benefit\ for\ candidates|cuju\ allowance\ benefits\ for\ candidates|cuju\ allowance\ benefit\ for\ executives|cuju\ allowance\ benefits\ for\ executives|cuju\ allowance\ benefit\ bonus|cuju\ allowance\ benefits\ bonus|cuju\ allowance\ benefit\ grant|cuju\ allowance\ benefits\ grant|cuju\ allowance\ benefit\ points|cuju\ allowance\ benefits\ points|cuju\ allowance\ benefit\ reward|cuju\ allowance\ benefits\ reward|cuju\ allowance\ benefit\ coverage|cuju\ allowance\ benefits\ coverage|cuju\ allowance\ benefit\ fund|cuju\ allowance\ benefits\ fund|cuju\ allowance\ benefit\ support|cuju\ allowance\ benefits\ support|additional\ cuju\ allowance\ benefit|additional\ cuju\ allowance\ benefits|extra\ cuju\ allowance\ benefit|extra\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ \$400|cuju\ allowance\ benefits\ \$400|cuju\ allowance\ benefit\ \$600|cuju\ allowance\ benefits\ \$600|cuju\ allowance\ benefit\ \$800|cuju\ allowance\ benefits\ \$800|cuju\ allowance\ benefit\ \$900|cuju\ allowance\ benefits\ \$900|cuju\ allowance\ benefit\ of\ \$900|cuju\ allowance\ benefits\ of\ \$900|cuju\ allowance\ benefit\ worth\ \$900|cuju\ allowance\ benefits\ worth\ \$900|cuju\ allowance\ benefit\ up\ to\ \$900|cuju\ allowance\ benefits\ up\ to\ \$900|cuju\ allowance\ benefit\ for\ moms|cuju\ allowance\ benefits\ for\ moms|cuju\ allowance\ benefit\ for\ mothers|cuju\ allowance\ benefits\ for\ mothers|cuju\ allowance\ benefit\ for\ kids|cuju\ allowance\ benefits\ for\ kids|cuju\ allowance\ benefit\ for\ children|cuju\ allowance\ benefits\ for\ children|cuju\ allowance\ benefit\ for\ seniors|cuju\ allowance\ benefits\ for\ seniors|cuju\ allowance\ benefit\ for\ retirees|cuju\ allowance\ benefits\ for\ retirees|cuju\ allowance\ benefit\ for\ veterans|cuju\ allowance\ benefits\ for\ veterans|cuju\ allowance\ benefit\ for\ spouses|cuju\ allowance\ benefits\ for\ spouses|cuju\ allowance\ benefit\ for\ partners|cuju\ allowance\ benefits\ for\ partners|cuju\ allowance\ benefit\ for\ families|cuju\ allowance\ benefits\ for\ families|cuju\ allowance\ benefit\ for\ dependents|cuju\ allowance\ benefits\ for\ dependents|cuju\ allowance\ benefit\ card|cuju\ allowance\ benefits\ card|cuju\ allowance\ benefit\ pass|cuju\ allowance\ benefits\ pass|cuju\ allowance\ benefit\ access|cuju\ allowance\ benefits\ access|cuju\ allowance\ benefit\ entry|cuju\ allowance\ benefits\ entry|cuju\ allowance\ benefit\ \$1000|cuju\ allowance\ benefits\ \$1000|cuju\ allowance\ benefit\ worth\ \$1000|cuju\ allowance\ benefits\ worth\ \$1000|cuju\ allowance\ benefit\ up\ to\ \$1000|cuju\ allowance\ benefits\ up\ to\ \$1000|cuju\ allowance\ benefit\ \$125|cuju\ allowance\ benefits\ \$125|cuju\ allowance\ benefit\ \$175|cuju\ allowance\ benefits\ \$175|cuju\ allowance\ benefit\ for\ grandparents|cuju\ allowance\ benefits\ for\ grandparents|cuju\ allowance\ benefit\ for\ toddlers|cuju\ allowance\ benefits\ for\ toddlers|cuju\ allowance\ benefit\ for\ infants|cuju\ allowance\ benefits\ for\ infants|cuju\ allowance\ benefit\ for\ babies|cuju\ allowance\ benefits\ for\ babies|cuju\ allowance\ benefit\ for\ teens|cuju\ allowance\ benefits\ for\ teens|cuju\ allowance\ benefit\ for\ teenagers|cuju\ allowance\ benefits\ for\ teenagers|cuju\ allowance\ benefit\ for\ adults|cuju\ allowance\ benefits\ for\ adults|cuju\ allowance\ benefit\ for\ women|cuju\ allowance\ benefits\ for\ women|cuju\ allowance\ benefit\ for\ men|cuju\ allowance\ benefits\ for\ men|cuju\ allowance\ benefit\ for\ girls|cuju\ allowance\ benefits\ for\ girls|cuju\ allowance\ benefit\ for\ boys|cuju\ allowance\ benefits\ for\ boys|cuju\ allowance\ benefit\ ticket|cuju\ allowance\ benefits\ ticket|cuju\ allowance\ benefits\ voucher|cuju\ allowance\ benefit\ membership|cuju\ allowance\ benefits\ membership|cuju\ allowance\ benefit\ subscription|cuju\ allowance\ benefits\ subscription|cuju\ allowance\ benefit\ \$1500|cuju\ allowance\ benefits\ \$1500|cuju\ allowance\ benefit\ worth\ \$1500|cuju\ allowance\ benefits\ worth\ \$1500|cuju\ allowance\ benefit\ up\ to\ \$1500|cuju\ allowance\ benefits\ up\ to\ \$1500|cuju\ allowance\ benefit\ \$225|cuju\ allowance\ benefits\ \$225|cuju\ allowance\ benefit\ \$275|cuju\ allowance\ benefits\ \$275|cuju\ allowance\ benefit\ is\ included|cuju\ allowance\ benefits\ are\ included|cuju\ allowance\ benefit\ is\ provided|cuju\ allowance\ benefits\ are\ provided|cuju\ allowance\ benefit\ \-\ included|cuju\ allowance\ benefits\ \-\ included|cuju\ allowance\ benefit\ \-\ provided|cuju\ allowance\ benefits\ \-\ provided|a\ monthly\ cuju\ allowance\ benefit|a\ monthly\ cuju\ allowance\ benefits|the\ monthly\ cuju\ allowance\ benefit|cuju\ allowance\ benefit\ per\ month|cuju\ allowance\ benefits\ per\ month|cuju\ allowance\ benefit\ per\ year|cuju\ allowance\ benefits\ per\ year|cuju\ allowance\ benefit\ \(worth\ \$100\)|cuju\ allowance\ benefits\ \(worth\ \$100\)|cuju\ allowance\ benefit\ \&\ more|cuju\ allowance\ benefits\ \&\ more|cuju\ allowance\ benefit\ from\ day\ one|cuju\ allowance\ benefits\ from\ day\ one|cuju\ allowance\ benefit\ for\ every\ employee|cuju\ allowance\ benefits\ for\ every\ employee|cuju\ allowance\ benefit\ for\ each\ employee|cuju\ allowance\ benefits\ for\ each\ employee|cuju\ allowance\ benefit\ for\ every\ worker|cuju\ allowance\ benefits\ for\ every\ worker|cuju\ allowance\ benefit\ for\ each\ worker|cuju\ allowance\ benefits\ for\ each\ worker|cuju\ allowance\ benefit\ for\ employee|cuju\ allowance\ benefits\ for\ employee|cuju\ allowance\ benefit\ for\ worker|cuju\ allowance\ benefits\ for\ worker|cuju\ allowance\ benefit\ for\ all\ the\ staff|cuju\ allowance\ benefits\ for\ all\ the\ staff|cuju\ allowance\ benefit\ for\ all\ the\ employees|cuju\ allowance\ benefits\ for\ all\ the\ employees|cuju\ allowance\ benefit\ perks|cuju\ allowance\ benefits\ perks|cuju\ allowance\ benefit\ weekly|cuju\ allowance\ benefits\ weekly|cuju\ allowance\ benefit\ \$700|cuju\ allowance\ benefits\ \$700|cuju\ allowance\ benefit\ \$500|cuju\ allowance\ benefits\ \$500|cuju\ allowance\ benefit\ worth\ \$950|cuju\ allowance\ benefits\ worth\ \$950|cuju\ allowance\ benefit\ worth\ \$700|cuju\ allowance\ benefits\ worth\ \$700|cuju\ allowance\ benefit\ up\ to\ \$700|cuju\ allowance\ benefits\ up\ to\ \$700|cuju\ allowance\ benefit\ for\ sons|cuju\ allowance\ benefits\ for\ sons|cuju\ allowance\ benefit\ for\ daughters|cuju\ allowance\ benefits\ for\ daughters|cuju\ allowance\ benefit\ for\ siblings|cuju\ allowance\ benefits\ for\ siblings|cuju\ allowance\ benefit\ for\ brothers|cuju\ allowance\ benefits\ for\ brothers|cuju\ allowance\ benefit\ for\ sisters|cuju\ allowance\ benefits\ for\ sisters|cuju\ allowance\ benefit\ for\ husbands|cuju\ allowance\ benefits\ for\ husbands|cuju\ allowance\ benefit\ for\ wives|cuju\ allowance\ benefits\ for\ wives|cuju\ allowance\ benefit\ for\ grandchildren|cuju\ allowance\ benefits\ for\ grandchildren|cuju\ allowance\ benefit\ for\ nieces|cuju\ allowance\ benefits\ for\ nieces|cuju\ allowance\ benefit\ for\ nephews|cuju\ allowance\ benefits\ for\ nephews|cuju\ allowance\ benefit\ for\ uncles|cuju\ allowance\ benefits\ for\ uncles|cuju\ allowance\ benefit\ for\ aunts|cuju\ allowance\ benefits\ for\ aunts|cuju\ allowance\ benefit\ for\ cousins|cuju\ allowance\ benefits\ for\ cousins|cuju\ allowance\ benefit\ wallet|cuju\ allowance\ benefits\ wallet|cuju\ allowance\ benefit\ gift|cuju\ allowance\ benefits\ gift|cuju\ allowance\ benefit\ coupon|cuju\ allowance\ benefits\ coupon|cuju\ allowance\ benefit\ deal|cuju\ allowance\ benefits\ deal|cuju\ allowance\ benefit\ credit\ card|cuju\ allowance\ benefits\ credit\ card|cuju\ allowance\ benefit\ gift\ card|cuju\ allowance\ benefits\ gift\ card|cuju\ allowance\ benefit\ \$2000|cuju\ allowance\ benefits\ \$2000|cuju\ allowance\ benefit\ worth\ \$2000|cuju\ allowance\ benefits\ worth\ \$2000|cuju\ allowance\ benefit\ up\ to\ \$2000|cuju\ allowance\ benefits\ up\ to\ \$2000|cuju\ allowance\ benefit\ \$325|cuju\ allowance\ benefits\ \$325|cuju\ allowance\ benefit\ \$375|cuju\ allowance\ benefits\ \$375|cuju\ allowance\ benefit…|cuju\ allowance\ benefits…|cuju\ allowance\ benefit\ …|cuju\ allowance\ benefits\ …|cuju\ allowance\ benefit\-|cuju\ allowance\ benefits\-|cuju\ allowance\ benefit\ \-|cuju\ allowance\ benefits\ \-|cuju\ allowance\ benefit–|cuju\ allowance\ benefits–|cuju\ allowance\ benefit—|cuju\ allowance\ benefits—|cuju\ allowance\ benefit\ wallet\ for\ employees|cuju\ allowance\ benefits\ wallet\ for\ employees|cuju\ allowance\ benefit\ wallet\ for\ staff|cuju\ allowance\ benefits\ wallet\ for\ staff|cuju\ allowance\ benefit\ for\ in\-laws|cuju\ allowance\ benefits\ for\ in\-laws|cuju\ allowance\ benefit\ for\ stepchildren|cuju\ allowance\ benefits\ for\ stepchildren|cuju\ allowance\ benefit\ for\ stepkids|cuju\ allowance\ benefits\ for\ stepkids|cuju\ allowance\ benefit\ for\ foster\ children|cuju\ allowance\ benefits\ for\ foster\ children|cuju\ allowance\ benefit\ for\ adopted\ children|cuju\ allowance\ benefits\ for\ adopted\ children|cuju\ allowance\ benefit\ for\ godchildren|cuju\ allowance\ benefits\ for\ godchildren|cuju\ allowance\ benefit\ for\ grandsons|cuju\ allowance\ benefits\ for\ grandsons|cuju\ allowance\ benefit\ for\ granddaughters|cuju\ allowance\ benefits\ for\ granddaughters|cuju\ allowance\ benefit\ for\ great\-grandchildren|cuju\ allowance\ benefits\ for\ great\-grandchildren|cuju\ allowance\ benefit\ for\ parents\-in\-law|cuju\ allowance\ benefits\ for\ parents\-in\-law|cuju\ allowance\ benefit\ for\ mothers\-in\-law|cuju\ allowance\ benefits\ for\ mothers\-in\-law|cuju\ allowance\ benefit\ for\ fathers\-in\-law|cuju\ allowance\ benefits\ for\ fathers\-in\-law|cuju\ allowance\ benefit\ for\ sisters\-in\-law|cuju\ allowance\ benefits\ for\ sisters\-in\-law|cuju\ allowance\ benefit\ for\ brothers\-in\-law|cuju\ allowance\ benefits\ for\ brothers\-in\-law|cuju\ allowance\ benefit\ check|cuju\ allowance\ benefits\ check|cuju\ allowance\ benefit\ payout|cuju\ allowance\ benefits\ payout|cuju\ allowance\ benefit\ app|cuju\ allowance\ benefits\ app|cuju\ allowance\ benefit\ portal|cuju\ allowance\ benefits\ portal|cuju\ allowance\ benefit\ account|cuju\ allowance\ benefits\ account|cuju\ allowance\ benefit\ balance|cuju\ allowance\ benefits\ balance|cuju\ allowance\ benefit\ \$2500|cuju\ allowance\ benefits\ \$2500|cuju\ allowance\ benefit\ worth\ \$2500|cuju\ allowance\ benefits\ worth\ \$2500|cuju\ allowance\ benefit\ up\ to\ \$2500|cuju\ allowance\ benefits\ up\ to\ \$2500|cuju\ allowance\ benefit\ \$100|cuju\ allowance\ benefits\ \$100|cuju\ allowance\ benefit\ \$425|cuju\ allowance\ benefits\ \$425|cuju\ allowance\ benefit\ \$475|cuju\ allowance\ benefits\ \$475|cuju\ allowance\ benefit\ each\ month|cuju\ allowance\ benefits\ each\ month|cuju\ allowance\ benefit\ every\ month|cuju\ allowance\ benefits\ every\ month|cuju\ allowance\ benefit\ each\ year|cuju\ allowance\ benefits\ each\ year|cuju\ allowance\ benefit\ every\ year|cuju\ allowance\ benefits\ every\ year|cuju\ allowance\ benefit\ each\ week|cuju\ allowance\ benefits\ each\ week|cuju\ allowance\ benefit\ every\ week|cuju\ allowance\ benefits\ every\ week|cuju\ allowance\ benefit\ each\ day|cuju\ allowance\ benefits\ each\ day|cuju\ allowance\ benefit\ every\ day|cuju\ allowance\ benefits\ every\ day|cuju\ allowance\ benefit\ per\ week|cuju\ allowance\ benefits\ per\ week|cuju\ allowance\ benefit\ per\ day|cuju\ allowance\ benefits\ per\ day|cuju\ allowance\ benefit;|cuju\ allowance\ benefits;|cuju\ allowance\ benefit,|cuju\ allowance\ benefits,|cuju\ allowance\ benefit\ check\ for\ employees|cuju\ allowance\ benefits\ check\ for\ employees|cuju\ allowance\ benefit\ account\ for\ staff|cuju\ allowance\ benefits\ account\ for\ staff|free\ cuju\ allowance\ benefits\ for\ all\ staff|free\ cuju\ allowance\ benefit\ for\ all\ employees|free\ cuju\ allowance\ benefits\ for\ all\ employees|free\ cuju\ allowance\ benefits\ for\ team|free\ cuju\ allowance\ benefit\ for\ volunteers|free\ cuju\ allowance\ benefits\ for\ volunteers|free\ cuju\ allowance\ benefit\ for\ workers|free\ cuju\ allowance\ benefits\ for\ workers|free\ cuju\ allowance\ benefit\ for\ everyone|free\ cuju\ allowance\ benefits\ for\ everyone|free\ cuju\ allowance\ benefit\ for\ team\ members|free\ cuju\ allowance\ benefits\ for\ team\ members|free\ cuju\ allowance\ benefit\ for\ colleagues|free\ cuju\ allowance\ benefits\ for\ colleagues|includes\ cuju\ allowance\ benefit\ for\ staff|includes\ cuju\ allowance\ benefits\ for\ staff|includes\ cuju\ allowance\ benefit\ for\ employees|includes\ cuju\ allowance\ benefits\ for\ employees|includes\ cuju\ allowance\ benefit\ for\ all\ staff|includes\ cuju\ allowance\ benefits\ for\ all\ staff|includes\ cuju\ allowance\ benefit\ for\ all\ employees|includes\ cuju\ allowance\ benefits\ for\ all\ employees|includes\ cuju\ allowance\ benefit\ for\ team|includes\ cuju\ allowance\ benefits\ for\ team|includes\ cuju\ allowance\ benefit\ for\ volunteers|includes\ cuju\ allowance\ benefits\ for\ volunteers|includes\ cuju\ allowance\ benefit\ for\ workers|includes\ cuju\ allowance\ benefits\ for\ workers|includes\ cuju\ allowance\ benefit\ for\ everyone|includes\ cuju\ allowance\ benefits\ for\ everyone|includes\ cuju\ allowance\ benefit\ for\ team\ members|includes\ cuju\ allowance\ benefits\ for\ team\ members|includes\ cuju\ allowance\ benefit\ for\ colleagues|includes\ cuju\ allowance\ benefits\ for\ colleagues|with\ cuju\ allowance\ benefit\ for\ staff|with\ cuju\ allowance\ benefits\ for\ staff|with\ cuju\ allowance\ benefit\ for\ employees|with\ cuju\ allowance\ benefits\ for\ employees|with\ cuju\ allowance\ benefit\ for\ all\ staff|with\ cuju\ allowance\ benefits\ for\ all\ staff|with\ cuju\ allowance\ benefit\ for\ all\ employees|with\ cuju\ allowance\ benefits\ for\ all\ employees|with\ cuju\ allowance\ benefit\ for\ team|with\ cuju\ allowance\ benefits\ for\ team|with\ cuju\ allowance\ benefit\ for\ volunteers|with\ cuju\ allowance\ benefits\ for\ volunteers|with\ cuju\ allowance\ benefit\ for\ workers|with\ cuju\ allowance\ benefits\ for\ workers|with\ cuju\ allowance\ benefit\ for\ everyone|with\ cuju\ allowance\ benefits\ for\ everyone|with\ cuju\ allowance\ benefit\ for\ team\ members|with\ cuju\ allowance\ benefits\ for\ team\ members|with\ cuju\ allowance\ benefit\ for\ colleagues|with\ cuju\ allowance\ benefits\ for\ colleagues|our\ cuju\ allowance\ benefits\ for\ employees|our\ cuju\ allowance\ benefit\ for\ all\ staff|our\ cuju\ allowance\ benefits\ for\ all\ staff|our\ cuju\ allowance\ benefit\ for\ all\ employees|our\ cuju\ allowance\ benefits\ for\ all\ employees|our\ cuju\ allowance\ benefits\ for\ team|our\ cuju\ allowance\ benefit\ for\ volunteers|our\ cuju\ allowance\ benefits\ for\ volunteers|our\ cuju\ allowance\ benefit\ for\ workers|our\ cuju\ allowance\ benefits\ for\ workers|our\ cuju\ allowance\ benefit\ for\ everyone|our\ cuju\ allowance\ benefits\ for\ everyone|our\ cuju\ allowance\ benefit\ for\ team\ members|our\ cuju\ allowance\ benefits\ for\ team\ members|our\ cuju\ allowance\ benefit\ for\ colleagues|our\ cuju\ allowance\ benefits\ for\ colleagues|your\ cuju\ allowance\ benefits\ for\ staff|your\ cuju\ allowance\ benefit\ for\ employees|your\ cuju\ allowance\ benefits\ for\ employees|your\ cuju\ allowance\ benefit\ for\ all\ staff|your\ cuju\ allowance\ benefits\ for\ all\ staff|your\ cuju\ allowance\ benefit\ for\ all\ employees|your\ cuju\ allowance\ benefits\ for\ all\ employees|your\ cuju\ allowance\ benefit\ for\ team|your\ cuju\ allowance\ benefits\ for\ team|your\ cuju\ allowance\ benefit\ for\ volunteers|your\ cuju\ allowance\ benefits\ for\ volunteers|your\ cuju\ allowance\ benefit\ for\ workers|your\ cuju\ allowance\ benefits\ for\ workers|your\ cuju\ allowance\ benefit\ for\ everyone|your\ cuju\ allowance\ benefits\ for\ everyone|your\ cuju\ allowance\ benefit\ for\ team\ members|your\ cuju\ allowance\ benefits\ for\ team\ members|your\ cuju\ allowance\ benefit\ for\ colleagues|your\ cuju\ allowance\ benefits\ for\ colleagues|cuju\ allowance\ benefit\ for\ widows|cuju\ allowance\ benefits\ for\ widows|cuju\ allowance\ benefit\ for\ widowers|cuju\ allowance\ benefits\ for\ widowers|cuju\ allowance\ benefit\ for\ orphans|cuju\ allowance\ benefits\ for\ orphans|cuju\ allowance\ benefit\ for\ foster\ parents|cuju\ allowance\ benefits\ for\ foster\ parents|cuju\ allowance\ benefit\ for\ single\ parents|cuju\ allowance\ benefits\ for\ single\ parents|cuju\ allowance\ benefit\ for\ new\ parents|cuju\ allowance\ benefits\ for\ new\ parents|cuju\ allowance\ benefit\ for\ expecting\ mothers|cuju\ allowance\ benefits\ for\ expecting\ mothers|cuju\ allowance\ benefit\ for\ pregnant\ women|cuju\ allowance\ benefits\ for\ pregnant\ women|cuju\ allowance\ benefit\ helpline|cuju\ allowance\ benefits\ helpline|cuju\ allowance\ benefit\ hotline|cuju\ allowance\ benefits\ hotline|cuju\ allowance\ benefit\ center|cuju\ allowance\ benefits\ center|cuju\ allowance\ benefit\ centre|cuju\ allowance\ benefits\ centre|cuju\ allowance\ benefit\ office|cuju\ allowance\ benefits\ office|cuju\ allowance\ benefit\ desk|cuju\ allowance\ benefits\ desk|cuju\ allowance\ benefit\ line|cuju\ allowance\ benefits\ line|cuju\ allowance\ benefit\ \$3000|cuju\ allowance\ benefits\ \$3000|cuju\ allowance\ benefit\ worth\ \$3000|cuju\ allowance\ benefits\ worth\ \$3000|cuju\ allowance\ benefit\ up\ to\ \$3000|cuju\ allowance\ benefits\ up\ to\ \$3000|cuju\ allowance\ benefit\ \$525|cuju\ allowance\ benefits\ \$525|cuju\ allowance\ benefit\ \$575|cuju\ allowance\ benefits\ \$575|cuju\ allowance\ benefit\ twice\ a\ month|cuju\ allowance\ benefits\ twice\ a\ month|cuju\ allowance\ benefit\ twice\ a\ year|cuju\ allowance\ benefits\ twice\ a\ year|cuju\ allowance\ benefit\ once\ a\ month|cuju\ allowance\ benefits\ once\ a\ month|cuju\ allowance\ benefit\ once\ a\ year|cuju\ allowance\ benefits\ once\ a\ year|cuju\ allowance\ benefit\.\.|cuju\ allowance\ benefits\.\.|free\ cuju\-allowance\ benefit|free\ cuju\-allowance\ benefits|includes\ cuju\-allowance\ benefit|includes\ cuju\-allowance\ benefits|with\ cuju\-allowance\ benefit|with\ cuju\-allowance\ benefits|our\ cuju\-allowance\ benefit|our\ cuju\-allowance\ benefits|your\ cuju\-allowance\ benefit|your\ cuju\-allowance\ benefits|a\ cuju\-allowance\ benefits|the\ cuju\-allowance\ benefit|monthly\ cuju\-allowance\ benefit|monthly\ cuju\-allowance\ benefits|annual\ cuju\-allowance\ benefit|annual\ cuju\-allowance\ benefits|generous\ cuju\-allowance\ benefit|generous\ cuju\-allowance\ benefits|paid\ cuju\-allowance\ benefit|paid\ cuju\-allowance\ benefits|cuju\-allowance\ benefits\ for\ employees|cuju\-allowance\ benefits\ for\ all\ staff|cuju\-allowance\ benefits\ for\ all\ employees|cuju\-allowance\ benefits\ for\ team|cuju\-allowance\ benefit\ for\ volunteers|cuju\-allowance\ benefits\ for\ volunteers|cuju\-allowance\ benefit\ for\ workers|cuju\-allowance\ benefits\ for\ workers|cuju\-allowance\ benefit\ for\ everyone|cuju\-allowance\ benefits\ for\ everyone|cuju\-allowance\ benefit\ for\ team\ members|cuju\-allowance\ benefits\ for\ team\ members|cuju\-allowance\ benefit\ for\ colleagues|cuju\-allowance\ benefits\ for\ colleagues|cuju\-allowance\ benefit\ for\ contractors|cuju\-allowance\ benefits\ for\ contractors|cuju\-allowance\ benefit\ for\ interns|cuju\-allowance\ benefits\ for\ interns|cuju\-allowance\ benefit\ package|cuju\-allowance\ benefits\ package|cuju\-allowance\ benefit\ scheme|cuju\-allowance\ benefits\ scheme|cuju\-allowance\ benefit\ policy|cuju\-allowance\ benefits\ policy|cuju\-allowance\ benefit\ perk|cuju\-allowance\ benefits\ perk|cuju\-allowance\ benefit\ options|cuju\-allowance\ benefits\ options|cuju\ allowance\ benefit\ \$3500|cuju\ allowance\ benefits\ \$3500|cuju\ allowance\ benefit\ worth\ \$3500|cuju\ allowance\ benefits\ worth\ \$3500|cuju\ allowance\ benefit\ up\ to\ \$3500|cuju\ allowance\ benefits\ up\ to\ \$3500|cuju\ allowance\ benefit\ \$625|cuju\ allowance\ benefits\ \$625|cuju\ allowance\ benefit\ \$675|cuju\ allowance\ benefits\ \$675|cuju\ allowance\ benefit\ for\ stepparents|cuju\ allowance\ benefits\ for\ stepparents|cuju\ allowance\ benefit\ for\ stepmothers|cuju\ allowance\ benefits\ for\ stepmothers|cuju\ allowance\ benefit\ for\ stepfathers|cuju\ allowance\ benefits\ for\ stepfathers|cuju\ allowance\ benefit\ for\ godparents|cuju\ allowance\ benefits\ for\ godparents|cuju\ allowance\ benefit\ for\ godmothers|cuju\ allowance\ benefits\ for\ godmothers|cuju\ allowance\ benefit\ for\ godfathers|cuju\ allowance\ benefits\ for\ godfathers|cuju\ allowance\ benefit\ for\ boyfriends|cuju\ allowance\ benefits\ for\ boyfriends|cuju\ allowance\ benefit\ for\ girlfriends|cuju\ allowance\ benefits\ for\ girlfriends|cuju\ allowance\ benefit\ marketplace|cuju\ allowance\ benefits\ marketplace|cuju\ allowance\ benefit\ store|cuju\ allowance\ benefits\ store|cuju\ allowance\ benefit\ shop|cuju\ allowance\ benefits\ shop|cuju\ allowance\ benefit\ catalog|cuju\ allowance\ benefits\ catalog|cuju\ allowance\ benefit\ catalogue|cuju\ allowance\ benefits\ catalogue|cuju\ allowance\ benefit\ directory|cuju\ allowance\ benefits\ directory|cuju\ allowance\ benefit\ guide|cuju\ allowance\ benefits\ guide|cuju\ allowance\ benefit\ handbook|cuju\ allowance\ benefits\ handbook|cuju\ allowance\ benefit\ every\ other\ month|cuju\ allowance\ benefits\ every\ other\ month|cuju\ allowance\ benefit\ every\ other\ year|cuju\ allowance\ benefits\ every\ other\ year|cuju\ allowance\ benefit\ every\ other\ week|cuju\ allowance\ benefits\ every\ other\ week|cuju\ allowance\ benefit\ twice\ weekly|cuju\ allowance\ benefits\ twice\ weekly|cuju\ allowance\ benefit\ twice\ monthly|cuju\ allowance\ benefits\ twice\ monthly|cuju\ allowance\ benefit\ twice\ yearly|cuju\ allowance\ benefits\ twice\ yearly|cuju\ allowance\ benefit\ once\ weekly|cuju\ allowance\ benefits\ once\ weekly|cuju\ allowance\ benefits\.\.\.|"cuju\ allowance\ benefit"|"cuju\ allowance\ benefits"|'cuju\ allowance\ benefit'|'cuju\ allowance\ benefits'|“cuju\ allowance\ benefit”|“cuju\ allowance\ benefits”|‘cuju\ allowance\ benefit’|‘cuju\ allowance\ benefits’|\[cuju\ allowance\ benefit\]|\[cuju\ allowance\ benefits\]|\{cuju\ allowance\ benefit\}|\{cuju\ allowance\ benefits\}|«cuju\ allowance\ benefit»|«cuju\ allowance\ benefits»|\(cuju\ allowance\ benefit|\(cuju\ allowance\ benefits|\[cuju\ allowance\ benefit|\[cuju\ allowance\ benefits|cuju​\ allowance\ benefit|cuju​\ allowance\ benefits|cuju\ allowance\ bene​fit|cuju\ allowance\ bene​fits|cuju‌\ allowance\ benefit|cuju‌\ allowance\ benefits|cuju\ allowance\ bene‌fit|cuju\ allowance\ bene‌fits|cuju‍\ allowance\ benefit|cuju‍\ allowance\ benefits|cuju\ allowance\ bene‍fit|cuju\ allowance\ bene‍fits|cuju­\ allowance\ benefit|cuju­\ allowance\ benefits|cuju\ allowance\ bene­fit|cuju\ allowance\ bene­fits|cuju⁠\ allowance\ benefit|cuju⁠\ allowance\ benefits|cuju\ allowance\ bene⁠fit|cuju\ allowance\ bene⁠fits|cuju﻿\ allowance\ benefit|cuju﻿\ allowance\ benefits|cuju\ allowance\ bene﻿fit|cuju\ allowance\ bene﻿fits|cuju\ allowance\ benefit\ \&\ perks|cuju\ allowance\ benefits\ \&\ perks|cuju\ allowance\ benefit\ \+\ perks|cuju\ allowance\ benefits\ \+\ perks|cuju\ allowance\ benefit\ \&\ benefits|cuju\ allowance\ benefits\ \&\ benefits|cuju\ allowance\ benefit\ \+\ benefits|cuju\ allowance\ benefits\ \+\ benefits|cuju\ allowance\ benefit\ \&\ extras|cuju\ allowance\ benefits\ \&\ extras|cuju\ allowance\ benefit\ \+\ extras|cuju\ allowance\ benefits\ \+\ extras|plus\ cuju\ allowance\ benefit|plus\ cuju\ allowance\ benefits|plus\ cuju\ allowance\ benefit\ program|plus\ cuju\ allowance\ benefits\ program|also\ cuju\ allowance\ benefit|also\ cuju\ allowance\ benefits|also\ cuju\ allowance\ benefit\ program|also\ cuju\ allowance\ benefits\ program|our\ cuju\ allowance\ benefit\ scheme|our\ cuju\ allowance\ benefits\ scheme|our\ cuju\ allowance\ benefit\ perk|our\ cuju\ allowance\ benefits\ perk|your\ cuju\ allowance\ benefits\ program|your\ cuju\ allowance\ benefits\ plan|your\ cuju\ allowance\ benefit\ package|your\ cuju\ allowance\ benefits\ package|your\ cuju\ allowance\ benefit\ scheme|your\ cuju\ allowance\ benefits\ scheme|your\ cuju\ allowance\ benefit\ perk|your\ cuju\ allowance\ benefits\ perk|the\ cuju\ allowance\ benefits\ program|the\ cuju\ allowance\ benefits\ scheme|the\ cuju\ allowance\ benefits\ perk|a\ cuju\ allowance\ benefits\ scheme|a\ cuju\ allowance\ benefits\ perk|free\ cuju\ allowance\ benefit\ package|free\ cuju\ allowance\ benefits\ package|free\ cuju\ allowance\ benefit\ scheme|free\ cuju\ allowance\ benefits\ scheme|free\ cuju\ allowance\ benefit\ perk|free\ cuju\ allowance\ benefits\ perk|staff\ cuju\ allowance\ benefits\ program|staff\ cuju\ allowance\ benefit\ plan|staff\ cuju\ allowance\ benefits\ plan|staff\ cuju\ allowance\ benefit\ package|staff\ cuju\ allowance\ benefits\ package|staff\ cuju\ allowance\ benefit\ scheme|staff\ cuju\ allowance\ benefits\ scheme|staff\ cuju\ allowance\ benefit\ perk|staff\ cuju\ allowance\ benefits\ perk|employee\ cuju\ allowance\ benefits\ plan|employee\ cuju\ allowance\ benefit\ package|employee\ cuju\ allowance\ benefits\ package|employee\ cuju\ allowance\ benefit\ scheme|employee\ cuju\ allowance\ benefits\ scheme|employee\ cuju\ allowance\ benefit\ perk|employee\ cuju\ allowance\ benefits\ perk|monthly\ cuju\ allowance\ benefit\ scheme|monthly\ cuju\ allowance\ benefits\ scheme|monthly\ cuju\ allowance\ benefit\ perk|monthly\ cuju\ allowance\ benefits\ perk|annual\ cuju\ allowance\ benefits\ program|annual\ cuju\ allowance\ benefits\ plan|annual\ cuju\ allowance\ benefits\ package|annual\ cuju\ allowance\ benefit\ scheme|annual\ cuju\ allowance\ benefits\ scheme|annual\ cuju\ allowance\ benefit\ perk|annual\ cuju\ allowance\ benefits\ perk|generous\ cuju\ allowance\ benefits\ plan|generous\ cuju\ allowance\ benefits\ package|generous\ cuju\ allowance\ benefit\ scheme|generous\ cuju\ allowance\ benefits\ scheme|generous\ cuju\ allowance\ benefit\ perk|generous\ cuju\ allowance\ benefits\ perk|paid\ cuju\ allowance\ benefit\ program|paid\ cuju\ allowance\ benefits\ program|paid\ cuju\ allowance\ benefit\ plan|paid\ cuju\ allowance\ benefits\ plan|paid\ cuju\ allowance\ benefit\ package|paid\ cuju\ allowance\ benefits\ package|paid\ cuju\ allowance\ benefit\ scheme|paid\ cuju\ allowance\ benefits\ scheme|paid\ cuju\ allowance\ benefit\ perk|paid\ cuju\ allowance\ benefits\ perk|includes\ cuju\ allowance\ benefits\ program|includes\ cuju\ allowance\ benefit\ plan|includes\ cuju\ allowance\ benefits\ plan|includes\ cuju\ allowance\ benefit\ package|includes\ cuju\ allowance\ benefits\ package|includes\ cuju\ allowance\ benefit\ scheme|includes\ cuju\ allowance\ benefits\ scheme|includes\ cuju\ allowance\ benefit\ perk|includes\ cuju\ allowance\ benefits\ perk|with\ cuju\ allowance\ benefit\ program|with\ cuju\ allowance\ benefits\ program|with\ cuju\ allowance\ benefit\ plan|with\ cuju\ allowance\ benefits\ plan|with\ cuju\ allowance\ benefit\ package|with\ cuju\ allowance\ benefits\ package|with\ cuju\ allowance\ benefit\ scheme|with\ cuju\ allowance\ benefits\ scheme|with\ cuju\ allowance\ benefit\ perk|with\ cuju\ allowance\ benefits\ perk|cuju\ allowance\ benefit\ for\ fiances|cuju\ allowance\ benefits\ for\ fiances|cuju\ allowance\ benefit\ for\ fiancees|cuju\ allowance\ benefits\ for\ fiancees|cuju\ allowance\ benefit\ for\ roommates|cuju\ allowance\ benefits\ for\ roommates|cuju\ allowance\ benefit\ for\ housemates|cuju\ allowance\ benefits\ for\ housemates|cuju\ allowance\ benefit\ for\ neighbors|cuju\ allowance\ benefits\ for\ neighbors|cuju\ allowance\ benefit\ for\ neighbours|cuju\ allowance\ benefits\ for\ neighbours|cuju\ allowance\ benefit\ for\ guests|cuju\ allowance\ benefits\ for\ guests|cuju\ allowance\ benefit\ for\ visitors|cuju\ allowance\ benefits\ for\ visitors|cuju\ allowance\ benefit\ lounge|cuju\ allowance\ benefits\ lounge|cuju\ allowance\ benefit\ room|cuju\ allowance\ benefits\ room|cuju\ allowance\ benefit\ space|cuju\ allowance\ benefits\ space|cuju\ allowance\ benefit\ area|cuju\ allowance\ benefits\ area|cuju\ allowance\ benefit\ zone|cuju\ allowance\ benefits\ zone|cuju\ allowance\ benefit\ corner|cuju\ allowance\ benefits\ corner|cuju\ allowance\ benefit\ hub|cuju\ allowance\ benefits\ hub|cuju\ allowance\ benefit\ club|cuju\ allowance\ benefits\ club|cuju\ allowance\ benefit\ \$4000|cuju\ allowance\ benefits\ \$4000|cuju\ allowance\ benefit\ worth\ \$4000|cuju\ allowance\ benefits\ worth\ \$4000|cuju\ allowance\ benefit\ up\ to\ \$4000|cuju\ allowance\ benefits\ up\ to\ \$4000|cuju\ allowance\ benefit\ \$725|cuju\ allowance\ benefits\ \$725|cuju\ allowance\ benefit\ \$775|cuju\ allowance\ benefits\ \$775|cuju\ allowance\ benefit\ every\ fortnight|cuju\ allowance\ benefits\ every\ fortnight|cuju\ allowance\ benefit\ fortnightly|cuju\ allowance\ benefits\ fortnightly|cuju\ allowance\ benefit\ biweekly|cuju\ allowance\ benefits\ biweekly|cuju\ allowance\ benefit\ every\ two\ weeks|cuju\ allowance\ benefits\ every\ two\ weeks|cuju\ allowance\ benefit\ every\ two\ months|cuju\ allowance\ benefits\ every\ two\ months|cuju\ allowance\ benefit\~|cuju\ allowance\ benefits\~|cuju\ allowance\ benefit\*|cuju\ allowance\ benefits\*|cuju\ allowance\ benefit\ for\ landlords|cuju\ allowance\ benefits\ for\ landlords|cuju\ allowance\ benefit\ for\ landladies|cuju\ allowance\ benefits\ for\ landladies|cuju\ allowance\ benefit\ for\ tenants|cuju\ allowance\ benefits\ for\ tenants|cuju\ allowance\ benefit\ for\ renters|cuju\ allowance\ benefits\ for\ renters|cuju\ allowance\ benefit\ for\ homeowners|cuju\ allowance\ benefits\ for\ homeowners|cuju\ allowance\ benefit\ for\ residents|cuju\ allowance\ benefits\ for\ residents|cuju\ allowance\ benefit\ for\ occupants|cuju\ allowance\ benefits\ for\ occupants|cuju\ allowance\ benefit\ for\ dwellers|cuju\ allowance\ benefits\ for\ dwellers|cuju\ allowance\ benefit\ for\ lodgers|cuju\ allowance\ benefits\ for\ lodgers|cuju\ allowance\ benefit\ for\ boarders|cuju\ allowance\ benefits\ for\ boarders|cuju\ allowance\ benefit\ arena|cuju\ allowance\ benefits\ arena|cuju\ allowance\ benefit\ stadium|cuju\ allowance\ benefits\ stadium|cuju\ allowance\ benefit\ venue|cuju\ allowance\ benefits\ venue|cuju\ allowance\ benefit\ campus|cuju\ allowance\ benefits\ campus|cuju\ allowance\ benefit\ facility|cuju\ allowance\ benefits\ facility|cuju\ allowance\ benefit\ complex|cuju\ allowance\ benefits\ complex|cuju\ allowance\ benefit\ pavilion|cuju\ allowance\ benefits\ pavilion|cuju\ allowance\ benefit\ terrace|cuju\ allowance\ benefits\ terrace|cuju\ allowance\ benefit\ balcony|cuju\ allowance\ benefits\ balcony|cuju\ allowance\ benefit\ deck|cuju\ allowance\ benefits\ deck|cuju\ allowance\ benefit\ patio|cuju\ allowance\ benefits\ patio|cuju\ allowance\ benefit\ \$4500|cuju\ allowance\ benefits\ \$4500|cuju\ allowance\ benefit\ worth\ \$4500|cuju\ allowance\ benefits\ worth\ \$4500|cuju\ allowance\ benefit\ up\ to\ \$4500|cuju\ allowance\ benefits\ up\ to\ \$4500|cuju\ allowance\ benefit\ \$825|cuju\ allowance\ benefits\ \$825|cuju\ allowance\ benefit\ \$875|cuju\ allowance\ benefits\ \$875|cuju\ allowance\ benefit\ each\ quarter|cuju\ allowance\ benefits\ each\ quarter|cuju\ allowance\ benefit\ per\ quarter|cuju\ allowance\ benefits\ per\ quarter|cuju\ allowance\ benefit\ every\ semester|cuju\ allowance\ benefits\ every\ semester|cuju\ allowance\ benefit\ each\ semester|cuju\ allowance\ benefits\ each\ semester|cuju\ allowance\ benefit\ per\ semester|cuju\ allowance\ benefits\ per\ semester|cuju\ allowance\ benefit\ every\ trimester|cuju\ allowance\ benefits\ every\ trimester|cuju\ allowance\ benefit\^|cuju\ allowance\ benefits\^|cuju\ allowance\ benefit\#|cuju\ allowance\ benefits\#|cuju\ allowance\ benefit@|cuju\ allowance\ benefits@|•cuju\ allowance\ benefit|•cuju\ allowance\ benefits|\*\ cuju\ allowance\ benefit|\*\ cuju\ allowance\ benefits|>\ cuju\ allowance\ benefit|>\ cuju\ allowance\ benefits|—\ cuju\ allowance\ benefit|—\ cuju\ allowance\ benefits|–\ cuju\ allowance\ benefit|–\ cuju\ allowance\ benefits|enjoy\ cuju\ allowance\ benefit|enjoy\ cuju\ allowance\ benefits|enjoy\ cuju\ allowance\ benefit\ program|enjoy\ cuju\ allowance\ benefits\ program|get\ cuju\ allowance\ benefit|get\ cuju\ allowance\ benefits|get\ cuju\ allowance\ benefit\ program|get\ cuju\ allowance\ benefits\ program|receive\ cuju\ allowance\ benefit|receive\ cuju\ allowance\ benefits|receive\ cuju\ allowance\ benefit\ program|receive\ cuju\ allowance\ benefits\ program|offering\ cuju\ allowance\ benefit|offering\ cuju\ allowance\ benefits|offering\ cuju\ allowance\ benefit\ program|offering\ cuju\ allowance\ benefits\ program|providing\ cuju\ allowance\ benefit|providing\ cuju\ allowance\ benefits|providing\ cuju\ allowance\ benefit\ program|providing\ cuju\ allowance\ benefits\ program|featuring\ cuju\ allowance\ benefit|featuring\ cuju\ allowance\ benefits|featuring\ cuju\ allowance\ benefit\ program|featuring\ cuju\ allowance\ benefits\ program|cuju\ allowance\ benefit\ \&\ rewards|cuju\ allowance\ benefits\ \&\ rewards|cuju\ allowance\ benefit\ \+\ rewards|cuju\ allowance\ benefits\ \+\ rewards|cuju\ allowance\ benefit\ \&\ savings|cuju\ allowance\ benefits\ \&\ savings|cuju\ allowance\ benefit\ \+\ savings|cuju\ allowance\ benefits\ \+\ savings|cuju\ allowance\ benefit\ \&\ discounts|cuju\ allowance\ benefits\ \&\ discounts|cuju\ allowance\ benefit\ \+\ discounts|cuju\ allowance\ benefits\ \+\ discounts|‹cuju\ allowance\ benefit›|‹cuju\ allowance\ benefits›|„cuju\ allowance\ benefit“|„cuju\ allowance\ benefits“|〈cuju\ allowance\ benefit〉|〈cuju\ allowance\ benefits〉|​cuju\ allowance\ benefit|​cuju\ allowance\ benefits|cuju\ allowance\ benefit​|cuju\ allowance\ benefits​|⁠cuju\ allowance\ benefit|⁠cuju\ allowance\ benefits|cuju\ allowance\ benefit⁠|cuju\ allowance\ benefits⁠|﻿cuju\ allowance\ benefit|﻿cuju\ allowance\ benefits|cuju\ allowance\ benefit﻿|cuju\ allowance\ benefits﻿|great\ cuju\ allowance\ benefit|great\ cuju\ allowance\ benefits|great\ cuju\ allowance\ benefit\ program|discounted\ cuju\ allowance\ benefit|discounted\ cuju\ allowance\ benefits|discounted\ cuju\ allowance\ benefit\ program|employer\-paid\ cuju\ allowance\ benefit|employer\-paid\ cuju\ allowance\ benefits|employer\-paid\ cuju\ allowance\ benefit\ program|company\-paid\ cuju\ allowance\ benefit|company\-paid\ cuju\ allowance\ benefits|company\-paid\ cuju\ allowance\ benefit\ program|exclusive\ cuju\ allowance\ benefit|exclusive\ cuju\ allowance\ benefits|exclusive\ cuju\ allowance\ benefit\ program|premium\ cuju\ allowance\ benefit|premium\ cuju\ allowance\ benefits|premium\ cuju\ allowance\ benefit\ program|cuju\ allowance\ benefit\ after\ probation|cuju\ allowance\ benefits\ after\ probation|cuju\ allowance\ benefit\ for\ part\-time\ employees|cuju\ allowance\ benefits\ for\ part\-time\ employees|cuju\ allowance\ benefit\ for\ full\-time\ employees|cuju\ allowance\ benefits\ for\ full\-time\ employees|cuju\ allowance\ benefit\?\?|cuju\ allowance\ benefits\?\?|cuju\ allowance\ benefits!\?|cuju\ allowance\ benefit\ for\ customers|cuju\ allowance\ benefits\ for\ customers|cuju\ allowance\ benefit\ for\ clients|cuju\ allowance\ benefits\ for\ clients|cuju\ allowance\ benefits\ for\ members|cuju\ allowance\ benefit\ for\ subscribers|cuju\ allowance\ benefits\ for\ subscribers|cuju\ allowance\ benefit\ for\ patrons|cuju\ allowance\ benefits\ for\ patrons|cuju\ allowance\ benefit\ for\ shoppers|cuju\ allowance\ benefits\ for\ shoppers|cuju\ allowance\ benefit\ for\ buyers|cuju\ allowance\ benefits\ for\ buyers|cuju\ allowance\ benefit\ for\ users|cuju\ allowance\ benefits\ for\ users|cuju\ allowance\ benefit\ studio|cuju\ allowance\ benefits\ studio|cuju\ allowance\ benefit\ gymnasium|cuju\ allowance\ benefits\ gymnasium|cuju\ allowance\ benefit\ courtyard|cuju\ allowance\ benefits\ courtyard|cuju\ allowance\ benefit\ garden|cuju\ allowance\ benefits\ garden|cuju\ allowance\ benefit\ rooftop|cuju\ allowance\ benefits\ rooftop|cuju\ allowance\ benefit\ clubhouse|cuju\ allowance\ benefits\ clubhouse|cuju\ allowance\ benefit\ lodge|cuju\ allowance\ benefits\ lodge|cuju\ allowance\ benefit\ resort|cuju\ allowance\ benefits\ resort|cuju\ allowance\ benefit\ \$5000|cuju\ allowance\ benefits\ \$5000|cuju\ allowance\ benefit\ worth\ \$5000|cuju\ allowance\ benefits\ worth\ \$5000|cuju\ allowance\ benefit\ up\ to\ \$5000|cuju\ allowance\ benefits\ up\ to\ \$5000|cuju\ allowance\ benefit\ \$925|cuju\ allowance\ benefits\ \$925|cuju\ allowance\ benefit\ \$975|cuju\ allowance\ benefits\ \$975|cuju\ allowance\ benefit\ per\ annum|cuju\ allowance\ benefits\ per\ annum|cuju\ allowance\ benefit\ each\ trimester|cuju\ allowance\ benefits\ each\ trimester|cuju\ allowance\ benefit\ per\ trimester|cuju\ allowance\ benefits\ per\ trimester|cuju\ allowance\ benefit\ every\ academic\ year|cuju\ allowance\ benefits\ every\ academic\ year|cuju\ allowance\ benefit\ each\ academic\ year|cuju\ allowance\ benefits\ each\ academic\ year|claim\ cuju\ allowance\ benefit|claim\ cuju\ allowance\ benefits|redeem\ cuju\ allowance\ benefit|redeem\ cuju\ allowance\ benefits|unlock\ cuju\ allowance\ benefit|unlock\ cuju\ allowance\ benefits|access\ cuju\ allowance\ benefit|access\ cuju\ allowance\ benefits|explore\ cuju\ allowance\ benefit|explore\ cuju\ allowance\ benefits|discover\ cuju\ allowance\ benefit|discover\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ \&\ bonuses|cuju\ allowance\ benefits\ \&\ bonuses|cuju\ allowance\ benefit\ \+\ bonuses|cuju\ allowance\ benefits\ \+\ bonuses|cuju\ allowance\ benefit\ \&\ offers|cuju\ allowance\ benefits\ \&\ offers|cuju\ allowance\ benefit\ \+\ offers|cuju\ allowance\ benefits\ \+\ offers|cuju\ allowance\ benefit\ \&\ deals|cuju\ allowance\ benefits\ \&\ deals|cuju\ allowance\ benefit\ \+\ deals|cuju\ allowance\ benefits\ \+\ deals|《cuju\ allowance\ benefit》|《cuju\ allowance\ benefits》|「cuju\ allowance\ benefit」|「cuju\ allowance\ benefits」|【cuju\ allowance\ benefit】|【cuju\ allowance\ benefits】|cuju\ allowance\ benefit%|cuju\ allowance\ benefits%|amazing\ cuju\ allowance\ benefit|amazing\ cuju\ allowance\ benefits|amazing\ cuju\ allowance\ benefit\ program|wonderful\ cuju\ allowance\ benefit|wonderful\ cuju\ allowance\ benefits|wonderful\ cuju\ allowance\ benefit\ program|outstanding\ cuju\ allowance\ benefit|outstanding\ cuju\ allowance\ benefits|outstanding\ cuju\ allowance\ benefit\ program|exceptional\ cuju\ allowance\ benefit|exceptional\ cuju\ allowance\ benefits|exceptional\ cuju\ allowance\ benefit\ program|special\ cuju\ allowance\ benefit|special\ cuju\ allowance\ benefits|special\ cuju\ allowance\ benefit\ program|unique\ cuju\ allowance\ benefit|unique\ cuju\ allowance\ benefits|unique\ cuju\ allowance\ benefit\ program|\$200\ cuju\ allowance\ benefit|\$200\ cuju\ allowance\ benefits|\$500\ cuju\ allowance\ benefit|\$500\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ up\ to\ \$500|cuju\ allowance\ benefits\ up\ to\ \$500|cuju\ allowance\ benefit\ on\ fridays|cuju\ allowance\ benefits\ on\ fridays|cuju\ allowance\ benefit\ on\ weekends|cuju\ allowance\ benefits\ on\ weekends|cuju\ allowance\ benefit\ every\ friday|cuju\ allowance\ benefit\ each\ friday|cuju\ allowance\ benefit\ for\ athletes|cuju\ allowance\ benefits\ for\ athletes|cuju\ allowance\ benefit\ for\ players|cuju\ allowance\ benefits\ for\ players|cuju\ allowance\ benefit\ for\ coaches|cuju\ allowance\ benefits\ for\ coaches|cuju\ allowance\ benefit\ for\ referees|cuju\ allowance\ benefits\ for\ referees|cuju\ allowance\ benefit\ for\ spectators|cuju\ allowance\ benefits\ for\ spectators|cuju\ allowance\ benefit\ for\ fans|cuju\ allowance\ benefits\ for\ fans|cuju\ allowance\ benefit\ for\ supporters|cuju\ allowance\ benefits\ for\ supporters|cuju\ allowance\ benefit\ field|cuju\ allowance\ benefits\ field|cuju\ allowance\ benefit\ court|cuju\ allowance\ benefits\ court|cuju\ allowance\ benefit\ pitch|cuju\ allowance\ benefits\ pitch|cuju\ allowance\ benefit\ rink|cuju\ allowance\ benefits\ rink|cuju\ allowance\ benefit\ pool|cuju\ allowance\ benefits\ pool|cuju\ allowance\ benefit\ track|cuju\ allowance\ benefits\ track|cuju\ allowance\ benefit\ trail|cuju\ allowance\ benefits\ trail|cuju\ allowance\ benefit\ beach|cuju\ allowance\ benefits\ beach|cuju\ allowance\ benefit\ \$5500|cuju\ allowance\ benefits\ \$5500|cuju\ allowance\ benefit\ worth\ \$5500|cuju\ allowance\ benefits\ worth\ \$5500|cuju\ allowance\ benefit\ up\ to\ \$5500|cuju\ allowance\ benefits\ up\ to\ \$5500|cuju\ allowance\ benefit\ \$1025|cuju\ allowance\ benefits\ \$1025|cuju\ allowance\ benefit\ \$1075|cuju\ allowance\ benefits\ \$1075|cuju\ allowance\ benefit\ each\ season|cuju\ allowance\ benefits\ each\ season|cuju\ allowance\ benefit\ per\ season|cuju\ allowance\ benefits\ per\ season|cuju\ allowance\ benefit\ every\ term|cuju\ allowance\ benefits\ every\ term|cuju\ allowance\ benefit\ each\ term|cuju\ allowance\ benefits\ each\ term|cuju\ allowance\ benefit\ per\ term|cuju\ allowance\ benefits\ per\ term|join\ cuju\ allowance\ benefit|join\ cuju\ allowance\ benefits|try\ cuju\ allowance\ benefit|try\ cuju\ allowance\ benefits|book\ cuju\ allowance\ benefit|book\ cuju\ allowance\ benefits|reserve\ cuju\ allowance\ benefit|reserve\ cuju\ allowance\ benefits|schedule\ cuju\ allowance\ benefit|schedule\ cuju\ allowance\ benefits|attend\ cuju\ allowance\ benefit|attend\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ \&\ prizes|cuju\ allowance\ benefits\ \&\ prizes|cuju\ allowance\ benefit\ \+\ prizes|cuju\ allowance\ benefits\ \+\ prizes|cuju\ allowance\ benefit\ \&\ gifts|cuju\ allowance\ benefits\ \&\ gifts|cuju\ allowance\ benefit\ \+\ gifts|cuju\ allowance\ benefits\ \+\ gifts|cuju\ allowance\ benefit\ \&\ treats|cuju\ allowance\ benefits\ \&\ treats|cuju\ allowance\ benefit\ \+\ treats|cuju\ allowance\ benefits\ \+\ treats|〔cuju\ allowance\ benefit〕|〔cuju\ allowance\ benefits〕|『cuju\ allowance\ benefit』|『cuju\ allowance\ benefits』|cuju\ allowance\ benefit_|cuju\ allowance\ benefits_|cuju\ allowance\ benefit>|cuju\ allowance\ benefits>|our\ weekly\ cuju\ allowance\ benefit|our\ weekly\ cuju\ allowance\ benefits|our\ monthly\ cuju\ allowance\ benefit|our\ monthly\ cuju\ allowance\ benefits|cuju\ allowance\ benefits\ of\ \$75|weekly\ cuju\ allowance\ benefits\ package|cuju\ allowance\ benefit\ for\ casual\ staff|cuju\ allowance\ benefits\ for\ casual\ staff|cuju\ allowance\ benefit\ for\ agency\ staff|cuju\ allowance\ benefits\ for\ agency\ staff|cuju\ allowance\ benefit\ for\ associates|cuju\ allowance\ benefits\ for\ associates|cuju\ allowance\ benefit\ for\ consultants|cuju\ allowance\ benefits\ for\ consultants|cuju\ allowance\ benefit\ for\ bar\ staff|cuju\ allowance\ benefits\ for\ bar\ staff|cuju\ allowance\ benefit\ for\ leadership|cuju\ allowance\ benefits\ for\ leadership|cuju\ allowance\ benefit\ for\ supervisors|cuju\ allowance\ benefits\ for\ supervisors|cuju\ allowance\ benefit\ of\ 200\ dollars|cuju\ allowance\ benefits\ of\ 200\ dollars|cuju\ allowance\ benefit\ for\ employees\ only|cuju\ allowance\ benefits\ for\ employees\ only|cuju\ allowance\ benefit\ up\ to\ \$50|cuju\ allowance\ benefits\ up\ to\ \$50|cuju\ allowance\ benefit\ \$50|cuju\ allowance\ benefits\ \$50|cuju\ allowance\ benefit\ \-\ free|cuju\ allowance\ benefits\ \-\ free|cuju\ allowance\ benefit\ starting\ now|cuju\ allowance\ benefits\ starting\ now|unlimited\ cuju\ allowance\ benefit|unlimited\ cuju\ allowance\ benefits|unlimited\ cuju\ allowance\ benefit\ program|full\ cuju\ allowance\ benefit|full\ cuju\ allowance\ benefits|full\ cuju\ allowance\ benefit\ program|comprehensive\ cuju\ allowance\ benefit|comprehensive\ cuju\ allowance\ benefits|comprehensive\ cuju\ allowance\ benefit\ program|onsite\ cuju\ allowance\ benefit|onsite\ cuju\ allowance\ benefits|onsite\ cuju\ allowance\ benefit\ program|on\-site\ cuju\ allowance\ benefit|on\-site\ cuju\ allowance\ benefits|on\-site\ cuju\ allowance\ benefit\ program|cuju\ allowance\ benefit\ programme|cuju\ allowance\ benefits\ programme|cuju\ allowance\ benefit\ programmes|cuju\ allowance\ benefit\ \(annual\)|cuju\ allowance\ benefits\ \(annual\)|cuju\ allowance\ benefit\ covered|cuju\ allowance\ benefits\ covered|cuju\ allowance\ benefit\ upon\ joining|cuju\ allowance\ benefits\ upon\ joining|cuju\ allowance\ benefit\ on\ joining|cuju\ allowance\ benefit\ when\ you\ join|cuju\ allowance\ benefit\ program:|cuju\ allowance\ benefit\ program\?|cuju\ allowance\ benefits\ program:|\*\*cuju\ allowance\ benefit\ program\*\*|\*cuju\ allowance\ benefit\ program\*|cuju\ allowance\ benefit\ deals|cuju\ allowance\ benefit\ offers|cuju\ allowance\ benefits\ deals|cuju\ allowance\ benefits\ offers|cuju\ allowance\ benefit\ included\?|cuju\ allowance\ benefits\ included\?|cuju\ allowance\ benefit\ guaranteed|cuju\ allowance\ benefits\ guaranteed|cuju\ allowance\ benefit\ on\ us|cuju\ allowance\ benefits\ on\ us|cuju\ allowance\ benefit\ too|cuju\ allowance\ benefits\ too|cuju\ allowance\ benefit\ in\ pay|cuju\ allowance\ benefits\ in\ pay|cuju\ allowance\ benefit\ \(level\ 2\)|cuju\ allowance\ benefits\ \(level\ 2\)|cuju\ allowance\ benefit\ level\ 2|cuju\ allowance\ benefits\ level\ 2|cuju\ allowance\ benefit\ \(level\ 3\)|cuju\ allowance\ benefit\ level\ 3|cuju\ allowance\ benefit\ \(optional\)|cuju\ allowance\ benefits\ \(optional\)|cuju\ allowance\ benefit\ \(voluntary\)|cuju\ allowance\ benefits\ \(voluntary\)|cuju\ allowance\ benefit\ \(elective\)|cuju\ allowance\ benefits\ \(elective\)|cuju\ allowance\ benefit\ \(extra\)|cuju\ allowance\ benefits\ \(extra\)|cuju\ allowance\ benefit\ \(bonus\)|cuju\ allowance\ benefits\ \(bonus\)|cuju\ allowance\ benefit\ \(additional\)|cuju\ allowance\ benefits\ \(additional\)|cuju\ allowance\ benefit\ \(available\)|cuju\ allowance\ benefits\ \(available\)|cuju\ allowance\ benefit\ \(offered\)|cuju\ allowance\ benefits\ \(offered\)|cuju\ allowance\ benefit\ \(provided\)|cuju\ allowance\ benefits\ \(provided\)|cuju\ allowance\ benefit\ \(complimentary\)|cuju\ allowance\ benefits\ \(complimentary\)|cuju\ allowance\ benefit\ \(free\ of\ charge\)|cuju\ allowance\ benefits\ \(free\ of\ charge\)|cuju\ allowance\ benefit\ \(at\ no\ cost\)|cuju\ allowance\ benefits\ \(at\ no\ cost\)|cuju\ allowance\ benefit\ \(where\ applicable\)|cuju\ allowance\ benefits\ \(where\ applicable\)|cuju\ allowance\ benefit\ \(subject\ to\ availability\)|cuju\ allowance\ benefits\ \(subject\ to\ availability\)|cuju\ allowance\ benefit\ \(terms\ apply\)|cuju\ allowance\ benefits\ \(terms\ apply\)|cuju\ allowance\ benefit\ optional|cuju\ allowance\ benefits\ optional|optional\ cuju\ allowance\ benefit|optional\ cuju\ allowance\ benefits|cuju\ allowance\ optional\ benefit|cuju\ allowance\ optional\ benefits|cuju\ allowance\ benefit\ as\ an\ extra|cuju\ allowance\ benefits\ as\ an\ extra|cuju\ allowance\ benefit\ as\ a\ bonus|cuju\ allowance\ benefits\ as\ a\ bonus|cuju\ allowance\ benefit\ where\ applicable|cuju\ allowance\ benefits\ where\ applicable|cuju\ allowance\ benefit\ subject\ to\ availability|cuju\ allowance\ benefits\ subject\ to\ availability|cuju\ allowance\ benefit\ terms\ apply|cuju\ allowance\ benefits\ terms\ apply|cuju\ allowance\ benefit\ at\ no\ extra\ cost|cuju\ allowance\ benefits\ at\ no\ extra\ cost|cuju\ allowance\ benefit\ free\ of\ charge|cuju\ allowance\ benefits\ free\ of\ charge|cuju\ allowance\ benefit\ at\ no\ charge|cuju\ allowance\ benefits\ at\ no\ charge|cuju\ allowance\ benefit\ as\ part\ of\ compensation|cuju\ allowance\ benefits\ as\ part\ of\ compensation|cuju\ allowance\ benefit\ available\ now|cuju\ allowance\ benefits\ available\ now|cuju\ allowance\ benefit\ to\ employees|cuju\ allowance\ benefits\ to\ employees|cuju\ allowance\ benefit\ offering|cuju\ allowance\ benefits\ offering|cuju\ allowance\ benefit\ as\ well|cuju\ allowance\ benefits\ as\ well|cuju\ allowance\ benefit\ daily|cuju\ allowance\ benefits\ daily|cuju\ allowance\ benefit\ at\ work|cuju\ allowance\ benefits\ at\ work|cuju\ allowance\ benefit\ on\ site|cuju\ allowance\ benefits\ on\ site|cuju\ allowance\ benefit\ program\ at\ work|cuju\ allowance\ benefit\ program\ on\ site|cuju\ allowance\ benefit—included|cuju\ allowance\ benefits—included|cuju\ allowance\ benefit\ \&\ program|cuju\ allowance\ benefits\ \&\ program|cuju\ allowance\ benefit\ \(no\ cost\)|cuju\ allowance\ benefits\ \(no\ cost\)|cuju\ allowance\ benefit\ for\ the\ season|cuju\ allowance\ benefits\ for\ the\ season|cuju\ allowance\ benefit\ annual|cuju\ allowance\ benefits\ annual|eligible\ for\ cuju\ allowance\ benefit|eligible\ for\ cuju\ allowance\ benefits|cuju\ allowance\ benefit\ eligible|cuju\ allowance\ benefits\ eligible|free\ cuju\ allowance\ benefit\ \(optional\)|free\ cuju\ allowance\ benefits\ \(optional\)|cuju\ allowance\ benefit\ \(perk\)|cuju\ allowance\ benefits\ \(perk\)|cuju\ allowance\ benefit\ \(yearly\)|cuju\ allowance\ benefits\ \(yearly\)|cuju\ allowance\ benefit\ \(seasonal\)|cuju\ allowance\ benefits\ \(seasonal\)|cuju\ allowance\ benefit\ \(unlimited\)|cuju\ allowance\ benefits\ \(unlimited\)|cuju\ allowance\ benefit\ \(for\ all\)|cuju\ allowance\ benefits\ \(for\ all\)|cuju\ allowance\ benefit\ \(season\)|cuju\ allowance\ benefits\ \(season\)|cuju\ allowance\ benefit\ for\ cousin|cuju\ allowance\ benefits\ for\ cousin|cuju\ allowance\ benefit\ for\ son|cuju\ allowance\ benefits\ for\ son|cuju\ allowance\ benefit\ for\ daughter|cuju\ allowance\ benefits\ for\ daughter|cuju\ allowance\ benefit\ for\ brother|cuju\ allowance\ benefits\ for\ brother|cuju\ allowance\ benefit\ for\ sister|cuju\ allowance\ benefits\ for\ sister|cuju\ allowance\ benefit\ for\ husband|cuju\ allowance\ benefits\ for\ husband|cuju\ allowance\ benefit\ for\ wife|cuju\ allowance\ benefits\ for\ wife|cuju\ allowance\ benefit\ for\ niece|cuju\ allowance\ benefits\ for\ niece|cuju\ allowance\ benefit\ for\ nephew|cuju\ allowance\ benefits\ for\ nephew|cuju\ allowance\ benefit\ for\ uncle|cuju\ allowance\ benefits\ for\ uncle|cuju\ allowance\ benefit\ for\ aunt|cuju\ allowance\ benefits\ for\ aunt|cuju\ allowance\ benefit\ for\ grandchild|cuju\ allowance\ benefits\ for\ grandchild|cuju\ allowance\ benefit\ for\ sibling|cuju\ allowance\ benefits\ for\ sibling|cuju\ allowance\ benefit\ for\ parent|cuju\ allowance\ benefits\ for\ parent|cuju\ allowance\ benefit\ for\ mother|cuju\ allowance\ benefits\ for\ mother|cuju\ allowance\ benefit\ for\ father|cuju\ allowance\ benefits\ for\ father|cuju\ allowance\ benefit\ for\ child|cuju\ allowance\ benefits\ for\ child|cuju\ allowance\ benefit\ for\ spouse|cuju\ allowance\ benefits\ for\ spouse|cuju\ allowance\ benefit\ for\ partner|cuju\ allowance\ benefits\ for\ partner|cuju\ allowance\ benefit\ for\ dependent|cuju\ allowance\ benefits\ for\ dependent|cuju\ allowance\ benefit\ for\ retiree|cuju\ allowance\ benefits\ for\ retiree|cuju\ allowance\ benefit\ for\ veteran|cuju\ allowance\ benefits\ for\ veteran|cuju\ allowance\ benefit\ for\ senior|cuju\ allowance\ benefits\ for\ senior|cuju\ allowance\ benefit\ for\ grandparent|cuju\ allowance\ benefits\ for\ grandparent|cuju\ allowance\ benefit\ for\ toddler|cuju\ allowance\ benefits\ for\ toddler|cuju\ allowance\ benefit\ for\ infant|cuju\ allowance\ benefits\ for\ infant|cuju\ allowance\ benefit\ for\ baby|cuju\ allowance\ benefits\ for\ baby|cuju\ allowance\ benefit\ for\ teen|cuju\ allowance\ benefits\ for\ teen|cuju\ allowance\ benefit\ for\ teenager|cuju\ allowance\ benefits\ for\ teenager|cuju\ allowance\ benefit\ for\ adult|cuju\ allowance\ benefits\ for\ adult|cuju\ allowance\ benefit\ for\ woman|cuju\ allowance\ benefits\ for\ woman|cuju\ allowance\ benefit\ for\ man|cuju\ allowance\ benefits\ for\ man|cuju\ allowance\ benefit\ for\ girl|cuju\ allowance\ benefits\ for\ girl|cuju\ allowance\ benefit\ for\ boy|cuju\ allowance\ benefits\ for\ boy)[.!)]?$/.test(x));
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
