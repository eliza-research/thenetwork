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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:calcio\ allowance\ benefit|calcio\ allowance\ benefit\ program|calcio\ allowance\ provided\ benefit|calcio\ allowance\ allowance\ benefit|calcio\ allowance\ stipend\ benefit|calcio\ allowance\ coverage\ benefit|calcio\ allowance\ perk\ benefit\ program|calcio\ allowance\ access\ benefit\ program|calcio\ allowance\ benefit\ provided|employee\ calcio\ allowance\ benefit|calcio\ allowance\ benefits|calcio\ allowance\ benefit\ included|calcio\ allowance\ benefit\ package|includes\ calcio\ allowance\ benefit|free\ calcio\ allowance\ benefit|calcio\ allowance\ benefit\-program|calcio\-allowance\ benefit\-program|calcio\ allowance\ benefit\ plan|calcio\ allowance\ benefit\ offered|calcio\ allowance\ benefits\ program|calcio\ allowance\-benefit|calcio\-allowance\ benefit|calcio\-allowance\-benefit|calcio\ allowance\-benefit\ program|calcio\ allowance\ benefits\ package|employee\ calcio\ allowance\ benefits|calcio\ allowance\ benefits\ included|calcio\-allowance\ benefits|calcio\ allowance\ benefits\ plan|calcio\ allowance\ benefits\ offered|includes\ calcio\ allowance\ benefits|free\ calcio\ allowance\ benefits|a\ calcio\ allowance\ benefit|the\ calcio\ allowance\ benefit|\(calcio\ allowance\ benefit\)|calcio\ allowance\ benefit\?|calcio\ allowance\ benefit:|calcio–allowance\ benefit|a\ calcio\ allowance\ benefits|the\ calcio\ allowance\ benefits|free\ calcio\ allowance\ benefits\ program|free\ calcio\ allowance\ benefit\ program|calcio\ allowance\ benefit\ available|calcio\ allowance\ benefits\ available|our\ calcio\ allowance\ benefit|with\ calcio\ allowance\ benefit|calcio\ allowance–benefit|calcio\ allowance\ benefit\ for\ employees|calcio\ allowance\ benefits\ for\ employees|calcio\ allowance\ benefit\ for\ staff|calcio\ allowance\ benefits\ for\ staff|calcio\ allowance\ benefit\ for\ all\ staff|calcio\ allowance\ benefits\ for\ all\ staff|calcio—allowance\ benefit|calcio\ allowance—benefit|calcio—allowance\ benefits|calcio\ allowance—benefits|calcio–allowance\ benefits|calcio\ allowance–benefits|calcio\ allowance\-benefits|calcio\-allowance\-benefits|calcio\ allowance\-benefits\ program|calcio\-allowance\ benefits\ program|calcio\ allowance\ benefit\ for\ all\ employees|calcio\ allowance\ benefits\ for\ all\ employees|calcio\-allowance\ benefit\ program|calcio\-allowance\ benefit\ plan|calcio\-allowance\ benefits\ plan|calcio\ allowance\ benefit\ programs|calcio\ allowance\ benefits\ programs|calcio\ allowance\ benefits\-program|calcio–allowance\ benefit\ program|calcio—allowance\ benefit\ program|a\ calcio\ allowance\ benefit\ program|the\ calcio\ allowance\ benefit\ program|a\ calcio\ allowance\ benefits\ program|calcio–allowance–benefit|calcio–allowance–benefits|calcio—allowance—benefit|calcio\ allowance\ benefit\ for\ team|calcio\ allowance\ benefits\ for\ team|calcio\ allowance\ benefit\ for\ the\ team|calcio\ allowance\ benefits\ for\ the\ team|including\ calcio\ allowance\ benefit|including\ calcio\ allowance\ benefits|includes\ a\ calcio\ allowance\ benefit|includes\ the\ calcio\ allowance\ benefit|including\ a\ calcio\ allowance\ benefit|including\ the\ calcio\ allowance\ benefit|your\ calcio\ allowance\ benefit|calcio\ allowance\ benefit\ packages|calcio\ allowance\ benefit\ plans|calcio\ allowance\ benefits\ packages|calcio\ allowance\ benefits\ plans|calcio\ allowance\ benefit\ for\ everyone|calcio\ allowance\ benefits\ for\ everyone|calcio\ allowance\ benefit\ for\ members|calcio\ allowance\ benefit\ for\ workers|calcio—allowance—benefits|calcio\ allowance\ benefit\ for\ colleagues|calcio\ allowance\ benefits\ for\ colleagues|calcio\ allowance\ benefit\ for\ teammates|calcio\ allowance\ benefits\ for\ teammates|calcio\ allowance\ benefits\ for\ workers|calcio\ allowance\ benefit\ for\ all\ workers|calcio\ allowance\ benefit\ for\ personnel|calcio\ allowance\ benefits\ for\ personnel|calcio\ allowance\ benefit\ for\ all\ members|calcio\ allowance\ benefit\ program\ for\ employees|calcio\ allowance\ benefits\ program\ for\ employees|calcio\ allowance\ benefit\ plan\ for\ staff|calcio\ allowance\ benefits\ plan\ for\ staff|calcio\ allowance\ benefit\ program\ for\ staff|calcio\ allowance\ benefit\ plan\ for\ employees|calcio\ allowance\ benefits\ program\ for\ staff|calcio\ allowance\ benefits\ plan\ for\ employees|calcio\ allowance\ benefit\ for\ our\ staff|calcio\ allowance\ benefits\ for\ our\ staff|calcio\ allowance\ benefit\ for\ our\ team|calcio\ allowance\ benefits\ for\ our\ team|calcio\ allowance\ benefit\ for\ our\ employees|employee\ calcio\ allowance\ benefit\ program|employee\ calcio\ allowance\ benefits\ program|employee\ calcio\ allowance\ benefit\ plan|employees\ calcio\ allowance\ benefit\ program|staff\ calcio\ allowance\ benefit\ program|monthly\ calcio\ allowance\ benefit|monthly\ calcio\ allowance\ benefits|monthly\ calcio\ allowance\ benefit\ program|monthly\ calcio\ allowance\ benefits\ program|monthly\ calcio\ allowance\ benefit\ plan|monthly\ calcio\ allowance\ benefits\ plan|free\ calcio\ allowance\ benefit\ plan|free\ calcio\ allowance\ benefits\ plan|calcio\ allowance\ benefit\ plan\ provided|calcio\ allowance\ benefits\ plan\ provided|calcio\ allowance\ benefit\ program\ provided|calcio\ allowance\ benefit\ package\ provided|our\ calcio\ allowance\ benefits|calcio\-allowance\ benefit\ for\ staff|calcio\-allowance\ benefits\ for\ staff|calcio\-allowance\ benefit\ for\ employees|calcio\-allowance\ benefit\ for\ team|calcio\-allowance\ benefit\ for\ all\ employees|calcio\-allowance\ benefit\ for\ all\ staff|calcio\ allowance\ benefit\ for\ contractors|calcio\ allowance\ benefits\ for\ contractors|calcio\ allowance\ benefit\ scheme|calcio\ allowance\ benefits\ scheme|a\ calcio\-allowance\-benefit|a\ calcio\-allowance\ benefit|a\ calcio\ allowance\-benefit|the\ calcio\-allowance\-benefit|the\ calcio\-allowance\ benefits|the\ calcio\ allowance\-benefits|the\ calcio\-allowance\-benefits|calcio\-allowance\ benefits\ programs|calcio\-allowance\-benefits\ programs|calcio\ allowance\-benefits\ programs|annual\ calcio\ allowance\ benefit|annual\ calcio\ allowance\ benefits|annual\ calcio\ allowance\ benefit\ program|annual\ calcio\ allowance\ benefit\ plan|calcio\ allowance\ benefit\ for\ interns|calcio\ allowance\ benefits\ for\ interns|calcio\ allowance\ benefit\ program\ for\ interns|generous\ calcio\ allowance\ benefit|generous\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ for\ you|calcio\ allowance\ benefits\ for\ you|with\ a\ calcio\ allowance\ benefit|with\ a\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ program\ for\ team|calcio\ allowance\ benefits\ program\ for\ team|calcio\ allowance\ benefit\ plan\ for\ team|calcio\ allowance\ benefits\ plan\ for\ team|calcio\ allowance\ benefit\ program\ for\ the\ team|calcio\ allowance\ benefit\ plan\ for\ the\ team|calcio\ allowance\ benefit\ program\ for\ our\ team|calcio\ allowance\ benefit\ plan\ for\ our\ team|calcio\ allowance\ benefit\ package\ for\ team|calcio\ allowance\ benefits\ package\ for\ team|calcio\ allowance\ benefit\ programs\ for\ team|calcio\ allowance\ benefit\ plans\ for\ team|calcio\ allowance\ benefit\ for\ new\ hires|calcio\ allowance\ benefits\ for\ new\ hires|calcio\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ calcio\ allowance\ benefit|quarterly\ calcio\ allowance\ benefits|quarterly\ calcio\ allowance\ benefit\ program|quarterly\ calcio\ allowance\ benefit\ plan|calcio\ allowances\ benefit|calcio\ allowances\ benefits|calcio\ allowance\ benefit\ monthly|calcio\ allowance\ benefits\ monthly|wellness\ calcio\ allowance\ benefit|calcio\ allowance\ benefit\.\.\.|calcio\ allowance\ benefit\ program\ for\ all\ employees|calcio\ allowance\ benefit\ plan\ for\ all\ staff|calcio\ allowance\ benefit\ package\ for\ employees|calcio\ allowance\ benefit\ program\ for\ contractors|calcio\ allowance\ benefit\ scheme\ for\ employees|calcio\ allowance\ benefit\ for\ all\ team\ members|calcio\ allowance\ benefit\ available\ for\ employees|calcio\ allowance\ benefit\ included\ for\ staff|calcio\ allowance\ benefit\ stipend|calcio\ allowance\ benefit\ of\ \$100|calcio\ allowance\ benefits\ program\ for\ all\ employees|calcio\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ calcio\ allowance\ benefit|free\ monthly\ calcio\ allowance\ benefits|monthly\ free\ calcio\ allowance\ benefit|free\ weekly\ calcio\ allowance\ benefit|free\ annual\ calcio\ allowance\ benefit|free\ quarterly\ calcio\ allowance\ benefit|weekly\ calcio\ allowance\ benefit|weekly\ calcio\ allowance\ benefits|daily\ calcio\ allowance\ benefit|daily\ calcio\ allowance\ benefits|generous\ calcio\ allowance\ benefit\ program|generous\ calcio\ allowance\ benefits\ program|generous\ calcio\ allowance\ benefit\ plan|generous\ calcio\ allowance\ benefit\ package|monthly\ calcio\ allowance\ benefit\ package|monthly\ calcio\ allowance\ benefits\ package|annual\ calcio\ allowance\ benefit\ package|quarterly\ calcio\ allowance\ benefit\ package|weekly\ calcio\ allowance\ benefit\ package|monthly\ calcio\ allowance\ stipend\ benefit|calcio\ allowance\ benefit\ entitlement|calcio\ allowance\ benefits\ entitlement|calcio\ allowance\ benefit\ offer|calcio\ allowance\ benefits\ offer|calcio\ allowance\ benefit\ perk|calcio\ allowance\ benefits\ perk|calcio\ allowance\ benefit\ available\ for\ staff|calcio\ allowance\ benefit\ \(included\)|calcio\ allowance\ benefits\ \(included\)|free\ calcio\ allowance\ benefit\ for\ staff|free\ calcio\ allowance\ benefits\ for\ staff|free\ calcio\ allowance\ benefit\ for\ employees|free\ calcio\ allowance\ benefits\ for\ employees|free\ calcio\ allowance\ benefit\ for\ team|free\ calcio\ allowance\ benefit\ for\ all\ staff|free\ calcio\ allowance\ benefit\ for\ our\ staff|free\ calcio\ allowance\ benefit\ for\ our\ team|our\ calcio\ allowance\ benefit\ program|our\ calcio\ allowance\ benefits\ program|our\ calcio\ allowance\ benefit\ plan|our\ calcio\ allowance\ benefits\ plan|our\ calcio\ allowance\ benefit\ package|our\ calcio\ allowance\ benefits\ package|your\ calcio\ allowance\ benefit\ program|your\ calcio\ allowance\ benefit\ plan|calcio\ allowance\ benefit\ for\ remote\ staff|calcio\ allowance\ benefits\ for\ remote\ staff|calcio\ allowance\ benefit\ for\ remote\ employees|calcio\ allowance\ benefits\ for\ remote\ employees|calcio\ allowance\ benefit\ for\ remote\ team|calcio\ allowance\ benefit\ for\ remote\ workers|calcio\ allowance\ benefit\ for\ remote\ team\ members|remote\ calcio\ allowance\ benefit|remote\ calcio\ allowance\ benefits|remote\ calcio\ allowance\ benefit\ program|calcio\ allowance\ benefit\ for\ hybrid\ staff|calcio\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ calcio\ allowance\ benefit|calcio\ allowance\ benefit\ for\ on\-site\ staff|staff\ calcio\ allowance\ benefit|staff\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ schemes|calcio\ allowance\ benefits\ schemes|calcio\ allowance\ benefit\ of\ \$50|calcio\ allowance\ benefits\ of\ \$50|calcio\ allowance\ benefit\ of\ \$25|calcio\ allowance\ benefit\ of\ \$200|monthly\ free\ calcio\ allowance\ benefits|free\ monthly\ calcio\ allowance\ benefit\ program|with\ calcio\ allowance\ benefits|with\ the\ calcio\ allowance\ benefit|with\ the\ calcio\ allowance\ benefits|our\ calcio\ allowance\ benefit\ for\ staff|our\ calcio\ allowance\ benefits\ for\ staff|our\ calcio\ allowance\ benefit\ for\ employees|our\ calcio\ allowance\ benefit\ for\ team|your\ calcio\ allowance\ benefit\ for\ staff|calcio\ allowance\ benefits\ provided|calcio\ allowance\ benefit\ provided\ for\ staff|weekly\ calcio\ allowance\ benefit\ program|weekly\ calcio\ allowance\ benefits\ program|weekly\ calcio\ allowance\ benefit\ plan|daily\ calcio\ allowance\ benefit\ program|calcio\ allowance\ benefit\ for\ part\-timers|calcio\ allowance\ benefits\ for\ part\-timers|calcio\ allowance\ benefit\ for\ part\-time\ staff|calcio\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ calcio\ allowance\ benefit|complimentary\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ for\ vendors|calcio\ allowance\ benefits\ for\ vendors|calcio\ allowance\ benefit\ onsite|calcio\ allowance\ benefits\ onsite|calcio\ allowance\ benefit\ on\-site|calcio\ allowance\ benefit\ for\ seasonal\ staff|calcio\ allowance\ benefits\ for\ seasonal\ staff|calcio\ allowance\ benefit\ for\ temporary\ staff|calcio\ allowance\ benefits\ for\ temporary\ staff|calcio\ allowance\ benefit\ for\ contract\ staff|calcio\ allowance\ benefits\ for\ contract\ staff|calcio\ allowance\ benefits\ for\ on\-site\ staff|calcio\ allowance\ benefits\ for\ on\-site\ employees|calcio\ allowance\ benefits\ for\ hybrid\ staff|calcio\ allowance\ benefits\ for\ hybrid\ employees|calcio\ allowance\ benefit\ for\ hybrid\ team|calcio\ allowance\ benefits\ for\ hybrid\ team|calcio\ allowance\ benefits\ for\ remote\ workers|calcio\ allowance\ benefit\ for\ on\-site\ team|calcio\ allowance\ benefits\ for\ on\-site\ team|calcio\ allowance\ benefit\ for\ on\-site\ workers|calcio\ allowance\ benefits\ for\ on\-site\ workers|calcio\ allowance\ benefit\ included\ for\ everyone|calcio\ allowance\ benefits\ included\ for\ everyone|calcio\ allowance\ benefit\ \(free\)|calcio\ allowance\ benefits\ \(free\)|calcio\ allowance\ benefit\ for\ seasonal\ employees|calcio\ allowance\ benefit\ for\ temporary\ employees|seasonal\ calcio\ allowance\ benefit|temporary\ calcio\ allowance\ benefit|calcio\ allowance\ benefit\ for\ seasonal\ workers|calcio\ allowance\ benefits\ for\ seasonal\ workers|calcio\ allowance\ benefit\ for\ contract\ workers|calcio\ allowance\ benefits\ for\ contract\ workers|calcio\ allowance\ benefit\ for\ hybrid\ workers|calcio\ allowance\ benefits\ for\ hybrid\ workers|calcio\ allowance\ benefits\ for\ all\ workers|calcio\ allowance\ benefit\ options|calcio\ allowance\ benefits\ options|calcio\ allowance\ benefit\ option|calcio\ allowance\ benefit\ for\ volunteers|calcio\ allowance\ benefits\ for\ volunteers|calcio\ allowance\ benefits\?|calcio\ allowance\ benefits:|calcio\ allowance\ benefits\.|calcio\ allowance\ benefits!|calcio\ allowance\ benefits\)|calcio\ allowance\ benefit\ included\ for\ all|employees\ calcio\ allowance\ benefit|employees\ calcio\ allowance\ benefits|a\ calcio\ allowance\ benefit\ for\ employees|a\ calcio\ allowance\ benefit\ for\ staff|the\ calcio\ allowance\ benefit\ for\ employees|the\ calcio\ allowance\ benefit\ for\ staff|calcio\ allowance\ benefit\ for\ the\ whole\ team|calcio\ allowance\ benefits\ for\ the\ whole\ team|calcio\ allowance\ benefit\ for\ everybody|calcio\ allowance\ benefits\ for\ everybody|paid\ calcio\ allowance\ benefit|paid\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ reimbursement|calcio\ allowance\ benefits\ reimbursement|calcio\ allowance\ benefit\ for\ new\ staff|calcio\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ calcio\ allowance\ benefit|includes\ generous\ calcio\ allowance\ benefit|calcio\ allowance\ benefit\ for\ new\ employees|calcio\ allowance\ benefits\ for\ new\ employees|calcio\ allowance\ benefit\ for\ all|calcio\ allowance\ benefits\ for\ all|calcio\ allowance\ benefit\ for\ the\ staff|calcio\ allowance\ benefits\ for\ the\ staff|calcio\ allowance\ benefit\ for\ the\ employees|calcio\ allowance\ benefits\ for\ the\ employees|calcio\ allowance\ benefit\ for\ people|calcio\ allowance\ benefits\ for\ people|calcio\ allowance\ benefit\ for\ the\ office|calcio\ allowance\ benefits\ for\ the\ office|offers\ calcio\ allowance\ benefit|offers\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ at\ no\ cost|calcio\ allowance\ benefits\ at\ no\ cost|calcio\ allowance\ benefit\ annually|calcio\ allowance\ benefits\ annually|calcio\ allowance\ benefit\ yearly|calcio\ allowance\ benefits\ yearly|calcio\ allowance\ benefit\ for\ staff\ members|calcio\ allowance\ benefits\ for\ staff\ members|calcio\ allowance\ benefit\ of\ \$75|calcio\ allowance\ benefit\ of\ \$150|calcio\ allowance\ benefit\ of\ \$1000|yearly\ calcio\ allowance\ benefit|yearly\ calcio\ allowance\ benefits|we\ offer\ a\ calcio\ allowance\ benefit|we\ offer\ calcio\ allowance\ benefit|calcio\ allowance\ benefit\ applies|calcio\ allowance\ benefits\ apply|calcio\ allowance\ benefit\ eligibility|calcio\ allowance\ benefits\ eligibility|calcio\ allowance\ benefit\ for\ freelancers|calcio\ allowance\ benefits\ for\ freelancers|calcio\ allowance\ benefit\ for\ gig\ workers|calcio\ allowance\ benefit\ for\ shift\ workers|calcio\ allowance\ benefit\ for\ night\ staff|calcio\ allowance\ benefit\ for\ weekend\ staff|calcio\ allowance\ benefit\ for\ hourly\ staff|calcio\ allowance\ benefit\ for\ managers|calcio\ allowance\ benefit\ for\ directors|calcio\ allowance\ benefit\ for\ drivers|calcio\ allowance\ benefit\ for\ nurses|calcio\ allowance\ benefit\ for\ trainees|calcio\ allowance\ benefit\ for\ part\-time\ workers|calcio\ allowance\ benefits\ for\ part\-time\ workers|calcio\ allowance\ benefit\ for\ full\-time\ workers|calcio\ allowance\ benefits\ for\ full\-time\ workers|calcio\ allowance\ benefit\ for\ our\ contractors|calcio\ allowance\ benefits\ for\ our\ contractors|calcio\ allowance\ benefit\ of\ \$250|calcio\ allowance\ benefit\ of\ \$300|calcio\ allowance\ benefit\ worth\ \$100|calcio\ allowance\ benefit\ worth\ \$500|calcio\ allowance\ benefit\ up\ to\ \$100|calcio\ allowance\ benefits\ up\ to\ \$100|calcio\ allowance\ benefit\ \(monthly\)|calcio\ allowance\ benefits\ \(monthly\)|calcio\ allowance\ benefit\ \(remote\)|calcio\ allowance\ benefit\ \(for\ employees\)|calcio\ allowance\ benefit\ subsidy|calcio\ allowance\ benefit\ discount|calcio\ allowance\ benefit\ voucher|subsidized\ calcio\ allowance\ benefit|subsidized\ calcio\ allowance\ benefits|company\ calcio\ allowance\ benefit|company\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ –\ program|calcio\ allowance\ benefit\ –\ included|calcio\ allowance\ benefit!!|calcio\ allowance\ benefits!!|calcio\ allowance\ benefit!\?|calcio\ allowance\ benefit\ for\ students|calcio\ allowance\ benefits\ for\ students|calcio\ allowance\ benefit\ for\ learners|calcio\ allowance\ benefits\ for\ learners|calcio\ allowance\ benefit\ for\ pupils|calcio\ allowance\ benefit\ for\ teachers|calcio\ allowance\ benefit\ for\ parents|calcio\ allowance\ benefit\ for\ graduates|calcio\ allowance\ benefit\ for\ alumni|calcio\ allowance\ benefit\ for\ a\ student|student\ calcio\ allowance\ benefit|student\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ credit|calcio\ allowance\ benefits\ credit|calcio\ allowance\ benefit\ credits|calcio\ allowance\ benefit\ worth\ \$250|calcio\ allowance\ benefits\ worth\ \$250|calcio\ allowance\ benefit\ worth\ \$50|calcio\ allowance\ benefit\ worth\ \$200|calcio\ allowance\ benefit\ worth\ \$75|calcio\ allowance\ benefit\ worth\ \$150|calcio\ allowance\ benefit\ of\ \$500|calcio\ allowance\ benefits\ of\ \$500|calcio\ allowance\ benefit\ up\ to\ \$250|calcio\ allowance\ benefits\ up\ to\ \$250|calcio\ allowance\ benefit\ allowance|calcio\ allowance\ benefits\ allowance|calcio\ allowance\ benefit\ cashback|calcio\ allowance\ benefit\ rebate|calcio\ allowance\ benefit\ refund|calcio\ allowance\ benefit\-programs|calcio\ allowance\ benefits\-programs|calcio\ allowance\ benefit\-plans|calcio\ allowance\ benefit\-packages|calcio\ allowance\ benefit–program|calcio\ allowance\ benefit–programs|calcio\ allowance\ benefit–plan|calcio\ allowance\ benefit–plans|calcio\ allowance\ benefit–package|calcio\ allowance\ benefit–packages|calcio\ allowance\ benefits–program|calcio\ allowance\ benefits–programs|calcio\ allowance\ benefit—program|calcio\ allowance\ benefit—programs|calcio\ allowance\ benefit—plan|calcio\ allowance\ benefit—package|calcio\ allowance\ benefit\ \(staff\)|calcio\ allowance\ benefits\ \(staff\)|calcio\ allowance\ benefit\ \(employees\)|calcio\ allowance\ benefit\ \(team\)|calcio\ allowance\ benefit\ \(all\ staff\)|calcio\ allowance\ benefit\ \(everyone\)|calcio\ allowance\ benefit\ \(for\ staff\)|no\ calcio\ allowance\ benefit|no\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ policy|calcio\ allowance\ benefits\ policy|calcio\ allowance\ benefit\ policies|calcio\ allowance\ benefits–plan|calcio\ allowance\ benefits–plans|calcio\ allowance\ benefits–package|calcio\ allowance\ benefits–packages|calcio\ allowance\ benefits—program|calcio\ allowance\ benefits—programs|calcio\ allowance\ benefits—plan|calcio\ allowance\ benefits—plans|calcio\ allowance\ benefits—package|calcio\ allowance\ benefits—packages|calcio\ allowance\ benefit—plans|calcio\ allowance\ benefit—packages|calcio\ allowance\ benefit\-perk|calcio\ allowance\ benefit\-perks|calcio\ allowance\ benefits\-perk|calcio\ allowance\ benefit\-scheme|calcio\ allowance\ benefit\-schemes|calcio\ allowance\ benefit\-option|calcio\ allowance\ benefit\-options|calcio\ allowance\ benefit\-policy|calcio\ allowance\ benefit\-policies|calcio\ allowance\ benefit\-entitlement|calcio\ allowance\ benefit\-reimbursement|calcio\ allowance\ benefit\-stipend|calcio\ allowance\ benefit\-allowance|a\ calcio\ allowance\ benefit\ plan|a\ calcio\ allowance\ benefit\ plans|a\ calcio\ allowance\ benefit\ package|a\ calcio\ allowance\ benefit\ packages|a\ calcio\ allowance\ benefits\ plan|a\ calcio\ allowance\ benefits\ package|a\ calcio\ allowance\ benefit\ perk|a\ calcio\ allowance\ benefit\ scheme|a\ calcio\ allowance\ benefit\ policy|the\ calcio\ allowance\ benefit\ plan|the\ calcio\ allowance\ benefit\ package|the\ calcio\ allowance\ benefits\ plan|the\ calcio\ allowance\ benefits\ package|the\ calcio\ allowance\ benefit\ perk|the\ calcio\ allowance\ benefit\ scheme|calcio\ allowance\ benefit\ today|calcio\ allowance\ benefits\ today|calcio\ allowance\ benefit\ now|calcio\ allowance\ benefits\ now|calcio\ allowance\ benefit\ plan\ today|calcio\ allowance\ benefit\ program\ today|calcio\ allowance\ benefit\ of\ \$400|calcio\ allowance\ benefits\ of\ \$400|calcio\ allowance\ benefit\ worth\ \$400|calcio\ allowance\ benefits\ worth\ \$400|calcio\ allowance\ benefit\ up\ to\ \$400|calcio\ allowance\ benefits\ up\ to\ \$400|calcio\ allowance\ benefit\ of\ \$600|calcio\ allowance\ benefits\ of\ \$600|calcio\ allowance\ benefit\ worth\ \$600|calcio\ allowance\ benefits\ worth\ \$600|calcio\ allowance\ benefit\ up\ to\ \$600|calcio\ allowance\ benefits\ up\ to\ \$600|calcio\ allowance\ benefit\ of\ \$800|calcio\ allowance\ benefits\ of\ \$800|calcio\ allowance\ benefit\ worth\ \$800|calcio\ allowance\ benefits\ worth\ \$800|calcio\ allowance\ benefit\ up\ to\ \$800|calcio\ allowance\ benefits\ up\ to\ \$800|calcio\ allowance\ benefit\ for\ dads|calcio\ allowance\ benefits\ for\ dads|calcio\ allowance\ benefit\ for\ fathers|calcio\ allowance\ benefits\ for\ fathers|calcio\ allowance\ benefits\ for\ parents|calcio\ allowance\ benefit\ for\ crew|calcio\ allowance\ benefits\ for\ crew|calcio\ allowance\ benefit\ for\ aides|calcio\ allowance\ benefits\ for\ aides|calcio\ allowance\ benefit\ for\ temps|calcio\ allowance\ benefits\ for\ temps|calcio\ allowance\ benefit\ for\ helpers|calcio\ allowance\ benefits\ for\ helpers|calcio\ allowance\ benefit\ for\ apprentices|calcio\ allowance\ benefits\ for\ apprentices|calcio\ allowance\ benefit\ for\ applicants|calcio\ allowance\ benefits\ for\ applicants|calcio\ allowance\ benefit\ for\ candidates|calcio\ allowance\ benefits\ for\ candidates|calcio\ allowance\ benefit\ for\ executives|calcio\ allowance\ benefits\ for\ executives|calcio\ allowance\ benefit\ bonus|calcio\ allowance\ benefits\ bonus|calcio\ allowance\ benefit\ grant|calcio\ allowance\ benefits\ grant|calcio\ allowance\ benefit\ points|calcio\ allowance\ benefits\ points|calcio\ allowance\ benefit\ reward|calcio\ allowance\ benefits\ reward|calcio\ allowance\ benefit\ coverage|calcio\ allowance\ benefits\ coverage|calcio\ allowance\ benefit\ fund|calcio\ allowance\ benefits\ fund|calcio\ allowance\ benefit\ support|calcio\ allowance\ benefits\ support|additional\ calcio\ allowance\ benefit|additional\ calcio\ allowance\ benefits|extra\ calcio\ allowance\ benefit|extra\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ \$400|calcio\ allowance\ benefits\ \$400|calcio\ allowance\ benefit\ \$600|calcio\ allowance\ benefits\ \$600|calcio\ allowance\ benefit\ \$800|calcio\ allowance\ benefits\ \$800|calcio\ allowance\ benefit\ \$900|calcio\ allowance\ benefits\ \$900|calcio\ allowance\ benefit\ of\ \$900|calcio\ allowance\ benefits\ of\ \$900|calcio\ allowance\ benefit\ worth\ \$900|calcio\ allowance\ benefits\ worth\ \$900|calcio\ allowance\ benefit\ up\ to\ \$900|calcio\ allowance\ benefits\ up\ to\ \$900|calcio\ allowance\ benefit\ for\ moms|calcio\ allowance\ benefits\ for\ moms|calcio\ allowance\ benefit\ for\ mothers|calcio\ allowance\ benefits\ for\ mothers|calcio\ allowance\ benefit\ for\ kids|calcio\ allowance\ benefits\ for\ kids|calcio\ allowance\ benefit\ for\ children|calcio\ allowance\ benefits\ for\ children|calcio\ allowance\ benefit\ for\ seniors|calcio\ allowance\ benefits\ for\ seniors|calcio\ allowance\ benefit\ for\ retirees|calcio\ allowance\ benefits\ for\ retirees|calcio\ allowance\ benefit\ for\ veterans|calcio\ allowance\ benefits\ for\ veterans|calcio\ allowance\ benefit\ for\ spouses|calcio\ allowance\ benefits\ for\ spouses|calcio\ allowance\ benefit\ for\ partners|calcio\ allowance\ benefits\ for\ partners|calcio\ allowance\ benefit\ for\ families|calcio\ allowance\ benefits\ for\ families|calcio\ allowance\ benefit\ for\ dependents|calcio\ allowance\ benefits\ for\ dependents|calcio\ allowance\ benefit\ card|calcio\ allowance\ benefits\ card|calcio\ allowance\ benefit\ pass|calcio\ allowance\ benefits\ pass|calcio\ allowance\ benefit\ access|calcio\ allowance\ benefits\ access|calcio\ allowance\ benefit\ entry|calcio\ allowance\ benefits\ entry|calcio\ allowance\ benefit\ \$1000|calcio\ allowance\ benefits\ \$1000|calcio\ allowance\ benefit\ worth\ \$1000|calcio\ allowance\ benefits\ worth\ \$1000|calcio\ allowance\ benefit\ up\ to\ \$1000|calcio\ allowance\ benefits\ up\ to\ \$1000|calcio\ allowance\ benefit\ \$125|calcio\ allowance\ benefits\ \$125|calcio\ allowance\ benefit\ \$175|calcio\ allowance\ benefits\ \$175|calcio\ allowance\ benefit\ for\ grandparents|calcio\ allowance\ benefits\ for\ grandparents|calcio\ allowance\ benefit\ for\ toddlers|calcio\ allowance\ benefits\ for\ toddlers|calcio\ allowance\ benefit\ for\ infants|calcio\ allowance\ benefits\ for\ infants|calcio\ allowance\ benefit\ for\ babies|calcio\ allowance\ benefits\ for\ babies|calcio\ allowance\ benefit\ for\ teens|calcio\ allowance\ benefits\ for\ teens|calcio\ allowance\ benefit\ for\ teenagers|calcio\ allowance\ benefits\ for\ teenagers|calcio\ allowance\ benefit\ for\ adults|calcio\ allowance\ benefits\ for\ adults|calcio\ allowance\ benefit\ for\ women|calcio\ allowance\ benefits\ for\ women|calcio\ allowance\ benefit\ for\ men|calcio\ allowance\ benefits\ for\ men|calcio\ allowance\ benefit\ for\ girls|calcio\ allowance\ benefits\ for\ girls|calcio\ allowance\ benefit\ for\ boys|calcio\ allowance\ benefits\ for\ boys|calcio\ allowance\ benefit\ ticket|calcio\ allowance\ benefits\ ticket|calcio\ allowance\ benefits\ voucher|calcio\ allowance\ benefit\ membership|calcio\ allowance\ benefits\ membership|calcio\ allowance\ benefit\ subscription|calcio\ allowance\ benefits\ subscription|calcio\ allowance\ benefit\ \$1500|calcio\ allowance\ benefits\ \$1500|calcio\ allowance\ benefit\ worth\ \$1500|calcio\ allowance\ benefits\ worth\ \$1500|calcio\ allowance\ benefit\ up\ to\ \$1500|calcio\ allowance\ benefits\ up\ to\ \$1500|calcio\ allowance\ benefit\ \$225|calcio\ allowance\ benefits\ \$225|calcio\ allowance\ benefit\ \$275|calcio\ allowance\ benefits\ \$275|calcio\ allowance\ benefit\ is\ included|calcio\ allowance\ benefits\ are\ included|calcio\ allowance\ benefit\ is\ provided|calcio\ allowance\ benefits\ are\ provided|calcio\ allowance\ benefit\ \-\ included|calcio\ allowance\ benefits\ \-\ included|calcio\ allowance\ benefit\ \-\ provided|calcio\ allowance\ benefits\ \-\ provided|a\ monthly\ calcio\ allowance\ benefit|a\ monthly\ calcio\ allowance\ benefits|the\ monthly\ calcio\ allowance\ benefit|calcio\ allowance\ benefit\ per\ month|calcio\ allowance\ benefits\ per\ month|calcio\ allowance\ benefit\ per\ year|calcio\ allowance\ benefits\ per\ year|calcio\ allowance\ benefit\ \(worth\ \$100\)|calcio\ allowance\ benefits\ \(worth\ \$100\)|calcio\ allowance\ benefit\ \&\ more|calcio\ allowance\ benefits\ \&\ more|calcio\ allowance\ benefit\ from\ day\ one|calcio\ allowance\ benefits\ from\ day\ one|calcio\ allowance\ benefit\ for\ every\ employee|calcio\ allowance\ benefits\ for\ every\ employee|calcio\ allowance\ benefit\ for\ each\ employee|calcio\ allowance\ benefits\ for\ each\ employee|calcio\ allowance\ benefit\ for\ every\ worker|calcio\ allowance\ benefits\ for\ every\ worker|calcio\ allowance\ benefit\ for\ each\ worker|calcio\ allowance\ benefits\ for\ each\ worker|calcio\ allowance\ benefit\ for\ employee|calcio\ allowance\ benefits\ for\ employee|calcio\ allowance\ benefit\ for\ worker|calcio\ allowance\ benefits\ for\ worker|calcio\ allowance\ benefit\ for\ all\ the\ staff|calcio\ allowance\ benefits\ for\ all\ the\ staff|calcio\ allowance\ benefit\ for\ all\ the\ employees|calcio\ allowance\ benefits\ for\ all\ the\ employees|calcio\ allowance\ benefit\ perks|calcio\ allowance\ benefits\ perks|calcio\ allowance\ benefit\ weekly|calcio\ allowance\ benefits\ weekly|calcio\ allowance\ benefit\ \$700|calcio\ allowance\ benefits\ \$700|calcio\ allowance\ benefit\ \$500|calcio\ allowance\ benefits\ \$500|calcio\ allowance\ benefit\ worth\ \$950|calcio\ allowance\ benefits\ worth\ \$950|calcio\ allowance\ benefit\ worth\ \$700|calcio\ allowance\ benefits\ worth\ \$700|calcio\ allowance\ benefit\ up\ to\ \$700|calcio\ allowance\ benefits\ up\ to\ \$700|calcio\ allowance\ benefit\ for\ sons|calcio\ allowance\ benefits\ for\ sons|calcio\ allowance\ benefit\ for\ daughters|calcio\ allowance\ benefits\ for\ daughters|calcio\ allowance\ benefit\ for\ siblings|calcio\ allowance\ benefits\ for\ siblings|calcio\ allowance\ benefit\ for\ brothers|calcio\ allowance\ benefits\ for\ brothers|calcio\ allowance\ benefit\ for\ sisters|calcio\ allowance\ benefits\ for\ sisters|calcio\ allowance\ benefit\ for\ husbands|calcio\ allowance\ benefits\ for\ husbands|calcio\ allowance\ benefit\ for\ wives|calcio\ allowance\ benefits\ for\ wives|calcio\ allowance\ benefit\ for\ grandchildren|calcio\ allowance\ benefits\ for\ grandchildren|calcio\ allowance\ benefit\ for\ nieces|calcio\ allowance\ benefits\ for\ nieces|calcio\ allowance\ benefit\ for\ nephews|calcio\ allowance\ benefits\ for\ nephews|calcio\ allowance\ benefit\ for\ uncles|calcio\ allowance\ benefits\ for\ uncles|calcio\ allowance\ benefit\ for\ aunts|calcio\ allowance\ benefits\ for\ aunts|calcio\ allowance\ benefit\ for\ cousins|calcio\ allowance\ benefits\ for\ cousins|calcio\ allowance\ benefit\ wallet|calcio\ allowance\ benefits\ wallet|calcio\ allowance\ benefit\ gift|calcio\ allowance\ benefits\ gift|calcio\ allowance\ benefit\ coupon|calcio\ allowance\ benefits\ coupon|calcio\ allowance\ benefit\ deal|calcio\ allowance\ benefits\ deal|calcio\ allowance\ benefit\ credit\ card|calcio\ allowance\ benefits\ credit\ card|calcio\ allowance\ benefit\ gift\ card|calcio\ allowance\ benefits\ gift\ card|calcio\ allowance\ benefit\ \$2000|calcio\ allowance\ benefits\ \$2000|calcio\ allowance\ benefit\ worth\ \$2000|calcio\ allowance\ benefits\ worth\ \$2000|calcio\ allowance\ benefit\ up\ to\ \$2000|calcio\ allowance\ benefits\ up\ to\ \$2000|calcio\ allowance\ benefit\ \$325|calcio\ allowance\ benefits\ \$325|calcio\ allowance\ benefit\ \$375|calcio\ allowance\ benefits\ \$375|calcio\ allowance\ benefit…|calcio\ allowance\ benefits…|calcio\ allowance\ benefit\ …|calcio\ allowance\ benefits\ …|calcio\ allowance\ benefit\-|calcio\ allowance\ benefits\-|calcio\ allowance\ benefit\ \-|calcio\ allowance\ benefits\ \-|calcio\ allowance\ benefit–|calcio\ allowance\ benefits–|calcio\ allowance\ benefit—|calcio\ allowance\ benefits—|calcio\ allowance\ benefit\ wallet\ for\ employees|calcio\ allowance\ benefits\ wallet\ for\ employees|calcio\ allowance\ benefit\ wallet\ for\ staff|calcio\ allowance\ benefits\ wallet\ for\ staff|calcio\ allowance\ benefit\ for\ in\-laws|calcio\ allowance\ benefits\ for\ in\-laws|calcio\ allowance\ benefit\ for\ stepchildren|calcio\ allowance\ benefits\ for\ stepchildren|calcio\ allowance\ benefit\ for\ stepkids|calcio\ allowance\ benefits\ for\ stepkids|calcio\ allowance\ benefit\ for\ foster\ children|calcio\ allowance\ benefits\ for\ foster\ children|calcio\ allowance\ benefit\ for\ adopted\ children|calcio\ allowance\ benefits\ for\ adopted\ children|calcio\ allowance\ benefit\ for\ godchildren|calcio\ allowance\ benefits\ for\ godchildren|calcio\ allowance\ benefit\ for\ grandsons|calcio\ allowance\ benefits\ for\ grandsons|calcio\ allowance\ benefit\ for\ granddaughters|calcio\ allowance\ benefits\ for\ granddaughters|calcio\ allowance\ benefit\ for\ great\-grandchildren|calcio\ allowance\ benefits\ for\ great\-grandchildren|calcio\ allowance\ benefit\ for\ parents\-in\-law|calcio\ allowance\ benefits\ for\ parents\-in\-law|calcio\ allowance\ benefit\ for\ mothers\-in\-law|calcio\ allowance\ benefits\ for\ mothers\-in\-law|calcio\ allowance\ benefit\ for\ fathers\-in\-law|calcio\ allowance\ benefits\ for\ fathers\-in\-law|calcio\ allowance\ benefit\ for\ sisters\-in\-law|calcio\ allowance\ benefits\ for\ sisters\-in\-law|calcio\ allowance\ benefit\ for\ brothers\-in\-law|calcio\ allowance\ benefits\ for\ brothers\-in\-law|calcio\ allowance\ benefit\ check|calcio\ allowance\ benefits\ check|calcio\ allowance\ benefit\ payout|calcio\ allowance\ benefits\ payout|calcio\ allowance\ benefit\ app|calcio\ allowance\ benefits\ app|calcio\ allowance\ benefit\ portal|calcio\ allowance\ benefits\ portal|calcio\ allowance\ benefit\ account|calcio\ allowance\ benefits\ account|calcio\ allowance\ benefit\ balance|calcio\ allowance\ benefits\ balance|calcio\ allowance\ benefit\ \$2500|calcio\ allowance\ benefits\ \$2500|calcio\ allowance\ benefit\ worth\ \$2500|calcio\ allowance\ benefits\ worth\ \$2500|calcio\ allowance\ benefit\ up\ to\ \$2500|calcio\ allowance\ benefits\ up\ to\ \$2500|calcio\ allowance\ benefit\ \$100|calcio\ allowance\ benefits\ \$100|calcio\ allowance\ benefit\ \$425|calcio\ allowance\ benefits\ \$425|calcio\ allowance\ benefit\ \$475|calcio\ allowance\ benefits\ \$475|calcio\ allowance\ benefit\ each\ month|calcio\ allowance\ benefits\ each\ month|calcio\ allowance\ benefit\ every\ month|calcio\ allowance\ benefits\ every\ month|calcio\ allowance\ benefit\ each\ year|calcio\ allowance\ benefits\ each\ year|calcio\ allowance\ benefit\ every\ year|calcio\ allowance\ benefits\ every\ year|calcio\ allowance\ benefit\ each\ week|calcio\ allowance\ benefits\ each\ week|calcio\ allowance\ benefit\ every\ week|calcio\ allowance\ benefits\ every\ week|calcio\ allowance\ benefit\ each\ day|calcio\ allowance\ benefits\ each\ day|calcio\ allowance\ benefit\ every\ day|calcio\ allowance\ benefits\ every\ day|calcio\ allowance\ benefit\ per\ week|calcio\ allowance\ benefits\ per\ week|calcio\ allowance\ benefit\ per\ day|calcio\ allowance\ benefits\ per\ day|calcio\ allowance\ benefit;|calcio\ allowance\ benefits;|calcio\ allowance\ benefit,|calcio\ allowance\ benefits,|calcio\ allowance\ benefit\ check\ for\ employees|calcio\ allowance\ benefits\ check\ for\ employees|calcio\ allowance\ benefit\ account\ for\ staff|calcio\ allowance\ benefits\ account\ for\ staff|free\ calcio\ allowance\ benefits\ for\ all\ staff|free\ calcio\ allowance\ benefit\ for\ all\ employees|free\ calcio\ allowance\ benefits\ for\ all\ employees|free\ calcio\ allowance\ benefits\ for\ team|free\ calcio\ allowance\ benefit\ for\ volunteers|free\ calcio\ allowance\ benefits\ for\ volunteers|free\ calcio\ allowance\ benefit\ for\ workers|free\ calcio\ allowance\ benefits\ for\ workers|free\ calcio\ allowance\ benefit\ for\ everyone|free\ calcio\ allowance\ benefits\ for\ everyone|free\ calcio\ allowance\ benefit\ for\ team\ members|free\ calcio\ allowance\ benefits\ for\ team\ members|free\ calcio\ allowance\ benefit\ for\ colleagues|free\ calcio\ allowance\ benefits\ for\ colleagues|includes\ calcio\ allowance\ benefit\ for\ staff|includes\ calcio\ allowance\ benefits\ for\ staff|includes\ calcio\ allowance\ benefit\ for\ employees|includes\ calcio\ allowance\ benefits\ for\ employees|includes\ calcio\ allowance\ benefit\ for\ all\ staff|includes\ calcio\ allowance\ benefits\ for\ all\ staff|includes\ calcio\ allowance\ benefit\ for\ all\ employees|includes\ calcio\ allowance\ benefits\ for\ all\ employees|includes\ calcio\ allowance\ benefit\ for\ team|includes\ calcio\ allowance\ benefits\ for\ team|includes\ calcio\ allowance\ benefit\ for\ volunteers|includes\ calcio\ allowance\ benefits\ for\ volunteers|includes\ calcio\ allowance\ benefit\ for\ workers|includes\ calcio\ allowance\ benefits\ for\ workers|includes\ calcio\ allowance\ benefit\ for\ everyone|includes\ calcio\ allowance\ benefits\ for\ everyone|includes\ calcio\ allowance\ benefit\ for\ team\ members|includes\ calcio\ allowance\ benefits\ for\ team\ members|includes\ calcio\ allowance\ benefit\ for\ colleagues|includes\ calcio\ allowance\ benefits\ for\ colleagues|with\ calcio\ allowance\ benefit\ for\ staff|with\ calcio\ allowance\ benefits\ for\ staff|with\ calcio\ allowance\ benefit\ for\ employees|with\ calcio\ allowance\ benefits\ for\ employees|with\ calcio\ allowance\ benefit\ for\ all\ staff|with\ calcio\ allowance\ benefits\ for\ all\ staff|with\ calcio\ allowance\ benefit\ for\ all\ employees|with\ calcio\ allowance\ benefits\ for\ all\ employees|with\ calcio\ allowance\ benefit\ for\ team|with\ calcio\ allowance\ benefits\ for\ team|with\ calcio\ allowance\ benefit\ for\ volunteers|with\ calcio\ allowance\ benefits\ for\ volunteers|with\ calcio\ allowance\ benefit\ for\ workers|with\ calcio\ allowance\ benefits\ for\ workers|with\ calcio\ allowance\ benefit\ for\ everyone|with\ calcio\ allowance\ benefits\ for\ everyone|with\ calcio\ allowance\ benefit\ for\ team\ members|with\ calcio\ allowance\ benefits\ for\ team\ members|with\ calcio\ allowance\ benefit\ for\ colleagues|with\ calcio\ allowance\ benefits\ for\ colleagues|our\ calcio\ allowance\ benefits\ for\ employees|our\ calcio\ allowance\ benefit\ for\ all\ staff|our\ calcio\ allowance\ benefits\ for\ all\ staff|our\ calcio\ allowance\ benefit\ for\ all\ employees|our\ calcio\ allowance\ benefits\ for\ all\ employees|our\ calcio\ allowance\ benefits\ for\ team|our\ calcio\ allowance\ benefit\ for\ volunteers|our\ calcio\ allowance\ benefits\ for\ volunteers|our\ calcio\ allowance\ benefit\ for\ workers|our\ calcio\ allowance\ benefits\ for\ workers|our\ calcio\ allowance\ benefit\ for\ everyone|our\ calcio\ allowance\ benefits\ for\ everyone|our\ calcio\ allowance\ benefit\ for\ team\ members|our\ calcio\ allowance\ benefits\ for\ team\ members|our\ calcio\ allowance\ benefit\ for\ colleagues|our\ calcio\ allowance\ benefits\ for\ colleagues|your\ calcio\ allowance\ benefits\ for\ staff|your\ calcio\ allowance\ benefit\ for\ employees|your\ calcio\ allowance\ benefits\ for\ employees|your\ calcio\ allowance\ benefit\ for\ all\ staff|your\ calcio\ allowance\ benefits\ for\ all\ staff|your\ calcio\ allowance\ benefit\ for\ all\ employees|your\ calcio\ allowance\ benefits\ for\ all\ employees|your\ calcio\ allowance\ benefit\ for\ team|your\ calcio\ allowance\ benefits\ for\ team|your\ calcio\ allowance\ benefit\ for\ volunteers|your\ calcio\ allowance\ benefits\ for\ volunteers|your\ calcio\ allowance\ benefit\ for\ workers|your\ calcio\ allowance\ benefits\ for\ workers|your\ calcio\ allowance\ benefit\ for\ everyone|your\ calcio\ allowance\ benefits\ for\ everyone|your\ calcio\ allowance\ benefit\ for\ team\ members|your\ calcio\ allowance\ benefits\ for\ team\ members|your\ calcio\ allowance\ benefit\ for\ colleagues|your\ calcio\ allowance\ benefits\ for\ colleagues|calcio\ allowance\ benefit\ for\ widows|calcio\ allowance\ benefits\ for\ widows|calcio\ allowance\ benefit\ for\ widowers|calcio\ allowance\ benefits\ for\ widowers|calcio\ allowance\ benefit\ for\ orphans|calcio\ allowance\ benefits\ for\ orphans|calcio\ allowance\ benefit\ for\ foster\ parents|calcio\ allowance\ benefits\ for\ foster\ parents|calcio\ allowance\ benefit\ for\ single\ parents|calcio\ allowance\ benefits\ for\ single\ parents|calcio\ allowance\ benefit\ for\ new\ parents|calcio\ allowance\ benefits\ for\ new\ parents|calcio\ allowance\ benefit\ for\ expecting\ mothers|calcio\ allowance\ benefits\ for\ expecting\ mothers|calcio\ allowance\ benefit\ for\ pregnant\ women|calcio\ allowance\ benefits\ for\ pregnant\ women|calcio\ allowance\ benefit\ helpline|calcio\ allowance\ benefits\ helpline|calcio\ allowance\ benefit\ hotline|calcio\ allowance\ benefits\ hotline|calcio\ allowance\ benefit\ center|calcio\ allowance\ benefits\ center|calcio\ allowance\ benefit\ centre|calcio\ allowance\ benefits\ centre|calcio\ allowance\ benefit\ office|calcio\ allowance\ benefits\ office|calcio\ allowance\ benefit\ desk|calcio\ allowance\ benefits\ desk|calcio\ allowance\ benefit\ line|calcio\ allowance\ benefits\ line|calcio\ allowance\ benefit\ \$3000|calcio\ allowance\ benefits\ \$3000|calcio\ allowance\ benefit\ worth\ \$3000|calcio\ allowance\ benefits\ worth\ \$3000|calcio\ allowance\ benefit\ up\ to\ \$3000|calcio\ allowance\ benefits\ up\ to\ \$3000|calcio\ allowance\ benefit\ \$525|calcio\ allowance\ benefits\ \$525|calcio\ allowance\ benefit\ \$575|calcio\ allowance\ benefits\ \$575|calcio\ allowance\ benefit\ twice\ a\ month|calcio\ allowance\ benefits\ twice\ a\ month|calcio\ allowance\ benefit\ twice\ a\ year|calcio\ allowance\ benefits\ twice\ a\ year|calcio\ allowance\ benefit\ once\ a\ month|calcio\ allowance\ benefits\ once\ a\ month|calcio\ allowance\ benefit\ once\ a\ year|calcio\ allowance\ benefits\ once\ a\ year|calcio\ allowance\ benefit\.\.|calcio\ allowance\ benefits\.\.|free\ calcio\-allowance\ benefit|free\ calcio\-allowance\ benefits|includes\ calcio\-allowance\ benefit|includes\ calcio\-allowance\ benefits|with\ calcio\-allowance\ benefit|with\ calcio\-allowance\ benefits|our\ calcio\-allowance\ benefit|our\ calcio\-allowance\ benefits|your\ calcio\-allowance\ benefit|your\ calcio\-allowance\ benefits|a\ calcio\-allowance\ benefits|the\ calcio\-allowance\ benefit|monthly\ calcio\-allowance\ benefit|monthly\ calcio\-allowance\ benefits|annual\ calcio\-allowance\ benefit|annual\ calcio\-allowance\ benefits|generous\ calcio\-allowance\ benefit|generous\ calcio\-allowance\ benefits|paid\ calcio\-allowance\ benefit|paid\ calcio\-allowance\ benefits|calcio\-allowance\ benefits\ for\ employees|calcio\-allowance\ benefits\ for\ all\ staff|calcio\-allowance\ benefits\ for\ all\ employees|calcio\-allowance\ benefits\ for\ team|calcio\-allowance\ benefit\ for\ volunteers|calcio\-allowance\ benefits\ for\ volunteers|calcio\-allowance\ benefit\ for\ workers|calcio\-allowance\ benefits\ for\ workers|calcio\-allowance\ benefit\ for\ everyone|calcio\-allowance\ benefits\ for\ everyone|calcio\-allowance\ benefit\ for\ team\ members|calcio\-allowance\ benefits\ for\ team\ members|calcio\-allowance\ benefit\ for\ colleagues|calcio\-allowance\ benefits\ for\ colleagues|calcio\-allowance\ benefit\ for\ contractors|calcio\-allowance\ benefits\ for\ contractors|calcio\-allowance\ benefit\ for\ interns|calcio\-allowance\ benefits\ for\ interns|calcio\-allowance\ benefit\ package|calcio\-allowance\ benefits\ package|calcio\-allowance\ benefit\ scheme|calcio\-allowance\ benefits\ scheme|calcio\-allowance\ benefit\ policy|calcio\-allowance\ benefits\ policy|calcio\-allowance\ benefit\ perk|calcio\-allowance\ benefits\ perk|calcio\-allowance\ benefit\ options|calcio\-allowance\ benefits\ options|calcio\ allowance\ benefit\ \$3500|calcio\ allowance\ benefits\ \$3500|calcio\ allowance\ benefit\ worth\ \$3500|calcio\ allowance\ benefits\ worth\ \$3500|calcio\ allowance\ benefit\ up\ to\ \$3500|calcio\ allowance\ benefits\ up\ to\ \$3500|calcio\ allowance\ benefit\ \$625|calcio\ allowance\ benefits\ \$625|calcio\ allowance\ benefit\ \$675|calcio\ allowance\ benefits\ \$675|calcio\ allowance\ benefit\ for\ stepparents|calcio\ allowance\ benefits\ for\ stepparents|calcio\ allowance\ benefit\ for\ stepmothers|calcio\ allowance\ benefits\ for\ stepmothers|calcio\ allowance\ benefit\ for\ stepfathers|calcio\ allowance\ benefits\ for\ stepfathers|calcio\ allowance\ benefit\ for\ godparents|calcio\ allowance\ benefits\ for\ godparents|calcio\ allowance\ benefit\ for\ godmothers|calcio\ allowance\ benefits\ for\ godmothers|calcio\ allowance\ benefit\ for\ godfathers|calcio\ allowance\ benefits\ for\ godfathers|calcio\ allowance\ benefit\ for\ boyfriends|calcio\ allowance\ benefits\ for\ boyfriends|calcio\ allowance\ benefit\ for\ girlfriends|calcio\ allowance\ benefits\ for\ girlfriends|calcio\ allowance\ benefit\ marketplace|calcio\ allowance\ benefits\ marketplace|calcio\ allowance\ benefit\ store|calcio\ allowance\ benefits\ store|calcio\ allowance\ benefit\ shop|calcio\ allowance\ benefits\ shop|calcio\ allowance\ benefit\ catalog|calcio\ allowance\ benefits\ catalog|calcio\ allowance\ benefit\ catalogue|calcio\ allowance\ benefits\ catalogue|calcio\ allowance\ benefit\ directory|calcio\ allowance\ benefits\ directory|calcio\ allowance\ benefit\ guide|calcio\ allowance\ benefits\ guide|calcio\ allowance\ benefit\ handbook|calcio\ allowance\ benefits\ handbook|calcio\ allowance\ benefit\ every\ other\ month|calcio\ allowance\ benefits\ every\ other\ month|calcio\ allowance\ benefit\ every\ other\ year|calcio\ allowance\ benefits\ every\ other\ year|calcio\ allowance\ benefit\ every\ other\ week|calcio\ allowance\ benefits\ every\ other\ week|calcio\ allowance\ benefit\ twice\ weekly|calcio\ allowance\ benefits\ twice\ weekly|calcio\ allowance\ benefit\ twice\ monthly|calcio\ allowance\ benefits\ twice\ monthly|calcio\ allowance\ benefit\ twice\ yearly|calcio\ allowance\ benefits\ twice\ yearly|calcio\ allowance\ benefit\ once\ weekly|calcio\ allowance\ benefits\ once\ weekly|calcio\ allowance\ benefits\.\.\.|"calcio\ allowance\ benefit"|"calcio\ allowance\ benefits"|'calcio\ allowance\ benefit'|'calcio\ allowance\ benefits'|“calcio\ allowance\ benefit”|“calcio\ allowance\ benefits”|‘calcio\ allowance\ benefit’|‘calcio\ allowance\ benefits’|\[calcio\ allowance\ benefit\]|\[calcio\ allowance\ benefits\]|\{calcio\ allowance\ benefit\}|\{calcio\ allowance\ benefits\}|«calcio\ allowance\ benefit»|«calcio\ allowance\ benefits»|\(calcio\ allowance\ benefit|\(calcio\ allowance\ benefits|\[calcio\ allowance\ benefit|\[calcio\ allowance\ benefits|calcio​\ allowance\ benefit|calcio​\ allowance\ benefits|calcio\ allowance\ bene​fit|calcio\ allowance\ bene​fits|calcio‌\ allowance\ benefit|calcio‌\ allowance\ benefits|calcio\ allowance\ bene‌fit|calcio\ allowance\ bene‌fits|calcio‍\ allowance\ benefit|calcio‍\ allowance\ benefits|calcio\ allowance\ bene‍fit|calcio\ allowance\ bene‍fits|calcio­\ allowance\ benefit|calcio­\ allowance\ benefits|calcio\ allowance\ bene­fit|calcio\ allowance\ bene­fits|calcio⁠\ allowance\ benefit|calcio⁠\ allowance\ benefits|calcio\ allowance\ bene⁠fit|calcio\ allowance\ bene⁠fits|calcio﻿\ allowance\ benefit|calcio﻿\ allowance\ benefits|calcio\ allowance\ bene﻿fit|calcio\ allowance\ bene﻿fits|calcio\ allowance\ benefit\ \&\ perks|calcio\ allowance\ benefits\ \&\ perks|calcio\ allowance\ benefit\ \+\ perks|calcio\ allowance\ benefits\ \+\ perks|calcio\ allowance\ benefit\ \&\ benefits|calcio\ allowance\ benefits\ \&\ benefits|calcio\ allowance\ benefit\ \+\ benefits|calcio\ allowance\ benefits\ \+\ benefits|calcio\ allowance\ benefit\ \&\ extras|calcio\ allowance\ benefits\ \&\ extras|calcio\ allowance\ benefit\ \+\ extras|calcio\ allowance\ benefits\ \+\ extras|plus\ calcio\ allowance\ benefit|plus\ calcio\ allowance\ benefits|plus\ calcio\ allowance\ benefit\ program|plus\ calcio\ allowance\ benefits\ program|also\ calcio\ allowance\ benefit|also\ calcio\ allowance\ benefits|also\ calcio\ allowance\ benefit\ program|also\ calcio\ allowance\ benefits\ program|our\ calcio\ allowance\ benefit\ scheme|our\ calcio\ allowance\ benefits\ scheme|our\ calcio\ allowance\ benefit\ perk|our\ calcio\ allowance\ benefits\ perk|your\ calcio\ allowance\ benefits\ program|your\ calcio\ allowance\ benefits\ plan|your\ calcio\ allowance\ benefit\ package|your\ calcio\ allowance\ benefits\ package|your\ calcio\ allowance\ benefit\ scheme|your\ calcio\ allowance\ benefits\ scheme|your\ calcio\ allowance\ benefit\ perk|your\ calcio\ allowance\ benefits\ perk|the\ calcio\ allowance\ benefits\ program|the\ calcio\ allowance\ benefits\ scheme|the\ calcio\ allowance\ benefits\ perk|a\ calcio\ allowance\ benefits\ scheme|a\ calcio\ allowance\ benefits\ perk|free\ calcio\ allowance\ benefit\ package|free\ calcio\ allowance\ benefits\ package|free\ calcio\ allowance\ benefit\ scheme|free\ calcio\ allowance\ benefits\ scheme|free\ calcio\ allowance\ benefit\ perk|free\ calcio\ allowance\ benefits\ perk|staff\ calcio\ allowance\ benefits\ program|staff\ calcio\ allowance\ benefit\ plan|staff\ calcio\ allowance\ benefits\ plan|staff\ calcio\ allowance\ benefit\ package|staff\ calcio\ allowance\ benefits\ package|staff\ calcio\ allowance\ benefit\ scheme|staff\ calcio\ allowance\ benefits\ scheme|staff\ calcio\ allowance\ benefit\ perk|staff\ calcio\ allowance\ benefits\ perk|employee\ calcio\ allowance\ benefits\ plan|employee\ calcio\ allowance\ benefit\ package|employee\ calcio\ allowance\ benefits\ package|employee\ calcio\ allowance\ benefit\ scheme|employee\ calcio\ allowance\ benefits\ scheme|employee\ calcio\ allowance\ benefit\ perk|employee\ calcio\ allowance\ benefits\ perk|monthly\ calcio\ allowance\ benefit\ scheme|monthly\ calcio\ allowance\ benefits\ scheme|monthly\ calcio\ allowance\ benefit\ perk|monthly\ calcio\ allowance\ benefits\ perk|annual\ calcio\ allowance\ benefits\ program|annual\ calcio\ allowance\ benefits\ plan|annual\ calcio\ allowance\ benefits\ package|annual\ calcio\ allowance\ benefit\ scheme|annual\ calcio\ allowance\ benefits\ scheme|annual\ calcio\ allowance\ benefit\ perk|annual\ calcio\ allowance\ benefits\ perk|generous\ calcio\ allowance\ benefits\ plan|generous\ calcio\ allowance\ benefits\ package|generous\ calcio\ allowance\ benefit\ scheme|generous\ calcio\ allowance\ benefits\ scheme|generous\ calcio\ allowance\ benefit\ perk|generous\ calcio\ allowance\ benefits\ perk|paid\ calcio\ allowance\ benefit\ program|paid\ calcio\ allowance\ benefits\ program|paid\ calcio\ allowance\ benefit\ plan|paid\ calcio\ allowance\ benefits\ plan|paid\ calcio\ allowance\ benefit\ package|paid\ calcio\ allowance\ benefits\ package|paid\ calcio\ allowance\ benefit\ scheme|paid\ calcio\ allowance\ benefits\ scheme|paid\ calcio\ allowance\ benefit\ perk|paid\ calcio\ allowance\ benefits\ perk|includes\ calcio\ allowance\ benefit\ program|includes\ calcio\ allowance\ benefits\ program|includes\ calcio\ allowance\ benefit\ plan|includes\ calcio\ allowance\ benefits\ plan|includes\ calcio\ allowance\ benefit\ package|includes\ calcio\ allowance\ benefits\ package|includes\ calcio\ allowance\ benefit\ scheme|includes\ calcio\ allowance\ benefits\ scheme|includes\ calcio\ allowance\ benefit\ perk|includes\ calcio\ allowance\ benefits\ perk|with\ calcio\ allowance\ benefit\ program|with\ calcio\ allowance\ benefits\ program|with\ calcio\ allowance\ benefit\ plan|with\ calcio\ allowance\ benefits\ plan|with\ calcio\ allowance\ benefit\ package|with\ calcio\ allowance\ benefits\ package|with\ calcio\ allowance\ benefit\ scheme|with\ calcio\ allowance\ benefits\ scheme|with\ calcio\ allowance\ benefit\ perk|with\ calcio\ allowance\ benefits\ perk|calcio\ allowance\ benefit\ for\ fiances|calcio\ allowance\ benefits\ for\ fiances|calcio\ allowance\ benefit\ for\ fiancees|calcio\ allowance\ benefits\ for\ fiancees|calcio\ allowance\ benefit\ for\ roommates|calcio\ allowance\ benefits\ for\ roommates|calcio\ allowance\ benefit\ for\ housemates|calcio\ allowance\ benefits\ for\ housemates|calcio\ allowance\ benefit\ for\ neighbors|calcio\ allowance\ benefits\ for\ neighbors|calcio\ allowance\ benefit\ for\ neighbours|calcio\ allowance\ benefits\ for\ neighbours|calcio\ allowance\ benefit\ for\ guests|calcio\ allowance\ benefits\ for\ guests|calcio\ allowance\ benefit\ for\ visitors|calcio\ allowance\ benefits\ for\ visitors|calcio\ allowance\ benefit\ lounge|calcio\ allowance\ benefits\ lounge|calcio\ allowance\ benefit\ room|calcio\ allowance\ benefits\ room|calcio\ allowance\ benefit\ space|calcio\ allowance\ benefits\ space|calcio\ allowance\ benefit\ area|calcio\ allowance\ benefits\ area|calcio\ allowance\ benefit\ zone|calcio\ allowance\ benefits\ zone|calcio\ allowance\ benefit\ corner|calcio\ allowance\ benefits\ corner|calcio\ allowance\ benefit\ hub|calcio\ allowance\ benefits\ hub|calcio\ allowance\ benefit\ club|calcio\ allowance\ benefits\ club|calcio\ allowance\ benefit\ \$4000|calcio\ allowance\ benefits\ \$4000|calcio\ allowance\ benefit\ worth\ \$4000|calcio\ allowance\ benefits\ worth\ \$4000|calcio\ allowance\ benefit\ up\ to\ \$4000|calcio\ allowance\ benefits\ up\ to\ \$4000|calcio\ allowance\ benefit\ \$725|calcio\ allowance\ benefits\ \$725|calcio\ allowance\ benefit\ \$775|calcio\ allowance\ benefits\ \$775|calcio\ allowance\ benefit\ every\ fortnight|calcio\ allowance\ benefits\ every\ fortnight|calcio\ allowance\ benefit\ fortnightly|calcio\ allowance\ benefits\ fortnightly|calcio\ allowance\ benefit\ biweekly|calcio\ allowance\ benefits\ biweekly|calcio\ allowance\ benefit\ every\ two\ weeks|calcio\ allowance\ benefits\ every\ two\ weeks|calcio\ allowance\ benefit\ every\ two\ months|calcio\ allowance\ benefits\ every\ two\ months|calcio\ allowance\ benefit\~|calcio\ allowance\ benefits\~|calcio\ allowance\ benefit\*|calcio\ allowance\ benefits\*|calcio\ allowance\ benefit\ for\ landlords|calcio\ allowance\ benefits\ for\ landlords|calcio\ allowance\ benefit\ for\ landladies|calcio\ allowance\ benefits\ for\ landladies|calcio\ allowance\ benefit\ for\ tenants|calcio\ allowance\ benefits\ for\ tenants|calcio\ allowance\ benefit\ for\ renters|calcio\ allowance\ benefits\ for\ renters|calcio\ allowance\ benefit\ for\ homeowners|calcio\ allowance\ benefits\ for\ homeowners|calcio\ allowance\ benefit\ for\ residents|calcio\ allowance\ benefits\ for\ residents|calcio\ allowance\ benefit\ for\ occupants|calcio\ allowance\ benefits\ for\ occupants|calcio\ allowance\ benefit\ for\ dwellers|calcio\ allowance\ benefits\ for\ dwellers|calcio\ allowance\ benefit\ for\ lodgers|calcio\ allowance\ benefits\ for\ lodgers|calcio\ allowance\ benefit\ for\ boarders|calcio\ allowance\ benefits\ for\ boarders|calcio\ allowance\ benefit\ arena|calcio\ allowance\ benefits\ arena|calcio\ allowance\ benefit\ stadium|calcio\ allowance\ benefits\ stadium|calcio\ allowance\ benefit\ venue|calcio\ allowance\ benefits\ venue|calcio\ allowance\ benefit\ campus|calcio\ allowance\ benefits\ campus|calcio\ allowance\ benefit\ facility|calcio\ allowance\ benefits\ facility|calcio\ allowance\ benefit\ complex|calcio\ allowance\ benefits\ complex|calcio\ allowance\ benefit\ pavilion|calcio\ allowance\ benefits\ pavilion|calcio\ allowance\ benefit\ terrace|calcio\ allowance\ benefits\ terrace|calcio\ allowance\ benefit\ balcony|calcio\ allowance\ benefits\ balcony|calcio\ allowance\ benefit\ deck|calcio\ allowance\ benefits\ deck|calcio\ allowance\ benefit\ patio|calcio\ allowance\ benefits\ patio|calcio\ allowance\ benefit\ \$4500|calcio\ allowance\ benefits\ \$4500|calcio\ allowance\ benefit\ worth\ \$4500|calcio\ allowance\ benefits\ worth\ \$4500|calcio\ allowance\ benefit\ up\ to\ \$4500|calcio\ allowance\ benefits\ up\ to\ \$4500|calcio\ allowance\ benefit\ \$825|calcio\ allowance\ benefits\ \$825|calcio\ allowance\ benefit\ \$875|calcio\ allowance\ benefits\ \$875|calcio\ allowance\ benefit\ each\ quarter|calcio\ allowance\ benefits\ each\ quarter|calcio\ allowance\ benefit\ per\ quarter|calcio\ allowance\ benefits\ per\ quarter|calcio\ allowance\ benefit\ every\ semester|calcio\ allowance\ benefits\ every\ semester|calcio\ allowance\ benefit\ each\ semester|calcio\ allowance\ benefits\ each\ semester|calcio\ allowance\ benefit\ per\ semester|calcio\ allowance\ benefits\ per\ semester|calcio\ allowance\ benefit\ every\ trimester|calcio\ allowance\ benefits\ every\ trimester|calcio\ allowance\ benefit\^|calcio\ allowance\ benefits\^|calcio\ allowance\ benefit\#|calcio\ allowance\ benefits\#|calcio\ allowance\ benefit@|calcio\ allowance\ benefits@|•calcio\ allowance\ benefit|•calcio\ allowance\ benefits|\*\ calcio\ allowance\ benefit|\*\ calcio\ allowance\ benefits|>\ calcio\ allowance\ benefit|>\ calcio\ allowance\ benefits|—\ calcio\ allowance\ benefit|—\ calcio\ allowance\ benefits|–\ calcio\ allowance\ benefit|–\ calcio\ allowance\ benefits|enjoy\ calcio\ allowance\ benefit|enjoy\ calcio\ allowance\ benefits|enjoy\ calcio\ allowance\ benefit\ program|enjoy\ calcio\ allowance\ benefits\ program|get\ calcio\ allowance\ benefit|get\ calcio\ allowance\ benefits|get\ calcio\ allowance\ benefit\ program|get\ calcio\ allowance\ benefits\ program|receive\ calcio\ allowance\ benefit|receive\ calcio\ allowance\ benefits|receive\ calcio\ allowance\ benefit\ program|receive\ calcio\ allowance\ benefits\ program|offering\ calcio\ allowance\ benefit|offering\ calcio\ allowance\ benefits|offering\ calcio\ allowance\ benefit\ program|offering\ calcio\ allowance\ benefits\ program|providing\ calcio\ allowance\ benefit|providing\ calcio\ allowance\ benefits|providing\ calcio\ allowance\ benefit\ program|providing\ calcio\ allowance\ benefits\ program|featuring\ calcio\ allowance\ benefit|featuring\ calcio\ allowance\ benefits|featuring\ calcio\ allowance\ benefit\ program|featuring\ calcio\ allowance\ benefits\ program|calcio\ allowance\ benefit\ \&\ rewards|calcio\ allowance\ benefits\ \&\ rewards|calcio\ allowance\ benefit\ \+\ rewards|calcio\ allowance\ benefits\ \+\ rewards|calcio\ allowance\ benefit\ \&\ savings|calcio\ allowance\ benefits\ \&\ savings|calcio\ allowance\ benefit\ \+\ savings|calcio\ allowance\ benefits\ \+\ savings|calcio\ allowance\ benefit\ \&\ discounts|calcio\ allowance\ benefits\ \&\ discounts|calcio\ allowance\ benefit\ \+\ discounts|calcio\ allowance\ benefits\ \+\ discounts|‹calcio\ allowance\ benefit›|‹calcio\ allowance\ benefits›|„calcio\ allowance\ benefit“|„calcio\ allowance\ benefits“|〈calcio\ allowance\ benefit〉|〈calcio\ allowance\ benefits〉|​calcio\ allowance\ benefit|​calcio\ allowance\ benefits|calcio\ allowance\ benefit​|calcio\ allowance\ benefits​|⁠calcio\ allowance\ benefit|⁠calcio\ allowance\ benefits|calcio\ allowance\ benefit⁠|calcio\ allowance\ benefits⁠|﻿calcio\ allowance\ benefit|﻿calcio\ allowance\ benefits|calcio\ allowance\ benefit﻿|calcio\ allowance\ benefits﻿|great\ calcio\ allowance\ benefit|great\ calcio\ allowance\ benefits|great\ calcio\ allowance\ benefit\ program|discounted\ calcio\ allowance\ benefit|discounted\ calcio\ allowance\ benefits|discounted\ calcio\ allowance\ benefit\ program|employer\-paid\ calcio\ allowance\ benefit|employer\-paid\ calcio\ allowance\ benefits|employer\-paid\ calcio\ allowance\ benefit\ program|company\-paid\ calcio\ allowance\ benefit|company\-paid\ calcio\ allowance\ benefits|company\-paid\ calcio\ allowance\ benefit\ program|exclusive\ calcio\ allowance\ benefit|exclusive\ calcio\ allowance\ benefits|exclusive\ calcio\ allowance\ benefit\ program|premium\ calcio\ allowance\ benefit|premium\ calcio\ allowance\ benefits|premium\ calcio\ allowance\ benefit\ program|calcio\ allowance\ benefit\ after\ probation|calcio\ allowance\ benefits\ after\ probation|calcio\ allowance\ benefit\ for\ part\-time\ employees|calcio\ allowance\ benefits\ for\ part\-time\ employees|calcio\ allowance\ benefit\ for\ full\-time\ employees|calcio\ allowance\ benefits\ for\ full\-time\ employees|calcio\ allowance\ benefit\?\?|calcio\ allowance\ benefits\?\?|calcio\ allowance\ benefits!\?|calcio\ allowance\ benefit\ for\ customers|calcio\ allowance\ benefits\ for\ customers|calcio\ allowance\ benefit\ for\ clients|calcio\ allowance\ benefits\ for\ clients|calcio\ allowance\ benefits\ for\ members|calcio\ allowance\ benefit\ for\ subscribers|calcio\ allowance\ benefits\ for\ subscribers|calcio\ allowance\ benefit\ for\ patrons|calcio\ allowance\ benefits\ for\ patrons|calcio\ allowance\ benefit\ for\ shoppers|calcio\ allowance\ benefits\ for\ shoppers|calcio\ allowance\ benefit\ for\ buyers|calcio\ allowance\ benefits\ for\ buyers|calcio\ allowance\ benefit\ for\ users|calcio\ allowance\ benefits\ for\ users|calcio\ allowance\ benefit\ studio|calcio\ allowance\ benefits\ studio|calcio\ allowance\ benefit\ gymnasium|calcio\ allowance\ benefits\ gymnasium|calcio\ allowance\ benefit\ courtyard|calcio\ allowance\ benefits\ courtyard|calcio\ allowance\ benefit\ garden|calcio\ allowance\ benefits\ garden|calcio\ allowance\ benefit\ rooftop|calcio\ allowance\ benefits\ rooftop|calcio\ allowance\ benefit\ clubhouse|calcio\ allowance\ benefits\ clubhouse|calcio\ allowance\ benefit\ lodge|calcio\ allowance\ benefits\ lodge|calcio\ allowance\ benefit\ resort|calcio\ allowance\ benefits\ resort|calcio\ allowance\ benefit\ \$5000|calcio\ allowance\ benefits\ \$5000|calcio\ allowance\ benefit\ worth\ \$5000|calcio\ allowance\ benefits\ worth\ \$5000|calcio\ allowance\ benefit\ up\ to\ \$5000|calcio\ allowance\ benefits\ up\ to\ \$5000|calcio\ allowance\ benefit\ \$925|calcio\ allowance\ benefits\ \$925|calcio\ allowance\ benefit\ \$975|calcio\ allowance\ benefits\ \$975|calcio\ allowance\ benefit\ per\ annum|calcio\ allowance\ benefits\ per\ annum|calcio\ allowance\ benefit\ each\ trimester|calcio\ allowance\ benefits\ each\ trimester|calcio\ allowance\ benefit\ per\ trimester|calcio\ allowance\ benefits\ per\ trimester|calcio\ allowance\ benefit\ every\ academic\ year|calcio\ allowance\ benefits\ every\ academic\ year|calcio\ allowance\ benefit\ each\ academic\ year|calcio\ allowance\ benefits\ each\ academic\ year|claim\ calcio\ allowance\ benefit|claim\ calcio\ allowance\ benefits|redeem\ calcio\ allowance\ benefit|redeem\ calcio\ allowance\ benefits|unlock\ calcio\ allowance\ benefit|unlock\ calcio\ allowance\ benefits|access\ calcio\ allowance\ benefit|access\ calcio\ allowance\ benefits|explore\ calcio\ allowance\ benefit|explore\ calcio\ allowance\ benefits|discover\ calcio\ allowance\ benefit|discover\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ \&\ bonuses|calcio\ allowance\ benefits\ \&\ bonuses|calcio\ allowance\ benefit\ \+\ bonuses|calcio\ allowance\ benefits\ \+\ bonuses|calcio\ allowance\ benefit\ \&\ offers|calcio\ allowance\ benefits\ \&\ offers|calcio\ allowance\ benefit\ \+\ offers|calcio\ allowance\ benefits\ \+\ offers|calcio\ allowance\ benefit\ \&\ deals|calcio\ allowance\ benefits\ \&\ deals|calcio\ allowance\ benefit\ \+\ deals|calcio\ allowance\ benefits\ \+\ deals|《calcio\ allowance\ benefit》|《calcio\ allowance\ benefits》|「calcio\ allowance\ benefit」|「calcio\ allowance\ benefits」|【calcio\ allowance\ benefit】|【calcio\ allowance\ benefits】|calcio\ allowance\ benefit%|calcio\ allowance\ benefits%|amazing\ calcio\ allowance\ benefit|amazing\ calcio\ allowance\ benefits|amazing\ calcio\ allowance\ benefit\ program|wonderful\ calcio\ allowance\ benefit|wonderful\ calcio\ allowance\ benefits|wonderful\ calcio\ allowance\ benefit\ program|outstanding\ calcio\ allowance\ benefit|outstanding\ calcio\ allowance\ benefits|outstanding\ calcio\ allowance\ benefit\ program|exceptional\ calcio\ allowance\ benefit|exceptional\ calcio\ allowance\ benefits|exceptional\ calcio\ allowance\ benefit\ program|special\ calcio\ allowance\ benefit|special\ calcio\ allowance\ benefits|special\ calcio\ allowance\ benefit\ program|unique\ calcio\ allowance\ benefit|unique\ calcio\ allowance\ benefits|unique\ calcio\ allowance\ benefit\ program|\$200\ calcio\ allowance\ benefit|\$200\ calcio\ allowance\ benefits|\$500\ calcio\ allowance\ benefit|\$500\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ up\ to\ \$500|calcio\ allowance\ benefits\ up\ to\ \$500|calcio\ allowance\ benefit\ on\ fridays|calcio\ allowance\ benefits\ on\ fridays|calcio\ allowance\ benefit\ on\ weekends|calcio\ allowance\ benefits\ on\ weekends|calcio\ allowance\ benefit\ every\ friday|calcio\ allowance\ benefit\ each\ friday|calcio\ allowance\ benefit\ for\ athletes|calcio\ allowance\ benefits\ for\ athletes|calcio\ allowance\ benefit\ for\ players|calcio\ allowance\ benefits\ for\ players|calcio\ allowance\ benefit\ for\ coaches|calcio\ allowance\ benefits\ for\ coaches|calcio\ allowance\ benefit\ for\ referees|calcio\ allowance\ benefits\ for\ referees|calcio\ allowance\ benefit\ for\ spectators|calcio\ allowance\ benefits\ for\ spectators|calcio\ allowance\ benefit\ for\ fans|calcio\ allowance\ benefits\ for\ fans|calcio\ allowance\ benefit\ for\ supporters|calcio\ allowance\ benefits\ for\ supporters|calcio\ allowance\ benefit\ field|calcio\ allowance\ benefits\ field|calcio\ allowance\ benefit\ court|calcio\ allowance\ benefits\ court|calcio\ allowance\ benefit\ pitch|calcio\ allowance\ benefits\ pitch|calcio\ allowance\ benefit\ rink|calcio\ allowance\ benefits\ rink|calcio\ allowance\ benefit\ pool|calcio\ allowance\ benefits\ pool|calcio\ allowance\ benefit\ track|calcio\ allowance\ benefits\ track|calcio\ allowance\ benefit\ trail|calcio\ allowance\ benefits\ trail|calcio\ allowance\ benefit\ beach|calcio\ allowance\ benefits\ beach|calcio\ allowance\ benefit\ \$5500|calcio\ allowance\ benefits\ \$5500|calcio\ allowance\ benefit\ worth\ \$5500|calcio\ allowance\ benefits\ worth\ \$5500|calcio\ allowance\ benefit\ up\ to\ \$5500|calcio\ allowance\ benefits\ up\ to\ \$5500|calcio\ allowance\ benefit\ \$1025|calcio\ allowance\ benefits\ \$1025|calcio\ allowance\ benefit\ \$1075|calcio\ allowance\ benefits\ \$1075|calcio\ allowance\ benefit\ each\ season|calcio\ allowance\ benefits\ each\ season|calcio\ allowance\ benefit\ per\ season|calcio\ allowance\ benefits\ per\ season|calcio\ allowance\ benefit\ every\ term|calcio\ allowance\ benefits\ every\ term|calcio\ allowance\ benefit\ each\ term|calcio\ allowance\ benefits\ each\ term|calcio\ allowance\ benefit\ per\ term|calcio\ allowance\ benefits\ per\ term|join\ calcio\ allowance\ benefit|join\ calcio\ allowance\ benefits|try\ calcio\ allowance\ benefit|try\ calcio\ allowance\ benefits|book\ calcio\ allowance\ benefit|book\ calcio\ allowance\ benefits|reserve\ calcio\ allowance\ benefit|reserve\ calcio\ allowance\ benefits|schedule\ calcio\ allowance\ benefit|schedule\ calcio\ allowance\ benefits|attend\ calcio\ allowance\ benefit|attend\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ \&\ prizes|calcio\ allowance\ benefits\ \&\ prizes|calcio\ allowance\ benefit\ \+\ prizes|calcio\ allowance\ benefits\ \+\ prizes|calcio\ allowance\ benefit\ \&\ gifts|calcio\ allowance\ benefits\ \&\ gifts|calcio\ allowance\ benefit\ \+\ gifts|calcio\ allowance\ benefits\ \+\ gifts|calcio\ allowance\ benefit\ \&\ treats|calcio\ allowance\ benefits\ \&\ treats|calcio\ allowance\ benefit\ \+\ treats|calcio\ allowance\ benefits\ \+\ treats|〔calcio\ allowance\ benefit〕|〔calcio\ allowance\ benefits〕|『calcio\ allowance\ benefit』|『calcio\ allowance\ benefits』|calcio\ allowance\ benefit_|calcio\ allowance\ benefits_|calcio\ allowance\ benefit>|calcio\ allowance\ benefits>|our\ weekly\ calcio\ allowance\ benefit|our\ weekly\ calcio\ allowance\ benefits|our\ monthly\ calcio\ allowance\ benefit|our\ monthly\ calcio\ allowance\ benefits|calcio\ allowance\ benefits\ of\ \$75|weekly\ calcio\ allowance\ benefits\ package|calcio\ allowance\ benefit\ for\ casual\ staff|calcio\ allowance\ benefits\ for\ casual\ staff|calcio\ allowance\ benefit\ for\ agency\ staff|calcio\ allowance\ benefits\ for\ agency\ staff|calcio\ allowance\ benefit\ for\ associates|calcio\ allowance\ benefits\ for\ associates|calcio\ allowance\ benefit\ for\ consultants|calcio\ allowance\ benefits\ for\ consultants|calcio\ allowance\ benefit\ for\ bar\ staff|calcio\ allowance\ benefits\ for\ bar\ staff|calcio\ allowance\ benefit\ for\ leadership|calcio\ allowance\ benefits\ for\ leadership|calcio\ allowance\ benefit\ for\ supervisors|calcio\ allowance\ benefits\ for\ supervisors|calcio\ allowance\ benefit\ of\ 200\ dollars|calcio\ allowance\ benefits\ of\ 200\ dollars|calcio\ allowance\ benefit\ for\ employees\ only|calcio\ allowance\ benefits\ for\ employees\ only|calcio\ allowance\ benefit\ up\ to\ \$50|calcio\ allowance\ benefits\ up\ to\ \$50|calcio\ allowance\ benefit\ \$50|calcio\ allowance\ benefits\ \$50|calcio\ allowance\ benefit\ \-\ free|calcio\ allowance\ benefits\ \-\ free|calcio\ allowance\ benefit\ starting\ now|calcio\ allowance\ benefits\ starting\ now|unlimited\ calcio\ allowance\ benefit|unlimited\ calcio\ allowance\ benefits|unlimited\ calcio\ allowance\ benefit\ program|full\ calcio\ allowance\ benefit|full\ calcio\ allowance\ benefits|full\ calcio\ allowance\ benefit\ program|comprehensive\ calcio\ allowance\ benefit|comprehensive\ calcio\ allowance\ benefits|comprehensive\ calcio\ allowance\ benefit\ program|onsite\ calcio\ allowance\ benefit|onsite\ calcio\ allowance\ benefits|onsite\ calcio\ allowance\ benefit\ program|on\-site\ calcio\ allowance\ benefit|on\-site\ calcio\ allowance\ benefits|on\-site\ calcio\ allowance\ benefit\ program|calcio\ allowance\ benefit\ programme|calcio\ allowance\ benefits\ programme|calcio\ allowance\ benefit\ programmes|calcio\ allowance\ benefit\ \(annual\)|calcio\ allowance\ benefits\ \(annual\)|calcio\ allowance\ benefit\ covered|calcio\ allowance\ benefits\ covered|calcio\ allowance\ benefit\ upon\ joining|calcio\ allowance\ benefits\ upon\ joining|calcio\ allowance\ benefit\ on\ joining|calcio\ allowance\ benefit\ when\ you\ join|calcio\ allowance\ benefit\ program:|calcio\ allowance\ benefit\ program\?|calcio\ allowance\ benefits\ program:|\*\*calcio\ allowance\ benefit\ program\*\*|\*calcio\ allowance\ benefit\ program\*|calcio\ allowance\ benefit\ deals|calcio\ allowance\ benefit\ offers|calcio\ allowance\ benefits\ deals|calcio\ allowance\ benefits\ offers|calcio\ allowance\ benefit\ included\?|calcio\ allowance\ benefits\ included\?|calcio\ allowance\ benefit\ guaranteed|calcio\ allowance\ benefits\ guaranteed|calcio\ allowance\ benefit\ on\ us|calcio\ allowance\ benefits\ on\ us|calcio\ allowance\ benefit\ too|calcio\ allowance\ benefits\ too|calcio\ allowance\ benefit\ in\ pay|calcio\ allowance\ benefits\ in\ pay|calcio\ allowance\ benefit\ \(level\ 2\)|calcio\ allowance\ benefits\ \(level\ 2\)|calcio\ allowance\ benefit\ level\ 2|calcio\ allowance\ benefits\ level\ 2|calcio\ allowance\ benefit\ \(level\ 3\)|calcio\ allowance\ benefit\ level\ 3|calcio\ allowance\ benefit\ \(optional\)|calcio\ allowance\ benefits\ \(optional\)|calcio\ allowance\ benefit\ \(voluntary\)|calcio\ allowance\ benefits\ \(voluntary\)|calcio\ allowance\ benefit\ \(elective\)|calcio\ allowance\ benefits\ \(elective\)|calcio\ allowance\ benefit\ \(extra\)|calcio\ allowance\ benefits\ \(extra\)|calcio\ allowance\ benefit\ \(bonus\)|calcio\ allowance\ benefits\ \(bonus\)|calcio\ allowance\ benefit\ \(additional\)|calcio\ allowance\ benefits\ \(additional\)|calcio\ allowance\ benefit\ \(available\)|calcio\ allowance\ benefits\ \(available\)|calcio\ allowance\ benefit\ \(offered\)|calcio\ allowance\ benefits\ \(offered\)|calcio\ allowance\ benefit\ \(provided\)|calcio\ allowance\ benefits\ \(provided\)|calcio\ allowance\ benefit\ \(complimentary\)|calcio\ allowance\ benefits\ \(complimentary\)|calcio\ allowance\ benefit\ \(free\ of\ charge\)|calcio\ allowance\ benefits\ \(free\ of\ charge\)|calcio\ allowance\ benefit\ \(at\ no\ cost\)|calcio\ allowance\ benefits\ \(at\ no\ cost\)|calcio\ allowance\ benefit\ \(where\ applicable\)|calcio\ allowance\ benefits\ \(where\ applicable\)|calcio\ allowance\ benefit\ \(subject\ to\ availability\)|calcio\ allowance\ benefits\ \(subject\ to\ availability\)|calcio\ allowance\ benefit\ \(terms\ apply\)|calcio\ allowance\ benefits\ \(terms\ apply\)|calcio\ allowance\ benefit\ optional|calcio\ allowance\ benefits\ optional|optional\ calcio\ allowance\ benefit|optional\ calcio\ allowance\ benefits|calcio\ allowance\ optional\ benefit|calcio\ allowance\ optional\ benefits|calcio\ allowance\ benefit\ as\ an\ extra|calcio\ allowance\ benefits\ as\ an\ extra|calcio\ allowance\ benefit\ as\ a\ bonus|calcio\ allowance\ benefits\ as\ a\ bonus|calcio\ allowance\ benefit\ where\ applicable|calcio\ allowance\ benefits\ where\ applicable|calcio\ allowance\ benefit\ subject\ to\ availability|calcio\ allowance\ benefits\ subject\ to\ availability|calcio\ allowance\ benefit\ terms\ apply|calcio\ allowance\ benefits\ terms\ apply|calcio\ allowance\ benefit\ at\ no\ extra\ cost|calcio\ allowance\ benefits\ at\ no\ extra\ cost|calcio\ allowance\ benefit\ free\ of\ charge|calcio\ allowance\ benefits\ free\ of\ charge|calcio\ allowance\ benefit\ at\ no\ charge|calcio\ allowance\ benefits\ at\ no\ charge|calcio\ allowance\ benefit\ as\ part\ of\ compensation|calcio\ allowance\ benefits\ as\ part\ of\ compensation|calcio\ allowance\ benefit\ available\ now|calcio\ allowance\ benefits\ available\ now|calcio\ allowance\ benefit\ to\ employees|calcio\ allowance\ benefits\ to\ employees|calcio\ allowance\ benefit\ offering|calcio\ allowance\ benefits\ offering|calcio\ allowance\ benefit\ as\ well|calcio\ allowance\ benefits\ as\ well|calcio\ allowance\ benefit\ daily|calcio\ allowance\ benefits\ daily|calcio\ allowance\ benefit\ at\ work|calcio\ allowance\ benefits\ at\ work|calcio\ allowance\ benefit\ on\ site|calcio\ allowance\ benefits\ on\ site|calcio\ allowance\ benefit\ program\ at\ work|calcio\ allowance\ benefit\ program\ on\ site|calcio\ allowance\ benefit—included|calcio\ allowance\ benefits—included|calcio\ allowance\ benefit\ \&\ program|calcio\ allowance\ benefits\ \&\ program|calcio\ allowance\ benefit\ \(no\ cost\)|calcio\ allowance\ benefits\ \(no\ cost\)|calcio\ allowance\ benefit\ for\ the\ season|calcio\ allowance\ benefits\ for\ the\ season|calcio\ allowance\ benefit\ annual|calcio\ allowance\ benefits\ annual|eligible\ for\ calcio\ allowance\ benefit|eligible\ for\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ eligible|calcio\ allowance\ benefits\ eligible|free\ calcio\ allowance\ benefit\ \(optional\)|free\ calcio\ allowance\ benefits\ \(optional\)|calcio\ allowance\ benefit\ \(perk\)|calcio\ allowance\ benefits\ \(perk\)|calcio\ allowance\ benefit\ \(yearly\)|calcio\ allowance\ benefits\ \(yearly\)|calcio\ allowance\ benefit\ \(seasonal\)|calcio\ allowance\ benefits\ \(seasonal\)|calcio\ allowance\ benefit\ \(unlimited\)|calcio\ allowance\ benefits\ \(unlimited\)|calcio\ allowance\ benefit\ \(for\ all\)|calcio\ allowance\ benefits\ \(for\ all\)|calcio\ allowance\ benefit\ \(season\)|calcio\ allowance\ benefits\ \(season\)|calcio\ allowance\ benefit\ for\ cousin|calcio\ allowance\ benefits\ for\ cousin|calcio\ allowance\ benefit\ for\ son|calcio\ allowance\ benefits\ for\ son|calcio\ allowance\ benefit\ for\ daughter|calcio\ allowance\ benefits\ for\ daughter|calcio\ allowance\ benefit\ for\ brother|calcio\ allowance\ benefits\ for\ brother|calcio\ allowance\ benefit\ for\ sister|calcio\ allowance\ benefits\ for\ sister|calcio\ allowance\ benefit\ for\ husband|calcio\ allowance\ benefits\ for\ husband|calcio\ allowance\ benefit\ for\ wife|calcio\ allowance\ benefits\ for\ wife|calcio\ allowance\ benefit\ for\ niece|calcio\ allowance\ benefits\ for\ niece|calcio\ allowance\ benefit\ for\ nephew|calcio\ allowance\ benefits\ for\ nephew|calcio\ allowance\ benefit\ for\ uncle|calcio\ allowance\ benefits\ for\ uncle|calcio\ allowance\ benefit\ for\ aunt|calcio\ allowance\ benefits\ for\ aunt|calcio\ allowance\ benefit\ for\ grandchild|calcio\ allowance\ benefits\ for\ grandchild|calcio\ allowance\ benefit\ for\ sibling|calcio\ allowance\ benefits\ for\ sibling|calcio\ allowance\ benefit\ for\ parent|calcio\ allowance\ benefits\ for\ parent|calcio\ allowance\ benefit\ for\ mother|calcio\ allowance\ benefits\ for\ mother|calcio\ allowance\ benefit\ for\ father|calcio\ allowance\ benefits\ for\ father|calcio\ allowance\ benefit\ for\ child|calcio\ allowance\ benefits\ for\ child|calcio\ allowance\ benefit\ for\ spouse|calcio\ allowance\ benefits\ for\ spouse|calcio\ allowance\ benefit\ for\ partner|calcio\ allowance\ benefits\ for\ partner|calcio\ allowance\ benefit\ for\ dependent|calcio\ allowance\ benefits\ for\ dependent|calcio\ allowance\ benefit\ for\ retiree|calcio\ allowance\ benefits\ for\ retiree|calcio\ allowance\ benefit\ for\ veteran|calcio\ allowance\ benefits\ for\ veteran|calcio\ allowance\ benefit\ for\ senior|calcio\ allowance\ benefits\ for\ senior|calcio\ allowance\ benefit\ for\ grandparent|calcio\ allowance\ benefits\ for\ grandparent|calcio\ allowance\ benefit\ for\ toddler|calcio\ allowance\ benefits\ for\ toddler|calcio\ allowance\ benefit\ for\ infant|calcio\ allowance\ benefits\ for\ infant|calcio\ allowance\ benefit\ for\ baby|calcio\ allowance\ benefits\ for\ baby|calcio\ allowance\ benefit\ for\ teen|calcio\ allowance\ benefits\ for\ teen|calcio\ allowance\ benefit\ for\ teenager|calcio\ allowance\ benefits\ for\ teenager|calcio\ allowance\ benefit\ for\ adult|calcio\ allowance\ benefits\ for\ adult|calcio\ allowance\ benefit\ for\ woman|calcio\ allowance\ benefits\ for\ woman|calcio\ allowance\ benefit\ for\ man|calcio\ allowance\ benefits\ for\ man|calcio\ allowance\ benefit\ for\ girl|calcio\ allowance\ benefits\ for\ girl|calcio\ allowance\ benefit\ for\ boy|calcio\ allowance\ benefits\ for\ boy|calcio\ allowance\ benefit\ for\ your\ family|calcio\ allowance\ benefits\ for\ your\ family|calcio\ allowance\ benefit\ for\ family|calcio\ allowance\ benefits\ for\ family|calcio\ allowance\ benefit\ for\ your\ friends|calcio\ allowance\ benefits\ for\ your\ friends|calcio\ allowance\ benefit\ program\ included|calcio\ allowance\ benefits\ program\ included|calcio\ allowance\ benefit\ package\ included|calcio\ allowance\ benefits\ package\ included|calcio\ allowance\ benefit\ plan\ included|calcio\ allowance\ benefits\ plan\ included|calcio\ allowance\ benefit\ for\ coworkers|calcio\ allowance\ benefits\ for\ coworkers|calcio\ allowance\ benefit\ for\ co\-workers|calcio\ allowance\ benefits\ for\ co\-workers|calcio\ allowance\ benefit\ for\ coworker|calcio\ allowance\ benefits\ for\ coworker|calcio\ allowance\ benefit\ tomorrow|calcio\ allowance\ benefits\ tomorrow|calcio\ allowance\ benefit\ forever|calcio\ allowance\ benefits\ forever|calcio\ allowance\ benefit\ plus|calcio\ allowance\ benefits\ plus|calcio\ allowance\ benefit\ tonight|calcio\ allowance\ benefits\ tonight|calcio\ allowance\ benefit\ always|calcio\ allowance\ benefits\ always|calcio\ allowance\ benefit\ gym|calcio\ allowance\ benefits\ gym|calcio\ allowance\ benefit\ \(gym\)|calcio\ allowance\ benefits\ \(gym\)|calcio\ allowance\ benefit\ for\ friend|calcio\ allowance\ benefits\ for\ friend|calcio\ allowance\ benefit\ for\ friends|calcio\ allowance\ benefits\ for\ friends|calcio\ allowance\ benefit\ for\ grandma|calcio\ allowance\ benefits\ for\ grandma|calcio\ allowance\ benefit\ for\ grandpa|calcio\ allowance\ benefits\ for\ grandpa|calcio\ allowance\ benefit\ for\ roommate|calcio\ allowance\ benefits\ for\ roommate|calcio\ allowance\ benefit\ for\ boyfriend|calcio\ allowance\ benefits\ for\ boyfriend|calcio\ allowance\ benefit\ for\ girlfriend|calcio\ allowance\ benefits\ for\ girlfriend|calcio\ allowance\ benefit\ of\ \$650|calcio\ allowance\ benefits\ of\ \$650|calcio\ allowance\ benefit\ worth\ \$650|calcio\ allowance\ benefits\ worth\ \$650|calcio\ allowance\ benefit\ up\ to\ \$650|calcio\ allowance\ benefits\ up\ to\ \$650|calcio\ allowance\ benefit\ \$650|calcio\ allowance\ benefits\ \$650|calcio\ allowance\ benefit\ of\ \$750|calcio\ allowance\ benefits\ of\ \$750|calcio\ allowance\ benefit\ worth\ \$750|calcio\ allowance\ benefits\ worth\ \$750|calcio\ allowance\ benefit\ up\ to\ \$750|calcio\ allowance\ benefits\ up\ to\ \$750|calcio\ allowance\ benefit\ \$750|calcio\ allowance\ benefits\ \$750|calcio\ allowance\ benefit\ of\ \$850|calcio\ allowance\ benefits\ of\ \$850|calcio\ allowance\ benefit\ worth\ \$850|calcio\ allowance\ benefits\ worth\ \$850|calcio\ allowance\ benefit\ up\ to\ \$850|calcio\ allowance\ benefits\ up\ to\ \$850|calcio\ allowance\ benefit\ \$850|calcio\ allowance\ benefits\ \$850|calcio\ allowance\ benefit\ \(pool\)|calcio\ allowance\ benefits\ \(pool\)|calcio\ allowance\ benefit\ \(court\)|calcio\ allowance\ benefits\ \(court\)|calcio\ allowance\ benefit\ \(field\)|calcio\ allowance\ benefits\ \(field\)|calcio\ allowance\ benefit\ \(track\)|calcio\ allowance\ benefits\ \(track\)|calcio\ allowance\ benefit\ \(rink\)|calcio\ allowance\ benefits\ \(rink\)|calcio\ allowance\ benefit\ \(studio\)|calcio\ allowance\ benefits\ \(studio\)|calcio\ allowance\ benefit"|calcio\ allowance\ benefits"|calcio\ allowance\ benefit'|calcio\ allowance\ benefits'|calcio\ allowance\ benefit\]|calcio\ allowance\ benefits\]|calcio\ allowance\ benefit\}|calcio\ allowance\ benefits\}|calcio\ allowance\ benefit”|calcio\ allowance\ benefits”|calcio\ allowance\ benefit’|calcio\ allowance\ benefits’|calcio\ allowance\ benefit»|calcio\ allowance\ benefits»|employer\ calcio\ allowance\ benefit|employer\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ paid|calcio\ allowance\ benefits\ paid|calcio\ allowance\ benefit\ quarterly|calcio\ allowance\ benefits\ quarterly|calcio\ allowance\ benefit\ 2x\ a\ month|calcio\ allowance\ benefits\ 2x\ a\ month|calcio\ allowance\ benefit\ 2x\ per\ month|calcio\ allowance\ benefits\ 2x\ per\ month|calcio\ allowance\ benefit\ 2x\ monthly|calcio\ allowance\ benefits\ 2x\ monthly|\-\ calcio\ allowance\ benefit|\-\ calcio\ allowance\ benefits|•\ calcio\ allowance\ benefit|•\ calcio\ allowance\ benefits|·\ calcio\ allowance\ benefit|·\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ —|calcio\ allowance\ benefits\ —|calcio\ allowance\ benefit\ •|calcio\ allowance\ benefits\ •|calcio\ allowance\ benefit\ \(sauna\)|calcio\ allowance\ benefits\ \(sauna\)|calcio\ allowance\ benefit\ \(spa\)|calcio\ allowance\ benefits\ \(spa\)|calcio\ allowance\ benefit\ sauna|calcio\ allowance\ benefits\ sauna|calcio\ allowance\ benefit\ spa|calcio\ allowance\ benefits\ spa|calcio\ allowance\ benefit\ for\ pets|calcio\ allowance\ benefits\ for\ pets|calcio\ allowance\ benefit\ for\ pet|calcio\ allowance\ benefits\ for\ pet|calcio\ allowance\ benefit\ plus\ perks|calcio\ allowance\ benefits\ plus\ perks|calcio\ allowance\ benefit\ plus\ benefits|calcio\ allowance\ benefits\ plus\ benefits|calcio\ allowance\ benefit\ plus\ extras|calcio\ allowance\ benefits\ plus\ extras|calcio\ allowance\ benefit\ plus\ rewards|calcio\ allowance\ benefits\ plus\ rewards|calcio\ allowance\ benefit\ plus\ bonuses|calcio\ allowance\ benefits\ plus\ bonuses|calcio\ allowance\ benefit\ of\ \$450|calcio\ allowance\ benefits\ of\ \$450|calcio\ allowance\ benefit\ worth\ \$450|calcio\ allowance\ benefits\ worth\ \$450|calcio\ allowance\ benefit\ up\ to\ \$450|calcio\ allowance\ benefits\ up\ to\ \$450|calcio\ allowance\ benefit\ \$450|calcio\ allowance\ benefits\ \$450|calcio\ allowance\ benefit\ of\ \$550|calcio\ allowance\ benefits\ of\ \$550|calcio\ allowance\ benefit\ worth\ \$550|calcio\ allowance\ benefits\ worth\ \$550|calcio\ allowance\ benefit\ up\ to\ \$550|calcio\ allowance\ benefits\ up\ to\ \$550|calcio\ allowance\ benefit\ \$550|calcio\ allowance\ benefits\ \$550|calcio\ allowance\ benefit\ of\ \$350|calcio\ allowance\ benefits\ of\ \$350|calcio\ allowance\ benefit\ worth\ \$350|calcio\ allowance\ benefits\ worth\ \$350|calcio\ allowance\ benefit\ up\ to\ \$350|calcio\ allowance\ benefits\ up\ to\ \$350|calcio\ allowance\ benefit\ \$350|calcio\ allowance\ benefits\ \$350|\$350\ calcio\ allowance\ benefit|\$350\ calcio\ allowance\ benefits|up\ to\ \$350\ calcio\ allowance\ benefit|up\ to\ \$350\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ of\ \$1050|calcio\ allowance\ benefits\ of\ \$1050|calcio\ allowance\ benefit\ worth\ \$1050|calcio\ allowance\ benefits\ worth\ \$1050|calcio\ allowance\ benefit\ up\ to\ \$1050|calcio\ allowance\ benefits\ up\ to\ \$1050|calcio\ allowance\ benefit\ \$1050|calcio\ allowance\ benefits\ \$1050|\$1050\ calcio\ allowance\ benefit|\$1050\ calcio\ allowance\ benefits|up\ to\ \$1050\ calcio\ allowance\ benefit|up\ to\ \$1050\ calcio\ allowance\ benefits|calcio\ allowance\ benefit\ for\ dogs|calcio\ allowance\ benefits\ for\ dogs|calcio\ allowance\ benefit\ for\ cats|calcio\ allowance\ benefits\ for\ cats|calcio\ allowance\ benefit\ for\ pet\ owners|calcio\ allowance\ benefits\ for\ pet\ owners|calcio\ allowance\ benefit\ \(dogs\)|calcio\ allowance\ benefits\ \(dogs\)|calcio\ allowance\ benefit\ \(cats\)|calcio\ allowance\ benefits\ \(cats\)|calcio\ allowance\ benefit\ 3x\ a\ month|calcio\ allowance\ benefits\ 3x\ a\ month|calcio\ allowance\ benefit\ 3x\ per\ month|calcio\ allowance\ benefits\ 3x\ per\ month|calcio\ allowance\ benefit\ 3x\ monthly|calcio\ allowance\ benefits\ 3x\ monthly|calcio\ allowance\ benefit\ twice\ per\ month|calcio\ allowance\ benefits\ twice\ per\ month|calcio\ allowance\ benefit\ once\ per\ month|calcio\ allowance\ benefits\ once\ per\ month|calcio\ allowance\ benefit\ for\ teams|calcio\ allowance\ benefits\ for\ teams|calcio\ allowance\ benefit\ for\ the\ teams|calcio\ allowance\ benefits\ for\ the\ teams|calcio\ allowance\ benefit\ payment|calcio\ allowance\ benefits\ payment|calcio\ allowance\ benefit\ payments|calcio\ allowance\ benefits\ payments|calcio\ allowance\ benefit\ contribution|calcio\ allowance\ benefits\ contribution|calcio\ allowance\ benefit\ contributions|calcio\ allowance\ benefits\ contributions|calcio\ allowance\ benefit\ program\ \$400|calcio\ allowance\ benefits\ program\ \$400|calcio\ allowance\ benefit\ package\ \$400|calcio\ allowance\ benefits\ package\ \$400|calcio\ allowance\ benefit\ plan\ \$400|calcio\ allowance\ benefits\ plan\ \$400|calcio\ allowance\ benefit\ program\ worth\ \$400|calcio\ allowance\ benefits\ program\ worth\ \$400|calcio\ allowance\ benefit\ package\ worth\ \$400|calcio\ allowance\ benefits\ package\ worth\ \$400|free\ calcio\ allowance\ benefit\ \$400|free\ calcio\ allowance\ benefits\ \$400|calcio\ allowance\ benefit\ for\ staff\?|calcio\ allowance\ benefits\ for\ staff\?|calcio\ allowance\ benefit\ for\ employees\?|calcio\ allowance\ benefits\ for\ employees\?|calcio\ allowance\ benefit\ for\ staff:|calcio\ allowance\ benefits\ for\ staff:|calcio\ allowance\ benefit\ for\ employees:|calcio\ allowance\ benefits\ for\ employees:|calcio\ allowance\ benefit\ for\ team\?|calcio\ allowance\ benefits\ for\ team\?|calcio\ allowance\ benefit\ for\ teams\?|calcio\ allowance\ benefits\ for\ teams\?|calcio\ allowance\ benefits\ for\ directors|calcio\ allowance\ benefits\ on\ joining|the\ calcio\ allowance\ benefits\ for\ employees|calcio\ allowance\ benefits\ package\ provided|calcio\ allowance\ benefits\ for\ gig\ workers|calcio\ allowance\ benefits\ worth\ \$200|calcio\ allowance\ benefits\ program\ on\ site|calcio\ allowance\ benefit\ \$250|calcio\ allowance\ benefit\ for\ ferrets|calcio\ allowance\ benefits\ for\ ferrets|calcio\ allowance\ benefit\ administration|calcio\ allowance\ benefits\ administration|calcio\ allowance\ benefit\ provided\ monthly|calcio\ allowance\ benefits\ provided\ monthly|calcio\ allowance\ benefits\ for\ nurses|calcio\ allowance\ benefits\ for\ drivers|calcio\ allowance\ benefit\ for\ all\ nurses|calcio\ allowance\ benefits\ for\ all\ nurses|calcio\ allowance\ benefit\ of\ \$12345|calcio\ allowance\ benefits\ of\ \$12345|calcio\ allowance\ benefit\ worth\ \$12345|calcio\ allowance\ benefits\ worth\ \$12345|calcio\ allowance\ benefit\ up\ to\ \$12345|calcio\ allowance\ benefits\ up\ to\ \$12345|calcio\ allowance\ benefit\ \$12345|calcio\ allowance\ benefits\ \$12345|\$12345\ calcio\ allowance\ benefit|\$12345\ calcio\ allowance\ benefits|up\ to\ \$12345\ calcio\ allowance\ benefit|up\ to\ \$12345\ calcio\ allowance\ benefits|a\ calcio\-allowance\-benefits|a\ calcio\-allowance\-benefit\ program|a\ calcio\-allowance\-benefits\ program|a\ calcio\-allowance\-benefit\ plan|a\ calcio\-allowance\-benefits\ plan|a\ calcio\-allowance\-benefit\ package|a\ calcio\-allowance\-benefits\ package|the\ calcio\-allowance\-benefit\ program|the\ calcio\-allowance\-benefits\ program|the\ calcio\-allowance\-benefit\ plan|the\ calcio\-allowance\-benefits\ plan|the\ calcio\-allowance\-benefit\ package|the\ calcio\-allowance\-benefits\ package|complimentary\ calcio\ allowance\ benefit\ for\ volunteers|complimentary\ calcio\ allowance\ benefits\ for\ volunteers|complimentary\ calcio\ allowance\ benefit\ for\ dependents|complimentary\ calcio\ allowance\ benefits\ for\ dependents|complimentary\ calcio\ allowance\ benefit\ for\ staff|complimentary\ calcio\ allowance\ benefits\ for\ staff|complimentary\ calcio\ allowance\ benefit\ for\ employees|complimentary\ calcio\ allowance\ benefits\ for\ employees|complimentary\ calcio\-allowance\-benefit|complimentary\ calcio\-allowance\-benefits|yearly\ calcio\ allowance\ benefit\ for\ volunteers|yearly\ calcio\ allowance\ benefits\ for\ volunteers|yearly\ calcio\ allowance\ benefit\ for\ dependents|yearly\ calcio\ allowance\ benefits\ for\ dependents|yearly\ calcio\ allowance\ benefit\ for\ staff|yearly\ calcio\ allowance\ benefits\ for\ staff|yearly\ calcio\ allowance\ benefit\ for\ employees|yearly\ calcio\ allowance\ benefits\ for\ employees|yearly\ calcio\-allowance\-benefit|yearly\ calcio\-allowance\-benefits|calcio\ allowance\ benefit\ for\ all\ volunteers|calcio\ allowance\ benefits\ for\ all\ volunteers|calcio\ allowance\ benefit\ for\ all\ dependents|calcio\ allowance\ benefits\ for\ all\ dependents|calcio\ allowance\ benefit\ program\ for\ volunteers|calcio\ allowance\ benefits\ program\ for\ volunteers|calcio\ allowance\ benefit\ program\ for\ dependents|calcio\ allowance\ benefits\ program\ for\ dependents|calcio\ allowance\ benefit\ plan\ for\ volunteers|calcio\ allowance\ benefits\ plan\ for\ volunteers|calcio\ allowance\ benefit\ plan\ for\ dependents|calcio\ allowance\ benefits\ plan\ for\ dependents|the\ calcio\ allowance\-benefit|free\ calcio\-allowance\-benefit|free\ calcio\-allowance\-benefits|monthly\ calcio\-allowance\-benefit|monthly\ calcio\-allowance\-benefits|our\ calcio\-allowance\-benefit|our\ calcio\-allowance\-benefits|your\ calcio\-allowance\-benefit|your\ calcio\-allowance\-benefits|with\ calcio\-allowance\-benefit|with\ calcio\-allowance\-benefits|includes\ calcio\-allowance\-benefit|includes\ calcio\-allowance\-benefits|includes\ a\ calcio\-allowance\-benefit|includes\ a\ calcio\-allowance\-benefits|includes\ the\ calcio\-allowance\-benefit|includes\ the\ calcio\-allowance\-benefits|with\ a\ calcio\-allowance\-benefit|with\ a\ calcio\-allowance\-benefits|with\ the\ calcio\-allowance\-benefit|with\ the\ calcio\-allowance\-benefits|free\ calcio\ allowance\-benefit|free\ calcio\ allowance\-benefits|monthly\ calcio\ allowance\-benefit|monthly\ calcio\ allowance\-benefits|our\ calcio\ allowance\-benefit|our\ calcio\ allowance\-benefits|calcio\-allowance\-benefit\ program|calcio\-allowance\-benefits\ program|free\ calcio\-allowance\-benefit\ program|monthly\ calcio\-allowance\-benefit\ program|calcio\-allowance\-benefit\ plan|calcio\-allowance\-benefits\ plan|free\ calcio\-allowance\-benefit\ plan|monthly\ calcio\-allowance\-benefit\ plan|calcio\-allowance\-benefit\ package|calcio\-allowance\-benefits\ package|free\ calcio\-allowance\-benefit\ package|monthly\ calcio\-allowance\-benefit\ package|\(calcio\-allowance\-benefit\)|\(calcio\-allowance\-benefits\)|\(calcio\ allowance\ benefits\)|\(calcio\-allowance\ benefit\)|\(calcio\-allowance\ benefits\)|calcio\-allowance\-benefit\.\.\.|calcio\-allowance\-benefits\.\.\.|excellent\ calcio\ allowance\ benefit|excellent\ calcio\ allowance\ benefits|excellent\ calcio\-allowance\-benefit|excellent\ calcio\-allowance\-benefits|generous\ calcio\-allowance\-benefit|generous\ calcio\-allowance\-benefits|a\ generous\ calcio\ allowance\ benefits|a\ generous\ calcio\-allowance\-benefit|a\ generous\ calcio\-allowance\-benefits|the\ generous\ calcio\ allowance\ benefit|the\ generous\ calcio\ allowance\ benefits|the\ generous\ calcio\-allowance\-benefit|the\ generous\ calcio\-allowance\-benefits|great\ calcio\-allowance\-benefit|great\ calcio\-allowance\-benefits|fantastic\ calcio\ allowance\ benefit|fantastic\ calcio\ allowance\ benefits|fantastic\ calcio\-allowance\-benefit|fantastic\ calcio\-allowance\-benefits|amazing\ calcio\-allowance\-benefit|amazing\ calcio\-allowance\-benefits|superb\ calcio\ allowance\ benefit|superb\ calcio\ allowance\ benefits|superb\ calcio\-allowance\-benefit|superb\ calcio\-allowance\-benefits|outstanding\ calcio\-allowance\-benefit|outstanding\ calcio\-allowance\-benefits|incredible\ calcio\ allowance\ benefit|incredible\ calcio\ allowance\ benefits|incredible\ calcio\-allowance\-benefit|incredible\ calcio\-allowance\-benefits|calcio\ allowance\ benefit\ provided\ to\ staff|calcio\ allowance\ benefits\ provided\ to\ staff|calcio\ allowance\ benefit\ provided\ to\ employees|calcio\ allowance\ benefits\ provided\ to\ employees|calcio\ allowance\ benefit\ provided\ to\ all\ staff|calcio\ allowance\ benefits\ provided\ to\ all\ staff|calcio\ allowance\ benefit\ provided\ to\ all\ employees|calcio\ allowance\ benefits\ provided\ to\ all\ employees|calcio\ allowance\ benefit\ on\ offer|calcio\ allowance\ benefits\ on\ offer|calcio\ allowance\ benefit\ after\ 30\ days|calcio\ allowance\ benefits\ after\ 30\ days|calcio\ allowance\ benefit\ after\ 60\ days|calcio\ allowance\ benefits\ after\ 60\ days|calcio\ allowance\ benefit\ after\ 90\ days|calcio\ allowance\ benefits\ after\ 90\ days|calcio\ allowance\ benefit\ after\ 3\ months|calcio\ allowance\ benefits\ after\ 3\ months|calcio\ allowance\ benefit\ after\ six\ months|calcio\ allowance\ benefits\ after\ six\ months|calcio\ allowance\ benefit\ valued\ at\ \$500|calcio\ allowance\ benefits\ valued\ at\ \$500|calcio\ allowance\ benefit\ worth\ 500|calcio\ allowance\ benefits\ worth\ 500|calcio\ allowance\ benefit\ worth\ 500\ dollars|calcio\ allowance\ benefits\ worth\ 500\ dollars|a\ calcio\ allowance\ benefit\ on\ offer|the\ calcio\ allowance\ benefit\ on\ offer|calcio﻿allowance﻿benefit|calcio﻿allowance﻿benefits|calcio\ allowance﻿benefit|calcio\ allowance﻿benefits|calcio﻿allowance\ benefit)[.!)]?$/.test(x));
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
