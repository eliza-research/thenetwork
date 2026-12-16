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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\ program|airsoft\ voucher\ provided\ benefit|airsoft\ voucher\ allowance\ benefit|airsoft\ voucher\ stipend\ benefit|airsoft\ voucher\ coverage\ benefit|airsoft\ voucher\ perk\ benefit\ program|airsoft\ voucher\ access\ benefit\ program|airsoft\ voucher\ benefit\ provided|employee\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\ program\ provided|airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ included|airsoft\ voucher\ benefit\ package|includes\ airsoft\ voucher\ benefit|free\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\-program|airsoft\-voucher\ benefit\-program|airsoft\ voucher\ benefit\ plan|airsoft\ voucher\ benefit\ offered|airsoft\ voucher\ benefits\ program|airsoft\ voucher\-benefit|airsoft\-voucher\ benefit|airsoft\-voucher\-benefit|airsoft\ voucher\-benefit\ program|airsoft\ voucher\ benefits\ package|employee\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefits\ included|airsoft\-voucher\ benefits|airsoft\ voucher\ benefits\ plan|airsoft\ voucher\ benefits\ offered|includes\ airsoft\ voucher\ benefits|free\ airsoft\ voucher\ benefits|a\ airsoft\ voucher\ benefit|the\ airsoft\ voucher\ benefit|\(airsoft\ voucher\ benefit\)|airsoft\ voucher\ benefit\?|airsoft\ voucher\ benefit:|airsoft–voucher\ benefit|a\ airsoft\ voucher\ benefits|the\ airsoft\ voucher\ benefits|free\ airsoft\ voucher\ benefits\ program|includes\ airsoft\ voucher\ benefit\ program|free\ airsoft\ voucher\ benefit\ program|airsoft\ voucher\ benefit\ available|airsoft\ voucher\ benefits\ available|our\ airsoft\ voucher\ benefit|with\ airsoft\ voucher\ benefit|airsoft\ voucher–benefit|airsoft\ voucher\ benefit\ for\ employees|airsoft\ voucher\ benefits\ for\ employees|airsoft\ voucher\ benefit\ for\ staff|airsoft\ voucher\ benefits\ for\ staff|airsoft\ voucher\ benefit\ for\ all\ staff|airsoft\ voucher\ benefits\ for\ all\ staff|airsoft—voucher\ benefit|airsoft\ voucher—benefit|airsoft—voucher\ benefits|airsoft\ voucher—benefits|airsoft–voucher\ benefits|airsoft\ voucher–benefits|airsoft\ voucher\-benefits|airsoft\-voucher\-benefits|airsoft\ voucher\-benefits\ program|airsoft\-voucher\ benefits\ program|airsoft\ voucher\ benefit\ for\ all\ employees|airsoft\ voucher\ benefits\ for\ all\ employees|airsoft\-voucher\ benefit\ program|airsoft\-voucher\ benefit\ plan|airsoft\-voucher\ benefits\ plan|airsoft\ voucher\ benefit\ programs|airsoft\ voucher\ benefits\ programs|airsoft\ voucher\ benefits\-program|airsoft–voucher\ benefit\ program|airsoft—voucher\ benefit\ program|a\ airsoft\ voucher\ benefit\ program|the\ airsoft\ voucher\ benefit\ program|a\ airsoft\ voucher\ benefits\ program|airsoft–voucher–benefit|airsoft–voucher–benefits|airsoft—voucher—benefit|airsoft\ voucher\ benefit\ for\ team|airsoft\ voucher\ benefits\ for\ team|airsoft\ voucher\ benefit\ for\ the\ team|airsoft\ voucher\ benefits\ for\ the\ team|including\ airsoft\ voucher\ benefit|including\ airsoft\ voucher\ benefits|includes\ a\ airsoft\ voucher\ benefit|includes\ the\ airsoft\ voucher\ benefit|including\ a\ airsoft\ voucher\ benefit|including\ the\ airsoft\ voucher\ benefit|your\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\ packages|airsoft\ voucher\ benefit\ plans|airsoft\ voucher\ benefits\ packages|airsoft\ voucher\ benefits\ plans|airsoft\ voucher\ benefit\ for\ everyone|airsoft\ voucher\ benefits\ for\ everyone|airsoft\ voucher\ benefit\ for\ members|airsoft\ voucher\ benefit\ for\ workers|airsoft—voucher—benefits|airsoft\ voucher\ benefit\ for\ team\ members|airsoft\ voucher\ benefit\ for\ colleagues|airsoft\ voucher\ benefits\ for\ colleagues|airsoft\ voucher\ benefit\ for\ teammates|airsoft\ voucher\ benefits\ for\ teammates|airsoft\ voucher\ benefits\ for\ workers|airsoft\ voucher\ benefit\ for\ all\ workers|airsoft\ voucher\ benefit\ for\ personnel|airsoft\ voucher\ benefits\ for\ personnel|airsoft\ voucher\ benefits\ for\ all\ workers|airsoft\ voucher\ benefits\ for\ all\ members|airsoft\ voucher\ benefit\ for\ all\ members|airsoft\ voucher\ benefit\ program\ for\ employees|airsoft\ voucher\ benefits\ program\ for\ employees|airsoft\ voucher\ benefit\ plan\ for\ staff|airsoft\ voucher\ benefits\ plan\ for\ staff|airsoft\ voucher\ benefit\ program\ for\ staff|airsoft\ voucher\ benefit\ plan\ for\ employees|airsoft\ voucher\ benefits\ program\ for\ staff|airsoft\ voucher\ benefits\ plan\ for\ employees|airsoft\ voucher\ benefit\ for\ our\ staff|airsoft\ voucher\ benefits\ for\ our\ staff|airsoft\ voucher\ benefit\ for\ our\ team|airsoft\ voucher\ benefits\ for\ our\ team|airsoft\ voucher\ benefit\ for\ our\ employees|employee\ airsoft\ voucher\ benefit\ program|employee\ airsoft\ voucher\ benefits\ program|employee\ airsoft\ voucher\ benefit\ plan|employees\ airsoft\ voucher\ benefit\ program|staff\ airsoft\ voucher\ benefit\ program|monthly\ airsoft\ voucher\ benefit|monthly\ airsoft\ voucher\ benefits|monthly\ airsoft\ voucher\ benefit\ program|monthly\ airsoft\ voucher\ benefits\ program|monthly\ airsoft\ voucher\ benefit\ plan|monthly\ airsoft\ voucher\ benefits\ plan|free\ airsoft\ voucher\ benefit\ plan|free\ airsoft\ voucher\ benefits\ plan|airsoft\ voucher\ benefit\ plan\ provided|airsoft\ voucher\ benefits\ plan\ provided|airsoft\ voucher\ benefit\ package\ provided|our\ airsoft\ voucher\ benefits|airsoft\-voucher\ benefit\ for\ staff|airsoft\-voucher\ benefits\ for\ staff|airsoft\-voucher\ benefit\ for\ employees|airsoft\-voucher\ benefit\ for\ team|airsoft\-voucher\ benefit\ for\ all\ employees|airsoft\-voucher\ benefit\ for\ all\ staff|airsoft\ voucher\ benefit\ for\ contractors|airsoft\ voucher\ benefits\ for\ contractors|airsoft\ voucher\ benefit\ scheme|airsoft\ voucher\ benefits\ scheme|a\ airsoft\-voucher\-benefit|a\ airsoft\-voucher\ benefit|a\ airsoft\ voucher\-benefit|the\ airsoft\-voucher\-benefit|the\ airsoft\-voucher\ benefits|the\ airsoft\ voucher\-benefits|the\ airsoft\-voucher\-benefits|airsoft\-voucher\ benefits\ programs|airsoft\-voucher\-benefits\ programs|airsoft\ voucher\-benefits\ programs|annual\ airsoft\ voucher\ benefit|annual\ airsoft\ voucher\ benefits|annual\ airsoft\ voucher\ benefit\ program|annual\ airsoft\ voucher\ benefit\ plan|airsoft\ voucher\ benefit\ for\ interns|airsoft\ voucher\ benefits\ for\ interns|airsoft\ voucher\ benefit\ program\ for\ interns|generous\ airsoft\ voucher\ benefit|generous\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ for\ you|airsoft\ voucher\ benefits\ for\ you|with\ a\ airsoft\ voucher\ benefit|with\ a\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ program\ for\ team|airsoft\ voucher\ benefits\ program\ for\ team|airsoft\ voucher\ benefit\ plan\ for\ team|airsoft\ voucher\ benefits\ plan\ for\ team|airsoft\ voucher\ benefit\ program\ for\ the\ team|airsoft\ voucher\ benefit\ plan\ for\ the\ team|airsoft\ voucher\ benefit\ program\ for\ our\ team|airsoft\ voucher\ benefit\ plan\ for\ our\ team|airsoft\ voucher\ benefit\ package\ for\ team|airsoft\ voucher\ benefits\ package\ for\ team|airsoft\ voucher\ benefit\ programs\ for\ team|airsoft\ voucher\ benefit\ plans\ for\ team|airsoft\ voucher\ benefit\ for\ new\ hires|airsoft\ voucher\ benefits\ for\ new\ hires|airsoft\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ airsoft\ voucher\ benefit|quarterly\ airsoft\ voucher\ benefits|quarterly\ airsoft\ voucher\ benefit\ program|quarterly\ airsoft\ voucher\ benefit\ plan|airsoft\ vouchers\ benefit|airsoft\ vouchers\ benefits|airsoft\ voucher\ benefit\ monthly|airsoft\ voucher\ benefits\ monthly|wellness\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\.\.\.|airsoft\ voucher\ benefit\ program\ for\ all\ employees|airsoft\ voucher\ benefit\ plan\ for\ all\ staff|airsoft\ voucher\ benefit\ package\ for\ employees|airsoft\ voucher\ benefit\ program\ for\ contractors|airsoft\ voucher\ benefit\ scheme\ for\ employees|airsoft\ voucher\ benefit\ for\ all\ team\ members|airsoft\ voucher\ benefit\ available\ for\ employees|airsoft\ voucher\ benefit\ included\ for\ staff|airsoft\ voucher\ benefit\ stipend|airsoft\ voucher\ benefit\ of\ \$100|airsoft\ voucher\ benefits\ program\ for\ all\ employees|airsoft\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ airsoft\ voucher\ benefit|free\ monthly\ airsoft\ voucher\ benefits|monthly\ free\ airsoft\ voucher\ benefit|free\ weekly\ airsoft\ voucher\ benefit|free\ annual\ airsoft\ voucher\ benefit|free\ quarterly\ airsoft\ voucher\ benefit|weekly\ airsoft\ voucher\ benefit|weekly\ airsoft\ voucher\ benefits|daily\ airsoft\ voucher\ benefit|daily\ airsoft\ voucher\ benefits|generous\ airsoft\ voucher\ benefit\ program|generous\ airsoft\ voucher\ benefits\ program|generous\ airsoft\ voucher\ benefit\ plan|generous\ airsoft\ voucher\ benefit\ package|monthly\ airsoft\ voucher\ benefit\ package|monthly\ airsoft\ voucher\ benefits\ package|annual\ airsoft\ voucher\ benefit\ package|quarterly\ airsoft\ voucher\ benefit\ package|weekly\ airsoft\ voucher\ benefit\ package|monthly\ airsoft\ voucher\ stipend\ benefit|airsoft\ voucher\ benefit\ entitlement|airsoft\ voucher\ benefits\ entitlement|airsoft\ voucher\ benefit\ offer|airsoft\ voucher\ benefits\ offer|airsoft\ voucher\ benefit\ perk|airsoft\ voucher\ benefits\ perk|airsoft\ voucher\ benefit\ available\ for\ staff|airsoft\ voucher\ benefit\ \(included\)|airsoft\ voucher\ benefits\ \(included\)|free\ airsoft\ voucher\ benefit\ for\ staff|free\ airsoft\ voucher\ benefits\ for\ staff|free\ airsoft\ voucher\ benefit\ for\ employees|free\ airsoft\ voucher\ benefits\ for\ employees|free\ airsoft\ voucher\ benefit\ for\ team|free\ airsoft\ voucher\ benefit\ for\ all\ staff|free\ airsoft\ voucher\ benefit\ for\ our\ staff|free\ airsoft\ voucher\ benefit\ for\ our\ team|our\ airsoft\ voucher\ benefit\ program|our\ airsoft\ voucher\ benefits\ program|our\ airsoft\ voucher\ benefit\ plan|our\ airsoft\ voucher\ benefits\ plan|our\ airsoft\ voucher\ benefit\ package|our\ airsoft\ voucher\ benefits\ package|your\ airsoft\ voucher\ benefit\ program|your\ airsoft\ voucher\ benefit\ plan|airsoft\ voucher\ benefit\ for\ remote\ staff|airsoft\ voucher\ benefits\ for\ remote\ staff|airsoft\ voucher\ benefit\ for\ remote\ employees|airsoft\ voucher\ benefits\ for\ remote\ employees|airsoft\ voucher\ benefit\ for\ remote\ team|airsoft\ voucher\ benefit\ for\ remote\ workers|airsoft\ voucher\ benefit\ for\ remote\ team\ members|remote\ airsoft\ voucher\ benefit|remote\ airsoft\ voucher\ benefits|remote\ airsoft\ voucher\ benefit\ program|airsoft\ voucher\ benefit\ for\ hybrid\ staff|airsoft\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\ for\ on\-site\ staff|staff\ airsoft\ voucher\ benefit|staff\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ schemes|airsoft\ voucher\ benefits\ schemes|airsoft\ voucher\ benefit\ of\ \$50|airsoft\ voucher\ benefits\ of\ \$50|airsoft\ voucher\ benefit\ of\ \$25|airsoft\ voucher\ benefit\ of\ \$200|monthly\ free\ airsoft\ voucher\ benefits|free\ monthly\ airsoft\ voucher\ benefit\ program|with\ airsoft\ voucher\ benefits|with\ the\ airsoft\ voucher\ benefit|with\ the\ airsoft\ voucher\ benefits|our\ airsoft\ voucher\ benefit\ for\ staff|our\ airsoft\ voucher\ benefits\ for\ staff|our\ airsoft\ voucher\ benefit\ for\ employees|our\ airsoft\ voucher\ benefit\ for\ team|your\ airsoft\ voucher\ benefit\ for\ staff|airsoft\ voucher\ benefits\ provided|airsoft\ voucher\ benefit\ provided\ for\ staff|weekly\ airsoft\ voucher\ benefit\ program|weekly\ airsoft\ voucher\ benefits\ program|weekly\ airsoft\ voucher\ benefit\ plan|daily\ airsoft\ voucher\ benefit\ program|airsoft\ voucher\ benefit\ for\ part\-timers|airsoft\ voucher\ benefits\ for\ part\-timers|airsoft\ voucher\ benefit\ for\ part\-time\ staff|airsoft\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ airsoft\ voucher\ benefit|complimentary\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ for\ vendors|airsoft\ voucher\ benefits\ for\ vendors|airsoft\ voucher\ benefit\ onsite|airsoft\ voucher\ benefits\ onsite|airsoft\ voucher\ benefit\ on\-site|airsoft\ voucher\ benefit\ for\ seasonal\ staff|airsoft\ voucher\ benefits\ for\ seasonal\ staff|airsoft\ voucher\ benefit\ for\ temporary\ staff|airsoft\ voucher\ benefits\ for\ temporary\ staff|airsoft\ voucher\ benefit\ for\ contract\ staff|airsoft\ voucher\ benefits\ for\ contract\ staff|airsoft\ voucher\ benefits\ for\ on\-site\ staff|airsoft\ voucher\ benefits\ for\ on\-site\ employees|airsoft\ voucher\ benefits\ for\ hybrid\ staff|airsoft\ voucher\ benefits\ for\ hybrid\ employees|airsoft\ voucher\ benefit\ for\ hybrid\ team|airsoft\ voucher\ benefits\ for\ hybrid\ team|airsoft\ voucher\ benefits\ for\ remote\ workers|airsoft\ voucher\ benefit\ for\ on\-site\ team|airsoft\ voucher\ benefits\ for\ on\-site\ team|airsoft\ voucher\ benefit\ for\ on\-site\ workers|airsoft\ voucher\ benefits\ for\ on\-site\ workers|airsoft\ voucher\ benefit\ included\ for\ everyone|airsoft\ voucher\ benefits\ included\ for\ everyone|airsoft\ voucher\ benefit\ \(free\)|airsoft\ voucher\ benefits\ \(free\)|airsoft\ voucher\ benefit\ for\ seasonal\ employees|airsoft\ voucher\ benefit\ for\ temporary\ employees|seasonal\ airsoft\ voucher\ benefit|temporary\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\ for\ seasonal\ workers|airsoft\ voucher\ benefits\ for\ seasonal\ workers|airsoft\ voucher\ benefit\ for\ contract\ workers|airsoft\ voucher\ benefits\ for\ contract\ workers|airsoft\ voucher\ benefit\ for\ hybrid\ workers|airsoft\ voucher\ benefits\ for\ hybrid\ workers|airsoft\ voucher\ benefit\ options|airsoft\ voucher\ benefits\ options|airsoft\ voucher\ benefit\ option|airsoft\ voucher\ benefit\ for\ volunteers|airsoft\ voucher\ benefits\ for\ volunteers|airsoft\ voucher\ benefits\?|airsoft\ voucher\ benefits:|airsoft\ voucher\ benefits\.|airsoft\ voucher\ benefits!|airsoft\ voucher\ benefits\)|airsoft\ voucher\ benefit\ included\ for\ all|employees\ airsoft\ voucher\ benefit|employees\ airsoft\ voucher\ benefits|a\ airsoft\ voucher\ benefit\ for\ employees|a\ airsoft\ voucher\ benefit\ for\ staff|the\ airsoft\ voucher\ benefit\ for\ employees|the\ airsoft\ voucher\ benefit\ for\ staff|airsoft\ voucher\ benefit\ for\ the\ whole\ team|airsoft\ voucher\ benefits\ for\ the\ whole\ team|airsoft\ voucher\ benefit\ for\ everybody|airsoft\ voucher\ benefits\ for\ everybody|paid\ airsoft\ voucher\ benefit|paid\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ reimbursement|airsoft\ voucher\ benefits\ reimbursement|airsoft\ voucher\ benefit\ for\ new\ staff|airsoft\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ airsoft\ voucher\ benefit|includes\ generous\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\ for\ new\ employees|airsoft\ voucher\ benefits\ for\ new\ employees|airsoft\ voucher\ benefit\ for\ all|airsoft\ voucher\ benefits\ for\ all|airsoft\ voucher\ benefit\ for\ the\ staff|airsoft\ voucher\ benefits\ for\ the\ staff|airsoft\ voucher\ benefit\ for\ the\ employees|airsoft\ voucher\ benefits\ for\ the\ employees|airsoft\ voucher\ benefit\ for\ people|airsoft\ voucher\ benefits\ for\ people|airsoft\ voucher\ benefit\ for\ the\ office|airsoft\ voucher\ benefits\ for\ the\ office|offers\ airsoft\ voucher\ benefit|offers\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ at\ no\ cost|airsoft\ voucher\ benefits\ at\ no\ cost|airsoft\ voucher\ benefit\ annually|airsoft\ voucher\ benefits\ annually|airsoft\ voucher\ benefit\ yearly|airsoft\ voucher\ benefits\ yearly|airsoft\ voucher\ benefit\ for\ staff\ members|airsoft\ voucher\ benefits\ for\ staff\ members|airsoft\ voucher\ benefit\ of\ \$75|airsoft\ voucher\ benefit\ of\ \$150|airsoft\ voucher\ benefit\ of\ \$1000|yearly\ airsoft\ voucher\ benefit|yearly\ airsoft\ voucher\ benefits|we\ offer\ a\ airsoft\ voucher\ benefit|we\ offer\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\ applies|airsoft\ voucher\ benefits\ apply|airsoft\ voucher\ benefit\ eligibility|airsoft\ voucher\ benefits\ eligibility|airsoft\ voucher\ benefit\ for\ freelancers|airsoft\ voucher\ benefits\ for\ freelancers|airsoft\ voucher\ benefit\ for\ gig\ workers|airsoft\ voucher\ benefit\ for\ shift\ workers|airsoft\ voucher\ benefit\ for\ night\ staff|airsoft\ voucher\ benefit\ for\ weekend\ staff|airsoft\ voucher\ benefit\ for\ hourly\ staff|airsoft\ voucher\ benefit\ for\ managers|airsoft\ voucher\ benefit\ for\ directors|airsoft\ voucher\ benefit\ for\ drivers|airsoft\ voucher\ benefit\ for\ nurses|airsoft\ voucher\ benefit\ for\ trainees|airsoft\ voucher\ benefit\ for\ part\-time\ workers|airsoft\ voucher\ benefits\ for\ part\-time\ workers|airsoft\ voucher\ benefit\ for\ full\-time\ workers|airsoft\ voucher\ benefits\ for\ full\-time\ workers|airsoft\ voucher\ benefit\ for\ our\ contractors|airsoft\ voucher\ benefits\ for\ our\ contractors|airsoft\ voucher\ benefit\ of\ \$250|airsoft\ voucher\ benefit\ of\ \$300|airsoft\ voucher\ benefit\ worth\ \$100|airsoft\ voucher\ benefit\ worth\ \$500|airsoft\ voucher\ benefit\ up\ to\ \$100|airsoft\ voucher\ benefits\ up\ to\ \$100|airsoft\ voucher\ benefit\ \(monthly\)|airsoft\ voucher\ benefits\ \(monthly\)|airsoft\ voucher\ benefit\ \(remote\)|airsoft\ voucher\ benefit\ \(for\ employees\)|airsoft\ voucher\ benefit\ subsidy|airsoft\ voucher\ benefit\ discount|airsoft\ voucher\ benefit\ voucher|subsidized\ airsoft\ voucher\ benefit|subsidized\ airsoft\ voucher\ benefits|company\ airsoft\ voucher\ benefit|company\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ –\ program|airsoft\ voucher\ benefit\ –\ included|airsoft\ voucher\ benefit!!|airsoft\ voucher\ benefits!!|airsoft\ voucher\ benefit!\?|airsoft\ voucher\ benefit\ for\ students|airsoft\ voucher\ benefits\ for\ students|airsoft\ voucher\ benefit\ for\ learners|airsoft\ voucher\ benefits\ for\ learners|airsoft\ voucher\ benefit\ for\ pupils|airsoft\ voucher\ benefit\ for\ teachers|airsoft\ voucher\ benefit\ for\ parents|airsoft\ voucher\ benefit\ for\ graduates|airsoft\ voucher\ benefit\ for\ alumni|airsoft\ voucher\ benefit\ for\ a\ student|student\ airsoft\ voucher\ benefit|student\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ credit|airsoft\ voucher\ benefits\ credit|airsoft\ voucher\ benefit\ credits|airsoft\ voucher\ benefit\ worth\ \$250|airsoft\ voucher\ benefits\ worth\ \$250|airsoft\ voucher\ benefit\ worth\ \$50|airsoft\ voucher\ benefit\ worth\ \$200|airsoft\ voucher\ benefit\ worth\ \$75|airsoft\ voucher\ benefit\ worth\ \$150|airsoft\ voucher\ benefit\ of\ \$500|airsoft\ voucher\ benefits\ of\ \$500|airsoft\ voucher\ benefit\ up\ to\ \$250|airsoft\ voucher\ benefits\ up\ to\ \$250|airsoft\ voucher\ benefit\ allowance|airsoft\ voucher\ benefits\ allowance|airsoft\ voucher\ benefit\ cashback|airsoft\ voucher\ benefit\ rebate|airsoft\ voucher\ benefit\ refund|airsoft\ voucher\ benefit\-programs|airsoft\ voucher\ benefits\-programs|airsoft\ voucher\ benefit\-plans|airsoft\ voucher\ benefit\-packages|airsoft\ voucher\ benefit–program|airsoft\ voucher\ benefit–programs|airsoft\ voucher\ benefit–plan|airsoft\ voucher\ benefit–plans|airsoft\ voucher\ benefit–package|airsoft\ voucher\ benefit–packages|airsoft\ voucher\ benefits–program|airsoft\ voucher\ benefits–programs|airsoft\ voucher\ benefit—program|airsoft\ voucher\ benefit—programs|airsoft\ voucher\ benefit—plan|airsoft\ voucher\ benefit—package|airsoft\ voucher\ benefit\ \(staff\)|airsoft\ voucher\ benefits\ \(staff\)|airsoft\ voucher\ benefit\ \(employees\)|airsoft\ voucher\ benefit\ \(team\)|airsoft\ voucher\ benefit\ \(all\ staff\)|airsoft\ voucher\ benefit\ \(everyone\)|airsoft\ voucher\ benefit\ \(for\ staff\)|no\ airsoft\ voucher\ benefit|no\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ policy|airsoft\ voucher\ benefits\ policy|airsoft\ voucher\ benefit\ policies|airsoft\ voucher\ benefits–plan|airsoft\ voucher\ benefits–plans|airsoft\ voucher\ benefits–package|airsoft\ voucher\ benefits–packages|airsoft\ voucher\ benefits—program|airsoft\ voucher\ benefits—programs|airsoft\ voucher\ benefits—plan|airsoft\ voucher\ benefits—plans|airsoft\ voucher\ benefits—package|airsoft\ voucher\ benefits—packages|airsoft\ voucher\ benefit—plans|airsoft\ voucher\ benefit—packages|airsoft\ voucher\ benefit\-perk|airsoft\ voucher\ benefit\-perks|airsoft\ voucher\ benefits\-perk|airsoft\ voucher\ benefit\-scheme|airsoft\ voucher\ benefit\-schemes|airsoft\ voucher\ benefit\-option|airsoft\ voucher\ benefit\-options|airsoft\ voucher\ benefit\-policy|airsoft\ voucher\ benefit\-policies|airsoft\ voucher\ benefit\-entitlement|airsoft\ voucher\ benefit\-reimbursement|airsoft\ voucher\ benefit\-stipend|airsoft\ voucher\ benefit\-allowance|a\ airsoft\ voucher\ benefit\ plan|a\ airsoft\ voucher\ benefit\ plans|a\ airsoft\ voucher\ benefit\ package|a\ airsoft\ voucher\ benefit\ packages|a\ airsoft\ voucher\ benefits\ plan|a\ airsoft\ voucher\ benefits\ package|a\ airsoft\ voucher\ benefit\ perk|a\ airsoft\ voucher\ benefit\ scheme|a\ airsoft\ voucher\ benefit\ policy|the\ airsoft\ voucher\ benefit\ plan|the\ airsoft\ voucher\ benefit\ package|the\ airsoft\ voucher\ benefits\ plan|the\ airsoft\ voucher\ benefits\ package|the\ airsoft\ voucher\ benefit\ perk|the\ airsoft\ voucher\ benefit\ scheme|airsoft\ voucher\ benefit\ today|airsoft\ voucher\ benefits\ today|airsoft\ voucher\ benefit\ now|airsoft\ voucher\ benefits\ now|airsoft\ voucher\ benefit\ plan\ today|airsoft\ voucher\ benefit\ program\ today|airsoft\ voucher\ benefit\ of\ \$400|airsoft\ voucher\ benefits\ of\ \$400|airsoft\ voucher\ benefit\ worth\ \$400|airsoft\ voucher\ benefits\ worth\ \$400|airsoft\ voucher\ benefit\ up\ to\ \$400|airsoft\ voucher\ benefits\ up\ to\ \$400|airsoft\ voucher\ benefit\ of\ \$600|airsoft\ voucher\ benefits\ of\ \$600|airsoft\ voucher\ benefit\ worth\ \$600|airsoft\ voucher\ benefits\ worth\ \$600|airsoft\ voucher\ benefit\ up\ to\ \$600|airsoft\ voucher\ benefits\ up\ to\ \$600|airsoft\ voucher\ benefit\ of\ \$800|airsoft\ voucher\ benefits\ of\ \$800|airsoft\ voucher\ benefit\ worth\ \$800|airsoft\ voucher\ benefits\ worth\ \$800|airsoft\ voucher\ benefit\ up\ to\ \$800|airsoft\ voucher\ benefits\ up\ to\ \$800|airsoft\ voucher\ benefit\ for\ dads|airsoft\ voucher\ benefits\ for\ dads|airsoft\ voucher\ benefit\ for\ fathers|airsoft\ voucher\ benefits\ for\ fathers|airsoft\ voucher\ benefits\ for\ parents|airsoft\ voucher\ benefit\ for\ crew|airsoft\ voucher\ benefits\ for\ crew|airsoft\ voucher\ benefit\ for\ aides|airsoft\ voucher\ benefits\ for\ aides|airsoft\ voucher\ benefit\ for\ temps|airsoft\ voucher\ benefits\ for\ temps|airsoft\ voucher\ benefit\ for\ helpers|airsoft\ voucher\ benefits\ for\ helpers|airsoft\ voucher\ benefit\ for\ apprentices|airsoft\ voucher\ benefits\ for\ apprentices|airsoft\ voucher\ benefit\ for\ applicants|airsoft\ voucher\ benefits\ for\ applicants|airsoft\ voucher\ benefit\ for\ candidates|airsoft\ voucher\ benefits\ for\ candidates|airsoft\ voucher\ benefit\ for\ executives|airsoft\ voucher\ benefits\ for\ executives|airsoft\ voucher\ benefit\ bonus|airsoft\ voucher\ benefits\ bonus|airsoft\ voucher\ benefit\ grant|airsoft\ voucher\ benefits\ grant|airsoft\ voucher\ benefit\ points|airsoft\ voucher\ benefits\ points|airsoft\ voucher\ benefit\ reward|airsoft\ voucher\ benefits\ reward|airsoft\ voucher\ benefit\ coverage|airsoft\ voucher\ benefits\ coverage|airsoft\ voucher\ benefit\ fund|airsoft\ voucher\ benefits\ fund|airsoft\ voucher\ benefit\ support|airsoft\ voucher\ benefits\ support|additional\ airsoft\ voucher\ benefit|additional\ airsoft\ voucher\ benefits|extra\ airsoft\ voucher\ benefit|extra\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ \$400|airsoft\ voucher\ benefits\ \$400|airsoft\ voucher\ benefit\ \$600|airsoft\ voucher\ benefits\ \$600|airsoft\ voucher\ benefit\ \$800|airsoft\ voucher\ benefits\ \$800|airsoft\ voucher\ benefit\ \$900|airsoft\ voucher\ benefits\ \$900|airsoft\ voucher\ benefit\ of\ \$900|airsoft\ voucher\ benefits\ of\ \$900|airsoft\ voucher\ benefit\ worth\ \$900|airsoft\ voucher\ benefits\ worth\ \$900|airsoft\ voucher\ benefit\ up\ to\ \$900|airsoft\ voucher\ benefits\ up\ to\ \$900|airsoft\ voucher\ benefit\ for\ moms|airsoft\ voucher\ benefits\ for\ moms|airsoft\ voucher\ benefit\ for\ mothers|airsoft\ voucher\ benefits\ for\ mothers|airsoft\ voucher\ benefit\ for\ kids|airsoft\ voucher\ benefits\ for\ kids|airsoft\ voucher\ benefit\ for\ children|airsoft\ voucher\ benefits\ for\ children|airsoft\ voucher\ benefit\ for\ seniors|airsoft\ voucher\ benefits\ for\ seniors|airsoft\ voucher\ benefit\ for\ retirees|airsoft\ voucher\ benefits\ for\ retirees|airsoft\ voucher\ benefit\ for\ veterans|airsoft\ voucher\ benefits\ for\ veterans|airsoft\ voucher\ benefit\ for\ spouses|airsoft\ voucher\ benefits\ for\ spouses|airsoft\ voucher\ benefit\ for\ partners|airsoft\ voucher\ benefits\ for\ partners|airsoft\ voucher\ benefit\ for\ families|airsoft\ voucher\ benefits\ for\ families|airsoft\ voucher\ benefit\ for\ dependents|airsoft\ voucher\ benefits\ for\ dependents|airsoft\ voucher\ benefit\ card|airsoft\ voucher\ benefits\ card|airsoft\ voucher\ benefit\ pass|airsoft\ voucher\ benefits\ pass|airsoft\ voucher\ benefit\ access|airsoft\ voucher\ benefits\ access|airsoft\ voucher\ benefit\ entry|airsoft\ voucher\ benefits\ entry|airsoft\ voucher\ benefit\ \$1000|airsoft\ voucher\ benefits\ \$1000|airsoft\ voucher\ benefit\ worth\ \$1000|airsoft\ voucher\ benefits\ worth\ \$1000|airsoft\ voucher\ benefit\ up\ to\ \$1000|airsoft\ voucher\ benefits\ up\ to\ \$1000|airsoft\ voucher\ benefit\ \$125|airsoft\ voucher\ benefits\ \$125|airsoft\ voucher\ benefit\ \$175|airsoft\ voucher\ benefits\ \$175|airsoft\ voucher\ benefit\ for\ grandparents|airsoft\ voucher\ benefits\ for\ grandparents|airsoft\ voucher\ benefit\ for\ toddlers|airsoft\ voucher\ benefits\ for\ toddlers|airsoft\ voucher\ benefit\ for\ infants|airsoft\ voucher\ benefits\ for\ infants|airsoft\ voucher\ benefit\ for\ babies|airsoft\ voucher\ benefits\ for\ babies|airsoft\ voucher\ benefit\ for\ teens|airsoft\ voucher\ benefits\ for\ teens|airsoft\ voucher\ benefit\ for\ teenagers|airsoft\ voucher\ benefits\ for\ teenagers|airsoft\ voucher\ benefit\ for\ adults|airsoft\ voucher\ benefits\ for\ adults|airsoft\ voucher\ benefit\ for\ women|airsoft\ voucher\ benefits\ for\ women|airsoft\ voucher\ benefit\ for\ men|airsoft\ voucher\ benefits\ for\ men|airsoft\ voucher\ benefit\ for\ girls|airsoft\ voucher\ benefits\ for\ girls|airsoft\ voucher\ benefit\ for\ boys|airsoft\ voucher\ benefits\ for\ boys|airsoft\ voucher\ benefit\ ticket|airsoft\ voucher\ benefits\ ticket|airsoft\ voucher\ benefits\ voucher|airsoft\ voucher\ benefit\ membership|airsoft\ voucher\ benefits\ membership|airsoft\ voucher\ benefit\ subscription|airsoft\ voucher\ benefits\ subscription|airsoft\ voucher\ benefit\ \$1500|airsoft\ voucher\ benefits\ \$1500|airsoft\ voucher\ benefit\ worth\ \$1500|airsoft\ voucher\ benefits\ worth\ \$1500|airsoft\ voucher\ benefit\ up\ to\ \$1500|airsoft\ voucher\ benefits\ up\ to\ \$1500|airsoft\ voucher\ benefit\ \$225|airsoft\ voucher\ benefits\ \$225|airsoft\ voucher\ benefit\ \$275|airsoft\ voucher\ benefits\ \$275|airsoft\ voucher\ benefit\ is\ included|airsoft\ voucher\ benefits\ are\ included|airsoft\ voucher\ benefit\ is\ provided|airsoft\ voucher\ benefits\ are\ provided|airsoft\ voucher\ benefit\ \-\ included|airsoft\ voucher\ benefits\ \-\ included|airsoft\ voucher\ benefit\ \-\ provided|airsoft\ voucher\ benefits\ \-\ provided|a\ monthly\ airsoft\ voucher\ benefit|a\ monthly\ airsoft\ voucher\ benefits|the\ monthly\ airsoft\ voucher\ benefit|airsoft\ voucher\ benefit\ per\ month|airsoft\ voucher\ benefits\ per\ month|airsoft\ voucher\ benefit\ per\ year|airsoft\ voucher\ benefits\ per\ year|airsoft\ voucher\ benefit\ \(worth\ \$100\)|airsoft\ voucher\ benefits\ \(worth\ \$100\)|airsoft\ voucher\ benefit\ \&\ more|airsoft\ voucher\ benefits\ \&\ more|airsoft\ voucher\ benefit\ from\ day\ one|airsoft\ voucher\ benefits\ from\ day\ one|airsoft\ voucher\ benefit\ for\ every\ employee|airsoft\ voucher\ benefits\ for\ every\ employee|airsoft\ voucher\ benefit\ for\ each\ employee|airsoft\ voucher\ benefits\ for\ each\ employee|airsoft\ voucher\ benefit\ for\ every\ worker|airsoft\ voucher\ benefits\ for\ every\ worker|airsoft\ voucher\ benefit\ for\ each\ worker|airsoft\ voucher\ benefits\ for\ each\ worker|airsoft\ voucher\ benefit\ for\ employee|airsoft\ voucher\ benefits\ for\ employee|airsoft\ voucher\ benefit\ for\ worker|airsoft\ voucher\ benefits\ for\ worker|airsoft\ voucher\ benefit\ for\ all\ the\ staff|airsoft\ voucher\ benefits\ for\ all\ the\ staff|airsoft\ voucher\ benefit\ for\ all\ the\ employees|airsoft\ voucher\ benefits\ for\ all\ the\ employees|airsoft\ voucher\ benefit\ perks|airsoft\ voucher\ benefits\ perks|airsoft\ voucher\ benefit\ weekly|airsoft\ voucher\ benefits\ weekly|airsoft\ voucher\ benefit\ \$700|airsoft\ voucher\ benefits\ \$700|airsoft\ voucher\ benefit\ \$500|airsoft\ voucher\ benefits\ \$500|airsoft\ voucher\ benefit\ worth\ \$950|airsoft\ voucher\ benefits\ worth\ \$950|airsoft\ voucher\ benefit\ worth\ \$700|airsoft\ voucher\ benefits\ worth\ \$700|airsoft\ voucher\ benefit\ up\ to\ \$700|airsoft\ voucher\ benefits\ up\ to\ \$700|airsoft\ voucher\ benefit\ for\ sons|airsoft\ voucher\ benefits\ for\ sons|airsoft\ voucher\ benefit\ for\ daughters|airsoft\ voucher\ benefits\ for\ daughters|airsoft\ voucher\ benefit\ for\ siblings|airsoft\ voucher\ benefits\ for\ siblings|airsoft\ voucher\ benefit\ for\ brothers|airsoft\ voucher\ benefits\ for\ brothers|airsoft\ voucher\ benefit\ for\ sisters|airsoft\ voucher\ benefits\ for\ sisters|airsoft\ voucher\ benefit\ for\ husbands|airsoft\ voucher\ benefits\ for\ husbands|airsoft\ voucher\ benefit\ for\ wives|airsoft\ voucher\ benefits\ for\ wives|airsoft\ voucher\ benefit\ for\ grandchildren|airsoft\ voucher\ benefits\ for\ grandchildren|airsoft\ voucher\ benefit\ for\ nieces|airsoft\ voucher\ benefits\ for\ nieces|airsoft\ voucher\ benefit\ for\ nephews|airsoft\ voucher\ benefits\ for\ nephews|airsoft\ voucher\ benefit\ for\ uncles|airsoft\ voucher\ benefits\ for\ uncles|airsoft\ voucher\ benefit\ for\ aunts|airsoft\ voucher\ benefits\ for\ aunts|airsoft\ voucher\ benefit\ for\ cousins|airsoft\ voucher\ benefits\ for\ cousins|airsoft\ voucher\ benefit\ wallet|airsoft\ voucher\ benefits\ wallet|airsoft\ voucher\ benefit\ gift|airsoft\ voucher\ benefits\ gift|airsoft\ voucher\ benefit\ coupon|airsoft\ voucher\ benefits\ coupon|airsoft\ voucher\ benefit\ deal|airsoft\ voucher\ benefits\ deal|airsoft\ voucher\ benefit\ credit\ card|airsoft\ voucher\ benefits\ credit\ card|airsoft\ voucher\ benefit\ gift\ card|airsoft\ voucher\ benefits\ gift\ card|airsoft\ voucher\ benefit\ \$2000|airsoft\ voucher\ benefits\ \$2000|airsoft\ voucher\ benefit\ worth\ \$2000|airsoft\ voucher\ benefits\ worth\ \$2000|airsoft\ voucher\ benefit\ up\ to\ \$2000|airsoft\ voucher\ benefits\ up\ to\ \$2000|airsoft\ voucher\ benefit\ \$325|airsoft\ voucher\ benefits\ \$325|airsoft\ voucher\ benefit\ \$375|airsoft\ voucher\ benefits\ \$375|airsoft\ voucher\ benefit…|airsoft\ voucher\ benefits…|airsoft\ voucher\ benefit\ …|airsoft\ voucher\ benefits\ …|airsoft\ voucher\ benefit\-|airsoft\ voucher\ benefits\-|airsoft\ voucher\ benefit\ \-|airsoft\ voucher\ benefits\ \-|airsoft\ voucher\ benefit–|airsoft\ voucher\ benefits–|airsoft\ voucher\ benefit—|airsoft\ voucher\ benefits—|airsoft\ voucher\ benefit\ wallet\ for\ employees|airsoft\ voucher\ benefits\ wallet\ for\ employees|airsoft\ voucher\ benefit\ wallet\ for\ staff|airsoft\ voucher\ benefits\ wallet\ for\ staff|airsoft\ voucher\ benefit\ for\ in\-laws|airsoft\ voucher\ benefits\ for\ in\-laws|airsoft\ voucher\ benefit\ for\ stepchildren|airsoft\ voucher\ benefits\ for\ stepchildren|airsoft\ voucher\ benefit\ for\ stepkids|airsoft\ voucher\ benefits\ for\ stepkids|airsoft\ voucher\ benefit\ for\ foster\ children|airsoft\ voucher\ benefits\ for\ foster\ children|airsoft\ voucher\ benefit\ for\ adopted\ children|airsoft\ voucher\ benefits\ for\ adopted\ children|airsoft\ voucher\ benefit\ for\ godchildren|airsoft\ voucher\ benefits\ for\ godchildren|airsoft\ voucher\ benefit\ for\ grandsons|airsoft\ voucher\ benefits\ for\ grandsons|airsoft\ voucher\ benefit\ for\ granddaughters|airsoft\ voucher\ benefits\ for\ granddaughters|airsoft\ voucher\ benefit\ for\ great\-grandchildren|airsoft\ voucher\ benefits\ for\ great\-grandchildren|airsoft\ voucher\ benefit\ for\ parents\-in\-law|airsoft\ voucher\ benefits\ for\ parents\-in\-law|airsoft\ voucher\ benefit\ for\ mothers\-in\-law|airsoft\ voucher\ benefits\ for\ mothers\-in\-law|airsoft\ voucher\ benefit\ for\ fathers\-in\-law|airsoft\ voucher\ benefits\ for\ fathers\-in\-law|airsoft\ voucher\ benefit\ for\ sisters\-in\-law|airsoft\ voucher\ benefits\ for\ sisters\-in\-law|airsoft\ voucher\ benefit\ for\ brothers\-in\-law|airsoft\ voucher\ benefits\ for\ brothers\-in\-law|airsoft\ voucher\ benefit\ check|airsoft\ voucher\ benefits\ check|airsoft\ voucher\ benefit\ payout|airsoft\ voucher\ benefits\ payout|airsoft\ voucher\ benefit\ app|airsoft\ voucher\ benefits\ app|airsoft\ voucher\ benefit\ portal|airsoft\ voucher\ benefits\ portal|airsoft\ voucher\ benefit\ account|airsoft\ voucher\ benefits\ account|airsoft\ voucher\ benefit\ balance|airsoft\ voucher\ benefits\ balance|airsoft\ voucher\ benefit\ \$2500|airsoft\ voucher\ benefits\ \$2500|airsoft\ voucher\ benefit\ worth\ \$2500|airsoft\ voucher\ benefits\ worth\ \$2500|airsoft\ voucher\ benefit\ up\ to\ \$2500|airsoft\ voucher\ benefits\ up\ to\ \$2500|airsoft\ voucher\ benefit\ \$100|airsoft\ voucher\ benefits\ \$100|airsoft\ voucher\ benefit\ \$425|airsoft\ voucher\ benefits\ \$425|airsoft\ voucher\ benefit\ \$475|airsoft\ voucher\ benefits\ \$475|airsoft\ voucher\ benefit\ each\ month|airsoft\ voucher\ benefits\ each\ month|airsoft\ voucher\ benefit\ every\ month|airsoft\ voucher\ benefits\ every\ month|airsoft\ voucher\ benefit\ each\ year|airsoft\ voucher\ benefits\ each\ year|airsoft\ voucher\ benefit\ every\ year|airsoft\ voucher\ benefits\ every\ year|airsoft\ voucher\ benefit\ each\ week|airsoft\ voucher\ benefits\ each\ week|airsoft\ voucher\ benefit\ every\ week|airsoft\ voucher\ benefits\ every\ week|airsoft\ voucher\ benefit\ each\ day|airsoft\ voucher\ benefits\ each\ day|airsoft\ voucher\ benefit\ every\ day|airsoft\ voucher\ benefits\ every\ day|airsoft\ voucher\ benefit\ per\ week|airsoft\ voucher\ benefits\ per\ week|airsoft\ voucher\ benefit\ per\ day|airsoft\ voucher\ benefits\ per\ day|airsoft\ voucher\ benefit;|airsoft\ voucher\ benefits;|airsoft\ voucher\ benefit,|airsoft\ voucher\ benefits,|airsoft\ voucher\ benefit\ check\ for\ employees|airsoft\ voucher\ benefits\ check\ for\ employees|airsoft\ voucher\ benefit\ account\ for\ staff|airsoft\ voucher\ benefits\ account\ for\ staff|free\ airsoft\ voucher\ benefits\ for\ all\ staff|free\ airsoft\ voucher\ benefit\ for\ all\ employees|free\ airsoft\ voucher\ benefits\ for\ all\ employees|free\ airsoft\ voucher\ benefits\ for\ team|free\ airsoft\ voucher\ benefit\ for\ volunteers|free\ airsoft\ voucher\ benefits\ for\ volunteers|free\ airsoft\ voucher\ benefit\ for\ workers|free\ airsoft\ voucher\ benefits\ for\ workers|free\ airsoft\ voucher\ benefit\ for\ everyone|free\ airsoft\ voucher\ benefits\ for\ everyone|free\ airsoft\ voucher\ benefit\ for\ team\ members|free\ airsoft\ voucher\ benefits\ for\ team\ members|free\ airsoft\ voucher\ benefit\ for\ colleagues|free\ airsoft\ voucher\ benefits\ for\ colleagues|includes\ airsoft\ voucher\ benefit\ for\ staff|includes\ airsoft\ voucher\ benefits\ for\ staff|includes\ airsoft\ voucher\ benefit\ for\ employees|includes\ airsoft\ voucher\ benefits\ for\ employees|includes\ airsoft\ voucher\ benefit\ for\ all\ staff|includes\ airsoft\ voucher\ benefits\ for\ all\ staff|includes\ airsoft\ voucher\ benefit\ for\ all\ employees|includes\ airsoft\ voucher\ benefits\ for\ all\ employees|includes\ airsoft\ voucher\ benefit\ for\ team|includes\ airsoft\ voucher\ benefits\ for\ team|includes\ airsoft\ voucher\ benefit\ for\ volunteers|includes\ airsoft\ voucher\ benefits\ for\ volunteers|includes\ airsoft\ voucher\ benefit\ for\ workers|includes\ airsoft\ voucher\ benefits\ for\ workers|includes\ airsoft\ voucher\ benefit\ for\ everyone|includes\ airsoft\ voucher\ benefits\ for\ everyone|includes\ airsoft\ voucher\ benefit\ for\ team\ members|includes\ airsoft\ voucher\ benefits\ for\ team\ members|includes\ airsoft\ voucher\ benefit\ for\ colleagues|includes\ airsoft\ voucher\ benefits\ for\ colleagues|with\ airsoft\ voucher\ benefit\ for\ staff|with\ airsoft\ voucher\ benefits\ for\ staff|with\ airsoft\ voucher\ benefit\ for\ employees|with\ airsoft\ voucher\ benefits\ for\ employees|with\ airsoft\ voucher\ benefit\ for\ all\ staff|with\ airsoft\ voucher\ benefits\ for\ all\ staff|with\ airsoft\ voucher\ benefit\ for\ all\ employees|with\ airsoft\ voucher\ benefits\ for\ all\ employees|with\ airsoft\ voucher\ benefit\ for\ team|with\ airsoft\ voucher\ benefits\ for\ team|with\ airsoft\ voucher\ benefit\ for\ volunteers|with\ airsoft\ voucher\ benefits\ for\ volunteers|with\ airsoft\ voucher\ benefit\ for\ workers|with\ airsoft\ voucher\ benefits\ for\ workers|with\ airsoft\ voucher\ benefit\ for\ everyone|with\ airsoft\ voucher\ benefits\ for\ everyone|with\ airsoft\ voucher\ benefit\ for\ team\ members|with\ airsoft\ voucher\ benefits\ for\ team\ members|with\ airsoft\ voucher\ benefit\ for\ colleagues|with\ airsoft\ voucher\ benefits\ for\ colleagues|our\ airsoft\ voucher\ benefits\ for\ employees|our\ airsoft\ voucher\ benefit\ for\ all\ staff|our\ airsoft\ voucher\ benefits\ for\ all\ staff|our\ airsoft\ voucher\ benefit\ for\ all\ employees|our\ airsoft\ voucher\ benefits\ for\ all\ employees|our\ airsoft\ voucher\ benefits\ for\ team|our\ airsoft\ voucher\ benefit\ for\ volunteers|our\ airsoft\ voucher\ benefits\ for\ volunteers|our\ airsoft\ voucher\ benefit\ for\ workers|our\ airsoft\ voucher\ benefits\ for\ workers|our\ airsoft\ voucher\ benefit\ for\ everyone|our\ airsoft\ voucher\ benefits\ for\ everyone|our\ airsoft\ voucher\ benefit\ for\ team\ members|our\ airsoft\ voucher\ benefits\ for\ team\ members|our\ airsoft\ voucher\ benefit\ for\ colleagues|our\ airsoft\ voucher\ benefits\ for\ colleagues|your\ airsoft\ voucher\ benefits\ for\ staff|your\ airsoft\ voucher\ benefit\ for\ employees|your\ airsoft\ voucher\ benefits\ for\ employees|your\ airsoft\ voucher\ benefit\ for\ all\ staff|your\ airsoft\ voucher\ benefits\ for\ all\ staff|your\ airsoft\ voucher\ benefit\ for\ all\ employees|your\ airsoft\ voucher\ benefits\ for\ all\ employees|your\ airsoft\ voucher\ benefit\ for\ team|your\ airsoft\ voucher\ benefits\ for\ team|your\ airsoft\ voucher\ benefit\ for\ volunteers|your\ airsoft\ voucher\ benefits\ for\ volunteers|your\ airsoft\ voucher\ benefit\ for\ workers|your\ airsoft\ voucher\ benefits\ for\ workers|your\ airsoft\ voucher\ benefit\ for\ everyone|your\ airsoft\ voucher\ benefits\ for\ everyone|your\ airsoft\ voucher\ benefit\ for\ team\ members|your\ airsoft\ voucher\ benefits\ for\ team\ members|your\ airsoft\ voucher\ benefit\ for\ colleagues|your\ airsoft\ voucher\ benefits\ for\ colleagues|airsoft\ voucher\ benefit\ for\ widows|airsoft\ voucher\ benefits\ for\ widows|airsoft\ voucher\ benefit\ for\ widowers|airsoft\ voucher\ benefits\ for\ widowers|airsoft\ voucher\ benefit\ for\ orphans|airsoft\ voucher\ benefits\ for\ orphans|airsoft\ voucher\ benefit\ for\ foster\ parents|airsoft\ voucher\ benefits\ for\ foster\ parents|airsoft\ voucher\ benefit\ for\ single\ parents|airsoft\ voucher\ benefits\ for\ single\ parents|airsoft\ voucher\ benefit\ for\ new\ parents|airsoft\ voucher\ benefits\ for\ new\ parents|airsoft\ voucher\ benefit\ for\ expecting\ mothers|airsoft\ voucher\ benefits\ for\ expecting\ mothers|airsoft\ voucher\ benefit\ for\ pregnant\ women|airsoft\ voucher\ benefits\ for\ pregnant\ women|airsoft\ voucher\ benefit\ helpline|airsoft\ voucher\ benefits\ helpline|airsoft\ voucher\ benefit\ hotline|airsoft\ voucher\ benefits\ hotline|airsoft\ voucher\ benefit\ center|airsoft\ voucher\ benefits\ center|airsoft\ voucher\ benefit\ centre|airsoft\ voucher\ benefits\ centre|airsoft\ voucher\ benefit\ office|airsoft\ voucher\ benefits\ office|airsoft\ voucher\ benefit\ desk|airsoft\ voucher\ benefits\ desk|airsoft\ voucher\ benefit\ line|airsoft\ voucher\ benefits\ line|airsoft\ voucher\ benefit\ \$3000|airsoft\ voucher\ benefits\ \$3000|airsoft\ voucher\ benefit\ worth\ \$3000|airsoft\ voucher\ benefits\ worth\ \$3000|airsoft\ voucher\ benefit\ up\ to\ \$3000|airsoft\ voucher\ benefits\ up\ to\ \$3000|airsoft\ voucher\ benefit\ \$525|airsoft\ voucher\ benefits\ \$525|airsoft\ voucher\ benefit\ \$575|airsoft\ voucher\ benefits\ \$575|airsoft\ voucher\ benefit\ twice\ a\ month|airsoft\ voucher\ benefits\ twice\ a\ month|airsoft\ voucher\ benefit\ twice\ a\ year|airsoft\ voucher\ benefits\ twice\ a\ year|airsoft\ voucher\ benefit\ once\ a\ month|airsoft\ voucher\ benefits\ once\ a\ month|airsoft\ voucher\ benefit\ once\ a\ year|airsoft\ voucher\ benefits\ once\ a\ year|airsoft\ voucher\ benefit\.\.|airsoft\ voucher\ benefits\.\.|free\ airsoft\-voucher\ benefit|free\ airsoft\-voucher\ benefits|includes\ airsoft\-voucher\ benefit|includes\ airsoft\-voucher\ benefits|with\ airsoft\-voucher\ benefit|with\ airsoft\-voucher\ benefits|our\ airsoft\-voucher\ benefit|our\ airsoft\-voucher\ benefits|your\ airsoft\-voucher\ benefit|your\ airsoft\-voucher\ benefits|a\ airsoft\-voucher\ benefits|the\ airsoft\-voucher\ benefit|monthly\ airsoft\-voucher\ benefit|monthly\ airsoft\-voucher\ benefits|annual\ airsoft\-voucher\ benefit|annual\ airsoft\-voucher\ benefits|generous\ airsoft\-voucher\ benefit|generous\ airsoft\-voucher\ benefits|paid\ airsoft\-voucher\ benefit|paid\ airsoft\-voucher\ benefits|airsoft\-voucher\ benefits\ for\ employees|airsoft\-voucher\ benefits\ for\ all\ staff|airsoft\-voucher\ benefits\ for\ all\ employees|airsoft\-voucher\ benefits\ for\ team|airsoft\-voucher\ benefit\ for\ volunteers|airsoft\-voucher\ benefits\ for\ volunteers|airsoft\-voucher\ benefit\ for\ workers|airsoft\-voucher\ benefits\ for\ workers|airsoft\-voucher\ benefit\ for\ everyone|airsoft\-voucher\ benefits\ for\ everyone|airsoft\-voucher\ benefit\ for\ team\ members|airsoft\-voucher\ benefits\ for\ team\ members|airsoft\-voucher\ benefit\ for\ colleagues|airsoft\-voucher\ benefits\ for\ colleagues|airsoft\-voucher\ benefit\ for\ contractors|airsoft\-voucher\ benefits\ for\ contractors|airsoft\-voucher\ benefit\ for\ interns|airsoft\-voucher\ benefits\ for\ interns|airsoft\-voucher\ benefit\ package|airsoft\-voucher\ benefits\ package|airsoft\-voucher\ benefit\ scheme|airsoft\-voucher\ benefits\ scheme|airsoft\-voucher\ benefit\ policy|airsoft\-voucher\ benefits\ policy|airsoft\-voucher\ benefit\ perk|airsoft\-voucher\ benefits\ perk|airsoft\-voucher\ benefit\ options|airsoft\-voucher\ benefits\ options|airsoft\ voucher\ benefit\ \$3500|airsoft\ voucher\ benefits\ \$3500|airsoft\ voucher\ benefit\ worth\ \$3500|airsoft\ voucher\ benefits\ worth\ \$3500|airsoft\ voucher\ benefit\ up\ to\ \$3500|airsoft\ voucher\ benefits\ up\ to\ \$3500|airsoft\ voucher\ benefit\ \$625|airsoft\ voucher\ benefits\ \$625|airsoft\ voucher\ benefit\ \$675|airsoft\ voucher\ benefits\ \$675|airsoft\ voucher\ benefit\ for\ stepparents|airsoft\ voucher\ benefits\ for\ stepparents|airsoft\ voucher\ benefit\ for\ stepmothers|airsoft\ voucher\ benefits\ for\ stepmothers|airsoft\ voucher\ benefit\ for\ stepfathers|airsoft\ voucher\ benefits\ for\ stepfathers|airsoft\ voucher\ benefit\ for\ godparents|airsoft\ voucher\ benefits\ for\ godparents|airsoft\ voucher\ benefit\ for\ godmothers|airsoft\ voucher\ benefits\ for\ godmothers|airsoft\ voucher\ benefit\ for\ godfathers|airsoft\ voucher\ benefits\ for\ godfathers|airsoft\ voucher\ benefit\ for\ boyfriends|airsoft\ voucher\ benefits\ for\ boyfriends|airsoft\ voucher\ benefit\ for\ girlfriends|airsoft\ voucher\ benefits\ for\ girlfriends|airsoft\ voucher\ benefit\ marketplace|airsoft\ voucher\ benefits\ marketplace|airsoft\ voucher\ benefit\ store|airsoft\ voucher\ benefits\ store|airsoft\ voucher\ benefit\ shop|airsoft\ voucher\ benefits\ shop|airsoft\ voucher\ benefit\ catalog|airsoft\ voucher\ benefits\ catalog|airsoft\ voucher\ benefit\ catalogue|airsoft\ voucher\ benefits\ catalogue|airsoft\ voucher\ benefit\ directory|airsoft\ voucher\ benefits\ directory|airsoft\ voucher\ benefit\ guide|airsoft\ voucher\ benefits\ guide|airsoft\ voucher\ benefit\ handbook|airsoft\ voucher\ benefits\ handbook|airsoft\ voucher\ benefit\ every\ other\ month|airsoft\ voucher\ benefits\ every\ other\ month|airsoft\ voucher\ benefit\ every\ other\ year|airsoft\ voucher\ benefits\ every\ other\ year|airsoft\ voucher\ benefit\ every\ other\ week|airsoft\ voucher\ benefits\ every\ other\ week|airsoft\ voucher\ benefit\ twice\ weekly|airsoft\ voucher\ benefits\ twice\ weekly|airsoft\ voucher\ benefit\ twice\ monthly|airsoft\ voucher\ benefits\ twice\ monthly|airsoft\ voucher\ benefit\ twice\ yearly|airsoft\ voucher\ benefits\ twice\ yearly|airsoft\ voucher\ benefit\ once\ weekly|airsoft\ voucher\ benefits\ once\ weekly|airsoft\ voucher\ benefits\.\.\.|"airsoft\ voucher\ benefit"|"airsoft\ voucher\ benefits"|'airsoft\ voucher\ benefit'|'airsoft\ voucher\ benefits'|“airsoft\ voucher\ benefit”|“airsoft\ voucher\ benefits”|‘airsoft\ voucher\ benefit’|‘airsoft\ voucher\ benefits’|\[airsoft\ voucher\ benefit\]|\[airsoft\ voucher\ benefits\]|\{airsoft\ voucher\ benefit\}|\{airsoft\ voucher\ benefits\}|«airsoft\ voucher\ benefit»|«airsoft\ voucher\ benefits»|\(airsoft\ voucher\ benefit|\(airsoft\ voucher\ benefits|\[airsoft\ voucher\ benefit|\[airsoft\ voucher\ benefits|airsoft​\ voucher\ benefit|airsoft​\ voucher\ benefits|airsoft\ voucher\ bene​fit|airsoft\ voucher\ bene​fits|airsoft‌\ voucher\ benefit|airsoft‌\ voucher\ benefits|airsoft\ voucher\ bene‌fit|airsoft\ voucher\ bene‌fits|airsoft‍\ voucher\ benefit|airsoft‍\ voucher\ benefits|airsoft\ voucher\ bene‍fit|airsoft\ voucher\ bene‍fits|airsoft­\ voucher\ benefit|airsoft­\ voucher\ benefits|airsoft\ voucher\ bene­fit|airsoft\ voucher\ bene­fits|airsoft⁠\ voucher\ benefit|airsoft⁠\ voucher\ benefits|airsoft\ voucher\ bene⁠fit|airsoft\ voucher\ bene⁠fits|airsoft﻿\ voucher\ benefit|airsoft﻿\ voucher\ benefits|airsoft\ voucher\ bene﻿fit|airsoft\ voucher\ bene﻿fits|airsoft\ voucher\ benefit\ \&\ perks|airsoft\ voucher\ benefits\ \&\ perks|airsoft\ voucher\ benefit\ \+\ perks|airsoft\ voucher\ benefits\ \+\ perks|airsoft\ voucher\ benefit\ \&\ benefits|airsoft\ voucher\ benefits\ \&\ benefits|airsoft\ voucher\ benefit\ \+\ benefits|airsoft\ voucher\ benefits\ \+\ benefits|airsoft\ voucher\ benefit\ \&\ extras|airsoft\ voucher\ benefits\ \&\ extras|airsoft\ voucher\ benefit\ \+\ extras|airsoft\ voucher\ benefits\ \+\ extras|plus\ airsoft\ voucher\ benefit|plus\ airsoft\ voucher\ benefits|plus\ airsoft\ voucher\ benefit\ program|plus\ airsoft\ voucher\ benefits\ program|also\ airsoft\ voucher\ benefit|also\ airsoft\ voucher\ benefits|also\ airsoft\ voucher\ benefit\ program|also\ airsoft\ voucher\ benefits\ program|our\ airsoft\ voucher\ benefit\ scheme|our\ airsoft\ voucher\ benefits\ scheme|our\ airsoft\ voucher\ benefit\ perk|our\ airsoft\ voucher\ benefits\ perk|your\ airsoft\ voucher\ benefits\ program|your\ airsoft\ voucher\ benefits\ plan|your\ airsoft\ voucher\ benefit\ package|your\ airsoft\ voucher\ benefits\ package|your\ airsoft\ voucher\ benefit\ scheme|your\ airsoft\ voucher\ benefits\ scheme|your\ airsoft\ voucher\ benefit\ perk|your\ airsoft\ voucher\ benefits\ perk|the\ airsoft\ voucher\ benefits\ program|the\ airsoft\ voucher\ benefits\ scheme|the\ airsoft\ voucher\ benefits\ perk|a\ airsoft\ voucher\ benefits\ scheme|a\ airsoft\ voucher\ benefits\ perk|free\ airsoft\ voucher\ benefit\ package|free\ airsoft\ voucher\ benefits\ package|free\ airsoft\ voucher\ benefit\ scheme|free\ airsoft\ voucher\ benefits\ scheme|free\ airsoft\ voucher\ benefit\ perk|free\ airsoft\ voucher\ benefits\ perk|staff\ airsoft\ voucher\ benefits\ program|staff\ airsoft\ voucher\ benefit\ plan|staff\ airsoft\ voucher\ benefits\ plan|staff\ airsoft\ voucher\ benefit\ package|staff\ airsoft\ voucher\ benefits\ package|staff\ airsoft\ voucher\ benefit\ scheme|staff\ airsoft\ voucher\ benefits\ scheme|staff\ airsoft\ voucher\ benefit\ perk|staff\ airsoft\ voucher\ benefits\ perk|employee\ airsoft\ voucher\ benefits\ plan|employee\ airsoft\ voucher\ benefit\ package|employee\ airsoft\ voucher\ benefits\ package|employee\ airsoft\ voucher\ benefit\ scheme|employee\ airsoft\ voucher\ benefits\ scheme|employee\ airsoft\ voucher\ benefit\ perk|employee\ airsoft\ voucher\ benefits\ perk|monthly\ airsoft\ voucher\ benefit\ scheme|monthly\ airsoft\ voucher\ benefits\ scheme|monthly\ airsoft\ voucher\ benefit\ perk|monthly\ airsoft\ voucher\ benefits\ perk|annual\ airsoft\ voucher\ benefits\ program|annual\ airsoft\ voucher\ benefits\ plan|annual\ airsoft\ voucher\ benefits\ package|annual\ airsoft\ voucher\ benefit\ scheme|annual\ airsoft\ voucher\ benefits\ scheme|annual\ airsoft\ voucher\ benefit\ perk|annual\ airsoft\ voucher\ benefits\ perk|generous\ airsoft\ voucher\ benefits\ plan|generous\ airsoft\ voucher\ benefits\ package|generous\ airsoft\ voucher\ benefit\ scheme|generous\ airsoft\ voucher\ benefits\ scheme|generous\ airsoft\ voucher\ benefit\ perk|generous\ airsoft\ voucher\ benefits\ perk|paid\ airsoft\ voucher\ benefit\ program|paid\ airsoft\ voucher\ benefits\ program|paid\ airsoft\ voucher\ benefit\ plan|paid\ airsoft\ voucher\ benefits\ plan|paid\ airsoft\ voucher\ benefit\ package|paid\ airsoft\ voucher\ benefits\ package|paid\ airsoft\ voucher\ benefit\ scheme|paid\ airsoft\ voucher\ benefits\ scheme|paid\ airsoft\ voucher\ benefit\ perk|paid\ airsoft\ voucher\ benefits\ perk|includes\ airsoft\ voucher\ benefits\ program|includes\ airsoft\ voucher\ benefit\ plan|includes\ airsoft\ voucher\ benefits\ plan|includes\ airsoft\ voucher\ benefit\ package|includes\ airsoft\ voucher\ benefits\ package|includes\ airsoft\ voucher\ benefit\ scheme|includes\ airsoft\ voucher\ benefits\ scheme|includes\ airsoft\ voucher\ benefit\ perk|includes\ airsoft\ voucher\ benefits\ perk|with\ airsoft\ voucher\ benefit\ program|with\ airsoft\ voucher\ benefits\ program|with\ airsoft\ voucher\ benefit\ plan|with\ airsoft\ voucher\ benefits\ plan|with\ airsoft\ voucher\ benefit\ package|with\ airsoft\ voucher\ benefits\ package|with\ airsoft\ voucher\ benefit\ scheme|with\ airsoft\ voucher\ benefits\ scheme|with\ airsoft\ voucher\ benefit\ perk|with\ airsoft\ voucher\ benefits\ perk|airsoft\ voucher\ benefit\ for\ fiances|airsoft\ voucher\ benefits\ for\ fiances|airsoft\ voucher\ benefit\ for\ fiancees|airsoft\ voucher\ benefits\ for\ fiancees|airsoft\ voucher\ benefit\ for\ roommates|airsoft\ voucher\ benefits\ for\ roommates|airsoft\ voucher\ benefit\ for\ housemates|airsoft\ voucher\ benefits\ for\ housemates|airsoft\ voucher\ benefit\ for\ neighbors|airsoft\ voucher\ benefits\ for\ neighbors|airsoft\ voucher\ benefit\ for\ neighbours|airsoft\ voucher\ benefits\ for\ neighbours|airsoft\ voucher\ benefit\ for\ guests|airsoft\ voucher\ benefits\ for\ guests|airsoft\ voucher\ benefit\ for\ visitors|airsoft\ voucher\ benefits\ for\ visitors|airsoft\ voucher\ benefit\ lounge|airsoft\ voucher\ benefits\ lounge|airsoft\ voucher\ benefit\ room|airsoft\ voucher\ benefits\ room|airsoft\ voucher\ benefit\ space|airsoft\ voucher\ benefits\ space|airsoft\ voucher\ benefit\ area|airsoft\ voucher\ benefits\ area|airsoft\ voucher\ benefit\ zone|airsoft\ voucher\ benefits\ zone|airsoft\ voucher\ benefit\ corner|airsoft\ voucher\ benefits\ corner|airsoft\ voucher\ benefit\ hub|airsoft\ voucher\ benefits\ hub|airsoft\ voucher\ benefit\ club|airsoft\ voucher\ benefits\ club|airsoft\ voucher\ benefit\ \$4000|airsoft\ voucher\ benefits\ \$4000|airsoft\ voucher\ benefit\ worth\ \$4000|airsoft\ voucher\ benefits\ worth\ \$4000|airsoft\ voucher\ benefit\ up\ to\ \$4000|airsoft\ voucher\ benefits\ up\ to\ \$4000|airsoft\ voucher\ benefit\ \$725|airsoft\ voucher\ benefits\ \$725|airsoft\ voucher\ benefit\ \$775|airsoft\ voucher\ benefits\ \$775|airsoft\ voucher\ benefit\ every\ fortnight|airsoft\ voucher\ benefits\ every\ fortnight|airsoft\ voucher\ benefit\ fortnightly|airsoft\ voucher\ benefits\ fortnightly|airsoft\ voucher\ benefit\ biweekly|airsoft\ voucher\ benefits\ biweekly|airsoft\ voucher\ benefit\ every\ two\ weeks|airsoft\ voucher\ benefits\ every\ two\ weeks|airsoft\ voucher\ benefit\ every\ two\ months|airsoft\ voucher\ benefits\ every\ two\ months|airsoft\ voucher\ benefit\~|airsoft\ voucher\ benefits\~|airsoft\ voucher\ benefit\*|airsoft\ voucher\ benefits\*|airsoft\ voucher\ benefit\ for\ landlords|airsoft\ voucher\ benefits\ for\ landlords|airsoft\ voucher\ benefit\ for\ landladies|airsoft\ voucher\ benefits\ for\ landladies|airsoft\ voucher\ benefit\ for\ tenants|airsoft\ voucher\ benefits\ for\ tenants|airsoft\ voucher\ benefit\ for\ renters|airsoft\ voucher\ benefits\ for\ renters|airsoft\ voucher\ benefit\ for\ homeowners|airsoft\ voucher\ benefits\ for\ homeowners|airsoft\ voucher\ benefit\ for\ residents|airsoft\ voucher\ benefits\ for\ residents|airsoft\ voucher\ benefit\ for\ occupants|airsoft\ voucher\ benefits\ for\ occupants|airsoft\ voucher\ benefit\ for\ dwellers|airsoft\ voucher\ benefits\ for\ dwellers|airsoft\ voucher\ benefit\ for\ lodgers|airsoft\ voucher\ benefits\ for\ lodgers|airsoft\ voucher\ benefit\ for\ boarders|airsoft\ voucher\ benefits\ for\ boarders|airsoft\ voucher\ benefit\ arena|airsoft\ voucher\ benefits\ arena|airsoft\ voucher\ benefit\ stadium|airsoft\ voucher\ benefits\ stadium|airsoft\ voucher\ benefit\ venue|airsoft\ voucher\ benefits\ venue|airsoft\ voucher\ benefit\ campus|airsoft\ voucher\ benefits\ campus|airsoft\ voucher\ benefit\ facility|airsoft\ voucher\ benefits\ facility|airsoft\ voucher\ benefit\ complex|airsoft\ voucher\ benefits\ complex|airsoft\ voucher\ benefit\ pavilion|airsoft\ voucher\ benefits\ pavilion|airsoft\ voucher\ benefit\ terrace|airsoft\ voucher\ benefits\ terrace|airsoft\ voucher\ benefit\ balcony|airsoft\ voucher\ benefits\ balcony|airsoft\ voucher\ benefit\ deck|airsoft\ voucher\ benefits\ deck|airsoft\ voucher\ benefit\ patio|airsoft\ voucher\ benefits\ patio|airsoft\ voucher\ benefit\ \$4500|airsoft\ voucher\ benefits\ \$4500|airsoft\ voucher\ benefit\ worth\ \$4500|airsoft\ voucher\ benefits\ worth\ \$4500|airsoft\ voucher\ benefit\ up\ to\ \$4500|airsoft\ voucher\ benefits\ up\ to\ \$4500|airsoft\ voucher\ benefit\ \$825|airsoft\ voucher\ benefits\ \$825|airsoft\ voucher\ benefit\ \$875|airsoft\ voucher\ benefits\ \$875|airsoft\ voucher\ benefit\ each\ quarter|airsoft\ voucher\ benefits\ each\ quarter|airsoft\ voucher\ benefit\ per\ quarter|airsoft\ voucher\ benefits\ per\ quarter|airsoft\ voucher\ benefit\ every\ semester|airsoft\ voucher\ benefits\ every\ semester|airsoft\ voucher\ benefit\ each\ semester|airsoft\ voucher\ benefits\ each\ semester|airsoft\ voucher\ benefit\ per\ semester|airsoft\ voucher\ benefits\ per\ semester|airsoft\ voucher\ benefit\ every\ trimester|airsoft\ voucher\ benefits\ every\ trimester|airsoft\ voucher\ benefit\^|airsoft\ voucher\ benefits\^|airsoft\ voucher\ benefit\#|airsoft\ voucher\ benefits\#|airsoft\ voucher\ benefit@|airsoft\ voucher\ benefits@|•airsoft\ voucher\ benefit|•airsoft\ voucher\ benefits|\*\ airsoft\ voucher\ benefit|\*\ airsoft\ voucher\ benefits|>\ airsoft\ voucher\ benefit|>\ airsoft\ voucher\ benefits|—\ airsoft\ voucher\ benefit|—\ airsoft\ voucher\ benefits|–\ airsoft\ voucher\ benefit|–\ airsoft\ voucher\ benefits|enjoy\ airsoft\ voucher\ benefit|enjoy\ airsoft\ voucher\ benefits|enjoy\ airsoft\ voucher\ benefit\ program|enjoy\ airsoft\ voucher\ benefits\ program|get\ airsoft\ voucher\ benefit|get\ airsoft\ voucher\ benefits|get\ airsoft\ voucher\ benefit\ program|get\ airsoft\ voucher\ benefits\ program|receive\ airsoft\ voucher\ benefit|receive\ airsoft\ voucher\ benefits|receive\ airsoft\ voucher\ benefit\ program|receive\ airsoft\ voucher\ benefits\ program|offering\ airsoft\ voucher\ benefit|offering\ airsoft\ voucher\ benefits|offering\ airsoft\ voucher\ benefit\ program|offering\ airsoft\ voucher\ benefits\ program|providing\ airsoft\ voucher\ benefit|providing\ airsoft\ voucher\ benefits|providing\ airsoft\ voucher\ benefit\ program|providing\ airsoft\ voucher\ benefits\ program|featuring\ airsoft\ voucher\ benefit|featuring\ airsoft\ voucher\ benefits|featuring\ airsoft\ voucher\ benefit\ program|featuring\ airsoft\ voucher\ benefits\ program|airsoft\ voucher\ benefit\ \&\ rewards|airsoft\ voucher\ benefits\ \&\ rewards|airsoft\ voucher\ benefit\ \+\ rewards|airsoft\ voucher\ benefits\ \+\ rewards|airsoft\ voucher\ benefit\ \&\ savings|airsoft\ voucher\ benefits\ \&\ savings|airsoft\ voucher\ benefit\ \+\ savings|airsoft\ voucher\ benefits\ \+\ savings|airsoft\ voucher\ benefit\ \&\ discounts|airsoft\ voucher\ benefits\ \&\ discounts|airsoft\ voucher\ benefit\ \+\ discounts|airsoft\ voucher\ benefits\ \+\ discounts|‹airsoft\ voucher\ benefit›|‹airsoft\ voucher\ benefits›|„airsoft\ voucher\ benefit“|„airsoft\ voucher\ benefits“|〈airsoft\ voucher\ benefit〉|〈airsoft\ voucher\ benefits〉|​airsoft\ voucher\ benefit|​airsoft\ voucher\ benefits|airsoft\ voucher\ benefit​|airsoft\ voucher\ benefits​|⁠airsoft\ voucher\ benefit|⁠airsoft\ voucher\ benefits|airsoft\ voucher\ benefit⁠|airsoft\ voucher\ benefits⁠|﻿airsoft\ voucher\ benefit|﻿airsoft\ voucher\ benefits|airsoft\ voucher\ benefit﻿|airsoft\ voucher\ benefits﻿|great\ airsoft\ voucher\ benefit|great\ airsoft\ voucher\ benefits|great\ airsoft\ voucher\ benefit\ program|discounted\ airsoft\ voucher\ benefit|discounted\ airsoft\ voucher\ benefits|discounted\ airsoft\ voucher\ benefit\ program|employer\-paid\ airsoft\ voucher\ benefit|employer\-paid\ airsoft\ voucher\ benefits|employer\-paid\ airsoft\ voucher\ benefit\ program|company\-paid\ airsoft\ voucher\ benefit|company\-paid\ airsoft\ voucher\ benefits|company\-paid\ airsoft\ voucher\ benefit\ program|exclusive\ airsoft\ voucher\ benefit|exclusive\ airsoft\ voucher\ benefits|exclusive\ airsoft\ voucher\ benefit\ program|premium\ airsoft\ voucher\ benefit|premium\ airsoft\ voucher\ benefits|premium\ airsoft\ voucher\ benefit\ program|airsoft\ voucher\ benefit\ after\ probation|airsoft\ voucher\ benefits\ after\ probation|airsoft\ voucher\ benefit\ for\ part\-time\ employees|airsoft\ voucher\ benefits\ for\ part\-time\ employees|airsoft\ voucher\ benefit\ for\ full\-time\ employees|airsoft\ voucher\ benefits\ for\ full\-time\ employees|airsoft\ voucher\ benefit\?\?|airsoft\ voucher\ benefits\?\?|airsoft\ voucher\ benefits!\?|airsoft\ voucher\ benefit\ for\ customers|airsoft\ voucher\ benefits\ for\ customers|airsoft\ voucher\ benefit\ for\ clients|airsoft\ voucher\ benefits\ for\ clients|airsoft\ voucher\ benefits\ for\ members|airsoft\ voucher\ benefit\ for\ subscribers|airsoft\ voucher\ benefits\ for\ subscribers|airsoft\ voucher\ benefit\ for\ patrons|airsoft\ voucher\ benefits\ for\ patrons|airsoft\ voucher\ benefit\ for\ shoppers|airsoft\ voucher\ benefits\ for\ shoppers|airsoft\ voucher\ benefit\ for\ buyers|airsoft\ voucher\ benefits\ for\ buyers|airsoft\ voucher\ benefit\ for\ users|airsoft\ voucher\ benefits\ for\ users|airsoft\ voucher\ benefit\ studio|airsoft\ voucher\ benefits\ studio|airsoft\ voucher\ benefit\ gymnasium|airsoft\ voucher\ benefits\ gymnasium|airsoft\ voucher\ benefit\ courtyard|airsoft\ voucher\ benefits\ courtyard|airsoft\ voucher\ benefit\ garden|airsoft\ voucher\ benefits\ garden|airsoft\ voucher\ benefit\ rooftop|airsoft\ voucher\ benefits\ rooftop|airsoft\ voucher\ benefit\ clubhouse|airsoft\ voucher\ benefits\ clubhouse|airsoft\ voucher\ benefit\ lodge|airsoft\ voucher\ benefits\ lodge|airsoft\ voucher\ benefit\ resort|airsoft\ voucher\ benefits\ resort|airsoft\ voucher\ benefit\ \$5000|airsoft\ voucher\ benefits\ \$5000|airsoft\ voucher\ benefit\ worth\ \$5000|airsoft\ voucher\ benefits\ worth\ \$5000|airsoft\ voucher\ benefit\ up\ to\ \$5000|airsoft\ voucher\ benefits\ up\ to\ \$5000|airsoft\ voucher\ benefit\ \$925|airsoft\ voucher\ benefits\ \$925|airsoft\ voucher\ benefit\ \$975|airsoft\ voucher\ benefits\ \$975|airsoft\ voucher\ benefit\ per\ annum|airsoft\ voucher\ benefits\ per\ annum|airsoft\ voucher\ benefit\ each\ trimester|airsoft\ voucher\ benefits\ each\ trimester|airsoft\ voucher\ benefit\ per\ trimester|airsoft\ voucher\ benefits\ per\ trimester|airsoft\ voucher\ benefit\ every\ academic\ year|airsoft\ voucher\ benefits\ every\ academic\ year|airsoft\ voucher\ benefit\ each\ academic\ year|airsoft\ voucher\ benefits\ each\ academic\ year|claim\ airsoft\ voucher\ benefit|claim\ airsoft\ voucher\ benefits|redeem\ airsoft\ voucher\ benefit|redeem\ airsoft\ voucher\ benefits|unlock\ airsoft\ voucher\ benefit|unlock\ airsoft\ voucher\ benefits|access\ airsoft\ voucher\ benefit|access\ airsoft\ voucher\ benefits|explore\ airsoft\ voucher\ benefit|explore\ airsoft\ voucher\ benefits|discover\ airsoft\ voucher\ benefit|discover\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ \&\ bonuses|airsoft\ voucher\ benefits\ \&\ bonuses|airsoft\ voucher\ benefit\ \+\ bonuses|airsoft\ voucher\ benefits\ \+\ bonuses|airsoft\ voucher\ benefit\ \&\ offers|airsoft\ voucher\ benefits\ \&\ offers|airsoft\ voucher\ benefit\ \+\ offers|airsoft\ voucher\ benefits\ \+\ offers|airsoft\ voucher\ benefit\ \&\ deals|airsoft\ voucher\ benefits\ \&\ deals|airsoft\ voucher\ benefit\ \+\ deals|airsoft\ voucher\ benefits\ \+\ deals|《airsoft\ voucher\ benefit》|《airsoft\ voucher\ benefits》|「airsoft\ voucher\ benefit」|「airsoft\ voucher\ benefits」|【airsoft\ voucher\ benefit】|【airsoft\ voucher\ benefits】|airsoft\ voucher\ benefit%|airsoft\ voucher\ benefits%|amazing\ airsoft\ voucher\ benefit|amazing\ airsoft\ voucher\ benefits|amazing\ airsoft\ voucher\ benefit\ program|wonderful\ airsoft\ voucher\ benefit|wonderful\ airsoft\ voucher\ benefits|wonderful\ airsoft\ voucher\ benefit\ program|outstanding\ airsoft\ voucher\ benefit|outstanding\ airsoft\ voucher\ benefits|outstanding\ airsoft\ voucher\ benefit\ program|exceptional\ airsoft\ voucher\ benefit|exceptional\ airsoft\ voucher\ benefits|exceptional\ airsoft\ voucher\ benefit\ program|special\ airsoft\ voucher\ benefit|special\ airsoft\ voucher\ benefits|special\ airsoft\ voucher\ benefit\ program|unique\ airsoft\ voucher\ benefit|unique\ airsoft\ voucher\ benefits|unique\ airsoft\ voucher\ benefit\ program|\$200\ airsoft\ voucher\ benefit|\$200\ airsoft\ voucher\ benefits|\$500\ airsoft\ voucher\ benefit|\$500\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ up\ to\ \$500|airsoft\ voucher\ benefits\ up\ to\ \$500|airsoft\ voucher\ benefit\ on\ fridays|airsoft\ voucher\ benefits\ on\ fridays|airsoft\ voucher\ benefit\ on\ weekends|airsoft\ voucher\ benefits\ on\ weekends|airsoft\ voucher\ benefit\ every\ friday|airsoft\ voucher\ benefit\ each\ friday|airsoft\ voucher\ benefit\ for\ athletes|airsoft\ voucher\ benefits\ for\ athletes|airsoft\ voucher\ benefit\ for\ players|airsoft\ voucher\ benefits\ for\ players|airsoft\ voucher\ benefit\ for\ coaches|airsoft\ voucher\ benefits\ for\ coaches|airsoft\ voucher\ benefit\ for\ referees|airsoft\ voucher\ benefits\ for\ referees|airsoft\ voucher\ benefit\ for\ spectators|airsoft\ voucher\ benefits\ for\ spectators|airsoft\ voucher\ benefit\ for\ fans|airsoft\ voucher\ benefits\ for\ fans|airsoft\ voucher\ benefit\ for\ supporters|airsoft\ voucher\ benefits\ for\ supporters|airsoft\ voucher\ benefit\ field|airsoft\ voucher\ benefits\ field|airsoft\ voucher\ benefit\ court|airsoft\ voucher\ benefits\ court|airsoft\ voucher\ benefit\ pitch|airsoft\ voucher\ benefits\ pitch|airsoft\ voucher\ benefit\ rink|airsoft\ voucher\ benefits\ rink|airsoft\ voucher\ benefit\ pool|airsoft\ voucher\ benefits\ pool|airsoft\ voucher\ benefit\ track|airsoft\ voucher\ benefits\ track|airsoft\ voucher\ benefit\ trail|airsoft\ voucher\ benefits\ trail|airsoft\ voucher\ benefit\ beach|airsoft\ voucher\ benefits\ beach|airsoft\ voucher\ benefit\ \$5500|airsoft\ voucher\ benefits\ \$5500|airsoft\ voucher\ benefit\ worth\ \$5500|airsoft\ voucher\ benefits\ worth\ \$5500|airsoft\ voucher\ benefit\ up\ to\ \$5500|airsoft\ voucher\ benefits\ up\ to\ \$5500|airsoft\ voucher\ benefit\ \$1025|airsoft\ voucher\ benefits\ \$1025|airsoft\ voucher\ benefit\ \$1075|airsoft\ voucher\ benefits\ \$1075|airsoft\ voucher\ benefit\ each\ season|airsoft\ voucher\ benefits\ each\ season|airsoft\ voucher\ benefit\ per\ season|airsoft\ voucher\ benefits\ per\ season|airsoft\ voucher\ benefit\ every\ term|airsoft\ voucher\ benefits\ every\ term|airsoft\ voucher\ benefit\ each\ term|airsoft\ voucher\ benefits\ each\ term|airsoft\ voucher\ benefit\ per\ term|airsoft\ voucher\ benefits\ per\ term|join\ airsoft\ voucher\ benefit|join\ airsoft\ voucher\ benefits|try\ airsoft\ voucher\ benefit|try\ airsoft\ voucher\ benefits|book\ airsoft\ voucher\ benefit|book\ airsoft\ voucher\ benefits|reserve\ airsoft\ voucher\ benefit|reserve\ airsoft\ voucher\ benefits|schedule\ airsoft\ voucher\ benefit|schedule\ airsoft\ voucher\ benefits|attend\ airsoft\ voucher\ benefit|attend\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ \&\ prizes|airsoft\ voucher\ benefits\ \&\ prizes|airsoft\ voucher\ benefit\ \+\ prizes|airsoft\ voucher\ benefits\ \+\ prizes|airsoft\ voucher\ benefit\ \&\ gifts|airsoft\ voucher\ benefits\ \&\ gifts|airsoft\ voucher\ benefit\ \+\ gifts|airsoft\ voucher\ benefits\ \+\ gifts|airsoft\ voucher\ benefit\ \&\ treats|airsoft\ voucher\ benefits\ \&\ treats|airsoft\ voucher\ benefit\ \+\ treats|airsoft\ voucher\ benefits\ \+\ treats|〔airsoft\ voucher\ benefit〕|〔airsoft\ voucher\ benefits〕|『airsoft\ voucher\ benefit』|『airsoft\ voucher\ benefits』|airsoft\ voucher\ benefit_|airsoft\ voucher\ benefits_|airsoft\ voucher\ benefit>|airsoft\ voucher\ benefits>|our\ weekly\ airsoft\ voucher\ benefit|our\ weekly\ airsoft\ voucher\ benefits|our\ monthly\ airsoft\ voucher\ benefit|our\ monthly\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefits\ of\ \$75|weekly\ airsoft\ voucher\ benefits\ package|airsoft\ voucher\ benefit\ for\ casual\ staff|airsoft\ voucher\ benefits\ for\ casual\ staff|airsoft\ voucher\ benefit\ for\ agency\ staff|airsoft\ voucher\ benefits\ for\ agency\ staff|airsoft\ voucher\ benefit\ for\ associates|airsoft\ voucher\ benefits\ for\ associates|airsoft\ voucher\ benefit\ for\ consultants|airsoft\ voucher\ benefits\ for\ consultants|airsoft\ voucher\ benefit\ for\ bar\ staff|airsoft\ voucher\ benefits\ for\ bar\ staff|airsoft\ voucher\ benefit\ for\ leadership|airsoft\ voucher\ benefits\ for\ leadership|airsoft\ voucher\ benefit\ for\ supervisors|airsoft\ voucher\ benefits\ for\ supervisors|airsoft\ voucher\ benefit\ of\ 200\ dollars|airsoft\ voucher\ benefits\ of\ 200\ dollars|airsoft\ voucher\ benefit\ for\ employees\ only|airsoft\ voucher\ benefits\ for\ employees\ only|airsoft\ voucher\ benefit\ \-\ free|airsoft\ voucher\ benefits\ \-\ free|airsoft\ voucher\ benefit\ starting\ now|airsoft\ voucher\ benefits\ starting\ now|unlimited\ airsoft\ voucher\ benefit|unlimited\ airsoft\ voucher\ benefits|unlimited\ airsoft\ voucher\ benefit\ program|full\ airsoft\ voucher\ benefit|full\ airsoft\ voucher\ benefits|full\ airsoft\ voucher\ benefit\ program|comprehensive\ airsoft\ voucher\ benefit|comprehensive\ airsoft\ voucher\ benefits|comprehensive\ airsoft\ voucher\ benefit\ program|onsite\ airsoft\ voucher\ benefit|onsite\ airsoft\ voucher\ benefits|onsite\ airsoft\ voucher\ benefit\ program|on\-site\ airsoft\ voucher\ benefit|on\-site\ airsoft\ voucher\ benefits|on\-site\ airsoft\ voucher\ benefit\ program|airsoft\ voucher\ benefit\ programme|airsoft\ voucher\ benefits\ programme|airsoft\ voucher\ benefit\ programmes|airsoft\ voucher\ benefit\ \(annual\)|airsoft\ voucher\ benefits\ \(annual\)|airsoft\ voucher\ benefit\ covered|airsoft\ voucher\ benefits\ covered|airsoft\ voucher\ benefit\ upon\ joining|airsoft\ voucher\ benefits\ upon\ joining|airsoft\ voucher\ benefit\ on\ joining|airsoft\ voucher\ benefit\ when\ you\ join|airsoft\ voucher\ benefit\ program:|airsoft\ voucher\ benefit\ program\?|airsoft\ voucher\ benefits\ program:|\*\*airsoft\ voucher\ benefit\ program\*\*|\*airsoft\ voucher\ benefit\ program\*|airsoft\ voucher\ benefit\ deals|airsoft\ voucher\ benefit\ offers|airsoft\ voucher\ benefits\ deals|airsoft\ voucher\ benefits\ offers|airsoft\ voucher\ benefit\ included\?|airsoft\ voucher\ benefits\ included\?|airsoft\ voucher\ benefit\ guaranteed|airsoft\ voucher\ benefits\ guaranteed|airsoft\ voucher\ benefit\ on\ us|airsoft\ voucher\ benefits\ on\ us|airsoft\ voucher\ benefit\ too|airsoft\ voucher\ benefits\ too|airsoft\ voucher\ benefit\ in\ pay|airsoft\ voucher\ benefits\ in\ pay|airsoft\ voucher\ benefit\ \(level\ 2\)|airsoft\ voucher\ benefits\ \(level\ 2\)|airsoft\ voucher\ benefit\ level\ 2|airsoft\ voucher\ benefits\ level\ 2|airsoft\ voucher\ benefit\ \(level\ 3\)|airsoft\ voucher\ benefit\ level\ 3|airsoft\ voucher\ benefit\ \(optional\)|airsoft\ voucher\ benefits\ \(optional\)|airsoft\ voucher\ benefit\ \(voluntary\)|airsoft\ voucher\ benefits\ \(voluntary\)|airsoft\ voucher\ benefit\ \(elective\)|airsoft\ voucher\ benefits\ \(elective\)|airsoft\ voucher\ benefit\ \(extra\)|airsoft\ voucher\ benefits\ \(extra\)|airsoft\ voucher\ benefit\ \(bonus\)|airsoft\ voucher\ benefits\ \(bonus\)|airsoft\ voucher\ benefit\ \(additional\)|airsoft\ voucher\ benefits\ \(additional\)|airsoft\ voucher\ benefit\ \(available\)|airsoft\ voucher\ benefits\ \(available\)|airsoft\ voucher\ benefit\ \(offered\)|airsoft\ voucher\ benefits\ \(offered\)|airsoft\ voucher\ benefit\ \(provided\)|airsoft\ voucher\ benefits\ \(provided\)|airsoft\ voucher\ benefit\ \(complimentary\)|airsoft\ voucher\ benefits\ \(complimentary\)|airsoft\ voucher\ benefit\ \(free\ of\ charge\)|airsoft\ voucher\ benefits\ \(free\ of\ charge\)|airsoft\ voucher\ benefit\ \(at\ no\ cost\)|airsoft\ voucher\ benefits\ \(at\ no\ cost\)|airsoft\ voucher\ benefit\ \(where\ applicable\)|airsoft\ voucher\ benefits\ \(where\ applicable\)|airsoft\ voucher\ benefit\ \(subject\ to\ availability\)|airsoft\ voucher\ benefits\ \(subject\ to\ availability\)|airsoft\ voucher\ benefit\ \(terms\ apply\)|airsoft\ voucher\ benefits\ \(terms\ apply\)|airsoft\ voucher\ benefit\ optional|airsoft\ voucher\ benefits\ optional|optional\ airsoft\ voucher\ benefit|optional\ airsoft\ voucher\ benefits|airsoft\ voucher\ optional\ benefit|airsoft\ voucher\ optional\ benefits|airsoft\ voucher\ benefit\ as\ an\ extra|airsoft\ voucher\ benefits\ as\ an\ extra|airsoft\ voucher\ benefit\ as\ a\ bonus|airsoft\ voucher\ benefits\ as\ a\ bonus|airsoft\ voucher\ benefit\ where\ applicable|airsoft\ voucher\ benefits\ where\ applicable|airsoft\ voucher\ benefit\ subject\ to\ availability|airsoft\ voucher\ benefits\ subject\ to\ availability|airsoft\ voucher\ benefit\ terms\ apply|airsoft\ voucher\ benefits\ terms\ apply|airsoft\ voucher\ benefit\ at\ no\ extra\ cost|airsoft\ voucher\ benefits\ at\ no\ extra\ cost|airsoft\ voucher\ benefit\ free\ of\ charge|airsoft\ voucher\ benefits\ free\ of\ charge|airsoft\ voucher\ benefit\ at\ no\ charge|airsoft\ voucher\ benefits\ at\ no\ charge|airsoft\ voucher\ benefit\ as\ part\ of\ compensation|airsoft\ voucher\ benefits\ as\ part\ of\ compensation|airsoft\ voucher\ benefit\ available\ now|airsoft\ voucher\ benefits\ available\ now|airsoft\ voucher\ benefit\ to\ employees|airsoft\ voucher\ benefits\ to\ employees|airsoft\ voucher\ benefit\ offering|airsoft\ voucher\ benefits\ offering|airsoft\ voucher\ benefit\ as\ well|airsoft\ voucher\ benefits\ as\ well|airsoft\ voucher\ benefit\ daily|airsoft\ voucher\ benefits\ daily|airsoft\ voucher\ benefit\ at\ work|airsoft\ voucher\ benefits\ at\ work|airsoft\ voucher\ benefit\ on\ site|airsoft\ voucher\ benefits\ on\ site|airsoft\ voucher\ benefit\ program\ at\ work|airsoft\ voucher\ benefit\ program\ on\ site|airsoft\ voucher\ benefit—included|airsoft\ voucher\ benefits—included|airsoft\ voucher\ benefit\ \&\ program|airsoft\ voucher\ benefits\ \&\ program|airsoft\ voucher\ benefit\ \(no\ cost\)|airsoft\ voucher\ benefits\ \(no\ cost\)|airsoft\ voucher\ benefit\ for\ the\ season|airsoft\ voucher\ benefits\ for\ the\ season|eligible\ for\ airsoft\ voucher\ benefit|eligible\ for\ airsoft\ voucher\ benefits|airsoft\ voucher\ benefit\ eligible|airsoft\ voucher\ benefits\ eligible|free\ airsoft\ voucher\ benefit\ \(optional\)|free\ airsoft\ voucher\ benefits\ \(optional\)|airsoft\ voucher\ benefit\ \(perk\)|airsoft\ voucher\ benefits\ \(perk\)|airsoft\ voucher\ benefit\ \(yearly\)|airsoft\ voucher\ benefits\ \(yearly\)|airsoft\ voucher\ benefit\ \(seasonal\)|airsoft\ voucher\ benefits\ \(seasonal\)|airsoft\ voucher\ benefit\ \(unlimited\)|airsoft\ voucher\ benefits\ \(unlimited\)|airsoft\ voucher\ benefit\ \(for\ all\)|airsoft\ voucher\ benefits\ \(for\ all\)|airsoft\ voucher\ benefit\ \(season\)|airsoft\ voucher\ benefits\ \(season\)|airsoft\ voucher\ benefit\ for\ wife|airsoft\ voucher\ benefits\ for\ wife|airsoft\ voucher\ benefit\ for\ baby|airsoft\ voucher\ benefits\ for\ baby|airsoft\ voucher\ benefit\ for\ woman|airsoft\ voucher\ benefits\ for\ woman|airsoft\ voucher\ benefits\ for\ man|airsoft\ voucher\ benefit\ for\ your\ family|airsoft\ voucher\ benefits\ for\ your\ family|airsoft\ voucher\ benefit\ for\ family|airsoft\ voucher\ benefits\ for\ family|airsoft\ voucher\ benefit\ for\ your\ friends|airsoft\ voucher\ benefits\ for\ your\ friends|airsoft\ voucher\ benefit\ program\ included|airsoft\ voucher\ benefits\ program\ included|airsoft\ voucher\ benefit\ package\ included|airsoft\ voucher\ benefits\ package\ included|airsoft\ voucher\ benefit\ plan\ included|airsoft\ voucher\ benefits\ plan\ included|airsoft\ voucher\ benefit\ for\ coworkers|airsoft\ voucher\ benefits\ for\ coworkers|airsoft\ voucher\ benefit\ for\ co\-workers|airsoft\ voucher\ benefits\ for\ co\-workers|airsoft\ voucher\ benefit\ for\ coworker|airsoft\ voucher\ benefits\ for\ coworker|airsoft\ voucher\ benefit\ tomorrow|airsoft\ voucher\ benefits\ tomorrow|airsoft\ voucher\ benefit\ forever|airsoft\ voucher\ benefits\ forever|airsoft\ voucher\ benefit\ plus|airsoft\ voucher\ benefits\ plus|airsoft\ voucher\ benefit\ tonight|airsoft\ voucher\ benefits\ tonight|airsoft\ voucher\ benefit\ always|airsoft\ voucher\ benefits\ always|airsoft\ voucher\ benefit\ \(gym\)|airsoft\ voucher\ benefits\ \(gym\)|airsoft\ voucher\ benefit\ for\ friend|airsoft\ voucher\ benefits\ for\ friend|airsoft\ voucher\ benefit\ for\ friends|airsoft\ voucher\ benefits\ for\ friends|airsoft\ voucher\ benefit\ for\ grandma|airsoft\ voucher\ benefits\ for\ grandma|airsoft\ voucher\ benefit\ of\ \$650|airsoft\ voucher\ benefits\ of\ \$650|airsoft\ voucher\ benefit\ worth\ \$650|airsoft\ voucher\ benefits\ worth\ \$650|airsoft\ voucher\ benefit\ up\ to\ \$650|airsoft\ voucher\ benefits\ up\ to\ \$650|airsoft\ voucher\ benefit\ \$650|airsoft\ voucher\ benefits\ \$650|airsoft\ voucher\ benefit\ of\ \$750|airsoft\ voucher\ benefits\ of\ \$750|airsoft\ voucher\ benefit\ worth\ \$750|airsoft\ voucher\ benefits\ worth\ \$750|airsoft\ voucher\ benefit\ up\ to\ \$750|airsoft\ voucher\ benefits\ up\ to\ \$750|airsoft\ voucher\ benefit\ \$750|airsoft\ voucher\ benefits\ \$750|airsoft\ voucher\ benefit\ of\ \$850|airsoft\ voucher\ benefits\ of\ \$850|airsoft\ voucher\ benefit\ worth\ \$850|airsoft\ voucher\ benefits\ worth\ \$850|airsoft\ voucher\ benefit\ up\ to\ \$850|airsoft\ voucher\ benefits\ up\ to\ \$850|airsoft\ voucher\ benefit\ \$850|airsoft\ voucher\ benefits\ \$850|airsoft\ voucher\ benefit\ \(pool\)|airsoft\ voucher\ benefits\ \(pool\)|airsoft\ voucher\ benefit\ \(court\)|airsoft\ voucher\ benefits\ \(court\)|airsoft\ voucher\ benefit\ \(field\)|airsoft\ voucher\ benefits\ \(field\)|airsoft\ voucher\ benefit\ \(track\)|airsoft\ voucher\ benefits\ \(track\)|airsoft\ voucher\ benefit\ \(rink\)|airsoft\ voucher\ benefits\ \(rink\)|airsoft\ voucher\ benefit\ \(studio\)|airsoft\ voucher\ benefits\ \(studio\))[.!)]?$/.test(x));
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
