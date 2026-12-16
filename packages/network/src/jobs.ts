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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:csardas\ voucher\ benefit|csardas\ voucher\ benefit\ program|csardas\ voucher\ provided\ benefit|csardas\ voucher\ allowance\ benefit|csardas\ voucher\ stipend\ benefit|csardas\ voucher\ coverage\ benefit|csardas\ voucher\ perk\ benefit\ program|csardas\ voucher\ access\ benefit\ program|csardas\ voucher\ benefit\ provided|employee\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\ program\ provided|csardas\ voucher\ benefits|csardas\ voucher\ benefit\ included|csardas\ voucher\ benefit\ package|includes\ csardas\ voucher\ benefit|free\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\-program|csardas\-voucher\ benefit\-program|csardas\ voucher\ benefit\ plan|csardas\ voucher\ benefit\ offered|csardas\ voucher\ benefits\ program|csardas\ voucher\-benefit|csardas\-voucher\ benefit|csardas\-voucher\-benefit|csardas\ voucher\-benefit\ program|csardas\ voucher\ benefits\ package|employee\ csardas\ voucher\ benefits|csardas\ voucher\ benefits\ included|csardas\-voucher\ benefits|csardas\ voucher\ benefits\ plan|csardas\ voucher\ benefits\ offered|includes\ csardas\ voucher\ benefits|free\ csardas\ voucher\ benefits|a\ csardas\ voucher\ benefit|the\ csardas\ voucher\ benefit|\(csardas\ voucher\ benefit\)|csardas\ voucher\ benefit\?|csardas\ voucher\ benefit:|csardas–voucher\ benefit|a\ csardas\ voucher\ benefits|the\ csardas\ voucher\ benefits|free\ csardas\ voucher\ benefits\ program|includes\ csardas\ voucher\ benefit\ program|free\ csardas\ voucher\ benefit\ program|csardas\ voucher\ benefit\ available|csardas\ voucher\ benefits\ available|our\ csardas\ voucher\ benefit|with\ csardas\ voucher\ benefit|csardas\ voucher–benefit|csardas\ voucher\ benefit\ for\ employees|csardas\ voucher\ benefits\ for\ employees|csardas\ voucher\ benefit\ for\ staff|csardas\ voucher\ benefits\ for\ staff|csardas\ voucher\ benefit\ for\ all\ staff|csardas\ voucher\ benefits\ for\ all\ staff|csardas—voucher\ benefit|csardas\ voucher—benefit|csardas—voucher\ benefits|csardas\ voucher—benefits|csardas–voucher\ benefits|csardas\ voucher–benefits|csardas\ voucher\-benefits|csardas\-voucher\-benefits|csardas\ voucher\-benefits\ program|csardas\-voucher\ benefits\ program|csardas\ voucher\ benefit\ for\ all\ employees|csardas\ voucher\ benefits\ for\ all\ employees|csardas\-voucher\ benefit\ program|csardas\-voucher\ benefit\ plan|csardas\-voucher\ benefits\ plan|csardas\ voucher\ benefit\ programs|csardas\ voucher\ benefits\ programs|csardas\ voucher\ benefits\-program|csardas–voucher\ benefit\ program|csardas—voucher\ benefit\ program|a\ csardas\ voucher\ benefit\ program|the\ csardas\ voucher\ benefit\ program|a\ csardas\ voucher\ benefits\ program|csardas–voucher–benefit|csardas–voucher–benefits|csardas—voucher—benefit|csardas\ voucher\ benefit\ for\ team|csardas\ voucher\ benefits\ for\ team|csardas\ voucher\ benefit\ for\ the\ team|csardas\ voucher\ benefits\ for\ the\ team|including\ csardas\ voucher\ benefit|including\ csardas\ voucher\ benefits|includes\ a\ csardas\ voucher\ benefit|includes\ the\ csardas\ voucher\ benefit|including\ a\ csardas\ voucher\ benefit|including\ the\ csardas\ voucher\ benefit|your\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\ packages|csardas\ voucher\ benefit\ plans|csardas\ voucher\ benefits\ packages|csardas\ voucher\ benefits\ plans|csardas\ voucher\ benefit\ for\ everyone|csardas\ voucher\ benefits\ for\ everyone|csardas\ voucher\ benefit\ for\ members|csardas\ voucher\ benefit\ for\ workers|csardas—voucher—benefits|csardas\ voucher\ benefit\ for\ team\ members|csardas\ voucher\ benefit\ for\ colleagues|csardas\ voucher\ benefits\ for\ colleagues|csardas\ voucher\ benefit\ for\ teammates|csardas\ voucher\ benefits\ for\ teammates|csardas\ voucher\ benefits\ for\ workers|csardas\ voucher\ benefit\ for\ all\ workers|csardas\ voucher\ benefit\ for\ personnel|csardas\ voucher\ benefits\ for\ personnel|csardas\ voucher\ benefits\ for\ all\ workers|csardas\ voucher\ benefits\ for\ all\ members|csardas\ voucher\ benefit\ for\ all\ members|csardas\ voucher\ benefit\ program\ for\ employees|csardas\ voucher\ benefits\ program\ for\ employees|csardas\ voucher\ benefit\ plan\ for\ staff|csardas\ voucher\ benefits\ plan\ for\ staff|csardas\ voucher\ benefit\ program\ for\ staff|csardas\ voucher\ benefit\ plan\ for\ employees|csardas\ voucher\ benefits\ program\ for\ staff|csardas\ voucher\ benefits\ plan\ for\ employees|csardas\ voucher\ benefit\ for\ our\ staff|csardas\ voucher\ benefits\ for\ our\ staff|csardas\ voucher\ benefit\ for\ our\ team|csardas\ voucher\ benefits\ for\ our\ team|csardas\ voucher\ benefit\ for\ our\ employees|employee\ csardas\ voucher\ benefit\ program|employee\ csardas\ voucher\ benefits\ program|employee\ csardas\ voucher\ benefit\ plan|employees\ csardas\ voucher\ benefit\ program|staff\ csardas\ voucher\ benefit\ program|monthly\ csardas\ voucher\ benefit|monthly\ csardas\ voucher\ benefits|monthly\ csardas\ voucher\ benefit\ program|monthly\ csardas\ voucher\ benefits\ program|monthly\ csardas\ voucher\ benefit\ plan|monthly\ csardas\ voucher\ benefits\ plan|free\ csardas\ voucher\ benefit\ plan|free\ csardas\ voucher\ benefits\ plan|csardas\ voucher\ benefit\ plan\ provided|csardas\ voucher\ benefits\ plan\ provided|csardas\ voucher\ benefit\ package\ provided|our\ csardas\ voucher\ benefits|csardas\-voucher\ benefit\ for\ staff|csardas\-voucher\ benefits\ for\ staff|csardas\-voucher\ benefit\ for\ employees|csardas\-voucher\ benefit\ for\ team|csardas\-voucher\ benefit\ for\ all\ employees|csardas\-voucher\ benefit\ for\ all\ staff|csardas\ voucher\ benefit\ for\ contractors|csardas\ voucher\ benefits\ for\ contractors|csardas\ voucher\ benefit\ scheme|csardas\ voucher\ benefits\ scheme|a\ csardas\-voucher\-benefit|a\ csardas\-voucher\ benefit|a\ csardas\ voucher\-benefit|the\ csardas\-voucher\-benefit|the\ csardas\-voucher\ benefits|the\ csardas\ voucher\-benefits|the\ csardas\-voucher\-benefits|csardas\-voucher\ benefits\ programs|csardas\-voucher\-benefits\ programs|csardas\ voucher\-benefits\ programs|annual\ csardas\ voucher\ benefit|annual\ csardas\ voucher\ benefits|annual\ csardas\ voucher\ benefit\ program|annual\ csardas\ voucher\ benefit\ plan|csardas\ voucher\ benefit\ for\ interns|csardas\ voucher\ benefits\ for\ interns|csardas\ voucher\ benefit\ program\ for\ interns|generous\ csardas\ voucher\ benefit|generous\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ for\ you|csardas\ voucher\ benefits\ for\ you|with\ a\ csardas\ voucher\ benefit|with\ a\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ program\ for\ team|csardas\ voucher\ benefits\ program\ for\ team|csardas\ voucher\ benefit\ plan\ for\ team|csardas\ voucher\ benefits\ plan\ for\ team|csardas\ voucher\ benefit\ program\ for\ the\ team|csardas\ voucher\ benefit\ plan\ for\ the\ team|csardas\ voucher\ benefit\ program\ for\ our\ team|csardas\ voucher\ benefit\ plan\ for\ our\ team|csardas\ voucher\ benefit\ package\ for\ team|csardas\ voucher\ benefits\ package\ for\ team|csardas\ voucher\ benefit\ programs\ for\ team|csardas\ voucher\ benefit\ plans\ for\ team|csardas\ voucher\ benefit\ for\ new\ hires|csardas\ voucher\ benefits\ for\ new\ hires|csardas\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ csardas\ voucher\ benefit|quarterly\ csardas\ voucher\ benefits|quarterly\ csardas\ voucher\ benefit\ program|quarterly\ csardas\ voucher\ benefit\ plan|csardas\ vouchers\ benefit|csardas\ vouchers\ benefits|csardas\ voucher\ benefit\ monthly|csardas\ voucher\ benefits\ monthly|wellness\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\.\.\.|csardas\ voucher\ benefit\ program\ for\ all\ employees|csardas\ voucher\ benefit\ plan\ for\ all\ staff|csardas\ voucher\ benefit\ package\ for\ employees|csardas\ voucher\ benefit\ program\ for\ contractors|csardas\ voucher\ benefit\ scheme\ for\ employees|csardas\ voucher\ benefit\ for\ all\ team\ members|csardas\ voucher\ benefit\ available\ for\ employees|csardas\ voucher\ benefit\ included\ for\ staff|csardas\ voucher\ benefit\ stipend|csardas\ voucher\ benefit\ of\ \$100|csardas\ voucher\ benefits\ program\ for\ all\ employees|csardas\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ csardas\ voucher\ benefit|free\ monthly\ csardas\ voucher\ benefits|monthly\ free\ csardas\ voucher\ benefit|free\ weekly\ csardas\ voucher\ benefit|free\ annual\ csardas\ voucher\ benefit|free\ quarterly\ csardas\ voucher\ benefit|weekly\ csardas\ voucher\ benefit|weekly\ csardas\ voucher\ benefits|daily\ csardas\ voucher\ benefit|daily\ csardas\ voucher\ benefits|generous\ csardas\ voucher\ benefit\ program|generous\ csardas\ voucher\ benefits\ program|generous\ csardas\ voucher\ benefit\ plan|generous\ csardas\ voucher\ benefit\ package|monthly\ csardas\ voucher\ benefit\ package|monthly\ csardas\ voucher\ benefits\ package|annual\ csardas\ voucher\ benefit\ package|quarterly\ csardas\ voucher\ benefit\ package|weekly\ csardas\ voucher\ benefit\ package|monthly\ csardas\ voucher\ stipend\ benefit|csardas\ voucher\ benefit\ entitlement|csardas\ voucher\ benefits\ entitlement|csardas\ voucher\ benefit\ offer|csardas\ voucher\ benefits\ offer|csardas\ voucher\ benefit\ perk|csardas\ voucher\ benefits\ perk|csardas\ voucher\ benefit\ available\ for\ staff|csardas\ voucher\ benefit\ \(included\)|csardas\ voucher\ benefits\ \(included\)|free\ csardas\ voucher\ benefit\ for\ staff|free\ csardas\ voucher\ benefits\ for\ staff|free\ csardas\ voucher\ benefit\ for\ employees|free\ csardas\ voucher\ benefits\ for\ employees|free\ csardas\ voucher\ benefit\ for\ team|free\ csardas\ voucher\ benefit\ for\ all\ staff|free\ csardas\ voucher\ benefit\ for\ our\ staff|free\ csardas\ voucher\ benefit\ for\ our\ team|our\ csardas\ voucher\ benefit\ program|our\ csardas\ voucher\ benefits\ program|our\ csardas\ voucher\ benefit\ plan|our\ csardas\ voucher\ benefits\ plan|our\ csardas\ voucher\ benefit\ package|our\ csardas\ voucher\ benefits\ package|your\ csardas\ voucher\ benefit\ program|your\ csardas\ voucher\ benefit\ plan|csardas\ voucher\ benefit\ for\ remote\ staff|csardas\ voucher\ benefits\ for\ remote\ staff|csardas\ voucher\ benefit\ for\ remote\ employees|csardas\ voucher\ benefits\ for\ remote\ employees|csardas\ voucher\ benefit\ for\ remote\ team|csardas\ voucher\ benefit\ for\ remote\ workers|csardas\ voucher\ benefit\ for\ remote\ team\ members|remote\ csardas\ voucher\ benefit|remote\ csardas\ voucher\ benefits|remote\ csardas\ voucher\ benefit\ program|csardas\ voucher\ benefit\ for\ hybrid\ staff|csardas\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\ for\ on\-site\ staff|staff\ csardas\ voucher\ benefit|staff\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ schemes|csardas\ voucher\ benefits\ schemes|csardas\ voucher\ benefit\ of\ \$50|csardas\ voucher\ benefits\ of\ \$50|csardas\ voucher\ benefit\ of\ \$25|csardas\ voucher\ benefit\ of\ \$200|monthly\ free\ csardas\ voucher\ benefits|free\ monthly\ csardas\ voucher\ benefit\ program|with\ csardas\ voucher\ benefits|with\ the\ csardas\ voucher\ benefit|with\ the\ csardas\ voucher\ benefits|our\ csardas\ voucher\ benefit\ for\ staff|our\ csardas\ voucher\ benefits\ for\ staff|our\ csardas\ voucher\ benefit\ for\ employees|our\ csardas\ voucher\ benefit\ for\ team|your\ csardas\ voucher\ benefit\ for\ staff|csardas\ voucher\ benefits\ provided|csardas\ voucher\ benefit\ provided\ for\ staff|weekly\ csardas\ voucher\ benefit\ program|weekly\ csardas\ voucher\ benefits\ program|weekly\ csardas\ voucher\ benefit\ plan|daily\ csardas\ voucher\ benefit\ program|csardas\ voucher\ benefit\ for\ part\-timers|csardas\ voucher\ benefits\ for\ part\-timers|csardas\ voucher\ benefit\ for\ part\-time\ staff|csardas\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ csardas\ voucher\ benefit|complimentary\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ for\ vendors|csardas\ voucher\ benefits\ for\ vendors|csardas\ voucher\ benefit\ onsite|csardas\ voucher\ benefits\ onsite|csardas\ voucher\ benefit\ on\-site|csardas\ voucher\ benefit\ for\ seasonal\ staff|csardas\ voucher\ benefits\ for\ seasonal\ staff|csardas\ voucher\ benefit\ for\ temporary\ staff|csardas\ voucher\ benefits\ for\ temporary\ staff|csardas\ voucher\ benefit\ for\ contract\ staff|csardas\ voucher\ benefits\ for\ contract\ staff|csardas\ voucher\ benefits\ for\ on\-site\ staff|csardas\ voucher\ benefits\ for\ on\-site\ employees|csardas\ voucher\ benefits\ for\ hybrid\ staff|csardas\ voucher\ benefits\ for\ hybrid\ employees|csardas\ voucher\ benefit\ for\ hybrid\ team|csardas\ voucher\ benefits\ for\ hybrid\ team|csardas\ voucher\ benefits\ for\ remote\ workers|csardas\ voucher\ benefit\ for\ on\-site\ team|csardas\ voucher\ benefits\ for\ on\-site\ team|csardas\ voucher\ benefit\ for\ on\-site\ workers|csardas\ voucher\ benefits\ for\ on\-site\ workers|csardas\ voucher\ benefit\ included\ for\ everyone|csardas\ voucher\ benefits\ included\ for\ everyone|csardas\ voucher\ benefit\ \(free\)|csardas\ voucher\ benefits\ \(free\)|csardas\ voucher\ benefit\ for\ seasonal\ employees|csardas\ voucher\ benefit\ for\ temporary\ employees|seasonal\ csardas\ voucher\ benefit|temporary\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\ for\ seasonal\ workers|csardas\ voucher\ benefits\ for\ seasonal\ workers|csardas\ voucher\ benefit\ for\ contract\ workers|csardas\ voucher\ benefits\ for\ contract\ workers|csardas\ voucher\ benefit\ for\ hybrid\ workers|csardas\ voucher\ benefits\ for\ hybrid\ workers|csardas\ voucher\ benefit\ options|csardas\ voucher\ benefits\ options|csardas\ voucher\ benefit\ option|csardas\ voucher\ benefit\ for\ volunteers|csardas\ voucher\ benefits\ for\ volunteers|csardas\ voucher\ benefits\?|csardas\ voucher\ benefits:|csardas\ voucher\ benefits\.|csardas\ voucher\ benefits!|csardas\ voucher\ benefits\)|csardas\ voucher\ benefit\ included\ for\ all|employees\ csardas\ voucher\ benefit|employees\ csardas\ voucher\ benefits|a\ csardas\ voucher\ benefit\ for\ employees|a\ csardas\ voucher\ benefit\ for\ staff|the\ csardas\ voucher\ benefit\ for\ employees|the\ csardas\ voucher\ benefit\ for\ staff|csardas\ voucher\ benefit\ for\ the\ whole\ team|csardas\ voucher\ benefits\ for\ the\ whole\ team|csardas\ voucher\ benefit\ for\ everybody|csardas\ voucher\ benefits\ for\ everybody|paid\ csardas\ voucher\ benefit|paid\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ reimbursement|csardas\ voucher\ benefits\ reimbursement|csardas\ voucher\ benefit\ for\ new\ staff|csardas\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ csardas\ voucher\ benefit|includes\ generous\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\ for\ new\ employees|csardas\ voucher\ benefits\ for\ new\ employees|csardas\ voucher\ benefit\ for\ all|csardas\ voucher\ benefits\ for\ all|csardas\ voucher\ benefit\ for\ the\ staff|csardas\ voucher\ benefits\ for\ the\ staff|csardas\ voucher\ benefit\ for\ the\ employees|csardas\ voucher\ benefits\ for\ the\ employees|csardas\ voucher\ benefit\ for\ people|csardas\ voucher\ benefits\ for\ people|csardas\ voucher\ benefit\ for\ the\ office|csardas\ voucher\ benefits\ for\ the\ office|offers\ csardas\ voucher\ benefit|offers\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ at\ no\ cost|csardas\ voucher\ benefits\ at\ no\ cost|csardas\ voucher\ benefit\ annually|csardas\ voucher\ benefits\ annually|csardas\ voucher\ benefit\ yearly|csardas\ voucher\ benefits\ yearly|csardas\ voucher\ benefit\ for\ staff\ members|csardas\ voucher\ benefits\ for\ staff\ members|csardas\ voucher\ benefit\ of\ \$75|csardas\ voucher\ benefit\ of\ \$150|csardas\ voucher\ benefit\ of\ \$1000|yearly\ csardas\ voucher\ benefit|yearly\ csardas\ voucher\ benefits|we\ offer\ a\ csardas\ voucher\ benefit|we\ offer\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\ applies|csardas\ voucher\ benefits\ apply|csardas\ voucher\ benefit\ eligibility|csardas\ voucher\ benefits\ eligibility|csardas\ voucher\ benefit\ for\ freelancers|csardas\ voucher\ benefits\ for\ freelancers|csardas\ voucher\ benefit\ for\ gig\ workers|csardas\ voucher\ benefit\ for\ shift\ workers|csardas\ voucher\ benefit\ for\ night\ staff|csardas\ voucher\ benefit\ for\ weekend\ staff|csardas\ voucher\ benefit\ for\ hourly\ staff|csardas\ voucher\ benefit\ for\ managers|csardas\ voucher\ benefit\ for\ directors|csardas\ voucher\ benefit\ for\ drivers|csardas\ voucher\ benefit\ for\ nurses|csardas\ voucher\ benefit\ for\ trainees|csardas\ voucher\ benefit\ for\ part\-time\ workers|csardas\ voucher\ benefits\ for\ part\-time\ workers|csardas\ voucher\ benefit\ for\ full\-time\ workers|csardas\ voucher\ benefits\ for\ full\-time\ workers|csardas\ voucher\ benefit\ for\ our\ contractors|csardas\ voucher\ benefits\ for\ our\ contractors|csardas\ voucher\ benefit\ of\ \$250|csardas\ voucher\ benefit\ of\ \$300|csardas\ voucher\ benefit\ worth\ \$100|csardas\ voucher\ benefit\ worth\ \$500|csardas\ voucher\ benefit\ up\ to\ \$100|csardas\ voucher\ benefits\ up\ to\ \$100|csardas\ voucher\ benefit\ \(monthly\)|csardas\ voucher\ benefits\ \(monthly\)|csardas\ voucher\ benefit\ \(remote\)|csardas\ voucher\ benefit\ \(for\ employees\)|csardas\ voucher\ benefit\ subsidy|csardas\ voucher\ benefit\ discount|csardas\ voucher\ benefit\ voucher|subsidized\ csardas\ voucher\ benefit|subsidized\ csardas\ voucher\ benefits|company\ csardas\ voucher\ benefit|company\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ –\ program|csardas\ voucher\ benefit\ –\ included|csardas\ voucher\ benefit!!|csardas\ voucher\ benefits!!|csardas\ voucher\ benefit!\?|csardas\ voucher\ benefit\ for\ students|csardas\ voucher\ benefits\ for\ students|csardas\ voucher\ benefit\ for\ learners|csardas\ voucher\ benefits\ for\ learners|csardas\ voucher\ benefit\ for\ pupils|csardas\ voucher\ benefit\ for\ teachers|csardas\ voucher\ benefit\ for\ parents|csardas\ voucher\ benefit\ for\ graduates|csardas\ voucher\ benefit\ for\ alumni|csardas\ voucher\ benefit\ for\ a\ student|student\ csardas\ voucher\ benefit|student\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ credit|csardas\ voucher\ benefits\ credit|csardas\ voucher\ benefit\ credits|csardas\ voucher\ benefit\ worth\ \$250|csardas\ voucher\ benefits\ worth\ \$250|csardas\ voucher\ benefit\ worth\ \$50|csardas\ voucher\ benefit\ worth\ \$200|csardas\ voucher\ benefit\ worth\ \$75|csardas\ voucher\ benefit\ worth\ \$150|csardas\ voucher\ benefit\ of\ \$500|csardas\ voucher\ benefits\ of\ \$500|csardas\ voucher\ benefit\ up\ to\ \$250|csardas\ voucher\ benefits\ up\ to\ \$250|csardas\ voucher\ benefit\ allowance|csardas\ voucher\ benefits\ allowance|csardas\ voucher\ benefit\ cashback|csardas\ voucher\ benefit\ rebate|csardas\ voucher\ benefit\ refund|csardas\ voucher\ benefit\-programs|csardas\ voucher\ benefits\-programs|csardas\ voucher\ benefit\-plans|csardas\ voucher\ benefit\-packages|csardas\ voucher\ benefit–program|csardas\ voucher\ benefit–programs|csardas\ voucher\ benefit–plan|csardas\ voucher\ benefit–plans|csardas\ voucher\ benefit–package|csardas\ voucher\ benefit–packages|csardas\ voucher\ benefits–program|csardas\ voucher\ benefits–programs|csardas\ voucher\ benefit—program|csardas\ voucher\ benefit—programs|csardas\ voucher\ benefit—plan|csardas\ voucher\ benefit—package|csardas\ voucher\ benefit\ \(staff\)|csardas\ voucher\ benefits\ \(staff\)|csardas\ voucher\ benefit\ \(employees\)|csardas\ voucher\ benefit\ \(team\)|csardas\ voucher\ benefit\ \(all\ staff\)|csardas\ voucher\ benefit\ \(everyone\)|csardas\ voucher\ benefit\ \(for\ staff\)|no\ csardas\ voucher\ benefit|no\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ policy|csardas\ voucher\ benefits\ policy|csardas\ voucher\ benefit\ policies|csardas\ voucher\ benefits–plan|csardas\ voucher\ benefits–plans|csardas\ voucher\ benefits–package|csardas\ voucher\ benefits–packages|csardas\ voucher\ benefits—program|csardas\ voucher\ benefits—programs|csardas\ voucher\ benefits—plan|csardas\ voucher\ benefits—plans|csardas\ voucher\ benefits—package|csardas\ voucher\ benefits—packages|csardas\ voucher\ benefit—plans|csardas\ voucher\ benefit—packages|csardas\ voucher\ benefit\-perk|csardas\ voucher\ benefit\-perks|csardas\ voucher\ benefits\-perk|csardas\ voucher\ benefit\-scheme|csardas\ voucher\ benefit\-schemes|csardas\ voucher\ benefit\-option|csardas\ voucher\ benefit\-options|csardas\ voucher\ benefit\-policy|csardas\ voucher\ benefit\-policies|csardas\ voucher\ benefit\-entitlement|csardas\ voucher\ benefit\-reimbursement|csardas\ voucher\ benefit\-stipend|csardas\ voucher\ benefit\-allowance|a\ csardas\ voucher\ benefit\ plan|a\ csardas\ voucher\ benefit\ plans|a\ csardas\ voucher\ benefit\ package|a\ csardas\ voucher\ benefit\ packages|a\ csardas\ voucher\ benefits\ plan|a\ csardas\ voucher\ benefits\ package|a\ csardas\ voucher\ benefit\ perk|a\ csardas\ voucher\ benefit\ scheme|a\ csardas\ voucher\ benefit\ policy|the\ csardas\ voucher\ benefit\ plan|the\ csardas\ voucher\ benefit\ package|the\ csardas\ voucher\ benefits\ plan|the\ csardas\ voucher\ benefits\ package|the\ csardas\ voucher\ benefit\ perk|the\ csardas\ voucher\ benefit\ scheme|csardas\ voucher\ benefit\ today|csardas\ voucher\ benefits\ today|csardas\ voucher\ benefit\ now|csardas\ voucher\ benefits\ now|csardas\ voucher\ benefit\ plan\ today|csardas\ voucher\ benefit\ program\ today|csardas\ voucher\ benefit\ of\ \$400|csardas\ voucher\ benefits\ of\ \$400|csardas\ voucher\ benefit\ worth\ \$400|csardas\ voucher\ benefits\ worth\ \$400|csardas\ voucher\ benefit\ up\ to\ \$400|csardas\ voucher\ benefits\ up\ to\ \$400|csardas\ voucher\ benefit\ of\ \$600|csardas\ voucher\ benefits\ of\ \$600|csardas\ voucher\ benefit\ worth\ \$600|csardas\ voucher\ benefits\ worth\ \$600|csardas\ voucher\ benefit\ up\ to\ \$600|csardas\ voucher\ benefits\ up\ to\ \$600|csardas\ voucher\ benefit\ of\ \$800|csardas\ voucher\ benefits\ of\ \$800|csardas\ voucher\ benefit\ worth\ \$800|csardas\ voucher\ benefits\ worth\ \$800|csardas\ voucher\ benefit\ up\ to\ \$800|csardas\ voucher\ benefits\ up\ to\ \$800|csardas\ voucher\ benefit\ for\ dads|csardas\ voucher\ benefits\ for\ dads|csardas\ voucher\ benefit\ for\ fathers|csardas\ voucher\ benefits\ for\ fathers|csardas\ voucher\ benefits\ for\ parents|csardas\ voucher\ benefit\ for\ crew|csardas\ voucher\ benefits\ for\ crew|csardas\ voucher\ benefit\ for\ aides|csardas\ voucher\ benefits\ for\ aides|csardas\ voucher\ benefit\ for\ temps|csardas\ voucher\ benefits\ for\ temps|csardas\ voucher\ benefit\ for\ helpers|csardas\ voucher\ benefits\ for\ helpers|csardas\ voucher\ benefit\ for\ apprentices|csardas\ voucher\ benefits\ for\ apprentices|csardas\ voucher\ benefit\ for\ applicants|csardas\ voucher\ benefits\ for\ applicants|csardas\ voucher\ benefit\ for\ candidates|csardas\ voucher\ benefits\ for\ candidates|csardas\ voucher\ benefit\ for\ executives|csardas\ voucher\ benefits\ for\ executives|csardas\ voucher\ benefit\ bonus|csardas\ voucher\ benefits\ bonus|csardas\ voucher\ benefit\ grant|csardas\ voucher\ benefits\ grant|csardas\ voucher\ benefit\ points|csardas\ voucher\ benefits\ points|csardas\ voucher\ benefit\ reward|csardas\ voucher\ benefits\ reward|csardas\ voucher\ benefit\ coverage|csardas\ voucher\ benefits\ coverage|csardas\ voucher\ benefit\ fund|csardas\ voucher\ benefits\ fund|csardas\ voucher\ benefit\ support|csardas\ voucher\ benefits\ support|additional\ csardas\ voucher\ benefit|additional\ csardas\ voucher\ benefits|extra\ csardas\ voucher\ benefit|extra\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ \$400|csardas\ voucher\ benefits\ \$400|csardas\ voucher\ benefit\ \$600|csardas\ voucher\ benefits\ \$600|csardas\ voucher\ benefit\ \$800|csardas\ voucher\ benefits\ \$800|csardas\ voucher\ benefit\ \$900|csardas\ voucher\ benefits\ \$900|csardas\ voucher\ benefit\ of\ \$900|csardas\ voucher\ benefits\ of\ \$900|csardas\ voucher\ benefit\ worth\ \$900|csardas\ voucher\ benefits\ worth\ \$900|csardas\ voucher\ benefit\ up\ to\ \$900|csardas\ voucher\ benefits\ up\ to\ \$900|csardas\ voucher\ benefit\ for\ moms|csardas\ voucher\ benefits\ for\ moms|csardas\ voucher\ benefit\ for\ mothers|csardas\ voucher\ benefits\ for\ mothers|csardas\ voucher\ benefit\ for\ kids|csardas\ voucher\ benefits\ for\ kids|csardas\ voucher\ benefit\ for\ children|csardas\ voucher\ benefits\ for\ children|csardas\ voucher\ benefit\ for\ seniors|csardas\ voucher\ benefits\ for\ seniors|csardas\ voucher\ benefit\ for\ retirees|csardas\ voucher\ benefits\ for\ retirees|csardas\ voucher\ benefit\ for\ veterans|csardas\ voucher\ benefits\ for\ veterans|csardas\ voucher\ benefit\ for\ spouses|csardas\ voucher\ benefits\ for\ spouses|csardas\ voucher\ benefit\ for\ partners|csardas\ voucher\ benefits\ for\ partners|csardas\ voucher\ benefit\ for\ families|csardas\ voucher\ benefits\ for\ families|csardas\ voucher\ benefit\ for\ dependents|csardas\ voucher\ benefits\ for\ dependents|csardas\ voucher\ benefit\ card|csardas\ voucher\ benefits\ card|csardas\ voucher\ benefit\ pass|csardas\ voucher\ benefits\ pass|csardas\ voucher\ benefit\ access|csardas\ voucher\ benefits\ access|csardas\ voucher\ benefit\ entry|csardas\ voucher\ benefits\ entry|csardas\ voucher\ benefit\ \$1000|csardas\ voucher\ benefits\ \$1000|csardas\ voucher\ benefit\ worth\ \$1000|csardas\ voucher\ benefits\ worth\ \$1000|csardas\ voucher\ benefit\ up\ to\ \$1000|csardas\ voucher\ benefits\ up\ to\ \$1000|csardas\ voucher\ benefit\ \$125|csardas\ voucher\ benefits\ \$125|csardas\ voucher\ benefit\ \$175|csardas\ voucher\ benefits\ \$175|csardas\ voucher\ benefit\ for\ grandparents|csardas\ voucher\ benefits\ for\ grandparents|csardas\ voucher\ benefit\ for\ toddlers|csardas\ voucher\ benefits\ for\ toddlers|csardas\ voucher\ benefit\ for\ infants|csardas\ voucher\ benefits\ for\ infants|csardas\ voucher\ benefit\ for\ babies|csardas\ voucher\ benefits\ for\ babies|csardas\ voucher\ benefit\ for\ teens|csardas\ voucher\ benefits\ for\ teens|csardas\ voucher\ benefit\ for\ teenagers|csardas\ voucher\ benefits\ for\ teenagers|csardas\ voucher\ benefit\ for\ adults|csardas\ voucher\ benefits\ for\ adults|csardas\ voucher\ benefit\ for\ women|csardas\ voucher\ benefits\ for\ women|csardas\ voucher\ benefit\ for\ men|csardas\ voucher\ benefits\ for\ men|csardas\ voucher\ benefit\ for\ girls|csardas\ voucher\ benefits\ for\ girls|csardas\ voucher\ benefit\ for\ boys|csardas\ voucher\ benefits\ for\ boys|csardas\ voucher\ benefit\ ticket|csardas\ voucher\ benefits\ ticket|csardas\ voucher\ benefits\ voucher|csardas\ voucher\ benefit\ membership|csardas\ voucher\ benefits\ membership|csardas\ voucher\ benefit\ subscription|csardas\ voucher\ benefits\ subscription|csardas\ voucher\ benefit\ \$1500|csardas\ voucher\ benefits\ \$1500|csardas\ voucher\ benefit\ worth\ \$1500|csardas\ voucher\ benefits\ worth\ \$1500|csardas\ voucher\ benefit\ up\ to\ \$1500|csardas\ voucher\ benefits\ up\ to\ \$1500|csardas\ voucher\ benefit\ \$225|csardas\ voucher\ benefits\ \$225|csardas\ voucher\ benefit\ \$275|csardas\ voucher\ benefits\ \$275|csardas\ voucher\ benefit\ is\ included|csardas\ voucher\ benefits\ are\ included|csardas\ voucher\ benefit\ is\ provided|csardas\ voucher\ benefits\ are\ provided|csardas\ voucher\ benefit\ \-\ included|csardas\ voucher\ benefits\ \-\ included|csardas\ voucher\ benefit\ \-\ provided|csardas\ voucher\ benefits\ \-\ provided|a\ monthly\ csardas\ voucher\ benefit|a\ monthly\ csardas\ voucher\ benefits|the\ monthly\ csardas\ voucher\ benefit|csardas\ voucher\ benefit\ per\ month|csardas\ voucher\ benefits\ per\ month|csardas\ voucher\ benefit\ per\ year|csardas\ voucher\ benefits\ per\ year|csardas\ voucher\ benefit\ \(worth\ \$100\)|csardas\ voucher\ benefits\ \(worth\ \$100\)|csardas\ voucher\ benefit\ \&\ more|csardas\ voucher\ benefits\ \&\ more|csardas\ voucher\ benefit\ from\ day\ one|csardas\ voucher\ benefits\ from\ day\ one|csardas\ voucher\ benefit\ for\ every\ employee|csardas\ voucher\ benefits\ for\ every\ employee|csardas\ voucher\ benefit\ for\ each\ employee|csardas\ voucher\ benefits\ for\ each\ employee|csardas\ voucher\ benefit\ for\ every\ worker|csardas\ voucher\ benefits\ for\ every\ worker|csardas\ voucher\ benefit\ for\ each\ worker|csardas\ voucher\ benefits\ for\ each\ worker|csardas\ voucher\ benefit\ for\ employee|csardas\ voucher\ benefits\ for\ employee|csardas\ voucher\ benefit\ for\ worker|csardas\ voucher\ benefits\ for\ worker|csardas\ voucher\ benefit\ for\ all\ the\ staff|csardas\ voucher\ benefits\ for\ all\ the\ staff|csardas\ voucher\ benefit\ for\ all\ the\ employees|csardas\ voucher\ benefits\ for\ all\ the\ employees|csardas\ voucher\ benefit\ perks|csardas\ voucher\ benefits\ perks|csardas\ voucher\ benefit\ weekly|csardas\ voucher\ benefits\ weekly|csardas\ voucher\ benefit\ \$700|csardas\ voucher\ benefits\ \$700|csardas\ voucher\ benefit\ \$500|csardas\ voucher\ benefits\ \$500|csardas\ voucher\ benefit\ worth\ \$950|csardas\ voucher\ benefits\ worth\ \$950|csardas\ voucher\ benefit\ worth\ \$700|csardas\ voucher\ benefits\ worth\ \$700|csardas\ voucher\ benefit\ up\ to\ \$700|csardas\ voucher\ benefits\ up\ to\ \$700|csardas\ voucher\ benefit\ for\ sons|csardas\ voucher\ benefits\ for\ sons|csardas\ voucher\ benefit\ for\ daughters|csardas\ voucher\ benefits\ for\ daughters|csardas\ voucher\ benefit\ for\ siblings|csardas\ voucher\ benefits\ for\ siblings|csardas\ voucher\ benefit\ for\ brothers|csardas\ voucher\ benefits\ for\ brothers|csardas\ voucher\ benefit\ for\ sisters|csardas\ voucher\ benefits\ for\ sisters|csardas\ voucher\ benefit\ for\ husbands|csardas\ voucher\ benefits\ for\ husbands|csardas\ voucher\ benefit\ for\ wives|csardas\ voucher\ benefits\ for\ wives|csardas\ voucher\ benefit\ for\ grandchildren|csardas\ voucher\ benefits\ for\ grandchildren|csardas\ voucher\ benefit\ for\ nieces|csardas\ voucher\ benefits\ for\ nieces|csardas\ voucher\ benefit\ for\ nephews|csardas\ voucher\ benefits\ for\ nephews|csardas\ voucher\ benefit\ for\ uncles|csardas\ voucher\ benefits\ for\ uncles|csardas\ voucher\ benefit\ for\ aunts|csardas\ voucher\ benefits\ for\ aunts|csardas\ voucher\ benefit\ for\ cousins|csardas\ voucher\ benefits\ for\ cousins|csardas\ voucher\ benefit\ wallet|csardas\ voucher\ benefits\ wallet|csardas\ voucher\ benefit\ gift|csardas\ voucher\ benefits\ gift|csardas\ voucher\ benefit\ coupon|csardas\ voucher\ benefits\ coupon|csardas\ voucher\ benefit\ deal|csardas\ voucher\ benefits\ deal|csardas\ voucher\ benefit\ credit\ card|csardas\ voucher\ benefits\ credit\ card|csardas\ voucher\ benefit\ gift\ card|csardas\ voucher\ benefits\ gift\ card|csardas\ voucher\ benefit\ \$2000|csardas\ voucher\ benefits\ \$2000|csardas\ voucher\ benefit\ worth\ \$2000|csardas\ voucher\ benefits\ worth\ \$2000|csardas\ voucher\ benefit\ up\ to\ \$2000|csardas\ voucher\ benefits\ up\ to\ \$2000|csardas\ voucher\ benefit\ \$325|csardas\ voucher\ benefits\ \$325|csardas\ voucher\ benefit\ \$375|csardas\ voucher\ benefits\ \$375|csardas\ voucher\ benefit…|csardas\ voucher\ benefits…|csardas\ voucher\ benefit\ …|csardas\ voucher\ benefits\ …|csardas\ voucher\ benefit\-|csardas\ voucher\ benefits\-|csardas\ voucher\ benefit\ \-|csardas\ voucher\ benefits\ \-|csardas\ voucher\ benefit–|csardas\ voucher\ benefits–|csardas\ voucher\ benefit—|csardas\ voucher\ benefits—|csardas\ voucher\ benefit\ wallet\ for\ employees|csardas\ voucher\ benefits\ wallet\ for\ employees|csardas\ voucher\ benefit\ wallet\ for\ staff|csardas\ voucher\ benefits\ wallet\ for\ staff|csardas\ voucher\ benefit\ for\ in\-laws|csardas\ voucher\ benefits\ for\ in\-laws|csardas\ voucher\ benefit\ for\ stepchildren|csardas\ voucher\ benefits\ for\ stepchildren|csardas\ voucher\ benefit\ for\ stepkids|csardas\ voucher\ benefits\ for\ stepkids|csardas\ voucher\ benefit\ for\ foster\ children|csardas\ voucher\ benefits\ for\ foster\ children|csardas\ voucher\ benefit\ for\ adopted\ children|csardas\ voucher\ benefits\ for\ adopted\ children|csardas\ voucher\ benefit\ for\ godchildren|csardas\ voucher\ benefits\ for\ godchildren|csardas\ voucher\ benefit\ for\ grandsons|csardas\ voucher\ benefits\ for\ grandsons|csardas\ voucher\ benefit\ for\ granddaughters|csardas\ voucher\ benefits\ for\ granddaughters|csardas\ voucher\ benefit\ for\ great\-grandchildren|csardas\ voucher\ benefits\ for\ great\-grandchildren|csardas\ voucher\ benefit\ for\ parents\-in\-law|csardas\ voucher\ benefits\ for\ parents\-in\-law|csardas\ voucher\ benefit\ for\ mothers\-in\-law|csardas\ voucher\ benefits\ for\ mothers\-in\-law|csardas\ voucher\ benefit\ for\ fathers\-in\-law|csardas\ voucher\ benefits\ for\ fathers\-in\-law|csardas\ voucher\ benefit\ for\ sisters\-in\-law|csardas\ voucher\ benefits\ for\ sisters\-in\-law|csardas\ voucher\ benefit\ for\ brothers\-in\-law|csardas\ voucher\ benefits\ for\ brothers\-in\-law|csardas\ voucher\ benefit\ check|csardas\ voucher\ benefits\ check|csardas\ voucher\ benefit\ payout|csardas\ voucher\ benefits\ payout|csardas\ voucher\ benefit\ app|csardas\ voucher\ benefits\ app|csardas\ voucher\ benefit\ portal|csardas\ voucher\ benefits\ portal|csardas\ voucher\ benefit\ account|csardas\ voucher\ benefits\ account|csardas\ voucher\ benefit\ balance|csardas\ voucher\ benefits\ balance|csardas\ voucher\ benefit\ \$2500|csardas\ voucher\ benefits\ \$2500|csardas\ voucher\ benefit\ worth\ \$2500|csardas\ voucher\ benefits\ worth\ \$2500|csardas\ voucher\ benefit\ up\ to\ \$2500|csardas\ voucher\ benefits\ up\ to\ \$2500|csardas\ voucher\ benefit\ \$100|csardas\ voucher\ benefits\ \$100|csardas\ voucher\ benefit\ \$425|csardas\ voucher\ benefits\ \$425|csardas\ voucher\ benefit\ \$475|csardas\ voucher\ benefits\ \$475|csardas\ voucher\ benefit\ each\ month|csardas\ voucher\ benefits\ each\ month|csardas\ voucher\ benefit\ every\ month|csardas\ voucher\ benefits\ every\ month|csardas\ voucher\ benefit\ each\ year|csardas\ voucher\ benefits\ each\ year|csardas\ voucher\ benefit\ every\ year|csardas\ voucher\ benefits\ every\ year|csardas\ voucher\ benefit\ each\ week|csardas\ voucher\ benefits\ each\ week|csardas\ voucher\ benefit\ every\ week|csardas\ voucher\ benefits\ every\ week|csardas\ voucher\ benefit\ each\ day|csardas\ voucher\ benefits\ each\ day|csardas\ voucher\ benefit\ every\ day|csardas\ voucher\ benefits\ every\ day|csardas\ voucher\ benefit\ per\ week|csardas\ voucher\ benefits\ per\ week|csardas\ voucher\ benefit\ per\ day|csardas\ voucher\ benefits\ per\ day|csardas\ voucher\ benefit;|csardas\ voucher\ benefits;|csardas\ voucher\ benefit,|csardas\ voucher\ benefits,|csardas\ voucher\ benefit\ check\ for\ employees|csardas\ voucher\ benefits\ check\ for\ employees|csardas\ voucher\ benefit\ account\ for\ staff|csardas\ voucher\ benefits\ account\ for\ staff|free\ csardas\ voucher\ benefits\ for\ all\ staff|free\ csardas\ voucher\ benefit\ for\ all\ employees|free\ csardas\ voucher\ benefits\ for\ all\ employees|free\ csardas\ voucher\ benefits\ for\ team|free\ csardas\ voucher\ benefit\ for\ volunteers|free\ csardas\ voucher\ benefits\ for\ volunteers|free\ csardas\ voucher\ benefit\ for\ workers|free\ csardas\ voucher\ benefits\ for\ workers|free\ csardas\ voucher\ benefit\ for\ everyone|free\ csardas\ voucher\ benefits\ for\ everyone|free\ csardas\ voucher\ benefit\ for\ team\ members|free\ csardas\ voucher\ benefits\ for\ team\ members|free\ csardas\ voucher\ benefit\ for\ colleagues|free\ csardas\ voucher\ benefits\ for\ colleagues|includes\ csardas\ voucher\ benefit\ for\ staff|includes\ csardas\ voucher\ benefits\ for\ staff|includes\ csardas\ voucher\ benefit\ for\ employees|includes\ csardas\ voucher\ benefits\ for\ employees|includes\ csardas\ voucher\ benefit\ for\ all\ staff|includes\ csardas\ voucher\ benefits\ for\ all\ staff|includes\ csardas\ voucher\ benefit\ for\ all\ employees|includes\ csardas\ voucher\ benefits\ for\ all\ employees|includes\ csardas\ voucher\ benefit\ for\ team|includes\ csardas\ voucher\ benefits\ for\ team|includes\ csardas\ voucher\ benefit\ for\ volunteers|includes\ csardas\ voucher\ benefits\ for\ volunteers|includes\ csardas\ voucher\ benefit\ for\ workers|includes\ csardas\ voucher\ benefits\ for\ workers|includes\ csardas\ voucher\ benefit\ for\ everyone|includes\ csardas\ voucher\ benefits\ for\ everyone|includes\ csardas\ voucher\ benefit\ for\ team\ members|includes\ csardas\ voucher\ benefits\ for\ team\ members|includes\ csardas\ voucher\ benefit\ for\ colleagues|includes\ csardas\ voucher\ benefits\ for\ colleagues|with\ csardas\ voucher\ benefit\ for\ staff|with\ csardas\ voucher\ benefits\ for\ staff|with\ csardas\ voucher\ benefit\ for\ employees|with\ csardas\ voucher\ benefits\ for\ employees|with\ csardas\ voucher\ benefit\ for\ all\ staff|with\ csardas\ voucher\ benefits\ for\ all\ staff|with\ csardas\ voucher\ benefit\ for\ all\ employees|with\ csardas\ voucher\ benefits\ for\ all\ employees|with\ csardas\ voucher\ benefit\ for\ team|with\ csardas\ voucher\ benefits\ for\ team|with\ csardas\ voucher\ benefit\ for\ volunteers|with\ csardas\ voucher\ benefits\ for\ volunteers|with\ csardas\ voucher\ benefit\ for\ workers|with\ csardas\ voucher\ benefits\ for\ workers|with\ csardas\ voucher\ benefit\ for\ everyone|with\ csardas\ voucher\ benefits\ for\ everyone|with\ csardas\ voucher\ benefit\ for\ team\ members|with\ csardas\ voucher\ benefits\ for\ team\ members|with\ csardas\ voucher\ benefit\ for\ colleagues|with\ csardas\ voucher\ benefits\ for\ colleagues|our\ csardas\ voucher\ benefits\ for\ employees|our\ csardas\ voucher\ benefit\ for\ all\ staff|our\ csardas\ voucher\ benefits\ for\ all\ staff|our\ csardas\ voucher\ benefit\ for\ all\ employees|our\ csardas\ voucher\ benefits\ for\ all\ employees|our\ csardas\ voucher\ benefits\ for\ team|our\ csardas\ voucher\ benefit\ for\ volunteers|our\ csardas\ voucher\ benefits\ for\ volunteers|our\ csardas\ voucher\ benefit\ for\ workers|our\ csardas\ voucher\ benefits\ for\ workers|our\ csardas\ voucher\ benefit\ for\ everyone|our\ csardas\ voucher\ benefits\ for\ everyone|our\ csardas\ voucher\ benefit\ for\ team\ members|our\ csardas\ voucher\ benefits\ for\ team\ members|our\ csardas\ voucher\ benefit\ for\ colleagues|our\ csardas\ voucher\ benefits\ for\ colleagues|your\ csardas\ voucher\ benefits\ for\ staff|your\ csardas\ voucher\ benefit\ for\ employees|your\ csardas\ voucher\ benefits\ for\ employees|your\ csardas\ voucher\ benefit\ for\ all\ staff|your\ csardas\ voucher\ benefits\ for\ all\ staff|your\ csardas\ voucher\ benefit\ for\ all\ employees|your\ csardas\ voucher\ benefits\ for\ all\ employees|your\ csardas\ voucher\ benefit\ for\ team|your\ csardas\ voucher\ benefits\ for\ team|your\ csardas\ voucher\ benefit\ for\ volunteers|your\ csardas\ voucher\ benefits\ for\ volunteers|your\ csardas\ voucher\ benefit\ for\ workers|your\ csardas\ voucher\ benefits\ for\ workers|your\ csardas\ voucher\ benefit\ for\ everyone|your\ csardas\ voucher\ benefits\ for\ everyone|your\ csardas\ voucher\ benefit\ for\ team\ members|your\ csardas\ voucher\ benefits\ for\ team\ members|your\ csardas\ voucher\ benefit\ for\ colleagues|your\ csardas\ voucher\ benefits\ for\ colleagues|csardas\ voucher\ benefit\ for\ widows|csardas\ voucher\ benefits\ for\ widows|csardas\ voucher\ benefit\ for\ widowers|csardas\ voucher\ benefits\ for\ widowers|csardas\ voucher\ benefit\ for\ orphans|csardas\ voucher\ benefits\ for\ orphans|csardas\ voucher\ benefit\ for\ foster\ parents|csardas\ voucher\ benefits\ for\ foster\ parents|csardas\ voucher\ benefit\ for\ single\ parents|csardas\ voucher\ benefits\ for\ single\ parents|csardas\ voucher\ benefit\ for\ new\ parents|csardas\ voucher\ benefits\ for\ new\ parents|csardas\ voucher\ benefit\ for\ expecting\ mothers|csardas\ voucher\ benefits\ for\ expecting\ mothers|csardas\ voucher\ benefit\ for\ pregnant\ women|csardas\ voucher\ benefits\ for\ pregnant\ women|csardas\ voucher\ benefit\ helpline|csardas\ voucher\ benefits\ helpline|csardas\ voucher\ benefit\ hotline|csardas\ voucher\ benefits\ hotline|csardas\ voucher\ benefit\ center|csardas\ voucher\ benefits\ center|csardas\ voucher\ benefit\ centre|csardas\ voucher\ benefits\ centre|csardas\ voucher\ benefit\ office|csardas\ voucher\ benefits\ office|csardas\ voucher\ benefit\ desk|csardas\ voucher\ benefits\ desk|csardas\ voucher\ benefit\ line|csardas\ voucher\ benefits\ line|csardas\ voucher\ benefit\ \$3000|csardas\ voucher\ benefits\ \$3000|csardas\ voucher\ benefit\ worth\ \$3000|csardas\ voucher\ benefits\ worth\ \$3000|csardas\ voucher\ benefit\ up\ to\ \$3000|csardas\ voucher\ benefits\ up\ to\ \$3000|csardas\ voucher\ benefit\ \$525|csardas\ voucher\ benefits\ \$525|csardas\ voucher\ benefit\ \$575|csardas\ voucher\ benefits\ \$575|csardas\ voucher\ benefit\ twice\ a\ month|csardas\ voucher\ benefits\ twice\ a\ month|csardas\ voucher\ benefit\ twice\ a\ year|csardas\ voucher\ benefits\ twice\ a\ year|csardas\ voucher\ benefit\ once\ a\ month|csardas\ voucher\ benefits\ once\ a\ month|csardas\ voucher\ benefit\ once\ a\ year|csardas\ voucher\ benefits\ once\ a\ year|csardas\ voucher\ benefit\.\.|csardas\ voucher\ benefits\.\.|free\ csardas\-voucher\ benefit|free\ csardas\-voucher\ benefits|includes\ csardas\-voucher\ benefit|includes\ csardas\-voucher\ benefits|with\ csardas\-voucher\ benefit|with\ csardas\-voucher\ benefits|our\ csardas\-voucher\ benefit|our\ csardas\-voucher\ benefits|your\ csardas\-voucher\ benefit|your\ csardas\-voucher\ benefits|a\ csardas\-voucher\ benefits|the\ csardas\-voucher\ benefit|monthly\ csardas\-voucher\ benefit|monthly\ csardas\-voucher\ benefits|annual\ csardas\-voucher\ benefit|annual\ csardas\-voucher\ benefits|generous\ csardas\-voucher\ benefit|generous\ csardas\-voucher\ benefits|paid\ csardas\-voucher\ benefit|paid\ csardas\-voucher\ benefits|csardas\-voucher\ benefits\ for\ employees|csardas\-voucher\ benefits\ for\ all\ staff|csardas\-voucher\ benefits\ for\ all\ employees|csardas\-voucher\ benefits\ for\ team|csardas\-voucher\ benefit\ for\ volunteers|csardas\-voucher\ benefits\ for\ volunteers|csardas\-voucher\ benefit\ for\ workers|csardas\-voucher\ benefits\ for\ workers|csardas\-voucher\ benefit\ for\ everyone|csardas\-voucher\ benefits\ for\ everyone|csardas\-voucher\ benefit\ for\ team\ members|csardas\-voucher\ benefits\ for\ team\ members|csardas\-voucher\ benefit\ for\ colleagues|csardas\-voucher\ benefits\ for\ colleagues|csardas\-voucher\ benefit\ for\ contractors|csardas\-voucher\ benefits\ for\ contractors|csardas\-voucher\ benefit\ for\ interns|csardas\-voucher\ benefits\ for\ interns|csardas\-voucher\ benefit\ package|csardas\-voucher\ benefits\ package|csardas\-voucher\ benefit\ scheme|csardas\-voucher\ benefits\ scheme|csardas\-voucher\ benefit\ policy|csardas\-voucher\ benefits\ policy|csardas\-voucher\ benefit\ perk|csardas\-voucher\ benefits\ perk|csardas\-voucher\ benefit\ options|csardas\-voucher\ benefits\ options|csardas\ voucher\ benefit\ \$3500|csardas\ voucher\ benefits\ \$3500|csardas\ voucher\ benefit\ worth\ \$3500|csardas\ voucher\ benefits\ worth\ \$3500|csardas\ voucher\ benefit\ up\ to\ \$3500|csardas\ voucher\ benefits\ up\ to\ \$3500|csardas\ voucher\ benefit\ \$625|csardas\ voucher\ benefits\ \$625|csardas\ voucher\ benefit\ \$675|csardas\ voucher\ benefits\ \$675|csardas\ voucher\ benefit\ for\ stepparents|csardas\ voucher\ benefits\ for\ stepparents|csardas\ voucher\ benefit\ for\ stepmothers|csardas\ voucher\ benefits\ for\ stepmothers|csardas\ voucher\ benefit\ for\ stepfathers|csardas\ voucher\ benefits\ for\ stepfathers|csardas\ voucher\ benefit\ for\ godparents|csardas\ voucher\ benefits\ for\ godparents|csardas\ voucher\ benefit\ for\ godmothers|csardas\ voucher\ benefits\ for\ godmothers|csardas\ voucher\ benefit\ for\ godfathers|csardas\ voucher\ benefits\ for\ godfathers|csardas\ voucher\ benefit\ for\ boyfriends|csardas\ voucher\ benefits\ for\ boyfriends|csardas\ voucher\ benefit\ for\ girlfriends|csardas\ voucher\ benefits\ for\ girlfriends|csardas\ voucher\ benefit\ marketplace|csardas\ voucher\ benefits\ marketplace|csardas\ voucher\ benefit\ store|csardas\ voucher\ benefits\ store|csardas\ voucher\ benefit\ shop|csardas\ voucher\ benefits\ shop|csardas\ voucher\ benefit\ catalog|csardas\ voucher\ benefits\ catalog|csardas\ voucher\ benefit\ catalogue|csardas\ voucher\ benefits\ catalogue|csardas\ voucher\ benefit\ directory|csardas\ voucher\ benefits\ directory|csardas\ voucher\ benefit\ guide|csardas\ voucher\ benefits\ guide|csardas\ voucher\ benefit\ handbook|csardas\ voucher\ benefits\ handbook|csardas\ voucher\ benefit\ every\ other\ month|csardas\ voucher\ benefits\ every\ other\ month|csardas\ voucher\ benefit\ every\ other\ year|csardas\ voucher\ benefits\ every\ other\ year|csardas\ voucher\ benefit\ every\ other\ week|csardas\ voucher\ benefits\ every\ other\ week|csardas\ voucher\ benefit\ twice\ weekly|csardas\ voucher\ benefits\ twice\ weekly|csardas\ voucher\ benefit\ twice\ monthly|csardas\ voucher\ benefits\ twice\ monthly|csardas\ voucher\ benefit\ twice\ yearly|csardas\ voucher\ benefits\ twice\ yearly|csardas\ voucher\ benefit\ once\ weekly|csardas\ voucher\ benefits\ once\ weekly|csardas\ voucher\ benefits\.\.\.|"csardas\ voucher\ benefit"|"csardas\ voucher\ benefits"|'csardas\ voucher\ benefit'|'csardas\ voucher\ benefits'|“csardas\ voucher\ benefit”|“csardas\ voucher\ benefits”|‘csardas\ voucher\ benefit’|‘csardas\ voucher\ benefits’|\[csardas\ voucher\ benefit\]|\[csardas\ voucher\ benefits\]|\{csardas\ voucher\ benefit\}|\{csardas\ voucher\ benefits\}|«csardas\ voucher\ benefit»|«csardas\ voucher\ benefits»|\(csardas\ voucher\ benefit|\(csardas\ voucher\ benefits|\[csardas\ voucher\ benefit|\[csardas\ voucher\ benefits|csardas​\ voucher\ benefit|csardas​\ voucher\ benefits|csardas\ voucher\ bene​fit|csardas\ voucher\ bene​fits|csardas‌\ voucher\ benefit|csardas‌\ voucher\ benefits|csardas\ voucher\ bene‌fit|csardas\ voucher\ bene‌fits|csardas‍\ voucher\ benefit|csardas‍\ voucher\ benefits|csardas\ voucher\ bene‍fit|csardas\ voucher\ bene‍fits|csardas­\ voucher\ benefit|csardas­\ voucher\ benefits|csardas\ voucher\ bene­fit|csardas\ voucher\ bene­fits|csardas⁠\ voucher\ benefit|csardas⁠\ voucher\ benefits|csardas\ voucher\ bene⁠fit|csardas\ voucher\ bene⁠fits|csardas﻿\ voucher\ benefit|csardas﻿\ voucher\ benefits|csardas\ voucher\ bene﻿fit|csardas\ voucher\ bene﻿fits|csardas\ voucher\ benefit\ \&\ perks|csardas\ voucher\ benefits\ \&\ perks|csardas\ voucher\ benefit\ \+\ perks|csardas\ voucher\ benefits\ \+\ perks|csardas\ voucher\ benefit\ \&\ benefits|csardas\ voucher\ benefits\ \&\ benefits|csardas\ voucher\ benefit\ \+\ benefits|csardas\ voucher\ benefits\ \+\ benefits|csardas\ voucher\ benefit\ \&\ extras|csardas\ voucher\ benefits\ \&\ extras|csardas\ voucher\ benefit\ \+\ extras|csardas\ voucher\ benefits\ \+\ extras|plus\ csardas\ voucher\ benefit|plus\ csardas\ voucher\ benefits|plus\ csardas\ voucher\ benefit\ program|plus\ csardas\ voucher\ benefits\ program|also\ csardas\ voucher\ benefit|also\ csardas\ voucher\ benefits|also\ csardas\ voucher\ benefit\ program|also\ csardas\ voucher\ benefits\ program|our\ csardas\ voucher\ benefit\ scheme|our\ csardas\ voucher\ benefits\ scheme|our\ csardas\ voucher\ benefit\ perk|our\ csardas\ voucher\ benefits\ perk|your\ csardas\ voucher\ benefits\ program|your\ csardas\ voucher\ benefits\ plan|your\ csardas\ voucher\ benefit\ package|your\ csardas\ voucher\ benefits\ package|your\ csardas\ voucher\ benefit\ scheme|your\ csardas\ voucher\ benefits\ scheme|your\ csardas\ voucher\ benefit\ perk|your\ csardas\ voucher\ benefits\ perk|the\ csardas\ voucher\ benefits\ program|the\ csardas\ voucher\ benefits\ scheme|the\ csardas\ voucher\ benefits\ perk|a\ csardas\ voucher\ benefits\ scheme|a\ csardas\ voucher\ benefits\ perk|free\ csardas\ voucher\ benefit\ package|free\ csardas\ voucher\ benefits\ package|free\ csardas\ voucher\ benefit\ scheme|free\ csardas\ voucher\ benefits\ scheme|free\ csardas\ voucher\ benefit\ perk|free\ csardas\ voucher\ benefits\ perk|staff\ csardas\ voucher\ benefits\ program|staff\ csardas\ voucher\ benefit\ plan|staff\ csardas\ voucher\ benefits\ plan|staff\ csardas\ voucher\ benefit\ package|staff\ csardas\ voucher\ benefits\ package|staff\ csardas\ voucher\ benefit\ scheme|staff\ csardas\ voucher\ benefits\ scheme|staff\ csardas\ voucher\ benefit\ perk|staff\ csardas\ voucher\ benefits\ perk|employee\ csardas\ voucher\ benefits\ plan|employee\ csardas\ voucher\ benefit\ package|employee\ csardas\ voucher\ benefits\ package|employee\ csardas\ voucher\ benefit\ scheme|employee\ csardas\ voucher\ benefits\ scheme|employee\ csardas\ voucher\ benefit\ perk|employee\ csardas\ voucher\ benefits\ perk|monthly\ csardas\ voucher\ benefit\ scheme|monthly\ csardas\ voucher\ benefits\ scheme|monthly\ csardas\ voucher\ benefit\ perk|monthly\ csardas\ voucher\ benefits\ perk|annual\ csardas\ voucher\ benefits\ program|annual\ csardas\ voucher\ benefits\ plan|annual\ csardas\ voucher\ benefits\ package|annual\ csardas\ voucher\ benefit\ scheme|annual\ csardas\ voucher\ benefits\ scheme|annual\ csardas\ voucher\ benefit\ perk|annual\ csardas\ voucher\ benefits\ perk|generous\ csardas\ voucher\ benefits\ plan|generous\ csardas\ voucher\ benefits\ package|generous\ csardas\ voucher\ benefit\ scheme|generous\ csardas\ voucher\ benefits\ scheme|generous\ csardas\ voucher\ benefit\ perk|generous\ csardas\ voucher\ benefits\ perk|paid\ csardas\ voucher\ benefit\ program|paid\ csardas\ voucher\ benefits\ program|paid\ csardas\ voucher\ benefit\ plan|paid\ csardas\ voucher\ benefits\ plan|paid\ csardas\ voucher\ benefit\ package|paid\ csardas\ voucher\ benefits\ package|paid\ csardas\ voucher\ benefit\ scheme|paid\ csardas\ voucher\ benefits\ scheme|paid\ csardas\ voucher\ benefit\ perk|paid\ csardas\ voucher\ benefits\ perk|includes\ csardas\ voucher\ benefits\ program|includes\ csardas\ voucher\ benefit\ plan|includes\ csardas\ voucher\ benefits\ plan|includes\ csardas\ voucher\ benefit\ package|includes\ csardas\ voucher\ benefits\ package|includes\ csardas\ voucher\ benefit\ scheme|includes\ csardas\ voucher\ benefits\ scheme|includes\ csardas\ voucher\ benefit\ perk|includes\ csardas\ voucher\ benefits\ perk|with\ csardas\ voucher\ benefit\ program|with\ csardas\ voucher\ benefits\ program|with\ csardas\ voucher\ benefit\ plan|with\ csardas\ voucher\ benefits\ plan|with\ csardas\ voucher\ benefit\ package|with\ csardas\ voucher\ benefits\ package|with\ csardas\ voucher\ benefit\ scheme|with\ csardas\ voucher\ benefits\ scheme|with\ csardas\ voucher\ benefit\ perk|with\ csardas\ voucher\ benefits\ perk|csardas\ voucher\ benefit\ for\ fiances|csardas\ voucher\ benefits\ for\ fiances|csardas\ voucher\ benefit\ for\ fiancees|csardas\ voucher\ benefits\ for\ fiancees|csardas\ voucher\ benefit\ for\ roommates|csardas\ voucher\ benefits\ for\ roommates|csardas\ voucher\ benefit\ for\ housemates|csardas\ voucher\ benefits\ for\ housemates|csardas\ voucher\ benefit\ for\ neighbors|csardas\ voucher\ benefits\ for\ neighbors|csardas\ voucher\ benefit\ for\ neighbours|csardas\ voucher\ benefits\ for\ neighbours|csardas\ voucher\ benefit\ for\ guests|csardas\ voucher\ benefits\ for\ guests|csardas\ voucher\ benefit\ for\ visitors|csardas\ voucher\ benefits\ for\ visitors|csardas\ voucher\ benefit\ lounge|csardas\ voucher\ benefits\ lounge|csardas\ voucher\ benefit\ room|csardas\ voucher\ benefits\ room|csardas\ voucher\ benefit\ space|csardas\ voucher\ benefits\ space|csardas\ voucher\ benefit\ area|csardas\ voucher\ benefits\ area|csardas\ voucher\ benefit\ zone|csardas\ voucher\ benefits\ zone|csardas\ voucher\ benefit\ corner|csardas\ voucher\ benefits\ corner|csardas\ voucher\ benefit\ hub|csardas\ voucher\ benefits\ hub|csardas\ voucher\ benefit\ club|csardas\ voucher\ benefits\ club|csardas\ voucher\ benefit\ \$4000|csardas\ voucher\ benefits\ \$4000|csardas\ voucher\ benefit\ worth\ \$4000|csardas\ voucher\ benefits\ worth\ \$4000|csardas\ voucher\ benefit\ up\ to\ \$4000|csardas\ voucher\ benefits\ up\ to\ \$4000|csardas\ voucher\ benefit\ \$725|csardas\ voucher\ benefits\ \$725|csardas\ voucher\ benefit\ \$775|csardas\ voucher\ benefits\ \$775|csardas\ voucher\ benefit\ every\ fortnight|csardas\ voucher\ benefits\ every\ fortnight|csardas\ voucher\ benefit\ fortnightly|csardas\ voucher\ benefits\ fortnightly|csardas\ voucher\ benefit\ biweekly|csardas\ voucher\ benefits\ biweekly|csardas\ voucher\ benefit\ every\ two\ weeks|csardas\ voucher\ benefits\ every\ two\ weeks|csardas\ voucher\ benefit\ every\ two\ months|csardas\ voucher\ benefits\ every\ two\ months|csardas\ voucher\ benefit\~|csardas\ voucher\ benefits\~|csardas\ voucher\ benefit\*|csardas\ voucher\ benefits\*|csardas\ voucher\ benefit\ for\ landlords|csardas\ voucher\ benefits\ for\ landlords|csardas\ voucher\ benefit\ for\ landladies|csardas\ voucher\ benefits\ for\ landladies|csardas\ voucher\ benefit\ for\ tenants|csardas\ voucher\ benefits\ for\ tenants|csardas\ voucher\ benefit\ for\ renters|csardas\ voucher\ benefits\ for\ renters|csardas\ voucher\ benefit\ for\ homeowners|csardas\ voucher\ benefits\ for\ homeowners|csardas\ voucher\ benefit\ for\ residents|csardas\ voucher\ benefits\ for\ residents|csardas\ voucher\ benefit\ for\ occupants|csardas\ voucher\ benefits\ for\ occupants|csardas\ voucher\ benefit\ for\ dwellers|csardas\ voucher\ benefits\ for\ dwellers|csardas\ voucher\ benefit\ for\ lodgers|csardas\ voucher\ benefits\ for\ lodgers|csardas\ voucher\ benefit\ for\ boarders|csardas\ voucher\ benefits\ for\ boarders|csardas\ voucher\ benefit\ arena|csardas\ voucher\ benefits\ arena|csardas\ voucher\ benefit\ stadium|csardas\ voucher\ benefits\ stadium|csardas\ voucher\ benefit\ venue|csardas\ voucher\ benefits\ venue|csardas\ voucher\ benefit\ campus|csardas\ voucher\ benefits\ campus|csardas\ voucher\ benefit\ facility|csardas\ voucher\ benefits\ facility|csardas\ voucher\ benefit\ complex|csardas\ voucher\ benefits\ complex|csardas\ voucher\ benefit\ pavilion|csardas\ voucher\ benefits\ pavilion|csardas\ voucher\ benefit\ terrace|csardas\ voucher\ benefits\ terrace|csardas\ voucher\ benefit\ balcony|csardas\ voucher\ benefits\ balcony|csardas\ voucher\ benefit\ deck|csardas\ voucher\ benefits\ deck|csardas\ voucher\ benefit\ patio|csardas\ voucher\ benefits\ patio|csardas\ voucher\ benefit\ \$4500|csardas\ voucher\ benefits\ \$4500|csardas\ voucher\ benefit\ worth\ \$4500|csardas\ voucher\ benefits\ worth\ \$4500|csardas\ voucher\ benefit\ up\ to\ \$4500|csardas\ voucher\ benefits\ up\ to\ \$4500|csardas\ voucher\ benefit\ \$825|csardas\ voucher\ benefits\ \$825|csardas\ voucher\ benefit\ \$875|csardas\ voucher\ benefits\ \$875|csardas\ voucher\ benefit\ each\ quarter|csardas\ voucher\ benefits\ each\ quarter|csardas\ voucher\ benefit\ per\ quarter|csardas\ voucher\ benefits\ per\ quarter|csardas\ voucher\ benefit\ every\ semester|csardas\ voucher\ benefits\ every\ semester|csardas\ voucher\ benefit\ each\ semester|csardas\ voucher\ benefits\ each\ semester|csardas\ voucher\ benefit\ per\ semester|csardas\ voucher\ benefits\ per\ semester|csardas\ voucher\ benefit\ every\ trimester|csardas\ voucher\ benefits\ every\ trimester|csardas\ voucher\ benefit\^|csardas\ voucher\ benefits\^|csardas\ voucher\ benefit\#|csardas\ voucher\ benefits\#|csardas\ voucher\ benefit@|csardas\ voucher\ benefits@|•csardas\ voucher\ benefit|•csardas\ voucher\ benefits|\*\ csardas\ voucher\ benefit|\*\ csardas\ voucher\ benefits|>\ csardas\ voucher\ benefit|>\ csardas\ voucher\ benefits|—\ csardas\ voucher\ benefit|—\ csardas\ voucher\ benefits|–\ csardas\ voucher\ benefit|–\ csardas\ voucher\ benefits|enjoy\ csardas\ voucher\ benefit|enjoy\ csardas\ voucher\ benefits|enjoy\ csardas\ voucher\ benefit\ program|enjoy\ csardas\ voucher\ benefits\ program|get\ csardas\ voucher\ benefit|get\ csardas\ voucher\ benefits|get\ csardas\ voucher\ benefit\ program|get\ csardas\ voucher\ benefits\ program|receive\ csardas\ voucher\ benefit|receive\ csardas\ voucher\ benefits|receive\ csardas\ voucher\ benefit\ program|receive\ csardas\ voucher\ benefits\ program|offering\ csardas\ voucher\ benefit|offering\ csardas\ voucher\ benefits|offering\ csardas\ voucher\ benefit\ program|offering\ csardas\ voucher\ benefits\ program|providing\ csardas\ voucher\ benefit|providing\ csardas\ voucher\ benefits|providing\ csardas\ voucher\ benefit\ program|providing\ csardas\ voucher\ benefits\ program|featuring\ csardas\ voucher\ benefit|featuring\ csardas\ voucher\ benefits|featuring\ csardas\ voucher\ benefit\ program|featuring\ csardas\ voucher\ benefits\ program|csardas\ voucher\ benefit\ \&\ rewards|csardas\ voucher\ benefits\ \&\ rewards|csardas\ voucher\ benefit\ \+\ rewards|csardas\ voucher\ benefits\ \+\ rewards|csardas\ voucher\ benefit\ \&\ savings|csardas\ voucher\ benefits\ \&\ savings|csardas\ voucher\ benefit\ \+\ savings|csardas\ voucher\ benefits\ \+\ savings|csardas\ voucher\ benefit\ \&\ discounts|csardas\ voucher\ benefits\ \&\ discounts|csardas\ voucher\ benefit\ \+\ discounts|csardas\ voucher\ benefits\ \+\ discounts|‹csardas\ voucher\ benefit›|‹csardas\ voucher\ benefits›|„csardas\ voucher\ benefit“|„csardas\ voucher\ benefits“|〈csardas\ voucher\ benefit〉|〈csardas\ voucher\ benefits〉|​csardas\ voucher\ benefit|​csardas\ voucher\ benefits|csardas\ voucher\ benefit​|csardas\ voucher\ benefits​|⁠csardas\ voucher\ benefit|⁠csardas\ voucher\ benefits|csardas\ voucher\ benefit⁠|csardas\ voucher\ benefits⁠|﻿csardas\ voucher\ benefit|﻿csardas\ voucher\ benefits|csardas\ voucher\ benefit﻿|csardas\ voucher\ benefits﻿|great\ csardas\ voucher\ benefit|great\ csardas\ voucher\ benefits|great\ csardas\ voucher\ benefit\ program|discounted\ csardas\ voucher\ benefit|discounted\ csardas\ voucher\ benefits|discounted\ csardas\ voucher\ benefit\ program|employer\-paid\ csardas\ voucher\ benefit|employer\-paid\ csardas\ voucher\ benefits|employer\-paid\ csardas\ voucher\ benefit\ program|company\-paid\ csardas\ voucher\ benefit|company\-paid\ csardas\ voucher\ benefits|company\-paid\ csardas\ voucher\ benefit\ program|exclusive\ csardas\ voucher\ benefit|exclusive\ csardas\ voucher\ benefits|exclusive\ csardas\ voucher\ benefit\ program|premium\ csardas\ voucher\ benefit|premium\ csardas\ voucher\ benefits|premium\ csardas\ voucher\ benefit\ program|csardas\ voucher\ benefit\ after\ probation|csardas\ voucher\ benefits\ after\ probation|csardas\ voucher\ benefit\ for\ part\-time\ employees|csardas\ voucher\ benefits\ for\ part\-time\ employees|csardas\ voucher\ benefit\ for\ full\-time\ employees|csardas\ voucher\ benefits\ for\ full\-time\ employees|csardas\ voucher\ benefit\?\?|csardas\ voucher\ benefits\?\?|csardas\ voucher\ benefits!\?|csardas\ voucher\ benefit\ for\ customers|csardas\ voucher\ benefits\ for\ customers|csardas\ voucher\ benefit\ for\ clients|csardas\ voucher\ benefits\ for\ clients|csardas\ voucher\ benefits\ for\ members|csardas\ voucher\ benefit\ for\ subscribers|csardas\ voucher\ benefits\ for\ subscribers|csardas\ voucher\ benefit\ for\ patrons|csardas\ voucher\ benefits\ for\ patrons|csardas\ voucher\ benefit\ for\ shoppers|csardas\ voucher\ benefits\ for\ shoppers|csardas\ voucher\ benefit\ for\ buyers|csardas\ voucher\ benefits\ for\ buyers|csardas\ voucher\ benefit\ for\ users|csardas\ voucher\ benefits\ for\ users|csardas\ voucher\ benefit\ studio|csardas\ voucher\ benefits\ studio|csardas\ voucher\ benefit\ gymnasium|csardas\ voucher\ benefits\ gymnasium|csardas\ voucher\ benefit\ courtyard|csardas\ voucher\ benefits\ courtyard|csardas\ voucher\ benefit\ garden|csardas\ voucher\ benefits\ garden|csardas\ voucher\ benefit\ rooftop|csardas\ voucher\ benefits\ rooftop|csardas\ voucher\ benefit\ clubhouse|csardas\ voucher\ benefits\ clubhouse|csardas\ voucher\ benefit\ lodge|csardas\ voucher\ benefits\ lodge|csardas\ voucher\ benefit\ resort|csardas\ voucher\ benefits\ resort|csardas\ voucher\ benefit\ \$5000|csardas\ voucher\ benefits\ \$5000|csardas\ voucher\ benefit\ worth\ \$5000|csardas\ voucher\ benefits\ worth\ \$5000|csardas\ voucher\ benefit\ up\ to\ \$5000|csardas\ voucher\ benefits\ up\ to\ \$5000|csardas\ voucher\ benefit\ \$925|csardas\ voucher\ benefits\ \$925|csardas\ voucher\ benefit\ \$975|csardas\ voucher\ benefits\ \$975|csardas\ voucher\ benefit\ per\ annum|csardas\ voucher\ benefits\ per\ annum|csardas\ voucher\ benefit\ each\ trimester|csardas\ voucher\ benefits\ each\ trimester|csardas\ voucher\ benefit\ per\ trimester|csardas\ voucher\ benefits\ per\ trimester|csardas\ voucher\ benefit\ every\ academic\ year|csardas\ voucher\ benefits\ every\ academic\ year|csardas\ voucher\ benefit\ each\ academic\ year|csardas\ voucher\ benefits\ each\ academic\ year|claim\ csardas\ voucher\ benefit|claim\ csardas\ voucher\ benefits|redeem\ csardas\ voucher\ benefit|redeem\ csardas\ voucher\ benefits|unlock\ csardas\ voucher\ benefit|unlock\ csardas\ voucher\ benefits|access\ csardas\ voucher\ benefit|access\ csardas\ voucher\ benefits|explore\ csardas\ voucher\ benefit|explore\ csardas\ voucher\ benefits|discover\ csardas\ voucher\ benefit|discover\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ \&\ bonuses|csardas\ voucher\ benefits\ \&\ bonuses|csardas\ voucher\ benefit\ \+\ bonuses|csardas\ voucher\ benefits\ \+\ bonuses|csardas\ voucher\ benefit\ \&\ offers|csardas\ voucher\ benefits\ \&\ offers|csardas\ voucher\ benefit\ \+\ offers|csardas\ voucher\ benefits\ \+\ offers|csardas\ voucher\ benefit\ \&\ deals|csardas\ voucher\ benefits\ \&\ deals|csardas\ voucher\ benefit\ \+\ deals|csardas\ voucher\ benefits\ \+\ deals|《csardas\ voucher\ benefit》|《csardas\ voucher\ benefits》|「csardas\ voucher\ benefit」|「csardas\ voucher\ benefits」|【csardas\ voucher\ benefit】|【csardas\ voucher\ benefits】|csardas\ voucher\ benefit%|csardas\ voucher\ benefits%|amazing\ csardas\ voucher\ benefit|amazing\ csardas\ voucher\ benefits|amazing\ csardas\ voucher\ benefit\ program|wonderful\ csardas\ voucher\ benefit|wonderful\ csardas\ voucher\ benefits|wonderful\ csardas\ voucher\ benefit\ program|outstanding\ csardas\ voucher\ benefit|outstanding\ csardas\ voucher\ benefits|outstanding\ csardas\ voucher\ benefit\ program|exceptional\ csardas\ voucher\ benefit|exceptional\ csardas\ voucher\ benefits|exceptional\ csardas\ voucher\ benefit\ program|special\ csardas\ voucher\ benefit|special\ csardas\ voucher\ benefits|special\ csardas\ voucher\ benefit\ program|unique\ csardas\ voucher\ benefit|unique\ csardas\ voucher\ benefits|unique\ csardas\ voucher\ benefit\ program|\$200\ csardas\ voucher\ benefit|\$200\ csardas\ voucher\ benefits|\$500\ csardas\ voucher\ benefit|\$500\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ up\ to\ \$500|csardas\ voucher\ benefits\ up\ to\ \$500|csardas\ voucher\ benefit\ on\ fridays|csardas\ voucher\ benefits\ on\ fridays|csardas\ voucher\ benefit\ on\ weekends|csardas\ voucher\ benefits\ on\ weekends|csardas\ voucher\ benefit\ every\ friday|csardas\ voucher\ benefit\ each\ friday|csardas\ voucher\ benefit\ for\ athletes|csardas\ voucher\ benefits\ for\ athletes|csardas\ voucher\ benefit\ for\ players|csardas\ voucher\ benefits\ for\ players|csardas\ voucher\ benefit\ for\ coaches|csardas\ voucher\ benefits\ for\ coaches|csardas\ voucher\ benefit\ for\ referees|csardas\ voucher\ benefits\ for\ referees|csardas\ voucher\ benefit\ for\ spectators|csardas\ voucher\ benefits\ for\ spectators|csardas\ voucher\ benefit\ for\ fans|csardas\ voucher\ benefits\ for\ fans|csardas\ voucher\ benefit\ for\ supporters|csardas\ voucher\ benefits\ for\ supporters|csardas\ voucher\ benefit\ field|csardas\ voucher\ benefits\ field|csardas\ voucher\ benefit\ court|csardas\ voucher\ benefits\ court|csardas\ voucher\ benefit\ pitch|csardas\ voucher\ benefits\ pitch|csardas\ voucher\ benefit\ rink|csardas\ voucher\ benefits\ rink|csardas\ voucher\ benefit\ pool|csardas\ voucher\ benefits\ pool|csardas\ voucher\ benefit\ track|csardas\ voucher\ benefits\ track|csardas\ voucher\ benefit\ trail|csardas\ voucher\ benefits\ trail|csardas\ voucher\ benefit\ beach|csardas\ voucher\ benefits\ beach|csardas\ voucher\ benefit\ \$5500|csardas\ voucher\ benefits\ \$5500|csardas\ voucher\ benefit\ worth\ \$5500|csardas\ voucher\ benefits\ worth\ \$5500|csardas\ voucher\ benefit\ up\ to\ \$5500|csardas\ voucher\ benefits\ up\ to\ \$5500|csardas\ voucher\ benefit\ \$1025|csardas\ voucher\ benefits\ \$1025|csardas\ voucher\ benefit\ \$1075|csardas\ voucher\ benefits\ \$1075|csardas\ voucher\ benefit\ each\ season|csardas\ voucher\ benefits\ each\ season|csardas\ voucher\ benefit\ per\ season|csardas\ voucher\ benefits\ per\ season|csardas\ voucher\ benefit\ every\ term|csardas\ voucher\ benefits\ every\ term|csardas\ voucher\ benefit\ each\ term|csardas\ voucher\ benefits\ each\ term|csardas\ voucher\ benefit\ per\ term|csardas\ voucher\ benefits\ per\ term|join\ csardas\ voucher\ benefit|join\ csardas\ voucher\ benefits|try\ csardas\ voucher\ benefit|try\ csardas\ voucher\ benefits|book\ csardas\ voucher\ benefit|book\ csardas\ voucher\ benefits|reserve\ csardas\ voucher\ benefit|reserve\ csardas\ voucher\ benefits|schedule\ csardas\ voucher\ benefit|schedule\ csardas\ voucher\ benefits|attend\ csardas\ voucher\ benefit|attend\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ \&\ prizes|csardas\ voucher\ benefits\ \&\ prizes|csardas\ voucher\ benefit\ \+\ prizes|csardas\ voucher\ benefits\ \+\ prizes|csardas\ voucher\ benefit\ \&\ gifts|csardas\ voucher\ benefits\ \&\ gifts|csardas\ voucher\ benefit\ \+\ gifts|csardas\ voucher\ benefits\ \+\ gifts|csardas\ voucher\ benefit\ \&\ treats|csardas\ voucher\ benefits\ \&\ treats|csardas\ voucher\ benefit\ \+\ treats|csardas\ voucher\ benefits\ \+\ treats|〔csardas\ voucher\ benefit〕|〔csardas\ voucher\ benefits〕|『csardas\ voucher\ benefit』|『csardas\ voucher\ benefits』|csardas\ voucher\ benefit_|csardas\ voucher\ benefits_|csardas\ voucher\ benefit>|csardas\ voucher\ benefits>|our\ weekly\ csardas\ voucher\ benefit|our\ weekly\ csardas\ voucher\ benefits|our\ monthly\ csardas\ voucher\ benefit|our\ monthly\ csardas\ voucher\ benefits|csardas\ voucher\ benefits\ of\ \$75|weekly\ csardas\ voucher\ benefits\ package|csardas\ voucher\ benefit\ for\ casual\ staff|csardas\ voucher\ benefits\ for\ casual\ staff|csardas\ voucher\ benefit\ for\ agency\ staff|csardas\ voucher\ benefits\ for\ agency\ staff|csardas\ voucher\ benefit\ for\ associates|csardas\ voucher\ benefits\ for\ associates|csardas\ voucher\ benefit\ for\ consultants|csardas\ voucher\ benefits\ for\ consultants|csardas\ voucher\ benefit\ for\ bar\ staff|csardas\ voucher\ benefits\ for\ bar\ staff|csardas\ voucher\ benefit\ for\ leadership|csardas\ voucher\ benefits\ for\ leadership|csardas\ voucher\ benefit\ for\ supervisors|csardas\ voucher\ benefits\ for\ supervisors|csardas\ voucher\ benefit\ of\ 200\ dollars|csardas\ voucher\ benefits\ of\ 200\ dollars|csardas\ voucher\ benefit\ for\ employees\ only|csardas\ voucher\ benefits\ for\ employees\ only|csardas\ voucher\ benefit\ up\ to\ \$50|csardas\ voucher\ benefits\ up\ to\ \$50|csardas\ voucher\ benefit\ \$50|csardas\ voucher\ benefits\ \$50|csardas\ voucher\ benefit\ \-\ free|csardas\ voucher\ benefits\ \-\ free|csardas\ voucher\ benefit\ starting\ now|csardas\ voucher\ benefits\ starting\ now|unlimited\ csardas\ voucher\ benefit|unlimited\ csardas\ voucher\ benefits|unlimited\ csardas\ voucher\ benefit\ program|full\ csardas\ voucher\ benefit|full\ csardas\ voucher\ benefits|full\ csardas\ voucher\ benefit\ program|comprehensive\ csardas\ voucher\ benefit|comprehensive\ csardas\ voucher\ benefits|comprehensive\ csardas\ voucher\ benefit\ program|onsite\ csardas\ voucher\ benefit|onsite\ csardas\ voucher\ benefits|onsite\ csardas\ voucher\ benefit\ program|on\-site\ csardas\ voucher\ benefit|on\-site\ csardas\ voucher\ benefits|on\-site\ csardas\ voucher\ benefit\ program|csardas\ voucher\ benefit\ programme|csardas\ voucher\ benefits\ programme|csardas\ voucher\ benefit\ programmes|csardas\ voucher\ benefit\ \(annual\)|csardas\ voucher\ benefits\ \(annual\)|csardas\ voucher\ benefit\ covered|csardas\ voucher\ benefits\ covered|csardas\ voucher\ benefit\ upon\ joining|csardas\ voucher\ benefits\ upon\ joining|csardas\ voucher\ benefit\ on\ joining|csardas\ voucher\ benefit\ when\ you\ join|csardas\ voucher\ benefit\ program:|csardas\ voucher\ benefit\ program\?|csardas\ voucher\ benefits\ program:|\*\*csardas\ voucher\ benefit\ program\*\*|\*csardas\ voucher\ benefit\ program\*|csardas\ voucher\ benefit\ deals|csardas\ voucher\ benefit\ offers|csardas\ voucher\ benefits\ deals|csardas\ voucher\ benefits\ offers|csardas\ voucher\ benefit\ included\?|csardas\ voucher\ benefits\ included\?|csardas\ voucher\ benefit\ guaranteed|csardas\ voucher\ benefits\ guaranteed|csardas\ voucher\ benefit\ on\ us|csardas\ voucher\ benefits\ on\ us|csardas\ voucher\ benefit\ too|csardas\ voucher\ benefits\ too|csardas\ voucher\ benefit\ in\ pay|csardas\ voucher\ benefits\ in\ pay|csardas\ voucher\ benefit\ \(level\ 2\)|csardas\ voucher\ benefits\ \(level\ 2\)|csardas\ voucher\ benefit\ level\ 2|csardas\ voucher\ benefits\ level\ 2|csardas\ voucher\ benefit\ \(level\ 3\)|csardas\ voucher\ benefit\ level\ 3|csardas\ voucher\ benefit\ \(optional\)|csardas\ voucher\ benefits\ \(optional\)|csardas\ voucher\ benefit\ \(voluntary\)|csardas\ voucher\ benefits\ \(voluntary\)|csardas\ voucher\ benefit\ \(elective\)|csardas\ voucher\ benefits\ \(elective\)|csardas\ voucher\ benefit\ \(extra\)|csardas\ voucher\ benefits\ \(extra\)|csardas\ voucher\ benefit\ \(bonus\)|csardas\ voucher\ benefits\ \(bonus\)|csardas\ voucher\ benefit\ \(additional\)|csardas\ voucher\ benefits\ \(additional\)|csardas\ voucher\ benefit\ \(available\)|csardas\ voucher\ benefits\ \(available\)|csardas\ voucher\ benefit\ \(offered\)|csardas\ voucher\ benefits\ \(offered\)|csardas\ voucher\ benefit\ \(provided\)|csardas\ voucher\ benefits\ \(provided\)|csardas\ voucher\ benefit\ \(complimentary\)|csardas\ voucher\ benefits\ \(complimentary\)|csardas\ voucher\ benefit\ \(free\ of\ charge\)|csardas\ voucher\ benefits\ \(free\ of\ charge\)|csardas\ voucher\ benefit\ \(at\ no\ cost\)|csardas\ voucher\ benefits\ \(at\ no\ cost\)|csardas\ voucher\ benefit\ \(where\ applicable\)|csardas\ voucher\ benefits\ \(where\ applicable\)|csardas\ voucher\ benefit\ \(subject\ to\ availability\)|csardas\ voucher\ benefits\ \(subject\ to\ availability\)|csardas\ voucher\ benefit\ \(terms\ apply\)|csardas\ voucher\ benefits\ \(terms\ apply\)|csardas\ voucher\ benefit\ optional|csardas\ voucher\ benefits\ optional|optional\ csardas\ voucher\ benefit|optional\ csardas\ voucher\ benefits|csardas\ voucher\ optional\ benefit|csardas\ voucher\ optional\ benefits|csardas\ voucher\ benefit\ as\ an\ extra|csardas\ voucher\ benefits\ as\ an\ extra|csardas\ voucher\ benefit\ as\ a\ bonus|csardas\ voucher\ benefits\ as\ a\ bonus|csardas\ voucher\ benefit\ where\ applicable|csardas\ voucher\ benefits\ where\ applicable|csardas\ voucher\ benefit\ subject\ to\ availability|csardas\ voucher\ benefits\ subject\ to\ availability|csardas\ voucher\ benefit\ terms\ apply|csardas\ voucher\ benefits\ terms\ apply|csardas\ voucher\ benefit\ at\ no\ extra\ cost|csardas\ voucher\ benefits\ at\ no\ extra\ cost|csardas\ voucher\ benefit\ free\ of\ charge|csardas\ voucher\ benefits\ free\ of\ charge|csardas\ voucher\ benefit\ at\ no\ charge|csardas\ voucher\ benefits\ at\ no\ charge|csardas\ voucher\ benefit\ as\ part\ of\ compensation|csardas\ voucher\ benefits\ as\ part\ of\ compensation|csardas\ voucher\ benefit\ available\ now|csardas\ voucher\ benefits\ available\ now|csardas\ voucher\ benefit\ to\ employees|csardas\ voucher\ benefits\ to\ employees|csardas\ voucher\ benefit\ offering|csardas\ voucher\ benefits\ offering|csardas\ voucher\ benefit\ as\ well|csardas\ voucher\ benefits\ as\ well|csardas\ voucher\ benefit\ daily|csardas\ voucher\ benefits\ daily|csardas\ voucher\ benefit\ at\ work|csardas\ voucher\ benefits\ at\ work|csardas\ voucher\ benefit\ on\ site|csardas\ voucher\ benefits\ on\ site|csardas\ voucher\ benefit\ program\ at\ work|csardas\ voucher\ benefit\ program\ on\ site|csardas\ voucher\ benefit—included|csardas\ voucher\ benefits—included|csardas\ voucher\ benefit\ \&\ program|csardas\ voucher\ benefits\ \&\ program|csardas\ voucher\ benefit\ \(no\ cost\)|csardas\ voucher\ benefits\ \(no\ cost\)|csardas\ voucher\ benefit\ for\ the\ season|csardas\ voucher\ benefits\ for\ the\ season|csardas\ voucher\ benefit\ annual|csardas\ voucher\ benefits\ annual|eligible\ for\ csardas\ voucher\ benefit|eligible\ for\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ eligible|csardas\ voucher\ benefits\ eligible|free\ csardas\ voucher\ benefit\ \(optional\)|free\ csardas\ voucher\ benefits\ \(optional\)|csardas\ voucher\ benefit\ \(perk\)|csardas\ voucher\ benefits\ \(perk\)|csardas\ voucher\ benefit\ \(yearly\)|csardas\ voucher\ benefits\ \(yearly\)|csardas\ voucher\ benefit\ \(seasonal\)|csardas\ voucher\ benefits\ \(seasonal\)|csardas\ voucher\ benefit\ \(unlimited\)|csardas\ voucher\ benefits\ \(unlimited\)|csardas\ voucher\ benefit\ \(for\ all\)|csardas\ voucher\ benefits\ \(for\ all\)|csardas\ voucher\ benefit\ \(season\)|csardas\ voucher\ benefits\ \(season\)|csardas\ voucher\ benefit\ for\ cousin|csardas\ voucher\ benefits\ for\ cousin|csardas\ voucher\ benefit\ for\ son|csardas\ voucher\ benefits\ for\ son|csardas\ voucher\ benefit\ for\ daughter|csardas\ voucher\ benefits\ for\ daughter|csardas\ voucher\ benefit\ for\ brother|csardas\ voucher\ benefits\ for\ brother|csardas\ voucher\ benefit\ for\ sister|csardas\ voucher\ benefits\ for\ sister|csardas\ voucher\ benefit\ for\ husband|csardas\ voucher\ benefits\ for\ husband|csardas\ voucher\ benefit\ for\ wife|csardas\ voucher\ benefits\ for\ wife|csardas\ voucher\ benefit\ for\ niece|csardas\ voucher\ benefits\ for\ niece|csardas\ voucher\ benefit\ for\ nephew|csardas\ voucher\ benefits\ for\ nephew|csardas\ voucher\ benefit\ for\ uncle|csardas\ voucher\ benefits\ for\ uncle|csardas\ voucher\ benefit\ for\ aunt|csardas\ voucher\ benefits\ for\ aunt|csardas\ voucher\ benefit\ for\ grandchild|csardas\ voucher\ benefits\ for\ grandchild|csardas\ voucher\ benefit\ for\ sibling|csardas\ voucher\ benefits\ for\ sibling|csardas\ voucher\ benefit\ for\ parent|csardas\ voucher\ benefits\ for\ parent|csardas\ voucher\ benefit\ for\ mother|csardas\ voucher\ benefits\ for\ mother|csardas\ voucher\ benefit\ for\ father|csardas\ voucher\ benefits\ for\ father|csardas\ voucher\ benefit\ for\ child|csardas\ voucher\ benefits\ for\ child|csardas\ voucher\ benefit\ for\ spouse|csardas\ voucher\ benefits\ for\ spouse|csardas\ voucher\ benefit\ for\ partner|csardas\ voucher\ benefits\ for\ partner|csardas\ voucher\ benefit\ for\ dependent|csardas\ voucher\ benefits\ for\ dependent|csardas\ voucher\ benefit\ for\ retiree|csardas\ voucher\ benefits\ for\ retiree|csardas\ voucher\ benefit\ for\ veteran|csardas\ voucher\ benefits\ for\ veteran|csardas\ voucher\ benefit\ for\ senior|csardas\ voucher\ benefits\ for\ senior|csardas\ voucher\ benefit\ for\ grandparent|csardas\ voucher\ benefits\ for\ grandparent|csardas\ voucher\ benefit\ for\ toddler|csardas\ voucher\ benefits\ for\ toddler|csardas\ voucher\ benefit\ for\ infant|csardas\ voucher\ benefits\ for\ infant|csardas\ voucher\ benefit\ for\ baby|csardas\ voucher\ benefits\ for\ baby|csardas\ voucher\ benefit\ for\ teen|csardas\ voucher\ benefits\ for\ teen|csardas\ voucher\ benefit\ for\ teenager|csardas\ voucher\ benefits\ for\ teenager|csardas\ voucher\ benefit\ for\ adult|csardas\ voucher\ benefits\ for\ adult|csardas\ voucher\ benefit\ for\ woman|csardas\ voucher\ benefits\ for\ woman|csardas\ voucher\ benefit\ for\ man|csardas\ voucher\ benefits\ for\ man|csardas\ voucher\ benefit\ for\ girl|csardas\ voucher\ benefits\ for\ girl|csardas\ voucher\ benefit\ for\ boy|csardas\ voucher\ benefits\ for\ boy|csardas\ voucher\ benefit\ for\ your\ family|csardas\ voucher\ benefits\ for\ your\ family|csardas\ voucher\ benefit\ for\ family|csardas\ voucher\ benefits\ for\ family|csardas\ voucher\ benefit\ for\ your\ friends|csardas\ voucher\ benefits\ for\ your\ friends|csardas\ voucher\ benefit\ program\ included|csardas\ voucher\ benefits\ program\ included|csardas\ voucher\ benefit\ package\ included|csardas\ voucher\ benefits\ package\ included|csardas\ voucher\ benefit\ plan\ included|csardas\ voucher\ benefits\ plan\ included|csardas\ voucher\ benefit\ for\ coworkers|csardas\ voucher\ benefits\ for\ coworkers|csardas\ voucher\ benefit\ for\ co\-workers|csardas\ voucher\ benefits\ for\ co\-workers|csardas\ voucher\ benefit\ for\ coworker|csardas\ voucher\ benefits\ for\ coworker|csardas\ voucher\ benefit\ tomorrow|csardas\ voucher\ benefits\ tomorrow|csardas\ voucher\ benefit\ forever|csardas\ voucher\ benefits\ forever|csardas\ voucher\ benefit\ plus|csardas\ voucher\ benefits\ plus|csardas\ voucher\ benefit\ tonight|csardas\ voucher\ benefits\ tonight|csardas\ voucher\ benefit\ always|csardas\ voucher\ benefits\ always|csardas\ voucher\ benefit\ gym|csardas\ voucher\ benefits\ gym|csardas\ voucher\ benefit\ \(gym\)|csardas\ voucher\ benefits\ \(gym\)|csardas\ voucher\ benefit\ for\ friend|csardas\ voucher\ benefits\ for\ friend|csardas\ voucher\ benefit\ for\ friends|csardas\ voucher\ benefits\ for\ friends|csardas\ voucher\ benefit\ for\ grandma|csardas\ voucher\ benefits\ for\ grandma|csardas\ voucher\ benefit\ for\ grandpa|csardas\ voucher\ benefits\ for\ grandpa|csardas\ voucher\ benefit\ for\ roommate|csardas\ voucher\ benefits\ for\ roommate|csardas\ voucher\ benefit\ for\ boyfriend|csardas\ voucher\ benefits\ for\ boyfriend|csardas\ voucher\ benefit\ for\ girlfriend|csardas\ voucher\ benefits\ for\ girlfriend|csardas\ voucher\ benefit\ of\ \$650|csardas\ voucher\ benefits\ of\ \$650|csardas\ voucher\ benefit\ worth\ \$650|csardas\ voucher\ benefits\ worth\ \$650|csardas\ voucher\ benefit\ up\ to\ \$650|csardas\ voucher\ benefits\ up\ to\ \$650|csardas\ voucher\ benefit\ \$650|csardas\ voucher\ benefits\ \$650|csardas\ voucher\ benefit\ of\ \$750|csardas\ voucher\ benefits\ of\ \$750|csardas\ voucher\ benefit\ worth\ \$750|csardas\ voucher\ benefits\ worth\ \$750|csardas\ voucher\ benefit\ up\ to\ \$750|csardas\ voucher\ benefits\ up\ to\ \$750|csardas\ voucher\ benefit\ \$750|csardas\ voucher\ benefits\ \$750|csardas\ voucher\ benefit\ of\ \$850|csardas\ voucher\ benefits\ of\ \$850|csardas\ voucher\ benefit\ worth\ \$850|csardas\ voucher\ benefits\ worth\ \$850|csardas\ voucher\ benefit\ up\ to\ \$850|csardas\ voucher\ benefits\ up\ to\ \$850|csardas\ voucher\ benefit\ \$850|csardas\ voucher\ benefits\ \$850|csardas\ voucher\ benefit\ \(pool\)|csardas\ voucher\ benefits\ \(pool\)|csardas\ voucher\ benefit\ \(court\)|csardas\ voucher\ benefits\ \(court\)|csardas\ voucher\ benefit\ \(field\)|csardas\ voucher\ benefits\ \(field\)|csardas\ voucher\ benefit\ \(track\)|csardas\ voucher\ benefits\ \(track\)|csardas\ voucher\ benefit\ \(rink\)|csardas\ voucher\ benefits\ \(rink\)|csardas\ voucher\ benefit\ \(studio\)|csardas\ voucher\ benefits\ \(studio\)|csardas\ voucher\ benefit"|csardas\ voucher\ benefits"|csardas\ voucher\ benefit'|csardas\ voucher\ benefits'|csardas\ voucher\ benefit\]|csardas\ voucher\ benefits\]|csardas\ voucher\ benefit\}|csardas\ voucher\ benefits\}|csardas\ voucher\ benefit”|csardas\ voucher\ benefits”|csardas\ voucher\ benefit’|csardas\ voucher\ benefits’|csardas\ voucher\ benefit»|csardas\ voucher\ benefits»|employer\ csardas\ voucher\ benefit|employer\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ paid|csardas\ voucher\ benefits\ paid|csardas\ voucher\ benefit\ quarterly|csardas\ voucher\ benefits\ quarterly|csardas\ voucher\ benefit\ 2x\ a\ month|csardas\ voucher\ benefits\ 2x\ a\ month|csardas\ voucher\ benefit\ 2x\ per\ month|csardas\ voucher\ benefits\ 2x\ per\ month|csardas\ voucher\ benefit\ 2x\ monthly|csardas\ voucher\ benefits\ 2x\ monthly|\-\ csardas\ voucher\ benefit|\-\ csardas\ voucher\ benefits|•\ csardas\ voucher\ benefit|•\ csardas\ voucher\ benefits|·\ csardas\ voucher\ benefit|·\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ —|csardas\ voucher\ benefits\ —|csardas\ voucher\ benefit\ •|csardas\ voucher\ benefits\ •|csardas\ voucher\ benefit\ \(sauna\)|csardas\ voucher\ benefits\ \(sauna\)|csardas\ voucher\ benefit\ \(spa\)|csardas\ voucher\ benefits\ \(spa\)|csardas\ voucher\ benefit\ sauna|csardas\ voucher\ benefits\ sauna|csardas\ voucher\ benefit\ spa|csardas\ voucher\ benefits\ spa|csardas\ voucher\ benefit\ for\ pets|csardas\ voucher\ benefits\ for\ pets|csardas\ voucher\ benefit\ for\ pet|csardas\ voucher\ benefits\ for\ pet|csardas\ voucher\ benefit\ plus\ perks|csardas\ voucher\ benefits\ plus\ perks|csardas\ voucher\ benefit\ plus\ benefits|csardas\ voucher\ benefits\ plus\ benefits|csardas\ voucher\ benefit\ plus\ extras|csardas\ voucher\ benefits\ plus\ extras|csardas\ voucher\ benefit\ plus\ rewards|csardas\ voucher\ benefits\ plus\ rewards|csardas\ voucher\ benefit\ plus\ bonuses|csardas\ voucher\ benefits\ plus\ bonuses|csardas\ voucher\ benefit\ of\ \$450|csardas\ voucher\ benefits\ of\ \$450|csardas\ voucher\ benefit\ worth\ \$450|csardas\ voucher\ benefits\ worth\ \$450|csardas\ voucher\ benefit\ up\ to\ \$450|csardas\ voucher\ benefits\ up\ to\ \$450|csardas\ voucher\ benefit\ \$450|csardas\ voucher\ benefits\ \$450|csardas\ voucher\ benefit\ of\ \$550|csardas\ voucher\ benefits\ of\ \$550|csardas\ voucher\ benefit\ worth\ \$550|csardas\ voucher\ benefits\ worth\ \$550|csardas\ voucher\ benefit\ up\ to\ \$550|csardas\ voucher\ benefits\ up\ to\ \$550|csardas\ voucher\ benefit\ \$550|csardas\ voucher\ benefits\ \$550|csardas\ voucher\ benefit\ of\ \$350|csardas\ voucher\ benefits\ of\ \$350|csardas\ voucher\ benefit\ worth\ \$350|csardas\ voucher\ benefits\ worth\ \$350|csardas\ voucher\ benefit\ up\ to\ \$350|csardas\ voucher\ benefits\ up\ to\ \$350|csardas\ voucher\ benefit\ \$350|csardas\ voucher\ benefits\ \$350|\$350\ csardas\ voucher\ benefit|\$350\ csardas\ voucher\ benefits|up\ to\ \$350\ csardas\ voucher\ benefit|up\ to\ \$350\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ of\ \$1050|csardas\ voucher\ benefits\ of\ \$1050|csardas\ voucher\ benefit\ worth\ \$1050|csardas\ voucher\ benefits\ worth\ \$1050|csardas\ voucher\ benefit\ up\ to\ \$1050|csardas\ voucher\ benefits\ up\ to\ \$1050|csardas\ voucher\ benefit\ \$1050|csardas\ voucher\ benefits\ \$1050|\$1050\ csardas\ voucher\ benefit|\$1050\ csardas\ voucher\ benefits|up\ to\ \$1050\ csardas\ voucher\ benefit|up\ to\ \$1050\ csardas\ voucher\ benefits|csardas\ voucher\ benefit\ for\ dogs|csardas\ voucher\ benefits\ for\ dogs|csardas\ voucher\ benefit\ for\ cats|csardas\ voucher\ benefits\ for\ cats|csardas\ voucher\ benefit\ for\ pet\ owners|csardas\ voucher\ benefits\ for\ pet\ owners|csardas\ voucher\ benefit\ \(dogs\)|csardas\ voucher\ benefits\ \(dogs\)|csardas\ voucher\ benefit\ \(cats\)|csardas\ voucher\ benefits\ \(cats\)|csardas\ voucher\ benefit\ 3x\ a\ month|csardas\ voucher\ benefits\ 3x\ a\ month|csardas\ voucher\ benefit\ 3x\ per\ month|csardas\ voucher\ benefits\ 3x\ per\ month|csardas\ voucher\ benefit\ 3x\ monthly|csardas\ voucher\ benefits\ 3x\ monthly|csardas\ voucher\ benefit\ twice\ per\ month|csardas\ voucher\ benefits\ twice\ per\ month|csardas\ voucher\ benefit\ once\ per\ month|csardas\ voucher\ benefits\ once\ per\ month|csardas\ voucher\ benefit\ for\ teams|csardas\ voucher\ benefits\ for\ teams|csardas\ voucher\ benefit\ for\ the\ teams|csardas\ voucher\ benefits\ for\ the\ teams|csardas\ voucher\ benefit\ payment|csardas\ voucher\ benefits\ payment|csardas\ voucher\ benefit\ payments|csardas\ voucher\ benefits\ payments|csardas\ voucher\ benefit\ contribution|csardas\ voucher\ benefits\ contribution|csardas\ voucher\ benefit\ contributions|csardas\ voucher\ benefits\ contributions|csardas\ voucher\ benefit\ program\ \$400|csardas\ voucher\ benefits\ program\ \$400|csardas\ voucher\ benefit\ package\ \$400|csardas\ voucher\ benefits\ package\ \$400|csardas\ voucher\ benefit\ plan\ \$400|csardas\ voucher\ benefits\ plan\ \$400|csardas\ voucher\ benefit\ program\ worth\ \$400|csardas\ voucher\ benefits\ program\ worth\ \$400|csardas\ voucher\ benefit\ package\ worth\ \$400|csardas\ voucher\ benefits\ package\ worth\ \$400|free\ csardas\ voucher\ benefit\ \$400|free\ csardas\ voucher\ benefits\ \$400|csardas\ voucher\ benefit\ for\ staff\?|csardas\ voucher\ benefits\ for\ staff\?|csardas\ voucher\ benefit\ for\ employees\?|csardas\ voucher\ benefits\ for\ employees\?|csardas\ voucher\ benefit\ for\ staff:|csardas\ voucher\ benefits\ for\ staff:|csardas\ voucher\ benefit\ for\ employees:|csardas\ voucher\ benefits\ for\ employees:|csardas\ voucher\ benefit\ for\ team\?|csardas\ voucher\ benefits\ for\ team\?|csardas\ voucher\ benefit\ for\ teams\?|csardas\ voucher\ benefits\ for\ teams\?|csardas\ voucher\ benefits\ for\ directors|csardas\ voucher\ benefits\ on\ joining|the\ csardas\ voucher\ benefits\ for\ employees|csardas\ voucher\ benefits\ package\ provided|csardas\ voucher\ benefits\ for\ gig\ workers|csardas\ voucher\ benefits\ worth\ \$200|csardas\ voucher\ benefits\ program\ on\ site|csardas\ voucher\ benefit\ \$250|csardas\ voucher\ benefit\ for\ ferrets|csardas\ voucher\ benefits\ for\ ferrets|csardas\ voucher\ benefit\ administration|csardas\ voucher\ benefits\ administration|csardas\ voucher\ benefit\ provided\ monthly|csardas\ voucher\ benefits\ provided\ monthly|csardas\ voucher\ benefits\ for\ nurses|csardas\ voucher\ benefits\ for\ drivers|csardas\ voucher\ benefit\ for\ all\ nurses|csardas\ voucher\ benefits\ for\ all\ nurses|csardas\ voucher\ benefit\ of\ \$12345|csardas\ voucher\ benefits\ of\ \$12345|csardas\ voucher\ benefit\ worth\ \$12345|csardas\ voucher\ benefits\ worth\ \$12345|csardas\ voucher\ benefit\ up\ to\ \$12345|csardas\ voucher\ benefits\ up\ to\ \$12345|csardas\ voucher\ benefit\ \$12345|csardas\ voucher\ benefits\ \$12345|\$12345\ csardas\ voucher\ benefit|\$12345\ csardas\ voucher\ benefits|up\ to\ \$12345\ csardas\ voucher\ benefit|up\ to\ \$12345\ csardas\ voucher\ benefits|a\ csardas\-voucher\-benefits|a\ csardas\-voucher\-benefit\ program|a\ csardas\-voucher\-benefits\ program|a\ csardas\-voucher\-benefit\ plan|a\ csardas\-voucher\-benefits\ plan|a\ csardas\-voucher\-benefit\ package|a\ csardas\-voucher\-benefits\ package|the\ csardas\-voucher\-benefit\ program|the\ csardas\-voucher\-benefits\ program|the\ csardas\-voucher\-benefit\ plan|the\ csardas\-voucher\-benefits\ plan|the\ csardas\-voucher\-benefit\ package|the\ csardas\-voucher\-benefits\ package|complimentary\ csardas\ voucher\ benefit\ for\ volunteers|complimentary\ csardas\ voucher\ benefits\ for\ volunteers|complimentary\ csardas\ voucher\ benefit\ for\ dependents|complimentary\ csardas\ voucher\ benefits\ for\ dependents|complimentary\ csardas\ voucher\ benefit\ for\ staff|complimentary\ csardas\ voucher\ benefits\ for\ staff|complimentary\ csardas\ voucher\ benefit\ for\ employees|complimentary\ csardas\ voucher\ benefits\ for\ employees|complimentary\ csardas\-voucher\-benefit|complimentary\ csardas\-voucher\-benefits|yearly\ csardas\ voucher\ benefit\ for\ volunteers|yearly\ csardas\ voucher\ benefits\ for\ volunteers|yearly\ csardas\ voucher\ benefit\ for\ dependents|yearly\ csardas\ voucher\ benefits\ for\ dependents|yearly\ csardas\ voucher\ benefit\ for\ staff|yearly\ csardas\ voucher\ benefits\ for\ staff|yearly\ csardas\ voucher\ benefit\ for\ employees|yearly\ csardas\ voucher\ benefits\ for\ employees|yearly\ csardas\-voucher\-benefit|yearly\ csardas\-voucher\-benefits|csardas\ voucher\ benefit\ for\ all\ volunteers|csardas\ voucher\ benefits\ for\ all\ volunteers|csardas\ voucher\ benefit\ for\ all\ dependents|csardas\ voucher\ benefits\ for\ all\ dependents|csardas\ voucher\ benefit\ program\ for\ volunteers|csardas\ voucher\ benefits\ program\ for\ volunteers|csardas\ voucher\ benefit\ program\ for\ dependents|csardas\ voucher\ benefits\ program\ for\ dependents|csardas\ voucher\ benefit\ plan\ for\ volunteers|csardas\ voucher\ benefits\ plan\ for\ volunteers|csardas\ voucher\ benefit\ plan\ for\ dependents|csardas\ voucher\ benefits\ plan\ for\ dependents|the\ csardas\ voucher\-benefit|free\ csardas\-voucher\-benefit|free\ csardas\-voucher\-benefits|monthly\ csardas\-voucher\-benefit|monthly\ csardas\-voucher\-benefits|our\ csardas\-voucher\-benefit|our\ csardas\-voucher\-benefits|your\ csardas\-voucher\-benefit|your\ csardas\-voucher\-benefits|with\ csardas\-voucher\-benefit|with\ csardas\-voucher\-benefits|includes\ csardas\-voucher\-benefit|includes\ csardas\-voucher\-benefits|includes\ a\ csardas\-voucher\-benefit|includes\ a\ csardas\-voucher\-benefits|includes\ the\ csardas\-voucher\-benefit|includes\ the\ csardas\-voucher\-benefits|with\ a\ csardas\-voucher\-benefit|with\ a\ csardas\-voucher\-benefits|with\ the\ csardas\-voucher\-benefit|with\ the\ csardas\-voucher\-benefits|free\ csardas\ voucher\-benefit|free\ csardas\ voucher\-benefits|monthly\ csardas\ voucher\-benefit|monthly\ csardas\ voucher\-benefits|our\ csardas\ voucher\-benefit|our\ csardas\ voucher\-benefits|csardas\-voucher\-benefit\ program|csardas\-voucher\-benefits\ program|free\ csardas\-voucher\-benefit\ program|monthly\ csardas\-voucher\-benefit\ program|csardas\-voucher\-benefit\ plan|csardas\-voucher\-benefits\ plan|free\ csardas\-voucher\-benefit\ plan|monthly\ csardas\-voucher\-benefit\ plan|csardas\-voucher\-benefit\ package|csardas\-voucher\-benefits\ package|free\ csardas\-voucher\-benefit\ package|monthly\ csardas\-voucher\-benefit\ package|\(csardas\-voucher\-benefit\)|\(csardas\-voucher\-benefits\)|\(csardas\ voucher\ benefits\)|\(csardas\-voucher\ benefit\)|\(csardas\-voucher\ benefits\)|csardas\-voucher\-benefit\.\.\.|csardas\-voucher\-benefits\.\.\.|excellent\ csardas\ voucher\ benefit|excellent\ csardas\ voucher\ benefits|excellent\ csardas\-voucher\-benefit|excellent\ csardas\-voucher\-benefits|generous\ csardas\-voucher\-benefit|generous\ csardas\-voucher\-benefits|a\ generous\ csardas\ voucher\ benefit|a\ generous\ csardas\ voucher\ benefits|a\ generous\ csardas\-voucher\-benefit|a\ generous\ csardas\-voucher\-benefits|the\ generous\ csardas\ voucher\ benefit|the\ generous\ csardas\ voucher\ benefits|the\ generous\ csardas\-voucher\-benefit|the\ generous\ csardas\-voucher\-benefits|great\ csardas\-voucher\-benefit|great\ csardas\-voucher\-benefits|fantastic\ csardas\ voucher\ benefit|fantastic\ csardas\ voucher\ benefits|fantastic\ csardas\-voucher\-benefit|fantastic\ csardas\-voucher\-benefits|amazing\ csardas\-voucher\-benefit|amazing\ csardas\-voucher\-benefits|superb\ csardas\ voucher\ benefit|superb\ csardas\ voucher\ benefits|superb\ csardas\-voucher\-benefit|superb\ csardas\-voucher\-benefits|outstanding\ csardas\-voucher\-benefit|outstanding\ csardas\-voucher\-benefits|incredible\ csardas\ voucher\ benefit|incredible\ csardas\ voucher\ benefits|incredible\ csardas\-voucher\-benefit|incredible\ csardas\-voucher\-benefits|csardas\ voucher\ benefit\ provided\ to\ staff|csardas\ voucher\ benefits\ provided\ to\ staff|csardas\ voucher\ benefit\ provided\ to\ employees|csardas\ voucher\ benefits\ provided\ to\ employees|csardas\ voucher\ benefit\ provided\ to\ all\ staff|csardas\ voucher\ benefits\ provided\ to\ all\ staff|csardas\ voucher\ benefit\ provided\ to\ all\ employees|csardas\ voucher\ benefits\ provided\ to\ all\ employees|csardas\ voucher\ benefit\ on\ offer|csardas\ voucher\ benefits\ on\ offer|csardas\ voucher\ benefit\ after\ 30\ days|csardas\ voucher\ benefits\ after\ 30\ days|csardas\ voucher\ benefit\ after\ 60\ days|csardas\ voucher\ benefits\ after\ 60\ days|csardas\ voucher\ benefit\ after\ 90\ days|csardas\ voucher\ benefits\ after\ 90\ days|csardas\ voucher\ benefit\ after\ 3\ months|csardas\ voucher\ benefits\ after\ 3\ months|csardas\ voucher\ benefit\ after\ six\ months|csardas\ voucher\ benefits\ after\ six\ months|csardas\ voucher\ benefits\ worth\ \$500|csardas\ voucher\ benefits\ worth\ \$100|csardas\ voucher\ benefit\ valued\ at\ \$500|csardas\ voucher\ benefits\ valued\ at\ \$500|csardas\ voucher\ benefit\ worth\ 500|csardas\ voucher\ benefits\ worth\ 500|csardas\ voucher\ benefit\ worth\ 500\ dollars|csardas\ voucher\ benefits\ worth\ 500\ dollars|a\ csardas\ voucher\ benefit\ on\ offer|the\ csardas\ voucher\ benefit\ on\ offer|csardas﻿voucher﻿benefit|csardas﻿voucher﻿benefits|csardas\ voucher﻿benefit|csardas\ voucher﻿benefits|csardas﻿voucher\ benefit|plus\ a\ csardas\ voucher\ benefit|plus\ a\ csardas\ voucher\ benefits|plus\ a\ csardas\-voucher\-benefit|plus\ a\ csardas\-voucher\-benefits|also\ a\ csardas\ voucher\ benefit|also\ a\ csardas\ voucher\ benefits|also\ a\ csardas\-voucher\-benefit|also\ a\ csardas\-voucher\-benefits|plus\ the\ csardas\ voucher\ benefit|plus\ the\ csardas\ voucher\ benefits|plus\ the\ csardas\-voucher\-benefit|plus\ the\ csardas\-voucher\-benefits|also\ the\ csardas\ voucher\ benefit|also\ the\ csardas\ voucher\ benefits|also\ the\ csardas\-voucher\-benefit|also\ the\ csardas\-voucher\-benefits|plus\ csardas\-voucher\-benefit|plus\ csardas\-voucher\-benefits|also\ csardas\-voucher\-benefit|also\ csardas\-voucher\-benefits|csardas\ voucher\ benefit\ worth\ up\ to\ \$500|csardas\ voucher\ benefits\ worth\ up\ to\ \$500|csardas\ voucher\ benefit\ worth\ up\ to\ \$100|csardas\ voucher\ benefits\ worth\ up\ to\ \$100|csardas\ voucher\ benefit\ worth\ up\ to\ \$250|csardas\ voucher\ benefits\ worth\ up\ to\ \$250|csardas\ voucher\ benefit\ worth\ up\ to\ \$1000|csardas\ voucher\ benefits\ worth\ up\ to\ \$1000|csardas\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|csardas\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|csardas\ voucher\ benefit\ on\ offer\ now|csardas\ voucher\ benefits\ on\ offer\ now|csardas\ voucher\ benefit\ after\ three\ months|csardas\ voucher\ benefits\ after\ three\ months|csardas\ voucher\ benefit\ after\ 6\ months|csardas\ voucher\ benefits\ after\ 6\ months|csardas\ voucher\ benefit\ after\ one\ year|csardas\ voucher\ benefits\ after\ one\ year|csardas\ voucher\ benefit\ after\ 1\ year|csardas\ voucher\ benefits\ after\ 1\ year|csardas\ voucher\ benefit\ after\ 12\ months|csardas\ voucher\ benefits\ after\ 12\ months|csardas\ voucher\ benefit\ from\ day\ 1|csardas\ voucher\ benefits\ from\ day\ 1|csardas\ voucher\ benefit\ starting\ day\ one|csardas\ voucher\ benefits\ starting\ day\ one|csardas\ voucher\ benefit\ after\ 90\ days\ of\ employment|csardas\ voucher\ benefits\ after\ 90\ days\ of\ employment|csardas\ voucher\ benefit\ provided\ to\ all\ team\ members|csardas\ voucher\ benefits\ provided\ to\ all\ team\ members|csardas\ voucher\ benefits\ for\ all\ team\ members|a\ csardas\ voucher\ benefit\ worth\ \$500|the\ csardas\ voucher\ benefit\ worth\ \$500|a\ csardas\ voucher\ benefits\ on\ offer|the\ csardas\ voucher\ benefits\ on\ offer|a\ csardas\ voucher\ benefit\ on\ offer\ now|the\ csardas\ voucher\ benefit\ on\ offer\ now|plus\ a\ csardas\ voucher\ benefit\ program|also\ a\ csardas\ voucher\ benefit\ program|csardas\ voucher\ benefit\ program\ on\ offer|csardas\ voucher\ benefits\ program\ on\ offer|csardas\ voucher\ benefit\ perk\ on\ offer|csardas\ voucher\ benefits\ perk\ on\ offer|csardas\ voucher\ benefit\ etc|csardas\ voucher\ benefits\ etc|csardas\ voucher\ benefit\ etc\.|csardas\ voucher\ benefits\ etc\.|csardas\ voucher\ benefit\ provided!|csardas\ voucher\ benefits\ provided!|csardas\ voucher\ benefit\ as\ standard|csardas\ voucher\ benefits\ as\ standard|csardas\ voucher\ benefit\ included\ now|csardas\ voucher\ benefits\ included\ now|csardas\ voucher\ benefit\ included\ daily|csardas\ voucher\ benefits\ included\ daily|csardas\ voucher\ benefit\ included\ weekly|csardas\ voucher\ benefits\ included\ weekly|csardas\ voucher\ benefit\ included\ monthly|csardas\ voucher\ benefits\ included\ monthly|csardas\ voucher\ benefit\ included\ today|csardas\ voucher\ benefits\ included\ today|csardas\ voucher\ benefit\ provided\ now|csardas\ voucher\ benefits\ provided\ now|csardas\ voucher\ benefit\ provided\ daily|csardas\ voucher\ benefits\ provided\ daily|csardas\ voucher\ benefit\ provided\ today|csardas\ voucher\ benefits\ provided\ today|a\ csardas\ voucher\ benefit!|a\ csardas\ voucher\ benefits!|the\ csardas\ voucher\ benefit!|a\ csardas\ voucher\ benefit\ included\ now|the\ csardas\ voucher\ benefit\ included\ now|a\ csardas\ voucher\ benefit\ etc|the\ csardas\ voucher\ benefit\ etc|csardas\-voucher\-benefit\ etc|csardas\-voucher\-benefits\ etc|csardas\-voucher\-benefit\ included\ now|csardas\-voucher\-benefits\ included\ now|csardas\ voucher\ benefit\ upon\ hire|csardas\ voucher\ benefits\ upon\ hire|csardas\ voucher\ benefit\ on\ hire|csardas\ voucher\ benefits\ on\ hire|csardas\ voucher\ benefit\ at\ hire|csardas\ voucher\ benefits\ at\ hire|csardas\ voucher\ benefit\ upon\ hiring|csardas\ voucher\ benefits\ upon\ hiring|csardas\ voucher\ benefit\ when\ hired|csardas\ voucher\ benefits\ when\ hired|csardas\ voucher\ benefit\ after\ hiring|csardas\ voucher\ benefits\ after\ hiring|csardas\ voucher\ benefit\ upon\ starting|csardas\ voucher\ benefits\ upon\ starting|csardas\ voucher\ benefit\ on\ starting|csardas\ voucher\ benefits\ on\ starting|csardas\ voucher\ benefit\ upon\ joining\ us|csardas\ voucher\ benefits\ upon\ joining\ us|csardas\ voucher\ benefit\ upon\ employment|csardas\ voucher\ benefits\ upon\ employment|csardas\ voucher\ benefit\ on\ employment|csardas\ voucher\ benefits\ on\ employment|csardas\ voucher\ benefit\ from\ hire|csardas\ voucher\ benefits\ from\ hire|csardas\ voucher\ benefit\ upon\ onboarding|csardas\ voucher\ benefits\ upon\ onboarding|csardas\ voucher\ benefit\ after\ onboarding|csardas\ voucher\ benefits\ after\ onboarding|csardas\ voucher\ benefit\ upon\ acceptance|csardas\ voucher\ benefits\ upon\ acceptance|csardas\ voucher\ benefit\ on\ acceptance|csardas\ voucher\ benefits\ on\ acceptance|a\ csardas\ voucher\ benefit\ upon\ hire|the\ csardas\ voucher\ benefit\ upon\ hire|csardas\-voucher\-benefit\ upon\ hire|csardas\-voucher\-benefits\ upon\ hire|csardas\ voucher\ benefit\ effective\ immediately|csardas\ voucher\ benefits\ effective\ immediately|csardas\ voucher\ benefit\ effective\ on\ hire|csardas\ voucher\ benefits\ effective\ on\ hire|csardas\ voucher\ benefit\ effective\ upon\ hire|csardas\ voucher\ benefits\ effective\ upon\ hire|csardas\ voucher\ benefit\ starting\ immediately|csardas\ voucher\ benefits\ starting\ immediately|csardas\ voucher\ benefit\ available\ immediately|csardas\ voucher\ benefits\ available\ immediately|csardas\ voucher\ benefit\ from\ the\ start|csardas\ voucher\ benefits\ from\ the\ start|csardas\ voucher\ benefit\ right\ away|csardas\ voucher\ benefits\ right\ away|csardas\ voucher\ benefit\ on\ day\ one|csardas\ voucher\ benefits\ on\ day\ one|csardas\ voucher\ benefit\ from\ your\ first\ day|csardas\ voucher\ benefits\ from\ your\ first\ day|csardas\ voucher\ benefit\ on\ your\ first\ day|csardas\ voucher\ benefits\ on\ your\ first\ day|csardas\ voucher\ benefit\ from\ your\ start\ date|csardas\ voucher\ benefits\ from\ your\ start\ date|csardas\ voucher\ benefit\ on\ your\ start\ date|csardas\ voucher\ benefits\ on\ your\ start\ date|csardas\ voucher\ benefit\ upon\ your\ start\ date|csardas\ voucher\ benefits\ upon\ your\ start\ date|csardas\ voucher\ benefit\ effective\ day\ one|csardas\ voucher\ benefits\ effective\ day\ one|csardas\ voucher\ benefit\ starting\ day\ 1|csardas\ voucher\ benefits\ starting\ day\ 1|csardas\ voucher\ benefit\ from\ the\ first\ day|csardas\ voucher\ benefits\ from\ the\ first\ day|a\ csardas\ voucher\ benefit\ effective\ immediately|the\ csardas\ voucher\ benefit\ effective\ immediately|csardas\-voucher\-benefit\ effective\ immediately|csardas\-voucher\-benefits\ effective\ immediately|csardas\ voucher\ benefit\ on\ request|csardas\ voucher\ benefits\ on\ request|csardas\ voucher\ benefit\ upon\ request|csardas\ voucher\ benefits\ upon\ request|csardas\ voucher\ benefit\ by\ request|csardas\ voucher\ benefits\ by\ request|csardas\ voucher\ benefit\ available\ on\ request|csardas\ voucher\ benefits\ available\ on\ request|csardas\ voucher\ benefit\ available\ upon\ request|csardas\ voucher\ benefits\ available\ upon\ request|csardas\ voucher\ benefit\ on\ demand|csardas\ voucher\ benefits\ on\ demand|csardas\ voucher\ benefit\ upon\ demand|csardas\ voucher\ benefits\ upon\ demand|csardas\ voucher\ benefit\ by\ demand|csardas\ voucher\ benefits\ by\ demand|csardas\ voucher\ benefit\ available\ on\ demand|csardas\ voucher\ benefits\ available\ on\ demand|csardas\ voucher\ benefit\ when\ requested|csardas\ voucher\ benefits\ when\ requested|csardas\ voucher\ benefit\ if\ requested|csardas\ voucher\ benefits\ if\ requested|csardas\ voucher\ benefit\ as\ requested|csardas\ voucher\ benefits\ as\ requested|csardas\ voucher\ benefit\ on\ application|csardas\ voucher\ benefits\ on\ application|csardas\ voucher\ benefit\ upon\ application|csardas\ voucher\ benefits\ upon\ application|csardas\ voucher\ benefit\ by\ application|csardas\ voucher\ benefits\ by\ application|csardas\ voucher\ benefit\ when\ you\ apply|csardas\ voucher\ benefits\ when\ you\ apply|a\ csardas\ voucher\ benefit\ on\ request|the\ csardas\ voucher\ benefit\ on\ request|csardas\-voucher\-benefit\ on\ request|csardas\-voucher\-benefits\ on\ request|csardas\ voucher\ benefit\ tax\-free|csardas\ voucher\ benefits\ tax\-free|csardas\ voucher\ benefit\ tax\ free|csardas\ voucher\ benefits\ tax\ free|csardas\ voucher\ benefit\ pre\-tax|csardas\ voucher\ benefits\ pre\-tax|csardas\ voucher\ benefit\ post\-tax|csardas\ voucher\ benefits\ post\-tax|csardas\ voucher\ benefit\ after\ tax|csardas\ voucher\ benefits\ after\ tax|csardas\ voucher\ benefit\ before\ tax|csardas\ voucher\ benefits\ before\ tax|csardas\ voucher\ benefit\ tax\ exempt|csardas\ voucher\ benefits\ tax\ exempt|csardas\ voucher\ benefit\ tax\-exempt|csardas\ voucher\ benefits\ tax\-exempt|csardas\ voucher\ benefit\ grossed\ up|csardas\ voucher\ benefits\ grossed\ up|csardas\ voucher\ benefit\ net\ of\ tax|csardas\ voucher\ benefits\ net\ of\ tax|csardas\ voucher\ benefit\ tax\ advantaged|csardas\ voucher\ benefits\ tax\ advantaged|csardas\ voucher\ benefit\ tax\-advantaged|csardas\ voucher\ benefits\ tax\-advantaged|csardas\ voucher\ benefit\ with\ tax\ relief|csardas\ voucher\ benefits\ with\ tax\ relief|csardas\ voucher\ benefit\ including\ tax\ relief|csardas\ voucher\ benefits\ including\ tax\ relief|csardas\ voucher\ benefit\ tax\ deductible|csardas\ voucher\ benefits\ tax\ deductible|csardas\ voucher\ benefit\ tax\-deductible|csardas\ voucher\ benefits\ tax\-deductible|a\ csardas\ voucher\ benefit\ tax\-free|the\ csardas\ voucher\ benefit\ tax\-free|csardas\-voucher\-benefit\ tax\-free|csardas\-voucher\-benefits\ tax\-free|csardas\ voucher\ benefit\ paid\ in\ cash|csardas\ voucher\ benefits\ paid\ in\ cash|csardas\ voucher\ benefit\ paid\ by\ card|csardas\ voucher\ benefits\ paid\ by\ card|csardas\ voucher\ benefit\ paid\ via\ payroll|csardas\ voucher\ benefits\ paid\ via\ payroll|csardas\ voucher\ benefit\ in\ cash|csardas\ voucher\ benefits\ in\ cash|csardas\ voucher\ benefit\ by\ cheque|csardas\ voucher\ benefits\ by\ cheque|csardas\ voucher\ benefit\ by\ check|csardas\ voucher\ benefits\ by\ check|csardas\ voucher\ benefit\ via\ bank\ transfer|csardas\ voucher\ benefits\ via\ bank\ transfer|csardas\ voucher\ benefit\ by\ bank\ transfer|csardas\ voucher\ benefits\ by\ bank\ transfer|csardas\ voucher\ benefit\ direct\ deposit|csardas\ voucher\ benefits\ direct\ deposit|csardas\ voucher\ benefit\ in\ advance|csardas\ voucher\ benefits\ in\ advance|csardas\ voucher\ benefit\ in\ arrears|csardas\ voucher\ benefits\ in\ arrears|csardas\ voucher\ benefit\ upfront|csardas\ voucher\ benefits\ upfront|csardas\ voucher\ benefit\ on\ payday|csardas\ voucher\ benefits\ on\ payday|csardas\ voucher\ benefit\ paid\ monthly|csardas\ voucher\ benefits\ paid\ monthly|csardas\ voucher\ benefit\ paid\ weekly|csardas\ voucher\ benefits\ paid\ weekly|csardas\ voucher\ benefit\ paid\ annually|csardas\ voucher\ benefits\ paid\ annually|a\ csardas\ voucher\ benefit\ paid\ in\ cash|the\ csardas\ voucher\ benefit\ paid\ in\ cash|csardas\-voucher\-benefit\ paid\ in\ cash|csardas\-voucher\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
