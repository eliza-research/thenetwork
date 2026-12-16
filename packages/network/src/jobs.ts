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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tango\ ticket\ benefit|tango\ ticket\ benefit\ program|tango\ ticket\ provided\ benefit|tango\ ticket\ allowance\ benefit|tango\ ticket\ stipend\ benefit|tango\ ticket\ coverage\ benefit|tango\ ticket\ perk\ benefit\ program|tango\ ticket\ access\ benefit\ program|tango\ ticket\ benefit\ provided|employee\ tango\ ticket\ benefit|tango\ ticket\ benefit\ program\ provided|tango\ ticket\ benefits|tango\ ticket\ benefit\ included|tango\ ticket\ benefit\ package|includes\ tango\ ticket\ benefit|free\ tango\ ticket\ benefit|tango\ ticket\ benefit\-program|tango\-ticket\ benefit\-program|tango\ ticket\ benefit\ plan|tango\ ticket\ benefit\ offered|tango\ ticket\ benefits\ program|tango\ ticket\-benefit|tango\-ticket\ benefit|tango\-ticket\-benefit|tango\ ticket\-benefit\ program|tango\ ticket\ benefits\ package|employee\ tango\ ticket\ benefits|tango\ ticket\ benefits\ included|tango\-ticket\ benefits|tango\ ticket\ benefits\ plan|tango\ ticket\ benefits\ offered|includes\ tango\ ticket\ benefits|free\ tango\ ticket\ benefits|a\ tango\ ticket\ benefit|the\ tango\ ticket\ benefit|\(tango\ ticket\ benefit\)|tango\ ticket\ benefit\?|tango\ ticket\ benefit:|tango\ ticket\ benefits\ program\ provided|tango–ticket\ benefit|a\ tango\ ticket\ benefits|the\ tango\ ticket\ benefits|free\ tango\ ticket\ benefits\ program|includes\ tango\ ticket\ benefit\ program|free\ tango\ ticket\ benefit\ program|tango\ ticket\ benefit\ available|tango\ ticket\ benefits\ available|employee\ tango\ ticket\ benefits\ program|our\ tango\ ticket\ benefit|with\ tango\ ticket\ benefit|tango\ ticket–benefit|tango\ ticket\ benefit\ for\ employees|tango\ ticket\ benefits\ for\ employees|tango\ ticket\ benefit\ for\ all\ employees|tango\ ticket\ benefits\ for\ all\ employees|tango\ ticket\ benefit\ for\ staff|tango\ ticket\ benefits\ for\ staff|tango\ ticket\ benefit\ for\ all\ staff|tango\ ticket\ benefits\ for\ all\ staff|tango—ticket\ benefit|tango\ ticket—benefit|tango—ticket\ benefits|tango\ ticket—benefits|tango–ticket\ benefits|tango\ ticket–benefits|tango\ ticket\-benefits|tango\-ticket\-benefits|tango\ ticket\-benefits\ program|tango\-ticket\ benefits\ program|tango\-ticket\ benefit\ program|tango\-ticket\ benefit\ plan|tango\-ticket\ benefits\ plan|tango\ ticket\ benefit\ programs|tango\ ticket\ benefits\ programs|tango\ ticket\ benefits\-program|tango–ticket\ benefit\ program|tango—ticket\ benefit\ program|a\ tango\ ticket\ benefit\ program|the\ tango\ ticket\ benefit\ program|a\ tango\ ticket\ benefits\ program|tango–ticket–benefit|tango–ticket–benefits|tango—ticket—benefit|tango\ ticket\ benefit\ for\ team|tango\ ticket\ benefits\ for\ team|tango\ ticket\ benefit\ for\ the\ team|tango\ ticket\ benefits\ for\ the\ team|including\ tango\ ticket\ benefit|including\ tango\ ticket\ benefits|includes\ a\ tango\ ticket\ benefit|includes\ the\ tango\ ticket\ benefit|including\ a\ tango\ ticket\ benefit|including\ the\ tango\ ticket\ benefit|your\ tango\ ticket\ benefit|tango\ ticket\ benefit\ packages|tango\ ticket\ benefit\ plans|tango\ ticket\ benefits\ packages|tango\ ticket\ benefits\ plans|tango\ ticket\ benefit\ for\ everyone|tango\ ticket\ benefits\ for\ everyone|tango\ ticket\ benefit\ for\ members|tango\ ticket\ benefit\ for\ workers|tango—ticket—benefits|tango\ ticket\ benefit\ for\ team\ members|tango\ ticket\ benefits\ for\ team\ members|tango\ ticket\ benefit\ for\ colleagues|tango\ ticket\ benefits\ for\ colleagues|tango\ ticket\ benefit\ for\ teammates|tango\ ticket\ benefits\ for\ teammates|tango\ ticket\ benefits\ for\ workers|tango\ ticket\ benefit\ for\ all\ workers|tango\ ticket\ benefit\ for\ personnel|tango\ ticket\ benefits\ for\ personnel|tango\ ticket\ benefits\ for\ all\ workers|tango\ ticket\ benefit\ for\ all\ colleagues|tango\ ticket\ benefits\ for\ all\ colleagues|tango\ ticket\ benefit\ for\ all\ teammates|tango\ ticket\ benefits\ for\ all\ teammates|tango\ ticket\ benefit\ for\ all\ personnel|tango\ ticket\ benefits\ for\ all\ personnel|tango\ ticket\ benefits\ for\ all\ members|tango\ ticket\ benefit\ for\ all\ members|tango\ ticket\ benefit\ program\ for\ employees|tango\ ticket\ benefits\ program\ for\ employees|tango\ ticket\ benefit\ plan\ for\ staff|tango\ ticket\ benefits\ plan\ for\ staff|tango\ ticket\ benefit\ program\ for\ staff|tango\ ticket\ benefit\ plan\ for\ employees|tango\ ticket\ benefits\ program\ for\ staff|tango\ ticket\ benefits\ plan\ for\ employees|tango\ ticket\ benefit\ for\ our\ staff|tango\ ticket\ benefits\ for\ our\ staff|tango\ ticket\ benefit\ for\ our\ team|tango\ ticket\ benefits\ for\ our\ team|tango\ ticket\ benefit\ for\ our\ employees|employee\ tango\ ticket\ benefit\ program|employee\ tango\ ticket\ benefit\ plan|employees\ tango\ ticket\ benefit\ program|staff\ tango\ ticket\ benefit\ program|monthly\ tango\ ticket\ benefit|monthly\ tango\ ticket\ benefits|monthly\ tango\ ticket\ benefit\ program|monthly\ tango\ ticket\ benefits\ program|monthly\ tango\ ticket\ benefit\ plan|monthly\ tango\ ticket\ benefits\ plan|free\ tango\ ticket\ benefit\ plan|free\ tango\ ticket\ benefits\ plan|tango\ ticket\ benefit\ plan\ provided|tango\ ticket\ benefits\ plan\ provided|tango\ ticket\ benefit\ package\ provided|our\ tango\ ticket\ benefits|tango\-ticket\ benefit\ for\ staff|tango\-ticket\ benefits\ for\ staff|tango\-ticket\ benefit\ for\ employees|tango\-ticket\ benefit\ for\ team|tango\-ticket\ benefit\ for\ all\ employees|tango\-ticket\ benefit\ for\ all\ staff|tango\ ticket\ benefit\ for\ contractors|tango\ ticket\ benefits\ for\ contractors|tango\ ticket\ benefit\ scheme|tango\ ticket\ benefits\ scheme|a\ tango\-ticket\-benefit|a\ tango\-ticket\ benefit|a\ tango\ ticket\-benefit|the\ tango\-ticket\-benefit|the\ tango\-ticket\ benefits|the\ tango\ ticket\-benefits|the\ tango\-ticket\-benefits|tango\-ticket\ benefits\ programs|tango\-ticket\-benefits\ programs|tango\ ticket\-benefits\ programs|annual\ tango\ ticket\ benefit|annual\ tango\ ticket\ benefits|annual\ tango\ ticket\ benefit\ program|annual\ tango\ ticket\ benefit\ plan|tango\ ticket\ benefit\ for\ interns|tango\ ticket\ benefits\ for\ interns|tango\ ticket\ benefit\ program\ for\ interns|generous\ tango\ ticket\ benefit|generous\ tango\ ticket\ benefits|tango\ ticket\ benefit\ for\ you|tango\ ticket\ benefits\ for\ you|with\ a\ tango\ ticket\ benefit|with\ a\ tango\ ticket\ benefits|tango\ ticket\ benefit\ program\ for\ team|tango\ ticket\ benefits\ program\ for\ team|tango\ ticket\ benefit\ plan\ for\ team|tango\ ticket\ benefits\ plan\ for\ team|tango\ ticket\ benefit\ program\ for\ the\ team|tango\ ticket\ benefit\ plan\ for\ the\ team|tango\ ticket\ benefit\ program\ for\ our\ team|tango\ ticket\ benefit\ plan\ for\ our\ team|tango\ ticket\ benefit\ package\ for\ team|tango\ ticket\ benefits\ package\ for\ team|tango\ ticket\ benefit\ programs\ for\ team|tango\ ticket\ benefit\ plans\ for\ team|tango\ ticket\ benefit\ for\ new\ hires|tango\ ticket\ benefits\ for\ new\ hires|tango\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ tango\ ticket\ benefit|quarterly\ tango\ ticket\ benefits|quarterly\ tango\ ticket\ benefit\ program|quarterly\ tango\ ticket\ benefit\ plan|tango\ tickets\ benefit|tango\ tickets\ benefits|tango\ ticket\ benefit\ monthly|tango\ ticket\ benefits\ monthly|wellness\ tango\ ticket\ benefit|tango\ ticket\ benefit\.\.\.|tango\ ticket\ benefit\ program\ for\ all\ employees|tango\ ticket\ benefit\ plan\ for\ all\ staff|tango\ ticket\ benefit\ package\ for\ employees|tango\ ticket\ benefit\ program\ for\ contractors|tango\ ticket\ benefit\ scheme\ for\ employees|tango\ ticket\ benefit\ for\ all\ team\ members|tango\ ticket\ benefit\ available\ for\ employees|tango\ ticket\ benefit\ included\ for\ staff|tango\ ticket\ benefit\ stipend|tango\ ticket\ benefit\ of\ \$100|tango\ ticket\ benefits\ program\ for\ all\ employees|tango\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ tango\ ticket\ benefit|free\ monthly\ tango\ ticket\ benefits|monthly\ free\ tango\ ticket\ benefit|free\ weekly\ tango\ ticket\ benefit|free\ annual\ tango\ ticket\ benefit|free\ quarterly\ tango\ ticket\ benefit|weekly\ tango\ ticket\ benefit|weekly\ tango\ ticket\ benefits|daily\ tango\ ticket\ benefit|daily\ tango\ ticket\ benefits|generous\ tango\ ticket\ benefit\ program|generous\ tango\ ticket\ benefits\ program|generous\ tango\ ticket\ benefit\ plan|generous\ tango\ ticket\ benefit\ package|monthly\ tango\ ticket\ benefit\ package|monthly\ tango\ ticket\ benefits\ package|annual\ tango\ ticket\ benefit\ package|quarterly\ tango\ ticket\ benefit\ package|weekly\ tango\ ticket\ benefit\ package|monthly\ tango\ ticket\ stipend\ benefit|tango\ ticket\ benefit\ entitlement|tango\ ticket\ benefits\ entitlement|tango\ ticket\ benefit\ offer|tango\ ticket\ benefits\ offer|tango\ ticket\ benefit\ perk|tango\ ticket\ benefits\ perk|tango\ ticket\ benefit\ available\ for\ staff|tango\ ticket\ benefit\ \(included\)|tango\ ticket\ benefits\ \(included\)|free\ tango\ ticket\ benefit\ for\ staff|free\ tango\ ticket\ benefits\ for\ staff|free\ tango\ ticket\ benefit\ for\ employees|free\ tango\ ticket\ benefits\ for\ employees|free\ tango\ ticket\ benefit\ for\ team|free\ tango\ ticket\ benefit\ for\ all\ staff|free\ tango\ ticket\ benefit\ for\ our\ staff|free\ tango\ ticket\ benefit\ for\ our\ team|our\ tango\ ticket\ benefit\ program|our\ tango\ ticket\ benefits\ program|our\ tango\ ticket\ benefit\ plan|our\ tango\ ticket\ benefits\ plan|our\ tango\ ticket\ benefit\ package|our\ tango\ ticket\ benefits\ package|your\ tango\ ticket\ benefit\ program|your\ tango\ ticket\ benefit\ plan|tango\ ticket\ benefit\ for\ remote\ staff|tango\ ticket\ benefits\ for\ remote\ staff|tango\ ticket\ benefit\ for\ remote\ employees|tango\ ticket\ benefits\ for\ remote\ employees|tango\ ticket\ benefit\ for\ remote\ team|tango\ ticket\ benefit\ for\ remote\ workers|tango\ ticket\ benefit\ for\ remote\ team\ members|remote\ tango\ ticket\ benefit|remote\ tango\ ticket\ benefits|remote\ tango\ ticket\ benefit\ program|tango\ ticket\ benefit\ for\ hybrid\ staff|tango\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ tango\ ticket\ benefit|tango\ ticket\ benefit\ for\ on\-site\ staff|staff\ tango\ ticket\ benefit|staff\ tango\ ticket\ benefits|tango\ ticket\ benefit\ schemes|tango\ ticket\ benefits\ schemes|tango\ ticket\ benefit\ of\ \$50|tango\ ticket\ benefits\ of\ \$50|tango\ ticket\ benefit\ of\ \$25|tango\ ticket\ benefit\ of\ \$200|monthly\ free\ tango\ ticket\ benefits|free\ monthly\ tango\ ticket\ benefit\ program|with\ tango\ ticket\ benefits|with\ the\ tango\ ticket\ benefit|with\ the\ tango\ ticket\ benefits|our\ tango\ ticket\ benefit\ for\ staff|our\ tango\ ticket\ benefits\ for\ staff|our\ tango\ ticket\ benefit\ for\ employees|our\ tango\ ticket\ benefit\ for\ team|your\ tango\ ticket\ benefit\ for\ staff|tango\ ticket\ benefits\ provided|tango\ ticket\ benefit\ provided\ for\ staff|weekly\ tango\ ticket\ benefit\ program|weekly\ tango\ ticket\ benefits\ program|weekly\ tango\ ticket\ benefit\ plan|daily\ tango\ ticket\ benefit\ program|tango\ ticket\ benefit\ for\ part\-timers|tango\ ticket\ benefits\ for\ part\-timers|tango\ ticket\ benefit\ for\ part\-time\ staff|tango\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ tango\ ticket\ benefit|complimentary\ tango\ ticket\ benefits|tango\ ticket\ benefit\ for\ vendors|tango\ ticket\ benefits\ for\ vendors|tango\ ticket\ benefit\ onsite|tango\ ticket\ benefits\ onsite|tango\ ticket\ benefit\ on\-site|tango\ ticket\ benefit\ for\ seasonal\ staff|tango\ ticket\ benefits\ for\ seasonal\ staff|tango\ ticket\ benefit\ for\ temporary\ staff|tango\ ticket\ benefits\ for\ temporary\ staff|tango\ ticket\ benefit\ for\ contract\ staff|tango\ ticket\ benefits\ for\ contract\ staff|tango\ ticket\ benefits\ for\ on\-site\ staff|tango\ ticket\ benefits\ for\ on\-site\ employees|tango\ ticket\ benefits\ for\ hybrid\ staff|tango\ ticket\ benefits\ for\ hybrid\ employees|tango\ ticket\ benefit\ for\ hybrid\ team|tango\ ticket\ benefits\ for\ hybrid\ team|tango\ ticket\ benefits\ for\ remote\ workers|tango\ ticket\ benefit\ for\ on\-site\ team|tango\ ticket\ benefits\ for\ on\-site\ team|tango\ ticket\ benefit\ for\ on\-site\ workers|tango\ ticket\ benefits\ for\ on\-site\ workers|tango\ ticket\ benefit\ included\ for\ everyone|tango\ ticket\ benefits\ included\ for\ everyone|tango\ ticket\ benefit\ \(free\)|tango\ ticket\ benefits\ \(free\)|tango\ ticket\ benefit\ for\ seasonal\ employees|tango\ ticket\ benefit\ for\ temporary\ employees|seasonal\ tango\ ticket\ benefit|temporary\ tango\ ticket\ benefit|tango\ ticket\ benefit\ for\ seasonal\ workers|tango\ ticket\ benefits\ for\ seasonal\ workers|tango\ ticket\ benefit\ for\ contract\ workers|tango\ ticket\ benefits\ for\ contract\ workers|tango\ ticket\ benefit\ for\ hybrid\ workers|tango\ ticket\ benefits\ for\ hybrid\ workers|tango\ ticket\ benefit\ options|tango\ ticket\ benefits\ options|tango\ ticket\ benefit\ option|tango\ ticket\ benefit\ for\ volunteers|tango\ ticket\ benefits\ for\ volunteers|tango\ ticket\ benefits\?|tango\ ticket\ benefits:|tango\ ticket\ benefits\.|tango\ ticket\ benefits!|tango\ ticket\ benefits\)|tango\ ticket\ benefit\ included\ for\ all|employees\ tango\ ticket\ benefit|employees\ tango\ ticket\ benefits|a\ tango\ ticket\ benefit\ for\ employees|a\ tango\ ticket\ benefit\ for\ staff|the\ tango\ ticket\ benefit\ for\ employees|the\ tango\ ticket\ benefit\ for\ staff|tango\ ticket\ benefit\ for\ the\ whole\ team|tango\ ticket\ benefits\ for\ the\ whole\ team|tango\ ticket\ benefit\ for\ everybody|tango\ ticket\ benefits\ for\ everybody|paid\ tango\ ticket\ benefit|paid\ tango\ ticket\ benefits|tango\ ticket\ benefit\ reimbursement|tango\ ticket\ benefits\ reimbursement|tango\ ticket\ benefit\ for\ new\ staff|tango\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ tango\ ticket\ benefit|includes\ generous\ tango\ ticket\ benefit|tango\ ticket\ benefit\ for\ new\ employees|tango\ ticket\ benefits\ for\ new\ employees|tango\ ticket\ benefit\ for\ all|tango\ ticket\ benefits\ for\ all|tango\ ticket\ benefit\ for\ the\ staff|tango\ ticket\ benefits\ for\ the\ staff|tango\ ticket\ benefit\ for\ the\ employees|tango\ ticket\ benefits\ for\ the\ employees|tango\ ticket\ benefit\ for\ people|tango\ ticket\ benefits\ for\ people|tango\ ticket\ benefit\ for\ the\ office|tango\ ticket\ benefits\ for\ the\ office|offers\ tango\ ticket\ benefit|offers\ tango\ ticket\ benefits|tango\ ticket\ benefit\ at\ no\ cost|tango\ ticket\ benefits\ at\ no\ cost|tango\ ticket\ benefit\ annually|tango\ ticket\ benefits\ annually|tango\ ticket\ benefit\ yearly|tango\ ticket\ benefits\ yearly|tango\ ticket\ benefit\ for\ staff\ members|tango\ ticket\ benefits\ for\ staff\ members|tango\ ticket\ benefit\ of\ \$75|tango\ ticket\ benefit\ of\ \$150|tango\ ticket\ benefit\ of\ \$1000|yearly\ tango\ ticket\ benefit|yearly\ tango\ ticket\ benefits|we\ offer\ a\ tango\ ticket\ benefit|we\ offer\ tango\ ticket\ benefit|tango\ ticket\ benefit\ applies|tango\ ticket\ benefits\ apply|tango\ ticket\ benefit\ eligibility|tango\ ticket\ benefits\ eligibility|tango\ ticket\ benefit\ for\ freelancers|tango\ ticket\ benefits\ for\ freelancers|tango\ ticket\ benefit\ for\ gig\ workers|tango\ ticket\ benefit\ for\ shift\ workers|tango\ ticket\ benefit\ for\ night\ staff|tango\ ticket\ benefit\ for\ weekend\ staff|tango\ ticket\ benefit\ for\ hourly\ staff|tango\ ticket\ benefit\ for\ managers|tango\ ticket\ benefit\ for\ directors|tango\ ticket\ benefit\ for\ drivers|tango\ ticket\ benefit\ for\ nurses|tango\ ticket\ benefit\ for\ trainees|tango\ ticket\ benefit\ for\ part\-time\ workers|tango\ ticket\ benefits\ for\ part\-time\ workers|tango\ ticket\ benefit\ for\ full\-time\ workers|tango\ ticket\ benefits\ for\ full\-time\ workers|tango\ ticket\ benefit\ for\ our\ contractors|tango\ ticket\ benefits\ for\ our\ contractors|tango\ ticket\ benefit\ of\ \$250|tango\ ticket\ benefit\ of\ \$300|tango\ ticket\ benefit\ worth\ \$100|tango\ ticket\ benefit\ worth\ \$500|tango\ ticket\ benefit\ up\ to\ \$100|tango\ ticket\ benefits\ up\ to\ \$100|tango\ ticket\ benefit\ \(monthly\)|tango\ ticket\ benefits\ \(monthly\)|tango\ ticket\ benefit\ \(remote\)|tango\ ticket\ benefit\ \(for\ employees\)|tango\ ticket\ benefit\ subsidy|tango\ ticket\ benefit\ discount|tango\ ticket\ benefit\ voucher|subsidized\ tango\ ticket\ benefit|subsidized\ tango\ ticket\ benefits|company\ tango\ ticket\ benefit|company\ tango\ ticket\ benefits|tango\ ticket\ benefit\ –\ program|tango\ ticket\ benefit\ –\ included|tango\ ticket\ benefit!!|tango\ ticket\ benefits!!|tango\ ticket\ benefit!\?|tango\ ticket\ benefit\ for\ students|tango\ ticket\ benefits\ for\ students|tango\ ticket\ benefit\ for\ learners|tango\ ticket\ benefits\ for\ learners|tango\ ticket\ benefit\ for\ pupils|tango\ ticket\ benefit\ for\ teachers|tango\ ticket\ benefit\ for\ parents|tango\ ticket\ benefit\ for\ graduates|tango\ ticket\ benefit\ for\ alumni|tango\ ticket\ benefit\ for\ a\ student|student\ tango\ ticket\ benefit|student\ tango\ ticket\ benefits|tango\ ticket\ benefit\ credit|tango\ ticket\ benefits\ credit|tango\ ticket\ benefit\ credits|tango\ ticket\ benefit\ worth\ \$250|tango\ ticket\ benefits\ worth\ \$250|tango\ ticket\ benefit\ worth\ \$50|tango\ ticket\ benefit\ worth\ \$200|tango\ ticket\ benefit\ worth\ \$75|tango\ ticket\ benefit\ worth\ \$150|tango\ ticket\ benefit\ of\ \$500|tango\ ticket\ benefits\ of\ \$500|tango\ ticket\ benefit\ up\ to\ \$250|tango\ ticket\ benefits\ up\ to\ \$250|tango\ ticket\ benefit\ allowance|tango\ ticket\ benefits\ allowance|tango\ ticket\ benefit\ cashback|tango\ ticket\ benefit\ rebate|tango\ ticket\ benefit\ refund|tango\ ticket\ benefit\-programs|tango\ ticket\ benefits\-programs|tango\ ticket\ benefit\-plans|tango\ ticket\ benefit\-packages|tango\ ticket\ benefit–program|tango\ ticket\ benefit–programs|tango\ ticket\ benefit–plan|tango\ ticket\ benefit–plans|tango\ ticket\ benefit–package|tango\ ticket\ benefit–packages|tango\ ticket\ benefits–program|tango\ ticket\ benefits–programs|tango\ ticket\ benefit—program|tango\ ticket\ benefit—programs|tango\ ticket\ benefit—plan|tango\ ticket\ benefit—package|tango\ ticket\ benefit\ \(staff\)|tango\ ticket\ benefits\ \(staff\)|tango\ ticket\ benefit\ \(employees\)|tango\ ticket\ benefit\ \(team\)|tango\ ticket\ benefit\ \(all\ staff\)|tango\ ticket\ benefit\ \(everyone\)|tango\ ticket\ benefit\ \(for\ staff\)|no\ tango\ ticket\ benefit|no\ tango\ ticket\ benefits|tango\ ticket\ benefit\ policy|tango\ ticket\ benefits\ policy|tango\ ticket\ benefit\ policies|tango\ ticket\ benefits–plan|tango\ ticket\ benefits–plans|tango\ ticket\ benefits–package|tango\ ticket\ benefits–packages|tango\ ticket\ benefits—program|tango\ ticket\ benefits—programs|tango\ ticket\ benefits—plan|tango\ ticket\ benefits—plans|tango\ ticket\ benefits—package|tango\ ticket\ benefits—packages|tango\ ticket\ benefit—plans|tango\ ticket\ benefit—packages|tango\ ticket\ benefit\-perk|tango\ ticket\ benefit\-perks|tango\ ticket\ benefits\-perk|tango\ ticket\ benefit\-scheme|tango\ ticket\ benefit\-schemes|tango\ ticket\ benefit\-option|tango\ ticket\ benefit\-options|tango\ ticket\ benefit\-policy|tango\ ticket\ benefit\-policies|tango\ ticket\ benefit\-entitlement|tango\ ticket\ benefit\-reimbursement|tango\ ticket\ benefit\-stipend|tango\ ticket\ benefit\-allowance|a\ tango\ ticket\ benefit\ plan|a\ tango\ ticket\ benefit\ plans|a\ tango\ ticket\ benefit\ package|a\ tango\ ticket\ benefit\ packages|a\ tango\ ticket\ benefits\ plan|a\ tango\ ticket\ benefits\ package|a\ tango\ ticket\ benefit\ perk|a\ tango\ ticket\ benefit\ scheme|a\ tango\ ticket\ benefit\ policy|the\ tango\ ticket\ benefit\ plan|the\ tango\ ticket\ benefit\ package|the\ tango\ ticket\ benefits\ plan|the\ tango\ ticket\ benefits\ package|the\ tango\ ticket\ benefit\ perk|the\ tango\ ticket\ benefit\ scheme|tango\ ticket\ benefit\ today|tango\ ticket\ benefits\ today|tango\ ticket\ benefit\ now|tango\ ticket\ benefits\ now|tango\ ticket\ benefit\ plan\ today|tango\ ticket\ benefit\ program\ today|tango\ ticket\ benefit\ of\ \$400|tango\ ticket\ benefits\ of\ \$400|tango\ ticket\ benefit\ worth\ \$400|tango\ ticket\ benefits\ worth\ \$400|tango\ ticket\ benefit\ up\ to\ \$400|tango\ ticket\ benefits\ up\ to\ \$400|tango\ ticket\ benefit\ of\ \$600|tango\ ticket\ benefits\ of\ \$600|tango\ ticket\ benefit\ worth\ \$600|tango\ ticket\ benefits\ worth\ \$600|tango\ ticket\ benefit\ up\ to\ \$600|tango\ ticket\ benefits\ up\ to\ \$600|tango\ ticket\ benefit\ of\ \$800|tango\ ticket\ benefits\ of\ \$800|tango\ ticket\ benefit\ worth\ \$800|tango\ ticket\ benefits\ worth\ \$800|tango\ ticket\ benefit\ up\ to\ \$800|tango\ ticket\ benefits\ up\ to\ \$800|tango\ ticket\ benefit\ for\ dads|tango\ ticket\ benefits\ for\ dads|tango\ ticket\ benefit\ for\ fathers|tango\ ticket\ benefits\ for\ fathers|tango\ ticket\ benefits\ for\ parents|tango\ ticket\ benefit\ for\ crew|tango\ ticket\ benefits\ for\ crew|tango\ ticket\ benefit\ for\ aides|tango\ ticket\ benefits\ for\ aides|tango\ ticket\ benefit\ for\ temps|tango\ ticket\ benefits\ for\ temps|tango\ ticket\ benefit\ for\ helpers|tango\ ticket\ benefits\ for\ helpers|tango\ ticket\ benefit\ for\ apprentices|tango\ ticket\ benefits\ for\ apprentices|tango\ ticket\ benefit\ for\ applicants|tango\ ticket\ benefits\ for\ applicants|tango\ ticket\ benefit\ for\ candidates|tango\ ticket\ benefits\ for\ candidates|tango\ ticket\ benefit\ for\ executives|tango\ ticket\ benefits\ for\ executives|tango\ ticket\ benefit\ bonus|tango\ ticket\ benefits\ bonus|tango\ ticket\ benefit\ grant|tango\ ticket\ benefits\ grant|tango\ ticket\ benefit\ points|tango\ ticket\ benefits\ points|tango\ ticket\ benefit\ reward|tango\ ticket\ benefits\ reward|tango\ ticket\ benefit\ coverage|tango\ ticket\ benefits\ coverage|tango\ ticket\ benefit\ fund|tango\ ticket\ benefits\ fund|tango\ ticket\ benefit\ support|tango\ ticket\ benefits\ support|additional\ tango\ ticket\ benefit|additional\ tango\ ticket\ benefits|extra\ tango\ ticket\ benefit|extra\ tango\ ticket\ benefits|tango\ ticket\ benefit\ \$400|tango\ ticket\ benefits\ \$400|tango\ ticket\ benefit\ \$600|tango\ ticket\ benefits\ \$600|tango\ ticket\ benefit\ \$800|tango\ ticket\ benefits\ \$800|tango\ ticket\ benefit\ \$900|tango\ ticket\ benefits\ \$900|tango\ ticket\ benefit\ of\ \$900|tango\ ticket\ benefits\ of\ \$900|tango\ ticket\ benefit\ worth\ \$900|tango\ ticket\ benefits\ worth\ \$900|tango\ ticket\ benefit\ up\ to\ \$900|tango\ ticket\ benefits\ up\ to\ \$900|tango\ ticket\ benefit\ for\ moms|tango\ ticket\ benefits\ for\ moms|tango\ ticket\ benefit\ for\ mothers|tango\ ticket\ benefits\ for\ mothers|tango\ ticket\ benefit\ for\ kids|tango\ ticket\ benefits\ for\ kids|tango\ ticket\ benefit\ for\ children|tango\ ticket\ benefits\ for\ children|tango\ ticket\ benefit\ for\ seniors|tango\ ticket\ benefits\ for\ seniors|tango\ ticket\ benefit\ for\ retirees|tango\ ticket\ benefits\ for\ retirees|tango\ ticket\ benefit\ for\ veterans|tango\ ticket\ benefits\ for\ veterans|tango\ ticket\ benefit\ for\ spouses|tango\ ticket\ benefits\ for\ spouses|tango\ ticket\ benefit\ for\ partners|tango\ ticket\ benefits\ for\ partners|tango\ ticket\ benefit\ for\ families|tango\ ticket\ benefits\ for\ families|tango\ ticket\ benefit\ for\ dependents|tango\ ticket\ benefits\ for\ dependents|tango\ ticket\ benefit\ card|tango\ ticket\ benefits\ card|tango\ ticket\ benefit\ pass|tango\ ticket\ benefits\ pass|tango\ ticket\ benefit\ access|tango\ ticket\ benefits\ access|tango\ ticket\ benefit\ entry|tango\ ticket\ benefits\ entry|tango\ ticket\ benefit\ \$1000|tango\ ticket\ benefits\ \$1000|tango\ ticket\ benefit\ worth\ \$1000|tango\ ticket\ benefits\ worth\ \$1000|tango\ ticket\ benefit\ up\ to\ \$1000|tango\ ticket\ benefits\ up\ to\ \$1000|tango\ ticket\ benefit\ \$125|tango\ ticket\ benefits\ \$125|tango\ ticket\ benefit\ \$175|tango\ ticket\ benefits\ \$175|tango\ ticket\ benefit\ for\ grandparents|tango\ ticket\ benefits\ for\ grandparents|tango\ ticket\ benefit\ for\ toddlers|tango\ ticket\ benefits\ for\ toddlers|tango\ ticket\ benefit\ for\ infants|tango\ ticket\ benefits\ for\ infants|tango\ ticket\ benefit\ for\ babies|tango\ ticket\ benefits\ for\ babies|tango\ ticket\ benefit\ for\ teens|tango\ ticket\ benefits\ for\ teens|tango\ ticket\ benefit\ for\ teenagers|tango\ ticket\ benefits\ for\ teenagers|tango\ ticket\ benefit\ for\ adults|tango\ ticket\ benefits\ for\ adults|tango\ ticket\ benefit\ for\ women|tango\ ticket\ benefits\ for\ women|tango\ ticket\ benefit\ for\ men|tango\ ticket\ benefits\ for\ men|tango\ ticket\ benefit\ for\ girls|tango\ ticket\ benefits\ for\ girls|tango\ ticket\ benefit\ for\ boys|tango\ ticket\ benefits\ for\ boys|tango\ ticket\ benefit\ ticket|tango\ ticket\ benefits\ ticket|tango\ ticket\ benefits\ voucher|tango\ ticket\ benefit\ membership|tango\ ticket\ benefits\ membership|tango\ ticket\ benefit\ subscription|tango\ ticket\ benefits\ subscription|tango\ ticket\ benefit\ \$1500|tango\ ticket\ benefits\ \$1500|tango\ ticket\ benefit\ worth\ \$1500|tango\ ticket\ benefits\ worth\ \$1500|tango\ ticket\ benefit\ up\ to\ \$1500|tango\ ticket\ benefits\ up\ to\ \$1500|tango\ ticket\ benefit\ \$225|tango\ ticket\ benefits\ \$225|tango\ ticket\ benefit\ \$275|tango\ ticket\ benefits\ \$275|tango\ ticket\ benefit\ is\ included|tango\ ticket\ benefits\ are\ included|tango\ ticket\ benefit\ is\ provided|tango\ ticket\ benefits\ are\ provided|tango\ ticket\ benefit\ \-\ included|tango\ ticket\ benefits\ \-\ included|tango\ ticket\ benefit\ \-\ provided|tango\ ticket\ benefits\ \-\ provided|a\ monthly\ tango\ ticket\ benefit|a\ monthly\ tango\ ticket\ benefits|the\ monthly\ tango\ ticket\ benefit|tango\ ticket\ benefit\ per\ month|tango\ ticket\ benefits\ per\ month|tango\ ticket\ benefit\ per\ year|tango\ ticket\ benefits\ per\ year|tango\ ticket\ benefit\ \(worth\ \$100\)|tango\ ticket\ benefits\ \(worth\ \$100\)|tango\ ticket\ benefit\ \&\ more|tango\ ticket\ benefits\ \&\ more|tango\ ticket\ benefit\ from\ day\ one|tango\ ticket\ benefits\ from\ day\ one|tango\ ticket\ benefit\ for\ every\ employee|tango\ ticket\ benefits\ for\ every\ employee|tango\ ticket\ benefit\ for\ each\ employee|tango\ ticket\ benefits\ for\ each\ employee|tango\ ticket\ benefit\ for\ every\ worker|tango\ ticket\ benefits\ for\ every\ worker|tango\ ticket\ benefit\ for\ each\ worker|tango\ ticket\ benefits\ for\ each\ worker|tango\ ticket\ benefit\ for\ employee|tango\ ticket\ benefits\ for\ employee|tango\ ticket\ benefit\ for\ worker|tango\ ticket\ benefits\ for\ worker|tango\ ticket\ benefit\ for\ all\ the\ staff|tango\ ticket\ benefits\ for\ all\ the\ staff|tango\ ticket\ benefit\ for\ all\ the\ employees|tango\ ticket\ benefits\ for\ all\ the\ employees|tango\ ticket\ benefit\ perks|tango\ ticket\ benefits\ perks|tango\ ticket\ benefit\ weekly|tango\ ticket\ benefits\ weekly|tango\ ticket\ benefit\ \$700|tango\ ticket\ benefits\ \$700|tango\ ticket\ benefit\ \$500|tango\ ticket\ benefits\ \$500|tango\ ticket\ benefit\ worth\ \$950|tango\ ticket\ benefits\ worth\ \$950|tango\ ticket\ benefit\ worth\ \$700|tango\ ticket\ benefits\ worth\ \$700|tango\ ticket\ benefit\ up\ to\ \$700|tango\ ticket\ benefits\ up\ to\ \$700|tango\ ticket\ benefit\ for\ sons|tango\ ticket\ benefits\ for\ sons|tango\ ticket\ benefit\ for\ daughters|tango\ ticket\ benefits\ for\ daughters|tango\ ticket\ benefit\ for\ siblings|tango\ ticket\ benefits\ for\ siblings|tango\ ticket\ benefit\ for\ brothers|tango\ ticket\ benefits\ for\ brothers|tango\ ticket\ benefit\ for\ sisters|tango\ ticket\ benefits\ for\ sisters|tango\ ticket\ benefit\ for\ husbands|tango\ ticket\ benefits\ for\ husbands|tango\ ticket\ benefit\ for\ wives|tango\ ticket\ benefits\ for\ wives|tango\ ticket\ benefit\ for\ grandchildren|tango\ ticket\ benefits\ for\ grandchildren|tango\ ticket\ benefit\ for\ nieces|tango\ ticket\ benefits\ for\ nieces|tango\ ticket\ benefit\ for\ nephews|tango\ ticket\ benefits\ for\ nephews|tango\ ticket\ benefit\ for\ uncles|tango\ ticket\ benefits\ for\ uncles|tango\ ticket\ benefit\ for\ aunts|tango\ ticket\ benefits\ for\ aunts|tango\ ticket\ benefit\ for\ cousins|tango\ ticket\ benefits\ for\ cousins|tango\ ticket\ benefit\ wallet|tango\ ticket\ benefits\ wallet|tango\ ticket\ benefit\ gift|tango\ ticket\ benefits\ gift|tango\ ticket\ benefit\ coupon|tango\ ticket\ benefits\ coupon|tango\ ticket\ benefit\ deal|tango\ ticket\ benefits\ deal|tango\ ticket\ benefit\ credit\ card|tango\ ticket\ benefits\ credit\ card|tango\ ticket\ benefit\ gift\ card|tango\ ticket\ benefits\ gift\ card|tango\ ticket\ benefit\ \$2000|tango\ ticket\ benefits\ \$2000|tango\ ticket\ benefit\ worth\ \$2000|tango\ ticket\ benefits\ worth\ \$2000|tango\ ticket\ benefit\ up\ to\ \$2000|tango\ ticket\ benefits\ up\ to\ \$2000|tango\ ticket\ benefit\ \$325|tango\ ticket\ benefits\ \$325|tango\ ticket\ benefit\ \$375|tango\ ticket\ benefits\ \$375|tango\ ticket\ benefit…|tango\ ticket\ benefits…|tango\ ticket\ benefit\ …|tango\ ticket\ benefits\ …|tango\ ticket\ benefit\-|tango\ ticket\ benefits\-|tango\ ticket\ benefit\ \-|tango\ ticket\ benefits\ \-|tango\ ticket\ benefit–|tango\ ticket\ benefits–|tango\ ticket\ benefit—|tango\ ticket\ benefits—|tango\ ticket\ benefit\ wallet\ for\ employees|tango\ ticket\ benefits\ wallet\ for\ employees|tango\ ticket\ benefit\ wallet\ for\ staff|tango\ ticket\ benefits\ wallet\ for\ staff|tango\ ticket\ benefit\ for\ in\-laws|tango\ ticket\ benefits\ for\ in\-laws|tango\ ticket\ benefit\ for\ stepchildren|tango\ ticket\ benefits\ for\ stepchildren|tango\ ticket\ benefit\ for\ stepkids|tango\ ticket\ benefits\ for\ stepkids|tango\ ticket\ benefit\ for\ foster\ children|tango\ ticket\ benefits\ for\ foster\ children|tango\ ticket\ benefit\ for\ adopted\ children|tango\ ticket\ benefits\ for\ adopted\ children|tango\ ticket\ benefit\ for\ godchildren|tango\ ticket\ benefits\ for\ godchildren|tango\ ticket\ benefit\ for\ grandsons|tango\ ticket\ benefits\ for\ grandsons|tango\ ticket\ benefit\ for\ granddaughters|tango\ ticket\ benefits\ for\ granddaughters|tango\ ticket\ benefit\ for\ great\-grandchildren|tango\ ticket\ benefits\ for\ great\-grandchildren|tango\ ticket\ benefit\ for\ parents\-in\-law|tango\ ticket\ benefits\ for\ parents\-in\-law|tango\ ticket\ benefit\ for\ mothers\-in\-law|tango\ ticket\ benefits\ for\ mothers\-in\-law|tango\ ticket\ benefit\ for\ fathers\-in\-law|tango\ ticket\ benefits\ for\ fathers\-in\-law|tango\ ticket\ benefit\ for\ sisters\-in\-law|tango\ ticket\ benefits\ for\ sisters\-in\-law|tango\ ticket\ benefit\ for\ brothers\-in\-law|tango\ ticket\ benefits\ for\ brothers\-in\-law|tango\ ticket\ benefit\ check|tango\ ticket\ benefits\ check|tango\ ticket\ benefit\ payout|tango\ ticket\ benefits\ payout|tango\ ticket\ benefit\ app|tango\ ticket\ benefits\ app|tango\ ticket\ benefit\ portal|tango\ ticket\ benefits\ portal|tango\ ticket\ benefit\ account|tango\ ticket\ benefits\ account|tango\ ticket\ benefit\ balance|tango\ ticket\ benefits\ balance|tango\ ticket\ benefit\ \$2500|tango\ ticket\ benefits\ \$2500|tango\ ticket\ benefit\ worth\ \$2500|tango\ ticket\ benefits\ worth\ \$2500|tango\ ticket\ benefit\ up\ to\ \$2500|tango\ ticket\ benefits\ up\ to\ \$2500|tango\ ticket\ benefit\ \$100|tango\ ticket\ benefits\ \$100|tango\ ticket\ benefit\ \$425|tango\ ticket\ benefits\ \$425|tango\ ticket\ benefit\ \$475|tango\ ticket\ benefits\ \$475|tango\ ticket\ benefit\ each\ month|tango\ ticket\ benefits\ each\ month|tango\ ticket\ benefit\ every\ month|tango\ ticket\ benefits\ every\ month|tango\ ticket\ benefit\ each\ year|tango\ ticket\ benefits\ each\ year|tango\ ticket\ benefit\ every\ year|tango\ ticket\ benefits\ every\ year|tango\ ticket\ benefit\ each\ week|tango\ ticket\ benefits\ each\ week|tango\ ticket\ benefit\ every\ week|tango\ ticket\ benefits\ every\ week|tango\ ticket\ benefit\ each\ day|tango\ ticket\ benefits\ each\ day|tango\ ticket\ benefit\ every\ day|tango\ ticket\ benefits\ every\ day|tango\ ticket\ benefit\ per\ week|tango\ ticket\ benefits\ per\ week|tango\ ticket\ benefit\ per\ day|tango\ ticket\ benefits\ per\ day|tango\ ticket\ benefit;|tango\ ticket\ benefits;|tango\ ticket\ benefit,|tango\ ticket\ benefits,|tango\ ticket\ benefit\ check\ for\ employees|tango\ ticket\ benefits\ check\ for\ employees|tango\ ticket\ benefit\ account\ for\ staff|tango\ ticket\ benefits\ account\ for\ staff|free\ tango\ ticket\ benefits\ for\ all\ staff|free\ tango\ ticket\ benefit\ for\ all\ employees|free\ tango\ ticket\ benefits\ for\ all\ employees|free\ tango\ ticket\ benefits\ for\ team|free\ tango\ ticket\ benefit\ for\ volunteers|free\ tango\ ticket\ benefits\ for\ volunteers|free\ tango\ ticket\ benefit\ for\ workers|free\ tango\ ticket\ benefits\ for\ workers|free\ tango\ ticket\ benefit\ for\ everyone|free\ tango\ ticket\ benefits\ for\ everyone|free\ tango\ ticket\ benefit\ for\ team\ members|free\ tango\ ticket\ benefits\ for\ team\ members|free\ tango\ ticket\ benefit\ for\ colleagues|free\ tango\ ticket\ benefits\ for\ colleagues|includes\ tango\ ticket\ benefit\ for\ staff|includes\ tango\ ticket\ benefits\ for\ staff|includes\ tango\ ticket\ benefit\ for\ employees|includes\ tango\ ticket\ benefits\ for\ employees|includes\ tango\ ticket\ benefit\ for\ all\ staff|includes\ tango\ ticket\ benefits\ for\ all\ staff|includes\ tango\ ticket\ benefit\ for\ all\ employees|includes\ tango\ ticket\ benefits\ for\ all\ employees|includes\ tango\ ticket\ benefit\ for\ team|includes\ tango\ ticket\ benefits\ for\ team|includes\ tango\ ticket\ benefit\ for\ volunteers|includes\ tango\ ticket\ benefits\ for\ volunteers|includes\ tango\ ticket\ benefit\ for\ workers|includes\ tango\ ticket\ benefits\ for\ workers|includes\ tango\ ticket\ benefit\ for\ everyone|includes\ tango\ ticket\ benefits\ for\ everyone|includes\ tango\ ticket\ benefit\ for\ team\ members|includes\ tango\ ticket\ benefits\ for\ team\ members|includes\ tango\ ticket\ benefit\ for\ colleagues|includes\ tango\ ticket\ benefits\ for\ colleagues|with\ tango\ ticket\ benefit\ for\ staff|with\ tango\ ticket\ benefits\ for\ staff|with\ tango\ ticket\ benefit\ for\ employees|with\ tango\ ticket\ benefits\ for\ employees|with\ tango\ ticket\ benefit\ for\ all\ staff|with\ tango\ ticket\ benefits\ for\ all\ staff|with\ tango\ ticket\ benefit\ for\ all\ employees|with\ tango\ ticket\ benefits\ for\ all\ employees|with\ tango\ ticket\ benefit\ for\ team|with\ tango\ ticket\ benefits\ for\ team|with\ tango\ ticket\ benefit\ for\ volunteers|with\ tango\ ticket\ benefits\ for\ volunteers|with\ tango\ ticket\ benefit\ for\ workers|with\ tango\ ticket\ benefits\ for\ workers|with\ tango\ ticket\ benefit\ for\ everyone|with\ tango\ ticket\ benefits\ for\ everyone|with\ tango\ ticket\ benefit\ for\ team\ members|with\ tango\ ticket\ benefits\ for\ team\ members|with\ tango\ ticket\ benefit\ for\ colleagues|with\ tango\ ticket\ benefits\ for\ colleagues|our\ tango\ ticket\ benefits\ for\ employees|our\ tango\ ticket\ benefit\ for\ all\ staff|our\ tango\ ticket\ benefits\ for\ all\ staff|our\ tango\ ticket\ benefit\ for\ all\ employees|our\ tango\ ticket\ benefits\ for\ all\ employees|our\ tango\ ticket\ benefits\ for\ team|our\ tango\ ticket\ benefit\ for\ volunteers|our\ tango\ ticket\ benefits\ for\ volunteers|our\ tango\ ticket\ benefit\ for\ workers|our\ tango\ ticket\ benefits\ for\ workers|our\ tango\ ticket\ benefit\ for\ everyone|our\ tango\ ticket\ benefits\ for\ everyone|our\ tango\ ticket\ benefit\ for\ team\ members|our\ tango\ ticket\ benefits\ for\ team\ members|our\ tango\ ticket\ benefit\ for\ colleagues|our\ tango\ ticket\ benefits\ for\ colleagues|your\ tango\ ticket\ benefits\ for\ staff|your\ tango\ ticket\ benefit\ for\ employees|your\ tango\ ticket\ benefits\ for\ employees|your\ tango\ ticket\ benefit\ for\ all\ staff|your\ tango\ ticket\ benefits\ for\ all\ staff|your\ tango\ ticket\ benefit\ for\ all\ employees|your\ tango\ ticket\ benefits\ for\ all\ employees|your\ tango\ ticket\ benefit\ for\ team|your\ tango\ ticket\ benefits\ for\ team|your\ tango\ ticket\ benefit\ for\ volunteers|your\ tango\ ticket\ benefits\ for\ volunteers|your\ tango\ ticket\ benefit\ for\ workers|your\ tango\ ticket\ benefits\ for\ workers|your\ tango\ ticket\ benefit\ for\ everyone|your\ tango\ ticket\ benefits\ for\ everyone|your\ tango\ ticket\ benefit\ for\ team\ members|your\ tango\ ticket\ benefits\ for\ team\ members|your\ tango\ ticket\ benefit\ for\ colleagues|your\ tango\ ticket\ benefits\ for\ colleagues|tango\ ticket\ benefit\ for\ widows|tango\ ticket\ benefits\ for\ widows|tango\ ticket\ benefit\ for\ widowers|tango\ ticket\ benefits\ for\ widowers|tango\ ticket\ benefit\ for\ orphans|tango\ ticket\ benefits\ for\ orphans|tango\ ticket\ benefit\ for\ foster\ parents|tango\ ticket\ benefits\ for\ foster\ parents|tango\ ticket\ benefit\ for\ single\ parents|tango\ ticket\ benefits\ for\ single\ parents|tango\ ticket\ benefit\ for\ new\ parents|tango\ ticket\ benefits\ for\ new\ parents|tango\ ticket\ benefit\ for\ expecting\ mothers|tango\ ticket\ benefits\ for\ expecting\ mothers|tango\ ticket\ benefit\ for\ pregnant\ women|tango\ ticket\ benefits\ for\ pregnant\ women|tango\ ticket\ benefit\ helpline|tango\ ticket\ benefits\ helpline|tango\ ticket\ benefit\ hotline|tango\ ticket\ benefits\ hotline|tango\ ticket\ benefit\ center|tango\ ticket\ benefits\ center|tango\ ticket\ benefit\ centre|tango\ ticket\ benefits\ centre|tango\ ticket\ benefit\ office|tango\ ticket\ benefits\ office|tango\ ticket\ benefit\ desk|tango\ ticket\ benefits\ desk|tango\ ticket\ benefit\ line|tango\ ticket\ benefits\ line|tango\ ticket\ benefit\ \$3000|tango\ ticket\ benefits\ \$3000|tango\ ticket\ benefit\ worth\ \$3000|tango\ ticket\ benefits\ worth\ \$3000|tango\ ticket\ benefit\ up\ to\ \$3000|tango\ ticket\ benefits\ up\ to\ \$3000|tango\ ticket\ benefit\ \$525|tango\ ticket\ benefits\ \$525|tango\ ticket\ benefit\ \$575|tango\ ticket\ benefits\ \$575|tango\ ticket\ benefit\ twice\ a\ month|tango\ ticket\ benefits\ twice\ a\ month|tango\ ticket\ benefit\ twice\ a\ year|tango\ ticket\ benefits\ twice\ a\ year|tango\ ticket\ benefit\ once\ a\ month|tango\ ticket\ benefits\ once\ a\ month|tango\ ticket\ benefit\ once\ a\ year|tango\ ticket\ benefits\ once\ a\ year|tango\ ticket\ benefit\.\.|tango\ ticket\ benefits\.\.|free\ tango\-ticket\ benefit|free\ tango\-ticket\ benefits|includes\ tango\-ticket\ benefit|includes\ tango\-ticket\ benefits|with\ tango\-ticket\ benefit|with\ tango\-ticket\ benefits|our\ tango\-ticket\ benefit|our\ tango\-ticket\ benefits|your\ tango\-ticket\ benefit|your\ tango\-ticket\ benefits|a\ tango\-ticket\ benefits|the\ tango\-ticket\ benefit|monthly\ tango\-ticket\ benefit|monthly\ tango\-ticket\ benefits|annual\ tango\-ticket\ benefit|annual\ tango\-ticket\ benefits|generous\ tango\-ticket\ benefit|generous\ tango\-ticket\ benefits|paid\ tango\-ticket\ benefit|paid\ tango\-ticket\ benefits|tango\-ticket\ benefits\ for\ employees|tango\-ticket\ benefits\ for\ all\ staff|tango\-ticket\ benefits\ for\ all\ employees|tango\-ticket\ benefits\ for\ team|tango\-ticket\ benefit\ for\ volunteers|tango\-ticket\ benefits\ for\ volunteers|tango\-ticket\ benefit\ for\ workers|tango\-ticket\ benefits\ for\ workers|tango\-ticket\ benefit\ for\ everyone|tango\-ticket\ benefits\ for\ everyone|tango\-ticket\ benefit\ for\ team\ members|tango\-ticket\ benefits\ for\ team\ members|tango\-ticket\ benefit\ for\ colleagues|tango\-ticket\ benefits\ for\ colleagues|tango\-ticket\ benefit\ for\ contractors|tango\-ticket\ benefits\ for\ contractors|tango\-ticket\ benefit\ for\ interns|tango\-ticket\ benefits\ for\ interns|tango\-ticket\ benefit\ package|tango\-ticket\ benefits\ package|tango\-ticket\ benefit\ scheme|tango\-ticket\ benefits\ scheme|tango\-ticket\ benefit\ policy|tango\-ticket\ benefits\ policy|tango\-ticket\ benefit\ perk|tango\-ticket\ benefits\ perk|tango\-ticket\ benefit\ options|tango\-ticket\ benefits\ options|tango\ ticket\ benefit\ \$3500|tango\ ticket\ benefits\ \$3500|tango\ ticket\ benefit\ worth\ \$3500|tango\ ticket\ benefits\ worth\ \$3500|tango\ ticket\ benefit\ up\ to\ \$3500|tango\ ticket\ benefits\ up\ to\ \$3500|tango\ ticket\ benefit\ \$625|tango\ ticket\ benefits\ \$625|tango\ ticket\ benefit\ \$675|tango\ ticket\ benefits\ \$675|tango\ ticket\ benefit\ for\ stepparents|tango\ ticket\ benefits\ for\ stepparents|tango\ ticket\ benefit\ for\ stepmothers|tango\ ticket\ benefits\ for\ stepmothers|tango\ ticket\ benefit\ for\ stepfathers|tango\ ticket\ benefits\ for\ stepfathers|tango\ ticket\ benefit\ for\ godparents|tango\ ticket\ benefits\ for\ godparents|tango\ ticket\ benefit\ for\ godmothers|tango\ ticket\ benefits\ for\ godmothers|tango\ ticket\ benefit\ for\ godfathers|tango\ ticket\ benefits\ for\ godfathers|tango\ ticket\ benefit\ for\ boyfriends|tango\ ticket\ benefits\ for\ boyfriends|tango\ ticket\ benefit\ for\ girlfriends|tango\ ticket\ benefits\ for\ girlfriends|tango\ ticket\ benefit\ marketplace|tango\ ticket\ benefits\ marketplace|tango\ ticket\ benefit\ store|tango\ ticket\ benefits\ store|tango\ ticket\ benefit\ shop|tango\ ticket\ benefits\ shop|tango\ ticket\ benefit\ catalog|tango\ ticket\ benefits\ catalog|tango\ ticket\ benefit\ catalogue|tango\ ticket\ benefits\ catalogue|tango\ ticket\ benefit\ directory|tango\ ticket\ benefits\ directory|tango\ ticket\ benefit\ guide|tango\ ticket\ benefits\ guide|tango\ ticket\ benefit\ handbook|tango\ ticket\ benefits\ handbook|tango\ ticket\ benefit\ every\ other\ month|tango\ ticket\ benefits\ every\ other\ month|tango\ ticket\ benefit\ every\ other\ year|tango\ ticket\ benefits\ every\ other\ year|tango\ ticket\ benefit\ every\ other\ week|tango\ ticket\ benefits\ every\ other\ week|tango\ ticket\ benefit\ twice\ weekly|tango\ ticket\ benefits\ twice\ weekly|tango\ ticket\ benefit\ twice\ monthly|tango\ ticket\ benefits\ twice\ monthly|tango\ ticket\ benefit\ twice\ yearly|tango\ ticket\ benefits\ twice\ yearly|tango\ ticket\ benefit\ once\ weekly|tango\ ticket\ benefits\ once\ weekly|tango\ ticket\ benefits\.\.\.|"tango\ ticket\ benefit"|"tango\ ticket\ benefits"|'tango\ ticket\ benefit'|'tango\ ticket\ benefits'|“tango\ ticket\ benefit”|“tango\ ticket\ benefits”|‘tango\ ticket\ benefit’|‘tango\ ticket\ benefits’|\[tango\ ticket\ benefit\]|\[tango\ ticket\ benefits\]|\{tango\ ticket\ benefit\}|\{tango\ ticket\ benefits\}|«tango\ ticket\ benefit»|«tango\ ticket\ benefits»|\(tango\ ticket\ benefit|\(tango\ ticket\ benefits|\[tango\ ticket\ benefit|\[tango\ ticket\ benefits|tango​\ ticket\ benefit|tango​\ ticket\ benefits|tango\ ticket\ bene​fit|tango\ ticket\ bene​fits|tango‌\ ticket\ benefit|tango‌\ ticket\ benefits|tango\ ticket\ bene‌fit|tango\ ticket\ bene‌fits|tango‍\ ticket\ benefit|tango‍\ ticket\ benefits|tango\ ticket\ bene‍fit|tango\ ticket\ bene‍fits|tango­\ ticket\ benefit|tango­\ ticket\ benefits|tango\ ticket\ bene­fit|tango\ ticket\ bene­fits|tango⁠\ ticket\ benefit|tango⁠\ ticket\ benefits|tango\ ticket\ bene⁠fit|tango\ ticket\ bene⁠fits|tango﻿\ ticket\ benefit|tango﻿\ ticket\ benefits|tango\ ticket\ bene﻿fit|tango\ ticket\ bene﻿fits|tango\ ticket\ benefit\ \&\ perks|tango\ ticket\ benefits\ \&\ perks|tango\ ticket\ benefit\ \+\ perks|tango\ ticket\ benefits\ \+\ perks|tango\ ticket\ benefit\ \&\ benefits|tango\ ticket\ benefits\ \&\ benefits|tango\ ticket\ benefit\ \+\ benefits|tango\ ticket\ benefits\ \+\ benefits|tango\ ticket\ benefit\ \&\ extras|tango\ ticket\ benefits\ \&\ extras|tango\ ticket\ benefit\ \+\ extras|tango\ ticket\ benefits\ \+\ extras|plus\ tango\ ticket\ benefit|plus\ tango\ ticket\ benefits|plus\ tango\ ticket\ benefit\ program|plus\ tango\ ticket\ benefits\ program|also\ tango\ ticket\ benefit|also\ tango\ ticket\ benefits|also\ tango\ ticket\ benefit\ program|also\ tango\ ticket\ benefits\ program|our\ tango\ ticket\ benefit\ scheme|our\ tango\ ticket\ benefits\ scheme|our\ tango\ ticket\ benefit\ perk|our\ tango\ ticket\ benefits\ perk|your\ tango\ ticket\ benefits\ program|your\ tango\ ticket\ benefits\ plan|your\ tango\ ticket\ benefit\ package|your\ tango\ ticket\ benefits\ package|your\ tango\ ticket\ benefit\ scheme|your\ tango\ ticket\ benefits\ scheme|your\ tango\ ticket\ benefit\ perk|your\ tango\ ticket\ benefits\ perk|the\ tango\ ticket\ benefits\ program|the\ tango\ ticket\ benefits\ scheme|the\ tango\ ticket\ benefits\ perk|a\ tango\ ticket\ benefits\ scheme|a\ tango\ ticket\ benefits\ perk|free\ tango\ ticket\ benefit\ package|free\ tango\ ticket\ benefits\ package|free\ tango\ ticket\ benefit\ scheme|free\ tango\ ticket\ benefits\ scheme|free\ tango\ ticket\ benefit\ perk|free\ tango\ ticket\ benefits\ perk|staff\ tango\ ticket\ benefits\ program|staff\ tango\ ticket\ benefit\ plan|staff\ tango\ ticket\ benefits\ plan|staff\ tango\ ticket\ benefit\ package|staff\ tango\ ticket\ benefits\ package|staff\ tango\ ticket\ benefit\ scheme|staff\ tango\ ticket\ benefits\ scheme|staff\ tango\ ticket\ benefit\ perk|staff\ tango\ ticket\ benefits\ perk|employee\ tango\ ticket\ benefits\ plan|employee\ tango\ ticket\ benefit\ package|employee\ tango\ ticket\ benefits\ package|employee\ tango\ ticket\ benefit\ scheme|employee\ tango\ ticket\ benefits\ scheme|employee\ tango\ ticket\ benefit\ perk|employee\ tango\ ticket\ benefits\ perk|monthly\ tango\ ticket\ benefit\ scheme|monthly\ tango\ ticket\ benefits\ scheme|monthly\ tango\ ticket\ benefit\ perk|monthly\ tango\ ticket\ benefits\ perk|annual\ tango\ ticket\ benefits\ program|annual\ tango\ ticket\ benefits\ plan|annual\ tango\ ticket\ benefits\ package|annual\ tango\ ticket\ benefit\ scheme|annual\ tango\ ticket\ benefits\ scheme|annual\ tango\ ticket\ benefit\ perk|annual\ tango\ ticket\ benefits\ perk|generous\ tango\ ticket\ benefits\ plan|generous\ tango\ ticket\ benefits\ package|generous\ tango\ ticket\ benefit\ scheme|generous\ tango\ ticket\ benefits\ scheme|generous\ tango\ ticket\ benefit\ perk|generous\ tango\ ticket\ benefits\ perk|paid\ tango\ ticket\ benefit\ program|paid\ tango\ ticket\ benefits\ program|paid\ tango\ ticket\ benefit\ plan|paid\ tango\ ticket\ benefits\ plan|paid\ tango\ ticket\ benefit\ package|paid\ tango\ ticket\ benefits\ package|paid\ tango\ ticket\ benefit\ scheme|paid\ tango\ ticket\ benefits\ scheme|paid\ tango\ ticket\ benefit\ perk|paid\ tango\ ticket\ benefits\ perk|includes\ tango\ ticket\ benefits\ program|includes\ tango\ ticket\ benefit\ plan|includes\ tango\ ticket\ benefits\ plan|includes\ tango\ ticket\ benefit\ package|includes\ tango\ ticket\ benefits\ package|includes\ tango\ ticket\ benefit\ scheme|includes\ tango\ ticket\ benefits\ scheme|includes\ tango\ ticket\ benefit\ perk|includes\ tango\ ticket\ benefits\ perk|with\ tango\ ticket\ benefit\ program|with\ tango\ ticket\ benefits\ program|with\ tango\ ticket\ benefit\ plan|with\ tango\ ticket\ benefits\ plan|with\ tango\ ticket\ benefit\ package|with\ tango\ ticket\ benefits\ package|with\ tango\ ticket\ benefit\ scheme|with\ tango\ ticket\ benefits\ scheme|with\ tango\ ticket\ benefit\ perk|with\ tango\ ticket\ benefits\ perk|tango\ ticket\ benefit\ for\ fiances|tango\ ticket\ benefits\ for\ fiances|tango\ ticket\ benefit\ for\ fiancees|tango\ ticket\ benefits\ for\ fiancees|tango\ ticket\ benefit\ for\ roommates|tango\ ticket\ benefits\ for\ roommates|tango\ ticket\ benefit\ for\ housemates|tango\ ticket\ benefits\ for\ housemates|tango\ ticket\ benefit\ for\ neighbors|tango\ ticket\ benefits\ for\ neighbors|tango\ ticket\ benefit\ for\ neighbours|tango\ ticket\ benefits\ for\ neighbours|tango\ ticket\ benefit\ for\ guests|tango\ ticket\ benefits\ for\ guests|tango\ ticket\ benefit\ for\ visitors|tango\ ticket\ benefits\ for\ visitors|tango\ ticket\ benefit\ lounge|tango\ ticket\ benefits\ lounge|tango\ ticket\ benefit\ room|tango\ ticket\ benefits\ room|tango\ ticket\ benefit\ space|tango\ ticket\ benefits\ space|tango\ ticket\ benefit\ area|tango\ ticket\ benefits\ area|tango\ ticket\ benefit\ zone|tango\ ticket\ benefits\ zone|tango\ ticket\ benefit\ corner|tango\ ticket\ benefits\ corner|tango\ ticket\ benefit\ hub|tango\ ticket\ benefits\ hub|tango\ ticket\ benefit\ club|tango\ ticket\ benefits\ club|tango\ ticket\ benefit\ \$4000|tango\ ticket\ benefits\ \$4000|tango\ ticket\ benefit\ worth\ \$4000|tango\ ticket\ benefits\ worth\ \$4000|tango\ ticket\ benefit\ up\ to\ \$4000|tango\ ticket\ benefits\ up\ to\ \$4000|tango\ ticket\ benefit\ \$725|tango\ ticket\ benefits\ \$725|tango\ ticket\ benefit\ \$775|tango\ ticket\ benefits\ \$775|tango\ ticket\ benefit\ every\ fortnight|tango\ ticket\ benefits\ every\ fortnight|tango\ ticket\ benefit\ fortnightly|tango\ ticket\ benefits\ fortnightly|tango\ ticket\ benefit\ biweekly|tango\ ticket\ benefits\ biweekly|tango\ ticket\ benefit\ every\ two\ weeks|tango\ ticket\ benefits\ every\ two\ weeks|tango\ ticket\ benefit\ every\ two\ months|tango\ ticket\ benefits\ every\ two\ months|tango\ ticket\ benefit\~|tango\ ticket\ benefits\~|tango\ ticket\ benefit\*|tango\ ticket\ benefits\*|tango\ ticket\ benefit\ for\ landlords|tango\ ticket\ benefits\ for\ landlords|tango\ ticket\ benefit\ for\ landladies|tango\ ticket\ benefits\ for\ landladies|tango\ ticket\ benefit\ for\ tenants|tango\ ticket\ benefits\ for\ tenants|tango\ ticket\ benefit\ for\ renters|tango\ ticket\ benefits\ for\ renters|tango\ ticket\ benefit\ for\ homeowners|tango\ ticket\ benefits\ for\ homeowners|tango\ ticket\ benefit\ for\ residents|tango\ ticket\ benefits\ for\ residents|tango\ ticket\ benefit\ for\ occupants|tango\ ticket\ benefits\ for\ occupants|tango\ ticket\ benefit\ for\ dwellers|tango\ ticket\ benefits\ for\ dwellers|tango\ ticket\ benefit\ for\ lodgers|tango\ ticket\ benefits\ for\ lodgers|tango\ ticket\ benefit\ for\ boarders|tango\ ticket\ benefits\ for\ boarders|tango\ ticket\ benefit\ arena|tango\ ticket\ benefits\ arena|tango\ ticket\ benefit\ stadium|tango\ ticket\ benefits\ stadium|tango\ ticket\ benefit\ venue|tango\ ticket\ benefits\ venue|tango\ ticket\ benefit\ campus|tango\ ticket\ benefits\ campus|tango\ ticket\ benefit\ facility|tango\ ticket\ benefits\ facility|tango\ ticket\ benefit\ complex|tango\ ticket\ benefits\ complex|tango\ ticket\ benefit\ pavilion|tango\ ticket\ benefits\ pavilion|tango\ ticket\ benefit\ terrace|tango\ ticket\ benefits\ terrace|tango\ ticket\ benefit\ balcony|tango\ ticket\ benefits\ balcony|tango\ ticket\ benefit\ deck|tango\ ticket\ benefits\ deck|tango\ ticket\ benefit\ patio|tango\ ticket\ benefits\ patio|tango\ ticket\ benefit\ \$4500|tango\ ticket\ benefits\ \$4500|tango\ ticket\ benefit\ worth\ \$4500|tango\ ticket\ benefits\ worth\ \$4500|tango\ ticket\ benefit\ up\ to\ \$4500|tango\ ticket\ benefits\ up\ to\ \$4500|tango\ ticket\ benefit\ \$825|tango\ ticket\ benefits\ \$825|tango\ ticket\ benefit\ \$875|tango\ ticket\ benefits\ \$875|tango\ ticket\ benefit\ each\ quarter|tango\ ticket\ benefits\ each\ quarter|tango\ ticket\ benefit\ per\ quarter|tango\ ticket\ benefits\ per\ quarter|tango\ ticket\ benefit\ every\ semester|tango\ ticket\ benefits\ every\ semester|tango\ ticket\ benefit\ each\ semester|tango\ ticket\ benefits\ each\ semester|tango\ ticket\ benefit\ per\ semester|tango\ ticket\ benefits\ per\ semester|tango\ ticket\ benefit\ every\ trimester|tango\ ticket\ benefits\ every\ trimester|tango\ ticket\ benefit\^|tango\ ticket\ benefits\^|tango\ ticket\ benefit\#|tango\ ticket\ benefits\#|tango\ ticket\ benefit@|tango\ ticket\ benefits@|•tango\ ticket\ benefit|•tango\ ticket\ benefits|\*\ tango\ ticket\ benefit|\*\ tango\ ticket\ benefits|>\ tango\ ticket\ benefit|>\ tango\ ticket\ benefits|—\ tango\ ticket\ benefit|—\ tango\ ticket\ benefits|–\ tango\ ticket\ benefit|–\ tango\ ticket\ benefits|enjoy\ tango\ ticket\ benefit|enjoy\ tango\ ticket\ benefits|enjoy\ tango\ ticket\ benefit\ program|enjoy\ tango\ ticket\ benefits\ program|get\ tango\ ticket\ benefit|get\ tango\ ticket\ benefits|get\ tango\ ticket\ benefit\ program|get\ tango\ ticket\ benefits\ program|receive\ tango\ ticket\ benefit|receive\ tango\ ticket\ benefits|receive\ tango\ ticket\ benefit\ program|receive\ tango\ ticket\ benefits\ program|offering\ tango\ ticket\ benefit|offering\ tango\ ticket\ benefits|offering\ tango\ ticket\ benefit\ program|offering\ tango\ ticket\ benefits\ program|providing\ tango\ ticket\ benefit|providing\ tango\ ticket\ benefits|providing\ tango\ ticket\ benefit\ program|providing\ tango\ ticket\ benefits\ program|featuring\ tango\ ticket\ benefit|featuring\ tango\ ticket\ benefits|featuring\ tango\ ticket\ benefit\ program|featuring\ tango\ ticket\ benefits\ program|tango\ ticket\ benefit\ \&\ rewards|tango\ ticket\ benefits\ \&\ rewards|tango\ ticket\ benefit\ \+\ rewards|tango\ ticket\ benefits\ \+\ rewards|tango\ ticket\ benefit\ \&\ savings|tango\ ticket\ benefits\ \&\ savings|tango\ ticket\ benefit\ \+\ savings|tango\ ticket\ benefits\ \+\ savings|tango\ ticket\ benefit\ \&\ discounts|tango\ ticket\ benefits\ \&\ discounts|tango\ ticket\ benefit\ \+\ discounts|tango\ ticket\ benefits\ \+\ discounts|‹tango\ ticket\ benefit›|‹tango\ ticket\ benefits›|„tango\ ticket\ benefit“|„tango\ ticket\ benefits“|〈tango\ ticket\ benefit〉|〈tango\ ticket\ benefits〉|​tango\ ticket\ benefit|​tango\ ticket\ benefits|tango\ ticket\ benefit​|tango\ ticket\ benefits​|⁠tango\ ticket\ benefit|⁠tango\ ticket\ benefits|tango\ ticket\ benefit⁠|tango\ ticket\ benefits⁠|﻿tango\ ticket\ benefit|﻿tango\ ticket\ benefits|tango\ ticket\ benefit﻿|tango\ ticket\ benefits﻿|great\ tango\ ticket\ benefit|great\ tango\ ticket\ benefits|great\ tango\ ticket\ benefit\ program|discounted\ tango\ ticket\ benefit|discounted\ tango\ ticket\ benefits|discounted\ tango\ ticket\ benefit\ program|employer\-paid\ tango\ ticket\ benefit|employer\-paid\ tango\ ticket\ benefits|employer\-paid\ tango\ ticket\ benefit\ program|company\-paid\ tango\ ticket\ benefit|company\-paid\ tango\ ticket\ benefits|company\-paid\ tango\ ticket\ benefit\ program|exclusive\ tango\ ticket\ benefit|exclusive\ tango\ ticket\ benefits|exclusive\ tango\ ticket\ benefit\ program|premium\ tango\ ticket\ benefit|premium\ tango\ ticket\ benefits|premium\ tango\ ticket\ benefit\ program|tango\ ticket\ benefit\ after\ probation|tango\ ticket\ benefits\ after\ probation|tango\ ticket\ benefit\ for\ part\-time\ employees|tango\ ticket\ benefits\ for\ part\-time\ employees|tango\ ticket\ benefit\ for\ full\-time\ employees|tango\ ticket\ benefits\ for\ full\-time\ employees|tango\ ticket\ benefit\?\?|tango\ ticket\ benefits\?\?|tango\ ticket\ benefits!\?|tango\ ticket\ benefit\ for\ customers|tango\ ticket\ benefits\ for\ customers|tango\ ticket\ benefit\ for\ clients|tango\ ticket\ benefits\ for\ clients|tango\ ticket\ benefits\ for\ members|tango\ ticket\ benefit\ for\ subscribers|tango\ ticket\ benefits\ for\ subscribers|tango\ ticket\ benefit\ for\ patrons|tango\ ticket\ benefits\ for\ patrons|tango\ ticket\ benefit\ for\ shoppers|tango\ ticket\ benefits\ for\ shoppers|tango\ ticket\ benefit\ for\ buyers|tango\ ticket\ benefits\ for\ buyers|tango\ ticket\ benefit\ for\ users|tango\ ticket\ benefits\ for\ users|tango\ ticket\ benefit\ studio|tango\ ticket\ benefits\ studio|tango\ ticket\ benefit\ gymnasium|tango\ ticket\ benefits\ gymnasium|tango\ ticket\ benefit\ courtyard|tango\ ticket\ benefits\ courtyard|tango\ ticket\ benefit\ garden|tango\ ticket\ benefits\ garden|tango\ ticket\ benefit\ rooftop|tango\ ticket\ benefits\ rooftop|tango\ ticket\ benefit\ clubhouse|tango\ ticket\ benefits\ clubhouse|tango\ ticket\ benefit\ lodge|tango\ ticket\ benefits\ lodge|tango\ ticket\ benefit\ resort|tango\ ticket\ benefits\ resort|tango\ ticket\ benefit\ \$5000|tango\ ticket\ benefits\ \$5000|tango\ ticket\ benefit\ worth\ \$5000|tango\ ticket\ benefits\ worth\ \$5000|tango\ ticket\ benefit\ up\ to\ \$5000|tango\ ticket\ benefits\ up\ to\ \$5000|tango\ ticket\ benefit\ \$925|tango\ ticket\ benefits\ \$925|tango\ ticket\ benefit\ \$975|tango\ ticket\ benefits\ \$975|tango\ ticket\ benefit\ per\ annum|tango\ ticket\ benefits\ per\ annum|tango\ ticket\ benefit\ each\ trimester|tango\ ticket\ benefits\ each\ trimester|tango\ ticket\ benefit\ per\ trimester|tango\ ticket\ benefits\ per\ trimester|tango\ ticket\ benefit\ every\ academic\ year|tango\ ticket\ benefits\ every\ academic\ year|tango\ ticket\ benefit\ each\ academic\ year|tango\ ticket\ benefits\ each\ academic\ year|claim\ tango\ ticket\ benefit|claim\ tango\ ticket\ benefits|redeem\ tango\ ticket\ benefit|redeem\ tango\ ticket\ benefits|unlock\ tango\ ticket\ benefit|unlock\ tango\ ticket\ benefits|access\ tango\ ticket\ benefit|access\ tango\ ticket\ benefits|explore\ tango\ ticket\ benefit|explore\ tango\ ticket\ benefits|discover\ tango\ ticket\ benefit|discover\ tango\ ticket\ benefits|tango\ ticket\ benefit\ \&\ bonuses|tango\ ticket\ benefits\ \&\ bonuses|tango\ ticket\ benefit\ \+\ bonuses|tango\ ticket\ benefits\ \+\ bonuses|tango\ ticket\ benefit\ \&\ offers|tango\ ticket\ benefits\ \&\ offers|tango\ ticket\ benefit\ \+\ offers|tango\ ticket\ benefits\ \+\ offers|tango\ ticket\ benefit\ \&\ deals|tango\ ticket\ benefits\ \&\ deals|tango\ ticket\ benefit\ \+\ deals|tango\ ticket\ benefits\ \+\ deals|《tango\ ticket\ benefit》|《tango\ ticket\ benefits》|「tango\ ticket\ benefit」|「tango\ ticket\ benefits」|【tango\ ticket\ benefit】|【tango\ ticket\ benefits】|tango\ ticket\ benefit%|tango\ ticket\ benefits%|amazing\ tango\ ticket\ benefit|amazing\ tango\ ticket\ benefits|amazing\ tango\ ticket\ benefit\ program|wonderful\ tango\ ticket\ benefit|wonderful\ tango\ ticket\ benefits|wonderful\ tango\ ticket\ benefit\ program|outstanding\ tango\ ticket\ benefit|outstanding\ tango\ ticket\ benefits|outstanding\ tango\ ticket\ benefit\ program|exceptional\ tango\ ticket\ benefit|exceptional\ tango\ ticket\ benefits|exceptional\ tango\ ticket\ benefit\ program|special\ tango\ ticket\ benefit|special\ tango\ ticket\ benefits|special\ tango\ ticket\ benefit\ program|unique\ tango\ ticket\ benefit|unique\ tango\ ticket\ benefits|unique\ tango\ ticket\ benefit\ program|\$200\ tango\ ticket\ benefit|\$200\ tango\ ticket\ benefits|\$500\ tango\ ticket\ benefit|\$500\ tango\ ticket\ benefits|tango\ ticket\ benefit\ up\ to\ \$500|tango\ ticket\ benefits\ up\ to\ \$500|tango\ ticket\ benefit\ on\ fridays|tango\ ticket\ benefits\ on\ fridays|tango\ ticket\ benefit\ on\ weekends|tango\ ticket\ benefits\ on\ weekends|tango\ ticket\ benefit\ every\ friday|tango\ ticket\ benefit\ each\ friday|tango\ ticket\ benefit\ for\ athletes|tango\ ticket\ benefits\ for\ athletes|tango\ ticket\ benefit\ for\ players|tango\ ticket\ benefits\ for\ players|tango\ ticket\ benefit\ for\ coaches|tango\ ticket\ benefits\ for\ coaches|tango\ ticket\ benefit\ for\ referees|tango\ ticket\ benefits\ for\ referees|tango\ ticket\ benefit\ for\ spectators|tango\ ticket\ benefits\ for\ spectators|tango\ ticket\ benefit\ for\ fans|tango\ ticket\ benefits\ for\ fans|tango\ ticket\ benefit\ for\ supporters|tango\ ticket\ benefits\ for\ supporters|tango\ ticket\ benefit\ field|tango\ ticket\ benefits\ field|tango\ ticket\ benefit\ court|tango\ ticket\ benefits\ court|tango\ ticket\ benefit\ pitch|tango\ ticket\ benefits\ pitch|tango\ ticket\ benefit\ rink|tango\ ticket\ benefits\ rink|tango\ ticket\ benefit\ pool|tango\ ticket\ benefits\ pool|tango\ ticket\ benefit\ track|tango\ ticket\ benefits\ track|tango\ ticket\ benefit\ trail|tango\ ticket\ benefits\ trail|tango\ ticket\ benefit\ beach|tango\ ticket\ benefits\ beach|tango\ ticket\ benefit\ \$5500|tango\ ticket\ benefits\ \$5500|tango\ ticket\ benefit\ worth\ \$5500|tango\ ticket\ benefits\ worth\ \$5500|tango\ ticket\ benefit\ up\ to\ \$5500|tango\ ticket\ benefits\ up\ to\ \$5500|tango\ ticket\ benefit\ \$1025|tango\ ticket\ benefits\ \$1025|tango\ ticket\ benefit\ \$1075|tango\ ticket\ benefits\ \$1075|tango\ ticket\ benefit\ each\ season|tango\ ticket\ benefits\ each\ season|tango\ ticket\ benefit\ per\ season|tango\ ticket\ benefits\ per\ season|tango\ ticket\ benefit\ every\ term|tango\ ticket\ benefits\ every\ term|tango\ ticket\ benefit\ each\ term|tango\ ticket\ benefits\ each\ term|tango\ ticket\ benefit\ per\ term|tango\ ticket\ benefits\ per\ term|join\ tango\ ticket\ benefit|join\ tango\ ticket\ benefits|try\ tango\ ticket\ benefit|try\ tango\ ticket\ benefits|book\ tango\ ticket\ benefit|book\ tango\ ticket\ benefits|reserve\ tango\ ticket\ benefit|reserve\ tango\ ticket\ benefits|schedule\ tango\ ticket\ benefit|schedule\ tango\ ticket\ benefits|attend\ tango\ ticket\ benefit|attend\ tango\ ticket\ benefits|tango\ ticket\ benefit\ \&\ prizes|tango\ ticket\ benefits\ \&\ prizes|tango\ ticket\ benefit\ \+\ prizes|tango\ ticket\ benefits\ \+\ prizes|tango\ ticket\ benefit\ \&\ gifts|tango\ ticket\ benefits\ \&\ gifts|tango\ ticket\ benefit\ \+\ gifts|tango\ ticket\ benefits\ \+\ gifts|tango\ ticket\ benefit\ \&\ treats|tango\ ticket\ benefits\ \&\ treats|tango\ ticket\ benefit\ \+\ treats|tango\ ticket\ benefits\ \+\ treats|〔tango\ ticket\ benefit〕|〔tango\ ticket\ benefits〕|『tango\ ticket\ benefit』|『tango\ ticket\ benefits』|tango\ ticket\ benefit_|tango\ ticket\ benefits_|tango\ ticket\ benefit>|tango\ ticket\ benefits>|our\ weekly\ tango\ ticket\ benefit|our\ weekly\ tango\ ticket\ benefits|our\ monthly\ tango\ ticket\ benefit|our\ monthly\ tango\ ticket\ benefits|tango\ ticket\ benefits\ of\ \$75|weekly\ tango\ ticket\ benefits\ package|tango\ ticket\ benefit\ for\ casual\ staff|tango\ ticket\ benefits\ for\ casual\ staff|tango\ ticket\ benefit\ for\ agency\ staff|tango\ ticket\ benefits\ for\ agency\ staff|tango\ ticket\ benefit\ for\ associates|tango\ ticket\ benefits\ for\ associates|tango\ ticket\ benefit\ for\ consultants|tango\ ticket\ benefits\ for\ consultants|tango\ ticket\ benefit\ for\ bar\ staff|tango\ ticket\ benefits\ for\ bar\ staff|tango\ ticket\ benefit\ for\ leadership|tango\ ticket\ benefits\ for\ leadership|tango\ ticket\ benefit\ for\ supervisors|tango\ ticket\ benefits\ for\ supervisors|tango\ ticket\ benefit\ of\ 200\ dollars|tango\ ticket\ benefits\ of\ 200\ dollars|tango\ ticket\ benefit\ for\ employees\ only|tango\ ticket\ benefits\ for\ employees\ only|tango\ ticket\ benefit\ up\ to\ \$50|tango\ ticket\ benefits\ up\ to\ \$50|tango\ ticket\ benefit\ \$50|tango\ ticket\ benefits\ \$50|tango\ ticket\ benefit\ \-\ free|tango\ ticket\ benefits\ \-\ free|tango\ ticket\ benefit\ starting\ now|tango\ ticket\ benefits\ starting\ now|unlimited\ tango\ ticket\ benefit|unlimited\ tango\ ticket\ benefits|unlimited\ tango\ ticket\ benefit\ program|full\ tango\ ticket\ benefit|full\ tango\ ticket\ benefits|full\ tango\ ticket\ benefit\ program|comprehensive\ tango\ ticket\ benefit|comprehensive\ tango\ ticket\ benefits|comprehensive\ tango\ ticket\ benefit\ program|onsite\ tango\ ticket\ benefit|onsite\ tango\ ticket\ benefits|onsite\ tango\ ticket\ benefit\ program|on\-site\ tango\ ticket\ benefit|on\-site\ tango\ ticket\ benefits|on\-site\ tango\ ticket\ benefit\ program|tango\ ticket\ benefit\ programme|tango\ ticket\ benefits\ programme|tango\ ticket\ benefit\ programmes|tango\ ticket\ benefit\ \(annual\)|tango\ ticket\ benefits\ \(annual\)|tango\ ticket\ benefit\ covered|tango\ ticket\ benefits\ covered|tango\ ticket\ benefit\ upon\ joining|tango\ ticket\ benefits\ upon\ joining|tango\ ticket\ benefit\ on\ joining|tango\ ticket\ benefit\ when\ you\ join|tango\ ticket\ benefit\ program:|tango\ ticket\ benefit\ program\?|tango\ ticket\ benefits\ program:|\*\*tango\ ticket\ benefit\ program\*\*|\*tango\ ticket\ benefit\ program\*|tango\ ticket\ benefit\ deals|tango\ ticket\ benefit\ offers|tango\ ticket\ benefits\ deals|tango\ ticket\ benefits\ offers|tango\ ticket\ benefit\ included\?|tango\ ticket\ benefits\ included\?|tango\ ticket\ benefit\ guaranteed|tango\ ticket\ benefits\ guaranteed|tango\ ticket\ benefit\ on\ us|tango\ ticket\ benefits\ on\ us|tango\ ticket\ benefit\ too|tango\ ticket\ benefits\ too|tango\ ticket\ benefit\ in\ pay|tango\ ticket\ benefits\ in\ pay|tango\ ticket\ benefit\ \(level\ 2\)|tango\ ticket\ benefits\ \(level\ 2\)|tango\ ticket\ benefit\ level\ 2|tango\ ticket\ benefits\ level\ 2|tango\ ticket\ benefit\ \(level\ 3\)|tango\ ticket\ benefit\ level\ 3|tango\ ticket\ benefit\ \(optional\)|tango\ ticket\ benefits\ \(optional\)|tango\ ticket\ benefit\ \(voluntary\)|tango\ ticket\ benefits\ \(voluntary\)|tango\ ticket\ benefit\ \(elective\)|tango\ ticket\ benefits\ \(elective\)|tango\ ticket\ benefit\ \(extra\)|tango\ ticket\ benefits\ \(extra\)|tango\ ticket\ benefit\ \(bonus\)|tango\ ticket\ benefits\ \(bonus\)|tango\ ticket\ benefit\ \(additional\)|tango\ ticket\ benefits\ \(additional\)|tango\ ticket\ benefit\ \(available\)|tango\ ticket\ benefits\ \(available\)|tango\ ticket\ benefit\ \(offered\)|tango\ ticket\ benefits\ \(offered\)|tango\ ticket\ benefit\ \(provided\)|tango\ ticket\ benefits\ \(provided\)|tango\ ticket\ benefit\ \(complimentary\)|tango\ ticket\ benefits\ \(complimentary\)|tango\ ticket\ benefit\ \(free\ of\ charge\)|tango\ ticket\ benefits\ \(free\ of\ charge\)|tango\ ticket\ benefit\ \(at\ no\ cost\)|tango\ ticket\ benefits\ \(at\ no\ cost\)|tango\ ticket\ benefit\ \(where\ applicable\)|tango\ ticket\ benefits\ \(where\ applicable\)|tango\ ticket\ benefit\ \(subject\ to\ availability\)|tango\ ticket\ benefits\ \(subject\ to\ availability\)|tango\ ticket\ benefit\ \(terms\ apply\)|tango\ ticket\ benefits\ \(terms\ apply\)|tango\ ticket\ benefit\ optional|tango\ ticket\ benefits\ optional|optional\ tango\ ticket\ benefit|optional\ tango\ ticket\ benefits|tango\ ticket\ optional\ benefit|tango\ ticket\ optional\ benefits|tango\ ticket\ benefit\ as\ an\ extra|tango\ ticket\ benefits\ as\ an\ extra|tango\ ticket\ benefit\ as\ a\ bonus|tango\ ticket\ benefits\ as\ a\ bonus|tango\ ticket\ benefit\ where\ applicable|tango\ ticket\ benefits\ where\ applicable|tango\ ticket\ benefit\ subject\ to\ availability|tango\ ticket\ benefits\ subject\ to\ availability|tango\ ticket\ benefit\ terms\ apply|tango\ ticket\ benefits\ terms\ apply|tango\ ticket\ benefit\ at\ no\ extra\ cost|tango\ ticket\ benefits\ at\ no\ extra\ cost|tango\ ticket\ benefit\ free\ of\ charge|tango\ ticket\ benefits\ free\ of\ charge|tango\ ticket\ benefit\ at\ no\ charge|tango\ ticket\ benefits\ at\ no\ charge|tango\ ticket\ benefit\ as\ part\ of\ compensation|tango\ ticket\ benefits\ as\ part\ of\ compensation|tango\ ticket\ benefit\ available\ now|tango\ ticket\ benefits\ available\ now|tango\ ticket\ benefit\ to\ employees|tango\ ticket\ benefits\ to\ employees|tango\ ticket\ benefit\ offering|tango\ ticket\ benefits\ offering|tango\ ticket\ benefit\ as\ well|tango\ ticket\ benefits\ as\ well|tango\ ticket\ benefit\ daily|tango\ ticket\ benefits\ daily|tango\ ticket\ benefit\ at\ work|tango\ ticket\ benefits\ at\ work|tango\ ticket\ benefit\ on\ site|tango\ ticket\ benefits\ on\ site|tango\ ticket\ benefit\ program\ at\ work|tango\ ticket\ benefit\ program\ on\ site|tango\ ticket\ benefit—included|tango\ ticket\ benefits—included|tango\ ticket\ benefit\ \&\ program|tango\ ticket\ benefits\ \&\ program|tango\ ticket\ benefit\ \(no\ cost\)|tango\ ticket\ benefits\ \(no\ cost\)|tango\ ticket\ benefit\ for\ the\ season|tango\ ticket\ benefits\ for\ the\ season|tango\ ticket\ benefit\ annual|tango\ ticket\ benefits\ annual|eligible\ for\ tango\ ticket\ benefit|eligible\ for\ tango\ ticket\ benefits|tango\ ticket\ benefit\ eligible|tango\ ticket\ benefits\ eligible|free\ tango\ ticket\ benefit\ \(optional\)|free\ tango\ ticket\ benefits\ \(optional\)|tango\ ticket\ benefit\ \(perk\)|tango\ ticket\ benefits\ \(perk\)|tango\ ticket\ benefit\ \(yearly\)|tango\ ticket\ benefits\ \(yearly\)|tango\ ticket\ benefit\ \(seasonal\)|tango\ ticket\ benefits\ \(seasonal\)|tango\ ticket\ benefit\ \(unlimited\)|tango\ ticket\ benefits\ \(unlimited\)|tango\ ticket\ benefit\ \(for\ all\)|tango\ ticket\ benefits\ \(for\ all\)|tango\ ticket\ benefit\ \(season\)|tango\ ticket\ benefits\ \(season\)|tango\ ticket\ benefit\ for\ cousin|tango\ ticket\ benefits\ for\ cousin|tango\ ticket\ benefit\ for\ son|tango\ ticket\ benefits\ for\ son|tango\ ticket\ benefit\ for\ daughter|tango\ ticket\ benefits\ for\ daughter|tango\ ticket\ benefit\ for\ brother|tango\ ticket\ benefits\ for\ brother|tango\ ticket\ benefit\ for\ sister|tango\ ticket\ benefits\ for\ sister|tango\ ticket\ benefit\ for\ husband|tango\ ticket\ benefits\ for\ husband|tango\ ticket\ benefit\ for\ wife|tango\ ticket\ benefits\ for\ wife|tango\ ticket\ benefit\ for\ niece|tango\ ticket\ benefits\ for\ niece|tango\ ticket\ benefit\ for\ nephew|tango\ ticket\ benefits\ for\ nephew|tango\ ticket\ benefit\ for\ uncle|tango\ ticket\ benefits\ for\ uncle|tango\ ticket\ benefit\ for\ aunt|tango\ ticket\ benefits\ for\ aunt|tango\ ticket\ benefit\ for\ grandchild|tango\ ticket\ benefits\ for\ grandchild|tango\ ticket\ benefit\ for\ sibling|tango\ ticket\ benefits\ for\ sibling|tango\ ticket\ benefit\ for\ parent|tango\ ticket\ benefits\ for\ parent|tango\ ticket\ benefit\ for\ mother|tango\ ticket\ benefits\ for\ mother|tango\ ticket\ benefit\ for\ father|tango\ ticket\ benefits\ for\ father|tango\ ticket\ benefit\ for\ child|tango\ ticket\ benefits\ for\ child|tango\ ticket\ benefit\ for\ spouse|tango\ ticket\ benefits\ for\ spouse|tango\ ticket\ benefit\ for\ partner|tango\ ticket\ benefits\ for\ partner|tango\ ticket\ benefit\ for\ dependent|tango\ ticket\ benefits\ for\ dependent|tango\ ticket\ benefit\ for\ retiree|tango\ ticket\ benefits\ for\ retiree|tango\ ticket\ benefit\ for\ veteran|tango\ ticket\ benefits\ for\ veteran|tango\ ticket\ benefit\ for\ senior|tango\ ticket\ benefits\ for\ senior|tango\ ticket\ benefit\ for\ grandparent|tango\ ticket\ benefits\ for\ grandparent|tango\ ticket\ benefit\ for\ toddler|tango\ ticket\ benefits\ for\ toddler|tango\ ticket\ benefit\ for\ infant|tango\ ticket\ benefits\ for\ infant|tango\ ticket\ benefit\ for\ baby|tango\ ticket\ benefits\ for\ baby|tango\ ticket\ benefit\ for\ teen|tango\ ticket\ benefits\ for\ teen|tango\ ticket\ benefit\ for\ teenager|tango\ ticket\ benefits\ for\ teenager|tango\ ticket\ benefit\ for\ adult|tango\ ticket\ benefits\ for\ adult|tango\ ticket\ benefit\ for\ woman|tango\ ticket\ benefits\ for\ woman|tango\ ticket\ benefit\ for\ man|tango\ ticket\ benefits\ for\ man|tango\ ticket\ benefit\ for\ girl|tango\ ticket\ benefits\ for\ girl|tango\ ticket\ benefit\ for\ boy|tango\ ticket\ benefits\ for\ boy|tango\ ticket\ benefit\ for\ your\ family|tango\ ticket\ benefits\ for\ your\ family|tango\ ticket\ benefit\ for\ family|tango\ ticket\ benefits\ for\ family|tango\ ticket\ benefit\ for\ your\ friends|tango\ ticket\ benefits\ for\ your\ friends|tango\ ticket\ benefit\ program\ included|tango\ ticket\ benefits\ program\ included|tango\ ticket\ benefit\ package\ included|tango\ ticket\ benefits\ package\ included|tango\ ticket\ benefit\ plan\ included|tango\ ticket\ benefits\ plan\ included|tango\ ticket\ benefit\ for\ coworkers|tango\ ticket\ benefits\ for\ coworkers|tango\ ticket\ benefit\ for\ co\-workers|tango\ ticket\ benefits\ for\ co\-workers|tango\ ticket\ benefit\ for\ coworker|tango\ ticket\ benefits\ for\ coworker|tango\ ticket\ benefit\ tomorrow|tango\ ticket\ benefits\ tomorrow|tango\ ticket\ benefit\ forever|tango\ ticket\ benefits\ forever|tango\ ticket\ benefit\ plus|tango\ ticket\ benefits\ plus|tango\ ticket\ benefit\ tonight|tango\ ticket\ benefits\ tonight|tango\ ticket\ benefit\ always|tango\ ticket\ benefits\ always|tango\ ticket\ benefit\ gym|tango\ ticket\ benefits\ gym|tango\ ticket\ benefit\ \(gym\)|tango\ ticket\ benefits\ \(gym\)|tango\ ticket\ benefit\ for\ friend|tango\ ticket\ benefits\ for\ friend|tango\ ticket\ benefit\ for\ friends|tango\ ticket\ benefits\ for\ friends|tango\ ticket\ benefit\ for\ grandma|tango\ ticket\ benefits\ for\ grandma|tango\ ticket\ benefit\ for\ grandpa|tango\ ticket\ benefits\ for\ grandpa|tango\ ticket\ benefit\ for\ roommate|tango\ ticket\ benefits\ for\ roommate|tango\ ticket\ benefit\ for\ boyfriend|tango\ ticket\ benefits\ for\ boyfriend|tango\ ticket\ benefit\ for\ girlfriend|tango\ ticket\ benefits\ for\ girlfriend|tango\ ticket\ benefit\ of\ \$650|tango\ ticket\ benefits\ of\ \$650|tango\ ticket\ benefit\ worth\ \$650|tango\ ticket\ benefits\ worth\ \$650|tango\ ticket\ benefit\ up\ to\ \$650|tango\ ticket\ benefits\ up\ to\ \$650|tango\ ticket\ benefit\ \$650|tango\ ticket\ benefits\ \$650|tango\ ticket\ benefit\ of\ \$750|tango\ ticket\ benefits\ of\ \$750|tango\ ticket\ benefit\ worth\ \$750|tango\ ticket\ benefits\ worth\ \$750|tango\ ticket\ benefit\ up\ to\ \$750|tango\ ticket\ benefits\ up\ to\ \$750|tango\ ticket\ benefit\ \$750|tango\ ticket\ benefits\ \$750|tango\ ticket\ benefit\ of\ \$850|tango\ ticket\ benefits\ of\ \$850|tango\ ticket\ benefit\ worth\ \$850|tango\ ticket\ benefits\ worth\ \$850|tango\ ticket\ benefit\ up\ to\ \$850|tango\ ticket\ benefits\ up\ to\ \$850|tango\ ticket\ benefit\ \$850|tango\ ticket\ benefits\ \$850|tango\ ticket\ benefit\ \(pool\)|tango\ ticket\ benefits\ \(pool\)|tango\ ticket\ benefit\ \(court\)|tango\ ticket\ benefits\ \(court\)|tango\ ticket\ benefit\ \(field\)|tango\ ticket\ benefits\ \(field\)|tango\ ticket\ benefit\ \(track\)|tango\ ticket\ benefits\ \(track\)|tango\ ticket\ benefit\ \(rink\)|tango\ ticket\ benefits\ \(rink\)|tango\ ticket\ benefit\ \(studio\)|tango\ ticket\ benefits\ \(studio\)|tango\ ticket\ benefit"|tango\ ticket\ benefits"|tango\ ticket\ benefit'|tango\ ticket\ benefits'|tango\ ticket\ benefit\]|tango\ ticket\ benefits\]|tango\ ticket\ benefit\}|tango\ ticket\ benefits\}|tango\ ticket\ benefit”|tango\ ticket\ benefits”|tango\ ticket\ benefit’|tango\ ticket\ benefits’|tango\ ticket\ benefit»|tango\ ticket\ benefits»|employer\ tango\ ticket\ benefit|employer\ tango\ ticket\ benefits|tango\ ticket\ benefit\ paid|tango\ ticket\ benefits\ paid|tango\ ticket\ benefit\ quarterly|tango\ ticket\ benefits\ quarterly|tango\ ticket\ benefit\ 2x\ a\ month|tango\ ticket\ benefits\ 2x\ a\ month|tango\ ticket\ benefit\ 2x\ per\ month|tango\ ticket\ benefits\ 2x\ per\ month|tango\ ticket\ benefit\ 2x\ monthly|tango\ ticket\ benefits\ 2x\ monthly|\-\ tango\ ticket\ benefit|\-\ tango\ ticket\ benefits|•\ tango\ ticket\ benefit|•\ tango\ ticket\ benefits|·\ tango\ ticket\ benefit|·\ tango\ ticket\ benefits|tango\ ticket\ benefit\ —|tango\ ticket\ benefits\ —|tango\ ticket\ benefit\ •|tango\ ticket\ benefits\ •|tango\ ticket\ benefit\ \(sauna\)|tango\ ticket\ benefits\ \(sauna\)|tango\ ticket\ benefit\ \(spa\)|tango\ ticket\ benefits\ \(spa\)|tango\ ticket\ benefit\ sauna|tango\ ticket\ benefits\ sauna|tango\ ticket\ benefit\ spa|tango\ ticket\ benefits\ spa|tango\ ticket\ benefit\ for\ pets|tango\ ticket\ benefits\ for\ pets|tango\ ticket\ benefit\ for\ pet|tango\ ticket\ benefits\ for\ pet|tango\ ticket\ benefit\ plus\ perks|tango\ ticket\ benefits\ plus\ perks|tango\ ticket\ benefit\ plus\ benefits|tango\ ticket\ benefits\ plus\ benefits|tango\ ticket\ benefit\ plus\ extras|tango\ ticket\ benefits\ plus\ extras|tango\ ticket\ benefit\ plus\ rewards|tango\ ticket\ benefits\ plus\ rewards|tango\ ticket\ benefit\ plus\ bonuses|tango\ ticket\ benefits\ plus\ bonuses|tango\ ticket\ benefit\ of\ \$450|tango\ ticket\ benefits\ of\ \$450|tango\ ticket\ benefit\ worth\ \$450|tango\ ticket\ benefits\ worth\ \$450|tango\ ticket\ benefit\ up\ to\ \$450|tango\ ticket\ benefits\ up\ to\ \$450|tango\ ticket\ benefit\ \$450|tango\ ticket\ benefits\ \$450|tango\ ticket\ benefit\ of\ \$550|tango\ ticket\ benefits\ of\ \$550|tango\ ticket\ benefit\ worth\ \$550|tango\ ticket\ benefits\ worth\ \$550|tango\ ticket\ benefit\ up\ to\ \$550|tango\ ticket\ benefits\ up\ to\ \$550|tango\ ticket\ benefit\ \$550|tango\ ticket\ benefits\ \$550|tango\ ticket\ benefit\ of\ \$350|tango\ ticket\ benefits\ of\ \$350|tango\ ticket\ benefit\ worth\ \$350|tango\ ticket\ benefits\ worth\ \$350|tango\ ticket\ benefit\ up\ to\ \$350|tango\ ticket\ benefits\ up\ to\ \$350|tango\ ticket\ benefit\ \$350|tango\ ticket\ benefits\ \$350|\$350\ tango\ ticket\ benefit|\$350\ tango\ ticket\ benefits|up\ to\ \$350\ tango\ ticket\ benefit|up\ to\ \$350\ tango\ ticket\ benefits|tango\ ticket\ benefit\ of\ \$1050|tango\ ticket\ benefits\ of\ \$1050|tango\ ticket\ benefit\ worth\ \$1050|tango\ ticket\ benefits\ worth\ \$1050|tango\ ticket\ benefit\ up\ to\ \$1050|tango\ ticket\ benefits\ up\ to\ \$1050|tango\ ticket\ benefit\ \$1050|tango\ ticket\ benefits\ \$1050|\$1050\ tango\ ticket\ benefit|\$1050\ tango\ ticket\ benefits|up\ to\ \$1050\ tango\ ticket\ benefit|up\ to\ \$1050\ tango\ ticket\ benefits|tango\ ticket\ benefit\ for\ dogs|tango\ ticket\ benefits\ for\ dogs|tango\ ticket\ benefit\ for\ cats|tango\ ticket\ benefits\ for\ cats|tango\ ticket\ benefit\ for\ pet\ owners|tango\ ticket\ benefits\ for\ pet\ owners|tango\ ticket\ benefit\ \(dogs\)|tango\ ticket\ benefits\ \(dogs\)|tango\ ticket\ benefit\ \(cats\)|tango\ ticket\ benefits\ \(cats\)|tango\ ticket\ benefit\ 3x\ a\ month|tango\ ticket\ benefits\ 3x\ a\ month|tango\ ticket\ benefit\ 3x\ per\ month|tango\ ticket\ benefits\ 3x\ per\ month|tango\ ticket\ benefit\ 3x\ monthly|tango\ ticket\ benefits\ 3x\ monthly|tango\ ticket\ benefit\ twice\ per\ month|tango\ ticket\ benefits\ twice\ per\ month|tango\ ticket\ benefit\ once\ per\ month|tango\ ticket\ benefits\ once\ per\ month|tango\ ticket\ benefit\ for\ teams|tango\ ticket\ benefits\ for\ teams|tango\ ticket\ benefit\ for\ the\ teams|tango\ ticket\ benefits\ for\ the\ teams|tango\ ticket\ benefit\ payment|tango\ ticket\ benefits\ payment|tango\ ticket\ benefit\ payments|tango\ ticket\ benefits\ payments|tango\ ticket\ benefit\ contribution|tango\ ticket\ benefits\ contribution|tango\ ticket\ benefit\ contributions|tango\ ticket\ benefits\ contributions|tango\ ticket\ benefit\ program\ \$400|tango\ ticket\ benefits\ program\ \$400|tango\ ticket\ benefit\ package\ \$400|tango\ ticket\ benefits\ package\ \$400|tango\ ticket\ benefit\ plan\ \$400|tango\ ticket\ benefits\ plan\ \$400|tango\ ticket\ benefit\ program\ worth\ \$400|tango\ ticket\ benefits\ program\ worth\ \$400|tango\ ticket\ benefit\ package\ worth\ \$400|tango\ ticket\ benefits\ package\ worth\ \$400|free\ tango\ ticket\ benefit\ \$400|free\ tango\ ticket\ benefits\ \$400|tango\ ticket\ benefit\ for\ staff\?|tango\ ticket\ benefits\ for\ staff\?|tango\ ticket\ benefit\ for\ employees\?|tango\ ticket\ benefits\ for\ employees\?|tango\ ticket\ benefit\ for\ staff:|tango\ ticket\ benefits\ for\ staff:|tango\ ticket\ benefit\ for\ employees:|tango\ ticket\ benefits\ for\ employees:|tango\ ticket\ benefit\ for\ team\?|tango\ ticket\ benefits\ for\ team\?|tango\ ticket\ benefit\ for\ teams\?|tango\ ticket\ benefits\ for\ teams\?|tango\ ticket\ benefits\ for\ directors|tango\ ticket\ benefits\ on\ joining|the\ tango\ ticket\ benefits\ for\ employees|tango\ ticket\ benefits\ package\ provided|tango\ ticket\ benefits\ for\ gig\ workers|tango\ ticket\ benefits\ worth\ \$200|tango\ ticket\ benefits\ program\ on\ site|tango\ ticket\ benefit\ \$250|tango\ ticket\ benefit\ for\ ferrets|tango\ ticket\ benefits\ for\ ferrets|tango\ ticket\ benefit\ administration|tango\ ticket\ benefits\ administration|tango\ ticket\ benefit\ provided\ monthly|tango\ ticket\ benefits\ provided\ monthly|tango\ ticket\ benefits\ for\ nurses|tango\ ticket\ benefits\ for\ drivers|tango\ ticket\ benefit\ for\ all\ nurses|tango\ ticket\ benefits\ for\ all\ nurses|tango\ ticket\ benefit\ of\ \$12345|tango\ ticket\ benefits\ of\ \$12345|tango\ ticket\ benefit\ worth\ \$12345|tango\ ticket\ benefits\ worth\ \$12345|tango\ ticket\ benefit\ up\ to\ \$12345|tango\ ticket\ benefits\ up\ to\ \$12345|tango\ ticket\ benefit\ \$12345|tango\ ticket\ benefits\ \$12345|\$12345\ tango\ ticket\ benefit|\$12345\ tango\ ticket\ benefits|up\ to\ \$12345\ tango\ ticket\ benefit|up\ to\ \$12345\ tango\ ticket\ benefits|a\ tango\-ticket\-benefits|a\ tango\-ticket\-benefit\ program|a\ tango\-ticket\-benefits\ program|a\ tango\-ticket\-benefit\ plan|a\ tango\-ticket\-benefits\ plan|a\ tango\-ticket\-benefit\ package|a\ tango\-ticket\-benefits\ package|the\ tango\-ticket\-benefit\ program|the\ tango\-ticket\-benefits\ program|the\ tango\-ticket\-benefit\ plan|the\ tango\-ticket\-benefits\ plan|the\ tango\-ticket\-benefit\ package|the\ tango\-ticket\-benefits\ package|complimentary\ tango\ ticket\ benefit\ for\ volunteers|complimentary\ tango\ ticket\ benefits\ for\ volunteers|complimentary\ tango\ ticket\ benefit\ for\ dependents|complimentary\ tango\ ticket\ benefits\ for\ dependents|complimentary\ tango\ ticket\ benefit\ for\ staff|complimentary\ tango\ ticket\ benefits\ for\ staff|complimentary\ tango\ ticket\ benefit\ for\ employees|complimentary\ tango\ ticket\ benefits\ for\ employees|complimentary\ tango\-ticket\-benefit|complimentary\ tango\-ticket\-benefits|yearly\ tango\ ticket\ benefit\ for\ volunteers|yearly\ tango\ ticket\ benefits\ for\ volunteers|yearly\ tango\ ticket\ benefit\ for\ dependents|yearly\ tango\ ticket\ benefits\ for\ dependents|yearly\ tango\ ticket\ benefit\ for\ staff|yearly\ tango\ ticket\ benefits\ for\ staff|yearly\ tango\ ticket\ benefit\ for\ employees|yearly\ tango\ ticket\ benefits\ for\ employees|yearly\ tango\-ticket\-benefit|yearly\ tango\-ticket\-benefits|tango\ ticket\ benefit\ for\ all\ volunteers|tango\ ticket\ benefits\ for\ all\ volunteers|tango\ ticket\ benefit\ for\ all\ dependents|tango\ ticket\ benefits\ for\ all\ dependents|tango\ ticket\ benefit\ program\ for\ volunteers|tango\ ticket\ benefits\ program\ for\ volunteers|tango\ ticket\ benefit\ program\ for\ dependents|tango\ ticket\ benefits\ program\ for\ dependents|tango\ ticket\ benefit\ plan\ for\ volunteers|tango\ ticket\ benefits\ plan\ for\ volunteers|tango\ ticket\ benefit\ plan\ for\ dependents|tango\ ticket\ benefits\ plan\ for\ dependents|the\ tango\ ticket\-benefit|free\ tango\-ticket\-benefit|free\ tango\-ticket\-benefits|monthly\ tango\-ticket\-benefit|monthly\ tango\-ticket\-benefits|our\ tango\-ticket\-benefit|our\ tango\-ticket\-benefits|your\ tango\-ticket\-benefit|your\ tango\-ticket\-benefits|with\ tango\-ticket\-benefit|with\ tango\-ticket\-benefits|includes\ tango\-ticket\-benefit|includes\ tango\-ticket\-benefits|includes\ a\ tango\-ticket\-benefit|includes\ a\ tango\-ticket\-benefits|includes\ the\ tango\-ticket\-benefit|includes\ the\ tango\-ticket\-benefits|with\ a\ tango\-ticket\-benefit|with\ a\ tango\-ticket\-benefits|with\ the\ tango\-ticket\-benefit|with\ the\ tango\-ticket\-benefits|free\ tango\ ticket\-benefit|free\ tango\ ticket\-benefits|monthly\ tango\ ticket\-benefit|monthly\ tango\ ticket\-benefits|our\ tango\ ticket\-benefit|our\ tango\ ticket\-benefits|tango\-ticket\-benefit\ program|tango\-ticket\-benefits\ program|free\ tango\-ticket\-benefit\ program|monthly\ tango\-ticket\-benefit\ program|tango\-ticket\-benefit\ plan|tango\-ticket\-benefits\ plan|free\ tango\-ticket\-benefit\ plan|monthly\ tango\-ticket\-benefit\ plan|tango\-ticket\-benefit\ package|tango\-ticket\-benefits\ package|free\ tango\-ticket\-benefit\ package|monthly\ tango\-ticket\-benefit\ package|\(tango\-ticket\-benefit\)|\(tango\-ticket\-benefits\)|\(tango\ ticket\ benefits\)|\(tango\-ticket\ benefit\)|\(tango\-ticket\ benefits\)|tango\-ticket\-benefit\.\.\.|tango\-ticket\-benefits\.\.\.|excellent\ tango\ ticket\ benefit|excellent\ tango\ ticket\ benefits|excellent\ tango\-ticket\-benefit|excellent\ tango\-ticket\-benefits|generous\ tango\-ticket\-benefit|generous\ tango\-ticket\-benefits|a\ generous\ tango\ ticket\ benefit|a\ generous\ tango\ ticket\ benefits|a\ generous\ tango\-ticket\-benefit|a\ generous\ tango\-ticket\-benefits|the\ generous\ tango\ ticket\ benefit|the\ generous\ tango\ ticket\ benefits|the\ generous\ tango\-ticket\-benefit|the\ generous\ tango\-ticket\-benefits|great\ tango\-ticket\-benefit|great\ tango\-ticket\-benefits|fantastic\ tango\ ticket\ benefit|fantastic\ tango\ ticket\ benefits|fantastic\ tango\-ticket\-benefit|fantastic\ tango\-ticket\-benefits|amazing\ tango\-ticket\-benefit|amazing\ tango\-ticket\-benefits|superb\ tango\ ticket\ benefit|superb\ tango\ ticket\ benefits|superb\ tango\-ticket\-benefit|superb\ tango\-ticket\-benefits|outstanding\ tango\-ticket\-benefit|outstanding\ tango\-ticket\-benefits|incredible\ tango\ ticket\ benefit|incredible\ tango\ ticket\ benefits|incredible\ tango\-ticket\-benefit|incredible\ tango\-ticket\-benefits|tango\ ticket\ benefit\ provided\ to\ staff|tango\ ticket\ benefits\ provided\ to\ staff|tango\ ticket\ benefit\ provided\ to\ employees|tango\ ticket\ benefits\ provided\ to\ employees|tango\ ticket\ benefit\ provided\ to\ all\ staff|tango\ ticket\ benefits\ provided\ to\ all\ staff|tango\ ticket\ benefit\ provided\ to\ all\ employees|tango\ ticket\ benefits\ provided\ to\ all\ employees|tango\ ticket\ benefit\ on\ offer|tango\ ticket\ benefits\ on\ offer|tango\ ticket\ benefit\ after\ 30\ days|tango\ ticket\ benefits\ after\ 30\ days|tango\ ticket\ benefit\ after\ 60\ days|tango\ ticket\ benefits\ after\ 60\ days|tango\ ticket\ benefit\ after\ 90\ days|tango\ ticket\ benefits\ after\ 90\ days|tango\ ticket\ benefit\ after\ 3\ months|tango\ ticket\ benefits\ after\ 3\ months|tango\ ticket\ benefit\ after\ six\ months|tango\ ticket\ benefits\ after\ six\ months|tango\ ticket\ benefits\ worth\ \$500|tango\ ticket\ benefits\ worth\ \$100|tango\ ticket\ benefit\ valued\ at\ \$500|tango\ ticket\ benefits\ valued\ at\ \$500|tango\ ticket\ benefit\ worth\ 500|tango\ ticket\ benefits\ worth\ 500|tango\ ticket\ benefit\ worth\ 500\ dollars|tango\ ticket\ benefits\ worth\ 500\ dollars|a\ tango\ ticket\ benefit\ on\ offer|the\ tango\ ticket\ benefit\ on\ offer|tango﻿ticket﻿benefit|tango﻿ticket﻿benefits|tango\ ticket﻿benefit|tango\ ticket﻿benefits|tango﻿ticket\ benefit|plus\ a\ tango\ ticket\ benefit|plus\ a\ tango\ ticket\ benefits|plus\ a\ tango\-ticket\-benefit|plus\ a\ tango\-ticket\-benefits|also\ a\ tango\ ticket\ benefit|also\ a\ tango\ ticket\ benefits|also\ a\ tango\-ticket\-benefit|also\ a\ tango\-ticket\-benefits|plus\ the\ tango\ ticket\ benefit|plus\ the\ tango\ ticket\ benefits|plus\ the\ tango\-ticket\-benefit|plus\ the\ tango\-ticket\-benefits|also\ the\ tango\ ticket\ benefit|also\ the\ tango\ ticket\ benefits|also\ the\ tango\-ticket\-benefit|also\ the\ tango\-ticket\-benefits|plus\ tango\-ticket\-benefit|plus\ tango\-ticket\-benefits|also\ tango\-ticket\-benefit|also\ tango\-ticket\-benefits|tango\ ticket\ benefit\ worth\ up\ to\ \$500|tango\ ticket\ benefits\ worth\ up\ to\ \$500|tango\ ticket\ benefit\ worth\ up\ to\ \$100|tango\ ticket\ benefits\ worth\ up\ to\ \$100|tango\ ticket\ benefit\ worth\ up\ to\ \$250|tango\ ticket\ benefits\ worth\ up\ to\ \$250|tango\ ticket\ benefit\ worth\ up\ to\ \$1000|tango\ ticket\ benefits\ worth\ up\ to\ \$1000|tango\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|tango\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|tango\ ticket\ benefit\ on\ offer\ now|tango\ ticket\ benefits\ on\ offer\ now|tango\ ticket\ benefit\ after\ three\ months|tango\ ticket\ benefits\ after\ three\ months|tango\ ticket\ benefit\ after\ 6\ months|tango\ ticket\ benefits\ after\ 6\ months|tango\ ticket\ benefit\ after\ one\ year|tango\ ticket\ benefits\ after\ one\ year|tango\ ticket\ benefit\ after\ 1\ year|tango\ ticket\ benefits\ after\ 1\ year|tango\ ticket\ benefit\ after\ 12\ months|tango\ ticket\ benefits\ after\ 12\ months|tango\ ticket\ benefit\ from\ day\ 1|tango\ ticket\ benefits\ from\ day\ 1|tango\ ticket\ benefit\ starting\ day\ one|tango\ ticket\ benefits\ starting\ day\ one|tango\ ticket\ benefit\ after\ 90\ days\ of\ employment|tango\ ticket\ benefits\ after\ 90\ days\ of\ employment|tango\ ticket\ benefit\ provided\ to\ all\ team\ members|tango\ ticket\ benefits\ provided\ to\ all\ team\ members|tango\ ticket\ benefits\ for\ all\ team\ members|a\ tango\ ticket\ benefit\ worth\ \$500|the\ tango\ ticket\ benefit\ worth\ \$500|a\ tango\ ticket\ benefits\ on\ offer|the\ tango\ ticket\ benefits\ on\ offer|a\ tango\ ticket\ benefit\ on\ offer\ now|the\ tango\ ticket\ benefit\ on\ offer\ now|plus\ a\ tango\ ticket\ benefit\ program|also\ a\ tango\ ticket\ benefit\ program|tango\ ticket\ benefit\ program\ on\ offer|tango\ ticket\ benefits\ program\ on\ offer|tango\ ticket\ benefit\ perk\ on\ offer|tango\ ticket\ benefits\ perk\ on\ offer|tango\ ticket\ benefit\ etc|tango\ ticket\ benefits\ etc|tango\ ticket\ benefit\ etc\.|tango\ ticket\ benefits\ etc\.|tango\ ticket\ benefit\ provided!|tango\ ticket\ benefits\ provided!|tango\ ticket\ benefit\ as\ standard|tango\ ticket\ benefits\ as\ standard|tango\ ticket\ benefit\ included\ now|tango\ ticket\ benefits\ included\ now|tango\ ticket\ benefit\ included\ daily|tango\ ticket\ benefits\ included\ daily|tango\ ticket\ benefit\ included\ weekly|tango\ ticket\ benefits\ included\ weekly|tango\ ticket\ benefit\ included\ monthly|tango\ ticket\ benefits\ included\ monthly|tango\ ticket\ benefit\ included\ today|tango\ ticket\ benefits\ included\ today|tango\ ticket\ benefit\ provided\ now|tango\ ticket\ benefits\ provided\ now|tango\ ticket\ benefit\ provided\ daily|tango\ ticket\ benefits\ provided\ daily|tango\ ticket\ benefit\ provided\ today|tango\ ticket\ benefits\ provided\ today|a\ tango\ ticket\ benefit!|a\ tango\ ticket\ benefits!|the\ tango\ ticket\ benefit!|a\ tango\ ticket\ benefit\ included\ now|the\ tango\ ticket\ benefit\ included\ now|a\ tango\ ticket\ benefit\ etc|the\ tango\ ticket\ benefit\ etc|tango\-ticket\-benefit\ etc|tango\-ticket\-benefits\ etc|tango\-ticket\-benefit\ included\ now|tango\-ticket\-benefits\ included\ now|tango\ ticket\ benefit\ upon\ hire|tango\ ticket\ benefits\ upon\ hire|tango\ ticket\ benefit\ on\ hire|tango\ ticket\ benefits\ on\ hire|tango\ ticket\ benefit\ at\ hire|tango\ ticket\ benefits\ at\ hire|tango\ ticket\ benefit\ upon\ hiring|tango\ ticket\ benefits\ upon\ hiring|tango\ ticket\ benefit\ when\ hired|tango\ ticket\ benefits\ when\ hired|tango\ ticket\ benefit\ after\ hiring|tango\ ticket\ benefits\ after\ hiring|tango\ ticket\ benefit\ upon\ starting|tango\ ticket\ benefits\ upon\ starting|tango\ ticket\ benefit\ on\ starting|tango\ ticket\ benefits\ on\ starting|tango\ ticket\ benefit\ upon\ joining\ us|tango\ ticket\ benefits\ upon\ joining\ us|tango\ ticket\ benefit\ upon\ employment|tango\ ticket\ benefits\ upon\ employment|tango\ ticket\ benefit\ on\ employment|tango\ ticket\ benefits\ on\ employment|tango\ ticket\ benefit\ from\ hire|tango\ ticket\ benefits\ from\ hire|tango\ ticket\ benefit\ upon\ onboarding|tango\ ticket\ benefits\ upon\ onboarding|tango\ ticket\ benefit\ after\ onboarding|tango\ ticket\ benefits\ after\ onboarding|tango\ ticket\ benefit\ upon\ acceptance|tango\ ticket\ benefits\ upon\ acceptance|tango\ ticket\ benefit\ on\ acceptance|tango\ ticket\ benefits\ on\ acceptance|a\ tango\ ticket\ benefit\ upon\ hire|the\ tango\ ticket\ benefit\ upon\ hire|tango\-ticket\-benefit\ upon\ hire|tango\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
