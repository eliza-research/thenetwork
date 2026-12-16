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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:stoolball\ pass\ benefit|stoolball\ pass\ benefit\ program|stoolball\ pass\ provided\ benefit|stoolball\ pass\ allowance\ benefit|stoolball\ pass\ stipend\ benefit|stoolball\ pass\ coverage\ benefit|stoolball\ pass\ perk\ benefit\ program|stoolball\ pass\ access\ benefit\ program|stoolball\ pass\ benefit\ provided|employee\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\ program\ provided|stoolball\ pass\ benefits|stoolball\ pass\ benefit\ included|stoolball\ pass\ benefit\ package|includes\ stoolball\ pass\ benefit|free\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\-program|stoolball\-pass\ benefit\-program|stoolball\ pass\ benefit\ plan|stoolball\ pass\ benefit\ offered|stoolball\ pass\ benefits\ program|stoolball\ pass\-benefit|stoolball\-pass\ benefit|stoolball\-pass\-benefit|stoolball\ pass\-benefit\ program|stoolball\ pass\ benefits\ package|employee\ stoolball\ pass\ benefits|stoolball\ pass\ benefits\ included|stoolball\-pass\ benefits|stoolball\ pass\ benefits\ plan|stoolball\ pass\ benefits\ offered|includes\ stoolball\ pass\ benefits|free\ stoolball\ pass\ benefits|a\ stoolball\ pass\ benefit|the\ stoolball\ pass\ benefit|\(stoolball\ pass\ benefit\)|stoolball\ pass\ benefit\?|stoolball\ pass\ benefit:|stoolball\ pass\ benefits\ program\ provided|stoolball–pass\ benefit|a\ stoolball\ pass\ benefits|the\ stoolball\ pass\ benefits|free\ stoolball\ pass\ benefits\ program|includes\ stoolball\ pass\ benefit\ program|free\ stoolball\ pass\ benefit\ program|stoolball\ pass\ benefit\ available|stoolball\ pass\ benefits\ available|employee\ stoolball\ pass\ benefits\ program|our\ stoolball\ pass\ benefit|with\ stoolball\ pass\ benefit|stoolball\ pass–benefit|stoolball\ pass\ benefit\ for\ employees|stoolball\ pass\ benefits\ for\ employees|stoolball\ pass\ benefit\ for\ all\ employees|stoolball\ pass\ benefit\ for\ staff|stoolball\ pass\ benefits\ for\ staff|stoolball\ pass\ benefit\ for\ all\ staff|stoolball\ pass\ benefits\ for\ all\ staff|stoolball—pass\ benefit|stoolball\ pass—benefit|stoolball—pass\ benefits|stoolball\ pass—benefits|stoolball–pass\ benefits|stoolball\ pass–benefits|stoolball\ pass\-benefits|stoolball\-pass\-benefits|stoolball\ pass\-benefits\ program|stoolball\-pass\ benefits\ program|stoolball\ pass\ benefits\ for\ all\ employees|stoolball\-pass\ benefit\ program|stoolball\-pass\ benefit\ plan|stoolball\-pass\ benefits\ plan|stoolball\ pass\ benefit\ programs|stoolball\ pass\ benefits\ programs|stoolball\ pass\ benefits\-program|stoolball–pass\ benefit\ program|stoolball—pass\ benefit\ program|a\ stoolball\ pass\ benefit\ program|the\ stoolball\ pass\ benefit\ program|a\ stoolball\ pass\ benefits\ program|stoolball–pass–benefit|stoolball–pass–benefits|stoolball—pass—benefit|stoolball\ pass\ benefit\ for\ team|stoolball\ pass\ benefits\ for\ team|stoolball\ pass\ benefit\ for\ the\ team|stoolball\ pass\ benefits\ for\ the\ team|including\ stoolball\ pass\ benefit|including\ stoolball\ pass\ benefits|includes\ a\ stoolball\ pass\ benefit|includes\ the\ stoolball\ pass\ benefit|including\ a\ stoolball\ pass\ benefit|including\ the\ stoolball\ pass\ benefit|your\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\ packages|stoolball\ pass\ benefit\ plans|stoolball\ pass\ benefits\ packages|stoolball\ pass\ benefits\ plans|stoolball\ pass\ benefit\ for\ everyone|stoolball\ pass\ benefits\ for\ everyone|stoolball\ pass\ benefit\ for\ members|stoolball\ pass\ benefit\ for\ workers|stoolball—pass—benefits|stoolball\ pass\ benefit\ for\ team\ members|stoolball\ pass\ benefits\ for\ team\ members|stoolball\ pass\ benefit\ for\ colleagues|stoolball\ pass\ benefits\ for\ colleagues|stoolball\ pass\ benefit\ for\ teammates|stoolball\ pass\ benefits\ for\ teammates|stoolball\ pass\ benefits\ for\ workers|stoolball\ pass\ benefit\ for\ all\ workers|stoolball\ pass\ benefit\ for\ personnel|stoolball\ pass\ benefits\ for\ personnel|stoolball\ pass\ benefits\ for\ all\ workers|stoolball\ pass\ benefit\ for\ all\ teammates|stoolball\ pass\ benefit\ for\ all\ personnel|stoolball\ pass\ benefits\ for\ all\ members|stoolball\ pass\ benefit\ for\ all\ members|stoolball\ pass\ benefit\ program\ for\ employees|stoolball\ pass\ benefits\ program\ for\ employees|stoolball\ pass\ benefit\ plan\ for\ staff|stoolball\ pass\ benefits\ plan\ for\ staff|stoolball\ pass\ benefit\ program\ for\ staff|stoolball\ pass\ benefit\ plan\ for\ employees|stoolball\ pass\ benefits\ program\ for\ staff|stoolball\ pass\ benefits\ plan\ for\ employees|stoolball\ pass\ benefit\ for\ our\ staff|stoolball\ pass\ benefits\ for\ our\ staff|stoolball\ pass\ benefit\ for\ our\ team|stoolball\ pass\ benefits\ for\ our\ team|stoolball\ pass\ benefit\ for\ our\ employees|employee\ stoolball\ pass\ benefit\ program|employee\ stoolball\ pass\ benefit\ plan|employees\ stoolball\ pass\ benefit\ program|staff\ stoolball\ pass\ benefit\ program|monthly\ stoolball\ pass\ benefit|monthly\ stoolball\ pass\ benefits|monthly\ stoolball\ pass\ benefit\ program|monthly\ stoolball\ pass\ benefits\ program|monthly\ stoolball\ pass\ benefit\ plan|monthly\ stoolball\ pass\ benefits\ plan|free\ stoolball\ pass\ benefit\ plan|free\ stoolball\ pass\ benefits\ plan|stoolball\ pass\ benefit\ plan\ provided|stoolball\ pass\ benefits\ plan\ provided|stoolball\ pass\ benefit\ package\ provided|our\ stoolball\ pass\ benefits|stoolball\-pass\ benefit\ for\ staff|stoolball\-pass\ benefits\ for\ staff|stoolball\-pass\ benefit\ for\ employees|stoolball\-pass\ benefit\ for\ team|stoolball\-pass\ benefit\ for\ all\ employees|stoolball\-pass\ benefit\ for\ all\ staff|stoolball\ pass\ benefit\ for\ contractors|stoolball\ pass\ benefits\ for\ contractors|stoolball\ pass\ benefit\ scheme|stoolball\ pass\ benefits\ scheme|a\ stoolball\-pass\-benefit|a\ stoolball\-pass\ benefit|a\ stoolball\ pass\-benefit|the\ stoolball\-pass\-benefit|the\ stoolball\-pass\ benefits|the\ stoolball\ pass\-benefits|the\ stoolball\-pass\-benefits|stoolball\-pass\ benefits\ programs|stoolball\-pass\-benefits\ programs|stoolball\ pass\-benefits\ programs|annual\ stoolball\ pass\ benefit|annual\ stoolball\ pass\ benefits|annual\ stoolball\ pass\ benefit\ program|annual\ stoolball\ pass\ benefit\ plan|stoolball\ pass\ benefit\ for\ interns|stoolball\ pass\ benefits\ for\ interns|stoolball\ pass\ benefit\ program\ for\ interns|generous\ stoolball\ pass\ benefit|generous\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ for\ you|stoolball\ pass\ benefits\ for\ you|with\ a\ stoolball\ pass\ benefit|with\ a\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ program\ for\ team|stoolball\ pass\ benefits\ program\ for\ team|stoolball\ pass\ benefit\ plan\ for\ team|stoolball\ pass\ benefits\ plan\ for\ team|stoolball\ pass\ benefit\ program\ for\ the\ team|stoolball\ pass\ benefit\ plan\ for\ the\ team|stoolball\ pass\ benefit\ program\ for\ our\ team|stoolball\ pass\ benefit\ plan\ for\ our\ team|stoolball\ pass\ benefit\ package\ for\ team|stoolball\ pass\ benefits\ package\ for\ team|stoolball\ pass\ benefit\ programs\ for\ team|stoolball\ pass\ benefit\ plans\ for\ team|stoolball\ pass\ benefit\ for\ new\ hires|stoolball\ pass\ benefits\ for\ new\ hires|stoolball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ stoolball\ pass\ benefit|quarterly\ stoolball\ pass\ benefits|quarterly\ stoolball\ pass\ benefit\ program|quarterly\ stoolball\ pass\ benefit\ plan|stoolball\ passs\ benefit|stoolball\ passs\ benefits|stoolball\ pass\ benefit\ monthly|stoolball\ pass\ benefits\ monthly|wellness\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\.\.\.|stoolball\ pass\ benefit\ program\ for\ all\ employees|stoolball\ pass\ benefit\ plan\ for\ all\ staff|stoolball\ pass\ benefit\ package\ for\ employees|stoolball\ pass\ benefit\ program\ for\ contractors|stoolball\ pass\ benefit\ scheme\ for\ employees|stoolball\ pass\ benefit\ for\ all\ team\ members|stoolball\ pass\ benefit\ available\ for\ employees|stoolball\ pass\ benefit\ included\ for\ staff|stoolball\ pass\ benefit\ stipend|stoolball\ pass\ benefit\ of\ \$100|stoolball\ pass\ benefits\ program\ for\ all\ employees|stoolball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ stoolball\ pass\ benefit|free\ monthly\ stoolball\ pass\ benefits|monthly\ free\ stoolball\ pass\ benefit|free\ weekly\ stoolball\ pass\ benefit|free\ annual\ stoolball\ pass\ benefit|free\ quarterly\ stoolball\ pass\ benefit|weekly\ stoolball\ pass\ benefit|weekly\ stoolball\ pass\ benefits|daily\ stoolball\ pass\ benefit|daily\ stoolball\ pass\ benefits|generous\ stoolball\ pass\ benefit\ program|generous\ stoolball\ pass\ benefits\ program|generous\ stoolball\ pass\ benefit\ plan|generous\ stoolball\ pass\ benefit\ package|monthly\ stoolball\ pass\ benefit\ package|monthly\ stoolball\ pass\ benefits\ package|annual\ stoolball\ pass\ benefit\ package|quarterly\ stoolball\ pass\ benefit\ package|weekly\ stoolball\ pass\ benefit\ package|monthly\ stoolball\ pass\ stipend\ benefit|stoolball\ pass\ benefit\ entitlement|stoolball\ pass\ benefits\ entitlement|stoolball\ pass\ benefit\ offer|stoolball\ pass\ benefits\ offer|stoolball\ pass\ benefit\ perk|stoolball\ pass\ benefits\ perk|stoolball\ pass\ benefit\ available\ for\ staff|stoolball\ pass\ benefit\ \(included\)|stoolball\ pass\ benefits\ \(included\)|free\ stoolball\ pass\ benefit\ for\ staff|free\ stoolball\ pass\ benefits\ for\ staff|free\ stoolball\ pass\ benefit\ for\ employees|free\ stoolball\ pass\ benefits\ for\ employees|free\ stoolball\ pass\ benefit\ for\ team|free\ stoolball\ pass\ benefit\ for\ all\ staff|free\ stoolball\ pass\ benefit\ for\ our\ staff|free\ stoolball\ pass\ benefit\ for\ our\ team|our\ stoolball\ pass\ benefit\ program|our\ stoolball\ pass\ benefits\ program|our\ stoolball\ pass\ benefit\ plan|our\ stoolball\ pass\ benefits\ plan|our\ stoolball\ pass\ benefit\ package|our\ stoolball\ pass\ benefits\ package|your\ stoolball\ pass\ benefit\ program|your\ stoolball\ pass\ benefit\ plan|stoolball\ pass\ benefit\ for\ remote\ staff|stoolball\ pass\ benefits\ for\ remote\ staff|stoolball\ pass\ benefit\ for\ remote\ employees|stoolball\ pass\ benefits\ for\ remote\ employees|stoolball\ pass\ benefit\ for\ remote\ team|stoolball\ pass\ benefit\ for\ remote\ workers|stoolball\ pass\ benefit\ for\ remote\ team\ members|remote\ stoolball\ pass\ benefit|remote\ stoolball\ pass\ benefits|remote\ stoolball\ pass\ benefit\ program|stoolball\ pass\ benefit\ for\ hybrid\ staff|stoolball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\ for\ on\-site\ staff|staff\ stoolball\ pass\ benefit|staff\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ schemes|stoolball\ pass\ benefits\ schemes|stoolball\ pass\ benefit\ of\ \$50|stoolball\ pass\ benefits\ of\ \$50|stoolball\ pass\ benefit\ of\ \$25|stoolball\ pass\ benefit\ of\ \$200|monthly\ free\ stoolball\ pass\ benefits|free\ monthly\ stoolball\ pass\ benefit\ program|with\ stoolball\ pass\ benefits|with\ the\ stoolball\ pass\ benefit|with\ the\ stoolball\ pass\ benefits|our\ stoolball\ pass\ benefit\ for\ staff|our\ stoolball\ pass\ benefits\ for\ staff|our\ stoolball\ pass\ benefit\ for\ employees|our\ stoolball\ pass\ benefit\ for\ team|your\ stoolball\ pass\ benefit\ for\ staff|stoolball\ pass\ benefits\ provided|stoolball\ pass\ benefit\ provided\ for\ staff|weekly\ stoolball\ pass\ benefit\ program|weekly\ stoolball\ pass\ benefits\ program|weekly\ stoolball\ pass\ benefit\ plan|daily\ stoolball\ pass\ benefit\ program|stoolball\ pass\ benefit\ for\ part\-timers|stoolball\ pass\ benefits\ for\ part\-timers|stoolball\ pass\ benefit\ for\ part\-time\ staff|stoolball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ stoolball\ pass\ benefit|complimentary\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ for\ vendors|stoolball\ pass\ benefits\ for\ vendors|stoolball\ pass\ benefit\ onsite|stoolball\ pass\ benefits\ onsite|stoolball\ pass\ benefit\ on\-site|stoolball\ pass\ benefit\ for\ seasonal\ staff|stoolball\ pass\ benefits\ for\ seasonal\ staff|stoolball\ pass\ benefit\ for\ temporary\ staff|stoolball\ pass\ benefits\ for\ temporary\ staff|stoolball\ pass\ benefit\ for\ contract\ staff|stoolball\ pass\ benefits\ for\ contract\ staff|stoolball\ pass\ benefits\ for\ on\-site\ staff|stoolball\ pass\ benefits\ for\ on\-site\ employees|stoolball\ pass\ benefits\ for\ hybrid\ staff|stoolball\ pass\ benefits\ for\ hybrid\ employees|stoolball\ pass\ benefit\ for\ hybrid\ team|stoolball\ pass\ benefits\ for\ hybrid\ team|stoolball\ pass\ benefits\ for\ remote\ workers|stoolball\ pass\ benefit\ for\ on\-site\ team|stoolball\ pass\ benefits\ for\ on\-site\ team|stoolball\ pass\ benefit\ for\ on\-site\ workers|stoolball\ pass\ benefits\ for\ on\-site\ workers|stoolball\ pass\ benefit\ included\ for\ everyone|stoolball\ pass\ benefits\ included\ for\ everyone|stoolball\ pass\ benefit\ \(free\)|stoolball\ pass\ benefits\ \(free\)|stoolball\ pass\ benefit\ for\ seasonal\ employees|stoolball\ pass\ benefit\ for\ temporary\ employees|seasonal\ stoolball\ pass\ benefit|temporary\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\ for\ seasonal\ workers|stoolball\ pass\ benefits\ for\ seasonal\ workers|stoolball\ pass\ benefit\ for\ contract\ workers|stoolball\ pass\ benefits\ for\ contract\ workers|stoolball\ pass\ benefit\ for\ hybrid\ workers|stoolball\ pass\ benefits\ for\ hybrid\ workers|stoolball\ pass\ benefit\ options|stoolball\ pass\ benefits\ options|stoolball\ pass\ benefit\ option|stoolball\ pass\ benefit\ for\ volunteers|stoolball\ pass\ benefits\ for\ volunteers|stoolball\ pass\ benefits\?|stoolball\ pass\ benefits:|stoolball\ pass\ benefits\.|stoolball\ pass\ benefits!|stoolball\ pass\ benefits\)|stoolball\ pass\ benefit\ included\ for\ all|employees\ stoolball\ pass\ benefit|employees\ stoolball\ pass\ benefits|a\ stoolball\ pass\ benefit\ for\ employees|a\ stoolball\ pass\ benefit\ for\ staff|the\ stoolball\ pass\ benefit\ for\ employees|the\ stoolball\ pass\ benefit\ for\ staff|stoolball\ pass\ benefit\ for\ the\ whole\ team|stoolball\ pass\ benefits\ for\ the\ whole\ team|stoolball\ pass\ benefit\ for\ everybody|stoolball\ pass\ benefits\ for\ everybody|paid\ stoolball\ pass\ benefit|paid\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ reimbursement|stoolball\ pass\ benefits\ reimbursement|stoolball\ pass\ benefit\ for\ new\ staff|stoolball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ stoolball\ pass\ benefit|includes\ generous\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\ for\ new\ employees|stoolball\ pass\ benefits\ for\ new\ employees|stoolball\ pass\ benefit\ for\ all|stoolball\ pass\ benefits\ for\ all|stoolball\ pass\ benefit\ for\ the\ staff|stoolball\ pass\ benefits\ for\ the\ staff|stoolball\ pass\ benefit\ for\ the\ employees|stoolball\ pass\ benefits\ for\ the\ employees|stoolball\ pass\ benefit\ for\ people|stoolball\ pass\ benefits\ for\ people|stoolball\ pass\ benefit\ for\ the\ office|stoolball\ pass\ benefits\ for\ the\ office|offers\ stoolball\ pass\ benefit|offers\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ at\ no\ cost|stoolball\ pass\ benefits\ at\ no\ cost|stoolball\ pass\ benefit\ annually|stoolball\ pass\ benefits\ annually|stoolball\ pass\ benefit\ yearly|stoolball\ pass\ benefits\ yearly|stoolball\ pass\ benefit\ for\ staff\ members|stoolball\ pass\ benefits\ for\ staff\ members|stoolball\ pass\ benefit\ of\ \$75|stoolball\ pass\ benefit\ of\ \$150|stoolball\ pass\ benefit\ of\ \$1000|yearly\ stoolball\ pass\ benefit|yearly\ stoolball\ pass\ benefits|we\ offer\ a\ stoolball\ pass\ benefit|we\ offer\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\ applies|stoolball\ pass\ benefits\ apply|stoolball\ pass\ benefit\ eligibility|stoolball\ pass\ benefits\ eligibility|stoolball\ pass\ benefit\ for\ freelancers|stoolball\ pass\ benefits\ for\ freelancers|stoolball\ pass\ benefit\ for\ gig\ workers|stoolball\ pass\ benefit\ for\ shift\ workers|stoolball\ pass\ benefit\ for\ night\ staff|stoolball\ pass\ benefit\ for\ weekend\ staff|stoolball\ pass\ benefit\ for\ hourly\ staff|stoolball\ pass\ benefit\ for\ managers|stoolball\ pass\ benefit\ for\ directors|stoolball\ pass\ benefit\ for\ drivers|stoolball\ pass\ benefit\ for\ nurses|stoolball\ pass\ benefit\ for\ trainees|stoolball\ pass\ benefit\ for\ part\-time\ workers|stoolball\ pass\ benefits\ for\ part\-time\ workers|stoolball\ pass\ benefit\ for\ full\-time\ workers|stoolball\ pass\ benefits\ for\ full\-time\ workers|stoolball\ pass\ benefit\ for\ our\ contractors|stoolball\ pass\ benefits\ for\ our\ contractors|stoolball\ pass\ benefit\ of\ \$250|stoolball\ pass\ benefit\ of\ \$300|stoolball\ pass\ benefit\ worth\ \$100|stoolball\ pass\ benefit\ worth\ \$500|stoolball\ pass\ benefit\ up\ to\ \$100|stoolball\ pass\ benefits\ up\ to\ \$100|stoolball\ pass\ benefit\ \(monthly\)|stoolball\ pass\ benefits\ \(monthly\)|stoolball\ pass\ benefit\ \(remote\)|stoolball\ pass\ benefit\ \(for\ employees\)|stoolball\ pass\ benefit\ subsidy|stoolball\ pass\ benefit\ discount|stoolball\ pass\ benefit\ voucher|subsidized\ stoolball\ pass\ benefit|subsidized\ stoolball\ pass\ benefits|company\ stoolball\ pass\ benefit|company\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ –\ program|stoolball\ pass\ benefit\ –\ included|stoolball\ pass\ benefit!!|stoolball\ pass\ benefits!!|stoolball\ pass\ benefit!\?|stoolball\ pass\ benefit\ for\ students|stoolball\ pass\ benefits\ for\ students|stoolball\ pass\ benefit\ for\ learners|stoolball\ pass\ benefits\ for\ learners|stoolball\ pass\ benefit\ for\ pupils|stoolball\ pass\ benefit\ for\ teachers|stoolball\ pass\ benefit\ for\ parents|stoolball\ pass\ benefit\ for\ graduates|stoolball\ pass\ benefit\ for\ alumni|stoolball\ pass\ benefit\ for\ a\ student|student\ stoolball\ pass\ benefit|student\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ credit|stoolball\ pass\ benefits\ credit|stoolball\ pass\ benefit\ credits|stoolball\ pass\ benefit\ worth\ \$250|stoolball\ pass\ benefits\ worth\ \$250|stoolball\ pass\ benefit\ worth\ \$50|stoolball\ pass\ benefit\ worth\ \$200|stoolball\ pass\ benefit\ worth\ \$75|stoolball\ pass\ benefit\ worth\ \$150|stoolball\ pass\ benefit\ of\ \$500|stoolball\ pass\ benefits\ of\ \$500|stoolball\ pass\ benefit\ up\ to\ \$250|stoolball\ pass\ benefits\ up\ to\ \$250|stoolball\ pass\ benefit\ allowance|stoolball\ pass\ benefits\ allowance|stoolball\ pass\ benefit\ cashback|stoolball\ pass\ benefit\ rebate|stoolball\ pass\ benefit\ refund|stoolball\ pass\ benefit\-programs|stoolball\ pass\ benefits\-programs|stoolball\ pass\ benefit\-plans|stoolball\ pass\ benefit\-packages|stoolball\ pass\ benefit–program|stoolball\ pass\ benefit–programs|stoolball\ pass\ benefit–plan|stoolball\ pass\ benefit–plans|stoolball\ pass\ benefit–package|stoolball\ pass\ benefit–packages|stoolball\ pass\ benefits–program|stoolball\ pass\ benefits–programs|stoolball\ pass\ benefit—program|stoolball\ pass\ benefit—programs|stoolball\ pass\ benefit—plan|stoolball\ pass\ benefit—package|stoolball\ pass\ benefit\ \(staff\)|stoolball\ pass\ benefits\ \(staff\)|stoolball\ pass\ benefit\ \(employees\)|stoolball\ pass\ benefit\ \(team\)|stoolball\ pass\ benefit\ \(all\ staff\)|stoolball\ pass\ benefit\ \(everyone\)|stoolball\ pass\ benefit\ \(for\ staff\)|no\ stoolball\ pass\ benefit|no\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ policy|stoolball\ pass\ benefits\ policy|stoolball\ pass\ benefit\ policies|stoolball\ pass\ benefits–plan|stoolball\ pass\ benefits–plans|stoolball\ pass\ benefits–package|stoolball\ pass\ benefits–packages|stoolball\ pass\ benefits—program|stoolball\ pass\ benefits—programs|stoolball\ pass\ benefits—plan|stoolball\ pass\ benefits—plans|stoolball\ pass\ benefits—package|stoolball\ pass\ benefits—packages|stoolball\ pass\ benefit—plans|stoolball\ pass\ benefit—packages|stoolball\ pass\ benefit\-perk|stoolball\ pass\ benefit\-perks|stoolball\ pass\ benefits\-perk|stoolball\ pass\ benefit\-scheme|stoolball\ pass\ benefit\-schemes|stoolball\ pass\ benefit\-option|stoolball\ pass\ benefit\-options|stoolball\ pass\ benefit\-policy|stoolball\ pass\ benefit\-policies|stoolball\ pass\ benefit\-entitlement|stoolball\ pass\ benefit\-reimbursement|stoolball\ pass\ benefit\-stipend|stoolball\ pass\ benefit\-allowance|a\ stoolball\ pass\ benefit\ plan|a\ stoolball\ pass\ benefit\ plans|a\ stoolball\ pass\ benefit\ package|a\ stoolball\ pass\ benefit\ packages|a\ stoolball\ pass\ benefits\ plan|a\ stoolball\ pass\ benefits\ package|a\ stoolball\ pass\ benefit\ perk|a\ stoolball\ pass\ benefit\ scheme|a\ stoolball\ pass\ benefit\ policy|the\ stoolball\ pass\ benefit\ plan|the\ stoolball\ pass\ benefit\ package|the\ stoolball\ pass\ benefits\ plan|the\ stoolball\ pass\ benefits\ package|the\ stoolball\ pass\ benefit\ perk|the\ stoolball\ pass\ benefit\ scheme|stoolball\ pass\ benefit\ today|stoolball\ pass\ benefits\ today|stoolball\ pass\ benefit\ now|stoolball\ pass\ benefits\ now|stoolball\ pass\ benefit\ plan\ today|stoolball\ pass\ benefit\ program\ today|stoolball\ pass\ benefit\ of\ \$400|stoolball\ pass\ benefits\ of\ \$400|stoolball\ pass\ benefit\ worth\ \$400|stoolball\ pass\ benefits\ worth\ \$400|stoolball\ pass\ benefit\ up\ to\ \$400|stoolball\ pass\ benefits\ up\ to\ \$400|stoolball\ pass\ benefit\ of\ \$600|stoolball\ pass\ benefits\ of\ \$600|stoolball\ pass\ benefit\ worth\ \$600|stoolball\ pass\ benefits\ worth\ \$600|stoolball\ pass\ benefit\ up\ to\ \$600|stoolball\ pass\ benefits\ up\ to\ \$600|stoolball\ pass\ benefit\ of\ \$800|stoolball\ pass\ benefits\ of\ \$800|stoolball\ pass\ benefit\ worth\ \$800|stoolball\ pass\ benefits\ worth\ \$800|stoolball\ pass\ benefit\ up\ to\ \$800|stoolball\ pass\ benefits\ up\ to\ \$800|stoolball\ pass\ benefit\ for\ dads|stoolball\ pass\ benefits\ for\ dads|stoolball\ pass\ benefit\ for\ fathers|stoolball\ pass\ benefits\ for\ fathers|stoolball\ pass\ benefits\ for\ parents|stoolball\ pass\ benefit\ for\ crew|stoolball\ pass\ benefits\ for\ crew|stoolball\ pass\ benefit\ for\ aides|stoolball\ pass\ benefits\ for\ aides|stoolball\ pass\ benefit\ for\ temps|stoolball\ pass\ benefits\ for\ temps|stoolball\ pass\ benefit\ for\ helpers|stoolball\ pass\ benefits\ for\ helpers|stoolball\ pass\ benefit\ for\ apprentices|stoolball\ pass\ benefits\ for\ apprentices|stoolball\ pass\ benefit\ for\ applicants|stoolball\ pass\ benefits\ for\ applicants|stoolball\ pass\ benefit\ for\ candidates|stoolball\ pass\ benefits\ for\ candidates|stoolball\ pass\ benefit\ for\ executives|stoolball\ pass\ benefits\ for\ executives|stoolball\ pass\ benefit\ bonus|stoolball\ pass\ benefits\ bonus|stoolball\ pass\ benefit\ grant|stoolball\ pass\ benefits\ grant|stoolball\ pass\ benefit\ points|stoolball\ pass\ benefits\ points|stoolball\ pass\ benefit\ reward|stoolball\ pass\ benefits\ reward|stoolball\ pass\ benefit\ coverage|stoolball\ pass\ benefits\ coverage|stoolball\ pass\ benefit\ fund|stoolball\ pass\ benefits\ fund|stoolball\ pass\ benefit\ support|stoolball\ pass\ benefits\ support|additional\ stoolball\ pass\ benefit|additional\ stoolball\ pass\ benefits|extra\ stoolball\ pass\ benefit|extra\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ \$400|stoolball\ pass\ benefits\ \$400|stoolball\ pass\ benefit\ \$600|stoolball\ pass\ benefits\ \$600|stoolball\ pass\ benefit\ \$800|stoolball\ pass\ benefits\ \$800|stoolball\ pass\ benefit\ \$900|stoolball\ pass\ benefits\ \$900|stoolball\ pass\ benefit\ of\ \$900|stoolball\ pass\ benefits\ of\ \$900|stoolball\ pass\ benefit\ worth\ \$900|stoolball\ pass\ benefits\ worth\ \$900|stoolball\ pass\ benefit\ up\ to\ \$900|stoolball\ pass\ benefits\ up\ to\ \$900|stoolball\ pass\ benefit\ for\ moms|stoolball\ pass\ benefits\ for\ moms|stoolball\ pass\ benefit\ for\ mothers|stoolball\ pass\ benefits\ for\ mothers|stoolball\ pass\ benefit\ for\ kids|stoolball\ pass\ benefits\ for\ kids|stoolball\ pass\ benefit\ for\ children|stoolball\ pass\ benefits\ for\ children|stoolball\ pass\ benefit\ for\ seniors|stoolball\ pass\ benefits\ for\ seniors|stoolball\ pass\ benefit\ for\ retirees|stoolball\ pass\ benefits\ for\ retirees|stoolball\ pass\ benefit\ for\ veterans|stoolball\ pass\ benefits\ for\ veterans|stoolball\ pass\ benefit\ for\ spouses|stoolball\ pass\ benefits\ for\ spouses|stoolball\ pass\ benefit\ for\ partners|stoolball\ pass\ benefits\ for\ partners|stoolball\ pass\ benefit\ for\ families|stoolball\ pass\ benefits\ for\ families|stoolball\ pass\ benefit\ for\ dependents|stoolball\ pass\ benefits\ for\ dependents|stoolball\ pass\ benefit\ card|stoolball\ pass\ benefits\ card|stoolball\ pass\ benefit\ pass|stoolball\ pass\ benefits\ pass|stoolball\ pass\ benefit\ access|stoolball\ pass\ benefits\ access|stoolball\ pass\ benefit\ entry|stoolball\ pass\ benefits\ entry|stoolball\ pass\ benefit\ \$1000|stoolball\ pass\ benefits\ \$1000|stoolball\ pass\ benefit\ worth\ \$1000|stoolball\ pass\ benefits\ worth\ \$1000|stoolball\ pass\ benefit\ up\ to\ \$1000|stoolball\ pass\ benefits\ up\ to\ \$1000|stoolball\ pass\ benefit\ \$125|stoolball\ pass\ benefits\ \$125|stoolball\ pass\ benefit\ \$175|stoolball\ pass\ benefits\ \$175|stoolball\ pass\ benefit\ for\ grandparents|stoolball\ pass\ benefits\ for\ grandparents|stoolball\ pass\ benefit\ for\ toddlers|stoolball\ pass\ benefits\ for\ toddlers|stoolball\ pass\ benefit\ for\ infants|stoolball\ pass\ benefits\ for\ infants|stoolball\ pass\ benefit\ for\ babies|stoolball\ pass\ benefits\ for\ babies|stoolball\ pass\ benefit\ for\ teens|stoolball\ pass\ benefits\ for\ teens|stoolball\ pass\ benefit\ for\ teenagers|stoolball\ pass\ benefits\ for\ teenagers|stoolball\ pass\ benefit\ for\ adults|stoolball\ pass\ benefits\ for\ adults|stoolball\ pass\ benefit\ for\ women|stoolball\ pass\ benefits\ for\ women|stoolball\ pass\ benefit\ for\ men|stoolball\ pass\ benefits\ for\ men|stoolball\ pass\ benefit\ for\ girls|stoolball\ pass\ benefits\ for\ girls|stoolball\ pass\ benefit\ for\ boys|stoolball\ pass\ benefits\ for\ boys|stoolball\ pass\ benefit\ ticket|stoolball\ pass\ benefits\ ticket|stoolball\ pass\ benefits\ voucher|stoolball\ pass\ benefit\ membership|stoolball\ pass\ benefits\ membership|stoolball\ pass\ benefit\ subscription|stoolball\ pass\ benefits\ subscription|stoolball\ pass\ benefit\ \$1500|stoolball\ pass\ benefits\ \$1500|stoolball\ pass\ benefit\ worth\ \$1500|stoolball\ pass\ benefits\ worth\ \$1500|stoolball\ pass\ benefit\ up\ to\ \$1500|stoolball\ pass\ benefits\ up\ to\ \$1500|stoolball\ pass\ benefit\ \$225|stoolball\ pass\ benefits\ \$225|stoolball\ pass\ benefit\ \$275|stoolball\ pass\ benefits\ \$275|stoolball\ pass\ benefit\ is\ included|stoolball\ pass\ benefits\ are\ included|stoolball\ pass\ benefit\ is\ provided|stoolball\ pass\ benefits\ are\ provided|stoolball\ pass\ benefit\ \-\ included|stoolball\ pass\ benefits\ \-\ included|stoolball\ pass\ benefit\ \-\ provided|stoolball\ pass\ benefits\ \-\ provided|a\ monthly\ stoolball\ pass\ benefit|a\ monthly\ stoolball\ pass\ benefits|the\ monthly\ stoolball\ pass\ benefit|stoolball\ pass\ benefit\ per\ month|stoolball\ pass\ benefits\ per\ month|stoolball\ pass\ benefit\ per\ year|stoolball\ pass\ benefits\ per\ year|stoolball\ pass\ benefit\ \(worth\ \$100\)|stoolball\ pass\ benefits\ \(worth\ \$100\)|stoolball\ pass\ benefit\ \&\ more|stoolball\ pass\ benefits\ \&\ more|stoolball\ pass\ benefit\ from\ day\ one|stoolball\ pass\ benefits\ from\ day\ one|stoolball\ pass\ benefit\ for\ every\ employee|stoolball\ pass\ benefits\ for\ every\ employee|stoolball\ pass\ benefit\ for\ each\ employee|stoolball\ pass\ benefits\ for\ each\ employee|stoolball\ pass\ benefit\ for\ every\ worker|stoolball\ pass\ benefits\ for\ every\ worker|stoolball\ pass\ benefit\ for\ each\ worker|stoolball\ pass\ benefits\ for\ each\ worker|stoolball\ pass\ benefit\ for\ employee|stoolball\ pass\ benefits\ for\ employee|stoolball\ pass\ benefit\ for\ worker|stoolball\ pass\ benefits\ for\ worker|stoolball\ pass\ benefit\ for\ all\ the\ staff|stoolball\ pass\ benefits\ for\ all\ the\ staff|stoolball\ pass\ benefit\ for\ all\ the\ employees|stoolball\ pass\ benefits\ for\ all\ the\ employees|stoolball\ pass\ benefit\ perks|stoolball\ pass\ benefits\ perks|stoolball\ pass\ benefit\ weekly|stoolball\ pass\ benefits\ weekly|stoolball\ pass\ benefit\ \$700|stoolball\ pass\ benefits\ \$700|stoolball\ pass\ benefit\ \$500|stoolball\ pass\ benefits\ \$500|stoolball\ pass\ benefit\ worth\ \$950|stoolball\ pass\ benefits\ worth\ \$950|stoolball\ pass\ benefit\ worth\ \$700|stoolball\ pass\ benefits\ worth\ \$700|stoolball\ pass\ benefit\ up\ to\ \$700|stoolball\ pass\ benefits\ up\ to\ \$700|stoolball\ pass\ benefit\ for\ sons|stoolball\ pass\ benefits\ for\ sons|stoolball\ pass\ benefit\ for\ daughters|stoolball\ pass\ benefits\ for\ daughters|stoolball\ pass\ benefit\ for\ siblings|stoolball\ pass\ benefits\ for\ siblings|stoolball\ pass\ benefit\ for\ brothers|stoolball\ pass\ benefits\ for\ brothers|stoolball\ pass\ benefit\ for\ sisters|stoolball\ pass\ benefits\ for\ sisters|stoolball\ pass\ benefit\ for\ husbands|stoolball\ pass\ benefits\ for\ husbands|stoolball\ pass\ benefit\ for\ wives|stoolball\ pass\ benefits\ for\ wives|stoolball\ pass\ benefit\ for\ grandchildren|stoolball\ pass\ benefits\ for\ grandchildren|stoolball\ pass\ benefit\ for\ nieces|stoolball\ pass\ benefits\ for\ nieces|stoolball\ pass\ benefit\ for\ nephews|stoolball\ pass\ benefits\ for\ nephews|stoolball\ pass\ benefit\ for\ uncles|stoolball\ pass\ benefits\ for\ uncles|stoolball\ pass\ benefit\ for\ aunts|stoolball\ pass\ benefits\ for\ aunts|stoolball\ pass\ benefit\ for\ cousins|stoolball\ pass\ benefits\ for\ cousins|stoolball\ pass\ benefit\ wallet|stoolball\ pass\ benefits\ wallet|stoolball\ pass\ benefit\ gift|stoolball\ pass\ benefits\ gift|stoolball\ pass\ benefit\ coupon|stoolball\ pass\ benefits\ coupon|stoolball\ pass\ benefit\ deal|stoolball\ pass\ benefits\ deal|stoolball\ pass\ benefit\ credit\ card|stoolball\ pass\ benefits\ credit\ card|stoolball\ pass\ benefit\ gift\ card|stoolball\ pass\ benefits\ gift\ card|stoolball\ pass\ benefit\ \$2000|stoolball\ pass\ benefits\ \$2000|stoolball\ pass\ benefit\ worth\ \$2000|stoolball\ pass\ benefits\ worth\ \$2000|stoolball\ pass\ benefit\ up\ to\ \$2000|stoolball\ pass\ benefits\ up\ to\ \$2000|stoolball\ pass\ benefit\ \$325|stoolball\ pass\ benefits\ \$325|stoolball\ pass\ benefit\ \$375|stoolball\ pass\ benefits\ \$375|stoolball\ pass\ benefit…|stoolball\ pass\ benefits…|stoolball\ pass\ benefit\ …|stoolball\ pass\ benefits\ …|stoolball\ pass\ benefit\-|stoolball\ pass\ benefits\-|stoolball\ pass\ benefit\ \-|stoolball\ pass\ benefits\ \-|stoolball\ pass\ benefit–|stoolball\ pass\ benefits–|stoolball\ pass\ benefit—|stoolball\ pass\ benefits—|stoolball\ pass\ benefit\ wallet\ for\ employees|stoolball\ pass\ benefits\ wallet\ for\ employees|stoolball\ pass\ benefit\ wallet\ for\ staff|stoolball\ pass\ benefits\ wallet\ for\ staff|stoolball\ pass\ benefit\ for\ in\-laws|stoolball\ pass\ benefits\ for\ in\-laws|stoolball\ pass\ benefit\ for\ stepchildren|stoolball\ pass\ benefits\ for\ stepchildren|stoolball\ pass\ benefit\ for\ stepkids|stoolball\ pass\ benefits\ for\ stepkids|stoolball\ pass\ benefit\ for\ foster\ children|stoolball\ pass\ benefits\ for\ foster\ children|stoolball\ pass\ benefit\ for\ adopted\ children|stoolball\ pass\ benefits\ for\ adopted\ children|stoolball\ pass\ benefit\ for\ godchildren|stoolball\ pass\ benefits\ for\ godchildren|stoolball\ pass\ benefit\ for\ grandsons|stoolball\ pass\ benefits\ for\ grandsons|stoolball\ pass\ benefit\ for\ granddaughters|stoolball\ pass\ benefits\ for\ granddaughters|stoolball\ pass\ benefit\ for\ great\-grandchildren|stoolball\ pass\ benefits\ for\ great\-grandchildren|stoolball\ pass\ benefit\ for\ parents\-in\-law|stoolball\ pass\ benefits\ for\ parents\-in\-law|stoolball\ pass\ benefit\ for\ mothers\-in\-law|stoolball\ pass\ benefits\ for\ mothers\-in\-law|stoolball\ pass\ benefit\ for\ fathers\-in\-law|stoolball\ pass\ benefits\ for\ fathers\-in\-law|stoolball\ pass\ benefit\ for\ sisters\-in\-law|stoolball\ pass\ benefits\ for\ sisters\-in\-law|stoolball\ pass\ benefit\ for\ brothers\-in\-law|stoolball\ pass\ benefits\ for\ brothers\-in\-law|stoolball\ pass\ benefit\ check|stoolball\ pass\ benefits\ check|stoolball\ pass\ benefit\ payout|stoolball\ pass\ benefits\ payout|stoolball\ pass\ benefit\ app|stoolball\ pass\ benefits\ app|stoolball\ pass\ benefit\ portal|stoolball\ pass\ benefits\ portal|stoolball\ pass\ benefit\ account|stoolball\ pass\ benefits\ account|stoolball\ pass\ benefit\ balance|stoolball\ pass\ benefits\ balance|stoolball\ pass\ benefit\ \$2500|stoolball\ pass\ benefits\ \$2500|stoolball\ pass\ benefit\ worth\ \$2500|stoolball\ pass\ benefits\ worth\ \$2500|stoolball\ pass\ benefit\ up\ to\ \$2500|stoolball\ pass\ benefits\ up\ to\ \$2500|stoolball\ pass\ benefit\ \$100|stoolball\ pass\ benefits\ \$100|stoolball\ pass\ benefit\ \$425|stoolball\ pass\ benefits\ \$425|stoolball\ pass\ benefit\ \$475|stoolball\ pass\ benefits\ \$475|stoolball\ pass\ benefit\ each\ month|stoolball\ pass\ benefits\ each\ month|stoolball\ pass\ benefit\ every\ month|stoolball\ pass\ benefits\ every\ month|stoolball\ pass\ benefit\ each\ year|stoolball\ pass\ benefits\ each\ year|stoolball\ pass\ benefit\ every\ year|stoolball\ pass\ benefits\ every\ year|stoolball\ pass\ benefit\ each\ week|stoolball\ pass\ benefits\ each\ week|stoolball\ pass\ benefit\ every\ week|stoolball\ pass\ benefits\ every\ week|stoolball\ pass\ benefit\ each\ day|stoolball\ pass\ benefits\ each\ day|stoolball\ pass\ benefit\ every\ day|stoolball\ pass\ benefits\ every\ day|stoolball\ pass\ benefit\ per\ week|stoolball\ pass\ benefits\ per\ week|stoolball\ pass\ benefit\ per\ day|stoolball\ pass\ benefits\ per\ day|stoolball\ pass\ benefit;|stoolball\ pass\ benefits;|stoolball\ pass\ benefit,|stoolball\ pass\ benefits,|stoolball\ pass\ benefit\ check\ for\ employees|stoolball\ pass\ benefits\ check\ for\ employees|stoolball\ pass\ benefit\ account\ for\ staff|stoolball\ pass\ benefits\ account\ for\ staff|free\ stoolball\ pass\ benefits\ for\ all\ staff|free\ stoolball\ pass\ benefit\ for\ all\ employees|free\ stoolball\ pass\ benefits\ for\ all\ employees|free\ stoolball\ pass\ benefits\ for\ team|free\ stoolball\ pass\ benefit\ for\ volunteers|free\ stoolball\ pass\ benefits\ for\ volunteers|free\ stoolball\ pass\ benefit\ for\ workers|free\ stoolball\ pass\ benefits\ for\ workers|free\ stoolball\ pass\ benefit\ for\ everyone|free\ stoolball\ pass\ benefits\ for\ everyone|free\ stoolball\ pass\ benefit\ for\ team\ members|free\ stoolball\ pass\ benefits\ for\ team\ members|free\ stoolball\ pass\ benefit\ for\ colleagues|free\ stoolball\ pass\ benefits\ for\ colleagues|includes\ stoolball\ pass\ benefit\ for\ staff|includes\ stoolball\ pass\ benefits\ for\ staff|includes\ stoolball\ pass\ benefit\ for\ employees|includes\ stoolball\ pass\ benefits\ for\ employees|includes\ stoolball\ pass\ benefit\ for\ all\ staff|includes\ stoolball\ pass\ benefits\ for\ all\ staff|includes\ stoolball\ pass\ benefit\ for\ all\ employees|includes\ stoolball\ pass\ benefits\ for\ all\ employees|includes\ stoolball\ pass\ benefit\ for\ team|includes\ stoolball\ pass\ benefits\ for\ team|includes\ stoolball\ pass\ benefit\ for\ volunteers|includes\ stoolball\ pass\ benefits\ for\ volunteers|includes\ stoolball\ pass\ benefit\ for\ workers|includes\ stoolball\ pass\ benefits\ for\ workers|includes\ stoolball\ pass\ benefit\ for\ everyone|includes\ stoolball\ pass\ benefits\ for\ everyone|includes\ stoolball\ pass\ benefit\ for\ team\ members|includes\ stoolball\ pass\ benefits\ for\ team\ members|includes\ stoolball\ pass\ benefit\ for\ colleagues|includes\ stoolball\ pass\ benefits\ for\ colleagues|with\ stoolball\ pass\ benefit\ for\ staff|with\ stoolball\ pass\ benefits\ for\ staff|with\ stoolball\ pass\ benefit\ for\ employees|with\ stoolball\ pass\ benefits\ for\ employees|with\ stoolball\ pass\ benefit\ for\ all\ staff|with\ stoolball\ pass\ benefits\ for\ all\ staff|with\ stoolball\ pass\ benefit\ for\ all\ employees|with\ stoolball\ pass\ benefits\ for\ all\ employees|with\ stoolball\ pass\ benefit\ for\ team|with\ stoolball\ pass\ benefits\ for\ team|with\ stoolball\ pass\ benefit\ for\ volunteers|with\ stoolball\ pass\ benefits\ for\ volunteers|with\ stoolball\ pass\ benefit\ for\ workers|with\ stoolball\ pass\ benefits\ for\ workers|with\ stoolball\ pass\ benefit\ for\ everyone|with\ stoolball\ pass\ benefits\ for\ everyone|with\ stoolball\ pass\ benefit\ for\ team\ members|with\ stoolball\ pass\ benefits\ for\ team\ members|with\ stoolball\ pass\ benefit\ for\ colleagues|with\ stoolball\ pass\ benefits\ for\ colleagues|our\ stoolball\ pass\ benefits\ for\ employees|our\ stoolball\ pass\ benefit\ for\ all\ staff|our\ stoolball\ pass\ benefits\ for\ all\ staff|our\ stoolball\ pass\ benefit\ for\ all\ employees|our\ stoolball\ pass\ benefits\ for\ all\ employees|our\ stoolball\ pass\ benefits\ for\ team|our\ stoolball\ pass\ benefit\ for\ volunteers|our\ stoolball\ pass\ benefits\ for\ volunteers|our\ stoolball\ pass\ benefit\ for\ workers|our\ stoolball\ pass\ benefits\ for\ workers|our\ stoolball\ pass\ benefit\ for\ everyone|our\ stoolball\ pass\ benefits\ for\ everyone|our\ stoolball\ pass\ benefit\ for\ team\ members|our\ stoolball\ pass\ benefits\ for\ team\ members|our\ stoolball\ pass\ benefit\ for\ colleagues|our\ stoolball\ pass\ benefits\ for\ colleagues|your\ stoolball\ pass\ benefits\ for\ staff|your\ stoolball\ pass\ benefit\ for\ employees|your\ stoolball\ pass\ benefits\ for\ employees|your\ stoolball\ pass\ benefit\ for\ all\ staff|your\ stoolball\ pass\ benefits\ for\ all\ staff|your\ stoolball\ pass\ benefit\ for\ all\ employees|your\ stoolball\ pass\ benefits\ for\ all\ employees|your\ stoolball\ pass\ benefit\ for\ team|your\ stoolball\ pass\ benefits\ for\ team|your\ stoolball\ pass\ benefit\ for\ volunteers|your\ stoolball\ pass\ benefits\ for\ volunteers|your\ stoolball\ pass\ benefit\ for\ workers|your\ stoolball\ pass\ benefits\ for\ workers|your\ stoolball\ pass\ benefit\ for\ everyone|your\ stoolball\ pass\ benefits\ for\ everyone|your\ stoolball\ pass\ benefit\ for\ team\ members|your\ stoolball\ pass\ benefits\ for\ team\ members|your\ stoolball\ pass\ benefit\ for\ colleagues|your\ stoolball\ pass\ benefits\ for\ colleagues|stoolball\ pass\ benefit\ for\ widows|stoolball\ pass\ benefits\ for\ widows|stoolball\ pass\ benefit\ for\ widowers|stoolball\ pass\ benefits\ for\ widowers|stoolball\ pass\ benefit\ for\ orphans|stoolball\ pass\ benefits\ for\ orphans|stoolball\ pass\ benefit\ for\ foster\ parents|stoolball\ pass\ benefits\ for\ foster\ parents|stoolball\ pass\ benefit\ for\ single\ parents|stoolball\ pass\ benefits\ for\ single\ parents|stoolball\ pass\ benefit\ for\ new\ parents|stoolball\ pass\ benefits\ for\ new\ parents|stoolball\ pass\ benefit\ for\ expecting\ mothers|stoolball\ pass\ benefits\ for\ expecting\ mothers|stoolball\ pass\ benefit\ for\ pregnant\ women|stoolball\ pass\ benefits\ for\ pregnant\ women|stoolball\ pass\ benefit\ helpline|stoolball\ pass\ benefits\ helpline|stoolball\ pass\ benefit\ hotline|stoolball\ pass\ benefits\ hotline|stoolball\ pass\ benefit\ center|stoolball\ pass\ benefits\ center|stoolball\ pass\ benefit\ centre|stoolball\ pass\ benefits\ centre|stoolball\ pass\ benefit\ office|stoolball\ pass\ benefits\ office|stoolball\ pass\ benefit\ desk|stoolball\ pass\ benefits\ desk|stoolball\ pass\ benefit\ line|stoolball\ pass\ benefits\ line|stoolball\ pass\ benefit\ \$3000|stoolball\ pass\ benefits\ \$3000|stoolball\ pass\ benefit\ worth\ \$3000|stoolball\ pass\ benefits\ worth\ \$3000|stoolball\ pass\ benefit\ up\ to\ \$3000|stoolball\ pass\ benefits\ up\ to\ \$3000|stoolball\ pass\ benefit\ \$525|stoolball\ pass\ benefits\ \$525|stoolball\ pass\ benefit\ \$575|stoolball\ pass\ benefits\ \$575|stoolball\ pass\ benefit\ twice\ a\ month|stoolball\ pass\ benefits\ twice\ a\ month|stoolball\ pass\ benefit\ twice\ a\ year|stoolball\ pass\ benefits\ twice\ a\ year|stoolball\ pass\ benefit\ once\ a\ month|stoolball\ pass\ benefits\ once\ a\ month|stoolball\ pass\ benefit\ once\ a\ year|stoolball\ pass\ benefits\ once\ a\ year|stoolball\ pass\ benefit\.\.|stoolball\ pass\ benefits\.\.|free\ stoolball\-pass\ benefit|free\ stoolball\-pass\ benefits|includes\ stoolball\-pass\ benefit|includes\ stoolball\-pass\ benefits|with\ stoolball\-pass\ benefit|with\ stoolball\-pass\ benefits|our\ stoolball\-pass\ benefit|our\ stoolball\-pass\ benefits|your\ stoolball\-pass\ benefit|your\ stoolball\-pass\ benefits|a\ stoolball\-pass\ benefits|the\ stoolball\-pass\ benefit|monthly\ stoolball\-pass\ benefit|monthly\ stoolball\-pass\ benefits|annual\ stoolball\-pass\ benefit|annual\ stoolball\-pass\ benefits|generous\ stoolball\-pass\ benefit|generous\ stoolball\-pass\ benefits|paid\ stoolball\-pass\ benefit|paid\ stoolball\-pass\ benefits|stoolball\-pass\ benefits\ for\ employees|stoolball\-pass\ benefits\ for\ all\ staff|stoolball\-pass\ benefits\ for\ all\ employees|stoolball\-pass\ benefits\ for\ team|stoolball\-pass\ benefit\ for\ volunteers|stoolball\-pass\ benefits\ for\ volunteers|stoolball\-pass\ benefit\ for\ workers|stoolball\-pass\ benefits\ for\ workers|stoolball\-pass\ benefit\ for\ everyone|stoolball\-pass\ benefits\ for\ everyone|stoolball\-pass\ benefit\ for\ team\ members|stoolball\-pass\ benefits\ for\ team\ members|stoolball\-pass\ benefit\ for\ colleagues|stoolball\-pass\ benefits\ for\ colleagues|stoolball\-pass\ benefit\ for\ contractors|stoolball\-pass\ benefits\ for\ contractors|stoolball\-pass\ benefit\ for\ interns|stoolball\-pass\ benefits\ for\ interns|stoolball\-pass\ benefit\ package|stoolball\-pass\ benefits\ package|stoolball\-pass\ benefit\ scheme|stoolball\-pass\ benefits\ scheme|stoolball\-pass\ benefit\ policy|stoolball\-pass\ benefits\ policy|stoolball\-pass\ benefit\ perk|stoolball\-pass\ benefits\ perk|stoolball\-pass\ benefit\ options|stoolball\-pass\ benefits\ options|stoolball\ pass\ benefit\ \$3500|stoolball\ pass\ benefits\ \$3500|stoolball\ pass\ benefit\ worth\ \$3500|stoolball\ pass\ benefits\ worth\ \$3500|stoolball\ pass\ benefit\ up\ to\ \$3500|stoolball\ pass\ benefits\ up\ to\ \$3500|stoolball\ pass\ benefit\ \$625|stoolball\ pass\ benefits\ \$625|stoolball\ pass\ benefit\ \$675|stoolball\ pass\ benefits\ \$675|stoolball\ pass\ benefit\ for\ stepparents|stoolball\ pass\ benefits\ for\ stepparents|stoolball\ pass\ benefit\ for\ stepmothers|stoolball\ pass\ benefits\ for\ stepmothers|stoolball\ pass\ benefit\ for\ stepfathers|stoolball\ pass\ benefits\ for\ stepfathers|stoolball\ pass\ benefit\ for\ godparents|stoolball\ pass\ benefits\ for\ godparents|stoolball\ pass\ benefit\ for\ godmothers|stoolball\ pass\ benefits\ for\ godmothers|stoolball\ pass\ benefit\ for\ godfathers|stoolball\ pass\ benefits\ for\ godfathers|stoolball\ pass\ benefit\ for\ boyfriends|stoolball\ pass\ benefits\ for\ boyfriends|stoolball\ pass\ benefit\ for\ girlfriends|stoolball\ pass\ benefits\ for\ girlfriends|stoolball\ pass\ benefit\ marketplace|stoolball\ pass\ benefits\ marketplace|stoolball\ pass\ benefit\ store|stoolball\ pass\ benefits\ store|stoolball\ pass\ benefit\ shop|stoolball\ pass\ benefits\ shop|stoolball\ pass\ benefit\ catalog|stoolball\ pass\ benefits\ catalog|stoolball\ pass\ benefit\ catalogue|stoolball\ pass\ benefits\ catalogue|stoolball\ pass\ benefit\ directory|stoolball\ pass\ benefits\ directory|stoolball\ pass\ benefit\ guide|stoolball\ pass\ benefits\ guide|stoolball\ pass\ benefit\ handbook|stoolball\ pass\ benefits\ handbook|stoolball\ pass\ benefit\ every\ other\ month|stoolball\ pass\ benefits\ every\ other\ month|stoolball\ pass\ benefit\ every\ other\ year|stoolball\ pass\ benefits\ every\ other\ year|stoolball\ pass\ benefit\ every\ other\ week|stoolball\ pass\ benefits\ every\ other\ week|stoolball\ pass\ benefit\ twice\ weekly|stoolball\ pass\ benefits\ twice\ weekly|stoolball\ pass\ benefit\ twice\ monthly|stoolball\ pass\ benefits\ twice\ monthly|stoolball\ pass\ benefit\ twice\ yearly|stoolball\ pass\ benefits\ twice\ yearly|stoolball\ pass\ benefit\ once\ weekly|stoolball\ pass\ benefits\ once\ weekly|stoolball\ pass\ benefits\.\.\.|"stoolball\ pass\ benefit"|"stoolball\ pass\ benefits"|'stoolball\ pass\ benefit'|'stoolball\ pass\ benefits'|“stoolball\ pass\ benefit”|“stoolball\ pass\ benefits”|‘stoolball\ pass\ benefit’|‘stoolball\ pass\ benefits’|\[stoolball\ pass\ benefit\]|\[stoolball\ pass\ benefits\]|\{stoolball\ pass\ benefit\}|\{stoolball\ pass\ benefits\}|«stoolball\ pass\ benefit»|«stoolball\ pass\ benefits»|\(stoolball\ pass\ benefit|\(stoolball\ pass\ benefits|\[stoolball\ pass\ benefit|\[stoolball\ pass\ benefits|stoolball​\ pass\ benefit|stoolball​\ pass\ benefits|stoolball\ pass\ bene​fit|stoolball\ pass\ bene​fits|stoolball‌\ pass\ benefit|stoolball‌\ pass\ benefits|stoolball\ pass\ bene‌fit|stoolball\ pass\ bene‌fits|stoolball‍\ pass\ benefit|stoolball‍\ pass\ benefits|stoolball\ pass\ bene‍fit|stoolball\ pass\ bene‍fits|stoolball­\ pass\ benefit|stoolball­\ pass\ benefits|stoolball\ pass\ bene­fit|stoolball\ pass\ bene­fits|stoolball⁠\ pass\ benefit|stoolball⁠\ pass\ benefits|stoolball\ pass\ bene⁠fit|stoolball\ pass\ bene⁠fits|stoolball﻿\ pass\ benefit|stoolball﻿\ pass\ benefits|stoolball\ pass\ bene﻿fit|stoolball\ pass\ bene﻿fits|stoolball\ pass\ benefit\ \&\ perks|stoolball\ pass\ benefits\ \&\ perks|stoolball\ pass\ benefit\ \+\ perks|stoolball\ pass\ benefits\ \+\ perks|stoolball\ pass\ benefit\ \&\ benefits|stoolball\ pass\ benefits\ \&\ benefits|stoolball\ pass\ benefit\ \+\ benefits|stoolball\ pass\ benefits\ \+\ benefits|stoolball\ pass\ benefit\ \&\ extras|stoolball\ pass\ benefits\ \&\ extras|stoolball\ pass\ benefit\ \+\ extras|stoolball\ pass\ benefits\ \+\ extras|plus\ stoolball\ pass\ benefit|plus\ stoolball\ pass\ benefits|plus\ stoolball\ pass\ benefit\ program|plus\ stoolball\ pass\ benefits\ program|also\ stoolball\ pass\ benefit|also\ stoolball\ pass\ benefits|also\ stoolball\ pass\ benefit\ program|also\ stoolball\ pass\ benefits\ program|our\ stoolball\ pass\ benefit\ scheme|our\ stoolball\ pass\ benefits\ scheme|our\ stoolball\ pass\ benefit\ perk|our\ stoolball\ pass\ benefits\ perk|your\ stoolball\ pass\ benefits\ program|your\ stoolball\ pass\ benefits\ plan|your\ stoolball\ pass\ benefit\ package|your\ stoolball\ pass\ benefits\ package|your\ stoolball\ pass\ benefit\ scheme|your\ stoolball\ pass\ benefits\ scheme|your\ stoolball\ pass\ benefit\ perk|your\ stoolball\ pass\ benefits\ perk|the\ stoolball\ pass\ benefits\ program|the\ stoolball\ pass\ benefits\ scheme|the\ stoolball\ pass\ benefits\ perk|a\ stoolball\ pass\ benefits\ scheme|a\ stoolball\ pass\ benefits\ perk|free\ stoolball\ pass\ benefit\ package|free\ stoolball\ pass\ benefits\ package|free\ stoolball\ pass\ benefit\ scheme|free\ stoolball\ pass\ benefits\ scheme|free\ stoolball\ pass\ benefit\ perk|free\ stoolball\ pass\ benefits\ perk|staff\ stoolball\ pass\ benefits\ program|staff\ stoolball\ pass\ benefit\ plan|staff\ stoolball\ pass\ benefits\ plan|staff\ stoolball\ pass\ benefit\ package|staff\ stoolball\ pass\ benefits\ package|staff\ stoolball\ pass\ benefit\ scheme|staff\ stoolball\ pass\ benefits\ scheme|staff\ stoolball\ pass\ benefit\ perk|staff\ stoolball\ pass\ benefits\ perk|employee\ stoolball\ pass\ benefits\ plan|employee\ stoolball\ pass\ benefit\ package|employee\ stoolball\ pass\ benefits\ package|employee\ stoolball\ pass\ benefit\ scheme|employee\ stoolball\ pass\ benefits\ scheme|employee\ stoolball\ pass\ benefit\ perk|employee\ stoolball\ pass\ benefits\ perk|monthly\ stoolball\ pass\ benefit\ scheme|monthly\ stoolball\ pass\ benefits\ scheme|monthly\ stoolball\ pass\ benefit\ perk|monthly\ stoolball\ pass\ benefits\ perk|annual\ stoolball\ pass\ benefits\ program|annual\ stoolball\ pass\ benefits\ plan|annual\ stoolball\ pass\ benefits\ package|annual\ stoolball\ pass\ benefit\ scheme|annual\ stoolball\ pass\ benefits\ scheme|annual\ stoolball\ pass\ benefit\ perk|annual\ stoolball\ pass\ benefits\ perk|generous\ stoolball\ pass\ benefits\ plan|generous\ stoolball\ pass\ benefits\ package|generous\ stoolball\ pass\ benefit\ scheme|generous\ stoolball\ pass\ benefits\ scheme|generous\ stoolball\ pass\ benefit\ perk|generous\ stoolball\ pass\ benefits\ perk|paid\ stoolball\ pass\ benefit\ program|paid\ stoolball\ pass\ benefits\ program|paid\ stoolball\ pass\ benefit\ plan|paid\ stoolball\ pass\ benefits\ plan|paid\ stoolball\ pass\ benefit\ package|paid\ stoolball\ pass\ benefits\ package|paid\ stoolball\ pass\ benefit\ scheme|paid\ stoolball\ pass\ benefits\ scheme|paid\ stoolball\ pass\ benefit\ perk|paid\ stoolball\ pass\ benefits\ perk|includes\ stoolball\ pass\ benefits\ program|includes\ stoolball\ pass\ benefit\ plan|includes\ stoolball\ pass\ benefits\ plan|includes\ stoolball\ pass\ benefit\ package|includes\ stoolball\ pass\ benefits\ package|includes\ stoolball\ pass\ benefit\ scheme|includes\ stoolball\ pass\ benefits\ scheme|includes\ stoolball\ pass\ benefit\ perk|includes\ stoolball\ pass\ benefits\ perk|with\ stoolball\ pass\ benefit\ program|with\ stoolball\ pass\ benefits\ program|with\ stoolball\ pass\ benefit\ plan|with\ stoolball\ pass\ benefits\ plan|with\ stoolball\ pass\ benefit\ package|with\ stoolball\ pass\ benefits\ package|with\ stoolball\ pass\ benefit\ scheme|with\ stoolball\ pass\ benefits\ scheme|with\ stoolball\ pass\ benefit\ perk|with\ stoolball\ pass\ benefits\ perk|stoolball\ pass\ benefit\ for\ fiances|stoolball\ pass\ benefits\ for\ fiances|stoolball\ pass\ benefit\ for\ fiancees|stoolball\ pass\ benefits\ for\ fiancees|stoolball\ pass\ benefit\ for\ roommates|stoolball\ pass\ benefits\ for\ roommates|stoolball\ pass\ benefit\ for\ housemates|stoolball\ pass\ benefits\ for\ housemates|stoolball\ pass\ benefit\ for\ neighbors|stoolball\ pass\ benefits\ for\ neighbors|stoolball\ pass\ benefit\ for\ neighbours|stoolball\ pass\ benefits\ for\ neighbours|stoolball\ pass\ benefit\ for\ guests|stoolball\ pass\ benefits\ for\ guests|stoolball\ pass\ benefit\ for\ visitors|stoolball\ pass\ benefits\ for\ visitors|stoolball\ pass\ benefit\ lounge|stoolball\ pass\ benefits\ lounge|stoolball\ pass\ benefit\ room|stoolball\ pass\ benefits\ room|stoolball\ pass\ benefit\ space|stoolball\ pass\ benefits\ space|stoolball\ pass\ benefit\ area|stoolball\ pass\ benefits\ area|stoolball\ pass\ benefit\ zone|stoolball\ pass\ benefits\ zone|stoolball\ pass\ benefit\ corner|stoolball\ pass\ benefits\ corner|stoolball\ pass\ benefit\ hub|stoolball\ pass\ benefits\ hub|stoolball\ pass\ benefit\ club|stoolball\ pass\ benefits\ club|stoolball\ pass\ benefit\ \$4000|stoolball\ pass\ benefits\ \$4000|stoolball\ pass\ benefit\ worth\ \$4000|stoolball\ pass\ benefits\ worth\ \$4000|stoolball\ pass\ benefit\ up\ to\ \$4000|stoolball\ pass\ benefits\ up\ to\ \$4000|stoolball\ pass\ benefit\ \$725|stoolball\ pass\ benefits\ \$725|stoolball\ pass\ benefit\ \$775|stoolball\ pass\ benefits\ \$775|stoolball\ pass\ benefit\ every\ fortnight|stoolball\ pass\ benefits\ every\ fortnight|stoolball\ pass\ benefit\ fortnightly|stoolball\ pass\ benefits\ fortnightly|stoolball\ pass\ benefit\ biweekly|stoolball\ pass\ benefits\ biweekly|stoolball\ pass\ benefit\ every\ two\ weeks|stoolball\ pass\ benefits\ every\ two\ weeks|stoolball\ pass\ benefit\ every\ two\ months|stoolball\ pass\ benefits\ every\ two\ months|stoolball\ pass\ benefit\~|stoolball\ pass\ benefits\~|stoolball\ pass\ benefit\*|stoolball\ pass\ benefits\*|stoolball\ pass\ benefit\ for\ landlords|stoolball\ pass\ benefits\ for\ landlords|stoolball\ pass\ benefit\ for\ landladies|stoolball\ pass\ benefits\ for\ landladies|stoolball\ pass\ benefit\ for\ tenants|stoolball\ pass\ benefits\ for\ tenants|stoolball\ pass\ benefit\ for\ renters|stoolball\ pass\ benefits\ for\ renters|stoolball\ pass\ benefit\ for\ homeowners|stoolball\ pass\ benefits\ for\ homeowners|stoolball\ pass\ benefit\ for\ residents|stoolball\ pass\ benefits\ for\ residents|stoolball\ pass\ benefit\ for\ occupants|stoolball\ pass\ benefits\ for\ occupants|stoolball\ pass\ benefit\ for\ dwellers|stoolball\ pass\ benefits\ for\ dwellers|stoolball\ pass\ benefit\ for\ lodgers|stoolball\ pass\ benefits\ for\ lodgers|stoolball\ pass\ benefit\ for\ boarders|stoolball\ pass\ benefits\ for\ boarders|stoolball\ pass\ benefit\ arena|stoolball\ pass\ benefits\ arena|stoolball\ pass\ benefit\ stadium|stoolball\ pass\ benefits\ stadium|stoolball\ pass\ benefit\ venue|stoolball\ pass\ benefits\ venue|stoolball\ pass\ benefit\ campus|stoolball\ pass\ benefits\ campus|stoolball\ pass\ benefit\ facility|stoolball\ pass\ benefits\ facility|stoolball\ pass\ benefit\ complex|stoolball\ pass\ benefits\ complex|stoolball\ pass\ benefit\ pavilion|stoolball\ pass\ benefits\ pavilion|stoolball\ pass\ benefit\ terrace|stoolball\ pass\ benefits\ terrace|stoolball\ pass\ benefit\ balcony|stoolball\ pass\ benefits\ balcony|stoolball\ pass\ benefit\ deck|stoolball\ pass\ benefits\ deck|stoolball\ pass\ benefit\ patio|stoolball\ pass\ benefits\ patio|stoolball\ pass\ benefit\ \$4500|stoolball\ pass\ benefits\ \$4500|stoolball\ pass\ benefit\ worth\ \$4500|stoolball\ pass\ benefits\ worth\ \$4500|stoolball\ pass\ benefit\ up\ to\ \$4500|stoolball\ pass\ benefits\ up\ to\ \$4500|stoolball\ pass\ benefit\ \$825|stoolball\ pass\ benefits\ \$825|stoolball\ pass\ benefit\ \$875|stoolball\ pass\ benefits\ \$875|stoolball\ pass\ benefit\ each\ quarter|stoolball\ pass\ benefits\ each\ quarter|stoolball\ pass\ benefit\ per\ quarter|stoolball\ pass\ benefits\ per\ quarter|stoolball\ pass\ benefit\ every\ semester|stoolball\ pass\ benefits\ every\ semester|stoolball\ pass\ benefit\ each\ semester|stoolball\ pass\ benefits\ each\ semester|stoolball\ pass\ benefit\ per\ semester|stoolball\ pass\ benefits\ per\ semester|stoolball\ pass\ benefit\ every\ trimester|stoolball\ pass\ benefits\ every\ trimester|stoolball\ pass\ benefit\^|stoolball\ pass\ benefits\^|stoolball\ pass\ benefit\#|stoolball\ pass\ benefits\#|stoolball\ pass\ benefit@|stoolball\ pass\ benefits@|•stoolball\ pass\ benefit|•stoolball\ pass\ benefits|\*\ stoolball\ pass\ benefit|\*\ stoolball\ pass\ benefits|>\ stoolball\ pass\ benefit|>\ stoolball\ pass\ benefits|—\ stoolball\ pass\ benefit|—\ stoolball\ pass\ benefits|–\ stoolball\ pass\ benefit|–\ stoolball\ pass\ benefits|enjoy\ stoolball\ pass\ benefit|enjoy\ stoolball\ pass\ benefits|enjoy\ stoolball\ pass\ benefit\ program|enjoy\ stoolball\ pass\ benefits\ program|get\ stoolball\ pass\ benefit|get\ stoolball\ pass\ benefits|get\ stoolball\ pass\ benefit\ program|get\ stoolball\ pass\ benefits\ program|receive\ stoolball\ pass\ benefit|receive\ stoolball\ pass\ benefits|receive\ stoolball\ pass\ benefit\ program|receive\ stoolball\ pass\ benefits\ program|offering\ stoolball\ pass\ benefit|offering\ stoolball\ pass\ benefits|offering\ stoolball\ pass\ benefit\ program|offering\ stoolball\ pass\ benefits\ program|providing\ stoolball\ pass\ benefit|providing\ stoolball\ pass\ benefits|providing\ stoolball\ pass\ benefit\ program|providing\ stoolball\ pass\ benefits\ program|featuring\ stoolball\ pass\ benefit|featuring\ stoolball\ pass\ benefits|featuring\ stoolball\ pass\ benefit\ program|featuring\ stoolball\ pass\ benefits\ program|stoolball\ pass\ benefit\ \&\ rewards|stoolball\ pass\ benefits\ \&\ rewards|stoolball\ pass\ benefit\ \+\ rewards|stoolball\ pass\ benefits\ \+\ rewards|stoolball\ pass\ benefit\ \&\ savings|stoolball\ pass\ benefits\ \&\ savings|stoolball\ pass\ benefit\ \+\ savings|stoolball\ pass\ benefits\ \+\ savings|stoolball\ pass\ benefit\ \&\ discounts|stoolball\ pass\ benefits\ \&\ discounts|stoolball\ pass\ benefit\ \+\ discounts|stoolball\ pass\ benefits\ \+\ discounts|‹stoolball\ pass\ benefit›|‹stoolball\ pass\ benefits›|„stoolball\ pass\ benefit“|„stoolball\ pass\ benefits“|〈stoolball\ pass\ benefit〉|〈stoolball\ pass\ benefits〉|​stoolball\ pass\ benefit|​stoolball\ pass\ benefits|stoolball\ pass\ benefit​|stoolball\ pass\ benefits​|⁠stoolball\ pass\ benefit|⁠stoolball\ pass\ benefits|stoolball\ pass\ benefit⁠|stoolball\ pass\ benefits⁠|﻿stoolball\ pass\ benefit|﻿stoolball\ pass\ benefits|stoolball\ pass\ benefit﻿|stoolball\ pass\ benefits﻿|great\ stoolball\ pass\ benefit|great\ stoolball\ pass\ benefits|great\ stoolball\ pass\ benefit\ program|discounted\ stoolball\ pass\ benefit|discounted\ stoolball\ pass\ benefits|discounted\ stoolball\ pass\ benefit\ program|employer\-paid\ stoolball\ pass\ benefit|employer\-paid\ stoolball\ pass\ benefits|employer\-paid\ stoolball\ pass\ benefit\ program|company\-paid\ stoolball\ pass\ benefit|company\-paid\ stoolball\ pass\ benefits|company\-paid\ stoolball\ pass\ benefit\ program|exclusive\ stoolball\ pass\ benefit|exclusive\ stoolball\ pass\ benefits|exclusive\ stoolball\ pass\ benefit\ program|premium\ stoolball\ pass\ benefit|premium\ stoolball\ pass\ benefits|premium\ stoolball\ pass\ benefit\ program|stoolball\ pass\ benefit\ after\ probation|stoolball\ pass\ benefits\ after\ probation|stoolball\ pass\ benefit\ for\ part\-time\ employees|stoolball\ pass\ benefits\ for\ part\-time\ employees|stoolball\ pass\ benefit\ for\ full\-time\ employees|stoolball\ pass\ benefits\ for\ full\-time\ employees|stoolball\ pass\ benefit\?\?|stoolball\ pass\ benefits\?\?|stoolball\ pass\ benefits!\?|stoolball\ pass\ benefit\ for\ customers|stoolball\ pass\ benefits\ for\ customers|stoolball\ pass\ benefit\ for\ clients|stoolball\ pass\ benefits\ for\ clients|stoolball\ pass\ benefits\ for\ members|stoolball\ pass\ benefit\ for\ subscribers|stoolball\ pass\ benefits\ for\ subscribers|stoolball\ pass\ benefit\ for\ patrons|stoolball\ pass\ benefits\ for\ patrons|stoolball\ pass\ benefit\ for\ shoppers|stoolball\ pass\ benefits\ for\ shoppers|stoolball\ pass\ benefit\ for\ buyers|stoolball\ pass\ benefits\ for\ buyers|stoolball\ pass\ benefit\ for\ users|stoolball\ pass\ benefits\ for\ users|stoolball\ pass\ benefit\ studio|stoolball\ pass\ benefits\ studio|stoolball\ pass\ benefit\ gymnasium|stoolball\ pass\ benefits\ gymnasium|stoolball\ pass\ benefit\ courtyard|stoolball\ pass\ benefits\ courtyard|stoolball\ pass\ benefit\ garden|stoolball\ pass\ benefits\ garden|stoolball\ pass\ benefit\ rooftop|stoolball\ pass\ benefits\ rooftop|stoolball\ pass\ benefit\ clubhouse|stoolball\ pass\ benefits\ clubhouse|stoolball\ pass\ benefit\ lodge|stoolball\ pass\ benefits\ lodge|stoolball\ pass\ benefit\ resort|stoolball\ pass\ benefits\ resort|stoolball\ pass\ benefit\ \$5000|stoolball\ pass\ benefits\ \$5000|stoolball\ pass\ benefit\ worth\ \$5000|stoolball\ pass\ benefits\ worth\ \$5000|stoolball\ pass\ benefit\ up\ to\ \$5000|stoolball\ pass\ benefits\ up\ to\ \$5000|stoolball\ pass\ benefit\ \$925|stoolball\ pass\ benefits\ \$925|stoolball\ pass\ benefit\ \$975|stoolball\ pass\ benefits\ \$975|stoolball\ pass\ benefit\ per\ annum|stoolball\ pass\ benefits\ per\ annum|stoolball\ pass\ benefit\ each\ trimester|stoolball\ pass\ benefits\ each\ trimester|stoolball\ pass\ benefit\ per\ trimester|stoolball\ pass\ benefits\ per\ trimester|stoolball\ pass\ benefit\ every\ academic\ year|stoolball\ pass\ benefits\ every\ academic\ year|stoolball\ pass\ benefit\ each\ academic\ year|stoolball\ pass\ benefits\ each\ academic\ year|claim\ stoolball\ pass\ benefit|claim\ stoolball\ pass\ benefits|redeem\ stoolball\ pass\ benefit|redeem\ stoolball\ pass\ benefits|unlock\ stoolball\ pass\ benefit|unlock\ stoolball\ pass\ benefits|access\ stoolball\ pass\ benefit|access\ stoolball\ pass\ benefits|explore\ stoolball\ pass\ benefit|explore\ stoolball\ pass\ benefits|discover\ stoolball\ pass\ benefit|discover\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ \&\ bonuses|stoolball\ pass\ benefits\ \&\ bonuses|stoolball\ pass\ benefit\ \+\ bonuses|stoolball\ pass\ benefits\ \+\ bonuses|stoolball\ pass\ benefit\ \&\ offers|stoolball\ pass\ benefits\ \&\ offers|stoolball\ pass\ benefit\ \+\ offers|stoolball\ pass\ benefits\ \+\ offers|stoolball\ pass\ benefit\ \&\ deals|stoolball\ pass\ benefits\ \&\ deals|stoolball\ pass\ benefit\ \+\ deals|stoolball\ pass\ benefits\ \+\ deals|《stoolball\ pass\ benefit》|《stoolball\ pass\ benefits》|「stoolball\ pass\ benefit」|「stoolball\ pass\ benefits」|【stoolball\ pass\ benefit】|【stoolball\ pass\ benefits】|stoolball\ pass\ benefit%|stoolball\ pass\ benefits%|amazing\ stoolball\ pass\ benefit|amazing\ stoolball\ pass\ benefits|amazing\ stoolball\ pass\ benefit\ program|wonderful\ stoolball\ pass\ benefit|wonderful\ stoolball\ pass\ benefits|wonderful\ stoolball\ pass\ benefit\ program|outstanding\ stoolball\ pass\ benefit|outstanding\ stoolball\ pass\ benefits|outstanding\ stoolball\ pass\ benefit\ program|exceptional\ stoolball\ pass\ benefit|exceptional\ stoolball\ pass\ benefits|exceptional\ stoolball\ pass\ benefit\ program|special\ stoolball\ pass\ benefit|special\ stoolball\ pass\ benefits|special\ stoolball\ pass\ benefit\ program|unique\ stoolball\ pass\ benefit|unique\ stoolball\ pass\ benefits|unique\ stoolball\ pass\ benefit\ program|\$200\ stoolball\ pass\ benefit|\$200\ stoolball\ pass\ benefits|\$500\ stoolball\ pass\ benefit|\$500\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ up\ to\ \$500|stoolball\ pass\ benefits\ up\ to\ \$500|stoolball\ pass\ benefit\ on\ fridays|stoolball\ pass\ benefits\ on\ fridays|stoolball\ pass\ benefit\ on\ weekends|stoolball\ pass\ benefits\ on\ weekends|stoolball\ pass\ benefit\ every\ friday|stoolball\ pass\ benefit\ each\ friday|stoolball\ pass\ benefit\ for\ athletes|stoolball\ pass\ benefits\ for\ athletes|stoolball\ pass\ benefit\ for\ players|stoolball\ pass\ benefits\ for\ players|stoolball\ pass\ benefit\ for\ coaches|stoolball\ pass\ benefits\ for\ coaches|stoolball\ pass\ benefit\ for\ referees|stoolball\ pass\ benefits\ for\ referees|stoolball\ pass\ benefit\ for\ spectators|stoolball\ pass\ benefits\ for\ spectators|stoolball\ pass\ benefit\ for\ fans|stoolball\ pass\ benefits\ for\ fans|stoolball\ pass\ benefit\ for\ supporters|stoolball\ pass\ benefits\ for\ supporters|stoolball\ pass\ benefit\ field|stoolball\ pass\ benefits\ field|stoolball\ pass\ benefit\ court|stoolball\ pass\ benefits\ court|stoolball\ pass\ benefit\ pitch|stoolball\ pass\ benefits\ pitch|stoolball\ pass\ benefit\ rink|stoolball\ pass\ benefits\ rink|stoolball\ pass\ benefit\ pool|stoolball\ pass\ benefits\ pool|stoolball\ pass\ benefit\ track|stoolball\ pass\ benefits\ track|stoolball\ pass\ benefit\ trail|stoolball\ pass\ benefits\ trail|stoolball\ pass\ benefit\ beach|stoolball\ pass\ benefits\ beach|stoolball\ pass\ benefit\ \$5500|stoolball\ pass\ benefits\ \$5500|stoolball\ pass\ benefit\ worth\ \$5500|stoolball\ pass\ benefits\ worth\ \$5500|stoolball\ pass\ benefit\ up\ to\ \$5500|stoolball\ pass\ benefits\ up\ to\ \$5500|stoolball\ pass\ benefit\ \$1025|stoolball\ pass\ benefits\ \$1025|stoolball\ pass\ benefit\ \$1075|stoolball\ pass\ benefits\ \$1075|stoolball\ pass\ benefit\ each\ season|stoolball\ pass\ benefits\ each\ season|stoolball\ pass\ benefit\ per\ season|stoolball\ pass\ benefits\ per\ season|stoolball\ pass\ benefit\ every\ term|stoolball\ pass\ benefits\ every\ term|stoolball\ pass\ benefit\ each\ term|stoolball\ pass\ benefits\ each\ term|stoolball\ pass\ benefit\ per\ term|stoolball\ pass\ benefits\ per\ term|join\ stoolball\ pass\ benefit|join\ stoolball\ pass\ benefits|try\ stoolball\ pass\ benefit|try\ stoolball\ pass\ benefits|book\ stoolball\ pass\ benefit|book\ stoolball\ pass\ benefits|reserve\ stoolball\ pass\ benefit|reserve\ stoolball\ pass\ benefits|schedule\ stoolball\ pass\ benefit|schedule\ stoolball\ pass\ benefits|attend\ stoolball\ pass\ benefit|attend\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ \&\ prizes|stoolball\ pass\ benefits\ \&\ prizes|stoolball\ pass\ benefit\ \+\ prizes|stoolball\ pass\ benefits\ \+\ prizes|stoolball\ pass\ benefit\ \&\ gifts|stoolball\ pass\ benefits\ \&\ gifts|stoolball\ pass\ benefit\ \+\ gifts|stoolball\ pass\ benefits\ \+\ gifts|stoolball\ pass\ benefit\ \&\ treats|stoolball\ pass\ benefits\ \&\ treats|stoolball\ pass\ benefit\ \+\ treats|stoolball\ pass\ benefits\ \+\ treats|〔stoolball\ pass\ benefit〕|〔stoolball\ pass\ benefits〕|『stoolball\ pass\ benefit』|『stoolball\ pass\ benefits』|stoolball\ pass\ benefit_|stoolball\ pass\ benefits_|stoolball\ pass\ benefit>|stoolball\ pass\ benefits>|our\ weekly\ stoolball\ pass\ benefit|our\ weekly\ stoolball\ pass\ benefits|our\ monthly\ stoolball\ pass\ benefit|our\ monthly\ stoolball\ pass\ benefits|stoolball\ pass\ benefits\ of\ \$75|weekly\ stoolball\ pass\ benefits\ package|stoolball\ pass\ benefit\ for\ casual\ staff|stoolball\ pass\ benefits\ for\ casual\ staff|stoolball\ pass\ benefit\ for\ agency\ staff|stoolball\ pass\ benefits\ for\ agency\ staff|stoolball\ pass\ benefit\ for\ associates|stoolball\ pass\ benefits\ for\ associates|stoolball\ pass\ benefit\ for\ consultants|stoolball\ pass\ benefits\ for\ consultants|stoolball\ pass\ benefit\ for\ bar\ staff|stoolball\ pass\ benefits\ for\ bar\ staff|stoolball\ pass\ benefit\ for\ leadership|stoolball\ pass\ benefits\ for\ leadership|stoolball\ pass\ benefit\ for\ supervisors|stoolball\ pass\ benefits\ for\ supervisors|stoolball\ pass\ benefit\ of\ 200\ dollars|stoolball\ pass\ benefits\ of\ 200\ dollars|stoolball\ pass\ benefit\ for\ employees\ only|stoolball\ pass\ benefits\ for\ employees\ only|stoolball\ pass\ benefit\ up\ to\ \$50|stoolball\ pass\ benefits\ up\ to\ \$50|stoolball\ pass\ benefit\ \$50|stoolball\ pass\ benefits\ \$50|stoolball\ pass\ benefit\ \-\ free|stoolball\ pass\ benefits\ \-\ free|stoolball\ pass\ benefit\ starting\ now|stoolball\ pass\ benefits\ starting\ now|unlimited\ stoolball\ pass\ benefit|unlimited\ stoolball\ pass\ benefits|unlimited\ stoolball\ pass\ benefit\ program|full\ stoolball\ pass\ benefit|full\ stoolball\ pass\ benefits|full\ stoolball\ pass\ benefit\ program|comprehensive\ stoolball\ pass\ benefit|comprehensive\ stoolball\ pass\ benefits|comprehensive\ stoolball\ pass\ benefit\ program|onsite\ stoolball\ pass\ benefit|onsite\ stoolball\ pass\ benefits|onsite\ stoolball\ pass\ benefit\ program|on\-site\ stoolball\ pass\ benefit|on\-site\ stoolball\ pass\ benefits|on\-site\ stoolball\ pass\ benefit\ program|stoolball\ pass\ benefit\ programme|stoolball\ pass\ benefits\ programme|stoolball\ pass\ benefit\ programmes|stoolball\ pass\ benefit\ \(annual\)|stoolball\ pass\ benefits\ \(annual\)|stoolball\ pass\ benefit\ covered|stoolball\ pass\ benefits\ covered|stoolball\ pass\ benefit\ upon\ joining|stoolball\ pass\ benefits\ upon\ joining|stoolball\ pass\ benefit\ on\ joining|stoolball\ pass\ benefit\ when\ you\ join|stoolball\ pass\ benefit\ program:|stoolball\ pass\ benefit\ program\?|stoolball\ pass\ benefits\ program:|\*\*stoolball\ pass\ benefit\ program\*\*|\*stoolball\ pass\ benefit\ program\*|stoolball\ pass\ benefit\ deals|stoolball\ pass\ benefit\ offers|stoolball\ pass\ benefits\ deals|stoolball\ pass\ benefits\ offers|stoolball\ pass\ benefit\ included\?|stoolball\ pass\ benefits\ included\?|stoolball\ passes\ benefit|stoolball\ passes\ benefits|stoolball\ pass\ benefit\ guaranteed|stoolball\ pass\ benefits\ guaranteed|stoolball\ pass\ benefit\ on\ us|stoolball\ pass\ benefits\ on\ us|stoolball\ pass\ benefit\ too|stoolball\ pass\ benefits\ too|stoolball\ pass\ benefit\ in\ pay|stoolball\ pass\ benefits\ in\ pay|stoolball\ pass\ benefit\ \(level\ 2\)|stoolball\ pass\ benefits\ \(level\ 2\)|stoolball\ pass\ benefit\ level\ 2|stoolball\ pass\ benefits\ level\ 2|stoolball\ pass\ benefit\ \(level\ 3\)|stoolball\ pass\ benefit\ level\ 3|stoolball\ pass\ benefit\ \(optional\)|stoolball\ pass\ benefits\ \(optional\)|stoolball\ pass\ benefit\ \(voluntary\)|stoolball\ pass\ benefits\ \(voluntary\)|stoolball\ pass\ benefit\ \(elective\)|stoolball\ pass\ benefits\ \(elective\)|stoolball\ pass\ benefit\ \(extra\)|stoolball\ pass\ benefits\ \(extra\)|stoolball\ pass\ benefit\ \(bonus\)|stoolball\ pass\ benefits\ \(bonus\)|stoolball\ pass\ benefit\ \(additional\)|stoolball\ pass\ benefits\ \(additional\)|stoolball\ pass\ benefit\ \(available\)|stoolball\ pass\ benefits\ \(available\)|stoolball\ pass\ benefit\ \(offered\)|stoolball\ pass\ benefits\ \(offered\)|stoolball\ pass\ benefit\ \(provided\)|stoolball\ pass\ benefits\ \(provided\)|stoolball\ pass\ benefit\ \(complimentary\)|stoolball\ pass\ benefits\ \(complimentary\)|stoolball\ pass\ benefit\ \(free\ of\ charge\)|stoolball\ pass\ benefits\ \(free\ of\ charge\)|stoolball\ pass\ benefit\ \(at\ no\ cost\)|stoolball\ pass\ benefits\ \(at\ no\ cost\)|stoolball\ pass\ benefit\ \(where\ applicable\)|stoolball\ pass\ benefits\ \(where\ applicable\)|stoolball\ pass\ benefit\ \(subject\ to\ availability\)|stoolball\ pass\ benefits\ \(subject\ to\ availability\)|stoolball\ pass\ benefit\ \(terms\ apply\)|stoolball\ pass\ benefits\ \(terms\ apply\)|stoolball\ pass\ benefit\ optional|stoolball\ pass\ benefits\ optional|optional\ stoolball\ pass\ benefit|optional\ stoolball\ pass\ benefits|stoolball\ pass\ optional\ benefit|stoolball\ pass\ optional\ benefits|stoolball\ pass\ benefit\ as\ an\ extra|stoolball\ pass\ benefits\ as\ an\ extra|stoolball\ pass\ benefit\ as\ a\ bonus|stoolball\ pass\ benefits\ as\ a\ bonus|stoolball\ pass\ benefit\ where\ applicable|stoolball\ pass\ benefits\ where\ applicable|stoolball\ pass\ benefit\ subject\ to\ availability|stoolball\ pass\ benefits\ subject\ to\ availability|stoolball\ pass\ benefit\ terms\ apply|stoolball\ pass\ benefits\ terms\ apply|stoolball\ pass\ benefit\ at\ no\ extra\ cost|stoolball\ pass\ benefits\ at\ no\ extra\ cost|stoolball\ pass\ benefit\ free\ of\ charge|stoolball\ pass\ benefits\ free\ of\ charge|stoolball\ pass\ benefit\ at\ no\ charge|stoolball\ pass\ benefits\ at\ no\ charge|stoolball\ pass\ benefit\ as\ part\ of\ compensation|stoolball\ pass\ benefits\ as\ part\ of\ compensation|stoolball\ pass\ benefit\ available\ now|stoolball\ pass\ benefits\ available\ now|stoolball\ pass\ benefit\ to\ employees|stoolball\ pass\ benefits\ to\ employees|stoolball\ pass\ benefit\ offering|stoolball\ pass\ benefits\ offering|stoolball\ pass\ benefit\ as\ well|stoolball\ pass\ benefits\ as\ well|stoolball\ pass\ benefit\ daily|stoolball\ pass\ benefits\ daily|stoolball\ pass\ benefit\ at\ work|stoolball\ pass\ benefits\ at\ work|stoolball\ pass\ benefit\ on\ site|stoolball\ pass\ benefits\ on\ site|stoolball\ pass\ benefit\ program\ at\ work|stoolball\ pass\ benefit\ program\ on\ site|stoolball\ pass\ benefit—included|stoolball\ pass\ benefits—included|stoolball\ pass\ benefit\ \&\ program|stoolball\ pass\ benefits\ \&\ program|stoolball\ pass\ benefit\ \(no\ cost\)|stoolball\ pass\ benefits\ \(no\ cost\)|stoolball\ pass\ benefit\ for\ the\ season|stoolball\ pass\ benefits\ for\ the\ season|stoolball\ pass\ benefit\ annual|stoolball\ pass\ benefits\ annual|eligible\ for\ stoolball\ pass\ benefit|eligible\ for\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ eligible|stoolball\ pass\ benefits\ eligible|free\ stoolball\ pass\ benefit\ \(optional\)|free\ stoolball\ pass\ benefits\ \(optional\)|stoolball\ pass\ benefit\ \(perk\)|stoolball\ pass\ benefits\ \(perk\)|stoolball\ pass\ benefit\ \(yearly\)|stoolball\ pass\ benefits\ \(yearly\)|stoolball\ pass\ benefit\ \(seasonal\)|stoolball\ pass\ benefits\ \(seasonal\)|stoolball\ pass\ benefit\ \(unlimited\)|stoolball\ pass\ benefits\ \(unlimited\)|stoolball\ pass\ benefit\ \(for\ all\)|stoolball\ pass\ benefits\ \(for\ all\)|stoolball\ pass\ benefit\ \(season\)|stoolball\ pass\ benefits\ \(season\)|stoolball\ pass\ benefit\ for\ cousin|stoolball\ pass\ benefits\ for\ cousin|stoolball\ pass\ benefit\ for\ son|stoolball\ pass\ benefits\ for\ son|stoolball\ pass\ benefit\ for\ daughter|stoolball\ pass\ benefits\ for\ daughter|stoolball\ pass\ benefit\ for\ brother|stoolball\ pass\ benefits\ for\ brother|stoolball\ pass\ benefit\ for\ sister|stoolball\ pass\ benefits\ for\ sister|stoolball\ pass\ benefit\ for\ husband|stoolball\ pass\ benefits\ for\ husband|stoolball\ pass\ benefit\ for\ wife|stoolball\ pass\ benefits\ for\ wife|stoolball\ pass\ benefit\ for\ niece|stoolball\ pass\ benefits\ for\ niece|stoolball\ pass\ benefit\ for\ nephew|stoolball\ pass\ benefits\ for\ nephew|stoolball\ pass\ benefit\ for\ uncle|stoolball\ pass\ benefits\ for\ uncle|stoolball\ pass\ benefit\ for\ aunt|stoolball\ pass\ benefits\ for\ aunt|stoolball\ pass\ benefit\ for\ grandchild|stoolball\ pass\ benefits\ for\ grandchild|stoolball\ pass\ benefit\ for\ sibling|stoolball\ pass\ benefits\ for\ sibling|stoolball\ pass\ benefit\ for\ parent|stoolball\ pass\ benefits\ for\ parent|stoolball\ pass\ benefit\ for\ mother|stoolball\ pass\ benefits\ for\ mother|stoolball\ pass\ benefit\ for\ father|stoolball\ pass\ benefits\ for\ father|stoolball\ pass\ benefit\ for\ child|stoolball\ pass\ benefits\ for\ child|stoolball\ pass\ benefit\ for\ spouse|stoolball\ pass\ benefits\ for\ spouse|stoolball\ pass\ benefit\ for\ partner|stoolball\ pass\ benefits\ for\ partner|stoolball\ pass\ benefit\ for\ dependent|stoolball\ pass\ benefits\ for\ dependent|stoolball\ pass\ benefit\ for\ retiree|stoolball\ pass\ benefits\ for\ retiree|stoolball\ pass\ benefit\ for\ veteran|stoolball\ pass\ benefits\ for\ veteran|stoolball\ pass\ benefit\ for\ senior|stoolball\ pass\ benefits\ for\ senior|stoolball\ pass\ benefit\ for\ grandparent|stoolball\ pass\ benefits\ for\ grandparent|stoolball\ pass\ benefit\ for\ toddler|stoolball\ pass\ benefits\ for\ toddler|stoolball\ pass\ benefit\ for\ infant|stoolball\ pass\ benefits\ for\ infant|stoolball\ pass\ benefit\ for\ baby|stoolball\ pass\ benefits\ for\ baby|stoolball\ pass\ benefit\ for\ teen|stoolball\ pass\ benefits\ for\ teen|stoolball\ pass\ benefit\ for\ teenager|stoolball\ pass\ benefits\ for\ teenager|stoolball\ pass\ benefit\ for\ adult|stoolball\ pass\ benefits\ for\ adult|stoolball\ pass\ benefit\ for\ woman|stoolball\ pass\ benefits\ for\ woman|stoolball\ pass\ benefit\ for\ man|stoolball\ pass\ benefits\ for\ man|stoolball\ pass\ benefit\ for\ girl|stoolball\ pass\ benefits\ for\ girl|stoolball\ pass\ benefit\ for\ boy|stoolball\ pass\ benefits\ for\ boy|stoolball\ pass\ benefit\ for\ your\ family|stoolball\ pass\ benefits\ for\ your\ family|stoolball\ pass\ benefit\ for\ family|stoolball\ pass\ benefits\ for\ family|stoolball\ pass\ benefit\ for\ your\ friends|stoolball\ pass\ benefits\ for\ your\ friends|stoolball\ pass\ benefit\ program\ included|stoolball\ pass\ benefits\ program\ included|stoolball\ pass\ benefit\ package\ included|stoolball\ pass\ benefits\ package\ included|stoolball\ pass\ benefit\ plan\ included|stoolball\ pass\ benefits\ plan\ included|stoolball\ pass\ benefit\ for\ coworkers|stoolball\ pass\ benefits\ for\ coworkers|stoolball\ pass\ benefit\ for\ co\-workers|stoolball\ pass\ benefits\ for\ co\-workers|stoolball\ pass\ benefit\ for\ coworker|stoolball\ pass\ benefits\ for\ coworker|stoolball\ pass\ benefit\ tomorrow|stoolball\ pass\ benefits\ tomorrow|stoolball\ pass\ benefit\ forever|stoolball\ pass\ benefits\ forever|stoolball\ pass\ benefit\ plus|stoolball\ pass\ benefits\ plus|stoolball\ pass\ benefit\ tonight|stoolball\ pass\ benefits\ tonight|stoolball\ pass\ benefit\ always|stoolball\ pass\ benefits\ always|stoolball\ pass\ benefit\ gym|stoolball\ pass\ benefits\ gym|stoolball\ pass\ benefit\ \(gym\)|stoolball\ pass\ benefits\ \(gym\)|stoolball\ pass\ benefit\ for\ friend|stoolball\ pass\ benefits\ for\ friend|stoolball\ pass\ benefit\ for\ friends|stoolball\ pass\ benefits\ for\ friends|stoolball\ pass\ benefit\ for\ grandma|stoolball\ pass\ benefits\ for\ grandma|stoolball\ pass\ benefit\ for\ grandpa|stoolball\ pass\ benefits\ for\ grandpa|stoolball\ pass\ benefit\ for\ roommate|stoolball\ pass\ benefits\ for\ roommate|stoolball\ pass\ benefit\ for\ boyfriend|stoolball\ pass\ benefits\ for\ boyfriend|stoolball\ pass\ benefit\ for\ girlfriend|stoolball\ pass\ benefits\ for\ girlfriend|stoolball\ pass\ benefit\ of\ \$650|stoolball\ pass\ benefits\ of\ \$650|stoolball\ pass\ benefit\ worth\ \$650|stoolball\ pass\ benefits\ worth\ \$650|stoolball\ pass\ benefit\ up\ to\ \$650|stoolball\ pass\ benefits\ up\ to\ \$650|stoolball\ pass\ benefit\ \$650|stoolball\ pass\ benefits\ \$650|stoolball\ pass\ benefit\ of\ \$750|stoolball\ pass\ benefits\ of\ \$750|stoolball\ pass\ benefit\ worth\ \$750|stoolball\ pass\ benefits\ worth\ \$750|stoolball\ pass\ benefit\ up\ to\ \$750|stoolball\ pass\ benefits\ up\ to\ \$750|stoolball\ pass\ benefit\ \$750|stoolball\ pass\ benefits\ \$750|stoolball\ pass\ benefit\ of\ \$850|stoolball\ pass\ benefits\ of\ \$850|stoolball\ pass\ benefit\ worth\ \$850|stoolball\ pass\ benefits\ worth\ \$850|stoolball\ pass\ benefit\ up\ to\ \$850|stoolball\ pass\ benefits\ up\ to\ \$850|stoolball\ pass\ benefit\ \$850|stoolball\ pass\ benefits\ \$850|stoolball\ pass\ benefit\ \(pool\)|stoolball\ pass\ benefits\ \(pool\)|stoolball\ pass\ benefit\ \(court\)|stoolball\ pass\ benefits\ \(court\)|stoolball\ pass\ benefit\ \(field\)|stoolball\ pass\ benefits\ \(field\)|stoolball\ pass\ benefit\ \(track\)|stoolball\ pass\ benefits\ \(track\)|stoolball\ pass\ benefit\ \(rink\)|stoolball\ pass\ benefits\ \(rink\)|stoolball\ pass\ benefit\ \(studio\)|stoolball\ pass\ benefits\ \(studio\)|stoolball\ pass\ benefit"|stoolball\ pass\ benefits"|stoolball\ pass\ benefit'|stoolball\ pass\ benefits'|stoolball\ pass\ benefit\]|stoolball\ pass\ benefits\]|stoolball\ pass\ benefit\}|stoolball\ pass\ benefits\}|stoolball\ pass\ benefit”|stoolball\ pass\ benefits”|stoolball\ pass\ benefit’|stoolball\ pass\ benefits’|stoolball\ pass\ benefit»|stoolball\ pass\ benefits»|employer\ stoolball\ pass\ benefit|employer\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ paid|stoolball\ pass\ benefits\ paid|stoolball\ pass\ benefit\ quarterly|stoolball\ pass\ benefits\ quarterly|stoolball\ pass\ benefit\ 2x\ a\ month|stoolball\ pass\ benefits\ 2x\ a\ month|stoolball\ pass\ benefit\ 2x\ per\ month|stoolball\ pass\ benefits\ 2x\ per\ month|stoolball\ pass\ benefit\ 2x\ monthly|stoolball\ pass\ benefits\ 2x\ monthly|\-\ stoolball\ pass\ benefit|\-\ stoolball\ pass\ benefits|•\ stoolball\ pass\ benefit|•\ stoolball\ pass\ benefits|·\ stoolball\ pass\ benefit|·\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ —|stoolball\ pass\ benefits\ —|stoolball\ pass\ benefit\ •|stoolball\ pass\ benefits\ •|stoolball\ pass\ benefit\ \(sauna\)|stoolball\ pass\ benefits\ \(sauna\)|stoolball\ pass\ benefit\ \(spa\)|stoolball\ pass\ benefits\ \(spa\)|stoolball\ pass\ benefit\ sauna|stoolball\ pass\ benefits\ sauna|stoolball\ pass\ benefit\ spa|stoolball\ pass\ benefits\ spa|stoolball\ pass\ benefit\ for\ pets|stoolball\ pass\ benefits\ for\ pets|stoolball\ pass\ benefit\ for\ pet|stoolball\ pass\ benefits\ for\ pet|stoolball\ pass\ benefit\ plus\ perks|stoolball\ pass\ benefits\ plus\ perks|stoolball\ pass\ benefit\ plus\ benefits|stoolball\ pass\ benefits\ plus\ benefits|stoolball\ pass\ benefit\ plus\ extras|stoolball\ pass\ benefits\ plus\ extras|stoolball\ pass\ benefit\ plus\ rewards|stoolball\ pass\ benefits\ plus\ rewards|stoolball\ pass\ benefit\ plus\ bonuses|stoolball\ pass\ benefits\ plus\ bonuses|stoolball\ pass\ benefit\ of\ \$450|stoolball\ pass\ benefits\ of\ \$450|stoolball\ pass\ benefit\ worth\ \$450|stoolball\ pass\ benefits\ worth\ \$450|stoolball\ pass\ benefit\ up\ to\ \$450|stoolball\ pass\ benefits\ up\ to\ \$450|stoolball\ pass\ benefit\ \$450|stoolball\ pass\ benefits\ \$450|stoolball\ pass\ benefit\ of\ \$550|stoolball\ pass\ benefits\ of\ \$550|stoolball\ pass\ benefit\ worth\ \$550|stoolball\ pass\ benefits\ worth\ \$550|stoolball\ pass\ benefit\ up\ to\ \$550|stoolball\ pass\ benefits\ up\ to\ \$550|stoolball\ pass\ benefit\ \$550|stoolball\ pass\ benefits\ \$550|stoolball\ pass\ benefit\ of\ \$350|stoolball\ pass\ benefits\ of\ \$350|\$350\ stoolball\ pass\ benefit|\$350\ stoolball\ pass\ benefits|up\ to\ \$350\ stoolball\ pass\ benefit|up\ to\ \$350\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ of\ \$1050|stoolball\ pass\ benefits\ of\ \$1050|stoolball\ pass\ benefit\ worth\ \$1050|stoolball\ pass\ benefits\ worth\ \$1050|stoolball\ pass\ benefit\ up\ to\ \$1050|stoolball\ pass\ benefits\ up\ to\ \$1050|stoolball\ pass\ benefit\ \$1050|stoolball\ pass\ benefits\ \$1050|\$1050\ stoolball\ pass\ benefit|\$1050\ stoolball\ pass\ benefits|up\ to\ \$1050\ stoolball\ pass\ benefit|up\ to\ \$1050\ stoolball\ pass\ benefits|stoolball\ pass\ benefit\ for\ dogs|stoolball\ pass\ benefits\ for\ dogs|stoolball\ pass\ benefit\ for\ cats|stoolball\ pass\ benefits\ for\ cats|stoolball\ pass\ benefit\ for\ pet\ owners|stoolball\ pass\ benefits\ for\ pet\ owners|stoolball\ pass\ benefit\ \(dogs\)|stoolball\ pass\ benefits\ \(dogs\)|stoolball\ pass\ benefit\ \(cats\)|stoolball\ pass\ benefits\ \(cats\)|stoolball\ pass\ benefit\ 3x\ a\ month|stoolball\ pass\ benefits\ 3x\ a\ month|stoolball\ pass\ benefit\ 3x\ per\ month|stoolball\ pass\ benefits\ 3x\ per\ month|stoolball\ pass\ benefit\ 3x\ monthly|stoolball\ pass\ benefits\ 3x\ monthly|stoolball\ pass\ benefit\ twice\ per\ month|stoolball\ pass\ benefits\ twice\ per\ month|stoolball\ pass\ benefit\ once\ per\ month|stoolball\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
