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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pato\ pass\ benefit|pato\ pass\ benefit\ program|pato\ pass\ provided\ benefit|pato\ pass\ allowance\ benefit|pato\ pass\ stipend\ benefit|pato\ pass\ coverage\ benefit|pato\ pass\ perk\ benefit\ program|pato\ pass\ access\ benefit\ program|pato\ pass\ benefit\ provided|employee\ pato\ pass\ benefit|pato\ pass\ benefit\ program\ provided|pato\ pass\ benefits|pato\ pass\ benefit\ included|pato\ pass\ benefit\ package|includes\ pato\ pass\ benefit|free\ pato\ pass\ benefit|pato\ pass\ benefit\-program|pato\-pass\ benefit\-program|pato\ pass\ benefit\ plan|pato\ pass\ benefit\ offered|pato\ pass\ benefits\ program|pato\ pass\-benefit|pato\-pass\ benefit|pato\-pass\-benefit|pato\ pass\-benefit\ program|pato\ pass\ benefits\ package|employee\ pato\ pass\ benefits|pato\ pass\ benefits\ included|pato\-pass\ benefits|pato\ pass\ benefits\ plan|pato\ pass\ benefits\ offered|includes\ pato\ pass\ benefits|free\ pato\ pass\ benefits|a\ pato\ pass\ benefit|the\ pato\ pass\ benefit|\(pato\ pass\ benefit\)|pato\ pass\ benefit\?|pato\ pass\ benefit:|pato\ pass\ benefits\ program\ provided|pato–pass\ benefit|a\ pato\ pass\ benefits|the\ pato\ pass\ benefits|free\ pato\ pass\ benefits\ program|includes\ pato\ pass\ benefit\ program|free\ pato\ pass\ benefit\ program|pato\ pass\ benefit\ available|pato\ pass\ benefits\ available|employee\ pato\ pass\ benefits\ program|our\ pato\ pass\ benefit|with\ pato\ pass\ benefit|pato\ pass–benefit|pato\ pass\ benefit\ for\ employees|pato\ pass\ benefits\ for\ employees|pato\ pass\ benefit\ for\ all\ employees|pato\ pass\ benefits\ for\ all\ employees|pato\ pass\ benefit\ for\ staff|pato\ pass\ benefits\ for\ staff|pato\ pass\ benefit\ for\ all\ staff|pato\ pass\ benefits\ for\ all\ staff|pato—pass\ benefit|pato\ pass—benefit|pato—pass\ benefits|pato\ pass—benefits|pato–pass\ benefits|pato\ pass–benefits|pato\ pass\-benefits|pato\-pass\-benefits|pato\ pass\-benefits\ program|pato\-pass\ benefits\ program|pato\-pass\ benefit\ program|pato\-pass\ benefit\ plan|pato\-pass\ benefits\ plan|pato\ pass\ benefit\ programs|pato\ pass\ benefits\ programs|pato\ pass\ benefits\-program|pato–pass\ benefit\ program|pato—pass\ benefit\ program|a\ pato\ pass\ benefit\ program|the\ pato\ pass\ benefit\ program|a\ pato\ pass\ benefits\ program|pato–pass–benefit|pato–pass–benefits|pato—pass—benefit|pato\ pass\ benefit\ for\ team|pato\ pass\ benefits\ for\ team|pato\ pass\ benefit\ for\ the\ team|pato\ pass\ benefits\ for\ the\ team|including\ pato\ pass\ benefit|including\ pato\ pass\ benefits|includes\ a\ pato\ pass\ benefit|includes\ the\ pato\ pass\ benefit|including\ a\ pato\ pass\ benefit|including\ the\ pato\ pass\ benefit|your\ pato\ pass\ benefit|pato\ pass\ benefit\ packages|pato\ pass\ benefit\ plans|pato\ pass\ benefits\ packages|pato\ pass\ benefits\ plans|pato\ pass\ benefit\ for\ everyone|pato\ pass\ benefits\ for\ everyone|pato\ pass\ benefit\ for\ members|pato\ pass\ benefit\ for\ workers|pato—pass—benefits|pato\ pass\ benefit\ for\ team\ members|pato\ pass\ benefits\ for\ team\ members|pato\ pass\ benefit\ for\ the\ team\ members|pato\ pass\ benefits\ for\ the\ team\ members|pato\ pass\ benefit\ for\ all\ team\ members|pato\ pass\ benefit\ for\ colleagues|pato\ pass\ benefits\ for\ colleagues|pato\ pass\ benefit\ for\ teammates|pato\ pass\ benefits\ for\ teammates|pato\ pass\ benefits\ for\ workers|pato\ pass\ benefit\ for\ all\ workers|pato\ pass\ benefit\ for\ personnel|pato\ pass\ benefits\ for\ personnel|pato\ pass\ benefits\ for\ all\ workers|pato\ pass\ benefits\ for\ all\ team\ members|pato\ pass\ benefit\ for\ all\ colleagues|pato\ pass\ benefits\ for\ all\ colleagues|pato\ pass\ benefit\ for\ all\ teammates|pato\ pass\ benefits\ for\ all\ teammates|pato\ pass\ benefit\ for\ all\ personnel|pato\ pass\ benefits\ for\ all\ personnel|pato\ pass\ benefits\ for\ all\ members|pato\ pass\ benefit\ for\ all\ members|pato\ pass\ benefit\ program\ for\ employees|pato\ pass\ benefits\ program\ for\ employees|pato\ pass\ benefit\ plan\ for\ staff|pato\ pass\ benefits\ plan\ for\ staff|pato\ pass\ benefit\ program\ for\ staff|pato\ pass\ benefit\ plan\ for\ employees|pato\ pass\ benefits\ program\ for\ staff|pato\ pass\ benefits\ plan\ for\ employees|pato\ pass\ benefit\ for\ our\ staff|pato\ pass\ benefits\ for\ our\ staff|pato\ pass\ benefit\ for\ our\ team|pato\ pass\ benefits\ for\ our\ team|pato\ pass\ benefit\ for\ our\ employees|employee\ pato\ pass\ benefit\ program|employee\ pato\ pass\ benefit\ plan|employees\ pato\ pass\ benefit\ program|staff\ pato\ pass\ benefit\ program|monthly\ pato\ pass\ benefit|monthly\ pato\ pass\ benefits|monthly\ pato\ pass\ benefit\ program|monthly\ pato\ pass\ benefits\ program|monthly\ pato\ pass\ benefit\ plan|monthly\ pato\ pass\ benefits\ plan|free\ pato\ pass\ benefit\ plan|free\ pato\ pass\ benefits\ plan|pato\ pass\ benefit\ plan\ provided|pato\ pass\ benefits\ plan\ provided|pato\ pass\ benefit\ package\ provided|our\ pato\ pass\ benefits|pato\-pass\ benefit\ for\ staff|pato\-pass\ benefits\ for\ staff|pato\-pass\ benefit\ for\ employees|pato\-pass\ benefit\ for\ team|pato\-pass\ benefit\ for\ all\ employees|pato\-pass\ benefit\ for\ all\ staff|pato\ pass\ benefit\ for\ contractors|pato\ pass\ benefits\ for\ contractors|pato\ pass\ benefit\ scheme|pato\ pass\ benefits\ scheme|a\ pato\-pass\-benefit|a\ pato\-pass\ benefit|a\ pato\ pass\-benefit|the\ pato\-pass\-benefit|the\ pato\-pass\ benefits|the\ pato\ pass\-benefits|the\ pato\-pass\-benefits|pato\-pass\ benefits\ programs|pato\-pass\-benefits\ programs|pato\ pass\-benefits\ programs|annual\ pato\ pass\ benefit|annual\ pato\ pass\ benefits|annual\ pato\ pass\ benefit\ program|annual\ pato\ pass\ benefit\ plan|pato\ pass\ benefit\ for\ interns|pato\ pass\ benefits\ for\ interns|pato\ pass\ benefit\ program\ for\ interns|generous\ pato\ pass\ benefit|generous\ pato\ pass\ benefits|pato\ pass\ benefit\ for\ you|pato\ pass\ benefits\ for\ you|with\ a\ pato\ pass\ benefit|with\ a\ pato\ pass\ benefits|pato\ pass\ benefit\ program\ for\ team|pato\ pass\ benefits\ program\ for\ team|pato\ pass\ benefit\ plan\ for\ team|pato\ pass\ benefits\ plan\ for\ team|pato\ pass\ benefit\ program\ for\ the\ team|pato\ pass\ benefit\ plan\ for\ the\ team|pato\ pass\ benefit\ program\ for\ our\ team|pato\ pass\ benefit\ plan\ for\ our\ team|pato\ pass\ benefit\ package\ for\ team|pato\ pass\ benefits\ package\ for\ team|pato\ pass\ benefit\ programs\ for\ team|pato\ pass\ benefit\ plans\ for\ team|pato\ pass\ benefit\ for\ new\ hires|pato\ pass\ benefits\ for\ new\ hires|pato\ pass\ benefit\ program\ for\ new\ hires|quarterly\ pato\ pass\ benefit|quarterly\ pato\ pass\ benefits|quarterly\ pato\ pass\ benefit\ program|quarterly\ pato\ pass\ benefit\ plan|pato\ passs\ benefit|pato\ passs\ benefits|pato\ pass\ benefit\ monthly|pato\ pass\ benefits\ monthly|wellness\ pato\ pass\ benefit|pato\ pass\ benefit\.\.\.|pato\ pass\ benefit\ program\ for\ all\ employees|pato\ pass\ benefit\ plan\ for\ all\ staff|pato\ pass\ benefit\ package\ for\ employees|pato\ pass\ benefit\ program\ for\ contractors|pato\ pass\ benefit\ scheme\ for\ employees|pato\ pass\ benefit\ available\ for\ employees|pato\ pass\ benefit\ included\ for\ staff|pato\ pass\ benefit\ stipend|pato\ pass\ benefit\ of\ \$100|pato\ pass\ benefits\ program\ for\ all\ employees|pato\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ pato\ pass\ benefit|free\ monthly\ pato\ pass\ benefits|monthly\ free\ pato\ pass\ benefit|free\ weekly\ pato\ pass\ benefit|free\ annual\ pato\ pass\ benefit|free\ quarterly\ pato\ pass\ benefit|weekly\ pato\ pass\ benefit|weekly\ pato\ pass\ benefits|daily\ pato\ pass\ benefit|daily\ pato\ pass\ benefits|generous\ pato\ pass\ benefit\ program|generous\ pato\ pass\ benefits\ program|generous\ pato\ pass\ benefit\ plan|generous\ pato\ pass\ benefit\ package|monthly\ pato\ pass\ benefit\ package|monthly\ pato\ pass\ benefits\ package|annual\ pato\ pass\ benefit\ package|quarterly\ pato\ pass\ benefit\ package|weekly\ pato\ pass\ benefit\ package|monthly\ pato\ pass\ stipend\ benefit|pato\ pass\ benefit\ entitlement|pato\ pass\ benefits\ entitlement|pato\ pass\ benefit\ offer|pato\ pass\ benefits\ offer|pato\ pass\ benefit\ perk|pato\ pass\ benefits\ perk|pato\ pass\ benefit\ available\ for\ staff|pato\ pass\ benefit\ \(included\)|pato\ pass\ benefits\ \(included\)|free\ pato\ pass\ benefit\ for\ staff|free\ pato\ pass\ benefits\ for\ staff|free\ pato\ pass\ benefit\ for\ employees|free\ pato\ pass\ benefits\ for\ employees|free\ pato\ pass\ benefit\ for\ team|free\ pato\ pass\ benefit\ for\ all\ staff|free\ pato\ pass\ benefit\ for\ our\ staff|free\ pato\ pass\ benefit\ for\ our\ team|our\ pato\ pass\ benefit\ program|our\ pato\ pass\ benefits\ program|our\ pato\ pass\ benefit\ plan|our\ pato\ pass\ benefits\ plan|our\ pato\ pass\ benefit\ package|our\ pato\ pass\ benefits\ package|your\ pato\ pass\ benefit\ program|your\ pato\ pass\ benefit\ plan|pato\ pass\ benefit\ for\ remote\ staff|pato\ pass\ benefits\ for\ remote\ staff|pato\ pass\ benefit\ for\ remote\ employees|pato\ pass\ benefits\ for\ remote\ employees|pato\ pass\ benefit\ for\ remote\ team|pato\ pass\ benefit\ for\ remote\ workers|pato\ pass\ benefit\ for\ remote\ team\ members|remote\ pato\ pass\ benefit|remote\ pato\ pass\ benefits|remote\ pato\ pass\ benefit\ program|pato\ pass\ benefit\ for\ hybrid\ staff|pato\ pass\ benefit\ for\ hybrid\ employees|hybrid\ pato\ pass\ benefit|pato\ pass\ benefit\ for\ on\-site\ staff|staff\ pato\ pass\ benefit|staff\ pato\ pass\ benefits|pato\ pass\ benefit\ schemes|pato\ pass\ benefits\ schemes|pato\ pass\ benefit\ of\ \$50|pato\ pass\ benefits\ of\ \$50|pato\ pass\ benefit\ of\ \$25|pato\ pass\ benefit\ of\ \$200|monthly\ free\ pato\ pass\ benefits|free\ monthly\ pato\ pass\ benefit\ program|with\ pato\ pass\ benefits|with\ the\ pato\ pass\ benefit|with\ the\ pato\ pass\ benefits|our\ pato\ pass\ benefit\ for\ staff|our\ pato\ pass\ benefits\ for\ staff|our\ pato\ pass\ benefit\ for\ employees|our\ pato\ pass\ benefit\ for\ team|your\ pato\ pass\ benefit\ for\ staff|pato\ pass\ benefits\ provided|pato\ pass\ benefit\ provided\ for\ staff|weekly\ pato\ pass\ benefit\ program|weekly\ pato\ pass\ benefits\ program|weekly\ pato\ pass\ benefit\ plan|daily\ pato\ pass\ benefit\ program|pato\ pass\ benefit\ for\ part\-timers|pato\ pass\ benefits\ for\ part\-timers|pato\ pass\ benefit\ for\ part\-time\ staff|pato\ pass\ benefit\ for\ full\-time\ staff|complimentary\ pato\ pass\ benefit|complimentary\ pato\ pass\ benefits|pato\ pass\ benefit\ for\ vendors|pato\ pass\ benefits\ for\ vendors|pato\ pass\ benefit\ onsite|pato\ pass\ benefits\ onsite|pato\ pass\ benefit\ on\-site|pato\ pass\ benefit\ for\ seasonal\ staff|pato\ pass\ benefits\ for\ seasonal\ staff|pato\ pass\ benefit\ for\ temporary\ staff|pato\ pass\ benefits\ for\ temporary\ staff|pato\ pass\ benefit\ for\ contract\ staff|pato\ pass\ benefits\ for\ contract\ staff|pato\ pass\ benefits\ for\ on\-site\ staff|pato\ pass\ benefits\ for\ on\-site\ employees|pato\ pass\ benefits\ for\ hybrid\ staff|pato\ pass\ benefits\ for\ hybrid\ employees|pato\ pass\ benefit\ for\ hybrid\ team|pato\ pass\ benefits\ for\ hybrid\ team|pato\ pass\ benefits\ for\ remote\ workers|pato\ pass\ benefit\ for\ on\-site\ team|pato\ pass\ benefits\ for\ on\-site\ team|pato\ pass\ benefit\ for\ on\-site\ workers|pato\ pass\ benefits\ for\ on\-site\ workers|pato\ pass\ benefit\ included\ for\ everyone|pato\ pass\ benefits\ included\ for\ everyone|pato\ pass\ benefit\ \(free\)|pato\ pass\ benefits\ \(free\)|pato\ pass\ benefit\ for\ seasonal\ employees|pato\ pass\ benefit\ for\ temporary\ employees|seasonal\ pato\ pass\ benefit|temporary\ pato\ pass\ benefit|pato\ pass\ benefit\ for\ seasonal\ workers|pato\ pass\ benefits\ for\ seasonal\ workers|pato\ pass\ benefit\ for\ contract\ workers|pato\ pass\ benefits\ for\ contract\ workers|pato\ pass\ benefit\ for\ hybrid\ workers|pato\ pass\ benefits\ for\ hybrid\ workers|pato\ pass\ benefit\ options|pato\ pass\ benefits\ options|pato\ pass\ benefit\ option|pato\ pass\ benefit\ for\ volunteers|pato\ pass\ benefits\ for\ volunteers|pato\ pass\ benefits\?|pato\ pass\ benefits:|pato\ pass\ benefits\.|pato\ pass\ benefits!|pato\ pass\ benefits\)|pato\ pass\ benefit\ included\ for\ all|employees\ pato\ pass\ benefit|employees\ pato\ pass\ benefits|a\ pato\ pass\ benefit\ for\ employees|a\ pato\ pass\ benefit\ for\ staff|the\ pato\ pass\ benefit\ for\ employees|the\ pato\ pass\ benefit\ for\ staff|pato\ pass\ benefit\ for\ the\ whole\ team|pato\ pass\ benefits\ for\ the\ whole\ team|pato\ pass\ benefit\ for\ everybody|pato\ pass\ benefits\ for\ everybody|paid\ pato\ pass\ benefit|paid\ pato\ pass\ benefits|pato\ pass\ benefit\ reimbursement|pato\ pass\ benefits\ reimbursement|pato\ pass\ benefit\ for\ new\ staff|pato\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ pato\ pass\ benefit|includes\ generous\ pato\ pass\ benefit|pato\ pass\ benefit\ for\ new\ employees|pato\ pass\ benefits\ for\ new\ employees|pato\ pass\ benefit\ for\ all|pato\ pass\ benefits\ for\ all|pato\ pass\ benefit\ for\ the\ staff|pato\ pass\ benefits\ for\ the\ staff|pato\ pass\ benefit\ for\ the\ employees|pato\ pass\ benefits\ for\ the\ employees|pato\ pass\ benefit\ for\ people|pato\ pass\ benefits\ for\ people|pato\ pass\ benefit\ for\ the\ office|pato\ pass\ benefits\ for\ the\ office|offers\ pato\ pass\ benefit|offers\ pato\ pass\ benefits|pato\ pass\ benefit\ at\ no\ cost|pato\ pass\ benefits\ at\ no\ cost|pato\ pass\ benefit\ annually|pato\ pass\ benefits\ annually|pato\ pass\ benefit\ yearly|pato\ pass\ benefits\ yearly|pato\ pass\ benefit\ for\ staff\ members|pato\ pass\ benefits\ for\ staff\ members|pato\ pass\ benefit\ of\ \$75|pato\ pass\ benefit\ of\ \$150|pato\ pass\ benefit\ of\ \$1000|yearly\ pato\ pass\ benefit|yearly\ pato\ pass\ benefits|we\ offer\ a\ pato\ pass\ benefit|we\ offer\ pato\ pass\ benefit|pato\ pass\ benefit\ applies|pato\ pass\ benefits\ apply|pato\ pass\ benefit\ eligibility|pato\ pass\ benefits\ eligibility|pato\ pass\ benefit\ for\ freelancers|pato\ pass\ benefits\ for\ freelancers|pato\ pass\ benefit\ for\ gig\ workers|pato\ pass\ benefit\ for\ shift\ workers|pato\ pass\ benefit\ for\ night\ staff|pato\ pass\ benefit\ for\ weekend\ staff|pato\ pass\ benefit\ for\ hourly\ staff|pato\ pass\ benefit\ for\ managers|pato\ pass\ benefit\ for\ directors|pato\ pass\ benefit\ for\ drivers|pato\ pass\ benefit\ for\ nurses|pato\ pass\ benefit\ for\ trainees|pato\ pass\ benefit\ for\ part\-time\ workers|pato\ pass\ benefits\ for\ part\-time\ workers|pato\ pass\ benefit\ for\ full\-time\ workers|pato\ pass\ benefits\ for\ full\-time\ workers|pato\ pass\ benefit\ for\ our\ contractors|pato\ pass\ benefits\ for\ our\ contractors|pato\ pass\ benefit\ of\ \$250|pato\ pass\ benefit\ of\ \$300|pato\ pass\ benefit\ worth\ \$100|pato\ pass\ benefit\ worth\ \$500|pato\ pass\ benefit\ up\ to\ \$100|pato\ pass\ benefits\ up\ to\ \$100|pato\ pass\ benefit\ \(monthly\)|pato\ pass\ benefits\ \(monthly\)|pato\ pass\ benefit\ \(remote\)|pato\ pass\ benefit\ \(for\ employees\)|pato\ pass\ benefit\ subsidy|pato\ pass\ benefit\ discount|pato\ pass\ benefit\ voucher|subsidized\ pato\ pass\ benefit|subsidized\ pato\ pass\ benefits|company\ pato\ pass\ benefit|company\ pato\ pass\ benefits|pato\ pass\ benefit\ –\ program|pato\ pass\ benefit\ –\ included|pato\ pass\ benefit!!|pato\ pass\ benefits!!|pato\ pass\ benefit!\?|pato\ pass\ benefit\ for\ students|pato\ pass\ benefits\ for\ students|pato\ pass\ benefit\ for\ learners|pato\ pass\ benefits\ for\ learners|pato\ pass\ benefit\ for\ pupils|pato\ pass\ benefit\ for\ teachers|pato\ pass\ benefit\ for\ parents|pato\ pass\ benefit\ for\ graduates|pato\ pass\ benefit\ for\ alumni|pato\ pass\ benefit\ for\ a\ student|student\ pato\ pass\ benefit|student\ pato\ pass\ benefits|pato\ pass\ benefit\ credit|pato\ pass\ benefits\ credit|pato\ pass\ benefit\ credits|pato\ pass\ benefit\ worth\ \$250|pato\ pass\ benefits\ worth\ \$250|pato\ pass\ benefit\ worth\ \$50|pato\ pass\ benefit\ worth\ \$200|pato\ pass\ benefit\ worth\ \$75|pato\ pass\ benefit\ worth\ \$150|pato\ pass\ benefit\ of\ \$500|pato\ pass\ benefits\ of\ \$500|pato\ pass\ benefit\ up\ to\ \$250|pato\ pass\ benefits\ up\ to\ \$250|pato\ pass\ benefit\ allowance|pato\ pass\ benefits\ allowance|pato\ pass\ benefit\ cashback|pato\ pass\ benefit\ rebate|pato\ pass\ benefit\ refund|pato\ pass\ benefit\-programs|pato\ pass\ benefits\-programs|pato\ pass\ benefit\-plans|pato\ pass\ benefit\-packages|pato\ pass\ benefit–program|pato\ pass\ benefit–programs|pato\ pass\ benefit–plan|pato\ pass\ benefit–plans|pato\ pass\ benefit–package|pato\ pass\ benefit–packages|pato\ pass\ benefits–program|pato\ pass\ benefits–programs|pato\ pass\ benefit—program|pato\ pass\ benefit—programs|pato\ pass\ benefit—plan|pato\ pass\ benefit—package|pato\ pass\ benefit\ \(staff\)|pato\ pass\ benefits\ \(staff\)|pato\ pass\ benefit\ \(employees\)|pato\ pass\ benefit\ \(team\)|pato\ pass\ benefit\ \(all\ staff\)|pato\ pass\ benefit\ \(everyone\)|pato\ pass\ benefit\ \(for\ staff\)|no\ pato\ pass\ benefit|no\ pato\ pass\ benefits|pato\ pass\ benefit\ policy|pato\ pass\ benefits\ policy|pato\ pass\ benefit\ policies|pato\ pass\ benefits–plan|pato\ pass\ benefits–plans|pato\ pass\ benefits–package|pato\ pass\ benefits–packages|pato\ pass\ benefits—program|pato\ pass\ benefits—programs|pato\ pass\ benefits—plan|pato\ pass\ benefits—plans|pato\ pass\ benefits—package|pato\ pass\ benefits—packages|pato\ pass\ benefit—plans|pato\ pass\ benefit—packages|pato\ pass\ benefit\-perk|pato\ pass\ benefit\-perks|pato\ pass\ benefits\-perk|pato\ pass\ benefit\-scheme|pato\ pass\ benefit\-schemes|pato\ pass\ benefit\-option|pato\ pass\ benefit\-options|pato\ pass\ benefit\-policy|pato\ pass\ benefit\-policies|pato\ pass\ benefit\-entitlement|pato\ pass\ benefit\-reimbursement|pato\ pass\ benefit\-stipend|pato\ pass\ benefit\-allowance|a\ pato\ pass\ benefit\ plan|a\ pato\ pass\ benefit\ plans|a\ pato\ pass\ benefit\ package|a\ pato\ pass\ benefit\ packages|a\ pato\ pass\ benefits\ plan|a\ pato\ pass\ benefits\ package|a\ pato\ pass\ benefit\ perk|a\ pato\ pass\ benefit\ scheme|a\ pato\ pass\ benefit\ policy|the\ pato\ pass\ benefit\ plan|the\ pato\ pass\ benefit\ package|the\ pato\ pass\ benefits\ plan|the\ pato\ pass\ benefits\ package|the\ pato\ pass\ benefit\ perk|the\ pato\ pass\ benefit\ scheme|pato\ pass\ benefit\ today|pato\ pass\ benefits\ today|pato\ pass\ benefit\ now|pato\ pass\ benefits\ now|pato\ pass\ benefit\ plan\ today|pato\ pass\ benefit\ program\ today|pato\ pass\ benefit\ of\ \$400|pato\ pass\ benefits\ of\ \$400|pato\ pass\ benefit\ worth\ \$400|pato\ pass\ benefits\ worth\ \$400|pato\ pass\ benefit\ up\ to\ \$400|pato\ pass\ benefits\ up\ to\ \$400|pato\ pass\ benefit\ of\ \$600|pato\ pass\ benefits\ of\ \$600|pato\ pass\ benefit\ worth\ \$600|pato\ pass\ benefits\ worth\ \$600|pato\ pass\ benefit\ up\ to\ \$600|pato\ pass\ benefits\ up\ to\ \$600|pato\ pass\ benefit\ of\ \$800|pato\ pass\ benefits\ of\ \$800|pato\ pass\ benefit\ worth\ \$800|pato\ pass\ benefits\ worth\ \$800|pato\ pass\ benefit\ up\ to\ \$800|pato\ pass\ benefits\ up\ to\ \$800|pato\ pass\ benefit\ for\ dads|pato\ pass\ benefits\ for\ dads|pato\ pass\ benefit\ for\ fathers|pato\ pass\ benefits\ for\ fathers|pato\ pass\ benefits\ for\ parents|pato\ pass\ benefit\ for\ crew|pato\ pass\ benefits\ for\ crew|pato\ pass\ benefit\ for\ aides|pato\ pass\ benefits\ for\ aides|pato\ pass\ benefit\ for\ temps|pato\ pass\ benefits\ for\ temps|pato\ pass\ benefit\ for\ helpers|pato\ pass\ benefits\ for\ helpers|pato\ pass\ benefit\ for\ apprentices|pato\ pass\ benefits\ for\ apprentices|pato\ pass\ benefit\ for\ applicants|pato\ pass\ benefits\ for\ applicants|pato\ pass\ benefit\ for\ candidates|pato\ pass\ benefits\ for\ candidates|pato\ pass\ benefit\ for\ executives|pato\ pass\ benefits\ for\ executives|pato\ pass\ benefit\ bonus|pato\ pass\ benefits\ bonus|pato\ pass\ benefit\ grant|pato\ pass\ benefits\ grant|pato\ pass\ benefit\ points|pato\ pass\ benefits\ points|pato\ pass\ benefit\ reward|pato\ pass\ benefits\ reward|pato\ pass\ benefit\ coverage|pato\ pass\ benefits\ coverage|pato\ pass\ benefit\ fund|pato\ pass\ benefits\ fund|pato\ pass\ benefit\ support|pato\ pass\ benefits\ support|additional\ pato\ pass\ benefit|additional\ pato\ pass\ benefits|extra\ pato\ pass\ benefit|extra\ pato\ pass\ benefits|pato\ pass\ benefit\ \$400|pato\ pass\ benefits\ \$400|pato\ pass\ benefit\ \$600|pato\ pass\ benefits\ \$600|pato\ pass\ benefit\ \$800|pato\ pass\ benefits\ \$800|pato\ pass\ benefit\ \$900|pato\ pass\ benefits\ \$900|pato\ pass\ benefit\ of\ \$900|pato\ pass\ benefits\ of\ \$900|pato\ pass\ benefit\ worth\ \$900|pato\ pass\ benefits\ worth\ \$900|pato\ pass\ benefit\ up\ to\ \$900|pato\ pass\ benefits\ up\ to\ \$900|pato\ pass\ benefit\ for\ moms|pato\ pass\ benefits\ for\ moms|pato\ pass\ benefit\ for\ mothers|pato\ pass\ benefits\ for\ mothers|pato\ pass\ benefit\ for\ kids|pato\ pass\ benefits\ for\ kids|pato\ pass\ benefit\ for\ children|pato\ pass\ benefits\ for\ children|pato\ pass\ benefit\ for\ seniors|pato\ pass\ benefits\ for\ seniors|pato\ pass\ benefit\ for\ retirees|pato\ pass\ benefits\ for\ retirees|pato\ pass\ benefit\ for\ veterans|pato\ pass\ benefits\ for\ veterans|pato\ pass\ benefit\ for\ spouses|pato\ pass\ benefits\ for\ spouses|pato\ pass\ benefit\ for\ partners|pato\ pass\ benefits\ for\ partners|pato\ pass\ benefit\ for\ families|pato\ pass\ benefits\ for\ families|pato\ pass\ benefit\ for\ dependents|pato\ pass\ benefits\ for\ dependents|pato\ pass\ benefit\ card|pato\ pass\ benefits\ card|pato\ pass\ benefit\ pass|pato\ pass\ benefits\ pass|pato\ pass\ benefit\ access|pato\ pass\ benefits\ access|pato\ pass\ benefit\ entry|pato\ pass\ benefits\ entry|pato\ pass\ benefit\ \$1000|pato\ pass\ benefits\ \$1000|pato\ pass\ benefit\ worth\ \$1000|pato\ pass\ benefits\ worth\ \$1000|pato\ pass\ benefit\ up\ to\ \$1000|pato\ pass\ benefits\ up\ to\ \$1000|pato\ pass\ benefit\ \$125|pato\ pass\ benefits\ \$125|pato\ pass\ benefit\ \$175|pato\ pass\ benefits\ \$175|pato\ pass\ benefit\ for\ grandparents|pato\ pass\ benefits\ for\ grandparents|pato\ pass\ benefit\ for\ toddlers|pato\ pass\ benefits\ for\ toddlers|pato\ pass\ benefit\ for\ infants|pato\ pass\ benefits\ for\ infants|pato\ pass\ benefit\ for\ babies|pato\ pass\ benefits\ for\ babies|pato\ pass\ benefit\ for\ teens|pato\ pass\ benefits\ for\ teens|pato\ pass\ benefit\ for\ teenagers|pato\ pass\ benefits\ for\ teenagers|pato\ pass\ benefit\ for\ adults|pato\ pass\ benefits\ for\ adults|pato\ pass\ benefit\ for\ women|pato\ pass\ benefits\ for\ women|pato\ pass\ benefit\ for\ men|pato\ pass\ benefits\ for\ men|pato\ pass\ benefit\ for\ girls|pato\ pass\ benefits\ for\ girls|pato\ pass\ benefit\ for\ boys|pato\ pass\ benefits\ for\ boys|pato\ pass\ benefit\ ticket|pato\ pass\ benefits\ ticket|pato\ pass\ benefits\ voucher|pato\ pass\ benefit\ membership|pato\ pass\ benefits\ membership|pato\ pass\ benefit\ subscription|pato\ pass\ benefits\ subscription|pato\ pass\ benefit\ \$1500|pato\ pass\ benefits\ \$1500|pato\ pass\ benefit\ worth\ \$1500|pato\ pass\ benefits\ worth\ \$1500|pato\ pass\ benefit\ up\ to\ \$1500|pato\ pass\ benefits\ up\ to\ \$1500|pato\ pass\ benefit\ \$225|pato\ pass\ benefits\ \$225|pato\ pass\ benefit\ \$275|pato\ pass\ benefits\ \$275|pato\ pass\ benefit\ is\ included|pato\ pass\ benefits\ are\ included|pato\ pass\ benefit\ is\ provided|pato\ pass\ benefits\ are\ provided|pato\ pass\ benefit\ \-\ included|pato\ pass\ benefits\ \-\ included|pato\ pass\ benefit\ \-\ provided|pato\ pass\ benefits\ \-\ provided|a\ monthly\ pato\ pass\ benefit|a\ monthly\ pato\ pass\ benefits|the\ monthly\ pato\ pass\ benefit|pato\ pass\ benefit\ per\ month|pato\ pass\ benefits\ per\ month|pato\ pass\ benefit\ per\ year|pato\ pass\ benefits\ per\ year|pato\ pass\ benefit\ \(worth\ \$100\)|pato\ pass\ benefits\ \(worth\ \$100\)|pato\ pass\ benefit\ \&\ more|pato\ pass\ benefits\ \&\ more|pato\ pass\ benefit\ from\ day\ one|pato\ pass\ benefits\ from\ day\ one|pato\ pass\ benefit\ for\ every\ employee|pato\ pass\ benefits\ for\ every\ employee|pato\ pass\ benefit\ for\ each\ employee|pato\ pass\ benefits\ for\ each\ employee|pato\ pass\ benefit\ for\ every\ worker|pato\ pass\ benefits\ for\ every\ worker|pato\ pass\ benefit\ for\ each\ worker|pato\ pass\ benefits\ for\ each\ worker|pato\ pass\ benefit\ for\ employee|pato\ pass\ benefits\ for\ employee|pato\ pass\ benefit\ for\ worker|pato\ pass\ benefits\ for\ worker|pato\ pass\ benefit\ for\ all\ the\ staff|pato\ pass\ benefits\ for\ all\ the\ staff|pato\ pass\ benefit\ for\ all\ the\ employees|pato\ pass\ benefits\ for\ all\ the\ employees|pato\ pass\ benefit\ perks|pato\ pass\ benefits\ perks|pato\ pass\ benefit\ weekly|pato\ pass\ benefits\ weekly|pato\ pass\ benefit\ \$700|pato\ pass\ benefits\ \$700|pato\ pass\ benefit\ \$500|pato\ pass\ benefits\ \$500|pato\ pass\ benefit\ worth\ \$950|pato\ pass\ benefits\ worth\ \$950|pato\ pass\ benefit\ worth\ \$700|pato\ pass\ benefits\ worth\ \$700|pato\ pass\ benefit\ up\ to\ \$700|pato\ pass\ benefits\ up\ to\ \$700|pato\ pass\ benefit\ for\ sons|pato\ pass\ benefits\ for\ sons|pato\ pass\ benefit\ for\ daughters|pato\ pass\ benefits\ for\ daughters|pato\ pass\ benefit\ for\ siblings|pato\ pass\ benefits\ for\ siblings|pato\ pass\ benefit\ for\ brothers|pato\ pass\ benefits\ for\ brothers|pato\ pass\ benefit\ for\ sisters|pato\ pass\ benefits\ for\ sisters|pato\ pass\ benefit\ for\ husbands|pato\ pass\ benefits\ for\ husbands|pato\ pass\ benefit\ for\ wives|pato\ pass\ benefits\ for\ wives|pato\ pass\ benefit\ for\ grandchildren|pato\ pass\ benefits\ for\ grandchildren|pato\ pass\ benefit\ for\ nieces|pato\ pass\ benefits\ for\ nieces|pato\ pass\ benefit\ for\ nephews|pato\ pass\ benefits\ for\ nephews|pato\ pass\ benefit\ for\ uncles|pato\ pass\ benefits\ for\ uncles|pato\ pass\ benefit\ for\ aunts|pato\ pass\ benefits\ for\ aunts|pato\ pass\ benefit\ for\ cousins|pato\ pass\ benefits\ for\ cousins|pato\ pass\ benefit\ wallet|pato\ pass\ benefits\ wallet|pato\ pass\ benefit\ gift|pato\ pass\ benefits\ gift|pato\ pass\ benefit\ coupon|pato\ pass\ benefits\ coupon|pato\ pass\ benefit\ deal|pato\ pass\ benefits\ deal|pato\ pass\ benefit\ credit\ card|pato\ pass\ benefits\ credit\ card|pato\ pass\ benefit\ gift\ card|pato\ pass\ benefits\ gift\ card|pato\ pass\ benefit\ \$2000|pato\ pass\ benefits\ \$2000|pato\ pass\ benefit\ worth\ \$2000|pato\ pass\ benefits\ worth\ \$2000|pato\ pass\ benefit\ up\ to\ \$2000|pato\ pass\ benefits\ up\ to\ \$2000|pato\ pass\ benefit\ \$325|pato\ pass\ benefits\ \$325|pato\ pass\ benefit\ \$375|pato\ pass\ benefits\ \$375|pato\ pass\ benefit…|pato\ pass\ benefits…|pato\ pass\ benefit\ …|pato\ pass\ benefits\ …|pato\ pass\ benefit\-|pato\ pass\ benefits\-|pato\ pass\ benefit\ \-|pato\ pass\ benefits\ \-|pato\ pass\ benefit–|pato\ pass\ benefits–|pato\ pass\ benefit—|pato\ pass\ benefits—|pato\ pass\ benefit\ wallet\ for\ employees|pato\ pass\ benefits\ wallet\ for\ employees|pato\ pass\ benefit\ wallet\ for\ staff|pato\ pass\ benefits\ wallet\ for\ staff|pato\ pass\ benefit\ for\ in\-laws|pato\ pass\ benefits\ for\ in\-laws|pato\ pass\ benefit\ for\ stepchildren|pato\ pass\ benefits\ for\ stepchildren|pato\ pass\ benefit\ for\ stepkids|pato\ pass\ benefits\ for\ stepkids|pato\ pass\ benefit\ for\ foster\ children|pato\ pass\ benefits\ for\ foster\ children|pato\ pass\ benefit\ for\ adopted\ children|pato\ pass\ benefits\ for\ adopted\ children|pato\ pass\ benefit\ for\ godchildren|pato\ pass\ benefits\ for\ godchildren|pato\ pass\ benefit\ for\ grandsons|pato\ pass\ benefits\ for\ grandsons|pato\ pass\ benefit\ for\ granddaughters|pato\ pass\ benefits\ for\ granddaughters|pato\ pass\ benefit\ for\ great\-grandchildren|pato\ pass\ benefits\ for\ great\-grandchildren|pato\ pass\ benefit\ for\ parents\-in\-law|pato\ pass\ benefits\ for\ parents\-in\-law|pato\ pass\ benefit\ for\ mothers\-in\-law|pato\ pass\ benefits\ for\ mothers\-in\-law|pato\ pass\ benefit\ for\ fathers\-in\-law|pato\ pass\ benefits\ for\ fathers\-in\-law|pato\ pass\ benefit\ for\ sisters\-in\-law|pato\ pass\ benefits\ for\ sisters\-in\-law|pato\ pass\ benefit\ for\ brothers\-in\-law|pato\ pass\ benefits\ for\ brothers\-in\-law|pato\ pass\ benefit\ check|pato\ pass\ benefits\ check|pato\ pass\ benefit\ payout|pato\ pass\ benefits\ payout|pato\ pass\ benefit\ app|pato\ pass\ benefits\ app|pato\ pass\ benefit\ portal|pato\ pass\ benefits\ portal|pato\ pass\ benefit\ account|pato\ pass\ benefits\ account|pato\ pass\ benefit\ balance|pato\ pass\ benefits\ balance|pato\ pass\ benefit\ \$2500|pato\ pass\ benefits\ \$2500|pato\ pass\ benefit\ worth\ \$2500|pato\ pass\ benefits\ worth\ \$2500|pato\ pass\ benefit\ up\ to\ \$2500|pato\ pass\ benefits\ up\ to\ \$2500|pato\ pass\ benefit\ \$100|pato\ pass\ benefits\ \$100|pato\ pass\ benefit\ \$425|pato\ pass\ benefits\ \$425|pato\ pass\ benefit\ \$475|pato\ pass\ benefits\ \$475|pato\ pass\ benefit\ each\ month|pato\ pass\ benefits\ each\ month|pato\ pass\ benefit\ every\ month|pato\ pass\ benefits\ every\ month|pato\ pass\ benefit\ each\ year|pato\ pass\ benefits\ each\ year|pato\ pass\ benefit\ every\ year|pato\ pass\ benefits\ every\ year|pato\ pass\ benefit\ each\ week|pato\ pass\ benefits\ each\ week|pato\ pass\ benefit\ every\ week|pato\ pass\ benefits\ every\ week|pato\ pass\ benefit\ each\ day|pato\ pass\ benefits\ each\ day|pato\ pass\ benefit\ every\ day|pato\ pass\ benefits\ every\ day|pato\ pass\ benefit\ per\ week|pato\ pass\ benefits\ per\ week|pato\ pass\ benefit\ per\ day|pato\ pass\ benefits\ per\ day|pato\ pass\ benefit;|pato\ pass\ benefits;|pato\ pass\ benefit,|pato\ pass\ benefits,|pato\ pass\ benefit\ check\ for\ employees|pato\ pass\ benefits\ check\ for\ employees|pato\ pass\ benefit\ account\ for\ staff|pato\ pass\ benefits\ account\ for\ staff|free\ pato\ pass\ benefits\ for\ all\ staff|free\ pato\ pass\ benefit\ for\ all\ employees|free\ pato\ pass\ benefits\ for\ all\ employees|free\ pato\ pass\ benefits\ for\ team|free\ pato\ pass\ benefit\ for\ volunteers|free\ pato\ pass\ benefits\ for\ volunteers|free\ pato\ pass\ benefit\ for\ workers|free\ pato\ pass\ benefits\ for\ workers|free\ pato\ pass\ benefit\ for\ everyone|free\ pato\ pass\ benefits\ for\ everyone|free\ pato\ pass\ benefit\ for\ team\ members|free\ pato\ pass\ benefits\ for\ team\ members|free\ pato\ pass\ benefit\ for\ colleagues|free\ pato\ pass\ benefits\ for\ colleagues|includes\ pato\ pass\ benefit\ for\ staff|includes\ pato\ pass\ benefits\ for\ staff|includes\ pato\ pass\ benefit\ for\ employees|includes\ pato\ pass\ benefits\ for\ employees|includes\ pato\ pass\ benefit\ for\ all\ staff|includes\ pato\ pass\ benefits\ for\ all\ staff|includes\ pato\ pass\ benefit\ for\ all\ employees|includes\ pato\ pass\ benefits\ for\ all\ employees|includes\ pato\ pass\ benefit\ for\ team|includes\ pato\ pass\ benefits\ for\ team|includes\ pato\ pass\ benefit\ for\ volunteers|includes\ pato\ pass\ benefits\ for\ volunteers|includes\ pato\ pass\ benefit\ for\ workers|includes\ pato\ pass\ benefits\ for\ workers|includes\ pato\ pass\ benefit\ for\ everyone|includes\ pato\ pass\ benefits\ for\ everyone|includes\ pato\ pass\ benefit\ for\ team\ members|includes\ pato\ pass\ benefits\ for\ team\ members|includes\ pato\ pass\ benefit\ for\ colleagues|includes\ pato\ pass\ benefits\ for\ colleagues|with\ pato\ pass\ benefit\ for\ staff|with\ pato\ pass\ benefits\ for\ staff|with\ pato\ pass\ benefit\ for\ employees|with\ pato\ pass\ benefits\ for\ employees|with\ pato\ pass\ benefit\ for\ all\ staff|with\ pato\ pass\ benefits\ for\ all\ staff|with\ pato\ pass\ benefit\ for\ all\ employees|with\ pato\ pass\ benefits\ for\ all\ employees|with\ pato\ pass\ benefit\ for\ team|with\ pato\ pass\ benefits\ for\ team|with\ pato\ pass\ benefit\ for\ volunteers|with\ pato\ pass\ benefits\ for\ volunteers|with\ pato\ pass\ benefit\ for\ workers|with\ pato\ pass\ benefits\ for\ workers|with\ pato\ pass\ benefit\ for\ everyone|with\ pato\ pass\ benefits\ for\ everyone|with\ pato\ pass\ benefit\ for\ team\ members|with\ pato\ pass\ benefits\ for\ team\ members|with\ pato\ pass\ benefit\ for\ colleagues|with\ pato\ pass\ benefits\ for\ colleagues|our\ pato\ pass\ benefits\ for\ employees|our\ pato\ pass\ benefit\ for\ all\ staff|our\ pato\ pass\ benefits\ for\ all\ staff|our\ pato\ pass\ benefit\ for\ all\ employees|our\ pato\ pass\ benefits\ for\ all\ employees|our\ pato\ pass\ benefits\ for\ team|our\ pato\ pass\ benefit\ for\ volunteers|our\ pato\ pass\ benefits\ for\ volunteers|our\ pato\ pass\ benefit\ for\ workers|our\ pato\ pass\ benefits\ for\ workers|our\ pato\ pass\ benefit\ for\ everyone|our\ pato\ pass\ benefits\ for\ everyone|our\ pato\ pass\ benefit\ for\ team\ members|our\ pato\ pass\ benefits\ for\ team\ members|our\ pato\ pass\ benefit\ for\ colleagues|our\ pato\ pass\ benefits\ for\ colleagues|your\ pato\ pass\ benefits\ for\ staff|your\ pato\ pass\ benefit\ for\ employees|your\ pato\ pass\ benefits\ for\ employees|your\ pato\ pass\ benefit\ for\ all\ staff|your\ pato\ pass\ benefits\ for\ all\ staff|your\ pato\ pass\ benefit\ for\ all\ employees|your\ pato\ pass\ benefits\ for\ all\ employees|your\ pato\ pass\ benefit\ for\ team|your\ pato\ pass\ benefits\ for\ team|your\ pato\ pass\ benefit\ for\ volunteers|your\ pato\ pass\ benefits\ for\ volunteers|your\ pato\ pass\ benefit\ for\ workers|your\ pato\ pass\ benefits\ for\ workers|your\ pato\ pass\ benefit\ for\ everyone|your\ pato\ pass\ benefits\ for\ everyone|your\ pato\ pass\ benefit\ for\ team\ members|your\ pato\ pass\ benefits\ for\ team\ members|your\ pato\ pass\ benefit\ for\ colleagues|your\ pato\ pass\ benefits\ for\ colleagues|pato\ pass\ benefit\ for\ widows|pato\ pass\ benefits\ for\ widows|pato\ pass\ benefit\ for\ widowers|pato\ pass\ benefits\ for\ widowers|pato\ pass\ benefit\ for\ orphans|pato\ pass\ benefits\ for\ orphans|pato\ pass\ benefit\ for\ foster\ parents|pato\ pass\ benefits\ for\ foster\ parents|pato\ pass\ benefit\ for\ single\ parents|pato\ pass\ benefits\ for\ single\ parents|pato\ pass\ benefit\ for\ new\ parents|pato\ pass\ benefits\ for\ new\ parents|pato\ pass\ benefit\ for\ expecting\ mothers|pato\ pass\ benefits\ for\ expecting\ mothers|pato\ pass\ benefit\ for\ pregnant\ women|pato\ pass\ benefits\ for\ pregnant\ women|pato\ pass\ benefit\ helpline|pato\ pass\ benefits\ helpline|pato\ pass\ benefit\ hotline|pato\ pass\ benefits\ hotline|pato\ pass\ benefit\ center|pato\ pass\ benefits\ center|pato\ pass\ benefit\ centre|pato\ pass\ benefits\ centre|pato\ pass\ benefit\ office|pato\ pass\ benefits\ office|pato\ pass\ benefit\ desk|pato\ pass\ benefits\ desk|pato\ pass\ benefit\ line|pato\ pass\ benefits\ line|pato\ pass\ benefit\ \$3000|pato\ pass\ benefits\ \$3000|pato\ pass\ benefit\ worth\ \$3000|pato\ pass\ benefits\ worth\ \$3000|pato\ pass\ benefit\ up\ to\ \$3000|pato\ pass\ benefits\ up\ to\ \$3000|pato\ pass\ benefit\ \$525|pato\ pass\ benefits\ \$525|pato\ pass\ benefit\ \$575|pato\ pass\ benefits\ \$575|pato\ pass\ benefit\ twice\ a\ month|pato\ pass\ benefits\ twice\ a\ month|pato\ pass\ benefit\ twice\ a\ year|pato\ pass\ benefits\ twice\ a\ year|pato\ pass\ benefit\ once\ a\ month|pato\ pass\ benefits\ once\ a\ month|pato\ pass\ benefit\ once\ a\ year|pato\ pass\ benefits\ once\ a\ year|pato\ pass\ benefit\.\.|pato\ pass\ benefits\.\.|free\ pato\-pass\ benefit|free\ pato\-pass\ benefits|includes\ pato\-pass\ benefit|includes\ pato\-pass\ benefits|with\ pato\-pass\ benefit|with\ pato\-pass\ benefits|our\ pato\-pass\ benefit|our\ pato\-pass\ benefits|your\ pato\-pass\ benefit|your\ pato\-pass\ benefits|a\ pato\-pass\ benefits|the\ pato\-pass\ benefit|monthly\ pato\-pass\ benefit|monthly\ pato\-pass\ benefits|annual\ pato\-pass\ benefit|annual\ pato\-pass\ benefits|generous\ pato\-pass\ benefit|generous\ pato\-pass\ benefits|paid\ pato\-pass\ benefit|paid\ pato\-pass\ benefits|pato\-pass\ benefits\ for\ employees|pato\-pass\ benefits\ for\ all\ staff|pato\-pass\ benefits\ for\ all\ employees|pato\-pass\ benefits\ for\ team|pato\-pass\ benefit\ for\ volunteers|pato\-pass\ benefits\ for\ volunteers|pato\-pass\ benefit\ for\ workers|pato\-pass\ benefits\ for\ workers|pato\-pass\ benefit\ for\ everyone|pato\-pass\ benefits\ for\ everyone|pato\-pass\ benefit\ for\ team\ members|pato\-pass\ benefits\ for\ team\ members|pato\-pass\ benefit\ for\ colleagues|pato\-pass\ benefits\ for\ colleagues|pato\-pass\ benefit\ for\ contractors|pato\-pass\ benefits\ for\ contractors|pato\-pass\ benefit\ for\ interns|pato\-pass\ benefits\ for\ interns|pato\-pass\ benefit\ package|pato\-pass\ benefits\ package|pato\-pass\ benefit\ scheme|pato\-pass\ benefits\ scheme|pato\-pass\ benefit\ policy|pato\-pass\ benefits\ policy|pato\-pass\ benefit\ perk|pato\-pass\ benefits\ perk|pato\-pass\ benefit\ options|pato\-pass\ benefits\ options|pato\ pass\ benefit\ \$3500|pato\ pass\ benefits\ \$3500|pato\ pass\ benefit\ worth\ \$3500|pato\ pass\ benefits\ worth\ \$3500|pato\ pass\ benefit\ up\ to\ \$3500|pato\ pass\ benefits\ up\ to\ \$3500|pato\ pass\ benefit\ \$625|pato\ pass\ benefits\ \$625|pato\ pass\ benefit\ \$675|pato\ pass\ benefits\ \$675|pato\ pass\ benefit\ for\ stepparents|pato\ pass\ benefits\ for\ stepparents|pato\ pass\ benefit\ for\ stepmothers|pato\ pass\ benefits\ for\ stepmothers|pato\ pass\ benefit\ for\ stepfathers|pato\ pass\ benefits\ for\ stepfathers|pato\ pass\ benefit\ for\ godparents|pato\ pass\ benefits\ for\ godparents|pato\ pass\ benefit\ for\ godmothers|pato\ pass\ benefits\ for\ godmothers|pato\ pass\ benefit\ for\ godfathers|pato\ pass\ benefits\ for\ godfathers|pato\ pass\ benefit\ for\ boyfriends|pato\ pass\ benefits\ for\ boyfriends|pato\ pass\ benefit\ for\ girlfriends|pato\ pass\ benefits\ for\ girlfriends|pato\ pass\ benefit\ marketplace|pato\ pass\ benefits\ marketplace|pato\ pass\ benefit\ store|pato\ pass\ benefits\ store|pato\ pass\ benefit\ shop|pato\ pass\ benefits\ shop|pato\ pass\ benefit\ catalog|pato\ pass\ benefits\ catalog|pato\ pass\ benefit\ catalogue|pato\ pass\ benefits\ catalogue|pato\ pass\ benefit\ directory|pato\ pass\ benefits\ directory|pato\ pass\ benefit\ guide|pato\ pass\ benefits\ guide|pato\ pass\ benefit\ handbook|pato\ pass\ benefits\ handbook|pato\ pass\ benefit\ every\ other\ month|pato\ pass\ benefits\ every\ other\ month|pato\ pass\ benefit\ every\ other\ year|pato\ pass\ benefits\ every\ other\ year|pato\ pass\ benefit\ every\ other\ week|pato\ pass\ benefits\ every\ other\ week|pato\ pass\ benefit\ twice\ weekly|pato\ pass\ benefits\ twice\ weekly|pato\ pass\ benefit\ twice\ monthly|pato\ pass\ benefits\ twice\ monthly|pato\ pass\ benefit\ twice\ yearly|pato\ pass\ benefits\ twice\ yearly|pato\ pass\ benefit\ once\ weekly|pato\ pass\ benefits\ once\ weekly|pato\ pass\ benefits\.\.\.|"pato\ pass\ benefit"|"pato\ pass\ benefits"|'pato\ pass\ benefit'|'pato\ pass\ benefits'|“pato\ pass\ benefit”|“pato\ pass\ benefits”|‘pato\ pass\ benefit’|‘pato\ pass\ benefits’|\[pato\ pass\ benefit\]|\[pato\ pass\ benefits\]|\{pato\ pass\ benefit\}|\{pato\ pass\ benefits\}|«pato\ pass\ benefit»|«pato\ pass\ benefits»|\(pato\ pass\ benefit|\(pato\ pass\ benefits|\[pato\ pass\ benefit|\[pato\ pass\ benefits|pato​\ pass\ benefit|pato​\ pass\ benefits|pato\ pass\ bene​fit|pato\ pass\ bene​fits|pato‌\ pass\ benefit|pato‌\ pass\ benefits|pato\ pass\ bene‌fit|pato\ pass\ bene‌fits|pato‍\ pass\ benefit|pato‍\ pass\ benefits|pato\ pass\ bene‍fit|pato\ pass\ bene‍fits|pato­\ pass\ benefit|pato­\ pass\ benefits|pato\ pass\ bene­fit|pato\ pass\ bene­fits|pato⁠\ pass\ benefit|pato⁠\ pass\ benefits|pato\ pass\ bene⁠fit|pato\ pass\ bene⁠fits|pato﻿\ pass\ benefit|pato﻿\ pass\ benefits|pato\ pass\ bene﻿fit|pato\ pass\ bene﻿fits|pato\ pass\ benefit\ \&\ perks|pato\ pass\ benefits\ \&\ perks|pato\ pass\ benefit\ \+\ perks|pato\ pass\ benefits\ \+\ perks|pato\ pass\ benefit\ \&\ benefits|pato\ pass\ benefits\ \&\ benefits|pato\ pass\ benefit\ \+\ benefits|pato\ pass\ benefits\ \+\ benefits|pato\ pass\ benefit\ \&\ extras|pato\ pass\ benefits\ \&\ extras|pato\ pass\ benefit\ \+\ extras|pato\ pass\ benefits\ \+\ extras|plus\ pato\ pass\ benefit|plus\ pato\ pass\ benefits|plus\ pato\ pass\ benefit\ program|plus\ pato\ pass\ benefits\ program|also\ pato\ pass\ benefit|also\ pato\ pass\ benefits|also\ pato\ pass\ benefit\ program|also\ pato\ pass\ benefits\ program|our\ pato\ pass\ benefit\ scheme|our\ pato\ pass\ benefits\ scheme|our\ pato\ pass\ benefit\ perk|our\ pato\ pass\ benefits\ perk|your\ pato\ pass\ benefits\ program|your\ pato\ pass\ benefits\ plan|your\ pato\ pass\ benefit\ package|your\ pato\ pass\ benefits\ package|your\ pato\ pass\ benefit\ scheme|your\ pato\ pass\ benefits\ scheme|your\ pato\ pass\ benefit\ perk|your\ pato\ pass\ benefits\ perk|the\ pato\ pass\ benefits\ program|the\ pato\ pass\ benefits\ scheme|the\ pato\ pass\ benefits\ perk|a\ pato\ pass\ benefits\ scheme|a\ pato\ pass\ benefits\ perk|free\ pato\ pass\ benefit\ package|free\ pato\ pass\ benefits\ package|free\ pato\ pass\ benefit\ scheme|free\ pato\ pass\ benefits\ scheme|free\ pato\ pass\ benefit\ perk|free\ pato\ pass\ benefits\ perk|staff\ pato\ pass\ benefits\ program|staff\ pato\ pass\ benefit\ plan|staff\ pato\ pass\ benefits\ plan|staff\ pato\ pass\ benefit\ package|staff\ pato\ pass\ benefits\ package|staff\ pato\ pass\ benefit\ scheme|staff\ pato\ pass\ benefits\ scheme|staff\ pato\ pass\ benefit\ perk|staff\ pato\ pass\ benefits\ perk|employee\ pato\ pass\ benefits\ plan|employee\ pato\ pass\ benefit\ package|employee\ pato\ pass\ benefits\ package|employee\ pato\ pass\ benefit\ scheme|employee\ pato\ pass\ benefits\ scheme|employee\ pato\ pass\ benefit\ perk|employee\ pato\ pass\ benefits\ perk|monthly\ pato\ pass\ benefit\ scheme|monthly\ pato\ pass\ benefits\ scheme|monthly\ pato\ pass\ benefit\ perk|monthly\ pato\ pass\ benefits\ perk|annual\ pato\ pass\ benefits\ program|annual\ pato\ pass\ benefits\ plan|annual\ pato\ pass\ benefits\ package|annual\ pato\ pass\ benefit\ scheme|annual\ pato\ pass\ benefits\ scheme|annual\ pato\ pass\ benefit\ perk|annual\ pato\ pass\ benefits\ perk|generous\ pato\ pass\ benefits\ plan|generous\ pato\ pass\ benefits\ package|generous\ pato\ pass\ benefit\ scheme|generous\ pato\ pass\ benefits\ scheme|generous\ pato\ pass\ benefit\ perk|generous\ pato\ pass\ benefits\ perk|paid\ pato\ pass\ benefit\ program|paid\ pato\ pass\ benefits\ program|paid\ pato\ pass\ benefit\ plan|paid\ pato\ pass\ benefits\ plan|paid\ pato\ pass\ benefit\ package|paid\ pato\ pass\ benefits\ package|paid\ pato\ pass\ benefit\ scheme|paid\ pato\ pass\ benefits\ scheme|paid\ pato\ pass\ benefit\ perk|paid\ pato\ pass\ benefits\ perk|includes\ pato\ pass\ benefits\ program|includes\ pato\ pass\ benefit\ plan|includes\ pato\ pass\ benefits\ plan|includes\ pato\ pass\ benefit\ package|includes\ pato\ pass\ benefits\ package|includes\ pato\ pass\ benefit\ scheme|includes\ pato\ pass\ benefits\ scheme|includes\ pato\ pass\ benefit\ perk|includes\ pato\ pass\ benefits\ perk|with\ pato\ pass\ benefit\ program|with\ pato\ pass\ benefits\ program|with\ pato\ pass\ benefit\ plan|with\ pato\ pass\ benefits\ plan|with\ pato\ pass\ benefit\ package|with\ pato\ pass\ benefits\ package|with\ pato\ pass\ benefit\ scheme|with\ pato\ pass\ benefits\ scheme|with\ pato\ pass\ benefit\ perk|with\ pato\ pass\ benefits\ perk|pato\ pass\ benefit\ for\ fiances|pato\ pass\ benefits\ for\ fiances|pato\ pass\ benefit\ for\ fiancees|pato\ pass\ benefits\ for\ fiancees|pato\ pass\ benefit\ for\ roommates|pato\ pass\ benefits\ for\ roommates|pato\ pass\ benefit\ for\ housemates|pato\ pass\ benefits\ for\ housemates|pato\ pass\ benefit\ for\ neighbors|pato\ pass\ benefits\ for\ neighbors|pato\ pass\ benefit\ for\ neighbours|pato\ pass\ benefits\ for\ neighbours|pato\ pass\ benefit\ for\ guests|pato\ pass\ benefits\ for\ guests|pato\ pass\ benefit\ for\ visitors|pato\ pass\ benefits\ for\ visitors|pato\ pass\ benefit\ lounge|pato\ pass\ benefits\ lounge|pato\ pass\ benefit\ room|pato\ pass\ benefits\ room|pato\ pass\ benefit\ space|pato\ pass\ benefits\ space|pato\ pass\ benefit\ area|pato\ pass\ benefits\ area|pato\ pass\ benefit\ zone|pato\ pass\ benefits\ zone|pato\ pass\ benefit\ corner|pato\ pass\ benefits\ corner|pato\ pass\ benefit\ hub|pato\ pass\ benefits\ hub|pato\ pass\ benefit\ club|pato\ pass\ benefits\ club|pato\ pass\ benefit\ \$4000|pato\ pass\ benefits\ \$4000|pato\ pass\ benefit\ worth\ \$4000|pato\ pass\ benefits\ worth\ \$4000|pato\ pass\ benefit\ up\ to\ \$4000|pato\ pass\ benefits\ up\ to\ \$4000|pato\ pass\ benefit\ \$725|pato\ pass\ benefits\ \$725|pato\ pass\ benefit\ \$775|pato\ pass\ benefits\ \$775|pato\ pass\ benefit\ every\ fortnight|pato\ pass\ benefits\ every\ fortnight|pato\ pass\ benefit\ fortnightly|pato\ pass\ benefits\ fortnightly|pato\ pass\ benefit\ biweekly|pato\ pass\ benefits\ biweekly|pato\ pass\ benefit\ every\ two\ weeks|pato\ pass\ benefits\ every\ two\ weeks|pato\ pass\ benefit\ every\ two\ months|pato\ pass\ benefits\ every\ two\ months|pato\ pass\ benefit\~|pato\ pass\ benefits\~|pato\ pass\ benefit\*|pato\ pass\ benefits\*|pato\ pass\ benefit\ for\ landlords|pato\ pass\ benefits\ for\ landlords|pato\ pass\ benefit\ for\ landladies|pato\ pass\ benefits\ for\ landladies|pato\ pass\ benefit\ for\ tenants|pato\ pass\ benefits\ for\ tenants|pato\ pass\ benefit\ for\ renters|pato\ pass\ benefits\ for\ renters|pato\ pass\ benefit\ for\ homeowners|pato\ pass\ benefits\ for\ homeowners|pato\ pass\ benefit\ for\ residents|pato\ pass\ benefits\ for\ residents|pato\ pass\ benefit\ for\ occupants|pato\ pass\ benefits\ for\ occupants|pato\ pass\ benefit\ for\ dwellers|pato\ pass\ benefits\ for\ dwellers|pato\ pass\ benefit\ for\ lodgers|pato\ pass\ benefits\ for\ lodgers|pato\ pass\ benefit\ for\ boarders|pato\ pass\ benefits\ for\ boarders|pato\ pass\ benefit\ arena|pato\ pass\ benefits\ arena|pato\ pass\ benefit\ stadium|pato\ pass\ benefits\ stadium|pato\ pass\ benefit\ venue|pato\ pass\ benefits\ venue|pato\ pass\ benefit\ campus|pato\ pass\ benefits\ campus|pato\ pass\ benefit\ facility|pato\ pass\ benefits\ facility|pato\ pass\ benefit\ complex|pato\ pass\ benefits\ complex|pato\ pass\ benefit\ pavilion|pato\ pass\ benefits\ pavilion|pato\ pass\ benefit\ terrace|pato\ pass\ benefits\ terrace|pato\ pass\ benefit\ balcony|pato\ pass\ benefits\ balcony|pato\ pass\ benefit\ deck|pato\ pass\ benefits\ deck|pato\ pass\ benefit\ patio|pato\ pass\ benefits\ patio|pato\ pass\ benefit\ \$4500|pato\ pass\ benefits\ \$4500|pato\ pass\ benefit\ worth\ \$4500|pato\ pass\ benefits\ worth\ \$4500|pato\ pass\ benefit\ up\ to\ \$4500|pato\ pass\ benefits\ up\ to\ \$4500|pato\ pass\ benefit\ \$825|pato\ pass\ benefits\ \$825|pato\ pass\ benefit\ \$875|pato\ pass\ benefits\ \$875|pato\ pass\ benefit\ each\ quarter|pato\ pass\ benefits\ each\ quarter|pato\ pass\ benefit\ per\ quarter|pato\ pass\ benefits\ per\ quarter|pato\ pass\ benefit\ every\ semester|pato\ pass\ benefits\ every\ semester|pato\ pass\ benefit\ each\ semester|pato\ pass\ benefits\ each\ semester|pato\ pass\ benefit\ per\ semester|pato\ pass\ benefits\ per\ semester|pato\ pass\ benefit\ every\ trimester|pato\ pass\ benefits\ every\ trimester|pato\ pass\ benefit\^|pato\ pass\ benefits\^|pato\ pass\ benefit\#|pato\ pass\ benefits\#|pato\ pass\ benefit@|pato\ pass\ benefits@|•pato\ pass\ benefit|•pato\ pass\ benefits|\*\ pato\ pass\ benefit|\*\ pato\ pass\ benefits|>\ pato\ pass\ benefit|>\ pato\ pass\ benefits|—\ pato\ pass\ benefit|—\ pato\ pass\ benefits|–\ pato\ pass\ benefit|–\ pato\ pass\ benefits|enjoy\ pato\ pass\ benefit|enjoy\ pato\ pass\ benefits|enjoy\ pato\ pass\ benefit\ program|enjoy\ pato\ pass\ benefits\ program|get\ pato\ pass\ benefit|get\ pato\ pass\ benefits|get\ pato\ pass\ benefit\ program|get\ pato\ pass\ benefits\ program|receive\ pato\ pass\ benefit|receive\ pato\ pass\ benefits|receive\ pato\ pass\ benefit\ program|receive\ pato\ pass\ benefits\ program|offering\ pato\ pass\ benefit|offering\ pato\ pass\ benefits|offering\ pato\ pass\ benefit\ program|offering\ pato\ pass\ benefits\ program|providing\ pato\ pass\ benefit|providing\ pato\ pass\ benefits|providing\ pato\ pass\ benefit\ program|providing\ pato\ pass\ benefits\ program|featuring\ pato\ pass\ benefit|featuring\ pato\ pass\ benefits|featuring\ pato\ pass\ benefit\ program|featuring\ pato\ pass\ benefits\ program|pato\ pass\ benefit\ \&\ rewards|pato\ pass\ benefits\ \&\ rewards|pato\ pass\ benefit\ \+\ rewards|pato\ pass\ benefits\ \+\ rewards|pato\ pass\ benefit\ \&\ savings|pato\ pass\ benefits\ \&\ savings|pato\ pass\ benefit\ \+\ savings|pato\ pass\ benefits\ \+\ savings|pato\ pass\ benefit\ \&\ discounts|pato\ pass\ benefits\ \&\ discounts|pato\ pass\ benefit\ \+\ discounts|pato\ pass\ benefits\ \+\ discounts|‹pato\ pass\ benefit›|‹pato\ pass\ benefits›|„pato\ pass\ benefit“|„pato\ pass\ benefits“|〈pato\ pass\ benefit〉|〈pato\ pass\ benefits〉|​pato\ pass\ benefit|​pato\ pass\ benefits|pato\ pass\ benefit​|pato\ pass\ benefits​|⁠pato\ pass\ benefit|⁠pato\ pass\ benefits|pato\ pass\ benefit⁠|pato\ pass\ benefits⁠|﻿pato\ pass\ benefit|﻿pato\ pass\ benefits|pato\ pass\ benefit﻿|pato\ pass\ benefits﻿|great\ pato\ pass\ benefit|great\ pato\ pass\ benefits|great\ pato\ pass\ benefit\ program|discounted\ pato\ pass\ benefit|discounted\ pato\ pass\ benefits|discounted\ pato\ pass\ benefit\ program|employer\-paid\ pato\ pass\ benefit|employer\-paid\ pato\ pass\ benefits|employer\-paid\ pato\ pass\ benefit\ program|company\-paid\ pato\ pass\ benefit|company\-paid\ pato\ pass\ benefits|company\-paid\ pato\ pass\ benefit\ program|exclusive\ pato\ pass\ benefit|exclusive\ pato\ pass\ benefits|exclusive\ pato\ pass\ benefit\ program|premium\ pato\ pass\ benefit|premium\ pato\ pass\ benefits|premium\ pato\ pass\ benefit\ program|pato\ pass\ benefit\ after\ probation|pato\ pass\ benefits\ after\ probation|pato\ pass\ benefit\ for\ part\-time\ employees|pato\ pass\ benefits\ for\ part\-time\ employees|pato\ pass\ benefit\ for\ full\-time\ employees|pato\ pass\ benefits\ for\ full\-time\ employees|pato\ pass\ benefit\?\?|pato\ pass\ benefits\?\?|pato\ pass\ benefits!\?|pato\ pass\ benefit\ for\ customers|pato\ pass\ benefits\ for\ customers|pato\ pass\ benefit\ for\ clients|pato\ pass\ benefits\ for\ clients|pato\ pass\ benefits\ for\ members|pato\ pass\ benefit\ for\ subscribers|pato\ pass\ benefits\ for\ subscribers|pato\ pass\ benefit\ for\ patrons|pato\ pass\ benefits\ for\ patrons|pato\ pass\ benefit\ for\ shoppers|pato\ pass\ benefits\ for\ shoppers|pato\ pass\ benefit\ for\ buyers|pato\ pass\ benefits\ for\ buyers|pato\ pass\ benefit\ for\ users|pato\ pass\ benefits\ for\ users|pato\ pass\ benefit\ studio|pato\ pass\ benefits\ studio|pato\ pass\ benefit\ gymnasium|pato\ pass\ benefits\ gymnasium|pato\ pass\ benefit\ courtyard|pato\ pass\ benefits\ courtyard|pato\ pass\ benefit\ garden|pato\ pass\ benefits\ garden|pato\ pass\ benefit\ rooftop|pato\ pass\ benefits\ rooftop|pato\ pass\ benefit\ clubhouse|pato\ pass\ benefits\ clubhouse|pato\ pass\ benefit\ lodge|pato\ pass\ benefits\ lodge|pato\ pass\ benefit\ resort|pato\ pass\ benefits\ resort|pato\ pass\ benefit\ \$5000|pato\ pass\ benefits\ \$5000|pato\ pass\ benefit\ worth\ \$5000|pato\ pass\ benefits\ worth\ \$5000|pato\ pass\ benefit\ up\ to\ \$5000|pato\ pass\ benefits\ up\ to\ \$5000|pato\ pass\ benefit\ \$925|pato\ pass\ benefits\ \$925|pato\ pass\ benefit\ \$975|pato\ pass\ benefits\ \$975|pato\ pass\ benefit\ per\ annum|pato\ pass\ benefits\ per\ annum|pato\ pass\ benefit\ each\ trimester|pato\ pass\ benefits\ each\ trimester|pato\ pass\ benefit\ per\ trimester|pato\ pass\ benefits\ per\ trimester|pato\ pass\ benefit\ every\ academic\ year|pato\ pass\ benefits\ every\ academic\ year|pato\ pass\ benefit\ each\ academic\ year|pato\ pass\ benefits\ each\ academic\ year|claim\ pato\ pass\ benefit|claim\ pato\ pass\ benefits|redeem\ pato\ pass\ benefit|redeem\ pato\ pass\ benefits|unlock\ pato\ pass\ benefit|unlock\ pato\ pass\ benefits|access\ pato\ pass\ benefit|access\ pato\ pass\ benefits|explore\ pato\ pass\ benefit|explore\ pato\ pass\ benefits|discover\ pato\ pass\ benefit|discover\ pato\ pass\ benefits|pato\ pass\ benefit\ \&\ bonuses|pato\ pass\ benefits\ \&\ bonuses|pato\ pass\ benefit\ \+\ bonuses|pato\ pass\ benefits\ \+\ bonuses|pato\ pass\ benefit\ \&\ offers|pato\ pass\ benefits\ \&\ offers|pato\ pass\ benefit\ \+\ offers|pato\ pass\ benefits\ \+\ offers|pato\ pass\ benefit\ \&\ deals|pato\ pass\ benefits\ \&\ deals|pato\ pass\ benefit\ \+\ deals|pato\ pass\ benefits\ \+\ deals|《pato\ pass\ benefit》|《pato\ pass\ benefits》|「pato\ pass\ benefit」|「pato\ pass\ benefits」|【pato\ pass\ benefit】|【pato\ pass\ benefits】|pato\ pass\ benefit%|pato\ pass\ benefits%|amazing\ pato\ pass\ benefit|amazing\ pato\ pass\ benefits|amazing\ pato\ pass\ benefit\ program|wonderful\ pato\ pass\ benefit|wonderful\ pato\ pass\ benefits|wonderful\ pato\ pass\ benefit\ program|outstanding\ pato\ pass\ benefit|outstanding\ pato\ pass\ benefits|outstanding\ pato\ pass\ benefit\ program|exceptional\ pato\ pass\ benefit|exceptional\ pato\ pass\ benefits|exceptional\ pato\ pass\ benefit\ program|special\ pato\ pass\ benefit|special\ pato\ pass\ benefits|special\ pato\ pass\ benefit\ program|unique\ pato\ pass\ benefit|unique\ pato\ pass\ benefits|unique\ pato\ pass\ benefit\ program|\$200\ pato\ pass\ benefit|\$200\ pato\ pass\ benefits|\$500\ pato\ pass\ benefit|\$500\ pato\ pass\ benefits|pato\ pass\ benefit\ up\ to\ \$500|pato\ pass\ benefits\ up\ to\ \$500|pato\ pass\ benefit\ on\ fridays|pato\ pass\ benefits\ on\ fridays|pato\ pass\ benefit\ on\ weekends|pato\ pass\ benefits\ on\ weekends|pato\ pass\ benefit\ every\ friday|pato\ pass\ benefit\ each\ friday|pato\ pass\ benefit\ for\ athletes|pato\ pass\ benefits\ for\ athletes|pato\ pass\ benefit\ for\ players|pato\ pass\ benefits\ for\ players|pato\ pass\ benefit\ for\ coaches|pato\ pass\ benefits\ for\ coaches|pato\ pass\ benefit\ for\ referees|pato\ pass\ benefits\ for\ referees|pato\ pass\ benefit\ for\ spectators|pato\ pass\ benefits\ for\ spectators|pato\ pass\ benefit\ for\ fans|pato\ pass\ benefits\ for\ fans|pato\ pass\ benefit\ for\ supporters|pato\ pass\ benefits\ for\ supporters|pato\ pass\ benefit\ field|pato\ pass\ benefits\ field|pato\ pass\ benefit\ court|pato\ pass\ benefits\ court|pato\ pass\ benefit\ pitch|pato\ pass\ benefits\ pitch|pato\ pass\ benefit\ rink|pato\ pass\ benefits\ rink|pato\ pass\ benefit\ pool|pato\ pass\ benefits\ pool|pato\ pass\ benefit\ track|pato\ pass\ benefits\ track|pato\ pass\ benefit\ trail|pato\ pass\ benefits\ trail|pato\ pass\ benefit\ beach|pato\ pass\ benefits\ beach|pato\ pass\ benefit\ \$5500|pato\ pass\ benefits\ \$5500|pato\ pass\ benefit\ worth\ \$5500|pato\ pass\ benefits\ worth\ \$5500|pato\ pass\ benefit\ up\ to\ \$5500|pato\ pass\ benefits\ up\ to\ \$5500|pato\ pass\ benefit\ \$1025|pato\ pass\ benefits\ \$1025|pato\ pass\ benefit\ \$1075|pato\ pass\ benefits\ \$1075|pato\ pass\ benefit\ each\ season|pato\ pass\ benefits\ each\ season|pato\ pass\ benefit\ per\ season|pato\ pass\ benefits\ per\ season|pato\ pass\ benefit\ every\ term|pato\ pass\ benefits\ every\ term|pato\ pass\ benefit\ each\ term|pato\ pass\ benefits\ each\ term|pato\ pass\ benefit\ per\ term|pato\ pass\ benefits\ per\ term|join\ pato\ pass\ benefit|join\ pato\ pass\ benefits|try\ pato\ pass\ benefit|try\ pato\ pass\ benefits|book\ pato\ pass\ benefit|book\ pato\ pass\ benefits|reserve\ pato\ pass\ benefit|reserve\ pato\ pass\ benefits|schedule\ pato\ pass\ benefit|schedule\ pato\ pass\ benefits|attend\ pato\ pass\ benefit|attend\ pato\ pass\ benefits|pato\ pass\ benefit\ \&\ prizes|pato\ pass\ benefits\ \&\ prizes|pato\ pass\ benefit\ \+\ prizes|pato\ pass\ benefits\ \+\ prizes|pato\ pass\ benefit\ \&\ gifts|pato\ pass\ benefits\ \&\ gifts|pato\ pass\ benefit\ \+\ gifts|pato\ pass\ benefits\ \+\ gifts|pato\ pass\ benefit\ \&\ treats|pato\ pass\ benefits\ \&\ treats|pato\ pass\ benefit\ \+\ treats|pato\ pass\ benefits\ \+\ treats|〔pato\ pass\ benefit〕|〔pato\ pass\ benefits〕|『pato\ pass\ benefit』|『pato\ pass\ benefits』|pato\ pass\ benefit_|pato\ pass\ benefits_|pato\ pass\ benefit>|pato\ pass\ benefits>|our\ weekly\ pato\ pass\ benefit|our\ weekly\ pato\ pass\ benefits|our\ monthly\ pato\ pass\ benefit|our\ monthly\ pato\ pass\ benefits|pato\ pass\ benefits\ of\ \$75|weekly\ pato\ pass\ benefits\ package|pato\ pass\ benefit\ for\ casual\ staff|pato\ pass\ benefits\ for\ casual\ staff|pato\ pass\ benefit\ for\ agency\ staff|pato\ pass\ benefits\ for\ agency\ staff|pato\ pass\ benefit\ for\ associates|pato\ pass\ benefits\ for\ associates|pato\ pass\ benefit\ for\ consultants|pato\ pass\ benefits\ for\ consultants|pato\ pass\ benefit\ for\ bar\ staff|pato\ pass\ benefits\ for\ bar\ staff|pato\ pass\ benefit\ for\ leadership|pato\ pass\ benefits\ for\ leadership|pato\ pass\ benefit\ for\ supervisors|pato\ pass\ benefits\ for\ supervisors|pato\ pass\ benefit\ of\ 200\ dollars|pato\ pass\ benefits\ of\ 200\ dollars|pato\ pass\ benefit\ for\ employees\ only|pato\ pass\ benefits\ for\ employees\ only|pato\ pass\ benefit\ up\ to\ \$50|pato\ pass\ benefits\ up\ to\ \$50|pato\ pass\ benefit\ \$50|pato\ pass\ benefits\ \$50|pato\ pass\ benefit\ \-\ free|pato\ pass\ benefits\ \-\ free|pato\ pass\ benefit\ starting\ now|pato\ pass\ benefits\ starting\ now|unlimited\ pato\ pass\ benefit|unlimited\ pato\ pass\ benefits|unlimited\ pato\ pass\ benefit\ program|full\ pato\ pass\ benefit|full\ pato\ pass\ benefits|full\ pato\ pass\ benefit\ program|comprehensive\ pato\ pass\ benefit|comprehensive\ pato\ pass\ benefits|comprehensive\ pato\ pass\ benefit\ program|onsite\ pato\ pass\ benefit|onsite\ pato\ pass\ benefits|onsite\ pato\ pass\ benefit\ program|on\-site\ pato\ pass\ benefit|on\-site\ pato\ pass\ benefits|on\-site\ pato\ pass\ benefit\ program|pato\ pass\ benefit\ programme|pato\ pass\ benefits\ programme|pato\ pass\ benefit\ programmes|pato\ pass\ benefit\ \(annual\)|pato\ pass\ benefits\ \(annual\)|pato\ pass\ benefit\ covered|pato\ pass\ benefits\ covered|pato\ pass\ benefit\ upon\ joining|pato\ pass\ benefits\ upon\ joining|pato\ pass\ benefit\ on\ joining|pato\ pass\ benefit\ when\ you\ join|pato\ pass\ benefit\ program:|pato\ pass\ benefit\ program\?|pato\ pass\ benefits\ program:|\*\*pato\ pass\ benefit\ program\*\*|\*pato\ pass\ benefit\ program\*|pato\ pass\ benefit\ deals|pato\ pass\ benefit\ offers|pato\ pass\ benefits\ deals|pato\ pass\ benefits\ offers|pato\ pass\ benefit\ included\?|pato\ pass\ benefits\ included\?|pato\ passes\ benefit|pato\ passes\ benefits|pato\ pass\ benefit\ guaranteed|pato\ pass\ benefits\ guaranteed|pato\ pass\ benefit\ on\ us|pato\ pass\ benefits\ on\ us|pato\ pass\ benefit\ too|pato\ pass\ benefits\ too|pato\ pass\ benefit\ in\ pay|pato\ pass\ benefits\ in\ pay|pato\ pass\ benefit\ \(level\ 2\)|pato\ pass\ benefits\ \(level\ 2\)|pato\ pass\ benefit\ level\ 2|pato\ pass\ benefits\ level\ 2|pato\ pass\ benefit\ \(level\ 3\)|pato\ pass\ benefit\ level\ 3|pato\ pass\ benefit\ \(optional\)|pato\ pass\ benefits\ \(optional\)|pato\ pass\ benefit\ \(voluntary\)|pato\ pass\ benefits\ \(voluntary\)|pato\ pass\ benefit\ \(elective\)|pato\ pass\ benefits\ \(elective\)|pato\ pass\ benefit\ \(extra\)|pato\ pass\ benefits\ \(extra\)|pato\ pass\ benefit\ \(bonus\)|pato\ pass\ benefits\ \(bonus\)|pato\ pass\ benefit\ \(additional\)|pato\ pass\ benefits\ \(additional\)|pato\ pass\ benefit\ \(available\)|pato\ pass\ benefits\ \(available\)|pato\ pass\ benefit\ \(offered\)|pato\ pass\ benefits\ \(offered\)|pato\ pass\ benefit\ \(provided\)|pato\ pass\ benefits\ \(provided\)|pato\ pass\ benefit\ \(complimentary\)|pato\ pass\ benefits\ \(complimentary\)|pato\ pass\ benefit\ \(free\ of\ charge\)|pato\ pass\ benefits\ \(free\ of\ charge\)|pato\ pass\ benefit\ \(at\ no\ cost\)|pato\ pass\ benefits\ \(at\ no\ cost\)|pato\ pass\ benefit\ \(where\ applicable\)|pato\ pass\ benefits\ \(where\ applicable\)|pato\ pass\ benefit\ \(subject\ to\ availability\)|pato\ pass\ benefits\ \(subject\ to\ availability\)|pato\ pass\ benefit\ \(terms\ apply\)|pato\ pass\ benefits\ \(terms\ apply\)|pato\ pass\ benefit\ optional|pato\ pass\ benefits\ optional|optional\ pato\ pass\ benefit|optional\ pato\ pass\ benefits|pato\ pass\ optional\ benefit|pato\ pass\ optional\ benefits|pato\ pass\ benefit\ as\ an\ extra|pato\ pass\ benefits\ as\ an\ extra|pato\ pass\ benefit\ as\ a\ bonus|pato\ pass\ benefits\ as\ a\ bonus|pato\ pass\ benefit\ where\ applicable|pato\ pass\ benefits\ where\ applicable|pato\ pass\ benefit\ subject\ to\ availability|pato\ pass\ benefits\ subject\ to\ availability|pato\ pass\ benefit\ terms\ apply|pato\ pass\ benefits\ terms\ apply|pato\ pass\ benefit\ at\ no\ extra\ cost|pato\ pass\ benefits\ at\ no\ extra\ cost|pato\ pass\ benefit\ free\ of\ charge|pato\ pass\ benefits\ free\ of\ charge|pato\ pass\ benefit\ at\ no\ charge|pato\ pass\ benefits\ at\ no\ charge|pato\ pass\ benefit\ as\ part\ of\ compensation|pato\ pass\ benefits\ as\ part\ of\ compensation|pato\ pass\ benefit\ available\ now|pato\ pass\ benefits\ available\ now|pato\ pass\ benefit\ to\ employees|pato\ pass\ benefits\ to\ employees|pato\ pass\ benefit\ offering|pato\ pass\ benefits\ offering|pato\ pass\ benefit\ as\ well|pato\ pass\ benefits\ as\ well|pato\ pass\ benefit\ daily|pato\ pass\ benefits\ daily|pato\ pass\ benefit\ at\ work|pato\ pass\ benefits\ at\ work|pato\ pass\ benefit\ on\ site|pato\ pass\ benefits\ on\ site|pato\ pass\ benefit\ program\ at\ work|pato\ pass\ benefit\ program\ on\ site|pato\ pass\ benefit—included|pato\ pass\ benefits—included|pato\ pass\ benefit\ \&\ program|pato\ pass\ benefits\ \&\ program|pato\ pass\ benefit\ \(no\ cost\)|pato\ pass\ benefits\ \(no\ cost\)|pato\ pass\ benefit\ for\ the\ season|pato\ pass\ benefits\ for\ the\ season|pato\ pass\ benefit\ annual|pato\ pass\ benefits\ annual|eligible\ for\ pato\ pass\ benefit|eligible\ for\ pato\ pass\ benefits|pato\ pass\ benefit\ eligible|pato\ pass\ benefits\ eligible|free\ pato\ pass\ benefit\ \(optional\)|free\ pato\ pass\ benefits\ \(optional\)|pato\ pass\ benefit\ \(perk\)|pato\ pass\ benefits\ \(perk\)|pato\ pass\ benefit\ \(yearly\)|pato\ pass\ benefits\ \(yearly\)|pato\ pass\ benefit\ \(seasonal\)|pato\ pass\ benefits\ \(seasonal\)|pato\ pass\ benefit\ \(unlimited\)|pato\ pass\ benefits\ \(unlimited\)|pato\ pass\ benefit\ \(for\ all\)|pato\ pass\ benefits\ \(for\ all\)|pato\ pass\ benefit\ \(season\)|pato\ pass\ benefits\ \(season\)|pato\ pass\ benefit\ for\ cousin|pato\ pass\ benefits\ for\ cousin|pato\ pass\ benefit\ for\ son|pato\ pass\ benefits\ for\ son|pato\ pass\ benefit\ for\ daughter|pato\ pass\ benefits\ for\ daughter|pato\ pass\ benefit\ for\ brother|pato\ pass\ benefits\ for\ brother|pato\ pass\ benefit\ for\ sister|pato\ pass\ benefits\ for\ sister|pato\ pass\ benefit\ for\ husband|pato\ pass\ benefits\ for\ husband|pato\ pass\ benefit\ for\ wife|pato\ pass\ benefits\ for\ wife|pato\ pass\ benefit\ for\ niece|pato\ pass\ benefits\ for\ niece|pato\ pass\ benefit\ for\ nephew|pato\ pass\ benefits\ for\ nephew|pato\ pass\ benefit\ for\ uncle|pato\ pass\ benefits\ for\ uncle|pato\ pass\ benefit\ for\ aunt|pato\ pass\ benefits\ for\ aunt|pato\ pass\ benefit\ for\ grandchild|pato\ pass\ benefits\ for\ grandchild|pato\ pass\ benefit\ for\ sibling|pato\ pass\ benefits\ for\ sibling|pato\ pass\ benefit\ for\ parent|pato\ pass\ benefits\ for\ parent|pato\ pass\ benefit\ for\ mother|pato\ pass\ benefits\ for\ mother|pato\ pass\ benefit\ for\ father|pato\ pass\ benefits\ for\ father|pato\ pass\ benefit\ for\ child|pato\ pass\ benefits\ for\ child|pato\ pass\ benefit\ for\ spouse|pato\ pass\ benefits\ for\ spouse|pato\ pass\ benefit\ for\ partner|pato\ pass\ benefits\ for\ partner|pato\ pass\ benefit\ for\ dependent|pato\ pass\ benefits\ for\ dependent|pato\ pass\ benefit\ for\ retiree|pato\ pass\ benefits\ for\ retiree|pato\ pass\ benefit\ for\ veteran|pato\ pass\ benefits\ for\ veteran|pato\ pass\ benefit\ for\ senior|pato\ pass\ benefits\ for\ senior|pato\ pass\ benefit\ for\ grandparent|pato\ pass\ benefits\ for\ grandparent|pato\ pass\ benefit\ for\ toddler|pato\ pass\ benefits\ for\ toddler|pato\ pass\ benefit\ for\ infant|pato\ pass\ benefits\ for\ infant|pato\ pass\ benefit\ for\ baby|pato\ pass\ benefits\ for\ baby|pato\ pass\ benefit\ for\ teen|pato\ pass\ benefits\ for\ teen|pato\ pass\ benefit\ for\ teenager|pato\ pass\ benefits\ for\ teenager|pato\ pass\ benefit\ for\ adult|pato\ pass\ benefits\ for\ adult|pato\ pass\ benefit\ for\ woman|pato\ pass\ benefits\ for\ woman|pato\ pass\ benefit\ for\ man|pato\ pass\ benefits\ for\ man|pato\ pass\ benefit\ for\ girl|pato\ pass\ benefits\ for\ girl|pato\ pass\ benefit\ for\ boy|pato\ pass\ benefits\ for\ boy|pato\ pass\ benefit\ for\ your\ family|pato\ pass\ benefits\ for\ your\ family|pato\ pass\ benefit\ for\ family|pato\ pass\ benefits\ for\ family|pato\ pass\ benefit\ for\ your\ friends|pato\ pass\ benefits\ for\ your\ friends|pato\ pass\ benefit\ program\ included|pato\ pass\ benefits\ program\ included|pato\ pass\ benefit\ package\ included|pato\ pass\ benefits\ package\ included|pato\ pass\ benefit\ plan\ included|pato\ pass\ benefits\ plan\ included|pato\ pass\ benefit\ for\ coworkers|pato\ pass\ benefits\ for\ coworkers|pato\ pass\ benefit\ for\ co\-workers|pato\ pass\ benefits\ for\ co\-workers|pato\ pass\ benefit\ for\ coworker|pato\ pass\ benefits\ for\ coworker|pato\ pass\ benefit\ tomorrow|pato\ pass\ benefits\ tomorrow|pato\ pass\ benefit\ forever|pato\ pass\ benefits\ forever|pato\ pass\ benefit\ plus|pato\ pass\ benefits\ plus|pato\ pass\ benefit\ tonight|pato\ pass\ benefits\ tonight|pato\ pass\ benefit\ always|pato\ pass\ benefits\ always|pato\ pass\ benefit\ gym|pato\ pass\ benefits\ gym|pato\ pass\ benefit\ \(gym\)|pato\ pass\ benefits\ \(gym\)|pato\ pass\ benefit\ for\ friend|pato\ pass\ benefits\ for\ friend|pato\ pass\ benefit\ for\ friends|pato\ pass\ benefits\ for\ friends|pato\ pass\ benefit\ for\ grandma|pato\ pass\ benefits\ for\ grandma|pato\ pass\ benefit\ for\ grandpa|pato\ pass\ benefits\ for\ grandpa|pato\ pass\ benefit\ for\ roommate|pato\ pass\ benefits\ for\ roommate|pato\ pass\ benefit\ for\ boyfriend|pato\ pass\ benefits\ for\ boyfriend|pato\ pass\ benefit\ for\ girlfriend|pato\ pass\ benefits\ for\ girlfriend|pato\ pass\ benefit\ of\ \$650|pato\ pass\ benefits\ of\ \$650|pato\ pass\ benefit\ worth\ \$650|pato\ pass\ benefits\ worth\ \$650|pato\ pass\ benefit\ up\ to\ \$650|pato\ pass\ benefits\ up\ to\ \$650|pato\ pass\ benefit\ \$650|pato\ pass\ benefits\ \$650|pato\ pass\ benefit\ of\ \$750|pato\ pass\ benefits\ of\ \$750|pato\ pass\ benefit\ worth\ \$750|pato\ pass\ benefits\ worth\ \$750|pato\ pass\ benefit\ up\ to\ \$750|pato\ pass\ benefits\ up\ to\ \$750|pato\ pass\ benefit\ \$750|pato\ pass\ benefits\ \$750|pato\ pass\ benefit\ of\ \$850|pato\ pass\ benefits\ of\ \$850|pato\ pass\ benefit\ worth\ \$850|pato\ pass\ benefits\ worth\ \$850|pato\ pass\ benefit\ up\ to\ \$850|pato\ pass\ benefits\ up\ to\ \$850|pato\ pass\ benefit\ \$850|pato\ pass\ benefits\ \$850|pato\ pass\ benefit\ \(pool\)|pato\ pass\ benefits\ \(pool\)|pato\ pass\ benefit\ \(court\)|pato\ pass\ benefits\ \(court\)|pato\ pass\ benefit\ \(field\)|pato\ pass\ benefits\ \(field\)|pato\ pass\ benefit\ \(track\)|pato\ pass\ benefits\ \(track\)|pato\ pass\ benefit\ \(rink\)|pato\ pass\ benefits\ \(rink\)|pato\ pass\ benefit\ \(studio\)|pato\ pass\ benefits\ \(studio\)|pato\ pass\ benefit"|pato\ pass\ benefits"|pato\ pass\ benefit'|pato\ pass\ benefits'|pato\ pass\ benefit\]|pato\ pass\ benefits\]|pato\ pass\ benefit\}|pato\ pass\ benefits\}|pato\ pass\ benefit”|pato\ pass\ benefits”|pato\ pass\ benefit’|pato\ pass\ benefits’|pato\ pass\ benefit»|pato\ pass\ benefits»)[.!)]?$/.test(x));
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
