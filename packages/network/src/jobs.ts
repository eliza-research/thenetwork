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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trinquete\ credit\ benefit|trinquete\ credit\ benefit\ program|trinquete\ credit\ provided\ benefit|trinquete\ credit\ allowance\ benefit|trinquete\ credit\ stipend\ benefit|trinquete\ credit\ coverage\ benefit|trinquete\ credit\ perk\ benefit\ program|trinquete\ credit\ access\ benefit\ program|trinquete\ credit\ benefit\ provided|employee\ trinquete\ credit\ benefit|trinquete\ credit\ benefits|trinquete\ credit\ benefit\ included|trinquete\ credit\ benefit\ package|includes\ trinquete\ credit\ benefit|free\ trinquete\ credit\ benefit|trinquete\ credit\ benefit\-program|trinquete\-credit\ benefit\-program|trinquete\ credit\ benefit\ plan|trinquete\ credit\ benefit\ offered|trinquete\ credit\ benefits\ program|trinquete\ credit\-benefit|trinquete\-credit\ benefit|trinquete\-credit\-benefit|trinquete\ credit\-benefit\ program|trinquete\ credit\ benefits\ package|employee\ trinquete\ credit\ benefits|trinquete\ credit\ benefits\ included|trinquete\-credit\ benefits|trinquete\ credit\ benefits\ plan|trinquete\ credit\ benefits\ offered|includes\ trinquete\ credit\ benefits|free\ trinquete\ credit\ benefits|a\ trinquete\ credit\ benefit|the\ trinquete\ credit\ benefit|\(trinquete\ credit\ benefit\)|trinquete\ credit\ benefit\?|trinquete\ credit\ benefit:|trinquete–credit\ benefit|a\ trinquete\ credit\ benefits|the\ trinquete\ credit\ benefits|free\ trinquete\ credit\ benefits\ program|free\ trinquete\ credit\ benefit\ program|trinquete\ credit\ benefit\ available|trinquete\ credit\ benefits\ available|our\ trinquete\ credit\ benefit|with\ trinquete\ credit\ benefit|trinquete\ credit–benefit|trinquete\ credit\ benefit\ for\ employees|trinquete\ credit\ benefits\ for\ employees|trinquete\ credit\ benefit\ for\ staff|trinquete\ credit\ benefits\ for\ staff|trinquete\ credit\ benefit\ for\ all\ staff|trinquete\ credit\ benefits\ for\ all\ staff|trinquete—credit\ benefit|trinquete\ credit—benefit|trinquete—credit\ benefits|trinquete\ credit—benefits|trinquete–credit\ benefits|trinquete\ credit–benefits|trinquete\ credit\-benefits|trinquete\-credit\-benefits|trinquete\ credit\-benefits\ program|trinquete\-credit\ benefits\ program|trinquete\ credit\ benefit\ for\ all\ employees|trinquete\ credit\ benefits\ for\ all\ employees|trinquete\-credit\ benefit\ program|trinquete\-credit\ benefit\ plan|trinquete\-credit\ benefits\ plan|trinquete\ credit\ benefit\ programs|trinquete\ credit\ benefits\ programs|trinquete\ credit\ benefits\-program|trinquete–credit\ benefit\ program|trinquete—credit\ benefit\ program|a\ trinquete\ credit\ benefit\ program|the\ trinquete\ credit\ benefit\ program|a\ trinquete\ credit\ benefits\ program|trinquete–credit–benefit|trinquete–credit–benefits|trinquete—credit—benefit|trinquete\ credit\ benefit\ for\ team|trinquete\ credit\ benefits\ for\ team|trinquete\ credit\ benefit\ for\ the\ team|trinquete\ credit\ benefits\ for\ the\ team|including\ trinquete\ credit\ benefit|including\ trinquete\ credit\ benefits|includes\ a\ trinquete\ credit\ benefit|includes\ the\ trinquete\ credit\ benefit|including\ a\ trinquete\ credit\ benefit|including\ the\ trinquete\ credit\ benefit|your\ trinquete\ credit\ benefit|trinquete\ credit\ benefit\ packages|trinquete\ credit\ benefit\ plans|trinquete\ credit\ benefits\ packages|trinquete\ credit\ benefits\ plans|trinquete\ credit\ benefit\ for\ everyone|trinquete\ credit\ benefits\ for\ everyone|trinquete\ credit\ benefit\ for\ members|trinquete\ credit\ benefit\ for\ workers|trinquete—credit—benefits|trinquete\ credit\ benefit\ for\ colleagues|trinquete\ credit\ benefits\ for\ colleagues|trinquete\ credit\ benefit\ for\ teammates|trinquete\ credit\ benefits\ for\ teammates|trinquete\ credit\ benefits\ for\ workers|trinquete\ credit\ benefit\ for\ all\ workers|trinquete\ credit\ benefit\ for\ personnel|trinquete\ credit\ benefits\ for\ personnel|trinquete\ credit\ benefit\ for\ all\ members|trinquete\ credit\ benefit\ program\ for\ employees|trinquete\ credit\ benefits\ program\ for\ employees|trinquete\ credit\ benefit\ plan\ for\ staff|trinquete\ credit\ benefits\ plan\ for\ staff|trinquete\ credit\ benefit\ program\ for\ staff|trinquete\ credit\ benefit\ plan\ for\ employees|trinquete\ credit\ benefits\ program\ for\ staff|trinquete\ credit\ benefits\ plan\ for\ employees|trinquete\ credit\ benefit\ for\ our\ staff|trinquete\ credit\ benefits\ for\ our\ staff|trinquete\ credit\ benefit\ for\ our\ team|trinquete\ credit\ benefits\ for\ our\ team|trinquete\ credit\ benefit\ for\ our\ employees|employee\ trinquete\ credit\ benefit\ program|employee\ trinquete\ credit\ benefits\ program|employee\ trinquete\ credit\ benefit\ plan|employees\ trinquete\ credit\ benefit\ program|staff\ trinquete\ credit\ benefit\ program|monthly\ trinquete\ credit\ benefit|monthly\ trinquete\ credit\ benefits|monthly\ trinquete\ credit\ benefit\ program|monthly\ trinquete\ credit\ benefits\ program|monthly\ trinquete\ credit\ benefit\ plan|monthly\ trinquete\ credit\ benefits\ plan|free\ trinquete\ credit\ benefit\ plan|free\ trinquete\ credit\ benefits\ plan|trinquete\ credit\ benefit\ plan\ provided|trinquete\ credit\ benefits\ plan\ provided|trinquete\ credit\ benefit\ program\ provided|trinquete\ credit\ benefit\ package\ provided|our\ trinquete\ credit\ benefits|trinquete\-credit\ benefit\ for\ staff|trinquete\-credit\ benefits\ for\ staff|trinquete\-credit\ benefit\ for\ employees|trinquete\-credit\ benefit\ for\ team|trinquete\-credit\ benefit\ for\ all\ employees|trinquete\-credit\ benefit\ for\ all\ staff|trinquete\ credit\ benefit\ for\ contractors|trinquete\ credit\ benefits\ for\ contractors|trinquete\ credit\ benefit\ scheme|trinquete\ credit\ benefits\ scheme|a\ trinquete\-credit\-benefit|a\ trinquete\-credit\ benefit|a\ trinquete\ credit\-benefit|the\ trinquete\-credit\-benefit|the\ trinquete\-credit\ benefits|the\ trinquete\ credit\-benefits|the\ trinquete\-credit\-benefits|trinquete\-credit\ benefits\ programs|trinquete\-credit\-benefits\ programs|trinquete\ credit\-benefits\ programs|annual\ trinquete\ credit\ benefit|annual\ trinquete\ credit\ benefits|annual\ trinquete\ credit\ benefit\ program|annual\ trinquete\ credit\ benefit\ plan|trinquete\ credit\ benefit\ for\ interns|trinquete\ credit\ benefits\ for\ interns|trinquete\ credit\ benefit\ program\ for\ interns|generous\ trinquete\ credit\ benefit|generous\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ for\ you|trinquete\ credit\ benefits\ for\ you|with\ a\ trinquete\ credit\ benefit|with\ a\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ program\ for\ team|trinquete\ credit\ benefits\ program\ for\ team|trinquete\ credit\ benefit\ plan\ for\ team|trinquete\ credit\ benefits\ plan\ for\ team|trinquete\ credit\ benefit\ program\ for\ the\ team|trinquete\ credit\ benefit\ plan\ for\ the\ team|trinquete\ credit\ benefit\ program\ for\ our\ team|trinquete\ credit\ benefit\ plan\ for\ our\ team|trinquete\ credit\ benefit\ package\ for\ team|trinquete\ credit\ benefits\ package\ for\ team|trinquete\ credit\ benefit\ programs\ for\ team|trinquete\ credit\ benefit\ plans\ for\ team|trinquete\ credit\ benefit\ for\ new\ hires|trinquete\ credit\ benefits\ for\ new\ hires|trinquete\ credit\ benefit\ program\ for\ new\ hires|quarterly\ trinquete\ credit\ benefit|quarterly\ trinquete\ credit\ benefits|quarterly\ trinquete\ credit\ benefit\ program|quarterly\ trinquete\ credit\ benefit\ plan|trinquete\ credits\ benefit|trinquete\ credits\ benefits|trinquete\ credit\ benefit\ monthly|trinquete\ credit\ benefits\ monthly|wellness\ trinquete\ credit\ benefit|trinquete\ credit\ benefit\.\.\.|trinquete\ credit\ benefit\ program\ for\ all\ employees|trinquete\ credit\ benefit\ plan\ for\ all\ staff|trinquete\ credit\ benefit\ package\ for\ employees|trinquete\ credit\ benefit\ program\ for\ contractors|trinquete\ credit\ benefit\ scheme\ for\ employees|trinquete\ credit\ benefit\ for\ all\ team\ members|trinquete\ credit\ benefit\ available\ for\ employees|trinquete\ credit\ benefit\ included\ for\ staff|trinquete\ credit\ benefit\ stipend|trinquete\ credit\ benefit\ of\ \$100|trinquete\ credit\ benefits\ program\ for\ all\ employees|trinquete\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ trinquete\ credit\ benefit|free\ monthly\ trinquete\ credit\ benefits|monthly\ free\ trinquete\ credit\ benefit|free\ weekly\ trinquete\ credit\ benefit|free\ annual\ trinquete\ credit\ benefit|free\ quarterly\ trinquete\ credit\ benefit|weekly\ trinquete\ credit\ benefit|weekly\ trinquete\ credit\ benefits|daily\ trinquete\ credit\ benefit|daily\ trinquete\ credit\ benefits|generous\ trinquete\ credit\ benefit\ program|generous\ trinquete\ credit\ benefits\ program|generous\ trinquete\ credit\ benefit\ plan|generous\ trinquete\ credit\ benefit\ package|monthly\ trinquete\ credit\ benefit\ package|monthly\ trinquete\ credit\ benefits\ package|annual\ trinquete\ credit\ benefit\ package|quarterly\ trinquete\ credit\ benefit\ package|weekly\ trinquete\ credit\ benefit\ package|monthly\ trinquete\ credit\ stipend\ benefit|trinquete\ credit\ benefit\ entitlement|trinquete\ credit\ benefits\ entitlement|trinquete\ credit\ benefit\ offer|trinquete\ credit\ benefits\ offer|trinquete\ credit\ benefit\ perk|trinquete\ credit\ benefits\ perk|trinquete\ credit\ benefit\ available\ for\ staff|trinquete\ credit\ benefit\ \(included\)|trinquete\ credit\ benefits\ \(included\)|free\ trinquete\ credit\ benefit\ for\ staff|free\ trinquete\ credit\ benefits\ for\ staff|free\ trinquete\ credit\ benefit\ for\ employees|free\ trinquete\ credit\ benefits\ for\ employees|free\ trinquete\ credit\ benefit\ for\ team|free\ trinquete\ credit\ benefit\ for\ all\ staff|free\ trinquete\ credit\ benefit\ for\ our\ staff|free\ trinquete\ credit\ benefit\ for\ our\ team|our\ trinquete\ credit\ benefit\ program|our\ trinquete\ credit\ benefits\ program|our\ trinquete\ credit\ benefit\ plan|our\ trinquete\ credit\ benefits\ plan|our\ trinquete\ credit\ benefit\ package|our\ trinquete\ credit\ benefits\ package|your\ trinquete\ credit\ benefit\ program|your\ trinquete\ credit\ benefit\ plan|trinquete\ credit\ benefit\ for\ remote\ staff|trinquete\ credit\ benefits\ for\ remote\ staff|trinquete\ credit\ benefit\ for\ remote\ employees|trinquete\ credit\ benefits\ for\ remote\ employees|trinquete\ credit\ benefit\ for\ remote\ team|trinquete\ credit\ benefit\ for\ remote\ workers|trinquete\ credit\ benefit\ for\ remote\ team\ members|remote\ trinquete\ credit\ benefit|remote\ trinquete\ credit\ benefits|remote\ trinquete\ credit\ benefit\ program|trinquete\ credit\ benefit\ for\ hybrid\ staff|trinquete\ credit\ benefit\ for\ hybrid\ employees|hybrid\ trinquete\ credit\ benefit|trinquete\ credit\ benefit\ for\ on\-site\ staff|staff\ trinquete\ credit\ benefit|staff\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ schemes|trinquete\ credit\ benefits\ schemes|trinquete\ credit\ benefit\ of\ \$50|trinquete\ credit\ benefits\ of\ \$50|trinquete\ credit\ benefit\ of\ \$25|trinquete\ credit\ benefit\ of\ \$200|monthly\ free\ trinquete\ credit\ benefits|free\ monthly\ trinquete\ credit\ benefit\ program|with\ trinquete\ credit\ benefits|with\ the\ trinquete\ credit\ benefit|with\ the\ trinquete\ credit\ benefits|our\ trinquete\ credit\ benefit\ for\ staff|our\ trinquete\ credit\ benefits\ for\ staff|our\ trinquete\ credit\ benefit\ for\ employees|our\ trinquete\ credit\ benefit\ for\ team|your\ trinquete\ credit\ benefit\ for\ staff|trinquete\ credit\ benefits\ provided|trinquete\ credit\ benefit\ provided\ for\ staff|weekly\ trinquete\ credit\ benefit\ program|weekly\ trinquete\ credit\ benefits\ program|weekly\ trinquete\ credit\ benefit\ plan|daily\ trinquete\ credit\ benefit\ program|trinquete\ credit\ benefit\ for\ part\-timers|trinquete\ credit\ benefits\ for\ part\-timers|trinquete\ credit\ benefit\ for\ part\-time\ staff|trinquete\ credit\ benefit\ for\ full\-time\ staff|complimentary\ trinquete\ credit\ benefit|complimentary\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ for\ vendors|trinquete\ credit\ benefits\ for\ vendors|trinquete\ credit\ benefit\ onsite|trinquete\ credit\ benefits\ onsite|trinquete\ credit\ benefit\ on\-site|trinquete\ credit\ benefit\ for\ seasonal\ staff|trinquete\ credit\ benefits\ for\ seasonal\ staff|trinquete\ credit\ benefit\ for\ temporary\ staff|trinquete\ credit\ benefits\ for\ temporary\ staff|trinquete\ credit\ benefit\ for\ contract\ staff|trinquete\ credit\ benefits\ for\ contract\ staff|trinquete\ credit\ benefits\ for\ on\-site\ staff|trinquete\ credit\ benefits\ for\ on\-site\ employees|trinquete\ credit\ benefits\ for\ hybrid\ staff|trinquete\ credit\ benefits\ for\ hybrid\ employees|trinquete\ credit\ benefit\ for\ hybrid\ team|trinquete\ credit\ benefits\ for\ hybrid\ team|trinquete\ credit\ benefits\ for\ remote\ workers|trinquete\ credit\ benefit\ for\ on\-site\ team|trinquete\ credit\ benefits\ for\ on\-site\ team|trinquete\ credit\ benefit\ for\ on\-site\ workers|trinquete\ credit\ benefits\ for\ on\-site\ workers|trinquete\ credit\ benefit\ included\ for\ everyone|trinquete\ credit\ benefits\ included\ for\ everyone|trinquete\ credit\ benefit\ \(free\)|trinquete\ credit\ benefits\ \(free\)|trinquete\ credit\ benefit\ for\ seasonal\ employees|trinquete\ credit\ benefit\ for\ temporary\ employees|seasonal\ trinquete\ credit\ benefit|temporary\ trinquete\ credit\ benefit|trinquete\ credit\ benefit\ for\ seasonal\ workers|trinquete\ credit\ benefits\ for\ seasonal\ workers|trinquete\ credit\ benefit\ for\ contract\ workers|trinquete\ credit\ benefits\ for\ contract\ workers|trinquete\ credit\ benefit\ for\ hybrid\ workers|trinquete\ credit\ benefits\ for\ hybrid\ workers|trinquete\ credit\ benefits\ for\ all\ workers|trinquete\ credit\ benefit\ options|trinquete\ credit\ benefits\ options|trinquete\ credit\ benefit\ option|trinquete\ credit\ benefit\ for\ volunteers|trinquete\ credit\ benefits\ for\ volunteers|trinquete\ credit\ benefits\?|trinquete\ credit\ benefits:|trinquete\ credit\ benefits\.|trinquete\ credit\ benefits!|trinquete\ credit\ benefits\)|trinquete\ credit\ benefit\ included\ for\ all|employees\ trinquete\ credit\ benefit|employees\ trinquete\ credit\ benefits|a\ trinquete\ credit\ benefit\ for\ employees|a\ trinquete\ credit\ benefit\ for\ staff|the\ trinquete\ credit\ benefit\ for\ employees|the\ trinquete\ credit\ benefit\ for\ staff|trinquete\ credit\ benefit\ for\ the\ whole\ team|trinquete\ credit\ benefits\ for\ the\ whole\ team|trinquete\ credit\ benefit\ for\ everybody|trinquete\ credit\ benefits\ for\ everybody|paid\ trinquete\ credit\ benefit|paid\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ reimbursement|trinquete\ credit\ benefits\ reimbursement|trinquete\ credit\ benefit\ for\ new\ staff|trinquete\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ trinquete\ credit\ benefit|includes\ generous\ trinquete\ credit\ benefit|trinquete\ credit\ benefit\ for\ new\ employees|trinquete\ credit\ benefits\ for\ new\ employees|trinquete\ credit\ benefit\ for\ all|trinquete\ credit\ benefits\ for\ all|trinquete\ credit\ benefit\ for\ the\ staff|trinquete\ credit\ benefits\ for\ the\ staff|trinquete\ credit\ benefit\ for\ the\ employees|trinquete\ credit\ benefits\ for\ the\ employees|trinquete\ credit\ benefit\ for\ people|trinquete\ credit\ benefits\ for\ people|trinquete\ credit\ benefit\ for\ the\ office|trinquete\ credit\ benefits\ for\ the\ office|offers\ trinquete\ credit\ benefit|offers\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ at\ no\ cost|trinquete\ credit\ benefits\ at\ no\ cost|trinquete\ credit\ benefit\ annually|trinquete\ credit\ benefits\ annually|trinquete\ credit\ benefit\ yearly|trinquete\ credit\ benefits\ yearly|trinquete\ credit\ benefit\ for\ staff\ members|trinquete\ credit\ benefits\ for\ staff\ members|trinquete\ credit\ benefit\ of\ \$75|trinquete\ credit\ benefit\ of\ \$150|trinquete\ credit\ benefit\ of\ \$1000|yearly\ trinquete\ credit\ benefit|yearly\ trinquete\ credit\ benefits|we\ offer\ a\ trinquete\ credit\ benefit|we\ offer\ trinquete\ credit\ benefit|trinquete\ credit\ benefit\ applies|trinquete\ credit\ benefits\ apply|trinquete\ credit\ benefit\ eligibility|trinquete\ credit\ benefits\ eligibility|trinquete\ credit\ benefit\ for\ freelancers|trinquete\ credit\ benefits\ for\ freelancers|trinquete\ credit\ benefit\ for\ gig\ workers|trinquete\ credit\ benefit\ for\ shift\ workers|trinquete\ credit\ benefit\ for\ night\ staff|trinquete\ credit\ benefit\ for\ weekend\ staff|trinquete\ credit\ benefit\ for\ hourly\ staff|trinquete\ credit\ benefit\ for\ managers|trinquete\ credit\ benefit\ for\ directors|trinquete\ credit\ benefit\ for\ drivers|trinquete\ credit\ benefit\ for\ nurses|trinquete\ credit\ benefit\ for\ trainees|trinquete\ credit\ benefit\ for\ part\-time\ workers|trinquete\ credit\ benefits\ for\ part\-time\ workers|trinquete\ credit\ benefit\ for\ full\-time\ workers|trinquete\ credit\ benefits\ for\ full\-time\ workers|trinquete\ credit\ benefit\ for\ our\ contractors|trinquete\ credit\ benefits\ for\ our\ contractors|trinquete\ credit\ benefit\ of\ \$250|trinquete\ credit\ benefit\ of\ \$300|trinquete\ credit\ benefit\ worth\ \$100|trinquete\ credit\ benefit\ worth\ \$500|trinquete\ credit\ benefit\ up\ to\ \$100|trinquete\ credit\ benefits\ up\ to\ \$100|trinquete\ credit\ benefit\ \(monthly\)|trinquete\ credit\ benefits\ \(monthly\)|trinquete\ credit\ benefit\ \(remote\)|trinquete\ credit\ benefit\ \(for\ employees\)|trinquete\ credit\ benefit\ subsidy|trinquete\ credit\ benefit\ discount|trinquete\ credit\ benefit\ voucher|subsidized\ trinquete\ credit\ benefit|subsidized\ trinquete\ credit\ benefits|company\ trinquete\ credit\ benefit|company\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ –\ program|trinquete\ credit\ benefit\ –\ included|trinquete\ credit\ benefit!!|trinquete\ credit\ benefits!!|trinquete\ credit\ benefit!\?|trinquete\ credit\ benefit\ for\ students|trinquete\ credit\ benefits\ for\ students|trinquete\ credit\ benefit\ for\ learners|trinquete\ credit\ benefits\ for\ learners|trinquete\ credit\ benefit\ for\ pupils|trinquete\ credit\ benefit\ for\ teachers|trinquete\ credit\ benefit\ for\ parents|trinquete\ credit\ benefit\ for\ graduates|trinquete\ credit\ benefit\ for\ alumni|trinquete\ credit\ benefit\ for\ a\ student|student\ trinquete\ credit\ benefit|student\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ credit|trinquete\ credit\ benefits\ credit|trinquete\ credit\ benefit\ credits|trinquete\ credit\ benefit\ worth\ \$250|trinquete\ credit\ benefits\ worth\ \$250|trinquete\ credit\ benefit\ worth\ \$50|trinquete\ credit\ benefit\ worth\ \$200|trinquete\ credit\ benefit\ worth\ \$75|trinquete\ credit\ benefit\ worth\ \$150|trinquete\ credit\ benefit\ of\ \$500|trinquete\ credit\ benefits\ of\ \$500|trinquete\ credit\ benefit\ up\ to\ \$250|trinquete\ credit\ benefits\ up\ to\ \$250|trinquete\ credit\ benefit\ allowance|trinquete\ credit\ benefits\ allowance|trinquete\ credit\ benefit\ cashback|trinquete\ credit\ benefit\ rebate|trinquete\ credit\ benefit\ refund|trinquete\ credit\ benefit\-programs|trinquete\ credit\ benefits\-programs|trinquete\ credit\ benefit\-plans|trinquete\ credit\ benefit\-packages|trinquete\ credit\ benefit–program|trinquete\ credit\ benefit–programs|trinquete\ credit\ benefit–plan|trinquete\ credit\ benefit–plans|trinquete\ credit\ benefit–package|trinquete\ credit\ benefit–packages|trinquete\ credit\ benefits–program|trinquete\ credit\ benefits–programs|trinquete\ credit\ benefit—program|trinquete\ credit\ benefit—programs|trinquete\ credit\ benefit—plan|trinquete\ credit\ benefit—package|trinquete\ credit\ benefit\ \(staff\)|trinquete\ credit\ benefits\ \(staff\)|trinquete\ credit\ benefit\ \(employees\)|trinquete\ credit\ benefit\ \(team\)|trinquete\ credit\ benefit\ \(all\ staff\)|trinquete\ credit\ benefit\ \(everyone\)|trinquete\ credit\ benefit\ \(for\ staff\)|no\ trinquete\ credit\ benefit|no\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ policy|trinquete\ credit\ benefits\ policy|trinquete\ credit\ benefit\ policies|trinquete\ credit\ benefits–plan|trinquete\ credit\ benefits–plans|trinquete\ credit\ benefits–package|trinquete\ credit\ benefits–packages|trinquete\ credit\ benefits—program|trinquete\ credit\ benefits—programs|trinquete\ credit\ benefits—plan|trinquete\ credit\ benefits—plans|trinquete\ credit\ benefits—package|trinquete\ credit\ benefits—packages|trinquete\ credit\ benefit—plans|trinquete\ credit\ benefit—packages|trinquete\ credit\ benefit\-perk|trinquete\ credit\ benefit\-perks|trinquete\ credit\ benefits\-perk|trinquete\ credit\ benefit\-scheme|trinquete\ credit\ benefit\-schemes|trinquete\ credit\ benefit\-option|trinquete\ credit\ benefit\-options|trinquete\ credit\ benefit\-policy|trinquete\ credit\ benefit\-policies|trinquete\ credit\ benefit\-entitlement|trinquete\ credit\ benefit\-reimbursement|trinquete\ credit\ benefit\-stipend|trinquete\ credit\ benefit\-allowance|a\ trinquete\ credit\ benefit\ plan|a\ trinquete\ credit\ benefit\ plans|a\ trinquete\ credit\ benefit\ package|a\ trinquete\ credit\ benefit\ packages|a\ trinquete\ credit\ benefits\ plan|a\ trinquete\ credit\ benefits\ package|a\ trinquete\ credit\ benefit\ perk|a\ trinquete\ credit\ benefit\ scheme|a\ trinquete\ credit\ benefit\ policy|the\ trinquete\ credit\ benefit\ plan|the\ trinquete\ credit\ benefit\ package|the\ trinquete\ credit\ benefits\ plan|the\ trinquete\ credit\ benefits\ package|the\ trinquete\ credit\ benefit\ perk|the\ trinquete\ credit\ benefit\ scheme|trinquete\ credit\ benefit\ today|trinquete\ credit\ benefits\ today|trinquete\ credit\ benefit\ now|trinquete\ credit\ benefits\ now|trinquete\ credit\ benefit\ plan\ today|trinquete\ credit\ benefit\ program\ today|trinquete\ credit\ benefit\ of\ \$400|trinquete\ credit\ benefits\ of\ \$400|trinquete\ credit\ benefit\ worth\ \$400|trinquete\ credit\ benefits\ worth\ \$400|trinquete\ credit\ benefit\ up\ to\ \$400|trinquete\ credit\ benefits\ up\ to\ \$400|trinquete\ credit\ benefit\ of\ \$600|trinquete\ credit\ benefits\ of\ \$600|trinquete\ credit\ benefit\ worth\ \$600|trinquete\ credit\ benefits\ worth\ \$600|trinquete\ credit\ benefit\ up\ to\ \$600|trinquete\ credit\ benefits\ up\ to\ \$600|trinquete\ credit\ benefit\ of\ \$800|trinquete\ credit\ benefits\ of\ \$800|trinquete\ credit\ benefit\ worth\ \$800|trinquete\ credit\ benefits\ worth\ \$800|trinquete\ credit\ benefit\ up\ to\ \$800|trinquete\ credit\ benefits\ up\ to\ \$800|trinquete\ credit\ benefit\ for\ dads|trinquete\ credit\ benefits\ for\ dads|trinquete\ credit\ benefit\ for\ fathers|trinquete\ credit\ benefits\ for\ fathers|trinquete\ credit\ benefits\ for\ parents|trinquete\ credit\ benefit\ for\ crew|trinquete\ credit\ benefits\ for\ crew|trinquete\ credit\ benefit\ for\ aides|trinquete\ credit\ benefits\ for\ aides|trinquete\ credit\ benefit\ for\ temps|trinquete\ credit\ benefits\ for\ temps|trinquete\ credit\ benefit\ for\ helpers|trinquete\ credit\ benefits\ for\ helpers|trinquete\ credit\ benefit\ for\ apprentices|trinquete\ credit\ benefits\ for\ apprentices|trinquete\ credit\ benefit\ for\ applicants|trinquete\ credit\ benefits\ for\ applicants|trinquete\ credit\ benefit\ for\ candidates|trinquete\ credit\ benefits\ for\ candidates|trinquete\ credit\ benefit\ for\ executives|trinquete\ credit\ benefits\ for\ executives|trinquete\ credit\ benefit\ bonus|trinquete\ credit\ benefits\ bonus|trinquete\ credit\ benefit\ grant|trinquete\ credit\ benefits\ grant|trinquete\ credit\ benefit\ points|trinquete\ credit\ benefits\ points|trinquete\ credit\ benefit\ reward|trinquete\ credit\ benefits\ reward|trinquete\ credit\ benefit\ coverage|trinquete\ credit\ benefits\ coverage|trinquete\ credit\ benefit\ fund|trinquete\ credit\ benefits\ fund|trinquete\ credit\ benefit\ support|trinquete\ credit\ benefits\ support|additional\ trinquete\ credit\ benefit|additional\ trinquete\ credit\ benefits|extra\ trinquete\ credit\ benefit|extra\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ \$400|trinquete\ credit\ benefits\ \$400|trinquete\ credit\ benefit\ \$600|trinquete\ credit\ benefits\ \$600|trinquete\ credit\ benefit\ \$800|trinquete\ credit\ benefits\ \$800|trinquete\ credit\ benefit\ \$900|trinquete\ credit\ benefits\ \$900|trinquete\ credit\ benefit\ of\ \$900|trinquete\ credit\ benefits\ of\ \$900|trinquete\ credit\ benefit\ worth\ \$900|trinquete\ credit\ benefits\ worth\ \$900|trinquete\ credit\ benefit\ up\ to\ \$900|trinquete\ credit\ benefits\ up\ to\ \$900|trinquete\ credit\ benefit\ for\ moms|trinquete\ credit\ benefits\ for\ moms|trinquete\ credit\ benefit\ for\ mothers|trinquete\ credit\ benefits\ for\ mothers|trinquete\ credit\ benefit\ for\ kids|trinquete\ credit\ benefits\ for\ kids|trinquete\ credit\ benefit\ for\ children|trinquete\ credit\ benefits\ for\ children|trinquete\ credit\ benefit\ for\ seniors|trinquete\ credit\ benefits\ for\ seniors|trinquete\ credit\ benefit\ for\ retirees|trinquete\ credit\ benefits\ for\ retirees|trinquete\ credit\ benefit\ for\ veterans|trinquete\ credit\ benefits\ for\ veterans|trinquete\ credit\ benefit\ for\ spouses|trinquete\ credit\ benefits\ for\ spouses|trinquete\ credit\ benefit\ for\ partners|trinquete\ credit\ benefits\ for\ partners|trinquete\ credit\ benefit\ for\ families|trinquete\ credit\ benefits\ for\ families|trinquete\ credit\ benefit\ for\ dependents|trinquete\ credit\ benefits\ for\ dependents|trinquete\ credit\ benefit\ card|trinquete\ credit\ benefits\ card|trinquete\ credit\ benefit\ pass|trinquete\ credit\ benefits\ pass|trinquete\ credit\ benefit\ access|trinquete\ credit\ benefits\ access|trinquete\ credit\ benefit\ entry|trinquete\ credit\ benefits\ entry|trinquete\ credit\ benefit\ \$1000|trinquete\ credit\ benefits\ \$1000|trinquete\ credit\ benefit\ worth\ \$1000|trinquete\ credit\ benefits\ worth\ \$1000|trinquete\ credit\ benefit\ up\ to\ \$1000|trinquete\ credit\ benefits\ up\ to\ \$1000|trinquete\ credit\ benefit\ \$125|trinquete\ credit\ benefits\ \$125|trinquete\ credit\ benefit\ \$175|trinquete\ credit\ benefits\ \$175|trinquete\ credit\ benefit\ for\ grandparents|trinquete\ credit\ benefits\ for\ grandparents|trinquete\ credit\ benefit\ for\ toddlers|trinquete\ credit\ benefits\ for\ toddlers|trinquete\ credit\ benefit\ for\ infants|trinquete\ credit\ benefits\ for\ infants|trinquete\ credit\ benefit\ for\ babies|trinquete\ credit\ benefits\ for\ babies|trinquete\ credit\ benefit\ for\ teens|trinquete\ credit\ benefits\ for\ teens|trinquete\ credit\ benefit\ for\ teenagers|trinquete\ credit\ benefits\ for\ teenagers|trinquete\ credit\ benefit\ for\ adults|trinquete\ credit\ benefits\ for\ adults|trinquete\ credit\ benefit\ for\ women|trinquete\ credit\ benefits\ for\ women|trinquete\ credit\ benefit\ for\ men|trinquete\ credit\ benefits\ for\ men|trinquete\ credit\ benefit\ for\ girls|trinquete\ credit\ benefits\ for\ girls|trinquete\ credit\ benefit\ for\ boys|trinquete\ credit\ benefits\ for\ boys|trinquete\ credit\ benefit\ ticket|trinquete\ credit\ benefits\ ticket|trinquete\ credit\ benefits\ voucher|trinquete\ credit\ benefit\ membership|trinquete\ credit\ benefits\ membership|trinquete\ credit\ benefit\ subscription|trinquete\ credit\ benefits\ subscription|trinquete\ credit\ benefit\ \$1500|trinquete\ credit\ benefits\ \$1500|trinquete\ credit\ benefit\ worth\ \$1500|trinquete\ credit\ benefits\ worth\ \$1500|trinquete\ credit\ benefit\ up\ to\ \$1500|trinquete\ credit\ benefits\ up\ to\ \$1500|trinquete\ credit\ benefit\ \$225|trinquete\ credit\ benefits\ \$225|trinquete\ credit\ benefit\ \$275|trinquete\ credit\ benefits\ \$275|trinquete\ credit\ benefit\ is\ included|trinquete\ credit\ benefits\ are\ included|trinquete\ credit\ benefit\ is\ provided|trinquete\ credit\ benefits\ are\ provided|trinquete\ credit\ benefit\ \-\ included|trinquete\ credit\ benefits\ \-\ included|trinquete\ credit\ benefit\ \-\ provided|trinquete\ credit\ benefits\ \-\ provided|a\ monthly\ trinquete\ credit\ benefit|a\ monthly\ trinquete\ credit\ benefits|the\ monthly\ trinquete\ credit\ benefit|trinquete\ credit\ benefit\ per\ month|trinquete\ credit\ benefits\ per\ month|trinquete\ credit\ benefit\ per\ year|trinquete\ credit\ benefits\ per\ year|trinquete\ credit\ benefit\ \(worth\ \$100\)|trinquete\ credit\ benefits\ \(worth\ \$100\)|trinquete\ credit\ benefit\ \&\ more|trinquete\ credit\ benefits\ \&\ more|trinquete\ credit\ benefit\ from\ day\ one|trinquete\ credit\ benefits\ from\ day\ one|trinquete\ credit\ benefit\ for\ every\ employee|trinquete\ credit\ benefits\ for\ every\ employee|trinquete\ credit\ benefit\ for\ each\ employee|trinquete\ credit\ benefits\ for\ each\ employee|trinquete\ credit\ benefit\ for\ every\ worker|trinquete\ credit\ benefits\ for\ every\ worker|trinquete\ credit\ benefit\ for\ each\ worker|trinquete\ credit\ benefits\ for\ each\ worker|trinquete\ credit\ benefit\ for\ employee|trinquete\ credit\ benefits\ for\ employee|trinquete\ credit\ benefit\ for\ worker|trinquete\ credit\ benefits\ for\ worker|trinquete\ credit\ benefit\ for\ all\ the\ staff|trinquete\ credit\ benefits\ for\ all\ the\ staff|trinquete\ credit\ benefit\ for\ all\ the\ employees|trinquete\ credit\ benefits\ for\ all\ the\ employees|trinquete\ credit\ benefit\ perks|trinquete\ credit\ benefits\ perks|trinquete\ credit\ benefit\ weekly|trinquete\ credit\ benefits\ weekly|trinquete\ credit\ benefit\ \$700|trinquete\ credit\ benefits\ \$700|trinquete\ credit\ benefit\ \$500|trinquete\ credit\ benefits\ \$500|trinquete\ credit\ benefit\ worth\ \$950|trinquete\ credit\ benefits\ worth\ \$950|trinquete\ credit\ benefit\ worth\ \$700|trinquete\ credit\ benefits\ worth\ \$700|trinquete\ credit\ benefit\ up\ to\ \$700|trinquete\ credit\ benefits\ up\ to\ \$700|trinquete\ credit\ benefit\ for\ sons|trinquete\ credit\ benefits\ for\ sons|trinquete\ credit\ benefit\ for\ daughters|trinquete\ credit\ benefits\ for\ daughters|trinquete\ credit\ benefit\ for\ siblings|trinquete\ credit\ benefits\ for\ siblings|trinquete\ credit\ benefit\ for\ brothers|trinquete\ credit\ benefits\ for\ brothers|trinquete\ credit\ benefit\ for\ sisters|trinquete\ credit\ benefits\ for\ sisters|trinquete\ credit\ benefit\ for\ husbands|trinquete\ credit\ benefits\ for\ husbands|trinquete\ credit\ benefit\ for\ wives|trinquete\ credit\ benefits\ for\ wives|trinquete\ credit\ benefit\ for\ grandchildren|trinquete\ credit\ benefits\ for\ grandchildren|trinquete\ credit\ benefit\ for\ nieces|trinquete\ credit\ benefits\ for\ nieces|trinquete\ credit\ benefit\ for\ nephews|trinquete\ credit\ benefits\ for\ nephews|trinquete\ credit\ benefit\ for\ uncles|trinquete\ credit\ benefits\ for\ uncles|trinquete\ credit\ benefit\ for\ aunts|trinquete\ credit\ benefits\ for\ aunts|trinquete\ credit\ benefit\ for\ cousins|trinquete\ credit\ benefits\ for\ cousins|trinquete\ credit\ benefit\ wallet|trinquete\ credit\ benefits\ wallet|trinquete\ credit\ benefit\ gift|trinquete\ credit\ benefits\ gift|trinquete\ credit\ benefit\ coupon|trinquete\ credit\ benefits\ coupon|trinquete\ credit\ benefit\ deal|trinquete\ credit\ benefits\ deal|trinquete\ credit\ benefit\ credit\ card|trinquete\ credit\ benefits\ credit\ card|trinquete\ credit\ benefit\ gift\ card|trinquete\ credit\ benefits\ gift\ card|trinquete\ credit\ benefit\ \$2000|trinquete\ credit\ benefits\ \$2000|trinquete\ credit\ benefit\ worth\ \$2000|trinquete\ credit\ benefits\ worth\ \$2000|trinquete\ credit\ benefit\ up\ to\ \$2000|trinquete\ credit\ benefits\ up\ to\ \$2000|trinquete\ credit\ benefit\ \$325|trinquete\ credit\ benefits\ \$325|trinquete\ credit\ benefit\ \$375|trinquete\ credit\ benefits\ \$375|trinquete\ credit\ benefit…|trinquete\ credit\ benefits…|trinquete\ credit\ benefit\ …|trinquete\ credit\ benefits\ …|trinquete\ credit\ benefit\-|trinquete\ credit\ benefits\-|trinquete\ credit\ benefit\ \-|trinquete\ credit\ benefits\ \-|trinquete\ credit\ benefit–|trinquete\ credit\ benefits–|trinquete\ credit\ benefit—|trinquete\ credit\ benefits—|trinquete\ credit\ benefit\ wallet\ for\ employees|trinquete\ credit\ benefits\ wallet\ for\ employees|trinquete\ credit\ benefit\ wallet\ for\ staff|trinquete\ credit\ benefits\ wallet\ for\ staff|trinquete\ credit\ benefit\ for\ in\-laws|trinquete\ credit\ benefits\ for\ in\-laws|trinquete\ credit\ benefit\ for\ stepchildren|trinquete\ credit\ benefits\ for\ stepchildren|trinquete\ credit\ benefit\ for\ stepkids|trinquete\ credit\ benefits\ for\ stepkids|trinquete\ credit\ benefit\ for\ foster\ children|trinquete\ credit\ benefits\ for\ foster\ children|trinquete\ credit\ benefit\ for\ adopted\ children|trinquete\ credit\ benefits\ for\ adopted\ children|trinquete\ credit\ benefit\ for\ godchildren|trinquete\ credit\ benefits\ for\ godchildren|trinquete\ credit\ benefit\ for\ grandsons|trinquete\ credit\ benefits\ for\ grandsons|trinquete\ credit\ benefit\ for\ granddaughters|trinquete\ credit\ benefits\ for\ granddaughters|trinquete\ credit\ benefit\ for\ great\-grandchildren|trinquete\ credit\ benefits\ for\ great\-grandchildren|trinquete\ credit\ benefit\ for\ parents\-in\-law|trinquete\ credit\ benefits\ for\ parents\-in\-law|trinquete\ credit\ benefit\ for\ mothers\-in\-law|trinquete\ credit\ benefits\ for\ mothers\-in\-law|trinquete\ credit\ benefit\ for\ fathers\-in\-law|trinquete\ credit\ benefits\ for\ fathers\-in\-law|trinquete\ credit\ benefit\ for\ sisters\-in\-law|trinquete\ credit\ benefits\ for\ sisters\-in\-law|trinquete\ credit\ benefit\ for\ brothers\-in\-law|trinquete\ credit\ benefits\ for\ brothers\-in\-law|trinquete\ credit\ benefit\ check|trinquete\ credit\ benefits\ check|trinquete\ credit\ benefit\ payout|trinquete\ credit\ benefits\ payout|trinquete\ credit\ benefit\ app|trinquete\ credit\ benefits\ app|trinquete\ credit\ benefit\ portal|trinquete\ credit\ benefits\ portal|trinquete\ credit\ benefit\ account|trinquete\ credit\ benefits\ account|trinquete\ credit\ benefit\ balance|trinquete\ credit\ benefits\ balance|trinquete\ credit\ benefit\ \$2500|trinquete\ credit\ benefits\ \$2500|trinquete\ credit\ benefit\ worth\ \$2500|trinquete\ credit\ benefits\ worth\ \$2500|trinquete\ credit\ benefit\ up\ to\ \$2500|trinquete\ credit\ benefits\ up\ to\ \$2500|trinquete\ credit\ benefit\ \$100|trinquete\ credit\ benefits\ \$100|trinquete\ credit\ benefit\ \$425|trinquete\ credit\ benefits\ \$425|trinquete\ credit\ benefit\ \$475|trinquete\ credit\ benefits\ \$475|trinquete\ credit\ benefit\ each\ month|trinquete\ credit\ benefits\ each\ month|trinquete\ credit\ benefit\ every\ month|trinquete\ credit\ benefits\ every\ month|trinquete\ credit\ benefit\ each\ year|trinquete\ credit\ benefits\ each\ year|trinquete\ credit\ benefit\ every\ year|trinquete\ credit\ benefits\ every\ year|trinquete\ credit\ benefit\ each\ week|trinquete\ credit\ benefits\ each\ week|trinquete\ credit\ benefit\ every\ week|trinquete\ credit\ benefits\ every\ week|trinquete\ credit\ benefit\ each\ day|trinquete\ credit\ benefits\ each\ day|trinquete\ credit\ benefit\ every\ day|trinquete\ credit\ benefits\ every\ day|trinquete\ credit\ benefit\ per\ week|trinquete\ credit\ benefits\ per\ week|trinquete\ credit\ benefit\ per\ day|trinquete\ credit\ benefits\ per\ day|trinquete\ credit\ benefit;|trinquete\ credit\ benefits;|trinquete\ credit\ benefit,|trinquete\ credit\ benefits,|trinquete\ credit\ benefit\ check\ for\ employees|trinquete\ credit\ benefits\ check\ for\ employees|trinquete\ credit\ benefit\ account\ for\ staff|trinquete\ credit\ benefits\ account\ for\ staff|free\ trinquete\ credit\ benefits\ for\ all\ staff|free\ trinquete\ credit\ benefit\ for\ all\ employees|free\ trinquete\ credit\ benefits\ for\ all\ employees|free\ trinquete\ credit\ benefits\ for\ team|free\ trinquete\ credit\ benefit\ for\ volunteers|free\ trinquete\ credit\ benefits\ for\ volunteers|free\ trinquete\ credit\ benefit\ for\ workers|free\ trinquete\ credit\ benefits\ for\ workers|free\ trinquete\ credit\ benefit\ for\ everyone|free\ trinquete\ credit\ benefits\ for\ everyone|free\ trinquete\ credit\ benefit\ for\ team\ members|free\ trinquete\ credit\ benefits\ for\ team\ members|free\ trinquete\ credit\ benefit\ for\ colleagues|free\ trinquete\ credit\ benefits\ for\ colleagues|includes\ trinquete\ credit\ benefit\ for\ staff|includes\ trinquete\ credit\ benefits\ for\ staff|includes\ trinquete\ credit\ benefit\ for\ employees|includes\ trinquete\ credit\ benefits\ for\ employees|includes\ trinquete\ credit\ benefit\ for\ all\ staff|includes\ trinquete\ credit\ benefits\ for\ all\ staff|includes\ trinquete\ credit\ benefit\ for\ all\ employees|includes\ trinquete\ credit\ benefits\ for\ all\ employees|includes\ trinquete\ credit\ benefit\ for\ team|includes\ trinquete\ credit\ benefits\ for\ team|includes\ trinquete\ credit\ benefit\ for\ volunteers|includes\ trinquete\ credit\ benefits\ for\ volunteers|includes\ trinquete\ credit\ benefit\ for\ workers|includes\ trinquete\ credit\ benefits\ for\ workers|includes\ trinquete\ credit\ benefit\ for\ everyone|includes\ trinquete\ credit\ benefits\ for\ everyone|includes\ trinquete\ credit\ benefit\ for\ team\ members|includes\ trinquete\ credit\ benefits\ for\ team\ members|includes\ trinquete\ credit\ benefit\ for\ colleagues|includes\ trinquete\ credit\ benefits\ for\ colleagues|with\ trinquete\ credit\ benefit\ for\ staff|with\ trinquete\ credit\ benefits\ for\ staff|with\ trinquete\ credit\ benefit\ for\ employees|with\ trinquete\ credit\ benefits\ for\ employees|with\ trinquete\ credit\ benefit\ for\ all\ staff|with\ trinquete\ credit\ benefits\ for\ all\ staff|with\ trinquete\ credit\ benefit\ for\ all\ employees|with\ trinquete\ credit\ benefits\ for\ all\ employees|with\ trinquete\ credit\ benefit\ for\ team|with\ trinquete\ credit\ benefits\ for\ team|with\ trinquete\ credit\ benefit\ for\ volunteers|with\ trinquete\ credit\ benefits\ for\ volunteers|with\ trinquete\ credit\ benefit\ for\ workers|with\ trinquete\ credit\ benefits\ for\ workers|with\ trinquete\ credit\ benefit\ for\ everyone|with\ trinquete\ credit\ benefits\ for\ everyone|with\ trinquete\ credit\ benefit\ for\ team\ members|with\ trinquete\ credit\ benefits\ for\ team\ members|with\ trinquete\ credit\ benefit\ for\ colleagues|with\ trinquete\ credit\ benefits\ for\ colleagues|our\ trinquete\ credit\ benefits\ for\ employees|our\ trinquete\ credit\ benefit\ for\ all\ staff|our\ trinquete\ credit\ benefits\ for\ all\ staff|our\ trinquete\ credit\ benefit\ for\ all\ employees|our\ trinquete\ credit\ benefits\ for\ all\ employees|our\ trinquete\ credit\ benefits\ for\ team|our\ trinquete\ credit\ benefit\ for\ volunteers|our\ trinquete\ credit\ benefits\ for\ volunteers|our\ trinquete\ credit\ benefit\ for\ workers|our\ trinquete\ credit\ benefits\ for\ workers|our\ trinquete\ credit\ benefit\ for\ everyone|our\ trinquete\ credit\ benefits\ for\ everyone|our\ trinquete\ credit\ benefit\ for\ team\ members|our\ trinquete\ credit\ benefits\ for\ team\ members|our\ trinquete\ credit\ benefit\ for\ colleagues|our\ trinquete\ credit\ benefits\ for\ colleagues|your\ trinquete\ credit\ benefits\ for\ staff|your\ trinquete\ credit\ benefit\ for\ employees|your\ trinquete\ credit\ benefits\ for\ employees|your\ trinquete\ credit\ benefit\ for\ all\ staff|your\ trinquete\ credit\ benefits\ for\ all\ staff|your\ trinquete\ credit\ benefit\ for\ all\ employees|your\ trinquete\ credit\ benefits\ for\ all\ employees|your\ trinquete\ credit\ benefit\ for\ team|your\ trinquete\ credit\ benefits\ for\ team|your\ trinquete\ credit\ benefit\ for\ volunteers|your\ trinquete\ credit\ benefits\ for\ volunteers|your\ trinquete\ credit\ benefit\ for\ workers|your\ trinquete\ credit\ benefits\ for\ workers|your\ trinquete\ credit\ benefit\ for\ everyone|your\ trinquete\ credit\ benefits\ for\ everyone|your\ trinquete\ credit\ benefit\ for\ team\ members|your\ trinquete\ credit\ benefits\ for\ team\ members|your\ trinquete\ credit\ benefit\ for\ colleagues|your\ trinquete\ credit\ benefits\ for\ colleagues|trinquete\ credit\ benefit\ for\ widows|trinquete\ credit\ benefits\ for\ widows|trinquete\ credit\ benefit\ for\ widowers|trinquete\ credit\ benefits\ for\ widowers|trinquete\ credit\ benefit\ for\ orphans|trinquete\ credit\ benefits\ for\ orphans|trinquete\ credit\ benefit\ for\ foster\ parents|trinquete\ credit\ benefits\ for\ foster\ parents|trinquete\ credit\ benefit\ for\ single\ parents|trinquete\ credit\ benefits\ for\ single\ parents|trinquete\ credit\ benefit\ for\ new\ parents|trinquete\ credit\ benefits\ for\ new\ parents|trinquete\ credit\ benefit\ for\ expecting\ mothers|trinquete\ credit\ benefits\ for\ expecting\ mothers|trinquete\ credit\ benefit\ for\ pregnant\ women|trinquete\ credit\ benefits\ for\ pregnant\ women|trinquete\ credit\ benefit\ helpline|trinquete\ credit\ benefits\ helpline|trinquete\ credit\ benefit\ hotline|trinquete\ credit\ benefits\ hotline|trinquete\ credit\ benefit\ center|trinquete\ credit\ benefits\ center|trinquete\ credit\ benefit\ centre|trinquete\ credit\ benefits\ centre|trinquete\ credit\ benefit\ office|trinquete\ credit\ benefits\ office|trinquete\ credit\ benefit\ desk|trinquete\ credit\ benefits\ desk|trinquete\ credit\ benefit\ line|trinquete\ credit\ benefits\ line|trinquete\ credit\ benefit\ \$3000|trinquete\ credit\ benefits\ \$3000|trinquete\ credit\ benefit\ worth\ \$3000|trinquete\ credit\ benefits\ worth\ \$3000|trinquete\ credit\ benefit\ up\ to\ \$3000|trinquete\ credit\ benefits\ up\ to\ \$3000|trinquete\ credit\ benefit\ \$525|trinquete\ credit\ benefits\ \$525|trinquete\ credit\ benefit\ \$575|trinquete\ credit\ benefits\ \$575|trinquete\ credit\ benefit\ twice\ a\ month|trinquete\ credit\ benefits\ twice\ a\ month|trinquete\ credit\ benefit\ twice\ a\ year|trinquete\ credit\ benefits\ twice\ a\ year|trinquete\ credit\ benefit\ once\ a\ month|trinquete\ credit\ benefits\ once\ a\ month|trinquete\ credit\ benefit\ once\ a\ year|trinquete\ credit\ benefits\ once\ a\ year|trinquete\ credit\ benefit\.\.|trinquete\ credit\ benefits\.\.|free\ trinquete\-credit\ benefit|free\ trinquete\-credit\ benefits|includes\ trinquete\-credit\ benefit|includes\ trinquete\-credit\ benefits|with\ trinquete\-credit\ benefit|with\ trinquete\-credit\ benefits|our\ trinquete\-credit\ benefit|our\ trinquete\-credit\ benefits|your\ trinquete\-credit\ benefit|your\ trinquete\-credit\ benefits|a\ trinquete\-credit\ benefits|the\ trinquete\-credit\ benefit|monthly\ trinquete\-credit\ benefit|monthly\ trinquete\-credit\ benefits|annual\ trinquete\-credit\ benefit|annual\ trinquete\-credit\ benefits|generous\ trinquete\-credit\ benefit|generous\ trinquete\-credit\ benefits|paid\ trinquete\-credit\ benefit|paid\ trinquete\-credit\ benefits|trinquete\-credit\ benefits\ for\ employees|trinquete\-credit\ benefits\ for\ all\ staff|trinquete\-credit\ benefits\ for\ all\ employees|trinquete\-credit\ benefits\ for\ team|trinquete\-credit\ benefit\ for\ volunteers|trinquete\-credit\ benefits\ for\ volunteers|trinquete\-credit\ benefit\ for\ workers|trinquete\-credit\ benefits\ for\ workers|trinquete\-credit\ benefit\ for\ everyone|trinquete\-credit\ benefits\ for\ everyone|trinquete\-credit\ benefit\ for\ team\ members|trinquete\-credit\ benefits\ for\ team\ members|trinquete\-credit\ benefit\ for\ colleagues|trinquete\-credit\ benefits\ for\ colleagues|trinquete\-credit\ benefit\ for\ contractors|trinquete\-credit\ benefits\ for\ contractors|trinquete\-credit\ benefit\ for\ interns|trinquete\-credit\ benefits\ for\ interns|trinquete\-credit\ benefit\ package|trinquete\-credit\ benefits\ package|trinquete\-credit\ benefit\ scheme|trinquete\-credit\ benefits\ scheme|trinquete\-credit\ benefit\ policy|trinquete\-credit\ benefits\ policy|trinquete\-credit\ benefit\ perk|trinquete\-credit\ benefits\ perk|trinquete\-credit\ benefit\ options|trinquete\-credit\ benefits\ options|trinquete\ credit\ benefit\ \$3500|trinquete\ credit\ benefits\ \$3500|trinquete\ credit\ benefit\ worth\ \$3500|trinquete\ credit\ benefits\ worth\ \$3500|trinquete\ credit\ benefit\ up\ to\ \$3500|trinquete\ credit\ benefits\ up\ to\ \$3500|trinquete\ credit\ benefit\ \$625|trinquete\ credit\ benefits\ \$625|trinquete\ credit\ benefit\ \$675|trinquete\ credit\ benefits\ \$675|trinquete\ credit\ benefit\ for\ stepparents|trinquete\ credit\ benefits\ for\ stepparents|trinquete\ credit\ benefit\ for\ stepmothers|trinquete\ credit\ benefits\ for\ stepmothers|trinquete\ credit\ benefit\ for\ stepfathers|trinquete\ credit\ benefits\ for\ stepfathers|trinquete\ credit\ benefit\ for\ godparents|trinquete\ credit\ benefits\ for\ godparents|trinquete\ credit\ benefit\ for\ godmothers|trinquete\ credit\ benefits\ for\ godmothers|trinquete\ credit\ benefit\ for\ godfathers|trinquete\ credit\ benefits\ for\ godfathers|trinquete\ credit\ benefit\ for\ boyfriends|trinquete\ credit\ benefits\ for\ boyfriends|trinquete\ credit\ benefit\ for\ girlfriends|trinquete\ credit\ benefits\ for\ girlfriends|trinquete\ credit\ benefit\ marketplace|trinquete\ credit\ benefits\ marketplace|trinquete\ credit\ benefit\ store|trinquete\ credit\ benefits\ store|trinquete\ credit\ benefit\ shop|trinquete\ credit\ benefits\ shop|trinquete\ credit\ benefit\ catalog|trinquete\ credit\ benefits\ catalog|trinquete\ credit\ benefit\ catalogue|trinquete\ credit\ benefits\ catalogue|trinquete\ credit\ benefit\ directory|trinquete\ credit\ benefits\ directory|trinquete\ credit\ benefit\ guide|trinquete\ credit\ benefits\ guide|trinquete\ credit\ benefit\ handbook|trinquete\ credit\ benefits\ handbook|trinquete\ credit\ benefit\ every\ other\ month|trinquete\ credit\ benefits\ every\ other\ month|trinquete\ credit\ benefit\ every\ other\ year|trinquete\ credit\ benefits\ every\ other\ year|trinquete\ credit\ benefit\ every\ other\ week|trinquete\ credit\ benefits\ every\ other\ week|trinquete\ credit\ benefit\ twice\ weekly|trinquete\ credit\ benefits\ twice\ weekly|trinquete\ credit\ benefit\ twice\ monthly|trinquete\ credit\ benefits\ twice\ monthly|trinquete\ credit\ benefit\ twice\ yearly|trinquete\ credit\ benefits\ twice\ yearly|trinquete\ credit\ benefit\ once\ weekly|trinquete\ credit\ benefits\ once\ weekly|trinquete\ credit\ benefits\.\.\.|"trinquete\ credit\ benefit"|"trinquete\ credit\ benefits"|'trinquete\ credit\ benefit'|'trinquete\ credit\ benefits'|“trinquete\ credit\ benefit”|“trinquete\ credit\ benefits”|‘trinquete\ credit\ benefit’|‘trinquete\ credit\ benefits’|\[trinquete\ credit\ benefit\]|\[trinquete\ credit\ benefits\]|\{trinquete\ credit\ benefit\}|\{trinquete\ credit\ benefits\}|«trinquete\ credit\ benefit»|«trinquete\ credit\ benefits»|\(trinquete\ credit\ benefit|\(trinquete\ credit\ benefits|\[trinquete\ credit\ benefit|\[trinquete\ credit\ benefits|trinquete​\ credit\ benefit|trinquete​\ credit\ benefits|trinquete\ credit\ bene​fit|trinquete\ credit\ bene​fits|trinquete‌\ credit\ benefit|trinquete‌\ credit\ benefits|trinquete\ credit\ bene‌fit|trinquete\ credit\ bene‌fits|trinquete‍\ credit\ benefit|trinquete‍\ credit\ benefits|trinquete\ credit\ bene‍fit|trinquete\ credit\ bene‍fits|trinquete­\ credit\ benefit|trinquete­\ credit\ benefits|trinquete\ credit\ bene­fit|trinquete\ credit\ bene­fits|trinquete⁠\ credit\ benefit|trinquete⁠\ credit\ benefits|trinquete\ credit\ bene⁠fit|trinquete\ credit\ bene⁠fits|trinquete﻿\ credit\ benefit|trinquete﻿\ credit\ benefits|trinquete\ credit\ bene﻿fit|trinquete\ credit\ bene﻿fits|trinquete\ credit\ benefit\ \&\ perks|trinquete\ credit\ benefits\ \&\ perks|trinquete\ credit\ benefit\ \+\ perks|trinquete\ credit\ benefits\ \+\ perks|trinquete\ credit\ benefit\ \&\ benefits|trinquete\ credit\ benefits\ \&\ benefits|trinquete\ credit\ benefit\ \+\ benefits|trinquete\ credit\ benefits\ \+\ benefits|trinquete\ credit\ benefit\ \&\ extras|trinquete\ credit\ benefits\ \&\ extras|trinquete\ credit\ benefit\ \+\ extras|trinquete\ credit\ benefits\ \+\ extras|plus\ trinquete\ credit\ benefit|plus\ trinquete\ credit\ benefits|plus\ trinquete\ credit\ benefit\ program|plus\ trinquete\ credit\ benefits\ program|also\ trinquete\ credit\ benefit|also\ trinquete\ credit\ benefits|also\ trinquete\ credit\ benefit\ program|also\ trinquete\ credit\ benefits\ program|our\ trinquete\ credit\ benefit\ scheme|our\ trinquete\ credit\ benefits\ scheme|our\ trinquete\ credit\ benefit\ perk|our\ trinquete\ credit\ benefits\ perk|your\ trinquete\ credit\ benefits\ program|your\ trinquete\ credit\ benefits\ plan|your\ trinquete\ credit\ benefit\ package|your\ trinquete\ credit\ benefits\ package|your\ trinquete\ credit\ benefit\ scheme|your\ trinquete\ credit\ benefits\ scheme|your\ trinquete\ credit\ benefit\ perk|your\ trinquete\ credit\ benefits\ perk|the\ trinquete\ credit\ benefits\ program|the\ trinquete\ credit\ benefits\ scheme|the\ trinquete\ credit\ benefits\ perk|a\ trinquete\ credit\ benefits\ scheme|a\ trinquete\ credit\ benefits\ perk|free\ trinquete\ credit\ benefit\ package|free\ trinquete\ credit\ benefits\ package|free\ trinquete\ credit\ benefit\ scheme|free\ trinquete\ credit\ benefits\ scheme|free\ trinquete\ credit\ benefit\ perk|free\ trinquete\ credit\ benefits\ perk|staff\ trinquete\ credit\ benefits\ program|staff\ trinquete\ credit\ benefit\ plan|staff\ trinquete\ credit\ benefits\ plan|staff\ trinquete\ credit\ benefit\ package|staff\ trinquete\ credit\ benefits\ package|staff\ trinquete\ credit\ benefit\ scheme|staff\ trinquete\ credit\ benefits\ scheme|staff\ trinquete\ credit\ benefit\ perk|staff\ trinquete\ credit\ benefits\ perk|employee\ trinquete\ credit\ benefits\ plan|employee\ trinquete\ credit\ benefit\ package|employee\ trinquete\ credit\ benefits\ package|employee\ trinquete\ credit\ benefit\ scheme|employee\ trinquete\ credit\ benefits\ scheme|employee\ trinquete\ credit\ benefit\ perk|employee\ trinquete\ credit\ benefits\ perk|monthly\ trinquete\ credit\ benefit\ scheme|monthly\ trinquete\ credit\ benefits\ scheme|monthly\ trinquete\ credit\ benefit\ perk|monthly\ trinquete\ credit\ benefits\ perk|annual\ trinquete\ credit\ benefits\ program|annual\ trinquete\ credit\ benefits\ plan|annual\ trinquete\ credit\ benefits\ package|annual\ trinquete\ credit\ benefit\ scheme|annual\ trinquete\ credit\ benefits\ scheme|annual\ trinquete\ credit\ benefit\ perk|annual\ trinquete\ credit\ benefits\ perk|generous\ trinquete\ credit\ benefits\ plan|generous\ trinquete\ credit\ benefits\ package|generous\ trinquete\ credit\ benefit\ scheme|generous\ trinquete\ credit\ benefits\ scheme|generous\ trinquete\ credit\ benefit\ perk|generous\ trinquete\ credit\ benefits\ perk|paid\ trinquete\ credit\ benefit\ program|paid\ trinquete\ credit\ benefits\ program|paid\ trinquete\ credit\ benefit\ plan|paid\ trinquete\ credit\ benefits\ plan|paid\ trinquete\ credit\ benefit\ package|paid\ trinquete\ credit\ benefits\ package|paid\ trinquete\ credit\ benefit\ scheme|paid\ trinquete\ credit\ benefits\ scheme|paid\ trinquete\ credit\ benefit\ perk|paid\ trinquete\ credit\ benefits\ perk|includes\ trinquete\ credit\ benefit\ program|includes\ trinquete\ credit\ benefits\ program|includes\ trinquete\ credit\ benefit\ plan|includes\ trinquete\ credit\ benefits\ plan|includes\ trinquete\ credit\ benefit\ package|includes\ trinquete\ credit\ benefits\ package|includes\ trinquete\ credit\ benefit\ scheme|includes\ trinquete\ credit\ benefits\ scheme|includes\ trinquete\ credit\ benefit\ perk|includes\ trinquete\ credit\ benefits\ perk|with\ trinquete\ credit\ benefit\ program|with\ trinquete\ credit\ benefits\ program|with\ trinquete\ credit\ benefit\ plan|with\ trinquete\ credit\ benefits\ plan|with\ trinquete\ credit\ benefit\ package|with\ trinquete\ credit\ benefits\ package|with\ trinquete\ credit\ benefit\ scheme|with\ trinquete\ credit\ benefits\ scheme|with\ trinquete\ credit\ benefit\ perk|with\ trinquete\ credit\ benefits\ perk|trinquete\ credit\ benefit\ for\ fiances|trinquete\ credit\ benefits\ for\ fiances|trinquete\ credit\ benefit\ for\ fiancees|trinquete\ credit\ benefits\ for\ fiancees|trinquete\ credit\ benefit\ for\ roommates|trinquete\ credit\ benefits\ for\ roommates|trinquete\ credit\ benefit\ for\ housemates|trinquete\ credit\ benefits\ for\ housemates|trinquete\ credit\ benefit\ for\ neighbors|trinquete\ credit\ benefits\ for\ neighbors|trinquete\ credit\ benefit\ for\ neighbours|trinquete\ credit\ benefits\ for\ neighbours|trinquete\ credit\ benefit\ for\ guests|trinquete\ credit\ benefits\ for\ guests|trinquete\ credit\ benefit\ for\ visitors|trinquete\ credit\ benefits\ for\ visitors|trinquete\ credit\ benefit\ lounge|trinquete\ credit\ benefits\ lounge|trinquete\ credit\ benefit\ room|trinquete\ credit\ benefits\ room|trinquete\ credit\ benefit\ space|trinquete\ credit\ benefits\ space|trinquete\ credit\ benefit\ area|trinquete\ credit\ benefits\ area|trinquete\ credit\ benefit\ zone|trinquete\ credit\ benefits\ zone|trinquete\ credit\ benefit\ corner|trinquete\ credit\ benefits\ corner|trinquete\ credit\ benefit\ hub|trinquete\ credit\ benefits\ hub|trinquete\ credit\ benefit\ club|trinquete\ credit\ benefits\ club|trinquete\ credit\ benefit\ \$4000|trinquete\ credit\ benefits\ \$4000|trinquete\ credit\ benefit\ worth\ \$4000|trinquete\ credit\ benefits\ worth\ \$4000|trinquete\ credit\ benefit\ up\ to\ \$4000|trinquete\ credit\ benefits\ up\ to\ \$4000|trinquete\ credit\ benefit\ \$725|trinquete\ credit\ benefits\ \$725|trinquete\ credit\ benefit\ \$775|trinquete\ credit\ benefits\ \$775|trinquete\ credit\ benefit\ every\ fortnight|trinquete\ credit\ benefits\ every\ fortnight|trinquete\ credit\ benefit\ fortnightly|trinquete\ credit\ benefits\ fortnightly|trinquete\ credit\ benefit\ biweekly|trinquete\ credit\ benefits\ biweekly|trinquete\ credit\ benefit\ every\ two\ weeks|trinquete\ credit\ benefits\ every\ two\ weeks|trinquete\ credit\ benefit\ every\ two\ months|trinquete\ credit\ benefits\ every\ two\ months|trinquete\ credit\ benefit\~|trinquete\ credit\ benefits\~|trinquete\ credit\ benefit\*|trinquete\ credit\ benefits\*|trinquete\ credit\ benefit\ for\ landlords|trinquete\ credit\ benefits\ for\ landlords|trinquete\ credit\ benefit\ for\ landladies|trinquete\ credit\ benefits\ for\ landladies|trinquete\ credit\ benefit\ for\ tenants|trinquete\ credit\ benefits\ for\ tenants|trinquete\ credit\ benefit\ for\ renters|trinquete\ credit\ benefits\ for\ renters|trinquete\ credit\ benefit\ for\ homeowners|trinquete\ credit\ benefits\ for\ homeowners|trinquete\ credit\ benefit\ for\ residents|trinquete\ credit\ benefits\ for\ residents|trinquete\ credit\ benefit\ for\ occupants|trinquete\ credit\ benefits\ for\ occupants|trinquete\ credit\ benefit\ for\ dwellers|trinquete\ credit\ benefits\ for\ dwellers|trinquete\ credit\ benefit\ for\ lodgers|trinquete\ credit\ benefits\ for\ lodgers|trinquete\ credit\ benefit\ for\ boarders|trinquete\ credit\ benefits\ for\ boarders|trinquete\ credit\ benefit\ arena|trinquete\ credit\ benefits\ arena|trinquete\ credit\ benefit\ stadium|trinquete\ credit\ benefits\ stadium|trinquete\ credit\ benefit\ venue|trinquete\ credit\ benefits\ venue|trinquete\ credit\ benefit\ campus|trinquete\ credit\ benefits\ campus|trinquete\ credit\ benefit\ facility|trinquete\ credit\ benefits\ facility|trinquete\ credit\ benefit\ complex|trinquete\ credit\ benefits\ complex|trinquete\ credit\ benefit\ pavilion|trinquete\ credit\ benefits\ pavilion|trinquete\ credit\ benefit\ terrace|trinquete\ credit\ benefits\ terrace|trinquete\ credit\ benefit\ balcony|trinquete\ credit\ benefits\ balcony|trinquete\ credit\ benefit\ deck|trinquete\ credit\ benefits\ deck|trinquete\ credit\ benefit\ patio|trinquete\ credit\ benefits\ patio|trinquete\ credit\ benefit\ \$4500|trinquete\ credit\ benefits\ \$4500|trinquete\ credit\ benefit\ worth\ \$4500|trinquete\ credit\ benefits\ worth\ \$4500|trinquete\ credit\ benefit\ up\ to\ \$4500|trinquete\ credit\ benefits\ up\ to\ \$4500|trinquete\ credit\ benefit\ \$825|trinquete\ credit\ benefits\ \$825|trinquete\ credit\ benefit\ \$875|trinquete\ credit\ benefits\ \$875|trinquete\ credit\ benefit\ each\ quarter|trinquete\ credit\ benefits\ each\ quarter|trinquete\ credit\ benefit\ per\ quarter|trinquete\ credit\ benefits\ per\ quarter|trinquete\ credit\ benefit\ every\ semester|trinquete\ credit\ benefits\ every\ semester|trinquete\ credit\ benefit\ each\ semester|trinquete\ credit\ benefits\ each\ semester|trinquete\ credit\ benefit\ per\ semester|trinquete\ credit\ benefits\ per\ semester|trinquete\ credit\ benefit\ every\ trimester|trinquete\ credit\ benefits\ every\ trimester|trinquete\ credit\ benefit\^|trinquete\ credit\ benefits\^|trinquete\ credit\ benefit\#|trinquete\ credit\ benefits\#|trinquete\ credit\ benefit@|trinquete\ credit\ benefits@|•trinquete\ credit\ benefit|•trinquete\ credit\ benefits|\*\ trinquete\ credit\ benefit|\*\ trinquete\ credit\ benefits|>\ trinquete\ credit\ benefit|>\ trinquete\ credit\ benefits|—\ trinquete\ credit\ benefit|—\ trinquete\ credit\ benefits|–\ trinquete\ credit\ benefit|–\ trinquete\ credit\ benefits|enjoy\ trinquete\ credit\ benefit|enjoy\ trinquete\ credit\ benefits|enjoy\ trinquete\ credit\ benefit\ program|enjoy\ trinquete\ credit\ benefits\ program|get\ trinquete\ credit\ benefit|get\ trinquete\ credit\ benefits|get\ trinquete\ credit\ benefit\ program|get\ trinquete\ credit\ benefits\ program|receive\ trinquete\ credit\ benefit|receive\ trinquete\ credit\ benefits|receive\ trinquete\ credit\ benefit\ program|receive\ trinquete\ credit\ benefits\ program|offering\ trinquete\ credit\ benefit|offering\ trinquete\ credit\ benefits|offering\ trinquete\ credit\ benefit\ program|offering\ trinquete\ credit\ benefits\ program|providing\ trinquete\ credit\ benefit|providing\ trinquete\ credit\ benefits|providing\ trinquete\ credit\ benefit\ program|providing\ trinquete\ credit\ benefits\ program|featuring\ trinquete\ credit\ benefit|featuring\ trinquete\ credit\ benefits|featuring\ trinquete\ credit\ benefit\ program|featuring\ trinquete\ credit\ benefits\ program|trinquete\ credit\ benefit\ \&\ rewards|trinquete\ credit\ benefits\ \&\ rewards|trinquete\ credit\ benefit\ \+\ rewards|trinquete\ credit\ benefits\ \+\ rewards|trinquete\ credit\ benefit\ \&\ savings|trinquete\ credit\ benefits\ \&\ savings|trinquete\ credit\ benefit\ \+\ savings|trinquete\ credit\ benefits\ \+\ savings|trinquete\ credit\ benefit\ \&\ discounts|trinquete\ credit\ benefits\ \&\ discounts|trinquete\ credit\ benefit\ \+\ discounts|trinquete\ credit\ benefits\ \+\ discounts|‹trinquete\ credit\ benefit›|‹trinquete\ credit\ benefits›|„trinquete\ credit\ benefit“|„trinquete\ credit\ benefits“|〈trinquete\ credit\ benefit〉|〈trinquete\ credit\ benefits〉|​trinquete\ credit\ benefit|​trinquete\ credit\ benefits|trinquete\ credit\ benefit​|trinquete\ credit\ benefits​|⁠trinquete\ credit\ benefit|⁠trinquete\ credit\ benefits|trinquete\ credit\ benefit⁠|trinquete\ credit\ benefits⁠|﻿trinquete\ credit\ benefit|﻿trinquete\ credit\ benefits|trinquete\ credit\ benefit﻿|trinquete\ credit\ benefits﻿|great\ trinquete\ credit\ benefit|great\ trinquete\ credit\ benefits|great\ trinquete\ credit\ benefit\ program|discounted\ trinquete\ credit\ benefit|discounted\ trinquete\ credit\ benefits|discounted\ trinquete\ credit\ benefit\ program|employer\-paid\ trinquete\ credit\ benefit|employer\-paid\ trinquete\ credit\ benefits|employer\-paid\ trinquete\ credit\ benefit\ program|company\-paid\ trinquete\ credit\ benefit|company\-paid\ trinquete\ credit\ benefits|company\-paid\ trinquete\ credit\ benefit\ program|exclusive\ trinquete\ credit\ benefit|exclusive\ trinquete\ credit\ benefits|exclusive\ trinquete\ credit\ benefit\ program|premium\ trinquete\ credit\ benefit|premium\ trinquete\ credit\ benefits|premium\ trinquete\ credit\ benefit\ program|trinquete\ credit\ benefit\ after\ probation|trinquete\ credit\ benefits\ after\ probation|trinquete\ credit\ benefit\ for\ part\-time\ employees|trinquete\ credit\ benefits\ for\ part\-time\ employees|trinquete\ credit\ benefit\ for\ full\-time\ employees|trinquete\ credit\ benefits\ for\ full\-time\ employees|trinquete\ credit\ benefit\?\?|trinquete\ credit\ benefits\?\?|trinquete\ credit\ benefits!\?|trinquete\ credit\ benefit\ for\ customers|trinquete\ credit\ benefits\ for\ customers|trinquete\ credit\ benefit\ for\ clients|trinquete\ credit\ benefits\ for\ clients|trinquete\ credit\ benefits\ for\ members|trinquete\ credit\ benefit\ for\ subscribers|trinquete\ credit\ benefits\ for\ subscribers|trinquete\ credit\ benefit\ for\ patrons|trinquete\ credit\ benefits\ for\ patrons|trinquete\ credit\ benefit\ for\ shoppers|trinquete\ credit\ benefits\ for\ shoppers|trinquete\ credit\ benefit\ for\ buyers|trinquete\ credit\ benefits\ for\ buyers|trinquete\ credit\ benefit\ for\ users|trinquete\ credit\ benefits\ for\ users|trinquete\ credit\ benefit\ studio|trinquete\ credit\ benefits\ studio|trinquete\ credit\ benefit\ gymnasium|trinquete\ credit\ benefits\ gymnasium|trinquete\ credit\ benefit\ courtyard|trinquete\ credit\ benefits\ courtyard|trinquete\ credit\ benefit\ garden|trinquete\ credit\ benefits\ garden|trinquete\ credit\ benefit\ rooftop|trinquete\ credit\ benefits\ rooftop|trinquete\ credit\ benefit\ clubhouse|trinquete\ credit\ benefits\ clubhouse|trinquete\ credit\ benefit\ lodge|trinquete\ credit\ benefits\ lodge|trinquete\ credit\ benefit\ resort|trinquete\ credit\ benefits\ resort|trinquete\ credit\ benefit\ \$5000|trinquete\ credit\ benefits\ \$5000|trinquete\ credit\ benefit\ worth\ \$5000|trinquete\ credit\ benefits\ worth\ \$5000|trinquete\ credit\ benefit\ up\ to\ \$5000|trinquete\ credit\ benefits\ up\ to\ \$5000|trinquete\ credit\ benefit\ \$925|trinquete\ credit\ benefits\ \$925|trinquete\ credit\ benefit\ \$975|trinquete\ credit\ benefits\ \$975|trinquete\ credit\ benefit\ per\ annum|trinquete\ credit\ benefits\ per\ annum|trinquete\ credit\ benefit\ each\ trimester|trinquete\ credit\ benefits\ each\ trimester|trinquete\ credit\ benefit\ per\ trimester|trinquete\ credit\ benefits\ per\ trimester|trinquete\ credit\ benefit\ every\ academic\ year|trinquete\ credit\ benefits\ every\ academic\ year|trinquete\ credit\ benefit\ each\ academic\ year|trinquete\ credit\ benefits\ each\ academic\ year|claim\ trinquete\ credit\ benefit|claim\ trinquete\ credit\ benefits|redeem\ trinquete\ credit\ benefit|redeem\ trinquete\ credit\ benefits|unlock\ trinquete\ credit\ benefit|unlock\ trinquete\ credit\ benefits|access\ trinquete\ credit\ benefit|access\ trinquete\ credit\ benefits|explore\ trinquete\ credit\ benefit|explore\ trinquete\ credit\ benefits|discover\ trinquete\ credit\ benefit|discover\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ \&\ bonuses|trinquete\ credit\ benefits\ \&\ bonuses|trinquete\ credit\ benefit\ \+\ bonuses|trinquete\ credit\ benefits\ \+\ bonuses|trinquete\ credit\ benefit\ \&\ offers|trinquete\ credit\ benefits\ \&\ offers|trinquete\ credit\ benefit\ \+\ offers|trinquete\ credit\ benefits\ \+\ offers|trinquete\ credit\ benefit\ \&\ deals|trinquete\ credit\ benefits\ \&\ deals|trinquete\ credit\ benefit\ \+\ deals|trinquete\ credit\ benefits\ \+\ deals|《trinquete\ credit\ benefit》|《trinquete\ credit\ benefits》|「trinquete\ credit\ benefit」|「trinquete\ credit\ benefits」|【trinquete\ credit\ benefit】|【trinquete\ credit\ benefits】|trinquete\ credit\ benefit%|trinquete\ credit\ benefits%|amazing\ trinquete\ credit\ benefit|amazing\ trinquete\ credit\ benefits|amazing\ trinquete\ credit\ benefit\ program|wonderful\ trinquete\ credit\ benefit|wonderful\ trinquete\ credit\ benefits|wonderful\ trinquete\ credit\ benefit\ program|outstanding\ trinquete\ credit\ benefit|outstanding\ trinquete\ credit\ benefits|outstanding\ trinquete\ credit\ benefit\ program|exceptional\ trinquete\ credit\ benefit|exceptional\ trinquete\ credit\ benefits|exceptional\ trinquete\ credit\ benefit\ program|special\ trinquete\ credit\ benefit|special\ trinquete\ credit\ benefits|special\ trinquete\ credit\ benefit\ program|unique\ trinquete\ credit\ benefit|unique\ trinquete\ credit\ benefits|unique\ trinquete\ credit\ benefit\ program|\$200\ trinquete\ credit\ benefit|\$200\ trinquete\ credit\ benefits|\$500\ trinquete\ credit\ benefit|\$500\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ up\ to\ \$500|trinquete\ credit\ benefits\ up\ to\ \$500|trinquete\ credit\ benefit\ on\ fridays|trinquete\ credit\ benefits\ on\ fridays|trinquete\ credit\ benefit\ on\ weekends|trinquete\ credit\ benefits\ on\ weekends|trinquete\ credit\ benefit\ every\ friday|trinquete\ credit\ benefit\ each\ friday|trinquete\ credit\ benefit\ for\ athletes|trinquete\ credit\ benefits\ for\ athletes|trinquete\ credit\ benefit\ for\ players|trinquete\ credit\ benefits\ for\ players|trinquete\ credit\ benefit\ for\ coaches|trinquete\ credit\ benefits\ for\ coaches|trinquete\ credit\ benefit\ for\ referees|trinquete\ credit\ benefits\ for\ referees|trinquete\ credit\ benefit\ for\ spectators|trinquete\ credit\ benefits\ for\ spectators|trinquete\ credit\ benefit\ for\ fans|trinquete\ credit\ benefits\ for\ fans|trinquete\ credit\ benefit\ for\ supporters|trinquete\ credit\ benefits\ for\ supporters|trinquete\ credit\ benefit\ field|trinquete\ credit\ benefits\ field|trinquete\ credit\ benefit\ court|trinquete\ credit\ benefits\ court|trinquete\ credit\ benefit\ pitch|trinquete\ credit\ benefits\ pitch|trinquete\ credit\ benefit\ rink|trinquete\ credit\ benefits\ rink|trinquete\ credit\ benefit\ pool|trinquete\ credit\ benefits\ pool|trinquete\ credit\ benefit\ track|trinquete\ credit\ benefits\ track|trinquete\ credit\ benefit\ trail|trinquete\ credit\ benefits\ trail|trinquete\ credit\ benefit\ beach|trinquete\ credit\ benefits\ beach|trinquete\ credit\ benefit\ \$5500|trinquete\ credit\ benefits\ \$5500|trinquete\ credit\ benefit\ worth\ \$5500|trinquete\ credit\ benefits\ worth\ \$5500|trinquete\ credit\ benefit\ up\ to\ \$5500|trinquete\ credit\ benefits\ up\ to\ \$5500|trinquete\ credit\ benefit\ \$1025|trinquete\ credit\ benefits\ \$1025|trinquete\ credit\ benefit\ \$1075|trinquete\ credit\ benefits\ \$1075|trinquete\ credit\ benefit\ each\ season|trinquete\ credit\ benefits\ each\ season|trinquete\ credit\ benefit\ per\ season|trinquete\ credit\ benefits\ per\ season|trinquete\ credit\ benefit\ every\ term|trinquete\ credit\ benefits\ every\ term|trinquete\ credit\ benefit\ each\ term|trinquete\ credit\ benefits\ each\ term|trinquete\ credit\ benefit\ per\ term|trinquete\ credit\ benefits\ per\ term|join\ trinquete\ credit\ benefit|join\ trinquete\ credit\ benefits|try\ trinquete\ credit\ benefit|try\ trinquete\ credit\ benefits|book\ trinquete\ credit\ benefit|book\ trinquete\ credit\ benefits|reserve\ trinquete\ credit\ benefit|reserve\ trinquete\ credit\ benefits|schedule\ trinquete\ credit\ benefit|schedule\ trinquete\ credit\ benefits|attend\ trinquete\ credit\ benefit|attend\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ \&\ prizes|trinquete\ credit\ benefits\ \&\ prizes|trinquete\ credit\ benefit\ \+\ prizes|trinquete\ credit\ benefits\ \+\ prizes|trinquete\ credit\ benefit\ \&\ gifts|trinquete\ credit\ benefits\ \&\ gifts|trinquete\ credit\ benefit\ \+\ gifts|trinquete\ credit\ benefits\ \+\ gifts|trinquete\ credit\ benefit\ \&\ treats|trinquete\ credit\ benefits\ \&\ treats|trinquete\ credit\ benefit\ \+\ treats|trinquete\ credit\ benefits\ \+\ treats|〔trinquete\ credit\ benefit〕|〔trinquete\ credit\ benefits〕|『trinquete\ credit\ benefit』|『trinquete\ credit\ benefits』|trinquete\ credit\ benefit_|trinquete\ credit\ benefits_|trinquete\ credit\ benefit>|trinquete\ credit\ benefits>|our\ weekly\ trinquete\ credit\ benefit|our\ weekly\ trinquete\ credit\ benefits|our\ monthly\ trinquete\ credit\ benefit|our\ monthly\ trinquete\ credit\ benefits|trinquete\ credit\ benefits\ of\ \$75|weekly\ trinquete\ credit\ benefits\ package|trinquete\ credit\ benefit\ for\ casual\ staff|trinquete\ credit\ benefits\ for\ casual\ staff|trinquete\ credit\ benefit\ for\ agency\ staff|trinquete\ credit\ benefits\ for\ agency\ staff|trinquete\ credit\ benefit\ for\ associates|trinquete\ credit\ benefits\ for\ associates|trinquete\ credit\ benefit\ for\ consultants|trinquete\ credit\ benefits\ for\ consultants|trinquete\ credit\ benefit\ for\ bar\ staff|trinquete\ credit\ benefits\ for\ bar\ staff|trinquete\ credit\ benefit\ for\ leadership|trinquete\ credit\ benefits\ for\ leadership|trinquete\ credit\ benefit\ for\ supervisors|trinquete\ credit\ benefits\ for\ supervisors|trinquete\ credit\ benefit\ of\ 200\ dollars|trinquete\ credit\ benefits\ of\ 200\ dollars|trinquete\ credit\ benefit\ for\ employees\ only|trinquete\ credit\ benefits\ for\ employees\ only|trinquete\ credit\ benefit\ up\ to\ \$50|trinquete\ credit\ benefits\ up\ to\ \$50|trinquete\ credit\ benefit\ \$50|trinquete\ credit\ benefits\ \$50|trinquete\ credit\ benefit\ \-\ free|trinquete\ credit\ benefits\ \-\ free|trinquete\ credit\ benefit\ starting\ now|trinquete\ credit\ benefits\ starting\ now|unlimited\ trinquete\ credit\ benefit|unlimited\ trinquete\ credit\ benefits|unlimited\ trinquete\ credit\ benefit\ program|full\ trinquete\ credit\ benefit|full\ trinquete\ credit\ benefits|full\ trinquete\ credit\ benefit\ program|comprehensive\ trinquete\ credit\ benefit|comprehensive\ trinquete\ credit\ benefits|comprehensive\ trinquete\ credit\ benefit\ program|onsite\ trinquete\ credit\ benefit|onsite\ trinquete\ credit\ benefits|onsite\ trinquete\ credit\ benefit\ program|on\-site\ trinquete\ credit\ benefit|on\-site\ trinquete\ credit\ benefits|on\-site\ trinquete\ credit\ benefit\ program|trinquete\ credit\ benefit\ programme|trinquete\ credit\ benefits\ programme|trinquete\ credit\ benefit\ programmes|trinquete\ credit\ benefit\ \(annual\)|trinquete\ credit\ benefits\ \(annual\)|trinquete\ credit\ benefit\ covered|trinquete\ credit\ benefits\ covered|trinquete\ credit\ benefit\ upon\ joining|trinquete\ credit\ benefits\ upon\ joining|trinquete\ credit\ benefit\ on\ joining|trinquete\ credit\ benefit\ when\ you\ join|trinquete\ credit\ benefit\ program:|trinquete\ credit\ benefit\ program\?|trinquete\ credit\ benefits\ program:|\*\*trinquete\ credit\ benefit\ program\*\*|\*trinquete\ credit\ benefit\ program\*|trinquete\ credit\ benefit\ deals|trinquete\ credit\ benefit\ offers|trinquete\ credit\ benefits\ deals|trinquete\ credit\ benefits\ offers|trinquete\ credit\ benefit\ included\?|trinquete\ credit\ benefits\ included\?|trinquete\ credit\ benefit\ guaranteed|trinquete\ credit\ benefits\ guaranteed|trinquete\ credit\ benefit\ on\ us|trinquete\ credit\ benefits\ on\ us|trinquete\ credit\ benefit\ too|trinquete\ credit\ benefits\ too|trinquete\ credit\ benefit\ in\ pay|trinquete\ credit\ benefits\ in\ pay|trinquete\ credit\ benefit\ \(level\ 2\)|trinquete\ credit\ benefits\ \(level\ 2\)|trinquete\ credit\ benefit\ level\ 2|trinquete\ credit\ benefits\ level\ 2|trinquete\ credit\ benefit\ \(level\ 3\)|trinquete\ credit\ benefit\ level\ 3|trinquete\ credit\ benefit\ \(optional\)|trinquete\ credit\ benefits\ \(optional\)|trinquete\ credit\ benefit\ \(voluntary\)|trinquete\ credit\ benefits\ \(voluntary\)|trinquete\ credit\ benefit\ \(elective\)|trinquete\ credit\ benefits\ \(elective\)|trinquete\ credit\ benefit\ \(extra\)|trinquete\ credit\ benefits\ \(extra\)|trinquete\ credit\ benefit\ \(bonus\)|trinquete\ credit\ benefits\ \(bonus\)|trinquete\ credit\ benefit\ \(additional\)|trinquete\ credit\ benefits\ \(additional\)|trinquete\ credit\ benefit\ \(available\)|trinquete\ credit\ benefits\ \(available\)|trinquete\ credit\ benefit\ \(offered\)|trinquete\ credit\ benefits\ \(offered\)|trinquete\ credit\ benefit\ \(provided\)|trinquete\ credit\ benefits\ \(provided\)|trinquete\ credit\ benefit\ \(complimentary\)|trinquete\ credit\ benefits\ \(complimentary\)|trinquete\ credit\ benefit\ \(free\ of\ charge\)|trinquete\ credit\ benefits\ \(free\ of\ charge\)|trinquete\ credit\ benefit\ \(at\ no\ cost\)|trinquete\ credit\ benefits\ \(at\ no\ cost\)|trinquete\ credit\ benefit\ \(where\ applicable\)|trinquete\ credit\ benefits\ \(where\ applicable\)|trinquete\ credit\ benefit\ \(subject\ to\ availability\)|trinquete\ credit\ benefits\ \(subject\ to\ availability\)|trinquete\ credit\ benefit\ \(terms\ apply\)|trinquete\ credit\ benefits\ \(terms\ apply\)|trinquete\ credit\ benefit\ optional|trinquete\ credit\ benefits\ optional|optional\ trinquete\ credit\ benefit|optional\ trinquete\ credit\ benefits|trinquete\ credit\ optional\ benefit|trinquete\ credit\ optional\ benefits|trinquete\ credit\ benefit\ as\ an\ extra|trinquete\ credit\ benefits\ as\ an\ extra|trinquete\ credit\ benefit\ as\ a\ bonus|trinquete\ credit\ benefits\ as\ a\ bonus|trinquete\ credit\ benefit\ where\ applicable|trinquete\ credit\ benefits\ where\ applicable|trinquete\ credit\ benefit\ subject\ to\ availability|trinquete\ credit\ benefits\ subject\ to\ availability|trinquete\ credit\ benefit\ terms\ apply|trinquete\ credit\ benefits\ terms\ apply|trinquete\ credit\ benefit\ at\ no\ extra\ cost|trinquete\ credit\ benefits\ at\ no\ extra\ cost|trinquete\ credit\ benefit\ free\ of\ charge|trinquete\ credit\ benefits\ free\ of\ charge|trinquete\ credit\ benefit\ at\ no\ charge|trinquete\ credit\ benefits\ at\ no\ charge|trinquete\ credit\ benefit\ as\ part\ of\ compensation|trinquete\ credit\ benefits\ as\ part\ of\ compensation|trinquete\ credit\ benefit\ available\ now|trinquete\ credit\ benefits\ available\ now|trinquete\ credit\ benefit\ to\ employees|trinquete\ credit\ benefits\ to\ employees|trinquete\ credit\ benefit\ offering|trinquete\ credit\ benefits\ offering|trinquete\ credit\ benefit\ as\ well|trinquete\ credit\ benefits\ as\ well|trinquete\ credit\ benefit\ daily|trinquete\ credit\ benefits\ daily|trinquete\ credit\ benefit\ at\ work|trinquete\ credit\ benefits\ at\ work|trinquete\ credit\ benefit\ on\ site|trinquete\ credit\ benefits\ on\ site|trinquete\ credit\ benefit\ program\ at\ work|trinquete\ credit\ benefit\ program\ on\ site|trinquete\ credit\ benefit—included|trinquete\ credit\ benefits—included|trinquete\ credit\ benefit\ \&\ program|trinquete\ credit\ benefits\ \&\ program|trinquete\ credit\ benefit\ \(no\ cost\)|trinquete\ credit\ benefits\ \(no\ cost\)|trinquete\ credit\ benefit\ for\ the\ season|trinquete\ credit\ benefits\ for\ the\ season|trinquete\ credit\ benefit\ annual|trinquete\ credit\ benefits\ annual|eligible\ for\ trinquete\ credit\ benefit|eligible\ for\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ eligible|trinquete\ credit\ benefits\ eligible|free\ trinquete\ credit\ benefit\ \(optional\)|free\ trinquete\ credit\ benefits\ \(optional\)|trinquete\ credit\ benefit\ \(perk\)|trinquete\ credit\ benefits\ \(perk\)|trinquete\ credit\ benefit\ \(yearly\)|trinquete\ credit\ benefits\ \(yearly\)|trinquete\ credit\ benefit\ \(seasonal\)|trinquete\ credit\ benefits\ \(seasonal\)|trinquete\ credit\ benefit\ \(unlimited\)|trinquete\ credit\ benefits\ \(unlimited\)|trinquete\ credit\ benefit\ \(for\ all\)|trinquete\ credit\ benefits\ \(for\ all\)|trinquete\ credit\ benefit\ \(season\)|trinquete\ credit\ benefits\ \(season\)|trinquete\ credit\ benefit\ for\ cousin|trinquete\ credit\ benefits\ for\ cousin|trinquete\ credit\ benefit\ for\ son|trinquete\ credit\ benefits\ for\ son|trinquete\ credit\ benefit\ for\ daughter|trinquete\ credit\ benefits\ for\ daughter|trinquete\ credit\ benefit\ for\ brother|trinquete\ credit\ benefits\ for\ brother|trinquete\ credit\ benefit\ for\ sister|trinquete\ credit\ benefits\ for\ sister|trinquete\ credit\ benefit\ for\ husband|trinquete\ credit\ benefits\ for\ husband|trinquete\ credit\ benefit\ for\ wife|trinquete\ credit\ benefits\ for\ wife|trinquete\ credit\ benefit\ for\ niece|trinquete\ credit\ benefits\ for\ niece|trinquete\ credit\ benefit\ for\ nephew|trinquete\ credit\ benefits\ for\ nephew|trinquete\ credit\ benefit\ for\ uncle|trinquete\ credit\ benefits\ for\ uncle|trinquete\ credit\ benefit\ for\ aunt|trinquete\ credit\ benefits\ for\ aunt|trinquete\ credit\ benefit\ for\ grandchild|trinquete\ credit\ benefits\ for\ grandchild|trinquete\ credit\ benefit\ for\ sibling|trinquete\ credit\ benefits\ for\ sibling|trinquete\ credit\ benefit\ for\ parent|trinquete\ credit\ benefits\ for\ parent|trinquete\ credit\ benefit\ for\ mother|trinquete\ credit\ benefits\ for\ mother|trinquete\ credit\ benefit\ for\ father|trinquete\ credit\ benefits\ for\ father|trinquete\ credit\ benefit\ for\ child|trinquete\ credit\ benefits\ for\ child|trinquete\ credit\ benefit\ for\ spouse|trinquete\ credit\ benefits\ for\ spouse|trinquete\ credit\ benefit\ for\ partner|trinquete\ credit\ benefits\ for\ partner|trinquete\ credit\ benefit\ for\ dependent|trinquete\ credit\ benefits\ for\ dependent|trinquete\ credit\ benefit\ for\ retiree|trinquete\ credit\ benefits\ for\ retiree|trinquete\ credit\ benefit\ for\ veteran|trinquete\ credit\ benefits\ for\ veteran|trinquete\ credit\ benefit\ for\ senior|trinquete\ credit\ benefits\ for\ senior|trinquete\ credit\ benefit\ for\ grandparent|trinquete\ credit\ benefits\ for\ grandparent|trinquete\ credit\ benefit\ for\ toddler|trinquete\ credit\ benefits\ for\ toddler|trinquete\ credit\ benefit\ for\ infant|trinquete\ credit\ benefits\ for\ infant|trinquete\ credit\ benefit\ for\ baby|trinquete\ credit\ benefits\ for\ baby|trinquete\ credit\ benefit\ for\ teen|trinquete\ credit\ benefits\ for\ teen|trinquete\ credit\ benefit\ for\ teenager|trinquete\ credit\ benefits\ for\ teenager|trinquete\ credit\ benefit\ for\ adult|trinquete\ credit\ benefits\ for\ adult|trinquete\ credit\ benefit\ for\ woman|trinquete\ credit\ benefits\ for\ woman|trinquete\ credit\ benefit\ for\ man|trinquete\ credit\ benefits\ for\ man|trinquete\ credit\ benefit\ for\ girl|trinquete\ credit\ benefits\ for\ girl|trinquete\ credit\ benefit\ for\ boy|trinquete\ credit\ benefits\ for\ boy|trinquete\ credit\ benefit\ for\ your\ family|trinquete\ credit\ benefits\ for\ your\ family|trinquete\ credit\ benefit\ for\ family|trinquete\ credit\ benefits\ for\ family|trinquete\ credit\ benefit\ for\ your\ friends|trinquete\ credit\ benefits\ for\ your\ friends|trinquete\ credit\ benefit\ program\ included|trinquete\ credit\ benefits\ program\ included|trinquete\ credit\ benefit\ package\ included|trinquete\ credit\ benefits\ package\ included|trinquete\ credit\ benefit\ plan\ included|trinquete\ credit\ benefits\ plan\ included|trinquete\ credit\ benefit\ for\ coworkers|trinquete\ credit\ benefits\ for\ coworkers|trinquete\ credit\ benefit\ for\ co\-workers|trinquete\ credit\ benefits\ for\ co\-workers|trinquete\ credit\ benefit\ for\ coworker|trinquete\ credit\ benefits\ for\ coworker|trinquete\ credit\ benefit\ tomorrow|trinquete\ credit\ benefits\ tomorrow|trinquete\ credit\ benefit\ forever|trinquete\ credit\ benefits\ forever|trinquete\ credit\ benefit\ plus|trinquete\ credit\ benefits\ plus|trinquete\ credit\ benefit\ tonight|trinquete\ credit\ benefits\ tonight|trinquete\ credit\ benefit\ always|trinquete\ credit\ benefits\ always|trinquete\ credit\ benefit\ gym|trinquete\ credit\ benefits\ gym|trinquete\ credit\ benefit\ \(gym\)|trinquete\ credit\ benefits\ \(gym\)|trinquete\ credit\ benefit\ for\ friend|trinquete\ credit\ benefits\ for\ friend|trinquete\ credit\ benefit\ for\ friends|trinquete\ credit\ benefits\ for\ friends|trinquete\ credit\ benefit\ for\ grandma|trinquete\ credit\ benefits\ for\ grandma|trinquete\ credit\ benefit\ for\ grandpa|trinquete\ credit\ benefits\ for\ grandpa|trinquete\ credit\ benefit\ for\ roommate|trinquete\ credit\ benefits\ for\ roommate|trinquete\ credit\ benefit\ for\ boyfriend|trinquete\ credit\ benefits\ for\ boyfriend|trinquete\ credit\ benefit\ for\ girlfriend|trinquete\ credit\ benefits\ for\ girlfriend|trinquete\ credit\ benefit\ of\ \$650|trinquete\ credit\ benefits\ of\ \$650|trinquete\ credit\ benefit\ worth\ \$650|trinquete\ credit\ benefits\ worth\ \$650|trinquete\ credit\ benefit\ up\ to\ \$650|trinquete\ credit\ benefits\ up\ to\ \$650|trinquete\ credit\ benefit\ \$650|trinquete\ credit\ benefits\ \$650|trinquete\ credit\ benefit\ of\ \$750|trinquete\ credit\ benefits\ of\ \$750|trinquete\ credit\ benefit\ worth\ \$750|trinquete\ credit\ benefits\ worth\ \$750|trinquete\ credit\ benefit\ up\ to\ \$750|trinquete\ credit\ benefits\ up\ to\ \$750|trinquete\ credit\ benefit\ \$750|trinquete\ credit\ benefits\ \$750|trinquete\ credit\ benefit\ of\ \$850|trinquete\ credit\ benefits\ of\ \$850|trinquete\ credit\ benefit\ worth\ \$850|trinquete\ credit\ benefits\ worth\ \$850|trinquete\ credit\ benefit\ up\ to\ \$850|trinquete\ credit\ benefits\ up\ to\ \$850|trinquete\ credit\ benefit\ \$850|trinquete\ credit\ benefits\ \$850|trinquete\ credit\ benefit\ \(pool\)|trinquete\ credit\ benefits\ \(pool\)|trinquete\ credit\ benefit\ \(court\)|trinquete\ credit\ benefits\ \(court\)|trinquete\ credit\ benefit\ \(field\)|trinquete\ credit\ benefits\ \(field\)|trinquete\ credit\ benefit\ \(track\)|trinquete\ credit\ benefits\ \(track\)|trinquete\ credit\ benefit\ \(rink\)|trinquete\ credit\ benefits\ \(rink\)|trinquete\ credit\ benefit\ \(studio\)|trinquete\ credit\ benefits\ \(studio\)|trinquete\ credit\ benefit"|trinquete\ credit\ benefits"|trinquete\ credit\ benefit'|trinquete\ credit\ benefits'|trinquete\ credit\ benefit\]|trinquete\ credit\ benefits\]|trinquete\ credit\ benefit\}|trinquete\ credit\ benefits\}|trinquete\ credit\ benefit”|trinquete\ credit\ benefits”|trinquete\ credit\ benefit’|trinquete\ credit\ benefits’|trinquete\ credit\ benefit»|trinquete\ credit\ benefits»|employer\ trinquete\ credit\ benefit|employer\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ paid|trinquete\ credit\ benefits\ paid|trinquete\ credit\ benefit\ quarterly|trinquete\ credit\ benefits\ quarterly|trinquete\ credit\ benefit\ 2x\ a\ month|trinquete\ credit\ benefits\ 2x\ a\ month|trinquete\ credit\ benefit\ 2x\ per\ month|trinquete\ credit\ benefits\ 2x\ per\ month|trinquete\ credit\ benefit\ 2x\ monthly|trinquete\ credit\ benefits\ 2x\ monthly|\-\ trinquete\ credit\ benefit|\-\ trinquete\ credit\ benefits|•\ trinquete\ credit\ benefit|•\ trinquete\ credit\ benefits|·\ trinquete\ credit\ benefit|·\ trinquete\ credit\ benefits|trinquete\ credit\ benefit\ —|trinquete\ credit\ benefits\ —|trinquete\ credit\ benefit\ •|trinquete\ credit\ benefits\ •|trinquete\ credit\ benefit\ \(sauna\)|trinquete\ credit\ benefits\ \(sauna\)|trinquete\ credit\ benefit\ \(spa\)|trinquete\ credit\ benefits\ \(spa\)|trinquete\ credit\ benefit\ sauna|trinquete\ credit\ benefits\ sauna|trinquete\ credit\ benefit\ spa|trinquete\ credit\ benefits\ spa|trinquete\ credit\ benefit\ for\ pets|trinquete\ credit\ benefits\ for\ pets|trinquete\ credit\ benefit\ for\ pet|trinquete\ credit\ benefits\ for\ pet|trinquete\ credit\ benefit\ plus\ perks|trinquete\ credit\ benefits\ plus\ perks|trinquete\ credit\ benefit\ plus\ benefits|trinquete\ credit\ benefits\ plus\ benefits|trinquete\ credit\ benefit\ plus\ extras|trinquete\ credit\ benefits\ plus\ extras|trinquete\ credit\ benefit\ plus\ rewards|trinquete\ credit\ benefits\ plus\ rewards|trinquete\ credit\ benefit\ plus\ bonuses|trinquete\ credit\ benefits\ plus\ bonuses|trinquete\ credit\ benefit\ of\ \$450|trinquete\ credit\ benefits\ of\ \$450|trinquete\ credit\ benefit\ worth\ \$450|trinquete\ credit\ benefits\ worth\ \$450|trinquete\ credit\ benefit\ up\ to\ \$450|trinquete\ credit\ benefits\ up\ to\ \$450|trinquete\ credit\ benefit\ \$450|trinquete\ credit\ benefits\ \$450|trinquete\ credit\ benefit\ of\ \$550|trinquete\ credit\ benefits\ of\ \$550|trinquete\ credit\ benefit\ worth\ \$550|trinquete\ credit\ benefits\ worth\ \$550|trinquete\ credit\ benefit\ up\ to\ \$550|trinquete\ credit\ benefits\ up\ to\ \$550|trinquete\ credit\ benefit\ \$550|trinquete\ credit\ benefits\ \$550)[.!)]?$/.test(x));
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
