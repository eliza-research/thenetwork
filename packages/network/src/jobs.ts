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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\ program|salibandy\ ticket\ provided\ benefit|salibandy\ ticket\ allowance\ benefit|salibandy\ ticket\ stipend\ benefit|salibandy\ ticket\ coverage\ benefit|salibandy\ ticket\ perk\ benefit\ program|salibandy\ ticket\ access\ benefit\ program|salibandy\ ticket\ benefit\ provided|employee\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ included|salibandy\ ticket\ benefit\ package|includes\ salibandy\ ticket\ benefit|free\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\-program|salibandy\-ticket\ benefit\-program|salibandy\ ticket\ benefit\ plan|salibandy\ ticket\ benefit\ offered|salibandy\ ticket\ benefits\ program|salibandy\ ticket\-benefit|salibandy\-ticket\ benefit|salibandy\-ticket\-benefit|salibandy\ ticket\-benefit\ program|salibandy\ ticket\ benefits\ package|employee\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefits\ included|salibandy\-ticket\ benefits|salibandy\ ticket\ benefits\ plan|salibandy\ ticket\ benefits\ offered|includes\ salibandy\ ticket\ benefits|free\ salibandy\ ticket\ benefits|a\ salibandy\ ticket\ benefit|the\ salibandy\ ticket\ benefit|\(salibandy\ ticket\ benefit\)|salibandy\ ticket\ benefit\?|salibandy\ ticket\ benefit:|salibandy–ticket\ benefit|a\ salibandy\ ticket\ benefits|the\ salibandy\ ticket\ benefits|free\ salibandy\ ticket\ benefits\ program|free\ salibandy\ ticket\ benefit\ program|salibandy\ ticket\ benefit\ available|salibandy\ ticket\ benefits\ available|our\ salibandy\ ticket\ benefit|with\ salibandy\ ticket\ benefit|salibandy\ ticket–benefit|salibandy\ ticket\ benefit\ for\ employees|salibandy\ ticket\ benefits\ for\ employees|salibandy\ ticket\ benefit\ for\ staff|salibandy\ ticket\ benefits\ for\ staff|salibandy\ ticket\ benefit\ for\ all\ staff|salibandy\ ticket\ benefits\ for\ all\ staff|salibandy—ticket\ benefit|salibandy\ ticket—benefit|salibandy—ticket\ benefits|salibandy\ ticket—benefits|salibandy–ticket\ benefits|salibandy\ ticket–benefits|salibandy\ ticket\-benefits|salibandy\-ticket\-benefits|salibandy\ ticket\-benefits\ program|salibandy\-ticket\ benefits\ program|salibandy\ ticket\ benefit\ for\ all\ employees|salibandy\ ticket\ benefits\ for\ all\ employees|salibandy\-ticket\ benefit\ program|salibandy\-ticket\ benefit\ plan|salibandy\-ticket\ benefits\ plan|salibandy\ ticket\ benefit\ programs|salibandy\ ticket\ benefits\ programs|salibandy\ ticket\ benefits\-program|salibandy–ticket\ benefit\ program|salibandy—ticket\ benefit\ program|a\ salibandy\ ticket\ benefit\ program|the\ salibandy\ ticket\ benefit\ program|a\ salibandy\ ticket\ benefits\ program|salibandy–ticket–benefit|salibandy–ticket–benefits|salibandy—ticket—benefit|salibandy\ ticket\ benefit\ for\ team|salibandy\ ticket\ benefits\ for\ team|salibandy\ ticket\ benefit\ for\ the\ team|salibandy\ ticket\ benefits\ for\ the\ team|including\ salibandy\ ticket\ benefit|including\ salibandy\ ticket\ benefits|includes\ a\ salibandy\ ticket\ benefit|includes\ the\ salibandy\ ticket\ benefit|including\ a\ salibandy\ ticket\ benefit|including\ the\ salibandy\ ticket\ benefit|your\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\ packages|salibandy\ ticket\ benefit\ plans|salibandy\ ticket\ benefits\ packages|salibandy\ ticket\ benefits\ plans|salibandy\ ticket\ benefit\ for\ everyone|salibandy\ ticket\ benefits\ for\ everyone|salibandy\ ticket\ benefit\ for\ members|salibandy\ ticket\ benefit\ for\ workers|salibandy—ticket—benefits|salibandy\ ticket\ benefit\ for\ colleagues|salibandy\ ticket\ benefits\ for\ colleagues|salibandy\ ticket\ benefit\ for\ teammates|salibandy\ ticket\ benefits\ for\ teammates|salibandy\ ticket\ benefits\ for\ workers|salibandy\ ticket\ benefit\ for\ all\ workers|salibandy\ ticket\ benefit\ for\ personnel|salibandy\ ticket\ benefits\ for\ personnel|salibandy\ ticket\ benefit\ for\ all\ members|salibandy\ ticket\ benefit\ program\ for\ employees|salibandy\ ticket\ benefits\ program\ for\ employees|salibandy\ ticket\ benefit\ plan\ for\ staff|salibandy\ ticket\ benefits\ plan\ for\ staff|salibandy\ ticket\ benefit\ program\ for\ staff|salibandy\ ticket\ benefit\ plan\ for\ employees|salibandy\ ticket\ benefits\ program\ for\ staff|salibandy\ ticket\ benefits\ plan\ for\ employees|salibandy\ ticket\ benefit\ for\ our\ staff|salibandy\ ticket\ benefits\ for\ our\ staff|salibandy\ ticket\ benefit\ for\ our\ team|salibandy\ ticket\ benefits\ for\ our\ team|salibandy\ ticket\ benefit\ for\ our\ employees|employee\ salibandy\ ticket\ benefit\ program|employee\ salibandy\ ticket\ benefits\ program|employee\ salibandy\ ticket\ benefit\ plan|employees\ salibandy\ ticket\ benefit\ program|staff\ salibandy\ ticket\ benefit\ program|monthly\ salibandy\ ticket\ benefit|monthly\ salibandy\ ticket\ benefits|monthly\ salibandy\ ticket\ benefit\ program|monthly\ salibandy\ ticket\ benefits\ program|monthly\ salibandy\ ticket\ benefit\ plan|monthly\ salibandy\ ticket\ benefits\ plan|free\ salibandy\ ticket\ benefit\ plan|free\ salibandy\ ticket\ benefits\ plan|salibandy\ ticket\ benefit\ plan\ provided|salibandy\ ticket\ benefits\ plan\ provided|salibandy\ ticket\ benefit\ program\ provided|salibandy\ ticket\ benefit\ package\ provided|our\ salibandy\ ticket\ benefits|salibandy\-ticket\ benefit\ for\ staff|salibandy\-ticket\ benefits\ for\ staff|salibandy\-ticket\ benefit\ for\ employees|salibandy\-ticket\ benefit\ for\ team|salibandy\-ticket\ benefit\ for\ all\ employees|salibandy\-ticket\ benefit\ for\ all\ staff|salibandy\ ticket\ benefit\ for\ contractors|salibandy\ ticket\ benefits\ for\ contractors|salibandy\ ticket\ benefit\ scheme|salibandy\ ticket\ benefits\ scheme|a\ salibandy\-ticket\-benefit|a\ salibandy\-ticket\ benefit|a\ salibandy\ ticket\-benefit|the\ salibandy\-ticket\-benefit|the\ salibandy\-ticket\ benefits|the\ salibandy\ ticket\-benefits|the\ salibandy\-ticket\-benefits|salibandy\-ticket\ benefits\ programs|salibandy\-ticket\-benefits\ programs|salibandy\ ticket\-benefits\ programs|annual\ salibandy\ ticket\ benefit|annual\ salibandy\ ticket\ benefits|annual\ salibandy\ ticket\ benefit\ program|annual\ salibandy\ ticket\ benefit\ plan|salibandy\ ticket\ benefit\ for\ interns|salibandy\ ticket\ benefits\ for\ interns|salibandy\ ticket\ benefit\ program\ for\ interns|generous\ salibandy\ ticket\ benefit|generous\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ for\ you|salibandy\ ticket\ benefits\ for\ you|with\ a\ salibandy\ ticket\ benefit|with\ a\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ program\ for\ team|salibandy\ ticket\ benefits\ program\ for\ team|salibandy\ ticket\ benefit\ plan\ for\ team|salibandy\ ticket\ benefits\ plan\ for\ team|salibandy\ ticket\ benefit\ program\ for\ the\ team|salibandy\ ticket\ benefit\ plan\ for\ the\ team|salibandy\ ticket\ benefit\ program\ for\ our\ team|salibandy\ ticket\ benefit\ plan\ for\ our\ team|salibandy\ ticket\ benefit\ package\ for\ team|salibandy\ ticket\ benefits\ package\ for\ team|salibandy\ ticket\ benefit\ programs\ for\ team|salibandy\ ticket\ benefit\ plans\ for\ team|salibandy\ ticket\ benefit\ for\ new\ hires|salibandy\ ticket\ benefits\ for\ new\ hires|salibandy\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ salibandy\ ticket\ benefit|quarterly\ salibandy\ ticket\ benefits|quarterly\ salibandy\ ticket\ benefit\ program|quarterly\ salibandy\ ticket\ benefit\ plan|salibandy\ tickets\ benefit|salibandy\ tickets\ benefits|salibandy\ ticket\ benefit\ monthly|salibandy\ ticket\ benefits\ monthly|wellness\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\.\.\.|salibandy\ ticket\ benefit\ program\ for\ all\ employees|salibandy\ ticket\ benefit\ plan\ for\ all\ staff|salibandy\ ticket\ benefit\ package\ for\ employees|salibandy\ ticket\ benefit\ program\ for\ contractors|salibandy\ ticket\ benefit\ scheme\ for\ employees|salibandy\ ticket\ benefit\ for\ all\ team\ members|salibandy\ ticket\ benefit\ available\ for\ employees|salibandy\ ticket\ benefit\ included\ for\ staff|salibandy\ ticket\ benefit\ stipend|salibandy\ ticket\ benefit\ of\ \$100|salibandy\ ticket\ benefits\ program\ for\ all\ employees|salibandy\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ salibandy\ ticket\ benefit|free\ monthly\ salibandy\ ticket\ benefits|monthly\ free\ salibandy\ ticket\ benefit|free\ weekly\ salibandy\ ticket\ benefit|free\ annual\ salibandy\ ticket\ benefit|free\ quarterly\ salibandy\ ticket\ benefit|weekly\ salibandy\ ticket\ benefit|weekly\ salibandy\ ticket\ benefits|daily\ salibandy\ ticket\ benefit|daily\ salibandy\ ticket\ benefits|generous\ salibandy\ ticket\ benefit\ program|generous\ salibandy\ ticket\ benefits\ program|generous\ salibandy\ ticket\ benefit\ plan|generous\ salibandy\ ticket\ benefit\ package|monthly\ salibandy\ ticket\ benefit\ package|monthly\ salibandy\ ticket\ benefits\ package|annual\ salibandy\ ticket\ benefit\ package|quarterly\ salibandy\ ticket\ benefit\ package|weekly\ salibandy\ ticket\ benefit\ package|monthly\ salibandy\ ticket\ stipend\ benefit|salibandy\ ticket\ benefit\ entitlement|salibandy\ ticket\ benefits\ entitlement|salibandy\ ticket\ benefit\ offer|salibandy\ ticket\ benefits\ offer|salibandy\ ticket\ benefit\ perk|salibandy\ ticket\ benefits\ perk|salibandy\ ticket\ benefit\ available\ for\ staff|salibandy\ ticket\ benefit\ \(included\)|salibandy\ ticket\ benefits\ \(included\)|free\ salibandy\ ticket\ benefit\ for\ staff|free\ salibandy\ ticket\ benefits\ for\ staff|free\ salibandy\ ticket\ benefit\ for\ employees|free\ salibandy\ ticket\ benefits\ for\ employees|free\ salibandy\ ticket\ benefit\ for\ team|free\ salibandy\ ticket\ benefit\ for\ all\ staff|free\ salibandy\ ticket\ benefit\ for\ our\ staff|free\ salibandy\ ticket\ benefit\ for\ our\ team|our\ salibandy\ ticket\ benefit\ program|our\ salibandy\ ticket\ benefits\ program|our\ salibandy\ ticket\ benefit\ plan|our\ salibandy\ ticket\ benefits\ plan|our\ salibandy\ ticket\ benefit\ package|our\ salibandy\ ticket\ benefits\ package|your\ salibandy\ ticket\ benefit\ program|your\ salibandy\ ticket\ benefit\ plan|salibandy\ ticket\ benefit\ for\ remote\ staff|salibandy\ ticket\ benefits\ for\ remote\ staff|salibandy\ ticket\ benefit\ for\ remote\ employees|salibandy\ ticket\ benefits\ for\ remote\ employees|salibandy\ ticket\ benefit\ for\ remote\ team|salibandy\ ticket\ benefit\ for\ remote\ workers|salibandy\ ticket\ benefit\ for\ remote\ team\ members|remote\ salibandy\ ticket\ benefit|remote\ salibandy\ ticket\ benefits|remote\ salibandy\ ticket\ benefit\ program|salibandy\ ticket\ benefit\ for\ hybrid\ staff|salibandy\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\ for\ on\-site\ staff|staff\ salibandy\ ticket\ benefit|staff\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ schemes|salibandy\ ticket\ benefits\ schemes|salibandy\ ticket\ benefit\ of\ \$50|salibandy\ ticket\ benefits\ of\ \$50|salibandy\ ticket\ benefit\ of\ \$25|salibandy\ ticket\ benefit\ of\ \$200|monthly\ free\ salibandy\ ticket\ benefits|free\ monthly\ salibandy\ ticket\ benefit\ program|with\ salibandy\ ticket\ benefits|with\ the\ salibandy\ ticket\ benefit|with\ the\ salibandy\ ticket\ benefits|our\ salibandy\ ticket\ benefit\ for\ staff|our\ salibandy\ ticket\ benefits\ for\ staff|our\ salibandy\ ticket\ benefit\ for\ employees|our\ salibandy\ ticket\ benefit\ for\ team|your\ salibandy\ ticket\ benefit\ for\ staff|salibandy\ ticket\ benefits\ provided|salibandy\ ticket\ benefit\ provided\ for\ staff|weekly\ salibandy\ ticket\ benefit\ program|weekly\ salibandy\ ticket\ benefits\ program|weekly\ salibandy\ ticket\ benefit\ plan|daily\ salibandy\ ticket\ benefit\ program|salibandy\ ticket\ benefit\ for\ part\-timers|salibandy\ ticket\ benefits\ for\ part\-timers|salibandy\ ticket\ benefit\ for\ part\-time\ staff|salibandy\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ salibandy\ ticket\ benefit|complimentary\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ for\ vendors|salibandy\ ticket\ benefits\ for\ vendors|salibandy\ ticket\ benefit\ onsite|salibandy\ ticket\ benefits\ onsite|salibandy\ ticket\ benefit\ on\-site|salibandy\ ticket\ benefit\ for\ seasonal\ staff|salibandy\ ticket\ benefits\ for\ seasonal\ staff|salibandy\ ticket\ benefit\ for\ temporary\ staff|salibandy\ ticket\ benefits\ for\ temporary\ staff|salibandy\ ticket\ benefit\ for\ contract\ staff|salibandy\ ticket\ benefits\ for\ contract\ staff|salibandy\ ticket\ benefits\ for\ on\-site\ staff|salibandy\ ticket\ benefits\ for\ on\-site\ employees|salibandy\ ticket\ benefits\ for\ hybrid\ staff|salibandy\ ticket\ benefits\ for\ hybrid\ employees|salibandy\ ticket\ benefit\ for\ hybrid\ team|salibandy\ ticket\ benefits\ for\ hybrid\ team|salibandy\ ticket\ benefits\ for\ remote\ workers|salibandy\ ticket\ benefit\ for\ on\-site\ team|salibandy\ ticket\ benefits\ for\ on\-site\ team|salibandy\ ticket\ benefit\ for\ on\-site\ workers|salibandy\ ticket\ benefits\ for\ on\-site\ workers|salibandy\ ticket\ benefit\ included\ for\ everyone|salibandy\ ticket\ benefits\ included\ for\ everyone|salibandy\ ticket\ benefit\ \(free\)|salibandy\ ticket\ benefits\ \(free\)|salibandy\ ticket\ benefit\ for\ seasonal\ employees|salibandy\ ticket\ benefit\ for\ temporary\ employees|seasonal\ salibandy\ ticket\ benefit|temporary\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\ for\ seasonal\ workers|salibandy\ ticket\ benefits\ for\ seasonal\ workers|salibandy\ ticket\ benefit\ for\ contract\ workers|salibandy\ ticket\ benefits\ for\ contract\ workers|salibandy\ ticket\ benefit\ for\ hybrid\ workers|salibandy\ ticket\ benefits\ for\ hybrid\ workers|salibandy\ ticket\ benefits\ for\ all\ workers|salibandy\ ticket\ benefit\ options|salibandy\ ticket\ benefits\ options|salibandy\ ticket\ benefit\ option|salibandy\ ticket\ benefit\ for\ volunteers|salibandy\ ticket\ benefits\ for\ volunteers|salibandy\ ticket\ benefits\?|salibandy\ ticket\ benefits:|salibandy\ ticket\ benefits\.|salibandy\ ticket\ benefits!|salibandy\ ticket\ benefits\)|salibandy\ ticket\ benefit\ included\ for\ all|employees\ salibandy\ ticket\ benefit|employees\ salibandy\ ticket\ benefits|a\ salibandy\ ticket\ benefit\ for\ employees|a\ salibandy\ ticket\ benefit\ for\ staff|the\ salibandy\ ticket\ benefit\ for\ employees|the\ salibandy\ ticket\ benefit\ for\ staff|salibandy\ ticket\ benefit\ for\ the\ whole\ team|salibandy\ ticket\ benefits\ for\ the\ whole\ team|salibandy\ ticket\ benefit\ for\ everybody|salibandy\ ticket\ benefits\ for\ everybody|paid\ salibandy\ ticket\ benefit|paid\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ reimbursement|salibandy\ ticket\ benefits\ reimbursement|salibandy\ ticket\ benefit\ for\ new\ staff|salibandy\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ salibandy\ ticket\ benefit|includes\ generous\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\ for\ new\ employees|salibandy\ ticket\ benefits\ for\ new\ employees|salibandy\ ticket\ benefit\ for\ all|salibandy\ ticket\ benefits\ for\ all|salibandy\ ticket\ benefit\ for\ the\ staff|salibandy\ ticket\ benefits\ for\ the\ staff|salibandy\ ticket\ benefit\ for\ the\ employees|salibandy\ ticket\ benefits\ for\ the\ employees|salibandy\ ticket\ benefit\ for\ people|salibandy\ ticket\ benefits\ for\ people|salibandy\ ticket\ benefit\ for\ the\ office|salibandy\ ticket\ benefits\ for\ the\ office|offers\ salibandy\ ticket\ benefit|offers\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ at\ no\ cost|salibandy\ ticket\ benefits\ at\ no\ cost|salibandy\ ticket\ benefit\ annually|salibandy\ ticket\ benefits\ annually|salibandy\ ticket\ benefit\ yearly|salibandy\ ticket\ benefits\ yearly|salibandy\ ticket\ benefit\ for\ staff\ members|salibandy\ ticket\ benefits\ for\ staff\ members|salibandy\ ticket\ benefit\ of\ \$75|salibandy\ ticket\ benefit\ of\ \$150|salibandy\ ticket\ benefit\ of\ \$1000|yearly\ salibandy\ ticket\ benefit|yearly\ salibandy\ ticket\ benefits|we\ offer\ a\ salibandy\ ticket\ benefit|we\ offer\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\ applies|salibandy\ ticket\ benefits\ apply|salibandy\ ticket\ benefit\ eligibility|salibandy\ ticket\ benefits\ eligibility|salibandy\ ticket\ benefit\ for\ freelancers|salibandy\ ticket\ benefits\ for\ freelancers|salibandy\ ticket\ benefit\ for\ gig\ workers|salibandy\ ticket\ benefit\ for\ shift\ workers|salibandy\ ticket\ benefit\ for\ night\ staff|salibandy\ ticket\ benefit\ for\ weekend\ staff|salibandy\ ticket\ benefit\ for\ hourly\ staff|salibandy\ ticket\ benefit\ for\ managers|salibandy\ ticket\ benefit\ for\ directors|salibandy\ ticket\ benefit\ for\ drivers|salibandy\ ticket\ benefit\ for\ nurses|salibandy\ ticket\ benefit\ for\ trainees|salibandy\ ticket\ benefit\ for\ part\-time\ workers|salibandy\ ticket\ benefits\ for\ part\-time\ workers|salibandy\ ticket\ benefit\ for\ full\-time\ workers|salibandy\ ticket\ benefits\ for\ full\-time\ workers|salibandy\ ticket\ benefit\ for\ our\ contractors|salibandy\ ticket\ benefits\ for\ our\ contractors|salibandy\ ticket\ benefit\ of\ \$250|salibandy\ ticket\ benefit\ of\ \$300|salibandy\ ticket\ benefit\ worth\ \$100|salibandy\ ticket\ benefit\ worth\ \$500|salibandy\ ticket\ benefit\ up\ to\ \$100|salibandy\ ticket\ benefits\ up\ to\ \$100|salibandy\ ticket\ benefit\ \(monthly\)|salibandy\ ticket\ benefits\ \(monthly\)|salibandy\ ticket\ benefit\ \(remote\)|salibandy\ ticket\ benefit\ \(for\ employees\)|salibandy\ ticket\ benefit\ subsidy|salibandy\ ticket\ benefit\ discount|salibandy\ ticket\ benefit\ voucher|subsidized\ salibandy\ ticket\ benefit|subsidized\ salibandy\ ticket\ benefits|company\ salibandy\ ticket\ benefit|company\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ –\ program|salibandy\ ticket\ benefit\ –\ included|salibandy\ ticket\ benefit!!|salibandy\ ticket\ benefits!!|salibandy\ ticket\ benefit!\?|salibandy\ ticket\ benefit\ for\ students|salibandy\ ticket\ benefits\ for\ students|salibandy\ ticket\ benefit\ for\ learners|salibandy\ ticket\ benefits\ for\ learners|salibandy\ ticket\ benefit\ for\ pupils|salibandy\ ticket\ benefit\ for\ teachers|salibandy\ ticket\ benefit\ for\ parents|salibandy\ ticket\ benefit\ for\ graduates|salibandy\ ticket\ benefit\ for\ alumni|salibandy\ ticket\ benefit\ for\ a\ student|student\ salibandy\ ticket\ benefit|student\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ credit|salibandy\ ticket\ benefits\ credit|salibandy\ ticket\ benefit\ credits|salibandy\ ticket\ benefit\ worth\ \$250|salibandy\ ticket\ benefits\ worth\ \$250|salibandy\ ticket\ benefit\ worth\ \$50|salibandy\ ticket\ benefit\ worth\ \$200|salibandy\ ticket\ benefit\ worth\ \$75|salibandy\ ticket\ benefit\ worth\ \$150|salibandy\ ticket\ benefit\ of\ \$500|salibandy\ ticket\ benefits\ of\ \$500|salibandy\ ticket\ benefit\ up\ to\ \$250|salibandy\ ticket\ benefits\ up\ to\ \$250|salibandy\ ticket\ benefit\ allowance|salibandy\ ticket\ benefits\ allowance|salibandy\ ticket\ benefit\ cashback|salibandy\ ticket\ benefit\ rebate|salibandy\ ticket\ benefit\ refund|salibandy\ ticket\ benefit\-programs|salibandy\ ticket\ benefits\-programs|salibandy\ ticket\ benefit\-plans|salibandy\ ticket\ benefit\-packages|salibandy\ ticket\ benefit–program|salibandy\ ticket\ benefit–programs|salibandy\ ticket\ benefit–plan|salibandy\ ticket\ benefit–plans|salibandy\ ticket\ benefit–package|salibandy\ ticket\ benefit–packages|salibandy\ ticket\ benefits–program|salibandy\ ticket\ benefits–programs|salibandy\ ticket\ benefit—program|salibandy\ ticket\ benefit—programs|salibandy\ ticket\ benefit—plan|salibandy\ ticket\ benefit—package|salibandy\ ticket\ benefit\ \(staff\)|salibandy\ ticket\ benefits\ \(staff\)|salibandy\ ticket\ benefit\ \(employees\)|salibandy\ ticket\ benefit\ \(team\)|salibandy\ ticket\ benefit\ \(all\ staff\)|salibandy\ ticket\ benefit\ \(everyone\)|salibandy\ ticket\ benefit\ \(for\ staff\)|no\ salibandy\ ticket\ benefit|no\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ policy|salibandy\ ticket\ benefits\ policy|salibandy\ ticket\ benefit\ policies|salibandy\ ticket\ benefits–plan|salibandy\ ticket\ benefits–plans|salibandy\ ticket\ benefits–package|salibandy\ ticket\ benefits–packages|salibandy\ ticket\ benefits—program|salibandy\ ticket\ benefits—programs|salibandy\ ticket\ benefits—plan|salibandy\ ticket\ benefits—plans|salibandy\ ticket\ benefits—package|salibandy\ ticket\ benefits—packages|salibandy\ ticket\ benefit—plans|salibandy\ ticket\ benefit—packages|salibandy\ ticket\ benefit\-perk|salibandy\ ticket\ benefit\-perks|salibandy\ ticket\ benefits\-perk|salibandy\ ticket\ benefit\-scheme|salibandy\ ticket\ benefit\-schemes|salibandy\ ticket\ benefit\-option|salibandy\ ticket\ benefit\-options|salibandy\ ticket\ benefit\-policy|salibandy\ ticket\ benefit\-policies|salibandy\ ticket\ benefit\-entitlement|salibandy\ ticket\ benefit\-reimbursement|salibandy\ ticket\ benefit\-stipend|salibandy\ ticket\ benefit\-allowance|a\ salibandy\ ticket\ benefit\ plan|a\ salibandy\ ticket\ benefit\ plans|a\ salibandy\ ticket\ benefit\ package|a\ salibandy\ ticket\ benefit\ packages|a\ salibandy\ ticket\ benefits\ plan|a\ salibandy\ ticket\ benefits\ package|a\ salibandy\ ticket\ benefit\ perk|a\ salibandy\ ticket\ benefit\ scheme|a\ salibandy\ ticket\ benefit\ policy|the\ salibandy\ ticket\ benefit\ plan|the\ salibandy\ ticket\ benefit\ package|the\ salibandy\ ticket\ benefits\ plan|the\ salibandy\ ticket\ benefits\ package|the\ salibandy\ ticket\ benefit\ perk|the\ salibandy\ ticket\ benefit\ scheme|salibandy\ ticket\ benefit\ today|salibandy\ ticket\ benefits\ today|salibandy\ ticket\ benefit\ now|salibandy\ ticket\ benefits\ now|salibandy\ ticket\ benefit\ plan\ today|salibandy\ ticket\ benefit\ program\ today|salibandy\ ticket\ benefit\ of\ \$400|salibandy\ ticket\ benefits\ of\ \$400|salibandy\ ticket\ benefit\ worth\ \$400|salibandy\ ticket\ benefits\ worth\ \$400|salibandy\ ticket\ benefit\ up\ to\ \$400|salibandy\ ticket\ benefits\ up\ to\ \$400|salibandy\ ticket\ benefit\ of\ \$600|salibandy\ ticket\ benefits\ of\ \$600|salibandy\ ticket\ benefit\ worth\ \$600|salibandy\ ticket\ benefits\ worth\ \$600|salibandy\ ticket\ benefit\ up\ to\ \$600|salibandy\ ticket\ benefits\ up\ to\ \$600|salibandy\ ticket\ benefit\ of\ \$800|salibandy\ ticket\ benefits\ of\ \$800|salibandy\ ticket\ benefit\ worth\ \$800|salibandy\ ticket\ benefits\ worth\ \$800|salibandy\ ticket\ benefit\ up\ to\ \$800|salibandy\ ticket\ benefits\ up\ to\ \$800|salibandy\ ticket\ benefit\ for\ dads|salibandy\ ticket\ benefits\ for\ dads|salibandy\ ticket\ benefit\ for\ fathers|salibandy\ ticket\ benefits\ for\ fathers|salibandy\ ticket\ benefits\ for\ parents|salibandy\ ticket\ benefit\ for\ crew|salibandy\ ticket\ benefits\ for\ crew|salibandy\ ticket\ benefit\ for\ aides|salibandy\ ticket\ benefits\ for\ aides|salibandy\ ticket\ benefit\ for\ temps|salibandy\ ticket\ benefits\ for\ temps|salibandy\ ticket\ benefit\ for\ helpers|salibandy\ ticket\ benefits\ for\ helpers|salibandy\ ticket\ benefit\ for\ apprentices|salibandy\ ticket\ benefits\ for\ apprentices|salibandy\ ticket\ benefit\ for\ applicants|salibandy\ ticket\ benefits\ for\ applicants|salibandy\ ticket\ benefit\ for\ candidates|salibandy\ ticket\ benefits\ for\ candidates|salibandy\ ticket\ benefit\ for\ executives|salibandy\ ticket\ benefits\ for\ executives|salibandy\ ticket\ benefit\ bonus|salibandy\ ticket\ benefits\ bonus|salibandy\ ticket\ benefit\ grant|salibandy\ ticket\ benefits\ grant|salibandy\ ticket\ benefit\ points|salibandy\ ticket\ benefits\ points|salibandy\ ticket\ benefit\ reward|salibandy\ ticket\ benefits\ reward|salibandy\ ticket\ benefit\ coverage|salibandy\ ticket\ benefits\ coverage|salibandy\ ticket\ benefit\ fund|salibandy\ ticket\ benefits\ fund|salibandy\ ticket\ benefit\ support|salibandy\ ticket\ benefits\ support|additional\ salibandy\ ticket\ benefit|additional\ salibandy\ ticket\ benefits|extra\ salibandy\ ticket\ benefit|extra\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ \$400|salibandy\ ticket\ benefits\ \$400|salibandy\ ticket\ benefit\ \$600|salibandy\ ticket\ benefits\ \$600|salibandy\ ticket\ benefit\ \$800|salibandy\ ticket\ benefits\ \$800|salibandy\ ticket\ benefit\ \$900|salibandy\ ticket\ benefits\ \$900|salibandy\ ticket\ benefit\ of\ \$900|salibandy\ ticket\ benefits\ of\ \$900|salibandy\ ticket\ benefit\ worth\ \$900|salibandy\ ticket\ benefits\ worth\ \$900|salibandy\ ticket\ benefit\ up\ to\ \$900|salibandy\ ticket\ benefits\ up\ to\ \$900|salibandy\ ticket\ benefit\ for\ moms|salibandy\ ticket\ benefits\ for\ moms|salibandy\ ticket\ benefit\ for\ mothers|salibandy\ ticket\ benefits\ for\ mothers|salibandy\ ticket\ benefit\ for\ kids|salibandy\ ticket\ benefits\ for\ kids|salibandy\ ticket\ benefit\ for\ children|salibandy\ ticket\ benefits\ for\ children|salibandy\ ticket\ benefit\ for\ seniors|salibandy\ ticket\ benefits\ for\ seniors|salibandy\ ticket\ benefit\ for\ retirees|salibandy\ ticket\ benefits\ for\ retirees|salibandy\ ticket\ benefit\ for\ veterans|salibandy\ ticket\ benefits\ for\ veterans|salibandy\ ticket\ benefit\ for\ spouses|salibandy\ ticket\ benefits\ for\ spouses|salibandy\ ticket\ benefit\ for\ partners|salibandy\ ticket\ benefits\ for\ partners|salibandy\ ticket\ benefit\ for\ families|salibandy\ ticket\ benefits\ for\ families|salibandy\ ticket\ benefit\ for\ dependents|salibandy\ ticket\ benefits\ for\ dependents|salibandy\ ticket\ benefit\ card|salibandy\ ticket\ benefits\ card|salibandy\ ticket\ benefit\ pass|salibandy\ ticket\ benefits\ pass|salibandy\ ticket\ benefit\ access|salibandy\ ticket\ benefits\ access|salibandy\ ticket\ benefit\ entry|salibandy\ ticket\ benefits\ entry|salibandy\ ticket\ benefit\ \$1000|salibandy\ ticket\ benefits\ \$1000|salibandy\ ticket\ benefit\ worth\ \$1000|salibandy\ ticket\ benefits\ worth\ \$1000|salibandy\ ticket\ benefit\ up\ to\ \$1000|salibandy\ ticket\ benefits\ up\ to\ \$1000|salibandy\ ticket\ benefit\ \$125|salibandy\ ticket\ benefits\ \$125|salibandy\ ticket\ benefit\ \$175|salibandy\ ticket\ benefits\ \$175|salibandy\ ticket\ benefit\ for\ grandparents|salibandy\ ticket\ benefits\ for\ grandparents|salibandy\ ticket\ benefit\ for\ toddlers|salibandy\ ticket\ benefits\ for\ toddlers|salibandy\ ticket\ benefit\ for\ infants|salibandy\ ticket\ benefits\ for\ infants|salibandy\ ticket\ benefit\ for\ babies|salibandy\ ticket\ benefits\ for\ babies|salibandy\ ticket\ benefit\ for\ teens|salibandy\ ticket\ benefits\ for\ teens|salibandy\ ticket\ benefit\ for\ teenagers|salibandy\ ticket\ benefits\ for\ teenagers|salibandy\ ticket\ benefit\ for\ adults|salibandy\ ticket\ benefits\ for\ adults|salibandy\ ticket\ benefit\ for\ women|salibandy\ ticket\ benefits\ for\ women|salibandy\ ticket\ benefit\ for\ men|salibandy\ ticket\ benefits\ for\ men|salibandy\ ticket\ benefit\ for\ girls|salibandy\ ticket\ benefits\ for\ girls|salibandy\ ticket\ benefit\ for\ boys|salibandy\ ticket\ benefits\ for\ boys|salibandy\ ticket\ benefit\ ticket|salibandy\ ticket\ benefits\ ticket|salibandy\ ticket\ benefits\ voucher|salibandy\ ticket\ benefit\ membership|salibandy\ ticket\ benefits\ membership|salibandy\ ticket\ benefit\ subscription|salibandy\ ticket\ benefits\ subscription|salibandy\ ticket\ benefit\ \$1500|salibandy\ ticket\ benefits\ \$1500|salibandy\ ticket\ benefit\ worth\ \$1500|salibandy\ ticket\ benefits\ worth\ \$1500|salibandy\ ticket\ benefit\ up\ to\ \$1500|salibandy\ ticket\ benefits\ up\ to\ \$1500|salibandy\ ticket\ benefit\ \$225|salibandy\ ticket\ benefits\ \$225|salibandy\ ticket\ benefit\ \$275|salibandy\ ticket\ benefits\ \$275|salibandy\ ticket\ benefit\ is\ included|salibandy\ ticket\ benefits\ are\ included|salibandy\ ticket\ benefit\ is\ provided|salibandy\ ticket\ benefits\ are\ provided|salibandy\ ticket\ benefit\ \-\ included|salibandy\ ticket\ benefits\ \-\ included|salibandy\ ticket\ benefit\ \-\ provided|salibandy\ ticket\ benefits\ \-\ provided|a\ monthly\ salibandy\ ticket\ benefit|a\ monthly\ salibandy\ ticket\ benefits|the\ monthly\ salibandy\ ticket\ benefit|salibandy\ ticket\ benefit\ per\ month|salibandy\ ticket\ benefits\ per\ month|salibandy\ ticket\ benefit\ per\ year|salibandy\ ticket\ benefits\ per\ year|salibandy\ ticket\ benefit\ \(worth\ \$100\)|salibandy\ ticket\ benefits\ \(worth\ \$100\)|salibandy\ ticket\ benefit\ \&\ more|salibandy\ ticket\ benefits\ \&\ more|salibandy\ ticket\ benefit\ from\ day\ one|salibandy\ ticket\ benefits\ from\ day\ one|salibandy\ ticket\ benefit\ for\ every\ employee|salibandy\ ticket\ benefits\ for\ every\ employee|salibandy\ ticket\ benefit\ for\ each\ employee|salibandy\ ticket\ benefits\ for\ each\ employee|salibandy\ ticket\ benefit\ for\ every\ worker|salibandy\ ticket\ benefits\ for\ every\ worker|salibandy\ ticket\ benefit\ for\ each\ worker|salibandy\ ticket\ benefits\ for\ each\ worker|salibandy\ ticket\ benefit\ for\ employee|salibandy\ ticket\ benefits\ for\ employee|salibandy\ ticket\ benefit\ for\ worker|salibandy\ ticket\ benefits\ for\ worker|salibandy\ ticket\ benefit\ for\ all\ the\ staff|salibandy\ ticket\ benefits\ for\ all\ the\ staff|salibandy\ ticket\ benefit\ for\ all\ the\ employees|salibandy\ ticket\ benefits\ for\ all\ the\ employees|salibandy\ ticket\ benefit\ perks|salibandy\ ticket\ benefits\ perks|salibandy\ ticket\ benefit\ weekly|salibandy\ ticket\ benefits\ weekly|salibandy\ ticket\ benefit\ \$700|salibandy\ ticket\ benefits\ \$700|salibandy\ ticket\ benefit\ \$500|salibandy\ ticket\ benefits\ \$500|salibandy\ ticket\ benefit\ worth\ \$950|salibandy\ ticket\ benefits\ worth\ \$950|salibandy\ ticket\ benefit\ worth\ \$700|salibandy\ ticket\ benefits\ worth\ \$700|salibandy\ ticket\ benefit\ up\ to\ \$700|salibandy\ ticket\ benefits\ up\ to\ \$700|salibandy\ ticket\ benefit\ for\ sons|salibandy\ ticket\ benefits\ for\ sons|salibandy\ ticket\ benefit\ for\ daughters|salibandy\ ticket\ benefits\ for\ daughters|salibandy\ ticket\ benefit\ for\ siblings|salibandy\ ticket\ benefits\ for\ siblings|salibandy\ ticket\ benefit\ for\ brothers|salibandy\ ticket\ benefits\ for\ brothers|salibandy\ ticket\ benefit\ for\ sisters|salibandy\ ticket\ benefits\ for\ sisters|salibandy\ ticket\ benefit\ for\ husbands|salibandy\ ticket\ benefits\ for\ husbands|salibandy\ ticket\ benefit\ for\ wives|salibandy\ ticket\ benefits\ for\ wives|salibandy\ ticket\ benefit\ for\ grandchildren|salibandy\ ticket\ benefits\ for\ grandchildren|salibandy\ ticket\ benefit\ for\ nieces|salibandy\ ticket\ benefits\ for\ nieces|salibandy\ ticket\ benefit\ for\ nephews|salibandy\ ticket\ benefits\ for\ nephews|salibandy\ ticket\ benefit\ for\ uncles|salibandy\ ticket\ benefits\ for\ uncles|salibandy\ ticket\ benefit\ for\ aunts|salibandy\ ticket\ benefits\ for\ aunts|salibandy\ ticket\ benefit\ for\ cousins|salibandy\ ticket\ benefits\ for\ cousins|salibandy\ ticket\ benefit\ wallet|salibandy\ ticket\ benefits\ wallet|salibandy\ ticket\ benefit\ gift|salibandy\ ticket\ benefits\ gift|salibandy\ ticket\ benefit\ coupon|salibandy\ ticket\ benefits\ coupon|salibandy\ ticket\ benefit\ deal|salibandy\ ticket\ benefits\ deal|salibandy\ ticket\ benefit\ credit\ card|salibandy\ ticket\ benefits\ credit\ card|salibandy\ ticket\ benefit\ gift\ card|salibandy\ ticket\ benefits\ gift\ card|salibandy\ ticket\ benefit\ \$2000|salibandy\ ticket\ benefits\ \$2000|salibandy\ ticket\ benefit\ worth\ \$2000|salibandy\ ticket\ benefits\ worth\ \$2000|salibandy\ ticket\ benefit\ up\ to\ \$2000|salibandy\ ticket\ benefits\ up\ to\ \$2000|salibandy\ ticket\ benefit\ \$325|salibandy\ ticket\ benefits\ \$325|salibandy\ ticket\ benefit\ \$375|salibandy\ ticket\ benefits\ \$375|salibandy\ ticket\ benefit…|salibandy\ ticket\ benefits…|salibandy\ ticket\ benefit\ …|salibandy\ ticket\ benefits\ …|salibandy\ ticket\ benefit\-|salibandy\ ticket\ benefits\-|salibandy\ ticket\ benefit\ \-|salibandy\ ticket\ benefits\ \-|salibandy\ ticket\ benefit–|salibandy\ ticket\ benefits–|salibandy\ ticket\ benefit—|salibandy\ ticket\ benefits—|salibandy\ ticket\ benefit\ wallet\ for\ employees|salibandy\ ticket\ benefits\ wallet\ for\ employees|salibandy\ ticket\ benefit\ wallet\ for\ staff|salibandy\ ticket\ benefits\ wallet\ for\ staff|salibandy\ ticket\ benefit\ for\ in\-laws|salibandy\ ticket\ benefits\ for\ in\-laws|salibandy\ ticket\ benefit\ for\ stepchildren|salibandy\ ticket\ benefits\ for\ stepchildren|salibandy\ ticket\ benefit\ for\ stepkids|salibandy\ ticket\ benefits\ for\ stepkids|salibandy\ ticket\ benefit\ for\ foster\ children|salibandy\ ticket\ benefits\ for\ foster\ children|salibandy\ ticket\ benefit\ for\ adopted\ children|salibandy\ ticket\ benefits\ for\ adopted\ children|salibandy\ ticket\ benefit\ for\ godchildren|salibandy\ ticket\ benefits\ for\ godchildren|salibandy\ ticket\ benefit\ for\ grandsons|salibandy\ ticket\ benefits\ for\ grandsons|salibandy\ ticket\ benefit\ for\ granddaughters|salibandy\ ticket\ benefits\ for\ granddaughters|salibandy\ ticket\ benefit\ for\ great\-grandchildren|salibandy\ ticket\ benefits\ for\ great\-grandchildren|salibandy\ ticket\ benefit\ for\ parents\-in\-law|salibandy\ ticket\ benefits\ for\ parents\-in\-law|salibandy\ ticket\ benefit\ for\ mothers\-in\-law|salibandy\ ticket\ benefits\ for\ mothers\-in\-law|salibandy\ ticket\ benefit\ for\ fathers\-in\-law|salibandy\ ticket\ benefits\ for\ fathers\-in\-law|salibandy\ ticket\ benefit\ for\ sisters\-in\-law|salibandy\ ticket\ benefits\ for\ sisters\-in\-law|salibandy\ ticket\ benefit\ for\ brothers\-in\-law|salibandy\ ticket\ benefits\ for\ brothers\-in\-law|salibandy\ ticket\ benefit\ check|salibandy\ ticket\ benefits\ check|salibandy\ ticket\ benefit\ payout|salibandy\ ticket\ benefits\ payout|salibandy\ ticket\ benefit\ app|salibandy\ ticket\ benefits\ app|salibandy\ ticket\ benefit\ portal|salibandy\ ticket\ benefits\ portal|salibandy\ ticket\ benefit\ account|salibandy\ ticket\ benefits\ account|salibandy\ ticket\ benefit\ balance|salibandy\ ticket\ benefits\ balance|salibandy\ ticket\ benefit\ \$2500|salibandy\ ticket\ benefits\ \$2500|salibandy\ ticket\ benefit\ worth\ \$2500|salibandy\ ticket\ benefits\ worth\ \$2500|salibandy\ ticket\ benefit\ up\ to\ \$2500|salibandy\ ticket\ benefits\ up\ to\ \$2500|salibandy\ ticket\ benefit\ \$100|salibandy\ ticket\ benefits\ \$100|salibandy\ ticket\ benefit\ \$425|salibandy\ ticket\ benefits\ \$425|salibandy\ ticket\ benefit\ \$475|salibandy\ ticket\ benefits\ \$475|salibandy\ ticket\ benefit\ each\ month|salibandy\ ticket\ benefits\ each\ month|salibandy\ ticket\ benefit\ every\ month|salibandy\ ticket\ benefits\ every\ month|salibandy\ ticket\ benefit\ each\ year|salibandy\ ticket\ benefits\ each\ year|salibandy\ ticket\ benefit\ every\ year|salibandy\ ticket\ benefits\ every\ year|salibandy\ ticket\ benefit\ each\ week|salibandy\ ticket\ benefits\ each\ week|salibandy\ ticket\ benefit\ every\ week|salibandy\ ticket\ benefits\ every\ week|salibandy\ ticket\ benefit\ each\ day|salibandy\ ticket\ benefits\ each\ day|salibandy\ ticket\ benefit\ every\ day|salibandy\ ticket\ benefits\ every\ day|salibandy\ ticket\ benefit\ per\ week|salibandy\ ticket\ benefits\ per\ week|salibandy\ ticket\ benefit\ per\ day|salibandy\ ticket\ benefits\ per\ day|salibandy\ ticket\ benefit;|salibandy\ ticket\ benefits;|salibandy\ ticket\ benefit,|salibandy\ ticket\ benefits,|salibandy\ ticket\ benefit\ check\ for\ employees|salibandy\ ticket\ benefits\ check\ for\ employees|salibandy\ ticket\ benefit\ account\ for\ staff|salibandy\ ticket\ benefits\ account\ for\ staff|free\ salibandy\ ticket\ benefits\ for\ all\ staff|free\ salibandy\ ticket\ benefit\ for\ all\ employees|free\ salibandy\ ticket\ benefits\ for\ all\ employees|free\ salibandy\ ticket\ benefits\ for\ team|free\ salibandy\ ticket\ benefit\ for\ volunteers|free\ salibandy\ ticket\ benefits\ for\ volunteers|free\ salibandy\ ticket\ benefit\ for\ workers|free\ salibandy\ ticket\ benefits\ for\ workers|free\ salibandy\ ticket\ benefit\ for\ everyone|free\ salibandy\ ticket\ benefits\ for\ everyone|free\ salibandy\ ticket\ benefit\ for\ team\ members|free\ salibandy\ ticket\ benefits\ for\ team\ members|free\ salibandy\ ticket\ benefit\ for\ colleagues|free\ salibandy\ ticket\ benefits\ for\ colleagues|includes\ salibandy\ ticket\ benefit\ for\ staff|includes\ salibandy\ ticket\ benefits\ for\ staff|includes\ salibandy\ ticket\ benefit\ for\ employees|includes\ salibandy\ ticket\ benefits\ for\ employees|includes\ salibandy\ ticket\ benefit\ for\ all\ staff|includes\ salibandy\ ticket\ benefits\ for\ all\ staff|includes\ salibandy\ ticket\ benefit\ for\ all\ employees|includes\ salibandy\ ticket\ benefits\ for\ all\ employees|includes\ salibandy\ ticket\ benefit\ for\ team|includes\ salibandy\ ticket\ benefits\ for\ team|includes\ salibandy\ ticket\ benefit\ for\ volunteers|includes\ salibandy\ ticket\ benefits\ for\ volunteers|includes\ salibandy\ ticket\ benefit\ for\ workers|includes\ salibandy\ ticket\ benefits\ for\ workers|includes\ salibandy\ ticket\ benefit\ for\ everyone|includes\ salibandy\ ticket\ benefits\ for\ everyone|includes\ salibandy\ ticket\ benefit\ for\ team\ members|includes\ salibandy\ ticket\ benefits\ for\ team\ members|includes\ salibandy\ ticket\ benefit\ for\ colleagues|includes\ salibandy\ ticket\ benefits\ for\ colleagues|with\ salibandy\ ticket\ benefit\ for\ staff|with\ salibandy\ ticket\ benefits\ for\ staff|with\ salibandy\ ticket\ benefit\ for\ employees|with\ salibandy\ ticket\ benefits\ for\ employees|with\ salibandy\ ticket\ benefit\ for\ all\ staff|with\ salibandy\ ticket\ benefits\ for\ all\ staff|with\ salibandy\ ticket\ benefit\ for\ all\ employees|with\ salibandy\ ticket\ benefits\ for\ all\ employees|with\ salibandy\ ticket\ benefit\ for\ team|with\ salibandy\ ticket\ benefits\ for\ team|with\ salibandy\ ticket\ benefit\ for\ volunteers|with\ salibandy\ ticket\ benefits\ for\ volunteers|with\ salibandy\ ticket\ benefit\ for\ workers|with\ salibandy\ ticket\ benefits\ for\ workers|with\ salibandy\ ticket\ benefit\ for\ everyone|with\ salibandy\ ticket\ benefits\ for\ everyone|with\ salibandy\ ticket\ benefit\ for\ team\ members|with\ salibandy\ ticket\ benefits\ for\ team\ members|with\ salibandy\ ticket\ benefit\ for\ colleagues|with\ salibandy\ ticket\ benefits\ for\ colleagues|our\ salibandy\ ticket\ benefits\ for\ employees|our\ salibandy\ ticket\ benefit\ for\ all\ staff|our\ salibandy\ ticket\ benefits\ for\ all\ staff|our\ salibandy\ ticket\ benefit\ for\ all\ employees|our\ salibandy\ ticket\ benefits\ for\ all\ employees|our\ salibandy\ ticket\ benefits\ for\ team|our\ salibandy\ ticket\ benefit\ for\ volunteers|our\ salibandy\ ticket\ benefits\ for\ volunteers|our\ salibandy\ ticket\ benefit\ for\ workers|our\ salibandy\ ticket\ benefits\ for\ workers|our\ salibandy\ ticket\ benefit\ for\ everyone|our\ salibandy\ ticket\ benefits\ for\ everyone|our\ salibandy\ ticket\ benefit\ for\ team\ members|our\ salibandy\ ticket\ benefits\ for\ team\ members|our\ salibandy\ ticket\ benefit\ for\ colleagues|our\ salibandy\ ticket\ benefits\ for\ colleagues|your\ salibandy\ ticket\ benefits\ for\ staff|your\ salibandy\ ticket\ benefit\ for\ employees|your\ salibandy\ ticket\ benefits\ for\ employees|your\ salibandy\ ticket\ benefit\ for\ all\ staff|your\ salibandy\ ticket\ benefits\ for\ all\ staff|your\ salibandy\ ticket\ benefit\ for\ all\ employees|your\ salibandy\ ticket\ benefits\ for\ all\ employees|your\ salibandy\ ticket\ benefit\ for\ team|your\ salibandy\ ticket\ benefits\ for\ team|your\ salibandy\ ticket\ benefit\ for\ volunteers|your\ salibandy\ ticket\ benefits\ for\ volunteers|your\ salibandy\ ticket\ benefit\ for\ workers|your\ salibandy\ ticket\ benefits\ for\ workers|your\ salibandy\ ticket\ benefit\ for\ everyone|your\ salibandy\ ticket\ benefits\ for\ everyone|your\ salibandy\ ticket\ benefit\ for\ team\ members|your\ salibandy\ ticket\ benefits\ for\ team\ members|your\ salibandy\ ticket\ benefit\ for\ colleagues|your\ salibandy\ ticket\ benefits\ for\ colleagues|salibandy\ ticket\ benefit\ for\ widows|salibandy\ ticket\ benefits\ for\ widows|salibandy\ ticket\ benefit\ for\ widowers|salibandy\ ticket\ benefits\ for\ widowers|salibandy\ ticket\ benefit\ for\ orphans|salibandy\ ticket\ benefits\ for\ orphans|salibandy\ ticket\ benefit\ for\ foster\ parents|salibandy\ ticket\ benefits\ for\ foster\ parents|salibandy\ ticket\ benefit\ for\ single\ parents|salibandy\ ticket\ benefits\ for\ single\ parents|salibandy\ ticket\ benefit\ for\ new\ parents|salibandy\ ticket\ benefits\ for\ new\ parents|salibandy\ ticket\ benefit\ for\ expecting\ mothers|salibandy\ ticket\ benefits\ for\ expecting\ mothers|salibandy\ ticket\ benefit\ for\ pregnant\ women|salibandy\ ticket\ benefits\ for\ pregnant\ women|salibandy\ ticket\ benefit\ helpline|salibandy\ ticket\ benefits\ helpline|salibandy\ ticket\ benefit\ hotline|salibandy\ ticket\ benefits\ hotline|salibandy\ ticket\ benefit\ center|salibandy\ ticket\ benefits\ center|salibandy\ ticket\ benefit\ centre|salibandy\ ticket\ benefits\ centre|salibandy\ ticket\ benefit\ office|salibandy\ ticket\ benefits\ office|salibandy\ ticket\ benefit\ desk|salibandy\ ticket\ benefits\ desk|salibandy\ ticket\ benefit\ line|salibandy\ ticket\ benefits\ line|salibandy\ ticket\ benefit\ \$3000|salibandy\ ticket\ benefits\ \$3000|salibandy\ ticket\ benefit\ worth\ \$3000|salibandy\ ticket\ benefits\ worth\ \$3000|salibandy\ ticket\ benefit\ up\ to\ \$3000|salibandy\ ticket\ benefits\ up\ to\ \$3000|salibandy\ ticket\ benefit\ \$525|salibandy\ ticket\ benefits\ \$525|salibandy\ ticket\ benefit\ \$575|salibandy\ ticket\ benefits\ \$575|salibandy\ ticket\ benefit\ twice\ a\ month|salibandy\ ticket\ benefits\ twice\ a\ month|salibandy\ ticket\ benefit\ twice\ a\ year|salibandy\ ticket\ benefits\ twice\ a\ year|salibandy\ ticket\ benefit\ once\ a\ month|salibandy\ ticket\ benefits\ once\ a\ month|salibandy\ ticket\ benefit\ once\ a\ year|salibandy\ ticket\ benefits\ once\ a\ year|salibandy\ ticket\ benefit\.\.|salibandy\ ticket\ benefits\.\.|free\ salibandy\-ticket\ benefit|free\ salibandy\-ticket\ benefits|includes\ salibandy\-ticket\ benefit|includes\ salibandy\-ticket\ benefits|with\ salibandy\-ticket\ benefit|with\ salibandy\-ticket\ benefits|our\ salibandy\-ticket\ benefit|our\ salibandy\-ticket\ benefits|your\ salibandy\-ticket\ benefit|your\ salibandy\-ticket\ benefits|a\ salibandy\-ticket\ benefits|the\ salibandy\-ticket\ benefit|monthly\ salibandy\-ticket\ benefit|monthly\ salibandy\-ticket\ benefits|annual\ salibandy\-ticket\ benefit|annual\ salibandy\-ticket\ benefits|generous\ salibandy\-ticket\ benefit|generous\ salibandy\-ticket\ benefits|paid\ salibandy\-ticket\ benefit|paid\ salibandy\-ticket\ benefits|salibandy\-ticket\ benefits\ for\ employees|salibandy\-ticket\ benefits\ for\ all\ staff|salibandy\-ticket\ benefits\ for\ all\ employees|salibandy\-ticket\ benefits\ for\ team|salibandy\-ticket\ benefit\ for\ volunteers|salibandy\-ticket\ benefits\ for\ volunteers|salibandy\-ticket\ benefit\ for\ workers|salibandy\-ticket\ benefits\ for\ workers|salibandy\-ticket\ benefit\ for\ everyone|salibandy\-ticket\ benefits\ for\ everyone|salibandy\-ticket\ benefit\ for\ team\ members|salibandy\-ticket\ benefits\ for\ team\ members|salibandy\-ticket\ benefit\ for\ colleagues|salibandy\-ticket\ benefits\ for\ colleagues|salibandy\-ticket\ benefit\ for\ contractors|salibandy\-ticket\ benefits\ for\ contractors|salibandy\-ticket\ benefit\ for\ interns|salibandy\-ticket\ benefits\ for\ interns|salibandy\-ticket\ benefit\ package|salibandy\-ticket\ benefits\ package|salibandy\-ticket\ benefit\ scheme|salibandy\-ticket\ benefits\ scheme|salibandy\-ticket\ benefit\ policy|salibandy\-ticket\ benefits\ policy|salibandy\-ticket\ benefit\ perk|salibandy\-ticket\ benefits\ perk|salibandy\-ticket\ benefit\ options|salibandy\-ticket\ benefits\ options|salibandy\ ticket\ benefit\ \$3500|salibandy\ ticket\ benefits\ \$3500|salibandy\ ticket\ benefit\ worth\ \$3500|salibandy\ ticket\ benefits\ worth\ \$3500|salibandy\ ticket\ benefit\ up\ to\ \$3500|salibandy\ ticket\ benefits\ up\ to\ \$3500|salibandy\ ticket\ benefit\ \$625|salibandy\ ticket\ benefits\ \$625|salibandy\ ticket\ benefit\ \$675|salibandy\ ticket\ benefits\ \$675|salibandy\ ticket\ benefit\ for\ stepparents|salibandy\ ticket\ benefits\ for\ stepparents|salibandy\ ticket\ benefit\ for\ stepmothers|salibandy\ ticket\ benefits\ for\ stepmothers|salibandy\ ticket\ benefit\ for\ stepfathers|salibandy\ ticket\ benefits\ for\ stepfathers|salibandy\ ticket\ benefit\ for\ godparents|salibandy\ ticket\ benefits\ for\ godparents|salibandy\ ticket\ benefit\ for\ godmothers|salibandy\ ticket\ benefits\ for\ godmothers|salibandy\ ticket\ benefit\ for\ godfathers|salibandy\ ticket\ benefits\ for\ godfathers|salibandy\ ticket\ benefit\ for\ boyfriends|salibandy\ ticket\ benefits\ for\ boyfriends|salibandy\ ticket\ benefit\ for\ girlfriends|salibandy\ ticket\ benefits\ for\ girlfriends|salibandy\ ticket\ benefit\ marketplace|salibandy\ ticket\ benefits\ marketplace|salibandy\ ticket\ benefit\ store|salibandy\ ticket\ benefits\ store|salibandy\ ticket\ benefit\ shop|salibandy\ ticket\ benefits\ shop|salibandy\ ticket\ benefit\ catalog|salibandy\ ticket\ benefits\ catalog|salibandy\ ticket\ benefit\ catalogue|salibandy\ ticket\ benefits\ catalogue|salibandy\ ticket\ benefit\ directory|salibandy\ ticket\ benefits\ directory|salibandy\ ticket\ benefit\ guide|salibandy\ ticket\ benefits\ guide|salibandy\ ticket\ benefit\ handbook|salibandy\ ticket\ benefits\ handbook|salibandy\ ticket\ benefit\ every\ other\ month|salibandy\ ticket\ benefits\ every\ other\ month|salibandy\ ticket\ benefit\ every\ other\ year|salibandy\ ticket\ benefits\ every\ other\ year|salibandy\ ticket\ benefit\ every\ other\ week|salibandy\ ticket\ benefits\ every\ other\ week|salibandy\ ticket\ benefit\ twice\ weekly|salibandy\ ticket\ benefits\ twice\ weekly|salibandy\ ticket\ benefit\ twice\ monthly|salibandy\ ticket\ benefits\ twice\ monthly|salibandy\ ticket\ benefit\ twice\ yearly|salibandy\ ticket\ benefits\ twice\ yearly|salibandy\ ticket\ benefit\ once\ weekly|salibandy\ ticket\ benefits\ once\ weekly|salibandy\ ticket\ benefits\.\.\.|"salibandy\ ticket\ benefit"|"salibandy\ ticket\ benefits"|'salibandy\ ticket\ benefit'|'salibandy\ ticket\ benefits'|“salibandy\ ticket\ benefit”|“salibandy\ ticket\ benefits”|‘salibandy\ ticket\ benefit’|‘salibandy\ ticket\ benefits’|\[salibandy\ ticket\ benefit\]|\[salibandy\ ticket\ benefits\]|\{salibandy\ ticket\ benefit\}|\{salibandy\ ticket\ benefits\}|«salibandy\ ticket\ benefit»|«salibandy\ ticket\ benefits»|\(salibandy\ ticket\ benefit|\(salibandy\ ticket\ benefits|\[salibandy\ ticket\ benefit|\[salibandy\ ticket\ benefits|salibandy​\ ticket\ benefit|salibandy​\ ticket\ benefits|salibandy\ ticket\ bene​fit|salibandy\ ticket\ bene​fits|salibandy‌\ ticket\ benefit|salibandy‌\ ticket\ benefits|salibandy\ ticket\ bene‌fit|salibandy\ ticket\ bene‌fits|salibandy‍\ ticket\ benefit|salibandy‍\ ticket\ benefits|salibandy\ ticket\ bene‍fit|salibandy\ ticket\ bene‍fits|salibandy­\ ticket\ benefit|salibandy­\ ticket\ benefits|salibandy\ ticket\ bene­fit|salibandy\ ticket\ bene­fits|salibandy⁠\ ticket\ benefit|salibandy⁠\ ticket\ benefits|salibandy\ ticket\ bene⁠fit|salibandy\ ticket\ bene⁠fits|salibandy﻿\ ticket\ benefit|salibandy﻿\ ticket\ benefits|salibandy\ ticket\ bene﻿fit|salibandy\ ticket\ bene﻿fits|salibandy\ ticket\ benefit\ \&\ perks|salibandy\ ticket\ benefits\ \&\ perks|salibandy\ ticket\ benefit\ \+\ perks|salibandy\ ticket\ benefits\ \+\ perks|salibandy\ ticket\ benefit\ \&\ benefits|salibandy\ ticket\ benefits\ \&\ benefits|salibandy\ ticket\ benefit\ \+\ benefits|salibandy\ ticket\ benefits\ \+\ benefits|salibandy\ ticket\ benefit\ \&\ extras|salibandy\ ticket\ benefits\ \&\ extras|salibandy\ ticket\ benefit\ \+\ extras|salibandy\ ticket\ benefits\ \+\ extras|plus\ salibandy\ ticket\ benefit|plus\ salibandy\ ticket\ benefits|plus\ salibandy\ ticket\ benefit\ program|plus\ salibandy\ ticket\ benefits\ program|also\ salibandy\ ticket\ benefit|also\ salibandy\ ticket\ benefits|also\ salibandy\ ticket\ benefit\ program|also\ salibandy\ ticket\ benefits\ program|our\ salibandy\ ticket\ benefit\ scheme|our\ salibandy\ ticket\ benefits\ scheme|our\ salibandy\ ticket\ benefit\ perk|our\ salibandy\ ticket\ benefits\ perk|your\ salibandy\ ticket\ benefits\ program|your\ salibandy\ ticket\ benefits\ plan|your\ salibandy\ ticket\ benefit\ package|your\ salibandy\ ticket\ benefits\ package|your\ salibandy\ ticket\ benefit\ scheme|your\ salibandy\ ticket\ benefits\ scheme|your\ salibandy\ ticket\ benefit\ perk|your\ salibandy\ ticket\ benefits\ perk|the\ salibandy\ ticket\ benefits\ program|the\ salibandy\ ticket\ benefits\ scheme|the\ salibandy\ ticket\ benefits\ perk|a\ salibandy\ ticket\ benefits\ scheme|a\ salibandy\ ticket\ benefits\ perk|free\ salibandy\ ticket\ benefit\ package|free\ salibandy\ ticket\ benefits\ package|free\ salibandy\ ticket\ benefit\ scheme|free\ salibandy\ ticket\ benefits\ scheme|free\ salibandy\ ticket\ benefit\ perk|free\ salibandy\ ticket\ benefits\ perk|staff\ salibandy\ ticket\ benefits\ program|staff\ salibandy\ ticket\ benefit\ plan|staff\ salibandy\ ticket\ benefits\ plan|staff\ salibandy\ ticket\ benefit\ package|staff\ salibandy\ ticket\ benefits\ package|staff\ salibandy\ ticket\ benefit\ scheme|staff\ salibandy\ ticket\ benefits\ scheme|staff\ salibandy\ ticket\ benefit\ perk|staff\ salibandy\ ticket\ benefits\ perk|employee\ salibandy\ ticket\ benefits\ plan|employee\ salibandy\ ticket\ benefit\ package|employee\ salibandy\ ticket\ benefits\ package|employee\ salibandy\ ticket\ benefit\ scheme|employee\ salibandy\ ticket\ benefits\ scheme|employee\ salibandy\ ticket\ benefit\ perk|employee\ salibandy\ ticket\ benefits\ perk|monthly\ salibandy\ ticket\ benefit\ scheme|monthly\ salibandy\ ticket\ benefits\ scheme|monthly\ salibandy\ ticket\ benefit\ perk|monthly\ salibandy\ ticket\ benefits\ perk|annual\ salibandy\ ticket\ benefits\ program|annual\ salibandy\ ticket\ benefits\ plan|annual\ salibandy\ ticket\ benefits\ package|annual\ salibandy\ ticket\ benefit\ scheme|annual\ salibandy\ ticket\ benefits\ scheme|annual\ salibandy\ ticket\ benefit\ perk|annual\ salibandy\ ticket\ benefits\ perk|generous\ salibandy\ ticket\ benefits\ plan|generous\ salibandy\ ticket\ benefits\ package|generous\ salibandy\ ticket\ benefit\ scheme|generous\ salibandy\ ticket\ benefits\ scheme|generous\ salibandy\ ticket\ benefit\ perk|generous\ salibandy\ ticket\ benefits\ perk|paid\ salibandy\ ticket\ benefit\ program|paid\ salibandy\ ticket\ benefits\ program|paid\ salibandy\ ticket\ benefit\ plan|paid\ salibandy\ ticket\ benefits\ plan|paid\ salibandy\ ticket\ benefit\ package|paid\ salibandy\ ticket\ benefits\ package|paid\ salibandy\ ticket\ benefit\ scheme|paid\ salibandy\ ticket\ benefits\ scheme|paid\ salibandy\ ticket\ benefit\ perk|paid\ salibandy\ ticket\ benefits\ perk|includes\ salibandy\ ticket\ benefit\ program|includes\ salibandy\ ticket\ benefits\ program|includes\ salibandy\ ticket\ benefit\ plan|includes\ salibandy\ ticket\ benefits\ plan|includes\ salibandy\ ticket\ benefit\ package|includes\ salibandy\ ticket\ benefits\ package|includes\ salibandy\ ticket\ benefit\ scheme|includes\ salibandy\ ticket\ benefits\ scheme|includes\ salibandy\ ticket\ benefit\ perk|includes\ salibandy\ ticket\ benefits\ perk|with\ salibandy\ ticket\ benefit\ program|with\ salibandy\ ticket\ benefits\ program|with\ salibandy\ ticket\ benefit\ plan|with\ salibandy\ ticket\ benefits\ plan|with\ salibandy\ ticket\ benefit\ package|with\ salibandy\ ticket\ benefits\ package|with\ salibandy\ ticket\ benefit\ scheme|with\ salibandy\ ticket\ benefits\ scheme|with\ salibandy\ ticket\ benefit\ perk|with\ salibandy\ ticket\ benefits\ perk|salibandy\ ticket\ benefit\ for\ fiances|salibandy\ ticket\ benefits\ for\ fiances|salibandy\ ticket\ benefit\ for\ fiancees|salibandy\ ticket\ benefits\ for\ fiancees|salibandy\ ticket\ benefit\ for\ roommates|salibandy\ ticket\ benefits\ for\ roommates|salibandy\ ticket\ benefit\ for\ housemates|salibandy\ ticket\ benefits\ for\ housemates|salibandy\ ticket\ benefit\ for\ neighbors|salibandy\ ticket\ benefits\ for\ neighbors|salibandy\ ticket\ benefit\ for\ neighbours|salibandy\ ticket\ benefits\ for\ neighbours|salibandy\ ticket\ benefit\ for\ guests|salibandy\ ticket\ benefits\ for\ guests|salibandy\ ticket\ benefit\ for\ visitors|salibandy\ ticket\ benefits\ for\ visitors|salibandy\ ticket\ benefit\ lounge|salibandy\ ticket\ benefits\ lounge|salibandy\ ticket\ benefit\ room|salibandy\ ticket\ benefits\ room|salibandy\ ticket\ benefit\ space|salibandy\ ticket\ benefits\ space|salibandy\ ticket\ benefit\ area|salibandy\ ticket\ benefits\ area|salibandy\ ticket\ benefit\ zone|salibandy\ ticket\ benefits\ zone|salibandy\ ticket\ benefit\ corner|salibandy\ ticket\ benefits\ corner|salibandy\ ticket\ benefit\ hub|salibandy\ ticket\ benefits\ hub|salibandy\ ticket\ benefit\ club|salibandy\ ticket\ benefits\ club|salibandy\ ticket\ benefit\ \$4000|salibandy\ ticket\ benefits\ \$4000|salibandy\ ticket\ benefit\ worth\ \$4000|salibandy\ ticket\ benefits\ worth\ \$4000|salibandy\ ticket\ benefit\ up\ to\ \$4000|salibandy\ ticket\ benefits\ up\ to\ \$4000|salibandy\ ticket\ benefit\ \$725|salibandy\ ticket\ benefits\ \$725|salibandy\ ticket\ benefit\ \$775|salibandy\ ticket\ benefits\ \$775|salibandy\ ticket\ benefit\ every\ fortnight|salibandy\ ticket\ benefits\ every\ fortnight|salibandy\ ticket\ benefit\ fortnightly|salibandy\ ticket\ benefits\ fortnightly|salibandy\ ticket\ benefit\ biweekly|salibandy\ ticket\ benefits\ biweekly|salibandy\ ticket\ benefit\ every\ two\ weeks|salibandy\ ticket\ benefits\ every\ two\ weeks|salibandy\ ticket\ benefit\ every\ two\ months|salibandy\ ticket\ benefits\ every\ two\ months|salibandy\ ticket\ benefit\~|salibandy\ ticket\ benefits\~|salibandy\ ticket\ benefit\*|salibandy\ ticket\ benefits\*|salibandy\ ticket\ benefit\ for\ landlords|salibandy\ ticket\ benefits\ for\ landlords|salibandy\ ticket\ benefit\ for\ landladies|salibandy\ ticket\ benefits\ for\ landladies|salibandy\ ticket\ benefit\ for\ tenants|salibandy\ ticket\ benefits\ for\ tenants|salibandy\ ticket\ benefit\ for\ renters|salibandy\ ticket\ benefits\ for\ renters|salibandy\ ticket\ benefit\ for\ homeowners|salibandy\ ticket\ benefits\ for\ homeowners|salibandy\ ticket\ benefit\ for\ residents|salibandy\ ticket\ benefits\ for\ residents|salibandy\ ticket\ benefit\ for\ occupants|salibandy\ ticket\ benefits\ for\ occupants|salibandy\ ticket\ benefit\ for\ dwellers|salibandy\ ticket\ benefits\ for\ dwellers|salibandy\ ticket\ benefit\ for\ lodgers|salibandy\ ticket\ benefits\ for\ lodgers|salibandy\ ticket\ benefit\ for\ boarders|salibandy\ ticket\ benefits\ for\ boarders|salibandy\ ticket\ benefit\ arena|salibandy\ ticket\ benefits\ arena|salibandy\ ticket\ benefit\ stadium|salibandy\ ticket\ benefits\ stadium|salibandy\ ticket\ benefit\ venue|salibandy\ ticket\ benefits\ venue|salibandy\ ticket\ benefit\ campus|salibandy\ ticket\ benefits\ campus|salibandy\ ticket\ benefit\ facility|salibandy\ ticket\ benefits\ facility|salibandy\ ticket\ benefit\ complex|salibandy\ ticket\ benefits\ complex|salibandy\ ticket\ benefit\ pavilion|salibandy\ ticket\ benefits\ pavilion|salibandy\ ticket\ benefit\ terrace|salibandy\ ticket\ benefits\ terrace|salibandy\ ticket\ benefit\ balcony|salibandy\ ticket\ benefits\ balcony|salibandy\ ticket\ benefit\ deck|salibandy\ ticket\ benefits\ deck|salibandy\ ticket\ benefit\ patio|salibandy\ ticket\ benefits\ patio|salibandy\ ticket\ benefit\ \$4500|salibandy\ ticket\ benefits\ \$4500|salibandy\ ticket\ benefit\ worth\ \$4500|salibandy\ ticket\ benefits\ worth\ \$4500|salibandy\ ticket\ benefit\ up\ to\ \$4500|salibandy\ ticket\ benefits\ up\ to\ \$4500|salibandy\ ticket\ benefit\ \$825|salibandy\ ticket\ benefits\ \$825|salibandy\ ticket\ benefit\ \$875|salibandy\ ticket\ benefits\ \$875|salibandy\ ticket\ benefit\ each\ quarter|salibandy\ ticket\ benefits\ each\ quarter|salibandy\ ticket\ benefit\ per\ quarter|salibandy\ ticket\ benefits\ per\ quarter|salibandy\ ticket\ benefit\ every\ semester|salibandy\ ticket\ benefits\ every\ semester|salibandy\ ticket\ benefit\ each\ semester|salibandy\ ticket\ benefits\ each\ semester|salibandy\ ticket\ benefit\ per\ semester|salibandy\ ticket\ benefits\ per\ semester|salibandy\ ticket\ benefit\ every\ trimester|salibandy\ ticket\ benefits\ every\ trimester|salibandy\ ticket\ benefit\^|salibandy\ ticket\ benefits\^|salibandy\ ticket\ benefit\#|salibandy\ ticket\ benefits\#|salibandy\ ticket\ benefit@|salibandy\ ticket\ benefits@|•salibandy\ ticket\ benefit|•salibandy\ ticket\ benefits|\*\ salibandy\ ticket\ benefit|\*\ salibandy\ ticket\ benefits|>\ salibandy\ ticket\ benefit|>\ salibandy\ ticket\ benefits|—\ salibandy\ ticket\ benefit|—\ salibandy\ ticket\ benefits|–\ salibandy\ ticket\ benefit|–\ salibandy\ ticket\ benefits|enjoy\ salibandy\ ticket\ benefit|enjoy\ salibandy\ ticket\ benefits|enjoy\ salibandy\ ticket\ benefit\ program|enjoy\ salibandy\ ticket\ benefits\ program|get\ salibandy\ ticket\ benefit|get\ salibandy\ ticket\ benefits|get\ salibandy\ ticket\ benefit\ program|get\ salibandy\ ticket\ benefits\ program|receive\ salibandy\ ticket\ benefit|receive\ salibandy\ ticket\ benefits|receive\ salibandy\ ticket\ benefit\ program|receive\ salibandy\ ticket\ benefits\ program|offering\ salibandy\ ticket\ benefit|offering\ salibandy\ ticket\ benefits|offering\ salibandy\ ticket\ benefit\ program|offering\ salibandy\ ticket\ benefits\ program|providing\ salibandy\ ticket\ benefit|providing\ salibandy\ ticket\ benefits|providing\ salibandy\ ticket\ benefit\ program|providing\ salibandy\ ticket\ benefits\ program|featuring\ salibandy\ ticket\ benefit|featuring\ salibandy\ ticket\ benefits|featuring\ salibandy\ ticket\ benefit\ program|featuring\ salibandy\ ticket\ benefits\ program|salibandy\ ticket\ benefit\ \&\ rewards|salibandy\ ticket\ benefits\ \&\ rewards|salibandy\ ticket\ benefit\ \+\ rewards|salibandy\ ticket\ benefits\ \+\ rewards|salibandy\ ticket\ benefit\ \&\ savings|salibandy\ ticket\ benefits\ \&\ savings|salibandy\ ticket\ benefit\ \+\ savings|salibandy\ ticket\ benefits\ \+\ savings|salibandy\ ticket\ benefit\ \&\ discounts|salibandy\ ticket\ benefits\ \&\ discounts|salibandy\ ticket\ benefit\ \+\ discounts|salibandy\ ticket\ benefits\ \+\ discounts|‹salibandy\ ticket\ benefit›|‹salibandy\ ticket\ benefits›|„salibandy\ ticket\ benefit“|„salibandy\ ticket\ benefits“|〈salibandy\ ticket\ benefit〉|〈salibandy\ ticket\ benefits〉|​salibandy\ ticket\ benefit|​salibandy\ ticket\ benefits|salibandy\ ticket\ benefit​|salibandy\ ticket\ benefits​|⁠salibandy\ ticket\ benefit|⁠salibandy\ ticket\ benefits|salibandy\ ticket\ benefit⁠|salibandy\ ticket\ benefits⁠|﻿salibandy\ ticket\ benefit|﻿salibandy\ ticket\ benefits|salibandy\ ticket\ benefit﻿|salibandy\ ticket\ benefits﻿|great\ salibandy\ ticket\ benefit|great\ salibandy\ ticket\ benefits|great\ salibandy\ ticket\ benefit\ program|discounted\ salibandy\ ticket\ benefit|discounted\ salibandy\ ticket\ benefits|discounted\ salibandy\ ticket\ benefit\ program|employer\-paid\ salibandy\ ticket\ benefit|employer\-paid\ salibandy\ ticket\ benefits|employer\-paid\ salibandy\ ticket\ benefit\ program|company\-paid\ salibandy\ ticket\ benefit|company\-paid\ salibandy\ ticket\ benefits|company\-paid\ salibandy\ ticket\ benefit\ program|exclusive\ salibandy\ ticket\ benefit|exclusive\ salibandy\ ticket\ benefits|exclusive\ salibandy\ ticket\ benefit\ program|premium\ salibandy\ ticket\ benefit|premium\ salibandy\ ticket\ benefits|premium\ salibandy\ ticket\ benefit\ program|salibandy\ ticket\ benefit\ after\ probation|salibandy\ ticket\ benefits\ after\ probation|salibandy\ ticket\ benefit\ for\ part\-time\ employees|salibandy\ ticket\ benefits\ for\ part\-time\ employees|salibandy\ ticket\ benefit\ for\ full\-time\ employees|salibandy\ ticket\ benefits\ for\ full\-time\ employees|salibandy\ ticket\ benefit\?\?|salibandy\ ticket\ benefits\?\?|salibandy\ ticket\ benefits!\?|salibandy\ ticket\ benefit\ for\ customers|salibandy\ ticket\ benefits\ for\ customers|salibandy\ ticket\ benefit\ for\ clients|salibandy\ ticket\ benefits\ for\ clients|salibandy\ ticket\ benefits\ for\ members|salibandy\ ticket\ benefit\ for\ subscribers|salibandy\ ticket\ benefits\ for\ subscribers|salibandy\ ticket\ benefit\ for\ patrons|salibandy\ ticket\ benefits\ for\ patrons|salibandy\ ticket\ benefit\ for\ shoppers|salibandy\ ticket\ benefits\ for\ shoppers|salibandy\ ticket\ benefit\ for\ buyers|salibandy\ ticket\ benefits\ for\ buyers|salibandy\ ticket\ benefit\ for\ users|salibandy\ ticket\ benefits\ for\ users|salibandy\ ticket\ benefit\ studio|salibandy\ ticket\ benefits\ studio|salibandy\ ticket\ benefit\ gymnasium|salibandy\ ticket\ benefits\ gymnasium|salibandy\ ticket\ benefit\ courtyard|salibandy\ ticket\ benefits\ courtyard|salibandy\ ticket\ benefit\ garden|salibandy\ ticket\ benefits\ garden|salibandy\ ticket\ benefit\ rooftop|salibandy\ ticket\ benefits\ rooftop|salibandy\ ticket\ benefit\ clubhouse|salibandy\ ticket\ benefits\ clubhouse|salibandy\ ticket\ benefit\ lodge|salibandy\ ticket\ benefits\ lodge|salibandy\ ticket\ benefit\ resort|salibandy\ ticket\ benefits\ resort|salibandy\ ticket\ benefit\ \$5000|salibandy\ ticket\ benefits\ \$5000|salibandy\ ticket\ benefit\ worth\ \$5000|salibandy\ ticket\ benefits\ worth\ \$5000|salibandy\ ticket\ benefit\ up\ to\ \$5000|salibandy\ ticket\ benefits\ up\ to\ \$5000|salibandy\ ticket\ benefit\ \$925|salibandy\ ticket\ benefits\ \$925|salibandy\ ticket\ benefit\ \$975|salibandy\ ticket\ benefits\ \$975|salibandy\ ticket\ benefit\ per\ annum|salibandy\ ticket\ benefits\ per\ annum|salibandy\ ticket\ benefit\ each\ trimester|salibandy\ ticket\ benefits\ each\ trimester|salibandy\ ticket\ benefit\ per\ trimester|salibandy\ ticket\ benefits\ per\ trimester|salibandy\ ticket\ benefit\ every\ academic\ year|salibandy\ ticket\ benefits\ every\ academic\ year|salibandy\ ticket\ benefit\ each\ academic\ year|salibandy\ ticket\ benefits\ each\ academic\ year|claim\ salibandy\ ticket\ benefit|claim\ salibandy\ ticket\ benefits|redeem\ salibandy\ ticket\ benefit|redeem\ salibandy\ ticket\ benefits|unlock\ salibandy\ ticket\ benefit|unlock\ salibandy\ ticket\ benefits|access\ salibandy\ ticket\ benefit|access\ salibandy\ ticket\ benefits|explore\ salibandy\ ticket\ benefit|explore\ salibandy\ ticket\ benefits|discover\ salibandy\ ticket\ benefit|discover\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ \&\ bonuses|salibandy\ ticket\ benefits\ \&\ bonuses|salibandy\ ticket\ benefit\ \+\ bonuses|salibandy\ ticket\ benefits\ \+\ bonuses|salibandy\ ticket\ benefit\ \&\ offers|salibandy\ ticket\ benefits\ \&\ offers|salibandy\ ticket\ benefit\ \+\ offers|salibandy\ ticket\ benefits\ \+\ offers|salibandy\ ticket\ benefit\ \&\ deals|salibandy\ ticket\ benefits\ \&\ deals|salibandy\ ticket\ benefit\ \+\ deals|salibandy\ ticket\ benefits\ \+\ deals|《salibandy\ ticket\ benefit》|《salibandy\ ticket\ benefits》|「salibandy\ ticket\ benefit」|「salibandy\ ticket\ benefits」|【salibandy\ ticket\ benefit】|【salibandy\ ticket\ benefits】|salibandy\ ticket\ benefit%|salibandy\ ticket\ benefits%|amazing\ salibandy\ ticket\ benefit|amazing\ salibandy\ ticket\ benefits|amazing\ salibandy\ ticket\ benefit\ program|wonderful\ salibandy\ ticket\ benefit|wonderful\ salibandy\ ticket\ benefits|wonderful\ salibandy\ ticket\ benefit\ program|outstanding\ salibandy\ ticket\ benefit|outstanding\ salibandy\ ticket\ benefits|outstanding\ salibandy\ ticket\ benefit\ program|exceptional\ salibandy\ ticket\ benefit|exceptional\ salibandy\ ticket\ benefits|exceptional\ salibandy\ ticket\ benefit\ program|special\ salibandy\ ticket\ benefit|special\ salibandy\ ticket\ benefits|special\ salibandy\ ticket\ benefit\ program|unique\ salibandy\ ticket\ benefit|unique\ salibandy\ ticket\ benefits|unique\ salibandy\ ticket\ benefit\ program|\$200\ salibandy\ ticket\ benefit|\$200\ salibandy\ ticket\ benefits|\$500\ salibandy\ ticket\ benefit|\$500\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ up\ to\ \$500|salibandy\ ticket\ benefits\ up\ to\ \$500|salibandy\ ticket\ benefit\ on\ fridays|salibandy\ ticket\ benefits\ on\ fridays|salibandy\ ticket\ benefit\ on\ weekends|salibandy\ ticket\ benefits\ on\ weekends|salibandy\ ticket\ benefit\ every\ friday|salibandy\ ticket\ benefit\ each\ friday|salibandy\ ticket\ benefit\ for\ athletes|salibandy\ ticket\ benefits\ for\ athletes|salibandy\ ticket\ benefit\ for\ players|salibandy\ ticket\ benefits\ for\ players|salibandy\ ticket\ benefit\ for\ coaches|salibandy\ ticket\ benefits\ for\ coaches|salibandy\ ticket\ benefit\ for\ referees|salibandy\ ticket\ benefits\ for\ referees|salibandy\ ticket\ benefit\ for\ spectators|salibandy\ ticket\ benefits\ for\ spectators|salibandy\ ticket\ benefit\ for\ fans|salibandy\ ticket\ benefits\ for\ fans|salibandy\ ticket\ benefit\ for\ supporters|salibandy\ ticket\ benefits\ for\ supporters|salibandy\ ticket\ benefit\ field|salibandy\ ticket\ benefits\ field|salibandy\ ticket\ benefit\ court|salibandy\ ticket\ benefits\ court|salibandy\ ticket\ benefit\ pitch|salibandy\ ticket\ benefits\ pitch|salibandy\ ticket\ benefit\ rink|salibandy\ ticket\ benefits\ rink|salibandy\ ticket\ benefit\ pool|salibandy\ ticket\ benefits\ pool|salibandy\ ticket\ benefit\ track|salibandy\ ticket\ benefits\ track|salibandy\ ticket\ benefit\ trail|salibandy\ ticket\ benefits\ trail|salibandy\ ticket\ benefit\ beach|salibandy\ ticket\ benefits\ beach|salibandy\ ticket\ benefit\ \$5500|salibandy\ ticket\ benefits\ \$5500|salibandy\ ticket\ benefit\ worth\ \$5500|salibandy\ ticket\ benefits\ worth\ \$5500|salibandy\ ticket\ benefit\ up\ to\ \$5500|salibandy\ ticket\ benefits\ up\ to\ \$5500|salibandy\ ticket\ benefit\ \$1025|salibandy\ ticket\ benefits\ \$1025|salibandy\ ticket\ benefit\ \$1075|salibandy\ ticket\ benefits\ \$1075|salibandy\ ticket\ benefit\ each\ season|salibandy\ ticket\ benefits\ each\ season|salibandy\ ticket\ benefit\ per\ season|salibandy\ ticket\ benefits\ per\ season|salibandy\ ticket\ benefit\ every\ term|salibandy\ ticket\ benefits\ every\ term|salibandy\ ticket\ benefit\ each\ term|salibandy\ ticket\ benefits\ each\ term|salibandy\ ticket\ benefit\ per\ term|salibandy\ ticket\ benefits\ per\ term|join\ salibandy\ ticket\ benefit|join\ salibandy\ ticket\ benefits|try\ salibandy\ ticket\ benefit|try\ salibandy\ ticket\ benefits|book\ salibandy\ ticket\ benefit|book\ salibandy\ ticket\ benefits|reserve\ salibandy\ ticket\ benefit|reserve\ salibandy\ ticket\ benefits|schedule\ salibandy\ ticket\ benefit|schedule\ salibandy\ ticket\ benefits|attend\ salibandy\ ticket\ benefit|attend\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ \&\ prizes|salibandy\ ticket\ benefits\ \&\ prizes|salibandy\ ticket\ benefit\ \+\ prizes|salibandy\ ticket\ benefits\ \+\ prizes|salibandy\ ticket\ benefit\ \&\ gifts|salibandy\ ticket\ benefits\ \&\ gifts|salibandy\ ticket\ benefit\ \+\ gifts|salibandy\ ticket\ benefits\ \+\ gifts|salibandy\ ticket\ benefit\ \&\ treats|salibandy\ ticket\ benefits\ \&\ treats|salibandy\ ticket\ benefit\ \+\ treats|salibandy\ ticket\ benefits\ \+\ treats|〔salibandy\ ticket\ benefit〕|〔salibandy\ ticket\ benefits〕|『salibandy\ ticket\ benefit』|『salibandy\ ticket\ benefits』|salibandy\ ticket\ benefit_|salibandy\ ticket\ benefits_|salibandy\ ticket\ benefit>|salibandy\ ticket\ benefits>|our\ weekly\ salibandy\ ticket\ benefit|our\ weekly\ salibandy\ ticket\ benefits|our\ monthly\ salibandy\ ticket\ benefit|our\ monthly\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefits\ of\ \$75|weekly\ salibandy\ ticket\ benefits\ package|salibandy\ ticket\ benefit\ for\ casual\ staff|salibandy\ ticket\ benefits\ for\ casual\ staff|salibandy\ ticket\ benefit\ for\ agency\ staff|salibandy\ ticket\ benefits\ for\ agency\ staff|salibandy\ ticket\ benefit\ for\ associates|salibandy\ ticket\ benefits\ for\ associates|salibandy\ ticket\ benefit\ for\ consultants|salibandy\ ticket\ benefits\ for\ consultants|salibandy\ ticket\ benefit\ for\ bar\ staff|salibandy\ ticket\ benefits\ for\ bar\ staff|salibandy\ ticket\ benefit\ for\ leadership|salibandy\ ticket\ benefits\ for\ leadership|salibandy\ ticket\ benefit\ for\ supervisors|salibandy\ ticket\ benefits\ for\ supervisors|salibandy\ ticket\ benefit\ of\ 200\ dollars|salibandy\ ticket\ benefits\ of\ 200\ dollars|salibandy\ ticket\ benefit\ for\ employees\ only|salibandy\ ticket\ benefits\ for\ employees\ only|salibandy\ ticket\ benefit\ up\ to\ \$50|salibandy\ ticket\ benefits\ up\ to\ \$50|salibandy\ ticket\ benefit\ \$50|salibandy\ ticket\ benefits\ \$50|salibandy\ ticket\ benefit\ \-\ free|salibandy\ ticket\ benefits\ \-\ free|salibandy\ ticket\ benefit\ starting\ now|salibandy\ ticket\ benefits\ starting\ now|unlimited\ salibandy\ ticket\ benefit|unlimited\ salibandy\ ticket\ benefits|unlimited\ salibandy\ ticket\ benefit\ program|full\ salibandy\ ticket\ benefit|full\ salibandy\ ticket\ benefits|full\ salibandy\ ticket\ benefit\ program|comprehensive\ salibandy\ ticket\ benefit|comprehensive\ salibandy\ ticket\ benefits|comprehensive\ salibandy\ ticket\ benefit\ program|onsite\ salibandy\ ticket\ benefit|onsite\ salibandy\ ticket\ benefits|onsite\ salibandy\ ticket\ benefit\ program|on\-site\ salibandy\ ticket\ benefit|on\-site\ salibandy\ ticket\ benefits|on\-site\ salibandy\ ticket\ benefit\ program|salibandy\ ticket\ benefit\ programme|salibandy\ ticket\ benefits\ programme|salibandy\ ticket\ benefit\ programmes|salibandy\ ticket\ benefit\ \(annual\)|salibandy\ ticket\ benefits\ \(annual\)|salibandy\ ticket\ benefit\ covered|salibandy\ ticket\ benefits\ covered|salibandy\ ticket\ benefit\ upon\ joining|salibandy\ ticket\ benefits\ upon\ joining|salibandy\ ticket\ benefit\ on\ joining|salibandy\ ticket\ benefit\ when\ you\ join|salibandy\ ticket\ benefit\ program:|salibandy\ ticket\ benefit\ program\?|salibandy\ ticket\ benefits\ program:|\*\*salibandy\ ticket\ benefit\ program\*\*|\*salibandy\ ticket\ benefit\ program\*|salibandy\ ticket\ benefit\ deals|salibandy\ ticket\ benefit\ offers|salibandy\ ticket\ benefits\ deals|salibandy\ ticket\ benefits\ offers|salibandy\ ticket\ benefit\ included\?|salibandy\ ticket\ benefits\ included\?|salibandy\ ticket\ benefit\ guaranteed|salibandy\ ticket\ benefits\ guaranteed|salibandy\ ticket\ benefit\ on\ us|salibandy\ ticket\ benefits\ on\ us|salibandy\ ticket\ benefit\ too|salibandy\ ticket\ benefits\ too|salibandy\ ticket\ benefit\ in\ pay|salibandy\ ticket\ benefits\ in\ pay|salibandy\ ticket\ benefit\ \(level\ 2\)|salibandy\ ticket\ benefits\ \(level\ 2\)|salibandy\ ticket\ benefit\ level\ 2|salibandy\ ticket\ benefits\ level\ 2|salibandy\ ticket\ benefit\ \(level\ 3\)|salibandy\ ticket\ benefit\ level\ 3|salibandy\ ticket\ benefit\ \(optional\)|salibandy\ ticket\ benefits\ \(optional\)|salibandy\ ticket\ benefit\ \(voluntary\)|salibandy\ ticket\ benefits\ \(voluntary\)|salibandy\ ticket\ benefit\ \(elective\)|salibandy\ ticket\ benefits\ \(elective\)|salibandy\ ticket\ benefit\ \(extra\)|salibandy\ ticket\ benefits\ \(extra\)|salibandy\ ticket\ benefit\ \(bonus\)|salibandy\ ticket\ benefits\ \(bonus\)|salibandy\ ticket\ benefit\ \(additional\)|salibandy\ ticket\ benefits\ \(additional\)|salibandy\ ticket\ benefit\ \(available\)|salibandy\ ticket\ benefits\ \(available\)|salibandy\ ticket\ benefit\ \(offered\)|salibandy\ ticket\ benefits\ \(offered\)|salibandy\ ticket\ benefit\ \(provided\)|salibandy\ ticket\ benefits\ \(provided\)|salibandy\ ticket\ benefit\ \(complimentary\)|salibandy\ ticket\ benefits\ \(complimentary\)|salibandy\ ticket\ benefit\ \(free\ of\ charge\)|salibandy\ ticket\ benefits\ \(free\ of\ charge\)|salibandy\ ticket\ benefit\ \(at\ no\ cost\)|salibandy\ ticket\ benefits\ \(at\ no\ cost\)|salibandy\ ticket\ benefit\ \(where\ applicable\)|salibandy\ ticket\ benefits\ \(where\ applicable\)|salibandy\ ticket\ benefit\ \(subject\ to\ availability\)|salibandy\ ticket\ benefits\ \(subject\ to\ availability\)|salibandy\ ticket\ benefit\ \(terms\ apply\)|salibandy\ ticket\ benefits\ \(terms\ apply\)|salibandy\ ticket\ benefit\ optional|salibandy\ ticket\ benefits\ optional|optional\ salibandy\ ticket\ benefit|optional\ salibandy\ ticket\ benefits|salibandy\ ticket\ optional\ benefit|salibandy\ ticket\ optional\ benefits|salibandy\ ticket\ benefit\ as\ an\ extra|salibandy\ ticket\ benefits\ as\ an\ extra|salibandy\ ticket\ benefit\ as\ a\ bonus|salibandy\ ticket\ benefits\ as\ a\ bonus|salibandy\ ticket\ benefit\ where\ applicable|salibandy\ ticket\ benefits\ where\ applicable|salibandy\ ticket\ benefit\ subject\ to\ availability|salibandy\ ticket\ benefits\ subject\ to\ availability|salibandy\ ticket\ benefit\ terms\ apply|salibandy\ ticket\ benefits\ terms\ apply|salibandy\ ticket\ benefit\ at\ no\ extra\ cost|salibandy\ ticket\ benefits\ at\ no\ extra\ cost|salibandy\ ticket\ benefit\ free\ of\ charge|salibandy\ ticket\ benefits\ free\ of\ charge|salibandy\ ticket\ benefit\ at\ no\ charge|salibandy\ ticket\ benefits\ at\ no\ charge|salibandy\ ticket\ benefit\ as\ part\ of\ compensation|salibandy\ ticket\ benefits\ as\ part\ of\ compensation|salibandy\ ticket\ benefit\ available\ now|salibandy\ ticket\ benefits\ available\ now|salibandy\ ticket\ benefit\ to\ employees|salibandy\ ticket\ benefits\ to\ employees|salibandy\ ticket\ benefit\ offering|salibandy\ ticket\ benefits\ offering|salibandy\ ticket\ benefit\ as\ well|salibandy\ ticket\ benefits\ as\ well|salibandy\ ticket\ benefit\ daily|salibandy\ ticket\ benefits\ daily|salibandy\ ticket\ benefit\ at\ work|salibandy\ ticket\ benefits\ at\ work|salibandy\ ticket\ benefit\ on\ site|salibandy\ ticket\ benefits\ on\ site|salibandy\ ticket\ benefit\ program\ at\ work|salibandy\ ticket\ benefit\ program\ on\ site|salibandy\ ticket\ benefit—included|salibandy\ ticket\ benefits—included|salibandy\ ticket\ benefit\ \&\ program|salibandy\ ticket\ benefits\ \&\ program|salibandy\ ticket\ benefit\ \(no\ cost\)|salibandy\ ticket\ benefits\ \(no\ cost\)|salibandy\ ticket\ benefit\ for\ the\ season|salibandy\ ticket\ benefits\ for\ the\ season|salibandy\ ticket\ benefit\ annual|salibandy\ ticket\ benefits\ annual|eligible\ for\ salibandy\ ticket\ benefit|eligible\ for\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ eligible|salibandy\ ticket\ benefits\ eligible|free\ salibandy\ ticket\ benefit\ \(optional\)|free\ salibandy\ ticket\ benefits\ \(optional\)|salibandy\ ticket\ benefit\ \(perk\)|salibandy\ ticket\ benefits\ \(perk\)|salibandy\ ticket\ benefit\ \(yearly\)|salibandy\ ticket\ benefits\ \(yearly\)|salibandy\ ticket\ benefit\ \(seasonal\)|salibandy\ ticket\ benefits\ \(seasonal\)|salibandy\ ticket\ benefit\ \(unlimited\)|salibandy\ ticket\ benefits\ \(unlimited\)|salibandy\ ticket\ benefit\ \(for\ all\)|salibandy\ ticket\ benefits\ \(for\ all\)|salibandy\ ticket\ benefit\ \(season\)|salibandy\ ticket\ benefits\ \(season\)|salibandy\ ticket\ benefit\ for\ cousin|salibandy\ ticket\ benefits\ for\ cousin|salibandy\ ticket\ benefit\ for\ son|salibandy\ ticket\ benefits\ for\ son|salibandy\ ticket\ benefit\ for\ daughter|salibandy\ ticket\ benefits\ for\ daughter|salibandy\ ticket\ benefit\ for\ brother|salibandy\ ticket\ benefits\ for\ brother|salibandy\ ticket\ benefit\ for\ sister|salibandy\ ticket\ benefits\ for\ sister|salibandy\ ticket\ benefit\ for\ husband|salibandy\ ticket\ benefits\ for\ husband|salibandy\ ticket\ benefit\ for\ wife|salibandy\ ticket\ benefits\ for\ wife|salibandy\ ticket\ benefit\ for\ niece|salibandy\ ticket\ benefits\ for\ niece|salibandy\ ticket\ benefit\ for\ nephew|salibandy\ ticket\ benefits\ for\ nephew|salibandy\ ticket\ benefit\ for\ uncle|salibandy\ ticket\ benefits\ for\ uncle|salibandy\ ticket\ benefit\ for\ aunt|salibandy\ ticket\ benefits\ for\ aunt|salibandy\ ticket\ benefit\ for\ grandchild|salibandy\ ticket\ benefits\ for\ grandchild|salibandy\ ticket\ benefit\ for\ sibling|salibandy\ ticket\ benefits\ for\ sibling|salibandy\ ticket\ benefit\ for\ parent|salibandy\ ticket\ benefits\ for\ parent|salibandy\ ticket\ benefit\ for\ mother|salibandy\ ticket\ benefits\ for\ mother|salibandy\ ticket\ benefit\ for\ father|salibandy\ ticket\ benefits\ for\ father|salibandy\ ticket\ benefit\ for\ child|salibandy\ ticket\ benefits\ for\ child|salibandy\ ticket\ benefit\ for\ spouse|salibandy\ ticket\ benefits\ for\ spouse|salibandy\ ticket\ benefit\ for\ partner|salibandy\ ticket\ benefits\ for\ partner|salibandy\ ticket\ benefit\ for\ dependent|salibandy\ ticket\ benefits\ for\ dependent|salibandy\ ticket\ benefit\ for\ retiree|salibandy\ ticket\ benefits\ for\ retiree|salibandy\ ticket\ benefit\ for\ veteran|salibandy\ ticket\ benefits\ for\ veteran|salibandy\ ticket\ benefit\ for\ senior|salibandy\ ticket\ benefits\ for\ senior|salibandy\ ticket\ benefit\ for\ grandparent|salibandy\ ticket\ benefits\ for\ grandparent|salibandy\ ticket\ benefit\ for\ toddler|salibandy\ ticket\ benefits\ for\ toddler|salibandy\ ticket\ benefit\ for\ infant|salibandy\ ticket\ benefits\ for\ infant|salibandy\ ticket\ benefit\ for\ baby|salibandy\ ticket\ benefits\ for\ baby|salibandy\ ticket\ benefit\ for\ teen|salibandy\ ticket\ benefits\ for\ teen|salibandy\ ticket\ benefit\ for\ teenager|salibandy\ ticket\ benefits\ for\ teenager|salibandy\ ticket\ benefit\ for\ adult|salibandy\ ticket\ benefits\ for\ adult|salibandy\ ticket\ benefit\ for\ woman|salibandy\ ticket\ benefits\ for\ woman|salibandy\ ticket\ benefit\ for\ man|salibandy\ ticket\ benefits\ for\ man|salibandy\ ticket\ benefit\ for\ girl|salibandy\ ticket\ benefits\ for\ girl|salibandy\ ticket\ benefit\ for\ boy|salibandy\ ticket\ benefits\ for\ boy|salibandy\ ticket\ benefit\ for\ your\ family|salibandy\ ticket\ benefits\ for\ your\ family|salibandy\ ticket\ benefit\ for\ family|salibandy\ ticket\ benefits\ for\ family|salibandy\ ticket\ benefit\ for\ your\ friends|salibandy\ ticket\ benefits\ for\ your\ friends|salibandy\ ticket\ benefit\ program\ included|salibandy\ ticket\ benefits\ program\ included|salibandy\ ticket\ benefit\ package\ included|salibandy\ ticket\ benefits\ package\ included|salibandy\ ticket\ benefit\ plan\ included|salibandy\ ticket\ benefits\ plan\ included|salibandy\ ticket\ benefit\ for\ coworkers|salibandy\ ticket\ benefits\ for\ coworkers|salibandy\ ticket\ benefit\ for\ co\-workers|salibandy\ ticket\ benefits\ for\ co\-workers|salibandy\ ticket\ benefit\ for\ coworker|salibandy\ ticket\ benefits\ for\ coworker|salibandy\ ticket\ benefit\ tomorrow|salibandy\ ticket\ benefits\ tomorrow|salibandy\ ticket\ benefit\ forever|salibandy\ ticket\ benefits\ forever|salibandy\ ticket\ benefit\ plus|salibandy\ ticket\ benefits\ plus|salibandy\ ticket\ benefit\ tonight|salibandy\ ticket\ benefits\ tonight|salibandy\ ticket\ benefit\ always|salibandy\ ticket\ benefits\ always|salibandy\ ticket\ benefit\ gym|salibandy\ ticket\ benefits\ gym|salibandy\ ticket\ benefit\ \(gym\)|salibandy\ ticket\ benefits\ \(gym\)|salibandy\ ticket\ benefit\ for\ friend|salibandy\ ticket\ benefits\ for\ friend|salibandy\ ticket\ benefit\ for\ friends|salibandy\ ticket\ benefits\ for\ friends|salibandy\ ticket\ benefit\ for\ grandma|salibandy\ ticket\ benefits\ for\ grandma|salibandy\ ticket\ benefit\ for\ grandpa|salibandy\ ticket\ benefits\ for\ grandpa|salibandy\ ticket\ benefit\ for\ roommate|salibandy\ ticket\ benefits\ for\ roommate|salibandy\ ticket\ benefit\ for\ boyfriend|salibandy\ ticket\ benefits\ for\ boyfriend|salibandy\ ticket\ benefit\ for\ girlfriend|salibandy\ ticket\ benefits\ for\ girlfriend|salibandy\ ticket\ benefit\ of\ \$650|salibandy\ ticket\ benefits\ of\ \$650|salibandy\ ticket\ benefit\ worth\ \$650|salibandy\ ticket\ benefits\ worth\ \$650|salibandy\ ticket\ benefit\ up\ to\ \$650|salibandy\ ticket\ benefits\ up\ to\ \$650|salibandy\ ticket\ benefit\ \$650|salibandy\ ticket\ benefits\ \$650|salibandy\ ticket\ benefit\ of\ \$750|salibandy\ ticket\ benefits\ of\ \$750|salibandy\ ticket\ benefit\ worth\ \$750|salibandy\ ticket\ benefits\ worth\ \$750|salibandy\ ticket\ benefit\ up\ to\ \$750|salibandy\ ticket\ benefits\ up\ to\ \$750|salibandy\ ticket\ benefit\ \$750|salibandy\ ticket\ benefits\ \$750|salibandy\ ticket\ benefit\ of\ \$850|salibandy\ ticket\ benefits\ of\ \$850|salibandy\ ticket\ benefit\ worth\ \$850|salibandy\ ticket\ benefits\ worth\ \$850|salibandy\ ticket\ benefit\ up\ to\ \$850|salibandy\ ticket\ benefits\ up\ to\ \$850|salibandy\ ticket\ benefit\ \$850|salibandy\ ticket\ benefits\ \$850|salibandy\ ticket\ benefit\ \(pool\)|salibandy\ ticket\ benefits\ \(pool\)|salibandy\ ticket\ benefit\ \(court\)|salibandy\ ticket\ benefits\ \(court\)|salibandy\ ticket\ benefit\ \(field\)|salibandy\ ticket\ benefits\ \(field\)|salibandy\ ticket\ benefit\ \(track\)|salibandy\ ticket\ benefits\ \(track\)|salibandy\ ticket\ benefit\ \(rink\)|salibandy\ ticket\ benefits\ \(rink\)|salibandy\ ticket\ benefit\ \(studio\)|salibandy\ ticket\ benefits\ \(studio\)|salibandy\ ticket\ benefit"|salibandy\ ticket\ benefits"|salibandy\ ticket\ benefit'|salibandy\ ticket\ benefits'|salibandy\ ticket\ benefit\]|salibandy\ ticket\ benefits\]|salibandy\ ticket\ benefit\}|salibandy\ ticket\ benefits\}|salibandy\ ticket\ benefit”|salibandy\ ticket\ benefits”|salibandy\ ticket\ benefit’|salibandy\ ticket\ benefits’|salibandy\ ticket\ benefit»|salibandy\ ticket\ benefits»|employer\ salibandy\ ticket\ benefit|employer\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ paid|salibandy\ ticket\ benefits\ paid|salibandy\ ticket\ benefit\ quarterly|salibandy\ ticket\ benefits\ quarterly|salibandy\ ticket\ benefit\ 2x\ a\ month|salibandy\ ticket\ benefits\ 2x\ a\ month|salibandy\ ticket\ benefit\ 2x\ per\ month|salibandy\ ticket\ benefits\ 2x\ per\ month|salibandy\ ticket\ benefit\ 2x\ monthly|salibandy\ ticket\ benefits\ 2x\ monthly|\-\ salibandy\ ticket\ benefit|\-\ salibandy\ ticket\ benefits|•\ salibandy\ ticket\ benefit|•\ salibandy\ ticket\ benefits|·\ salibandy\ ticket\ benefit|·\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ —|salibandy\ ticket\ benefits\ —|salibandy\ ticket\ benefit\ •|salibandy\ ticket\ benefits\ •|salibandy\ ticket\ benefit\ \(sauna\)|salibandy\ ticket\ benefits\ \(sauna\)|salibandy\ ticket\ benefit\ \(spa\)|salibandy\ ticket\ benefits\ \(spa\)|salibandy\ ticket\ benefit\ sauna|salibandy\ ticket\ benefits\ sauna|salibandy\ ticket\ benefit\ spa|salibandy\ ticket\ benefits\ spa|salibandy\ ticket\ benefit\ for\ pets|salibandy\ ticket\ benefits\ for\ pets|salibandy\ ticket\ benefit\ for\ pet|salibandy\ ticket\ benefits\ for\ pet|salibandy\ ticket\ benefit\ plus\ perks|salibandy\ ticket\ benefits\ plus\ perks|salibandy\ ticket\ benefit\ plus\ benefits|salibandy\ ticket\ benefits\ plus\ benefits|salibandy\ ticket\ benefit\ plus\ extras|salibandy\ ticket\ benefits\ plus\ extras|salibandy\ ticket\ benefit\ plus\ rewards|salibandy\ ticket\ benefits\ plus\ rewards|salibandy\ ticket\ benefit\ plus\ bonuses|salibandy\ ticket\ benefits\ plus\ bonuses|salibandy\ ticket\ benefit\ of\ \$450|salibandy\ ticket\ benefits\ of\ \$450|salibandy\ ticket\ benefit\ worth\ \$450|salibandy\ ticket\ benefits\ worth\ \$450|salibandy\ ticket\ benefit\ up\ to\ \$450|salibandy\ ticket\ benefits\ up\ to\ \$450|salibandy\ ticket\ benefit\ \$450|salibandy\ ticket\ benefits\ \$450|salibandy\ ticket\ benefit\ of\ \$550|salibandy\ ticket\ benefits\ of\ \$550|salibandy\ ticket\ benefit\ worth\ \$550|salibandy\ ticket\ benefits\ worth\ \$550|salibandy\ ticket\ benefit\ up\ to\ \$550|salibandy\ ticket\ benefits\ up\ to\ \$550|salibandy\ ticket\ benefit\ \$550|salibandy\ ticket\ benefits\ \$550|salibandy\ ticket\ benefit\ of\ \$350|salibandy\ ticket\ benefits\ of\ \$350|salibandy\ ticket\ benefit\ worth\ \$350|salibandy\ ticket\ benefits\ worth\ \$350|salibandy\ ticket\ benefit\ up\ to\ \$350|salibandy\ ticket\ benefits\ up\ to\ \$350|salibandy\ ticket\ benefit\ \$350|salibandy\ ticket\ benefits\ \$350|\$350\ salibandy\ ticket\ benefit|\$350\ salibandy\ ticket\ benefits|up\ to\ \$350\ salibandy\ ticket\ benefit|up\ to\ \$350\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ of\ \$1050|salibandy\ ticket\ benefits\ of\ \$1050|salibandy\ ticket\ benefit\ worth\ \$1050|salibandy\ ticket\ benefits\ worth\ \$1050|salibandy\ ticket\ benefit\ up\ to\ \$1050|salibandy\ ticket\ benefits\ up\ to\ \$1050|salibandy\ ticket\ benefit\ \$1050|salibandy\ ticket\ benefits\ \$1050|\$1050\ salibandy\ ticket\ benefit|\$1050\ salibandy\ ticket\ benefits|up\ to\ \$1050\ salibandy\ ticket\ benefit|up\ to\ \$1050\ salibandy\ ticket\ benefits|salibandy\ ticket\ benefit\ for\ dogs|salibandy\ ticket\ benefits\ for\ dogs|salibandy\ ticket\ benefit\ for\ cats|salibandy\ ticket\ benefits\ for\ cats|salibandy\ ticket\ benefit\ for\ pet\ owners|salibandy\ ticket\ benefits\ for\ pet\ owners|salibandy\ ticket\ benefit\ \(dogs\)|salibandy\ ticket\ benefits\ \(dogs\)|salibandy\ ticket\ benefit\ \(cats\)|salibandy\ ticket\ benefits\ \(cats\)|salibandy\ ticket\ benefit\ 3x\ a\ month|salibandy\ ticket\ benefits\ 3x\ a\ month|salibandy\ ticket\ benefit\ 3x\ per\ month|salibandy\ ticket\ benefits\ 3x\ per\ month|salibandy\ ticket\ benefit\ 3x\ monthly|salibandy\ ticket\ benefits\ 3x\ monthly|salibandy\ ticket\ benefit\ twice\ per\ month|salibandy\ ticket\ benefits\ twice\ per\ month|salibandy\ ticket\ benefit\ once\ per\ month|salibandy\ ticket\ benefits\ once\ per\ month|salibandy\ ticket\ benefit\ for\ teams|salibandy\ ticket\ benefits\ for\ teams|salibandy\ ticket\ benefit\ for\ the\ teams|salibandy\ ticket\ benefits\ for\ the\ teams|salibandy\ ticket\ benefit\ payment|salibandy\ ticket\ benefits\ payment|salibandy\ ticket\ benefit\ payments|salibandy\ ticket\ benefits\ payments|salibandy\ ticket\ benefit\ contribution|salibandy\ ticket\ benefits\ contribution|salibandy\ ticket\ benefit\ contributions|salibandy\ ticket\ benefits\ contributions|salibandy\ ticket\ benefit\ program\ \$400|salibandy\ ticket\ benefits\ program\ \$400|salibandy\ ticket\ benefit\ package\ \$400|salibandy\ ticket\ benefits\ package\ \$400|salibandy\ ticket\ benefit\ plan\ \$400|salibandy\ ticket\ benefits\ plan\ \$400|salibandy\ ticket\ benefit\ program\ worth\ \$400|salibandy\ ticket\ benefits\ program\ worth\ \$400|salibandy\ ticket\ benefit\ package\ worth\ \$400|salibandy\ ticket\ benefits\ package\ worth\ \$400|free\ salibandy\ ticket\ benefit\ \$400|free\ salibandy\ ticket\ benefits\ \$400|salibandy\ ticket\ benefit\ for\ staff\?|salibandy\ ticket\ benefits\ for\ staff\?|salibandy\ ticket\ benefit\ for\ employees\?|salibandy\ ticket\ benefits\ for\ employees\?|salibandy\ ticket\ benefit\ for\ staff:|salibandy\ ticket\ benefits\ for\ staff:|salibandy\ ticket\ benefit\ for\ employees:|salibandy\ ticket\ benefits\ for\ employees:|salibandy\ ticket\ benefit\ for\ team\?|salibandy\ ticket\ benefits\ for\ team\?|salibandy\ ticket\ benefit\ for\ teams\?|salibandy\ ticket\ benefits\ for\ teams\?|salibandy\ ticket\ benefits\ for\ directors|salibandy\ ticket\ benefits\ on\ joining|the\ salibandy\ ticket\ benefits\ for\ employees|salibandy\ ticket\ benefits\ package\ provided|salibandy\ ticket\ benefits\ for\ gig\ workers|salibandy\ ticket\ benefits\ worth\ \$200|salibandy\ ticket\ benefits\ program\ on\ site|salibandy\ ticket\ benefit\ \$250|salibandy\ ticket\ benefit\ for\ ferrets|salibandy\ ticket\ benefits\ for\ ferrets|salibandy\ ticket\ benefit\ administration|salibandy\ ticket\ benefits\ administration|salibandy\ ticket\ benefit\ provided\ monthly|salibandy\ ticket\ benefits\ provided\ monthly|salibandy\ ticket\ benefits\ for\ nurses|salibandy\ ticket\ benefits\ for\ drivers|salibandy\ ticket\ benefit\ for\ all\ nurses|salibandy\ ticket\ benefits\ for\ all\ nurses|salibandy\ ticket\ benefit\ of\ \$12345|salibandy\ ticket\ benefits\ of\ \$12345|salibandy\ ticket\ benefit\ worth\ \$12345|salibandy\ ticket\ benefits\ worth\ \$12345|salibandy\ ticket\ benefit\ up\ to\ \$12345|salibandy\ ticket\ benefits\ up\ to\ \$12345|salibandy\ ticket\ benefit\ \$12345|salibandy\ ticket\ benefits\ \$12345|\$12345\ salibandy\ ticket\ benefit|\$12345\ salibandy\ ticket\ benefits|up\ to\ \$12345\ salibandy\ ticket\ benefit|up\ to\ \$12345\ salibandy\ ticket\ benefits|a\ salibandy\-ticket\-benefits|a\ salibandy\-ticket\-benefit\ program|a\ salibandy\-ticket\-benefits\ program|a\ salibandy\-ticket\-benefit\ plan|a\ salibandy\-ticket\-benefits\ plan|a\ salibandy\-ticket\-benefit\ package|a\ salibandy\-ticket\-benefits\ package|the\ salibandy\-ticket\-benefit\ program|the\ salibandy\-ticket\-benefits\ program|the\ salibandy\-ticket\-benefit\ plan|the\ salibandy\-ticket\-benefits\ plan|the\ salibandy\-ticket\-benefit\ package|the\ salibandy\-ticket\-benefits\ package|complimentary\ salibandy\ ticket\ benefit\ for\ volunteers|complimentary\ salibandy\ ticket\ benefits\ for\ volunteers|complimentary\ salibandy\ ticket\ benefit\ for\ dependents|complimentary\ salibandy\ ticket\ benefits\ for\ dependents|complimentary\ salibandy\ ticket\ benefit\ for\ staff|complimentary\ salibandy\ ticket\ benefits\ for\ staff|complimentary\ salibandy\ ticket\ benefit\ for\ employees|complimentary\ salibandy\ ticket\ benefits\ for\ employees|complimentary\ salibandy\-ticket\-benefit|complimentary\ salibandy\-ticket\-benefits|yearly\ salibandy\ ticket\ benefit\ for\ volunteers|yearly\ salibandy\ ticket\ benefits\ for\ volunteers|yearly\ salibandy\ ticket\ benefit\ for\ dependents|yearly\ salibandy\ ticket\ benefits\ for\ dependents|yearly\ salibandy\ ticket\ benefit\ for\ staff|yearly\ salibandy\ ticket\ benefits\ for\ staff|yearly\ salibandy\ ticket\ benefit\ for\ employees|yearly\ salibandy\ ticket\ benefits\ for\ employees|yearly\ salibandy\-ticket\-benefit|yearly\ salibandy\-ticket\-benefits|salibandy\ ticket\ benefit\ for\ all\ volunteers|salibandy\ ticket\ benefits\ for\ all\ volunteers|salibandy\ ticket\ benefit\ for\ all\ dependents|salibandy\ ticket\ benefits\ for\ all\ dependents|salibandy\ ticket\ benefit\ program\ for\ volunteers|salibandy\ ticket\ benefits\ program\ for\ volunteers|salibandy\ ticket\ benefit\ program\ for\ dependents|salibandy\ ticket\ benefits\ program\ for\ dependents|salibandy\ ticket\ benefit\ plan\ for\ volunteers|salibandy\ ticket\ benefits\ plan\ for\ volunteers|salibandy\ ticket\ benefit\ plan\ for\ dependents|salibandy\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
