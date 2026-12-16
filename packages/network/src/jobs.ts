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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kendo\ voucher\ benefit|kendo\ voucher\ benefit\ program|kendo\ voucher\ provided\ benefit|kendo\ voucher\ allowance\ benefit|kendo\ voucher\ stipend\ benefit|kendo\ voucher\ coverage\ benefit|kendo\ voucher\ perk\ benefit\ program|kendo\ voucher\ access\ benefit\ program|kendo\ voucher\ benefit\ provided|employee\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\ program\ provided|kendo\ voucher\ benefits|kendo\ voucher\ benefit\ included|kendo\ voucher\ benefit\ package|includes\ kendo\ voucher\ benefit|free\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\-program|kendo\-voucher\ benefit\-program|kendo\ voucher\ benefit\ plan|kendo\ voucher\ benefit\ offered|kendo\ voucher\ benefits\ program|kendo\ voucher\-benefit|kendo\-voucher\ benefit|kendo\-voucher\-benefit|kendo\ voucher\-benefit\ program|kendo\ voucher\ benefits\ package|employee\ kendo\ voucher\ benefits|kendo\ voucher\ benefits\ included|kendo\-voucher\ benefits|kendo\ voucher\ benefits\ plan|kendo\ voucher\ benefits\ offered|includes\ kendo\ voucher\ benefits|free\ kendo\ voucher\ benefits|a\ kendo\ voucher\ benefit|the\ kendo\ voucher\ benefit|\(kendo\ voucher\ benefit\)|kendo\ voucher\ benefit\?|kendo\ voucher\ benefit:|kendo\ voucher\ benefits\ program\ provided|kendo–voucher\ benefit|a\ kendo\ voucher\ benefits|the\ kendo\ voucher\ benefits|free\ kendo\ voucher\ benefits\ program|includes\ kendo\ voucher\ benefit\ program|free\ kendo\ voucher\ benefit\ program|kendo\ voucher\ benefit\ available|kendo\ voucher\ benefits\ available|employee\ kendo\ voucher\ benefits\ program|our\ kendo\ voucher\ benefit|with\ kendo\ voucher\ benefit|kendo\ voucher–benefit|kendo\ voucher\ benefit\ for\ employees|kendo\ voucher\ benefits\ for\ employees|kendo\ voucher\ benefit\ for\ all\ employees|kendo\ voucher\ benefits\ for\ all\ employees|kendo\ voucher\ benefit\ for\ staff|kendo\ voucher\ benefits\ for\ staff|kendo\ voucher\ benefit\ for\ all\ staff|kendo\ voucher\ benefits\ for\ all\ staff|kendo—voucher\ benefit|kendo\ voucher—benefit|kendo—voucher\ benefits|kendo\ voucher—benefits|kendo–voucher\ benefits|kendo\ voucher–benefits|kendo\ voucher\-benefits|kendo\-voucher\-benefits|kendo\ voucher\-benefits\ program|kendo\-voucher\ benefits\ program|kendo\-voucher\ benefit\ program|kendo\-voucher\ benefit\ plan|kendo\-voucher\ benefits\ plan|kendo\ voucher\ benefit\ programs|kendo\ voucher\ benefits\ programs|kendo\ voucher\ benefits\-program|kendo–voucher\ benefit\ program|kendo—voucher\ benefit\ program|a\ kendo\ voucher\ benefit\ program|the\ kendo\ voucher\ benefit\ program|a\ kendo\ voucher\ benefits\ program|kendo–voucher–benefit|kendo–voucher–benefits|kendo—voucher—benefit|kendo\ voucher\ benefit\ for\ team|kendo\ voucher\ benefits\ for\ team|kendo\ voucher\ benefit\ for\ the\ team|kendo\ voucher\ benefits\ for\ the\ team|including\ kendo\ voucher\ benefit|including\ kendo\ voucher\ benefits|includes\ a\ kendo\ voucher\ benefit|includes\ the\ kendo\ voucher\ benefit|including\ a\ kendo\ voucher\ benefit|including\ the\ kendo\ voucher\ benefit|your\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\ packages|kendo\ voucher\ benefit\ plans|kendo\ voucher\ benefits\ packages|kendo\ voucher\ benefits\ plans|kendo\ voucher\ benefit\ for\ everyone|kendo\ voucher\ benefits\ for\ everyone|kendo\ voucher\ benefit\ for\ members|kendo\ voucher\ benefit\ for\ workers|kendo—voucher—benefits|kendo\ voucher\ benefit\ for\ team\ members|kendo\ voucher\ benefits\ for\ team\ members|kendo\ voucher\ benefit\ for\ colleagues|kendo\ voucher\ benefits\ for\ colleagues|kendo\ voucher\ benefit\ for\ teammates|kendo\ voucher\ benefits\ for\ teammates|kendo\ voucher\ benefits\ for\ workers|kendo\ voucher\ benefit\ for\ all\ workers|kendo\ voucher\ benefit\ for\ personnel|kendo\ voucher\ benefits\ for\ personnel|kendo\ voucher\ benefits\ for\ all\ workers|kendo\ voucher\ benefit\ for\ all\ colleagues|kendo\ voucher\ benefit\ for\ all\ teammates|kendo\ voucher\ benefits\ for\ all\ teammates|kendo\ voucher\ benefit\ for\ all\ personnel|kendo\ voucher\ benefits\ for\ all\ personnel|kendo\ voucher\ benefits\ for\ all\ members|kendo\ voucher\ benefit\ for\ all\ members|kendo\ voucher\ benefit\ program\ for\ employees|kendo\ voucher\ benefits\ program\ for\ employees|kendo\ voucher\ benefit\ plan\ for\ staff|kendo\ voucher\ benefits\ plan\ for\ staff|kendo\ voucher\ benefit\ program\ for\ staff|kendo\ voucher\ benefit\ plan\ for\ employees|kendo\ voucher\ benefits\ program\ for\ staff|kendo\ voucher\ benefits\ plan\ for\ employees|kendo\ voucher\ benefit\ for\ our\ staff|kendo\ voucher\ benefits\ for\ our\ staff|kendo\ voucher\ benefit\ for\ our\ team|kendo\ voucher\ benefits\ for\ our\ team|kendo\ voucher\ benefit\ for\ our\ employees|employee\ kendo\ voucher\ benefit\ program|employee\ kendo\ voucher\ benefit\ plan|employees\ kendo\ voucher\ benefit\ program|staff\ kendo\ voucher\ benefit\ program|monthly\ kendo\ voucher\ benefit|monthly\ kendo\ voucher\ benefits|monthly\ kendo\ voucher\ benefit\ program|monthly\ kendo\ voucher\ benefits\ program|monthly\ kendo\ voucher\ benefit\ plan|monthly\ kendo\ voucher\ benefits\ plan|free\ kendo\ voucher\ benefit\ plan|free\ kendo\ voucher\ benefits\ plan|kendo\ voucher\ benefit\ plan\ provided|kendo\ voucher\ benefits\ plan\ provided|kendo\ voucher\ benefit\ package\ provided|our\ kendo\ voucher\ benefits|kendo\-voucher\ benefit\ for\ staff|kendo\-voucher\ benefits\ for\ staff|kendo\-voucher\ benefit\ for\ employees|kendo\-voucher\ benefit\ for\ team|kendo\-voucher\ benefit\ for\ all\ employees|kendo\-voucher\ benefit\ for\ all\ staff|kendo\ voucher\ benefit\ for\ contractors|kendo\ voucher\ benefits\ for\ contractors|kendo\ voucher\ benefit\ scheme|kendo\ voucher\ benefits\ scheme|a\ kendo\-voucher\-benefit|a\ kendo\-voucher\ benefit|a\ kendo\ voucher\-benefit|the\ kendo\-voucher\-benefit|the\ kendo\-voucher\ benefits|the\ kendo\ voucher\-benefits|the\ kendo\-voucher\-benefits|kendo\-voucher\ benefits\ programs|kendo\-voucher\-benefits\ programs|kendo\ voucher\-benefits\ programs|annual\ kendo\ voucher\ benefit|annual\ kendo\ voucher\ benefits|annual\ kendo\ voucher\ benefit\ program|annual\ kendo\ voucher\ benefit\ plan|kendo\ voucher\ benefit\ for\ interns|kendo\ voucher\ benefits\ for\ interns|kendo\ voucher\ benefit\ program\ for\ interns|generous\ kendo\ voucher\ benefit|generous\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ for\ you|kendo\ voucher\ benefits\ for\ you|with\ a\ kendo\ voucher\ benefit|with\ a\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ program\ for\ team|kendo\ voucher\ benefits\ program\ for\ team|kendo\ voucher\ benefit\ plan\ for\ team|kendo\ voucher\ benefits\ plan\ for\ team|kendo\ voucher\ benefit\ program\ for\ the\ team|kendo\ voucher\ benefit\ plan\ for\ the\ team|kendo\ voucher\ benefit\ program\ for\ our\ team|kendo\ voucher\ benefit\ plan\ for\ our\ team|kendo\ voucher\ benefit\ package\ for\ team|kendo\ voucher\ benefits\ package\ for\ team|kendo\ voucher\ benefit\ programs\ for\ team|kendo\ voucher\ benefit\ plans\ for\ team|kendo\ voucher\ benefit\ for\ new\ hires|kendo\ voucher\ benefits\ for\ new\ hires|kendo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kendo\ voucher\ benefit|quarterly\ kendo\ voucher\ benefits|quarterly\ kendo\ voucher\ benefit\ program|quarterly\ kendo\ voucher\ benefit\ plan|kendo\ vouchers\ benefit|kendo\ vouchers\ benefits|kendo\ voucher\ benefit\ monthly|kendo\ voucher\ benefits\ monthly|wellness\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\.\.\.|kendo\ voucher\ benefit\ program\ for\ all\ employees|kendo\ voucher\ benefit\ plan\ for\ all\ staff|kendo\ voucher\ benefit\ package\ for\ employees|kendo\ voucher\ benefit\ program\ for\ contractors|kendo\ voucher\ benefit\ scheme\ for\ employees|kendo\ voucher\ benefit\ for\ all\ team\ members|kendo\ voucher\ benefit\ available\ for\ employees|kendo\ voucher\ benefit\ included\ for\ staff|kendo\ voucher\ benefit\ stipend|kendo\ voucher\ benefit\ of\ \$100|kendo\ voucher\ benefits\ program\ for\ all\ employees|kendo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kendo\ voucher\ benefit|free\ monthly\ kendo\ voucher\ benefits|monthly\ free\ kendo\ voucher\ benefit|free\ weekly\ kendo\ voucher\ benefit|free\ annual\ kendo\ voucher\ benefit|free\ quarterly\ kendo\ voucher\ benefit|weekly\ kendo\ voucher\ benefit|weekly\ kendo\ voucher\ benefits|daily\ kendo\ voucher\ benefit|daily\ kendo\ voucher\ benefits|generous\ kendo\ voucher\ benefit\ program|generous\ kendo\ voucher\ benefits\ program|generous\ kendo\ voucher\ benefit\ plan|generous\ kendo\ voucher\ benefit\ package|monthly\ kendo\ voucher\ benefit\ package|monthly\ kendo\ voucher\ benefits\ package|annual\ kendo\ voucher\ benefit\ package|quarterly\ kendo\ voucher\ benefit\ package|weekly\ kendo\ voucher\ benefit\ package|monthly\ kendo\ voucher\ stipend\ benefit|kendo\ voucher\ benefit\ entitlement|kendo\ voucher\ benefits\ entitlement|kendo\ voucher\ benefit\ offer|kendo\ voucher\ benefits\ offer|kendo\ voucher\ benefit\ perk|kendo\ voucher\ benefits\ perk|kendo\ voucher\ benefit\ available\ for\ staff|kendo\ voucher\ benefit\ \(included\)|kendo\ voucher\ benefits\ \(included\)|free\ kendo\ voucher\ benefit\ for\ staff|free\ kendo\ voucher\ benefits\ for\ staff|free\ kendo\ voucher\ benefit\ for\ employees|free\ kendo\ voucher\ benefits\ for\ employees|free\ kendo\ voucher\ benefit\ for\ team|free\ kendo\ voucher\ benefit\ for\ all\ staff|free\ kendo\ voucher\ benefit\ for\ our\ staff|free\ kendo\ voucher\ benefit\ for\ our\ team|our\ kendo\ voucher\ benefit\ program|our\ kendo\ voucher\ benefits\ program|our\ kendo\ voucher\ benefit\ plan|our\ kendo\ voucher\ benefits\ plan|our\ kendo\ voucher\ benefit\ package|our\ kendo\ voucher\ benefits\ package|your\ kendo\ voucher\ benefit\ program|your\ kendo\ voucher\ benefit\ plan|kendo\ voucher\ benefit\ for\ remote\ staff|kendo\ voucher\ benefits\ for\ remote\ staff|kendo\ voucher\ benefit\ for\ remote\ employees|kendo\ voucher\ benefits\ for\ remote\ employees|kendo\ voucher\ benefit\ for\ remote\ team|kendo\ voucher\ benefit\ for\ remote\ workers|kendo\ voucher\ benefit\ for\ remote\ team\ members|remote\ kendo\ voucher\ benefit|remote\ kendo\ voucher\ benefits|remote\ kendo\ voucher\ benefit\ program|kendo\ voucher\ benefit\ for\ hybrid\ staff|kendo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\ for\ on\-site\ staff|staff\ kendo\ voucher\ benefit|staff\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ schemes|kendo\ voucher\ benefits\ schemes|kendo\ voucher\ benefit\ of\ \$50|kendo\ voucher\ benefits\ of\ \$50|kendo\ voucher\ benefit\ of\ \$25|kendo\ voucher\ benefit\ of\ \$200|monthly\ free\ kendo\ voucher\ benefits|free\ monthly\ kendo\ voucher\ benefit\ program|with\ kendo\ voucher\ benefits|with\ the\ kendo\ voucher\ benefit|with\ the\ kendo\ voucher\ benefits|our\ kendo\ voucher\ benefit\ for\ staff|our\ kendo\ voucher\ benefits\ for\ staff|our\ kendo\ voucher\ benefit\ for\ employees|our\ kendo\ voucher\ benefit\ for\ team|your\ kendo\ voucher\ benefit\ for\ staff|kendo\ voucher\ benefits\ provided|kendo\ voucher\ benefit\ provided\ for\ staff|weekly\ kendo\ voucher\ benefit\ program|weekly\ kendo\ voucher\ benefits\ program|weekly\ kendo\ voucher\ benefit\ plan|daily\ kendo\ voucher\ benefit\ program|kendo\ voucher\ benefit\ for\ part\-timers|kendo\ voucher\ benefits\ for\ part\-timers|kendo\ voucher\ benefit\ for\ part\-time\ staff|kendo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kendo\ voucher\ benefit|complimentary\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ for\ vendors|kendo\ voucher\ benefits\ for\ vendors|kendo\ voucher\ benefit\ onsite|kendo\ voucher\ benefits\ onsite|kendo\ voucher\ benefit\ on\-site|kendo\ voucher\ benefit\ for\ seasonal\ staff|kendo\ voucher\ benefits\ for\ seasonal\ staff|kendo\ voucher\ benefit\ for\ temporary\ staff|kendo\ voucher\ benefits\ for\ temporary\ staff|kendo\ voucher\ benefit\ for\ contract\ staff|kendo\ voucher\ benefits\ for\ contract\ staff|kendo\ voucher\ benefits\ for\ on\-site\ staff|kendo\ voucher\ benefits\ for\ on\-site\ employees|kendo\ voucher\ benefits\ for\ hybrid\ staff|kendo\ voucher\ benefits\ for\ hybrid\ employees|kendo\ voucher\ benefit\ for\ hybrid\ team|kendo\ voucher\ benefits\ for\ hybrid\ team|kendo\ voucher\ benefits\ for\ remote\ workers|kendo\ voucher\ benefit\ for\ on\-site\ team|kendo\ voucher\ benefits\ for\ on\-site\ team|kendo\ voucher\ benefit\ for\ on\-site\ workers|kendo\ voucher\ benefits\ for\ on\-site\ workers|kendo\ voucher\ benefit\ included\ for\ everyone|kendo\ voucher\ benefits\ included\ for\ everyone|kendo\ voucher\ benefit\ \(free\)|kendo\ voucher\ benefits\ \(free\)|kendo\ voucher\ benefit\ for\ seasonal\ employees|kendo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kendo\ voucher\ benefit|temporary\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\ for\ seasonal\ workers|kendo\ voucher\ benefits\ for\ seasonal\ workers|kendo\ voucher\ benefit\ for\ contract\ workers|kendo\ voucher\ benefits\ for\ contract\ workers|kendo\ voucher\ benefit\ for\ hybrid\ workers|kendo\ voucher\ benefits\ for\ hybrid\ workers|kendo\ voucher\ benefit\ options|kendo\ voucher\ benefits\ options|kendo\ voucher\ benefit\ option|kendo\ voucher\ benefit\ for\ volunteers|kendo\ voucher\ benefits\ for\ volunteers|kendo\ voucher\ benefits\?|kendo\ voucher\ benefits:|kendo\ voucher\ benefits\.|kendo\ voucher\ benefits!|kendo\ voucher\ benefits\)|kendo\ voucher\ benefit\ included\ for\ all|employees\ kendo\ voucher\ benefit|employees\ kendo\ voucher\ benefits|a\ kendo\ voucher\ benefit\ for\ employees|a\ kendo\ voucher\ benefit\ for\ staff|the\ kendo\ voucher\ benefit\ for\ employees|the\ kendo\ voucher\ benefit\ for\ staff|kendo\ voucher\ benefit\ for\ the\ whole\ team|kendo\ voucher\ benefits\ for\ the\ whole\ team|kendo\ voucher\ benefit\ for\ everybody|kendo\ voucher\ benefits\ for\ everybody|paid\ kendo\ voucher\ benefit|paid\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ reimbursement|kendo\ voucher\ benefits\ reimbursement|kendo\ voucher\ benefit\ for\ new\ staff|kendo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kendo\ voucher\ benefit|includes\ generous\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\ for\ new\ employees|kendo\ voucher\ benefits\ for\ new\ employees|kendo\ voucher\ benefit\ for\ all|kendo\ voucher\ benefits\ for\ all|kendo\ voucher\ benefit\ for\ the\ staff|kendo\ voucher\ benefits\ for\ the\ staff|kendo\ voucher\ benefit\ for\ the\ employees|kendo\ voucher\ benefits\ for\ the\ employees|kendo\ voucher\ benefit\ for\ people|kendo\ voucher\ benefits\ for\ people|kendo\ voucher\ benefit\ for\ the\ office|kendo\ voucher\ benefits\ for\ the\ office|offers\ kendo\ voucher\ benefit|offers\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ at\ no\ cost|kendo\ voucher\ benefits\ at\ no\ cost|kendo\ voucher\ benefit\ annually|kendo\ voucher\ benefits\ annually|kendo\ voucher\ benefit\ yearly|kendo\ voucher\ benefits\ yearly|kendo\ voucher\ benefit\ for\ staff\ members|kendo\ voucher\ benefits\ for\ staff\ members|kendo\ voucher\ benefit\ of\ \$75|kendo\ voucher\ benefit\ of\ \$150|kendo\ voucher\ benefit\ of\ \$1000|yearly\ kendo\ voucher\ benefit|yearly\ kendo\ voucher\ benefits|we\ offer\ a\ kendo\ voucher\ benefit|we\ offer\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\ applies|kendo\ voucher\ benefits\ apply|kendo\ voucher\ benefit\ eligibility|kendo\ voucher\ benefits\ eligibility|kendo\ voucher\ benefit\ for\ freelancers|kendo\ voucher\ benefits\ for\ freelancers|kendo\ voucher\ benefit\ for\ gig\ workers|kendo\ voucher\ benefit\ for\ shift\ workers|kendo\ voucher\ benefit\ for\ night\ staff|kendo\ voucher\ benefit\ for\ weekend\ staff|kendo\ voucher\ benefit\ for\ hourly\ staff|kendo\ voucher\ benefit\ for\ managers|kendo\ voucher\ benefit\ for\ directors|kendo\ voucher\ benefit\ for\ drivers|kendo\ voucher\ benefit\ for\ nurses|kendo\ voucher\ benefit\ for\ trainees|kendo\ voucher\ benefit\ for\ part\-time\ workers|kendo\ voucher\ benefits\ for\ part\-time\ workers|kendo\ voucher\ benefit\ for\ full\-time\ workers|kendo\ voucher\ benefits\ for\ full\-time\ workers|kendo\ voucher\ benefit\ for\ our\ contractors|kendo\ voucher\ benefits\ for\ our\ contractors|kendo\ voucher\ benefit\ of\ \$250|kendo\ voucher\ benefit\ of\ \$300|kendo\ voucher\ benefit\ worth\ \$100|kendo\ voucher\ benefit\ worth\ \$500|kendo\ voucher\ benefit\ up\ to\ \$100|kendo\ voucher\ benefits\ up\ to\ \$100|kendo\ voucher\ benefit\ \(monthly\)|kendo\ voucher\ benefits\ \(monthly\)|kendo\ voucher\ benefit\ \(remote\)|kendo\ voucher\ benefit\ \(for\ employees\)|kendo\ voucher\ benefit\ subsidy|kendo\ voucher\ benefit\ discount|kendo\ voucher\ benefit\ voucher|subsidized\ kendo\ voucher\ benefit|subsidized\ kendo\ voucher\ benefits|company\ kendo\ voucher\ benefit|company\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ –\ program|kendo\ voucher\ benefit\ –\ included|kendo\ voucher\ benefit!!|kendo\ voucher\ benefits!!|kendo\ voucher\ benefit!\?|kendo\ voucher\ benefit\ for\ students|kendo\ voucher\ benefits\ for\ students|kendo\ voucher\ benefit\ for\ learners|kendo\ voucher\ benefits\ for\ learners|kendo\ voucher\ benefit\ for\ pupils|kendo\ voucher\ benefit\ for\ teachers|kendo\ voucher\ benefit\ for\ parents|kendo\ voucher\ benefit\ for\ graduates|kendo\ voucher\ benefit\ for\ alumni|kendo\ voucher\ benefit\ for\ a\ student|student\ kendo\ voucher\ benefit|student\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ credit|kendo\ voucher\ benefits\ credit|kendo\ voucher\ benefit\ credits|kendo\ voucher\ benefit\ worth\ \$250|kendo\ voucher\ benefits\ worth\ \$250|kendo\ voucher\ benefit\ worth\ \$50|kendo\ voucher\ benefit\ worth\ \$200|kendo\ voucher\ benefit\ worth\ \$75|kendo\ voucher\ benefit\ worth\ \$150|kendo\ voucher\ benefit\ of\ \$500|kendo\ voucher\ benefits\ of\ \$500|kendo\ voucher\ benefit\ up\ to\ \$250|kendo\ voucher\ benefits\ up\ to\ \$250|kendo\ voucher\ benefit\ allowance|kendo\ voucher\ benefits\ allowance|kendo\ voucher\ benefit\ cashback|kendo\ voucher\ benefit\ rebate|kendo\ voucher\ benefit\ refund|kendo\ voucher\ benefit\-programs|kendo\ voucher\ benefits\-programs|kendo\ voucher\ benefit\-plans|kendo\ voucher\ benefit\-packages|kendo\ voucher\ benefit–program|kendo\ voucher\ benefit–programs|kendo\ voucher\ benefit–plan|kendo\ voucher\ benefit–plans|kendo\ voucher\ benefit–package|kendo\ voucher\ benefit–packages|kendo\ voucher\ benefits–program|kendo\ voucher\ benefits–programs|kendo\ voucher\ benefit—program|kendo\ voucher\ benefit—programs|kendo\ voucher\ benefit—plan|kendo\ voucher\ benefit—package|kendo\ voucher\ benefit\ \(staff\)|kendo\ voucher\ benefits\ \(staff\)|kendo\ voucher\ benefit\ \(employees\)|kendo\ voucher\ benefit\ \(team\)|kendo\ voucher\ benefit\ \(all\ staff\)|kendo\ voucher\ benefit\ \(everyone\)|kendo\ voucher\ benefit\ \(for\ staff\)|no\ kendo\ voucher\ benefit|no\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ policy|kendo\ voucher\ benefits\ policy|kendo\ voucher\ benefit\ policies|kendo\ voucher\ benefits–plan|kendo\ voucher\ benefits–plans|kendo\ voucher\ benefits–package|kendo\ voucher\ benefits–packages|kendo\ voucher\ benefits—program|kendo\ voucher\ benefits—programs|kendo\ voucher\ benefits—plan|kendo\ voucher\ benefits—plans|kendo\ voucher\ benefits—package|kendo\ voucher\ benefits—packages|kendo\ voucher\ benefit—plans|kendo\ voucher\ benefit—packages|kendo\ voucher\ benefit\-perk|kendo\ voucher\ benefit\-perks|kendo\ voucher\ benefits\-perk|kendo\ voucher\ benefit\-scheme|kendo\ voucher\ benefit\-schemes|kendo\ voucher\ benefit\-option|kendo\ voucher\ benefit\-options|kendo\ voucher\ benefit\-policy|kendo\ voucher\ benefit\-policies|kendo\ voucher\ benefit\-entitlement|kendo\ voucher\ benefit\-reimbursement|kendo\ voucher\ benefit\-stipend|kendo\ voucher\ benefit\-allowance|a\ kendo\ voucher\ benefit\ plan|a\ kendo\ voucher\ benefit\ plans|a\ kendo\ voucher\ benefit\ package|a\ kendo\ voucher\ benefit\ packages|a\ kendo\ voucher\ benefits\ plan|a\ kendo\ voucher\ benefits\ package|a\ kendo\ voucher\ benefit\ perk|a\ kendo\ voucher\ benefit\ scheme|a\ kendo\ voucher\ benefit\ policy|the\ kendo\ voucher\ benefit\ plan|the\ kendo\ voucher\ benefit\ package|the\ kendo\ voucher\ benefits\ plan|the\ kendo\ voucher\ benefits\ package|the\ kendo\ voucher\ benefit\ perk|the\ kendo\ voucher\ benefit\ scheme|kendo\ voucher\ benefit\ today|kendo\ voucher\ benefits\ today|kendo\ voucher\ benefit\ now|kendo\ voucher\ benefits\ now|kendo\ voucher\ benefit\ plan\ today|kendo\ voucher\ benefit\ program\ today|kendo\ voucher\ benefit\ of\ \$400|kendo\ voucher\ benefits\ of\ \$400|kendo\ voucher\ benefit\ worth\ \$400|kendo\ voucher\ benefits\ worth\ \$400|kendo\ voucher\ benefit\ up\ to\ \$400|kendo\ voucher\ benefits\ up\ to\ \$400|kendo\ voucher\ benefit\ of\ \$600|kendo\ voucher\ benefits\ of\ \$600|kendo\ voucher\ benefit\ worth\ \$600|kendo\ voucher\ benefits\ worth\ \$600|kendo\ voucher\ benefit\ up\ to\ \$600|kendo\ voucher\ benefits\ up\ to\ \$600|kendo\ voucher\ benefit\ of\ \$800|kendo\ voucher\ benefits\ of\ \$800|kendo\ voucher\ benefit\ worth\ \$800|kendo\ voucher\ benefits\ worth\ \$800|kendo\ voucher\ benefit\ up\ to\ \$800|kendo\ voucher\ benefits\ up\ to\ \$800|kendo\ voucher\ benefit\ for\ dads|kendo\ voucher\ benefits\ for\ dads|kendo\ voucher\ benefit\ for\ fathers|kendo\ voucher\ benefits\ for\ fathers|kendo\ voucher\ benefits\ for\ parents|kendo\ voucher\ benefit\ for\ crew|kendo\ voucher\ benefits\ for\ crew|kendo\ voucher\ benefit\ for\ aides|kendo\ voucher\ benefits\ for\ aides|kendo\ voucher\ benefit\ for\ temps|kendo\ voucher\ benefits\ for\ temps|kendo\ voucher\ benefit\ for\ helpers|kendo\ voucher\ benefits\ for\ helpers|kendo\ voucher\ benefit\ for\ apprentices|kendo\ voucher\ benefits\ for\ apprentices|kendo\ voucher\ benefit\ for\ applicants|kendo\ voucher\ benefits\ for\ applicants|kendo\ voucher\ benefit\ for\ candidates|kendo\ voucher\ benefits\ for\ candidates|kendo\ voucher\ benefit\ for\ executives|kendo\ voucher\ benefits\ for\ executives|kendo\ voucher\ benefit\ bonus|kendo\ voucher\ benefits\ bonus|kendo\ voucher\ benefit\ grant|kendo\ voucher\ benefits\ grant|kendo\ voucher\ benefit\ points|kendo\ voucher\ benefits\ points|kendo\ voucher\ benefit\ reward|kendo\ voucher\ benefits\ reward|kendo\ voucher\ benefit\ coverage|kendo\ voucher\ benefits\ coverage|kendo\ voucher\ benefit\ fund|kendo\ voucher\ benefits\ fund|kendo\ voucher\ benefit\ support|kendo\ voucher\ benefits\ support|additional\ kendo\ voucher\ benefit|additional\ kendo\ voucher\ benefits|extra\ kendo\ voucher\ benefit|extra\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ \$400|kendo\ voucher\ benefits\ \$400|kendo\ voucher\ benefit\ \$600|kendo\ voucher\ benefits\ \$600|kendo\ voucher\ benefit\ \$800|kendo\ voucher\ benefits\ \$800|kendo\ voucher\ benefit\ \$900|kendo\ voucher\ benefits\ \$900|kendo\ voucher\ benefit\ of\ \$900|kendo\ voucher\ benefits\ of\ \$900|kendo\ voucher\ benefit\ worth\ \$900|kendo\ voucher\ benefits\ worth\ \$900|kendo\ voucher\ benefit\ up\ to\ \$900|kendo\ voucher\ benefits\ up\ to\ \$900|kendo\ voucher\ benefit\ for\ moms|kendo\ voucher\ benefits\ for\ moms|kendo\ voucher\ benefit\ for\ mothers|kendo\ voucher\ benefits\ for\ mothers|kendo\ voucher\ benefit\ for\ kids|kendo\ voucher\ benefits\ for\ kids|kendo\ voucher\ benefit\ for\ children|kendo\ voucher\ benefits\ for\ children|kendo\ voucher\ benefit\ for\ seniors|kendo\ voucher\ benefits\ for\ seniors|kendo\ voucher\ benefit\ for\ retirees|kendo\ voucher\ benefits\ for\ retirees|kendo\ voucher\ benefit\ for\ veterans|kendo\ voucher\ benefits\ for\ veterans|kendo\ voucher\ benefit\ for\ spouses|kendo\ voucher\ benefits\ for\ spouses|kendo\ voucher\ benefit\ for\ partners|kendo\ voucher\ benefits\ for\ partners|kendo\ voucher\ benefit\ for\ families|kendo\ voucher\ benefits\ for\ families|kendo\ voucher\ benefit\ for\ dependents|kendo\ voucher\ benefits\ for\ dependents|kendo\ voucher\ benefit\ card|kendo\ voucher\ benefits\ card|kendo\ voucher\ benefit\ pass|kendo\ voucher\ benefits\ pass|kendo\ voucher\ benefit\ access|kendo\ voucher\ benefits\ access|kendo\ voucher\ benefit\ entry|kendo\ voucher\ benefits\ entry|kendo\ voucher\ benefit\ \$1000|kendo\ voucher\ benefits\ \$1000|kendo\ voucher\ benefit\ worth\ \$1000|kendo\ voucher\ benefits\ worth\ \$1000|kendo\ voucher\ benefit\ up\ to\ \$1000|kendo\ voucher\ benefits\ up\ to\ \$1000|kendo\ voucher\ benefit\ \$125|kendo\ voucher\ benefits\ \$125|kendo\ voucher\ benefit\ \$175|kendo\ voucher\ benefits\ \$175|kendo\ voucher\ benefit\ for\ grandparents|kendo\ voucher\ benefits\ for\ grandparents|kendo\ voucher\ benefit\ for\ toddlers|kendo\ voucher\ benefits\ for\ toddlers|kendo\ voucher\ benefit\ for\ infants|kendo\ voucher\ benefits\ for\ infants|kendo\ voucher\ benefit\ for\ babies|kendo\ voucher\ benefits\ for\ babies|kendo\ voucher\ benefit\ for\ teens|kendo\ voucher\ benefits\ for\ teens|kendo\ voucher\ benefit\ for\ teenagers|kendo\ voucher\ benefits\ for\ teenagers|kendo\ voucher\ benefit\ for\ adults|kendo\ voucher\ benefits\ for\ adults|kendo\ voucher\ benefit\ for\ women|kendo\ voucher\ benefits\ for\ women|kendo\ voucher\ benefit\ for\ men|kendo\ voucher\ benefits\ for\ men|kendo\ voucher\ benefit\ for\ girls|kendo\ voucher\ benefits\ for\ girls|kendo\ voucher\ benefit\ for\ boys|kendo\ voucher\ benefits\ for\ boys|kendo\ voucher\ benefit\ ticket|kendo\ voucher\ benefits\ ticket|kendo\ voucher\ benefits\ voucher|kendo\ voucher\ benefit\ membership|kendo\ voucher\ benefits\ membership|kendo\ voucher\ benefit\ subscription|kendo\ voucher\ benefits\ subscription|kendo\ voucher\ benefit\ \$1500|kendo\ voucher\ benefits\ \$1500|kendo\ voucher\ benefit\ worth\ \$1500|kendo\ voucher\ benefits\ worth\ \$1500|kendo\ voucher\ benefit\ up\ to\ \$1500|kendo\ voucher\ benefits\ up\ to\ \$1500|kendo\ voucher\ benefit\ \$225|kendo\ voucher\ benefits\ \$225|kendo\ voucher\ benefit\ \$275|kendo\ voucher\ benefits\ \$275|kendo\ voucher\ benefit\ is\ included|kendo\ voucher\ benefits\ are\ included|kendo\ voucher\ benefit\ is\ provided|kendo\ voucher\ benefits\ are\ provided|kendo\ voucher\ benefit\ \-\ included|kendo\ voucher\ benefits\ \-\ included|kendo\ voucher\ benefit\ \-\ provided|kendo\ voucher\ benefits\ \-\ provided|a\ monthly\ kendo\ voucher\ benefit|a\ monthly\ kendo\ voucher\ benefits|the\ monthly\ kendo\ voucher\ benefit|kendo\ voucher\ benefit\ per\ month|kendo\ voucher\ benefits\ per\ month|kendo\ voucher\ benefit\ per\ year|kendo\ voucher\ benefits\ per\ year|kendo\ voucher\ benefit\ \(worth\ \$100\)|kendo\ voucher\ benefits\ \(worth\ \$100\)|kendo\ voucher\ benefit\ \&\ more|kendo\ voucher\ benefits\ \&\ more|kendo\ voucher\ benefit\ from\ day\ one|kendo\ voucher\ benefits\ from\ day\ one|kendo\ voucher\ benefit\ for\ every\ employee|kendo\ voucher\ benefits\ for\ every\ employee|kendo\ voucher\ benefit\ for\ each\ employee|kendo\ voucher\ benefits\ for\ each\ employee|kendo\ voucher\ benefit\ for\ every\ worker|kendo\ voucher\ benefits\ for\ every\ worker|kendo\ voucher\ benefit\ for\ each\ worker|kendo\ voucher\ benefits\ for\ each\ worker|kendo\ voucher\ benefit\ for\ employee|kendo\ voucher\ benefits\ for\ employee|kendo\ voucher\ benefit\ for\ worker|kendo\ voucher\ benefits\ for\ worker|kendo\ voucher\ benefit\ for\ all\ the\ staff|kendo\ voucher\ benefits\ for\ all\ the\ staff|kendo\ voucher\ benefit\ for\ all\ the\ employees|kendo\ voucher\ benefits\ for\ all\ the\ employees|kendo\ voucher\ benefit\ perks|kendo\ voucher\ benefits\ perks|kendo\ voucher\ benefit\ weekly|kendo\ voucher\ benefits\ weekly|kendo\ voucher\ benefit\ \$700|kendo\ voucher\ benefits\ \$700|kendo\ voucher\ benefit\ \$500|kendo\ voucher\ benefits\ \$500|kendo\ voucher\ benefit\ worth\ \$950|kendo\ voucher\ benefits\ worth\ \$950|kendo\ voucher\ benefit\ worth\ \$700|kendo\ voucher\ benefits\ worth\ \$700|kendo\ voucher\ benefit\ up\ to\ \$700|kendo\ voucher\ benefits\ up\ to\ \$700|kendo\ voucher\ benefit\ for\ sons|kendo\ voucher\ benefits\ for\ sons|kendo\ voucher\ benefit\ for\ daughters|kendo\ voucher\ benefits\ for\ daughters|kendo\ voucher\ benefit\ for\ siblings|kendo\ voucher\ benefits\ for\ siblings|kendo\ voucher\ benefit\ for\ brothers|kendo\ voucher\ benefits\ for\ brothers|kendo\ voucher\ benefit\ for\ sisters|kendo\ voucher\ benefits\ for\ sisters|kendo\ voucher\ benefit\ for\ husbands|kendo\ voucher\ benefits\ for\ husbands|kendo\ voucher\ benefit\ for\ wives|kendo\ voucher\ benefits\ for\ wives|kendo\ voucher\ benefit\ for\ grandchildren|kendo\ voucher\ benefits\ for\ grandchildren|kendo\ voucher\ benefit\ for\ nieces|kendo\ voucher\ benefits\ for\ nieces|kendo\ voucher\ benefit\ for\ nephews|kendo\ voucher\ benefits\ for\ nephews|kendo\ voucher\ benefit\ for\ uncles|kendo\ voucher\ benefits\ for\ uncles|kendo\ voucher\ benefit\ for\ aunts|kendo\ voucher\ benefits\ for\ aunts|kendo\ voucher\ benefit\ for\ cousins|kendo\ voucher\ benefits\ for\ cousins|kendo\ voucher\ benefit\ wallet|kendo\ voucher\ benefits\ wallet|kendo\ voucher\ benefit\ gift|kendo\ voucher\ benefits\ gift|kendo\ voucher\ benefit\ coupon|kendo\ voucher\ benefits\ coupon|kendo\ voucher\ benefit\ deal|kendo\ voucher\ benefits\ deal|kendo\ voucher\ benefit\ credit\ card|kendo\ voucher\ benefits\ credit\ card|kendo\ voucher\ benefit\ gift\ card|kendo\ voucher\ benefits\ gift\ card|kendo\ voucher\ benefit\ \$2000|kendo\ voucher\ benefits\ \$2000|kendo\ voucher\ benefit\ worth\ \$2000|kendo\ voucher\ benefits\ worth\ \$2000|kendo\ voucher\ benefit\ up\ to\ \$2000|kendo\ voucher\ benefits\ up\ to\ \$2000|kendo\ voucher\ benefit\ \$325|kendo\ voucher\ benefits\ \$325|kendo\ voucher\ benefit\ \$375|kendo\ voucher\ benefits\ \$375|kendo\ voucher\ benefit…|kendo\ voucher\ benefits…|kendo\ voucher\ benefit\ …|kendo\ voucher\ benefits\ …|kendo\ voucher\ benefit\-|kendo\ voucher\ benefits\-|kendo\ voucher\ benefit\ \-|kendo\ voucher\ benefits\ \-|kendo\ voucher\ benefit–|kendo\ voucher\ benefits–|kendo\ voucher\ benefit—|kendo\ voucher\ benefits—|kendo\ voucher\ benefit\ wallet\ for\ employees|kendo\ voucher\ benefits\ wallet\ for\ employees|kendo\ voucher\ benefit\ wallet\ for\ staff|kendo\ voucher\ benefits\ wallet\ for\ staff|kendo\ voucher\ benefit\ for\ in\-laws|kendo\ voucher\ benefits\ for\ in\-laws|kendo\ voucher\ benefit\ for\ stepchildren|kendo\ voucher\ benefits\ for\ stepchildren|kendo\ voucher\ benefit\ for\ stepkids|kendo\ voucher\ benefits\ for\ stepkids|kendo\ voucher\ benefit\ for\ foster\ children|kendo\ voucher\ benefits\ for\ foster\ children|kendo\ voucher\ benefit\ for\ adopted\ children|kendo\ voucher\ benefits\ for\ adopted\ children|kendo\ voucher\ benefit\ for\ godchildren|kendo\ voucher\ benefits\ for\ godchildren|kendo\ voucher\ benefit\ for\ grandsons|kendo\ voucher\ benefits\ for\ grandsons|kendo\ voucher\ benefit\ for\ granddaughters|kendo\ voucher\ benefits\ for\ granddaughters|kendo\ voucher\ benefit\ for\ great\-grandchildren|kendo\ voucher\ benefits\ for\ great\-grandchildren|kendo\ voucher\ benefit\ for\ parents\-in\-law|kendo\ voucher\ benefits\ for\ parents\-in\-law|kendo\ voucher\ benefit\ for\ mothers\-in\-law|kendo\ voucher\ benefits\ for\ mothers\-in\-law|kendo\ voucher\ benefit\ for\ fathers\-in\-law|kendo\ voucher\ benefits\ for\ fathers\-in\-law|kendo\ voucher\ benefit\ for\ sisters\-in\-law|kendo\ voucher\ benefits\ for\ sisters\-in\-law|kendo\ voucher\ benefit\ for\ brothers\-in\-law|kendo\ voucher\ benefits\ for\ brothers\-in\-law|kendo\ voucher\ benefit\ check|kendo\ voucher\ benefits\ check|kendo\ voucher\ benefit\ payout|kendo\ voucher\ benefits\ payout|kendo\ voucher\ benefit\ app|kendo\ voucher\ benefits\ app|kendo\ voucher\ benefit\ portal|kendo\ voucher\ benefits\ portal|kendo\ voucher\ benefit\ account|kendo\ voucher\ benefits\ account|kendo\ voucher\ benefit\ balance|kendo\ voucher\ benefits\ balance|kendo\ voucher\ benefit\ \$2500|kendo\ voucher\ benefits\ \$2500|kendo\ voucher\ benefit\ worth\ \$2500|kendo\ voucher\ benefits\ worth\ \$2500|kendo\ voucher\ benefit\ up\ to\ \$2500|kendo\ voucher\ benefits\ up\ to\ \$2500|kendo\ voucher\ benefit\ \$100|kendo\ voucher\ benefits\ \$100|kendo\ voucher\ benefit\ \$425|kendo\ voucher\ benefits\ \$425|kendo\ voucher\ benefit\ \$475|kendo\ voucher\ benefits\ \$475|kendo\ voucher\ benefit\ each\ month|kendo\ voucher\ benefits\ each\ month|kendo\ voucher\ benefit\ every\ month|kendo\ voucher\ benefits\ every\ month|kendo\ voucher\ benefit\ each\ year|kendo\ voucher\ benefits\ each\ year|kendo\ voucher\ benefit\ every\ year|kendo\ voucher\ benefits\ every\ year|kendo\ voucher\ benefit\ each\ week|kendo\ voucher\ benefits\ each\ week|kendo\ voucher\ benefit\ every\ week|kendo\ voucher\ benefits\ every\ week|kendo\ voucher\ benefit\ each\ day|kendo\ voucher\ benefits\ each\ day|kendo\ voucher\ benefit\ every\ day|kendo\ voucher\ benefits\ every\ day|kendo\ voucher\ benefit\ per\ week|kendo\ voucher\ benefits\ per\ week|kendo\ voucher\ benefit\ per\ day|kendo\ voucher\ benefits\ per\ day|kendo\ voucher\ benefit;|kendo\ voucher\ benefits;|kendo\ voucher\ benefit,|kendo\ voucher\ benefits,|kendo\ voucher\ benefit\ check\ for\ employees|kendo\ voucher\ benefits\ check\ for\ employees|kendo\ voucher\ benefit\ account\ for\ staff|kendo\ voucher\ benefits\ account\ for\ staff|free\ kendo\ voucher\ benefits\ for\ all\ staff|free\ kendo\ voucher\ benefit\ for\ all\ employees|free\ kendo\ voucher\ benefits\ for\ all\ employees|free\ kendo\ voucher\ benefits\ for\ team|free\ kendo\ voucher\ benefit\ for\ volunteers|free\ kendo\ voucher\ benefits\ for\ volunteers|free\ kendo\ voucher\ benefit\ for\ workers|free\ kendo\ voucher\ benefits\ for\ workers|free\ kendo\ voucher\ benefit\ for\ everyone|free\ kendo\ voucher\ benefits\ for\ everyone|free\ kendo\ voucher\ benefit\ for\ team\ members|free\ kendo\ voucher\ benefits\ for\ team\ members|free\ kendo\ voucher\ benefit\ for\ colleagues|free\ kendo\ voucher\ benefits\ for\ colleagues|includes\ kendo\ voucher\ benefit\ for\ staff|includes\ kendo\ voucher\ benefits\ for\ staff|includes\ kendo\ voucher\ benefit\ for\ employees|includes\ kendo\ voucher\ benefits\ for\ employees|includes\ kendo\ voucher\ benefit\ for\ all\ staff|includes\ kendo\ voucher\ benefits\ for\ all\ staff|includes\ kendo\ voucher\ benefit\ for\ all\ employees|includes\ kendo\ voucher\ benefits\ for\ all\ employees|includes\ kendo\ voucher\ benefit\ for\ team|includes\ kendo\ voucher\ benefits\ for\ team|includes\ kendo\ voucher\ benefit\ for\ volunteers|includes\ kendo\ voucher\ benefits\ for\ volunteers|includes\ kendo\ voucher\ benefit\ for\ workers|includes\ kendo\ voucher\ benefits\ for\ workers|includes\ kendo\ voucher\ benefit\ for\ everyone|includes\ kendo\ voucher\ benefits\ for\ everyone|includes\ kendo\ voucher\ benefit\ for\ team\ members|includes\ kendo\ voucher\ benefits\ for\ team\ members|includes\ kendo\ voucher\ benefit\ for\ colleagues|includes\ kendo\ voucher\ benefits\ for\ colleagues|with\ kendo\ voucher\ benefit\ for\ staff|with\ kendo\ voucher\ benefits\ for\ staff|with\ kendo\ voucher\ benefit\ for\ employees|with\ kendo\ voucher\ benefits\ for\ employees|with\ kendo\ voucher\ benefit\ for\ all\ staff|with\ kendo\ voucher\ benefits\ for\ all\ staff|with\ kendo\ voucher\ benefit\ for\ all\ employees|with\ kendo\ voucher\ benefits\ for\ all\ employees|with\ kendo\ voucher\ benefit\ for\ team|with\ kendo\ voucher\ benefits\ for\ team|with\ kendo\ voucher\ benefit\ for\ volunteers|with\ kendo\ voucher\ benefits\ for\ volunteers|with\ kendo\ voucher\ benefit\ for\ workers|with\ kendo\ voucher\ benefits\ for\ workers|with\ kendo\ voucher\ benefit\ for\ everyone|with\ kendo\ voucher\ benefits\ for\ everyone|with\ kendo\ voucher\ benefit\ for\ team\ members|with\ kendo\ voucher\ benefits\ for\ team\ members|with\ kendo\ voucher\ benefit\ for\ colleagues|with\ kendo\ voucher\ benefits\ for\ colleagues|our\ kendo\ voucher\ benefits\ for\ employees|our\ kendo\ voucher\ benefit\ for\ all\ staff|our\ kendo\ voucher\ benefits\ for\ all\ staff|our\ kendo\ voucher\ benefit\ for\ all\ employees|our\ kendo\ voucher\ benefits\ for\ all\ employees|our\ kendo\ voucher\ benefits\ for\ team|our\ kendo\ voucher\ benefit\ for\ volunteers|our\ kendo\ voucher\ benefits\ for\ volunteers|our\ kendo\ voucher\ benefit\ for\ workers|our\ kendo\ voucher\ benefits\ for\ workers|our\ kendo\ voucher\ benefit\ for\ everyone|our\ kendo\ voucher\ benefits\ for\ everyone|our\ kendo\ voucher\ benefit\ for\ team\ members|our\ kendo\ voucher\ benefits\ for\ team\ members|our\ kendo\ voucher\ benefit\ for\ colleagues|our\ kendo\ voucher\ benefits\ for\ colleagues|your\ kendo\ voucher\ benefits\ for\ staff|your\ kendo\ voucher\ benefit\ for\ employees|your\ kendo\ voucher\ benefits\ for\ employees|your\ kendo\ voucher\ benefit\ for\ all\ staff|your\ kendo\ voucher\ benefits\ for\ all\ staff|your\ kendo\ voucher\ benefit\ for\ all\ employees|your\ kendo\ voucher\ benefits\ for\ all\ employees|your\ kendo\ voucher\ benefit\ for\ team|your\ kendo\ voucher\ benefits\ for\ team|your\ kendo\ voucher\ benefit\ for\ volunteers|your\ kendo\ voucher\ benefits\ for\ volunteers|your\ kendo\ voucher\ benefit\ for\ workers|your\ kendo\ voucher\ benefits\ for\ workers|your\ kendo\ voucher\ benefit\ for\ everyone|your\ kendo\ voucher\ benefits\ for\ everyone|your\ kendo\ voucher\ benefit\ for\ team\ members|your\ kendo\ voucher\ benefits\ for\ team\ members|your\ kendo\ voucher\ benefit\ for\ colleagues|your\ kendo\ voucher\ benefits\ for\ colleagues|kendo\ voucher\ benefit\ for\ widows|kendo\ voucher\ benefits\ for\ widows|kendo\ voucher\ benefit\ for\ widowers|kendo\ voucher\ benefits\ for\ widowers|kendo\ voucher\ benefit\ for\ orphans|kendo\ voucher\ benefits\ for\ orphans|kendo\ voucher\ benefit\ for\ foster\ parents|kendo\ voucher\ benefits\ for\ foster\ parents|kendo\ voucher\ benefit\ for\ single\ parents|kendo\ voucher\ benefits\ for\ single\ parents|kendo\ voucher\ benefit\ for\ new\ parents|kendo\ voucher\ benefits\ for\ new\ parents|kendo\ voucher\ benefit\ for\ expecting\ mothers|kendo\ voucher\ benefits\ for\ expecting\ mothers|kendo\ voucher\ benefit\ for\ pregnant\ women|kendo\ voucher\ benefits\ for\ pregnant\ women|kendo\ voucher\ benefit\ helpline|kendo\ voucher\ benefits\ helpline|kendo\ voucher\ benefit\ hotline|kendo\ voucher\ benefits\ hotline|kendo\ voucher\ benefit\ center|kendo\ voucher\ benefits\ center|kendo\ voucher\ benefit\ centre|kendo\ voucher\ benefits\ centre|kendo\ voucher\ benefit\ office|kendo\ voucher\ benefits\ office|kendo\ voucher\ benefit\ desk|kendo\ voucher\ benefits\ desk|kendo\ voucher\ benefit\ line|kendo\ voucher\ benefits\ line|kendo\ voucher\ benefit\ \$3000|kendo\ voucher\ benefits\ \$3000|kendo\ voucher\ benefit\ worth\ \$3000|kendo\ voucher\ benefits\ worth\ \$3000|kendo\ voucher\ benefit\ up\ to\ \$3000|kendo\ voucher\ benefits\ up\ to\ \$3000|kendo\ voucher\ benefit\ \$525|kendo\ voucher\ benefits\ \$525|kendo\ voucher\ benefit\ \$575|kendo\ voucher\ benefits\ \$575|kendo\ voucher\ benefit\ twice\ a\ month|kendo\ voucher\ benefits\ twice\ a\ month|kendo\ voucher\ benefit\ twice\ a\ year|kendo\ voucher\ benefits\ twice\ a\ year|kendo\ voucher\ benefit\ once\ a\ month|kendo\ voucher\ benefits\ once\ a\ month|kendo\ voucher\ benefit\ once\ a\ year|kendo\ voucher\ benefits\ once\ a\ year|kendo\ voucher\ benefit\.\.|kendo\ voucher\ benefits\.\.|free\ kendo\-voucher\ benefit|free\ kendo\-voucher\ benefits|includes\ kendo\-voucher\ benefit|includes\ kendo\-voucher\ benefits|with\ kendo\-voucher\ benefit|with\ kendo\-voucher\ benefits|our\ kendo\-voucher\ benefit|our\ kendo\-voucher\ benefits|your\ kendo\-voucher\ benefit|your\ kendo\-voucher\ benefits|a\ kendo\-voucher\ benefits|the\ kendo\-voucher\ benefit|monthly\ kendo\-voucher\ benefit|monthly\ kendo\-voucher\ benefits|annual\ kendo\-voucher\ benefit|annual\ kendo\-voucher\ benefits|generous\ kendo\-voucher\ benefit|generous\ kendo\-voucher\ benefits|paid\ kendo\-voucher\ benefit|paid\ kendo\-voucher\ benefits|kendo\-voucher\ benefits\ for\ employees|kendo\-voucher\ benefits\ for\ all\ staff|kendo\-voucher\ benefits\ for\ all\ employees|kendo\-voucher\ benefits\ for\ team|kendo\-voucher\ benefit\ for\ volunteers|kendo\-voucher\ benefits\ for\ volunteers|kendo\-voucher\ benefit\ for\ workers|kendo\-voucher\ benefits\ for\ workers|kendo\-voucher\ benefit\ for\ everyone|kendo\-voucher\ benefits\ for\ everyone|kendo\-voucher\ benefit\ for\ team\ members|kendo\-voucher\ benefits\ for\ team\ members|kendo\-voucher\ benefit\ for\ colleagues|kendo\-voucher\ benefits\ for\ colleagues|kendo\-voucher\ benefit\ for\ contractors|kendo\-voucher\ benefits\ for\ contractors|kendo\-voucher\ benefit\ for\ interns|kendo\-voucher\ benefits\ for\ interns|kendo\-voucher\ benefit\ package|kendo\-voucher\ benefits\ package|kendo\-voucher\ benefit\ scheme|kendo\-voucher\ benefits\ scheme|kendo\-voucher\ benefit\ policy|kendo\-voucher\ benefits\ policy|kendo\-voucher\ benefit\ perk|kendo\-voucher\ benefits\ perk|kendo\-voucher\ benefit\ options|kendo\-voucher\ benefits\ options|kendo\ voucher\ benefit\ \$3500|kendo\ voucher\ benefits\ \$3500|kendo\ voucher\ benefit\ worth\ \$3500|kendo\ voucher\ benefits\ worth\ \$3500|kendo\ voucher\ benefit\ up\ to\ \$3500|kendo\ voucher\ benefits\ up\ to\ \$3500|kendo\ voucher\ benefit\ \$625|kendo\ voucher\ benefits\ \$625|kendo\ voucher\ benefit\ \$675|kendo\ voucher\ benefits\ \$675|kendo\ voucher\ benefit\ for\ stepparents|kendo\ voucher\ benefits\ for\ stepparents|kendo\ voucher\ benefit\ for\ stepmothers|kendo\ voucher\ benefits\ for\ stepmothers|kendo\ voucher\ benefit\ for\ stepfathers|kendo\ voucher\ benefits\ for\ stepfathers|kendo\ voucher\ benefit\ for\ godparents|kendo\ voucher\ benefits\ for\ godparents|kendo\ voucher\ benefit\ for\ godmothers|kendo\ voucher\ benefits\ for\ godmothers|kendo\ voucher\ benefit\ for\ godfathers|kendo\ voucher\ benefits\ for\ godfathers|kendo\ voucher\ benefit\ for\ boyfriends|kendo\ voucher\ benefits\ for\ boyfriends|kendo\ voucher\ benefit\ for\ girlfriends|kendo\ voucher\ benefits\ for\ girlfriends|kendo\ voucher\ benefit\ marketplace|kendo\ voucher\ benefits\ marketplace|kendo\ voucher\ benefit\ store|kendo\ voucher\ benefits\ store|kendo\ voucher\ benefit\ shop|kendo\ voucher\ benefits\ shop|kendo\ voucher\ benefit\ catalog|kendo\ voucher\ benefits\ catalog|kendo\ voucher\ benefit\ catalogue|kendo\ voucher\ benefits\ catalogue|kendo\ voucher\ benefit\ directory|kendo\ voucher\ benefits\ directory|kendo\ voucher\ benefit\ guide|kendo\ voucher\ benefits\ guide|kendo\ voucher\ benefit\ handbook|kendo\ voucher\ benefits\ handbook|kendo\ voucher\ benefit\ every\ other\ month|kendo\ voucher\ benefits\ every\ other\ month|kendo\ voucher\ benefit\ every\ other\ year|kendo\ voucher\ benefits\ every\ other\ year|kendo\ voucher\ benefit\ every\ other\ week|kendo\ voucher\ benefits\ every\ other\ week|kendo\ voucher\ benefit\ twice\ weekly|kendo\ voucher\ benefits\ twice\ weekly|kendo\ voucher\ benefit\ twice\ monthly|kendo\ voucher\ benefits\ twice\ monthly|kendo\ voucher\ benefit\ twice\ yearly|kendo\ voucher\ benefits\ twice\ yearly|kendo\ voucher\ benefit\ once\ weekly|kendo\ voucher\ benefits\ once\ weekly|kendo\ voucher\ benefits\.\.\.|"kendo\ voucher\ benefit"|"kendo\ voucher\ benefits"|'kendo\ voucher\ benefit'|'kendo\ voucher\ benefits'|“kendo\ voucher\ benefit”|“kendo\ voucher\ benefits”|‘kendo\ voucher\ benefit’|‘kendo\ voucher\ benefits’|\[kendo\ voucher\ benefit\]|\[kendo\ voucher\ benefits\]|\{kendo\ voucher\ benefit\}|\{kendo\ voucher\ benefits\}|«kendo\ voucher\ benefit»|«kendo\ voucher\ benefits»|\(kendo\ voucher\ benefit|\(kendo\ voucher\ benefits|\[kendo\ voucher\ benefit|\[kendo\ voucher\ benefits|kendo​\ voucher\ benefit|kendo​\ voucher\ benefits|kendo\ voucher\ bene​fit|kendo\ voucher\ bene​fits|kendo‌\ voucher\ benefit|kendo‌\ voucher\ benefits|kendo\ voucher\ bene‌fit|kendo\ voucher\ bene‌fits|kendo‍\ voucher\ benefit|kendo‍\ voucher\ benefits|kendo\ voucher\ bene‍fit|kendo\ voucher\ bene‍fits|kendo­\ voucher\ benefit|kendo­\ voucher\ benefits|kendo\ voucher\ bene­fit|kendo\ voucher\ bene­fits|kendo⁠\ voucher\ benefit|kendo⁠\ voucher\ benefits|kendo\ voucher\ bene⁠fit|kendo\ voucher\ bene⁠fits|kendo﻿\ voucher\ benefit|kendo﻿\ voucher\ benefits|kendo\ voucher\ bene﻿fit|kendo\ voucher\ bene﻿fits|kendo\ voucher\ benefit\ \&\ perks|kendo\ voucher\ benefits\ \&\ perks|kendo\ voucher\ benefit\ \+\ perks|kendo\ voucher\ benefits\ \+\ perks|kendo\ voucher\ benefit\ \&\ benefits|kendo\ voucher\ benefits\ \&\ benefits|kendo\ voucher\ benefit\ \+\ benefits|kendo\ voucher\ benefits\ \+\ benefits|kendo\ voucher\ benefit\ \&\ extras|kendo\ voucher\ benefits\ \&\ extras|kendo\ voucher\ benefit\ \+\ extras|kendo\ voucher\ benefits\ \+\ extras|plus\ kendo\ voucher\ benefit|plus\ kendo\ voucher\ benefits|plus\ kendo\ voucher\ benefit\ program|plus\ kendo\ voucher\ benefits\ program|also\ kendo\ voucher\ benefit|also\ kendo\ voucher\ benefits|also\ kendo\ voucher\ benefit\ program|also\ kendo\ voucher\ benefits\ program|our\ kendo\ voucher\ benefit\ scheme|our\ kendo\ voucher\ benefits\ scheme|our\ kendo\ voucher\ benefit\ perk|our\ kendo\ voucher\ benefits\ perk|your\ kendo\ voucher\ benefits\ program|your\ kendo\ voucher\ benefits\ plan|your\ kendo\ voucher\ benefit\ package|your\ kendo\ voucher\ benefits\ package|your\ kendo\ voucher\ benefit\ scheme|your\ kendo\ voucher\ benefits\ scheme|your\ kendo\ voucher\ benefit\ perk|your\ kendo\ voucher\ benefits\ perk|the\ kendo\ voucher\ benefits\ program|the\ kendo\ voucher\ benefits\ scheme|the\ kendo\ voucher\ benefits\ perk|a\ kendo\ voucher\ benefits\ scheme|a\ kendo\ voucher\ benefits\ perk|free\ kendo\ voucher\ benefit\ package|free\ kendo\ voucher\ benefits\ package|free\ kendo\ voucher\ benefit\ scheme|free\ kendo\ voucher\ benefits\ scheme|free\ kendo\ voucher\ benefit\ perk|free\ kendo\ voucher\ benefits\ perk|staff\ kendo\ voucher\ benefits\ program|staff\ kendo\ voucher\ benefit\ plan|staff\ kendo\ voucher\ benefits\ plan|staff\ kendo\ voucher\ benefit\ package|staff\ kendo\ voucher\ benefits\ package|staff\ kendo\ voucher\ benefit\ scheme|staff\ kendo\ voucher\ benefits\ scheme|staff\ kendo\ voucher\ benefit\ perk|staff\ kendo\ voucher\ benefits\ perk|employee\ kendo\ voucher\ benefits\ plan|employee\ kendo\ voucher\ benefit\ package|employee\ kendo\ voucher\ benefits\ package|employee\ kendo\ voucher\ benefit\ scheme|employee\ kendo\ voucher\ benefits\ scheme|employee\ kendo\ voucher\ benefit\ perk|employee\ kendo\ voucher\ benefits\ perk|monthly\ kendo\ voucher\ benefit\ scheme|monthly\ kendo\ voucher\ benefits\ scheme|monthly\ kendo\ voucher\ benefit\ perk|monthly\ kendo\ voucher\ benefits\ perk|annual\ kendo\ voucher\ benefits\ program|annual\ kendo\ voucher\ benefits\ plan|annual\ kendo\ voucher\ benefits\ package|annual\ kendo\ voucher\ benefit\ scheme|annual\ kendo\ voucher\ benefits\ scheme|annual\ kendo\ voucher\ benefit\ perk|annual\ kendo\ voucher\ benefits\ perk|generous\ kendo\ voucher\ benefits\ plan|generous\ kendo\ voucher\ benefits\ package|generous\ kendo\ voucher\ benefit\ scheme|generous\ kendo\ voucher\ benefits\ scheme|generous\ kendo\ voucher\ benefit\ perk|generous\ kendo\ voucher\ benefits\ perk|paid\ kendo\ voucher\ benefit\ program|paid\ kendo\ voucher\ benefits\ program|paid\ kendo\ voucher\ benefit\ plan|paid\ kendo\ voucher\ benefits\ plan|paid\ kendo\ voucher\ benefit\ package|paid\ kendo\ voucher\ benefits\ package|paid\ kendo\ voucher\ benefit\ scheme|paid\ kendo\ voucher\ benefits\ scheme|paid\ kendo\ voucher\ benefit\ perk|paid\ kendo\ voucher\ benefits\ perk|includes\ kendo\ voucher\ benefits\ program|includes\ kendo\ voucher\ benefit\ plan|includes\ kendo\ voucher\ benefits\ plan|includes\ kendo\ voucher\ benefit\ package|includes\ kendo\ voucher\ benefits\ package|includes\ kendo\ voucher\ benefit\ scheme|includes\ kendo\ voucher\ benefits\ scheme|includes\ kendo\ voucher\ benefit\ perk|includes\ kendo\ voucher\ benefits\ perk|with\ kendo\ voucher\ benefit\ program|with\ kendo\ voucher\ benefits\ program|with\ kendo\ voucher\ benefit\ plan|with\ kendo\ voucher\ benefits\ plan|with\ kendo\ voucher\ benefit\ package|with\ kendo\ voucher\ benefits\ package|with\ kendo\ voucher\ benefit\ scheme|with\ kendo\ voucher\ benefits\ scheme|with\ kendo\ voucher\ benefit\ perk|with\ kendo\ voucher\ benefits\ perk|kendo\ voucher\ benefit\ for\ fiances|kendo\ voucher\ benefits\ for\ fiances|kendo\ voucher\ benefit\ for\ fiancees|kendo\ voucher\ benefits\ for\ fiancees|kendo\ voucher\ benefit\ for\ roommates|kendo\ voucher\ benefits\ for\ roommates|kendo\ voucher\ benefit\ for\ housemates|kendo\ voucher\ benefits\ for\ housemates|kendo\ voucher\ benefit\ for\ neighbors|kendo\ voucher\ benefits\ for\ neighbors|kendo\ voucher\ benefit\ for\ neighbours|kendo\ voucher\ benefits\ for\ neighbours|kendo\ voucher\ benefit\ for\ guests|kendo\ voucher\ benefits\ for\ guests|kendo\ voucher\ benefit\ for\ visitors|kendo\ voucher\ benefits\ for\ visitors|kendo\ voucher\ benefit\ lounge|kendo\ voucher\ benefits\ lounge|kendo\ voucher\ benefit\ room|kendo\ voucher\ benefits\ room|kendo\ voucher\ benefit\ space|kendo\ voucher\ benefits\ space|kendo\ voucher\ benefit\ area|kendo\ voucher\ benefits\ area|kendo\ voucher\ benefit\ zone|kendo\ voucher\ benefits\ zone|kendo\ voucher\ benefit\ corner|kendo\ voucher\ benefits\ corner|kendo\ voucher\ benefit\ hub|kendo\ voucher\ benefits\ hub|kendo\ voucher\ benefit\ club|kendo\ voucher\ benefits\ club|kendo\ voucher\ benefit\ \$4000|kendo\ voucher\ benefits\ \$4000|kendo\ voucher\ benefit\ worth\ \$4000|kendo\ voucher\ benefits\ worth\ \$4000|kendo\ voucher\ benefit\ up\ to\ \$4000|kendo\ voucher\ benefits\ up\ to\ \$4000|kendo\ voucher\ benefit\ \$725|kendo\ voucher\ benefits\ \$725|kendo\ voucher\ benefit\ \$775|kendo\ voucher\ benefits\ \$775|kendo\ voucher\ benefit\ every\ fortnight|kendo\ voucher\ benefits\ every\ fortnight|kendo\ voucher\ benefit\ fortnightly|kendo\ voucher\ benefits\ fortnightly|kendo\ voucher\ benefit\ biweekly|kendo\ voucher\ benefits\ biweekly|kendo\ voucher\ benefit\ every\ two\ weeks|kendo\ voucher\ benefits\ every\ two\ weeks|kendo\ voucher\ benefit\ every\ two\ months|kendo\ voucher\ benefits\ every\ two\ months|kendo\ voucher\ benefit\~|kendo\ voucher\ benefits\~|kendo\ voucher\ benefit\*|kendo\ voucher\ benefits\*|kendo\ voucher\ benefit\ for\ landlords|kendo\ voucher\ benefits\ for\ landlords|kendo\ voucher\ benefit\ for\ landladies|kendo\ voucher\ benefits\ for\ landladies|kendo\ voucher\ benefit\ for\ tenants|kendo\ voucher\ benefits\ for\ tenants|kendo\ voucher\ benefit\ for\ renters|kendo\ voucher\ benefits\ for\ renters|kendo\ voucher\ benefit\ for\ homeowners|kendo\ voucher\ benefits\ for\ homeowners|kendo\ voucher\ benefit\ for\ residents|kendo\ voucher\ benefits\ for\ residents|kendo\ voucher\ benefit\ for\ occupants|kendo\ voucher\ benefits\ for\ occupants|kendo\ voucher\ benefit\ for\ dwellers|kendo\ voucher\ benefits\ for\ dwellers|kendo\ voucher\ benefit\ for\ lodgers|kendo\ voucher\ benefits\ for\ lodgers|kendo\ voucher\ benefit\ for\ boarders|kendo\ voucher\ benefits\ for\ boarders|kendo\ voucher\ benefit\ arena|kendo\ voucher\ benefits\ arena|kendo\ voucher\ benefit\ stadium|kendo\ voucher\ benefits\ stadium|kendo\ voucher\ benefit\ venue|kendo\ voucher\ benefits\ venue|kendo\ voucher\ benefit\ campus|kendo\ voucher\ benefits\ campus|kendo\ voucher\ benefit\ facility|kendo\ voucher\ benefits\ facility|kendo\ voucher\ benefit\ complex|kendo\ voucher\ benefits\ complex|kendo\ voucher\ benefit\ pavilion|kendo\ voucher\ benefits\ pavilion|kendo\ voucher\ benefit\ terrace|kendo\ voucher\ benefits\ terrace|kendo\ voucher\ benefit\ balcony|kendo\ voucher\ benefits\ balcony|kendo\ voucher\ benefit\ deck|kendo\ voucher\ benefits\ deck|kendo\ voucher\ benefit\ patio|kendo\ voucher\ benefits\ patio|kendo\ voucher\ benefit\ \$4500|kendo\ voucher\ benefits\ \$4500|kendo\ voucher\ benefit\ worth\ \$4500|kendo\ voucher\ benefits\ worth\ \$4500|kendo\ voucher\ benefit\ up\ to\ \$4500|kendo\ voucher\ benefits\ up\ to\ \$4500|kendo\ voucher\ benefit\ \$825|kendo\ voucher\ benefits\ \$825|kendo\ voucher\ benefit\ \$875|kendo\ voucher\ benefits\ \$875|kendo\ voucher\ benefit\ each\ quarter|kendo\ voucher\ benefits\ each\ quarter|kendo\ voucher\ benefit\ per\ quarter|kendo\ voucher\ benefits\ per\ quarter|kendo\ voucher\ benefit\ every\ semester|kendo\ voucher\ benefits\ every\ semester|kendo\ voucher\ benefit\ each\ semester|kendo\ voucher\ benefits\ each\ semester|kendo\ voucher\ benefit\ per\ semester|kendo\ voucher\ benefits\ per\ semester|kendo\ voucher\ benefit\ every\ trimester|kendo\ voucher\ benefits\ every\ trimester|kendo\ voucher\ benefit\^|kendo\ voucher\ benefits\^|kendo\ voucher\ benefit\#|kendo\ voucher\ benefits\#|kendo\ voucher\ benefit@|kendo\ voucher\ benefits@|•kendo\ voucher\ benefit|•kendo\ voucher\ benefits|\*\ kendo\ voucher\ benefit|\*\ kendo\ voucher\ benefits|>\ kendo\ voucher\ benefit|>\ kendo\ voucher\ benefits|—\ kendo\ voucher\ benefit|—\ kendo\ voucher\ benefits|–\ kendo\ voucher\ benefit|–\ kendo\ voucher\ benefits|enjoy\ kendo\ voucher\ benefit|enjoy\ kendo\ voucher\ benefits|enjoy\ kendo\ voucher\ benefit\ program|enjoy\ kendo\ voucher\ benefits\ program|get\ kendo\ voucher\ benefit|get\ kendo\ voucher\ benefits|get\ kendo\ voucher\ benefit\ program|get\ kendo\ voucher\ benefits\ program|receive\ kendo\ voucher\ benefit|receive\ kendo\ voucher\ benefits|receive\ kendo\ voucher\ benefit\ program|receive\ kendo\ voucher\ benefits\ program|offering\ kendo\ voucher\ benefit|offering\ kendo\ voucher\ benefits|offering\ kendo\ voucher\ benefit\ program|offering\ kendo\ voucher\ benefits\ program|providing\ kendo\ voucher\ benefit|providing\ kendo\ voucher\ benefits|providing\ kendo\ voucher\ benefit\ program|providing\ kendo\ voucher\ benefits\ program|featuring\ kendo\ voucher\ benefit|featuring\ kendo\ voucher\ benefits|featuring\ kendo\ voucher\ benefit\ program|featuring\ kendo\ voucher\ benefits\ program|kendo\ voucher\ benefit\ \&\ rewards|kendo\ voucher\ benefits\ \&\ rewards|kendo\ voucher\ benefit\ \+\ rewards|kendo\ voucher\ benefits\ \+\ rewards|kendo\ voucher\ benefit\ \&\ savings|kendo\ voucher\ benefits\ \&\ savings|kendo\ voucher\ benefit\ \+\ savings|kendo\ voucher\ benefits\ \+\ savings|kendo\ voucher\ benefit\ \&\ discounts|kendo\ voucher\ benefits\ \&\ discounts|kendo\ voucher\ benefit\ \+\ discounts|kendo\ voucher\ benefits\ \+\ discounts|‹kendo\ voucher\ benefit›|‹kendo\ voucher\ benefits›|„kendo\ voucher\ benefit“|„kendo\ voucher\ benefits“|〈kendo\ voucher\ benefit〉|〈kendo\ voucher\ benefits〉|​kendo\ voucher\ benefit|​kendo\ voucher\ benefits|kendo\ voucher\ benefit​|kendo\ voucher\ benefits​|⁠kendo\ voucher\ benefit|⁠kendo\ voucher\ benefits|kendo\ voucher\ benefit⁠|kendo\ voucher\ benefits⁠|﻿kendo\ voucher\ benefit|﻿kendo\ voucher\ benefits|kendo\ voucher\ benefit﻿|kendo\ voucher\ benefits﻿|great\ kendo\ voucher\ benefit|great\ kendo\ voucher\ benefits|great\ kendo\ voucher\ benefit\ program|discounted\ kendo\ voucher\ benefit|discounted\ kendo\ voucher\ benefits|discounted\ kendo\ voucher\ benefit\ program|employer\-paid\ kendo\ voucher\ benefit|employer\-paid\ kendo\ voucher\ benefits|employer\-paid\ kendo\ voucher\ benefit\ program|company\-paid\ kendo\ voucher\ benefit|company\-paid\ kendo\ voucher\ benefits|company\-paid\ kendo\ voucher\ benefit\ program|exclusive\ kendo\ voucher\ benefit|exclusive\ kendo\ voucher\ benefits|exclusive\ kendo\ voucher\ benefit\ program|premium\ kendo\ voucher\ benefit|premium\ kendo\ voucher\ benefits|premium\ kendo\ voucher\ benefit\ program|kendo\ voucher\ benefit\ after\ probation|kendo\ voucher\ benefits\ after\ probation|kendo\ voucher\ benefit\ for\ part\-time\ employees|kendo\ voucher\ benefits\ for\ part\-time\ employees|kendo\ voucher\ benefit\ for\ full\-time\ employees|kendo\ voucher\ benefits\ for\ full\-time\ employees|kendo\ voucher\ benefit\?\?|kendo\ voucher\ benefits\?\?|kendo\ voucher\ benefits!\?|kendo\ voucher\ benefit\ for\ customers|kendo\ voucher\ benefits\ for\ customers|kendo\ voucher\ benefit\ for\ clients|kendo\ voucher\ benefits\ for\ clients|kendo\ voucher\ benefits\ for\ members|kendo\ voucher\ benefit\ for\ subscribers|kendo\ voucher\ benefits\ for\ subscribers|kendo\ voucher\ benefit\ for\ patrons|kendo\ voucher\ benefits\ for\ patrons|kendo\ voucher\ benefit\ for\ shoppers|kendo\ voucher\ benefits\ for\ shoppers|kendo\ voucher\ benefit\ for\ buyers|kendo\ voucher\ benefits\ for\ buyers|kendo\ voucher\ benefit\ for\ users|kendo\ voucher\ benefits\ for\ users|kendo\ voucher\ benefit\ studio|kendo\ voucher\ benefits\ studio|kendo\ voucher\ benefit\ gymnasium|kendo\ voucher\ benefits\ gymnasium|kendo\ voucher\ benefit\ courtyard|kendo\ voucher\ benefits\ courtyard|kendo\ voucher\ benefit\ garden|kendo\ voucher\ benefits\ garden|kendo\ voucher\ benefit\ rooftop|kendo\ voucher\ benefits\ rooftop|kendo\ voucher\ benefit\ clubhouse|kendo\ voucher\ benefits\ clubhouse|kendo\ voucher\ benefit\ lodge|kendo\ voucher\ benefits\ lodge|kendo\ voucher\ benefit\ resort|kendo\ voucher\ benefits\ resort|kendo\ voucher\ benefit\ \$5000|kendo\ voucher\ benefits\ \$5000|kendo\ voucher\ benefit\ worth\ \$5000|kendo\ voucher\ benefits\ worth\ \$5000|kendo\ voucher\ benefit\ up\ to\ \$5000|kendo\ voucher\ benefits\ up\ to\ \$5000|kendo\ voucher\ benefit\ \$925|kendo\ voucher\ benefits\ \$925|kendo\ voucher\ benefit\ \$975|kendo\ voucher\ benefits\ \$975|kendo\ voucher\ benefit\ per\ annum|kendo\ voucher\ benefits\ per\ annum|kendo\ voucher\ benefit\ each\ trimester|kendo\ voucher\ benefits\ each\ trimester|kendo\ voucher\ benefit\ per\ trimester|kendo\ voucher\ benefits\ per\ trimester|kendo\ voucher\ benefit\ every\ academic\ year|kendo\ voucher\ benefits\ every\ academic\ year|kendo\ voucher\ benefit\ each\ academic\ year|kendo\ voucher\ benefits\ each\ academic\ year|claim\ kendo\ voucher\ benefit|claim\ kendo\ voucher\ benefits|redeem\ kendo\ voucher\ benefit|redeem\ kendo\ voucher\ benefits|unlock\ kendo\ voucher\ benefit|unlock\ kendo\ voucher\ benefits|access\ kendo\ voucher\ benefit|access\ kendo\ voucher\ benefits|explore\ kendo\ voucher\ benefit|explore\ kendo\ voucher\ benefits|discover\ kendo\ voucher\ benefit|discover\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ \&\ bonuses|kendo\ voucher\ benefits\ \&\ bonuses|kendo\ voucher\ benefit\ \+\ bonuses|kendo\ voucher\ benefits\ \+\ bonuses|kendo\ voucher\ benefit\ \&\ offers|kendo\ voucher\ benefits\ \&\ offers|kendo\ voucher\ benefit\ \+\ offers|kendo\ voucher\ benefits\ \+\ offers|kendo\ voucher\ benefit\ \&\ deals|kendo\ voucher\ benefits\ \&\ deals|kendo\ voucher\ benefit\ \+\ deals|kendo\ voucher\ benefits\ \+\ deals|《kendo\ voucher\ benefit》|《kendo\ voucher\ benefits》|「kendo\ voucher\ benefit」|「kendo\ voucher\ benefits」|【kendo\ voucher\ benefit】|【kendo\ voucher\ benefits】|kendo\ voucher\ benefit%|kendo\ voucher\ benefits%|amazing\ kendo\ voucher\ benefit|amazing\ kendo\ voucher\ benefits|amazing\ kendo\ voucher\ benefit\ program|wonderful\ kendo\ voucher\ benefit|wonderful\ kendo\ voucher\ benefits|wonderful\ kendo\ voucher\ benefit\ program|outstanding\ kendo\ voucher\ benefit|outstanding\ kendo\ voucher\ benefits|outstanding\ kendo\ voucher\ benefit\ program|exceptional\ kendo\ voucher\ benefit|exceptional\ kendo\ voucher\ benefits|exceptional\ kendo\ voucher\ benefit\ program|special\ kendo\ voucher\ benefit|special\ kendo\ voucher\ benefits|special\ kendo\ voucher\ benefit\ program|unique\ kendo\ voucher\ benefit|unique\ kendo\ voucher\ benefits|unique\ kendo\ voucher\ benefit\ program|\$200\ kendo\ voucher\ benefit|\$200\ kendo\ voucher\ benefits|\$500\ kendo\ voucher\ benefit|\$500\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ up\ to\ \$500|kendo\ voucher\ benefits\ up\ to\ \$500|kendo\ voucher\ benefit\ on\ fridays|kendo\ voucher\ benefits\ on\ fridays|kendo\ voucher\ benefit\ on\ weekends|kendo\ voucher\ benefits\ on\ weekends|kendo\ voucher\ benefit\ every\ friday|kendo\ voucher\ benefit\ each\ friday|kendo\ voucher\ benefit\ for\ athletes|kendo\ voucher\ benefits\ for\ athletes|kendo\ voucher\ benefit\ for\ players|kendo\ voucher\ benefits\ for\ players|kendo\ voucher\ benefit\ for\ coaches|kendo\ voucher\ benefits\ for\ coaches|kendo\ voucher\ benefit\ for\ referees|kendo\ voucher\ benefits\ for\ referees|kendo\ voucher\ benefit\ for\ spectators|kendo\ voucher\ benefits\ for\ spectators|kendo\ voucher\ benefit\ for\ fans|kendo\ voucher\ benefits\ for\ fans|kendo\ voucher\ benefit\ for\ supporters|kendo\ voucher\ benefits\ for\ supporters|kendo\ voucher\ benefit\ field|kendo\ voucher\ benefits\ field|kendo\ voucher\ benefit\ court|kendo\ voucher\ benefits\ court|kendo\ voucher\ benefit\ pitch|kendo\ voucher\ benefits\ pitch|kendo\ voucher\ benefit\ rink|kendo\ voucher\ benefits\ rink|kendo\ voucher\ benefit\ pool|kendo\ voucher\ benefits\ pool|kendo\ voucher\ benefit\ track|kendo\ voucher\ benefits\ track|kendo\ voucher\ benefit\ trail|kendo\ voucher\ benefits\ trail|kendo\ voucher\ benefit\ beach|kendo\ voucher\ benefits\ beach|kendo\ voucher\ benefit\ \$5500|kendo\ voucher\ benefits\ \$5500|kendo\ voucher\ benefit\ worth\ \$5500|kendo\ voucher\ benefits\ worth\ \$5500|kendo\ voucher\ benefit\ up\ to\ \$5500|kendo\ voucher\ benefits\ up\ to\ \$5500|kendo\ voucher\ benefit\ \$1025|kendo\ voucher\ benefits\ \$1025|kendo\ voucher\ benefit\ \$1075|kendo\ voucher\ benefits\ \$1075|kendo\ voucher\ benefit\ each\ season|kendo\ voucher\ benefits\ each\ season|kendo\ voucher\ benefit\ per\ season|kendo\ voucher\ benefits\ per\ season|kendo\ voucher\ benefit\ every\ term|kendo\ voucher\ benefits\ every\ term|kendo\ voucher\ benefit\ each\ term|kendo\ voucher\ benefits\ each\ term|kendo\ voucher\ benefit\ per\ term|kendo\ voucher\ benefits\ per\ term|join\ kendo\ voucher\ benefit|join\ kendo\ voucher\ benefits|try\ kendo\ voucher\ benefit|try\ kendo\ voucher\ benefits|book\ kendo\ voucher\ benefit|book\ kendo\ voucher\ benefits|reserve\ kendo\ voucher\ benefit|reserve\ kendo\ voucher\ benefits|schedule\ kendo\ voucher\ benefit|schedule\ kendo\ voucher\ benefits|attend\ kendo\ voucher\ benefit|attend\ kendo\ voucher\ benefits|kendo\ voucher\ benefit\ \&\ prizes|kendo\ voucher\ benefits\ \&\ prizes|kendo\ voucher\ benefit\ \+\ prizes|kendo\ voucher\ benefits\ \+\ prizes|kendo\ voucher\ benefit\ \&\ gifts|kendo\ voucher\ benefits\ \&\ gifts|kendo\ voucher\ benefit\ \+\ gifts|kendo\ voucher\ benefits\ \+\ gifts|kendo\ voucher\ benefit\ \&\ treats|kendo\ voucher\ benefits\ \&\ treats|kendo\ voucher\ benefit\ \+\ treats|kendo\ voucher\ benefits\ \+\ treats|〔kendo\ voucher\ benefit〕|〔kendo\ voucher\ benefits〕|『kendo\ voucher\ benefit』|『kendo\ voucher\ benefits』|kendo\ voucher\ benefit_|kendo\ voucher\ benefits_|kendo\ voucher\ benefit>|kendo\ voucher\ benefits>)[.!)]?$/.test(x));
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
