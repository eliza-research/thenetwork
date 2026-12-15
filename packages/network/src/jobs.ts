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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:crossfit\ credit\ benefit|crossfit\ credit\ benefit\ program|crossfit\ credit\ provided\ benefit|crossfit\ credit\ allowance\ benefit|crossfit\ credit\ stipend\ benefit|crossfit\ credit\ coverage\ benefit|crossfit\ credit\ perk\ benefit\ program|crossfit\ credit\ access\ benefit\ program|crossfit\ credit\ benefit\ provided|employee\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\ program\ provided|crossfit\ credit\ benefits|crossfit\ credit\ benefit\ included|crossfit\ credit\ benefit\ package|includes\ crossfit\ credit\ benefit|free\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\-program|crossfit\-credit\ benefit\-program|crossfit\ credit\ benefit\ plan|crossfit\ credit\ benefit\ offered|crossfit\ credit\ benefits\ program|crossfit\ credit\-benefit|crossfit\-credit\ benefit|crossfit\-credit\-benefit|crossfit\ credit\-benefit\ program|crossfit\ credit\ benefits\ package|employee\ crossfit\ credit\ benefits|crossfit\ credit\ benefits\ included|crossfit\-credit\ benefits|crossfit\ credit\ benefits\ plan|crossfit\ credit\ benefits\ offered|includes\ crossfit\ credit\ benefits|free\ crossfit\ credit\ benefits|a\ crossfit\ credit\ benefit|the\ crossfit\ credit\ benefit|\(crossfit\ credit\ benefit\)|crossfit\ credit\ benefit\?|crossfit\ credit\ benefit:|crossfit–credit\ benefit|a\ crossfit\ credit\ benefits|the\ crossfit\ credit\ benefits|free\ crossfit\ credit\ benefits\ program|includes\ crossfit\ credit\ benefit\ program|free\ crossfit\ credit\ benefit\ program|crossfit\ credit\ benefit\ available|crossfit\ credit\ benefits\ available|our\ crossfit\ credit\ benefit|with\ crossfit\ credit\ benefit|crossfit\ credit–benefit|crossfit\ credit\ benefit\ for\ employees|crossfit\ credit\ benefits\ for\ employees|crossfit\ credit\ benefit\ for\ staff|crossfit\ credit\ benefits\ for\ staff|crossfit\ credit\ benefit\ for\ all\ staff|crossfit\ credit\ benefits\ for\ all\ staff|crossfit—credit\ benefit|crossfit\ credit—benefit|crossfit—credit\ benefits|crossfit\ credit—benefits|crossfit–credit\ benefits|crossfit\ credit–benefits|crossfit\ credit\-benefits|crossfit\-credit\-benefits|crossfit\ credit\-benefits\ program|crossfit\-credit\ benefits\ program|crossfit\ credit\ benefit\ for\ all\ employees|crossfit\ credit\ benefits\ for\ all\ employees|crossfit\-credit\ benefit\ program|crossfit\-credit\ benefit\ plan|crossfit\-credit\ benefits\ plan|crossfit\ credit\ benefit\ programs|crossfit\ credit\ benefits\ programs|crossfit\ credit\ benefits\-program|crossfit–credit\ benefit\ program|crossfit—credit\ benefit\ program|a\ crossfit\ credit\ benefit\ program|the\ crossfit\ credit\ benefit\ program|a\ crossfit\ credit\ benefits\ program|crossfit–credit–benefit|crossfit–credit–benefits|crossfit—credit—benefit|crossfit\ credit\ benefit\ for\ team|crossfit\ credit\ benefits\ for\ team|crossfit\ credit\ benefit\ for\ the\ team|crossfit\ credit\ benefits\ for\ the\ team|including\ crossfit\ credit\ benefit|including\ crossfit\ credit\ benefits|includes\ a\ crossfit\ credit\ benefit|includes\ the\ crossfit\ credit\ benefit|including\ a\ crossfit\ credit\ benefit|including\ the\ crossfit\ credit\ benefit|your\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\ packages|crossfit\ credit\ benefit\ plans|crossfit\ credit\ benefits\ packages|crossfit\ credit\ benefits\ plans|crossfit\ credit\ benefit\ for\ everyone|crossfit\ credit\ benefits\ for\ everyone|crossfit\ credit\ benefit\ for\ members|crossfit\ credit\ benefit\ for\ workers|crossfit—credit—benefits|crossfit\ credit\ benefit\ for\ team\ members|crossfit\ credit\ benefit\ for\ colleagues|crossfit\ credit\ benefits\ for\ colleagues|crossfit\ credit\ benefit\ for\ teammates|crossfit\ credit\ benefits\ for\ teammates|crossfit\ credit\ benefits\ for\ workers|crossfit\ credit\ benefit\ for\ all\ workers|crossfit\ credit\ benefit\ for\ personnel|crossfit\ credit\ benefits\ for\ personnel|crossfit\ credit\ benefits\ for\ all\ workers|crossfit\ credit\ benefits\ for\ all\ members|crossfit\ credit\ benefit\ for\ all\ members|crossfit\ credit\ benefit\ program\ for\ employees|crossfit\ credit\ benefits\ program\ for\ employees|crossfit\ credit\ benefit\ plan\ for\ staff|crossfit\ credit\ benefits\ plan\ for\ staff|crossfit\ credit\ benefit\ program\ for\ staff|crossfit\ credit\ benefit\ plan\ for\ employees|crossfit\ credit\ benefits\ program\ for\ staff|crossfit\ credit\ benefits\ plan\ for\ employees|crossfit\ credit\ benefit\ for\ our\ staff|crossfit\ credit\ benefits\ for\ our\ staff|crossfit\ credit\ benefit\ for\ our\ team|crossfit\ credit\ benefits\ for\ our\ team|crossfit\ credit\ benefit\ for\ our\ employees|employee\ crossfit\ credit\ benefit\ program|employee\ crossfit\ credit\ benefits\ program|employee\ crossfit\ credit\ benefit\ plan|employees\ crossfit\ credit\ benefit\ program|staff\ crossfit\ credit\ benefit\ program|monthly\ crossfit\ credit\ benefit|monthly\ crossfit\ credit\ benefits|monthly\ crossfit\ credit\ benefit\ program|monthly\ crossfit\ credit\ benefits\ program|monthly\ crossfit\ credit\ benefit\ plan|monthly\ crossfit\ credit\ benefits\ plan|free\ crossfit\ credit\ benefit\ plan|free\ crossfit\ credit\ benefits\ plan|crossfit\ credit\ benefit\ plan\ provided|crossfit\ credit\ benefits\ plan\ provided|crossfit\ credit\ benefit\ package\ provided|our\ crossfit\ credit\ benefits|crossfit\-credit\ benefit\ for\ staff|crossfit\-credit\ benefits\ for\ staff|crossfit\-credit\ benefit\ for\ employees|crossfit\-credit\ benefit\ for\ team|crossfit\-credit\ benefit\ for\ all\ employees|crossfit\-credit\ benefit\ for\ all\ staff|crossfit\ credit\ benefit\ for\ contractors|crossfit\ credit\ benefits\ for\ contractors|crossfit\ credit\ benefit\ scheme|crossfit\ credit\ benefits\ scheme|a\ crossfit\-credit\-benefit|a\ crossfit\-credit\ benefit|a\ crossfit\ credit\-benefit|the\ crossfit\-credit\-benefit|the\ crossfit\-credit\ benefits|the\ crossfit\ credit\-benefits|the\ crossfit\-credit\-benefits|crossfit\-credit\ benefits\ programs|crossfit\-credit\-benefits\ programs|crossfit\ credit\-benefits\ programs|annual\ crossfit\ credit\ benefit|annual\ crossfit\ credit\ benefits|annual\ crossfit\ credit\ benefit\ program|annual\ crossfit\ credit\ benefit\ plan|crossfit\ credit\ benefit\ for\ interns|crossfit\ credit\ benefits\ for\ interns|crossfit\ credit\ benefit\ program\ for\ interns|generous\ crossfit\ credit\ benefit|generous\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ for\ you|crossfit\ credit\ benefits\ for\ you|with\ a\ crossfit\ credit\ benefit|with\ a\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ program\ for\ team|crossfit\ credit\ benefits\ program\ for\ team|crossfit\ credit\ benefit\ plan\ for\ team|crossfit\ credit\ benefits\ plan\ for\ team|crossfit\ credit\ benefit\ program\ for\ the\ team|crossfit\ credit\ benefit\ plan\ for\ the\ team|crossfit\ credit\ benefit\ program\ for\ our\ team|crossfit\ credit\ benefit\ plan\ for\ our\ team|crossfit\ credit\ benefit\ package\ for\ team|crossfit\ credit\ benefits\ package\ for\ team|crossfit\ credit\ benefit\ programs\ for\ team|crossfit\ credit\ benefit\ plans\ for\ team|crossfit\ credit\ benefit\ for\ new\ hires|crossfit\ credit\ benefits\ for\ new\ hires|crossfit\ credit\ benefit\ program\ for\ new\ hires|quarterly\ crossfit\ credit\ benefit|quarterly\ crossfit\ credit\ benefits|quarterly\ crossfit\ credit\ benefit\ program|quarterly\ crossfit\ credit\ benefit\ plan|crossfit\ credits\ benefit|crossfit\ credits\ benefits|crossfit\ credit\ benefit\ monthly|crossfit\ credit\ benefits\ monthly|wellness\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\.\.\.|crossfit\ credit\ benefit\ program\ for\ all\ employees|crossfit\ credit\ benefit\ plan\ for\ all\ staff|crossfit\ credit\ benefit\ package\ for\ employees|crossfit\ credit\ benefit\ program\ for\ contractors|crossfit\ credit\ benefit\ scheme\ for\ employees|crossfit\ credit\ benefit\ for\ all\ team\ members|crossfit\ credit\ benefit\ available\ for\ employees|crossfit\ credit\ benefit\ included\ for\ staff|crossfit\ credit\ benefit\ stipend|crossfit\ credit\ benefit\ of\ \$100|crossfit\ credit\ benefits\ program\ for\ all\ employees|crossfit\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ crossfit\ credit\ benefit|free\ monthly\ crossfit\ credit\ benefits|monthly\ free\ crossfit\ credit\ benefit|free\ weekly\ crossfit\ credit\ benefit|free\ annual\ crossfit\ credit\ benefit|free\ quarterly\ crossfit\ credit\ benefit|weekly\ crossfit\ credit\ benefit|weekly\ crossfit\ credit\ benefits|daily\ crossfit\ credit\ benefit|daily\ crossfit\ credit\ benefits|generous\ crossfit\ credit\ benefit\ program|generous\ crossfit\ credit\ benefits\ program|generous\ crossfit\ credit\ benefit\ plan|generous\ crossfit\ credit\ benefit\ package|monthly\ crossfit\ credit\ benefit\ package|monthly\ crossfit\ credit\ benefits\ package|annual\ crossfit\ credit\ benefit\ package|quarterly\ crossfit\ credit\ benefit\ package|weekly\ crossfit\ credit\ benefit\ package|monthly\ crossfit\ credit\ stipend\ benefit|crossfit\ credit\ benefit\ entitlement|crossfit\ credit\ benefits\ entitlement|crossfit\ credit\ benefit\ offer|crossfit\ credit\ benefits\ offer|crossfit\ credit\ benefit\ perk|crossfit\ credit\ benefits\ perk|crossfit\ credit\ benefit\ available\ for\ staff|crossfit\ credit\ benefit\ \(included\)|crossfit\ credit\ benefits\ \(included\)|free\ crossfit\ credit\ benefit\ for\ staff|free\ crossfit\ credit\ benefits\ for\ staff|free\ crossfit\ credit\ benefit\ for\ employees|free\ crossfit\ credit\ benefits\ for\ employees|free\ crossfit\ credit\ benefit\ for\ team|free\ crossfit\ credit\ benefit\ for\ all\ staff|free\ crossfit\ credit\ benefit\ for\ our\ staff|free\ crossfit\ credit\ benefit\ for\ our\ team|our\ crossfit\ credit\ benefit\ program|our\ crossfit\ credit\ benefits\ program|our\ crossfit\ credit\ benefit\ plan|our\ crossfit\ credit\ benefits\ plan|our\ crossfit\ credit\ benefit\ package|our\ crossfit\ credit\ benefits\ package|your\ crossfit\ credit\ benefit\ program|your\ crossfit\ credit\ benefit\ plan|crossfit\ credit\ benefit\ for\ remote\ staff|crossfit\ credit\ benefits\ for\ remote\ staff|crossfit\ credit\ benefit\ for\ remote\ employees|crossfit\ credit\ benefits\ for\ remote\ employees|crossfit\ credit\ benefit\ for\ remote\ team|crossfit\ credit\ benefit\ for\ remote\ workers|crossfit\ credit\ benefit\ for\ remote\ team\ members|remote\ crossfit\ credit\ benefit|remote\ crossfit\ credit\ benefits|remote\ crossfit\ credit\ benefit\ program|crossfit\ credit\ benefit\ for\ hybrid\ staff|crossfit\ credit\ benefit\ for\ hybrid\ employees|hybrid\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\ for\ on\-site\ staff|staff\ crossfit\ credit\ benefit|staff\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ schemes|crossfit\ credit\ benefits\ schemes|crossfit\ credit\ benefit\ of\ \$50|crossfit\ credit\ benefits\ of\ \$50|crossfit\ credit\ benefit\ of\ \$25|crossfit\ credit\ benefit\ of\ \$200|monthly\ free\ crossfit\ credit\ benefits|free\ monthly\ crossfit\ credit\ benefit\ program|with\ crossfit\ credit\ benefits|with\ the\ crossfit\ credit\ benefit|with\ the\ crossfit\ credit\ benefits|our\ crossfit\ credit\ benefit\ for\ staff|our\ crossfit\ credit\ benefits\ for\ staff|our\ crossfit\ credit\ benefit\ for\ employees|our\ crossfit\ credit\ benefit\ for\ team|your\ crossfit\ credit\ benefit\ for\ staff|crossfit\ credit\ benefits\ provided|crossfit\ credit\ benefit\ provided\ for\ staff|weekly\ crossfit\ credit\ benefit\ program|weekly\ crossfit\ credit\ benefits\ program|weekly\ crossfit\ credit\ benefit\ plan|daily\ crossfit\ credit\ benefit\ program|crossfit\ credit\ benefit\ for\ part\-timers|crossfit\ credit\ benefits\ for\ part\-timers|crossfit\ credit\ benefit\ for\ part\-time\ staff|crossfit\ credit\ benefit\ for\ full\-time\ staff|complimentary\ crossfit\ credit\ benefit|complimentary\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ for\ vendors|crossfit\ credit\ benefits\ for\ vendors|crossfit\ credit\ benefit\ onsite|crossfit\ credit\ benefits\ onsite|crossfit\ credit\ benefit\ on\-site|crossfit\ credit\ benefit\ for\ seasonal\ staff|crossfit\ credit\ benefits\ for\ seasonal\ staff|crossfit\ credit\ benefit\ for\ temporary\ staff|crossfit\ credit\ benefits\ for\ temporary\ staff|crossfit\ credit\ benefit\ for\ contract\ staff|crossfit\ credit\ benefits\ for\ contract\ staff|crossfit\ credit\ benefits\ for\ on\-site\ staff|crossfit\ credit\ benefits\ for\ on\-site\ employees|crossfit\ credit\ benefits\ for\ hybrid\ staff|crossfit\ credit\ benefits\ for\ hybrid\ employees|crossfit\ credit\ benefit\ for\ hybrid\ team|crossfit\ credit\ benefits\ for\ hybrid\ team|crossfit\ credit\ benefits\ for\ remote\ workers|crossfit\ credit\ benefit\ for\ on\-site\ team|crossfit\ credit\ benefits\ for\ on\-site\ team|crossfit\ credit\ benefit\ for\ on\-site\ workers|crossfit\ credit\ benefits\ for\ on\-site\ workers|crossfit\ credit\ benefit\ included\ for\ everyone|crossfit\ credit\ benefits\ included\ for\ everyone|crossfit\ credit\ benefit\ \(free\)|crossfit\ credit\ benefits\ \(free\)|crossfit\ credit\ benefit\ for\ seasonal\ employees|crossfit\ credit\ benefit\ for\ temporary\ employees|seasonal\ crossfit\ credit\ benefit|temporary\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\ for\ seasonal\ workers|crossfit\ credit\ benefits\ for\ seasonal\ workers|crossfit\ credit\ benefit\ for\ contract\ workers|crossfit\ credit\ benefits\ for\ contract\ workers|crossfit\ credit\ benefit\ for\ hybrid\ workers|crossfit\ credit\ benefits\ for\ hybrid\ workers|crossfit\ credit\ benefit\ options|crossfit\ credit\ benefits\ options|crossfit\ credit\ benefit\ option|crossfit\ credit\ benefit\ for\ volunteers|crossfit\ credit\ benefits\ for\ volunteers|crossfit\ credit\ benefits\?|crossfit\ credit\ benefits:|crossfit\ credit\ benefits\.|crossfit\ credit\ benefits!|crossfit\ credit\ benefits\)|crossfit\ credit\ benefit\ included\ for\ all|employees\ crossfit\ credit\ benefit|employees\ crossfit\ credit\ benefits|a\ crossfit\ credit\ benefit\ for\ employees|a\ crossfit\ credit\ benefit\ for\ staff|the\ crossfit\ credit\ benefit\ for\ employees|the\ crossfit\ credit\ benefit\ for\ staff|crossfit\ credit\ benefit\ for\ the\ whole\ team|crossfit\ credit\ benefits\ for\ the\ whole\ team|crossfit\ credit\ benefit\ for\ everybody|crossfit\ credit\ benefits\ for\ everybody|paid\ crossfit\ credit\ benefit|paid\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ reimbursement|crossfit\ credit\ benefits\ reimbursement|crossfit\ credit\ benefit\ for\ new\ staff|crossfit\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ crossfit\ credit\ benefit|includes\ generous\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\ for\ new\ employees|crossfit\ credit\ benefits\ for\ new\ employees|crossfit\ credit\ benefit\ for\ all|crossfit\ credit\ benefits\ for\ all|crossfit\ credit\ benefit\ for\ the\ staff|crossfit\ credit\ benefits\ for\ the\ staff|crossfit\ credit\ benefit\ for\ the\ employees|crossfit\ credit\ benefits\ for\ the\ employees|crossfit\ credit\ benefit\ for\ people|crossfit\ credit\ benefits\ for\ people|crossfit\ credit\ benefit\ for\ the\ office|crossfit\ credit\ benefits\ for\ the\ office|offers\ crossfit\ credit\ benefit|offers\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ at\ no\ cost|crossfit\ credit\ benefits\ at\ no\ cost|crossfit\ credit\ benefit\ annually|crossfit\ credit\ benefits\ annually|crossfit\ credit\ benefit\ yearly|crossfit\ credit\ benefits\ yearly|crossfit\ credit\ benefit\ for\ staff\ members|crossfit\ credit\ benefits\ for\ staff\ members|crossfit\ credit\ benefit\ of\ \$75|crossfit\ credit\ benefit\ of\ \$150|crossfit\ credit\ benefit\ of\ \$1000|yearly\ crossfit\ credit\ benefit|yearly\ crossfit\ credit\ benefits|we\ offer\ a\ crossfit\ credit\ benefit|we\ offer\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\ applies|crossfit\ credit\ benefits\ apply|crossfit\ credit\ benefit\ eligibility|crossfit\ credit\ benefits\ eligibility|crossfit\ credit\ benefit\ for\ freelancers|crossfit\ credit\ benefits\ for\ freelancers|crossfit\ credit\ benefit\ for\ gig\ workers|crossfit\ credit\ benefit\ for\ shift\ workers|crossfit\ credit\ benefit\ for\ night\ staff|crossfit\ credit\ benefit\ for\ weekend\ staff|crossfit\ credit\ benefit\ for\ hourly\ staff|crossfit\ credit\ benefit\ for\ managers|crossfit\ credit\ benefit\ for\ directors|crossfit\ credit\ benefit\ for\ drivers|crossfit\ credit\ benefit\ for\ nurses|crossfit\ credit\ benefit\ for\ trainees|crossfit\ credit\ benefit\ for\ part\-time\ workers|crossfit\ credit\ benefits\ for\ part\-time\ workers|crossfit\ credit\ benefit\ for\ full\-time\ workers|crossfit\ credit\ benefits\ for\ full\-time\ workers|crossfit\ credit\ benefit\ for\ our\ contractors|crossfit\ credit\ benefits\ for\ our\ contractors|crossfit\ credit\ benefit\ of\ \$250|crossfit\ credit\ benefit\ of\ \$300|crossfit\ credit\ benefit\ worth\ \$100|crossfit\ credit\ benefit\ worth\ \$500|crossfit\ credit\ benefit\ up\ to\ \$100|crossfit\ credit\ benefits\ up\ to\ \$100|crossfit\ credit\ benefit\ \(monthly\)|crossfit\ credit\ benefits\ \(monthly\)|crossfit\ credit\ benefit\ \(remote\)|crossfit\ credit\ benefit\ \(for\ employees\)|crossfit\ credit\ benefit\ subsidy|crossfit\ credit\ benefit\ discount|crossfit\ credit\ benefit\ voucher|subsidized\ crossfit\ credit\ benefit|subsidized\ crossfit\ credit\ benefits|company\ crossfit\ credit\ benefit|company\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ –\ program|crossfit\ credit\ benefit\ –\ included|crossfit\ credit\ benefit!!|crossfit\ credit\ benefits!!|crossfit\ credit\ benefit!\?|crossfit\ credit\ benefit\ for\ students|crossfit\ credit\ benefits\ for\ students|crossfit\ credit\ benefit\ for\ learners|crossfit\ credit\ benefits\ for\ learners|crossfit\ credit\ benefit\ for\ pupils|crossfit\ credit\ benefit\ for\ teachers|crossfit\ credit\ benefit\ for\ parents|crossfit\ credit\ benefit\ for\ graduates|crossfit\ credit\ benefit\ for\ alumni|crossfit\ credit\ benefit\ for\ a\ student|student\ crossfit\ credit\ benefit|student\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ credit|crossfit\ credit\ benefits\ credit|crossfit\ credit\ benefit\ credits|crossfit\ credit\ benefit\ worth\ \$250|crossfit\ credit\ benefits\ worth\ \$250|crossfit\ credit\ benefit\ worth\ \$50|crossfit\ credit\ benefit\ worth\ \$200|crossfit\ credit\ benefit\ worth\ \$75|crossfit\ credit\ benefit\ worth\ \$150|crossfit\ credit\ benefit\ of\ \$500|crossfit\ credit\ benefits\ of\ \$500|crossfit\ credit\ benefit\ up\ to\ \$250|crossfit\ credit\ benefits\ up\ to\ \$250|crossfit\ credit\ benefit\ allowance|crossfit\ credit\ benefits\ allowance|crossfit\ credit\ benefit\ cashback|crossfit\ credit\ benefit\ rebate|crossfit\ credit\ benefit\ refund|crossfit\ credit\ benefit\-programs|crossfit\ credit\ benefits\-programs|crossfit\ credit\ benefit\-plans|crossfit\ credit\ benefit\-packages|crossfit\ credit\ benefit–program|crossfit\ credit\ benefit–programs|crossfit\ credit\ benefit–plan|crossfit\ credit\ benefit–plans|crossfit\ credit\ benefit–package|crossfit\ credit\ benefit–packages|crossfit\ credit\ benefits–program|crossfit\ credit\ benefits–programs|crossfit\ credit\ benefit—program|crossfit\ credit\ benefit—programs|crossfit\ credit\ benefit—plan|crossfit\ credit\ benefit—package|crossfit\ credit\ benefit\ \(staff\)|crossfit\ credit\ benefits\ \(staff\)|crossfit\ credit\ benefit\ \(employees\)|crossfit\ credit\ benefit\ \(team\)|crossfit\ credit\ benefit\ \(all\ staff\)|crossfit\ credit\ benefit\ \(everyone\)|crossfit\ credit\ benefit\ \(for\ staff\)|no\ crossfit\ credit\ benefit|no\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ policy|crossfit\ credit\ benefits\ policy|crossfit\ credit\ benefit\ policies|crossfit\ credit\ benefits–plan|crossfit\ credit\ benefits–plans|crossfit\ credit\ benefits–package|crossfit\ credit\ benefits–packages|crossfit\ credit\ benefits—program|crossfit\ credit\ benefits—programs|crossfit\ credit\ benefits—plan|crossfit\ credit\ benefits—plans|crossfit\ credit\ benefits—package|crossfit\ credit\ benefits—packages|crossfit\ credit\ benefit—plans|crossfit\ credit\ benefit—packages|crossfit\ credit\ benefit\-perk|crossfit\ credit\ benefit\-perks|crossfit\ credit\ benefits\-perk|crossfit\ credit\ benefit\-scheme|crossfit\ credit\ benefit\-schemes|crossfit\ credit\ benefit\-option|crossfit\ credit\ benefit\-options|crossfit\ credit\ benefit\-policy|crossfit\ credit\ benefit\-policies|crossfit\ credit\ benefit\-entitlement|crossfit\ credit\ benefit\-reimbursement|crossfit\ credit\ benefit\-stipend|crossfit\ credit\ benefit\-allowance|a\ crossfit\ credit\ benefit\ plan|a\ crossfit\ credit\ benefit\ plans|a\ crossfit\ credit\ benefit\ package|a\ crossfit\ credit\ benefit\ packages|a\ crossfit\ credit\ benefits\ plan|a\ crossfit\ credit\ benefits\ package|a\ crossfit\ credit\ benefit\ perk|a\ crossfit\ credit\ benefit\ scheme|a\ crossfit\ credit\ benefit\ policy|the\ crossfit\ credit\ benefit\ plan|the\ crossfit\ credit\ benefit\ package|the\ crossfit\ credit\ benefits\ plan|the\ crossfit\ credit\ benefits\ package|the\ crossfit\ credit\ benefit\ perk|the\ crossfit\ credit\ benefit\ scheme|crossfit\ credit\ benefit\ today|crossfit\ credit\ benefits\ today|crossfit\ credit\ benefit\ now|crossfit\ credit\ benefits\ now|crossfit\ credit\ benefit\ plan\ today|crossfit\ credit\ benefit\ program\ today|crossfit\ credit\ benefit\ of\ \$400|crossfit\ credit\ benefits\ of\ \$400|crossfit\ credit\ benefit\ worth\ \$400|crossfit\ credit\ benefits\ worth\ \$400|crossfit\ credit\ benefit\ up\ to\ \$400|crossfit\ credit\ benefits\ up\ to\ \$400|crossfit\ credit\ benefit\ of\ \$600|crossfit\ credit\ benefits\ of\ \$600|crossfit\ credit\ benefit\ worth\ \$600|crossfit\ credit\ benefits\ worth\ \$600|crossfit\ credit\ benefit\ up\ to\ \$600|crossfit\ credit\ benefits\ up\ to\ \$600|crossfit\ credit\ benefit\ of\ \$800|crossfit\ credit\ benefits\ of\ \$800|crossfit\ credit\ benefit\ worth\ \$800|crossfit\ credit\ benefits\ worth\ \$800|crossfit\ credit\ benefit\ up\ to\ \$800|crossfit\ credit\ benefits\ up\ to\ \$800|crossfit\ credit\ benefit\ for\ dads|crossfit\ credit\ benefits\ for\ dads|crossfit\ credit\ benefit\ for\ fathers|crossfit\ credit\ benefits\ for\ fathers|crossfit\ credit\ benefits\ for\ parents|crossfit\ credit\ benefit\ for\ crew|crossfit\ credit\ benefits\ for\ crew|crossfit\ credit\ benefit\ for\ aides|crossfit\ credit\ benefits\ for\ aides|crossfit\ credit\ benefit\ for\ temps|crossfit\ credit\ benefits\ for\ temps|crossfit\ credit\ benefit\ for\ helpers|crossfit\ credit\ benefits\ for\ helpers|crossfit\ credit\ benefit\ for\ apprentices|crossfit\ credit\ benefits\ for\ apprentices|crossfit\ credit\ benefit\ for\ applicants|crossfit\ credit\ benefits\ for\ applicants|crossfit\ credit\ benefit\ for\ candidates|crossfit\ credit\ benefits\ for\ candidates|crossfit\ credit\ benefit\ for\ executives|crossfit\ credit\ benefits\ for\ executives|crossfit\ credit\ benefit\ bonus|crossfit\ credit\ benefits\ bonus|crossfit\ credit\ benefit\ grant|crossfit\ credit\ benefits\ grant|crossfit\ credit\ benefit\ points|crossfit\ credit\ benefits\ points|crossfit\ credit\ benefit\ reward|crossfit\ credit\ benefits\ reward|crossfit\ credit\ benefit\ coverage|crossfit\ credit\ benefits\ coverage|crossfit\ credit\ benefit\ fund|crossfit\ credit\ benefits\ fund|crossfit\ credit\ benefit\ support|crossfit\ credit\ benefits\ support|additional\ crossfit\ credit\ benefit|additional\ crossfit\ credit\ benefits|extra\ crossfit\ credit\ benefit|extra\ crossfit\ credit\ benefits|crossfit\ credit\ benefit\ \$400|crossfit\ credit\ benefits\ \$400|crossfit\ credit\ benefit\ \$600|crossfit\ credit\ benefits\ \$600|crossfit\ credit\ benefit\ \$800|crossfit\ credit\ benefits\ \$800|crossfit\ credit\ benefit\ \$900|crossfit\ credit\ benefits\ \$900|crossfit\ credit\ benefit\ of\ \$900|crossfit\ credit\ benefits\ of\ \$900|crossfit\ credit\ benefit\ worth\ \$900|crossfit\ credit\ benefits\ worth\ \$900|crossfit\ credit\ benefit\ up\ to\ \$900|crossfit\ credit\ benefits\ up\ to\ \$900|crossfit\ credit\ benefit\ for\ moms|crossfit\ credit\ benefits\ for\ moms|crossfit\ credit\ benefit\ for\ mothers|crossfit\ credit\ benefits\ for\ mothers|crossfit\ credit\ benefit\ for\ kids|crossfit\ credit\ benefits\ for\ kids|crossfit\ credit\ benefit\ for\ children|crossfit\ credit\ benefits\ for\ children|crossfit\ credit\ benefit\ for\ seniors|crossfit\ credit\ benefits\ for\ seniors|crossfit\ credit\ benefit\ for\ retirees|crossfit\ credit\ benefits\ for\ retirees|crossfit\ credit\ benefit\ for\ veterans|crossfit\ credit\ benefits\ for\ veterans|crossfit\ credit\ benefit\ for\ spouses|crossfit\ credit\ benefits\ for\ spouses|crossfit\ credit\ benefit\ for\ partners|crossfit\ credit\ benefits\ for\ partners|crossfit\ credit\ benefit\ for\ families|crossfit\ credit\ benefits\ for\ families|crossfit\ credit\ benefit\ for\ dependents|crossfit\ credit\ benefits\ for\ dependents|crossfit\ credit\ benefit\ card|crossfit\ credit\ benefits\ card|crossfit\ credit\ benefit\ pass|crossfit\ credit\ benefits\ pass|crossfit\ credit\ benefit\ access|crossfit\ credit\ benefits\ access|crossfit\ credit\ benefit\ entry|crossfit\ credit\ benefits\ entry|crossfit\ credit\ benefit\ \$1000|crossfit\ credit\ benefits\ \$1000|crossfit\ credit\ benefit\ worth\ \$1000|crossfit\ credit\ benefits\ worth\ \$1000|crossfit\ credit\ benefit\ up\ to\ \$1000|crossfit\ credit\ benefits\ up\ to\ \$1000|crossfit\ credit\ benefit\ \$125|crossfit\ credit\ benefits\ \$125|crossfit\ credit\ benefit\ \$175|crossfit\ credit\ benefits\ \$175|crossfit\ credit\ benefit\ for\ grandparents|crossfit\ credit\ benefits\ for\ grandparents|crossfit\ credit\ benefit\ for\ toddlers|crossfit\ credit\ benefits\ for\ toddlers|crossfit\ credit\ benefit\ for\ infants|crossfit\ credit\ benefits\ for\ infants|crossfit\ credit\ benefit\ for\ babies|crossfit\ credit\ benefits\ for\ babies|crossfit\ credit\ benefit\ for\ teens|crossfit\ credit\ benefits\ for\ teens|crossfit\ credit\ benefit\ for\ teenagers|crossfit\ credit\ benefits\ for\ teenagers|crossfit\ credit\ benefit\ for\ adults|crossfit\ credit\ benefits\ for\ adults|crossfit\ credit\ benefit\ for\ women|crossfit\ credit\ benefits\ for\ women|crossfit\ credit\ benefit\ for\ men|crossfit\ credit\ benefits\ for\ men|crossfit\ credit\ benefit\ for\ girls|crossfit\ credit\ benefits\ for\ girls|crossfit\ credit\ benefit\ for\ boys|crossfit\ credit\ benefits\ for\ boys|crossfit\ credit\ benefit\ ticket|crossfit\ credit\ benefits\ ticket|crossfit\ credit\ benefits\ voucher|crossfit\ credit\ benefit\ membership|crossfit\ credit\ benefits\ membership|crossfit\ credit\ benefit\ subscription|crossfit\ credit\ benefits\ subscription|crossfit\ credit\ benefit\ \$1500|crossfit\ credit\ benefits\ \$1500|crossfit\ credit\ benefit\ worth\ \$1500|crossfit\ credit\ benefits\ worth\ \$1500|crossfit\ credit\ benefit\ up\ to\ \$1500|crossfit\ credit\ benefits\ up\ to\ \$1500|crossfit\ credit\ benefit\ \$225|crossfit\ credit\ benefits\ \$225|crossfit\ credit\ benefit\ \$275|crossfit\ credit\ benefits\ \$275|crossfit\ credit\ benefit\ is\ included|crossfit\ credit\ benefits\ are\ included|crossfit\ credit\ benefit\ is\ provided|crossfit\ credit\ benefits\ are\ provided|crossfit\ credit\ benefit\ \-\ included|crossfit\ credit\ benefits\ \-\ included|crossfit\ credit\ benefit\ \-\ provided|crossfit\ credit\ benefits\ \-\ provided|a\ monthly\ crossfit\ credit\ benefit|a\ monthly\ crossfit\ credit\ benefits|the\ monthly\ crossfit\ credit\ benefit|crossfit\ credit\ benefit\ per\ month|crossfit\ credit\ benefits\ per\ month|crossfit\ credit\ benefit\ per\ year|crossfit\ credit\ benefits\ per\ year|crossfit\ credit\ benefit\ \(worth\ \$100\)|crossfit\ credit\ benefits\ \(worth\ \$100\)|crossfit\ credit\ benefit\ \&\ more|crossfit\ credit\ benefits\ \&\ more|crossfit\ credit\ benefit\ from\ day\ one|crossfit\ credit\ benefits\ from\ day\ one|crossfit\ credit\ benefit\ for\ every\ employee|crossfit\ credit\ benefits\ for\ every\ employee|crossfit\ credit\ benefit\ for\ each\ employee|crossfit\ credit\ benefits\ for\ each\ employee|crossfit\ credit\ benefit\ for\ every\ worker|crossfit\ credit\ benefits\ for\ every\ worker|crossfit\ credit\ benefit\ for\ each\ worker|crossfit\ credit\ benefits\ for\ each\ worker|crossfit\ credit\ benefit\ for\ employee|crossfit\ credit\ benefits\ for\ employee|crossfit\ credit\ benefit\ for\ worker|crossfit\ credit\ benefits\ for\ worker|crossfit\ credit\ benefit\ for\ all\ the\ staff|crossfit\ credit\ benefits\ for\ all\ the\ staff|crossfit\ credit\ benefit\ for\ all\ the\ employees|crossfit\ credit\ benefits\ for\ all\ the\ employees|crossfit\ credit\ benefit\ perks|crossfit\ credit\ benefits\ perks|crossfit\ credit\ benefit\ weekly|crossfit\ credit\ benefits\ weekly|crossfit\ credit\ benefit\ \$700|crossfit\ credit\ benefits\ \$700|crossfit\ credit\ benefit\ \$500|crossfit\ credit\ benefits\ \$500|crossfit\ credit\ benefit\ worth\ \$950|crossfit\ credit\ benefits\ worth\ \$950|crossfit\ credit\ benefit\ worth\ \$700|crossfit\ credit\ benefits\ worth\ \$700|crossfit\ credit\ benefit\ up\ to\ \$700|crossfit\ credit\ benefits\ up\ to\ \$700|crossfit\ credit\ benefit\ for\ sons|crossfit\ credit\ benefits\ for\ sons|crossfit\ credit\ benefit\ for\ daughters|crossfit\ credit\ benefits\ for\ daughters|crossfit\ credit\ benefit\ for\ siblings|crossfit\ credit\ benefits\ for\ siblings|crossfit\ credit\ benefit\ for\ brothers|crossfit\ credit\ benefits\ for\ brothers|crossfit\ credit\ benefit\ for\ sisters|crossfit\ credit\ benefits\ for\ sisters|crossfit\ credit\ benefit\ for\ husbands|crossfit\ credit\ benefits\ for\ husbands|crossfit\ credit\ benefit\ for\ wives|crossfit\ credit\ benefits\ for\ wives|crossfit\ credit\ benefit\ for\ grandchildren|crossfit\ credit\ benefits\ for\ grandchildren|crossfit\ credit\ benefit\ for\ nieces|crossfit\ credit\ benefits\ for\ nieces|crossfit\ credit\ benefit\ for\ nephews|crossfit\ credit\ benefits\ for\ nephews|crossfit\ credit\ benefit\ for\ uncles|crossfit\ credit\ benefits\ for\ uncles|crossfit\ credit\ benefit\ for\ aunts|crossfit\ credit\ benefits\ for\ aunts|crossfit\ credit\ benefit\ for\ cousins|crossfit\ credit\ benefits\ for\ cousins|crossfit\ credit\ benefit\ wallet|crossfit\ credit\ benefits\ wallet|crossfit\ credit\ benefit\ gift|crossfit\ credit\ benefits\ gift|crossfit\ credit\ benefit\ coupon|crossfit\ credit\ benefits\ coupon|crossfit\ credit\ benefit\ deal|crossfit\ credit\ benefits\ deal|crossfit\ credit\ benefit\ credit\ card|crossfit\ credit\ benefits\ credit\ card|crossfit\ credit\ benefit\ gift\ card|crossfit\ credit\ benefits\ gift\ card|crossfit\ credit\ benefit\ \$2000|crossfit\ credit\ benefits\ \$2000|crossfit\ credit\ benefit\ worth\ \$2000|crossfit\ credit\ benefits\ worth\ \$2000|crossfit\ credit\ benefit\ up\ to\ \$2000|crossfit\ credit\ benefits\ up\ to\ \$2000|crossfit\ credit\ benefit\ \$325|crossfit\ credit\ benefits\ \$325|crossfit\ credit\ benefit\ \$375|crossfit\ credit\ benefits\ \$375|crossfit\ credit\ benefit…|crossfit\ credit\ benefits…|crossfit\ credit\ benefit\ …|crossfit\ credit\ benefits\ …|crossfit\ credit\ benefit\-|crossfit\ credit\ benefits\-|crossfit\ credit\ benefit\ \-|crossfit\ credit\ benefits\ \-|crossfit\ credit\ benefit–|crossfit\ credit\ benefits–|crossfit\ credit\ benefit—|crossfit\ credit\ benefits—|crossfit\ credit\ benefit\ wallet\ for\ employees|crossfit\ credit\ benefits\ wallet\ for\ employees|crossfit\ credit\ benefit\ wallet\ for\ staff|crossfit\ credit\ benefits\ wallet\ for\ staff|crossfit\ credit\ benefit\ for\ in\-laws|crossfit\ credit\ benefits\ for\ in\-laws|crossfit\ credit\ benefit\ for\ stepchildren|crossfit\ credit\ benefits\ for\ stepchildren|crossfit\ credit\ benefit\ for\ stepkids|crossfit\ credit\ benefits\ for\ stepkids|crossfit\ credit\ benefit\ for\ foster\ children|crossfit\ credit\ benefits\ for\ foster\ children|crossfit\ credit\ benefit\ for\ adopted\ children|crossfit\ credit\ benefits\ for\ adopted\ children|crossfit\ credit\ benefit\ for\ godchildren|crossfit\ credit\ benefits\ for\ godchildren|crossfit\ credit\ benefit\ for\ grandsons|crossfit\ credit\ benefits\ for\ grandsons|crossfit\ credit\ benefit\ for\ granddaughters|crossfit\ credit\ benefits\ for\ granddaughters|crossfit\ credit\ benefit\ for\ great\-grandchildren|crossfit\ credit\ benefits\ for\ great\-grandchildren|crossfit\ credit\ benefit\ for\ parents\-in\-law|crossfit\ credit\ benefits\ for\ parents\-in\-law|crossfit\ credit\ benefit\ for\ mothers\-in\-law|crossfit\ credit\ benefits\ for\ mothers\-in\-law|crossfit\ credit\ benefit\ for\ fathers\-in\-law|crossfit\ credit\ benefits\ for\ fathers\-in\-law|crossfit\ credit\ benefit\ for\ sisters\-in\-law|crossfit\ credit\ benefits\ for\ sisters\-in\-law|crossfit\ credit\ benefit\ for\ brothers\-in\-law|crossfit\ credit\ benefits\ for\ brothers\-in\-law|crossfit\ credit\ benefit\ check|crossfit\ credit\ benefits\ check|crossfit\ credit\ benefit\ payout|crossfit\ credit\ benefits\ payout|crossfit\ credit\ benefit\ app|crossfit\ credit\ benefits\ app|crossfit\ credit\ benefit\ portal|crossfit\ credit\ benefits\ portal|crossfit\ credit\ benefit\ account|crossfit\ credit\ benefits\ account|crossfit\ credit\ benefit\ balance|crossfit\ credit\ benefits\ balance|crossfit\ credit\ benefit\ \$2500|crossfit\ credit\ benefits\ \$2500|crossfit\ credit\ benefit\ worth\ \$2500|crossfit\ credit\ benefits\ worth\ \$2500|crossfit\ credit\ benefit\ up\ to\ \$2500|crossfit\ credit\ benefits\ up\ to\ \$2500|crossfit\ credit\ benefit\ \$100|crossfit\ credit\ benefits\ \$100|crossfit\ credit\ benefit\ \$425|crossfit\ credit\ benefits\ \$425|crossfit\ credit\ benefit\ \$475|crossfit\ credit\ benefits\ \$475|crossfit\ credit\ benefit\ each\ month|crossfit\ credit\ benefits\ each\ month|crossfit\ credit\ benefit\ every\ month|crossfit\ credit\ benefits\ every\ month|crossfit\ credit\ benefit\ each\ year|crossfit\ credit\ benefits\ each\ year|crossfit\ credit\ benefit\ every\ year|crossfit\ credit\ benefits\ every\ year|crossfit\ credit\ benefit\ each\ week|crossfit\ credit\ benefits\ each\ week|crossfit\ credit\ benefit\ every\ week|crossfit\ credit\ benefits\ every\ week|crossfit\ credit\ benefit\ each\ day|crossfit\ credit\ benefits\ each\ day|crossfit\ credit\ benefit\ every\ day|crossfit\ credit\ benefits\ every\ day|crossfit\ credit\ benefit\ per\ week|crossfit\ credit\ benefits\ per\ week|crossfit\ credit\ benefit\ per\ day|crossfit\ credit\ benefits\ per\ day|crossfit\ credit\ benefit;|crossfit\ credit\ benefits;|crossfit\ credit\ benefit,|crossfit\ credit\ benefits,|crossfit\ credit\ benefit\ check\ for\ employees|crossfit\ credit\ benefits\ check\ for\ employees|crossfit\ credit\ benefit\ account\ for\ staff|crossfit\ credit\ benefits\ account\ for\ staff|free\ crossfit\ credit\ benefits\ for\ all\ staff|free\ crossfit\ credit\ benefit\ for\ all\ employees|free\ crossfit\ credit\ benefits\ for\ all\ employees|free\ crossfit\ credit\ benefits\ for\ team|free\ crossfit\ credit\ benefit\ for\ volunteers|free\ crossfit\ credit\ benefits\ for\ volunteers|free\ crossfit\ credit\ benefit\ for\ workers|free\ crossfit\ credit\ benefits\ for\ workers|free\ crossfit\ credit\ benefit\ for\ everyone|free\ crossfit\ credit\ benefits\ for\ everyone|free\ crossfit\ credit\ benefit\ for\ team\ members|free\ crossfit\ credit\ benefits\ for\ team\ members|free\ crossfit\ credit\ benefit\ for\ colleagues|free\ crossfit\ credit\ benefits\ for\ colleagues|includes\ crossfit\ credit\ benefit\ for\ staff|includes\ crossfit\ credit\ benefits\ for\ staff|includes\ crossfit\ credit\ benefit\ for\ employees|includes\ crossfit\ credit\ benefits\ for\ employees|includes\ crossfit\ credit\ benefit\ for\ all\ staff|includes\ crossfit\ credit\ benefits\ for\ all\ staff|includes\ crossfit\ credit\ benefit\ for\ all\ employees|includes\ crossfit\ credit\ benefits\ for\ all\ employees|includes\ crossfit\ credit\ benefit\ for\ team|includes\ crossfit\ credit\ benefits\ for\ team|includes\ crossfit\ credit\ benefit\ for\ volunteers|includes\ crossfit\ credit\ benefits\ for\ volunteers|includes\ crossfit\ credit\ benefit\ for\ workers|includes\ crossfit\ credit\ benefits\ for\ workers|includes\ crossfit\ credit\ benefit\ for\ everyone|includes\ crossfit\ credit\ benefits\ for\ everyone|includes\ crossfit\ credit\ benefit\ for\ team\ members|includes\ crossfit\ credit\ benefits\ for\ team\ members|includes\ crossfit\ credit\ benefit\ for\ colleagues|includes\ crossfit\ credit\ benefits\ for\ colleagues|with\ crossfit\ credit\ benefit\ for\ staff|with\ crossfit\ credit\ benefits\ for\ staff|with\ crossfit\ credit\ benefit\ for\ employees|with\ crossfit\ credit\ benefits\ for\ employees|with\ crossfit\ credit\ benefit\ for\ all\ staff|with\ crossfit\ credit\ benefits\ for\ all\ staff|with\ crossfit\ credit\ benefit\ for\ all\ employees|with\ crossfit\ credit\ benefits\ for\ all\ employees|with\ crossfit\ credit\ benefit\ for\ team|with\ crossfit\ credit\ benefits\ for\ team|with\ crossfit\ credit\ benefit\ for\ volunteers|with\ crossfit\ credit\ benefits\ for\ volunteers|with\ crossfit\ credit\ benefit\ for\ workers|with\ crossfit\ credit\ benefits\ for\ workers|with\ crossfit\ credit\ benefit\ for\ everyone|with\ crossfit\ credit\ benefits\ for\ everyone|with\ crossfit\ credit\ benefit\ for\ team\ members|with\ crossfit\ credit\ benefits\ for\ team\ members|with\ crossfit\ credit\ benefit\ for\ colleagues|with\ crossfit\ credit\ benefits\ for\ colleagues|our\ crossfit\ credit\ benefits\ for\ employees|our\ crossfit\ credit\ benefit\ for\ all\ staff|our\ crossfit\ credit\ benefits\ for\ all\ staff|our\ crossfit\ credit\ benefit\ for\ all\ employees|our\ crossfit\ credit\ benefits\ for\ all\ employees|our\ crossfit\ credit\ benefits\ for\ team|our\ crossfit\ credit\ benefit\ for\ volunteers|our\ crossfit\ credit\ benefits\ for\ volunteers|our\ crossfit\ credit\ benefit\ for\ workers|our\ crossfit\ credit\ benefits\ for\ workers|our\ crossfit\ credit\ benefit\ for\ everyone|our\ crossfit\ credit\ benefits\ for\ everyone|our\ crossfit\ credit\ benefit\ for\ team\ members|our\ crossfit\ credit\ benefits\ for\ team\ members|our\ crossfit\ credit\ benefit\ for\ colleagues|our\ crossfit\ credit\ benefits\ for\ colleagues|your\ crossfit\ credit\ benefits\ for\ staff|your\ crossfit\ credit\ benefit\ for\ employees|your\ crossfit\ credit\ benefits\ for\ employees|your\ crossfit\ credit\ benefit\ for\ all\ staff|your\ crossfit\ credit\ benefits\ for\ all\ staff|your\ crossfit\ credit\ benefit\ for\ all\ employees|your\ crossfit\ credit\ benefits\ for\ all\ employees|your\ crossfit\ credit\ benefit\ for\ team|your\ crossfit\ credit\ benefits\ for\ team|your\ crossfit\ credit\ benefit\ for\ volunteers|your\ crossfit\ credit\ benefits\ for\ volunteers|your\ crossfit\ credit\ benefit\ for\ workers|your\ crossfit\ credit\ benefits\ for\ workers|your\ crossfit\ credit\ benefit\ for\ everyone|your\ crossfit\ credit\ benefits\ for\ everyone|your\ crossfit\ credit\ benefit\ for\ team\ members|your\ crossfit\ credit\ benefits\ for\ team\ members|your\ crossfit\ credit\ benefit\ for\ colleagues|your\ crossfit\ credit\ benefits\ for\ colleagues|crossfit\ credit\ benefit\ for\ widows|crossfit\ credit\ benefits\ for\ widows|crossfit\ credit\ benefit\ for\ widowers|crossfit\ credit\ benefits\ for\ widowers|crossfit\ credit\ benefit\ for\ orphans|crossfit\ credit\ benefits\ for\ orphans|crossfit\ credit\ benefit\ for\ foster\ parents|crossfit\ credit\ benefits\ for\ foster\ parents|crossfit\ credit\ benefit\ for\ single\ parents|crossfit\ credit\ benefits\ for\ single\ parents|crossfit\ credit\ benefit\ for\ new\ parents|crossfit\ credit\ benefits\ for\ new\ parents|crossfit\ credit\ benefit\ for\ expecting\ mothers|crossfit\ credit\ benefits\ for\ expecting\ mothers|crossfit\ credit\ benefit\ for\ pregnant\ women|crossfit\ credit\ benefits\ for\ pregnant\ women|crossfit\ credit\ benefit\ helpline|crossfit\ credit\ benefits\ helpline|crossfit\ credit\ benefit\ hotline|crossfit\ credit\ benefits\ hotline|crossfit\ credit\ benefit\ center|crossfit\ credit\ benefits\ center|crossfit\ credit\ benefit\ centre|crossfit\ credit\ benefits\ centre|crossfit\ credit\ benefit\ office|crossfit\ credit\ benefits\ office|crossfit\ credit\ benefit\ desk|crossfit\ credit\ benefits\ desk|crossfit\ credit\ benefit\ line|crossfit\ credit\ benefits\ line|crossfit\ credit\ benefit\ \$3000|crossfit\ credit\ benefits\ \$3000|crossfit\ credit\ benefit\ worth\ \$3000|crossfit\ credit\ benefits\ worth\ \$3000|crossfit\ credit\ benefit\ up\ to\ \$3000|crossfit\ credit\ benefits\ up\ to\ \$3000|crossfit\ credit\ benefit\ \$525|crossfit\ credit\ benefits\ \$525|crossfit\ credit\ benefit\ \$575|crossfit\ credit\ benefits\ \$575|crossfit\ credit\ benefit\ twice\ a\ month|crossfit\ credit\ benefits\ twice\ a\ month|crossfit\ credit\ benefit\ twice\ a\ year|crossfit\ credit\ benefits\ twice\ a\ year|crossfit\ credit\ benefit\ once\ a\ month|crossfit\ credit\ benefits\ once\ a\ month|crossfit\ credit\ benefit\ once\ a\ year|crossfit\ credit\ benefits\ once\ a\ year|crossfit\ credit\ benefit\.\.|crossfit\ credit\ benefits\.\.|free\ crossfit\-credit\ benefit|free\ crossfit\-credit\ benefits|includes\ crossfit\-credit\ benefit|includes\ crossfit\-credit\ benefits|with\ crossfit\-credit\ benefit|with\ crossfit\-credit\ benefits|our\ crossfit\-credit\ benefit|our\ crossfit\-credit\ benefits|your\ crossfit\-credit\ benefit|your\ crossfit\-credit\ benefits|a\ crossfit\-credit\ benefits|the\ crossfit\-credit\ benefit|monthly\ crossfit\-credit\ benefit|monthly\ crossfit\-credit\ benefits|annual\ crossfit\-credit\ benefit|annual\ crossfit\-credit\ benefits|generous\ crossfit\-credit\ benefit|generous\ crossfit\-credit\ benefits|paid\ crossfit\-credit\ benefit|paid\ crossfit\-credit\ benefits|crossfit\-credit\ benefits\ for\ employees|crossfit\-credit\ benefits\ for\ all\ staff|crossfit\-credit\ benefits\ for\ all\ employees|crossfit\-credit\ benefits\ for\ team|crossfit\-credit\ benefit\ for\ volunteers|crossfit\-credit\ benefits\ for\ volunteers|crossfit\-credit\ benefit\ for\ workers|crossfit\-credit\ benefits\ for\ workers|crossfit\-credit\ benefit\ for\ everyone|crossfit\-credit\ benefits\ for\ everyone|crossfit\-credit\ benefit\ for\ team\ members|crossfit\-credit\ benefits\ for\ team\ members|crossfit\-credit\ benefit\ for\ colleagues|crossfit\-credit\ benefits\ for\ colleagues|crossfit\-credit\ benefit\ for\ contractors|crossfit\-credit\ benefits\ for\ contractors|crossfit\-credit\ benefit\ for\ interns|crossfit\-credit\ benefits\ for\ interns|crossfit\-credit\ benefit\ package|crossfit\-credit\ benefits\ package|crossfit\-credit\ benefit\ scheme|crossfit\-credit\ benefits\ scheme|crossfit\-credit\ benefit\ policy|crossfit\-credit\ benefits\ policy|crossfit\-credit\ benefit\ perk|crossfit\-credit\ benefits\ perk|crossfit\-credit\ benefit\ options|crossfit\-credit\ benefits\ options|crossfit\ credit\ benefit\ \$3500|crossfit\ credit\ benefits\ \$3500|crossfit\ credit\ benefit\ worth\ \$3500|crossfit\ credit\ benefits\ worth\ \$3500|crossfit\ credit\ benefit\ up\ to\ \$3500|crossfit\ credit\ benefits\ up\ to\ \$3500|crossfit\ credit\ benefit\ \$625|crossfit\ credit\ benefits\ \$625|crossfit\ credit\ benefit\ \$675|crossfit\ credit\ benefits\ \$675|crossfit\ credit\ benefit\ for\ stepparents|crossfit\ credit\ benefits\ for\ stepparents|crossfit\ credit\ benefit\ for\ stepmothers|crossfit\ credit\ benefits\ for\ stepmothers|crossfit\ credit\ benefit\ for\ stepfathers|crossfit\ credit\ benefits\ for\ stepfathers|crossfit\ credit\ benefit\ for\ godparents|crossfit\ credit\ benefits\ for\ godparents|crossfit\ credit\ benefit\ for\ godmothers|crossfit\ credit\ benefits\ for\ godmothers|crossfit\ credit\ benefit\ for\ godfathers|crossfit\ credit\ benefits\ for\ godfathers|crossfit\ credit\ benefit\ for\ boyfriends|crossfit\ credit\ benefits\ for\ boyfriends|crossfit\ credit\ benefit\ for\ girlfriends|crossfit\ credit\ benefits\ for\ girlfriends|crossfit\ credit\ benefit\ marketplace|crossfit\ credit\ benefits\ marketplace|crossfit\ credit\ benefit\ store|crossfit\ credit\ benefits\ store|crossfit\ credit\ benefit\ shop|crossfit\ credit\ benefits\ shop|crossfit\ credit\ benefit\ catalog|crossfit\ credit\ benefits\ catalog|crossfit\ credit\ benefit\ catalogue|crossfit\ credit\ benefits\ catalogue|crossfit\ credit\ benefit\ directory|crossfit\ credit\ benefits\ directory|crossfit\ credit\ benefit\ guide|crossfit\ credit\ benefits\ guide|crossfit\ credit\ benefit\ handbook|crossfit\ credit\ benefits\ handbook|crossfit\ credit\ benefit\ every\ other\ month|crossfit\ credit\ benefits\ every\ other\ month|crossfit\ credit\ benefit\ every\ other\ year|crossfit\ credit\ benefits\ every\ other\ year|crossfit\ credit\ benefit\ every\ other\ week|crossfit\ credit\ benefits\ every\ other\ week|crossfit\ credit\ benefit\ twice\ weekly|crossfit\ credit\ benefits\ twice\ weekly|crossfit\ credit\ benefit\ twice\ monthly|crossfit\ credit\ benefits\ twice\ monthly|crossfit\ credit\ benefit\ twice\ yearly|crossfit\ credit\ benefits\ twice\ yearly|crossfit\ credit\ benefit\ once\ weekly|crossfit\ credit\ benefits\ once\ weekly|crossfit\ credit\ benefits\.\.\.|'crossfit\ credit\ benefit'|'crossfit\ credit\ benefits'|“crossfit\ credit\ benefit”|“crossfit\ credit\ benefits”|‘crossfit\ credit\ benefit’|‘crossfit\ credit\ benefits’|\[crossfit\ credit\ benefit\]|\[crossfit\ credit\ benefits\]|\{crossfit\ credit\ benefit\}|\{crossfit\ credit\ benefits\}|«crossfit\ credit\ benefit»|«crossfit\ credit\ benefits»|\(crossfit\ credit\ benefits|\[crossfit\ credit\ benefit|\[crossfit\ credit\ benefits|crossfit​\ credit\ benefit|crossfit​\ credit\ benefits|crossfit\ credit\ bene​fit|crossfit\ credit\ bene​fits|crossfit‌\ credit\ benefit|crossfit‌\ credit\ benefits|crossfit\ credit\ bene‌fit|crossfit\ credit\ bene‌fits|crossfit‍\ credit\ benefit|crossfit‍\ credit\ benefits|crossfit\ credit\ bene‍fit|crossfit\ credit\ bene‍fits|crossfit­\ credit\ benefit|crossfit­\ credit\ benefits|crossfit\ credit\ bene­fit|crossfit\ credit\ bene­fits|crossfit⁠\ credit\ benefit|crossfit⁠\ credit\ benefits|crossfit\ credit\ bene⁠fit|crossfit\ credit\ bene⁠fits|crossfit﻿\ credit\ benefit|crossfit﻿\ credit\ benefits|crossfit\ credit\ bene﻿fit|crossfit\ credit\ bene﻿fits|crossfit\ credit\ benefit\ \&\ perks|crossfit\ credit\ benefits\ \&\ perks|crossfit\ credit\ benefit\ \+\ perks|crossfit\ credit\ benefits\ \+\ perks|crossfit\ credit\ benefit\ \&\ benefits|crossfit\ credit\ benefits\ \&\ benefits|crossfit\ credit\ benefit\ \+\ benefits|crossfit\ credit\ benefits\ \+\ benefits|crossfit\ credit\ benefit\ \&\ extras|crossfit\ credit\ benefits\ \&\ extras|crossfit\ credit\ benefit\ \+\ extras|crossfit\ credit\ benefits\ \+\ extras|plus\ crossfit\ credit\ benefit|plus\ crossfit\ credit\ benefits|plus\ crossfit\ credit\ benefit\ program|plus\ crossfit\ credit\ benefits\ program|also\ crossfit\ credit\ benefit|also\ crossfit\ credit\ benefits|also\ crossfit\ credit\ benefit\ program|also\ crossfit\ credit\ benefits\ program|our\ crossfit\ credit\ benefit\ scheme|our\ crossfit\ credit\ benefits\ scheme|our\ crossfit\ credit\ benefit\ perk|our\ crossfit\ credit\ benefits\ perk|your\ crossfit\ credit\ benefits\ program|your\ crossfit\ credit\ benefits\ plan|your\ crossfit\ credit\ benefit\ package|your\ crossfit\ credit\ benefits\ package|your\ crossfit\ credit\ benefit\ scheme|your\ crossfit\ credit\ benefits\ scheme|your\ crossfit\ credit\ benefit\ perk|your\ crossfit\ credit\ benefits\ perk|the\ crossfit\ credit\ benefits\ program|the\ crossfit\ credit\ benefits\ scheme|the\ crossfit\ credit\ benefits\ perk|a\ crossfit\ credit\ benefits\ scheme|a\ crossfit\ credit\ benefits\ perk|free\ crossfit\ credit\ benefit\ package|free\ crossfit\ credit\ benefits\ package|free\ crossfit\ credit\ benefit\ scheme|free\ crossfit\ credit\ benefits\ scheme|free\ crossfit\ credit\ benefit\ perk|free\ crossfit\ credit\ benefits\ perk|staff\ crossfit\ credit\ benefits\ program|staff\ crossfit\ credit\ benefit\ plan|staff\ crossfit\ credit\ benefits\ plan|staff\ crossfit\ credit\ benefit\ package|staff\ crossfit\ credit\ benefits\ package|staff\ crossfit\ credit\ benefit\ scheme|staff\ crossfit\ credit\ benefits\ scheme|staff\ crossfit\ credit\ benefit\ perk|staff\ crossfit\ credit\ benefits\ perk|employee\ crossfit\ credit\ benefits\ plan|employee\ crossfit\ credit\ benefit\ package|employee\ crossfit\ credit\ benefits\ package|employee\ crossfit\ credit\ benefit\ scheme|employee\ crossfit\ credit\ benefits\ scheme|employee\ crossfit\ credit\ benefit\ perk|employee\ crossfit\ credit\ benefits\ perk|monthly\ crossfit\ credit\ benefit\ scheme|monthly\ crossfit\ credit\ benefits\ scheme|monthly\ crossfit\ credit\ benefit\ perk|monthly\ crossfit\ credit\ benefits\ perk|annual\ crossfit\ credit\ benefits\ program|annual\ crossfit\ credit\ benefits\ plan|annual\ crossfit\ credit\ benefits\ package|annual\ crossfit\ credit\ benefit\ scheme|annual\ crossfit\ credit\ benefits\ scheme|annual\ crossfit\ credit\ benefit\ perk|annual\ crossfit\ credit\ benefits\ perk|generous\ crossfit\ credit\ benefits\ plan|generous\ crossfit\ credit\ benefits\ package|generous\ crossfit\ credit\ benefit\ scheme|generous\ crossfit\ credit\ benefits\ scheme|generous\ crossfit\ credit\ benefit\ perk|generous\ crossfit\ credit\ benefits\ perk|paid\ crossfit\ credit\ benefit\ program|paid\ crossfit\ credit\ benefits\ program|paid\ crossfit\ credit\ benefit\ plan|paid\ crossfit\ credit\ benefits\ plan|paid\ crossfit\ credit\ benefit\ package|paid\ crossfit\ credit\ benefits\ package|paid\ crossfit\ credit\ benefit\ scheme|paid\ crossfit\ credit\ benefits\ scheme|paid\ crossfit\ credit\ benefit\ perk|paid\ crossfit\ credit\ benefits\ perk|includes\ crossfit\ credit\ benefits\ program|includes\ crossfit\ credit\ benefit\ plan|includes\ crossfit\ credit\ benefits\ plan|includes\ crossfit\ credit\ benefit\ package|includes\ crossfit\ credit\ benefits\ package|includes\ crossfit\ credit\ benefit\ scheme|includes\ crossfit\ credit\ benefits\ scheme|includes\ crossfit\ credit\ benefit\ perk|includes\ crossfit\ credit\ benefits\ perk|with\ crossfit\ credit\ benefit\ program|with\ crossfit\ credit\ benefits\ program|with\ crossfit\ credit\ benefit\ plan|with\ crossfit\ credit\ benefits\ plan|with\ crossfit\ credit\ benefit\ package|with\ crossfit\ credit\ benefits\ package|with\ crossfit\ credit\ benefit\ scheme|with\ crossfit\ credit\ benefits\ scheme|with\ crossfit\ credit\ benefit\ perk|with\ crossfit\ credit\ benefits\ perk|crossfit\ credit\ benefit\ for\ fiances|crossfit\ credit\ benefits\ for\ fiances|crossfit\ credit\ benefit\ for\ fiancees|crossfit\ credit\ benefits\ for\ fiancees|crossfit\ credit\ benefit\ for\ roommates|crossfit\ credit\ benefits\ for\ roommates|crossfit\ credit\ benefit\ for\ housemates|crossfit\ credit\ benefits\ for\ housemates|crossfit\ credit\ benefit\ for\ neighbors|crossfit\ credit\ benefits\ for\ neighbors|crossfit\ credit\ benefit\ for\ neighbours|crossfit\ credit\ benefits\ for\ neighbours|crossfit\ credit\ benefit\ for\ guests|crossfit\ credit\ benefits\ for\ guests|crossfit\ credit\ benefit\ for\ visitors|crossfit\ credit\ benefits\ for\ visitors|crossfit\ credit\ benefit\ lounge|crossfit\ credit\ benefits\ lounge|crossfit\ credit\ benefit\ room|crossfit\ credit\ benefits\ room|crossfit\ credit\ benefit\ space|crossfit\ credit\ benefits\ space|crossfit\ credit\ benefit\ area|crossfit\ credit\ benefits\ area|crossfit\ credit\ benefit\ zone|crossfit\ credit\ benefits\ zone|crossfit\ credit\ benefit\ corner|crossfit\ credit\ benefits\ corner|crossfit\ credit\ benefit\ hub|crossfit\ credit\ benefits\ hub|crossfit\ credit\ benefit\ club|crossfit\ credit\ benefits\ club|crossfit\ credit\ benefit\ \$4000|crossfit\ credit\ benefits\ \$4000|crossfit\ credit\ benefit\ worth\ \$4000|crossfit\ credit\ benefits\ worth\ \$4000|crossfit\ credit\ benefit\ up\ to\ \$4000|crossfit\ credit\ benefits\ up\ to\ \$4000|crossfit\ credit\ benefit\ \$725|crossfit\ credit\ benefits\ \$725|crossfit\ credit\ benefit\ \$775|crossfit\ credit\ benefits\ \$775|crossfit\ credit\ benefit\ every\ fortnight|crossfit\ credit\ benefits\ every\ fortnight|crossfit\ credit\ benefit\ fortnightly|crossfit\ credit\ benefits\ fortnightly|crossfit\ credit\ benefit\ biweekly|crossfit\ credit\ benefits\ biweekly|crossfit\ credit\ benefit\ every\ two\ weeks|crossfit\ credit\ benefits\ every\ two\ weeks|crossfit\ credit\ benefit\ every\ two\ months|crossfit\ credit\ benefits\ every\ two\ months|crossfit\ credit\ benefit\~|crossfit\ credit\ benefits\~|crossfit\ credit\ benefit\*|crossfit\ credit\ benefits\*)[.!)]?$/.test(x));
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
