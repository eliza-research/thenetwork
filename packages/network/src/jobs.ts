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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\ program|quickstep\ voucher\ provided\ benefit|quickstep\ voucher\ allowance\ benefit|quickstep\ voucher\ stipend\ benefit|quickstep\ voucher\ coverage\ benefit|quickstep\ voucher\ perk\ benefit\ program|quickstep\ voucher\ access\ benefit\ program|quickstep\ voucher\ benefit\ provided|employee\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ included|quickstep\ voucher\ benefit\ package|includes\ quickstep\ voucher\ benefit|free\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\-program|quickstep\-voucher\ benefit\-program|quickstep\ voucher\ benefit\ plan|quickstep\ voucher\ benefit\ offered|quickstep\ voucher\ benefits\ program|quickstep\ voucher\-benefit|quickstep\-voucher\ benefit|quickstep\-voucher\-benefit|quickstep\ voucher\-benefit\ program|quickstep\ voucher\ benefits\ package|employee\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefits\ included|quickstep\-voucher\ benefits|quickstep\ voucher\ benefits\ plan|quickstep\ voucher\ benefits\ offered|includes\ quickstep\ voucher\ benefits|free\ quickstep\ voucher\ benefits|a\ quickstep\ voucher\ benefit|the\ quickstep\ voucher\ benefit|\(quickstep\ voucher\ benefit\)|quickstep\ voucher\ benefit\?|quickstep\ voucher\ benefit:|quickstep–voucher\ benefit|a\ quickstep\ voucher\ benefits|the\ quickstep\ voucher\ benefits|free\ quickstep\ voucher\ benefits\ program|free\ quickstep\ voucher\ benefit\ program|quickstep\ voucher\ benefit\ available|quickstep\ voucher\ benefits\ available|our\ quickstep\ voucher\ benefit|with\ quickstep\ voucher\ benefit|quickstep\ voucher–benefit|quickstep\ voucher\ benefit\ for\ employees|quickstep\ voucher\ benefits\ for\ employees|quickstep\ voucher\ benefit\ for\ staff|quickstep\ voucher\ benefits\ for\ staff|quickstep\ voucher\ benefit\ for\ all\ staff|quickstep\ voucher\ benefits\ for\ all\ staff|quickstep—voucher\ benefit|quickstep\ voucher—benefit|quickstep—voucher\ benefits|quickstep\ voucher—benefits|quickstep–voucher\ benefits|quickstep\ voucher–benefits|quickstep\ voucher\-benefits|quickstep\-voucher\-benefits|quickstep\ voucher\-benefits\ program|quickstep\-voucher\ benefits\ program|quickstep\ voucher\ benefit\ for\ all\ employees|quickstep\ voucher\ benefits\ for\ all\ employees|quickstep\-voucher\ benefit\ program|quickstep\-voucher\ benefit\ plan|quickstep\-voucher\ benefits\ plan|quickstep\ voucher\ benefit\ programs|quickstep\ voucher\ benefits\ programs|quickstep\ voucher\ benefits\-program|quickstep–voucher\ benefit\ program|quickstep—voucher\ benefit\ program|a\ quickstep\ voucher\ benefit\ program|the\ quickstep\ voucher\ benefit\ program|a\ quickstep\ voucher\ benefits\ program|quickstep–voucher–benefit|quickstep–voucher–benefits|quickstep—voucher—benefit|quickstep\ voucher\ benefit\ for\ team|quickstep\ voucher\ benefits\ for\ team|quickstep\ voucher\ benefit\ for\ the\ team|quickstep\ voucher\ benefits\ for\ the\ team|including\ quickstep\ voucher\ benefit|including\ quickstep\ voucher\ benefits|includes\ a\ quickstep\ voucher\ benefit|includes\ the\ quickstep\ voucher\ benefit|including\ a\ quickstep\ voucher\ benefit|including\ the\ quickstep\ voucher\ benefit|your\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\ packages|quickstep\ voucher\ benefit\ plans|quickstep\ voucher\ benefits\ packages|quickstep\ voucher\ benefits\ plans|quickstep\ voucher\ benefit\ for\ everyone|quickstep\ voucher\ benefits\ for\ everyone|quickstep\ voucher\ benefit\ for\ members|quickstep\ voucher\ benefit\ for\ workers|quickstep—voucher—benefits|quickstep\ voucher\ benefit\ for\ colleagues|quickstep\ voucher\ benefit\ for\ teammates|quickstep\ voucher\ benefits\ for\ teammates|quickstep\ voucher\ benefits\ for\ workers|quickstep\ voucher\ benefit\ for\ personnel|quickstep\ voucher\ benefits\ for\ personnel|quickstep\ voucher\ benefit\ program\ for\ employees|quickstep\ voucher\ benefits\ program\ for\ employees|quickstep\ voucher\ benefit\ plan\ for\ staff|quickstep\ voucher\ benefits\ plan\ for\ staff|quickstep\ voucher\ benefit\ program\ for\ staff|quickstep\ voucher\ benefit\ plan\ for\ employees|quickstep\ voucher\ benefits\ program\ for\ staff|quickstep\ voucher\ benefits\ plan\ for\ employees|quickstep\ voucher\ benefit\ for\ our\ staff|quickstep\ voucher\ benefits\ for\ our\ staff|quickstep\ voucher\ benefit\ for\ our\ team|quickstep\ voucher\ benefits\ for\ our\ team|quickstep\ voucher\ benefit\ for\ our\ employees|employee\ quickstep\ voucher\ benefit\ program|employee\ quickstep\ voucher\ benefits\ program|employee\ quickstep\ voucher\ benefit\ plan|employees\ quickstep\ voucher\ benefit\ program|staff\ quickstep\ voucher\ benefit\ program|monthly\ quickstep\ voucher\ benefit|monthly\ quickstep\ voucher\ benefits|monthly\ quickstep\ voucher\ benefit\ program|monthly\ quickstep\ voucher\ benefits\ program|monthly\ quickstep\ voucher\ benefit\ plan|monthly\ quickstep\ voucher\ benefits\ plan|free\ quickstep\ voucher\ benefit\ plan|free\ quickstep\ voucher\ benefits\ plan|quickstep\ voucher\ benefit\ plan\ provided|quickstep\ voucher\ benefits\ plan\ provided|quickstep\ voucher\ benefit\ program\ provided|quickstep\ voucher\ benefit\ package\ provided|our\ quickstep\ voucher\ benefits|quickstep\-voucher\ benefit\ for\ staff|quickstep\-voucher\ benefits\ for\ staff|quickstep\-voucher\ benefit\ for\ employees|quickstep\-voucher\ benefit\ for\ team|quickstep\-voucher\ benefit\ for\ all\ employees|quickstep\-voucher\ benefit\ for\ all\ staff|quickstep\ voucher\ benefit\ for\ contractors|quickstep\ voucher\ benefits\ for\ contractors|quickstep\ voucher\ benefit\ scheme|quickstep\ voucher\ benefits\ scheme|a\ quickstep\-voucher\-benefit|a\ quickstep\-voucher\ benefit|a\ quickstep\ voucher\-benefit|the\ quickstep\-voucher\-benefit|the\ quickstep\-voucher\ benefits|the\ quickstep\ voucher\-benefits|the\ quickstep\-voucher\-benefits|quickstep\-voucher\ benefits\ programs|quickstep\-voucher\-benefits\ programs|quickstep\ voucher\-benefits\ programs|annual\ quickstep\ voucher\ benefit|annual\ quickstep\ voucher\ benefits|annual\ quickstep\ voucher\ benefit\ program|annual\ quickstep\ voucher\ benefit\ plan|quickstep\ voucher\ benefit\ for\ interns|quickstep\ voucher\ benefits\ for\ interns|quickstep\ voucher\ benefit\ program\ for\ interns|generous\ quickstep\ voucher\ benefit|generous\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ for\ you|quickstep\ voucher\ benefits\ for\ you|with\ a\ quickstep\ voucher\ benefit|with\ a\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ program\ for\ team|quickstep\ voucher\ benefits\ program\ for\ team|quickstep\ voucher\ benefit\ plan\ for\ team|quickstep\ voucher\ benefits\ plan\ for\ team|quickstep\ voucher\ benefit\ program\ for\ the\ team|quickstep\ voucher\ benefit\ plan\ for\ the\ team|quickstep\ voucher\ benefit\ program\ for\ our\ team|quickstep\ voucher\ benefit\ plan\ for\ our\ team|quickstep\ voucher\ benefit\ package\ for\ team|quickstep\ voucher\ benefits\ package\ for\ team|quickstep\ voucher\ benefit\ programs\ for\ team|quickstep\ voucher\ benefit\ plans\ for\ team|quickstep\ voucher\ benefit\ for\ new\ hires|quickstep\ voucher\ benefits\ for\ new\ hires|quickstep\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ quickstep\ voucher\ benefit|quarterly\ quickstep\ voucher\ benefits|quarterly\ quickstep\ voucher\ benefit\ program|quarterly\ quickstep\ voucher\ benefit\ plan|quickstep\ vouchers\ benefit|quickstep\ vouchers\ benefits|quickstep\ voucher\ benefit\ monthly|quickstep\ voucher\ benefits\ monthly|wellness\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\.\.\.|quickstep\ voucher\ benefit\ program\ for\ all\ employees|quickstep\ voucher\ benefit\ plan\ for\ all\ staff|quickstep\ voucher\ benefit\ package\ for\ employees|quickstep\ voucher\ benefit\ program\ for\ contractors|quickstep\ voucher\ benefit\ scheme\ for\ employees|quickstep\ voucher\ benefit\ for\ all\ team\ members|quickstep\ voucher\ benefit\ available\ for\ employees|quickstep\ voucher\ benefit\ included\ for\ staff|quickstep\ voucher\ benefit\ stipend|quickstep\ voucher\ benefit\ of\ \$100|quickstep\ voucher\ benefits\ program\ for\ all\ employees|quickstep\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ quickstep\ voucher\ benefit|free\ monthly\ quickstep\ voucher\ benefits|monthly\ free\ quickstep\ voucher\ benefit|free\ weekly\ quickstep\ voucher\ benefit|free\ annual\ quickstep\ voucher\ benefit|free\ quarterly\ quickstep\ voucher\ benefit|weekly\ quickstep\ voucher\ benefit|weekly\ quickstep\ voucher\ benefits|daily\ quickstep\ voucher\ benefit|daily\ quickstep\ voucher\ benefits|generous\ quickstep\ voucher\ benefit\ program|generous\ quickstep\ voucher\ benefits\ program|generous\ quickstep\ voucher\ benefit\ plan|generous\ quickstep\ voucher\ benefit\ package|monthly\ quickstep\ voucher\ benefit\ package|monthly\ quickstep\ voucher\ benefits\ package|annual\ quickstep\ voucher\ benefit\ package|quarterly\ quickstep\ voucher\ benefit\ package|weekly\ quickstep\ voucher\ benefit\ package|monthly\ quickstep\ voucher\ stipend\ benefit|quickstep\ voucher\ benefit\ entitlement|quickstep\ voucher\ benefits\ entitlement|quickstep\ voucher\ benefit\ offer|quickstep\ voucher\ benefits\ offer|quickstep\ voucher\ benefit\ perk|quickstep\ voucher\ benefits\ perk|quickstep\ voucher\ benefit\ available\ for\ staff|quickstep\ voucher\ benefit\ \(included\)|quickstep\ voucher\ benefits\ \(included\)|free\ quickstep\ voucher\ benefit\ for\ staff|free\ quickstep\ voucher\ benefits\ for\ staff|free\ quickstep\ voucher\ benefit\ for\ employees|free\ quickstep\ voucher\ benefits\ for\ employees|free\ quickstep\ voucher\ benefit\ for\ team|free\ quickstep\ voucher\ benefit\ for\ all\ staff|free\ quickstep\ voucher\ benefit\ for\ our\ staff|free\ quickstep\ voucher\ benefit\ for\ our\ team|our\ quickstep\ voucher\ benefit\ program|our\ quickstep\ voucher\ benefits\ program|our\ quickstep\ voucher\ benefit\ plan|our\ quickstep\ voucher\ benefits\ plan|our\ quickstep\ voucher\ benefit\ package|our\ quickstep\ voucher\ benefits\ package|your\ quickstep\ voucher\ benefit\ program|your\ quickstep\ voucher\ benefit\ plan|quickstep\ voucher\ benefit\ for\ remote\ staff|quickstep\ voucher\ benefits\ for\ remote\ staff|quickstep\ voucher\ benefit\ for\ remote\ employees|quickstep\ voucher\ benefits\ for\ remote\ employees|quickstep\ voucher\ benefit\ for\ remote\ team|quickstep\ voucher\ benefit\ for\ remote\ workers|quickstep\ voucher\ benefit\ for\ remote\ team\ members|remote\ quickstep\ voucher\ benefit|remote\ quickstep\ voucher\ benefits|remote\ quickstep\ voucher\ benefit\ program|quickstep\ voucher\ benefit\ for\ hybrid\ staff|quickstep\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\ for\ on\-site\ staff|staff\ quickstep\ voucher\ benefit|staff\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ schemes|quickstep\ voucher\ benefits\ schemes|quickstep\ voucher\ benefit\ of\ \$50|quickstep\ voucher\ benefits\ of\ \$50|quickstep\ voucher\ benefit\ of\ \$25|quickstep\ voucher\ benefit\ of\ \$200|monthly\ free\ quickstep\ voucher\ benefits|free\ monthly\ quickstep\ voucher\ benefit\ program|with\ quickstep\ voucher\ benefits|with\ the\ quickstep\ voucher\ benefit|with\ the\ quickstep\ voucher\ benefits|our\ quickstep\ voucher\ benefit\ for\ staff|our\ quickstep\ voucher\ benefits\ for\ staff|our\ quickstep\ voucher\ benefit\ for\ employees|our\ quickstep\ voucher\ benefit\ for\ team|your\ quickstep\ voucher\ benefit\ for\ staff|quickstep\ voucher\ benefits\ provided|quickstep\ voucher\ benefit\ provided\ for\ staff|weekly\ quickstep\ voucher\ benefit\ program|weekly\ quickstep\ voucher\ benefits\ program|weekly\ quickstep\ voucher\ benefit\ plan|daily\ quickstep\ voucher\ benefit\ program|quickstep\ voucher\ benefit\ for\ part\-timers|quickstep\ voucher\ benefits\ for\ part\-timers|quickstep\ voucher\ benefit\ for\ part\-time\ staff|quickstep\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ quickstep\ voucher\ benefit|complimentary\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ for\ vendors|quickstep\ voucher\ benefits\ for\ vendors|quickstep\ voucher\ benefit\ onsite|quickstep\ voucher\ benefits\ onsite|quickstep\ voucher\ benefit\ on\-site|quickstep\ voucher\ benefit\ for\ seasonal\ staff|quickstep\ voucher\ benefits\ for\ seasonal\ staff|quickstep\ voucher\ benefit\ for\ temporary\ staff|quickstep\ voucher\ benefits\ for\ temporary\ staff|quickstep\ voucher\ benefit\ for\ contract\ staff|quickstep\ voucher\ benefits\ for\ contract\ staff|quickstep\ voucher\ benefits\ for\ on\-site\ staff|quickstep\ voucher\ benefits\ for\ on\-site\ employees|quickstep\ voucher\ benefits\ for\ hybrid\ staff|quickstep\ voucher\ benefits\ for\ hybrid\ employees|quickstep\ voucher\ benefit\ for\ hybrid\ team|quickstep\ voucher\ benefits\ for\ hybrid\ team|quickstep\ voucher\ benefits\ for\ remote\ workers|quickstep\ voucher\ benefit\ for\ on\-site\ team|quickstep\ voucher\ benefits\ for\ on\-site\ team|quickstep\ voucher\ benefit\ for\ on\-site\ workers|quickstep\ voucher\ benefits\ for\ on\-site\ workers|quickstep\ voucher\ benefit\ included\ for\ everyone|quickstep\ voucher\ benefits\ included\ for\ everyone|quickstep\ voucher\ benefit\ \(free\)|quickstep\ voucher\ benefits\ \(free\)|quickstep\ voucher\ benefit\ for\ seasonal\ employees|quickstep\ voucher\ benefit\ for\ temporary\ employees|seasonal\ quickstep\ voucher\ benefit|temporary\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\ for\ seasonal\ workers|quickstep\ voucher\ benefits\ for\ seasonal\ workers|quickstep\ voucher\ benefit\ for\ contract\ workers|quickstep\ voucher\ benefits\ for\ contract\ workers|quickstep\ voucher\ benefit\ for\ hybrid\ workers|quickstep\ voucher\ benefits\ for\ hybrid\ workers|quickstep\ voucher\ benefit\ for\ all\ workers|quickstep\ voucher\ benefits\ for\ all\ workers|quickstep\ voucher\ benefit\ options|quickstep\ voucher\ benefits\ options|quickstep\ voucher\ benefit\ option|quickstep\ voucher\ benefit\ for\ volunteers|quickstep\ voucher\ benefits\ for\ volunteers|quickstep\ voucher\ benefits\?|quickstep\ voucher\ benefits:|quickstep\ voucher\ benefits\.|quickstep\ voucher\ benefits!|quickstep\ voucher\ benefits\)|quickstep\ voucher\ benefit\ included\ for\ all|employees\ quickstep\ voucher\ benefit|employees\ quickstep\ voucher\ benefits|a\ quickstep\ voucher\ benefit\ for\ employees|a\ quickstep\ voucher\ benefit\ for\ staff|the\ quickstep\ voucher\ benefit\ for\ employees|the\ quickstep\ voucher\ benefit\ for\ staff|quickstep\ voucher\ benefit\ for\ the\ whole\ team|quickstep\ voucher\ benefits\ for\ the\ whole\ team|quickstep\ voucher\ benefit\ for\ everybody|quickstep\ voucher\ benefits\ for\ everybody|paid\ quickstep\ voucher\ benefit|paid\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ reimbursement|quickstep\ voucher\ benefits\ reimbursement|quickstep\ voucher\ benefit\ for\ new\ staff|quickstep\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ quickstep\ voucher\ benefit|includes\ generous\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\ for\ new\ employees|quickstep\ voucher\ benefits\ for\ new\ employees|quickstep\ voucher\ benefit\ for\ all|quickstep\ voucher\ benefits\ for\ all|quickstep\ voucher\ benefit\ for\ the\ staff|quickstep\ voucher\ benefits\ for\ the\ staff|quickstep\ voucher\ benefit\ for\ the\ employees|quickstep\ voucher\ benefits\ for\ the\ employees|quickstep\ voucher\ benefit\ for\ people|quickstep\ voucher\ benefits\ for\ people|quickstep\ voucher\ benefit\ for\ the\ office|quickstep\ voucher\ benefits\ for\ the\ office|offers\ quickstep\ voucher\ benefit|offers\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ at\ no\ cost|quickstep\ voucher\ benefits\ at\ no\ cost|quickstep\ voucher\ benefit\ annually|quickstep\ voucher\ benefits\ annually|quickstep\ voucher\ benefit\ yearly|quickstep\ voucher\ benefits\ yearly|quickstep\ voucher\ benefit\ for\ staff\ members|quickstep\ voucher\ benefits\ for\ staff\ members|quickstep\ voucher\ benefit\ of\ \$75|quickstep\ voucher\ benefit\ of\ \$150|quickstep\ voucher\ benefit\ of\ \$1000|yearly\ quickstep\ voucher\ benefit|yearly\ quickstep\ voucher\ benefits|we\ offer\ a\ quickstep\ voucher\ benefit|we\ offer\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\ applies|quickstep\ voucher\ benefits\ apply|quickstep\ voucher\ benefit\ eligibility|quickstep\ voucher\ benefits\ eligibility|quickstep\ voucher\ benefit\ for\ freelancers|quickstep\ voucher\ benefits\ for\ freelancers|quickstep\ voucher\ benefit\ for\ gig\ workers|quickstep\ voucher\ benefit\ for\ shift\ workers|quickstep\ voucher\ benefit\ for\ night\ staff|quickstep\ voucher\ benefit\ for\ weekend\ staff|quickstep\ voucher\ benefit\ for\ hourly\ staff|quickstep\ voucher\ benefit\ for\ managers|quickstep\ voucher\ benefit\ for\ directors|quickstep\ voucher\ benefit\ for\ drivers|quickstep\ voucher\ benefit\ for\ nurses|quickstep\ voucher\ benefit\ for\ trainees|quickstep\ voucher\ benefit\ for\ part\-time\ workers|quickstep\ voucher\ benefits\ for\ part\-time\ workers|quickstep\ voucher\ benefit\ for\ full\-time\ workers|quickstep\ voucher\ benefits\ for\ full\-time\ workers|quickstep\ voucher\ benefit\ for\ our\ contractors|quickstep\ voucher\ benefits\ for\ our\ contractors|quickstep\ voucher\ benefit\ of\ \$250|quickstep\ voucher\ benefit\ of\ \$300|quickstep\ voucher\ benefit\ worth\ \$100|quickstep\ voucher\ benefit\ worth\ \$500|quickstep\ voucher\ benefit\ up\ to\ \$100|quickstep\ voucher\ benefits\ up\ to\ \$100|quickstep\ voucher\ benefit\ \(monthly\)|quickstep\ voucher\ benefits\ \(monthly\)|quickstep\ voucher\ benefit\ \(remote\)|quickstep\ voucher\ benefit\ \(for\ employees\)|quickstep\ voucher\ benefit\ subsidy|quickstep\ voucher\ benefit\ discount|quickstep\ voucher\ benefit\ voucher|subsidized\ quickstep\ voucher\ benefit|subsidized\ quickstep\ voucher\ benefits|company\ quickstep\ voucher\ benefit|company\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ –\ program|quickstep\ voucher\ benefit\ –\ included|quickstep\ voucher\ benefit!!|quickstep\ voucher\ benefits!!|quickstep\ voucher\ benefit!\?|quickstep\ voucher\ benefit\ for\ students|quickstep\ voucher\ benefits\ for\ students|quickstep\ voucher\ benefit\ for\ learners|quickstep\ voucher\ benefits\ for\ learners|quickstep\ voucher\ benefit\ for\ pupils|quickstep\ voucher\ benefit\ for\ teachers|quickstep\ voucher\ benefit\ for\ parents|quickstep\ voucher\ benefit\ for\ graduates|quickstep\ voucher\ benefit\ for\ alumni|quickstep\ voucher\ benefit\ for\ a\ student|student\ quickstep\ voucher\ benefit|student\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ credit|quickstep\ voucher\ benefits\ credit|quickstep\ voucher\ benefit\ credits|quickstep\ voucher\ benefit\ worth\ \$250|quickstep\ voucher\ benefits\ worth\ \$250|quickstep\ voucher\ benefit\ worth\ \$50|quickstep\ voucher\ benefit\ worth\ \$200|quickstep\ voucher\ benefit\ worth\ \$75|quickstep\ voucher\ benefit\ worth\ \$150|quickstep\ voucher\ benefit\ of\ \$500|quickstep\ voucher\ benefits\ of\ \$500|quickstep\ voucher\ benefit\ up\ to\ \$250|quickstep\ voucher\ benefits\ up\ to\ \$250|quickstep\ voucher\ benefit\ allowance|quickstep\ voucher\ benefits\ allowance|quickstep\ voucher\ benefit\ cashback|quickstep\ voucher\ benefit\ rebate|quickstep\ voucher\ benefit\ refund|quickstep\ voucher\ benefit\-programs|quickstep\ voucher\ benefits\-programs|quickstep\ voucher\ benefit\-plans|quickstep\ voucher\ benefit\-packages|quickstep\ voucher\ benefit–program|quickstep\ voucher\ benefit–programs|quickstep\ voucher\ benefit–plan|quickstep\ voucher\ benefit–plans|quickstep\ voucher\ benefit–package|quickstep\ voucher\ benefit–packages|quickstep\ voucher\ benefits–program|quickstep\ voucher\ benefits–programs|quickstep\ voucher\ benefit—program|quickstep\ voucher\ benefit—programs|quickstep\ voucher\ benefit—plan|quickstep\ voucher\ benefit—package|quickstep\ voucher\ benefit\ \(staff\)|quickstep\ voucher\ benefits\ \(staff\)|quickstep\ voucher\ benefit\ \(employees\)|quickstep\ voucher\ benefit\ \(team\)|quickstep\ voucher\ benefit\ \(all\ staff\)|quickstep\ voucher\ benefit\ \(everyone\)|quickstep\ voucher\ benefit\ \(for\ staff\)|no\ quickstep\ voucher\ benefit|no\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ policy|quickstep\ voucher\ benefits\ policy|quickstep\ voucher\ benefit\ policies|quickstep\ voucher\ benefits\ for\ colleagues|quickstep\ voucher\ benefits–plan|quickstep\ voucher\ benefits–plans|quickstep\ voucher\ benefits–package|quickstep\ voucher\ benefits–packages|quickstep\ voucher\ benefits—program|quickstep\ voucher\ benefits—programs|quickstep\ voucher\ benefits—plan|quickstep\ voucher\ benefits—plans|quickstep\ voucher\ benefits—package|quickstep\ voucher\ benefits—packages|quickstep\ voucher\ benefit—plans|quickstep\ voucher\ benefit—packages|quickstep\ voucher\ benefit\-perk|quickstep\ voucher\ benefit\-perks|quickstep\ voucher\ benefits\-perk|quickstep\ voucher\ benefit\-scheme|quickstep\ voucher\ benefit\-schemes|quickstep\ voucher\ benefit\-option|quickstep\ voucher\ benefit\-options|quickstep\ voucher\ benefit\-policy|quickstep\ voucher\ benefit\-policies|quickstep\ voucher\ benefit\-entitlement|quickstep\ voucher\ benefit\-reimbursement|quickstep\ voucher\ benefit\-stipend|quickstep\ voucher\ benefit\-allowance|a\ quickstep\ voucher\ benefit\ plan|a\ quickstep\ voucher\ benefit\ plans|a\ quickstep\ voucher\ benefit\ package|a\ quickstep\ voucher\ benefit\ packages|a\ quickstep\ voucher\ benefits\ plan|a\ quickstep\ voucher\ benefits\ package|a\ quickstep\ voucher\ benefit\ perk|a\ quickstep\ voucher\ benefit\ scheme|a\ quickstep\ voucher\ benefit\ policy|the\ quickstep\ voucher\ benefit\ plan|the\ quickstep\ voucher\ benefit\ package|the\ quickstep\ voucher\ benefits\ plan|the\ quickstep\ voucher\ benefits\ package|the\ quickstep\ voucher\ benefit\ perk|the\ quickstep\ voucher\ benefit\ scheme|quickstep\ voucher\ benefit\ today|quickstep\ voucher\ benefits\ today|quickstep\ voucher\ benefit\ now|quickstep\ voucher\ benefits\ now|quickstep\ voucher\ benefit\ plan\ today|quickstep\ voucher\ benefit\ program\ today|quickstep\ voucher\ benefit\ of\ \$400|quickstep\ voucher\ benefits\ of\ \$400|quickstep\ voucher\ benefit\ worth\ \$400|quickstep\ voucher\ benefits\ worth\ \$400|quickstep\ voucher\ benefit\ up\ to\ \$400|quickstep\ voucher\ benefits\ up\ to\ \$400|quickstep\ voucher\ benefit\ of\ \$600|quickstep\ voucher\ benefits\ of\ \$600|quickstep\ voucher\ benefit\ worth\ \$600|quickstep\ voucher\ benefits\ worth\ \$600|quickstep\ voucher\ benefit\ up\ to\ \$600|quickstep\ voucher\ benefits\ up\ to\ \$600|quickstep\ voucher\ benefit\ of\ \$800|quickstep\ voucher\ benefits\ of\ \$800|quickstep\ voucher\ benefit\ worth\ \$800|quickstep\ voucher\ benefits\ worth\ \$800|quickstep\ voucher\ benefit\ up\ to\ \$800|quickstep\ voucher\ benefits\ up\ to\ \$800|quickstep\ voucher\ benefit\ for\ dads|quickstep\ voucher\ benefits\ for\ dads|quickstep\ voucher\ benefit\ for\ fathers|quickstep\ voucher\ benefits\ for\ fathers|quickstep\ voucher\ benefits\ for\ parents|quickstep\ voucher\ benefit\ for\ crew|quickstep\ voucher\ benefits\ for\ crew|quickstep\ voucher\ benefit\ for\ aides|quickstep\ voucher\ benefits\ for\ aides|quickstep\ voucher\ benefit\ for\ temps|quickstep\ voucher\ benefits\ for\ temps|quickstep\ voucher\ benefit\ for\ helpers|quickstep\ voucher\ benefits\ for\ helpers|quickstep\ voucher\ benefit\ for\ apprentices|quickstep\ voucher\ benefits\ for\ apprentices|quickstep\ voucher\ benefit\ for\ applicants|quickstep\ voucher\ benefits\ for\ applicants|quickstep\ voucher\ benefit\ for\ candidates|quickstep\ voucher\ benefits\ for\ candidates|quickstep\ voucher\ benefit\ for\ executives|quickstep\ voucher\ benefits\ for\ executives|quickstep\ voucher\ benefit\ bonus|quickstep\ voucher\ benefits\ bonus|quickstep\ voucher\ benefit\ grant|quickstep\ voucher\ benefits\ grant|quickstep\ voucher\ benefit\ points|quickstep\ voucher\ benefits\ points|quickstep\ voucher\ benefit\ reward|quickstep\ voucher\ benefits\ reward|quickstep\ voucher\ benefit\ coverage|quickstep\ voucher\ benefits\ coverage|quickstep\ voucher\ benefit\ fund|quickstep\ voucher\ benefits\ fund|quickstep\ voucher\ benefit\ support|quickstep\ voucher\ benefits\ support|additional\ quickstep\ voucher\ benefit|additional\ quickstep\ voucher\ benefits|extra\ quickstep\ voucher\ benefit|extra\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ \$400|quickstep\ voucher\ benefits\ \$400|quickstep\ voucher\ benefit\ \$600|quickstep\ voucher\ benefits\ \$600|quickstep\ voucher\ benefit\ \$800|quickstep\ voucher\ benefits\ \$800|quickstep\ voucher\ benefit\ \$900|quickstep\ voucher\ benefits\ \$900|quickstep\ voucher\ benefit\ of\ \$900|quickstep\ voucher\ benefits\ of\ \$900|quickstep\ voucher\ benefit\ worth\ \$900|quickstep\ voucher\ benefits\ worth\ \$900|quickstep\ voucher\ benefit\ up\ to\ \$900|quickstep\ voucher\ benefits\ up\ to\ \$900|quickstep\ voucher\ benefit\ for\ moms|quickstep\ voucher\ benefits\ for\ moms|quickstep\ voucher\ benefit\ for\ mothers|quickstep\ voucher\ benefits\ for\ mothers|quickstep\ voucher\ benefit\ for\ kids|quickstep\ voucher\ benefits\ for\ kids|quickstep\ voucher\ benefit\ for\ children|quickstep\ voucher\ benefits\ for\ children|quickstep\ voucher\ benefit\ for\ seniors|quickstep\ voucher\ benefits\ for\ seniors|quickstep\ voucher\ benefit\ for\ retirees|quickstep\ voucher\ benefits\ for\ retirees|quickstep\ voucher\ benefit\ for\ veterans|quickstep\ voucher\ benefits\ for\ veterans|quickstep\ voucher\ benefit\ for\ spouses|quickstep\ voucher\ benefits\ for\ spouses|quickstep\ voucher\ benefit\ for\ partners|quickstep\ voucher\ benefits\ for\ partners|quickstep\ voucher\ benefit\ for\ families|quickstep\ voucher\ benefits\ for\ families|quickstep\ voucher\ benefit\ for\ dependents|quickstep\ voucher\ benefits\ for\ dependents|quickstep\ voucher\ benefit\ card|quickstep\ voucher\ benefits\ card|quickstep\ voucher\ benefit\ pass|quickstep\ voucher\ benefits\ pass|quickstep\ voucher\ benefit\ access|quickstep\ voucher\ benefits\ access|quickstep\ voucher\ benefit\ entry|quickstep\ voucher\ benefits\ entry|quickstep\ voucher\ benefit\ \$1000|quickstep\ voucher\ benefits\ \$1000|quickstep\ voucher\ benefit\ worth\ \$1000|quickstep\ voucher\ benefits\ worth\ \$1000|quickstep\ voucher\ benefit\ up\ to\ \$1000|quickstep\ voucher\ benefits\ up\ to\ \$1000|quickstep\ voucher\ benefit\ \$125|quickstep\ voucher\ benefits\ \$125|quickstep\ voucher\ benefit\ \$175|quickstep\ voucher\ benefits\ \$175|quickstep\ voucher\ benefit\ for\ grandparents|quickstep\ voucher\ benefits\ for\ grandparents|quickstep\ voucher\ benefit\ for\ toddlers|quickstep\ voucher\ benefits\ for\ toddlers|quickstep\ voucher\ benefit\ for\ infants|quickstep\ voucher\ benefits\ for\ infants|quickstep\ voucher\ benefit\ for\ babies|quickstep\ voucher\ benefits\ for\ babies|quickstep\ voucher\ benefit\ for\ teens|quickstep\ voucher\ benefits\ for\ teens|quickstep\ voucher\ benefit\ for\ teenagers|quickstep\ voucher\ benefits\ for\ teenagers|quickstep\ voucher\ benefit\ for\ adults|quickstep\ voucher\ benefits\ for\ adults|quickstep\ voucher\ benefit\ for\ women|quickstep\ voucher\ benefits\ for\ women|quickstep\ voucher\ benefit\ for\ men|quickstep\ voucher\ benefits\ for\ men|quickstep\ voucher\ benefit\ for\ girls|quickstep\ voucher\ benefits\ for\ girls|quickstep\ voucher\ benefit\ for\ boys|quickstep\ voucher\ benefits\ for\ boys|quickstep\ voucher\ benefit\ ticket|quickstep\ voucher\ benefits\ ticket|quickstep\ voucher\ benefits\ voucher|quickstep\ voucher\ benefit\ membership|quickstep\ voucher\ benefits\ membership|quickstep\ voucher\ benefit\ subscription|quickstep\ voucher\ benefits\ subscription|quickstep\ voucher\ benefit\ \$1500|quickstep\ voucher\ benefits\ \$1500|quickstep\ voucher\ benefit\ worth\ \$1500|quickstep\ voucher\ benefits\ worth\ \$1500|quickstep\ voucher\ benefit\ up\ to\ \$1500|quickstep\ voucher\ benefits\ up\ to\ \$1500|quickstep\ voucher\ benefit\ \$225|quickstep\ voucher\ benefits\ \$225|quickstep\ voucher\ benefit\ \$275|quickstep\ voucher\ benefits\ \$275|quickstep\ voucher\ benefit\ is\ included|quickstep\ voucher\ benefits\ are\ included|quickstep\ voucher\ benefit\ is\ provided|quickstep\ voucher\ benefits\ are\ provided|quickstep\ voucher\ benefit\ \-\ included|quickstep\ voucher\ benefits\ \-\ included|quickstep\ voucher\ benefit\ \-\ provided|quickstep\ voucher\ benefits\ \-\ provided|a\ monthly\ quickstep\ voucher\ benefit|a\ monthly\ quickstep\ voucher\ benefits|the\ monthly\ quickstep\ voucher\ benefit|quickstep\ voucher\ benefit\ per\ month|quickstep\ voucher\ benefits\ per\ month|quickstep\ voucher\ benefit\ per\ year|quickstep\ voucher\ benefits\ per\ year|quickstep\ voucher\ benefit\ \(worth\ \$100\)|quickstep\ voucher\ benefits\ \(worth\ \$100\)|quickstep\ voucher\ benefit\ \&\ more|quickstep\ voucher\ benefits\ \&\ more|quickstep\ voucher\ benefit\ from\ day\ one|quickstep\ voucher\ benefits\ from\ day\ one|quickstep\ voucher\ benefit\ for\ every\ employee|quickstep\ voucher\ benefits\ for\ every\ employee|quickstep\ voucher\ benefit\ for\ each\ employee|quickstep\ voucher\ benefits\ for\ each\ employee|quickstep\ voucher\ benefit\ for\ every\ worker|quickstep\ voucher\ benefits\ for\ every\ worker|quickstep\ voucher\ benefit\ for\ each\ worker|quickstep\ voucher\ benefits\ for\ each\ worker|quickstep\ voucher\ benefit\ for\ employee|quickstep\ voucher\ benefits\ for\ employee|quickstep\ voucher\ benefit\ for\ worker|quickstep\ voucher\ benefits\ for\ worker|quickstep\ voucher\ benefit\ for\ all\ the\ staff|quickstep\ voucher\ benefits\ for\ all\ the\ staff|quickstep\ voucher\ benefit\ for\ all\ the\ employees|quickstep\ voucher\ benefits\ for\ all\ the\ employees|quickstep\ voucher\ benefit\ perks|quickstep\ voucher\ benefits\ perks|quickstep\ voucher\ benefit\ weekly|quickstep\ voucher\ benefits\ weekly|quickstep\ voucher\ benefit\ \$700|quickstep\ voucher\ benefits\ \$700|quickstep\ voucher\ benefit\ \$500|quickstep\ voucher\ benefits\ \$500|quickstep\ voucher\ benefit\ worth\ \$950|quickstep\ voucher\ benefits\ worth\ \$950|quickstep\ voucher\ benefit\ worth\ \$700|quickstep\ voucher\ benefits\ worth\ \$700|quickstep\ voucher\ benefit\ up\ to\ \$700|quickstep\ voucher\ benefits\ up\ to\ \$700|quickstep\ voucher\ benefit\ for\ sons|quickstep\ voucher\ benefits\ for\ sons|quickstep\ voucher\ benefit\ for\ daughters|quickstep\ voucher\ benefits\ for\ daughters|quickstep\ voucher\ benefit\ for\ siblings|quickstep\ voucher\ benefits\ for\ siblings|quickstep\ voucher\ benefit\ for\ brothers|quickstep\ voucher\ benefits\ for\ brothers|quickstep\ voucher\ benefit\ for\ sisters|quickstep\ voucher\ benefits\ for\ sisters|quickstep\ voucher\ benefit\ for\ husbands|quickstep\ voucher\ benefits\ for\ husbands|quickstep\ voucher\ benefit\ for\ wives|quickstep\ voucher\ benefits\ for\ wives|quickstep\ voucher\ benefit\ for\ grandchildren|quickstep\ voucher\ benefits\ for\ grandchildren|quickstep\ voucher\ benefit\ for\ nieces|quickstep\ voucher\ benefits\ for\ nieces|quickstep\ voucher\ benefit\ for\ nephews|quickstep\ voucher\ benefits\ for\ nephews|quickstep\ voucher\ benefit\ for\ uncles|quickstep\ voucher\ benefits\ for\ uncles|quickstep\ voucher\ benefit\ for\ aunts|quickstep\ voucher\ benefits\ for\ aunts|quickstep\ voucher\ benefit\ for\ cousins|quickstep\ voucher\ benefits\ for\ cousins|quickstep\ voucher\ benefit\ wallet|quickstep\ voucher\ benefits\ wallet|quickstep\ voucher\ benefit\ gift|quickstep\ voucher\ benefits\ gift|quickstep\ voucher\ benefit\ coupon|quickstep\ voucher\ benefits\ coupon|quickstep\ voucher\ benefit\ deal|quickstep\ voucher\ benefits\ deal|quickstep\ voucher\ benefit\ credit\ card|quickstep\ voucher\ benefits\ credit\ card|quickstep\ voucher\ benefit\ gift\ card|quickstep\ voucher\ benefits\ gift\ card|quickstep\ voucher\ benefit\ \$2000|quickstep\ voucher\ benefits\ \$2000|quickstep\ voucher\ benefit\ worth\ \$2000|quickstep\ voucher\ benefits\ worth\ \$2000|quickstep\ voucher\ benefit\ up\ to\ \$2000|quickstep\ voucher\ benefits\ up\ to\ \$2000|quickstep\ voucher\ benefit\ \$325|quickstep\ voucher\ benefits\ \$325|quickstep\ voucher\ benefit\ \$375|quickstep\ voucher\ benefits\ \$375|quickstep\ voucher\ benefit…|quickstep\ voucher\ benefits…|quickstep\ voucher\ benefit\ …|quickstep\ voucher\ benefits\ …|quickstep\ voucher\ benefit\-|quickstep\ voucher\ benefits\-|quickstep\ voucher\ benefit\ \-|quickstep\ voucher\ benefits\ \-|quickstep\ voucher\ benefit–|quickstep\ voucher\ benefits–|quickstep\ voucher\ benefit—|quickstep\ voucher\ benefits—|quickstep\ voucher\ benefit\ wallet\ for\ employees|quickstep\ voucher\ benefits\ wallet\ for\ employees|quickstep\ voucher\ benefit\ wallet\ for\ staff|quickstep\ voucher\ benefits\ wallet\ for\ staff|quickstep\ voucher\ benefit\ for\ in\-laws|quickstep\ voucher\ benefits\ for\ in\-laws|quickstep\ voucher\ benefit\ for\ stepchildren|quickstep\ voucher\ benefits\ for\ stepchildren|quickstep\ voucher\ benefit\ for\ stepkids|quickstep\ voucher\ benefits\ for\ stepkids|quickstep\ voucher\ benefit\ for\ foster\ children|quickstep\ voucher\ benefits\ for\ foster\ children|quickstep\ voucher\ benefit\ for\ adopted\ children|quickstep\ voucher\ benefits\ for\ adopted\ children|quickstep\ voucher\ benefit\ for\ godchildren|quickstep\ voucher\ benefits\ for\ godchildren|quickstep\ voucher\ benefit\ for\ grandsons|quickstep\ voucher\ benefits\ for\ grandsons|quickstep\ voucher\ benefit\ for\ granddaughters|quickstep\ voucher\ benefits\ for\ granddaughters|quickstep\ voucher\ benefit\ for\ great\-grandchildren|quickstep\ voucher\ benefits\ for\ great\-grandchildren|quickstep\ voucher\ benefit\ for\ parents\-in\-law|quickstep\ voucher\ benefits\ for\ parents\-in\-law|quickstep\ voucher\ benefit\ for\ mothers\-in\-law|quickstep\ voucher\ benefits\ for\ mothers\-in\-law|quickstep\ voucher\ benefit\ for\ fathers\-in\-law|quickstep\ voucher\ benefits\ for\ fathers\-in\-law|quickstep\ voucher\ benefit\ for\ sisters\-in\-law|quickstep\ voucher\ benefits\ for\ sisters\-in\-law|quickstep\ voucher\ benefit\ for\ brothers\-in\-law|quickstep\ voucher\ benefits\ for\ brothers\-in\-law|quickstep\ voucher\ benefit\ check|quickstep\ voucher\ benefits\ check|quickstep\ voucher\ benefit\ payout|quickstep\ voucher\ benefits\ payout|quickstep\ voucher\ benefit\ app|quickstep\ voucher\ benefits\ app|quickstep\ voucher\ benefit\ portal|quickstep\ voucher\ benefits\ portal|quickstep\ voucher\ benefit\ account|quickstep\ voucher\ benefits\ account|quickstep\ voucher\ benefit\ balance|quickstep\ voucher\ benefits\ balance|quickstep\ voucher\ benefit\ \$2500|quickstep\ voucher\ benefits\ \$2500|quickstep\ voucher\ benefit\ worth\ \$2500|quickstep\ voucher\ benefits\ worth\ \$2500|quickstep\ voucher\ benefit\ up\ to\ \$2500|quickstep\ voucher\ benefits\ up\ to\ \$2500|quickstep\ voucher\ benefit\ \$100|quickstep\ voucher\ benefits\ \$100|quickstep\ voucher\ benefit\ \$425|quickstep\ voucher\ benefits\ \$425|quickstep\ voucher\ benefit\ \$475|quickstep\ voucher\ benefits\ \$475|quickstep\ voucher\ benefit\ each\ month|quickstep\ voucher\ benefits\ each\ month|quickstep\ voucher\ benefit\ every\ month|quickstep\ voucher\ benefits\ every\ month|quickstep\ voucher\ benefit\ each\ year|quickstep\ voucher\ benefits\ each\ year|quickstep\ voucher\ benefit\ every\ year|quickstep\ voucher\ benefits\ every\ year|quickstep\ voucher\ benefit\ each\ week|quickstep\ voucher\ benefits\ each\ week|quickstep\ voucher\ benefit\ every\ week|quickstep\ voucher\ benefits\ every\ week|quickstep\ voucher\ benefit\ each\ day|quickstep\ voucher\ benefits\ each\ day|quickstep\ voucher\ benefit\ every\ day|quickstep\ voucher\ benefits\ every\ day|quickstep\ voucher\ benefit\ per\ week|quickstep\ voucher\ benefits\ per\ week|quickstep\ voucher\ benefit\ per\ day|quickstep\ voucher\ benefits\ per\ day|quickstep\ voucher\ benefit;|quickstep\ voucher\ benefits;|quickstep\ voucher\ benefit,|quickstep\ voucher\ benefits,|quickstep\ voucher\ benefit\ check\ for\ employees|quickstep\ voucher\ benefits\ check\ for\ employees|quickstep\ voucher\ benefit\ account\ for\ staff|quickstep\ voucher\ benefits\ account\ for\ staff|free\ quickstep\ voucher\ benefits\ for\ all\ staff|free\ quickstep\ voucher\ benefit\ for\ all\ employees|free\ quickstep\ voucher\ benefits\ for\ all\ employees|free\ quickstep\ voucher\ benefits\ for\ team|free\ quickstep\ voucher\ benefit\ for\ volunteers|free\ quickstep\ voucher\ benefits\ for\ volunteers|free\ quickstep\ voucher\ benefit\ for\ workers|free\ quickstep\ voucher\ benefits\ for\ workers|free\ quickstep\ voucher\ benefit\ for\ everyone|free\ quickstep\ voucher\ benefits\ for\ everyone|free\ quickstep\ voucher\ benefit\ for\ team\ members|free\ quickstep\ voucher\ benefits\ for\ team\ members|free\ quickstep\ voucher\ benefit\ for\ colleagues|free\ quickstep\ voucher\ benefits\ for\ colleagues|includes\ quickstep\ voucher\ benefit\ for\ staff|includes\ quickstep\ voucher\ benefits\ for\ staff|includes\ quickstep\ voucher\ benefit\ for\ employees|includes\ quickstep\ voucher\ benefits\ for\ employees|includes\ quickstep\ voucher\ benefit\ for\ all\ staff|includes\ quickstep\ voucher\ benefits\ for\ all\ staff|includes\ quickstep\ voucher\ benefit\ for\ all\ employees|includes\ quickstep\ voucher\ benefits\ for\ all\ employees|includes\ quickstep\ voucher\ benefit\ for\ team|includes\ quickstep\ voucher\ benefits\ for\ team|includes\ quickstep\ voucher\ benefit\ for\ volunteers|includes\ quickstep\ voucher\ benefits\ for\ volunteers|includes\ quickstep\ voucher\ benefit\ for\ workers|includes\ quickstep\ voucher\ benefits\ for\ workers|includes\ quickstep\ voucher\ benefit\ for\ everyone|includes\ quickstep\ voucher\ benefits\ for\ everyone|includes\ quickstep\ voucher\ benefit\ for\ team\ members|includes\ quickstep\ voucher\ benefits\ for\ team\ members|includes\ quickstep\ voucher\ benefit\ for\ colleagues|includes\ quickstep\ voucher\ benefits\ for\ colleagues|with\ quickstep\ voucher\ benefit\ for\ staff|with\ quickstep\ voucher\ benefits\ for\ staff|with\ quickstep\ voucher\ benefit\ for\ employees|with\ quickstep\ voucher\ benefits\ for\ employees|with\ quickstep\ voucher\ benefit\ for\ all\ staff|with\ quickstep\ voucher\ benefits\ for\ all\ staff|with\ quickstep\ voucher\ benefit\ for\ all\ employees|with\ quickstep\ voucher\ benefits\ for\ all\ employees|with\ quickstep\ voucher\ benefit\ for\ team|with\ quickstep\ voucher\ benefits\ for\ team|with\ quickstep\ voucher\ benefit\ for\ volunteers|with\ quickstep\ voucher\ benefits\ for\ volunteers|with\ quickstep\ voucher\ benefit\ for\ workers|with\ quickstep\ voucher\ benefits\ for\ workers|with\ quickstep\ voucher\ benefit\ for\ everyone|with\ quickstep\ voucher\ benefits\ for\ everyone|with\ quickstep\ voucher\ benefit\ for\ team\ members|with\ quickstep\ voucher\ benefits\ for\ team\ members|with\ quickstep\ voucher\ benefit\ for\ colleagues|with\ quickstep\ voucher\ benefits\ for\ colleagues|our\ quickstep\ voucher\ benefits\ for\ employees|our\ quickstep\ voucher\ benefit\ for\ all\ staff|our\ quickstep\ voucher\ benefits\ for\ all\ staff|our\ quickstep\ voucher\ benefit\ for\ all\ employees|our\ quickstep\ voucher\ benefits\ for\ all\ employees|our\ quickstep\ voucher\ benefits\ for\ team|our\ quickstep\ voucher\ benefit\ for\ volunteers|our\ quickstep\ voucher\ benefits\ for\ volunteers|our\ quickstep\ voucher\ benefit\ for\ workers|our\ quickstep\ voucher\ benefits\ for\ workers|our\ quickstep\ voucher\ benefit\ for\ everyone|our\ quickstep\ voucher\ benefits\ for\ everyone|our\ quickstep\ voucher\ benefit\ for\ team\ members|our\ quickstep\ voucher\ benefits\ for\ team\ members|our\ quickstep\ voucher\ benefit\ for\ colleagues|our\ quickstep\ voucher\ benefits\ for\ colleagues|your\ quickstep\ voucher\ benefits\ for\ staff|your\ quickstep\ voucher\ benefit\ for\ employees|your\ quickstep\ voucher\ benefits\ for\ employees|your\ quickstep\ voucher\ benefit\ for\ all\ staff|your\ quickstep\ voucher\ benefits\ for\ all\ staff|your\ quickstep\ voucher\ benefit\ for\ all\ employees|your\ quickstep\ voucher\ benefits\ for\ all\ employees|your\ quickstep\ voucher\ benefit\ for\ team|your\ quickstep\ voucher\ benefits\ for\ team|your\ quickstep\ voucher\ benefit\ for\ volunteers|your\ quickstep\ voucher\ benefits\ for\ volunteers|your\ quickstep\ voucher\ benefit\ for\ workers|your\ quickstep\ voucher\ benefits\ for\ workers|your\ quickstep\ voucher\ benefit\ for\ everyone|your\ quickstep\ voucher\ benefits\ for\ everyone|your\ quickstep\ voucher\ benefit\ for\ team\ members|your\ quickstep\ voucher\ benefits\ for\ team\ members|your\ quickstep\ voucher\ benefit\ for\ colleagues|your\ quickstep\ voucher\ benefits\ for\ colleagues|quickstep\ voucher\ benefit\ for\ widows|quickstep\ voucher\ benefits\ for\ widows|quickstep\ voucher\ benefit\ for\ widowers|quickstep\ voucher\ benefits\ for\ widowers|quickstep\ voucher\ benefit\ for\ orphans|quickstep\ voucher\ benefits\ for\ orphans|quickstep\ voucher\ benefit\ for\ foster\ parents|quickstep\ voucher\ benefits\ for\ foster\ parents|quickstep\ voucher\ benefit\ for\ single\ parents|quickstep\ voucher\ benefits\ for\ single\ parents|quickstep\ voucher\ benefit\ for\ new\ parents|quickstep\ voucher\ benefits\ for\ new\ parents|quickstep\ voucher\ benefit\ for\ expecting\ mothers|quickstep\ voucher\ benefits\ for\ expecting\ mothers|quickstep\ voucher\ benefit\ for\ pregnant\ women|quickstep\ voucher\ benefits\ for\ pregnant\ women|quickstep\ voucher\ benefit\ helpline|quickstep\ voucher\ benefits\ helpline|quickstep\ voucher\ benefit\ hotline|quickstep\ voucher\ benefits\ hotline|quickstep\ voucher\ benefit\ center|quickstep\ voucher\ benefits\ center|quickstep\ voucher\ benefit\ centre|quickstep\ voucher\ benefits\ centre|quickstep\ voucher\ benefit\ office|quickstep\ voucher\ benefits\ office|quickstep\ voucher\ benefit\ desk|quickstep\ voucher\ benefits\ desk|quickstep\ voucher\ benefit\ line|quickstep\ voucher\ benefits\ line|quickstep\ voucher\ benefit\ \$3000|quickstep\ voucher\ benefits\ \$3000|quickstep\ voucher\ benefit\ worth\ \$3000|quickstep\ voucher\ benefits\ worth\ \$3000|quickstep\ voucher\ benefit\ up\ to\ \$3000|quickstep\ voucher\ benefits\ up\ to\ \$3000|quickstep\ voucher\ benefit\ \$525|quickstep\ voucher\ benefits\ \$525|quickstep\ voucher\ benefit\ \$575|quickstep\ voucher\ benefits\ \$575|quickstep\ voucher\ benefit\ twice\ a\ month|quickstep\ voucher\ benefits\ twice\ a\ month|quickstep\ voucher\ benefit\ twice\ a\ year|quickstep\ voucher\ benefits\ twice\ a\ year|quickstep\ voucher\ benefit\ once\ a\ month|quickstep\ voucher\ benefits\ once\ a\ month|quickstep\ voucher\ benefit\ once\ a\ year|quickstep\ voucher\ benefits\ once\ a\ year|quickstep\ voucher\ benefit\.\.|quickstep\ voucher\ benefits\.\.|free\ quickstep\-voucher\ benefit|free\ quickstep\-voucher\ benefits|includes\ quickstep\-voucher\ benefit|includes\ quickstep\-voucher\ benefits|with\ quickstep\-voucher\ benefit|with\ quickstep\-voucher\ benefits|our\ quickstep\-voucher\ benefit|our\ quickstep\-voucher\ benefits|your\ quickstep\-voucher\ benefit|your\ quickstep\-voucher\ benefits|a\ quickstep\-voucher\ benefits|the\ quickstep\-voucher\ benefit|monthly\ quickstep\-voucher\ benefit|monthly\ quickstep\-voucher\ benefits|annual\ quickstep\-voucher\ benefit|annual\ quickstep\-voucher\ benefits|generous\ quickstep\-voucher\ benefit|generous\ quickstep\-voucher\ benefits|paid\ quickstep\-voucher\ benefit|paid\ quickstep\-voucher\ benefits|quickstep\-voucher\ benefits\ for\ employees|quickstep\-voucher\ benefits\ for\ all\ staff|quickstep\-voucher\ benefits\ for\ all\ employees|quickstep\-voucher\ benefits\ for\ team|quickstep\-voucher\ benefit\ for\ volunteers|quickstep\-voucher\ benefits\ for\ volunteers|quickstep\-voucher\ benefit\ for\ workers|quickstep\-voucher\ benefits\ for\ workers|quickstep\-voucher\ benefit\ for\ everyone|quickstep\-voucher\ benefits\ for\ everyone|quickstep\-voucher\ benefit\ for\ team\ members|quickstep\-voucher\ benefits\ for\ team\ members|quickstep\-voucher\ benefit\ for\ colleagues|quickstep\-voucher\ benefits\ for\ colleagues|quickstep\-voucher\ benefit\ for\ contractors|quickstep\-voucher\ benefits\ for\ contractors|quickstep\-voucher\ benefit\ for\ interns|quickstep\-voucher\ benefits\ for\ interns|quickstep\-voucher\ benefit\ package|quickstep\-voucher\ benefits\ package|quickstep\-voucher\ benefit\ scheme|quickstep\-voucher\ benefits\ scheme|quickstep\-voucher\ benefit\ policy|quickstep\-voucher\ benefits\ policy|quickstep\-voucher\ benefit\ perk|quickstep\-voucher\ benefits\ perk|quickstep\-voucher\ benefit\ options|quickstep\-voucher\ benefits\ options|quickstep\ voucher\ benefit\ \$3500|quickstep\ voucher\ benefits\ \$3500|quickstep\ voucher\ benefit\ worth\ \$3500|quickstep\ voucher\ benefits\ worth\ \$3500|quickstep\ voucher\ benefit\ up\ to\ \$3500|quickstep\ voucher\ benefits\ up\ to\ \$3500|quickstep\ voucher\ benefit\ \$625|quickstep\ voucher\ benefits\ \$625|quickstep\ voucher\ benefit\ \$675|quickstep\ voucher\ benefits\ \$675|quickstep\ voucher\ benefit\ for\ stepparents|quickstep\ voucher\ benefits\ for\ stepparents|quickstep\ voucher\ benefit\ for\ stepmothers|quickstep\ voucher\ benefits\ for\ stepmothers|quickstep\ voucher\ benefit\ for\ stepfathers|quickstep\ voucher\ benefits\ for\ stepfathers|quickstep\ voucher\ benefit\ for\ godparents|quickstep\ voucher\ benefits\ for\ godparents|quickstep\ voucher\ benefit\ for\ godmothers|quickstep\ voucher\ benefits\ for\ godmothers|quickstep\ voucher\ benefit\ for\ godfathers|quickstep\ voucher\ benefits\ for\ godfathers|quickstep\ voucher\ benefit\ for\ boyfriends|quickstep\ voucher\ benefits\ for\ boyfriends|quickstep\ voucher\ benefit\ for\ girlfriends|quickstep\ voucher\ benefits\ for\ girlfriends|quickstep\ voucher\ benefit\ marketplace|quickstep\ voucher\ benefits\ marketplace|quickstep\ voucher\ benefit\ store|quickstep\ voucher\ benefits\ store|quickstep\ voucher\ benefit\ shop|quickstep\ voucher\ benefits\ shop|quickstep\ voucher\ benefit\ catalog|quickstep\ voucher\ benefits\ catalog|quickstep\ voucher\ benefit\ catalogue|quickstep\ voucher\ benefits\ catalogue|quickstep\ voucher\ benefit\ directory|quickstep\ voucher\ benefits\ directory|quickstep\ voucher\ benefit\ guide|quickstep\ voucher\ benefits\ guide|quickstep\ voucher\ benefit\ handbook|quickstep\ voucher\ benefits\ handbook|quickstep\ voucher\ benefit\ every\ other\ month|quickstep\ voucher\ benefits\ every\ other\ month|quickstep\ voucher\ benefit\ every\ other\ year|quickstep\ voucher\ benefits\ every\ other\ year|quickstep\ voucher\ benefit\ every\ other\ week|quickstep\ voucher\ benefits\ every\ other\ week|quickstep\ voucher\ benefit\ twice\ weekly|quickstep\ voucher\ benefits\ twice\ weekly|quickstep\ voucher\ benefit\ twice\ monthly|quickstep\ voucher\ benefits\ twice\ monthly|quickstep\ voucher\ benefit\ twice\ yearly|quickstep\ voucher\ benefits\ twice\ yearly|quickstep\ voucher\ benefit\ once\ weekly|quickstep\ voucher\ benefits\ once\ weekly|quickstep\ voucher\ benefits\.\.\.|"quickstep\ voucher\ benefit"|"quickstep\ voucher\ benefits"|'quickstep\ voucher\ benefit'|'quickstep\ voucher\ benefits'|“quickstep\ voucher\ benefit”|“quickstep\ voucher\ benefits”|‘quickstep\ voucher\ benefit’|‘quickstep\ voucher\ benefits’|\[quickstep\ voucher\ benefit\]|\[quickstep\ voucher\ benefits\]|\{quickstep\ voucher\ benefit\}|\{quickstep\ voucher\ benefits\}|«quickstep\ voucher\ benefit»|«quickstep\ voucher\ benefits»|\(quickstep\ voucher\ benefit|\(quickstep\ voucher\ benefits|\[quickstep\ voucher\ benefit|\[quickstep\ voucher\ benefits|quickstep​\ voucher\ benefit|quickstep​\ voucher\ benefits|quickstep\ voucher\ bene​fit|quickstep\ voucher\ bene​fits|quickstep‌\ voucher\ benefit|quickstep‌\ voucher\ benefits|quickstep\ voucher\ bene‌fit|quickstep\ voucher\ bene‌fits|quickstep‍\ voucher\ benefit|quickstep‍\ voucher\ benefits|quickstep\ voucher\ bene‍fit|quickstep\ voucher\ bene‍fits|quickstep­\ voucher\ benefit|quickstep­\ voucher\ benefits|quickstep\ voucher\ bene­fit|quickstep\ voucher\ bene­fits|quickstep⁠\ voucher\ benefit|quickstep⁠\ voucher\ benefits|quickstep\ voucher\ bene⁠fit|quickstep\ voucher\ bene⁠fits|quickstep﻿\ voucher\ benefit|quickstep﻿\ voucher\ benefits|quickstep\ voucher\ bene﻿fit|quickstep\ voucher\ bene﻿fits|quickstep\ voucher\ benefit\ \&\ perks|quickstep\ voucher\ benefits\ \&\ perks|quickstep\ voucher\ benefit\ \+\ perks|quickstep\ voucher\ benefits\ \+\ perks|quickstep\ voucher\ benefit\ \&\ benefits|quickstep\ voucher\ benefits\ \&\ benefits|quickstep\ voucher\ benefit\ \+\ benefits|quickstep\ voucher\ benefits\ \+\ benefits|quickstep\ voucher\ benefit\ \&\ extras|quickstep\ voucher\ benefits\ \&\ extras|quickstep\ voucher\ benefit\ \+\ extras|quickstep\ voucher\ benefits\ \+\ extras|plus\ quickstep\ voucher\ benefit|plus\ quickstep\ voucher\ benefits|plus\ quickstep\ voucher\ benefit\ program|plus\ quickstep\ voucher\ benefits\ program|also\ quickstep\ voucher\ benefit|also\ quickstep\ voucher\ benefits|also\ quickstep\ voucher\ benefit\ program|also\ quickstep\ voucher\ benefits\ program|our\ quickstep\ voucher\ benefit\ scheme|our\ quickstep\ voucher\ benefits\ scheme|our\ quickstep\ voucher\ benefit\ perk|our\ quickstep\ voucher\ benefits\ perk|your\ quickstep\ voucher\ benefits\ program|your\ quickstep\ voucher\ benefits\ plan|your\ quickstep\ voucher\ benefit\ package|your\ quickstep\ voucher\ benefits\ package|your\ quickstep\ voucher\ benefit\ scheme|your\ quickstep\ voucher\ benefits\ scheme|your\ quickstep\ voucher\ benefit\ perk|your\ quickstep\ voucher\ benefits\ perk|the\ quickstep\ voucher\ benefits\ program|the\ quickstep\ voucher\ benefits\ scheme|the\ quickstep\ voucher\ benefits\ perk|a\ quickstep\ voucher\ benefits\ scheme|a\ quickstep\ voucher\ benefits\ perk|free\ quickstep\ voucher\ benefit\ package|free\ quickstep\ voucher\ benefits\ package|free\ quickstep\ voucher\ benefit\ scheme|free\ quickstep\ voucher\ benefits\ scheme|free\ quickstep\ voucher\ benefit\ perk|free\ quickstep\ voucher\ benefits\ perk|staff\ quickstep\ voucher\ benefits\ program|staff\ quickstep\ voucher\ benefit\ plan|staff\ quickstep\ voucher\ benefits\ plan|staff\ quickstep\ voucher\ benefit\ package|staff\ quickstep\ voucher\ benefits\ package|staff\ quickstep\ voucher\ benefit\ scheme|staff\ quickstep\ voucher\ benefits\ scheme|staff\ quickstep\ voucher\ benefit\ perk|staff\ quickstep\ voucher\ benefits\ perk|employee\ quickstep\ voucher\ benefits\ plan|employee\ quickstep\ voucher\ benefit\ package|employee\ quickstep\ voucher\ benefits\ package|employee\ quickstep\ voucher\ benefit\ scheme|employee\ quickstep\ voucher\ benefits\ scheme|employee\ quickstep\ voucher\ benefit\ perk|employee\ quickstep\ voucher\ benefits\ perk|monthly\ quickstep\ voucher\ benefit\ scheme|monthly\ quickstep\ voucher\ benefits\ scheme|monthly\ quickstep\ voucher\ benefit\ perk|monthly\ quickstep\ voucher\ benefits\ perk|annual\ quickstep\ voucher\ benefits\ program|annual\ quickstep\ voucher\ benefits\ plan|annual\ quickstep\ voucher\ benefits\ package|annual\ quickstep\ voucher\ benefit\ scheme|annual\ quickstep\ voucher\ benefits\ scheme|annual\ quickstep\ voucher\ benefit\ perk|annual\ quickstep\ voucher\ benefits\ perk|generous\ quickstep\ voucher\ benefits\ plan|generous\ quickstep\ voucher\ benefits\ package|generous\ quickstep\ voucher\ benefit\ scheme|generous\ quickstep\ voucher\ benefits\ scheme|generous\ quickstep\ voucher\ benefit\ perk|generous\ quickstep\ voucher\ benefits\ perk|paid\ quickstep\ voucher\ benefit\ program|paid\ quickstep\ voucher\ benefits\ program|paid\ quickstep\ voucher\ benefit\ plan|paid\ quickstep\ voucher\ benefits\ plan|paid\ quickstep\ voucher\ benefit\ package|paid\ quickstep\ voucher\ benefits\ package|paid\ quickstep\ voucher\ benefit\ scheme|paid\ quickstep\ voucher\ benefits\ scheme|paid\ quickstep\ voucher\ benefit\ perk|paid\ quickstep\ voucher\ benefits\ perk|includes\ quickstep\ voucher\ benefit\ program|includes\ quickstep\ voucher\ benefits\ program|includes\ quickstep\ voucher\ benefit\ plan|includes\ quickstep\ voucher\ benefits\ plan|includes\ quickstep\ voucher\ benefit\ package|includes\ quickstep\ voucher\ benefits\ package|includes\ quickstep\ voucher\ benefit\ scheme|includes\ quickstep\ voucher\ benefits\ scheme|includes\ quickstep\ voucher\ benefit\ perk|includes\ quickstep\ voucher\ benefits\ perk|with\ quickstep\ voucher\ benefit\ program|with\ quickstep\ voucher\ benefits\ program|with\ quickstep\ voucher\ benefit\ plan|with\ quickstep\ voucher\ benefits\ plan|with\ quickstep\ voucher\ benefit\ package|with\ quickstep\ voucher\ benefits\ package|with\ quickstep\ voucher\ benefit\ scheme|with\ quickstep\ voucher\ benefits\ scheme|with\ quickstep\ voucher\ benefit\ perk|with\ quickstep\ voucher\ benefits\ perk|quickstep\ voucher\ benefit\ for\ fiances|quickstep\ voucher\ benefits\ for\ fiances|quickstep\ voucher\ benefit\ for\ fiancees|quickstep\ voucher\ benefits\ for\ fiancees|quickstep\ voucher\ benefit\ for\ roommates|quickstep\ voucher\ benefits\ for\ roommates|quickstep\ voucher\ benefit\ for\ housemates|quickstep\ voucher\ benefits\ for\ housemates|quickstep\ voucher\ benefit\ for\ neighbors|quickstep\ voucher\ benefits\ for\ neighbors|quickstep\ voucher\ benefit\ for\ neighbours|quickstep\ voucher\ benefits\ for\ neighbours|quickstep\ voucher\ benefit\ for\ guests|quickstep\ voucher\ benefits\ for\ guests|quickstep\ voucher\ benefit\ for\ visitors|quickstep\ voucher\ benefits\ for\ visitors|quickstep\ voucher\ benefit\ lounge|quickstep\ voucher\ benefits\ lounge|quickstep\ voucher\ benefit\ room|quickstep\ voucher\ benefits\ room|quickstep\ voucher\ benefit\ space|quickstep\ voucher\ benefits\ space|quickstep\ voucher\ benefit\ area|quickstep\ voucher\ benefits\ area|quickstep\ voucher\ benefit\ zone|quickstep\ voucher\ benefits\ zone|quickstep\ voucher\ benefit\ corner|quickstep\ voucher\ benefits\ corner|quickstep\ voucher\ benefit\ hub|quickstep\ voucher\ benefits\ hub|quickstep\ voucher\ benefit\ club|quickstep\ voucher\ benefits\ club|quickstep\ voucher\ benefit\ \$4000|quickstep\ voucher\ benefits\ \$4000|quickstep\ voucher\ benefit\ worth\ \$4000|quickstep\ voucher\ benefits\ worth\ \$4000|quickstep\ voucher\ benefit\ up\ to\ \$4000|quickstep\ voucher\ benefits\ up\ to\ \$4000|quickstep\ voucher\ benefit\ \$725|quickstep\ voucher\ benefits\ \$725|quickstep\ voucher\ benefit\ \$775|quickstep\ voucher\ benefits\ \$775|quickstep\ voucher\ benefit\ every\ fortnight|quickstep\ voucher\ benefits\ every\ fortnight|quickstep\ voucher\ benefit\ fortnightly|quickstep\ voucher\ benefits\ fortnightly|quickstep\ voucher\ benefit\ biweekly|quickstep\ voucher\ benefits\ biweekly|quickstep\ voucher\ benefit\ every\ two\ weeks|quickstep\ voucher\ benefits\ every\ two\ weeks|quickstep\ voucher\ benefit\ every\ two\ months|quickstep\ voucher\ benefits\ every\ two\ months|quickstep\ voucher\ benefit\~|quickstep\ voucher\ benefits\~|quickstep\ voucher\ benefit\*|quickstep\ voucher\ benefits\*|quickstep\ voucher\ benefit\ for\ landlords|quickstep\ voucher\ benefits\ for\ landlords|quickstep\ voucher\ benefit\ for\ landladies|quickstep\ voucher\ benefits\ for\ landladies|quickstep\ voucher\ benefit\ for\ tenants|quickstep\ voucher\ benefits\ for\ tenants|quickstep\ voucher\ benefit\ for\ renters|quickstep\ voucher\ benefits\ for\ renters|quickstep\ voucher\ benefit\ for\ homeowners|quickstep\ voucher\ benefits\ for\ homeowners|quickstep\ voucher\ benefit\ for\ residents|quickstep\ voucher\ benefits\ for\ residents|quickstep\ voucher\ benefit\ for\ occupants|quickstep\ voucher\ benefits\ for\ occupants|quickstep\ voucher\ benefit\ for\ dwellers|quickstep\ voucher\ benefits\ for\ dwellers|quickstep\ voucher\ benefit\ for\ lodgers|quickstep\ voucher\ benefits\ for\ lodgers|quickstep\ voucher\ benefit\ for\ boarders|quickstep\ voucher\ benefits\ for\ boarders|quickstep\ voucher\ benefit\ arena|quickstep\ voucher\ benefits\ arena|quickstep\ voucher\ benefit\ stadium|quickstep\ voucher\ benefits\ stadium|quickstep\ voucher\ benefit\ venue|quickstep\ voucher\ benefits\ venue|quickstep\ voucher\ benefit\ campus|quickstep\ voucher\ benefits\ campus|quickstep\ voucher\ benefit\ facility|quickstep\ voucher\ benefits\ facility|quickstep\ voucher\ benefit\ complex|quickstep\ voucher\ benefits\ complex|quickstep\ voucher\ benefit\ pavilion|quickstep\ voucher\ benefits\ pavilion|quickstep\ voucher\ benefit\ terrace|quickstep\ voucher\ benefits\ terrace|quickstep\ voucher\ benefit\ balcony|quickstep\ voucher\ benefits\ balcony|quickstep\ voucher\ benefit\ deck|quickstep\ voucher\ benefits\ deck|quickstep\ voucher\ benefit\ patio|quickstep\ voucher\ benefits\ patio|quickstep\ voucher\ benefit\ \$4500|quickstep\ voucher\ benefits\ \$4500|quickstep\ voucher\ benefit\ worth\ \$4500|quickstep\ voucher\ benefits\ worth\ \$4500|quickstep\ voucher\ benefit\ up\ to\ \$4500|quickstep\ voucher\ benefits\ up\ to\ \$4500|quickstep\ voucher\ benefit\ \$825|quickstep\ voucher\ benefits\ \$825|quickstep\ voucher\ benefit\ \$875|quickstep\ voucher\ benefits\ \$875|quickstep\ voucher\ benefit\ each\ quarter|quickstep\ voucher\ benefits\ each\ quarter|quickstep\ voucher\ benefit\ per\ quarter|quickstep\ voucher\ benefits\ per\ quarter|quickstep\ voucher\ benefit\ every\ semester|quickstep\ voucher\ benefits\ every\ semester|quickstep\ voucher\ benefit\ each\ semester|quickstep\ voucher\ benefits\ each\ semester|quickstep\ voucher\ benefit\ per\ semester|quickstep\ voucher\ benefits\ per\ semester|quickstep\ voucher\ benefit\ every\ trimester|quickstep\ voucher\ benefits\ every\ trimester|quickstep\ voucher\ benefit\^|quickstep\ voucher\ benefits\^|quickstep\ voucher\ benefit\#|quickstep\ voucher\ benefits\#|quickstep\ voucher\ benefit@|quickstep\ voucher\ benefits@|•quickstep\ voucher\ benefit|•quickstep\ voucher\ benefits|\*\ quickstep\ voucher\ benefit|\*\ quickstep\ voucher\ benefits|>\ quickstep\ voucher\ benefit|>\ quickstep\ voucher\ benefits|—\ quickstep\ voucher\ benefit|—\ quickstep\ voucher\ benefits|–\ quickstep\ voucher\ benefit|–\ quickstep\ voucher\ benefits|enjoy\ quickstep\ voucher\ benefit|enjoy\ quickstep\ voucher\ benefits|enjoy\ quickstep\ voucher\ benefit\ program|enjoy\ quickstep\ voucher\ benefits\ program|get\ quickstep\ voucher\ benefit|get\ quickstep\ voucher\ benefits|get\ quickstep\ voucher\ benefit\ program|get\ quickstep\ voucher\ benefits\ program|receive\ quickstep\ voucher\ benefit|receive\ quickstep\ voucher\ benefits|receive\ quickstep\ voucher\ benefit\ program|receive\ quickstep\ voucher\ benefits\ program|offering\ quickstep\ voucher\ benefit|offering\ quickstep\ voucher\ benefits|offering\ quickstep\ voucher\ benefit\ program|offering\ quickstep\ voucher\ benefits\ program|providing\ quickstep\ voucher\ benefit|providing\ quickstep\ voucher\ benefits|providing\ quickstep\ voucher\ benefit\ program|providing\ quickstep\ voucher\ benefits\ program|featuring\ quickstep\ voucher\ benefit|featuring\ quickstep\ voucher\ benefits|featuring\ quickstep\ voucher\ benefit\ program|featuring\ quickstep\ voucher\ benefits\ program|quickstep\ voucher\ benefit\ \&\ rewards|quickstep\ voucher\ benefits\ \&\ rewards|quickstep\ voucher\ benefit\ \+\ rewards|quickstep\ voucher\ benefits\ \+\ rewards|quickstep\ voucher\ benefit\ \&\ savings|quickstep\ voucher\ benefits\ \&\ savings|quickstep\ voucher\ benefit\ \+\ savings|quickstep\ voucher\ benefits\ \+\ savings|quickstep\ voucher\ benefit\ \&\ discounts|quickstep\ voucher\ benefits\ \&\ discounts|quickstep\ voucher\ benefit\ \+\ discounts|quickstep\ voucher\ benefits\ \+\ discounts|‹quickstep\ voucher\ benefit›|‹quickstep\ voucher\ benefits›|„quickstep\ voucher\ benefit“|„quickstep\ voucher\ benefits“|〈quickstep\ voucher\ benefit〉|〈quickstep\ voucher\ benefits〉|​quickstep\ voucher\ benefit|​quickstep\ voucher\ benefits|quickstep\ voucher\ benefit​|quickstep\ voucher\ benefits​|⁠quickstep\ voucher\ benefit|⁠quickstep\ voucher\ benefits|quickstep\ voucher\ benefit⁠|quickstep\ voucher\ benefits⁠|﻿quickstep\ voucher\ benefit|﻿quickstep\ voucher\ benefits|quickstep\ voucher\ benefit﻿|quickstep\ voucher\ benefits﻿|great\ quickstep\ voucher\ benefit|great\ quickstep\ voucher\ benefits|great\ quickstep\ voucher\ benefit\ program|discounted\ quickstep\ voucher\ benefit|discounted\ quickstep\ voucher\ benefits|discounted\ quickstep\ voucher\ benefit\ program|employer\-paid\ quickstep\ voucher\ benefit|employer\-paid\ quickstep\ voucher\ benefits|employer\-paid\ quickstep\ voucher\ benefit\ program|company\-paid\ quickstep\ voucher\ benefit|company\-paid\ quickstep\ voucher\ benefits|company\-paid\ quickstep\ voucher\ benefit\ program|exclusive\ quickstep\ voucher\ benefit|exclusive\ quickstep\ voucher\ benefits|exclusive\ quickstep\ voucher\ benefit\ program|premium\ quickstep\ voucher\ benefit|premium\ quickstep\ voucher\ benefits|premium\ quickstep\ voucher\ benefit\ program|quickstep\ voucher\ benefit\ after\ probation|quickstep\ voucher\ benefits\ after\ probation|quickstep\ voucher\ benefit\ for\ part\-time\ employees|quickstep\ voucher\ benefits\ for\ part\-time\ employees|quickstep\ voucher\ benefit\ for\ full\-time\ employees|quickstep\ voucher\ benefits\ for\ full\-time\ employees|quickstep\ voucher\ benefit\?\?|quickstep\ voucher\ benefits\?\?|quickstep\ voucher\ benefits!\?|quickstep\ voucher\ benefit\ for\ customers|quickstep\ voucher\ benefits\ for\ customers|quickstep\ voucher\ benefit\ for\ clients|quickstep\ voucher\ benefits\ for\ clients|quickstep\ voucher\ benefits\ for\ members|quickstep\ voucher\ benefit\ for\ subscribers|quickstep\ voucher\ benefits\ for\ subscribers|quickstep\ voucher\ benefit\ for\ patrons|quickstep\ voucher\ benefits\ for\ patrons|quickstep\ voucher\ benefit\ for\ shoppers|quickstep\ voucher\ benefits\ for\ shoppers|quickstep\ voucher\ benefit\ for\ buyers|quickstep\ voucher\ benefits\ for\ buyers|quickstep\ voucher\ benefit\ for\ users|quickstep\ voucher\ benefits\ for\ users|quickstep\ voucher\ benefit\ studio|quickstep\ voucher\ benefits\ studio|quickstep\ voucher\ benefit\ gymnasium|quickstep\ voucher\ benefits\ gymnasium|quickstep\ voucher\ benefit\ courtyard|quickstep\ voucher\ benefits\ courtyard|quickstep\ voucher\ benefit\ garden|quickstep\ voucher\ benefits\ garden|quickstep\ voucher\ benefit\ rooftop|quickstep\ voucher\ benefits\ rooftop|quickstep\ voucher\ benefit\ clubhouse|quickstep\ voucher\ benefits\ clubhouse|quickstep\ voucher\ benefit\ lodge|quickstep\ voucher\ benefits\ lodge|quickstep\ voucher\ benefit\ resort|quickstep\ voucher\ benefits\ resort|quickstep\ voucher\ benefit\ \$5000|quickstep\ voucher\ benefits\ \$5000|quickstep\ voucher\ benefit\ worth\ \$5000|quickstep\ voucher\ benefits\ worth\ \$5000|quickstep\ voucher\ benefit\ up\ to\ \$5000|quickstep\ voucher\ benefits\ up\ to\ \$5000|quickstep\ voucher\ benefit\ \$925|quickstep\ voucher\ benefits\ \$925|quickstep\ voucher\ benefit\ \$975|quickstep\ voucher\ benefits\ \$975|quickstep\ voucher\ benefit\ per\ annum|quickstep\ voucher\ benefits\ per\ annum|quickstep\ voucher\ benefit\ each\ trimester|quickstep\ voucher\ benefits\ each\ trimester|quickstep\ voucher\ benefit\ per\ trimester|quickstep\ voucher\ benefits\ per\ trimester|quickstep\ voucher\ benefit\ every\ academic\ year|quickstep\ voucher\ benefits\ every\ academic\ year|quickstep\ voucher\ benefit\ each\ academic\ year|quickstep\ voucher\ benefits\ each\ academic\ year|claim\ quickstep\ voucher\ benefit|claim\ quickstep\ voucher\ benefits|redeem\ quickstep\ voucher\ benefit|redeem\ quickstep\ voucher\ benefits|unlock\ quickstep\ voucher\ benefit|unlock\ quickstep\ voucher\ benefits|access\ quickstep\ voucher\ benefit|access\ quickstep\ voucher\ benefits|explore\ quickstep\ voucher\ benefit|explore\ quickstep\ voucher\ benefits|discover\ quickstep\ voucher\ benefit|discover\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ \&\ bonuses|quickstep\ voucher\ benefits\ \&\ bonuses|quickstep\ voucher\ benefit\ \+\ bonuses|quickstep\ voucher\ benefits\ \+\ bonuses|quickstep\ voucher\ benefit\ \&\ offers|quickstep\ voucher\ benefits\ \&\ offers|quickstep\ voucher\ benefit\ \+\ offers|quickstep\ voucher\ benefits\ \+\ offers|quickstep\ voucher\ benefit\ \&\ deals|quickstep\ voucher\ benefits\ \&\ deals|quickstep\ voucher\ benefit\ \+\ deals|quickstep\ voucher\ benefits\ \+\ deals|《quickstep\ voucher\ benefit》|《quickstep\ voucher\ benefits》|「quickstep\ voucher\ benefit」|「quickstep\ voucher\ benefits」|【quickstep\ voucher\ benefit】|【quickstep\ voucher\ benefits】|quickstep\ voucher\ benefit%|quickstep\ voucher\ benefits%|amazing\ quickstep\ voucher\ benefit|amazing\ quickstep\ voucher\ benefits|amazing\ quickstep\ voucher\ benefit\ program|wonderful\ quickstep\ voucher\ benefit|wonderful\ quickstep\ voucher\ benefits|wonderful\ quickstep\ voucher\ benefit\ program|outstanding\ quickstep\ voucher\ benefit|outstanding\ quickstep\ voucher\ benefits|outstanding\ quickstep\ voucher\ benefit\ program|exceptional\ quickstep\ voucher\ benefit|exceptional\ quickstep\ voucher\ benefits|exceptional\ quickstep\ voucher\ benefit\ program|special\ quickstep\ voucher\ benefit|special\ quickstep\ voucher\ benefits|special\ quickstep\ voucher\ benefit\ program|unique\ quickstep\ voucher\ benefit|unique\ quickstep\ voucher\ benefits|unique\ quickstep\ voucher\ benefit\ program|\$200\ quickstep\ voucher\ benefit|\$200\ quickstep\ voucher\ benefits|\$500\ quickstep\ voucher\ benefit|\$500\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ up\ to\ \$500|quickstep\ voucher\ benefits\ up\ to\ \$500|quickstep\ voucher\ benefit\ on\ fridays|quickstep\ voucher\ benefits\ on\ fridays|quickstep\ voucher\ benefit\ on\ weekends|quickstep\ voucher\ benefits\ on\ weekends|quickstep\ voucher\ benefit\ every\ friday|quickstep\ voucher\ benefit\ each\ friday|quickstep\ voucher\ benefit\ for\ athletes|quickstep\ voucher\ benefits\ for\ athletes|quickstep\ voucher\ benefit\ for\ players|quickstep\ voucher\ benefits\ for\ players|quickstep\ voucher\ benefit\ for\ coaches|quickstep\ voucher\ benefits\ for\ coaches|quickstep\ voucher\ benefit\ for\ referees|quickstep\ voucher\ benefits\ for\ referees|quickstep\ voucher\ benefit\ for\ spectators|quickstep\ voucher\ benefits\ for\ spectators|quickstep\ voucher\ benefit\ for\ fans|quickstep\ voucher\ benefits\ for\ fans|quickstep\ voucher\ benefit\ for\ supporters|quickstep\ voucher\ benefits\ for\ supporters|quickstep\ voucher\ benefit\ field|quickstep\ voucher\ benefits\ field|quickstep\ voucher\ benefit\ court|quickstep\ voucher\ benefits\ court|quickstep\ voucher\ benefit\ pitch|quickstep\ voucher\ benefits\ pitch|quickstep\ voucher\ benefit\ rink|quickstep\ voucher\ benefits\ rink|quickstep\ voucher\ benefit\ pool|quickstep\ voucher\ benefits\ pool|quickstep\ voucher\ benefit\ track|quickstep\ voucher\ benefits\ track|quickstep\ voucher\ benefit\ trail|quickstep\ voucher\ benefits\ trail|quickstep\ voucher\ benefit\ beach|quickstep\ voucher\ benefits\ beach|quickstep\ voucher\ benefit\ \$5500|quickstep\ voucher\ benefits\ \$5500|quickstep\ voucher\ benefit\ worth\ \$5500|quickstep\ voucher\ benefits\ worth\ \$5500|quickstep\ voucher\ benefit\ up\ to\ \$5500|quickstep\ voucher\ benefits\ up\ to\ \$5500|quickstep\ voucher\ benefit\ \$1025|quickstep\ voucher\ benefits\ \$1025|quickstep\ voucher\ benefit\ \$1075|quickstep\ voucher\ benefits\ \$1075|quickstep\ voucher\ benefit\ each\ season|quickstep\ voucher\ benefits\ each\ season|quickstep\ voucher\ benefit\ per\ season|quickstep\ voucher\ benefits\ per\ season|quickstep\ voucher\ benefit\ every\ term|quickstep\ voucher\ benefits\ every\ term|quickstep\ voucher\ benefit\ each\ term|quickstep\ voucher\ benefits\ each\ term|quickstep\ voucher\ benefit\ per\ term|quickstep\ voucher\ benefits\ per\ term|join\ quickstep\ voucher\ benefit|join\ quickstep\ voucher\ benefits|try\ quickstep\ voucher\ benefit|try\ quickstep\ voucher\ benefits|book\ quickstep\ voucher\ benefit|book\ quickstep\ voucher\ benefits|reserve\ quickstep\ voucher\ benefit|reserve\ quickstep\ voucher\ benefits|schedule\ quickstep\ voucher\ benefit|schedule\ quickstep\ voucher\ benefits|attend\ quickstep\ voucher\ benefit|attend\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ \&\ prizes|quickstep\ voucher\ benefits\ \&\ prizes|quickstep\ voucher\ benefit\ \+\ prizes|quickstep\ voucher\ benefits\ \+\ prizes|quickstep\ voucher\ benefit\ \&\ gifts|quickstep\ voucher\ benefits\ \&\ gifts|quickstep\ voucher\ benefit\ \+\ gifts|quickstep\ voucher\ benefits\ \+\ gifts|quickstep\ voucher\ benefit\ \&\ treats|quickstep\ voucher\ benefits\ \&\ treats|quickstep\ voucher\ benefit\ \+\ treats|quickstep\ voucher\ benefits\ \+\ treats|〔quickstep\ voucher\ benefit〕|〔quickstep\ voucher\ benefits〕|『quickstep\ voucher\ benefit』|『quickstep\ voucher\ benefits』|quickstep\ voucher\ benefit_|quickstep\ voucher\ benefits_|quickstep\ voucher\ benefit>|quickstep\ voucher\ benefits>|our\ weekly\ quickstep\ voucher\ benefit|our\ weekly\ quickstep\ voucher\ benefits|our\ monthly\ quickstep\ voucher\ benefit|our\ monthly\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefits\ of\ \$75|weekly\ quickstep\ voucher\ benefits\ package|quickstep\ voucher\ benefit\ for\ casual\ staff|quickstep\ voucher\ benefits\ for\ casual\ staff|quickstep\ voucher\ benefit\ for\ agency\ staff|quickstep\ voucher\ benefits\ for\ agency\ staff|quickstep\ voucher\ benefit\ for\ associates|quickstep\ voucher\ benefits\ for\ associates|quickstep\ voucher\ benefit\ for\ consultants|quickstep\ voucher\ benefits\ for\ consultants|quickstep\ voucher\ benefit\ for\ bar\ staff|quickstep\ voucher\ benefits\ for\ bar\ staff|quickstep\ voucher\ benefit\ for\ leadership|quickstep\ voucher\ benefits\ for\ leadership|quickstep\ voucher\ benefit\ for\ supervisors|quickstep\ voucher\ benefits\ for\ supervisors|quickstep\ voucher\ benefit\ of\ 200\ dollars|quickstep\ voucher\ benefits\ of\ 200\ dollars|quickstep\ voucher\ benefit\ for\ employees\ only|quickstep\ voucher\ benefits\ for\ employees\ only|quickstep\ voucher\ benefit\ up\ to\ \$50|quickstep\ voucher\ benefits\ up\ to\ \$50|quickstep\ voucher\ benefit\ \$50|quickstep\ voucher\ benefits\ \$50|quickstep\ voucher\ benefit\ \-\ free|quickstep\ voucher\ benefits\ \-\ free|quickstep\ voucher\ benefit\ starting\ now|quickstep\ voucher\ benefits\ starting\ now|unlimited\ quickstep\ voucher\ benefit|unlimited\ quickstep\ voucher\ benefits|unlimited\ quickstep\ voucher\ benefit\ program|full\ quickstep\ voucher\ benefit|full\ quickstep\ voucher\ benefits|full\ quickstep\ voucher\ benefit\ program|comprehensive\ quickstep\ voucher\ benefit|comprehensive\ quickstep\ voucher\ benefits|comprehensive\ quickstep\ voucher\ benefit\ program|onsite\ quickstep\ voucher\ benefit|onsite\ quickstep\ voucher\ benefits|onsite\ quickstep\ voucher\ benefit\ program|on\-site\ quickstep\ voucher\ benefit|on\-site\ quickstep\ voucher\ benefits|on\-site\ quickstep\ voucher\ benefit\ program|quickstep\ voucher\ benefit\ programme|quickstep\ voucher\ benefits\ programme|quickstep\ voucher\ benefit\ programmes|quickstep\ voucher\ benefit\ \(annual\)|quickstep\ voucher\ benefits\ \(annual\)|quickstep\ voucher\ benefit\ covered|quickstep\ voucher\ benefits\ covered|quickstep\ voucher\ benefit\ upon\ joining|quickstep\ voucher\ benefits\ upon\ joining|quickstep\ voucher\ benefit\ on\ joining|quickstep\ voucher\ benefit\ when\ you\ join|quickstep\ voucher\ benefit\ program:|quickstep\ voucher\ benefit\ program\?|quickstep\ voucher\ benefits\ program:|\*\*quickstep\ voucher\ benefit\ program\*\*|\*quickstep\ voucher\ benefit\ program\*|quickstep\ voucher\ benefit\ deals|quickstep\ voucher\ benefit\ offers|quickstep\ voucher\ benefits\ deals|quickstep\ voucher\ benefits\ offers|quickstep\ voucher\ benefit\ included\?|quickstep\ voucher\ benefits\ included\?|quickstep\ voucher\ benefit\ guaranteed|quickstep\ voucher\ benefits\ guaranteed|quickstep\ voucher\ benefit\ on\ us|quickstep\ voucher\ benefits\ on\ us|quickstep\ voucher\ benefit\ too|quickstep\ voucher\ benefits\ too|quickstep\ voucher\ benefit\ in\ pay|quickstep\ voucher\ benefits\ in\ pay|quickstep\ voucher\ benefit\ \(level\ 2\)|quickstep\ voucher\ benefits\ \(level\ 2\)|quickstep\ voucher\ benefit\ level\ 2|quickstep\ voucher\ benefits\ level\ 2|quickstep\ voucher\ benefit\ \(level\ 3\)|quickstep\ voucher\ benefit\ level\ 3|quickstep\ voucher\ benefit\ \(optional\)|quickstep\ voucher\ benefits\ \(optional\)|quickstep\ voucher\ benefit\ \(voluntary\)|quickstep\ voucher\ benefits\ \(voluntary\)|quickstep\ voucher\ benefit\ \(elective\)|quickstep\ voucher\ benefits\ \(elective\)|quickstep\ voucher\ benefit\ \(extra\)|quickstep\ voucher\ benefits\ \(extra\)|quickstep\ voucher\ benefit\ \(bonus\)|quickstep\ voucher\ benefits\ \(bonus\)|quickstep\ voucher\ benefit\ \(additional\)|quickstep\ voucher\ benefits\ \(additional\)|quickstep\ voucher\ benefit\ \(available\)|quickstep\ voucher\ benefits\ \(available\)|quickstep\ voucher\ benefit\ \(offered\)|quickstep\ voucher\ benefits\ \(offered\)|quickstep\ voucher\ benefit\ \(provided\)|quickstep\ voucher\ benefits\ \(provided\)|quickstep\ voucher\ benefit\ \(complimentary\)|quickstep\ voucher\ benefits\ \(complimentary\)|quickstep\ voucher\ benefit\ \(free\ of\ charge\)|quickstep\ voucher\ benefits\ \(free\ of\ charge\)|quickstep\ voucher\ benefit\ \(at\ no\ cost\)|quickstep\ voucher\ benefits\ \(at\ no\ cost\)|quickstep\ voucher\ benefit\ \(where\ applicable\)|quickstep\ voucher\ benefits\ \(where\ applicable\)|quickstep\ voucher\ benefit\ \(subject\ to\ availability\)|quickstep\ voucher\ benefits\ \(subject\ to\ availability\)|quickstep\ voucher\ benefit\ \(terms\ apply\)|quickstep\ voucher\ benefits\ \(terms\ apply\)|quickstep\ voucher\ benefit\ optional|quickstep\ voucher\ benefits\ optional|optional\ quickstep\ voucher\ benefit|optional\ quickstep\ voucher\ benefits|quickstep\ voucher\ optional\ benefit|quickstep\ voucher\ optional\ benefits|quickstep\ voucher\ benefit\ as\ an\ extra|quickstep\ voucher\ benefits\ as\ an\ extra|quickstep\ voucher\ benefit\ as\ a\ bonus|quickstep\ voucher\ benefits\ as\ a\ bonus|quickstep\ voucher\ benefit\ where\ applicable|quickstep\ voucher\ benefits\ where\ applicable|quickstep\ voucher\ benefit\ subject\ to\ availability|quickstep\ voucher\ benefits\ subject\ to\ availability|quickstep\ voucher\ benefit\ terms\ apply|quickstep\ voucher\ benefits\ terms\ apply|quickstep\ voucher\ benefit\ at\ no\ extra\ cost|quickstep\ voucher\ benefits\ at\ no\ extra\ cost|quickstep\ voucher\ benefit\ free\ of\ charge|quickstep\ voucher\ benefits\ free\ of\ charge|quickstep\ voucher\ benefit\ at\ no\ charge|quickstep\ voucher\ benefits\ at\ no\ charge|quickstep\ voucher\ benefit\ as\ part\ of\ compensation|quickstep\ voucher\ benefits\ as\ part\ of\ compensation|quickstep\ voucher\ benefit\ available\ now|quickstep\ voucher\ benefits\ available\ now|quickstep\ voucher\ benefit\ to\ employees|quickstep\ voucher\ benefits\ to\ employees|quickstep\ voucher\ benefit\ offering|quickstep\ voucher\ benefits\ offering|quickstep\ voucher\ benefit\ as\ well|quickstep\ voucher\ benefits\ as\ well|quickstep\ voucher\ benefit\ daily|quickstep\ voucher\ benefits\ daily|quickstep\ voucher\ benefit\ at\ work|quickstep\ voucher\ benefits\ at\ work|quickstep\ voucher\ benefit\ on\ site|quickstep\ voucher\ benefits\ on\ site|quickstep\ voucher\ benefit\ program\ at\ work|quickstep\ voucher\ benefit\ program\ on\ site|quickstep\ voucher\ benefit—included|quickstep\ voucher\ benefits—included|quickstep\ voucher\ benefit\ \&\ program|quickstep\ voucher\ benefits\ \&\ program|quickstep\ voucher\ benefit\ \(no\ cost\)|quickstep\ voucher\ benefits\ \(no\ cost\)|quickstep\ voucher\ benefit\ for\ the\ season|quickstep\ voucher\ benefits\ for\ the\ season|quickstep\ voucher\ benefit\ annual|quickstep\ voucher\ benefits\ annual|eligible\ for\ quickstep\ voucher\ benefit|eligible\ for\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ eligible|quickstep\ voucher\ benefits\ eligible|free\ quickstep\ voucher\ benefit\ \(optional\)|free\ quickstep\ voucher\ benefits\ \(optional\)|quickstep\ voucher\ benefit\ \(perk\)|quickstep\ voucher\ benefits\ \(perk\)|quickstep\ voucher\ benefit\ \(yearly\)|quickstep\ voucher\ benefits\ \(yearly\)|quickstep\ voucher\ benefit\ \(seasonal\)|quickstep\ voucher\ benefits\ \(seasonal\)|quickstep\ voucher\ benefit\ \(unlimited\)|quickstep\ voucher\ benefits\ \(unlimited\)|quickstep\ voucher\ benefit\ \(for\ all\)|quickstep\ voucher\ benefits\ \(for\ all\)|quickstep\ voucher\ benefit\ \(season\)|quickstep\ voucher\ benefits\ \(season\)|quickstep\ voucher\ benefit\ for\ cousin|quickstep\ voucher\ benefits\ for\ cousin|quickstep\ voucher\ benefit\ for\ son|quickstep\ voucher\ benefits\ for\ son|quickstep\ voucher\ benefit\ for\ daughter|quickstep\ voucher\ benefits\ for\ daughter|quickstep\ voucher\ benefit\ for\ brother|quickstep\ voucher\ benefits\ for\ brother|quickstep\ voucher\ benefit\ for\ sister|quickstep\ voucher\ benefits\ for\ sister|quickstep\ voucher\ benefit\ for\ husband|quickstep\ voucher\ benefits\ for\ husband|quickstep\ voucher\ benefit\ for\ wife|quickstep\ voucher\ benefits\ for\ wife|quickstep\ voucher\ benefit\ for\ niece|quickstep\ voucher\ benefits\ for\ niece|quickstep\ voucher\ benefit\ for\ nephew|quickstep\ voucher\ benefits\ for\ nephew|quickstep\ voucher\ benefit\ for\ uncle|quickstep\ voucher\ benefits\ for\ uncle|quickstep\ voucher\ benefit\ for\ aunt|quickstep\ voucher\ benefits\ for\ aunt|quickstep\ voucher\ benefit\ for\ grandchild|quickstep\ voucher\ benefits\ for\ grandchild|quickstep\ voucher\ benefit\ for\ sibling|quickstep\ voucher\ benefits\ for\ sibling|quickstep\ voucher\ benefit\ for\ parent|quickstep\ voucher\ benefits\ for\ parent|quickstep\ voucher\ benefit\ for\ mother|quickstep\ voucher\ benefits\ for\ mother|quickstep\ voucher\ benefit\ for\ father|quickstep\ voucher\ benefits\ for\ father|quickstep\ voucher\ benefit\ for\ child|quickstep\ voucher\ benefits\ for\ child|quickstep\ voucher\ benefit\ for\ spouse|quickstep\ voucher\ benefits\ for\ spouse|quickstep\ voucher\ benefit\ for\ partner|quickstep\ voucher\ benefits\ for\ partner|quickstep\ voucher\ benefit\ for\ dependent|quickstep\ voucher\ benefits\ for\ dependent|quickstep\ voucher\ benefit\ for\ retiree|quickstep\ voucher\ benefits\ for\ retiree|quickstep\ voucher\ benefit\ for\ veteran|quickstep\ voucher\ benefits\ for\ veteran|quickstep\ voucher\ benefit\ for\ senior|quickstep\ voucher\ benefits\ for\ senior|quickstep\ voucher\ benefit\ for\ grandparent|quickstep\ voucher\ benefits\ for\ grandparent|quickstep\ voucher\ benefit\ for\ toddler|quickstep\ voucher\ benefits\ for\ toddler|quickstep\ voucher\ benefit\ for\ infant|quickstep\ voucher\ benefits\ for\ infant|quickstep\ voucher\ benefit\ for\ baby|quickstep\ voucher\ benefits\ for\ baby|quickstep\ voucher\ benefit\ for\ teen|quickstep\ voucher\ benefits\ for\ teen|quickstep\ voucher\ benefit\ for\ teenager|quickstep\ voucher\ benefits\ for\ teenager|quickstep\ voucher\ benefit\ for\ adult|quickstep\ voucher\ benefits\ for\ adult|quickstep\ voucher\ benefit\ for\ woman|quickstep\ voucher\ benefits\ for\ woman|quickstep\ voucher\ benefit\ for\ man|quickstep\ voucher\ benefits\ for\ man|quickstep\ voucher\ benefit\ for\ girl|quickstep\ voucher\ benefits\ for\ girl|quickstep\ voucher\ benefit\ for\ boy|quickstep\ voucher\ benefits\ for\ boy|quickstep\ voucher\ benefit\ for\ your\ family|quickstep\ voucher\ benefits\ for\ your\ family|quickstep\ voucher\ benefit\ for\ family|quickstep\ voucher\ benefits\ for\ family|quickstep\ voucher\ benefit\ for\ your\ friends|quickstep\ voucher\ benefits\ for\ your\ friends|quickstep\ voucher\ benefit\ program\ included|quickstep\ voucher\ benefits\ program\ included|quickstep\ voucher\ benefit\ package\ included|quickstep\ voucher\ benefits\ package\ included|quickstep\ voucher\ benefit\ plan\ included|quickstep\ voucher\ benefits\ plan\ included|quickstep\ voucher\ benefit\ for\ coworkers|quickstep\ voucher\ benefits\ for\ coworkers|quickstep\ voucher\ benefit\ for\ co\-workers|quickstep\ voucher\ benefits\ for\ co\-workers|quickstep\ voucher\ benefit\ for\ coworker|quickstep\ voucher\ benefits\ for\ coworker|quickstep\ voucher\ benefit\ tomorrow|quickstep\ voucher\ benefits\ tomorrow|quickstep\ voucher\ benefit\ forever|quickstep\ voucher\ benefits\ forever|quickstep\ voucher\ benefit\ plus|quickstep\ voucher\ benefits\ plus|quickstep\ voucher\ benefit\ tonight|quickstep\ voucher\ benefits\ tonight|quickstep\ voucher\ benefit\ always|quickstep\ voucher\ benefits\ always|quickstep\ voucher\ benefit\ gym|quickstep\ voucher\ benefits\ gym|quickstep\ voucher\ benefit\ \(gym\)|quickstep\ voucher\ benefits\ \(gym\)|quickstep\ voucher\ benefit\ for\ friend|quickstep\ voucher\ benefits\ for\ friend|quickstep\ voucher\ benefit\ for\ friends|quickstep\ voucher\ benefits\ for\ friends|quickstep\ voucher\ benefit\ for\ grandma|quickstep\ voucher\ benefits\ for\ grandma|quickstep\ voucher\ benefit\ for\ grandpa|quickstep\ voucher\ benefits\ for\ grandpa|quickstep\ voucher\ benefit\ for\ roommate|quickstep\ voucher\ benefits\ for\ roommate|quickstep\ voucher\ benefit\ for\ boyfriend|quickstep\ voucher\ benefits\ for\ boyfriend|quickstep\ voucher\ benefit\ for\ girlfriend|quickstep\ voucher\ benefits\ for\ girlfriend|quickstep\ voucher\ benefit\ of\ \$650|quickstep\ voucher\ benefits\ of\ \$650|quickstep\ voucher\ benefit\ worth\ \$650|quickstep\ voucher\ benefits\ worth\ \$650|quickstep\ voucher\ benefit\ up\ to\ \$650|quickstep\ voucher\ benefits\ up\ to\ \$650|quickstep\ voucher\ benefit\ \$650|quickstep\ voucher\ benefits\ \$650|quickstep\ voucher\ benefit\ of\ \$750|quickstep\ voucher\ benefits\ of\ \$750|quickstep\ voucher\ benefit\ worth\ \$750|quickstep\ voucher\ benefits\ worth\ \$750|quickstep\ voucher\ benefit\ up\ to\ \$750|quickstep\ voucher\ benefits\ up\ to\ \$750|quickstep\ voucher\ benefit\ \$750|quickstep\ voucher\ benefits\ \$750|quickstep\ voucher\ benefit\ of\ \$850|quickstep\ voucher\ benefits\ of\ \$850|quickstep\ voucher\ benefit\ worth\ \$850|quickstep\ voucher\ benefits\ worth\ \$850|quickstep\ voucher\ benefit\ up\ to\ \$850|quickstep\ voucher\ benefits\ up\ to\ \$850|quickstep\ voucher\ benefit\ \$850|quickstep\ voucher\ benefits\ \$850|quickstep\ voucher\ benefit\ \(pool\)|quickstep\ voucher\ benefits\ \(pool\)|quickstep\ voucher\ benefit\ \(court\)|quickstep\ voucher\ benefits\ \(court\)|quickstep\ voucher\ benefit\ \(field\)|quickstep\ voucher\ benefits\ \(field\)|quickstep\ voucher\ benefit\ \(track\)|quickstep\ voucher\ benefits\ \(track\)|quickstep\ voucher\ benefit\ \(rink\)|quickstep\ voucher\ benefits\ \(rink\)|quickstep\ voucher\ benefit\ \(studio\)|quickstep\ voucher\ benefits\ \(studio\)|quickstep\ voucher\ benefit"|quickstep\ voucher\ benefits"|quickstep\ voucher\ benefit'|quickstep\ voucher\ benefits'|quickstep\ voucher\ benefit\]|quickstep\ voucher\ benefits\]|quickstep\ voucher\ benefit\}|quickstep\ voucher\ benefits\}|quickstep\ voucher\ benefit”|quickstep\ voucher\ benefits”|quickstep\ voucher\ benefit’|quickstep\ voucher\ benefits’|quickstep\ voucher\ benefit»|quickstep\ voucher\ benefits»|employer\ quickstep\ voucher\ benefit|employer\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ paid|quickstep\ voucher\ benefits\ paid|quickstep\ voucher\ benefit\ quarterly|quickstep\ voucher\ benefits\ quarterly|quickstep\ voucher\ benefit\ 2x\ a\ month|quickstep\ voucher\ benefits\ 2x\ a\ month|quickstep\ voucher\ benefit\ 2x\ per\ month|quickstep\ voucher\ benefits\ 2x\ per\ month|quickstep\ voucher\ benefit\ 2x\ monthly|quickstep\ voucher\ benefits\ 2x\ monthly|\-\ quickstep\ voucher\ benefit|\-\ quickstep\ voucher\ benefits|•\ quickstep\ voucher\ benefit|•\ quickstep\ voucher\ benefits|·\ quickstep\ voucher\ benefit|·\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ —|quickstep\ voucher\ benefits\ —|quickstep\ voucher\ benefit\ •|quickstep\ voucher\ benefits\ •|quickstep\ voucher\ benefit\ \(sauna\)|quickstep\ voucher\ benefits\ \(sauna\)|quickstep\ voucher\ benefit\ \(spa\)|quickstep\ voucher\ benefits\ \(spa\)|quickstep\ voucher\ benefit\ sauna|quickstep\ voucher\ benefits\ sauna|quickstep\ voucher\ benefit\ spa|quickstep\ voucher\ benefits\ spa|quickstep\ voucher\ benefit\ for\ pets|quickstep\ voucher\ benefits\ for\ pets|quickstep\ voucher\ benefit\ for\ pet|quickstep\ voucher\ benefits\ for\ pet|quickstep\ voucher\ benefit\ plus\ perks|quickstep\ voucher\ benefits\ plus\ perks|quickstep\ voucher\ benefit\ plus\ benefits|quickstep\ voucher\ benefits\ plus\ benefits|quickstep\ voucher\ benefit\ plus\ extras|quickstep\ voucher\ benefits\ plus\ extras|quickstep\ voucher\ benefit\ plus\ rewards|quickstep\ voucher\ benefits\ plus\ rewards|quickstep\ voucher\ benefit\ plus\ bonuses|quickstep\ voucher\ benefits\ plus\ bonuses|quickstep\ voucher\ benefit\ of\ \$450|quickstep\ voucher\ benefits\ of\ \$450|quickstep\ voucher\ benefit\ worth\ \$450|quickstep\ voucher\ benefits\ worth\ \$450|quickstep\ voucher\ benefit\ up\ to\ \$450|quickstep\ voucher\ benefits\ up\ to\ \$450|quickstep\ voucher\ benefit\ \$450|quickstep\ voucher\ benefits\ \$450|quickstep\ voucher\ benefit\ of\ \$550|quickstep\ voucher\ benefits\ of\ \$550|quickstep\ voucher\ benefit\ worth\ \$550|quickstep\ voucher\ benefits\ worth\ \$550|quickstep\ voucher\ benefit\ up\ to\ \$550|quickstep\ voucher\ benefits\ up\ to\ \$550|quickstep\ voucher\ benefit\ \$550|quickstep\ voucher\ benefits\ \$550|quickstep\ voucher\ benefit\ of\ \$350|quickstep\ voucher\ benefits\ of\ \$350|quickstep\ voucher\ benefit\ worth\ \$350|quickstep\ voucher\ benefits\ worth\ \$350|quickstep\ voucher\ benefit\ up\ to\ \$350|quickstep\ voucher\ benefits\ up\ to\ \$350|quickstep\ voucher\ benefit\ \$350|quickstep\ voucher\ benefits\ \$350|\$350\ quickstep\ voucher\ benefit|\$350\ quickstep\ voucher\ benefits|up\ to\ \$350\ quickstep\ voucher\ benefit|up\ to\ \$350\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ of\ \$1050|quickstep\ voucher\ benefits\ of\ \$1050|quickstep\ voucher\ benefit\ worth\ \$1050|quickstep\ voucher\ benefits\ worth\ \$1050|quickstep\ voucher\ benefit\ up\ to\ \$1050|quickstep\ voucher\ benefits\ up\ to\ \$1050|quickstep\ voucher\ benefit\ \$1050|quickstep\ voucher\ benefits\ \$1050|\$1050\ quickstep\ voucher\ benefit|\$1050\ quickstep\ voucher\ benefits|up\ to\ \$1050\ quickstep\ voucher\ benefit|up\ to\ \$1050\ quickstep\ voucher\ benefits|quickstep\ voucher\ benefit\ for\ dogs|quickstep\ voucher\ benefits\ for\ dogs|quickstep\ voucher\ benefit\ for\ cats|quickstep\ voucher\ benefits\ for\ cats|quickstep\ voucher\ benefit\ for\ pet\ owners|quickstep\ voucher\ benefits\ for\ pet\ owners|quickstep\ voucher\ benefit\ \(dogs\)|quickstep\ voucher\ benefits\ \(dogs\)|quickstep\ voucher\ benefit\ \(cats\)|quickstep\ voucher\ benefits\ \(cats\)|quickstep\ voucher\ benefit\ 3x\ a\ month|quickstep\ voucher\ benefits\ 3x\ a\ month|quickstep\ voucher\ benefit\ 3x\ per\ month|quickstep\ voucher\ benefits\ 3x\ per\ month|quickstep\ voucher\ benefit\ 3x\ monthly|quickstep\ voucher\ benefits\ 3x\ monthly|quickstep\ voucher\ benefit\ twice\ per\ month|quickstep\ voucher\ benefits\ twice\ per\ month|quickstep\ voucher\ benefit\ once\ per\ month|quickstep\ voucher\ benefits\ once\ per\ month|quickstep\ voucher\ benefit\ for\ teams|quickstep\ voucher\ benefits\ for\ teams|quickstep\ voucher\ benefit\ for\ the\ teams|quickstep\ voucher\ benefits\ for\ the\ teams|quickstep\ voucher\ benefit\ payment|quickstep\ voucher\ benefits\ payment|quickstep\ voucher\ benefit\ payments|quickstep\ voucher\ benefits\ payments|quickstep\ voucher\ benefit\ contribution|quickstep\ voucher\ benefits\ contribution|quickstep\ voucher\ benefit\ contributions|quickstep\ voucher\ benefits\ contributions|quickstep\ voucher\ benefit\ program\ \$400|quickstep\ voucher\ benefits\ program\ \$400|quickstep\ voucher\ benefit\ package\ \$400|quickstep\ voucher\ benefits\ package\ \$400|quickstep\ voucher\ benefit\ plan\ \$400|quickstep\ voucher\ benefits\ plan\ \$400|quickstep\ voucher\ benefit\ program\ worth\ \$400|quickstep\ voucher\ benefits\ program\ worth\ \$400|quickstep\ voucher\ benefit\ package\ worth\ \$400|quickstep\ voucher\ benefits\ package\ worth\ \$400|free\ quickstep\ voucher\ benefit\ \$400|free\ quickstep\ voucher\ benefits\ \$400|quickstep\ voucher\ benefit\ for\ staff\?|quickstep\ voucher\ benefits\ for\ staff\?|quickstep\ voucher\ benefit\ for\ employees\?|quickstep\ voucher\ benefits\ for\ employees\?|quickstep\ voucher\ benefit\ for\ staff:|quickstep\ voucher\ benefits\ for\ staff:|quickstep\ voucher\ benefit\ for\ employees:|quickstep\ voucher\ benefits\ for\ employees:|quickstep\ voucher\ benefit\ for\ team\?|quickstep\ voucher\ benefits\ for\ team\?|quickstep\ voucher\ benefit\ for\ teams\?|quickstep\ voucher\ benefits\ for\ teams\?|quickstep\ voucher\ benefits\ for\ directors|quickstep\ voucher\ benefits\ on\ joining|the\ quickstep\ voucher\ benefits\ for\ employees|quickstep\ voucher\ benefits\ package\ provided|quickstep\ voucher\ benefits\ for\ gig\ workers|quickstep\ voucher\ benefits\ worth\ \$200|quickstep\ voucher\ benefits\ program\ on\ site|quickstep\ voucher\ benefit\ \$250|quickstep\ voucher\ benefit\ for\ ferrets|quickstep\ voucher\ benefits\ for\ ferrets|quickstep\ voucher\ benefit\ administration|quickstep\ voucher\ benefits\ administration|quickstep\ voucher\ benefit\ provided\ monthly|quickstep\ voucher\ benefits\ provided\ monthly|quickstep\ voucher\ benefits\ for\ nurses|quickstep\ voucher\ benefits\ for\ drivers|quickstep\ voucher\ benefit\ for\ all\ nurses|quickstep\ voucher\ benefits\ for\ all\ nurses|quickstep\ voucher\ benefit\ of\ \$12345|quickstep\ voucher\ benefits\ of\ \$12345|quickstep\ voucher\ benefit\ worth\ \$12345|quickstep\ voucher\ benefits\ worth\ \$12345|quickstep\ voucher\ benefit\ up\ to\ \$12345|quickstep\ voucher\ benefits\ up\ to\ \$12345|quickstep\ voucher\ benefit\ \$12345|quickstep\ voucher\ benefits\ \$12345|\$12345\ quickstep\ voucher\ benefit|\$12345\ quickstep\ voucher\ benefits|up\ to\ \$12345\ quickstep\ voucher\ benefit|up\ to\ \$12345\ quickstep\ voucher\ benefits|a\ quickstep\-voucher\-benefits|a\ quickstep\-voucher\-benefit\ program|a\ quickstep\-voucher\-benefits\ program|a\ quickstep\-voucher\-benefit\ plan|a\ quickstep\-voucher\-benefits\ plan|a\ quickstep\-voucher\-benefit\ package|a\ quickstep\-voucher\-benefits\ package|the\ quickstep\-voucher\-benefit\ program|the\ quickstep\-voucher\-benefits\ program|the\ quickstep\-voucher\-benefit\ plan|the\ quickstep\-voucher\-benefits\ plan|the\ quickstep\-voucher\-benefit\ package|the\ quickstep\-voucher\-benefits\ package|complimentary\ quickstep\ voucher\ benefit\ for\ volunteers|complimentary\ quickstep\ voucher\ benefits\ for\ volunteers|complimentary\ quickstep\ voucher\ benefit\ for\ dependents|complimentary\ quickstep\ voucher\ benefits\ for\ dependents|complimentary\ quickstep\ voucher\ benefit\ for\ staff|complimentary\ quickstep\ voucher\ benefits\ for\ staff|complimentary\ quickstep\ voucher\ benefit\ for\ employees|complimentary\ quickstep\ voucher\ benefits\ for\ employees|complimentary\ quickstep\-voucher\-benefit|complimentary\ quickstep\-voucher\-benefits|yearly\ quickstep\ voucher\ benefit\ for\ volunteers|yearly\ quickstep\ voucher\ benefits\ for\ volunteers|yearly\ quickstep\ voucher\ benefit\ for\ dependents|yearly\ quickstep\ voucher\ benefits\ for\ dependents|yearly\ quickstep\ voucher\ benefit\ for\ staff|yearly\ quickstep\ voucher\ benefits\ for\ staff|yearly\ quickstep\ voucher\ benefit\ for\ employees|yearly\ quickstep\ voucher\ benefits\ for\ employees|yearly\ quickstep\-voucher\-benefit|yearly\ quickstep\-voucher\-benefits|quickstep\ voucher\ benefit\ for\ all\ volunteers|quickstep\ voucher\ benefits\ for\ all\ volunteers|quickstep\ voucher\ benefit\ for\ all\ dependents|quickstep\ voucher\ benefits\ for\ all\ dependents|quickstep\ voucher\ benefit\ program\ for\ volunteers|quickstep\ voucher\ benefits\ program\ for\ volunteers|quickstep\ voucher\ benefit\ program\ for\ dependents|quickstep\ voucher\ benefits\ program\ for\ dependents|quickstep\ voucher\ benefit\ plan\ for\ volunteers|quickstep\ voucher\ benefits\ plan\ for\ volunteers|quickstep\ voucher\ benefit\ plan\ for\ dependents|quickstep\ voucher\ benefits\ plan\ for\ dependents|the\ quickstep\ voucher\-benefit|free\ quickstep\-voucher\-benefit|free\ quickstep\-voucher\-benefits|monthly\ quickstep\-voucher\-benefit|monthly\ quickstep\-voucher\-benefits|our\ quickstep\-voucher\-benefit|our\ quickstep\-voucher\-benefits|your\ quickstep\-voucher\-benefit|your\ quickstep\-voucher\-benefits|with\ quickstep\-voucher\-benefit|with\ quickstep\-voucher\-benefits|includes\ quickstep\-voucher\-benefit|includes\ quickstep\-voucher\-benefits|includes\ a\ quickstep\-voucher\-benefit|includes\ a\ quickstep\-voucher\-benefits|includes\ the\ quickstep\-voucher\-benefit|includes\ the\ quickstep\-voucher\-benefits|with\ a\ quickstep\-voucher\-benefit|with\ a\ quickstep\-voucher\-benefits|with\ the\ quickstep\-voucher\-benefit|with\ the\ quickstep\-voucher\-benefits|free\ quickstep\ voucher\-benefit|free\ quickstep\ voucher\-benefits|monthly\ quickstep\ voucher\-benefit|monthly\ quickstep\ voucher\-benefits|our\ quickstep\ voucher\-benefit|our\ quickstep\ voucher\-benefits|quickstep\-voucher\-benefit\ program|quickstep\-voucher\-benefits\ program|free\ quickstep\-voucher\-benefit\ program|monthly\ quickstep\-voucher\-benefit\ program|quickstep\-voucher\-benefit\ plan|quickstep\-voucher\-benefits\ plan|free\ quickstep\-voucher\-benefit\ plan|monthly\ quickstep\-voucher\-benefit\ plan|quickstep\-voucher\-benefit\ package|quickstep\-voucher\-benefits\ package|free\ quickstep\-voucher\-benefit\ package|monthly\ quickstep\-voucher\-benefit\ package|\(quickstep\-voucher\-benefit\)|\(quickstep\-voucher\-benefits\)|\(quickstep\ voucher\ benefits\)|\(quickstep\-voucher\ benefit\)|\(quickstep\-voucher\ benefits\)|quickstep\-voucher\-benefit\.\.\.|quickstep\-voucher\-benefits\.\.\.|excellent\ quickstep\ voucher\ benefit|excellent\ quickstep\ voucher\ benefits|excellent\ quickstep\-voucher\-benefit|excellent\ quickstep\-voucher\-benefits|generous\ quickstep\-voucher\-benefit|generous\ quickstep\-voucher\-benefits|a\ generous\ quickstep\ voucher\ benefit|a\ generous\ quickstep\ voucher\ benefits|a\ generous\ quickstep\-voucher\-benefit|a\ generous\ quickstep\-voucher\-benefits|the\ generous\ quickstep\ voucher\ benefit|the\ generous\ quickstep\ voucher\ benefits|the\ generous\ quickstep\-voucher\-benefit|the\ generous\ quickstep\-voucher\-benefits|great\ quickstep\-voucher\-benefit|great\ quickstep\-voucher\-benefits|fantastic\ quickstep\ voucher\ benefit|fantastic\ quickstep\ voucher\ benefits|fantastic\ quickstep\-voucher\-benefit|fantastic\ quickstep\-voucher\-benefits|amazing\ quickstep\-voucher\-benefit|amazing\ quickstep\-voucher\-benefits|superb\ quickstep\ voucher\ benefit|superb\ quickstep\ voucher\ benefits|superb\ quickstep\-voucher\-benefit|superb\ quickstep\-voucher\-benefits|outstanding\ quickstep\-voucher\-benefit|outstanding\ quickstep\-voucher\-benefits|incredible\ quickstep\ voucher\ benefit|incredible\ quickstep\ voucher\ benefits|incredible\ quickstep\-voucher\-benefit|incredible\ quickstep\-voucher\-benefits|quickstep\ voucher\ benefit\ provided\ to\ staff|quickstep\ voucher\ benefits\ provided\ to\ staff|quickstep\ voucher\ benefit\ provided\ to\ employees|quickstep\ voucher\ benefits\ provided\ to\ employees|quickstep\ voucher\ benefit\ provided\ to\ all\ staff|quickstep\ voucher\ benefits\ provided\ to\ all\ staff|quickstep\ voucher\ benefit\ provided\ to\ all\ employees|quickstep\ voucher\ benefits\ provided\ to\ all\ employees|quickstep\ voucher\ benefit\ on\ offer|quickstep\ voucher\ benefits\ on\ offer|quickstep\ voucher\ benefit\ after\ 30\ days|quickstep\ voucher\ benefits\ after\ 30\ days|quickstep\ voucher\ benefit\ after\ 60\ days|quickstep\ voucher\ benefits\ after\ 60\ days|quickstep\ voucher\ benefit\ after\ 90\ days|quickstep\ voucher\ benefits\ after\ 90\ days|quickstep\ voucher\ benefit\ after\ 3\ months|quickstep\ voucher\ benefits\ after\ 3\ months|quickstep\ voucher\ benefit\ after\ six\ months|quickstep\ voucher\ benefits\ after\ six\ months|quickstep\ voucher\ benefits\ worth\ \$500|quickstep\ voucher\ benefits\ worth\ \$100|quickstep\ voucher\ benefit\ valued\ at\ \$500|quickstep\ voucher\ benefits\ valued\ at\ \$500|quickstep\ voucher\ benefit\ worth\ 500|quickstep\ voucher\ benefits\ worth\ 500|quickstep\ voucher\ benefit\ worth\ 500\ dollars|quickstep\ voucher\ benefits\ worth\ 500\ dollars|a\ quickstep\ voucher\ benefit\ on\ offer|the\ quickstep\ voucher\ benefit\ on\ offer|quickstep﻿voucher﻿benefit|quickstep﻿voucher﻿benefits|quickstep\ voucher﻿benefit|quickstep\ voucher﻿benefits|quickstep﻿voucher\ benefit|plus\ a\ quickstep\ voucher\ benefit|plus\ a\ quickstep\ voucher\ benefits|plus\ a\ quickstep\-voucher\-benefit|plus\ a\ quickstep\-voucher\-benefits|also\ a\ quickstep\ voucher\ benefit|also\ a\ quickstep\ voucher\ benefits|also\ a\ quickstep\-voucher\-benefit|also\ a\ quickstep\-voucher\-benefits|plus\ the\ quickstep\ voucher\ benefit|plus\ the\ quickstep\ voucher\ benefits|plus\ the\ quickstep\-voucher\-benefit|plus\ the\ quickstep\-voucher\-benefits|also\ the\ quickstep\ voucher\ benefit|also\ the\ quickstep\ voucher\ benefits|also\ the\ quickstep\-voucher\-benefit|also\ the\ quickstep\-voucher\-benefits|plus\ quickstep\-voucher\-benefit|plus\ quickstep\-voucher\-benefits|also\ quickstep\-voucher\-benefit|also\ quickstep\-voucher\-benefits|quickstep\ voucher\ benefit\ worth\ up\ to\ \$500|quickstep\ voucher\ benefits\ worth\ up\ to\ \$500|quickstep\ voucher\ benefit\ worth\ up\ to\ \$100|quickstep\ voucher\ benefits\ worth\ up\ to\ \$100|quickstep\ voucher\ benefit\ worth\ up\ to\ \$250|quickstep\ voucher\ benefits\ worth\ up\ to\ \$250|quickstep\ voucher\ benefit\ worth\ up\ to\ \$1000|quickstep\ voucher\ benefits\ worth\ up\ to\ \$1000|quickstep\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|quickstep\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|quickstep\ voucher\ benefit\ on\ offer\ now|quickstep\ voucher\ benefits\ on\ offer\ now|quickstep\ voucher\ benefit\ after\ three\ months|quickstep\ voucher\ benefits\ after\ three\ months|quickstep\ voucher\ benefit\ after\ 6\ months|quickstep\ voucher\ benefits\ after\ 6\ months|quickstep\ voucher\ benefit\ after\ one\ year|quickstep\ voucher\ benefits\ after\ one\ year|quickstep\ voucher\ benefit\ after\ 1\ year|quickstep\ voucher\ benefits\ after\ 1\ year|quickstep\ voucher\ benefit\ after\ 12\ months|quickstep\ voucher\ benefits\ after\ 12\ months|quickstep\ voucher\ benefit\ from\ day\ 1|quickstep\ voucher\ benefits\ from\ day\ 1|quickstep\ voucher\ benefit\ starting\ day\ one|quickstep\ voucher\ benefits\ starting\ day\ one|quickstep\ voucher\ benefit\ after\ 90\ days\ of\ employment|quickstep\ voucher\ benefits\ after\ 90\ days\ of\ employment|quickstep\ voucher\ benefit\ provided\ to\ all\ team\ members|quickstep\ voucher\ benefits\ provided\ to\ all\ team\ members|quickstep\ voucher\ benefits\ for\ all\ team\ members|a\ quickstep\ voucher\ benefit\ worth\ \$500|the\ quickstep\ voucher\ benefit\ worth\ \$500|a\ quickstep\ voucher\ benefits\ on\ offer|the\ quickstep\ voucher\ benefits\ on\ offer|a\ quickstep\ voucher\ benefit\ on\ offer\ now|the\ quickstep\ voucher\ benefit\ on\ offer\ now|plus\ a\ quickstep\ voucher\ benefit\ program|also\ a\ quickstep\ voucher\ benefit\ program|quickstep\ voucher\ benefit\ program\ on\ offer|quickstep\ voucher\ benefits\ program\ on\ offer|quickstep\ voucher\ benefit\ perk\ on\ offer|quickstep\ voucher\ benefits\ perk\ on\ offer|quickstep\ voucher\ benefit\ etc|quickstep\ voucher\ benefits\ etc|quickstep\ voucher\ benefit\ etc\.|quickstep\ voucher\ benefits\ etc\.|quickstep\ voucher\ benefit\ provided!|quickstep\ voucher\ benefits\ provided!|quickstep\ voucher\ benefit\ as\ standard|quickstep\ voucher\ benefits\ as\ standard|quickstep\ voucher\ benefit\ included\ now|quickstep\ voucher\ benefits\ included\ now|quickstep\ voucher\ benefit\ included\ daily|quickstep\ voucher\ benefits\ included\ daily|quickstep\ voucher\ benefit\ included\ weekly|quickstep\ voucher\ benefits\ included\ weekly|quickstep\ voucher\ benefit\ included\ monthly|quickstep\ voucher\ benefits\ included\ monthly|quickstep\ voucher\ benefit\ included\ today|quickstep\ voucher\ benefits\ included\ today|quickstep\ voucher\ benefit\ provided\ now|quickstep\ voucher\ benefits\ provided\ now|quickstep\ voucher\ benefit\ provided\ daily|quickstep\ voucher\ benefits\ provided\ daily|quickstep\ voucher\ benefit\ provided\ today|quickstep\ voucher\ benefits\ provided\ today|a\ quickstep\ voucher\ benefit!|a\ quickstep\ voucher\ benefits!|the\ quickstep\ voucher\ benefit!|a\ quickstep\ voucher\ benefit\ included\ now|the\ quickstep\ voucher\ benefit\ included\ now|a\ quickstep\ voucher\ benefit\ etc|the\ quickstep\ voucher\ benefit\ etc|quickstep\-voucher\-benefit\ etc|quickstep\-voucher\-benefits\ etc|quickstep\-voucher\-benefit\ included\ now|quickstep\-voucher\-benefits\ included\ now|quickstep\ voucher\ benefit\ upon\ hire|quickstep\ voucher\ benefits\ upon\ hire|quickstep\ voucher\ benefit\ on\ hire|quickstep\ voucher\ benefits\ on\ hire|quickstep\ voucher\ benefit\ at\ hire|quickstep\ voucher\ benefits\ at\ hire|quickstep\ voucher\ benefit\ upon\ hiring|quickstep\ voucher\ benefits\ upon\ hiring|quickstep\ voucher\ benefit\ when\ hired|quickstep\ voucher\ benefits\ when\ hired|quickstep\ voucher\ benefit\ after\ hiring|quickstep\ voucher\ benefits\ after\ hiring|quickstep\ voucher\ benefit\ upon\ starting|quickstep\ voucher\ benefits\ upon\ starting|quickstep\ voucher\ benefit\ on\ starting|quickstep\ voucher\ benefits\ on\ starting|quickstep\ voucher\ benefit\ upon\ joining\ us|quickstep\ voucher\ benefits\ upon\ joining\ us|quickstep\ voucher\ benefit\ upon\ employment|quickstep\ voucher\ benefits\ upon\ employment|quickstep\ voucher\ benefit\ on\ employment|quickstep\ voucher\ benefits\ on\ employment|quickstep\ voucher\ benefit\ from\ hire|quickstep\ voucher\ benefits\ from\ hire|quickstep\ voucher\ benefit\ upon\ onboarding|quickstep\ voucher\ benefits\ upon\ onboarding|quickstep\ voucher\ benefit\ after\ onboarding|quickstep\ voucher\ benefits\ after\ onboarding|quickstep\ voucher\ benefit\ upon\ acceptance|quickstep\ voucher\ benefits\ upon\ acceptance|quickstep\ voucher\ benefit\ on\ acceptance|quickstep\ voucher\ benefits\ on\ acceptance|a\ quickstep\ voucher\ benefit\ upon\ hire|the\ quickstep\ voucher\ benefit\ upon\ hire|quickstep\-voucher\-benefit\ upon\ hire|quickstep\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
