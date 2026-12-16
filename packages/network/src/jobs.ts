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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pagode\ credit\ benefit|pagode\ credit\ benefit\ program|pagode\ credit\ provided\ benefit|pagode\ credit\ allowance\ benefit|pagode\ credit\ stipend\ benefit|pagode\ credit\ coverage\ benefit|pagode\ credit\ perk\ benefit\ program|pagode\ credit\ access\ benefit\ program|pagode\ credit\ benefit\ provided|employee\ pagode\ credit\ benefit|pagode\ credit\ benefit\ program\ provided|pagode\ credit\ benefits|pagode\ credit\ benefit\ included|pagode\ credit\ benefit\ package|includes\ pagode\ credit\ benefit|free\ pagode\ credit\ benefit|pagode\ credit\ benefit\-program|pagode\-credit\ benefit\-program|pagode\ credit\ benefit\ plan|pagode\ credit\ benefit\ offered|pagode\ credit\ benefits\ program|pagode\ credit\-benefit|pagode\-credit\ benefit|pagode\-credit\-benefit|pagode\ credit\-benefit\ program|pagode\ credit\ benefits\ package|employee\ pagode\ credit\ benefits|pagode\ credit\ benefits\ included|pagode\-credit\ benefits|pagode\ credit\ benefits\ plan|pagode\ credit\ benefits\ offered|includes\ pagode\ credit\ benefits|free\ pagode\ credit\ benefits|a\ pagode\ credit\ benefit|the\ pagode\ credit\ benefit|\(pagode\ credit\ benefit\)|pagode\ credit\ benefit\?|pagode\ credit\ benefit:|pagode\ credit\ benefits\ program\ provided|pagode–credit\ benefit|a\ pagode\ credit\ benefits|the\ pagode\ credit\ benefits|free\ pagode\ credit\ benefits\ program|includes\ pagode\ credit\ benefit\ program|free\ pagode\ credit\ benefit\ program|pagode\ credit\ benefit\ available|pagode\ credit\ benefits\ available|employee\ pagode\ credit\ benefits\ program|our\ pagode\ credit\ benefit|with\ pagode\ credit\ benefit|pagode\ credit–benefit|pagode\ credit\ benefit\ for\ employees|pagode\ credit\ benefits\ for\ employees|pagode\ credit\ benefit\ for\ all\ employees|pagode\ credit\ benefits\ for\ all\ employees|pagode\ credit\ benefit\ for\ staff|pagode\ credit\ benefits\ for\ staff|pagode\ credit\ benefit\ for\ all\ staff|pagode\ credit\ benefits\ for\ all\ staff|pagode—credit\ benefit|pagode\ credit—benefit|pagode—credit\ benefits|pagode\ credit—benefits|pagode–credit\ benefits|pagode\ credit–benefits|pagode\ credit\-benefits|pagode\-credit\-benefits|pagode\ credit\-benefits\ program|pagode\-credit\ benefits\ program|pagode\-credit\ benefit\ program|pagode\-credit\ benefit\ plan|pagode\-credit\ benefits\ plan|pagode\ credit\ benefit\ programs|pagode\ credit\ benefits\ programs|pagode\ credit\ benefits\-program|pagode–credit\ benefit\ program|pagode—credit\ benefit\ program|a\ pagode\ credit\ benefit\ program|the\ pagode\ credit\ benefit\ program|a\ pagode\ credit\ benefits\ program|pagode–credit–benefit|pagode–credit–benefits|pagode—credit—benefit|pagode\ credit\ benefit\ for\ team|pagode\ credit\ benefits\ for\ team|pagode\ credit\ benefit\ for\ the\ team|pagode\ credit\ benefits\ for\ the\ team|including\ pagode\ credit\ benefit|including\ pagode\ credit\ benefits|includes\ a\ pagode\ credit\ benefit|includes\ the\ pagode\ credit\ benefit|including\ a\ pagode\ credit\ benefit|including\ the\ pagode\ credit\ benefit|your\ pagode\ credit\ benefit|pagode\ credit\ benefit\ packages|pagode\ credit\ benefit\ plans|pagode\ credit\ benefits\ packages|pagode\ credit\ benefits\ plans|pagode\ credit\ benefit\ for\ everyone|pagode\ credit\ benefits\ for\ everyone|pagode\ credit\ benefit\ for\ members|pagode\ credit\ benefit\ for\ workers|pagode—credit—benefits|pagode\ credit\ benefit\ for\ team\ members|pagode\ credit\ benefits\ for\ team\ members|pagode\ credit\ benefit\ for\ colleagues|pagode\ credit\ benefits\ for\ colleagues|pagode\ credit\ benefit\ for\ teammates|pagode\ credit\ benefits\ for\ teammates|pagode\ credit\ benefits\ for\ workers|pagode\ credit\ benefit\ for\ all\ workers|pagode\ credit\ benefit\ for\ personnel|pagode\ credit\ benefits\ for\ personnel|pagode\ credit\ benefits\ for\ all\ workers|pagode\ credit\ benefit\ for\ all\ colleagues|pagode\ credit\ benefit\ for\ all\ teammates|pagode\ credit\ benefits\ for\ all\ teammates|pagode\ credit\ benefit\ for\ all\ personnel|pagode\ credit\ benefits\ for\ all\ personnel|pagode\ credit\ benefits\ for\ all\ members|pagode\ credit\ benefit\ for\ all\ members|pagode\ credit\ benefit\ program\ for\ employees|pagode\ credit\ benefits\ program\ for\ employees|pagode\ credit\ benefit\ plan\ for\ staff|pagode\ credit\ benefits\ plan\ for\ staff|pagode\ credit\ benefit\ program\ for\ staff|pagode\ credit\ benefit\ plan\ for\ employees|pagode\ credit\ benefits\ program\ for\ staff|pagode\ credit\ benefits\ plan\ for\ employees|pagode\ credit\ benefit\ for\ our\ staff|pagode\ credit\ benefits\ for\ our\ staff|pagode\ credit\ benefit\ for\ our\ team|pagode\ credit\ benefits\ for\ our\ team|pagode\ credit\ benefit\ for\ our\ employees|employee\ pagode\ credit\ benefit\ program|employee\ pagode\ credit\ benefit\ plan|employees\ pagode\ credit\ benefit\ program|staff\ pagode\ credit\ benefit\ program|monthly\ pagode\ credit\ benefit|monthly\ pagode\ credit\ benefits|monthly\ pagode\ credit\ benefit\ program|monthly\ pagode\ credit\ benefits\ program|monthly\ pagode\ credit\ benefit\ plan|monthly\ pagode\ credit\ benefits\ plan|free\ pagode\ credit\ benefit\ plan|free\ pagode\ credit\ benefits\ plan|pagode\ credit\ benefit\ plan\ provided|pagode\ credit\ benefits\ plan\ provided|pagode\ credit\ benefit\ package\ provided|our\ pagode\ credit\ benefits|pagode\-credit\ benefit\ for\ staff|pagode\-credit\ benefits\ for\ staff|pagode\-credit\ benefit\ for\ employees|pagode\-credit\ benefit\ for\ team|pagode\-credit\ benefit\ for\ all\ employees|pagode\-credit\ benefit\ for\ all\ staff|pagode\ credit\ benefit\ for\ contractors|pagode\ credit\ benefits\ for\ contractors|pagode\ credit\ benefit\ scheme|pagode\ credit\ benefits\ scheme|a\ pagode\-credit\-benefit|a\ pagode\-credit\ benefit|a\ pagode\ credit\-benefit|the\ pagode\-credit\-benefit|the\ pagode\-credit\ benefits|the\ pagode\ credit\-benefits|the\ pagode\-credit\-benefits|pagode\-credit\ benefits\ programs|pagode\-credit\-benefits\ programs|pagode\ credit\-benefits\ programs|annual\ pagode\ credit\ benefit|annual\ pagode\ credit\ benefits|annual\ pagode\ credit\ benefit\ program|annual\ pagode\ credit\ benefit\ plan|pagode\ credit\ benefit\ for\ interns|pagode\ credit\ benefits\ for\ interns|pagode\ credit\ benefit\ program\ for\ interns|generous\ pagode\ credit\ benefit|generous\ pagode\ credit\ benefits|pagode\ credit\ benefit\ for\ you|pagode\ credit\ benefits\ for\ you|with\ a\ pagode\ credit\ benefit|with\ a\ pagode\ credit\ benefits|pagode\ credit\ benefit\ program\ for\ team|pagode\ credit\ benefits\ program\ for\ team|pagode\ credit\ benefit\ plan\ for\ team|pagode\ credit\ benefits\ plan\ for\ team|pagode\ credit\ benefit\ program\ for\ the\ team|pagode\ credit\ benefit\ plan\ for\ the\ team|pagode\ credit\ benefit\ program\ for\ our\ team|pagode\ credit\ benefit\ plan\ for\ our\ team|pagode\ credit\ benefit\ package\ for\ team|pagode\ credit\ benefits\ package\ for\ team|pagode\ credit\ benefit\ programs\ for\ team|pagode\ credit\ benefit\ plans\ for\ team|pagode\ credit\ benefit\ for\ new\ hires|pagode\ credit\ benefits\ for\ new\ hires|pagode\ credit\ benefit\ program\ for\ new\ hires|quarterly\ pagode\ credit\ benefit|quarterly\ pagode\ credit\ benefits|quarterly\ pagode\ credit\ benefit\ program|quarterly\ pagode\ credit\ benefit\ plan|pagode\ credits\ benefit|pagode\ credits\ benefits|pagode\ credit\ benefit\ monthly|pagode\ credit\ benefits\ monthly|wellness\ pagode\ credit\ benefit|pagode\ credit\ benefit\.\.\.|pagode\ credit\ benefit\ program\ for\ all\ employees|pagode\ credit\ benefit\ plan\ for\ all\ staff|pagode\ credit\ benefit\ package\ for\ employees|pagode\ credit\ benefit\ program\ for\ contractors|pagode\ credit\ benefit\ scheme\ for\ employees|pagode\ credit\ benefit\ for\ all\ team\ members|pagode\ credit\ benefit\ available\ for\ employees|pagode\ credit\ benefit\ included\ for\ staff|pagode\ credit\ benefit\ stipend|pagode\ credit\ benefit\ of\ \$100|pagode\ credit\ benefits\ program\ for\ all\ employees|pagode\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ pagode\ credit\ benefit|free\ monthly\ pagode\ credit\ benefits|monthly\ free\ pagode\ credit\ benefit|free\ weekly\ pagode\ credit\ benefit|free\ annual\ pagode\ credit\ benefit|free\ quarterly\ pagode\ credit\ benefit|weekly\ pagode\ credit\ benefit|weekly\ pagode\ credit\ benefits|daily\ pagode\ credit\ benefit|daily\ pagode\ credit\ benefits|generous\ pagode\ credit\ benefit\ program|generous\ pagode\ credit\ benefits\ program|generous\ pagode\ credit\ benefit\ plan|generous\ pagode\ credit\ benefit\ package|monthly\ pagode\ credit\ benefit\ package|monthly\ pagode\ credit\ benefits\ package|annual\ pagode\ credit\ benefit\ package|quarterly\ pagode\ credit\ benefit\ package|weekly\ pagode\ credit\ benefit\ package|monthly\ pagode\ credit\ stipend\ benefit|pagode\ credit\ benefit\ entitlement|pagode\ credit\ benefits\ entitlement|pagode\ credit\ benefit\ offer|pagode\ credit\ benefits\ offer|pagode\ credit\ benefit\ perk|pagode\ credit\ benefits\ perk|pagode\ credit\ benefit\ available\ for\ staff|pagode\ credit\ benefit\ \(included\)|pagode\ credit\ benefits\ \(included\)|free\ pagode\ credit\ benefit\ for\ staff|free\ pagode\ credit\ benefits\ for\ staff|free\ pagode\ credit\ benefit\ for\ employees|free\ pagode\ credit\ benefits\ for\ employees|free\ pagode\ credit\ benefit\ for\ team|free\ pagode\ credit\ benefit\ for\ all\ staff|free\ pagode\ credit\ benefit\ for\ our\ staff|free\ pagode\ credit\ benefit\ for\ our\ team|our\ pagode\ credit\ benefit\ program|our\ pagode\ credit\ benefits\ program|our\ pagode\ credit\ benefit\ plan|our\ pagode\ credit\ benefits\ plan|our\ pagode\ credit\ benefit\ package|our\ pagode\ credit\ benefits\ package|your\ pagode\ credit\ benefit\ program|your\ pagode\ credit\ benefit\ plan|pagode\ credit\ benefit\ for\ remote\ staff|pagode\ credit\ benefits\ for\ remote\ staff|pagode\ credit\ benefit\ for\ remote\ employees|pagode\ credit\ benefits\ for\ remote\ employees|pagode\ credit\ benefit\ for\ remote\ team|pagode\ credit\ benefit\ for\ remote\ workers|pagode\ credit\ benefit\ for\ remote\ team\ members|remote\ pagode\ credit\ benefit|remote\ pagode\ credit\ benefits|remote\ pagode\ credit\ benefit\ program|pagode\ credit\ benefit\ for\ hybrid\ staff|pagode\ credit\ benefit\ for\ hybrid\ employees|hybrid\ pagode\ credit\ benefit|pagode\ credit\ benefit\ for\ on\-site\ staff|staff\ pagode\ credit\ benefit|staff\ pagode\ credit\ benefits|pagode\ credit\ benefit\ schemes|pagode\ credit\ benefits\ schemes|pagode\ credit\ benefit\ of\ \$50|pagode\ credit\ benefits\ of\ \$50|pagode\ credit\ benefit\ of\ \$25|pagode\ credit\ benefit\ of\ \$200|monthly\ free\ pagode\ credit\ benefits|free\ monthly\ pagode\ credit\ benefit\ program|with\ pagode\ credit\ benefits|with\ the\ pagode\ credit\ benefit|with\ the\ pagode\ credit\ benefits|our\ pagode\ credit\ benefit\ for\ staff|our\ pagode\ credit\ benefits\ for\ staff|our\ pagode\ credit\ benefit\ for\ employees|our\ pagode\ credit\ benefit\ for\ team|your\ pagode\ credit\ benefit\ for\ staff|pagode\ credit\ benefits\ provided|pagode\ credit\ benefit\ provided\ for\ staff|weekly\ pagode\ credit\ benefit\ program|weekly\ pagode\ credit\ benefits\ program|weekly\ pagode\ credit\ benefit\ plan|daily\ pagode\ credit\ benefit\ program|pagode\ credit\ benefit\ for\ part\-timers|pagode\ credit\ benefits\ for\ part\-timers|pagode\ credit\ benefit\ for\ part\-time\ staff|pagode\ credit\ benefit\ for\ full\-time\ staff|complimentary\ pagode\ credit\ benefit|complimentary\ pagode\ credit\ benefits|pagode\ credit\ benefit\ for\ vendors|pagode\ credit\ benefits\ for\ vendors|pagode\ credit\ benefit\ onsite|pagode\ credit\ benefits\ onsite|pagode\ credit\ benefit\ on\-site|pagode\ credit\ benefit\ for\ seasonal\ staff|pagode\ credit\ benefits\ for\ seasonal\ staff|pagode\ credit\ benefit\ for\ temporary\ staff|pagode\ credit\ benefits\ for\ temporary\ staff|pagode\ credit\ benefit\ for\ contract\ staff|pagode\ credit\ benefits\ for\ contract\ staff|pagode\ credit\ benefits\ for\ on\-site\ staff|pagode\ credit\ benefits\ for\ on\-site\ employees|pagode\ credit\ benefits\ for\ hybrid\ staff|pagode\ credit\ benefits\ for\ hybrid\ employees|pagode\ credit\ benefit\ for\ hybrid\ team|pagode\ credit\ benefits\ for\ hybrid\ team|pagode\ credit\ benefits\ for\ remote\ workers|pagode\ credit\ benefit\ for\ on\-site\ team|pagode\ credit\ benefits\ for\ on\-site\ team|pagode\ credit\ benefit\ for\ on\-site\ workers|pagode\ credit\ benefits\ for\ on\-site\ workers|pagode\ credit\ benefit\ included\ for\ everyone|pagode\ credit\ benefits\ included\ for\ everyone|pagode\ credit\ benefit\ \(free\)|pagode\ credit\ benefits\ \(free\)|pagode\ credit\ benefit\ for\ seasonal\ employees|pagode\ credit\ benefit\ for\ temporary\ employees|seasonal\ pagode\ credit\ benefit|temporary\ pagode\ credit\ benefit|pagode\ credit\ benefit\ for\ seasonal\ workers|pagode\ credit\ benefits\ for\ seasonal\ workers|pagode\ credit\ benefit\ for\ contract\ workers|pagode\ credit\ benefits\ for\ contract\ workers|pagode\ credit\ benefit\ for\ hybrid\ workers|pagode\ credit\ benefits\ for\ hybrid\ workers|pagode\ credit\ benefit\ options|pagode\ credit\ benefits\ options|pagode\ credit\ benefit\ option|pagode\ credit\ benefit\ for\ volunteers|pagode\ credit\ benefits\ for\ volunteers|pagode\ credit\ benefits\?|pagode\ credit\ benefits:|pagode\ credit\ benefits\.|pagode\ credit\ benefits!|pagode\ credit\ benefits\)|pagode\ credit\ benefit\ included\ for\ all|employees\ pagode\ credit\ benefit|employees\ pagode\ credit\ benefits|a\ pagode\ credit\ benefit\ for\ employees|a\ pagode\ credit\ benefit\ for\ staff|the\ pagode\ credit\ benefit\ for\ employees|the\ pagode\ credit\ benefit\ for\ staff|pagode\ credit\ benefit\ for\ the\ whole\ team|pagode\ credit\ benefits\ for\ the\ whole\ team|pagode\ credit\ benefit\ for\ everybody|pagode\ credit\ benefits\ for\ everybody|paid\ pagode\ credit\ benefit|paid\ pagode\ credit\ benefits|pagode\ credit\ benefit\ reimbursement|pagode\ credit\ benefits\ reimbursement|pagode\ credit\ benefit\ for\ new\ staff|pagode\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ pagode\ credit\ benefit|includes\ generous\ pagode\ credit\ benefit|pagode\ credit\ benefit\ for\ new\ employees|pagode\ credit\ benefits\ for\ new\ employees|pagode\ credit\ benefit\ for\ all|pagode\ credit\ benefits\ for\ all|pagode\ credit\ benefit\ for\ the\ staff|pagode\ credit\ benefits\ for\ the\ staff|pagode\ credit\ benefit\ for\ the\ employees|pagode\ credit\ benefits\ for\ the\ employees|pagode\ credit\ benefit\ for\ people|pagode\ credit\ benefits\ for\ people|pagode\ credit\ benefit\ for\ the\ office|pagode\ credit\ benefits\ for\ the\ office|offers\ pagode\ credit\ benefit|offers\ pagode\ credit\ benefits|pagode\ credit\ benefit\ at\ no\ cost|pagode\ credit\ benefits\ at\ no\ cost|pagode\ credit\ benefit\ annually|pagode\ credit\ benefits\ annually|pagode\ credit\ benefit\ yearly|pagode\ credit\ benefits\ yearly|pagode\ credit\ benefit\ for\ staff\ members|pagode\ credit\ benefits\ for\ staff\ members|pagode\ credit\ benefit\ of\ \$75|pagode\ credit\ benefit\ of\ \$150|pagode\ credit\ benefit\ of\ \$1000|yearly\ pagode\ credit\ benefit|yearly\ pagode\ credit\ benefits|we\ offer\ a\ pagode\ credit\ benefit|we\ offer\ pagode\ credit\ benefit|pagode\ credit\ benefit\ applies|pagode\ credit\ benefits\ apply|pagode\ credit\ benefit\ eligibility|pagode\ credit\ benefits\ eligibility|pagode\ credit\ benefit\ for\ freelancers|pagode\ credit\ benefits\ for\ freelancers|pagode\ credit\ benefit\ for\ gig\ workers|pagode\ credit\ benefit\ for\ shift\ workers|pagode\ credit\ benefit\ for\ night\ staff|pagode\ credit\ benefit\ for\ weekend\ staff|pagode\ credit\ benefit\ for\ hourly\ staff|pagode\ credit\ benefit\ for\ managers|pagode\ credit\ benefit\ for\ directors|pagode\ credit\ benefit\ for\ drivers|pagode\ credit\ benefit\ for\ nurses|pagode\ credit\ benefit\ for\ trainees|pagode\ credit\ benefit\ for\ part\-time\ workers|pagode\ credit\ benefits\ for\ part\-time\ workers|pagode\ credit\ benefit\ for\ full\-time\ workers|pagode\ credit\ benefits\ for\ full\-time\ workers|pagode\ credit\ benefit\ for\ our\ contractors|pagode\ credit\ benefits\ for\ our\ contractors|pagode\ credit\ benefit\ of\ \$250|pagode\ credit\ benefit\ of\ \$300|pagode\ credit\ benefit\ worth\ \$100|pagode\ credit\ benefit\ worth\ \$500|pagode\ credit\ benefit\ up\ to\ \$100|pagode\ credit\ benefits\ up\ to\ \$100|pagode\ credit\ benefit\ \(monthly\)|pagode\ credit\ benefits\ \(monthly\)|pagode\ credit\ benefit\ \(remote\)|pagode\ credit\ benefit\ \(for\ employees\)|pagode\ credit\ benefit\ subsidy|pagode\ credit\ benefit\ discount|pagode\ credit\ benefit\ voucher|subsidized\ pagode\ credit\ benefit|subsidized\ pagode\ credit\ benefits|company\ pagode\ credit\ benefit|company\ pagode\ credit\ benefits|pagode\ credit\ benefit\ –\ program|pagode\ credit\ benefit\ –\ included|pagode\ credit\ benefit!!|pagode\ credit\ benefits!!|pagode\ credit\ benefit!\?|pagode\ credit\ benefit\ for\ students|pagode\ credit\ benefits\ for\ students|pagode\ credit\ benefit\ for\ learners|pagode\ credit\ benefits\ for\ learners|pagode\ credit\ benefit\ for\ pupils|pagode\ credit\ benefit\ for\ teachers|pagode\ credit\ benefit\ for\ parents|pagode\ credit\ benefit\ for\ graduates|pagode\ credit\ benefit\ for\ alumni|pagode\ credit\ benefit\ for\ a\ student|student\ pagode\ credit\ benefit|student\ pagode\ credit\ benefits|pagode\ credit\ benefit\ credit|pagode\ credit\ benefits\ credit|pagode\ credit\ benefit\ credits|pagode\ credit\ benefit\ worth\ \$250|pagode\ credit\ benefits\ worth\ \$250|pagode\ credit\ benefit\ worth\ \$50|pagode\ credit\ benefit\ worth\ \$200|pagode\ credit\ benefit\ worth\ \$75|pagode\ credit\ benefit\ worth\ \$150|pagode\ credit\ benefit\ of\ \$500|pagode\ credit\ benefits\ of\ \$500|pagode\ credit\ benefit\ up\ to\ \$250|pagode\ credit\ benefits\ up\ to\ \$250|pagode\ credit\ benefit\ allowance|pagode\ credit\ benefits\ allowance|pagode\ credit\ benefit\ cashback|pagode\ credit\ benefit\ rebate|pagode\ credit\ benefit\ refund|pagode\ credit\ benefit\-programs|pagode\ credit\ benefits\-programs|pagode\ credit\ benefit\-plans|pagode\ credit\ benefit\-packages|pagode\ credit\ benefit–program|pagode\ credit\ benefit–programs|pagode\ credit\ benefit–plan|pagode\ credit\ benefit–plans|pagode\ credit\ benefit–package|pagode\ credit\ benefit–packages|pagode\ credit\ benefits–program|pagode\ credit\ benefits–programs|pagode\ credit\ benefit—program|pagode\ credit\ benefit—programs|pagode\ credit\ benefit—plan|pagode\ credit\ benefit—package|pagode\ credit\ benefit\ \(staff\)|pagode\ credit\ benefits\ \(staff\)|pagode\ credit\ benefit\ \(employees\)|pagode\ credit\ benefit\ \(team\)|pagode\ credit\ benefit\ \(all\ staff\)|pagode\ credit\ benefit\ \(everyone\)|pagode\ credit\ benefit\ \(for\ staff\)|no\ pagode\ credit\ benefit|no\ pagode\ credit\ benefits|pagode\ credit\ benefit\ policy|pagode\ credit\ benefits\ policy|pagode\ credit\ benefit\ policies|pagode\ credit\ benefits–plan|pagode\ credit\ benefits–plans|pagode\ credit\ benefits–package|pagode\ credit\ benefits–packages|pagode\ credit\ benefits—program|pagode\ credit\ benefits—programs|pagode\ credit\ benefits—plan|pagode\ credit\ benefits—plans|pagode\ credit\ benefits—package|pagode\ credit\ benefits—packages|pagode\ credit\ benefit—plans|pagode\ credit\ benefit—packages|pagode\ credit\ benefit\-perk|pagode\ credit\ benefit\-perks|pagode\ credit\ benefits\-perk|pagode\ credit\ benefit\-scheme|pagode\ credit\ benefit\-schemes|pagode\ credit\ benefit\-option|pagode\ credit\ benefit\-options|pagode\ credit\ benefit\-policy|pagode\ credit\ benefit\-policies|pagode\ credit\ benefit\-entitlement|pagode\ credit\ benefit\-reimbursement|pagode\ credit\ benefit\-stipend|pagode\ credit\ benefit\-allowance|a\ pagode\ credit\ benefit\ plan|a\ pagode\ credit\ benefit\ plans|a\ pagode\ credit\ benefit\ package|a\ pagode\ credit\ benefit\ packages|a\ pagode\ credit\ benefits\ plan|a\ pagode\ credit\ benefits\ package|a\ pagode\ credit\ benefit\ perk|a\ pagode\ credit\ benefit\ scheme|a\ pagode\ credit\ benefit\ policy|the\ pagode\ credit\ benefit\ plan|the\ pagode\ credit\ benefit\ package|the\ pagode\ credit\ benefits\ plan|the\ pagode\ credit\ benefits\ package|the\ pagode\ credit\ benefit\ perk|the\ pagode\ credit\ benefit\ scheme|pagode\ credit\ benefit\ today|pagode\ credit\ benefits\ today|pagode\ credit\ benefit\ now|pagode\ credit\ benefits\ now|pagode\ credit\ benefit\ plan\ today|pagode\ credit\ benefit\ program\ today|pagode\ credit\ benefit\ of\ \$400|pagode\ credit\ benefits\ of\ \$400|pagode\ credit\ benefit\ worth\ \$400|pagode\ credit\ benefits\ worth\ \$400|pagode\ credit\ benefit\ up\ to\ \$400|pagode\ credit\ benefits\ up\ to\ \$400|pagode\ credit\ benefit\ of\ \$600|pagode\ credit\ benefits\ of\ \$600|pagode\ credit\ benefit\ worth\ \$600|pagode\ credit\ benefits\ worth\ \$600|pagode\ credit\ benefit\ up\ to\ \$600|pagode\ credit\ benefits\ up\ to\ \$600|pagode\ credit\ benefit\ of\ \$800|pagode\ credit\ benefits\ of\ \$800|pagode\ credit\ benefit\ worth\ \$800|pagode\ credit\ benefits\ worth\ \$800|pagode\ credit\ benefit\ up\ to\ \$800|pagode\ credit\ benefits\ up\ to\ \$800|pagode\ credit\ benefit\ for\ dads|pagode\ credit\ benefits\ for\ dads|pagode\ credit\ benefit\ for\ fathers|pagode\ credit\ benefits\ for\ fathers|pagode\ credit\ benefits\ for\ parents|pagode\ credit\ benefit\ for\ crew|pagode\ credit\ benefits\ for\ crew|pagode\ credit\ benefit\ for\ aides|pagode\ credit\ benefits\ for\ aides|pagode\ credit\ benefit\ for\ temps|pagode\ credit\ benefits\ for\ temps|pagode\ credit\ benefit\ for\ helpers|pagode\ credit\ benefits\ for\ helpers|pagode\ credit\ benefit\ for\ apprentices|pagode\ credit\ benefits\ for\ apprentices|pagode\ credit\ benefit\ for\ applicants|pagode\ credit\ benefits\ for\ applicants|pagode\ credit\ benefit\ for\ candidates|pagode\ credit\ benefits\ for\ candidates|pagode\ credit\ benefit\ for\ executives|pagode\ credit\ benefits\ for\ executives|pagode\ credit\ benefit\ bonus|pagode\ credit\ benefits\ bonus|pagode\ credit\ benefit\ grant|pagode\ credit\ benefits\ grant|pagode\ credit\ benefit\ points|pagode\ credit\ benefits\ points|pagode\ credit\ benefit\ reward|pagode\ credit\ benefits\ reward|pagode\ credit\ benefit\ coverage|pagode\ credit\ benefits\ coverage|pagode\ credit\ benefit\ fund|pagode\ credit\ benefits\ fund|pagode\ credit\ benefit\ support|pagode\ credit\ benefits\ support|additional\ pagode\ credit\ benefit|additional\ pagode\ credit\ benefits|extra\ pagode\ credit\ benefit|extra\ pagode\ credit\ benefits|pagode\ credit\ benefit\ \$400|pagode\ credit\ benefits\ \$400|pagode\ credit\ benefit\ \$600|pagode\ credit\ benefits\ \$600|pagode\ credit\ benefit\ \$800|pagode\ credit\ benefits\ \$800|pagode\ credit\ benefit\ \$900|pagode\ credit\ benefits\ \$900|pagode\ credit\ benefit\ of\ \$900|pagode\ credit\ benefits\ of\ \$900|pagode\ credit\ benefit\ worth\ \$900|pagode\ credit\ benefits\ worth\ \$900|pagode\ credit\ benefit\ up\ to\ \$900|pagode\ credit\ benefits\ up\ to\ \$900|pagode\ credit\ benefit\ for\ moms|pagode\ credit\ benefits\ for\ moms|pagode\ credit\ benefit\ for\ mothers|pagode\ credit\ benefits\ for\ mothers|pagode\ credit\ benefit\ for\ kids|pagode\ credit\ benefits\ for\ kids|pagode\ credit\ benefit\ for\ children|pagode\ credit\ benefits\ for\ children|pagode\ credit\ benefit\ for\ seniors|pagode\ credit\ benefits\ for\ seniors|pagode\ credit\ benefit\ for\ retirees|pagode\ credit\ benefits\ for\ retirees|pagode\ credit\ benefit\ for\ veterans|pagode\ credit\ benefits\ for\ veterans|pagode\ credit\ benefit\ for\ spouses|pagode\ credit\ benefits\ for\ spouses|pagode\ credit\ benefit\ for\ partners|pagode\ credit\ benefits\ for\ partners|pagode\ credit\ benefit\ for\ families|pagode\ credit\ benefits\ for\ families|pagode\ credit\ benefit\ for\ dependents|pagode\ credit\ benefits\ for\ dependents|pagode\ credit\ benefit\ card|pagode\ credit\ benefits\ card|pagode\ credit\ benefit\ pass|pagode\ credit\ benefits\ pass|pagode\ credit\ benefit\ access|pagode\ credit\ benefits\ access|pagode\ credit\ benefit\ entry|pagode\ credit\ benefits\ entry|pagode\ credit\ benefit\ \$1000|pagode\ credit\ benefits\ \$1000|pagode\ credit\ benefit\ worth\ \$1000|pagode\ credit\ benefits\ worth\ \$1000|pagode\ credit\ benefit\ up\ to\ \$1000|pagode\ credit\ benefits\ up\ to\ \$1000|pagode\ credit\ benefit\ \$125|pagode\ credit\ benefits\ \$125|pagode\ credit\ benefit\ \$175|pagode\ credit\ benefits\ \$175|pagode\ credit\ benefit\ for\ grandparents|pagode\ credit\ benefits\ for\ grandparents|pagode\ credit\ benefit\ for\ toddlers|pagode\ credit\ benefits\ for\ toddlers|pagode\ credit\ benefit\ for\ infants|pagode\ credit\ benefits\ for\ infants|pagode\ credit\ benefit\ for\ babies|pagode\ credit\ benefits\ for\ babies|pagode\ credit\ benefit\ for\ teens|pagode\ credit\ benefits\ for\ teens|pagode\ credit\ benefit\ for\ teenagers|pagode\ credit\ benefits\ for\ teenagers|pagode\ credit\ benefit\ for\ adults|pagode\ credit\ benefits\ for\ adults|pagode\ credit\ benefit\ for\ women|pagode\ credit\ benefits\ for\ women|pagode\ credit\ benefit\ for\ men|pagode\ credit\ benefits\ for\ men|pagode\ credit\ benefit\ for\ girls|pagode\ credit\ benefits\ for\ girls|pagode\ credit\ benefit\ for\ boys|pagode\ credit\ benefits\ for\ boys|pagode\ credit\ benefit\ ticket|pagode\ credit\ benefits\ ticket|pagode\ credit\ benefits\ voucher|pagode\ credit\ benefit\ membership|pagode\ credit\ benefits\ membership|pagode\ credit\ benefit\ subscription|pagode\ credit\ benefits\ subscription|pagode\ credit\ benefit\ \$1500|pagode\ credit\ benefits\ \$1500|pagode\ credit\ benefit\ worth\ \$1500|pagode\ credit\ benefits\ worth\ \$1500|pagode\ credit\ benefit\ up\ to\ \$1500|pagode\ credit\ benefits\ up\ to\ \$1500|pagode\ credit\ benefit\ \$225|pagode\ credit\ benefits\ \$225|pagode\ credit\ benefit\ \$275|pagode\ credit\ benefits\ \$275|pagode\ credit\ benefit\ is\ included|pagode\ credit\ benefits\ are\ included|pagode\ credit\ benefit\ is\ provided|pagode\ credit\ benefits\ are\ provided|pagode\ credit\ benefit\ \-\ included|pagode\ credit\ benefits\ \-\ included|pagode\ credit\ benefit\ \-\ provided|pagode\ credit\ benefits\ \-\ provided|a\ monthly\ pagode\ credit\ benefit|a\ monthly\ pagode\ credit\ benefits|the\ monthly\ pagode\ credit\ benefit|pagode\ credit\ benefit\ per\ month|pagode\ credit\ benefits\ per\ month|pagode\ credit\ benefit\ per\ year|pagode\ credit\ benefits\ per\ year|pagode\ credit\ benefit\ \(worth\ \$100\)|pagode\ credit\ benefits\ \(worth\ \$100\)|pagode\ credit\ benefit\ \&\ more|pagode\ credit\ benefits\ \&\ more|pagode\ credit\ benefit\ from\ day\ one|pagode\ credit\ benefits\ from\ day\ one|pagode\ credit\ benefit\ for\ every\ employee|pagode\ credit\ benefits\ for\ every\ employee|pagode\ credit\ benefit\ for\ each\ employee|pagode\ credit\ benefits\ for\ each\ employee|pagode\ credit\ benefit\ for\ every\ worker|pagode\ credit\ benefits\ for\ every\ worker|pagode\ credit\ benefit\ for\ each\ worker|pagode\ credit\ benefits\ for\ each\ worker|pagode\ credit\ benefit\ for\ employee|pagode\ credit\ benefits\ for\ employee|pagode\ credit\ benefit\ for\ worker|pagode\ credit\ benefits\ for\ worker|pagode\ credit\ benefit\ for\ all\ the\ staff|pagode\ credit\ benefits\ for\ all\ the\ staff|pagode\ credit\ benefit\ for\ all\ the\ employees|pagode\ credit\ benefits\ for\ all\ the\ employees|pagode\ credit\ benefit\ perks|pagode\ credit\ benefits\ perks|pagode\ credit\ benefit\ weekly|pagode\ credit\ benefits\ weekly|pagode\ credit\ benefit\ \$700|pagode\ credit\ benefits\ \$700|pagode\ credit\ benefit\ \$500|pagode\ credit\ benefits\ \$500|pagode\ credit\ benefit\ worth\ \$950|pagode\ credit\ benefits\ worth\ \$950|pagode\ credit\ benefit\ worth\ \$700|pagode\ credit\ benefits\ worth\ \$700|pagode\ credit\ benefit\ up\ to\ \$700|pagode\ credit\ benefits\ up\ to\ \$700|pagode\ credit\ benefit\ for\ sons|pagode\ credit\ benefits\ for\ sons|pagode\ credit\ benefit\ for\ daughters|pagode\ credit\ benefits\ for\ daughters|pagode\ credit\ benefit\ for\ siblings|pagode\ credit\ benefits\ for\ siblings|pagode\ credit\ benefit\ for\ brothers|pagode\ credit\ benefits\ for\ brothers|pagode\ credit\ benefit\ for\ sisters|pagode\ credit\ benefits\ for\ sisters|pagode\ credit\ benefit\ for\ husbands|pagode\ credit\ benefits\ for\ husbands|pagode\ credit\ benefit\ for\ wives|pagode\ credit\ benefits\ for\ wives|pagode\ credit\ benefit\ for\ grandchildren|pagode\ credit\ benefits\ for\ grandchildren|pagode\ credit\ benefit\ for\ nieces|pagode\ credit\ benefits\ for\ nieces|pagode\ credit\ benefit\ for\ nephews|pagode\ credit\ benefits\ for\ nephews|pagode\ credit\ benefit\ for\ uncles|pagode\ credit\ benefits\ for\ uncles|pagode\ credit\ benefit\ for\ aunts|pagode\ credit\ benefits\ for\ aunts|pagode\ credit\ benefit\ for\ cousins|pagode\ credit\ benefits\ for\ cousins|pagode\ credit\ benefit\ wallet|pagode\ credit\ benefits\ wallet|pagode\ credit\ benefit\ gift|pagode\ credit\ benefits\ gift|pagode\ credit\ benefit\ coupon|pagode\ credit\ benefits\ coupon|pagode\ credit\ benefit\ deal|pagode\ credit\ benefits\ deal|pagode\ credit\ benefit\ credit\ card|pagode\ credit\ benefits\ credit\ card|pagode\ credit\ benefit\ gift\ card|pagode\ credit\ benefits\ gift\ card|pagode\ credit\ benefit\ \$2000|pagode\ credit\ benefits\ \$2000|pagode\ credit\ benefit\ worth\ \$2000|pagode\ credit\ benefits\ worth\ \$2000|pagode\ credit\ benefit\ up\ to\ \$2000|pagode\ credit\ benefits\ up\ to\ \$2000|pagode\ credit\ benefit\ \$325|pagode\ credit\ benefits\ \$325|pagode\ credit\ benefit\ \$375|pagode\ credit\ benefits\ \$375|pagode\ credit\ benefit…|pagode\ credit\ benefits…|pagode\ credit\ benefit\ …|pagode\ credit\ benefits\ …|pagode\ credit\ benefit\-|pagode\ credit\ benefits\-|pagode\ credit\ benefit\ \-|pagode\ credit\ benefits\ \-|pagode\ credit\ benefit–|pagode\ credit\ benefits–|pagode\ credit\ benefit—|pagode\ credit\ benefits—|pagode\ credit\ benefit\ wallet\ for\ employees|pagode\ credit\ benefits\ wallet\ for\ employees|pagode\ credit\ benefit\ wallet\ for\ staff|pagode\ credit\ benefits\ wallet\ for\ staff|pagode\ credit\ benefit\ for\ in\-laws|pagode\ credit\ benefits\ for\ in\-laws|pagode\ credit\ benefit\ for\ stepchildren|pagode\ credit\ benefits\ for\ stepchildren|pagode\ credit\ benefit\ for\ stepkids|pagode\ credit\ benefits\ for\ stepkids|pagode\ credit\ benefit\ for\ foster\ children|pagode\ credit\ benefits\ for\ foster\ children|pagode\ credit\ benefit\ for\ adopted\ children|pagode\ credit\ benefits\ for\ adopted\ children|pagode\ credit\ benefit\ for\ godchildren|pagode\ credit\ benefits\ for\ godchildren|pagode\ credit\ benefit\ for\ grandsons|pagode\ credit\ benefits\ for\ grandsons|pagode\ credit\ benefit\ for\ granddaughters|pagode\ credit\ benefits\ for\ granddaughters|pagode\ credit\ benefit\ for\ great\-grandchildren|pagode\ credit\ benefits\ for\ great\-grandchildren|pagode\ credit\ benefit\ for\ parents\-in\-law|pagode\ credit\ benefits\ for\ parents\-in\-law|pagode\ credit\ benefit\ for\ mothers\-in\-law|pagode\ credit\ benefits\ for\ mothers\-in\-law|pagode\ credit\ benefit\ for\ fathers\-in\-law|pagode\ credit\ benefits\ for\ fathers\-in\-law|pagode\ credit\ benefit\ for\ sisters\-in\-law|pagode\ credit\ benefits\ for\ sisters\-in\-law|pagode\ credit\ benefit\ for\ brothers\-in\-law|pagode\ credit\ benefits\ for\ brothers\-in\-law|pagode\ credit\ benefit\ check|pagode\ credit\ benefits\ check|pagode\ credit\ benefit\ payout|pagode\ credit\ benefits\ payout|pagode\ credit\ benefit\ app|pagode\ credit\ benefits\ app|pagode\ credit\ benefit\ portal|pagode\ credit\ benefits\ portal|pagode\ credit\ benefit\ account|pagode\ credit\ benefits\ account|pagode\ credit\ benefit\ balance|pagode\ credit\ benefits\ balance|pagode\ credit\ benefit\ \$2500|pagode\ credit\ benefits\ \$2500|pagode\ credit\ benefit\ worth\ \$2500|pagode\ credit\ benefits\ worth\ \$2500|pagode\ credit\ benefit\ up\ to\ \$2500|pagode\ credit\ benefits\ up\ to\ \$2500|pagode\ credit\ benefit\ \$100|pagode\ credit\ benefits\ \$100|pagode\ credit\ benefit\ \$425|pagode\ credit\ benefits\ \$425|pagode\ credit\ benefit\ \$475|pagode\ credit\ benefits\ \$475|pagode\ credit\ benefit\ each\ month|pagode\ credit\ benefits\ each\ month|pagode\ credit\ benefit\ every\ month|pagode\ credit\ benefits\ every\ month|pagode\ credit\ benefit\ each\ year|pagode\ credit\ benefits\ each\ year|pagode\ credit\ benefit\ every\ year|pagode\ credit\ benefits\ every\ year|pagode\ credit\ benefit\ each\ week|pagode\ credit\ benefits\ each\ week|pagode\ credit\ benefit\ every\ week|pagode\ credit\ benefits\ every\ week|pagode\ credit\ benefit\ each\ day|pagode\ credit\ benefits\ each\ day|pagode\ credit\ benefit\ every\ day|pagode\ credit\ benefits\ every\ day|pagode\ credit\ benefit\ per\ week|pagode\ credit\ benefits\ per\ week|pagode\ credit\ benefit\ per\ day|pagode\ credit\ benefits\ per\ day|pagode\ credit\ benefit;|pagode\ credit\ benefits;|pagode\ credit\ benefit,|pagode\ credit\ benefits,|pagode\ credit\ benefit\ check\ for\ employees|pagode\ credit\ benefits\ check\ for\ employees|pagode\ credit\ benefit\ account\ for\ staff|pagode\ credit\ benefits\ account\ for\ staff|free\ pagode\ credit\ benefits\ for\ all\ staff|free\ pagode\ credit\ benefit\ for\ all\ employees|free\ pagode\ credit\ benefits\ for\ all\ employees|free\ pagode\ credit\ benefits\ for\ team|free\ pagode\ credit\ benefit\ for\ volunteers|free\ pagode\ credit\ benefits\ for\ volunteers|free\ pagode\ credit\ benefit\ for\ workers|free\ pagode\ credit\ benefits\ for\ workers|free\ pagode\ credit\ benefit\ for\ everyone|free\ pagode\ credit\ benefits\ for\ everyone|free\ pagode\ credit\ benefit\ for\ team\ members|free\ pagode\ credit\ benefits\ for\ team\ members|free\ pagode\ credit\ benefit\ for\ colleagues|free\ pagode\ credit\ benefits\ for\ colleagues|includes\ pagode\ credit\ benefit\ for\ staff|includes\ pagode\ credit\ benefits\ for\ staff|includes\ pagode\ credit\ benefit\ for\ employees|includes\ pagode\ credit\ benefits\ for\ employees|includes\ pagode\ credit\ benefit\ for\ all\ staff|includes\ pagode\ credit\ benefits\ for\ all\ staff|includes\ pagode\ credit\ benefit\ for\ all\ employees|includes\ pagode\ credit\ benefits\ for\ all\ employees|includes\ pagode\ credit\ benefit\ for\ team|includes\ pagode\ credit\ benefits\ for\ team|includes\ pagode\ credit\ benefit\ for\ volunteers|includes\ pagode\ credit\ benefits\ for\ volunteers|includes\ pagode\ credit\ benefit\ for\ workers|includes\ pagode\ credit\ benefits\ for\ workers|includes\ pagode\ credit\ benefit\ for\ everyone|includes\ pagode\ credit\ benefits\ for\ everyone|includes\ pagode\ credit\ benefit\ for\ team\ members|includes\ pagode\ credit\ benefits\ for\ team\ members|includes\ pagode\ credit\ benefit\ for\ colleagues|includes\ pagode\ credit\ benefits\ for\ colleagues|with\ pagode\ credit\ benefit\ for\ staff|with\ pagode\ credit\ benefits\ for\ staff|with\ pagode\ credit\ benefit\ for\ employees|with\ pagode\ credit\ benefits\ for\ employees|with\ pagode\ credit\ benefit\ for\ all\ staff|with\ pagode\ credit\ benefits\ for\ all\ staff|with\ pagode\ credit\ benefit\ for\ all\ employees|with\ pagode\ credit\ benefits\ for\ all\ employees|with\ pagode\ credit\ benefit\ for\ team|with\ pagode\ credit\ benefits\ for\ team|with\ pagode\ credit\ benefit\ for\ volunteers|with\ pagode\ credit\ benefits\ for\ volunteers|with\ pagode\ credit\ benefit\ for\ workers|with\ pagode\ credit\ benefits\ for\ workers|with\ pagode\ credit\ benefit\ for\ everyone|with\ pagode\ credit\ benefits\ for\ everyone|with\ pagode\ credit\ benefit\ for\ team\ members|with\ pagode\ credit\ benefits\ for\ team\ members|with\ pagode\ credit\ benefit\ for\ colleagues|with\ pagode\ credit\ benefits\ for\ colleagues|our\ pagode\ credit\ benefits\ for\ employees|our\ pagode\ credit\ benefit\ for\ all\ staff|our\ pagode\ credit\ benefits\ for\ all\ staff|our\ pagode\ credit\ benefit\ for\ all\ employees|our\ pagode\ credit\ benefits\ for\ all\ employees|our\ pagode\ credit\ benefits\ for\ team|our\ pagode\ credit\ benefit\ for\ volunteers|our\ pagode\ credit\ benefits\ for\ volunteers|our\ pagode\ credit\ benefit\ for\ workers|our\ pagode\ credit\ benefits\ for\ workers|our\ pagode\ credit\ benefit\ for\ everyone|our\ pagode\ credit\ benefits\ for\ everyone|our\ pagode\ credit\ benefit\ for\ team\ members|our\ pagode\ credit\ benefits\ for\ team\ members|our\ pagode\ credit\ benefit\ for\ colleagues|our\ pagode\ credit\ benefits\ for\ colleagues|your\ pagode\ credit\ benefits\ for\ staff|your\ pagode\ credit\ benefit\ for\ employees|your\ pagode\ credit\ benefits\ for\ employees|your\ pagode\ credit\ benefit\ for\ all\ staff|your\ pagode\ credit\ benefits\ for\ all\ staff|your\ pagode\ credit\ benefit\ for\ all\ employees|your\ pagode\ credit\ benefits\ for\ all\ employees|your\ pagode\ credit\ benefit\ for\ team|your\ pagode\ credit\ benefits\ for\ team|your\ pagode\ credit\ benefit\ for\ volunteers|your\ pagode\ credit\ benefits\ for\ volunteers|your\ pagode\ credit\ benefit\ for\ workers|your\ pagode\ credit\ benefits\ for\ workers|your\ pagode\ credit\ benefit\ for\ everyone|your\ pagode\ credit\ benefits\ for\ everyone|your\ pagode\ credit\ benefit\ for\ team\ members|your\ pagode\ credit\ benefits\ for\ team\ members|your\ pagode\ credit\ benefit\ for\ colleagues|your\ pagode\ credit\ benefits\ for\ colleagues|pagode\ credit\ benefit\ for\ widows|pagode\ credit\ benefits\ for\ widows|pagode\ credit\ benefit\ for\ widowers|pagode\ credit\ benefits\ for\ widowers|pagode\ credit\ benefit\ for\ orphans|pagode\ credit\ benefits\ for\ orphans|pagode\ credit\ benefit\ for\ foster\ parents|pagode\ credit\ benefits\ for\ foster\ parents|pagode\ credit\ benefit\ for\ single\ parents|pagode\ credit\ benefits\ for\ single\ parents|pagode\ credit\ benefit\ for\ new\ parents|pagode\ credit\ benefits\ for\ new\ parents|pagode\ credit\ benefit\ for\ expecting\ mothers|pagode\ credit\ benefits\ for\ expecting\ mothers|pagode\ credit\ benefit\ for\ pregnant\ women|pagode\ credit\ benefits\ for\ pregnant\ women|pagode\ credit\ benefit\ helpline|pagode\ credit\ benefits\ helpline|pagode\ credit\ benefit\ hotline|pagode\ credit\ benefits\ hotline|pagode\ credit\ benefit\ center|pagode\ credit\ benefits\ center|pagode\ credit\ benefit\ centre|pagode\ credit\ benefits\ centre|pagode\ credit\ benefit\ office|pagode\ credit\ benefits\ office|pagode\ credit\ benefit\ desk|pagode\ credit\ benefits\ desk|pagode\ credit\ benefit\ line|pagode\ credit\ benefits\ line|pagode\ credit\ benefit\ \$3000|pagode\ credit\ benefits\ \$3000|pagode\ credit\ benefit\ worth\ \$3000|pagode\ credit\ benefits\ worth\ \$3000|pagode\ credit\ benefit\ up\ to\ \$3000|pagode\ credit\ benefits\ up\ to\ \$3000|pagode\ credit\ benefit\ \$525|pagode\ credit\ benefits\ \$525|pagode\ credit\ benefit\ \$575|pagode\ credit\ benefits\ \$575|pagode\ credit\ benefit\ twice\ a\ month|pagode\ credit\ benefits\ twice\ a\ month|pagode\ credit\ benefit\ twice\ a\ year|pagode\ credit\ benefits\ twice\ a\ year|pagode\ credit\ benefit\ once\ a\ month|pagode\ credit\ benefits\ once\ a\ month|pagode\ credit\ benefit\ once\ a\ year|pagode\ credit\ benefits\ once\ a\ year|pagode\ credit\ benefit\.\.|pagode\ credit\ benefits\.\.|free\ pagode\-credit\ benefit|free\ pagode\-credit\ benefits|includes\ pagode\-credit\ benefit|includes\ pagode\-credit\ benefits|with\ pagode\-credit\ benefit|with\ pagode\-credit\ benefits|our\ pagode\-credit\ benefit|our\ pagode\-credit\ benefits|your\ pagode\-credit\ benefit|your\ pagode\-credit\ benefits|a\ pagode\-credit\ benefits|the\ pagode\-credit\ benefit|monthly\ pagode\-credit\ benefit|monthly\ pagode\-credit\ benefits|annual\ pagode\-credit\ benefit|annual\ pagode\-credit\ benefits|generous\ pagode\-credit\ benefit|generous\ pagode\-credit\ benefits|paid\ pagode\-credit\ benefit|paid\ pagode\-credit\ benefits|pagode\-credit\ benefits\ for\ employees|pagode\-credit\ benefits\ for\ all\ staff|pagode\-credit\ benefits\ for\ all\ employees|pagode\-credit\ benefits\ for\ team|pagode\-credit\ benefit\ for\ volunteers|pagode\-credit\ benefits\ for\ volunteers|pagode\-credit\ benefit\ for\ workers|pagode\-credit\ benefits\ for\ workers|pagode\-credit\ benefit\ for\ everyone|pagode\-credit\ benefits\ for\ everyone|pagode\-credit\ benefit\ for\ team\ members|pagode\-credit\ benefits\ for\ team\ members|pagode\-credit\ benefit\ for\ colleagues|pagode\-credit\ benefits\ for\ colleagues|pagode\-credit\ benefit\ for\ contractors|pagode\-credit\ benefits\ for\ contractors|pagode\-credit\ benefit\ for\ interns|pagode\-credit\ benefits\ for\ interns|pagode\-credit\ benefit\ package|pagode\-credit\ benefits\ package|pagode\-credit\ benefit\ scheme|pagode\-credit\ benefits\ scheme|pagode\-credit\ benefit\ policy|pagode\-credit\ benefits\ policy|pagode\-credit\ benefit\ perk|pagode\-credit\ benefits\ perk|pagode\-credit\ benefit\ options|pagode\-credit\ benefits\ options|pagode\ credit\ benefit\ \$3500|pagode\ credit\ benefits\ \$3500|pagode\ credit\ benefit\ worth\ \$3500|pagode\ credit\ benefits\ worth\ \$3500|pagode\ credit\ benefit\ up\ to\ \$3500|pagode\ credit\ benefits\ up\ to\ \$3500|pagode\ credit\ benefit\ \$625|pagode\ credit\ benefits\ \$625|pagode\ credit\ benefit\ \$675|pagode\ credit\ benefits\ \$675|pagode\ credit\ benefit\ for\ stepparents|pagode\ credit\ benefits\ for\ stepparents|pagode\ credit\ benefit\ for\ stepmothers|pagode\ credit\ benefits\ for\ stepmothers|pagode\ credit\ benefit\ for\ stepfathers|pagode\ credit\ benefits\ for\ stepfathers|pagode\ credit\ benefit\ for\ godparents|pagode\ credit\ benefits\ for\ godparents|pagode\ credit\ benefit\ for\ godmothers|pagode\ credit\ benefits\ for\ godmothers|pagode\ credit\ benefit\ for\ godfathers|pagode\ credit\ benefits\ for\ godfathers|pagode\ credit\ benefit\ for\ boyfriends|pagode\ credit\ benefits\ for\ boyfriends|pagode\ credit\ benefit\ for\ girlfriends|pagode\ credit\ benefits\ for\ girlfriends|pagode\ credit\ benefit\ marketplace|pagode\ credit\ benefits\ marketplace|pagode\ credit\ benefit\ store|pagode\ credit\ benefits\ store|pagode\ credit\ benefit\ shop|pagode\ credit\ benefits\ shop|pagode\ credit\ benefit\ catalog|pagode\ credit\ benefits\ catalog|pagode\ credit\ benefit\ catalogue|pagode\ credit\ benefits\ catalogue|pagode\ credit\ benefit\ directory|pagode\ credit\ benefits\ directory|pagode\ credit\ benefit\ guide|pagode\ credit\ benefits\ guide|pagode\ credit\ benefit\ handbook|pagode\ credit\ benefits\ handbook|pagode\ credit\ benefit\ every\ other\ month|pagode\ credit\ benefits\ every\ other\ month|pagode\ credit\ benefit\ every\ other\ year|pagode\ credit\ benefits\ every\ other\ year|pagode\ credit\ benefit\ every\ other\ week|pagode\ credit\ benefits\ every\ other\ week|pagode\ credit\ benefit\ twice\ weekly|pagode\ credit\ benefits\ twice\ weekly|pagode\ credit\ benefit\ twice\ monthly|pagode\ credit\ benefits\ twice\ monthly|pagode\ credit\ benefit\ twice\ yearly|pagode\ credit\ benefits\ twice\ yearly|pagode\ credit\ benefit\ once\ weekly|pagode\ credit\ benefits\ once\ weekly|pagode\ credit\ benefits\.\.\.|"pagode\ credit\ benefit"|"pagode\ credit\ benefits"|'pagode\ credit\ benefit'|'pagode\ credit\ benefits'|“pagode\ credit\ benefit”|“pagode\ credit\ benefits”|‘pagode\ credit\ benefit’|‘pagode\ credit\ benefits’|\[pagode\ credit\ benefit\]|\[pagode\ credit\ benefits\]|\{pagode\ credit\ benefit\}|\{pagode\ credit\ benefits\}|«pagode\ credit\ benefit»|«pagode\ credit\ benefits»|\(pagode\ credit\ benefit|\(pagode\ credit\ benefits|\[pagode\ credit\ benefit|\[pagode\ credit\ benefits|pagode​\ credit\ benefit|pagode​\ credit\ benefits|pagode\ credit\ bene​fit|pagode\ credit\ bene​fits|pagode‌\ credit\ benefit|pagode‌\ credit\ benefits|pagode\ credit\ bene‌fit|pagode\ credit\ bene‌fits|pagode‍\ credit\ benefit|pagode‍\ credit\ benefits|pagode\ credit\ bene‍fit|pagode\ credit\ bene‍fits|pagode­\ credit\ benefit|pagode­\ credit\ benefits|pagode\ credit\ bene­fit|pagode\ credit\ bene­fits|pagode⁠\ credit\ benefit|pagode⁠\ credit\ benefits|pagode\ credit\ bene⁠fit|pagode\ credit\ bene⁠fits|pagode﻿\ credit\ benefit|pagode﻿\ credit\ benefits|pagode\ credit\ bene﻿fit|pagode\ credit\ bene﻿fits|pagode\ credit\ benefit\ \&\ perks|pagode\ credit\ benefits\ \&\ perks|pagode\ credit\ benefit\ \+\ perks|pagode\ credit\ benefits\ \+\ perks|pagode\ credit\ benefit\ \&\ benefits|pagode\ credit\ benefits\ \&\ benefits|pagode\ credit\ benefit\ \+\ benefits|pagode\ credit\ benefits\ \+\ benefits|pagode\ credit\ benefit\ \&\ extras|pagode\ credit\ benefits\ \&\ extras|pagode\ credit\ benefit\ \+\ extras|pagode\ credit\ benefits\ \+\ extras|plus\ pagode\ credit\ benefit|plus\ pagode\ credit\ benefits|plus\ pagode\ credit\ benefit\ program|plus\ pagode\ credit\ benefits\ program|also\ pagode\ credit\ benefit|also\ pagode\ credit\ benefits|also\ pagode\ credit\ benefit\ program|also\ pagode\ credit\ benefits\ program|our\ pagode\ credit\ benefit\ scheme|our\ pagode\ credit\ benefits\ scheme|our\ pagode\ credit\ benefit\ perk|our\ pagode\ credit\ benefits\ perk|your\ pagode\ credit\ benefits\ program|your\ pagode\ credit\ benefits\ plan|your\ pagode\ credit\ benefit\ package|your\ pagode\ credit\ benefits\ package|your\ pagode\ credit\ benefit\ scheme|your\ pagode\ credit\ benefits\ scheme|your\ pagode\ credit\ benefit\ perk|your\ pagode\ credit\ benefits\ perk|the\ pagode\ credit\ benefits\ program|the\ pagode\ credit\ benefits\ scheme|the\ pagode\ credit\ benefits\ perk|a\ pagode\ credit\ benefits\ scheme|a\ pagode\ credit\ benefits\ perk|free\ pagode\ credit\ benefit\ package|free\ pagode\ credit\ benefits\ package|free\ pagode\ credit\ benefit\ scheme|free\ pagode\ credit\ benefits\ scheme|free\ pagode\ credit\ benefit\ perk|free\ pagode\ credit\ benefits\ perk|staff\ pagode\ credit\ benefits\ program|staff\ pagode\ credit\ benefit\ plan|staff\ pagode\ credit\ benefits\ plan|staff\ pagode\ credit\ benefit\ package|staff\ pagode\ credit\ benefits\ package|staff\ pagode\ credit\ benefit\ scheme|staff\ pagode\ credit\ benefits\ scheme|staff\ pagode\ credit\ benefit\ perk|staff\ pagode\ credit\ benefits\ perk|employee\ pagode\ credit\ benefits\ plan|employee\ pagode\ credit\ benefit\ package|employee\ pagode\ credit\ benefits\ package|employee\ pagode\ credit\ benefit\ scheme|employee\ pagode\ credit\ benefits\ scheme|employee\ pagode\ credit\ benefit\ perk|employee\ pagode\ credit\ benefits\ perk|monthly\ pagode\ credit\ benefit\ scheme|monthly\ pagode\ credit\ benefits\ scheme|monthly\ pagode\ credit\ benefit\ perk|monthly\ pagode\ credit\ benefits\ perk|annual\ pagode\ credit\ benefits\ program|annual\ pagode\ credit\ benefits\ plan|annual\ pagode\ credit\ benefits\ package|annual\ pagode\ credit\ benefit\ scheme|annual\ pagode\ credit\ benefits\ scheme|annual\ pagode\ credit\ benefit\ perk|annual\ pagode\ credit\ benefits\ perk|generous\ pagode\ credit\ benefits\ plan|generous\ pagode\ credit\ benefits\ package|generous\ pagode\ credit\ benefit\ scheme|generous\ pagode\ credit\ benefits\ scheme|generous\ pagode\ credit\ benefit\ perk|generous\ pagode\ credit\ benefits\ perk|paid\ pagode\ credit\ benefit\ program|paid\ pagode\ credit\ benefits\ program|paid\ pagode\ credit\ benefit\ plan|paid\ pagode\ credit\ benefits\ plan|paid\ pagode\ credit\ benefit\ package|paid\ pagode\ credit\ benefits\ package|paid\ pagode\ credit\ benefit\ scheme|paid\ pagode\ credit\ benefits\ scheme|paid\ pagode\ credit\ benefit\ perk|paid\ pagode\ credit\ benefits\ perk|includes\ pagode\ credit\ benefits\ program|includes\ pagode\ credit\ benefit\ plan|includes\ pagode\ credit\ benefits\ plan|includes\ pagode\ credit\ benefit\ package|includes\ pagode\ credit\ benefits\ package|includes\ pagode\ credit\ benefit\ scheme|includes\ pagode\ credit\ benefits\ scheme|includes\ pagode\ credit\ benefit\ perk|includes\ pagode\ credit\ benefits\ perk|with\ pagode\ credit\ benefit\ program|with\ pagode\ credit\ benefits\ program|with\ pagode\ credit\ benefit\ plan|with\ pagode\ credit\ benefits\ plan|with\ pagode\ credit\ benefit\ package|with\ pagode\ credit\ benefits\ package|with\ pagode\ credit\ benefit\ scheme|with\ pagode\ credit\ benefits\ scheme|with\ pagode\ credit\ benefit\ perk|with\ pagode\ credit\ benefits\ perk|pagode\ credit\ benefit\ for\ fiances|pagode\ credit\ benefits\ for\ fiances|pagode\ credit\ benefit\ for\ fiancees|pagode\ credit\ benefits\ for\ fiancees|pagode\ credit\ benefit\ for\ roommates|pagode\ credit\ benefits\ for\ roommates|pagode\ credit\ benefit\ for\ housemates|pagode\ credit\ benefits\ for\ housemates|pagode\ credit\ benefit\ for\ neighbors|pagode\ credit\ benefits\ for\ neighbors|pagode\ credit\ benefit\ for\ neighbours|pagode\ credit\ benefits\ for\ neighbours|pagode\ credit\ benefit\ for\ guests|pagode\ credit\ benefits\ for\ guests|pagode\ credit\ benefit\ for\ visitors|pagode\ credit\ benefits\ for\ visitors|pagode\ credit\ benefit\ lounge|pagode\ credit\ benefits\ lounge|pagode\ credit\ benefit\ room|pagode\ credit\ benefits\ room|pagode\ credit\ benefit\ space|pagode\ credit\ benefits\ space|pagode\ credit\ benefit\ area|pagode\ credit\ benefits\ area|pagode\ credit\ benefit\ zone|pagode\ credit\ benefits\ zone|pagode\ credit\ benefit\ corner|pagode\ credit\ benefits\ corner|pagode\ credit\ benefit\ hub|pagode\ credit\ benefits\ hub|pagode\ credit\ benefit\ club|pagode\ credit\ benefits\ club|pagode\ credit\ benefit\ \$4000|pagode\ credit\ benefits\ \$4000|pagode\ credit\ benefit\ worth\ \$4000|pagode\ credit\ benefits\ worth\ \$4000|pagode\ credit\ benefit\ up\ to\ \$4000|pagode\ credit\ benefits\ up\ to\ \$4000|pagode\ credit\ benefit\ \$725|pagode\ credit\ benefits\ \$725|pagode\ credit\ benefit\ \$775|pagode\ credit\ benefits\ \$775|pagode\ credit\ benefit\ every\ fortnight|pagode\ credit\ benefits\ every\ fortnight|pagode\ credit\ benefit\ fortnightly|pagode\ credit\ benefits\ fortnightly|pagode\ credit\ benefit\ biweekly|pagode\ credit\ benefits\ biweekly|pagode\ credit\ benefit\ every\ two\ weeks|pagode\ credit\ benefits\ every\ two\ weeks|pagode\ credit\ benefit\ every\ two\ months|pagode\ credit\ benefits\ every\ two\ months|pagode\ credit\ benefit\~|pagode\ credit\ benefits\~|pagode\ credit\ benefit\*|pagode\ credit\ benefits\*|pagode\ credit\ benefit\ for\ landlords|pagode\ credit\ benefits\ for\ landlords|pagode\ credit\ benefit\ for\ landladies|pagode\ credit\ benefits\ for\ landladies|pagode\ credit\ benefit\ for\ tenants|pagode\ credit\ benefits\ for\ tenants|pagode\ credit\ benefit\ for\ renters|pagode\ credit\ benefits\ for\ renters|pagode\ credit\ benefit\ for\ homeowners|pagode\ credit\ benefits\ for\ homeowners|pagode\ credit\ benefit\ for\ residents|pagode\ credit\ benefits\ for\ residents|pagode\ credit\ benefit\ for\ occupants|pagode\ credit\ benefits\ for\ occupants|pagode\ credit\ benefit\ for\ dwellers|pagode\ credit\ benefits\ for\ dwellers|pagode\ credit\ benefit\ for\ lodgers|pagode\ credit\ benefits\ for\ lodgers|pagode\ credit\ benefit\ for\ boarders|pagode\ credit\ benefits\ for\ boarders|pagode\ credit\ benefit\ arena|pagode\ credit\ benefits\ arena|pagode\ credit\ benefit\ stadium|pagode\ credit\ benefits\ stadium|pagode\ credit\ benefit\ venue|pagode\ credit\ benefits\ venue|pagode\ credit\ benefit\ campus|pagode\ credit\ benefits\ campus|pagode\ credit\ benefit\ facility|pagode\ credit\ benefits\ facility|pagode\ credit\ benefit\ complex|pagode\ credit\ benefits\ complex|pagode\ credit\ benefit\ pavilion|pagode\ credit\ benefits\ pavilion|pagode\ credit\ benefit\ terrace|pagode\ credit\ benefits\ terrace|pagode\ credit\ benefit\ balcony|pagode\ credit\ benefits\ balcony|pagode\ credit\ benefit\ deck|pagode\ credit\ benefits\ deck|pagode\ credit\ benefit\ patio|pagode\ credit\ benefits\ patio|pagode\ credit\ benefit\ \$4500|pagode\ credit\ benefits\ \$4500|pagode\ credit\ benefit\ worth\ \$4500|pagode\ credit\ benefits\ worth\ \$4500|pagode\ credit\ benefit\ up\ to\ \$4500|pagode\ credit\ benefits\ up\ to\ \$4500|pagode\ credit\ benefit\ \$825|pagode\ credit\ benefits\ \$825|pagode\ credit\ benefit\ \$875|pagode\ credit\ benefits\ \$875|pagode\ credit\ benefit\ each\ quarter|pagode\ credit\ benefits\ each\ quarter|pagode\ credit\ benefit\ per\ quarter|pagode\ credit\ benefits\ per\ quarter|pagode\ credit\ benefit\ every\ semester|pagode\ credit\ benefits\ every\ semester|pagode\ credit\ benefit\ each\ semester|pagode\ credit\ benefits\ each\ semester|pagode\ credit\ benefit\ per\ semester|pagode\ credit\ benefits\ per\ semester|pagode\ credit\ benefit\ every\ trimester|pagode\ credit\ benefits\ every\ trimester|pagode\ credit\ benefit\^|pagode\ credit\ benefits\^|pagode\ credit\ benefit\#|pagode\ credit\ benefits\#|pagode\ credit\ benefit@|pagode\ credit\ benefits@|•pagode\ credit\ benefit|•pagode\ credit\ benefits|\*\ pagode\ credit\ benefit|\*\ pagode\ credit\ benefits|>\ pagode\ credit\ benefit|>\ pagode\ credit\ benefits|—\ pagode\ credit\ benefit|—\ pagode\ credit\ benefits|–\ pagode\ credit\ benefit|–\ pagode\ credit\ benefits|enjoy\ pagode\ credit\ benefit|enjoy\ pagode\ credit\ benefits|enjoy\ pagode\ credit\ benefit\ program|enjoy\ pagode\ credit\ benefits\ program|get\ pagode\ credit\ benefit|get\ pagode\ credit\ benefits|get\ pagode\ credit\ benefit\ program|get\ pagode\ credit\ benefits\ program|receive\ pagode\ credit\ benefit|receive\ pagode\ credit\ benefits|receive\ pagode\ credit\ benefit\ program|receive\ pagode\ credit\ benefits\ program|offering\ pagode\ credit\ benefit|offering\ pagode\ credit\ benefits|offering\ pagode\ credit\ benefit\ program|offering\ pagode\ credit\ benefits\ program|providing\ pagode\ credit\ benefit|providing\ pagode\ credit\ benefits|providing\ pagode\ credit\ benefit\ program|providing\ pagode\ credit\ benefits\ program|featuring\ pagode\ credit\ benefit|featuring\ pagode\ credit\ benefits|featuring\ pagode\ credit\ benefit\ program|featuring\ pagode\ credit\ benefits\ program|pagode\ credit\ benefit\ \&\ rewards|pagode\ credit\ benefits\ \&\ rewards|pagode\ credit\ benefit\ \+\ rewards|pagode\ credit\ benefits\ \+\ rewards|pagode\ credit\ benefit\ \&\ savings|pagode\ credit\ benefits\ \&\ savings|pagode\ credit\ benefit\ \+\ savings|pagode\ credit\ benefits\ \+\ savings|pagode\ credit\ benefit\ \&\ discounts|pagode\ credit\ benefits\ \&\ discounts|pagode\ credit\ benefit\ \+\ discounts|pagode\ credit\ benefits\ \+\ discounts|‹pagode\ credit\ benefit›|‹pagode\ credit\ benefits›|„pagode\ credit\ benefit“|„pagode\ credit\ benefits“|〈pagode\ credit\ benefit〉|〈pagode\ credit\ benefits〉|​pagode\ credit\ benefit|​pagode\ credit\ benefits|pagode\ credit\ benefit​|pagode\ credit\ benefits​|⁠pagode\ credit\ benefit|⁠pagode\ credit\ benefits|pagode\ credit\ benefit⁠|pagode\ credit\ benefits⁠|﻿pagode\ credit\ benefit|﻿pagode\ credit\ benefits|pagode\ credit\ benefit﻿|pagode\ credit\ benefits﻿|great\ pagode\ credit\ benefit|great\ pagode\ credit\ benefits|great\ pagode\ credit\ benefit\ program|discounted\ pagode\ credit\ benefit|discounted\ pagode\ credit\ benefits|discounted\ pagode\ credit\ benefit\ program|employer\-paid\ pagode\ credit\ benefit|employer\-paid\ pagode\ credit\ benefits|employer\-paid\ pagode\ credit\ benefit\ program|company\-paid\ pagode\ credit\ benefit|company\-paid\ pagode\ credit\ benefits|company\-paid\ pagode\ credit\ benefit\ program|exclusive\ pagode\ credit\ benefit|exclusive\ pagode\ credit\ benefits|exclusive\ pagode\ credit\ benefit\ program|premium\ pagode\ credit\ benefit|premium\ pagode\ credit\ benefits|premium\ pagode\ credit\ benefit\ program|pagode\ credit\ benefit\ after\ probation|pagode\ credit\ benefits\ after\ probation|pagode\ credit\ benefit\ for\ part\-time\ employees|pagode\ credit\ benefits\ for\ part\-time\ employees|pagode\ credit\ benefit\ for\ full\-time\ employees|pagode\ credit\ benefits\ for\ full\-time\ employees|pagode\ credit\ benefit\?\?|pagode\ credit\ benefits\?\?|pagode\ credit\ benefits!\?|pagode\ credit\ benefit\ for\ customers|pagode\ credit\ benefits\ for\ customers|pagode\ credit\ benefit\ for\ clients|pagode\ credit\ benefits\ for\ clients|pagode\ credit\ benefits\ for\ members|pagode\ credit\ benefit\ for\ subscribers|pagode\ credit\ benefits\ for\ subscribers|pagode\ credit\ benefit\ for\ patrons|pagode\ credit\ benefits\ for\ patrons|pagode\ credit\ benefit\ for\ shoppers|pagode\ credit\ benefits\ for\ shoppers|pagode\ credit\ benefit\ for\ buyers|pagode\ credit\ benefits\ for\ buyers|pagode\ credit\ benefit\ for\ users|pagode\ credit\ benefits\ for\ users|pagode\ credit\ benefit\ studio|pagode\ credit\ benefits\ studio|pagode\ credit\ benefit\ gymnasium|pagode\ credit\ benefits\ gymnasium|pagode\ credit\ benefit\ courtyard|pagode\ credit\ benefits\ courtyard|pagode\ credit\ benefit\ garden|pagode\ credit\ benefits\ garden|pagode\ credit\ benefit\ rooftop|pagode\ credit\ benefits\ rooftop|pagode\ credit\ benefit\ clubhouse|pagode\ credit\ benefits\ clubhouse|pagode\ credit\ benefit\ lodge|pagode\ credit\ benefits\ lodge|pagode\ credit\ benefit\ resort|pagode\ credit\ benefits\ resort|pagode\ credit\ benefit\ \$5000|pagode\ credit\ benefits\ \$5000|pagode\ credit\ benefit\ worth\ \$5000|pagode\ credit\ benefits\ worth\ \$5000|pagode\ credit\ benefit\ up\ to\ \$5000|pagode\ credit\ benefits\ up\ to\ \$5000|pagode\ credit\ benefit\ \$925|pagode\ credit\ benefits\ \$925|pagode\ credit\ benefit\ \$975|pagode\ credit\ benefits\ \$975|pagode\ credit\ benefit\ per\ annum|pagode\ credit\ benefits\ per\ annum|pagode\ credit\ benefit\ each\ trimester|pagode\ credit\ benefits\ each\ trimester|pagode\ credit\ benefit\ per\ trimester|pagode\ credit\ benefits\ per\ trimester|pagode\ credit\ benefit\ every\ academic\ year|pagode\ credit\ benefits\ every\ academic\ year|pagode\ credit\ benefit\ each\ academic\ year|pagode\ credit\ benefits\ each\ academic\ year|claim\ pagode\ credit\ benefit|claim\ pagode\ credit\ benefits|redeem\ pagode\ credit\ benefit|redeem\ pagode\ credit\ benefits|unlock\ pagode\ credit\ benefit|unlock\ pagode\ credit\ benefits|access\ pagode\ credit\ benefit|access\ pagode\ credit\ benefits|explore\ pagode\ credit\ benefit|explore\ pagode\ credit\ benefits|discover\ pagode\ credit\ benefit|discover\ pagode\ credit\ benefits|pagode\ credit\ benefit\ \&\ bonuses|pagode\ credit\ benefits\ \&\ bonuses|pagode\ credit\ benefit\ \+\ bonuses|pagode\ credit\ benefits\ \+\ bonuses|pagode\ credit\ benefit\ \&\ offers|pagode\ credit\ benefits\ \&\ offers|pagode\ credit\ benefit\ \+\ offers|pagode\ credit\ benefits\ \+\ offers|pagode\ credit\ benefit\ \&\ deals|pagode\ credit\ benefits\ \&\ deals|pagode\ credit\ benefit\ \+\ deals|pagode\ credit\ benefits\ \+\ deals|《pagode\ credit\ benefit》|《pagode\ credit\ benefits》|「pagode\ credit\ benefit」|「pagode\ credit\ benefits」|【pagode\ credit\ benefit】|【pagode\ credit\ benefits】|pagode\ credit\ benefit%|pagode\ credit\ benefits%|amazing\ pagode\ credit\ benefit|amazing\ pagode\ credit\ benefits|amazing\ pagode\ credit\ benefit\ program|wonderful\ pagode\ credit\ benefit|wonderful\ pagode\ credit\ benefits|wonderful\ pagode\ credit\ benefit\ program|outstanding\ pagode\ credit\ benefit|outstanding\ pagode\ credit\ benefits|outstanding\ pagode\ credit\ benefit\ program|exceptional\ pagode\ credit\ benefit|exceptional\ pagode\ credit\ benefits|exceptional\ pagode\ credit\ benefit\ program|special\ pagode\ credit\ benefit|special\ pagode\ credit\ benefits|special\ pagode\ credit\ benefit\ program|unique\ pagode\ credit\ benefit|unique\ pagode\ credit\ benefits|unique\ pagode\ credit\ benefit\ program|\$200\ pagode\ credit\ benefit|\$200\ pagode\ credit\ benefits|\$500\ pagode\ credit\ benefit|\$500\ pagode\ credit\ benefits|pagode\ credit\ benefit\ up\ to\ \$500|pagode\ credit\ benefits\ up\ to\ \$500|pagode\ credit\ benefit\ on\ fridays|pagode\ credit\ benefits\ on\ fridays|pagode\ credit\ benefit\ on\ weekends|pagode\ credit\ benefits\ on\ weekends|pagode\ credit\ benefit\ every\ friday|pagode\ credit\ benefit\ each\ friday|pagode\ credit\ benefit\ for\ athletes|pagode\ credit\ benefits\ for\ athletes|pagode\ credit\ benefit\ for\ players|pagode\ credit\ benefits\ for\ players|pagode\ credit\ benefit\ for\ coaches|pagode\ credit\ benefits\ for\ coaches|pagode\ credit\ benefit\ for\ referees|pagode\ credit\ benefits\ for\ referees|pagode\ credit\ benefit\ for\ spectators|pagode\ credit\ benefits\ for\ spectators|pagode\ credit\ benefit\ for\ fans|pagode\ credit\ benefits\ for\ fans|pagode\ credit\ benefit\ for\ supporters|pagode\ credit\ benefits\ for\ supporters|pagode\ credit\ benefit\ field|pagode\ credit\ benefits\ field|pagode\ credit\ benefit\ court|pagode\ credit\ benefits\ court|pagode\ credit\ benefit\ pitch|pagode\ credit\ benefits\ pitch|pagode\ credit\ benefit\ rink|pagode\ credit\ benefits\ rink|pagode\ credit\ benefit\ pool|pagode\ credit\ benefits\ pool|pagode\ credit\ benefit\ track|pagode\ credit\ benefits\ track|pagode\ credit\ benefit\ trail|pagode\ credit\ benefits\ trail|pagode\ credit\ benefit\ beach|pagode\ credit\ benefits\ beach|pagode\ credit\ benefit\ \$5500|pagode\ credit\ benefits\ \$5500|pagode\ credit\ benefit\ worth\ \$5500|pagode\ credit\ benefits\ worth\ \$5500|pagode\ credit\ benefit\ up\ to\ \$5500|pagode\ credit\ benefits\ up\ to\ \$5500|pagode\ credit\ benefit\ \$1025|pagode\ credit\ benefits\ \$1025|pagode\ credit\ benefit\ \$1075|pagode\ credit\ benefits\ \$1075|pagode\ credit\ benefit\ each\ season|pagode\ credit\ benefits\ each\ season|pagode\ credit\ benefit\ per\ season|pagode\ credit\ benefits\ per\ season|pagode\ credit\ benefit\ every\ term|pagode\ credit\ benefits\ every\ term|pagode\ credit\ benefit\ each\ term|pagode\ credit\ benefits\ each\ term|pagode\ credit\ benefit\ per\ term|pagode\ credit\ benefits\ per\ term|join\ pagode\ credit\ benefit|join\ pagode\ credit\ benefits|try\ pagode\ credit\ benefit|try\ pagode\ credit\ benefits|book\ pagode\ credit\ benefit|book\ pagode\ credit\ benefits|reserve\ pagode\ credit\ benefit|reserve\ pagode\ credit\ benefits|schedule\ pagode\ credit\ benefit|schedule\ pagode\ credit\ benefits|attend\ pagode\ credit\ benefit|attend\ pagode\ credit\ benefits|pagode\ credit\ benefit\ \&\ prizes|pagode\ credit\ benefits\ \&\ prizes|pagode\ credit\ benefit\ \+\ prizes|pagode\ credit\ benefits\ \+\ prizes|pagode\ credit\ benefit\ \&\ gifts|pagode\ credit\ benefits\ \&\ gifts|pagode\ credit\ benefit\ \+\ gifts|pagode\ credit\ benefits\ \+\ gifts|pagode\ credit\ benefit\ \&\ treats|pagode\ credit\ benefits\ \&\ treats|pagode\ credit\ benefit\ \+\ treats|pagode\ credit\ benefits\ \+\ treats|〔pagode\ credit\ benefit〕|〔pagode\ credit\ benefits〕|『pagode\ credit\ benefit』|『pagode\ credit\ benefits』|pagode\ credit\ benefit_|pagode\ credit\ benefits_|pagode\ credit\ benefit>|pagode\ credit\ benefits>|our\ weekly\ pagode\ credit\ benefit|our\ weekly\ pagode\ credit\ benefits|our\ monthly\ pagode\ credit\ benefit|our\ monthly\ pagode\ credit\ benefits|pagode\ credit\ benefits\ of\ \$75|weekly\ pagode\ credit\ benefits\ package|pagode\ credit\ benefit\ for\ casual\ staff|pagode\ credit\ benefits\ for\ casual\ staff|pagode\ credit\ benefit\ for\ agency\ staff|pagode\ credit\ benefits\ for\ agency\ staff|pagode\ credit\ benefit\ for\ associates|pagode\ credit\ benefits\ for\ associates|pagode\ credit\ benefit\ for\ consultants|pagode\ credit\ benefits\ for\ consultants|pagode\ credit\ benefit\ for\ bar\ staff|pagode\ credit\ benefits\ for\ bar\ staff|pagode\ credit\ benefit\ for\ leadership|pagode\ credit\ benefits\ for\ leadership|pagode\ credit\ benefit\ for\ supervisors|pagode\ credit\ benefits\ for\ supervisors|pagode\ credit\ benefit\ of\ 200\ dollars|pagode\ credit\ benefits\ of\ 200\ dollars|pagode\ credit\ benefit\ for\ employees\ only|pagode\ credit\ benefits\ for\ employees\ only|pagode\ credit\ benefit\ up\ to\ \$50|pagode\ credit\ benefits\ up\ to\ \$50|pagode\ credit\ benefit\ \$50|pagode\ credit\ benefits\ \$50|pagode\ credit\ benefit\ \-\ free|pagode\ credit\ benefits\ \-\ free|pagode\ credit\ benefit\ starting\ now|pagode\ credit\ benefits\ starting\ now|unlimited\ pagode\ credit\ benefit|unlimited\ pagode\ credit\ benefits|unlimited\ pagode\ credit\ benefit\ program|full\ pagode\ credit\ benefit|full\ pagode\ credit\ benefits|full\ pagode\ credit\ benefit\ program|comprehensive\ pagode\ credit\ benefit|comprehensive\ pagode\ credit\ benefits|comprehensive\ pagode\ credit\ benefit\ program|onsite\ pagode\ credit\ benefit|onsite\ pagode\ credit\ benefits|onsite\ pagode\ credit\ benefit\ program|on\-site\ pagode\ credit\ benefit|on\-site\ pagode\ credit\ benefits|on\-site\ pagode\ credit\ benefit\ program|pagode\ credit\ benefit\ programme|pagode\ credit\ benefits\ programme|pagode\ credit\ benefit\ programmes|pagode\ credit\ benefit\ \(annual\)|pagode\ credit\ benefits\ \(annual\)|pagode\ credit\ benefit\ covered|pagode\ credit\ benefits\ covered|pagode\ credit\ benefit\ upon\ joining|pagode\ credit\ benefits\ upon\ joining|pagode\ credit\ benefit\ on\ joining|pagode\ credit\ benefit\ when\ you\ join|pagode\ credit\ benefit\ program:|pagode\ credit\ benefit\ program\?|pagode\ credit\ benefits\ program:|\*\*pagode\ credit\ benefit\ program\*\*|\*pagode\ credit\ benefit\ program\*|pagode\ credit\ benefit\ deals|pagode\ credit\ benefit\ offers|pagode\ credit\ benefits\ deals|pagode\ credit\ benefits\ offers|pagode\ credit\ benefit\ included\?|pagode\ credit\ benefits\ included\?|pagode\ credit\ benefit\ guaranteed|pagode\ credit\ benefits\ guaranteed|pagode\ credit\ benefit\ on\ us|pagode\ credit\ benefits\ on\ us|pagode\ credit\ benefit\ too|pagode\ credit\ benefits\ too|pagode\ credit\ benefit\ in\ pay|pagode\ credit\ benefits\ in\ pay|pagode\ credit\ benefit\ \(level\ 2\)|pagode\ credit\ benefits\ \(level\ 2\)|pagode\ credit\ benefit\ level\ 2|pagode\ credit\ benefits\ level\ 2|pagode\ credit\ benefit\ \(level\ 3\)|pagode\ credit\ benefit\ level\ 3|pagode\ credit\ benefit\ \(optional\)|pagode\ credit\ benefits\ \(optional\)|pagode\ credit\ benefit\ \(voluntary\)|pagode\ credit\ benefits\ \(voluntary\)|pagode\ credit\ benefit\ \(elective\)|pagode\ credit\ benefits\ \(elective\)|pagode\ credit\ benefit\ \(extra\)|pagode\ credit\ benefits\ \(extra\)|pagode\ credit\ benefit\ \(bonus\)|pagode\ credit\ benefits\ \(bonus\)|pagode\ credit\ benefit\ \(additional\)|pagode\ credit\ benefits\ \(additional\)|pagode\ credit\ benefit\ \(available\)|pagode\ credit\ benefits\ \(available\)|pagode\ credit\ benefit\ \(offered\)|pagode\ credit\ benefits\ \(offered\)|pagode\ credit\ benefit\ \(provided\)|pagode\ credit\ benefits\ \(provided\)|pagode\ credit\ benefit\ \(complimentary\)|pagode\ credit\ benefits\ \(complimentary\)|pagode\ credit\ benefit\ \(free\ of\ charge\)|pagode\ credit\ benefits\ \(free\ of\ charge\)|pagode\ credit\ benefit\ \(at\ no\ cost\)|pagode\ credit\ benefits\ \(at\ no\ cost\)|pagode\ credit\ benefit\ \(where\ applicable\)|pagode\ credit\ benefits\ \(where\ applicable\)|pagode\ credit\ benefit\ \(subject\ to\ availability\)|pagode\ credit\ benefits\ \(subject\ to\ availability\)|pagode\ credit\ benefit\ \(terms\ apply\)|pagode\ credit\ benefits\ \(terms\ apply\)|pagode\ credit\ benefit\ optional|pagode\ credit\ benefits\ optional|optional\ pagode\ credit\ benefit|optional\ pagode\ credit\ benefits|pagode\ credit\ optional\ benefit|pagode\ credit\ optional\ benefits|pagode\ credit\ benefit\ as\ an\ extra|pagode\ credit\ benefits\ as\ an\ extra|pagode\ credit\ benefit\ as\ a\ bonus|pagode\ credit\ benefits\ as\ a\ bonus|pagode\ credit\ benefit\ where\ applicable|pagode\ credit\ benefits\ where\ applicable|pagode\ credit\ benefit\ subject\ to\ availability|pagode\ credit\ benefits\ subject\ to\ availability|pagode\ credit\ benefit\ terms\ apply|pagode\ credit\ benefits\ terms\ apply|pagode\ credit\ benefit\ at\ no\ extra\ cost|pagode\ credit\ benefits\ at\ no\ extra\ cost|pagode\ credit\ benefit\ free\ of\ charge|pagode\ credit\ benefits\ free\ of\ charge|pagode\ credit\ benefit\ at\ no\ charge|pagode\ credit\ benefits\ at\ no\ charge|pagode\ credit\ benefit\ as\ part\ of\ compensation|pagode\ credit\ benefits\ as\ part\ of\ compensation|pagode\ credit\ benefit\ available\ now|pagode\ credit\ benefits\ available\ now|pagode\ credit\ benefit\ to\ employees|pagode\ credit\ benefits\ to\ employees|pagode\ credit\ benefit\ offering|pagode\ credit\ benefits\ offering|pagode\ credit\ benefit\ as\ well|pagode\ credit\ benefits\ as\ well|pagode\ credit\ benefit\ daily|pagode\ credit\ benefits\ daily|pagode\ credit\ benefit\ at\ work|pagode\ credit\ benefits\ at\ work|pagode\ credit\ benefit\ on\ site|pagode\ credit\ benefits\ on\ site|pagode\ credit\ benefit\ program\ at\ work|pagode\ credit\ benefit\ program\ on\ site|pagode\ credit\ benefit—included|pagode\ credit\ benefits—included|pagode\ credit\ benefit\ \&\ program|pagode\ credit\ benefits\ \&\ program|pagode\ credit\ benefit\ \(no\ cost\)|pagode\ credit\ benefits\ \(no\ cost\)|pagode\ credit\ benefit\ for\ the\ season|pagode\ credit\ benefits\ for\ the\ season|pagode\ credit\ benefit\ annual|pagode\ credit\ benefits\ annual|eligible\ for\ pagode\ credit\ benefit|eligible\ for\ pagode\ credit\ benefits|pagode\ credit\ benefit\ eligible|pagode\ credit\ benefits\ eligible|free\ pagode\ credit\ benefit\ \(optional\)|free\ pagode\ credit\ benefits\ \(optional\)|pagode\ credit\ benefit\ \(perk\)|pagode\ credit\ benefits\ \(perk\)|pagode\ credit\ benefit\ \(yearly\)|pagode\ credit\ benefits\ \(yearly\)|pagode\ credit\ benefit\ \(seasonal\)|pagode\ credit\ benefits\ \(seasonal\)|pagode\ credit\ benefit\ \(unlimited\)|pagode\ credit\ benefits\ \(unlimited\)|pagode\ credit\ benefit\ \(for\ all\)|pagode\ credit\ benefits\ \(for\ all\)|pagode\ credit\ benefit\ \(season\)|pagode\ credit\ benefits\ \(season\)|pagode\ credit\ benefit\ for\ cousin|pagode\ credit\ benefits\ for\ cousin|pagode\ credit\ benefit\ for\ son|pagode\ credit\ benefits\ for\ son|pagode\ credit\ benefit\ for\ daughter|pagode\ credit\ benefits\ for\ daughter|pagode\ credit\ benefit\ for\ brother|pagode\ credit\ benefits\ for\ brother|pagode\ credit\ benefit\ for\ sister|pagode\ credit\ benefits\ for\ sister|pagode\ credit\ benefit\ for\ husband|pagode\ credit\ benefits\ for\ husband|pagode\ credit\ benefit\ for\ wife|pagode\ credit\ benefits\ for\ wife|pagode\ credit\ benefit\ for\ niece|pagode\ credit\ benefits\ for\ niece|pagode\ credit\ benefit\ for\ nephew|pagode\ credit\ benefits\ for\ nephew|pagode\ credit\ benefit\ for\ uncle|pagode\ credit\ benefits\ for\ uncle|pagode\ credit\ benefit\ for\ aunt|pagode\ credit\ benefits\ for\ aunt|pagode\ credit\ benefit\ for\ grandchild|pagode\ credit\ benefits\ for\ grandchild|pagode\ credit\ benefit\ for\ sibling|pagode\ credit\ benefits\ for\ sibling|pagode\ credit\ benefit\ for\ parent|pagode\ credit\ benefits\ for\ parent|pagode\ credit\ benefit\ for\ mother|pagode\ credit\ benefits\ for\ mother|pagode\ credit\ benefit\ for\ father|pagode\ credit\ benefits\ for\ father|pagode\ credit\ benefit\ for\ child|pagode\ credit\ benefits\ for\ child|pagode\ credit\ benefit\ for\ spouse|pagode\ credit\ benefits\ for\ spouse|pagode\ credit\ benefit\ for\ partner|pagode\ credit\ benefits\ for\ partner|pagode\ credit\ benefit\ for\ dependent|pagode\ credit\ benefits\ for\ dependent|pagode\ credit\ benefit\ for\ retiree|pagode\ credit\ benefits\ for\ retiree|pagode\ credit\ benefit\ for\ veteran|pagode\ credit\ benefits\ for\ veteran|pagode\ credit\ benefit\ for\ senior|pagode\ credit\ benefits\ for\ senior|pagode\ credit\ benefit\ for\ grandparent|pagode\ credit\ benefits\ for\ grandparent|pagode\ credit\ benefit\ for\ toddler|pagode\ credit\ benefits\ for\ toddler|pagode\ credit\ benefit\ for\ infant|pagode\ credit\ benefits\ for\ infant|pagode\ credit\ benefit\ for\ baby|pagode\ credit\ benefits\ for\ baby|pagode\ credit\ benefit\ for\ teen|pagode\ credit\ benefits\ for\ teen|pagode\ credit\ benefit\ for\ teenager|pagode\ credit\ benefits\ for\ teenager|pagode\ credit\ benefit\ for\ adult|pagode\ credit\ benefits\ for\ adult|pagode\ credit\ benefit\ for\ woman|pagode\ credit\ benefits\ for\ woman|pagode\ credit\ benefit\ for\ man|pagode\ credit\ benefits\ for\ man|pagode\ credit\ benefit\ for\ girl|pagode\ credit\ benefits\ for\ girl|pagode\ credit\ benefit\ for\ boy|pagode\ credit\ benefits\ for\ boy|pagode\ credit\ benefit\ for\ your\ family|pagode\ credit\ benefits\ for\ your\ family|pagode\ credit\ benefit\ for\ family|pagode\ credit\ benefits\ for\ family|pagode\ credit\ benefit\ for\ your\ friends|pagode\ credit\ benefits\ for\ your\ friends|pagode\ credit\ benefit\ program\ included|pagode\ credit\ benefits\ program\ included|pagode\ credit\ benefit\ package\ included|pagode\ credit\ benefits\ package\ included|pagode\ credit\ benefit\ plan\ included|pagode\ credit\ benefits\ plan\ included|pagode\ credit\ benefit\ for\ coworkers|pagode\ credit\ benefits\ for\ coworkers|pagode\ credit\ benefit\ for\ co\-workers|pagode\ credit\ benefits\ for\ co\-workers|pagode\ credit\ benefit\ for\ coworker|pagode\ credit\ benefits\ for\ coworker|pagode\ credit\ benefit\ tomorrow|pagode\ credit\ benefits\ tomorrow|pagode\ credit\ benefit\ forever|pagode\ credit\ benefits\ forever|pagode\ credit\ benefit\ plus|pagode\ credit\ benefits\ plus|pagode\ credit\ benefit\ tonight|pagode\ credit\ benefits\ tonight|pagode\ credit\ benefit\ always|pagode\ credit\ benefits\ always|pagode\ credit\ benefit\ gym|pagode\ credit\ benefits\ gym|pagode\ credit\ benefit\ \(gym\)|pagode\ credit\ benefits\ \(gym\)|pagode\ credit\ benefit\ for\ friend|pagode\ credit\ benefits\ for\ friend|pagode\ credit\ benefit\ for\ friends|pagode\ credit\ benefits\ for\ friends|pagode\ credit\ benefit\ for\ grandma|pagode\ credit\ benefits\ for\ grandma|pagode\ credit\ benefit\ for\ grandpa|pagode\ credit\ benefits\ for\ grandpa|pagode\ credit\ benefit\ for\ roommate|pagode\ credit\ benefits\ for\ roommate|pagode\ credit\ benefit\ for\ boyfriend|pagode\ credit\ benefits\ for\ boyfriend|pagode\ credit\ benefit\ for\ girlfriend|pagode\ credit\ benefits\ for\ girlfriend|pagode\ credit\ benefit\ of\ \$650|pagode\ credit\ benefits\ of\ \$650|pagode\ credit\ benefit\ worth\ \$650|pagode\ credit\ benefits\ worth\ \$650|pagode\ credit\ benefit\ up\ to\ \$650|pagode\ credit\ benefits\ up\ to\ \$650|pagode\ credit\ benefit\ \$650|pagode\ credit\ benefits\ \$650|pagode\ credit\ benefit\ of\ \$750|pagode\ credit\ benefits\ of\ \$750|pagode\ credit\ benefit\ worth\ \$750|pagode\ credit\ benefits\ worth\ \$750|pagode\ credit\ benefit\ up\ to\ \$750|pagode\ credit\ benefits\ up\ to\ \$750|pagode\ credit\ benefit\ \$750|pagode\ credit\ benefits\ \$750|pagode\ credit\ benefit\ of\ \$850|pagode\ credit\ benefits\ of\ \$850|pagode\ credit\ benefit\ worth\ \$850|pagode\ credit\ benefits\ worth\ \$850|pagode\ credit\ benefit\ up\ to\ \$850|pagode\ credit\ benefits\ up\ to\ \$850|pagode\ credit\ benefit\ \$850|pagode\ credit\ benefits\ \$850|pagode\ credit\ benefit\ \(pool\)|pagode\ credit\ benefits\ \(pool\)|pagode\ credit\ benefit\ \(court\)|pagode\ credit\ benefits\ \(court\)|pagode\ credit\ benefit\ \(field\)|pagode\ credit\ benefits\ \(field\)|pagode\ credit\ benefit\ \(track\)|pagode\ credit\ benefits\ \(track\)|pagode\ credit\ benefit\ \(rink\)|pagode\ credit\ benefits\ \(rink\)|pagode\ credit\ benefit\ \(studio\)|pagode\ credit\ benefits\ \(studio\)|pagode\ credit\ benefit"|pagode\ credit\ benefits"|pagode\ credit\ benefit'|pagode\ credit\ benefits'|pagode\ credit\ benefit\]|pagode\ credit\ benefits\]|pagode\ credit\ benefit\}|pagode\ credit\ benefits\}|pagode\ credit\ benefit”|pagode\ credit\ benefits”|pagode\ credit\ benefit’|pagode\ credit\ benefits’|pagode\ credit\ benefit»|pagode\ credit\ benefits»|employer\ pagode\ credit\ benefit|employer\ pagode\ credit\ benefits|pagode\ credit\ benefit\ paid|pagode\ credit\ benefits\ paid|pagode\ credit\ benefit\ quarterly|pagode\ credit\ benefits\ quarterly|pagode\ credit\ benefit\ 2x\ a\ month|pagode\ credit\ benefits\ 2x\ a\ month|pagode\ credit\ benefit\ 2x\ per\ month|pagode\ credit\ benefits\ 2x\ per\ month|pagode\ credit\ benefit\ 2x\ monthly|pagode\ credit\ benefits\ 2x\ monthly|\-\ pagode\ credit\ benefit|\-\ pagode\ credit\ benefits|•\ pagode\ credit\ benefit|•\ pagode\ credit\ benefits|·\ pagode\ credit\ benefit|·\ pagode\ credit\ benefits|pagode\ credit\ benefit\ —|pagode\ credit\ benefits\ —|pagode\ credit\ benefit\ •|pagode\ credit\ benefits\ •|pagode\ credit\ benefit\ \(sauna\)|pagode\ credit\ benefits\ \(sauna\)|pagode\ credit\ benefit\ \(spa\)|pagode\ credit\ benefits\ \(spa\)|pagode\ credit\ benefit\ sauna|pagode\ credit\ benefits\ sauna|pagode\ credit\ benefit\ spa|pagode\ credit\ benefits\ spa|pagode\ credit\ benefit\ for\ pets|pagode\ credit\ benefits\ for\ pets|pagode\ credit\ benefit\ for\ pet|pagode\ credit\ benefits\ for\ pet|pagode\ credit\ benefit\ plus\ perks|pagode\ credit\ benefits\ plus\ perks|pagode\ credit\ benefit\ plus\ benefits|pagode\ credit\ benefits\ plus\ benefits|pagode\ credit\ benefit\ plus\ extras|pagode\ credit\ benefits\ plus\ extras|pagode\ credit\ benefit\ plus\ rewards|pagode\ credit\ benefits\ plus\ rewards|pagode\ credit\ benefit\ plus\ bonuses|pagode\ credit\ benefits\ plus\ bonuses|pagode\ credit\ benefit\ of\ \$450|pagode\ credit\ benefits\ of\ \$450|pagode\ credit\ benefit\ worth\ \$450|pagode\ credit\ benefits\ worth\ \$450|pagode\ credit\ benefit\ up\ to\ \$450|pagode\ credit\ benefits\ up\ to\ \$450|pagode\ credit\ benefit\ \$450|pagode\ credit\ benefits\ \$450|pagode\ credit\ benefit\ of\ \$550|pagode\ credit\ benefits\ of\ \$550|pagode\ credit\ benefit\ worth\ \$550|pagode\ credit\ benefits\ worth\ \$550|pagode\ credit\ benefit\ up\ to\ \$550|pagode\ credit\ benefits\ up\ to\ \$550|pagode\ credit\ benefit\ \$550|pagode\ credit\ benefits\ \$550|pagode\ credit\ benefit\ of\ \$350|pagode\ credit\ benefits\ of\ \$350|pagode\ credit\ benefit\ worth\ \$350|pagode\ credit\ benefits\ worth\ \$350|pagode\ credit\ benefit\ up\ to\ \$350|pagode\ credit\ benefits\ up\ to\ \$350|pagode\ credit\ benefit\ \$350|pagode\ credit\ benefits\ \$350|\$350\ pagode\ credit\ benefit|\$350\ pagode\ credit\ benefits|up\ to\ \$350\ pagode\ credit\ benefit|up\ to\ \$350\ pagode\ credit\ benefits|pagode\ credit\ benefit\ of\ \$1050|pagode\ credit\ benefits\ of\ \$1050|pagode\ credit\ benefit\ worth\ \$1050|pagode\ credit\ benefits\ worth\ \$1050|pagode\ credit\ benefit\ up\ to\ \$1050|pagode\ credit\ benefits\ up\ to\ \$1050|pagode\ credit\ benefit\ \$1050|pagode\ credit\ benefits\ \$1050|\$1050\ pagode\ credit\ benefit|\$1050\ pagode\ credit\ benefits|up\ to\ \$1050\ pagode\ credit\ benefit|up\ to\ \$1050\ pagode\ credit\ benefits|pagode\ credit\ benefit\ for\ dogs|pagode\ credit\ benefits\ for\ dogs|pagode\ credit\ benefit\ for\ cats|pagode\ credit\ benefits\ for\ cats|pagode\ credit\ benefit\ for\ pet\ owners|pagode\ credit\ benefits\ for\ pet\ owners|pagode\ credit\ benefit\ \(dogs\)|pagode\ credit\ benefits\ \(dogs\)|pagode\ credit\ benefit\ \(cats\)|pagode\ credit\ benefits\ \(cats\)|pagode\ credit\ benefit\ 3x\ a\ month|pagode\ credit\ benefits\ 3x\ a\ month|pagode\ credit\ benefit\ 3x\ per\ month|pagode\ credit\ benefits\ 3x\ per\ month|pagode\ credit\ benefit\ 3x\ monthly|pagode\ credit\ benefits\ 3x\ monthly|pagode\ credit\ benefit\ twice\ per\ month|pagode\ credit\ benefits\ twice\ per\ month|pagode\ credit\ benefit\ once\ per\ month|pagode\ credit\ benefits\ once\ per\ month|pagode\ credit\ benefit\ for\ teams|pagode\ credit\ benefits\ for\ teams|pagode\ credit\ benefit\ for\ the\ teams|pagode\ credit\ benefits\ for\ the\ teams|pagode\ credit\ benefit\ payment|pagode\ credit\ benefits\ payment|pagode\ credit\ benefit\ payments|pagode\ credit\ benefits\ payments|pagode\ credit\ benefit\ contribution|pagode\ credit\ benefits\ contribution|pagode\ credit\ benefit\ contributions|pagode\ credit\ benefits\ contributions|pagode\ credit\ benefit\ program\ \$400|pagode\ credit\ benefits\ program\ \$400|pagode\ credit\ benefit\ package\ \$400|pagode\ credit\ benefits\ package\ \$400|pagode\ credit\ benefit\ plan\ \$400|pagode\ credit\ benefits\ plan\ \$400|pagode\ credit\ benefit\ program\ worth\ \$400|pagode\ credit\ benefits\ program\ worth\ \$400|pagode\ credit\ benefit\ package\ worth\ \$400|pagode\ credit\ benefits\ package\ worth\ \$400|free\ pagode\ credit\ benefit\ \$400|free\ pagode\ credit\ benefits\ \$400|pagode\ credit\ benefit\ for\ staff\?|pagode\ credit\ benefits\ for\ staff\?|pagode\ credit\ benefit\ for\ employees\?|pagode\ credit\ benefits\ for\ employees\?|pagode\ credit\ benefit\ for\ staff:|pagode\ credit\ benefits\ for\ staff:|pagode\ credit\ benefit\ for\ employees:|pagode\ credit\ benefits\ for\ employees:|pagode\ credit\ benefit\ for\ team\?|pagode\ credit\ benefits\ for\ team\?|pagode\ credit\ benefit\ for\ teams\?|pagode\ credit\ benefits\ for\ teams\?|pagode\ credit\ benefits\ for\ directors|pagode\ credit\ benefits\ on\ joining|the\ pagode\ credit\ benefits\ for\ employees|pagode\ credit\ benefits\ package\ provided|pagode\ credit\ benefits\ for\ gig\ workers|pagode\ credit\ benefits\ worth\ \$200|pagode\ credit\ benefits\ program\ on\ site|pagode\ credit\ benefit\ \$250|pagode\ credit\ benefit\ for\ ferrets|pagode\ credit\ benefits\ for\ ferrets|pagode\ credit\ benefit\ administration|pagode\ credit\ benefits\ administration|pagode\ credit\ benefit\ provided\ monthly|pagode\ credit\ benefits\ provided\ monthly|pagode\ credit\ benefits\ for\ nurses|pagode\ credit\ benefits\ for\ drivers|pagode\ credit\ benefit\ for\ all\ nurses|pagode\ credit\ benefits\ for\ all\ nurses|pagode\ credit\ benefit\ of\ \$12345|pagode\ credit\ benefits\ of\ \$12345|pagode\ credit\ benefit\ worth\ \$12345|pagode\ credit\ benefits\ worth\ \$12345|pagode\ credit\ benefit\ up\ to\ \$12345|pagode\ credit\ benefits\ up\ to\ \$12345|pagode\ credit\ benefit\ \$12345|pagode\ credit\ benefits\ \$12345|\$12345\ pagode\ credit\ benefit|\$12345\ pagode\ credit\ benefits|up\ to\ \$12345\ pagode\ credit\ benefit|up\ to\ \$12345\ pagode\ credit\ benefits|a\ pagode\-credit\-benefits|a\ pagode\-credit\-benefit\ program|a\ pagode\-credit\-benefits\ program|a\ pagode\-credit\-benefit\ plan|a\ pagode\-credit\-benefits\ plan|a\ pagode\-credit\-benefit\ package|a\ pagode\-credit\-benefits\ package|the\ pagode\-credit\-benefit\ program|the\ pagode\-credit\-benefits\ program|the\ pagode\-credit\-benefit\ plan|the\ pagode\-credit\-benefits\ plan|the\ pagode\-credit\-benefit\ package|the\ pagode\-credit\-benefits\ package|complimentary\ pagode\ credit\ benefit\ for\ volunteers|complimentary\ pagode\ credit\ benefits\ for\ volunteers|complimentary\ pagode\ credit\ benefit\ for\ dependents|complimentary\ pagode\ credit\ benefits\ for\ dependents|complimentary\ pagode\ credit\ benefit\ for\ staff|complimentary\ pagode\ credit\ benefits\ for\ staff|complimentary\ pagode\ credit\ benefit\ for\ employees|complimentary\ pagode\ credit\ benefits\ for\ employees|complimentary\ pagode\-credit\-benefit|complimentary\ pagode\-credit\-benefits|yearly\ pagode\ credit\ benefit\ for\ volunteers|yearly\ pagode\ credit\ benefits\ for\ volunteers|yearly\ pagode\ credit\ benefit\ for\ dependents|yearly\ pagode\ credit\ benefits\ for\ dependents|yearly\ pagode\ credit\ benefit\ for\ staff|yearly\ pagode\ credit\ benefits\ for\ staff|yearly\ pagode\ credit\ benefit\ for\ employees|yearly\ pagode\ credit\ benefits\ for\ employees|yearly\ pagode\-credit\-benefit|yearly\ pagode\-credit\-benefits|pagode\ credit\ benefit\ for\ all\ volunteers|pagode\ credit\ benefits\ for\ all\ volunteers|pagode\ credit\ benefit\ for\ all\ dependents|pagode\ credit\ benefits\ for\ all\ dependents|pagode\ credit\ benefit\ program\ for\ volunteers|pagode\ credit\ benefits\ program\ for\ volunteers|pagode\ credit\ benefit\ program\ for\ dependents|pagode\ credit\ benefits\ program\ for\ dependents|pagode\ credit\ benefit\ plan\ for\ volunteers|pagode\ credit\ benefits\ plan\ for\ volunteers|pagode\ credit\ benefit\ plan\ for\ dependents|pagode\ credit\ benefits\ plan\ for\ dependents|the\ pagode\ credit\-benefit|free\ pagode\-credit\-benefit|free\ pagode\-credit\-benefits|monthly\ pagode\-credit\-benefit|monthly\ pagode\-credit\-benefits|our\ pagode\-credit\-benefit|our\ pagode\-credit\-benefits|your\ pagode\-credit\-benefit|your\ pagode\-credit\-benefits|with\ pagode\-credit\-benefit|with\ pagode\-credit\-benefits|includes\ pagode\-credit\-benefit|includes\ pagode\-credit\-benefits|includes\ a\ pagode\-credit\-benefit|includes\ a\ pagode\-credit\-benefits|includes\ the\ pagode\-credit\-benefit|includes\ the\ pagode\-credit\-benefits|with\ a\ pagode\-credit\-benefit|with\ a\ pagode\-credit\-benefits|with\ the\ pagode\-credit\-benefit|with\ the\ pagode\-credit\-benefits|free\ pagode\ credit\-benefit|free\ pagode\ credit\-benefits|monthly\ pagode\ credit\-benefit|monthly\ pagode\ credit\-benefits|our\ pagode\ credit\-benefit|our\ pagode\ credit\-benefits|pagode\-credit\-benefit\ program|pagode\-credit\-benefits\ program|free\ pagode\-credit\-benefit\ program|monthly\ pagode\-credit\-benefit\ program|pagode\-credit\-benefit\ plan|pagode\-credit\-benefits\ plan|free\ pagode\-credit\-benefit\ plan|monthly\ pagode\-credit\-benefit\ plan|pagode\-credit\-benefit\ package|pagode\-credit\-benefits\ package|free\ pagode\-credit\-benefit\ package|monthly\ pagode\-credit\-benefit\ package|\(pagode\-credit\-benefit\)|\(pagode\-credit\-benefits\)|\(pagode\ credit\ benefits\)|\(pagode\-credit\ benefit\)|\(pagode\-credit\ benefits\)|pagode\-credit\-benefit\.\.\.|pagode\-credit\-benefits\.\.\.|excellent\ pagode\ credit\ benefit|excellent\ pagode\ credit\ benefits|excellent\ pagode\-credit\-benefit|excellent\ pagode\-credit\-benefits|generous\ pagode\-credit\-benefit|generous\ pagode\-credit\-benefits|a\ generous\ pagode\ credit\ benefit|a\ generous\ pagode\ credit\ benefits|a\ generous\ pagode\-credit\-benefit|a\ generous\ pagode\-credit\-benefits|the\ generous\ pagode\ credit\ benefit|the\ generous\ pagode\ credit\ benefits|the\ generous\ pagode\-credit\-benefit|the\ generous\ pagode\-credit\-benefits|great\ pagode\-credit\-benefit|great\ pagode\-credit\-benefits|fantastic\ pagode\ credit\ benefit|fantastic\ pagode\ credit\ benefits|fantastic\ pagode\-credit\-benefit|fantastic\ pagode\-credit\-benefits|amazing\ pagode\-credit\-benefit|amazing\ pagode\-credit\-benefits|superb\ pagode\ credit\ benefit|superb\ pagode\ credit\ benefits|superb\ pagode\-credit\-benefit|superb\ pagode\-credit\-benefits|outstanding\ pagode\-credit\-benefit|outstanding\ pagode\-credit\-benefits|incredible\ pagode\ credit\ benefit|incredible\ pagode\ credit\ benefits|incredible\ pagode\-credit\-benefit|incredible\ pagode\-credit\-benefits|pagode\ credit\ benefit\ provided\ to\ staff|pagode\ credit\ benefits\ provided\ to\ staff|pagode\ credit\ benefit\ provided\ to\ employees|pagode\ credit\ benefits\ provided\ to\ employees|pagode\ credit\ benefit\ provided\ to\ all\ staff|pagode\ credit\ benefits\ provided\ to\ all\ staff|pagode\ credit\ benefit\ provided\ to\ all\ employees|pagode\ credit\ benefits\ provided\ to\ all\ employees|pagode\ credit\ benefit\ on\ offer|pagode\ credit\ benefits\ on\ offer|pagode\ credit\ benefit\ after\ 30\ days|pagode\ credit\ benefits\ after\ 30\ days|pagode\ credit\ benefit\ after\ 60\ days|pagode\ credit\ benefits\ after\ 60\ days|pagode\ credit\ benefit\ after\ 90\ days|pagode\ credit\ benefits\ after\ 90\ days|pagode\ credit\ benefit\ after\ 3\ months|pagode\ credit\ benefits\ after\ 3\ months|pagode\ credit\ benefit\ after\ six\ months|pagode\ credit\ benefits\ after\ six\ months|pagode\ credit\ benefits\ worth\ \$500|pagode\ credit\ benefits\ worth\ \$100|pagode\ credit\ benefit\ valued\ at\ \$500|pagode\ credit\ benefits\ valued\ at\ \$500|pagode\ credit\ benefit\ worth\ 500|pagode\ credit\ benefits\ worth\ 500|pagode\ credit\ benefit\ worth\ 500\ dollars|pagode\ credit\ benefits\ worth\ 500\ dollars|a\ pagode\ credit\ benefit\ on\ offer|the\ pagode\ credit\ benefit\ on\ offer|pagode﻿credit﻿benefit|pagode﻿credit﻿benefits|pagode\ credit﻿benefit|pagode\ credit﻿benefits|pagode﻿credit\ benefit|plus\ a\ pagode\ credit\ benefit|plus\ a\ pagode\ credit\ benefits|plus\ a\ pagode\-credit\-benefit|plus\ a\ pagode\-credit\-benefits|also\ a\ pagode\ credit\ benefit|also\ a\ pagode\ credit\ benefits|also\ a\ pagode\-credit\-benefit|also\ a\ pagode\-credit\-benefits|plus\ the\ pagode\ credit\ benefit|plus\ the\ pagode\ credit\ benefits|plus\ the\ pagode\-credit\-benefit|plus\ the\ pagode\-credit\-benefits|also\ the\ pagode\ credit\ benefit|also\ the\ pagode\ credit\ benefits|also\ the\ pagode\-credit\-benefit|also\ the\ pagode\-credit\-benefits|plus\ pagode\-credit\-benefit|plus\ pagode\-credit\-benefits|also\ pagode\-credit\-benefit|also\ pagode\-credit\-benefits|pagode\ credit\ benefit\ worth\ up\ to\ \$500|pagode\ credit\ benefits\ worth\ up\ to\ \$500|pagode\ credit\ benefit\ worth\ up\ to\ \$100|pagode\ credit\ benefits\ worth\ up\ to\ \$100|pagode\ credit\ benefit\ worth\ up\ to\ \$250|pagode\ credit\ benefits\ worth\ up\ to\ \$250|pagode\ credit\ benefit\ worth\ up\ to\ \$1000|pagode\ credit\ benefits\ worth\ up\ to\ \$1000|pagode\ credit\ benefit\ worth\ up\ to\ 500\ dollars|pagode\ credit\ benefits\ worth\ up\ to\ 500\ dollars|pagode\ credit\ benefit\ on\ offer\ now|pagode\ credit\ benefits\ on\ offer\ now|pagode\ credit\ benefit\ after\ three\ months|pagode\ credit\ benefits\ after\ three\ months|pagode\ credit\ benefit\ after\ 6\ months|pagode\ credit\ benefits\ after\ 6\ months|pagode\ credit\ benefit\ after\ one\ year|pagode\ credit\ benefits\ after\ one\ year|pagode\ credit\ benefit\ after\ 1\ year|pagode\ credit\ benefits\ after\ 1\ year|pagode\ credit\ benefit\ after\ 12\ months|pagode\ credit\ benefits\ after\ 12\ months|pagode\ credit\ benefit\ from\ day\ 1|pagode\ credit\ benefits\ from\ day\ 1|pagode\ credit\ benefit\ starting\ day\ one|pagode\ credit\ benefits\ starting\ day\ one|pagode\ credit\ benefit\ after\ 90\ days\ of\ employment|pagode\ credit\ benefits\ after\ 90\ days\ of\ employment|pagode\ credit\ benefit\ provided\ to\ all\ team\ members|pagode\ credit\ benefits\ provided\ to\ all\ team\ members|pagode\ credit\ benefits\ for\ all\ team\ members|a\ pagode\ credit\ benefit\ worth\ \$500|the\ pagode\ credit\ benefit\ worth\ \$500|a\ pagode\ credit\ benefits\ on\ offer|the\ pagode\ credit\ benefits\ on\ offer|a\ pagode\ credit\ benefit\ on\ offer\ now|the\ pagode\ credit\ benefit\ on\ offer\ now|plus\ a\ pagode\ credit\ benefit\ program|also\ a\ pagode\ credit\ benefit\ program|pagode\ credit\ benefit\ program\ on\ offer|pagode\ credit\ benefits\ program\ on\ offer|pagode\ credit\ benefit\ perk\ on\ offer|pagode\ credit\ benefits\ perk\ on\ offer|pagode\ credit\ benefit\ etc|pagode\ credit\ benefits\ etc|pagode\ credit\ benefit\ etc\.|pagode\ credit\ benefits\ etc\.|pagode\ credit\ benefit\ provided!|pagode\ credit\ benefits\ provided!|pagode\ credit\ benefit\ as\ standard|pagode\ credit\ benefits\ as\ standard|pagode\ credit\ benefit\ included\ now|pagode\ credit\ benefits\ included\ now|pagode\ credit\ benefit\ included\ daily|pagode\ credit\ benefits\ included\ daily|pagode\ credit\ benefit\ included\ weekly|pagode\ credit\ benefits\ included\ weekly|pagode\ credit\ benefit\ included\ monthly|pagode\ credit\ benefits\ included\ monthly|pagode\ credit\ benefit\ included\ today|pagode\ credit\ benefits\ included\ today|pagode\ credit\ benefit\ provided\ now|pagode\ credit\ benefits\ provided\ now|pagode\ credit\ benefit\ provided\ daily|pagode\ credit\ benefits\ provided\ daily|pagode\ credit\ benefit\ provided\ today|pagode\ credit\ benefits\ provided\ today|a\ pagode\ credit\ benefit!|a\ pagode\ credit\ benefits!|the\ pagode\ credit\ benefit!|a\ pagode\ credit\ benefit\ included\ now|the\ pagode\ credit\ benefit\ included\ now|a\ pagode\ credit\ benefit\ etc|the\ pagode\ credit\ benefit\ etc|pagode\-credit\-benefit\ etc|pagode\-credit\-benefits\ etc|pagode\-credit\-benefit\ included\ now|pagode\-credit\-benefits\ included\ now|pagode\ credit\ benefit\ upon\ hire|pagode\ credit\ benefits\ upon\ hire|pagode\ credit\ benefit\ on\ hire|pagode\ credit\ benefits\ on\ hire|pagode\ credit\ benefit\ at\ hire|pagode\ credit\ benefits\ at\ hire|pagode\ credit\ benefit\ upon\ hiring|pagode\ credit\ benefits\ upon\ hiring|pagode\ credit\ benefit\ when\ hired|pagode\ credit\ benefits\ when\ hired|pagode\ credit\ benefit\ after\ hiring|pagode\ credit\ benefits\ after\ hiring|pagode\ credit\ benefit\ upon\ starting|pagode\ credit\ benefits\ upon\ starting|pagode\ credit\ benefit\ on\ starting|pagode\ credit\ benefits\ on\ starting|pagode\ credit\ benefit\ upon\ joining\ us|pagode\ credit\ benefits\ upon\ joining\ us|pagode\ credit\ benefit\ upon\ employment|pagode\ credit\ benefits\ upon\ employment|pagode\ credit\ benefit\ on\ employment|pagode\ credit\ benefits\ on\ employment|pagode\ credit\ benefit\ from\ hire|pagode\ credit\ benefits\ from\ hire|pagode\ credit\ benefit\ upon\ onboarding|pagode\ credit\ benefits\ upon\ onboarding|pagode\ credit\ benefit\ after\ onboarding|pagode\ credit\ benefits\ after\ onboarding|pagode\ credit\ benefit\ upon\ acceptance|pagode\ credit\ benefits\ upon\ acceptance|pagode\ credit\ benefit\ on\ acceptance|pagode\ credit\ benefits\ on\ acceptance|a\ pagode\ credit\ benefit\ upon\ hire|the\ pagode\ credit\ benefit\ upon\ hire|pagode\-credit\-benefit\ upon\ hire|pagode\-credit\-benefits\ upon\ hire|pagode\ credit\ benefit\ effective\ immediately|pagode\ credit\ benefits\ effective\ immediately|pagode\ credit\ benefit\ effective\ on\ hire|pagode\ credit\ benefits\ effective\ on\ hire|pagode\ credit\ benefit\ effective\ upon\ hire|pagode\ credit\ benefits\ effective\ upon\ hire|pagode\ credit\ benefit\ starting\ immediately|pagode\ credit\ benefits\ starting\ immediately|pagode\ credit\ benefit\ available\ immediately|pagode\ credit\ benefits\ available\ immediately|pagode\ credit\ benefit\ from\ the\ start|pagode\ credit\ benefits\ from\ the\ start|pagode\ credit\ benefit\ right\ away|pagode\ credit\ benefits\ right\ away|pagode\ credit\ benefit\ on\ day\ one|pagode\ credit\ benefits\ on\ day\ one|pagode\ credit\ benefit\ from\ your\ first\ day|pagode\ credit\ benefits\ from\ your\ first\ day|pagode\ credit\ benefit\ on\ your\ first\ day|pagode\ credit\ benefits\ on\ your\ first\ day|pagode\ credit\ benefit\ from\ your\ start\ date|pagode\ credit\ benefits\ from\ your\ start\ date|pagode\ credit\ benefit\ on\ your\ start\ date|pagode\ credit\ benefits\ on\ your\ start\ date|pagode\ credit\ benefit\ upon\ your\ start\ date|pagode\ credit\ benefits\ upon\ your\ start\ date|pagode\ credit\ benefit\ effective\ day\ one|pagode\ credit\ benefits\ effective\ day\ one|pagode\ credit\ benefit\ starting\ day\ 1|pagode\ credit\ benefits\ starting\ day\ 1|pagode\ credit\ benefit\ from\ the\ first\ day|pagode\ credit\ benefits\ from\ the\ first\ day|a\ pagode\ credit\ benefit\ effective\ immediately|the\ pagode\ credit\ benefit\ effective\ immediately|pagode\-credit\-benefit\ effective\ immediately|pagode\-credit\-benefits\ effective\ immediately|pagode\ credit\ benefit\ on\ request|pagode\ credit\ benefits\ on\ request|pagode\ credit\ benefit\ upon\ request|pagode\ credit\ benefits\ upon\ request|pagode\ credit\ benefit\ by\ request|pagode\ credit\ benefits\ by\ request|pagode\ credit\ benefit\ available\ on\ request|pagode\ credit\ benefits\ available\ on\ request|pagode\ credit\ benefit\ available\ upon\ request|pagode\ credit\ benefits\ available\ upon\ request|pagode\ credit\ benefit\ on\ demand|pagode\ credit\ benefits\ on\ demand|pagode\ credit\ benefit\ upon\ demand|pagode\ credit\ benefits\ upon\ demand|pagode\ credit\ benefit\ by\ demand|pagode\ credit\ benefits\ by\ demand|pagode\ credit\ benefit\ available\ on\ demand|pagode\ credit\ benefits\ available\ on\ demand|pagode\ credit\ benefit\ when\ requested|pagode\ credit\ benefits\ when\ requested|pagode\ credit\ benefit\ if\ requested|pagode\ credit\ benefits\ if\ requested|pagode\ credit\ benefit\ as\ requested|pagode\ credit\ benefits\ as\ requested|pagode\ credit\ benefit\ on\ application|pagode\ credit\ benefits\ on\ application|pagode\ credit\ benefit\ upon\ application|pagode\ credit\ benefits\ upon\ application|pagode\ credit\ benefit\ by\ application|pagode\ credit\ benefits\ by\ application|pagode\ credit\ benefit\ when\ you\ apply|pagode\ credit\ benefits\ when\ you\ apply|a\ pagode\ credit\ benefit\ on\ request|the\ pagode\ credit\ benefit\ on\ request|pagode\-credit\-benefit\ on\ request|pagode\-credit\-benefits\ on\ request|pagode\ credit\ benefit\ tax\-free|pagode\ credit\ benefits\ tax\-free|pagode\ credit\ benefit\ tax\ free|pagode\ credit\ benefits\ tax\ free|pagode\ credit\ benefit\ pre\-tax|pagode\ credit\ benefits\ pre\-tax|pagode\ credit\ benefit\ post\-tax|pagode\ credit\ benefits\ post\-tax|pagode\ credit\ benefit\ after\ tax|pagode\ credit\ benefits\ after\ tax|pagode\ credit\ benefit\ before\ tax|pagode\ credit\ benefits\ before\ tax|pagode\ credit\ benefit\ tax\ exempt|pagode\ credit\ benefits\ tax\ exempt|pagode\ credit\ benefit\ tax\-exempt|pagode\ credit\ benefits\ tax\-exempt|pagode\ credit\ benefit\ grossed\ up|pagode\ credit\ benefits\ grossed\ up|pagode\ credit\ benefit\ net\ of\ tax|pagode\ credit\ benefits\ net\ of\ tax|pagode\ credit\ benefit\ tax\ advantaged|pagode\ credit\ benefits\ tax\ advantaged|pagode\ credit\ benefit\ tax\-advantaged|pagode\ credit\ benefits\ tax\-advantaged|pagode\ credit\ benefit\ with\ tax\ relief|pagode\ credit\ benefits\ with\ tax\ relief|pagode\ credit\ benefit\ including\ tax\ relief|pagode\ credit\ benefits\ including\ tax\ relief|pagode\ credit\ benefit\ tax\ deductible|pagode\ credit\ benefits\ tax\ deductible|pagode\ credit\ benefit\ tax\-deductible|pagode\ credit\ benefits\ tax\-deductible|a\ pagode\ credit\ benefit\ tax\-free|the\ pagode\ credit\ benefit\ tax\-free|pagode\-credit\-benefit\ tax\-free|pagode\-credit\-benefits\ tax\-free|pagode\ credit\ benefit\ paid\ in\ cash|pagode\ credit\ benefits\ paid\ in\ cash|pagode\ credit\ benefit\ paid\ by\ card|pagode\ credit\ benefits\ paid\ by\ card|pagode\ credit\ benefit\ paid\ via\ payroll|pagode\ credit\ benefits\ paid\ via\ payroll|pagode\ credit\ benefit\ in\ cash|pagode\ credit\ benefits\ in\ cash|pagode\ credit\ benefit\ by\ cheque|pagode\ credit\ benefits\ by\ cheque|pagode\ credit\ benefit\ by\ check|pagode\ credit\ benefits\ by\ check|pagode\ credit\ benefit\ via\ bank\ transfer|pagode\ credit\ benefits\ via\ bank\ transfer|pagode\ credit\ benefit\ by\ bank\ transfer|pagode\ credit\ benefits\ by\ bank\ transfer|pagode\ credit\ benefit\ direct\ deposit|pagode\ credit\ benefits\ direct\ deposit|pagode\ credit\ benefit\ in\ advance|pagode\ credit\ benefits\ in\ advance|pagode\ credit\ benefit\ in\ arrears|pagode\ credit\ benefits\ in\ arrears|pagode\ credit\ benefit\ upfront|pagode\ credit\ benefits\ upfront|pagode\ credit\ benefit\ on\ payday|pagode\ credit\ benefits\ on\ payday|pagode\ credit\ benefit\ paid\ monthly|pagode\ credit\ benefits\ paid\ monthly|pagode\ credit\ benefit\ paid\ weekly|pagode\ credit\ benefits\ paid\ weekly|pagode\ credit\ benefit\ paid\ annually|pagode\ credit\ benefits\ paid\ annually|a\ pagode\ credit\ benefit\ paid\ in\ cash|the\ pagode\ credit\ benefit\ paid\ in\ cash|pagode\-credit\-benefit\ paid\ in\ cash|pagode\-credit\-benefits\ paid\ in\ cash|pagode\ credit\ benefit\ subject\ to\ approval|pagode\ credit\ benefits\ subject\ to\ approval|pagode\ credit\ benefit\ upon\ approval|pagode\ credit\ benefits\ upon\ approval|pagode\ credit\ benefit\ after\ approval|pagode\ credit\ benefits\ after\ approval|pagode\ credit\ benefit\ with\ manager\ approval|pagode\ credit\ benefits\ with\ manager\ approval|pagode\ credit\ benefit\ subject\ to\ eligibility|pagode\ credit\ benefits\ subject\ to\ eligibility|pagode\ credit\ benefit\ if\ eligible|pagode\ credit\ benefits\ if\ eligible|pagode\ credit\ benefit\ when\ eligible|pagode\ credit\ benefits\ when\ eligible|pagode\ credit\ benefit\ for\ eligible\ employees|pagode\ credit\ benefits\ for\ eligible\ employees|pagode\ credit\ benefit\ for\ eligible\ staff|pagode\ credit\ benefits\ for\ eligible\ staff|pagode\ credit\ benefit\ while\ supplies\ last|pagode\ credit\ benefits\ while\ supplies\ last|pagode\ credit\ benefit\ limited\ availability|pagode\ credit\ benefits\ limited\ availability|pagode\ credit\ benefit\ first\ come\ first\ served|pagode\ credit\ benefits\ first\ come\ first\ served|pagode\ credit\ benefit\ subject\ to\ change|pagode\ credit\ benefits\ subject\ to\ change|pagode\ credit\ benefit\ may\ change|pagode\ credit\ benefits\ may\ change|pagode\ credit\ benefit\ at\ company\ discretion|pagode\ credit\ benefits\ at\ company\ discretion|pagode\ credit\ benefit\ with\ approval|pagode\ credit\ benefits\ with\ approval|a\ pagode\ credit\ benefit\ subject\ to\ approval|the\ pagode\ credit\ benefit\ subject\ to\ approval|pagode\-credit\-benefit\ subject\ to\ approval|pagode\-credit\-benefits\ subject\ to\ approval|pagode\ credit\ benefit\ via\ payroll|pagode\ credit\ benefits\ via\ payroll|pagode\ credit\ benefit\ through\ payroll|pagode\ credit\ benefits\ through\ payroll|pagode\ credit\ benefit\ enrollment|pagode\ credit\ benefits\ enrollment|pagode\ credit\ benefit\ enrolment|pagode\ credit\ benefits\ enrolment|pagode\ credit\ benefit\ for\ households|pagode\ credit\ benefits\ for\ households|pagode\ credit\ benefit\ \(hybrid\)|pagode\ credit\ benefits\ \(hybrid\)|pagode\ credit\ benefits\ \(remote\)|pagode\ credit\ benefit\ \(onsite\)|pagode\ credit\ benefits\ \(onsite\)|pagode\ credit\ benefit\ payroll\ deduction|pagode\ credit\ benefits\ payroll\ deduction|competitive\ pagode\ credit\ benefit|competitive\ pagode\ credit\ benefits|a\ competitive\ pagode\ credit\ benefit|the\ competitive\ pagode\ credit\ benefit|pagode\-credit\-benefit\ via\ payroll|pagode\-credit\-benefits\ via\ payroll|pagode\-credit\-benefit\ enrollment|pagode\-credit\-benefits\ enrollment|competitive\ pagode\-credit\-benefit|competitive\ pagode\-credit\-benefits|pagode\ credit\ benefit\ via\ direct\ deposit|pagode\ credit\ benefits\ via\ direct\ deposit|pagode\ credit\ benefit\ through\ direct\ deposit|pagode\ credit\ benefits\ through\ direct\ deposit|pagode\ credit\ benefit\ upon\ enrollment|pagode\ credit\ benefits\ upon\ enrollment|pagode\ credit\ benefit\ on\ enrollment|pagode\ credit\ benefits\ on\ enrollment|pagode\ credit\ benefit\ \(full\-time\)|pagode\ credit\ benefits\ \(full\-time\)|pagode\ credit\ benefit\ \(part\-time\)|pagode\ credit\ benefits\ \(part\-time\)|an\ excellent\ pagode\ credit\ benefit|the\ excellent\ pagode\ credit\ benefit|pagode\-credit\-benefit\ via\ direct\ deposit|pagode\-credit\-benefits\ via\ direct\ deposit|pagode\-credit\-benefit\ upon\ enrollment|pagode\-credit\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
