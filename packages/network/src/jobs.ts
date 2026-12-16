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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\ program|roundnet\ ticket\ provided\ benefit|roundnet\ ticket\ allowance\ benefit|roundnet\ ticket\ stipend\ benefit|roundnet\ ticket\ coverage\ benefit|roundnet\ ticket\ perk\ benefit\ program|roundnet\ ticket\ access\ benefit\ program|roundnet\ ticket\ benefit\ provided|employee\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\ program\ provided|roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ included|roundnet\ ticket\ benefit\ package|includes\ roundnet\ ticket\ benefit|free\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\-program|roundnet\-ticket\ benefit\-program|roundnet\ ticket\ benefit\ plan|roundnet\ ticket\ benefit\ offered|roundnet\ ticket\ benefits\ program|roundnet\ ticket\-benefit|roundnet\-ticket\ benefit|roundnet\-ticket\-benefit|roundnet\ ticket\-benefit\ program|roundnet\ ticket\ benefits\ package|employee\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefits\ included|roundnet\-ticket\ benefits|roundnet\ ticket\ benefits\ plan|roundnet\ ticket\ benefits\ offered|includes\ roundnet\ ticket\ benefits|free\ roundnet\ ticket\ benefits|a\ roundnet\ ticket\ benefit|the\ roundnet\ ticket\ benefit|\(roundnet\ ticket\ benefit\)|roundnet\ ticket\ benefit\?|roundnet\ ticket\ benefit:|roundnet–ticket\ benefit|a\ roundnet\ ticket\ benefits|the\ roundnet\ ticket\ benefits|free\ roundnet\ ticket\ benefits\ program|includes\ roundnet\ ticket\ benefit\ program|free\ roundnet\ ticket\ benefit\ program|roundnet\ ticket\ benefit\ available|roundnet\ ticket\ benefits\ available|our\ roundnet\ ticket\ benefit|with\ roundnet\ ticket\ benefit|roundnet\ ticket–benefit|roundnet\ ticket\ benefit\ for\ employees|roundnet\ ticket\ benefits\ for\ employees|roundnet\ ticket\ benefit\ for\ staff|roundnet\ ticket\ benefits\ for\ staff|roundnet\ ticket\ benefit\ for\ all\ staff|roundnet\ ticket\ benefits\ for\ all\ staff|roundnet—ticket\ benefit|roundnet\ ticket—benefit|roundnet—ticket\ benefits|roundnet\ ticket—benefits|roundnet–ticket\ benefits|roundnet\ ticket–benefits|roundnet\ ticket\-benefits|roundnet\-ticket\-benefits|roundnet\ ticket\-benefits\ program|roundnet\-ticket\ benefits\ program|roundnet\ ticket\ benefit\ for\ all\ employees|roundnet\ ticket\ benefits\ for\ all\ employees|roundnet\-ticket\ benefit\ program|roundnet\-ticket\ benefit\ plan|roundnet\-ticket\ benefits\ plan|roundnet\ ticket\ benefit\ programs|roundnet\ ticket\ benefits\ programs|roundnet\ ticket\ benefits\-program|roundnet–ticket\ benefit\ program|roundnet—ticket\ benefit\ program|a\ roundnet\ ticket\ benefit\ program|the\ roundnet\ ticket\ benefit\ program|a\ roundnet\ ticket\ benefits\ program|roundnet–ticket–benefit|roundnet–ticket–benefits|roundnet—ticket—benefit|roundnet\ ticket\ benefit\ for\ team|roundnet\ ticket\ benefits\ for\ team|roundnet\ ticket\ benefit\ for\ the\ team|roundnet\ ticket\ benefits\ for\ the\ team|including\ roundnet\ ticket\ benefit|including\ roundnet\ ticket\ benefits|includes\ a\ roundnet\ ticket\ benefit|includes\ the\ roundnet\ ticket\ benefit|including\ a\ roundnet\ ticket\ benefit|including\ the\ roundnet\ ticket\ benefit|your\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\ packages|roundnet\ ticket\ benefit\ plans|roundnet\ ticket\ benefits\ packages|roundnet\ ticket\ benefits\ plans|roundnet\ ticket\ benefit\ for\ everyone|roundnet\ ticket\ benefits\ for\ everyone|roundnet\ ticket\ benefit\ for\ members|roundnet\ ticket\ benefit\ for\ workers|roundnet—ticket—benefits|roundnet\ ticket\ benefit\ for\ team\ members|roundnet\ ticket\ benefit\ for\ colleagues|roundnet\ ticket\ benefits\ for\ colleagues|roundnet\ ticket\ benefit\ for\ teammates|roundnet\ ticket\ benefits\ for\ teammates|roundnet\ ticket\ benefits\ for\ workers|roundnet\ ticket\ benefit\ for\ all\ workers|roundnet\ ticket\ benefit\ for\ personnel|roundnet\ ticket\ benefits\ for\ personnel|roundnet\ ticket\ benefits\ for\ all\ workers|roundnet\ ticket\ benefits\ for\ all\ members|roundnet\ ticket\ benefit\ for\ all\ members|roundnet\ ticket\ benefit\ program\ for\ employees|roundnet\ ticket\ benefits\ program\ for\ employees|roundnet\ ticket\ benefit\ plan\ for\ staff|roundnet\ ticket\ benefits\ plan\ for\ staff|roundnet\ ticket\ benefit\ program\ for\ staff|roundnet\ ticket\ benefit\ plan\ for\ employees|roundnet\ ticket\ benefits\ program\ for\ staff|roundnet\ ticket\ benefits\ plan\ for\ employees|roundnet\ ticket\ benefit\ for\ our\ staff|roundnet\ ticket\ benefits\ for\ our\ staff|roundnet\ ticket\ benefit\ for\ our\ team|roundnet\ ticket\ benefits\ for\ our\ team|roundnet\ ticket\ benefit\ for\ our\ employees|employee\ roundnet\ ticket\ benefit\ program|employee\ roundnet\ ticket\ benefits\ program|employee\ roundnet\ ticket\ benefit\ plan|employees\ roundnet\ ticket\ benefit\ program|staff\ roundnet\ ticket\ benefit\ program|monthly\ roundnet\ ticket\ benefit|monthly\ roundnet\ ticket\ benefits|monthly\ roundnet\ ticket\ benefit\ program|monthly\ roundnet\ ticket\ benefits\ program|monthly\ roundnet\ ticket\ benefit\ plan|monthly\ roundnet\ ticket\ benefits\ plan|free\ roundnet\ ticket\ benefit\ plan|free\ roundnet\ ticket\ benefits\ plan|roundnet\ ticket\ benefit\ plan\ provided|roundnet\ ticket\ benefits\ plan\ provided|roundnet\ ticket\ benefit\ package\ provided|our\ roundnet\ ticket\ benefits|roundnet\-ticket\ benefit\ for\ staff|roundnet\-ticket\ benefits\ for\ staff|roundnet\-ticket\ benefit\ for\ employees|roundnet\-ticket\ benefit\ for\ team|roundnet\-ticket\ benefit\ for\ all\ employees|roundnet\-ticket\ benefit\ for\ all\ staff|roundnet\ ticket\ benefit\ for\ contractors|roundnet\ ticket\ benefits\ for\ contractors|roundnet\ ticket\ benefit\ scheme|roundnet\ ticket\ benefits\ scheme|a\ roundnet\-ticket\-benefit|a\ roundnet\-ticket\ benefit|a\ roundnet\ ticket\-benefit|the\ roundnet\-ticket\-benefit|the\ roundnet\-ticket\ benefits|the\ roundnet\ ticket\-benefits|the\ roundnet\-ticket\-benefits|roundnet\-ticket\ benefits\ programs|roundnet\-ticket\-benefits\ programs|roundnet\ ticket\-benefits\ programs|annual\ roundnet\ ticket\ benefit|annual\ roundnet\ ticket\ benefits|annual\ roundnet\ ticket\ benefit\ program|annual\ roundnet\ ticket\ benefit\ plan|roundnet\ ticket\ benefit\ for\ interns|roundnet\ ticket\ benefits\ for\ interns|roundnet\ ticket\ benefit\ program\ for\ interns|generous\ roundnet\ ticket\ benefit|generous\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ for\ you|roundnet\ ticket\ benefits\ for\ you|with\ a\ roundnet\ ticket\ benefit|with\ a\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ program\ for\ team|roundnet\ ticket\ benefits\ program\ for\ team|roundnet\ ticket\ benefit\ plan\ for\ team|roundnet\ ticket\ benefits\ plan\ for\ team|roundnet\ ticket\ benefit\ program\ for\ the\ team|roundnet\ ticket\ benefit\ plan\ for\ the\ team|roundnet\ ticket\ benefit\ program\ for\ our\ team|roundnet\ ticket\ benefit\ plan\ for\ our\ team|roundnet\ ticket\ benefit\ package\ for\ team|roundnet\ ticket\ benefits\ package\ for\ team|roundnet\ ticket\ benefit\ programs\ for\ team|roundnet\ ticket\ benefit\ plans\ for\ team|roundnet\ ticket\ benefit\ for\ new\ hires|roundnet\ ticket\ benefits\ for\ new\ hires|roundnet\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ roundnet\ ticket\ benefit|quarterly\ roundnet\ ticket\ benefits|quarterly\ roundnet\ ticket\ benefit\ program|quarterly\ roundnet\ ticket\ benefit\ plan|roundnet\ tickets\ benefit|roundnet\ tickets\ benefits|roundnet\ ticket\ benefit\ monthly|roundnet\ ticket\ benefits\ monthly|wellness\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\.\.\.|roundnet\ ticket\ benefit\ program\ for\ all\ employees|roundnet\ ticket\ benefit\ plan\ for\ all\ staff|roundnet\ ticket\ benefit\ package\ for\ employees|roundnet\ ticket\ benefit\ program\ for\ contractors|roundnet\ ticket\ benefit\ scheme\ for\ employees|roundnet\ ticket\ benefit\ for\ all\ team\ members|roundnet\ ticket\ benefit\ available\ for\ employees|roundnet\ ticket\ benefit\ included\ for\ staff|roundnet\ ticket\ benefit\ stipend|roundnet\ ticket\ benefit\ of\ \$100|roundnet\ ticket\ benefits\ program\ for\ all\ employees|roundnet\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ roundnet\ ticket\ benefit|free\ monthly\ roundnet\ ticket\ benefits|monthly\ free\ roundnet\ ticket\ benefit|free\ weekly\ roundnet\ ticket\ benefit|free\ annual\ roundnet\ ticket\ benefit|free\ quarterly\ roundnet\ ticket\ benefit|weekly\ roundnet\ ticket\ benefit|weekly\ roundnet\ ticket\ benefits|daily\ roundnet\ ticket\ benefit|daily\ roundnet\ ticket\ benefits|generous\ roundnet\ ticket\ benefit\ program|generous\ roundnet\ ticket\ benefits\ program|generous\ roundnet\ ticket\ benefit\ plan|generous\ roundnet\ ticket\ benefit\ package|monthly\ roundnet\ ticket\ benefit\ package|monthly\ roundnet\ ticket\ benefits\ package|annual\ roundnet\ ticket\ benefit\ package|quarterly\ roundnet\ ticket\ benefit\ package|weekly\ roundnet\ ticket\ benefit\ package|monthly\ roundnet\ ticket\ stipend\ benefit|roundnet\ ticket\ benefit\ entitlement|roundnet\ ticket\ benefits\ entitlement|roundnet\ ticket\ benefit\ offer|roundnet\ ticket\ benefits\ offer|roundnet\ ticket\ benefit\ perk|roundnet\ ticket\ benefits\ perk|roundnet\ ticket\ benefit\ available\ for\ staff|roundnet\ ticket\ benefit\ \(included\)|roundnet\ ticket\ benefits\ \(included\)|free\ roundnet\ ticket\ benefit\ for\ staff|free\ roundnet\ ticket\ benefits\ for\ staff|free\ roundnet\ ticket\ benefit\ for\ employees|free\ roundnet\ ticket\ benefits\ for\ employees|free\ roundnet\ ticket\ benefit\ for\ team|free\ roundnet\ ticket\ benefit\ for\ all\ staff|free\ roundnet\ ticket\ benefit\ for\ our\ staff|free\ roundnet\ ticket\ benefit\ for\ our\ team|our\ roundnet\ ticket\ benefit\ program|our\ roundnet\ ticket\ benefits\ program|our\ roundnet\ ticket\ benefit\ plan|our\ roundnet\ ticket\ benefits\ plan|our\ roundnet\ ticket\ benefit\ package|our\ roundnet\ ticket\ benefits\ package|your\ roundnet\ ticket\ benefit\ program|your\ roundnet\ ticket\ benefit\ plan|roundnet\ ticket\ benefit\ for\ remote\ staff|roundnet\ ticket\ benefits\ for\ remote\ staff|roundnet\ ticket\ benefit\ for\ remote\ employees|roundnet\ ticket\ benefits\ for\ remote\ employees|roundnet\ ticket\ benefit\ for\ remote\ team|roundnet\ ticket\ benefit\ for\ remote\ workers|roundnet\ ticket\ benefit\ for\ remote\ team\ members|remote\ roundnet\ ticket\ benefit|remote\ roundnet\ ticket\ benefits|remote\ roundnet\ ticket\ benefit\ program|roundnet\ ticket\ benefit\ for\ hybrid\ staff|roundnet\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\ for\ on\-site\ staff|staff\ roundnet\ ticket\ benefit|staff\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ schemes|roundnet\ ticket\ benefits\ schemes|roundnet\ ticket\ benefit\ of\ \$50|roundnet\ ticket\ benefits\ of\ \$50|roundnet\ ticket\ benefit\ of\ \$25|roundnet\ ticket\ benefit\ of\ \$200|monthly\ free\ roundnet\ ticket\ benefits|free\ monthly\ roundnet\ ticket\ benefit\ program|with\ roundnet\ ticket\ benefits|with\ the\ roundnet\ ticket\ benefit|with\ the\ roundnet\ ticket\ benefits|our\ roundnet\ ticket\ benefit\ for\ staff|our\ roundnet\ ticket\ benefits\ for\ staff|our\ roundnet\ ticket\ benefit\ for\ employees|our\ roundnet\ ticket\ benefit\ for\ team|your\ roundnet\ ticket\ benefit\ for\ staff|roundnet\ ticket\ benefits\ provided|roundnet\ ticket\ benefit\ provided\ for\ staff|weekly\ roundnet\ ticket\ benefit\ program|weekly\ roundnet\ ticket\ benefits\ program|weekly\ roundnet\ ticket\ benefit\ plan|daily\ roundnet\ ticket\ benefit\ program|roundnet\ ticket\ benefit\ for\ part\-timers|roundnet\ ticket\ benefits\ for\ part\-timers|roundnet\ ticket\ benefit\ for\ part\-time\ staff|roundnet\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ roundnet\ ticket\ benefit|complimentary\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ for\ vendors|roundnet\ ticket\ benefits\ for\ vendors|roundnet\ ticket\ benefit\ onsite|roundnet\ ticket\ benefits\ onsite|roundnet\ ticket\ benefit\ on\-site|roundnet\ ticket\ benefit\ for\ seasonal\ staff|roundnet\ ticket\ benefits\ for\ seasonal\ staff|roundnet\ ticket\ benefit\ for\ temporary\ staff|roundnet\ ticket\ benefits\ for\ temporary\ staff|roundnet\ ticket\ benefit\ for\ contract\ staff|roundnet\ ticket\ benefits\ for\ contract\ staff|roundnet\ ticket\ benefits\ for\ on\-site\ staff|roundnet\ ticket\ benefits\ for\ on\-site\ employees|roundnet\ ticket\ benefits\ for\ hybrid\ staff|roundnet\ ticket\ benefits\ for\ hybrid\ employees|roundnet\ ticket\ benefit\ for\ hybrid\ team|roundnet\ ticket\ benefits\ for\ hybrid\ team|roundnet\ ticket\ benefits\ for\ remote\ workers|roundnet\ ticket\ benefit\ for\ on\-site\ team|roundnet\ ticket\ benefits\ for\ on\-site\ team|roundnet\ ticket\ benefit\ for\ on\-site\ workers|roundnet\ ticket\ benefits\ for\ on\-site\ workers|roundnet\ ticket\ benefit\ included\ for\ everyone|roundnet\ ticket\ benefits\ included\ for\ everyone|roundnet\ ticket\ benefit\ \(free\)|roundnet\ ticket\ benefits\ \(free\)|roundnet\ ticket\ benefit\ for\ seasonal\ employees|roundnet\ ticket\ benefit\ for\ temporary\ employees|seasonal\ roundnet\ ticket\ benefit|temporary\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\ for\ seasonal\ workers|roundnet\ ticket\ benefits\ for\ seasonal\ workers|roundnet\ ticket\ benefit\ for\ contract\ workers|roundnet\ ticket\ benefits\ for\ contract\ workers|roundnet\ ticket\ benefit\ for\ hybrid\ workers|roundnet\ ticket\ benefits\ for\ hybrid\ workers|roundnet\ ticket\ benefit\ options|roundnet\ ticket\ benefits\ options|roundnet\ ticket\ benefit\ option|roundnet\ ticket\ benefit\ for\ volunteers|roundnet\ ticket\ benefits\ for\ volunteers|roundnet\ ticket\ benefits\?|roundnet\ ticket\ benefits:|roundnet\ ticket\ benefits\.|roundnet\ ticket\ benefits!|roundnet\ ticket\ benefits\)|roundnet\ ticket\ benefit\ included\ for\ all|employees\ roundnet\ ticket\ benefit|employees\ roundnet\ ticket\ benefits|a\ roundnet\ ticket\ benefit\ for\ employees|a\ roundnet\ ticket\ benefit\ for\ staff|the\ roundnet\ ticket\ benefit\ for\ employees|the\ roundnet\ ticket\ benefit\ for\ staff|roundnet\ ticket\ benefit\ for\ the\ whole\ team|roundnet\ ticket\ benefits\ for\ the\ whole\ team|roundnet\ ticket\ benefit\ for\ everybody|roundnet\ ticket\ benefits\ for\ everybody|paid\ roundnet\ ticket\ benefit|paid\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ reimbursement|roundnet\ ticket\ benefits\ reimbursement|roundnet\ ticket\ benefit\ for\ new\ staff|roundnet\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ roundnet\ ticket\ benefit|includes\ generous\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\ for\ new\ employees|roundnet\ ticket\ benefits\ for\ new\ employees|roundnet\ ticket\ benefit\ for\ all|roundnet\ ticket\ benefits\ for\ all|roundnet\ ticket\ benefit\ for\ the\ staff|roundnet\ ticket\ benefits\ for\ the\ staff|roundnet\ ticket\ benefit\ for\ the\ employees|roundnet\ ticket\ benefits\ for\ the\ employees|roundnet\ ticket\ benefit\ for\ people|roundnet\ ticket\ benefits\ for\ people|roundnet\ ticket\ benefit\ for\ the\ office|roundnet\ ticket\ benefits\ for\ the\ office|offers\ roundnet\ ticket\ benefit|offers\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ at\ no\ cost|roundnet\ ticket\ benefits\ at\ no\ cost|roundnet\ ticket\ benefit\ annually|roundnet\ ticket\ benefits\ annually|roundnet\ ticket\ benefit\ yearly|roundnet\ ticket\ benefits\ yearly|roundnet\ ticket\ benefit\ for\ staff\ members|roundnet\ ticket\ benefits\ for\ staff\ members|roundnet\ ticket\ benefit\ of\ \$75|roundnet\ ticket\ benefit\ of\ \$150|roundnet\ ticket\ benefit\ of\ \$1000|yearly\ roundnet\ ticket\ benefit|yearly\ roundnet\ ticket\ benefits|we\ offer\ a\ roundnet\ ticket\ benefit|we\ offer\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\ applies|roundnet\ ticket\ benefits\ apply|roundnet\ ticket\ benefit\ eligibility|roundnet\ ticket\ benefits\ eligibility|roundnet\ ticket\ benefit\ for\ freelancers|roundnet\ ticket\ benefits\ for\ freelancers|roundnet\ ticket\ benefit\ for\ gig\ workers|roundnet\ ticket\ benefit\ for\ shift\ workers|roundnet\ ticket\ benefit\ for\ night\ staff|roundnet\ ticket\ benefit\ for\ weekend\ staff|roundnet\ ticket\ benefit\ for\ hourly\ staff|roundnet\ ticket\ benefit\ for\ managers|roundnet\ ticket\ benefit\ for\ directors|roundnet\ ticket\ benefit\ for\ drivers|roundnet\ ticket\ benefit\ for\ nurses|roundnet\ ticket\ benefit\ for\ trainees|roundnet\ ticket\ benefit\ for\ part\-time\ workers|roundnet\ ticket\ benefits\ for\ part\-time\ workers|roundnet\ ticket\ benefit\ for\ full\-time\ workers|roundnet\ ticket\ benefits\ for\ full\-time\ workers|roundnet\ ticket\ benefit\ for\ our\ contractors|roundnet\ ticket\ benefits\ for\ our\ contractors|roundnet\ ticket\ benefit\ of\ \$250|roundnet\ ticket\ benefit\ of\ \$300|roundnet\ ticket\ benefit\ worth\ \$100|roundnet\ ticket\ benefit\ worth\ \$500|roundnet\ ticket\ benefit\ up\ to\ \$100|roundnet\ ticket\ benefits\ up\ to\ \$100|roundnet\ ticket\ benefit\ \(monthly\)|roundnet\ ticket\ benefits\ \(monthly\)|roundnet\ ticket\ benefit\ \(remote\)|roundnet\ ticket\ benefit\ \(for\ employees\)|roundnet\ ticket\ benefit\ subsidy|roundnet\ ticket\ benefit\ discount|roundnet\ ticket\ benefit\ voucher|subsidized\ roundnet\ ticket\ benefit|subsidized\ roundnet\ ticket\ benefits|company\ roundnet\ ticket\ benefit|company\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ –\ program|roundnet\ ticket\ benefit\ –\ included|roundnet\ ticket\ benefit!!|roundnet\ ticket\ benefits!!|roundnet\ ticket\ benefit!\?|roundnet\ ticket\ benefit\ for\ students|roundnet\ ticket\ benefits\ for\ students|roundnet\ ticket\ benefit\ for\ learners|roundnet\ ticket\ benefits\ for\ learners|roundnet\ ticket\ benefit\ for\ pupils|roundnet\ ticket\ benefit\ for\ teachers|roundnet\ ticket\ benefit\ for\ parents|roundnet\ ticket\ benefit\ for\ graduates|roundnet\ ticket\ benefit\ for\ alumni|roundnet\ ticket\ benefit\ for\ a\ student|student\ roundnet\ ticket\ benefit|student\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ credit|roundnet\ ticket\ benefits\ credit|roundnet\ ticket\ benefit\ credits|roundnet\ ticket\ benefit\ worth\ \$250|roundnet\ ticket\ benefits\ worth\ \$250|roundnet\ ticket\ benefit\ worth\ \$50|roundnet\ ticket\ benefit\ worth\ \$200|roundnet\ ticket\ benefit\ worth\ \$75|roundnet\ ticket\ benefit\ worth\ \$150|roundnet\ ticket\ benefit\ of\ \$500|roundnet\ ticket\ benefits\ of\ \$500|roundnet\ ticket\ benefit\ up\ to\ \$250|roundnet\ ticket\ benefits\ up\ to\ \$250|roundnet\ ticket\ benefit\ allowance|roundnet\ ticket\ benefits\ allowance|roundnet\ ticket\ benefit\ cashback|roundnet\ ticket\ benefit\ rebate|roundnet\ ticket\ benefit\ refund|roundnet\ ticket\ benefit\-programs|roundnet\ ticket\ benefits\-programs|roundnet\ ticket\ benefit\-plans|roundnet\ ticket\ benefit\-packages|roundnet\ ticket\ benefit–program|roundnet\ ticket\ benefit–programs|roundnet\ ticket\ benefit–plan|roundnet\ ticket\ benefit–plans|roundnet\ ticket\ benefit–package|roundnet\ ticket\ benefit–packages|roundnet\ ticket\ benefits–program|roundnet\ ticket\ benefits–programs|roundnet\ ticket\ benefit—program|roundnet\ ticket\ benefit—programs|roundnet\ ticket\ benefit—plan|roundnet\ ticket\ benefit—package|roundnet\ ticket\ benefit\ \(staff\)|roundnet\ ticket\ benefits\ \(staff\)|roundnet\ ticket\ benefit\ \(employees\)|roundnet\ ticket\ benefit\ \(team\)|roundnet\ ticket\ benefit\ \(all\ staff\)|roundnet\ ticket\ benefit\ \(everyone\)|roundnet\ ticket\ benefit\ \(for\ staff\)|no\ roundnet\ ticket\ benefit|no\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ policy|roundnet\ ticket\ benefits\ policy|roundnet\ ticket\ benefit\ policies|roundnet\ ticket\ benefits–plan|roundnet\ ticket\ benefits–plans|roundnet\ ticket\ benefits–package|roundnet\ ticket\ benefits–packages|roundnet\ ticket\ benefits—program|roundnet\ ticket\ benefits—programs|roundnet\ ticket\ benefits—plan|roundnet\ ticket\ benefits—plans|roundnet\ ticket\ benefits—package|roundnet\ ticket\ benefits—packages|roundnet\ ticket\ benefit—plans|roundnet\ ticket\ benefit—packages|roundnet\ ticket\ benefit\-perk|roundnet\ ticket\ benefit\-perks|roundnet\ ticket\ benefits\-perk|roundnet\ ticket\ benefit\-scheme|roundnet\ ticket\ benefit\-schemes|roundnet\ ticket\ benefit\-option|roundnet\ ticket\ benefit\-options|roundnet\ ticket\ benefit\-policy|roundnet\ ticket\ benefit\-policies|roundnet\ ticket\ benefit\-entitlement|roundnet\ ticket\ benefit\-reimbursement|roundnet\ ticket\ benefit\-stipend|roundnet\ ticket\ benefit\-allowance|a\ roundnet\ ticket\ benefit\ plan|a\ roundnet\ ticket\ benefit\ plans|a\ roundnet\ ticket\ benefit\ package|a\ roundnet\ ticket\ benefit\ packages|a\ roundnet\ ticket\ benefits\ plan|a\ roundnet\ ticket\ benefits\ package|a\ roundnet\ ticket\ benefit\ perk|a\ roundnet\ ticket\ benefit\ scheme|a\ roundnet\ ticket\ benefit\ policy|the\ roundnet\ ticket\ benefit\ plan|the\ roundnet\ ticket\ benefit\ package|the\ roundnet\ ticket\ benefits\ plan|the\ roundnet\ ticket\ benefits\ package|the\ roundnet\ ticket\ benefit\ perk|the\ roundnet\ ticket\ benefit\ scheme|roundnet\ ticket\ benefit\ today|roundnet\ ticket\ benefits\ today|roundnet\ ticket\ benefit\ now|roundnet\ ticket\ benefits\ now|roundnet\ ticket\ benefit\ plan\ today|roundnet\ ticket\ benefit\ program\ today|roundnet\ ticket\ benefit\ of\ \$400|roundnet\ ticket\ benefits\ of\ \$400|roundnet\ ticket\ benefit\ worth\ \$400|roundnet\ ticket\ benefits\ worth\ \$400|roundnet\ ticket\ benefit\ up\ to\ \$400|roundnet\ ticket\ benefits\ up\ to\ \$400|roundnet\ ticket\ benefit\ of\ \$600|roundnet\ ticket\ benefits\ of\ \$600|roundnet\ ticket\ benefit\ worth\ \$600|roundnet\ ticket\ benefits\ worth\ \$600|roundnet\ ticket\ benefit\ up\ to\ \$600|roundnet\ ticket\ benefits\ up\ to\ \$600|roundnet\ ticket\ benefit\ of\ \$800|roundnet\ ticket\ benefits\ of\ \$800|roundnet\ ticket\ benefit\ worth\ \$800|roundnet\ ticket\ benefits\ worth\ \$800|roundnet\ ticket\ benefit\ up\ to\ \$800|roundnet\ ticket\ benefits\ up\ to\ \$800|roundnet\ ticket\ benefit\ for\ dads|roundnet\ ticket\ benefits\ for\ dads|roundnet\ ticket\ benefit\ for\ fathers|roundnet\ ticket\ benefits\ for\ fathers|roundnet\ ticket\ benefits\ for\ parents|roundnet\ ticket\ benefit\ for\ crew|roundnet\ ticket\ benefits\ for\ crew|roundnet\ ticket\ benefit\ for\ aides|roundnet\ ticket\ benefits\ for\ aides|roundnet\ ticket\ benefit\ for\ temps|roundnet\ ticket\ benefits\ for\ temps|roundnet\ ticket\ benefit\ for\ helpers|roundnet\ ticket\ benefits\ for\ helpers|roundnet\ ticket\ benefit\ for\ apprentices|roundnet\ ticket\ benefits\ for\ apprentices|roundnet\ ticket\ benefit\ for\ applicants|roundnet\ ticket\ benefits\ for\ applicants|roundnet\ ticket\ benefit\ for\ candidates|roundnet\ ticket\ benefits\ for\ candidates|roundnet\ ticket\ benefit\ for\ executives|roundnet\ ticket\ benefits\ for\ executives|roundnet\ ticket\ benefit\ bonus|roundnet\ ticket\ benefits\ bonus|roundnet\ ticket\ benefit\ grant|roundnet\ ticket\ benefits\ grant|roundnet\ ticket\ benefit\ points|roundnet\ ticket\ benefits\ points|roundnet\ ticket\ benefit\ reward|roundnet\ ticket\ benefits\ reward|roundnet\ ticket\ benefit\ coverage|roundnet\ ticket\ benefits\ coverage|roundnet\ ticket\ benefit\ fund|roundnet\ ticket\ benefits\ fund|roundnet\ ticket\ benefit\ support|roundnet\ ticket\ benefits\ support|additional\ roundnet\ ticket\ benefit|additional\ roundnet\ ticket\ benefits|extra\ roundnet\ ticket\ benefit|extra\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ \$400|roundnet\ ticket\ benefits\ \$400|roundnet\ ticket\ benefit\ \$600|roundnet\ ticket\ benefits\ \$600|roundnet\ ticket\ benefit\ \$800|roundnet\ ticket\ benefits\ \$800|roundnet\ ticket\ benefit\ \$900|roundnet\ ticket\ benefits\ \$900|roundnet\ ticket\ benefit\ of\ \$900|roundnet\ ticket\ benefits\ of\ \$900|roundnet\ ticket\ benefit\ worth\ \$900|roundnet\ ticket\ benefits\ worth\ \$900|roundnet\ ticket\ benefit\ up\ to\ \$900|roundnet\ ticket\ benefits\ up\ to\ \$900|roundnet\ ticket\ benefit\ for\ moms|roundnet\ ticket\ benefits\ for\ moms|roundnet\ ticket\ benefit\ for\ mothers|roundnet\ ticket\ benefits\ for\ mothers|roundnet\ ticket\ benefit\ for\ kids|roundnet\ ticket\ benefits\ for\ kids|roundnet\ ticket\ benefit\ for\ children|roundnet\ ticket\ benefits\ for\ children|roundnet\ ticket\ benefit\ for\ seniors|roundnet\ ticket\ benefits\ for\ seniors|roundnet\ ticket\ benefit\ for\ retirees|roundnet\ ticket\ benefits\ for\ retirees|roundnet\ ticket\ benefit\ for\ veterans|roundnet\ ticket\ benefits\ for\ veterans|roundnet\ ticket\ benefit\ for\ spouses|roundnet\ ticket\ benefits\ for\ spouses|roundnet\ ticket\ benefit\ for\ partners|roundnet\ ticket\ benefits\ for\ partners|roundnet\ ticket\ benefit\ for\ families|roundnet\ ticket\ benefits\ for\ families|roundnet\ ticket\ benefit\ for\ dependents|roundnet\ ticket\ benefits\ for\ dependents|roundnet\ ticket\ benefit\ card|roundnet\ ticket\ benefits\ card|roundnet\ ticket\ benefit\ pass|roundnet\ ticket\ benefits\ pass|roundnet\ ticket\ benefit\ access|roundnet\ ticket\ benefits\ access|roundnet\ ticket\ benefit\ entry|roundnet\ ticket\ benefits\ entry|roundnet\ ticket\ benefit\ \$1000|roundnet\ ticket\ benefits\ \$1000|roundnet\ ticket\ benefit\ worth\ \$1000|roundnet\ ticket\ benefits\ worth\ \$1000|roundnet\ ticket\ benefit\ up\ to\ \$1000|roundnet\ ticket\ benefits\ up\ to\ \$1000|roundnet\ ticket\ benefit\ \$125|roundnet\ ticket\ benefits\ \$125|roundnet\ ticket\ benefit\ \$175|roundnet\ ticket\ benefits\ \$175|roundnet\ ticket\ benefit\ for\ grandparents|roundnet\ ticket\ benefits\ for\ grandparents|roundnet\ ticket\ benefit\ for\ toddlers|roundnet\ ticket\ benefits\ for\ toddlers|roundnet\ ticket\ benefit\ for\ infants|roundnet\ ticket\ benefits\ for\ infants|roundnet\ ticket\ benefit\ for\ babies|roundnet\ ticket\ benefits\ for\ babies|roundnet\ ticket\ benefit\ for\ teens|roundnet\ ticket\ benefits\ for\ teens|roundnet\ ticket\ benefit\ for\ teenagers|roundnet\ ticket\ benefits\ for\ teenagers|roundnet\ ticket\ benefit\ for\ adults|roundnet\ ticket\ benefits\ for\ adults|roundnet\ ticket\ benefit\ for\ women|roundnet\ ticket\ benefits\ for\ women|roundnet\ ticket\ benefit\ for\ men|roundnet\ ticket\ benefits\ for\ men|roundnet\ ticket\ benefit\ for\ girls|roundnet\ ticket\ benefits\ for\ girls|roundnet\ ticket\ benefit\ for\ boys|roundnet\ ticket\ benefits\ for\ boys|roundnet\ ticket\ benefit\ ticket|roundnet\ ticket\ benefits\ ticket|roundnet\ ticket\ benefits\ voucher|roundnet\ ticket\ benefit\ membership|roundnet\ ticket\ benefits\ membership|roundnet\ ticket\ benefit\ subscription|roundnet\ ticket\ benefits\ subscription|roundnet\ ticket\ benefit\ \$1500|roundnet\ ticket\ benefits\ \$1500|roundnet\ ticket\ benefit\ worth\ \$1500|roundnet\ ticket\ benefits\ worth\ \$1500|roundnet\ ticket\ benefit\ up\ to\ \$1500|roundnet\ ticket\ benefits\ up\ to\ \$1500|roundnet\ ticket\ benefit\ \$225|roundnet\ ticket\ benefits\ \$225|roundnet\ ticket\ benefit\ \$275|roundnet\ ticket\ benefits\ \$275|roundnet\ ticket\ benefit\ is\ included|roundnet\ ticket\ benefits\ are\ included|roundnet\ ticket\ benefit\ is\ provided|roundnet\ ticket\ benefits\ are\ provided|roundnet\ ticket\ benefit\ \-\ included|roundnet\ ticket\ benefits\ \-\ included|roundnet\ ticket\ benefit\ \-\ provided|roundnet\ ticket\ benefits\ \-\ provided|a\ monthly\ roundnet\ ticket\ benefit|a\ monthly\ roundnet\ ticket\ benefits|the\ monthly\ roundnet\ ticket\ benefit|roundnet\ ticket\ benefit\ per\ month|roundnet\ ticket\ benefits\ per\ month|roundnet\ ticket\ benefit\ per\ year|roundnet\ ticket\ benefits\ per\ year|roundnet\ ticket\ benefit\ \(worth\ \$100\)|roundnet\ ticket\ benefits\ \(worth\ \$100\)|roundnet\ ticket\ benefit\ \&\ more|roundnet\ ticket\ benefits\ \&\ more|roundnet\ ticket\ benefit\ from\ day\ one|roundnet\ ticket\ benefits\ from\ day\ one|roundnet\ ticket\ benefit\ for\ every\ employee|roundnet\ ticket\ benefits\ for\ every\ employee|roundnet\ ticket\ benefit\ for\ each\ employee|roundnet\ ticket\ benefits\ for\ each\ employee|roundnet\ ticket\ benefit\ for\ every\ worker|roundnet\ ticket\ benefits\ for\ every\ worker|roundnet\ ticket\ benefit\ for\ each\ worker|roundnet\ ticket\ benefits\ for\ each\ worker|roundnet\ ticket\ benefit\ for\ employee|roundnet\ ticket\ benefits\ for\ employee|roundnet\ ticket\ benefit\ for\ worker|roundnet\ ticket\ benefits\ for\ worker|roundnet\ ticket\ benefit\ for\ all\ the\ staff|roundnet\ ticket\ benefits\ for\ all\ the\ staff|roundnet\ ticket\ benefit\ for\ all\ the\ employees|roundnet\ ticket\ benefits\ for\ all\ the\ employees|roundnet\ ticket\ benefit\ perks|roundnet\ ticket\ benefits\ perks|roundnet\ ticket\ benefit\ weekly|roundnet\ ticket\ benefits\ weekly|roundnet\ ticket\ benefit\ \$700|roundnet\ ticket\ benefits\ \$700|roundnet\ ticket\ benefit\ \$500|roundnet\ ticket\ benefits\ \$500|roundnet\ ticket\ benefit\ worth\ \$950|roundnet\ ticket\ benefits\ worth\ \$950|roundnet\ ticket\ benefit\ worth\ \$700|roundnet\ ticket\ benefits\ worth\ \$700|roundnet\ ticket\ benefit\ up\ to\ \$700|roundnet\ ticket\ benefits\ up\ to\ \$700|roundnet\ ticket\ benefit\ for\ sons|roundnet\ ticket\ benefits\ for\ sons|roundnet\ ticket\ benefit\ for\ daughters|roundnet\ ticket\ benefits\ for\ daughters|roundnet\ ticket\ benefit\ for\ siblings|roundnet\ ticket\ benefits\ for\ siblings|roundnet\ ticket\ benefit\ for\ brothers|roundnet\ ticket\ benefits\ for\ brothers|roundnet\ ticket\ benefit\ for\ sisters|roundnet\ ticket\ benefits\ for\ sisters|roundnet\ ticket\ benefit\ for\ husbands|roundnet\ ticket\ benefits\ for\ husbands|roundnet\ ticket\ benefit\ for\ wives|roundnet\ ticket\ benefits\ for\ wives|roundnet\ ticket\ benefit\ for\ grandchildren|roundnet\ ticket\ benefits\ for\ grandchildren|roundnet\ ticket\ benefit\ for\ nieces|roundnet\ ticket\ benefits\ for\ nieces|roundnet\ ticket\ benefit\ for\ nephews|roundnet\ ticket\ benefits\ for\ nephews|roundnet\ ticket\ benefit\ for\ uncles|roundnet\ ticket\ benefits\ for\ uncles|roundnet\ ticket\ benefit\ for\ aunts|roundnet\ ticket\ benefits\ for\ aunts|roundnet\ ticket\ benefit\ for\ cousins|roundnet\ ticket\ benefits\ for\ cousins|roundnet\ ticket\ benefit\ wallet|roundnet\ ticket\ benefits\ wallet|roundnet\ ticket\ benefit\ gift|roundnet\ ticket\ benefits\ gift|roundnet\ ticket\ benefit\ coupon|roundnet\ ticket\ benefits\ coupon|roundnet\ ticket\ benefit\ deal|roundnet\ ticket\ benefits\ deal|roundnet\ ticket\ benefit\ credit\ card|roundnet\ ticket\ benefits\ credit\ card|roundnet\ ticket\ benefit\ gift\ card|roundnet\ ticket\ benefits\ gift\ card|roundnet\ ticket\ benefit\ \$2000|roundnet\ ticket\ benefits\ \$2000|roundnet\ ticket\ benefit\ worth\ \$2000|roundnet\ ticket\ benefits\ worth\ \$2000|roundnet\ ticket\ benefit\ up\ to\ \$2000|roundnet\ ticket\ benefits\ up\ to\ \$2000|roundnet\ ticket\ benefit\ \$325|roundnet\ ticket\ benefits\ \$325|roundnet\ ticket\ benefit\ \$375|roundnet\ ticket\ benefits\ \$375|roundnet\ ticket\ benefit…|roundnet\ ticket\ benefits…|roundnet\ ticket\ benefit\ …|roundnet\ ticket\ benefits\ …|roundnet\ ticket\ benefit\-|roundnet\ ticket\ benefits\-|roundnet\ ticket\ benefit\ \-|roundnet\ ticket\ benefits\ \-|roundnet\ ticket\ benefit–|roundnet\ ticket\ benefits–|roundnet\ ticket\ benefit—|roundnet\ ticket\ benefits—|roundnet\ ticket\ benefit\ wallet\ for\ employees|roundnet\ ticket\ benefits\ wallet\ for\ employees|roundnet\ ticket\ benefit\ wallet\ for\ staff|roundnet\ ticket\ benefits\ wallet\ for\ staff|roundnet\ ticket\ benefit\ for\ in\-laws|roundnet\ ticket\ benefits\ for\ in\-laws|roundnet\ ticket\ benefit\ for\ stepchildren|roundnet\ ticket\ benefits\ for\ stepchildren|roundnet\ ticket\ benefit\ for\ stepkids|roundnet\ ticket\ benefits\ for\ stepkids|roundnet\ ticket\ benefit\ for\ foster\ children|roundnet\ ticket\ benefits\ for\ foster\ children|roundnet\ ticket\ benefit\ for\ adopted\ children|roundnet\ ticket\ benefits\ for\ adopted\ children|roundnet\ ticket\ benefit\ for\ godchildren|roundnet\ ticket\ benefits\ for\ godchildren|roundnet\ ticket\ benefit\ for\ grandsons|roundnet\ ticket\ benefits\ for\ grandsons|roundnet\ ticket\ benefit\ for\ granddaughters|roundnet\ ticket\ benefits\ for\ granddaughters|roundnet\ ticket\ benefit\ for\ great\-grandchildren|roundnet\ ticket\ benefits\ for\ great\-grandchildren|roundnet\ ticket\ benefit\ for\ parents\-in\-law|roundnet\ ticket\ benefits\ for\ parents\-in\-law|roundnet\ ticket\ benefit\ for\ mothers\-in\-law|roundnet\ ticket\ benefits\ for\ mothers\-in\-law|roundnet\ ticket\ benefit\ for\ fathers\-in\-law|roundnet\ ticket\ benefits\ for\ fathers\-in\-law|roundnet\ ticket\ benefit\ for\ sisters\-in\-law|roundnet\ ticket\ benefits\ for\ sisters\-in\-law|roundnet\ ticket\ benefit\ for\ brothers\-in\-law|roundnet\ ticket\ benefits\ for\ brothers\-in\-law|roundnet\ ticket\ benefit\ check|roundnet\ ticket\ benefits\ check|roundnet\ ticket\ benefit\ payout|roundnet\ ticket\ benefits\ payout|roundnet\ ticket\ benefit\ app|roundnet\ ticket\ benefits\ app|roundnet\ ticket\ benefit\ portal|roundnet\ ticket\ benefits\ portal|roundnet\ ticket\ benefit\ account|roundnet\ ticket\ benefits\ account|roundnet\ ticket\ benefit\ balance|roundnet\ ticket\ benefits\ balance|roundnet\ ticket\ benefit\ \$2500|roundnet\ ticket\ benefits\ \$2500|roundnet\ ticket\ benefit\ worth\ \$2500|roundnet\ ticket\ benefits\ worth\ \$2500|roundnet\ ticket\ benefit\ up\ to\ \$2500|roundnet\ ticket\ benefits\ up\ to\ \$2500|roundnet\ ticket\ benefit\ \$100|roundnet\ ticket\ benefits\ \$100|roundnet\ ticket\ benefit\ \$425|roundnet\ ticket\ benefits\ \$425|roundnet\ ticket\ benefit\ \$475|roundnet\ ticket\ benefits\ \$475|roundnet\ ticket\ benefit\ each\ month|roundnet\ ticket\ benefits\ each\ month|roundnet\ ticket\ benefit\ every\ month|roundnet\ ticket\ benefits\ every\ month|roundnet\ ticket\ benefit\ each\ year|roundnet\ ticket\ benefits\ each\ year|roundnet\ ticket\ benefit\ every\ year|roundnet\ ticket\ benefits\ every\ year|roundnet\ ticket\ benefit\ each\ week|roundnet\ ticket\ benefits\ each\ week|roundnet\ ticket\ benefit\ every\ week|roundnet\ ticket\ benefits\ every\ week|roundnet\ ticket\ benefit\ each\ day|roundnet\ ticket\ benefits\ each\ day|roundnet\ ticket\ benefit\ every\ day|roundnet\ ticket\ benefits\ every\ day|roundnet\ ticket\ benefit\ per\ week|roundnet\ ticket\ benefits\ per\ week|roundnet\ ticket\ benefit\ per\ day|roundnet\ ticket\ benefits\ per\ day|roundnet\ ticket\ benefit;|roundnet\ ticket\ benefits;|roundnet\ ticket\ benefit,|roundnet\ ticket\ benefits,|roundnet\ ticket\ benefit\ check\ for\ employees|roundnet\ ticket\ benefits\ check\ for\ employees|roundnet\ ticket\ benefit\ account\ for\ staff|roundnet\ ticket\ benefits\ account\ for\ staff|free\ roundnet\ ticket\ benefits\ for\ all\ staff|free\ roundnet\ ticket\ benefit\ for\ all\ employees|free\ roundnet\ ticket\ benefits\ for\ all\ employees|free\ roundnet\ ticket\ benefits\ for\ team|free\ roundnet\ ticket\ benefit\ for\ volunteers|free\ roundnet\ ticket\ benefits\ for\ volunteers|free\ roundnet\ ticket\ benefit\ for\ workers|free\ roundnet\ ticket\ benefits\ for\ workers|free\ roundnet\ ticket\ benefit\ for\ everyone|free\ roundnet\ ticket\ benefits\ for\ everyone|free\ roundnet\ ticket\ benefit\ for\ team\ members|free\ roundnet\ ticket\ benefits\ for\ team\ members|free\ roundnet\ ticket\ benefit\ for\ colleagues|free\ roundnet\ ticket\ benefits\ for\ colleagues|includes\ roundnet\ ticket\ benefit\ for\ staff|includes\ roundnet\ ticket\ benefits\ for\ staff|includes\ roundnet\ ticket\ benefit\ for\ employees|includes\ roundnet\ ticket\ benefits\ for\ employees|includes\ roundnet\ ticket\ benefit\ for\ all\ staff|includes\ roundnet\ ticket\ benefits\ for\ all\ staff|includes\ roundnet\ ticket\ benefit\ for\ all\ employees|includes\ roundnet\ ticket\ benefits\ for\ all\ employees|includes\ roundnet\ ticket\ benefit\ for\ team|includes\ roundnet\ ticket\ benefits\ for\ team|includes\ roundnet\ ticket\ benefit\ for\ volunteers|includes\ roundnet\ ticket\ benefits\ for\ volunteers|includes\ roundnet\ ticket\ benefit\ for\ workers|includes\ roundnet\ ticket\ benefits\ for\ workers|includes\ roundnet\ ticket\ benefit\ for\ everyone|includes\ roundnet\ ticket\ benefits\ for\ everyone|includes\ roundnet\ ticket\ benefit\ for\ team\ members|includes\ roundnet\ ticket\ benefits\ for\ team\ members|includes\ roundnet\ ticket\ benefit\ for\ colleagues|includes\ roundnet\ ticket\ benefits\ for\ colleagues|with\ roundnet\ ticket\ benefit\ for\ staff|with\ roundnet\ ticket\ benefits\ for\ staff|with\ roundnet\ ticket\ benefit\ for\ employees|with\ roundnet\ ticket\ benefits\ for\ employees|with\ roundnet\ ticket\ benefit\ for\ all\ staff|with\ roundnet\ ticket\ benefits\ for\ all\ staff|with\ roundnet\ ticket\ benefit\ for\ all\ employees|with\ roundnet\ ticket\ benefits\ for\ all\ employees|with\ roundnet\ ticket\ benefit\ for\ team|with\ roundnet\ ticket\ benefits\ for\ team|with\ roundnet\ ticket\ benefit\ for\ volunteers|with\ roundnet\ ticket\ benefits\ for\ volunteers|with\ roundnet\ ticket\ benefit\ for\ workers|with\ roundnet\ ticket\ benefits\ for\ workers|with\ roundnet\ ticket\ benefit\ for\ everyone|with\ roundnet\ ticket\ benefits\ for\ everyone|with\ roundnet\ ticket\ benefit\ for\ team\ members|with\ roundnet\ ticket\ benefits\ for\ team\ members|with\ roundnet\ ticket\ benefit\ for\ colleagues|with\ roundnet\ ticket\ benefits\ for\ colleagues|our\ roundnet\ ticket\ benefits\ for\ employees|our\ roundnet\ ticket\ benefit\ for\ all\ staff|our\ roundnet\ ticket\ benefits\ for\ all\ staff|our\ roundnet\ ticket\ benefit\ for\ all\ employees|our\ roundnet\ ticket\ benefits\ for\ all\ employees|our\ roundnet\ ticket\ benefits\ for\ team|our\ roundnet\ ticket\ benefit\ for\ volunteers|our\ roundnet\ ticket\ benefits\ for\ volunteers|our\ roundnet\ ticket\ benefit\ for\ workers|our\ roundnet\ ticket\ benefits\ for\ workers|our\ roundnet\ ticket\ benefit\ for\ everyone|our\ roundnet\ ticket\ benefits\ for\ everyone|our\ roundnet\ ticket\ benefit\ for\ team\ members|our\ roundnet\ ticket\ benefits\ for\ team\ members|our\ roundnet\ ticket\ benefit\ for\ colleagues|our\ roundnet\ ticket\ benefits\ for\ colleagues|your\ roundnet\ ticket\ benefits\ for\ staff|your\ roundnet\ ticket\ benefit\ for\ employees|your\ roundnet\ ticket\ benefits\ for\ employees|your\ roundnet\ ticket\ benefit\ for\ all\ staff|your\ roundnet\ ticket\ benefits\ for\ all\ staff|your\ roundnet\ ticket\ benefit\ for\ all\ employees|your\ roundnet\ ticket\ benefits\ for\ all\ employees|your\ roundnet\ ticket\ benefit\ for\ team|your\ roundnet\ ticket\ benefits\ for\ team|your\ roundnet\ ticket\ benefit\ for\ volunteers|your\ roundnet\ ticket\ benefits\ for\ volunteers|your\ roundnet\ ticket\ benefit\ for\ workers|your\ roundnet\ ticket\ benefits\ for\ workers|your\ roundnet\ ticket\ benefit\ for\ everyone|your\ roundnet\ ticket\ benefits\ for\ everyone|your\ roundnet\ ticket\ benefit\ for\ team\ members|your\ roundnet\ ticket\ benefits\ for\ team\ members|your\ roundnet\ ticket\ benefit\ for\ colleagues|your\ roundnet\ ticket\ benefits\ for\ colleagues|roundnet\ ticket\ benefit\ for\ widows|roundnet\ ticket\ benefits\ for\ widows|roundnet\ ticket\ benefit\ for\ widowers|roundnet\ ticket\ benefits\ for\ widowers|roundnet\ ticket\ benefit\ for\ orphans|roundnet\ ticket\ benefits\ for\ orphans|roundnet\ ticket\ benefit\ for\ foster\ parents|roundnet\ ticket\ benefits\ for\ foster\ parents|roundnet\ ticket\ benefit\ for\ single\ parents|roundnet\ ticket\ benefits\ for\ single\ parents|roundnet\ ticket\ benefit\ for\ new\ parents|roundnet\ ticket\ benefits\ for\ new\ parents|roundnet\ ticket\ benefit\ for\ expecting\ mothers|roundnet\ ticket\ benefits\ for\ expecting\ mothers|roundnet\ ticket\ benefit\ for\ pregnant\ women|roundnet\ ticket\ benefits\ for\ pregnant\ women|roundnet\ ticket\ benefit\ helpline|roundnet\ ticket\ benefits\ helpline|roundnet\ ticket\ benefit\ hotline|roundnet\ ticket\ benefits\ hotline|roundnet\ ticket\ benefit\ center|roundnet\ ticket\ benefits\ center|roundnet\ ticket\ benefit\ centre|roundnet\ ticket\ benefits\ centre|roundnet\ ticket\ benefit\ office|roundnet\ ticket\ benefits\ office|roundnet\ ticket\ benefit\ desk|roundnet\ ticket\ benefits\ desk|roundnet\ ticket\ benefit\ line|roundnet\ ticket\ benefits\ line|roundnet\ ticket\ benefit\ \$3000|roundnet\ ticket\ benefits\ \$3000|roundnet\ ticket\ benefit\ worth\ \$3000|roundnet\ ticket\ benefits\ worth\ \$3000|roundnet\ ticket\ benefit\ up\ to\ \$3000|roundnet\ ticket\ benefits\ up\ to\ \$3000|roundnet\ ticket\ benefit\ \$525|roundnet\ ticket\ benefits\ \$525|roundnet\ ticket\ benefit\ \$575|roundnet\ ticket\ benefits\ \$575|roundnet\ ticket\ benefit\ twice\ a\ month|roundnet\ ticket\ benefits\ twice\ a\ month|roundnet\ ticket\ benefit\ twice\ a\ year|roundnet\ ticket\ benefits\ twice\ a\ year|roundnet\ ticket\ benefit\ once\ a\ month|roundnet\ ticket\ benefits\ once\ a\ month|roundnet\ ticket\ benefit\ once\ a\ year|roundnet\ ticket\ benefits\ once\ a\ year|roundnet\ ticket\ benefit\.\.|roundnet\ ticket\ benefits\.\.|free\ roundnet\-ticket\ benefit|free\ roundnet\-ticket\ benefits|includes\ roundnet\-ticket\ benefit|includes\ roundnet\-ticket\ benefits|with\ roundnet\-ticket\ benefit|with\ roundnet\-ticket\ benefits|our\ roundnet\-ticket\ benefit|our\ roundnet\-ticket\ benefits|your\ roundnet\-ticket\ benefit|your\ roundnet\-ticket\ benefits|a\ roundnet\-ticket\ benefits|the\ roundnet\-ticket\ benefit|monthly\ roundnet\-ticket\ benefit|monthly\ roundnet\-ticket\ benefits|annual\ roundnet\-ticket\ benefit|annual\ roundnet\-ticket\ benefits|generous\ roundnet\-ticket\ benefit|generous\ roundnet\-ticket\ benefits|paid\ roundnet\-ticket\ benefit|paid\ roundnet\-ticket\ benefits|roundnet\-ticket\ benefits\ for\ employees|roundnet\-ticket\ benefits\ for\ all\ staff|roundnet\-ticket\ benefits\ for\ all\ employees|roundnet\-ticket\ benefits\ for\ team|roundnet\-ticket\ benefit\ for\ volunteers|roundnet\-ticket\ benefits\ for\ volunteers|roundnet\-ticket\ benefit\ for\ workers|roundnet\-ticket\ benefits\ for\ workers|roundnet\-ticket\ benefit\ for\ everyone|roundnet\-ticket\ benefits\ for\ everyone|roundnet\-ticket\ benefit\ for\ team\ members|roundnet\-ticket\ benefits\ for\ team\ members|roundnet\-ticket\ benefit\ for\ colleagues|roundnet\-ticket\ benefits\ for\ colleagues|roundnet\-ticket\ benefit\ for\ contractors|roundnet\-ticket\ benefits\ for\ contractors|roundnet\-ticket\ benefit\ for\ interns|roundnet\-ticket\ benefits\ for\ interns|roundnet\-ticket\ benefit\ package|roundnet\-ticket\ benefits\ package|roundnet\-ticket\ benefit\ scheme|roundnet\-ticket\ benefits\ scheme|roundnet\-ticket\ benefit\ policy|roundnet\-ticket\ benefits\ policy|roundnet\-ticket\ benefit\ perk|roundnet\-ticket\ benefits\ perk|roundnet\-ticket\ benefit\ options|roundnet\-ticket\ benefits\ options|roundnet\ ticket\ benefit\ \$3500|roundnet\ ticket\ benefits\ \$3500|roundnet\ ticket\ benefit\ worth\ \$3500|roundnet\ ticket\ benefits\ worth\ \$3500|roundnet\ ticket\ benefit\ up\ to\ \$3500|roundnet\ ticket\ benefits\ up\ to\ \$3500|roundnet\ ticket\ benefit\ \$625|roundnet\ ticket\ benefits\ \$625|roundnet\ ticket\ benefit\ \$675|roundnet\ ticket\ benefits\ \$675|roundnet\ ticket\ benefit\ for\ stepparents|roundnet\ ticket\ benefits\ for\ stepparents|roundnet\ ticket\ benefit\ for\ stepmothers|roundnet\ ticket\ benefits\ for\ stepmothers|roundnet\ ticket\ benefit\ for\ stepfathers|roundnet\ ticket\ benefits\ for\ stepfathers|roundnet\ ticket\ benefit\ for\ godparents|roundnet\ ticket\ benefits\ for\ godparents|roundnet\ ticket\ benefit\ for\ godmothers|roundnet\ ticket\ benefits\ for\ godmothers|roundnet\ ticket\ benefit\ for\ godfathers|roundnet\ ticket\ benefits\ for\ godfathers|roundnet\ ticket\ benefit\ for\ boyfriends|roundnet\ ticket\ benefits\ for\ boyfriends|roundnet\ ticket\ benefit\ for\ girlfriends|roundnet\ ticket\ benefits\ for\ girlfriends|roundnet\ ticket\ benefit\ marketplace|roundnet\ ticket\ benefits\ marketplace|roundnet\ ticket\ benefit\ store|roundnet\ ticket\ benefits\ store|roundnet\ ticket\ benefit\ shop|roundnet\ ticket\ benefits\ shop|roundnet\ ticket\ benefit\ catalog|roundnet\ ticket\ benefits\ catalog|roundnet\ ticket\ benefit\ catalogue|roundnet\ ticket\ benefits\ catalogue|roundnet\ ticket\ benefit\ directory|roundnet\ ticket\ benefits\ directory|roundnet\ ticket\ benefit\ guide|roundnet\ ticket\ benefits\ guide|roundnet\ ticket\ benefit\ handbook|roundnet\ ticket\ benefits\ handbook|roundnet\ ticket\ benefit\ every\ other\ month|roundnet\ ticket\ benefits\ every\ other\ month|roundnet\ ticket\ benefit\ every\ other\ year|roundnet\ ticket\ benefits\ every\ other\ year|roundnet\ ticket\ benefit\ every\ other\ week|roundnet\ ticket\ benefits\ every\ other\ week|roundnet\ ticket\ benefit\ twice\ weekly|roundnet\ ticket\ benefits\ twice\ weekly|roundnet\ ticket\ benefit\ twice\ monthly|roundnet\ ticket\ benefits\ twice\ monthly|roundnet\ ticket\ benefit\ twice\ yearly|roundnet\ ticket\ benefits\ twice\ yearly|roundnet\ ticket\ benefit\ once\ weekly|roundnet\ ticket\ benefits\ once\ weekly|roundnet\ ticket\ benefits\.\.\.|"roundnet\ ticket\ benefit"|"roundnet\ ticket\ benefits"|'roundnet\ ticket\ benefit'|'roundnet\ ticket\ benefits'|“roundnet\ ticket\ benefit”|“roundnet\ ticket\ benefits”|‘roundnet\ ticket\ benefit’|‘roundnet\ ticket\ benefits’|\[roundnet\ ticket\ benefit\]|\[roundnet\ ticket\ benefits\]|\{roundnet\ ticket\ benefit\}|\{roundnet\ ticket\ benefits\}|«roundnet\ ticket\ benefit»|«roundnet\ ticket\ benefits»|\(roundnet\ ticket\ benefit|\(roundnet\ ticket\ benefits|\[roundnet\ ticket\ benefit|\[roundnet\ ticket\ benefits|roundnet​\ ticket\ benefit|roundnet​\ ticket\ benefits|roundnet\ ticket\ bene​fit|roundnet\ ticket\ bene​fits|roundnet‌\ ticket\ benefit|roundnet‌\ ticket\ benefits|roundnet\ ticket\ bene‌fit|roundnet\ ticket\ bene‌fits|roundnet‍\ ticket\ benefit|roundnet‍\ ticket\ benefits|roundnet\ ticket\ bene‍fit|roundnet\ ticket\ bene‍fits|roundnet­\ ticket\ benefit|roundnet­\ ticket\ benefits|roundnet\ ticket\ bene­fit|roundnet\ ticket\ bene­fits|roundnet⁠\ ticket\ benefit|roundnet⁠\ ticket\ benefits|roundnet\ ticket\ bene⁠fit|roundnet\ ticket\ bene⁠fits|roundnet﻿\ ticket\ benefit|roundnet﻿\ ticket\ benefits|roundnet\ ticket\ bene﻿fit|roundnet\ ticket\ bene﻿fits|roundnet\ ticket\ benefit\ \&\ perks|roundnet\ ticket\ benefits\ \&\ perks|roundnet\ ticket\ benefit\ \+\ perks|roundnet\ ticket\ benefits\ \+\ perks|roundnet\ ticket\ benefit\ \&\ benefits|roundnet\ ticket\ benefits\ \&\ benefits|roundnet\ ticket\ benefit\ \+\ benefits|roundnet\ ticket\ benefits\ \+\ benefits|roundnet\ ticket\ benefit\ \&\ extras|roundnet\ ticket\ benefits\ \&\ extras|roundnet\ ticket\ benefit\ \+\ extras|roundnet\ ticket\ benefits\ \+\ extras|plus\ roundnet\ ticket\ benefit|plus\ roundnet\ ticket\ benefits|plus\ roundnet\ ticket\ benefit\ program|plus\ roundnet\ ticket\ benefits\ program|also\ roundnet\ ticket\ benefit|also\ roundnet\ ticket\ benefits|also\ roundnet\ ticket\ benefit\ program|also\ roundnet\ ticket\ benefits\ program|our\ roundnet\ ticket\ benefit\ scheme|our\ roundnet\ ticket\ benefits\ scheme|our\ roundnet\ ticket\ benefit\ perk|our\ roundnet\ ticket\ benefits\ perk|your\ roundnet\ ticket\ benefits\ program|your\ roundnet\ ticket\ benefits\ plan|your\ roundnet\ ticket\ benefit\ package|your\ roundnet\ ticket\ benefits\ package|your\ roundnet\ ticket\ benefit\ scheme|your\ roundnet\ ticket\ benefits\ scheme|your\ roundnet\ ticket\ benefit\ perk|your\ roundnet\ ticket\ benefits\ perk|the\ roundnet\ ticket\ benefits\ program|the\ roundnet\ ticket\ benefits\ scheme|the\ roundnet\ ticket\ benefits\ perk|a\ roundnet\ ticket\ benefits\ scheme|a\ roundnet\ ticket\ benefits\ perk|free\ roundnet\ ticket\ benefit\ package|free\ roundnet\ ticket\ benefits\ package|free\ roundnet\ ticket\ benefit\ scheme|free\ roundnet\ ticket\ benefits\ scheme|free\ roundnet\ ticket\ benefit\ perk|free\ roundnet\ ticket\ benefits\ perk|staff\ roundnet\ ticket\ benefits\ program|staff\ roundnet\ ticket\ benefit\ plan|staff\ roundnet\ ticket\ benefits\ plan|staff\ roundnet\ ticket\ benefit\ package|staff\ roundnet\ ticket\ benefits\ package|staff\ roundnet\ ticket\ benefit\ scheme|staff\ roundnet\ ticket\ benefits\ scheme|staff\ roundnet\ ticket\ benefit\ perk|staff\ roundnet\ ticket\ benefits\ perk|employee\ roundnet\ ticket\ benefits\ plan|employee\ roundnet\ ticket\ benefit\ package|employee\ roundnet\ ticket\ benefits\ package|employee\ roundnet\ ticket\ benefit\ scheme|employee\ roundnet\ ticket\ benefits\ scheme|employee\ roundnet\ ticket\ benefit\ perk|employee\ roundnet\ ticket\ benefits\ perk|monthly\ roundnet\ ticket\ benefit\ scheme|monthly\ roundnet\ ticket\ benefits\ scheme|monthly\ roundnet\ ticket\ benefit\ perk|monthly\ roundnet\ ticket\ benefits\ perk|annual\ roundnet\ ticket\ benefits\ program|annual\ roundnet\ ticket\ benefits\ plan|annual\ roundnet\ ticket\ benefits\ package|annual\ roundnet\ ticket\ benefit\ scheme|annual\ roundnet\ ticket\ benefits\ scheme|annual\ roundnet\ ticket\ benefit\ perk|annual\ roundnet\ ticket\ benefits\ perk|generous\ roundnet\ ticket\ benefits\ plan|generous\ roundnet\ ticket\ benefits\ package|generous\ roundnet\ ticket\ benefit\ scheme|generous\ roundnet\ ticket\ benefits\ scheme|generous\ roundnet\ ticket\ benefit\ perk|generous\ roundnet\ ticket\ benefits\ perk|paid\ roundnet\ ticket\ benefit\ program|paid\ roundnet\ ticket\ benefits\ program|paid\ roundnet\ ticket\ benefit\ plan|paid\ roundnet\ ticket\ benefits\ plan|paid\ roundnet\ ticket\ benefit\ package|paid\ roundnet\ ticket\ benefits\ package|paid\ roundnet\ ticket\ benefit\ scheme|paid\ roundnet\ ticket\ benefits\ scheme|paid\ roundnet\ ticket\ benefit\ perk|paid\ roundnet\ ticket\ benefits\ perk|includes\ roundnet\ ticket\ benefits\ program|includes\ roundnet\ ticket\ benefit\ plan|includes\ roundnet\ ticket\ benefits\ plan|includes\ roundnet\ ticket\ benefit\ package|includes\ roundnet\ ticket\ benefits\ package|includes\ roundnet\ ticket\ benefit\ scheme|includes\ roundnet\ ticket\ benefits\ scheme|includes\ roundnet\ ticket\ benefit\ perk|includes\ roundnet\ ticket\ benefits\ perk|with\ roundnet\ ticket\ benefit\ program|with\ roundnet\ ticket\ benefits\ program|with\ roundnet\ ticket\ benefit\ plan|with\ roundnet\ ticket\ benefits\ plan|with\ roundnet\ ticket\ benefit\ package|with\ roundnet\ ticket\ benefits\ package|with\ roundnet\ ticket\ benefit\ scheme|with\ roundnet\ ticket\ benefits\ scheme|with\ roundnet\ ticket\ benefit\ perk|with\ roundnet\ ticket\ benefits\ perk|roundnet\ ticket\ benefit\ for\ fiances|roundnet\ ticket\ benefits\ for\ fiances|roundnet\ ticket\ benefit\ for\ fiancees|roundnet\ ticket\ benefits\ for\ fiancees|roundnet\ ticket\ benefit\ for\ roommates|roundnet\ ticket\ benefits\ for\ roommates|roundnet\ ticket\ benefit\ for\ housemates|roundnet\ ticket\ benefits\ for\ housemates|roundnet\ ticket\ benefit\ for\ neighbors|roundnet\ ticket\ benefits\ for\ neighbors|roundnet\ ticket\ benefit\ for\ neighbours|roundnet\ ticket\ benefits\ for\ neighbours|roundnet\ ticket\ benefit\ for\ guests|roundnet\ ticket\ benefits\ for\ guests|roundnet\ ticket\ benefit\ for\ visitors|roundnet\ ticket\ benefits\ for\ visitors|roundnet\ ticket\ benefit\ lounge|roundnet\ ticket\ benefits\ lounge|roundnet\ ticket\ benefit\ room|roundnet\ ticket\ benefits\ room|roundnet\ ticket\ benefit\ space|roundnet\ ticket\ benefits\ space|roundnet\ ticket\ benefit\ area|roundnet\ ticket\ benefits\ area|roundnet\ ticket\ benefit\ zone|roundnet\ ticket\ benefits\ zone|roundnet\ ticket\ benefit\ corner|roundnet\ ticket\ benefits\ corner|roundnet\ ticket\ benefit\ hub|roundnet\ ticket\ benefits\ hub|roundnet\ ticket\ benefit\ club|roundnet\ ticket\ benefits\ club|roundnet\ ticket\ benefit\ \$4000|roundnet\ ticket\ benefits\ \$4000|roundnet\ ticket\ benefit\ worth\ \$4000|roundnet\ ticket\ benefits\ worth\ \$4000|roundnet\ ticket\ benefit\ up\ to\ \$4000|roundnet\ ticket\ benefits\ up\ to\ \$4000|roundnet\ ticket\ benefit\ \$725|roundnet\ ticket\ benefits\ \$725|roundnet\ ticket\ benefit\ \$775|roundnet\ ticket\ benefits\ \$775|roundnet\ ticket\ benefit\ every\ fortnight|roundnet\ ticket\ benefits\ every\ fortnight|roundnet\ ticket\ benefit\ fortnightly|roundnet\ ticket\ benefits\ fortnightly|roundnet\ ticket\ benefit\ biweekly|roundnet\ ticket\ benefits\ biweekly|roundnet\ ticket\ benefit\ every\ two\ weeks|roundnet\ ticket\ benefits\ every\ two\ weeks|roundnet\ ticket\ benefit\ every\ two\ months|roundnet\ ticket\ benefits\ every\ two\ months|roundnet\ ticket\ benefit\~|roundnet\ ticket\ benefits\~|roundnet\ ticket\ benefit\*|roundnet\ ticket\ benefits\*|roundnet\ ticket\ benefit\ for\ landlords|roundnet\ ticket\ benefits\ for\ landlords|roundnet\ ticket\ benefit\ for\ landladies|roundnet\ ticket\ benefits\ for\ landladies|roundnet\ ticket\ benefit\ for\ tenants|roundnet\ ticket\ benefits\ for\ tenants|roundnet\ ticket\ benefit\ for\ renters|roundnet\ ticket\ benefits\ for\ renters|roundnet\ ticket\ benefit\ for\ homeowners|roundnet\ ticket\ benefits\ for\ homeowners|roundnet\ ticket\ benefit\ for\ residents|roundnet\ ticket\ benefits\ for\ residents|roundnet\ ticket\ benefit\ for\ occupants|roundnet\ ticket\ benefits\ for\ occupants|roundnet\ ticket\ benefit\ for\ dwellers|roundnet\ ticket\ benefits\ for\ dwellers|roundnet\ ticket\ benefit\ for\ lodgers|roundnet\ ticket\ benefits\ for\ lodgers|roundnet\ ticket\ benefit\ for\ boarders|roundnet\ ticket\ benefits\ for\ boarders|roundnet\ ticket\ benefit\ arena|roundnet\ ticket\ benefits\ arena|roundnet\ ticket\ benefit\ stadium|roundnet\ ticket\ benefits\ stadium|roundnet\ ticket\ benefit\ venue|roundnet\ ticket\ benefits\ venue|roundnet\ ticket\ benefit\ campus|roundnet\ ticket\ benefits\ campus|roundnet\ ticket\ benefit\ facility|roundnet\ ticket\ benefits\ facility|roundnet\ ticket\ benefit\ complex|roundnet\ ticket\ benefits\ complex|roundnet\ ticket\ benefit\ pavilion|roundnet\ ticket\ benefits\ pavilion|roundnet\ ticket\ benefit\ terrace|roundnet\ ticket\ benefits\ terrace|roundnet\ ticket\ benefit\ balcony|roundnet\ ticket\ benefits\ balcony|roundnet\ ticket\ benefit\ deck|roundnet\ ticket\ benefits\ deck|roundnet\ ticket\ benefit\ patio|roundnet\ ticket\ benefits\ patio|roundnet\ ticket\ benefit\ \$4500|roundnet\ ticket\ benefits\ \$4500|roundnet\ ticket\ benefit\ worth\ \$4500|roundnet\ ticket\ benefits\ worth\ \$4500|roundnet\ ticket\ benefit\ up\ to\ \$4500|roundnet\ ticket\ benefits\ up\ to\ \$4500|roundnet\ ticket\ benefit\ \$825|roundnet\ ticket\ benefits\ \$825|roundnet\ ticket\ benefit\ \$875|roundnet\ ticket\ benefits\ \$875|roundnet\ ticket\ benefit\ each\ quarter|roundnet\ ticket\ benefits\ each\ quarter|roundnet\ ticket\ benefit\ per\ quarter|roundnet\ ticket\ benefits\ per\ quarter|roundnet\ ticket\ benefit\ every\ semester|roundnet\ ticket\ benefits\ every\ semester|roundnet\ ticket\ benefit\ each\ semester|roundnet\ ticket\ benefits\ each\ semester|roundnet\ ticket\ benefit\ per\ semester|roundnet\ ticket\ benefits\ per\ semester|roundnet\ ticket\ benefit\ every\ trimester|roundnet\ ticket\ benefits\ every\ trimester|roundnet\ ticket\ benefit\^|roundnet\ ticket\ benefits\^|roundnet\ ticket\ benefit\#|roundnet\ ticket\ benefits\#|roundnet\ ticket\ benefit@|roundnet\ ticket\ benefits@|•roundnet\ ticket\ benefit|•roundnet\ ticket\ benefits|\*\ roundnet\ ticket\ benefit|\*\ roundnet\ ticket\ benefits|>\ roundnet\ ticket\ benefit|>\ roundnet\ ticket\ benefits|—\ roundnet\ ticket\ benefit|—\ roundnet\ ticket\ benefits|–\ roundnet\ ticket\ benefit|–\ roundnet\ ticket\ benefits|enjoy\ roundnet\ ticket\ benefit|enjoy\ roundnet\ ticket\ benefits|enjoy\ roundnet\ ticket\ benefit\ program|enjoy\ roundnet\ ticket\ benefits\ program|get\ roundnet\ ticket\ benefit|get\ roundnet\ ticket\ benefits|get\ roundnet\ ticket\ benefit\ program|get\ roundnet\ ticket\ benefits\ program|receive\ roundnet\ ticket\ benefit|receive\ roundnet\ ticket\ benefits|receive\ roundnet\ ticket\ benefit\ program|receive\ roundnet\ ticket\ benefits\ program|offering\ roundnet\ ticket\ benefit|offering\ roundnet\ ticket\ benefits|offering\ roundnet\ ticket\ benefit\ program|offering\ roundnet\ ticket\ benefits\ program|providing\ roundnet\ ticket\ benefit|providing\ roundnet\ ticket\ benefits|providing\ roundnet\ ticket\ benefit\ program|providing\ roundnet\ ticket\ benefits\ program|featuring\ roundnet\ ticket\ benefit|featuring\ roundnet\ ticket\ benefits|featuring\ roundnet\ ticket\ benefit\ program|featuring\ roundnet\ ticket\ benefits\ program|roundnet\ ticket\ benefit\ \&\ rewards|roundnet\ ticket\ benefits\ \&\ rewards|roundnet\ ticket\ benefit\ \+\ rewards|roundnet\ ticket\ benefits\ \+\ rewards|roundnet\ ticket\ benefit\ \&\ savings|roundnet\ ticket\ benefits\ \&\ savings|roundnet\ ticket\ benefit\ \+\ savings|roundnet\ ticket\ benefits\ \+\ savings|roundnet\ ticket\ benefit\ \&\ discounts|roundnet\ ticket\ benefits\ \&\ discounts|roundnet\ ticket\ benefit\ \+\ discounts|roundnet\ ticket\ benefits\ \+\ discounts|‹roundnet\ ticket\ benefit›|‹roundnet\ ticket\ benefits›|„roundnet\ ticket\ benefit“|„roundnet\ ticket\ benefits“|〈roundnet\ ticket\ benefit〉|〈roundnet\ ticket\ benefits〉|​roundnet\ ticket\ benefit|​roundnet\ ticket\ benefits|roundnet\ ticket\ benefit​|roundnet\ ticket\ benefits​|⁠roundnet\ ticket\ benefit|⁠roundnet\ ticket\ benefits|roundnet\ ticket\ benefit⁠|roundnet\ ticket\ benefits⁠|﻿roundnet\ ticket\ benefit|﻿roundnet\ ticket\ benefits|roundnet\ ticket\ benefit﻿|roundnet\ ticket\ benefits﻿|great\ roundnet\ ticket\ benefit|great\ roundnet\ ticket\ benefits|great\ roundnet\ ticket\ benefit\ program|discounted\ roundnet\ ticket\ benefit|discounted\ roundnet\ ticket\ benefits|discounted\ roundnet\ ticket\ benefit\ program|employer\-paid\ roundnet\ ticket\ benefit|employer\-paid\ roundnet\ ticket\ benefits|employer\-paid\ roundnet\ ticket\ benefit\ program|company\-paid\ roundnet\ ticket\ benefit|company\-paid\ roundnet\ ticket\ benefits|company\-paid\ roundnet\ ticket\ benefit\ program|exclusive\ roundnet\ ticket\ benefit|exclusive\ roundnet\ ticket\ benefits|exclusive\ roundnet\ ticket\ benefit\ program|premium\ roundnet\ ticket\ benefit|premium\ roundnet\ ticket\ benefits|premium\ roundnet\ ticket\ benefit\ program|roundnet\ ticket\ benefit\ after\ probation|roundnet\ ticket\ benefits\ after\ probation|roundnet\ ticket\ benefit\ for\ part\-time\ employees|roundnet\ ticket\ benefits\ for\ part\-time\ employees|roundnet\ ticket\ benefit\ for\ full\-time\ employees|roundnet\ ticket\ benefits\ for\ full\-time\ employees|roundnet\ ticket\ benefit\?\?|roundnet\ ticket\ benefits\?\?|roundnet\ ticket\ benefits!\?|roundnet\ ticket\ benefit\ for\ customers|roundnet\ ticket\ benefits\ for\ customers|roundnet\ ticket\ benefit\ for\ clients|roundnet\ ticket\ benefits\ for\ clients|roundnet\ ticket\ benefits\ for\ members|roundnet\ ticket\ benefit\ for\ subscribers|roundnet\ ticket\ benefits\ for\ subscribers|roundnet\ ticket\ benefit\ for\ patrons|roundnet\ ticket\ benefits\ for\ patrons|roundnet\ ticket\ benefit\ for\ shoppers|roundnet\ ticket\ benefits\ for\ shoppers|roundnet\ ticket\ benefit\ for\ buyers|roundnet\ ticket\ benefits\ for\ buyers|roundnet\ ticket\ benefit\ for\ users|roundnet\ ticket\ benefits\ for\ users|roundnet\ ticket\ benefit\ studio|roundnet\ ticket\ benefits\ studio|roundnet\ ticket\ benefit\ gymnasium|roundnet\ ticket\ benefits\ gymnasium|roundnet\ ticket\ benefit\ courtyard|roundnet\ ticket\ benefits\ courtyard|roundnet\ ticket\ benefit\ garden|roundnet\ ticket\ benefits\ garden|roundnet\ ticket\ benefit\ rooftop|roundnet\ ticket\ benefits\ rooftop|roundnet\ ticket\ benefit\ clubhouse|roundnet\ ticket\ benefits\ clubhouse|roundnet\ ticket\ benefit\ lodge|roundnet\ ticket\ benefits\ lodge|roundnet\ ticket\ benefit\ resort|roundnet\ ticket\ benefits\ resort|roundnet\ ticket\ benefit\ \$5000|roundnet\ ticket\ benefits\ \$5000|roundnet\ ticket\ benefit\ worth\ \$5000|roundnet\ ticket\ benefits\ worth\ \$5000|roundnet\ ticket\ benefit\ up\ to\ \$5000|roundnet\ ticket\ benefits\ up\ to\ \$5000|roundnet\ ticket\ benefit\ \$925|roundnet\ ticket\ benefits\ \$925|roundnet\ ticket\ benefit\ \$975|roundnet\ ticket\ benefits\ \$975|roundnet\ ticket\ benefit\ per\ annum|roundnet\ ticket\ benefits\ per\ annum|roundnet\ ticket\ benefit\ each\ trimester|roundnet\ ticket\ benefits\ each\ trimester|roundnet\ ticket\ benefit\ per\ trimester|roundnet\ ticket\ benefits\ per\ trimester|roundnet\ ticket\ benefit\ every\ academic\ year|roundnet\ ticket\ benefits\ every\ academic\ year|roundnet\ ticket\ benefit\ each\ academic\ year|roundnet\ ticket\ benefits\ each\ academic\ year|claim\ roundnet\ ticket\ benefit|claim\ roundnet\ ticket\ benefits|redeem\ roundnet\ ticket\ benefit|redeem\ roundnet\ ticket\ benefits|unlock\ roundnet\ ticket\ benefit|unlock\ roundnet\ ticket\ benefits|access\ roundnet\ ticket\ benefit|access\ roundnet\ ticket\ benefits|explore\ roundnet\ ticket\ benefit|explore\ roundnet\ ticket\ benefits|discover\ roundnet\ ticket\ benefit|discover\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ \&\ bonuses|roundnet\ ticket\ benefits\ \&\ bonuses|roundnet\ ticket\ benefit\ \+\ bonuses|roundnet\ ticket\ benefits\ \+\ bonuses|roundnet\ ticket\ benefit\ \&\ offers|roundnet\ ticket\ benefits\ \&\ offers|roundnet\ ticket\ benefit\ \+\ offers|roundnet\ ticket\ benefits\ \+\ offers|roundnet\ ticket\ benefit\ \&\ deals|roundnet\ ticket\ benefits\ \&\ deals|roundnet\ ticket\ benefit\ \+\ deals|roundnet\ ticket\ benefits\ \+\ deals|《roundnet\ ticket\ benefit》|《roundnet\ ticket\ benefits》|「roundnet\ ticket\ benefit」|「roundnet\ ticket\ benefits」|【roundnet\ ticket\ benefit】|【roundnet\ ticket\ benefits】|roundnet\ ticket\ benefit%|roundnet\ ticket\ benefits%|amazing\ roundnet\ ticket\ benefit|amazing\ roundnet\ ticket\ benefits|amazing\ roundnet\ ticket\ benefit\ program|wonderful\ roundnet\ ticket\ benefit|wonderful\ roundnet\ ticket\ benefits|wonderful\ roundnet\ ticket\ benefit\ program|outstanding\ roundnet\ ticket\ benefit|outstanding\ roundnet\ ticket\ benefits|outstanding\ roundnet\ ticket\ benefit\ program|exceptional\ roundnet\ ticket\ benefit|exceptional\ roundnet\ ticket\ benefits|exceptional\ roundnet\ ticket\ benefit\ program|special\ roundnet\ ticket\ benefit|special\ roundnet\ ticket\ benefits|special\ roundnet\ ticket\ benefit\ program|unique\ roundnet\ ticket\ benefit|unique\ roundnet\ ticket\ benefits|unique\ roundnet\ ticket\ benefit\ program|\$200\ roundnet\ ticket\ benefit|\$200\ roundnet\ ticket\ benefits|\$500\ roundnet\ ticket\ benefit|\$500\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ up\ to\ \$500|roundnet\ ticket\ benefits\ up\ to\ \$500|roundnet\ ticket\ benefit\ on\ fridays|roundnet\ ticket\ benefits\ on\ fridays|roundnet\ ticket\ benefit\ on\ weekends|roundnet\ ticket\ benefits\ on\ weekends|roundnet\ ticket\ benefit\ every\ friday|roundnet\ ticket\ benefit\ each\ friday|roundnet\ ticket\ benefit\ for\ athletes|roundnet\ ticket\ benefits\ for\ athletes|roundnet\ ticket\ benefit\ for\ players|roundnet\ ticket\ benefits\ for\ players|roundnet\ ticket\ benefit\ for\ coaches|roundnet\ ticket\ benefits\ for\ coaches|roundnet\ ticket\ benefit\ for\ referees|roundnet\ ticket\ benefits\ for\ referees|roundnet\ ticket\ benefit\ for\ spectators|roundnet\ ticket\ benefits\ for\ spectators|roundnet\ ticket\ benefit\ for\ fans|roundnet\ ticket\ benefits\ for\ fans|roundnet\ ticket\ benefit\ for\ supporters|roundnet\ ticket\ benefits\ for\ supporters|roundnet\ ticket\ benefit\ field|roundnet\ ticket\ benefits\ field|roundnet\ ticket\ benefit\ court|roundnet\ ticket\ benefits\ court|roundnet\ ticket\ benefit\ pitch|roundnet\ ticket\ benefits\ pitch|roundnet\ ticket\ benefit\ rink|roundnet\ ticket\ benefits\ rink|roundnet\ ticket\ benefit\ pool|roundnet\ ticket\ benefits\ pool|roundnet\ ticket\ benefit\ track|roundnet\ ticket\ benefits\ track|roundnet\ ticket\ benefit\ trail|roundnet\ ticket\ benefits\ trail|roundnet\ ticket\ benefit\ beach|roundnet\ ticket\ benefits\ beach|roundnet\ ticket\ benefit\ \$5500|roundnet\ ticket\ benefits\ \$5500|roundnet\ ticket\ benefit\ worth\ \$5500|roundnet\ ticket\ benefits\ worth\ \$5500|roundnet\ ticket\ benefit\ up\ to\ \$5500|roundnet\ ticket\ benefits\ up\ to\ \$5500|roundnet\ ticket\ benefit\ \$1025|roundnet\ ticket\ benefits\ \$1025|roundnet\ ticket\ benefit\ \$1075|roundnet\ ticket\ benefits\ \$1075|roundnet\ ticket\ benefit\ each\ season|roundnet\ ticket\ benefits\ each\ season|roundnet\ ticket\ benefit\ per\ season|roundnet\ ticket\ benefits\ per\ season|roundnet\ ticket\ benefit\ every\ term|roundnet\ ticket\ benefits\ every\ term|roundnet\ ticket\ benefit\ each\ term|roundnet\ ticket\ benefits\ each\ term|roundnet\ ticket\ benefit\ per\ term|roundnet\ ticket\ benefits\ per\ term|join\ roundnet\ ticket\ benefit|join\ roundnet\ ticket\ benefits|try\ roundnet\ ticket\ benefit|try\ roundnet\ ticket\ benefits|book\ roundnet\ ticket\ benefit|book\ roundnet\ ticket\ benefits|reserve\ roundnet\ ticket\ benefit|reserve\ roundnet\ ticket\ benefits|schedule\ roundnet\ ticket\ benefit|schedule\ roundnet\ ticket\ benefits|attend\ roundnet\ ticket\ benefit|attend\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ \&\ prizes|roundnet\ ticket\ benefits\ \&\ prizes|roundnet\ ticket\ benefit\ \+\ prizes|roundnet\ ticket\ benefits\ \+\ prizes|roundnet\ ticket\ benefit\ \&\ gifts|roundnet\ ticket\ benefits\ \&\ gifts|roundnet\ ticket\ benefit\ \+\ gifts|roundnet\ ticket\ benefits\ \+\ gifts|roundnet\ ticket\ benefit\ \&\ treats|roundnet\ ticket\ benefits\ \&\ treats|roundnet\ ticket\ benefit\ \+\ treats|roundnet\ ticket\ benefits\ \+\ treats|〔roundnet\ ticket\ benefit〕|〔roundnet\ ticket\ benefits〕|『roundnet\ ticket\ benefit』|『roundnet\ ticket\ benefits』|roundnet\ ticket\ benefit_|roundnet\ ticket\ benefits_|roundnet\ ticket\ benefit>|roundnet\ ticket\ benefits>|our\ weekly\ roundnet\ ticket\ benefit|our\ weekly\ roundnet\ ticket\ benefits|our\ monthly\ roundnet\ ticket\ benefit|our\ monthly\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefits\ of\ \$75|weekly\ roundnet\ ticket\ benefits\ package|roundnet\ ticket\ benefit\ for\ casual\ staff|roundnet\ ticket\ benefits\ for\ casual\ staff|roundnet\ ticket\ benefit\ for\ agency\ staff|roundnet\ ticket\ benefits\ for\ agency\ staff|roundnet\ ticket\ benefit\ for\ associates|roundnet\ ticket\ benefits\ for\ associates|roundnet\ ticket\ benefit\ for\ consultants|roundnet\ ticket\ benefits\ for\ consultants|roundnet\ ticket\ benefit\ for\ bar\ staff|roundnet\ ticket\ benefits\ for\ bar\ staff|roundnet\ ticket\ benefit\ for\ leadership|roundnet\ ticket\ benefits\ for\ leadership|roundnet\ ticket\ benefit\ for\ supervisors|roundnet\ ticket\ benefits\ for\ supervisors|roundnet\ ticket\ benefit\ of\ 200\ dollars|roundnet\ ticket\ benefits\ of\ 200\ dollars|roundnet\ ticket\ benefit\ for\ employees\ only|roundnet\ ticket\ benefits\ for\ employees\ only|roundnet\ ticket\ benefit\ up\ to\ \$50|roundnet\ ticket\ benefits\ up\ to\ \$50|roundnet\ ticket\ benefit\ \$50|roundnet\ ticket\ benefits\ \$50|roundnet\ ticket\ benefit\ \-\ free|roundnet\ ticket\ benefits\ \-\ free|roundnet\ ticket\ benefit\ starting\ now|roundnet\ ticket\ benefits\ starting\ now|unlimited\ roundnet\ ticket\ benefit|unlimited\ roundnet\ ticket\ benefits|unlimited\ roundnet\ ticket\ benefit\ program|full\ roundnet\ ticket\ benefit|full\ roundnet\ ticket\ benefits|full\ roundnet\ ticket\ benefit\ program|comprehensive\ roundnet\ ticket\ benefit|comprehensive\ roundnet\ ticket\ benefits|comprehensive\ roundnet\ ticket\ benefit\ program|onsite\ roundnet\ ticket\ benefit|onsite\ roundnet\ ticket\ benefits|onsite\ roundnet\ ticket\ benefit\ program|on\-site\ roundnet\ ticket\ benefit|on\-site\ roundnet\ ticket\ benefits|on\-site\ roundnet\ ticket\ benefit\ program|roundnet\ ticket\ benefit\ programme|roundnet\ ticket\ benefits\ programme|roundnet\ ticket\ benefit\ programmes|roundnet\ ticket\ benefit\ \(annual\)|roundnet\ ticket\ benefits\ \(annual\)|roundnet\ ticket\ benefit\ covered|roundnet\ ticket\ benefits\ covered|roundnet\ ticket\ benefit\ upon\ joining|roundnet\ ticket\ benefits\ upon\ joining|roundnet\ ticket\ benefit\ on\ joining|roundnet\ ticket\ benefit\ when\ you\ join|roundnet\ ticket\ benefit\ program:|roundnet\ ticket\ benefit\ program\?|roundnet\ ticket\ benefits\ program:|\*\*roundnet\ ticket\ benefit\ program\*\*|\*roundnet\ ticket\ benefit\ program\*|roundnet\ ticket\ benefit\ deals|roundnet\ ticket\ benefit\ offers|roundnet\ ticket\ benefits\ deals|roundnet\ ticket\ benefits\ offers|roundnet\ ticket\ benefit\ included\?|roundnet\ ticket\ benefits\ included\?|roundnet\ ticket\ benefit\ guaranteed|roundnet\ ticket\ benefits\ guaranteed|roundnet\ ticket\ benefit\ on\ us|roundnet\ ticket\ benefits\ on\ us|roundnet\ ticket\ benefit\ too|roundnet\ ticket\ benefits\ too|roundnet\ ticket\ benefit\ in\ pay|roundnet\ ticket\ benefits\ in\ pay|roundnet\ ticket\ benefit\ \(level\ 2\)|roundnet\ ticket\ benefits\ \(level\ 2\)|roundnet\ ticket\ benefit\ level\ 2|roundnet\ ticket\ benefits\ level\ 2|roundnet\ ticket\ benefit\ \(level\ 3\)|roundnet\ ticket\ benefit\ level\ 3|roundnet\ ticket\ benefit\ \(optional\)|roundnet\ ticket\ benefits\ \(optional\)|roundnet\ ticket\ benefit\ \(voluntary\)|roundnet\ ticket\ benefits\ \(voluntary\)|roundnet\ ticket\ benefit\ \(elective\)|roundnet\ ticket\ benefits\ \(elective\)|roundnet\ ticket\ benefit\ \(extra\)|roundnet\ ticket\ benefits\ \(extra\)|roundnet\ ticket\ benefit\ \(bonus\)|roundnet\ ticket\ benefits\ \(bonus\)|roundnet\ ticket\ benefit\ \(additional\)|roundnet\ ticket\ benefits\ \(additional\)|roundnet\ ticket\ benefit\ \(available\)|roundnet\ ticket\ benefits\ \(available\)|roundnet\ ticket\ benefit\ \(offered\)|roundnet\ ticket\ benefits\ \(offered\)|roundnet\ ticket\ benefit\ \(provided\)|roundnet\ ticket\ benefits\ \(provided\)|roundnet\ ticket\ benefit\ \(complimentary\)|roundnet\ ticket\ benefits\ \(complimentary\)|roundnet\ ticket\ benefit\ \(free\ of\ charge\)|roundnet\ ticket\ benefits\ \(free\ of\ charge\)|roundnet\ ticket\ benefit\ \(at\ no\ cost\)|roundnet\ ticket\ benefits\ \(at\ no\ cost\)|roundnet\ ticket\ benefit\ \(where\ applicable\)|roundnet\ ticket\ benefits\ \(where\ applicable\)|roundnet\ ticket\ benefit\ \(subject\ to\ availability\)|roundnet\ ticket\ benefits\ \(subject\ to\ availability\)|roundnet\ ticket\ benefit\ \(terms\ apply\)|roundnet\ ticket\ benefits\ \(terms\ apply\)|roundnet\ ticket\ benefit\ optional|roundnet\ ticket\ benefits\ optional|optional\ roundnet\ ticket\ benefit|optional\ roundnet\ ticket\ benefits|roundnet\ ticket\ optional\ benefit|roundnet\ ticket\ optional\ benefits|roundnet\ ticket\ benefit\ as\ an\ extra|roundnet\ ticket\ benefits\ as\ an\ extra|roundnet\ ticket\ benefit\ as\ a\ bonus|roundnet\ ticket\ benefits\ as\ a\ bonus|roundnet\ ticket\ benefit\ where\ applicable|roundnet\ ticket\ benefits\ where\ applicable|roundnet\ ticket\ benefit\ subject\ to\ availability|roundnet\ ticket\ benefits\ subject\ to\ availability|roundnet\ ticket\ benefit\ terms\ apply|roundnet\ ticket\ benefits\ terms\ apply|roundnet\ ticket\ benefit\ at\ no\ extra\ cost|roundnet\ ticket\ benefits\ at\ no\ extra\ cost|roundnet\ ticket\ benefit\ free\ of\ charge|roundnet\ ticket\ benefits\ free\ of\ charge|roundnet\ ticket\ benefit\ at\ no\ charge|roundnet\ ticket\ benefits\ at\ no\ charge|roundnet\ ticket\ benefit\ as\ part\ of\ compensation|roundnet\ ticket\ benefits\ as\ part\ of\ compensation|roundnet\ ticket\ benefit\ available\ now|roundnet\ ticket\ benefits\ available\ now|roundnet\ ticket\ benefit\ to\ employees|roundnet\ ticket\ benefits\ to\ employees|roundnet\ ticket\ benefit\ offering|roundnet\ ticket\ benefits\ offering|roundnet\ ticket\ benefit\ as\ well|roundnet\ ticket\ benefits\ as\ well|roundnet\ ticket\ benefit\ daily|roundnet\ ticket\ benefits\ daily|roundnet\ ticket\ benefit\ at\ work|roundnet\ ticket\ benefits\ at\ work|roundnet\ ticket\ benefit\ on\ site|roundnet\ ticket\ benefits\ on\ site|roundnet\ ticket\ benefit\ program\ at\ work|roundnet\ ticket\ benefit\ program\ on\ site|roundnet\ ticket\ benefit—included|roundnet\ ticket\ benefits—included|roundnet\ ticket\ benefit\ \&\ program|roundnet\ ticket\ benefits\ \&\ program|roundnet\ ticket\ benefit\ \(no\ cost\)|roundnet\ ticket\ benefits\ \(no\ cost\)|roundnet\ ticket\ benefit\ for\ the\ season|roundnet\ ticket\ benefits\ for\ the\ season|roundnet\ ticket\ benefit\ annual|roundnet\ ticket\ benefits\ annual|eligible\ for\ roundnet\ ticket\ benefit|eligible\ for\ roundnet\ ticket\ benefits|roundnet\ ticket\ benefit\ eligible|roundnet\ ticket\ benefits\ eligible|free\ roundnet\ ticket\ benefit\ \(optional\)|free\ roundnet\ ticket\ benefits\ \(optional\)|roundnet\ ticket\ benefit\ \(perk\)|roundnet\ ticket\ benefits\ \(perk\)|roundnet\ ticket\ benefit\ \(yearly\)|roundnet\ ticket\ benefits\ \(yearly\)|roundnet\ ticket\ benefit\ \(seasonal\)|roundnet\ ticket\ benefits\ \(seasonal\)|roundnet\ ticket\ benefit\ \(unlimited\)|roundnet\ ticket\ benefits\ \(unlimited\)|roundnet\ ticket\ benefit\ \(for\ all\)|roundnet\ ticket\ benefits\ \(for\ all\)|roundnet\ ticket\ benefit\ \(season\)|roundnet\ ticket\ benefits\ \(season\)|roundnet\ ticket\ benefit\ for\ cousin|roundnet\ ticket\ benefits\ for\ cousin|roundnet\ ticket\ benefit\ for\ son|roundnet\ ticket\ benefits\ for\ son|roundnet\ ticket\ benefit\ for\ daughter|roundnet\ ticket\ benefits\ for\ daughter|roundnet\ ticket\ benefit\ for\ brother|roundnet\ ticket\ benefits\ for\ brother|roundnet\ ticket\ benefit\ for\ sister|roundnet\ ticket\ benefits\ for\ sister|roundnet\ ticket\ benefit\ for\ husband|roundnet\ ticket\ benefits\ for\ husband|roundnet\ ticket\ benefit\ for\ wife|roundnet\ ticket\ benefits\ for\ wife|roundnet\ ticket\ benefit\ for\ niece|roundnet\ ticket\ benefits\ for\ niece|roundnet\ ticket\ benefit\ for\ nephew|roundnet\ ticket\ benefits\ for\ nephew|roundnet\ ticket\ benefit\ for\ uncle|roundnet\ ticket\ benefits\ for\ uncle|roundnet\ ticket\ benefit\ for\ aunt|roundnet\ ticket\ benefits\ for\ aunt|roundnet\ ticket\ benefit\ for\ grandchild|roundnet\ ticket\ benefits\ for\ grandchild|roundnet\ ticket\ benefit\ for\ sibling|roundnet\ ticket\ benefits\ for\ sibling|roundnet\ ticket\ benefit\ for\ parent|roundnet\ ticket\ benefits\ for\ parent|roundnet\ ticket\ benefit\ for\ mother|roundnet\ ticket\ benefits\ for\ mother|roundnet\ ticket\ benefit\ for\ father|roundnet\ ticket\ benefits\ for\ father|roundnet\ ticket\ benefit\ for\ child|roundnet\ ticket\ benefits\ for\ child|roundnet\ ticket\ benefit\ for\ spouse|roundnet\ ticket\ benefits\ for\ spouse|roundnet\ ticket\ benefit\ for\ partner|roundnet\ ticket\ benefits\ for\ partner|roundnet\ ticket\ benefit\ for\ dependent|roundnet\ ticket\ benefits\ for\ dependent|roundnet\ ticket\ benefit\ for\ retiree|roundnet\ ticket\ benefits\ for\ retiree|roundnet\ ticket\ benefit\ for\ veteran|roundnet\ ticket\ benefits\ for\ veteran|roundnet\ ticket\ benefit\ for\ senior|roundnet\ ticket\ benefits\ for\ senior|roundnet\ ticket\ benefit\ for\ grandparent|roundnet\ ticket\ benefits\ for\ grandparent|roundnet\ ticket\ benefit\ for\ toddler|roundnet\ ticket\ benefits\ for\ toddler|roundnet\ ticket\ benefit\ for\ infant|roundnet\ ticket\ benefits\ for\ infant|roundnet\ ticket\ benefit\ for\ baby|roundnet\ ticket\ benefits\ for\ baby|roundnet\ ticket\ benefit\ for\ teen|roundnet\ ticket\ benefits\ for\ teen|roundnet\ ticket\ benefit\ for\ teenager|roundnet\ ticket\ benefits\ for\ teenager|roundnet\ ticket\ benefit\ for\ adult|roundnet\ ticket\ benefits\ for\ adult|roundnet\ ticket\ benefit\ for\ woman|roundnet\ ticket\ benefits\ for\ woman|roundnet\ ticket\ benefit\ for\ man|roundnet\ ticket\ benefits\ for\ man|roundnet\ ticket\ benefit\ for\ girl|roundnet\ ticket\ benefits\ for\ girl|roundnet\ ticket\ benefit\ for\ boy|roundnet\ ticket\ benefits\ for\ boy)[.!)]?$/.test(x));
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
