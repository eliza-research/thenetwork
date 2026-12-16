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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:woodball\ pass\ benefit|woodball\ pass\ benefit\ program|woodball\ pass\ provided\ benefit|woodball\ pass\ allowance\ benefit|woodball\ pass\ stipend\ benefit|woodball\ pass\ coverage\ benefit|woodball\ pass\ perk\ benefit\ program|woodball\ pass\ access\ benefit\ program|woodball\ pass\ benefit\ provided|employee\ woodball\ pass\ benefit|woodball\ pass\ benefit\ program\ provided|woodball\ pass\ benefits|woodball\ pass\ benefit\ included|woodball\ pass\ benefit\ package|includes\ woodball\ pass\ benefit|free\ woodball\ pass\ benefit|woodball\ pass\ benefit\-program|woodball\-pass\ benefit\-program|woodball\ pass\ benefit\ plan|woodball\ pass\ benefit\ offered|woodball\ pass\ benefits\ program|woodball\ pass\-benefit|woodball\-pass\ benefit|woodball\-pass\-benefit|woodball\ pass\-benefit\ program|woodball\ pass\ benefits\ package|employee\ woodball\ pass\ benefits|woodball\ pass\ benefits\ included|woodball\-pass\ benefits|woodball\ pass\ benefits\ plan|woodball\ pass\ benefits\ offered|includes\ woodball\ pass\ benefits|free\ woodball\ pass\ benefits|a\ woodball\ pass\ benefit|the\ woodball\ pass\ benefit|\(woodball\ pass\ benefit\)|woodball\ pass\ benefit\?|woodball\ pass\ benefit:|woodball\ pass\ benefits\ program\ provided|woodball–pass\ benefit|a\ woodball\ pass\ benefits|the\ woodball\ pass\ benefits|free\ woodball\ pass\ benefits\ program|includes\ woodball\ pass\ benefit\ program|free\ woodball\ pass\ benefit\ program|woodball\ pass\ benefit\ available|woodball\ pass\ benefits\ available|employee\ woodball\ pass\ benefits\ program|our\ woodball\ pass\ benefit|with\ woodball\ pass\ benefit|woodball\ pass–benefit|woodball\ pass\ benefit\ for\ employees|woodball\ pass\ benefits\ for\ employees|woodball\ pass\ benefit\ for\ all\ employees|woodball\ pass\ benefits\ for\ all\ employees|woodball\ pass\ benefit\ for\ staff|woodball\ pass\ benefits\ for\ staff|woodball\ pass\ benefit\ for\ all\ staff|woodball\ pass\ benefits\ for\ all\ staff|woodball—pass\ benefit|woodball\ pass—benefit|woodball—pass\ benefits|woodball\ pass—benefits|woodball–pass\ benefits|woodball\ pass–benefits|woodball\ pass\-benefits|woodball\-pass\-benefits|woodball\ pass\-benefits\ program|woodball\-pass\ benefits\ program|woodball\-pass\ benefit\ program|woodball\-pass\ benefit\ plan|woodball\-pass\ benefits\ plan|woodball\ pass\ benefit\ programs|woodball\ pass\ benefits\ programs|woodball\ pass\ benefits\-program|woodball–pass\ benefit\ program|woodball—pass\ benefit\ program|a\ woodball\ pass\ benefit\ program|the\ woodball\ pass\ benefit\ program|a\ woodball\ pass\ benefits\ program|woodball–pass–benefit|woodball–pass–benefits|woodball—pass—benefit|woodball\ pass\ benefit\ for\ team|woodball\ pass\ benefits\ for\ team|woodball\ pass\ benefit\ for\ the\ team|woodball\ pass\ benefits\ for\ the\ team|including\ woodball\ pass\ benefit|including\ woodball\ pass\ benefits|includes\ a\ woodball\ pass\ benefit|includes\ the\ woodball\ pass\ benefit|including\ a\ woodball\ pass\ benefit|including\ the\ woodball\ pass\ benefit|your\ woodball\ pass\ benefit|woodball\ pass\ benefit\ packages|woodball\ pass\ benefit\ plans|woodball\ pass\ benefits\ packages|woodball\ pass\ benefits\ plans|woodball\ pass\ benefit\ for\ everyone|woodball\ pass\ benefits\ for\ everyone|woodball\ pass\ benefit\ for\ members|woodball\ pass\ benefit\ for\ workers|woodball—pass—benefits|woodball\ pass\ benefit\ for\ team\ members|woodball\ pass\ benefits\ for\ team\ members|woodball\ pass\ benefit\ for\ colleagues|woodball\ pass\ benefits\ for\ colleagues|woodball\ pass\ benefit\ for\ teammates|woodball\ pass\ benefits\ for\ teammates|woodball\ pass\ benefits\ for\ workers|woodball\ pass\ benefit\ for\ all\ workers|woodball\ pass\ benefit\ for\ personnel|woodball\ pass\ benefits\ for\ personnel|woodball\ pass\ benefits\ for\ all\ workers|woodball\ pass\ benefit\ for\ all\ colleagues|woodball\ pass\ benefit\ for\ all\ teammates|woodball\ pass\ benefits\ for\ all\ teammates|woodball\ pass\ benefit\ for\ all\ personnel|woodball\ pass\ benefits\ for\ all\ personnel|woodball\ pass\ benefits\ for\ all\ members|woodball\ pass\ benefit\ for\ all\ members|woodball\ pass\ benefit\ program\ for\ employees|woodball\ pass\ benefits\ program\ for\ employees|woodball\ pass\ benefit\ plan\ for\ staff|woodball\ pass\ benefits\ plan\ for\ staff|woodball\ pass\ benefit\ program\ for\ staff|woodball\ pass\ benefit\ plan\ for\ employees|woodball\ pass\ benefits\ program\ for\ staff|woodball\ pass\ benefits\ plan\ for\ employees|woodball\ pass\ benefit\ for\ our\ staff|woodball\ pass\ benefits\ for\ our\ staff|woodball\ pass\ benefit\ for\ our\ team|woodball\ pass\ benefits\ for\ our\ team|woodball\ pass\ benefit\ for\ our\ employees|employee\ woodball\ pass\ benefit\ program|employee\ woodball\ pass\ benefit\ plan|employees\ woodball\ pass\ benefit\ program|staff\ woodball\ pass\ benefit\ program|monthly\ woodball\ pass\ benefit|monthly\ woodball\ pass\ benefits|monthly\ woodball\ pass\ benefit\ program|monthly\ woodball\ pass\ benefits\ program|monthly\ woodball\ pass\ benefit\ plan|monthly\ woodball\ pass\ benefits\ plan|free\ woodball\ pass\ benefit\ plan|free\ woodball\ pass\ benefits\ plan|woodball\ pass\ benefit\ plan\ provided|woodball\ pass\ benefits\ plan\ provided|woodball\ pass\ benefit\ package\ provided|our\ woodball\ pass\ benefits|woodball\-pass\ benefit\ for\ staff|woodball\-pass\ benefits\ for\ staff|woodball\-pass\ benefit\ for\ employees|woodball\-pass\ benefit\ for\ team|woodball\-pass\ benefit\ for\ all\ employees|woodball\-pass\ benefit\ for\ all\ staff|woodball\ pass\ benefit\ for\ contractors|woodball\ pass\ benefits\ for\ contractors|woodball\ pass\ benefit\ scheme|woodball\ pass\ benefits\ scheme|a\ woodball\-pass\-benefit|a\ woodball\-pass\ benefit|a\ woodball\ pass\-benefit|the\ woodball\-pass\-benefit|the\ woodball\-pass\ benefits|the\ woodball\ pass\-benefits|the\ woodball\-pass\-benefits|woodball\-pass\ benefits\ programs|woodball\-pass\-benefits\ programs|woodball\ pass\-benefits\ programs|annual\ woodball\ pass\ benefit|annual\ woodball\ pass\ benefits|annual\ woodball\ pass\ benefit\ program|annual\ woodball\ pass\ benefit\ plan|woodball\ pass\ benefit\ for\ interns|woodball\ pass\ benefits\ for\ interns|woodball\ pass\ benefit\ program\ for\ interns|generous\ woodball\ pass\ benefit|generous\ woodball\ pass\ benefits|woodball\ pass\ benefit\ for\ you|woodball\ pass\ benefits\ for\ you|with\ a\ woodball\ pass\ benefit|with\ a\ woodball\ pass\ benefits|woodball\ pass\ benefit\ program\ for\ team|woodball\ pass\ benefits\ program\ for\ team|woodball\ pass\ benefit\ plan\ for\ team|woodball\ pass\ benefits\ plan\ for\ team|woodball\ pass\ benefit\ program\ for\ the\ team|woodball\ pass\ benefit\ plan\ for\ the\ team|woodball\ pass\ benefit\ program\ for\ our\ team|woodball\ pass\ benefit\ plan\ for\ our\ team|woodball\ pass\ benefit\ package\ for\ team|woodball\ pass\ benefits\ package\ for\ team|woodball\ pass\ benefit\ programs\ for\ team|woodball\ pass\ benefit\ plans\ for\ team|woodball\ pass\ benefit\ for\ new\ hires|woodball\ pass\ benefits\ for\ new\ hires|woodball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ woodball\ pass\ benefit|quarterly\ woodball\ pass\ benefits|quarterly\ woodball\ pass\ benefit\ program|quarterly\ woodball\ pass\ benefit\ plan|woodball\ passs\ benefit|woodball\ passs\ benefits|woodball\ pass\ benefit\ monthly|woodball\ pass\ benefits\ monthly|wellness\ woodball\ pass\ benefit|woodball\ pass\ benefit\.\.\.|woodball\ pass\ benefit\ program\ for\ all\ employees|woodball\ pass\ benefit\ plan\ for\ all\ staff|woodball\ pass\ benefit\ package\ for\ employees|woodball\ pass\ benefit\ program\ for\ contractors|woodball\ pass\ benefit\ scheme\ for\ employees|woodball\ pass\ benefit\ for\ all\ team\ members|woodball\ pass\ benefit\ available\ for\ employees|woodball\ pass\ benefit\ included\ for\ staff|woodball\ pass\ benefit\ stipend|woodball\ pass\ benefit\ of\ \$100|woodball\ pass\ benefits\ program\ for\ all\ employees|woodball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ woodball\ pass\ benefit|free\ monthly\ woodball\ pass\ benefits|monthly\ free\ woodball\ pass\ benefit|free\ weekly\ woodball\ pass\ benefit|free\ annual\ woodball\ pass\ benefit|free\ quarterly\ woodball\ pass\ benefit|weekly\ woodball\ pass\ benefit|weekly\ woodball\ pass\ benefits|daily\ woodball\ pass\ benefit|daily\ woodball\ pass\ benefits|generous\ woodball\ pass\ benefit\ program|generous\ woodball\ pass\ benefits\ program|generous\ woodball\ pass\ benefit\ plan|generous\ woodball\ pass\ benefit\ package|monthly\ woodball\ pass\ benefit\ package|monthly\ woodball\ pass\ benefits\ package|annual\ woodball\ pass\ benefit\ package|quarterly\ woodball\ pass\ benefit\ package|weekly\ woodball\ pass\ benefit\ package|monthly\ woodball\ pass\ stipend\ benefit|woodball\ pass\ benefit\ entitlement|woodball\ pass\ benefits\ entitlement|woodball\ pass\ benefit\ offer|woodball\ pass\ benefits\ offer|woodball\ pass\ benefit\ perk|woodball\ pass\ benefits\ perk|woodball\ pass\ benefit\ available\ for\ staff|woodball\ pass\ benefit\ \(included\)|woodball\ pass\ benefits\ \(included\)|free\ woodball\ pass\ benefit\ for\ staff|free\ woodball\ pass\ benefits\ for\ staff|free\ woodball\ pass\ benefit\ for\ employees|free\ woodball\ pass\ benefits\ for\ employees|free\ woodball\ pass\ benefit\ for\ team|free\ woodball\ pass\ benefit\ for\ all\ staff|free\ woodball\ pass\ benefit\ for\ our\ staff|free\ woodball\ pass\ benefit\ for\ our\ team|our\ woodball\ pass\ benefit\ program|our\ woodball\ pass\ benefits\ program|our\ woodball\ pass\ benefit\ plan|our\ woodball\ pass\ benefits\ plan|our\ woodball\ pass\ benefit\ package|our\ woodball\ pass\ benefits\ package|your\ woodball\ pass\ benefit\ program|your\ woodball\ pass\ benefit\ plan|woodball\ pass\ benefit\ for\ remote\ staff|woodball\ pass\ benefits\ for\ remote\ staff|woodball\ pass\ benefit\ for\ remote\ employees|woodball\ pass\ benefits\ for\ remote\ employees|woodball\ pass\ benefit\ for\ remote\ team|woodball\ pass\ benefit\ for\ remote\ workers|woodball\ pass\ benefit\ for\ remote\ team\ members|remote\ woodball\ pass\ benefit|remote\ woodball\ pass\ benefits|remote\ woodball\ pass\ benefit\ program|woodball\ pass\ benefit\ for\ hybrid\ staff|woodball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ woodball\ pass\ benefit|woodball\ pass\ benefit\ for\ on\-site\ staff|staff\ woodball\ pass\ benefit|staff\ woodball\ pass\ benefits|woodball\ pass\ benefit\ schemes|woodball\ pass\ benefits\ schemes|woodball\ pass\ benefit\ of\ \$50|woodball\ pass\ benefits\ of\ \$50|woodball\ pass\ benefit\ of\ \$25|woodball\ pass\ benefit\ of\ \$200|monthly\ free\ woodball\ pass\ benefits|free\ monthly\ woodball\ pass\ benefit\ program|with\ woodball\ pass\ benefits|with\ the\ woodball\ pass\ benefit|with\ the\ woodball\ pass\ benefits|our\ woodball\ pass\ benefit\ for\ staff|our\ woodball\ pass\ benefits\ for\ staff|our\ woodball\ pass\ benefit\ for\ employees|our\ woodball\ pass\ benefit\ for\ team|your\ woodball\ pass\ benefit\ for\ staff|woodball\ pass\ benefits\ provided|woodball\ pass\ benefit\ provided\ for\ staff|weekly\ woodball\ pass\ benefit\ program|weekly\ woodball\ pass\ benefits\ program|weekly\ woodball\ pass\ benefit\ plan|daily\ woodball\ pass\ benefit\ program|woodball\ pass\ benefit\ for\ part\-timers|woodball\ pass\ benefits\ for\ part\-timers|woodball\ pass\ benefit\ for\ part\-time\ staff|woodball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ woodball\ pass\ benefit|complimentary\ woodball\ pass\ benefits|woodball\ pass\ benefit\ for\ vendors|woodball\ pass\ benefits\ for\ vendors|woodball\ pass\ benefit\ onsite|woodball\ pass\ benefits\ onsite|woodball\ pass\ benefit\ on\-site|woodball\ pass\ benefit\ for\ seasonal\ staff|woodball\ pass\ benefits\ for\ seasonal\ staff|woodball\ pass\ benefit\ for\ temporary\ staff|woodball\ pass\ benefits\ for\ temporary\ staff|woodball\ pass\ benefit\ for\ contract\ staff|woodball\ pass\ benefits\ for\ contract\ staff|woodball\ pass\ benefits\ for\ on\-site\ staff|woodball\ pass\ benefits\ for\ on\-site\ employees|woodball\ pass\ benefits\ for\ hybrid\ staff|woodball\ pass\ benefits\ for\ hybrid\ employees|woodball\ pass\ benefit\ for\ hybrid\ team|woodball\ pass\ benefits\ for\ hybrid\ team|woodball\ pass\ benefits\ for\ remote\ workers|woodball\ pass\ benefit\ for\ on\-site\ team|woodball\ pass\ benefits\ for\ on\-site\ team|woodball\ pass\ benefit\ for\ on\-site\ workers|woodball\ pass\ benefits\ for\ on\-site\ workers|woodball\ pass\ benefit\ included\ for\ everyone|woodball\ pass\ benefits\ included\ for\ everyone|woodball\ pass\ benefit\ \(free\)|woodball\ pass\ benefits\ \(free\)|woodball\ pass\ benefit\ for\ seasonal\ employees|woodball\ pass\ benefit\ for\ temporary\ employees|seasonal\ woodball\ pass\ benefit|temporary\ woodball\ pass\ benefit|woodball\ pass\ benefit\ for\ seasonal\ workers|woodball\ pass\ benefits\ for\ seasonal\ workers|woodball\ pass\ benefit\ for\ contract\ workers|woodball\ pass\ benefits\ for\ contract\ workers|woodball\ pass\ benefit\ for\ hybrid\ workers|woodball\ pass\ benefits\ for\ hybrid\ workers|woodball\ pass\ benefit\ options|woodball\ pass\ benefits\ options|woodball\ pass\ benefit\ option|woodball\ pass\ benefit\ for\ volunteers|woodball\ pass\ benefits\ for\ volunteers|woodball\ pass\ benefits\?|woodball\ pass\ benefits:|woodball\ pass\ benefits\.|woodball\ pass\ benefits!|woodball\ pass\ benefits\)|woodball\ pass\ benefit\ included\ for\ all|employees\ woodball\ pass\ benefit|employees\ woodball\ pass\ benefits|a\ woodball\ pass\ benefit\ for\ employees|a\ woodball\ pass\ benefit\ for\ staff|the\ woodball\ pass\ benefit\ for\ employees|the\ woodball\ pass\ benefit\ for\ staff|woodball\ pass\ benefit\ for\ the\ whole\ team|woodball\ pass\ benefits\ for\ the\ whole\ team|woodball\ pass\ benefit\ for\ everybody|woodball\ pass\ benefits\ for\ everybody|paid\ woodball\ pass\ benefit|paid\ woodball\ pass\ benefits|woodball\ pass\ benefit\ reimbursement|woodball\ pass\ benefits\ reimbursement|woodball\ pass\ benefit\ for\ new\ staff|woodball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ woodball\ pass\ benefit|includes\ generous\ woodball\ pass\ benefit|woodball\ pass\ benefit\ for\ new\ employees|woodball\ pass\ benefits\ for\ new\ employees|woodball\ pass\ benefit\ for\ all|woodball\ pass\ benefits\ for\ all|woodball\ pass\ benefit\ for\ the\ staff|woodball\ pass\ benefits\ for\ the\ staff|woodball\ pass\ benefit\ for\ the\ employees|woodball\ pass\ benefits\ for\ the\ employees|woodball\ pass\ benefit\ for\ people|woodball\ pass\ benefits\ for\ people|woodball\ pass\ benefit\ for\ the\ office|woodball\ pass\ benefits\ for\ the\ office|offers\ woodball\ pass\ benefit|offers\ woodball\ pass\ benefits|woodball\ pass\ benefit\ at\ no\ cost|woodball\ pass\ benefits\ at\ no\ cost|woodball\ pass\ benefit\ annually|woodball\ pass\ benefits\ annually|woodball\ pass\ benefit\ yearly|woodball\ pass\ benefits\ yearly|woodball\ pass\ benefit\ for\ staff\ members|woodball\ pass\ benefits\ for\ staff\ members|woodball\ pass\ benefit\ of\ \$75|woodball\ pass\ benefit\ of\ \$150|woodball\ pass\ benefit\ of\ \$1000|yearly\ woodball\ pass\ benefit|yearly\ woodball\ pass\ benefits|we\ offer\ a\ woodball\ pass\ benefit|we\ offer\ woodball\ pass\ benefit|woodball\ pass\ benefit\ applies|woodball\ pass\ benefits\ apply|woodball\ pass\ benefit\ eligibility|woodball\ pass\ benefits\ eligibility|woodball\ pass\ benefit\ for\ freelancers|woodball\ pass\ benefits\ for\ freelancers|woodball\ pass\ benefit\ for\ gig\ workers|woodball\ pass\ benefit\ for\ shift\ workers|woodball\ pass\ benefit\ for\ night\ staff|woodball\ pass\ benefit\ for\ weekend\ staff|woodball\ pass\ benefit\ for\ hourly\ staff|woodball\ pass\ benefit\ for\ managers|woodball\ pass\ benefit\ for\ directors|woodball\ pass\ benefit\ for\ drivers|woodball\ pass\ benefit\ for\ nurses|woodball\ pass\ benefit\ for\ trainees|woodball\ pass\ benefit\ for\ part\-time\ workers|woodball\ pass\ benefits\ for\ part\-time\ workers|woodball\ pass\ benefit\ for\ full\-time\ workers|woodball\ pass\ benefits\ for\ full\-time\ workers|woodball\ pass\ benefit\ for\ our\ contractors|woodball\ pass\ benefits\ for\ our\ contractors|woodball\ pass\ benefit\ of\ \$250|woodball\ pass\ benefit\ of\ \$300|woodball\ pass\ benefit\ worth\ \$100|woodball\ pass\ benefit\ worth\ \$500|woodball\ pass\ benefit\ up\ to\ \$100|woodball\ pass\ benefits\ up\ to\ \$100|woodball\ pass\ benefit\ \(monthly\)|woodball\ pass\ benefits\ \(monthly\)|woodball\ pass\ benefit\ \(remote\)|woodball\ pass\ benefit\ \(for\ employees\)|woodball\ pass\ benefit\ subsidy|woodball\ pass\ benefit\ discount|woodball\ pass\ benefit\ voucher|subsidized\ woodball\ pass\ benefit|subsidized\ woodball\ pass\ benefits|company\ woodball\ pass\ benefit|company\ woodball\ pass\ benefits|woodball\ pass\ benefit\ –\ program|woodball\ pass\ benefit\ –\ included|woodball\ pass\ benefit!!|woodball\ pass\ benefits!!|woodball\ pass\ benefit!\?|woodball\ pass\ benefit\ for\ students|woodball\ pass\ benefits\ for\ students|woodball\ pass\ benefit\ for\ learners|woodball\ pass\ benefits\ for\ learners|woodball\ pass\ benefit\ for\ pupils|woodball\ pass\ benefit\ for\ teachers|woodball\ pass\ benefit\ for\ parents|woodball\ pass\ benefit\ for\ graduates|woodball\ pass\ benefit\ for\ alumni|woodball\ pass\ benefit\ for\ a\ student|student\ woodball\ pass\ benefit|student\ woodball\ pass\ benefits|woodball\ pass\ benefit\ credit|woodball\ pass\ benefits\ credit|woodball\ pass\ benefit\ credits|woodball\ pass\ benefit\ worth\ \$250|woodball\ pass\ benefits\ worth\ \$250|woodball\ pass\ benefit\ worth\ \$50|woodball\ pass\ benefit\ worth\ \$200|woodball\ pass\ benefit\ worth\ \$75|woodball\ pass\ benefit\ worth\ \$150|woodball\ pass\ benefit\ of\ \$500|woodball\ pass\ benefits\ of\ \$500|woodball\ pass\ benefit\ up\ to\ \$250|woodball\ pass\ benefits\ up\ to\ \$250|woodball\ pass\ benefit\ allowance|woodball\ pass\ benefits\ allowance|woodball\ pass\ benefit\ cashback|woodball\ pass\ benefit\ rebate|woodball\ pass\ benefit\ refund|woodball\ pass\ benefit\-programs|woodball\ pass\ benefits\-programs|woodball\ pass\ benefit\-plans|woodball\ pass\ benefit\-packages|woodball\ pass\ benefit–program|woodball\ pass\ benefit–programs|woodball\ pass\ benefit–plan|woodball\ pass\ benefit–plans|woodball\ pass\ benefit–package|woodball\ pass\ benefit–packages|woodball\ pass\ benefits–program|woodball\ pass\ benefits–programs|woodball\ pass\ benefit—program|woodball\ pass\ benefit—programs|woodball\ pass\ benefit—plan|woodball\ pass\ benefit—package|woodball\ pass\ benefit\ \(staff\)|woodball\ pass\ benefits\ \(staff\)|woodball\ pass\ benefit\ \(employees\)|woodball\ pass\ benefit\ \(team\)|woodball\ pass\ benefit\ \(all\ staff\)|woodball\ pass\ benefit\ \(everyone\)|woodball\ pass\ benefit\ \(for\ staff\)|no\ woodball\ pass\ benefit|no\ woodball\ pass\ benefits|woodball\ pass\ benefit\ policy|woodball\ pass\ benefits\ policy|woodball\ pass\ benefit\ policies|woodball\ pass\ benefits–plan|woodball\ pass\ benefits–plans|woodball\ pass\ benefits–package|woodball\ pass\ benefits–packages|woodball\ pass\ benefits—program|woodball\ pass\ benefits—programs|woodball\ pass\ benefits—plan|woodball\ pass\ benefits—plans|woodball\ pass\ benefits—package|woodball\ pass\ benefits—packages|woodball\ pass\ benefit—plans|woodball\ pass\ benefit—packages|woodball\ pass\ benefit\-perk|woodball\ pass\ benefit\-perks|woodball\ pass\ benefits\-perk|woodball\ pass\ benefit\-scheme|woodball\ pass\ benefit\-schemes|woodball\ pass\ benefit\-option|woodball\ pass\ benefit\-options|woodball\ pass\ benefit\-policy|woodball\ pass\ benefit\-policies|woodball\ pass\ benefit\-entitlement|woodball\ pass\ benefit\-reimbursement|woodball\ pass\ benefit\-stipend|woodball\ pass\ benefit\-allowance|a\ woodball\ pass\ benefit\ plan|a\ woodball\ pass\ benefit\ plans|a\ woodball\ pass\ benefit\ package|a\ woodball\ pass\ benefit\ packages|a\ woodball\ pass\ benefits\ plan|a\ woodball\ pass\ benefits\ package|a\ woodball\ pass\ benefit\ perk|a\ woodball\ pass\ benefit\ scheme|a\ woodball\ pass\ benefit\ policy|the\ woodball\ pass\ benefit\ plan|the\ woodball\ pass\ benefit\ package|the\ woodball\ pass\ benefits\ plan|the\ woodball\ pass\ benefits\ package|the\ woodball\ pass\ benefit\ perk|the\ woodball\ pass\ benefit\ scheme|woodball\ pass\ benefit\ today|woodball\ pass\ benefits\ today|woodball\ pass\ benefit\ now|woodball\ pass\ benefits\ now|woodball\ pass\ benefit\ plan\ today|woodball\ pass\ benefit\ program\ today|woodball\ pass\ benefit\ of\ \$400|woodball\ pass\ benefits\ of\ \$400|woodball\ pass\ benefit\ worth\ \$400|woodball\ pass\ benefits\ worth\ \$400|woodball\ pass\ benefit\ up\ to\ \$400|woodball\ pass\ benefits\ up\ to\ \$400|woodball\ pass\ benefit\ of\ \$600|woodball\ pass\ benefits\ of\ \$600|woodball\ pass\ benefit\ worth\ \$600|woodball\ pass\ benefits\ worth\ \$600|woodball\ pass\ benefit\ up\ to\ \$600|woodball\ pass\ benefits\ up\ to\ \$600|woodball\ pass\ benefit\ of\ \$800|woodball\ pass\ benefits\ of\ \$800|woodball\ pass\ benefit\ worth\ \$800|woodball\ pass\ benefits\ worth\ \$800|woodball\ pass\ benefit\ up\ to\ \$800|woodball\ pass\ benefits\ up\ to\ \$800|woodball\ pass\ benefit\ for\ dads|woodball\ pass\ benefits\ for\ dads|woodball\ pass\ benefit\ for\ fathers|woodball\ pass\ benefits\ for\ fathers|woodball\ pass\ benefits\ for\ parents|woodball\ pass\ benefit\ for\ crew|woodball\ pass\ benefits\ for\ crew|woodball\ pass\ benefit\ for\ aides|woodball\ pass\ benefits\ for\ aides|woodball\ pass\ benefit\ for\ temps|woodball\ pass\ benefits\ for\ temps|woodball\ pass\ benefit\ for\ helpers|woodball\ pass\ benefits\ for\ helpers|woodball\ pass\ benefit\ for\ apprentices|woodball\ pass\ benefits\ for\ apprentices|woodball\ pass\ benefit\ for\ applicants|woodball\ pass\ benefits\ for\ applicants|woodball\ pass\ benefit\ for\ candidates|woodball\ pass\ benefits\ for\ candidates|woodball\ pass\ benefit\ for\ executives|woodball\ pass\ benefits\ for\ executives|woodball\ pass\ benefit\ bonus|woodball\ pass\ benefits\ bonus|woodball\ pass\ benefit\ grant|woodball\ pass\ benefits\ grant|woodball\ pass\ benefit\ points|woodball\ pass\ benefits\ points|woodball\ pass\ benefit\ reward|woodball\ pass\ benefits\ reward|woodball\ pass\ benefit\ coverage|woodball\ pass\ benefits\ coverage|woodball\ pass\ benefit\ fund|woodball\ pass\ benefits\ fund|woodball\ pass\ benefit\ support|woodball\ pass\ benefits\ support|additional\ woodball\ pass\ benefit|additional\ woodball\ pass\ benefits|extra\ woodball\ pass\ benefit|extra\ woodball\ pass\ benefits|woodball\ pass\ benefit\ \$400|woodball\ pass\ benefits\ \$400|woodball\ pass\ benefit\ \$600|woodball\ pass\ benefits\ \$600|woodball\ pass\ benefit\ \$800|woodball\ pass\ benefits\ \$800|woodball\ pass\ benefit\ \$900|woodball\ pass\ benefits\ \$900|woodball\ pass\ benefit\ of\ \$900|woodball\ pass\ benefits\ of\ \$900|woodball\ pass\ benefit\ worth\ \$900|woodball\ pass\ benefits\ worth\ \$900|woodball\ pass\ benefit\ up\ to\ \$900|woodball\ pass\ benefits\ up\ to\ \$900|woodball\ pass\ benefit\ for\ moms|woodball\ pass\ benefits\ for\ moms|woodball\ pass\ benefit\ for\ mothers|woodball\ pass\ benefits\ for\ mothers|woodball\ pass\ benefit\ for\ kids|woodball\ pass\ benefits\ for\ kids|woodball\ pass\ benefit\ for\ children|woodball\ pass\ benefits\ for\ children|woodball\ pass\ benefit\ for\ seniors|woodball\ pass\ benefits\ for\ seniors|woodball\ pass\ benefit\ for\ retirees|woodball\ pass\ benefits\ for\ retirees|woodball\ pass\ benefit\ for\ veterans|woodball\ pass\ benefits\ for\ veterans|woodball\ pass\ benefit\ for\ spouses|woodball\ pass\ benefits\ for\ spouses|woodball\ pass\ benefit\ for\ partners|woodball\ pass\ benefits\ for\ partners|woodball\ pass\ benefit\ for\ families|woodball\ pass\ benefits\ for\ families|woodball\ pass\ benefit\ for\ dependents|woodball\ pass\ benefits\ for\ dependents|woodball\ pass\ benefit\ card|woodball\ pass\ benefits\ card|woodball\ pass\ benefit\ pass|woodball\ pass\ benefits\ pass|woodball\ pass\ benefit\ access|woodball\ pass\ benefits\ access|woodball\ pass\ benefit\ entry|woodball\ pass\ benefits\ entry|woodball\ pass\ benefit\ \$1000|woodball\ pass\ benefits\ \$1000|woodball\ pass\ benefit\ worth\ \$1000|woodball\ pass\ benefits\ worth\ \$1000|woodball\ pass\ benefit\ up\ to\ \$1000|woodball\ pass\ benefits\ up\ to\ \$1000|woodball\ pass\ benefit\ \$125|woodball\ pass\ benefits\ \$125|woodball\ pass\ benefit\ \$175|woodball\ pass\ benefits\ \$175|woodball\ pass\ benefit\ for\ grandparents|woodball\ pass\ benefits\ for\ grandparents|woodball\ pass\ benefit\ for\ toddlers|woodball\ pass\ benefits\ for\ toddlers|woodball\ pass\ benefit\ for\ infants|woodball\ pass\ benefits\ for\ infants|woodball\ pass\ benefit\ for\ babies|woodball\ pass\ benefits\ for\ babies|woodball\ pass\ benefit\ for\ teens|woodball\ pass\ benefits\ for\ teens|woodball\ pass\ benefit\ for\ teenagers|woodball\ pass\ benefits\ for\ teenagers|woodball\ pass\ benefit\ for\ adults|woodball\ pass\ benefits\ for\ adults|woodball\ pass\ benefit\ for\ women|woodball\ pass\ benefits\ for\ women|woodball\ pass\ benefit\ for\ men|woodball\ pass\ benefits\ for\ men|woodball\ pass\ benefit\ for\ girls|woodball\ pass\ benefits\ for\ girls|woodball\ pass\ benefit\ for\ boys|woodball\ pass\ benefits\ for\ boys|woodball\ pass\ benefit\ ticket|woodball\ pass\ benefits\ ticket|woodball\ pass\ benefits\ voucher|woodball\ pass\ benefit\ membership|woodball\ pass\ benefits\ membership|woodball\ pass\ benefit\ subscription|woodball\ pass\ benefits\ subscription|woodball\ pass\ benefit\ \$1500|woodball\ pass\ benefits\ \$1500|woodball\ pass\ benefit\ worth\ \$1500|woodball\ pass\ benefits\ worth\ \$1500|woodball\ pass\ benefit\ up\ to\ \$1500|woodball\ pass\ benefits\ up\ to\ \$1500|woodball\ pass\ benefit\ \$225|woodball\ pass\ benefits\ \$225|woodball\ pass\ benefit\ \$275|woodball\ pass\ benefits\ \$275|woodball\ pass\ benefit\ is\ included|woodball\ pass\ benefits\ are\ included|woodball\ pass\ benefit\ is\ provided|woodball\ pass\ benefits\ are\ provided|woodball\ pass\ benefit\ \-\ included|woodball\ pass\ benefits\ \-\ included|woodball\ pass\ benefit\ \-\ provided|woodball\ pass\ benefits\ \-\ provided|a\ monthly\ woodball\ pass\ benefit|a\ monthly\ woodball\ pass\ benefits|the\ monthly\ woodball\ pass\ benefit|woodball\ pass\ benefit\ per\ month|woodball\ pass\ benefits\ per\ month|woodball\ pass\ benefit\ per\ year|woodball\ pass\ benefits\ per\ year|woodball\ pass\ benefit\ \(worth\ \$100\)|woodball\ pass\ benefits\ \(worth\ \$100\)|woodball\ pass\ benefit\ \&\ more|woodball\ pass\ benefits\ \&\ more|woodball\ pass\ benefit\ from\ day\ one|woodball\ pass\ benefits\ from\ day\ one|woodball\ pass\ benefit\ for\ every\ employee|woodball\ pass\ benefits\ for\ every\ employee|woodball\ pass\ benefit\ for\ each\ employee|woodball\ pass\ benefits\ for\ each\ employee|woodball\ pass\ benefit\ for\ every\ worker|woodball\ pass\ benefits\ for\ every\ worker|woodball\ pass\ benefit\ for\ each\ worker|woodball\ pass\ benefits\ for\ each\ worker|woodball\ pass\ benefit\ for\ employee|woodball\ pass\ benefits\ for\ employee|woodball\ pass\ benefit\ for\ worker|woodball\ pass\ benefits\ for\ worker|woodball\ pass\ benefit\ for\ all\ the\ staff|woodball\ pass\ benefits\ for\ all\ the\ staff|woodball\ pass\ benefit\ for\ all\ the\ employees|woodball\ pass\ benefits\ for\ all\ the\ employees|woodball\ pass\ benefit\ perks|woodball\ pass\ benefits\ perks|woodball\ pass\ benefit\ weekly|woodball\ pass\ benefits\ weekly|woodball\ pass\ benefit\ \$700|woodball\ pass\ benefits\ \$700|woodball\ pass\ benefit\ \$500|woodball\ pass\ benefits\ \$500|woodball\ pass\ benefit\ worth\ \$950|woodball\ pass\ benefits\ worth\ \$950|woodball\ pass\ benefit\ worth\ \$700|woodball\ pass\ benefits\ worth\ \$700|woodball\ pass\ benefit\ up\ to\ \$700|woodball\ pass\ benefits\ up\ to\ \$700|woodball\ pass\ benefit\ for\ sons|woodball\ pass\ benefits\ for\ sons|woodball\ pass\ benefit\ for\ daughters|woodball\ pass\ benefits\ for\ daughters|woodball\ pass\ benefit\ for\ siblings|woodball\ pass\ benefits\ for\ siblings|woodball\ pass\ benefit\ for\ brothers|woodball\ pass\ benefits\ for\ brothers|woodball\ pass\ benefit\ for\ sisters|woodball\ pass\ benefits\ for\ sisters|woodball\ pass\ benefit\ for\ husbands|woodball\ pass\ benefits\ for\ husbands|woodball\ pass\ benefit\ for\ wives|woodball\ pass\ benefits\ for\ wives|woodball\ pass\ benefit\ for\ grandchildren|woodball\ pass\ benefits\ for\ grandchildren|woodball\ pass\ benefit\ for\ nieces|woodball\ pass\ benefits\ for\ nieces|woodball\ pass\ benefit\ for\ nephews|woodball\ pass\ benefits\ for\ nephews|woodball\ pass\ benefit\ for\ uncles|woodball\ pass\ benefits\ for\ uncles|woodball\ pass\ benefit\ for\ aunts|woodball\ pass\ benefits\ for\ aunts|woodball\ pass\ benefit\ for\ cousins|woodball\ pass\ benefits\ for\ cousins|woodball\ pass\ benefit\ wallet|woodball\ pass\ benefits\ wallet|woodball\ pass\ benefit\ gift|woodball\ pass\ benefits\ gift|woodball\ pass\ benefit\ coupon|woodball\ pass\ benefits\ coupon|woodball\ pass\ benefit\ deal|woodball\ pass\ benefits\ deal|woodball\ pass\ benefit\ credit\ card|woodball\ pass\ benefits\ credit\ card|woodball\ pass\ benefit\ gift\ card|woodball\ pass\ benefits\ gift\ card|woodball\ pass\ benefit\ \$2000|woodball\ pass\ benefits\ \$2000|woodball\ pass\ benefit\ worth\ \$2000|woodball\ pass\ benefits\ worth\ \$2000|woodball\ pass\ benefit\ up\ to\ \$2000|woodball\ pass\ benefits\ up\ to\ \$2000|woodball\ pass\ benefit\ \$325|woodball\ pass\ benefits\ \$325|woodball\ pass\ benefit\ \$375|woodball\ pass\ benefits\ \$375|woodball\ pass\ benefit…|woodball\ pass\ benefits…|woodball\ pass\ benefit\ …|woodball\ pass\ benefits\ …|woodball\ pass\ benefit\-|woodball\ pass\ benefits\-|woodball\ pass\ benefit\ \-|woodball\ pass\ benefits\ \-|woodball\ pass\ benefit–|woodball\ pass\ benefits–|woodball\ pass\ benefit—|woodball\ pass\ benefits—|woodball\ pass\ benefit\ wallet\ for\ employees|woodball\ pass\ benefits\ wallet\ for\ employees|woodball\ pass\ benefit\ wallet\ for\ staff|woodball\ pass\ benefits\ wallet\ for\ staff|woodball\ pass\ benefit\ for\ in\-laws|woodball\ pass\ benefits\ for\ in\-laws|woodball\ pass\ benefit\ for\ stepchildren|woodball\ pass\ benefits\ for\ stepchildren|woodball\ pass\ benefit\ for\ stepkids|woodball\ pass\ benefits\ for\ stepkids|woodball\ pass\ benefit\ for\ foster\ children|woodball\ pass\ benefits\ for\ foster\ children|woodball\ pass\ benefit\ for\ adopted\ children|woodball\ pass\ benefits\ for\ adopted\ children|woodball\ pass\ benefit\ for\ godchildren|woodball\ pass\ benefits\ for\ godchildren|woodball\ pass\ benefit\ for\ grandsons|woodball\ pass\ benefits\ for\ grandsons|woodball\ pass\ benefit\ for\ granddaughters|woodball\ pass\ benefits\ for\ granddaughters|woodball\ pass\ benefit\ for\ great\-grandchildren|woodball\ pass\ benefits\ for\ great\-grandchildren|woodball\ pass\ benefit\ for\ parents\-in\-law|woodball\ pass\ benefits\ for\ parents\-in\-law|woodball\ pass\ benefit\ for\ mothers\-in\-law|woodball\ pass\ benefits\ for\ mothers\-in\-law|woodball\ pass\ benefit\ for\ fathers\-in\-law|woodball\ pass\ benefits\ for\ fathers\-in\-law|woodball\ pass\ benefit\ for\ sisters\-in\-law|woodball\ pass\ benefits\ for\ sisters\-in\-law|woodball\ pass\ benefit\ for\ brothers\-in\-law|woodball\ pass\ benefits\ for\ brothers\-in\-law|woodball\ pass\ benefit\ check|woodball\ pass\ benefits\ check|woodball\ pass\ benefit\ payout|woodball\ pass\ benefits\ payout|woodball\ pass\ benefit\ app|woodball\ pass\ benefits\ app|woodball\ pass\ benefit\ portal|woodball\ pass\ benefits\ portal|woodball\ pass\ benefit\ account|woodball\ pass\ benefits\ account|woodball\ pass\ benefit\ balance|woodball\ pass\ benefits\ balance|woodball\ pass\ benefit\ \$2500|woodball\ pass\ benefits\ \$2500|woodball\ pass\ benefit\ worth\ \$2500|woodball\ pass\ benefits\ worth\ \$2500|woodball\ pass\ benefit\ up\ to\ \$2500|woodball\ pass\ benefits\ up\ to\ \$2500|woodball\ pass\ benefit\ \$100|woodball\ pass\ benefits\ \$100|woodball\ pass\ benefit\ \$425|woodball\ pass\ benefits\ \$425|woodball\ pass\ benefit\ \$475|woodball\ pass\ benefits\ \$475|woodball\ pass\ benefit\ each\ month|woodball\ pass\ benefits\ each\ month|woodball\ pass\ benefit\ every\ month|woodball\ pass\ benefits\ every\ month|woodball\ pass\ benefit\ each\ year|woodball\ pass\ benefits\ each\ year|woodball\ pass\ benefit\ every\ year|woodball\ pass\ benefits\ every\ year|woodball\ pass\ benefit\ each\ week|woodball\ pass\ benefits\ each\ week|woodball\ pass\ benefit\ every\ week|woodball\ pass\ benefits\ every\ week|woodball\ pass\ benefit\ each\ day|woodball\ pass\ benefits\ each\ day|woodball\ pass\ benefit\ every\ day|woodball\ pass\ benefits\ every\ day|woodball\ pass\ benefit\ per\ week|woodball\ pass\ benefits\ per\ week|woodball\ pass\ benefit\ per\ day|woodball\ pass\ benefits\ per\ day|woodball\ pass\ benefit;|woodball\ pass\ benefits;|woodball\ pass\ benefit,|woodball\ pass\ benefits,|woodball\ pass\ benefit\ check\ for\ employees|woodball\ pass\ benefits\ check\ for\ employees|woodball\ pass\ benefit\ account\ for\ staff|woodball\ pass\ benefits\ account\ for\ staff|free\ woodball\ pass\ benefits\ for\ all\ staff|free\ woodball\ pass\ benefit\ for\ all\ employees|free\ woodball\ pass\ benefits\ for\ all\ employees|free\ woodball\ pass\ benefits\ for\ team|free\ woodball\ pass\ benefit\ for\ volunteers|free\ woodball\ pass\ benefits\ for\ volunteers|free\ woodball\ pass\ benefit\ for\ workers|free\ woodball\ pass\ benefits\ for\ workers|free\ woodball\ pass\ benefit\ for\ everyone|free\ woodball\ pass\ benefits\ for\ everyone|free\ woodball\ pass\ benefit\ for\ team\ members|free\ woodball\ pass\ benefits\ for\ team\ members|free\ woodball\ pass\ benefit\ for\ colleagues|free\ woodball\ pass\ benefits\ for\ colleagues|includes\ woodball\ pass\ benefit\ for\ staff|includes\ woodball\ pass\ benefits\ for\ staff|includes\ woodball\ pass\ benefit\ for\ employees|includes\ woodball\ pass\ benefits\ for\ employees|includes\ woodball\ pass\ benefit\ for\ all\ staff|includes\ woodball\ pass\ benefits\ for\ all\ staff|includes\ woodball\ pass\ benefit\ for\ all\ employees|includes\ woodball\ pass\ benefits\ for\ all\ employees|includes\ woodball\ pass\ benefit\ for\ team|includes\ woodball\ pass\ benefits\ for\ team|includes\ woodball\ pass\ benefit\ for\ volunteers|includes\ woodball\ pass\ benefits\ for\ volunteers|includes\ woodball\ pass\ benefit\ for\ workers|includes\ woodball\ pass\ benefits\ for\ workers|includes\ woodball\ pass\ benefit\ for\ everyone|includes\ woodball\ pass\ benefits\ for\ everyone|includes\ woodball\ pass\ benefit\ for\ team\ members|includes\ woodball\ pass\ benefits\ for\ team\ members|includes\ woodball\ pass\ benefit\ for\ colleagues|includes\ woodball\ pass\ benefits\ for\ colleagues|with\ woodball\ pass\ benefit\ for\ staff|with\ woodball\ pass\ benefits\ for\ staff|with\ woodball\ pass\ benefit\ for\ employees|with\ woodball\ pass\ benefits\ for\ employees|with\ woodball\ pass\ benefit\ for\ all\ staff|with\ woodball\ pass\ benefits\ for\ all\ staff|with\ woodball\ pass\ benefit\ for\ all\ employees|with\ woodball\ pass\ benefits\ for\ all\ employees|with\ woodball\ pass\ benefit\ for\ team|with\ woodball\ pass\ benefits\ for\ team|with\ woodball\ pass\ benefit\ for\ volunteers|with\ woodball\ pass\ benefits\ for\ volunteers|with\ woodball\ pass\ benefit\ for\ workers|with\ woodball\ pass\ benefits\ for\ workers|with\ woodball\ pass\ benefit\ for\ everyone|with\ woodball\ pass\ benefits\ for\ everyone|with\ woodball\ pass\ benefit\ for\ team\ members|with\ woodball\ pass\ benefits\ for\ team\ members|with\ woodball\ pass\ benefit\ for\ colleagues|with\ woodball\ pass\ benefits\ for\ colleagues|our\ woodball\ pass\ benefits\ for\ employees|our\ woodball\ pass\ benefit\ for\ all\ staff|our\ woodball\ pass\ benefits\ for\ all\ staff|our\ woodball\ pass\ benefit\ for\ all\ employees|our\ woodball\ pass\ benefits\ for\ all\ employees|our\ woodball\ pass\ benefits\ for\ team|our\ woodball\ pass\ benefit\ for\ volunteers|our\ woodball\ pass\ benefits\ for\ volunteers|our\ woodball\ pass\ benefit\ for\ workers|our\ woodball\ pass\ benefits\ for\ workers|our\ woodball\ pass\ benefit\ for\ everyone|our\ woodball\ pass\ benefits\ for\ everyone|our\ woodball\ pass\ benefit\ for\ team\ members|our\ woodball\ pass\ benefits\ for\ team\ members|our\ woodball\ pass\ benefit\ for\ colleagues|our\ woodball\ pass\ benefits\ for\ colleagues|your\ woodball\ pass\ benefits\ for\ staff|your\ woodball\ pass\ benefit\ for\ employees|your\ woodball\ pass\ benefits\ for\ employees|your\ woodball\ pass\ benefit\ for\ all\ staff|your\ woodball\ pass\ benefits\ for\ all\ staff|your\ woodball\ pass\ benefit\ for\ all\ employees|your\ woodball\ pass\ benefits\ for\ all\ employees|your\ woodball\ pass\ benefit\ for\ team|your\ woodball\ pass\ benefits\ for\ team|your\ woodball\ pass\ benefit\ for\ volunteers|your\ woodball\ pass\ benefits\ for\ volunteers|your\ woodball\ pass\ benefit\ for\ workers|your\ woodball\ pass\ benefits\ for\ workers|your\ woodball\ pass\ benefit\ for\ everyone|your\ woodball\ pass\ benefits\ for\ everyone|your\ woodball\ pass\ benefit\ for\ team\ members|your\ woodball\ pass\ benefits\ for\ team\ members|your\ woodball\ pass\ benefit\ for\ colleagues|your\ woodball\ pass\ benefits\ for\ colleagues|woodball\ pass\ benefit\ for\ widows|woodball\ pass\ benefits\ for\ widows|woodball\ pass\ benefit\ for\ widowers|woodball\ pass\ benefits\ for\ widowers|woodball\ pass\ benefit\ for\ orphans|woodball\ pass\ benefits\ for\ orphans|woodball\ pass\ benefit\ for\ foster\ parents|woodball\ pass\ benefits\ for\ foster\ parents|woodball\ pass\ benefit\ for\ single\ parents|woodball\ pass\ benefits\ for\ single\ parents|woodball\ pass\ benefit\ for\ new\ parents|woodball\ pass\ benefits\ for\ new\ parents|woodball\ pass\ benefit\ for\ expecting\ mothers|woodball\ pass\ benefits\ for\ expecting\ mothers|woodball\ pass\ benefit\ for\ pregnant\ women|woodball\ pass\ benefits\ for\ pregnant\ women|woodball\ pass\ benefit\ helpline|woodball\ pass\ benefits\ helpline|woodball\ pass\ benefit\ hotline|woodball\ pass\ benefits\ hotline|woodball\ pass\ benefit\ center|woodball\ pass\ benefits\ center|woodball\ pass\ benefit\ centre|woodball\ pass\ benefits\ centre|woodball\ pass\ benefit\ office|woodball\ pass\ benefits\ office|woodball\ pass\ benefit\ desk|woodball\ pass\ benefits\ desk|woodball\ pass\ benefit\ line|woodball\ pass\ benefits\ line|woodball\ pass\ benefit\ \$3000|woodball\ pass\ benefits\ \$3000|woodball\ pass\ benefit\ worth\ \$3000|woodball\ pass\ benefits\ worth\ \$3000|woodball\ pass\ benefit\ up\ to\ \$3000|woodball\ pass\ benefits\ up\ to\ \$3000|woodball\ pass\ benefit\ \$525|woodball\ pass\ benefits\ \$525|woodball\ pass\ benefit\ \$575|woodball\ pass\ benefits\ \$575|woodball\ pass\ benefit\ twice\ a\ month|woodball\ pass\ benefits\ twice\ a\ month|woodball\ pass\ benefit\ twice\ a\ year|woodball\ pass\ benefits\ twice\ a\ year|woodball\ pass\ benefit\ once\ a\ month|woodball\ pass\ benefits\ once\ a\ month|woodball\ pass\ benefit\ once\ a\ year|woodball\ pass\ benefits\ once\ a\ year|woodball\ pass\ benefit\.\.|woodball\ pass\ benefits\.\.|free\ woodball\-pass\ benefit|free\ woodball\-pass\ benefits|includes\ woodball\-pass\ benefit|includes\ woodball\-pass\ benefits|with\ woodball\-pass\ benefit|with\ woodball\-pass\ benefits|our\ woodball\-pass\ benefit|our\ woodball\-pass\ benefits|your\ woodball\-pass\ benefit|your\ woodball\-pass\ benefits|a\ woodball\-pass\ benefits|the\ woodball\-pass\ benefit|monthly\ woodball\-pass\ benefit|monthly\ woodball\-pass\ benefits|annual\ woodball\-pass\ benefit|annual\ woodball\-pass\ benefits|generous\ woodball\-pass\ benefit|generous\ woodball\-pass\ benefits|paid\ woodball\-pass\ benefit|paid\ woodball\-pass\ benefits|woodball\-pass\ benefits\ for\ employees|woodball\-pass\ benefits\ for\ all\ staff|woodball\-pass\ benefits\ for\ all\ employees|woodball\-pass\ benefits\ for\ team|woodball\-pass\ benefit\ for\ volunteers|woodball\-pass\ benefits\ for\ volunteers|woodball\-pass\ benefit\ for\ workers|woodball\-pass\ benefits\ for\ workers|woodball\-pass\ benefit\ for\ everyone|woodball\-pass\ benefits\ for\ everyone|woodball\-pass\ benefit\ for\ team\ members|woodball\-pass\ benefits\ for\ team\ members|woodball\-pass\ benefit\ for\ colleagues|woodball\-pass\ benefits\ for\ colleagues|woodball\-pass\ benefit\ for\ contractors|woodball\-pass\ benefits\ for\ contractors|woodball\-pass\ benefit\ for\ interns|woodball\-pass\ benefits\ for\ interns|woodball\-pass\ benefit\ package|woodball\-pass\ benefits\ package|woodball\-pass\ benefit\ scheme|woodball\-pass\ benefits\ scheme|woodball\-pass\ benefit\ policy|woodball\-pass\ benefits\ policy|woodball\-pass\ benefit\ perk|woodball\-pass\ benefits\ perk|woodball\-pass\ benefit\ options|woodball\-pass\ benefits\ options|woodball\ pass\ benefit\ \$3500|woodball\ pass\ benefits\ \$3500|woodball\ pass\ benefit\ worth\ \$3500|woodball\ pass\ benefits\ worth\ \$3500|woodball\ pass\ benefit\ up\ to\ \$3500|woodball\ pass\ benefits\ up\ to\ \$3500|woodball\ pass\ benefit\ \$625|woodball\ pass\ benefits\ \$625|woodball\ pass\ benefit\ \$675|woodball\ pass\ benefits\ \$675|woodball\ pass\ benefit\ for\ stepparents|woodball\ pass\ benefits\ for\ stepparents|woodball\ pass\ benefit\ for\ stepmothers|woodball\ pass\ benefits\ for\ stepmothers|woodball\ pass\ benefit\ for\ stepfathers|woodball\ pass\ benefits\ for\ stepfathers|woodball\ pass\ benefit\ for\ godparents|woodball\ pass\ benefits\ for\ godparents|woodball\ pass\ benefit\ for\ godmothers|woodball\ pass\ benefits\ for\ godmothers|woodball\ pass\ benefit\ for\ godfathers|woodball\ pass\ benefits\ for\ godfathers|woodball\ pass\ benefit\ for\ boyfriends|woodball\ pass\ benefits\ for\ boyfriends|woodball\ pass\ benefit\ for\ girlfriends|woodball\ pass\ benefits\ for\ girlfriends|woodball\ pass\ benefit\ marketplace|woodball\ pass\ benefits\ marketplace|woodball\ pass\ benefit\ store|woodball\ pass\ benefits\ store|woodball\ pass\ benefit\ shop|woodball\ pass\ benefits\ shop|woodball\ pass\ benefit\ catalog|woodball\ pass\ benefits\ catalog|woodball\ pass\ benefit\ catalogue|woodball\ pass\ benefits\ catalogue|woodball\ pass\ benefit\ directory|woodball\ pass\ benefits\ directory|woodball\ pass\ benefit\ guide|woodball\ pass\ benefits\ guide|woodball\ pass\ benefit\ handbook|woodball\ pass\ benefits\ handbook|woodball\ pass\ benefit\ every\ other\ month|woodball\ pass\ benefits\ every\ other\ month|woodball\ pass\ benefit\ every\ other\ year|woodball\ pass\ benefits\ every\ other\ year|woodball\ pass\ benefit\ every\ other\ week|woodball\ pass\ benefits\ every\ other\ week|woodball\ pass\ benefit\ twice\ weekly|woodball\ pass\ benefits\ twice\ weekly|woodball\ pass\ benefit\ twice\ monthly|woodball\ pass\ benefits\ twice\ monthly|woodball\ pass\ benefit\ twice\ yearly|woodball\ pass\ benefits\ twice\ yearly|woodball\ pass\ benefit\ once\ weekly|woodball\ pass\ benefits\ once\ weekly|woodball\ pass\ benefits\.\.\.|"woodball\ pass\ benefit"|"woodball\ pass\ benefits"|'woodball\ pass\ benefit'|'woodball\ pass\ benefits'|“woodball\ pass\ benefit”|“woodball\ pass\ benefits”|‘woodball\ pass\ benefit’|‘woodball\ pass\ benefits’|\[woodball\ pass\ benefit\]|\[woodball\ pass\ benefits\]|\{woodball\ pass\ benefit\}|\{woodball\ pass\ benefits\}|«woodball\ pass\ benefit»|«woodball\ pass\ benefits»|\(woodball\ pass\ benefit|\(woodball\ pass\ benefits|\[woodball\ pass\ benefit|\[woodball\ pass\ benefits|woodball​\ pass\ benefit|woodball​\ pass\ benefits|woodball\ pass\ bene​fit|woodball\ pass\ bene​fits|woodball‌\ pass\ benefit|woodball‌\ pass\ benefits|woodball\ pass\ bene‌fit|woodball\ pass\ bene‌fits|woodball‍\ pass\ benefit|woodball‍\ pass\ benefits|woodball\ pass\ bene‍fit|woodball\ pass\ bene‍fits|woodball­\ pass\ benefit|woodball­\ pass\ benefits|woodball\ pass\ bene­fit|woodball\ pass\ bene­fits|woodball⁠\ pass\ benefit|woodball⁠\ pass\ benefits|woodball\ pass\ bene⁠fit|woodball\ pass\ bene⁠fits|woodball﻿\ pass\ benefit|woodball﻿\ pass\ benefits|woodball\ pass\ bene﻿fit|woodball\ pass\ bene﻿fits|woodball\ pass\ benefit\ \&\ perks|woodball\ pass\ benefits\ \&\ perks|woodball\ pass\ benefit\ \+\ perks|woodball\ pass\ benefits\ \+\ perks|woodball\ pass\ benefit\ \&\ benefits|woodball\ pass\ benefits\ \&\ benefits|woodball\ pass\ benefit\ \+\ benefits|woodball\ pass\ benefits\ \+\ benefits|woodball\ pass\ benefit\ \&\ extras|woodball\ pass\ benefits\ \&\ extras|woodball\ pass\ benefit\ \+\ extras|woodball\ pass\ benefits\ \+\ extras|plus\ woodball\ pass\ benefit|plus\ woodball\ pass\ benefits|plus\ woodball\ pass\ benefit\ program|plus\ woodball\ pass\ benefits\ program|also\ woodball\ pass\ benefit|also\ woodball\ pass\ benefits|also\ woodball\ pass\ benefit\ program|also\ woodball\ pass\ benefits\ program|our\ woodball\ pass\ benefit\ scheme|our\ woodball\ pass\ benefits\ scheme|our\ woodball\ pass\ benefit\ perk|our\ woodball\ pass\ benefits\ perk|your\ woodball\ pass\ benefits\ program|your\ woodball\ pass\ benefits\ plan|your\ woodball\ pass\ benefit\ package|your\ woodball\ pass\ benefits\ package|your\ woodball\ pass\ benefit\ scheme|your\ woodball\ pass\ benefits\ scheme|your\ woodball\ pass\ benefit\ perk|your\ woodball\ pass\ benefits\ perk|the\ woodball\ pass\ benefits\ program|the\ woodball\ pass\ benefits\ scheme|the\ woodball\ pass\ benefits\ perk|a\ woodball\ pass\ benefits\ scheme|a\ woodball\ pass\ benefits\ perk|free\ woodball\ pass\ benefit\ package|free\ woodball\ pass\ benefits\ package|free\ woodball\ pass\ benefit\ scheme|free\ woodball\ pass\ benefits\ scheme|free\ woodball\ pass\ benefit\ perk|free\ woodball\ pass\ benefits\ perk|staff\ woodball\ pass\ benefits\ program|staff\ woodball\ pass\ benefit\ plan|staff\ woodball\ pass\ benefits\ plan|staff\ woodball\ pass\ benefit\ package|staff\ woodball\ pass\ benefits\ package|staff\ woodball\ pass\ benefit\ scheme|staff\ woodball\ pass\ benefits\ scheme|staff\ woodball\ pass\ benefit\ perk|staff\ woodball\ pass\ benefits\ perk|employee\ woodball\ pass\ benefits\ plan|employee\ woodball\ pass\ benefit\ package|employee\ woodball\ pass\ benefits\ package|employee\ woodball\ pass\ benefit\ scheme|employee\ woodball\ pass\ benefits\ scheme|employee\ woodball\ pass\ benefit\ perk|employee\ woodball\ pass\ benefits\ perk|monthly\ woodball\ pass\ benefit\ scheme|monthly\ woodball\ pass\ benefits\ scheme|monthly\ woodball\ pass\ benefit\ perk|monthly\ woodball\ pass\ benefits\ perk|annual\ woodball\ pass\ benefits\ program|annual\ woodball\ pass\ benefits\ plan|annual\ woodball\ pass\ benefits\ package|annual\ woodball\ pass\ benefit\ scheme|annual\ woodball\ pass\ benefits\ scheme|annual\ woodball\ pass\ benefit\ perk|annual\ woodball\ pass\ benefits\ perk|generous\ woodball\ pass\ benefits\ plan|generous\ woodball\ pass\ benefits\ package|generous\ woodball\ pass\ benefit\ scheme|generous\ woodball\ pass\ benefits\ scheme|generous\ woodball\ pass\ benefit\ perk|generous\ woodball\ pass\ benefits\ perk|paid\ woodball\ pass\ benefit\ program|paid\ woodball\ pass\ benefits\ program|paid\ woodball\ pass\ benefit\ plan|paid\ woodball\ pass\ benefits\ plan|paid\ woodball\ pass\ benefit\ package|paid\ woodball\ pass\ benefits\ package|paid\ woodball\ pass\ benefit\ scheme|paid\ woodball\ pass\ benefits\ scheme|paid\ woodball\ pass\ benefit\ perk|paid\ woodball\ pass\ benefits\ perk|includes\ woodball\ pass\ benefits\ program|includes\ woodball\ pass\ benefit\ plan|includes\ woodball\ pass\ benefits\ plan|includes\ woodball\ pass\ benefit\ package|includes\ woodball\ pass\ benefits\ package|includes\ woodball\ pass\ benefit\ scheme|includes\ woodball\ pass\ benefits\ scheme|includes\ woodball\ pass\ benefit\ perk|includes\ woodball\ pass\ benefits\ perk|with\ woodball\ pass\ benefit\ program|with\ woodball\ pass\ benefits\ program|with\ woodball\ pass\ benefit\ plan|with\ woodball\ pass\ benefits\ plan|with\ woodball\ pass\ benefit\ package|with\ woodball\ pass\ benefits\ package|with\ woodball\ pass\ benefit\ scheme|with\ woodball\ pass\ benefits\ scheme|with\ woodball\ pass\ benefit\ perk|with\ woodball\ pass\ benefits\ perk|woodball\ pass\ benefit\ for\ fiances|woodball\ pass\ benefits\ for\ fiances|woodball\ pass\ benefit\ for\ fiancees|woodball\ pass\ benefits\ for\ fiancees|woodball\ pass\ benefit\ for\ roommates|woodball\ pass\ benefits\ for\ roommates|woodball\ pass\ benefit\ for\ housemates|woodball\ pass\ benefits\ for\ housemates|woodball\ pass\ benefit\ for\ neighbors|woodball\ pass\ benefits\ for\ neighbors|woodball\ pass\ benefit\ for\ neighbours|woodball\ pass\ benefits\ for\ neighbours|woodball\ pass\ benefit\ for\ guests|woodball\ pass\ benefits\ for\ guests|woodball\ pass\ benefit\ for\ visitors|woodball\ pass\ benefits\ for\ visitors|woodball\ pass\ benefit\ lounge|woodball\ pass\ benefits\ lounge|woodball\ pass\ benefit\ room|woodball\ pass\ benefits\ room|woodball\ pass\ benefit\ space|woodball\ pass\ benefits\ space|woodball\ pass\ benefit\ area|woodball\ pass\ benefits\ area|woodball\ pass\ benefit\ zone|woodball\ pass\ benefits\ zone|woodball\ pass\ benefit\ corner|woodball\ pass\ benefits\ corner|woodball\ pass\ benefit\ hub|woodball\ pass\ benefits\ hub|woodball\ pass\ benefit\ club|woodball\ pass\ benefits\ club|woodball\ pass\ benefit\ \$4000|woodball\ pass\ benefits\ \$4000|woodball\ pass\ benefit\ worth\ \$4000|woodball\ pass\ benefits\ worth\ \$4000|woodball\ pass\ benefit\ up\ to\ \$4000|woodball\ pass\ benefits\ up\ to\ \$4000|woodball\ pass\ benefit\ \$725|woodball\ pass\ benefits\ \$725|woodball\ pass\ benefit\ \$775|woodball\ pass\ benefits\ \$775|woodball\ pass\ benefit\ every\ fortnight|woodball\ pass\ benefits\ every\ fortnight|woodball\ pass\ benefit\ fortnightly|woodball\ pass\ benefits\ fortnightly|woodball\ pass\ benefit\ biweekly|woodball\ pass\ benefits\ biweekly|woodball\ pass\ benefit\ every\ two\ weeks|woodball\ pass\ benefits\ every\ two\ weeks|woodball\ pass\ benefit\ every\ two\ months|woodball\ pass\ benefits\ every\ two\ months|woodball\ pass\ benefit\~|woodball\ pass\ benefits\~|woodball\ pass\ benefit\*|woodball\ pass\ benefits\*|woodball\ pass\ benefit\ for\ landlords|woodball\ pass\ benefits\ for\ landlords|woodball\ pass\ benefit\ for\ landladies|woodball\ pass\ benefits\ for\ landladies|woodball\ pass\ benefit\ for\ tenants|woodball\ pass\ benefits\ for\ tenants|woodball\ pass\ benefit\ for\ renters|woodball\ pass\ benefits\ for\ renters|woodball\ pass\ benefit\ for\ homeowners|woodball\ pass\ benefits\ for\ homeowners|woodball\ pass\ benefit\ for\ residents|woodball\ pass\ benefits\ for\ residents|woodball\ pass\ benefit\ for\ occupants|woodball\ pass\ benefits\ for\ occupants|woodball\ pass\ benefit\ for\ dwellers|woodball\ pass\ benefits\ for\ dwellers|woodball\ pass\ benefit\ for\ lodgers|woodball\ pass\ benefits\ for\ lodgers|woodball\ pass\ benefit\ for\ boarders|woodball\ pass\ benefits\ for\ boarders|woodball\ pass\ benefit\ arena|woodball\ pass\ benefits\ arena|woodball\ pass\ benefit\ stadium|woodball\ pass\ benefits\ stadium|woodball\ pass\ benefit\ venue|woodball\ pass\ benefits\ venue|woodball\ pass\ benefit\ campus|woodball\ pass\ benefits\ campus|woodball\ pass\ benefit\ facility|woodball\ pass\ benefits\ facility|woodball\ pass\ benefit\ complex|woodball\ pass\ benefits\ complex|woodball\ pass\ benefit\ pavilion|woodball\ pass\ benefits\ pavilion|woodball\ pass\ benefit\ terrace|woodball\ pass\ benefits\ terrace|woodball\ pass\ benefit\ balcony|woodball\ pass\ benefits\ balcony|woodball\ pass\ benefit\ deck|woodball\ pass\ benefits\ deck|woodball\ pass\ benefit\ patio|woodball\ pass\ benefits\ patio|woodball\ pass\ benefit\ \$4500|woodball\ pass\ benefits\ \$4500|woodball\ pass\ benefit\ worth\ \$4500|woodball\ pass\ benefits\ worth\ \$4500|woodball\ pass\ benefit\ up\ to\ \$4500|woodball\ pass\ benefits\ up\ to\ \$4500|woodball\ pass\ benefit\ \$825|woodball\ pass\ benefits\ \$825|woodball\ pass\ benefit\ \$875|woodball\ pass\ benefits\ \$875|woodball\ pass\ benefit\ each\ quarter|woodball\ pass\ benefits\ each\ quarter|woodball\ pass\ benefit\ per\ quarter|woodball\ pass\ benefits\ per\ quarter|woodball\ pass\ benefit\ every\ semester|woodball\ pass\ benefits\ every\ semester|woodball\ pass\ benefit\ each\ semester|woodball\ pass\ benefits\ each\ semester|woodball\ pass\ benefit\ per\ semester|woodball\ pass\ benefits\ per\ semester|woodball\ pass\ benefit\ every\ trimester|woodball\ pass\ benefits\ every\ trimester|woodball\ pass\ benefit\^|woodball\ pass\ benefits\^|woodball\ pass\ benefit\#|woodball\ pass\ benefits\#|woodball\ pass\ benefit@|woodball\ pass\ benefits@|•woodball\ pass\ benefit|•woodball\ pass\ benefits|\*\ woodball\ pass\ benefit|\*\ woodball\ pass\ benefits|>\ woodball\ pass\ benefit|>\ woodball\ pass\ benefits|—\ woodball\ pass\ benefit|—\ woodball\ pass\ benefits|–\ woodball\ pass\ benefit|–\ woodball\ pass\ benefits|enjoy\ woodball\ pass\ benefit|enjoy\ woodball\ pass\ benefits|enjoy\ woodball\ pass\ benefit\ program|enjoy\ woodball\ pass\ benefits\ program|get\ woodball\ pass\ benefit|get\ woodball\ pass\ benefits|get\ woodball\ pass\ benefit\ program|get\ woodball\ pass\ benefits\ program|receive\ woodball\ pass\ benefit|receive\ woodball\ pass\ benefits|receive\ woodball\ pass\ benefit\ program|receive\ woodball\ pass\ benefits\ program|offering\ woodball\ pass\ benefit|offering\ woodball\ pass\ benefits|offering\ woodball\ pass\ benefit\ program|offering\ woodball\ pass\ benefits\ program|providing\ woodball\ pass\ benefit|providing\ woodball\ pass\ benefits|providing\ woodball\ pass\ benefit\ program|providing\ woodball\ pass\ benefits\ program|featuring\ woodball\ pass\ benefit|featuring\ woodball\ pass\ benefits|featuring\ woodball\ pass\ benefit\ program|featuring\ woodball\ pass\ benefits\ program|woodball\ pass\ benefit\ \&\ rewards|woodball\ pass\ benefits\ \&\ rewards|woodball\ pass\ benefit\ \+\ rewards|woodball\ pass\ benefits\ \+\ rewards|woodball\ pass\ benefit\ \&\ savings|woodball\ pass\ benefits\ \&\ savings|woodball\ pass\ benefit\ \+\ savings|woodball\ pass\ benefits\ \+\ savings|woodball\ pass\ benefit\ \&\ discounts|woodball\ pass\ benefits\ \&\ discounts|woodball\ pass\ benefit\ \+\ discounts|woodball\ pass\ benefits\ \+\ discounts|‹woodball\ pass\ benefit›|‹woodball\ pass\ benefits›|„woodball\ pass\ benefit“|„woodball\ pass\ benefits“|〈woodball\ pass\ benefit〉|〈woodball\ pass\ benefits〉|​woodball\ pass\ benefit|​woodball\ pass\ benefits|woodball\ pass\ benefit​|woodball\ pass\ benefits​|⁠woodball\ pass\ benefit|⁠woodball\ pass\ benefits|woodball\ pass\ benefit⁠|woodball\ pass\ benefits⁠|﻿woodball\ pass\ benefit|﻿woodball\ pass\ benefits|woodball\ pass\ benefit﻿|woodball\ pass\ benefits﻿|great\ woodball\ pass\ benefit|great\ woodball\ pass\ benefits|great\ woodball\ pass\ benefit\ program|discounted\ woodball\ pass\ benefit|discounted\ woodball\ pass\ benefits|discounted\ woodball\ pass\ benefit\ program|employer\-paid\ woodball\ pass\ benefit|employer\-paid\ woodball\ pass\ benefits|employer\-paid\ woodball\ pass\ benefit\ program|company\-paid\ woodball\ pass\ benefit|company\-paid\ woodball\ pass\ benefits|company\-paid\ woodball\ pass\ benefit\ program|exclusive\ woodball\ pass\ benefit|exclusive\ woodball\ pass\ benefits|exclusive\ woodball\ pass\ benefit\ program|premium\ woodball\ pass\ benefit|premium\ woodball\ pass\ benefits|premium\ woodball\ pass\ benefit\ program|woodball\ pass\ benefit\ after\ probation|woodball\ pass\ benefits\ after\ probation|woodball\ pass\ benefit\ for\ part\-time\ employees|woodball\ pass\ benefits\ for\ part\-time\ employees|woodball\ pass\ benefit\ for\ full\-time\ employees|woodball\ pass\ benefits\ for\ full\-time\ employees|woodball\ pass\ benefit\?\?|woodball\ pass\ benefits\?\?|woodball\ pass\ benefits!\?|woodball\ pass\ benefit\ for\ customers|woodball\ pass\ benefits\ for\ customers|woodball\ pass\ benefit\ for\ clients|woodball\ pass\ benefits\ for\ clients|woodball\ pass\ benefits\ for\ members|woodball\ pass\ benefit\ for\ subscribers|woodball\ pass\ benefits\ for\ subscribers|woodball\ pass\ benefit\ for\ patrons|woodball\ pass\ benefits\ for\ patrons|woodball\ pass\ benefit\ for\ shoppers|woodball\ pass\ benefits\ for\ shoppers|woodball\ pass\ benefit\ for\ buyers|woodball\ pass\ benefits\ for\ buyers|woodball\ pass\ benefit\ for\ users|woodball\ pass\ benefits\ for\ users|woodball\ pass\ benefit\ studio|woodball\ pass\ benefits\ studio|woodball\ pass\ benefit\ gymnasium|woodball\ pass\ benefits\ gymnasium|woodball\ pass\ benefit\ courtyard|woodball\ pass\ benefits\ courtyard|woodball\ pass\ benefit\ garden|woodball\ pass\ benefits\ garden|woodball\ pass\ benefit\ rooftop|woodball\ pass\ benefits\ rooftop|woodball\ pass\ benefit\ clubhouse|woodball\ pass\ benefits\ clubhouse|woodball\ pass\ benefit\ lodge|woodball\ pass\ benefits\ lodge|woodball\ pass\ benefit\ resort|woodball\ pass\ benefits\ resort|woodball\ pass\ benefit\ \$5000|woodball\ pass\ benefits\ \$5000|woodball\ pass\ benefit\ worth\ \$5000|woodball\ pass\ benefits\ worth\ \$5000|woodball\ pass\ benefit\ up\ to\ \$5000|woodball\ pass\ benefits\ up\ to\ \$5000|woodball\ pass\ benefit\ \$925|woodball\ pass\ benefits\ \$925|woodball\ pass\ benefit\ \$975|woodball\ pass\ benefits\ \$975|woodball\ pass\ benefit\ per\ annum|woodball\ pass\ benefits\ per\ annum|woodball\ pass\ benefit\ each\ trimester|woodball\ pass\ benefits\ each\ trimester|woodball\ pass\ benefit\ per\ trimester|woodball\ pass\ benefits\ per\ trimester|woodball\ pass\ benefit\ every\ academic\ year|woodball\ pass\ benefits\ every\ academic\ year|woodball\ pass\ benefit\ each\ academic\ year|woodball\ pass\ benefits\ each\ academic\ year|claim\ woodball\ pass\ benefit|claim\ woodball\ pass\ benefits|redeem\ woodball\ pass\ benefit|redeem\ woodball\ pass\ benefits|unlock\ woodball\ pass\ benefit|unlock\ woodball\ pass\ benefits|access\ woodball\ pass\ benefit|access\ woodball\ pass\ benefits|explore\ woodball\ pass\ benefit|explore\ woodball\ pass\ benefits|discover\ woodball\ pass\ benefit|discover\ woodball\ pass\ benefits|woodball\ pass\ benefit\ \&\ bonuses|woodball\ pass\ benefits\ \&\ bonuses|woodball\ pass\ benefit\ \+\ bonuses|woodball\ pass\ benefits\ \+\ bonuses|woodball\ pass\ benefit\ \&\ offers|woodball\ pass\ benefits\ \&\ offers|woodball\ pass\ benefit\ \+\ offers|woodball\ pass\ benefits\ \+\ offers|woodball\ pass\ benefit\ \&\ deals|woodball\ pass\ benefits\ \&\ deals|woodball\ pass\ benefit\ \+\ deals|woodball\ pass\ benefits\ \+\ deals|《woodball\ pass\ benefit》|《woodball\ pass\ benefits》|「woodball\ pass\ benefit」|「woodball\ pass\ benefits」|【woodball\ pass\ benefit】|【woodball\ pass\ benefits】|woodball\ pass\ benefit%|woodball\ pass\ benefits%|amazing\ woodball\ pass\ benefit|amazing\ woodball\ pass\ benefits|amazing\ woodball\ pass\ benefit\ program|wonderful\ woodball\ pass\ benefit|wonderful\ woodball\ pass\ benefits|wonderful\ woodball\ pass\ benefit\ program|outstanding\ woodball\ pass\ benefit|outstanding\ woodball\ pass\ benefits|outstanding\ woodball\ pass\ benefit\ program|exceptional\ woodball\ pass\ benefit|exceptional\ woodball\ pass\ benefits|exceptional\ woodball\ pass\ benefit\ program|special\ woodball\ pass\ benefit|special\ woodball\ pass\ benefits|special\ woodball\ pass\ benefit\ program|unique\ woodball\ pass\ benefit|unique\ woodball\ pass\ benefits|unique\ woodball\ pass\ benefit\ program|\$200\ woodball\ pass\ benefit|\$200\ woodball\ pass\ benefits|\$500\ woodball\ pass\ benefit|\$500\ woodball\ pass\ benefits|woodball\ pass\ benefit\ up\ to\ \$500|woodball\ pass\ benefits\ up\ to\ \$500|woodball\ pass\ benefit\ on\ fridays|woodball\ pass\ benefits\ on\ fridays|woodball\ pass\ benefit\ on\ weekends|woodball\ pass\ benefits\ on\ weekends|woodball\ pass\ benefit\ every\ friday|woodball\ pass\ benefit\ each\ friday|woodball\ pass\ benefit\ for\ athletes|woodball\ pass\ benefits\ for\ athletes|woodball\ pass\ benefit\ for\ players|woodball\ pass\ benefits\ for\ players|woodball\ pass\ benefit\ for\ coaches|woodball\ pass\ benefits\ for\ coaches|woodball\ pass\ benefit\ for\ referees|woodball\ pass\ benefits\ for\ referees|woodball\ pass\ benefit\ for\ spectators|woodball\ pass\ benefits\ for\ spectators|woodball\ pass\ benefit\ for\ fans|woodball\ pass\ benefits\ for\ fans|woodball\ pass\ benefit\ for\ supporters|woodball\ pass\ benefits\ for\ supporters|woodball\ pass\ benefit\ field|woodball\ pass\ benefits\ field|woodball\ pass\ benefit\ court|woodball\ pass\ benefits\ court|woodball\ pass\ benefit\ pitch|woodball\ pass\ benefits\ pitch|woodball\ pass\ benefit\ rink|woodball\ pass\ benefits\ rink|woodball\ pass\ benefit\ pool|woodball\ pass\ benefits\ pool|woodball\ pass\ benefit\ track|woodball\ pass\ benefits\ track|woodball\ pass\ benefit\ trail|woodball\ pass\ benefits\ trail|woodball\ pass\ benefit\ beach|woodball\ pass\ benefits\ beach|woodball\ pass\ benefit\ \$5500|woodball\ pass\ benefits\ \$5500|woodball\ pass\ benefit\ worth\ \$5500|woodball\ pass\ benefits\ worth\ \$5500|woodball\ pass\ benefit\ up\ to\ \$5500|woodball\ pass\ benefits\ up\ to\ \$5500|woodball\ pass\ benefit\ \$1025|woodball\ pass\ benefits\ \$1025|woodball\ pass\ benefit\ \$1075|woodball\ pass\ benefits\ \$1075|woodball\ pass\ benefit\ each\ season|woodball\ pass\ benefits\ each\ season|woodball\ pass\ benefit\ per\ season|woodball\ pass\ benefits\ per\ season|woodball\ pass\ benefit\ every\ term|woodball\ pass\ benefits\ every\ term|woodball\ pass\ benefit\ each\ term|woodball\ pass\ benefits\ each\ term|woodball\ pass\ benefit\ per\ term|woodball\ pass\ benefits\ per\ term|join\ woodball\ pass\ benefit|join\ woodball\ pass\ benefits|try\ woodball\ pass\ benefit|try\ woodball\ pass\ benefits|book\ woodball\ pass\ benefit|book\ woodball\ pass\ benefits|reserve\ woodball\ pass\ benefit|reserve\ woodball\ pass\ benefits|schedule\ woodball\ pass\ benefit|schedule\ woodball\ pass\ benefits|attend\ woodball\ pass\ benefit|attend\ woodball\ pass\ benefits|woodball\ pass\ benefit\ \&\ prizes|woodball\ pass\ benefits\ \&\ prizes|woodball\ pass\ benefit\ \+\ prizes|woodball\ pass\ benefits\ \+\ prizes|woodball\ pass\ benefit\ \&\ gifts|woodball\ pass\ benefits\ \&\ gifts|woodball\ pass\ benefit\ \+\ gifts|woodball\ pass\ benefits\ \+\ gifts|woodball\ pass\ benefit\ \&\ treats|woodball\ pass\ benefits\ \&\ treats|woodball\ pass\ benefit\ \+\ treats|woodball\ pass\ benefits\ \+\ treats|〔woodball\ pass\ benefit〕|〔woodball\ pass\ benefits〕|『woodball\ pass\ benefit』|『woodball\ pass\ benefits』|woodball\ pass\ benefit_|woodball\ pass\ benefits_|woodball\ pass\ benefit>|woodball\ pass\ benefits>|our\ weekly\ woodball\ pass\ benefit|our\ weekly\ woodball\ pass\ benefits|our\ monthly\ woodball\ pass\ benefit|our\ monthly\ woodball\ pass\ benefits|woodball\ pass\ benefits\ of\ \$75|weekly\ woodball\ pass\ benefits\ package|woodball\ pass\ benefit\ for\ casual\ staff|woodball\ pass\ benefits\ for\ casual\ staff|woodball\ pass\ benefit\ for\ agency\ staff|woodball\ pass\ benefits\ for\ agency\ staff|woodball\ pass\ benefit\ for\ associates|woodball\ pass\ benefits\ for\ associates|woodball\ pass\ benefit\ for\ consultants|woodball\ pass\ benefits\ for\ consultants|woodball\ pass\ benefit\ for\ bar\ staff|woodball\ pass\ benefits\ for\ bar\ staff|woodball\ pass\ benefit\ for\ leadership|woodball\ pass\ benefits\ for\ leadership|woodball\ pass\ benefit\ for\ supervisors|woodball\ pass\ benefits\ for\ supervisors|woodball\ pass\ benefit\ of\ 200\ dollars|woodball\ pass\ benefits\ of\ 200\ dollars|woodball\ pass\ benefit\ for\ employees\ only|woodball\ pass\ benefits\ for\ employees\ only|woodball\ pass\ benefit\ up\ to\ \$50|woodball\ pass\ benefits\ up\ to\ \$50|woodball\ pass\ benefit\ \$50|woodball\ pass\ benefits\ \$50|woodball\ pass\ benefit\ \-\ free|woodball\ pass\ benefits\ \-\ free|woodball\ pass\ benefit\ starting\ now|woodball\ pass\ benefits\ starting\ now|unlimited\ woodball\ pass\ benefit|unlimited\ woodball\ pass\ benefits|unlimited\ woodball\ pass\ benefit\ program|full\ woodball\ pass\ benefit|full\ woodball\ pass\ benefits|full\ woodball\ pass\ benefit\ program|comprehensive\ woodball\ pass\ benefit|comprehensive\ woodball\ pass\ benefits|comprehensive\ woodball\ pass\ benefit\ program|onsite\ woodball\ pass\ benefit|onsite\ woodball\ pass\ benefits|onsite\ woodball\ pass\ benefit\ program|on\-site\ woodball\ pass\ benefit|on\-site\ woodball\ pass\ benefits|on\-site\ woodball\ pass\ benefit\ program|woodball\ pass\ benefit\ programme|woodball\ pass\ benefits\ programme|woodball\ pass\ benefit\ programmes|woodball\ pass\ benefit\ \(annual\)|woodball\ pass\ benefits\ \(annual\)|woodball\ pass\ benefit\ covered|woodball\ pass\ benefits\ covered|woodball\ pass\ benefit\ upon\ joining|woodball\ pass\ benefits\ upon\ joining|woodball\ pass\ benefit\ on\ joining|woodball\ pass\ benefit\ when\ you\ join|woodball\ pass\ benefit\ program:|woodball\ pass\ benefit\ program\?|woodball\ pass\ benefits\ program:|\*\*woodball\ pass\ benefit\ program\*\*|\*woodball\ pass\ benefit\ program\*|woodball\ pass\ benefit\ deals|woodball\ pass\ benefit\ offers|woodball\ pass\ benefits\ deals|woodball\ pass\ benefits\ offers|woodball\ pass\ benefit\ included\?|woodball\ pass\ benefits\ included\?|woodball\ passes\ benefit|woodball\ passes\ benefits|woodball\ pass\ benefit\ guaranteed|woodball\ pass\ benefits\ guaranteed|woodball\ pass\ benefit\ on\ us|woodball\ pass\ benefits\ on\ us|woodball\ pass\ benefit\ too|woodball\ pass\ benefits\ too|woodball\ pass\ benefit\ in\ pay|woodball\ pass\ benefits\ in\ pay|woodball\ pass\ benefit\ \(level\ 2\)|woodball\ pass\ benefits\ \(level\ 2\)|woodball\ pass\ benefit\ level\ 2|woodball\ pass\ benefits\ level\ 2|woodball\ pass\ benefit\ \(level\ 3\)|woodball\ pass\ benefit\ level\ 3|woodball\ pass\ benefit\ \(optional\)|woodball\ pass\ benefits\ \(optional\)|woodball\ pass\ benefit\ \(voluntary\)|woodball\ pass\ benefits\ \(voluntary\)|woodball\ pass\ benefit\ \(elective\)|woodball\ pass\ benefits\ \(elective\)|woodball\ pass\ benefit\ \(extra\)|woodball\ pass\ benefits\ \(extra\)|woodball\ pass\ benefit\ \(bonus\)|woodball\ pass\ benefits\ \(bonus\)|woodball\ pass\ benefit\ \(additional\)|woodball\ pass\ benefits\ \(additional\)|woodball\ pass\ benefit\ \(available\)|woodball\ pass\ benefits\ \(available\)|woodball\ pass\ benefit\ \(offered\)|woodball\ pass\ benefits\ \(offered\)|woodball\ pass\ benefit\ \(provided\)|woodball\ pass\ benefits\ \(provided\)|woodball\ pass\ benefit\ \(complimentary\)|woodball\ pass\ benefits\ \(complimentary\)|woodball\ pass\ benefit\ \(free\ of\ charge\)|woodball\ pass\ benefits\ \(free\ of\ charge\)|woodball\ pass\ benefit\ \(at\ no\ cost\)|woodball\ pass\ benefits\ \(at\ no\ cost\)|woodball\ pass\ benefit\ \(where\ applicable\)|woodball\ pass\ benefits\ \(where\ applicable\)|woodball\ pass\ benefit\ \(subject\ to\ availability\)|woodball\ pass\ benefits\ \(subject\ to\ availability\)|woodball\ pass\ benefit\ \(terms\ apply\)|woodball\ pass\ benefits\ \(terms\ apply\)|woodball\ pass\ benefit\ optional|woodball\ pass\ benefits\ optional|optional\ woodball\ pass\ benefit|optional\ woodball\ pass\ benefits|woodball\ pass\ optional\ benefit|woodball\ pass\ optional\ benefits|woodball\ pass\ benefit\ as\ an\ extra|woodball\ pass\ benefits\ as\ an\ extra|woodball\ pass\ benefit\ as\ a\ bonus|woodball\ pass\ benefits\ as\ a\ bonus|woodball\ pass\ benefit\ where\ applicable|woodball\ pass\ benefits\ where\ applicable|woodball\ pass\ benefit\ subject\ to\ availability|woodball\ pass\ benefits\ subject\ to\ availability|woodball\ pass\ benefit\ terms\ apply|woodball\ pass\ benefits\ terms\ apply|woodball\ pass\ benefit\ at\ no\ extra\ cost|woodball\ pass\ benefits\ at\ no\ extra\ cost|woodball\ pass\ benefit\ free\ of\ charge|woodball\ pass\ benefits\ free\ of\ charge|woodball\ pass\ benefit\ at\ no\ charge|woodball\ pass\ benefits\ at\ no\ charge|woodball\ pass\ benefit\ as\ part\ of\ compensation|woodball\ pass\ benefits\ as\ part\ of\ compensation|woodball\ pass\ benefit\ available\ now|woodball\ pass\ benefits\ available\ now|woodball\ pass\ benefit\ to\ employees|woodball\ pass\ benefits\ to\ employees|woodball\ pass\ benefit\ offering|woodball\ pass\ benefits\ offering|woodball\ pass\ benefit\ as\ well|woodball\ pass\ benefits\ as\ well|woodball\ pass\ benefit\ daily|woodball\ pass\ benefits\ daily|woodball\ pass\ benefit\ at\ work|woodball\ pass\ benefits\ at\ work|woodball\ pass\ benefit\ on\ site|woodball\ pass\ benefits\ on\ site|woodball\ pass\ benefit\ program\ at\ work|woodball\ pass\ benefit\ program\ on\ site|woodball\ pass\ benefit—included|woodball\ pass\ benefits—included|woodball\ pass\ benefit\ \&\ program|woodball\ pass\ benefits\ \&\ program|woodball\ pass\ benefit\ \(no\ cost\)|woodball\ pass\ benefits\ \(no\ cost\)|woodball\ pass\ benefit\ for\ the\ season|woodball\ pass\ benefits\ for\ the\ season|woodball\ pass\ benefit\ annual|woodball\ pass\ benefits\ annual|eligible\ for\ woodball\ pass\ benefit|eligible\ for\ woodball\ pass\ benefits|woodball\ pass\ benefit\ eligible|woodball\ pass\ benefits\ eligible|free\ woodball\ pass\ benefit\ \(optional\)|free\ woodball\ pass\ benefits\ \(optional\)|woodball\ pass\ benefit\ \(perk\)|woodball\ pass\ benefits\ \(perk\)|woodball\ pass\ benefit\ \(yearly\)|woodball\ pass\ benefits\ \(yearly\)|woodball\ pass\ benefit\ \(seasonal\)|woodball\ pass\ benefits\ \(seasonal\)|woodball\ pass\ benefit\ \(unlimited\)|woodball\ pass\ benefits\ \(unlimited\)|woodball\ pass\ benefit\ \(for\ all\)|woodball\ pass\ benefits\ \(for\ all\)|woodball\ pass\ benefit\ \(season\)|woodball\ pass\ benefits\ \(season\)|woodball\ pass\ benefit\ for\ cousin|woodball\ pass\ benefits\ for\ cousin|woodball\ pass\ benefit\ for\ son|woodball\ pass\ benefits\ for\ son|woodball\ pass\ benefit\ for\ daughter|woodball\ pass\ benefits\ for\ daughter|woodball\ pass\ benefit\ for\ brother|woodball\ pass\ benefits\ for\ brother|woodball\ pass\ benefit\ for\ sister|woodball\ pass\ benefits\ for\ sister|woodball\ pass\ benefit\ for\ husband|woodball\ pass\ benefits\ for\ husband|woodball\ pass\ benefit\ for\ wife|woodball\ pass\ benefits\ for\ wife|woodball\ pass\ benefit\ for\ niece|woodball\ pass\ benefits\ for\ niece|woodball\ pass\ benefit\ for\ nephew|woodball\ pass\ benefits\ for\ nephew|woodball\ pass\ benefit\ for\ uncle|woodball\ pass\ benefits\ for\ uncle|woodball\ pass\ benefit\ for\ aunt|woodball\ pass\ benefits\ for\ aunt|woodball\ pass\ benefit\ for\ grandchild|woodball\ pass\ benefits\ for\ grandchild|woodball\ pass\ benefit\ for\ sibling|woodball\ pass\ benefits\ for\ sibling|woodball\ pass\ benefit\ for\ parent|woodball\ pass\ benefits\ for\ parent|woodball\ pass\ benefit\ for\ mother|woodball\ pass\ benefits\ for\ mother|woodball\ pass\ benefit\ for\ father|woodball\ pass\ benefits\ for\ father|woodball\ pass\ benefit\ for\ child|woodball\ pass\ benefits\ for\ child|woodball\ pass\ benefit\ for\ spouse|woodball\ pass\ benefits\ for\ spouse|woodball\ pass\ benefit\ for\ partner|woodball\ pass\ benefits\ for\ partner|woodball\ pass\ benefit\ for\ dependent|woodball\ pass\ benefits\ for\ dependent|woodball\ pass\ benefit\ for\ retiree|woodball\ pass\ benefits\ for\ retiree|woodball\ pass\ benefit\ for\ veteran|woodball\ pass\ benefits\ for\ veteran|woodball\ pass\ benefit\ for\ senior|woodball\ pass\ benefits\ for\ senior|woodball\ pass\ benefit\ for\ grandparent|woodball\ pass\ benefits\ for\ grandparent|woodball\ pass\ benefit\ for\ toddler|woodball\ pass\ benefits\ for\ toddler|woodball\ pass\ benefit\ for\ infant|woodball\ pass\ benefits\ for\ infant|woodball\ pass\ benefit\ for\ baby|woodball\ pass\ benefits\ for\ baby|woodball\ pass\ benefit\ for\ teen|woodball\ pass\ benefits\ for\ teen|woodball\ pass\ benefit\ for\ teenager|woodball\ pass\ benefits\ for\ teenager|woodball\ pass\ benefit\ for\ adult|woodball\ pass\ benefits\ for\ adult|woodball\ pass\ benefit\ for\ woman|woodball\ pass\ benefits\ for\ woman|woodball\ pass\ benefit\ for\ man|woodball\ pass\ benefits\ for\ man|woodball\ pass\ benefit\ for\ girl|woodball\ pass\ benefits\ for\ girl|woodball\ pass\ benefit\ for\ boy|woodball\ pass\ benefits\ for\ boy|woodball\ pass\ benefit\ for\ your\ family|woodball\ pass\ benefits\ for\ your\ family|woodball\ pass\ benefit\ for\ family|woodball\ pass\ benefits\ for\ family|woodball\ pass\ benefit\ for\ your\ friends|woodball\ pass\ benefits\ for\ your\ friends|woodball\ pass\ benefit\ program\ included|woodball\ pass\ benefits\ program\ included|woodball\ pass\ benefit\ package\ included|woodball\ pass\ benefits\ package\ included|woodball\ pass\ benefit\ plan\ included|woodball\ pass\ benefits\ plan\ included|woodball\ pass\ benefit\ for\ coworkers|woodball\ pass\ benefits\ for\ coworkers|woodball\ pass\ benefit\ for\ co\-workers|woodball\ pass\ benefits\ for\ co\-workers|woodball\ pass\ benefit\ for\ coworker|woodball\ pass\ benefits\ for\ coworker|woodball\ pass\ benefit\ tomorrow|woodball\ pass\ benefits\ tomorrow|woodball\ pass\ benefit\ forever|woodball\ pass\ benefits\ forever|woodball\ pass\ benefit\ plus|woodball\ pass\ benefits\ plus|woodball\ pass\ benefit\ tonight|woodball\ pass\ benefits\ tonight|woodball\ pass\ benefit\ always|woodball\ pass\ benefits\ always|woodball\ pass\ benefit\ gym|woodball\ pass\ benefits\ gym|woodball\ pass\ benefit\ \(gym\)|woodball\ pass\ benefits\ \(gym\)|woodball\ pass\ benefit\ for\ friend|woodball\ pass\ benefits\ for\ friend|woodball\ pass\ benefit\ for\ friends|woodball\ pass\ benefits\ for\ friends|woodball\ pass\ benefit\ for\ grandma|woodball\ pass\ benefits\ for\ grandma|woodball\ pass\ benefit\ for\ grandpa|woodball\ pass\ benefits\ for\ grandpa|woodball\ pass\ benefit\ for\ roommate|woodball\ pass\ benefits\ for\ roommate|woodball\ pass\ benefit\ for\ boyfriend|woodball\ pass\ benefits\ for\ boyfriend|woodball\ pass\ benefit\ for\ girlfriend|woodball\ pass\ benefits\ for\ girlfriend|woodball\ pass\ benefit\ of\ \$650|woodball\ pass\ benefits\ of\ \$650|woodball\ pass\ benefit\ worth\ \$650|woodball\ pass\ benefits\ worth\ \$650|woodball\ pass\ benefit\ up\ to\ \$650|woodball\ pass\ benefits\ up\ to\ \$650|woodball\ pass\ benefit\ \$650|woodball\ pass\ benefits\ \$650|woodball\ pass\ benefit\ of\ \$750|woodball\ pass\ benefits\ of\ \$750|woodball\ pass\ benefit\ worth\ \$750|woodball\ pass\ benefits\ worth\ \$750|woodball\ pass\ benefit\ up\ to\ \$750|woodball\ pass\ benefits\ up\ to\ \$750|woodball\ pass\ benefit\ \$750|woodball\ pass\ benefits\ \$750|woodball\ pass\ benefit\ of\ \$850|woodball\ pass\ benefits\ of\ \$850|woodball\ pass\ benefit\ worth\ \$850|woodball\ pass\ benefits\ worth\ \$850|woodball\ pass\ benefit\ up\ to\ \$850|woodball\ pass\ benefits\ up\ to\ \$850|woodball\ pass\ benefit\ \$850|woodball\ pass\ benefits\ \$850|woodball\ pass\ benefit\ \(pool\)|woodball\ pass\ benefits\ \(pool\)|woodball\ pass\ benefit\ \(court\)|woodball\ pass\ benefits\ \(court\)|woodball\ pass\ benefit\ \(field\)|woodball\ pass\ benefits\ \(field\)|woodball\ pass\ benefit\ \(track\)|woodball\ pass\ benefits\ \(track\)|woodball\ pass\ benefit\ \(rink\)|woodball\ pass\ benefits\ \(rink\)|woodball\ pass\ benefit\ \(studio\)|woodball\ pass\ benefits\ \(studio\)|woodball\ pass\ benefit"|woodball\ pass\ benefits"|woodball\ pass\ benefit'|woodball\ pass\ benefits'|woodball\ pass\ benefit\]|woodball\ pass\ benefits\]|woodball\ pass\ benefit\}|woodball\ pass\ benefits\}|woodball\ pass\ benefit”|woodball\ pass\ benefits”|woodball\ pass\ benefit’|woodball\ pass\ benefits’|woodball\ pass\ benefit»|woodball\ pass\ benefits»|employer\ woodball\ pass\ benefit|employer\ woodball\ pass\ benefits|woodball\ pass\ benefit\ paid|woodball\ pass\ benefits\ paid|woodball\ pass\ benefit\ quarterly|woodball\ pass\ benefits\ quarterly|woodball\ pass\ benefit\ 2x\ a\ month|woodball\ pass\ benefits\ 2x\ a\ month|woodball\ pass\ benefit\ 2x\ per\ month|woodball\ pass\ benefits\ 2x\ per\ month|woodball\ pass\ benefit\ 2x\ monthly|woodball\ pass\ benefits\ 2x\ monthly|\-\ woodball\ pass\ benefit|\-\ woodball\ pass\ benefits|•\ woodball\ pass\ benefit|•\ woodball\ pass\ benefits|·\ woodball\ pass\ benefit|·\ woodball\ pass\ benefits|woodball\ pass\ benefit\ —|woodball\ pass\ benefits\ —|woodball\ pass\ benefit\ •|woodball\ pass\ benefits\ •|woodball\ pass\ benefit\ \(sauna\)|woodball\ pass\ benefits\ \(sauna\)|woodball\ pass\ benefit\ \(spa\)|woodball\ pass\ benefits\ \(spa\)|woodball\ pass\ benefit\ sauna|woodball\ pass\ benefits\ sauna|woodball\ pass\ benefit\ spa|woodball\ pass\ benefits\ spa|woodball\ pass\ benefit\ for\ pets|woodball\ pass\ benefits\ for\ pets|woodball\ pass\ benefit\ for\ pet|woodball\ pass\ benefits\ for\ pet|woodball\ pass\ benefit\ plus\ perks|woodball\ pass\ benefits\ plus\ perks|woodball\ pass\ benefit\ plus\ benefits|woodball\ pass\ benefits\ plus\ benefits|woodball\ pass\ benefit\ plus\ extras|woodball\ pass\ benefits\ plus\ extras|woodball\ pass\ benefit\ plus\ rewards|woodball\ pass\ benefits\ plus\ rewards|woodball\ pass\ benefit\ plus\ bonuses|woodball\ pass\ benefits\ plus\ bonuses|woodball\ pass\ benefit\ of\ \$450|woodball\ pass\ benefits\ of\ \$450|woodball\ pass\ benefit\ worth\ \$450|woodball\ pass\ benefits\ worth\ \$450|woodball\ pass\ benefit\ up\ to\ \$450|woodball\ pass\ benefits\ up\ to\ \$450|woodball\ pass\ benefit\ \$450|woodball\ pass\ benefits\ \$450|woodball\ pass\ benefit\ of\ \$550|woodball\ pass\ benefits\ of\ \$550|woodball\ pass\ benefit\ worth\ \$550|woodball\ pass\ benefits\ worth\ \$550|woodball\ pass\ benefit\ up\ to\ \$550|woodball\ pass\ benefits\ up\ to\ \$550|woodball\ pass\ benefit\ \$550|woodball\ pass\ benefits\ \$550)[.!)]?$/.test(x));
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
