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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polo\ ticket\ benefit|polo\ ticket\ benefit\ program|polo\ ticket\ provided\ benefit|polo\ ticket\ allowance\ benefit|polo\ ticket\ stipend\ benefit|polo\ ticket\ coverage\ benefit|polo\ ticket\ perk\ benefit\ program|polo\ ticket\ access\ benefit\ program|polo\ ticket\ benefit\ provided|employee\ polo\ ticket\ benefit|polo\ ticket\ benefit\ program\ provided|polo\ ticket\ benefits|polo\ ticket\ benefit\ included|polo\ ticket\ benefit\ package|includes\ polo\ ticket\ benefit|free\ polo\ ticket\ benefit|polo\ ticket\ benefit\-program|polo\-ticket\ benefit\-program|polo\ ticket\ benefit\ plan|polo\ ticket\ benefit\ offered|polo\ ticket\ benefits\ program|polo\ ticket\-benefit|polo\-ticket\ benefit|polo\-ticket\-benefit|polo\ ticket\-benefit\ program|polo\ ticket\ benefits\ package|employee\ polo\ ticket\ benefits|polo\ ticket\ benefits\ included|polo\-ticket\ benefits|polo\ ticket\ benefits\ plan|polo\ ticket\ benefits\ offered|includes\ polo\ ticket\ benefits|free\ polo\ ticket\ benefits|a\ polo\ ticket\ benefit|the\ polo\ ticket\ benefit|\(polo\ ticket\ benefit\)|polo\ ticket\ benefit\?|polo\ ticket\ benefit:|polo\ ticket\ benefits\ program\ provided|polo–ticket\ benefit|a\ polo\ ticket\ benefits|the\ polo\ ticket\ benefits|free\ polo\ ticket\ benefits\ program|includes\ polo\ ticket\ benefit\ program|free\ polo\ ticket\ benefit\ program|polo\ ticket\ benefit\ available|polo\ ticket\ benefits\ available|employee\ polo\ ticket\ benefits\ program|our\ polo\ ticket\ benefit|with\ polo\ ticket\ benefit|polo\ ticket–benefit|polo\ ticket\ benefit\ for\ employees|polo\ ticket\ benefits\ for\ employees|polo\ ticket\ benefit\ for\ all\ employees|polo\ ticket\ benefits\ for\ all\ employees|polo\ ticket\ benefit\ for\ staff|polo\ ticket\ benefits\ for\ staff|polo\ ticket\ benefit\ for\ all\ staff|polo\ ticket\ benefits\ for\ all\ staff|polo—ticket\ benefit|polo\ ticket—benefit|polo—ticket\ benefits|polo\ ticket—benefits|polo–ticket\ benefits|polo\ ticket–benefits|polo\ ticket\-benefits|polo\-ticket\-benefits|polo\ ticket\-benefits\ program|polo\-ticket\ benefits\ program|polo\-ticket\ benefit\ program|polo\-ticket\ benefit\ plan|polo\-ticket\ benefits\ plan|polo\ ticket\ benefit\ programs|polo\ ticket\ benefits\ programs|polo\ ticket\ benefits\-program|polo–ticket\ benefit\ program|polo—ticket\ benefit\ program|a\ polo\ ticket\ benefit\ program|the\ polo\ ticket\ benefit\ program|a\ polo\ ticket\ benefits\ program|polo–ticket–benefit|polo–ticket–benefits|polo—ticket—benefit|polo\ ticket\ benefit\ for\ team|polo\ ticket\ benefits\ for\ team|polo\ ticket\ benefit\ for\ the\ team|polo\ ticket\ benefits\ for\ the\ team|including\ polo\ ticket\ benefit|including\ polo\ ticket\ benefits|includes\ a\ polo\ ticket\ benefit|includes\ the\ polo\ ticket\ benefit|including\ a\ polo\ ticket\ benefit|including\ the\ polo\ ticket\ benefit|your\ polo\ ticket\ benefit|polo\ ticket\ benefit\ packages|polo\ ticket\ benefit\ plans|polo\ ticket\ benefits\ packages|polo\ ticket\ benefits\ plans|polo\ ticket\ benefit\ for\ everyone|polo\ ticket\ benefits\ for\ everyone|polo\ ticket\ benefit\ for\ members|polo\ ticket\ benefit\ for\ workers|polo—ticket—benefits|polo\ ticket\ benefit\ for\ team\ members|polo\ ticket\ benefits\ for\ team\ members|polo\ ticket\ benefit\ for\ the\ team\ members|polo\ ticket\ benefit\ for\ all\ team\ members|polo\ ticket\ benefit\ for\ colleagues|polo\ ticket\ benefits\ for\ colleagues|polo\ ticket\ benefit\ for\ teammates|polo\ ticket\ benefits\ for\ teammates|polo\ ticket\ benefits\ for\ workers|polo\ ticket\ benefit\ for\ all\ workers|polo\ ticket\ benefit\ for\ personnel|polo\ ticket\ benefits\ for\ personnel|polo\ ticket\ benefits\ for\ all\ workers|polo\ ticket\ benefit\ for\ all\ colleagues|polo\ ticket\ benefits\ for\ all\ colleagues|polo\ ticket\ benefit\ for\ all\ teammates|polo\ ticket\ benefits\ for\ all\ teammates|polo\ ticket\ benefit\ for\ all\ personnel|polo\ ticket\ benefits\ for\ all\ personnel|polo\ ticket\ benefits\ for\ all\ members|polo\ ticket\ benefit\ for\ all\ members|polo\ ticket\ benefit\ program\ for\ employees|polo\ ticket\ benefits\ program\ for\ employees|polo\ ticket\ benefit\ plan\ for\ staff|polo\ ticket\ benefits\ plan\ for\ staff|polo\ ticket\ benefit\ program\ for\ staff|polo\ ticket\ benefit\ plan\ for\ employees|polo\ ticket\ benefits\ program\ for\ staff|polo\ ticket\ benefits\ plan\ for\ employees|polo\ ticket\ benefit\ for\ our\ staff|polo\ ticket\ benefits\ for\ our\ staff|polo\ ticket\ benefit\ for\ our\ team|polo\ ticket\ benefits\ for\ our\ team|polo\ ticket\ benefit\ for\ our\ employees|employee\ polo\ ticket\ benefit\ program|employee\ polo\ ticket\ benefit\ plan|employees\ polo\ ticket\ benefit\ program|staff\ polo\ ticket\ benefit\ program|monthly\ polo\ ticket\ benefit|monthly\ polo\ ticket\ benefits|monthly\ polo\ ticket\ benefit\ program|monthly\ polo\ ticket\ benefits\ program|monthly\ polo\ ticket\ benefit\ plan|monthly\ polo\ ticket\ benefits\ plan|free\ polo\ ticket\ benefit\ plan|free\ polo\ ticket\ benefits\ plan|polo\ ticket\ benefit\ plan\ provided|polo\ ticket\ benefits\ plan\ provided|polo\ ticket\ benefit\ package\ provided|our\ polo\ ticket\ benefits|polo\-ticket\ benefit\ for\ staff|polo\-ticket\ benefits\ for\ staff|polo\-ticket\ benefit\ for\ employees|polo\-ticket\ benefit\ for\ team|polo\-ticket\ benefit\ for\ all\ employees|polo\-ticket\ benefit\ for\ all\ staff|polo\ ticket\ benefit\ for\ contractors|polo\ ticket\ benefits\ for\ contractors|polo\ ticket\ benefit\ scheme|polo\ ticket\ benefits\ scheme|a\ polo\-ticket\-benefit|a\ polo\-ticket\ benefit|a\ polo\ ticket\-benefit|the\ polo\-ticket\-benefit|the\ polo\-ticket\ benefits|the\ polo\ ticket\-benefits|the\ polo\-ticket\-benefits|polo\-ticket\ benefits\ programs|polo\-ticket\-benefits\ programs|polo\ ticket\-benefits\ programs|annual\ polo\ ticket\ benefit|annual\ polo\ ticket\ benefits|annual\ polo\ ticket\ benefit\ program|annual\ polo\ ticket\ benefit\ plan|polo\ ticket\ benefit\ for\ interns|polo\ ticket\ benefits\ for\ interns|polo\ ticket\ benefit\ program\ for\ interns|generous\ polo\ ticket\ benefit|generous\ polo\ ticket\ benefits|polo\ ticket\ benefit\ for\ you|polo\ ticket\ benefits\ for\ you|with\ a\ polo\ ticket\ benefit|with\ a\ polo\ ticket\ benefits|polo\ ticket\ benefit\ program\ for\ team|polo\ ticket\ benefits\ program\ for\ team|polo\ ticket\ benefit\ plan\ for\ team|polo\ ticket\ benefits\ plan\ for\ team|polo\ ticket\ benefit\ program\ for\ the\ team|polo\ ticket\ benefit\ plan\ for\ the\ team|polo\ ticket\ benefit\ program\ for\ our\ team|polo\ ticket\ benefit\ plan\ for\ our\ team|polo\ ticket\ benefit\ package\ for\ team|polo\ ticket\ benefits\ package\ for\ team|polo\ ticket\ benefit\ programs\ for\ team|polo\ ticket\ benefit\ plans\ for\ team|polo\ ticket\ benefit\ for\ new\ hires|polo\ ticket\ benefits\ for\ new\ hires|polo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ polo\ ticket\ benefit|quarterly\ polo\ ticket\ benefits|quarterly\ polo\ ticket\ benefit\ program|quarterly\ polo\ ticket\ benefit\ plan|polo\ tickets\ benefit|polo\ tickets\ benefits|polo\ ticket\ benefit\ monthly|polo\ ticket\ benefits\ monthly|wellness\ polo\ ticket\ benefit|polo\ ticket\ benefit\.\.\.|polo\ ticket\ benefit\ program\ for\ all\ employees|polo\ ticket\ benefit\ plan\ for\ all\ staff|polo\ ticket\ benefit\ package\ for\ employees|polo\ ticket\ benefit\ program\ for\ contractors|polo\ ticket\ benefit\ scheme\ for\ employees|polo\ ticket\ benefit\ available\ for\ employees|polo\ ticket\ benefit\ included\ for\ staff|polo\ ticket\ benefit\ stipend|polo\ ticket\ benefit\ of\ \$100|polo\ ticket\ benefits\ program\ for\ all\ employees|polo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ polo\ ticket\ benefit|free\ monthly\ polo\ ticket\ benefits|monthly\ free\ polo\ ticket\ benefit|free\ weekly\ polo\ ticket\ benefit|free\ annual\ polo\ ticket\ benefit|free\ quarterly\ polo\ ticket\ benefit|weekly\ polo\ ticket\ benefit|weekly\ polo\ ticket\ benefits|daily\ polo\ ticket\ benefit|daily\ polo\ ticket\ benefits|generous\ polo\ ticket\ benefit\ program|generous\ polo\ ticket\ benefits\ program|generous\ polo\ ticket\ benefit\ plan|generous\ polo\ ticket\ benefit\ package|monthly\ polo\ ticket\ benefit\ package|monthly\ polo\ ticket\ benefits\ package|annual\ polo\ ticket\ benefit\ package|quarterly\ polo\ ticket\ benefit\ package|weekly\ polo\ ticket\ benefit\ package|monthly\ polo\ ticket\ stipend\ benefit|polo\ ticket\ benefit\ entitlement|polo\ ticket\ benefits\ entitlement|polo\ ticket\ benefit\ offer|polo\ ticket\ benefits\ offer|polo\ ticket\ benefit\ perk|polo\ ticket\ benefits\ perk|polo\ ticket\ benefit\ available\ for\ staff|polo\ ticket\ benefit\ \(included\)|polo\ ticket\ benefits\ \(included\)|free\ polo\ ticket\ benefit\ for\ staff|free\ polo\ ticket\ benefits\ for\ staff|free\ polo\ ticket\ benefit\ for\ employees|free\ polo\ ticket\ benefits\ for\ employees|free\ polo\ ticket\ benefit\ for\ team|free\ polo\ ticket\ benefit\ for\ all\ staff|free\ polo\ ticket\ benefit\ for\ our\ staff|free\ polo\ ticket\ benefit\ for\ our\ team|our\ polo\ ticket\ benefit\ program|our\ polo\ ticket\ benefits\ program|our\ polo\ ticket\ benefit\ plan|our\ polo\ ticket\ benefits\ plan|our\ polo\ ticket\ benefit\ package|our\ polo\ ticket\ benefits\ package|your\ polo\ ticket\ benefit\ program|your\ polo\ ticket\ benefit\ plan|polo\ ticket\ benefit\ for\ remote\ staff|polo\ ticket\ benefits\ for\ remote\ staff|polo\ ticket\ benefit\ for\ remote\ employees|polo\ ticket\ benefits\ for\ remote\ employees|polo\ ticket\ benefit\ for\ remote\ team|polo\ ticket\ benefit\ for\ remote\ workers|polo\ ticket\ benefit\ for\ remote\ team\ members|remote\ polo\ ticket\ benefit|remote\ polo\ ticket\ benefits|remote\ polo\ ticket\ benefit\ program|polo\ ticket\ benefit\ for\ hybrid\ staff|polo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ polo\ ticket\ benefit|polo\ ticket\ benefit\ for\ on\-site\ staff|staff\ polo\ ticket\ benefit|staff\ polo\ ticket\ benefits|polo\ ticket\ benefit\ schemes|polo\ ticket\ benefits\ schemes|polo\ ticket\ benefit\ of\ \$50|polo\ ticket\ benefits\ of\ \$50|polo\ ticket\ benefit\ of\ \$25|polo\ ticket\ benefit\ of\ \$200|monthly\ free\ polo\ ticket\ benefits|free\ monthly\ polo\ ticket\ benefit\ program|with\ polo\ ticket\ benefits|with\ the\ polo\ ticket\ benefit|with\ the\ polo\ ticket\ benefits|our\ polo\ ticket\ benefit\ for\ staff|our\ polo\ ticket\ benefits\ for\ staff|our\ polo\ ticket\ benefit\ for\ employees|our\ polo\ ticket\ benefit\ for\ team|your\ polo\ ticket\ benefit\ for\ staff|polo\ ticket\ benefits\ provided|polo\ ticket\ benefit\ provided\ for\ staff|weekly\ polo\ ticket\ benefit\ program|weekly\ polo\ ticket\ benefits\ program|weekly\ polo\ ticket\ benefit\ plan|daily\ polo\ ticket\ benefit\ program|polo\ ticket\ benefit\ for\ part\-timers|polo\ ticket\ benefits\ for\ part\-timers|polo\ ticket\ benefit\ for\ part\-time\ staff|polo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ polo\ ticket\ benefit|complimentary\ polo\ ticket\ benefits|polo\ ticket\ benefit\ for\ vendors|polo\ ticket\ benefits\ for\ vendors|polo\ ticket\ benefit\ onsite|polo\ ticket\ benefits\ onsite|polo\ ticket\ benefit\ on\-site|polo\ ticket\ benefit\ for\ seasonal\ staff|polo\ ticket\ benefits\ for\ seasonal\ staff|polo\ ticket\ benefit\ for\ temporary\ staff|polo\ ticket\ benefits\ for\ temporary\ staff|polo\ ticket\ benefit\ for\ contract\ staff|polo\ ticket\ benefits\ for\ contract\ staff|polo\ ticket\ benefits\ for\ on\-site\ staff|polo\ ticket\ benefits\ for\ on\-site\ employees|polo\ ticket\ benefits\ for\ hybrid\ staff|polo\ ticket\ benefits\ for\ hybrid\ employees|polo\ ticket\ benefit\ for\ hybrid\ team|polo\ ticket\ benefits\ for\ hybrid\ team|polo\ ticket\ benefits\ for\ remote\ workers|polo\ ticket\ benefit\ for\ on\-site\ team|polo\ ticket\ benefits\ for\ on\-site\ team|polo\ ticket\ benefit\ for\ on\-site\ workers|polo\ ticket\ benefits\ for\ on\-site\ workers|polo\ ticket\ benefit\ included\ for\ everyone|polo\ ticket\ benefits\ included\ for\ everyone|polo\ ticket\ benefit\ \(free\)|polo\ ticket\ benefits\ \(free\)|polo\ ticket\ benefit\ for\ seasonal\ employees|polo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ polo\ ticket\ benefit|temporary\ polo\ ticket\ benefit|polo\ ticket\ benefit\ for\ seasonal\ workers|polo\ ticket\ benefits\ for\ seasonal\ workers|polo\ ticket\ benefit\ for\ contract\ workers|polo\ ticket\ benefits\ for\ contract\ workers|polo\ ticket\ benefit\ for\ hybrid\ workers|polo\ ticket\ benefits\ for\ hybrid\ workers|polo\ ticket\ benefit\ options|polo\ ticket\ benefits\ options|polo\ ticket\ benefit\ option|polo\ ticket\ benefit\ for\ volunteers|polo\ ticket\ benefits\ for\ volunteers|polo\ ticket\ benefits\?|polo\ ticket\ benefits:|polo\ ticket\ benefits\.|polo\ ticket\ benefits!|polo\ ticket\ benefits\)|polo\ ticket\ benefit\ included\ for\ all|employees\ polo\ ticket\ benefit|employees\ polo\ ticket\ benefits|a\ polo\ ticket\ benefit\ for\ employees|a\ polo\ ticket\ benefit\ for\ staff|the\ polo\ ticket\ benefit\ for\ employees|the\ polo\ ticket\ benefit\ for\ staff|polo\ ticket\ benefit\ for\ the\ whole\ team|polo\ ticket\ benefits\ for\ the\ whole\ team|polo\ ticket\ benefit\ for\ everybody|polo\ ticket\ benefits\ for\ everybody|paid\ polo\ ticket\ benefit|paid\ polo\ ticket\ benefits|polo\ ticket\ benefit\ reimbursement|polo\ ticket\ benefits\ reimbursement|polo\ ticket\ benefit\ for\ new\ staff|polo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ polo\ ticket\ benefit|includes\ generous\ polo\ ticket\ benefit|polo\ ticket\ benefit\ for\ new\ employees|polo\ ticket\ benefits\ for\ new\ employees|polo\ ticket\ benefit\ for\ all|polo\ ticket\ benefits\ for\ all|polo\ ticket\ benefit\ for\ the\ staff|polo\ ticket\ benefits\ for\ the\ staff|polo\ ticket\ benefit\ for\ the\ employees|polo\ ticket\ benefits\ for\ the\ employees|polo\ ticket\ benefit\ for\ people|polo\ ticket\ benefits\ for\ people|polo\ ticket\ benefit\ for\ the\ office|polo\ ticket\ benefits\ for\ the\ office|offers\ polo\ ticket\ benefit|offers\ polo\ ticket\ benefits|polo\ ticket\ benefit\ at\ no\ cost|polo\ ticket\ benefits\ at\ no\ cost|polo\ ticket\ benefit\ annually|polo\ ticket\ benefits\ annually|polo\ ticket\ benefit\ yearly|polo\ ticket\ benefits\ yearly|polo\ ticket\ benefit\ for\ staff\ members|polo\ ticket\ benefits\ for\ staff\ members|polo\ ticket\ benefit\ of\ \$75|polo\ ticket\ benefit\ of\ \$150|polo\ ticket\ benefit\ of\ \$1000|yearly\ polo\ ticket\ benefit|yearly\ polo\ ticket\ benefits|we\ offer\ a\ polo\ ticket\ benefit|we\ offer\ polo\ ticket\ benefit|polo\ ticket\ benefit\ applies|polo\ ticket\ benefits\ apply|polo\ ticket\ benefit\ eligibility|polo\ ticket\ benefits\ eligibility|polo\ ticket\ benefit\ for\ freelancers|polo\ ticket\ benefits\ for\ freelancers|polo\ ticket\ benefit\ for\ gig\ workers|polo\ ticket\ benefit\ for\ shift\ workers|polo\ ticket\ benefit\ for\ night\ staff|polo\ ticket\ benefit\ for\ weekend\ staff|polo\ ticket\ benefit\ for\ hourly\ staff|polo\ ticket\ benefit\ for\ managers|polo\ ticket\ benefit\ for\ directors|polo\ ticket\ benefit\ for\ drivers|polo\ ticket\ benefit\ for\ nurses|polo\ ticket\ benefit\ for\ trainees|polo\ ticket\ benefit\ for\ part\-time\ workers|polo\ ticket\ benefits\ for\ part\-time\ workers|polo\ ticket\ benefit\ for\ full\-time\ workers|polo\ ticket\ benefits\ for\ full\-time\ workers|polo\ ticket\ benefit\ for\ our\ contractors|polo\ ticket\ benefits\ for\ our\ contractors|polo\ ticket\ benefit\ of\ \$250|polo\ ticket\ benefit\ of\ \$300|polo\ ticket\ benefit\ worth\ \$100|polo\ ticket\ benefit\ worth\ \$500|polo\ ticket\ benefit\ up\ to\ \$100|polo\ ticket\ benefits\ up\ to\ \$100|polo\ ticket\ benefit\ \(monthly\)|polo\ ticket\ benefits\ \(monthly\)|polo\ ticket\ benefit\ \(remote\)|polo\ ticket\ benefit\ \(for\ employees\)|polo\ ticket\ benefit\ subsidy|polo\ ticket\ benefit\ discount|polo\ ticket\ benefit\ voucher|subsidized\ polo\ ticket\ benefit|subsidized\ polo\ ticket\ benefits|company\ polo\ ticket\ benefit|company\ polo\ ticket\ benefits|polo\ ticket\ benefit\ –\ program|polo\ ticket\ benefit\ –\ included|polo\ ticket\ benefit!!|polo\ ticket\ benefits!!|polo\ ticket\ benefit!\?|polo\ ticket\ benefit\ for\ students|polo\ ticket\ benefits\ for\ students|polo\ ticket\ benefit\ for\ learners|polo\ ticket\ benefits\ for\ learners|polo\ ticket\ benefit\ for\ pupils|polo\ ticket\ benefit\ for\ teachers|polo\ ticket\ benefit\ for\ parents|polo\ ticket\ benefit\ for\ graduates|polo\ ticket\ benefit\ for\ alumni|polo\ ticket\ benefit\ for\ a\ student|student\ polo\ ticket\ benefit|student\ polo\ ticket\ benefits|polo\ ticket\ benefit\ credit|polo\ ticket\ benefits\ credit|polo\ ticket\ benefit\ credits|polo\ ticket\ benefit\ worth\ \$250|polo\ ticket\ benefits\ worth\ \$250|polo\ ticket\ benefit\ worth\ \$50|polo\ ticket\ benefit\ worth\ \$200|polo\ ticket\ benefit\ worth\ \$75|polo\ ticket\ benefit\ worth\ \$150|polo\ ticket\ benefit\ of\ \$500|polo\ ticket\ benefits\ of\ \$500|polo\ ticket\ benefit\ up\ to\ \$250|polo\ ticket\ benefits\ up\ to\ \$250|polo\ ticket\ benefit\ allowance|polo\ ticket\ benefits\ allowance|polo\ ticket\ benefit\ cashback|polo\ ticket\ benefit\ rebate|polo\ ticket\ benefit\ refund|polo\ ticket\ benefit\-programs|polo\ ticket\ benefits\-programs|polo\ ticket\ benefit\-plans|polo\ ticket\ benefit\-packages|polo\ ticket\ benefit–program|polo\ ticket\ benefit–programs|polo\ ticket\ benefit–plan|polo\ ticket\ benefit–plans|polo\ ticket\ benefit–package|polo\ ticket\ benefit–packages|polo\ ticket\ benefits–program|polo\ ticket\ benefits–programs|polo\ ticket\ benefit—program|polo\ ticket\ benefit—programs|polo\ ticket\ benefit—plan|polo\ ticket\ benefit—package|polo\ ticket\ benefit\ \(staff\)|polo\ ticket\ benefits\ \(staff\)|polo\ ticket\ benefit\ \(employees\)|polo\ ticket\ benefit\ \(team\)|polo\ ticket\ benefit\ \(all\ staff\)|polo\ ticket\ benefit\ \(everyone\)|polo\ ticket\ benefit\ \(for\ staff\)|no\ polo\ ticket\ benefit|no\ polo\ ticket\ benefits|polo\ ticket\ benefit\ policy|polo\ ticket\ benefits\ policy|polo\ ticket\ benefit\ policies|polo\ ticket\ benefits–plan|polo\ ticket\ benefits–plans|polo\ ticket\ benefits–package|polo\ ticket\ benefits–packages|polo\ ticket\ benefits—program|polo\ ticket\ benefits—programs|polo\ ticket\ benefits—plan|polo\ ticket\ benefits—plans|polo\ ticket\ benefits—package|polo\ ticket\ benefits—packages|polo\ ticket\ benefit—plans|polo\ ticket\ benefit—packages|polo\ ticket\ benefit\-perk|polo\ ticket\ benefit\-perks|polo\ ticket\ benefits\-perk|polo\ ticket\ benefit\-scheme|polo\ ticket\ benefit\-schemes|polo\ ticket\ benefit\-option|polo\ ticket\ benefit\-options|polo\ ticket\ benefit\-policy|polo\ ticket\ benefit\-policies|polo\ ticket\ benefit\-entitlement|polo\ ticket\ benefit\-reimbursement|polo\ ticket\ benefit\-stipend|polo\ ticket\ benefit\-allowance|a\ polo\ ticket\ benefit\ plan|a\ polo\ ticket\ benefit\ plans|a\ polo\ ticket\ benefit\ package|a\ polo\ ticket\ benefit\ packages|a\ polo\ ticket\ benefits\ plan|a\ polo\ ticket\ benefits\ package|a\ polo\ ticket\ benefit\ perk|a\ polo\ ticket\ benefit\ scheme|a\ polo\ ticket\ benefit\ policy|the\ polo\ ticket\ benefit\ plan|the\ polo\ ticket\ benefit\ package|the\ polo\ ticket\ benefits\ plan|the\ polo\ ticket\ benefits\ package|the\ polo\ ticket\ benefit\ perk|the\ polo\ ticket\ benefit\ scheme|polo\ ticket\ benefit\ today|polo\ ticket\ benefits\ today|polo\ ticket\ benefit\ now|polo\ ticket\ benefits\ now|polo\ ticket\ benefit\ plan\ today|polo\ ticket\ benefit\ program\ today|polo\ ticket\ benefit\ of\ \$400|polo\ ticket\ benefits\ of\ \$400|polo\ ticket\ benefit\ worth\ \$400|polo\ ticket\ benefits\ worth\ \$400|polo\ ticket\ benefit\ up\ to\ \$400|polo\ ticket\ benefits\ up\ to\ \$400|polo\ ticket\ benefit\ of\ \$600|polo\ ticket\ benefits\ of\ \$600|polo\ ticket\ benefit\ worth\ \$600|polo\ ticket\ benefits\ worth\ \$600|polo\ ticket\ benefit\ up\ to\ \$600|polo\ ticket\ benefits\ up\ to\ \$600|polo\ ticket\ benefit\ of\ \$800|polo\ ticket\ benefits\ of\ \$800|polo\ ticket\ benefit\ worth\ \$800|polo\ ticket\ benefits\ worth\ \$800|polo\ ticket\ benefit\ up\ to\ \$800|polo\ ticket\ benefits\ up\ to\ \$800|polo\ ticket\ benefit\ for\ dads|polo\ ticket\ benefits\ for\ dads|polo\ ticket\ benefit\ for\ fathers|polo\ ticket\ benefits\ for\ fathers|polo\ ticket\ benefits\ for\ parents|polo\ ticket\ benefit\ for\ crew|polo\ ticket\ benefits\ for\ crew|polo\ ticket\ benefit\ for\ aides|polo\ ticket\ benefits\ for\ aides|polo\ ticket\ benefit\ for\ temps|polo\ ticket\ benefits\ for\ temps|polo\ ticket\ benefit\ for\ helpers|polo\ ticket\ benefits\ for\ helpers|polo\ ticket\ benefit\ for\ apprentices|polo\ ticket\ benefits\ for\ apprentices|polo\ ticket\ benefit\ for\ applicants|polo\ ticket\ benefits\ for\ applicants|polo\ ticket\ benefit\ for\ candidates|polo\ ticket\ benefits\ for\ candidates|polo\ ticket\ benefit\ for\ executives|polo\ ticket\ benefits\ for\ executives|polo\ ticket\ benefit\ bonus|polo\ ticket\ benefits\ bonus|polo\ ticket\ benefit\ grant|polo\ ticket\ benefits\ grant|polo\ ticket\ benefit\ points|polo\ ticket\ benefits\ points|polo\ ticket\ benefit\ reward|polo\ ticket\ benefits\ reward|polo\ ticket\ benefit\ coverage|polo\ ticket\ benefits\ coverage|polo\ ticket\ benefit\ fund|polo\ ticket\ benefits\ fund|polo\ ticket\ benefit\ support|polo\ ticket\ benefits\ support|additional\ polo\ ticket\ benefit|additional\ polo\ ticket\ benefits|extra\ polo\ ticket\ benefit|extra\ polo\ ticket\ benefits|polo\ ticket\ benefit\ \$400|polo\ ticket\ benefits\ \$400|polo\ ticket\ benefit\ \$600|polo\ ticket\ benefits\ \$600|polo\ ticket\ benefit\ \$800|polo\ ticket\ benefits\ \$800|polo\ ticket\ benefit\ \$900|polo\ ticket\ benefits\ \$900|polo\ ticket\ benefit\ of\ \$900|polo\ ticket\ benefits\ of\ \$900|polo\ ticket\ benefit\ worth\ \$900|polo\ ticket\ benefits\ worth\ \$900|polo\ ticket\ benefit\ up\ to\ \$900|polo\ ticket\ benefits\ up\ to\ \$900|polo\ ticket\ benefit\ for\ moms|polo\ ticket\ benefits\ for\ moms|polo\ ticket\ benefit\ for\ mothers|polo\ ticket\ benefits\ for\ mothers|polo\ ticket\ benefit\ for\ kids|polo\ ticket\ benefits\ for\ kids|polo\ ticket\ benefit\ for\ children|polo\ ticket\ benefits\ for\ children|polo\ ticket\ benefit\ for\ seniors|polo\ ticket\ benefits\ for\ seniors|polo\ ticket\ benefit\ for\ retirees|polo\ ticket\ benefits\ for\ retirees|polo\ ticket\ benefit\ for\ veterans|polo\ ticket\ benefits\ for\ veterans|polo\ ticket\ benefit\ for\ spouses|polo\ ticket\ benefits\ for\ spouses|polo\ ticket\ benefit\ for\ partners|polo\ ticket\ benefits\ for\ partners|polo\ ticket\ benefit\ for\ families|polo\ ticket\ benefits\ for\ families|polo\ ticket\ benefit\ for\ dependents|polo\ ticket\ benefits\ for\ dependents|polo\ ticket\ benefit\ card|polo\ ticket\ benefits\ card|polo\ ticket\ benefit\ pass|polo\ ticket\ benefits\ pass|polo\ ticket\ benefit\ access|polo\ ticket\ benefits\ access|polo\ ticket\ benefit\ entry|polo\ ticket\ benefits\ entry|polo\ ticket\ benefit\ \$1000|polo\ ticket\ benefits\ \$1000|polo\ ticket\ benefit\ worth\ \$1000|polo\ ticket\ benefits\ worth\ \$1000|polo\ ticket\ benefit\ up\ to\ \$1000|polo\ ticket\ benefits\ up\ to\ \$1000|polo\ ticket\ benefit\ \$125|polo\ ticket\ benefits\ \$125|polo\ ticket\ benefit\ \$175|polo\ ticket\ benefits\ \$175|polo\ ticket\ benefit\ for\ grandparents|polo\ ticket\ benefits\ for\ grandparents|polo\ ticket\ benefit\ for\ toddlers|polo\ ticket\ benefits\ for\ toddlers|polo\ ticket\ benefit\ for\ infants|polo\ ticket\ benefits\ for\ infants|polo\ ticket\ benefit\ for\ babies|polo\ ticket\ benefits\ for\ babies|polo\ ticket\ benefit\ for\ teens|polo\ ticket\ benefits\ for\ teens|polo\ ticket\ benefit\ for\ teenagers|polo\ ticket\ benefits\ for\ teenagers|polo\ ticket\ benefit\ for\ adults|polo\ ticket\ benefits\ for\ adults|polo\ ticket\ benefit\ for\ women|polo\ ticket\ benefits\ for\ women|polo\ ticket\ benefit\ for\ men|polo\ ticket\ benefits\ for\ men|polo\ ticket\ benefit\ for\ girls|polo\ ticket\ benefits\ for\ girls|polo\ ticket\ benefit\ for\ boys|polo\ ticket\ benefits\ for\ boys|polo\ ticket\ benefit\ ticket|polo\ ticket\ benefits\ ticket|polo\ ticket\ benefits\ voucher|polo\ ticket\ benefit\ membership|polo\ ticket\ benefits\ membership|polo\ ticket\ benefit\ subscription|polo\ ticket\ benefits\ subscription|polo\ ticket\ benefit\ \$1500|polo\ ticket\ benefits\ \$1500|polo\ ticket\ benefit\ worth\ \$1500|polo\ ticket\ benefits\ worth\ \$1500|polo\ ticket\ benefit\ up\ to\ \$1500|polo\ ticket\ benefits\ up\ to\ \$1500|polo\ ticket\ benefit\ \$225|polo\ ticket\ benefits\ \$225|polo\ ticket\ benefit\ \$275|polo\ ticket\ benefits\ \$275|polo\ ticket\ benefit\ is\ included|polo\ ticket\ benefits\ are\ included|polo\ ticket\ benefit\ is\ provided|polo\ ticket\ benefits\ are\ provided|polo\ ticket\ benefit\ \-\ included|polo\ ticket\ benefits\ \-\ included|polo\ ticket\ benefit\ \-\ provided|polo\ ticket\ benefits\ \-\ provided|a\ monthly\ polo\ ticket\ benefit|a\ monthly\ polo\ ticket\ benefits|the\ monthly\ polo\ ticket\ benefit|polo\ ticket\ benefit\ per\ month|polo\ ticket\ benefits\ per\ month|polo\ ticket\ benefit\ per\ year|polo\ ticket\ benefits\ per\ year|polo\ ticket\ benefit\ \(worth\ \$100\)|polo\ ticket\ benefits\ \(worth\ \$100\)|polo\ ticket\ benefit\ \&\ more|polo\ ticket\ benefits\ \&\ more|polo\ ticket\ benefit\ from\ day\ one|polo\ ticket\ benefits\ from\ day\ one|polo\ ticket\ benefit\ for\ every\ employee|polo\ ticket\ benefits\ for\ every\ employee|polo\ ticket\ benefit\ for\ each\ employee|polo\ ticket\ benefits\ for\ each\ employee|polo\ ticket\ benefit\ for\ every\ worker|polo\ ticket\ benefits\ for\ every\ worker|polo\ ticket\ benefit\ for\ each\ worker|polo\ ticket\ benefits\ for\ each\ worker|polo\ ticket\ benefit\ for\ employee|polo\ ticket\ benefits\ for\ employee|polo\ ticket\ benefit\ for\ worker|polo\ ticket\ benefits\ for\ worker|polo\ ticket\ benefit\ for\ all\ the\ staff|polo\ ticket\ benefits\ for\ all\ the\ staff|polo\ ticket\ benefit\ for\ all\ the\ employees|polo\ ticket\ benefits\ for\ all\ the\ employees|polo\ ticket\ benefit\ perks|polo\ ticket\ benefits\ perks|polo\ ticket\ benefit\ weekly|polo\ ticket\ benefits\ weekly|polo\ ticket\ benefit\ \$700|polo\ ticket\ benefits\ \$700|polo\ ticket\ benefit\ \$500|polo\ ticket\ benefits\ \$500|polo\ ticket\ benefit\ worth\ \$950|polo\ ticket\ benefits\ worth\ \$950|polo\ ticket\ benefit\ worth\ \$700|polo\ ticket\ benefits\ worth\ \$700|polo\ ticket\ benefit\ up\ to\ \$700|polo\ ticket\ benefits\ up\ to\ \$700|polo\ ticket\ benefit\ for\ sons|polo\ ticket\ benefits\ for\ sons|polo\ ticket\ benefit\ for\ daughters|polo\ ticket\ benefits\ for\ daughters|polo\ ticket\ benefit\ for\ siblings|polo\ ticket\ benefits\ for\ siblings|polo\ ticket\ benefit\ for\ brothers|polo\ ticket\ benefits\ for\ brothers|polo\ ticket\ benefit\ for\ sisters|polo\ ticket\ benefits\ for\ sisters|polo\ ticket\ benefit\ for\ husbands|polo\ ticket\ benefits\ for\ husbands|polo\ ticket\ benefit\ for\ wives|polo\ ticket\ benefits\ for\ wives|polo\ ticket\ benefit\ for\ grandchildren|polo\ ticket\ benefits\ for\ grandchildren|polo\ ticket\ benefit\ for\ nieces|polo\ ticket\ benefits\ for\ nieces|polo\ ticket\ benefit\ for\ nephews|polo\ ticket\ benefits\ for\ nephews|polo\ ticket\ benefit\ for\ uncles|polo\ ticket\ benefits\ for\ uncles|polo\ ticket\ benefit\ for\ aunts|polo\ ticket\ benefits\ for\ aunts|polo\ ticket\ benefit\ for\ cousins|polo\ ticket\ benefits\ for\ cousins|polo\ ticket\ benefit\ wallet|polo\ ticket\ benefits\ wallet|polo\ ticket\ benefit\ gift|polo\ ticket\ benefits\ gift|polo\ ticket\ benefit\ coupon|polo\ ticket\ benefits\ coupon|polo\ ticket\ benefit\ deal|polo\ ticket\ benefits\ deal|polo\ ticket\ benefit\ credit\ card|polo\ ticket\ benefits\ credit\ card|polo\ ticket\ benefit\ gift\ card|polo\ ticket\ benefits\ gift\ card|polo\ ticket\ benefit\ \$2000|polo\ ticket\ benefits\ \$2000|polo\ ticket\ benefit\ worth\ \$2000|polo\ ticket\ benefits\ worth\ \$2000|polo\ ticket\ benefit\ up\ to\ \$2000|polo\ ticket\ benefits\ up\ to\ \$2000|polo\ ticket\ benefit\ \$325|polo\ ticket\ benefits\ \$325|polo\ ticket\ benefit\ \$375|polo\ ticket\ benefits\ \$375|polo\ ticket\ benefit…|polo\ ticket\ benefits…|polo\ ticket\ benefit\ …|polo\ ticket\ benefits\ …|polo\ ticket\ benefit\-|polo\ ticket\ benefits\-|polo\ ticket\ benefit\ \-|polo\ ticket\ benefits\ \-|polo\ ticket\ benefit–|polo\ ticket\ benefits–|polo\ ticket\ benefit—|polo\ ticket\ benefits—|polo\ ticket\ benefit\ wallet\ for\ employees|polo\ ticket\ benefits\ wallet\ for\ employees|polo\ ticket\ benefit\ wallet\ for\ staff|polo\ ticket\ benefits\ wallet\ for\ staff|polo\ ticket\ benefit\ for\ in\-laws|polo\ ticket\ benefits\ for\ in\-laws|polo\ ticket\ benefit\ for\ stepchildren|polo\ ticket\ benefits\ for\ stepchildren|polo\ ticket\ benefit\ for\ stepkids|polo\ ticket\ benefits\ for\ stepkids|polo\ ticket\ benefit\ for\ foster\ children|polo\ ticket\ benefits\ for\ foster\ children|polo\ ticket\ benefit\ for\ adopted\ children|polo\ ticket\ benefits\ for\ adopted\ children|polo\ ticket\ benefit\ for\ godchildren|polo\ ticket\ benefits\ for\ godchildren|polo\ ticket\ benefit\ for\ grandsons|polo\ ticket\ benefits\ for\ grandsons|polo\ ticket\ benefit\ for\ granddaughters|polo\ ticket\ benefits\ for\ granddaughters|polo\ ticket\ benefit\ for\ great\-grandchildren|polo\ ticket\ benefits\ for\ great\-grandchildren|polo\ ticket\ benefit\ for\ parents\-in\-law|polo\ ticket\ benefits\ for\ parents\-in\-law|polo\ ticket\ benefit\ for\ mothers\-in\-law|polo\ ticket\ benefits\ for\ mothers\-in\-law|polo\ ticket\ benefit\ for\ fathers\-in\-law|polo\ ticket\ benefits\ for\ fathers\-in\-law|polo\ ticket\ benefit\ for\ sisters\-in\-law|polo\ ticket\ benefits\ for\ sisters\-in\-law|polo\ ticket\ benefit\ for\ brothers\-in\-law|polo\ ticket\ benefits\ for\ brothers\-in\-law|polo\ ticket\ benefit\ check|polo\ ticket\ benefits\ check|polo\ ticket\ benefit\ payout|polo\ ticket\ benefits\ payout|polo\ ticket\ benefit\ app|polo\ ticket\ benefits\ app|polo\ ticket\ benefit\ portal|polo\ ticket\ benefits\ portal|polo\ ticket\ benefit\ account|polo\ ticket\ benefits\ account|polo\ ticket\ benefit\ balance|polo\ ticket\ benefits\ balance|polo\ ticket\ benefit\ \$2500|polo\ ticket\ benefits\ \$2500|polo\ ticket\ benefit\ worth\ \$2500|polo\ ticket\ benefits\ worth\ \$2500|polo\ ticket\ benefit\ up\ to\ \$2500|polo\ ticket\ benefits\ up\ to\ \$2500|polo\ ticket\ benefit\ \$100|polo\ ticket\ benefits\ \$100|polo\ ticket\ benefit\ \$425|polo\ ticket\ benefits\ \$425|polo\ ticket\ benefit\ \$475|polo\ ticket\ benefits\ \$475|polo\ ticket\ benefit\ each\ month|polo\ ticket\ benefits\ each\ month|polo\ ticket\ benefit\ every\ month|polo\ ticket\ benefits\ every\ month|polo\ ticket\ benefit\ each\ year|polo\ ticket\ benefits\ each\ year|polo\ ticket\ benefit\ every\ year|polo\ ticket\ benefits\ every\ year|polo\ ticket\ benefit\ each\ week|polo\ ticket\ benefits\ each\ week|polo\ ticket\ benefit\ every\ week|polo\ ticket\ benefits\ every\ week|polo\ ticket\ benefit\ each\ day|polo\ ticket\ benefits\ each\ day|polo\ ticket\ benefit\ every\ day|polo\ ticket\ benefits\ every\ day|polo\ ticket\ benefit\ per\ week|polo\ ticket\ benefits\ per\ week|polo\ ticket\ benefit\ per\ day|polo\ ticket\ benefits\ per\ day|polo\ ticket\ benefit;|polo\ ticket\ benefits;|polo\ ticket\ benefit,|polo\ ticket\ benefits,|polo\ ticket\ benefit\ check\ for\ employees|polo\ ticket\ benefits\ check\ for\ employees|polo\ ticket\ benefit\ account\ for\ staff|polo\ ticket\ benefits\ account\ for\ staff|free\ polo\ ticket\ benefits\ for\ all\ staff|free\ polo\ ticket\ benefit\ for\ all\ employees|free\ polo\ ticket\ benefits\ for\ all\ employees|free\ polo\ ticket\ benefits\ for\ team|free\ polo\ ticket\ benefit\ for\ volunteers|free\ polo\ ticket\ benefits\ for\ volunteers|free\ polo\ ticket\ benefit\ for\ workers|free\ polo\ ticket\ benefits\ for\ workers|free\ polo\ ticket\ benefit\ for\ everyone|free\ polo\ ticket\ benefits\ for\ everyone|free\ polo\ ticket\ benefit\ for\ team\ members|free\ polo\ ticket\ benefits\ for\ team\ members|free\ polo\ ticket\ benefit\ for\ colleagues|free\ polo\ ticket\ benefits\ for\ colleagues|includes\ polo\ ticket\ benefit\ for\ staff|includes\ polo\ ticket\ benefits\ for\ staff|includes\ polo\ ticket\ benefit\ for\ employees|includes\ polo\ ticket\ benefits\ for\ employees|includes\ polo\ ticket\ benefit\ for\ all\ staff|includes\ polo\ ticket\ benefits\ for\ all\ staff|includes\ polo\ ticket\ benefit\ for\ all\ employees|includes\ polo\ ticket\ benefits\ for\ all\ employees|includes\ polo\ ticket\ benefit\ for\ team|includes\ polo\ ticket\ benefits\ for\ team|includes\ polo\ ticket\ benefit\ for\ volunteers|includes\ polo\ ticket\ benefits\ for\ volunteers|includes\ polo\ ticket\ benefit\ for\ workers|includes\ polo\ ticket\ benefits\ for\ workers|includes\ polo\ ticket\ benefit\ for\ everyone|includes\ polo\ ticket\ benefits\ for\ everyone|includes\ polo\ ticket\ benefit\ for\ team\ members|includes\ polo\ ticket\ benefits\ for\ team\ members|includes\ polo\ ticket\ benefit\ for\ colleagues|includes\ polo\ ticket\ benefits\ for\ colleagues|with\ polo\ ticket\ benefit\ for\ staff|with\ polo\ ticket\ benefits\ for\ staff|with\ polo\ ticket\ benefit\ for\ employees|with\ polo\ ticket\ benefits\ for\ employees|with\ polo\ ticket\ benefit\ for\ all\ staff|with\ polo\ ticket\ benefits\ for\ all\ staff|with\ polo\ ticket\ benefit\ for\ all\ employees|with\ polo\ ticket\ benefits\ for\ all\ employees|with\ polo\ ticket\ benefit\ for\ team|with\ polo\ ticket\ benefits\ for\ team|with\ polo\ ticket\ benefit\ for\ volunteers|with\ polo\ ticket\ benefits\ for\ volunteers|with\ polo\ ticket\ benefit\ for\ workers|with\ polo\ ticket\ benefits\ for\ workers|with\ polo\ ticket\ benefit\ for\ everyone|with\ polo\ ticket\ benefits\ for\ everyone|with\ polo\ ticket\ benefit\ for\ team\ members|with\ polo\ ticket\ benefits\ for\ team\ members|with\ polo\ ticket\ benefit\ for\ colleagues|with\ polo\ ticket\ benefits\ for\ colleagues|our\ polo\ ticket\ benefits\ for\ employees|our\ polo\ ticket\ benefit\ for\ all\ staff|our\ polo\ ticket\ benefits\ for\ all\ staff|our\ polo\ ticket\ benefit\ for\ all\ employees|our\ polo\ ticket\ benefits\ for\ all\ employees|our\ polo\ ticket\ benefits\ for\ team|our\ polo\ ticket\ benefit\ for\ volunteers|our\ polo\ ticket\ benefits\ for\ volunteers|our\ polo\ ticket\ benefit\ for\ workers|our\ polo\ ticket\ benefits\ for\ workers|our\ polo\ ticket\ benefit\ for\ everyone|our\ polo\ ticket\ benefits\ for\ everyone|our\ polo\ ticket\ benefit\ for\ team\ members|our\ polo\ ticket\ benefits\ for\ team\ members|our\ polo\ ticket\ benefit\ for\ colleagues|our\ polo\ ticket\ benefits\ for\ colleagues|your\ polo\ ticket\ benefits\ for\ staff|your\ polo\ ticket\ benefit\ for\ employees|your\ polo\ ticket\ benefits\ for\ employees|your\ polo\ ticket\ benefit\ for\ all\ staff|your\ polo\ ticket\ benefits\ for\ all\ staff|your\ polo\ ticket\ benefit\ for\ all\ employees|your\ polo\ ticket\ benefits\ for\ all\ employees|your\ polo\ ticket\ benefit\ for\ team|your\ polo\ ticket\ benefits\ for\ team|your\ polo\ ticket\ benefit\ for\ volunteers|your\ polo\ ticket\ benefits\ for\ volunteers|your\ polo\ ticket\ benefit\ for\ workers|your\ polo\ ticket\ benefits\ for\ workers|your\ polo\ ticket\ benefit\ for\ everyone|your\ polo\ ticket\ benefits\ for\ everyone|your\ polo\ ticket\ benefit\ for\ team\ members|your\ polo\ ticket\ benefits\ for\ team\ members|your\ polo\ ticket\ benefit\ for\ colleagues|your\ polo\ ticket\ benefits\ for\ colleagues|polo\ ticket\ benefit\ for\ widows|polo\ ticket\ benefits\ for\ widows|polo\ ticket\ benefit\ for\ widowers|polo\ ticket\ benefits\ for\ widowers|polo\ ticket\ benefit\ for\ orphans|polo\ ticket\ benefits\ for\ orphans|polo\ ticket\ benefit\ for\ foster\ parents|polo\ ticket\ benefits\ for\ foster\ parents|polo\ ticket\ benefit\ for\ single\ parents|polo\ ticket\ benefits\ for\ single\ parents|polo\ ticket\ benefit\ for\ new\ parents|polo\ ticket\ benefits\ for\ new\ parents|polo\ ticket\ benefit\ for\ expecting\ mothers|polo\ ticket\ benefits\ for\ expecting\ mothers|polo\ ticket\ benefit\ for\ pregnant\ women|polo\ ticket\ benefits\ for\ pregnant\ women|polo\ ticket\ benefit\ helpline|polo\ ticket\ benefits\ helpline|polo\ ticket\ benefit\ hotline|polo\ ticket\ benefits\ hotline|polo\ ticket\ benefit\ center|polo\ ticket\ benefits\ center|polo\ ticket\ benefit\ centre|polo\ ticket\ benefits\ centre|polo\ ticket\ benefit\ office|polo\ ticket\ benefits\ office|polo\ ticket\ benefit\ desk|polo\ ticket\ benefits\ desk|polo\ ticket\ benefit\ line|polo\ ticket\ benefits\ line|polo\ ticket\ benefit\ \$3000|polo\ ticket\ benefits\ \$3000|polo\ ticket\ benefit\ worth\ \$3000|polo\ ticket\ benefits\ worth\ \$3000|polo\ ticket\ benefit\ up\ to\ \$3000|polo\ ticket\ benefits\ up\ to\ \$3000|polo\ ticket\ benefit\ \$525|polo\ ticket\ benefits\ \$525|polo\ ticket\ benefit\ \$575|polo\ ticket\ benefits\ \$575|polo\ ticket\ benefit\ twice\ a\ month|polo\ ticket\ benefits\ twice\ a\ month|polo\ ticket\ benefit\ twice\ a\ year|polo\ ticket\ benefits\ twice\ a\ year|polo\ ticket\ benefit\ once\ a\ month|polo\ ticket\ benefits\ once\ a\ month|polo\ ticket\ benefit\ once\ a\ year|polo\ ticket\ benefits\ once\ a\ year|polo\ ticket\ benefit\.\.|polo\ ticket\ benefits\.\.|free\ polo\-ticket\ benefit|free\ polo\-ticket\ benefits|includes\ polo\-ticket\ benefit|includes\ polo\-ticket\ benefits|with\ polo\-ticket\ benefit|with\ polo\-ticket\ benefits|our\ polo\-ticket\ benefit|our\ polo\-ticket\ benefits|your\ polo\-ticket\ benefit|your\ polo\-ticket\ benefits|a\ polo\-ticket\ benefits|the\ polo\-ticket\ benefit|monthly\ polo\-ticket\ benefit|monthly\ polo\-ticket\ benefits|annual\ polo\-ticket\ benefit|annual\ polo\-ticket\ benefits|generous\ polo\-ticket\ benefit|generous\ polo\-ticket\ benefits|paid\ polo\-ticket\ benefit|paid\ polo\-ticket\ benefits|polo\-ticket\ benefits\ for\ employees|polo\-ticket\ benefits\ for\ all\ staff|polo\-ticket\ benefits\ for\ all\ employees|polo\-ticket\ benefits\ for\ team|polo\-ticket\ benefit\ for\ volunteers|polo\-ticket\ benefits\ for\ volunteers|polo\-ticket\ benefit\ for\ workers|polo\-ticket\ benefits\ for\ workers|polo\-ticket\ benefit\ for\ everyone|polo\-ticket\ benefits\ for\ everyone|polo\-ticket\ benefit\ for\ team\ members|polo\-ticket\ benefits\ for\ team\ members|polo\-ticket\ benefit\ for\ colleagues|polo\-ticket\ benefits\ for\ colleagues|polo\-ticket\ benefit\ for\ contractors|polo\-ticket\ benefits\ for\ contractors|polo\-ticket\ benefit\ for\ interns|polo\-ticket\ benefits\ for\ interns|polo\-ticket\ benefit\ package|polo\-ticket\ benefits\ package|polo\-ticket\ benefit\ scheme|polo\-ticket\ benefits\ scheme|polo\-ticket\ benefit\ policy|polo\-ticket\ benefits\ policy|polo\-ticket\ benefit\ perk|polo\-ticket\ benefits\ perk|polo\-ticket\ benefit\ options|polo\-ticket\ benefits\ options|polo\ ticket\ benefit\ \$3500|polo\ ticket\ benefits\ \$3500|polo\ ticket\ benefit\ worth\ \$3500|polo\ ticket\ benefits\ worth\ \$3500|polo\ ticket\ benefit\ up\ to\ \$3500|polo\ ticket\ benefits\ up\ to\ \$3500|polo\ ticket\ benefit\ \$625|polo\ ticket\ benefits\ \$625|polo\ ticket\ benefit\ \$675|polo\ ticket\ benefits\ \$675|polo\ ticket\ benefit\ for\ stepparents|polo\ ticket\ benefits\ for\ stepparents|polo\ ticket\ benefit\ for\ stepmothers|polo\ ticket\ benefits\ for\ stepmothers|polo\ ticket\ benefit\ for\ stepfathers|polo\ ticket\ benefits\ for\ stepfathers|polo\ ticket\ benefit\ for\ godparents|polo\ ticket\ benefits\ for\ godparents|polo\ ticket\ benefit\ for\ godmothers|polo\ ticket\ benefits\ for\ godmothers|polo\ ticket\ benefit\ for\ godfathers|polo\ ticket\ benefits\ for\ godfathers|polo\ ticket\ benefit\ for\ boyfriends|polo\ ticket\ benefits\ for\ boyfriends|polo\ ticket\ benefit\ for\ girlfriends|polo\ ticket\ benefits\ for\ girlfriends|polo\ ticket\ benefit\ marketplace|polo\ ticket\ benefits\ marketplace|polo\ ticket\ benefit\ store|polo\ ticket\ benefits\ store|polo\ ticket\ benefit\ shop|polo\ ticket\ benefits\ shop|polo\ ticket\ benefit\ catalog|polo\ ticket\ benefits\ catalog|polo\ ticket\ benefit\ catalogue|polo\ ticket\ benefits\ catalogue|polo\ ticket\ benefit\ directory|polo\ ticket\ benefits\ directory|polo\ ticket\ benefit\ guide|polo\ ticket\ benefits\ guide|polo\ ticket\ benefit\ handbook|polo\ ticket\ benefits\ handbook|polo\ ticket\ benefit\ every\ other\ month|polo\ ticket\ benefits\ every\ other\ month|polo\ ticket\ benefit\ every\ other\ year|polo\ ticket\ benefits\ every\ other\ year|polo\ ticket\ benefit\ every\ other\ week|polo\ ticket\ benefits\ every\ other\ week|polo\ ticket\ benefit\ twice\ weekly|polo\ ticket\ benefits\ twice\ weekly|polo\ ticket\ benefit\ twice\ monthly|polo\ ticket\ benefits\ twice\ monthly|polo\ ticket\ benefit\ twice\ yearly|polo\ ticket\ benefits\ twice\ yearly|polo\ ticket\ benefit\ once\ weekly|polo\ ticket\ benefits\ once\ weekly|polo\ ticket\ benefits\.\.\.|"polo\ ticket\ benefit"|"polo\ ticket\ benefits"|'polo\ ticket\ benefit'|'polo\ ticket\ benefits'|“polo\ ticket\ benefit”|“polo\ ticket\ benefits”|‘polo\ ticket\ benefit’|‘polo\ ticket\ benefits’|\[polo\ ticket\ benefit\]|\[polo\ ticket\ benefits\]|\{polo\ ticket\ benefit\}|\{polo\ ticket\ benefits\}|«polo\ ticket\ benefit»|«polo\ ticket\ benefits»|\(polo\ ticket\ benefit|\(polo\ ticket\ benefits|\[polo\ ticket\ benefit|\[polo\ ticket\ benefits|polo​\ ticket\ benefit|polo​\ ticket\ benefits|polo\ ticket\ bene​fit|polo\ ticket\ bene​fits|polo‌\ ticket\ benefit|polo‌\ ticket\ benefits|polo\ ticket\ bene‌fit|polo\ ticket\ bene‌fits|polo‍\ ticket\ benefit|polo‍\ ticket\ benefits|polo\ ticket\ bene‍fit|polo\ ticket\ bene‍fits|polo­\ ticket\ benefit|polo­\ ticket\ benefits|polo\ ticket\ bene­fit|polo\ ticket\ bene­fits|polo⁠\ ticket\ benefit|polo⁠\ ticket\ benefits|polo\ ticket\ bene⁠fit|polo\ ticket\ bene⁠fits|polo﻿\ ticket\ benefit|polo﻿\ ticket\ benefits|polo\ ticket\ bene﻿fit|polo\ ticket\ bene﻿fits|polo\ ticket\ benefit\ \&\ perks|polo\ ticket\ benefits\ \&\ perks|polo\ ticket\ benefit\ \+\ perks|polo\ ticket\ benefits\ \+\ perks|polo\ ticket\ benefit\ \&\ benefits|polo\ ticket\ benefits\ \&\ benefits|polo\ ticket\ benefit\ \+\ benefits|polo\ ticket\ benefits\ \+\ benefits|polo\ ticket\ benefit\ \&\ extras|polo\ ticket\ benefits\ \&\ extras|polo\ ticket\ benefit\ \+\ extras|polo\ ticket\ benefits\ \+\ extras|plus\ polo\ ticket\ benefit|plus\ polo\ ticket\ benefits|plus\ polo\ ticket\ benefit\ program|plus\ polo\ ticket\ benefits\ program|also\ polo\ ticket\ benefit|also\ polo\ ticket\ benefits|also\ polo\ ticket\ benefit\ program|also\ polo\ ticket\ benefits\ program|our\ polo\ ticket\ benefit\ scheme|our\ polo\ ticket\ benefits\ scheme|our\ polo\ ticket\ benefit\ perk|our\ polo\ ticket\ benefits\ perk|your\ polo\ ticket\ benefits\ program|your\ polo\ ticket\ benefits\ plan|your\ polo\ ticket\ benefit\ package|your\ polo\ ticket\ benefits\ package|your\ polo\ ticket\ benefit\ scheme|your\ polo\ ticket\ benefits\ scheme|your\ polo\ ticket\ benefit\ perk|your\ polo\ ticket\ benefits\ perk|the\ polo\ ticket\ benefits\ program|the\ polo\ ticket\ benefits\ scheme|the\ polo\ ticket\ benefits\ perk|a\ polo\ ticket\ benefits\ scheme|a\ polo\ ticket\ benefits\ perk|free\ polo\ ticket\ benefit\ package|free\ polo\ ticket\ benefits\ package|free\ polo\ ticket\ benefit\ scheme|free\ polo\ ticket\ benefits\ scheme|free\ polo\ ticket\ benefit\ perk|free\ polo\ ticket\ benefits\ perk|staff\ polo\ ticket\ benefits\ program|staff\ polo\ ticket\ benefit\ plan|staff\ polo\ ticket\ benefits\ plan|staff\ polo\ ticket\ benefit\ package|staff\ polo\ ticket\ benefits\ package|staff\ polo\ ticket\ benefit\ scheme|staff\ polo\ ticket\ benefits\ scheme|staff\ polo\ ticket\ benefit\ perk|staff\ polo\ ticket\ benefits\ perk|employee\ polo\ ticket\ benefits\ plan|employee\ polo\ ticket\ benefit\ package|employee\ polo\ ticket\ benefits\ package|employee\ polo\ ticket\ benefit\ scheme|employee\ polo\ ticket\ benefits\ scheme|employee\ polo\ ticket\ benefit\ perk|employee\ polo\ ticket\ benefits\ perk|monthly\ polo\ ticket\ benefit\ scheme|monthly\ polo\ ticket\ benefits\ scheme|monthly\ polo\ ticket\ benefit\ perk|monthly\ polo\ ticket\ benefits\ perk|annual\ polo\ ticket\ benefits\ program|annual\ polo\ ticket\ benefits\ plan|annual\ polo\ ticket\ benefits\ package|annual\ polo\ ticket\ benefit\ scheme|annual\ polo\ ticket\ benefits\ scheme|annual\ polo\ ticket\ benefit\ perk|annual\ polo\ ticket\ benefits\ perk|generous\ polo\ ticket\ benefits\ plan|generous\ polo\ ticket\ benefits\ package|generous\ polo\ ticket\ benefit\ scheme|generous\ polo\ ticket\ benefits\ scheme|generous\ polo\ ticket\ benefit\ perk|generous\ polo\ ticket\ benefits\ perk|paid\ polo\ ticket\ benefit\ program|paid\ polo\ ticket\ benefits\ program|paid\ polo\ ticket\ benefit\ plan|paid\ polo\ ticket\ benefits\ plan|paid\ polo\ ticket\ benefit\ package|paid\ polo\ ticket\ benefits\ package|paid\ polo\ ticket\ benefit\ scheme|paid\ polo\ ticket\ benefits\ scheme|paid\ polo\ ticket\ benefit\ perk|paid\ polo\ ticket\ benefits\ perk|includes\ polo\ ticket\ benefits\ program|includes\ polo\ ticket\ benefit\ plan|includes\ polo\ ticket\ benefits\ plan|includes\ polo\ ticket\ benefit\ package|includes\ polo\ ticket\ benefits\ package|includes\ polo\ ticket\ benefit\ scheme|includes\ polo\ ticket\ benefits\ scheme|includes\ polo\ ticket\ benefit\ perk|includes\ polo\ ticket\ benefits\ perk|with\ polo\ ticket\ benefit\ program|with\ polo\ ticket\ benefits\ program|with\ polo\ ticket\ benefit\ plan|with\ polo\ ticket\ benefits\ plan|with\ polo\ ticket\ benefit\ package|with\ polo\ ticket\ benefits\ package|with\ polo\ ticket\ benefit\ scheme|with\ polo\ ticket\ benefits\ scheme|with\ polo\ ticket\ benefit\ perk|with\ polo\ ticket\ benefits\ perk|polo\ ticket\ benefit\ for\ fiances|polo\ ticket\ benefits\ for\ fiances|polo\ ticket\ benefit\ for\ fiancees|polo\ ticket\ benefits\ for\ fiancees|polo\ ticket\ benefit\ for\ roommates|polo\ ticket\ benefits\ for\ roommates|polo\ ticket\ benefit\ for\ housemates|polo\ ticket\ benefits\ for\ housemates|polo\ ticket\ benefit\ for\ neighbors|polo\ ticket\ benefits\ for\ neighbors|polo\ ticket\ benefit\ for\ neighbours|polo\ ticket\ benefits\ for\ neighbours|polo\ ticket\ benefit\ for\ guests|polo\ ticket\ benefits\ for\ guests|polo\ ticket\ benefit\ for\ visitors|polo\ ticket\ benefits\ for\ visitors|polo\ ticket\ benefit\ lounge|polo\ ticket\ benefits\ lounge|polo\ ticket\ benefit\ room|polo\ ticket\ benefits\ room|polo\ ticket\ benefit\ space|polo\ ticket\ benefits\ space|polo\ ticket\ benefit\ area|polo\ ticket\ benefits\ area|polo\ ticket\ benefit\ zone|polo\ ticket\ benefits\ zone|polo\ ticket\ benefit\ corner|polo\ ticket\ benefits\ corner|polo\ ticket\ benefit\ hub|polo\ ticket\ benefits\ hub|polo\ ticket\ benefit\ club|polo\ ticket\ benefits\ club|polo\ ticket\ benefit\ \$4000|polo\ ticket\ benefits\ \$4000|polo\ ticket\ benefit\ worth\ \$4000|polo\ ticket\ benefits\ worth\ \$4000|polo\ ticket\ benefit\ up\ to\ \$4000|polo\ ticket\ benefits\ up\ to\ \$4000|polo\ ticket\ benefit\ \$725|polo\ ticket\ benefits\ \$725|polo\ ticket\ benefit\ \$775|polo\ ticket\ benefits\ \$775|polo\ ticket\ benefit\ every\ fortnight|polo\ ticket\ benefits\ every\ fortnight|polo\ ticket\ benefit\ fortnightly|polo\ ticket\ benefits\ fortnightly|polo\ ticket\ benefit\ biweekly|polo\ ticket\ benefits\ biweekly|polo\ ticket\ benefit\ every\ two\ weeks|polo\ ticket\ benefits\ every\ two\ weeks|polo\ ticket\ benefit\ every\ two\ months|polo\ ticket\ benefits\ every\ two\ months|polo\ ticket\ benefit\~|polo\ ticket\ benefits\~|polo\ ticket\ benefit\*|polo\ ticket\ benefits\*|polo\ ticket\ benefit\ for\ landlords|polo\ ticket\ benefits\ for\ landlords|polo\ ticket\ benefit\ for\ landladies|polo\ ticket\ benefits\ for\ landladies|polo\ ticket\ benefit\ for\ tenants|polo\ ticket\ benefits\ for\ tenants|polo\ ticket\ benefit\ for\ renters|polo\ ticket\ benefits\ for\ renters|polo\ ticket\ benefit\ for\ homeowners|polo\ ticket\ benefits\ for\ homeowners|polo\ ticket\ benefit\ for\ residents|polo\ ticket\ benefits\ for\ residents|polo\ ticket\ benefit\ for\ occupants|polo\ ticket\ benefits\ for\ occupants|polo\ ticket\ benefit\ for\ dwellers|polo\ ticket\ benefits\ for\ dwellers|polo\ ticket\ benefit\ for\ lodgers|polo\ ticket\ benefits\ for\ lodgers|polo\ ticket\ benefit\ for\ boarders|polo\ ticket\ benefits\ for\ boarders|polo\ ticket\ benefit\ arena|polo\ ticket\ benefits\ arena|polo\ ticket\ benefit\ stadium|polo\ ticket\ benefits\ stadium|polo\ ticket\ benefit\ venue|polo\ ticket\ benefits\ venue|polo\ ticket\ benefit\ campus|polo\ ticket\ benefits\ campus|polo\ ticket\ benefit\ facility|polo\ ticket\ benefits\ facility|polo\ ticket\ benefit\ complex|polo\ ticket\ benefits\ complex|polo\ ticket\ benefit\ pavilion|polo\ ticket\ benefits\ pavilion|polo\ ticket\ benefit\ terrace|polo\ ticket\ benefits\ terrace|polo\ ticket\ benefit\ balcony|polo\ ticket\ benefits\ balcony|polo\ ticket\ benefit\ deck|polo\ ticket\ benefits\ deck|polo\ ticket\ benefit\ patio|polo\ ticket\ benefits\ patio|polo\ ticket\ benefit\ \$4500|polo\ ticket\ benefits\ \$4500|polo\ ticket\ benefit\ worth\ \$4500|polo\ ticket\ benefits\ worth\ \$4500|polo\ ticket\ benefit\ up\ to\ \$4500|polo\ ticket\ benefits\ up\ to\ \$4500|polo\ ticket\ benefit\ \$825|polo\ ticket\ benefits\ \$825|polo\ ticket\ benefit\ \$875|polo\ ticket\ benefits\ \$875|polo\ ticket\ benefit\ each\ quarter|polo\ ticket\ benefits\ each\ quarter|polo\ ticket\ benefit\ per\ quarter|polo\ ticket\ benefits\ per\ quarter|polo\ ticket\ benefit\ every\ semester|polo\ ticket\ benefits\ every\ semester|polo\ ticket\ benefit\ each\ semester|polo\ ticket\ benefits\ each\ semester|polo\ ticket\ benefit\ per\ semester|polo\ ticket\ benefits\ per\ semester|polo\ ticket\ benefit\ every\ trimester|polo\ ticket\ benefits\ every\ trimester|polo\ ticket\ benefit\^|polo\ ticket\ benefits\^|polo\ ticket\ benefit\#|polo\ ticket\ benefits\#|polo\ ticket\ benefit@|polo\ ticket\ benefits@|•polo\ ticket\ benefit|•polo\ ticket\ benefits|\*\ polo\ ticket\ benefit|\*\ polo\ ticket\ benefits|>\ polo\ ticket\ benefit|>\ polo\ ticket\ benefits|—\ polo\ ticket\ benefit|—\ polo\ ticket\ benefits|–\ polo\ ticket\ benefit|–\ polo\ ticket\ benefits|enjoy\ polo\ ticket\ benefit|enjoy\ polo\ ticket\ benefits|enjoy\ polo\ ticket\ benefit\ program|enjoy\ polo\ ticket\ benefits\ program|get\ polo\ ticket\ benefit|get\ polo\ ticket\ benefits|get\ polo\ ticket\ benefit\ program|get\ polo\ ticket\ benefits\ program|receive\ polo\ ticket\ benefit|receive\ polo\ ticket\ benefits|receive\ polo\ ticket\ benefit\ program|receive\ polo\ ticket\ benefits\ program|offering\ polo\ ticket\ benefit|offering\ polo\ ticket\ benefits|offering\ polo\ ticket\ benefit\ program|offering\ polo\ ticket\ benefits\ program|providing\ polo\ ticket\ benefit|providing\ polo\ ticket\ benefits|providing\ polo\ ticket\ benefit\ program|providing\ polo\ ticket\ benefits\ program|featuring\ polo\ ticket\ benefit|featuring\ polo\ ticket\ benefits|featuring\ polo\ ticket\ benefit\ program|featuring\ polo\ ticket\ benefits\ program|polo\ ticket\ benefit\ \&\ rewards|polo\ ticket\ benefits\ \&\ rewards|polo\ ticket\ benefit\ \+\ rewards|polo\ ticket\ benefits\ \+\ rewards|polo\ ticket\ benefit\ \&\ savings|polo\ ticket\ benefits\ \&\ savings|polo\ ticket\ benefit\ \+\ savings|polo\ ticket\ benefits\ \+\ savings|polo\ ticket\ benefit\ \&\ discounts|polo\ ticket\ benefits\ \&\ discounts|polo\ ticket\ benefit\ \+\ discounts|polo\ ticket\ benefits\ \+\ discounts|‹polo\ ticket\ benefit›|‹polo\ ticket\ benefits›|„polo\ ticket\ benefit“|„polo\ ticket\ benefits“|〈polo\ ticket\ benefit〉|〈polo\ ticket\ benefits〉|​polo\ ticket\ benefit|​polo\ ticket\ benefits|polo\ ticket\ benefit​|polo\ ticket\ benefits​|⁠polo\ ticket\ benefit|⁠polo\ ticket\ benefits|polo\ ticket\ benefit⁠|polo\ ticket\ benefits⁠|﻿polo\ ticket\ benefit|﻿polo\ ticket\ benefits|polo\ ticket\ benefit﻿|polo\ ticket\ benefits﻿|great\ polo\ ticket\ benefit|great\ polo\ ticket\ benefits|great\ polo\ ticket\ benefit\ program|discounted\ polo\ ticket\ benefit|discounted\ polo\ ticket\ benefits|discounted\ polo\ ticket\ benefit\ program|employer\-paid\ polo\ ticket\ benefit|employer\-paid\ polo\ ticket\ benefits|employer\-paid\ polo\ ticket\ benefit\ program|company\-paid\ polo\ ticket\ benefit|company\-paid\ polo\ ticket\ benefits|company\-paid\ polo\ ticket\ benefit\ program|exclusive\ polo\ ticket\ benefit|exclusive\ polo\ ticket\ benefits|exclusive\ polo\ ticket\ benefit\ program|premium\ polo\ ticket\ benefit|premium\ polo\ ticket\ benefits|premium\ polo\ ticket\ benefit\ program|polo\ ticket\ benefit\ after\ probation|polo\ ticket\ benefits\ after\ probation|polo\ ticket\ benefit\ for\ part\-time\ employees|polo\ ticket\ benefits\ for\ part\-time\ employees|polo\ ticket\ benefit\ for\ full\-time\ employees|polo\ ticket\ benefits\ for\ full\-time\ employees|polo\ ticket\ benefit\?\?|polo\ ticket\ benefits\?\?|polo\ ticket\ benefits!\?|polo\ ticket\ benefit\ for\ customers|polo\ ticket\ benefits\ for\ customers|polo\ ticket\ benefit\ for\ clients|polo\ ticket\ benefits\ for\ clients|polo\ ticket\ benefits\ for\ members|polo\ ticket\ benefit\ for\ subscribers|polo\ ticket\ benefits\ for\ subscribers|polo\ ticket\ benefit\ for\ patrons|polo\ ticket\ benefits\ for\ patrons|polo\ ticket\ benefit\ for\ shoppers|polo\ ticket\ benefits\ for\ shoppers|polo\ ticket\ benefit\ for\ buyers|polo\ ticket\ benefits\ for\ buyers|polo\ ticket\ benefit\ for\ users|polo\ ticket\ benefits\ for\ users|polo\ ticket\ benefit\ studio|polo\ ticket\ benefits\ studio|polo\ ticket\ benefit\ gymnasium|polo\ ticket\ benefits\ gymnasium|polo\ ticket\ benefit\ courtyard|polo\ ticket\ benefits\ courtyard|polo\ ticket\ benefit\ garden|polo\ ticket\ benefits\ garden|polo\ ticket\ benefit\ rooftop|polo\ ticket\ benefits\ rooftop|polo\ ticket\ benefit\ clubhouse|polo\ ticket\ benefits\ clubhouse|polo\ ticket\ benefit\ lodge|polo\ ticket\ benefits\ lodge|polo\ ticket\ benefit\ resort|polo\ ticket\ benefits\ resort|polo\ ticket\ benefit\ \$5000|polo\ ticket\ benefits\ \$5000|polo\ ticket\ benefit\ worth\ \$5000|polo\ ticket\ benefits\ worth\ \$5000|polo\ ticket\ benefit\ up\ to\ \$5000|polo\ ticket\ benefits\ up\ to\ \$5000|polo\ ticket\ benefit\ \$925|polo\ ticket\ benefits\ \$925|polo\ ticket\ benefit\ \$975|polo\ ticket\ benefits\ \$975|polo\ ticket\ benefit\ per\ annum|polo\ ticket\ benefits\ per\ annum|polo\ ticket\ benefit\ each\ trimester|polo\ ticket\ benefits\ each\ trimester|polo\ ticket\ benefit\ per\ trimester|polo\ ticket\ benefits\ per\ trimester|polo\ ticket\ benefit\ every\ academic\ year|polo\ ticket\ benefits\ every\ academic\ year|polo\ ticket\ benefit\ each\ academic\ year|polo\ ticket\ benefits\ each\ academic\ year|claim\ polo\ ticket\ benefit|claim\ polo\ ticket\ benefits|redeem\ polo\ ticket\ benefit|redeem\ polo\ ticket\ benefits|unlock\ polo\ ticket\ benefit|unlock\ polo\ ticket\ benefits|access\ polo\ ticket\ benefit|access\ polo\ ticket\ benefits|explore\ polo\ ticket\ benefit|explore\ polo\ ticket\ benefits|discover\ polo\ ticket\ benefit|discover\ polo\ ticket\ benefits|polo\ ticket\ benefit\ \&\ bonuses|polo\ ticket\ benefits\ \&\ bonuses|polo\ ticket\ benefit\ \+\ bonuses|polo\ ticket\ benefits\ \+\ bonuses|polo\ ticket\ benefit\ \&\ offers|polo\ ticket\ benefits\ \&\ offers|polo\ ticket\ benefit\ \+\ offers|polo\ ticket\ benefits\ \+\ offers|polo\ ticket\ benefit\ \&\ deals|polo\ ticket\ benefits\ \&\ deals|polo\ ticket\ benefit\ \+\ deals|polo\ ticket\ benefits\ \+\ deals|《polo\ ticket\ benefit》|《polo\ ticket\ benefits》|「polo\ ticket\ benefit」|「polo\ ticket\ benefits」|【polo\ ticket\ benefit】|【polo\ ticket\ benefits】|polo\ ticket\ benefit%|polo\ ticket\ benefits%|amazing\ polo\ ticket\ benefit|amazing\ polo\ ticket\ benefits|amazing\ polo\ ticket\ benefit\ program|wonderful\ polo\ ticket\ benefit|wonderful\ polo\ ticket\ benefits|wonderful\ polo\ ticket\ benefit\ program|outstanding\ polo\ ticket\ benefit|outstanding\ polo\ ticket\ benefits|outstanding\ polo\ ticket\ benefit\ program|exceptional\ polo\ ticket\ benefit|exceptional\ polo\ ticket\ benefits|exceptional\ polo\ ticket\ benefit\ program|special\ polo\ ticket\ benefit|special\ polo\ ticket\ benefits|special\ polo\ ticket\ benefit\ program|unique\ polo\ ticket\ benefit|unique\ polo\ ticket\ benefits|unique\ polo\ ticket\ benefit\ program|\$200\ polo\ ticket\ benefit|\$200\ polo\ ticket\ benefits|\$500\ polo\ ticket\ benefit|\$500\ polo\ ticket\ benefits|polo\ ticket\ benefit\ up\ to\ \$500|polo\ ticket\ benefits\ up\ to\ \$500|polo\ ticket\ benefit\ on\ fridays|polo\ ticket\ benefits\ on\ fridays|polo\ ticket\ benefit\ on\ weekends|polo\ ticket\ benefits\ on\ weekends|polo\ ticket\ benefit\ every\ friday|polo\ ticket\ benefit\ each\ friday|polo\ ticket\ benefit\ for\ athletes|polo\ ticket\ benefits\ for\ athletes|polo\ ticket\ benefit\ for\ players|polo\ ticket\ benefits\ for\ players|polo\ ticket\ benefit\ for\ coaches|polo\ ticket\ benefits\ for\ coaches|polo\ ticket\ benefit\ for\ referees|polo\ ticket\ benefits\ for\ referees|polo\ ticket\ benefit\ for\ spectators|polo\ ticket\ benefits\ for\ spectators|polo\ ticket\ benefit\ for\ fans|polo\ ticket\ benefits\ for\ fans|polo\ ticket\ benefit\ for\ supporters|polo\ ticket\ benefits\ for\ supporters|polo\ ticket\ benefit\ field|polo\ ticket\ benefits\ field|polo\ ticket\ benefit\ court|polo\ ticket\ benefits\ court|polo\ ticket\ benefit\ pitch|polo\ ticket\ benefits\ pitch|polo\ ticket\ benefit\ rink|polo\ ticket\ benefits\ rink|polo\ ticket\ benefit\ pool|polo\ ticket\ benefits\ pool|polo\ ticket\ benefit\ track|polo\ ticket\ benefits\ track|polo\ ticket\ benefit\ trail|polo\ ticket\ benefits\ trail|polo\ ticket\ benefit\ beach|polo\ ticket\ benefits\ beach|polo\ ticket\ benefit\ \$5500|polo\ ticket\ benefits\ \$5500|polo\ ticket\ benefit\ worth\ \$5500|polo\ ticket\ benefits\ worth\ \$5500|polo\ ticket\ benefit\ up\ to\ \$5500|polo\ ticket\ benefits\ up\ to\ \$5500|polo\ ticket\ benefit\ \$1025|polo\ ticket\ benefits\ \$1025|polo\ ticket\ benefit\ \$1075|polo\ ticket\ benefits\ \$1075|polo\ ticket\ benefit\ each\ season|polo\ ticket\ benefits\ each\ season|polo\ ticket\ benefit\ per\ season|polo\ ticket\ benefits\ per\ season|polo\ ticket\ benefit\ every\ term|polo\ ticket\ benefits\ every\ term|polo\ ticket\ benefit\ each\ term|polo\ ticket\ benefits\ each\ term|polo\ ticket\ benefit\ per\ term|polo\ ticket\ benefits\ per\ term|join\ polo\ ticket\ benefit|join\ polo\ ticket\ benefits|try\ polo\ ticket\ benefit|try\ polo\ ticket\ benefits|book\ polo\ ticket\ benefit|book\ polo\ ticket\ benefits|reserve\ polo\ ticket\ benefit|reserve\ polo\ ticket\ benefits|schedule\ polo\ ticket\ benefit|schedule\ polo\ ticket\ benefits|attend\ polo\ ticket\ benefit|attend\ polo\ ticket\ benefits|polo\ ticket\ benefit\ \&\ prizes|polo\ ticket\ benefits\ \&\ prizes|polo\ ticket\ benefit\ \+\ prizes|polo\ ticket\ benefits\ \+\ prizes|polo\ ticket\ benefit\ \&\ gifts|polo\ ticket\ benefits\ \&\ gifts|polo\ ticket\ benefit\ \+\ gifts|polo\ ticket\ benefits\ \+\ gifts|polo\ ticket\ benefit\ \&\ treats|polo\ ticket\ benefits\ \&\ treats|polo\ ticket\ benefit\ \+\ treats|polo\ ticket\ benefits\ \+\ treats|〔polo\ ticket\ benefit〕|〔polo\ ticket\ benefits〕|『polo\ ticket\ benefit』|『polo\ ticket\ benefits』|polo\ ticket\ benefit_|polo\ ticket\ benefits_|polo\ ticket\ benefit>|polo\ ticket\ benefits>|our\ weekly\ polo\ ticket\ benefit|our\ weekly\ polo\ ticket\ benefits|our\ monthly\ polo\ ticket\ benefit|our\ monthly\ polo\ ticket\ benefits|polo\ ticket\ benefits\ of\ \$75|weekly\ polo\ ticket\ benefits\ package|polo\ ticket\ benefit\ for\ casual\ staff|polo\ ticket\ benefits\ for\ casual\ staff|polo\ ticket\ benefit\ for\ agency\ staff|polo\ ticket\ benefits\ for\ agency\ staff|polo\ ticket\ benefit\ for\ associates|polo\ ticket\ benefits\ for\ associates|polo\ ticket\ benefit\ for\ consultants|polo\ ticket\ benefits\ for\ consultants|polo\ ticket\ benefit\ for\ bar\ staff|polo\ ticket\ benefits\ for\ bar\ staff|polo\ ticket\ benefit\ for\ leadership|polo\ ticket\ benefits\ for\ leadership|polo\ ticket\ benefit\ for\ supervisors|polo\ ticket\ benefits\ for\ supervisors|polo\ ticket\ benefit\ of\ 200\ dollars|polo\ ticket\ benefits\ of\ 200\ dollars|polo\ ticket\ benefit\ for\ employees\ only|polo\ ticket\ benefits\ for\ employees\ only|polo\ ticket\ benefit\ up\ to\ \$50|polo\ ticket\ benefits\ up\ to\ \$50|polo\ ticket\ benefit\ \$50|polo\ ticket\ benefits\ \$50|polo\ ticket\ benefit\ \-\ free|polo\ ticket\ benefits\ \-\ free|polo\ ticket\ benefit\ starting\ now|polo\ ticket\ benefits\ starting\ now|unlimited\ polo\ ticket\ benefit|unlimited\ polo\ ticket\ benefits|unlimited\ polo\ ticket\ benefit\ program|full\ polo\ ticket\ benefit|full\ polo\ ticket\ benefits|full\ polo\ ticket\ benefit\ program|comprehensive\ polo\ ticket\ benefit|comprehensive\ polo\ ticket\ benefits|comprehensive\ polo\ ticket\ benefit\ program|onsite\ polo\ ticket\ benefit|onsite\ polo\ ticket\ benefits|onsite\ polo\ ticket\ benefit\ program|on\-site\ polo\ ticket\ benefit|on\-site\ polo\ ticket\ benefits|on\-site\ polo\ ticket\ benefit\ program|polo\ ticket\ benefit\ programme|polo\ ticket\ benefits\ programme|polo\ ticket\ benefit\ programmes|polo\ ticket\ benefit\ \(annual\)|polo\ ticket\ benefits\ \(annual\)|polo\ ticket\ benefit\ covered|polo\ ticket\ benefits\ covered|polo\ ticket\ benefit\ upon\ joining|polo\ ticket\ benefits\ upon\ joining|polo\ ticket\ benefit\ on\ joining|polo\ ticket\ benefit\ when\ you\ join|polo\ ticket\ benefit\ program:|polo\ ticket\ benefit\ program\?|polo\ ticket\ benefits\ program:|\*\*polo\ ticket\ benefit\ program\*\*|\*polo\ ticket\ benefit\ program\*|polo\ ticket\ benefit\ deals|polo\ ticket\ benefit\ offers|polo\ ticket\ benefits\ deals|polo\ ticket\ benefits\ offers|polo\ ticket\ benefit\ included\?|polo\ ticket\ benefits\ included\?|polo\ ticket\ benefit\ guaranteed|polo\ ticket\ benefits\ guaranteed|polo\ ticket\ benefit\ on\ us|polo\ ticket\ benefits\ on\ us|polo\ ticket\ benefit\ too|polo\ ticket\ benefits\ too|polo\ ticket\ benefit\ in\ pay|polo\ ticket\ benefits\ in\ pay|polo\ ticket\ benefit\ \(level\ 2\)|polo\ ticket\ benefits\ \(level\ 2\)|polo\ ticket\ benefit\ level\ 2|polo\ ticket\ benefits\ level\ 2|polo\ ticket\ benefit\ \(level\ 3\)|polo\ ticket\ benefit\ level\ 3|polo\ ticket\ benefit\ \(optional\)|polo\ ticket\ benefits\ \(optional\)|polo\ ticket\ benefit\ \(voluntary\)|polo\ ticket\ benefits\ \(voluntary\)|polo\ ticket\ benefit\ \(elective\)|polo\ ticket\ benefits\ \(elective\)|polo\ ticket\ benefit\ \(extra\)|polo\ ticket\ benefits\ \(extra\)|polo\ ticket\ benefit\ \(bonus\)|polo\ ticket\ benefits\ \(bonus\)|polo\ ticket\ benefit\ \(additional\)|polo\ ticket\ benefits\ \(additional\)|polo\ ticket\ benefit\ \(available\)|polo\ ticket\ benefits\ \(available\)|polo\ ticket\ benefit\ \(offered\)|polo\ ticket\ benefits\ \(offered\)|polo\ ticket\ benefit\ \(provided\)|polo\ ticket\ benefits\ \(provided\)|polo\ ticket\ benefit\ \(complimentary\)|polo\ ticket\ benefits\ \(complimentary\)|polo\ ticket\ benefit\ \(free\ of\ charge\)|polo\ ticket\ benefits\ \(free\ of\ charge\)|polo\ ticket\ benefit\ \(at\ no\ cost\)|polo\ ticket\ benefits\ \(at\ no\ cost\)|polo\ ticket\ benefit\ \(where\ applicable\)|polo\ ticket\ benefits\ \(where\ applicable\)|polo\ ticket\ benefit\ \(subject\ to\ availability\)|polo\ ticket\ benefits\ \(subject\ to\ availability\)|polo\ ticket\ benefit\ \(terms\ apply\)|polo\ ticket\ benefits\ \(terms\ apply\)|polo\ ticket\ benefit\ optional|polo\ ticket\ benefits\ optional|optional\ polo\ ticket\ benefit|optional\ polo\ ticket\ benefits|polo\ ticket\ optional\ benefit|polo\ ticket\ optional\ benefits|polo\ ticket\ benefit\ as\ an\ extra|polo\ ticket\ benefits\ as\ an\ extra|polo\ ticket\ benefit\ as\ a\ bonus|polo\ ticket\ benefits\ as\ a\ bonus|polo\ ticket\ benefit\ where\ applicable|polo\ ticket\ benefits\ where\ applicable|polo\ ticket\ benefit\ subject\ to\ availability|polo\ ticket\ benefits\ subject\ to\ availability|polo\ ticket\ benefit\ terms\ apply|polo\ ticket\ benefits\ terms\ apply|polo\ ticket\ benefit\ at\ no\ extra\ cost|polo\ ticket\ benefits\ at\ no\ extra\ cost|polo\ ticket\ benefit\ free\ of\ charge|polo\ ticket\ benefits\ free\ of\ charge|polo\ ticket\ benefit\ at\ no\ charge|polo\ ticket\ benefits\ at\ no\ charge|polo\ ticket\ benefit\ as\ part\ of\ compensation|polo\ ticket\ benefits\ as\ part\ of\ compensation|polo\ ticket\ benefit\ available\ now|polo\ ticket\ benefits\ available\ now|polo\ ticket\ benefit\ to\ employees|polo\ ticket\ benefits\ to\ employees|polo\ ticket\ benefit\ offering|polo\ ticket\ benefits\ offering|polo\ ticket\ benefit\ as\ well|polo\ ticket\ benefits\ as\ well|polo\ ticket\ benefit\ daily|polo\ ticket\ benefits\ daily|polo\ ticket\ benefit\ at\ work|polo\ ticket\ benefits\ at\ work|polo\ ticket\ benefit\ on\ site|polo\ ticket\ benefits\ on\ site|polo\ ticket\ benefit\ program\ at\ work|polo\ ticket\ benefit\ program\ on\ site|polo\ ticket\ benefit—included|polo\ ticket\ benefits—included|polo\ ticket\ benefit\ \&\ program|polo\ ticket\ benefits\ \&\ program|polo\ ticket\ benefit\ \(no\ cost\)|polo\ ticket\ benefits\ \(no\ cost\)|polo\ ticket\ benefit\ for\ the\ season|polo\ ticket\ benefits\ for\ the\ season|polo\ ticket\ benefit\ annual|polo\ ticket\ benefits\ annual|eligible\ for\ polo\ ticket\ benefit|eligible\ for\ polo\ ticket\ benefits|polo\ ticket\ benefit\ eligible|polo\ ticket\ benefits\ eligible|free\ polo\ ticket\ benefit\ \(optional\)|free\ polo\ ticket\ benefits\ \(optional\)|polo\ ticket\ benefit\ \(perk\)|polo\ ticket\ benefits\ \(perk\)|polo\ ticket\ benefit\ \(yearly\)|polo\ ticket\ benefits\ \(yearly\)|polo\ ticket\ benefit\ \(seasonal\)|polo\ ticket\ benefits\ \(seasonal\)|polo\ ticket\ benefit\ \(unlimited\)|polo\ ticket\ benefits\ \(unlimited\)|polo\ ticket\ benefit\ \(for\ all\)|polo\ ticket\ benefits\ \(for\ all\)|polo\ ticket\ benefit\ \(season\)|polo\ ticket\ benefits\ \(season\)|polo\ ticket\ benefit\ for\ cousin|polo\ ticket\ benefits\ for\ cousin|polo\ ticket\ benefit\ for\ son|polo\ ticket\ benefits\ for\ son|polo\ ticket\ benefit\ for\ daughter|polo\ ticket\ benefits\ for\ daughter|polo\ ticket\ benefit\ for\ brother|polo\ ticket\ benefits\ for\ brother|polo\ ticket\ benefit\ for\ sister|polo\ ticket\ benefits\ for\ sister|polo\ ticket\ benefit\ for\ husband|polo\ ticket\ benefits\ for\ husband|polo\ ticket\ benefit\ for\ wife|polo\ ticket\ benefits\ for\ wife|polo\ ticket\ benefit\ for\ niece|polo\ ticket\ benefits\ for\ niece|polo\ ticket\ benefit\ for\ nephew|polo\ ticket\ benefits\ for\ nephew|polo\ ticket\ benefit\ for\ uncle|polo\ ticket\ benefits\ for\ uncle|polo\ ticket\ benefit\ for\ aunt|polo\ ticket\ benefits\ for\ aunt|polo\ ticket\ benefit\ for\ grandchild|polo\ ticket\ benefits\ for\ grandchild|polo\ ticket\ benefit\ for\ sibling|polo\ ticket\ benefits\ for\ sibling|polo\ ticket\ benefit\ for\ parent|polo\ ticket\ benefits\ for\ parent|polo\ ticket\ benefit\ for\ mother|polo\ ticket\ benefits\ for\ mother|polo\ ticket\ benefit\ for\ father|polo\ ticket\ benefits\ for\ father|polo\ ticket\ benefit\ for\ child|polo\ ticket\ benefits\ for\ child|polo\ ticket\ benefit\ for\ spouse|polo\ ticket\ benefits\ for\ spouse|polo\ ticket\ benefit\ for\ partner|polo\ ticket\ benefits\ for\ partner|polo\ ticket\ benefit\ for\ dependent|polo\ ticket\ benefits\ for\ dependent|polo\ ticket\ benefit\ for\ retiree|polo\ ticket\ benefits\ for\ retiree|polo\ ticket\ benefit\ for\ veteran|polo\ ticket\ benefits\ for\ veteran|polo\ ticket\ benefit\ for\ senior|polo\ ticket\ benefits\ for\ senior|polo\ ticket\ benefit\ for\ grandparent|polo\ ticket\ benefits\ for\ grandparent|polo\ ticket\ benefit\ for\ toddler|polo\ ticket\ benefits\ for\ toddler|polo\ ticket\ benefit\ for\ infant|polo\ ticket\ benefits\ for\ infant|polo\ ticket\ benefit\ for\ baby|polo\ ticket\ benefits\ for\ baby|polo\ ticket\ benefit\ for\ teen|polo\ ticket\ benefits\ for\ teen|polo\ ticket\ benefit\ for\ teenager|polo\ ticket\ benefits\ for\ teenager|polo\ ticket\ benefit\ for\ adult|polo\ ticket\ benefits\ for\ adult|polo\ ticket\ benefit\ for\ woman|polo\ ticket\ benefits\ for\ woman|polo\ ticket\ benefit\ for\ man|polo\ ticket\ benefits\ for\ man|polo\ ticket\ benefit\ for\ girl|polo\ ticket\ benefits\ for\ girl|polo\ ticket\ benefit\ for\ boy|polo\ ticket\ benefits\ for\ boy|polo\ ticket\ benefit\ for\ your\ family|polo\ ticket\ benefits\ for\ your\ family|polo\ ticket\ benefit\ for\ family|polo\ ticket\ benefits\ for\ family|polo\ ticket\ benefit\ for\ your\ friends|polo\ ticket\ benefits\ for\ your\ friends|polo\ ticket\ benefit\ program\ included|polo\ ticket\ benefits\ program\ included|polo\ ticket\ benefit\ package\ included|polo\ ticket\ benefits\ package\ included|polo\ ticket\ benefit\ plan\ included|polo\ ticket\ benefits\ plan\ included|polo\ ticket\ benefit\ for\ coworkers|polo\ ticket\ benefits\ for\ coworkers|polo\ ticket\ benefit\ for\ co\-workers|polo\ ticket\ benefits\ for\ co\-workers|polo\ ticket\ benefit\ for\ coworker|polo\ ticket\ benefits\ for\ coworker|polo\ ticket\ benefit\ tomorrow|polo\ ticket\ benefits\ tomorrow|polo\ ticket\ benefit\ forever|polo\ ticket\ benefits\ forever|polo\ ticket\ benefit\ plus|polo\ ticket\ benefits\ plus|polo\ ticket\ benefit\ tonight|polo\ ticket\ benefits\ tonight|polo\ ticket\ benefit\ always|polo\ ticket\ benefits\ always|polo\ ticket\ benefit\ gym|polo\ ticket\ benefits\ gym|polo\ ticket\ benefit\ \(gym\)|polo\ ticket\ benefits\ \(gym\)|polo\ ticket\ benefit\ for\ friend|polo\ ticket\ benefits\ for\ friend|polo\ ticket\ benefit\ for\ friends|polo\ ticket\ benefits\ for\ friends|polo\ ticket\ benefit\ for\ grandma|polo\ ticket\ benefits\ for\ grandma|polo\ ticket\ benefit\ for\ grandpa|polo\ ticket\ benefits\ for\ grandpa|polo\ ticket\ benefit\ for\ roommate|polo\ ticket\ benefits\ for\ roommate|polo\ ticket\ benefit\ for\ boyfriend|polo\ ticket\ benefits\ for\ boyfriend|polo\ ticket\ benefit\ for\ girlfriend|polo\ ticket\ benefits\ for\ girlfriend|polo\ ticket\ benefit\ of\ \$650|polo\ ticket\ benefits\ of\ \$650|polo\ ticket\ benefit\ worth\ \$650|polo\ ticket\ benefits\ worth\ \$650|polo\ ticket\ benefit\ up\ to\ \$650|polo\ ticket\ benefits\ up\ to\ \$650|polo\ ticket\ benefit\ \$650|polo\ ticket\ benefits\ \$650|polo\ ticket\ benefit\ of\ \$750|polo\ ticket\ benefits\ of\ \$750|polo\ ticket\ benefit\ worth\ \$750|polo\ ticket\ benefits\ worth\ \$750|polo\ ticket\ benefit\ up\ to\ \$750|polo\ ticket\ benefits\ up\ to\ \$750|polo\ ticket\ benefit\ \$750|polo\ ticket\ benefits\ \$750|polo\ ticket\ benefit\ of\ \$850|polo\ ticket\ benefits\ of\ \$850|polo\ ticket\ benefit\ worth\ \$850|polo\ ticket\ benefits\ worth\ \$850|polo\ ticket\ benefit\ up\ to\ \$850|polo\ ticket\ benefits\ up\ to\ \$850|polo\ ticket\ benefit\ \$850|polo\ ticket\ benefits\ \$850|polo\ ticket\ benefit\ \(pool\)|polo\ ticket\ benefits\ \(pool\)|polo\ ticket\ benefit\ \(court\)|polo\ ticket\ benefits\ \(court\)|polo\ ticket\ benefit\ \(field\)|polo\ ticket\ benefits\ \(field\)|polo\ ticket\ benefit\ \(track\)|polo\ ticket\ benefits\ \(track\)|polo\ ticket\ benefit\ \(rink\)|polo\ ticket\ benefits\ \(rink\)|polo\ ticket\ benefit\ \(studio\)|polo\ ticket\ benefits\ \(studio\)|polo\ ticket\ benefit"|polo\ ticket\ benefits"|polo\ ticket\ benefit'|polo\ ticket\ benefits'|polo\ ticket\ benefit\]|polo\ ticket\ benefits\]|polo\ ticket\ benefit\}|polo\ ticket\ benefits\}|polo\ ticket\ benefit”|polo\ ticket\ benefits”|polo\ ticket\ benefit’|polo\ ticket\ benefits’|polo\ ticket\ benefit»|polo\ ticket\ benefits»|employer\ polo\ ticket\ benefit|employer\ polo\ ticket\ benefits|polo\ ticket\ benefit\ paid|polo\ ticket\ benefits\ paid|polo\ ticket\ benefit\ quarterly|polo\ ticket\ benefits\ quarterly|polo\ ticket\ benefit\ 2x\ a\ month|polo\ ticket\ benefits\ 2x\ a\ month|polo\ ticket\ benefit\ 2x\ per\ month|polo\ ticket\ benefits\ 2x\ per\ month|polo\ ticket\ benefit\ 2x\ monthly|polo\ ticket\ benefits\ 2x\ monthly|\-\ polo\ ticket\ benefit|\-\ polo\ ticket\ benefits|•\ polo\ ticket\ benefit|•\ polo\ ticket\ benefits|·\ polo\ ticket\ benefit|·\ polo\ ticket\ benefits|polo\ ticket\ benefit\ —|polo\ ticket\ benefits\ —|polo\ ticket\ benefit\ •|polo\ ticket\ benefits\ •|polo\ ticket\ benefit\ \(sauna\)|polo\ ticket\ benefits\ \(sauna\)|polo\ ticket\ benefit\ \(spa\)|polo\ ticket\ benefits\ \(spa\)|polo\ ticket\ benefit\ sauna|polo\ ticket\ benefits\ sauna|polo\ ticket\ benefit\ spa|polo\ ticket\ benefits\ spa|polo\ ticket\ benefit\ for\ pets|polo\ ticket\ benefits\ for\ pets|polo\ ticket\ benefit\ for\ pet|polo\ ticket\ benefits\ for\ pet|polo\ ticket\ benefit\ plus\ perks|polo\ ticket\ benefits\ plus\ perks|polo\ ticket\ benefit\ plus\ benefits|polo\ ticket\ benefits\ plus\ benefits|polo\ ticket\ benefit\ plus\ extras|polo\ ticket\ benefits\ plus\ extras|polo\ ticket\ benefit\ plus\ rewards|polo\ ticket\ benefits\ plus\ rewards|polo\ ticket\ benefit\ plus\ bonuses|polo\ ticket\ benefits\ plus\ bonuses|polo\ ticket\ benefit\ of\ \$450|polo\ ticket\ benefits\ of\ \$450|polo\ ticket\ benefit\ worth\ \$450|polo\ ticket\ benefits\ worth\ \$450|polo\ ticket\ benefit\ up\ to\ \$450|polo\ ticket\ benefits\ up\ to\ \$450|polo\ ticket\ benefit\ \$450|polo\ ticket\ benefits\ \$450|polo\ ticket\ benefit\ of\ \$550|polo\ ticket\ benefits\ of\ \$550|polo\ ticket\ benefit\ worth\ \$550|polo\ ticket\ benefits\ worth\ \$550|polo\ ticket\ benefit\ up\ to\ \$550|polo\ ticket\ benefits\ up\ to\ \$550|polo\ ticket\ benefit\ \$550|polo\ ticket\ benefits\ \$550|polo\ ticket\ benefit\ of\ \$350|polo\ ticket\ benefits\ of\ \$350|polo\ ticket\ benefit\ worth\ \$350|polo\ ticket\ benefits\ worth\ \$350|polo\ ticket\ benefit\ up\ to\ \$350|polo\ ticket\ benefits\ up\ to\ \$350|polo\ ticket\ benefit\ \$350|polo\ ticket\ benefits\ \$350|\$350\ polo\ ticket\ benefit|\$350\ polo\ ticket\ benefits|up\ to\ \$350\ polo\ ticket\ benefit|up\ to\ \$350\ polo\ ticket\ benefits|polo\ ticket\ benefit\ of\ \$1050|polo\ ticket\ benefits\ of\ \$1050|polo\ ticket\ benefit\ worth\ \$1050|polo\ ticket\ benefits\ worth\ \$1050|polo\ ticket\ benefit\ up\ to\ \$1050|polo\ ticket\ benefits\ up\ to\ \$1050|polo\ ticket\ benefit\ \$1050|polo\ ticket\ benefits\ \$1050|\$1050\ polo\ ticket\ benefit|\$1050\ polo\ ticket\ benefits|up\ to\ \$1050\ polo\ ticket\ benefit|up\ to\ \$1050\ polo\ ticket\ benefits|polo\ ticket\ benefit\ for\ dogs|polo\ ticket\ benefits\ for\ dogs|polo\ ticket\ benefit\ for\ cats|polo\ ticket\ benefits\ for\ cats|polo\ ticket\ benefit\ for\ pet\ owners|polo\ ticket\ benefits\ for\ pet\ owners|polo\ ticket\ benefit\ \(dogs\)|polo\ ticket\ benefits\ \(dogs\)|polo\ ticket\ benefit\ \(cats\)|polo\ ticket\ benefits\ \(cats\)|polo\ ticket\ benefit\ 3x\ a\ month|polo\ ticket\ benefits\ 3x\ a\ month|polo\ ticket\ benefit\ 3x\ per\ month|polo\ ticket\ benefits\ 3x\ per\ month|polo\ ticket\ benefit\ 3x\ monthly|polo\ ticket\ benefits\ 3x\ monthly|polo\ ticket\ benefit\ twice\ per\ month|polo\ ticket\ benefits\ twice\ per\ month|polo\ ticket\ benefit\ once\ per\ month|polo\ ticket\ benefits\ once\ per\ month|polo\ ticket\ benefit\ for\ teams|polo\ ticket\ benefits\ for\ teams|polo\ ticket\ benefit\ for\ the\ teams|polo\ ticket\ benefits\ for\ the\ teams|polo\ ticket\ benefit\ payment|polo\ ticket\ benefits\ payment|polo\ ticket\ benefit\ payments|polo\ ticket\ benefits\ payments|polo\ ticket\ benefit\ contribution|polo\ ticket\ benefits\ contribution|polo\ ticket\ benefit\ contributions|polo\ ticket\ benefits\ contributions|polo\ ticket\ benefit\ program\ \$400|polo\ ticket\ benefits\ program\ \$400|polo\ ticket\ benefit\ package\ \$400|polo\ ticket\ benefits\ package\ \$400|polo\ ticket\ benefit\ plan\ \$400|polo\ ticket\ benefits\ plan\ \$400|polo\ ticket\ benefit\ program\ worth\ \$400|polo\ ticket\ benefits\ program\ worth\ \$400|polo\ ticket\ benefit\ package\ worth\ \$400|polo\ ticket\ benefits\ package\ worth\ \$400|free\ polo\ ticket\ benefit\ \$400|free\ polo\ ticket\ benefits\ \$400|polo\ ticket\ benefit\ for\ staff\?|polo\ ticket\ benefits\ for\ staff\?|polo\ ticket\ benefit\ for\ employees\?|polo\ ticket\ benefits\ for\ employees\?|polo\ ticket\ benefit\ for\ staff:|polo\ ticket\ benefits\ for\ staff:|polo\ ticket\ benefit\ for\ employees:|polo\ ticket\ benefits\ for\ employees:|polo\ ticket\ benefit\ for\ team\?|polo\ ticket\ benefits\ for\ team\?|polo\ ticket\ benefit\ for\ teams\?|polo\ ticket\ benefits\ for\ teams\?|polo\ ticket\ benefits\ for\ directors|polo\ ticket\ benefits\ on\ joining|the\ polo\ ticket\ benefits\ for\ employees|polo\ ticket\ benefits\ package\ provided|polo\ ticket\ benefits\ for\ gig\ workers|polo\ ticket\ benefits\ worth\ \$200|polo\ ticket\ benefits\ program\ on\ site|polo\ ticket\ benefit\ \$250|polo\ ticket\ benefit\ for\ ferrets|polo\ ticket\ benefits\ for\ ferrets|polo\ ticket\ benefit\ administration|polo\ ticket\ benefits\ administration|polo\ ticket\ benefit\ provided\ monthly|polo\ ticket\ benefits\ provided\ monthly|polo\ ticket\ benefits\ for\ nurses|polo\ ticket\ benefits\ for\ drivers|polo\ ticket\ benefit\ for\ all\ nurses|polo\ ticket\ benefits\ for\ all\ nurses|polo\ ticket\ benefit\ of\ \$12345|polo\ ticket\ benefits\ of\ \$12345|polo\ ticket\ benefit\ worth\ \$12345|polo\ ticket\ benefits\ worth\ \$12345|polo\ ticket\ benefit\ up\ to\ \$12345|polo\ ticket\ benefits\ up\ to\ \$12345|polo\ ticket\ benefit\ \$12345|polo\ ticket\ benefits\ \$12345|\$12345\ polo\ ticket\ benefit|\$12345\ polo\ ticket\ benefits|up\ to\ \$12345\ polo\ ticket\ benefit|up\ to\ \$12345\ polo\ ticket\ benefits|a\ polo\-ticket\-benefits|a\ polo\-ticket\-benefit\ program|a\ polo\-ticket\-benefits\ program|a\ polo\-ticket\-benefit\ plan|a\ polo\-ticket\-benefits\ plan|a\ polo\-ticket\-benefit\ package|a\ polo\-ticket\-benefits\ package|the\ polo\-ticket\-benefit\ program|the\ polo\-ticket\-benefits\ program|the\ polo\-ticket\-benefit\ plan|the\ polo\-ticket\-benefits\ plan|the\ polo\-ticket\-benefit\ package|the\ polo\-ticket\-benefits\ package|complimentary\ polo\ ticket\ benefit\ for\ volunteers|complimentary\ polo\ ticket\ benefits\ for\ volunteers|complimentary\ polo\ ticket\ benefit\ for\ dependents|complimentary\ polo\ ticket\ benefits\ for\ dependents|complimentary\ polo\ ticket\ benefit\ for\ staff|complimentary\ polo\ ticket\ benefits\ for\ staff|complimentary\ polo\ ticket\ benefit\ for\ employees|complimentary\ polo\ ticket\ benefits\ for\ employees|complimentary\ polo\-ticket\-benefit|complimentary\ polo\-ticket\-benefits|yearly\ polo\ ticket\ benefit\ for\ volunteers|yearly\ polo\ ticket\ benefits\ for\ volunteers|yearly\ polo\ ticket\ benefit\ for\ dependents|yearly\ polo\ ticket\ benefits\ for\ dependents|yearly\ polo\ ticket\ benefit\ for\ staff|yearly\ polo\ ticket\ benefits\ for\ staff|yearly\ polo\ ticket\ benefit\ for\ employees|yearly\ polo\ ticket\ benefits\ for\ employees|yearly\ polo\-ticket\-benefit|yearly\ polo\-ticket\-benefits|polo\ ticket\ benefit\ for\ all\ volunteers|polo\ ticket\ benefits\ for\ all\ volunteers|polo\ ticket\ benefit\ for\ all\ dependents|polo\ ticket\ benefits\ for\ all\ dependents|polo\ ticket\ benefit\ program\ for\ volunteers|polo\ ticket\ benefits\ program\ for\ volunteers|polo\ ticket\ benefit\ program\ for\ dependents|polo\ ticket\ benefits\ program\ for\ dependents|polo\ ticket\ benefit\ plan\ for\ volunteers|polo\ ticket\ benefits\ plan\ for\ volunteers|polo\ ticket\ benefit\ plan\ for\ dependents|polo\ ticket\ benefits\ plan\ for\ dependents|the\ polo\ ticket\-benefit|free\ polo\-ticket\-benefit|free\ polo\-ticket\-benefits|monthly\ polo\-ticket\-benefit|monthly\ polo\-ticket\-benefits|our\ polo\-ticket\-benefit|our\ polo\-ticket\-benefits|your\ polo\-ticket\-benefit|your\ polo\-ticket\-benefits|with\ polo\-ticket\-benefit|with\ polo\-ticket\-benefits|includes\ polo\-ticket\-benefit|includes\ polo\-ticket\-benefits|includes\ a\ polo\-ticket\-benefit|includes\ a\ polo\-ticket\-benefits|includes\ the\ polo\-ticket\-benefit|includes\ the\ polo\-ticket\-benefits|with\ a\ polo\-ticket\-benefit|with\ a\ polo\-ticket\-benefits|with\ the\ polo\-ticket\-benefit|with\ the\ polo\-ticket\-benefits|free\ polo\ ticket\-benefit|free\ polo\ ticket\-benefits|monthly\ polo\ ticket\-benefit|monthly\ polo\ ticket\-benefits|our\ polo\ ticket\-benefit|our\ polo\ ticket\-benefits|polo\-ticket\-benefit\ program|polo\-ticket\-benefits\ program|free\ polo\-ticket\-benefit\ program|monthly\ polo\-ticket\-benefit\ program|polo\-ticket\-benefit\ plan|polo\-ticket\-benefits\ plan|free\ polo\-ticket\-benefit\ plan|monthly\ polo\-ticket\-benefit\ plan|polo\-ticket\-benefit\ package|polo\-ticket\-benefits\ package|free\ polo\-ticket\-benefit\ package|monthly\ polo\-ticket\-benefit\ package|\(polo\-ticket\-benefit\)|\(polo\-ticket\-benefits\)|\(polo\ ticket\ benefits\)|\(polo\-ticket\ benefit\)|\(polo\-ticket\ benefits\)|polo\-ticket\-benefit\.\.\.|polo\-ticket\-benefits\.\.\.|excellent\ polo\ ticket\ benefit|excellent\ polo\ ticket\ benefits|excellent\ polo\-ticket\-benefit|excellent\ polo\-ticket\-benefits|generous\ polo\-ticket\-benefit|generous\ polo\-ticket\-benefits|a\ generous\ polo\ ticket\ benefit|a\ generous\ polo\ ticket\ benefits|a\ generous\ polo\-ticket\-benefit|a\ generous\ polo\-ticket\-benefits|the\ generous\ polo\ ticket\ benefit|the\ generous\ polo\ ticket\ benefits|the\ generous\ polo\-ticket\-benefit|the\ generous\ polo\-ticket\-benefits|great\ polo\-ticket\-benefit|great\ polo\-ticket\-benefits|fantastic\ polo\ ticket\ benefit|fantastic\ polo\ ticket\ benefits|fantastic\ polo\-ticket\-benefit|fantastic\ polo\-ticket\-benefits|amazing\ polo\-ticket\-benefit|amazing\ polo\-ticket\-benefits|superb\ polo\ ticket\ benefit|superb\ polo\ ticket\ benefits|superb\ polo\-ticket\-benefit|superb\ polo\-ticket\-benefits|outstanding\ polo\-ticket\-benefit|outstanding\ polo\-ticket\-benefits|incredible\ polo\ ticket\ benefit|incredible\ polo\ ticket\ benefits|incredible\ polo\-ticket\-benefit|incredible\ polo\-ticket\-benefits|polo\ ticket\ benefit\ provided\ to\ staff|polo\ ticket\ benefits\ provided\ to\ staff|polo\ ticket\ benefit\ provided\ to\ employees|polo\ ticket\ benefits\ provided\ to\ employees|polo\ ticket\ benefit\ provided\ to\ all\ staff|polo\ ticket\ benefits\ provided\ to\ all\ staff|polo\ ticket\ benefit\ provided\ to\ all\ employees|polo\ ticket\ benefits\ provided\ to\ all\ employees|polo\ ticket\ benefit\ on\ offer|polo\ ticket\ benefits\ on\ offer|polo\ ticket\ benefit\ after\ 30\ days|polo\ ticket\ benefits\ after\ 30\ days|polo\ ticket\ benefit\ after\ 60\ days|polo\ ticket\ benefits\ after\ 60\ days|polo\ ticket\ benefit\ after\ 90\ days|polo\ ticket\ benefits\ after\ 90\ days|polo\ ticket\ benefit\ after\ 3\ months|polo\ ticket\ benefits\ after\ 3\ months|polo\ ticket\ benefit\ after\ six\ months|polo\ ticket\ benefits\ after\ six\ months|polo\ ticket\ benefits\ worth\ \$500|polo\ ticket\ benefits\ worth\ \$100|polo\ ticket\ benefit\ valued\ at\ \$500|polo\ ticket\ benefits\ valued\ at\ \$500|polo\ ticket\ benefit\ worth\ 500|polo\ ticket\ benefits\ worth\ 500|polo\ ticket\ benefit\ worth\ 500\ dollars|polo\ ticket\ benefits\ worth\ 500\ dollars|a\ polo\ ticket\ benefit\ on\ offer|the\ polo\ ticket\ benefit\ on\ offer|polo﻿ticket﻿benefit|polo﻿ticket﻿benefits|polo\ ticket﻿benefit|polo\ ticket﻿benefits|polo﻿ticket\ benefit|plus\ a\ polo\ ticket\ benefit|plus\ a\ polo\ ticket\ benefits|plus\ a\ polo\-ticket\-benefit|plus\ a\ polo\-ticket\-benefits|also\ a\ polo\ ticket\ benefit|also\ a\ polo\ ticket\ benefits|also\ a\ polo\-ticket\-benefit|also\ a\ polo\-ticket\-benefits|plus\ the\ polo\ ticket\ benefit|plus\ the\ polo\ ticket\ benefits|plus\ the\ polo\-ticket\-benefit|plus\ the\ polo\-ticket\-benefits|also\ the\ polo\ ticket\ benefit|also\ the\ polo\ ticket\ benefits|also\ the\ polo\-ticket\-benefit|also\ the\ polo\-ticket\-benefits|plus\ polo\-ticket\-benefit|plus\ polo\-ticket\-benefits|also\ polo\-ticket\-benefit|also\ polo\-ticket\-benefits|polo\ ticket\ benefit\ worth\ up\ to\ \$500|polo\ ticket\ benefits\ worth\ up\ to\ \$500|polo\ ticket\ benefit\ worth\ up\ to\ \$100|polo\ ticket\ benefits\ worth\ up\ to\ \$100|polo\ ticket\ benefit\ worth\ up\ to\ \$250|polo\ ticket\ benefits\ worth\ up\ to\ \$250|polo\ ticket\ benefit\ worth\ up\ to\ \$1000|polo\ ticket\ benefits\ worth\ up\ to\ \$1000|polo\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|polo\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|polo\ ticket\ benefit\ on\ offer\ now|polo\ ticket\ benefits\ on\ offer\ now|polo\ ticket\ benefit\ after\ three\ months|polo\ ticket\ benefits\ after\ three\ months|polo\ ticket\ benefit\ after\ 6\ months|polo\ ticket\ benefits\ after\ 6\ months|polo\ ticket\ benefit\ after\ one\ year|polo\ ticket\ benefits\ after\ one\ year|polo\ ticket\ benefit\ after\ 1\ year|polo\ ticket\ benefits\ after\ 1\ year|polo\ ticket\ benefit\ after\ 12\ months|polo\ ticket\ benefits\ after\ 12\ months|polo\ ticket\ benefit\ from\ day\ 1|polo\ ticket\ benefits\ from\ day\ 1|polo\ ticket\ benefit\ starting\ day\ one|polo\ ticket\ benefits\ starting\ day\ one|polo\ ticket\ benefit\ after\ 90\ days\ of\ employment|polo\ ticket\ benefits\ after\ 90\ days\ of\ employment|polo\ ticket\ benefit\ provided\ to\ all\ team\ members|polo\ ticket\ benefits\ provided\ to\ all\ team\ members|polo\ ticket\ benefits\ for\ all\ team\ members|a\ polo\ ticket\ benefit\ worth\ \$500|the\ polo\ ticket\ benefit\ worth\ \$500|a\ polo\ ticket\ benefits\ on\ offer|the\ polo\ ticket\ benefits\ on\ offer|a\ polo\ ticket\ benefit\ on\ offer\ now|the\ polo\ ticket\ benefit\ on\ offer\ now|plus\ a\ polo\ ticket\ benefit\ program|also\ a\ polo\ ticket\ benefit\ program|polo\ ticket\ benefit\ program\ on\ offer|polo\ ticket\ benefits\ program\ on\ offer|polo\ ticket\ benefit\ perk\ on\ offer|polo\ ticket\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
