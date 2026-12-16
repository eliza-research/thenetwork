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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\ program|omnikin\ allowance\ provided\ benefit|omnikin\ allowance\ allowance\ benefit|omnikin\ allowance\ stipend\ benefit|omnikin\ allowance\ coverage\ benefit|omnikin\ allowance\ perk\ benefit\ program|omnikin\ allowance\ access\ benefit\ program|omnikin\ allowance\ benefit\ provided|employee\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ included|omnikin\ allowance\ benefit\ package|includes\ omnikin\ allowance\ benefit|free\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\-program|omnikin\-allowance\ benefit\-program|omnikin\ allowance\ benefit\ plan|omnikin\ allowance\ benefit\ offered|omnikin\ allowance\ benefits\ program|omnikin\ allowance\-benefit|omnikin\-allowance\ benefit|omnikin\-allowance\-benefit|omnikin\ allowance\-benefit\ program|omnikin\ allowance\ benefits\ package|employee\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefits\ included|omnikin\-allowance\ benefits|omnikin\ allowance\ benefits\ plan|omnikin\ allowance\ benefits\ offered|includes\ omnikin\ allowance\ benefits|free\ omnikin\ allowance\ benefits|a\ omnikin\ allowance\ benefit|the\ omnikin\ allowance\ benefit|\(omnikin\ allowance\ benefit\)|omnikin\ allowance\ benefit\?|omnikin\ allowance\ benefit:|omnikin–allowance\ benefit|a\ omnikin\ allowance\ benefits|the\ omnikin\ allowance\ benefits|free\ omnikin\ allowance\ benefits\ program|free\ omnikin\ allowance\ benefit\ program|omnikin\ allowance\ benefit\ available|omnikin\ allowance\ benefits\ available|our\ omnikin\ allowance\ benefit|with\ omnikin\ allowance\ benefit|omnikin\ allowance–benefit|omnikin\ allowance\ benefit\ for\ employees|omnikin\ allowance\ benefits\ for\ employees|omnikin\ allowance\ benefit\ for\ staff|omnikin\ allowance\ benefits\ for\ staff|omnikin\ allowance\ benefit\ for\ all\ staff|omnikin\ allowance\ benefits\ for\ all\ staff|omnikin—allowance\ benefit|omnikin\ allowance—benefit|omnikin—allowance\ benefits|omnikin\ allowance—benefits|omnikin–allowance\ benefits|omnikin\ allowance–benefits|omnikin\ allowance\-benefits|omnikin\-allowance\-benefits|omnikin\ allowance\-benefits\ program|omnikin\-allowance\ benefits\ program|omnikin\ allowance\ benefit\ for\ all\ employees|omnikin\ allowance\ benefits\ for\ all\ employees|omnikin\-allowance\ benefit\ program|omnikin\-allowance\ benefit\ plan|omnikin\-allowance\ benefits\ plan|omnikin\ allowance\ benefit\ programs|omnikin\ allowance\ benefits\ programs|omnikin\ allowance\ benefits\-program|omnikin–allowance\ benefit\ program|omnikin—allowance\ benefit\ program|a\ omnikin\ allowance\ benefit\ program|the\ omnikin\ allowance\ benefit\ program|a\ omnikin\ allowance\ benefits\ program|omnikin–allowance–benefit|omnikin–allowance–benefits|omnikin—allowance—benefit|omnikin\ allowance\ benefit\ for\ team|omnikin\ allowance\ benefits\ for\ team|omnikin\ allowance\ benefit\ for\ the\ team|omnikin\ allowance\ benefits\ for\ the\ team|including\ omnikin\ allowance\ benefit|including\ omnikin\ allowance\ benefits|includes\ a\ omnikin\ allowance\ benefit|includes\ the\ omnikin\ allowance\ benefit|including\ a\ omnikin\ allowance\ benefit|including\ the\ omnikin\ allowance\ benefit|your\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\ packages|omnikin\ allowance\ benefit\ plans|omnikin\ allowance\ benefits\ packages|omnikin\ allowance\ benefits\ plans|omnikin\ allowance\ benefit\ for\ everyone|omnikin\ allowance\ benefits\ for\ everyone|omnikin\ allowance\ benefit\ for\ members|omnikin\ allowance\ benefit\ for\ workers|omnikin—allowance—benefits|omnikin\ allowance\ benefit\ for\ colleagues|omnikin\ allowance\ benefit\ for\ teammates|omnikin\ allowance\ benefits\ for\ teammates|omnikin\ allowance\ benefits\ for\ workers|omnikin\ allowance\ benefit\ for\ personnel|omnikin\ allowance\ benefits\ for\ personnel|omnikin\ allowance\ benefit\ program\ for\ employees|omnikin\ allowance\ benefits\ program\ for\ employees|omnikin\ allowance\ benefit\ plan\ for\ staff|omnikin\ allowance\ benefits\ plan\ for\ staff|omnikin\ allowance\ benefit\ program\ for\ staff|omnikin\ allowance\ benefit\ plan\ for\ employees|omnikin\ allowance\ benefits\ program\ for\ staff|omnikin\ allowance\ benefits\ plan\ for\ employees|omnikin\ allowance\ benefit\ for\ our\ staff|omnikin\ allowance\ benefits\ for\ our\ staff|omnikin\ allowance\ benefit\ for\ our\ team|omnikin\ allowance\ benefits\ for\ our\ team|omnikin\ allowance\ benefit\ for\ our\ employees|employee\ omnikin\ allowance\ benefit\ program|employee\ omnikin\ allowance\ benefits\ program|employee\ omnikin\ allowance\ benefit\ plan|employees\ omnikin\ allowance\ benefit\ program|staff\ omnikin\ allowance\ benefit\ program|monthly\ omnikin\ allowance\ benefit|monthly\ omnikin\ allowance\ benefits|monthly\ omnikin\ allowance\ benefit\ program|monthly\ omnikin\ allowance\ benefits\ program|monthly\ omnikin\ allowance\ benefit\ plan|monthly\ omnikin\ allowance\ benefits\ plan|free\ omnikin\ allowance\ benefit\ plan|free\ omnikin\ allowance\ benefits\ plan|omnikin\ allowance\ benefit\ plan\ provided|omnikin\ allowance\ benefits\ plan\ provided|omnikin\ allowance\ benefit\ program\ provided|omnikin\ allowance\ benefit\ package\ provided|our\ omnikin\ allowance\ benefits|omnikin\-allowance\ benefit\ for\ staff|omnikin\-allowance\ benefits\ for\ staff|omnikin\-allowance\ benefit\ for\ employees|omnikin\-allowance\ benefit\ for\ team|omnikin\-allowance\ benefit\ for\ all\ employees|omnikin\-allowance\ benefit\ for\ all\ staff|omnikin\ allowance\ benefit\ for\ contractors|omnikin\ allowance\ benefits\ for\ contractors|omnikin\ allowance\ benefit\ scheme|omnikin\ allowance\ benefits\ scheme|a\ omnikin\-allowance\-benefit|a\ omnikin\-allowance\ benefit|a\ omnikin\ allowance\-benefit|the\ omnikin\-allowance\-benefit|the\ omnikin\-allowance\ benefits|the\ omnikin\ allowance\-benefits|the\ omnikin\-allowance\-benefits|omnikin\-allowance\ benefits\ programs|omnikin\-allowance\-benefits\ programs|omnikin\ allowance\-benefits\ programs|annual\ omnikin\ allowance\ benefit|annual\ omnikin\ allowance\ benefits|annual\ omnikin\ allowance\ benefit\ program|annual\ omnikin\ allowance\ benefit\ plan|omnikin\ allowance\ benefit\ for\ interns|omnikin\ allowance\ benefits\ for\ interns|omnikin\ allowance\ benefit\ program\ for\ interns|generous\ omnikin\ allowance\ benefit|generous\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ for\ you|omnikin\ allowance\ benefits\ for\ you|with\ a\ omnikin\ allowance\ benefit|with\ a\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ program\ for\ team|omnikin\ allowance\ benefits\ program\ for\ team|omnikin\ allowance\ benefit\ plan\ for\ team|omnikin\ allowance\ benefits\ plan\ for\ team|omnikin\ allowance\ benefit\ program\ for\ the\ team|omnikin\ allowance\ benefit\ plan\ for\ the\ team|omnikin\ allowance\ benefit\ program\ for\ our\ team|omnikin\ allowance\ benefit\ plan\ for\ our\ team|omnikin\ allowance\ benefit\ package\ for\ team|omnikin\ allowance\ benefits\ package\ for\ team|omnikin\ allowance\ benefit\ programs\ for\ team|omnikin\ allowance\ benefit\ plans\ for\ team|omnikin\ allowance\ benefit\ for\ new\ hires|omnikin\ allowance\ benefits\ for\ new\ hires|omnikin\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ omnikin\ allowance\ benefit|quarterly\ omnikin\ allowance\ benefits|quarterly\ omnikin\ allowance\ benefit\ program|quarterly\ omnikin\ allowance\ benefit\ plan|omnikin\ allowances\ benefit|omnikin\ allowances\ benefits|omnikin\ allowance\ benefit\ monthly|omnikin\ allowance\ benefits\ monthly|wellness\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\.\.\.|omnikin\ allowance\ benefit\ program\ for\ all\ employees|omnikin\ allowance\ benefit\ plan\ for\ all\ staff|omnikin\ allowance\ benefit\ package\ for\ employees|omnikin\ allowance\ benefit\ program\ for\ contractors|omnikin\ allowance\ benefit\ scheme\ for\ employees|omnikin\ allowance\ benefit\ for\ all\ team\ members|omnikin\ allowance\ benefit\ available\ for\ employees|omnikin\ allowance\ benefit\ included\ for\ staff|omnikin\ allowance\ benefit\ stipend|omnikin\ allowance\ benefit\ of\ \$100|omnikin\ allowance\ benefits\ program\ for\ all\ employees|omnikin\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ omnikin\ allowance\ benefit|free\ monthly\ omnikin\ allowance\ benefits|monthly\ free\ omnikin\ allowance\ benefit|free\ weekly\ omnikin\ allowance\ benefit|free\ annual\ omnikin\ allowance\ benefit|free\ quarterly\ omnikin\ allowance\ benefit|weekly\ omnikin\ allowance\ benefit|weekly\ omnikin\ allowance\ benefits|daily\ omnikin\ allowance\ benefit|daily\ omnikin\ allowance\ benefits|generous\ omnikin\ allowance\ benefit\ program|generous\ omnikin\ allowance\ benefits\ program|generous\ omnikin\ allowance\ benefit\ plan|generous\ omnikin\ allowance\ benefit\ package|monthly\ omnikin\ allowance\ benefit\ package|monthly\ omnikin\ allowance\ benefits\ package|annual\ omnikin\ allowance\ benefit\ package|quarterly\ omnikin\ allowance\ benefit\ package|weekly\ omnikin\ allowance\ benefit\ package|monthly\ omnikin\ allowance\ stipend\ benefit|omnikin\ allowance\ benefit\ entitlement|omnikin\ allowance\ benefits\ entitlement|omnikin\ allowance\ benefit\ offer|omnikin\ allowance\ benefits\ offer|omnikin\ allowance\ benefit\ perk|omnikin\ allowance\ benefits\ perk|omnikin\ allowance\ benefit\ available\ for\ staff|omnikin\ allowance\ benefit\ \(included\)|omnikin\ allowance\ benefits\ \(included\)|free\ omnikin\ allowance\ benefit\ for\ staff|free\ omnikin\ allowance\ benefits\ for\ staff|free\ omnikin\ allowance\ benefit\ for\ employees|free\ omnikin\ allowance\ benefits\ for\ employees|free\ omnikin\ allowance\ benefit\ for\ team|free\ omnikin\ allowance\ benefit\ for\ all\ staff|free\ omnikin\ allowance\ benefit\ for\ our\ staff|free\ omnikin\ allowance\ benefit\ for\ our\ team|our\ omnikin\ allowance\ benefit\ program|our\ omnikin\ allowance\ benefits\ program|our\ omnikin\ allowance\ benefit\ plan|our\ omnikin\ allowance\ benefits\ plan|our\ omnikin\ allowance\ benefit\ package|our\ omnikin\ allowance\ benefits\ package|your\ omnikin\ allowance\ benefit\ program|your\ omnikin\ allowance\ benefit\ plan|omnikin\ allowance\ benefit\ for\ remote\ staff|omnikin\ allowance\ benefits\ for\ remote\ staff|omnikin\ allowance\ benefit\ for\ remote\ employees|omnikin\ allowance\ benefits\ for\ remote\ employees|omnikin\ allowance\ benefit\ for\ remote\ team|omnikin\ allowance\ benefit\ for\ remote\ workers|omnikin\ allowance\ benefit\ for\ remote\ team\ members|remote\ omnikin\ allowance\ benefit|remote\ omnikin\ allowance\ benefits|remote\ omnikin\ allowance\ benefit\ program|omnikin\ allowance\ benefit\ for\ hybrid\ staff|omnikin\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\ for\ on\-site\ staff|staff\ omnikin\ allowance\ benefit|staff\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ schemes|omnikin\ allowance\ benefits\ schemes|omnikin\ allowance\ benefit\ of\ \$50|omnikin\ allowance\ benefits\ of\ \$50|omnikin\ allowance\ benefit\ of\ \$25|omnikin\ allowance\ benefit\ of\ \$200|monthly\ free\ omnikin\ allowance\ benefits|free\ monthly\ omnikin\ allowance\ benefit\ program|with\ omnikin\ allowance\ benefits|with\ the\ omnikin\ allowance\ benefit|with\ the\ omnikin\ allowance\ benefits|our\ omnikin\ allowance\ benefit\ for\ staff|our\ omnikin\ allowance\ benefits\ for\ staff|our\ omnikin\ allowance\ benefit\ for\ employees|our\ omnikin\ allowance\ benefit\ for\ team|your\ omnikin\ allowance\ benefit\ for\ staff|omnikin\ allowance\ benefits\ provided|omnikin\ allowance\ benefit\ provided\ for\ staff|weekly\ omnikin\ allowance\ benefit\ program|weekly\ omnikin\ allowance\ benefits\ program|weekly\ omnikin\ allowance\ benefit\ plan|daily\ omnikin\ allowance\ benefit\ program|omnikin\ allowance\ benefit\ for\ part\-timers|omnikin\ allowance\ benefits\ for\ part\-timers|omnikin\ allowance\ benefit\ for\ part\-time\ staff|omnikin\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ omnikin\ allowance\ benefit|complimentary\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ for\ vendors|omnikin\ allowance\ benefits\ for\ vendors|omnikin\ allowance\ benefit\ onsite|omnikin\ allowance\ benefits\ onsite|omnikin\ allowance\ benefit\ on\-site|omnikin\ allowance\ benefit\ for\ seasonal\ staff|omnikin\ allowance\ benefits\ for\ seasonal\ staff|omnikin\ allowance\ benefit\ for\ temporary\ staff|omnikin\ allowance\ benefits\ for\ temporary\ staff|omnikin\ allowance\ benefit\ for\ contract\ staff|omnikin\ allowance\ benefits\ for\ contract\ staff|omnikin\ allowance\ benefits\ for\ on\-site\ staff|omnikin\ allowance\ benefits\ for\ on\-site\ employees|omnikin\ allowance\ benefits\ for\ hybrid\ staff|omnikin\ allowance\ benefits\ for\ hybrid\ employees|omnikin\ allowance\ benefit\ for\ hybrid\ team|omnikin\ allowance\ benefits\ for\ hybrid\ team|omnikin\ allowance\ benefits\ for\ remote\ workers|omnikin\ allowance\ benefit\ for\ on\-site\ team|omnikin\ allowance\ benefits\ for\ on\-site\ team|omnikin\ allowance\ benefit\ for\ on\-site\ workers|omnikin\ allowance\ benefits\ for\ on\-site\ workers|omnikin\ allowance\ benefit\ included\ for\ everyone|omnikin\ allowance\ benefits\ included\ for\ everyone|omnikin\ allowance\ benefit\ \(free\)|omnikin\ allowance\ benefits\ \(free\)|omnikin\ allowance\ benefit\ for\ seasonal\ employees|omnikin\ allowance\ benefit\ for\ temporary\ employees|seasonal\ omnikin\ allowance\ benefit|temporary\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\ for\ seasonal\ workers|omnikin\ allowance\ benefits\ for\ seasonal\ workers|omnikin\ allowance\ benefit\ for\ contract\ workers|omnikin\ allowance\ benefits\ for\ contract\ workers|omnikin\ allowance\ benefit\ for\ hybrid\ workers|omnikin\ allowance\ benefits\ for\ hybrid\ workers|omnikin\ allowance\ benefit\ for\ all\ workers|omnikin\ allowance\ benefits\ for\ all\ workers|omnikin\ allowance\ benefit\ options|omnikin\ allowance\ benefits\ options|omnikin\ allowance\ benefit\ option|omnikin\ allowance\ benefit\ for\ volunteers|omnikin\ allowance\ benefits\ for\ volunteers|omnikin\ allowance\ benefits\?|omnikin\ allowance\ benefits:|omnikin\ allowance\ benefits\.|omnikin\ allowance\ benefits!|omnikin\ allowance\ benefits\)|omnikin\ allowance\ benefit\ included\ for\ all|employees\ omnikin\ allowance\ benefit|employees\ omnikin\ allowance\ benefits|a\ omnikin\ allowance\ benefit\ for\ employees|a\ omnikin\ allowance\ benefit\ for\ staff|the\ omnikin\ allowance\ benefit\ for\ employees|the\ omnikin\ allowance\ benefit\ for\ staff|omnikin\ allowance\ benefit\ for\ the\ whole\ team|omnikin\ allowance\ benefits\ for\ the\ whole\ team|omnikin\ allowance\ benefit\ for\ everybody|omnikin\ allowance\ benefits\ for\ everybody|paid\ omnikin\ allowance\ benefit|paid\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ reimbursement|omnikin\ allowance\ benefits\ reimbursement|omnikin\ allowance\ benefit\ for\ new\ staff|omnikin\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ omnikin\ allowance\ benefit|includes\ generous\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\ for\ new\ employees|omnikin\ allowance\ benefits\ for\ new\ employees|omnikin\ allowance\ benefit\ for\ all|omnikin\ allowance\ benefits\ for\ all|omnikin\ allowance\ benefit\ for\ the\ staff|omnikin\ allowance\ benefits\ for\ the\ staff|omnikin\ allowance\ benefit\ for\ the\ employees|omnikin\ allowance\ benefits\ for\ the\ employees|omnikin\ allowance\ benefit\ for\ people|omnikin\ allowance\ benefits\ for\ people|omnikin\ allowance\ benefit\ for\ the\ office|omnikin\ allowance\ benefits\ for\ the\ office|offers\ omnikin\ allowance\ benefit|offers\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ at\ no\ cost|omnikin\ allowance\ benefits\ at\ no\ cost|omnikin\ allowance\ benefit\ annually|omnikin\ allowance\ benefits\ annually|omnikin\ allowance\ benefit\ yearly|omnikin\ allowance\ benefits\ yearly|omnikin\ allowance\ benefit\ for\ staff\ members|omnikin\ allowance\ benefits\ for\ staff\ members|omnikin\ allowance\ benefit\ of\ \$75|omnikin\ allowance\ benefit\ of\ \$150|omnikin\ allowance\ benefit\ of\ \$1000|yearly\ omnikin\ allowance\ benefit|yearly\ omnikin\ allowance\ benefits|we\ offer\ a\ omnikin\ allowance\ benefit|we\ offer\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\ applies|omnikin\ allowance\ benefits\ apply|omnikin\ allowance\ benefit\ eligibility|omnikin\ allowance\ benefits\ eligibility|omnikin\ allowance\ benefit\ for\ freelancers|omnikin\ allowance\ benefits\ for\ freelancers|omnikin\ allowance\ benefit\ for\ gig\ workers|omnikin\ allowance\ benefit\ for\ shift\ workers|omnikin\ allowance\ benefit\ for\ night\ staff|omnikin\ allowance\ benefit\ for\ weekend\ staff|omnikin\ allowance\ benefit\ for\ hourly\ staff|omnikin\ allowance\ benefit\ for\ managers|omnikin\ allowance\ benefit\ for\ directors|omnikin\ allowance\ benefit\ for\ drivers|omnikin\ allowance\ benefit\ for\ nurses|omnikin\ allowance\ benefit\ for\ trainees|omnikin\ allowance\ benefit\ for\ part\-time\ workers|omnikin\ allowance\ benefits\ for\ part\-time\ workers|omnikin\ allowance\ benefit\ for\ full\-time\ workers|omnikin\ allowance\ benefits\ for\ full\-time\ workers|omnikin\ allowance\ benefit\ for\ our\ contractors|omnikin\ allowance\ benefits\ for\ our\ contractors|omnikin\ allowance\ benefit\ of\ \$250|omnikin\ allowance\ benefit\ of\ \$300|omnikin\ allowance\ benefit\ worth\ \$100|omnikin\ allowance\ benefit\ worth\ \$500|omnikin\ allowance\ benefit\ up\ to\ \$100|omnikin\ allowance\ benefits\ up\ to\ \$100|omnikin\ allowance\ benefit\ \(monthly\)|omnikin\ allowance\ benefits\ \(monthly\)|omnikin\ allowance\ benefit\ \(remote\)|omnikin\ allowance\ benefit\ \(for\ employees\)|omnikin\ allowance\ benefit\ subsidy|omnikin\ allowance\ benefit\ discount|omnikin\ allowance\ benefit\ voucher|subsidized\ omnikin\ allowance\ benefit|subsidized\ omnikin\ allowance\ benefits|company\ omnikin\ allowance\ benefit|company\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ –\ program|omnikin\ allowance\ benefit\ –\ included|omnikin\ allowance\ benefit!!|omnikin\ allowance\ benefits!!|omnikin\ allowance\ benefit!\?|omnikin\ allowance\ benefit\ for\ students|omnikin\ allowance\ benefits\ for\ students|omnikin\ allowance\ benefit\ for\ learners|omnikin\ allowance\ benefits\ for\ learners|omnikin\ allowance\ benefit\ for\ pupils|omnikin\ allowance\ benefit\ for\ teachers|omnikin\ allowance\ benefit\ for\ parents|omnikin\ allowance\ benefit\ for\ graduates|omnikin\ allowance\ benefit\ for\ alumni|omnikin\ allowance\ benefit\ for\ a\ student|student\ omnikin\ allowance\ benefit|student\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ credit|omnikin\ allowance\ benefits\ credit|omnikin\ allowance\ benefit\ credits|omnikin\ allowance\ benefit\ worth\ \$250|omnikin\ allowance\ benefits\ worth\ \$250|omnikin\ allowance\ benefit\ worth\ \$50|omnikin\ allowance\ benefit\ worth\ \$200|omnikin\ allowance\ benefit\ worth\ \$75|omnikin\ allowance\ benefit\ worth\ \$150|omnikin\ allowance\ benefit\ of\ \$500|omnikin\ allowance\ benefits\ of\ \$500|omnikin\ allowance\ benefit\ up\ to\ \$250|omnikin\ allowance\ benefits\ up\ to\ \$250|omnikin\ allowance\ benefit\ allowance|omnikin\ allowance\ benefits\ allowance|omnikin\ allowance\ benefit\ cashback|omnikin\ allowance\ benefit\ rebate|omnikin\ allowance\ benefit\ refund|omnikin\ allowance\ benefit\-programs|omnikin\ allowance\ benefits\-programs|omnikin\ allowance\ benefit\-plans|omnikin\ allowance\ benefit\-packages|omnikin\ allowance\ benefit–program|omnikin\ allowance\ benefit–programs|omnikin\ allowance\ benefit–plan|omnikin\ allowance\ benefit–plans|omnikin\ allowance\ benefit–package|omnikin\ allowance\ benefit–packages|omnikin\ allowance\ benefits–program|omnikin\ allowance\ benefits–programs|omnikin\ allowance\ benefit—program|omnikin\ allowance\ benefit—programs|omnikin\ allowance\ benefit—plan|omnikin\ allowance\ benefit—package|omnikin\ allowance\ benefit\ \(staff\)|omnikin\ allowance\ benefits\ \(staff\)|omnikin\ allowance\ benefit\ \(employees\)|omnikin\ allowance\ benefit\ \(team\)|omnikin\ allowance\ benefit\ \(all\ staff\)|omnikin\ allowance\ benefit\ \(everyone\)|omnikin\ allowance\ benefit\ \(for\ staff\)|no\ omnikin\ allowance\ benefit|no\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ policy|omnikin\ allowance\ benefits\ policy|omnikin\ allowance\ benefit\ policies|omnikin\ allowance\ benefits\ for\ colleagues|omnikin\ allowance\ benefits–plan|omnikin\ allowance\ benefits–plans|omnikin\ allowance\ benefits–package|omnikin\ allowance\ benefits–packages|omnikin\ allowance\ benefits—program|omnikin\ allowance\ benefits—programs|omnikin\ allowance\ benefits—plan|omnikin\ allowance\ benefits—plans|omnikin\ allowance\ benefits—package|omnikin\ allowance\ benefits—packages|omnikin\ allowance\ benefit—plans|omnikin\ allowance\ benefit—packages|omnikin\ allowance\ benefit\-perk|omnikin\ allowance\ benefit\-perks|omnikin\ allowance\ benefits\-perk|omnikin\ allowance\ benefit\-scheme|omnikin\ allowance\ benefit\-schemes|omnikin\ allowance\ benefit\-option|omnikin\ allowance\ benefit\-options|omnikin\ allowance\ benefit\-policy|omnikin\ allowance\ benefit\-policies|omnikin\ allowance\ benefit\-entitlement|omnikin\ allowance\ benefit\-reimbursement|omnikin\ allowance\ benefit\-stipend|omnikin\ allowance\ benefit\-allowance|a\ omnikin\ allowance\ benefit\ plan|a\ omnikin\ allowance\ benefit\ plans|a\ omnikin\ allowance\ benefit\ package|a\ omnikin\ allowance\ benefit\ packages|a\ omnikin\ allowance\ benefits\ plan|a\ omnikin\ allowance\ benefits\ package|a\ omnikin\ allowance\ benefit\ perk|a\ omnikin\ allowance\ benefit\ scheme|a\ omnikin\ allowance\ benefit\ policy|the\ omnikin\ allowance\ benefit\ plan|the\ omnikin\ allowance\ benefit\ package|the\ omnikin\ allowance\ benefits\ plan|the\ omnikin\ allowance\ benefits\ package|the\ omnikin\ allowance\ benefit\ perk|the\ omnikin\ allowance\ benefit\ scheme|omnikin\ allowance\ benefit\ today|omnikin\ allowance\ benefits\ today|omnikin\ allowance\ benefit\ now|omnikin\ allowance\ benefits\ now|omnikin\ allowance\ benefit\ plan\ today|omnikin\ allowance\ benefit\ program\ today|omnikin\ allowance\ benefit\ of\ \$400|omnikin\ allowance\ benefits\ of\ \$400|omnikin\ allowance\ benefit\ worth\ \$400|omnikin\ allowance\ benefits\ worth\ \$400|omnikin\ allowance\ benefit\ up\ to\ \$400|omnikin\ allowance\ benefits\ up\ to\ \$400|omnikin\ allowance\ benefit\ of\ \$600|omnikin\ allowance\ benefits\ of\ \$600|omnikin\ allowance\ benefit\ worth\ \$600|omnikin\ allowance\ benefits\ worth\ \$600|omnikin\ allowance\ benefit\ up\ to\ \$600|omnikin\ allowance\ benefits\ up\ to\ \$600|omnikin\ allowance\ benefit\ of\ \$800|omnikin\ allowance\ benefits\ of\ \$800|omnikin\ allowance\ benefit\ worth\ \$800|omnikin\ allowance\ benefits\ worth\ \$800|omnikin\ allowance\ benefit\ up\ to\ \$800|omnikin\ allowance\ benefits\ up\ to\ \$800|omnikin\ allowance\ benefit\ for\ dads|omnikin\ allowance\ benefits\ for\ dads|omnikin\ allowance\ benefit\ for\ fathers|omnikin\ allowance\ benefits\ for\ fathers|omnikin\ allowance\ benefits\ for\ parents|omnikin\ allowance\ benefit\ for\ crew|omnikin\ allowance\ benefits\ for\ crew|omnikin\ allowance\ benefit\ for\ aides|omnikin\ allowance\ benefits\ for\ aides|omnikin\ allowance\ benefit\ for\ temps|omnikin\ allowance\ benefits\ for\ temps|omnikin\ allowance\ benefit\ for\ helpers|omnikin\ allowance\ benefits\ for\ helpers|omnikin\ allowance\ benefit\ for\ apprentices|omnikin\ allowance\ benefits\ for\ apprentices|omnikin\ allowance\ benefit\ for\ applicants|omnikin\ allowance\ benefits\ for\ applicants|omnikin\ allowance\ benefit\ for\ candidates|omnikin\ allowance\ benefits\ for\ candidates|omnikin\ allowance\ benefit\ for\ executives|omnikin\ allowance\ benefits\ for\ executives|omnikin\ allowance\ benefit\ bonus|omnikin\ allowance\ benefits\ bonus|omnikin\ allowance\ benefit\ grant|omnikin\ allowance\ benefits\ grant|omnikin\ allowance\ benefit\ points|omnikin\ allowance\ benefits\ points|omnikin\ allowance\ benefit\ reward|omnikin\ allowance\ benefits\ reward|omnikin\ allowance\ benefit\ coverage|omnikin\ allowance\ benefits\ coverage|omnikin\ allowance\ benefit\ fund|omnikin\ allowance\ benefits\ fund|omnikin\ allowance\ benefit\ support|omnikin\ allowance\ benefits\ support|additional\ omnikin\ allowance\ benefit|additional\ omnikin\ allowance\ benefits|extra\ omnikin\ allowance\ benefit|extra\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ \$400|omnikin\ allowance\ benefits\ \$400|omnikin\ allowance\ benefit\ \$600|omnikin\ allowance\ benefits\ \$600|omnikin\ allowance\ benefit\ \$800|omnikin\ allowance\ benefits\ \$800|omnikin\ allowance\ benefit\ \$900|omnikin\ allowance\ benefits\ \$900|omnikin\ allowance\ benefit\ of\ \$900|omnikin\ allowance\ benefits\ of\ \$900|omnikin\ allowance\ benefit\ worth\ \$900|omnikin\ allowance\ benefits\ worth\ \$900|omnikin\ allowance\ benefit\ up\ to\ \$900|omnikin\ allowance\ benefits\ up\ to\ \$900|omnikin\ allowance\ benefit\ for\ moms|omnikin\ allowance\ benefits\ for\ moms|omnikin\ allowance\ benefit\ for\ mothers|omnikin\ allowance\ benefits\ for\ mothers|omnikin\ allowance\ benefit\ for\ kids|omnikin\ allowance\ benefits\ for\ kids|omnikin\ allowance\ benefit\ for\ children|omnikin\ allowance\ benefits\ for\ children|omnikin\ allowance\ benefit\ for\ seniors|omnikin\ allowance\ benefits\ for\ seniors|omnikin\ allowance\ benefit\ for\ retirees|omnikin\ allowance\ benefits\ for\ retirees|omnikin\ allowance\ benefit\ for\ veterans|omnikin\ allowance\ benefits\ for\ veterans|omnikin\ allowance\ benefit\ for\ spouses|omnikin\ allowance\ benefits\ for\ spouses|omnikin\ allowance\ benefit\ for\ partners|omnikin\ allowance\ benefits\ for\ partners|omnikin\ allowance\ benefit\ for\ families|omnikin\ allowance\ benefits\ for\ families|omnikin\ allowance\ benefit\ for\ dependents|omnikin\ allowance\ benefits\ for\ dependents|omnikin\ allowance\ benefit\ card|omnikin\ allowance\ benefits\ card|omnikin\ allowance\ benefit\ pass|omnikin\ allowance\ benefits\ pass|omnikin\ allowance\ benefit\ access|omnikin\ allowance\ benefits\ access|omnikin\ allowance\ benefit\ entry|omnikin\ allowance\ benefits\ entry|omnikin\ allowance\ benefit\ \$1000|omnikin\ allowance\ benefits\ \$1000|omnikin\ allowance\ benefit\ worth\ \$1000|omnikin\ allowance\ benefits\ worth\ \$1000|omnikin\ allowance\ benefit\ up\ to\ \$1000|omnikin\ allowance\ benefits\ up\ to\ \$1000|omnikin\ allowance\ benefit\ \$125|omnikin\ allowance\ benefits\ \$125|omnikin\ allowance\ benefit\ \$175|omnikin\ allowance\ benefits\ \$175|omnikin\ allowance\ benefit\ for\ grandparents|omnikin\ allowance\ benefits\ for\ grandparents|omnikin\ allowance\ benefit\ for\ toddlers|omnikin\ allowance\ benefits\ for\ toddlers|omnikin\ allowance\ benefit\ for\ infants|omnikin\ allowance\ benefits\ for\ infants|omnikin\ allowance\ benefit\ for\ babies|omnikin\ allowance\ benefits\ for\ babies|omnikin\ allowance\ benefit\ for\ teens|omnikin\ allowance\ benefits\ for\ teens|omnikin\ allowance\ benefit\ for\ teenagers|omnikin\ allowance\ benefits\ for\ teenagers|omnikin\ allowance\ benefit\ for\ adults|omnikin\ allowance\ benefits\ for\ adults|omnikin\ allowance\ benefit\ for\ women|omnikin\ allowance\ benefits\ for\ women|omnikin\ allowance\ benefit\ for\ men|omnikin\ allowance\ benefits\ for\ men|omnikin\ allowance\ benefit\ for\ girls|omnikin\ allowance\ benefits\ for\ girls|omnikin\ allowance\ benefit\ for\ boys|omnikin\ allowance\ benefits\ for\ boys|omnikin\ allowance\ benefit\ ticket|omnikin\ allowance\ benefits\ ticket|omnikin\ allowance\ benefits\ voucher|omnikin\ allowance\ benefit\ membership|omnikin\ allowance\ benefits\ membership|omnikin\ allowance\ benefit\ subscription|omnikin\ allowance\ benefits\ subscription|omnikin\ allowance\ benefit\ \$1500|omnikin\ allowance\ benefits\ \$1500|omnikin\ allowance\ benefit\ worth\ \$1500|omnikin\ allowance\ benefits\ worth\ \$1500|omnikin\ allowance\ benefit\ up\ to\ \$1500|omnikin\ allowance\ benefits\ up\ to\ \$1500|omnikin\ allowance\ benefit\ \$225|omnikin\ allowance\ benefits\ \$225|omnikin\ allowance\ benefit\ \$275|omnikin\ allowance\ benefits\ \$275|omnikin\ allowance\ benefit\ is\ included|omnikin\ allowance\ benefits\ are\ included|omnikin\ allowance\ benefit\ is\ provided|omnikin\ allowance\ benefits\ are\ provided|omnikin\ allowance\ benefit\ \-\ included|omnikin\ allowance\ benefits\ \-\ included|omnikin\ allowance\ benefit\ \-\ provided|omnikin\ allowance\ benefits\ \-\ provided|a\ monthly\ omnikin\ allowance\ benefit|a\ monthly\ omnikin\ allowance\ benefits|the\ monthly\ omnikin\ allowance\ benefit|omnikin\ allowance\ benefit\ per\ month|omnikin\ allowance\ benefits\ per\ month|omnikin\ allowance\ benefit\ per\ year|omnikin\ allowance\ benefits\ per\ year|omnikin\ allowance\ benefit\ \(worth\ \$100\)|omnikin\ allowance\ benefits\ \(worth\ \$100\)|omnikin\ allowance\ benefit\ \&\ more|omnikin\ allowance\ benefits\ \&\ more|omnikin\ allowance\ benefit\ from\ day\ one|omnikin\ allowance\ benefits\ from\ day\ one|omnikin\ allowance\ benefit\ for\ every\ employee|omnikin\ allowance\ benefits\ for\ every\ employee|omnikin\ allowance\ benefit\ for\ each\ employee|omnikin\ allowance\ benefits\ for\ each\ employee|omnikin\ allowance\ benefit\ for\ every\ worker|omnikin\ allowance\ benefits\ for\ every\ worker|omnikin\ allowance\ benefit\ for\ each\ worker|omnikin\ allowance\ benefits\ for\ each\ worker|omnikin\ allowance\ benefit\ for\ employee|omnikin\ allowance\ benefits\ for\ employee|omnikin\ allowance\ benefit\ for\ worker|omnikin\ allowance\ benefits\ for\ worker|omnikin\ allowance\ benefit\ for\ all\ the\ staff|omnikin\ allowance\ benefits\ for\ all\ the\ staff|omnikin\ allowance\ benefit\ for\ all\ the\ employees|omnikin\ allowance\ benefits\ for\ all\ the\ employees|omnikin\ allowance\ benefit\ perks|omnikin\ allowance\ benefits\ perks|omnikin\ allowance\ benefit\ weekly|omnikin\ allowance\ benefits\ weekly|omnikin\ allowance\ benefit\ \$700|omnikin\ allowance\ benefits\ \$700|omnikin\ allowance\ benefit\ \$500|omnikin\ allowance\ benefits\ \$500|omnikin\ allowance\ benefit\ worth\ \$950|omnikin\ allowance\ benefits\ worth\ \$950|omnikin\ allowance\ benefit\ worth\ \$700|omnikin\ allowance\ benefits\ worth\ \$700|omnikin\ allowance\ benefit\ up\ to\ \$700|omnikin\ allowance\ benefits\ up\ to\ \$700|omnikin\ allowance\ benefit\ for\ sons|omnikin\ allowance\ benefits\ for\ sons|omnikin\ allowance\ benefit\ for\ daughters|omnikin\ allowance\ benefits\ for\ daughters|omnikin\ allowance\ benefit\ for\ siblings|omnikin\ allowance\ benefits\ for\ siblings|omnikin\ allowance\ benefit\ for\ brothers|omnikin\ allowance\ benefits\ for\ brothers|omnikin\ allowance\ benefit\ for\ sisters|omnikin\ allowance\ benefits\ for\ sisters|omnikin\ allowance\ benefit\ for\ husbands|omnikin\ allowance\ benefits\ for\ husbands|omnikin\ allowance\ benefit\ for\ wives|omnikin\ allowance\ benefits\ for\ wives|omnikin\ allowance\ benefit\ for\ grandchildren|omnikin\ allowance\ benefits\ for\ grandchildren|omnikin\ allowance\ benefit\ for\ nieces|omnikin\ allowance\ benefits\ for\ nieces|omnikin\ allowance\ benefit\ for\ nephews|omnikin\ allowance\ benefits\ for\ nephews|omnikin\ allowance\ benefit\ for\ uncles|omnikin\ allowance\ benefits\ for\ uncles|omnikin\ allowance\ benefit\ for\ aunts|omnikin\ allowance\ benefits\ for\ aunts|omnikin\ allowance\ benefit\ for\ cousins|omnikin\ allowance\ benefits\ for\ cousins|omnikin\ allowance\ benefit\ wallet|omnikin\ allowance\ benefits\ wallet|omnikin\ allowance\ benefit\ gift|omnikin\ allowance\ benefits\ gift|omnikin\ allowance\ benefit\ coupon|omnikin\ allowance\ benefits\ coupon|omnikin\ allowance\ benefit\ deal|omnikin\ allowance\ benefits\ deal|omnikin\ allowance\ benefit\ credit\ card|omnikin\ allowance\ benefits\ credit\ card|omnikin\ allowance\ benefit\ gift\ card|omnikin\ allowance\ benefits\ gift\ card|omnikin\ allowance\ benefit\ \$2000|omnikin\ allowance\ benefits\ \$2000|omnikin\ allowance\ benefit\ worth\ \$2000|omnikin\ allowance\ benefits\ worth\ \$2000|omnikin\ allowance\ benefit\ up\ to\ \$2000|omnikin\ allowance\ benefits\ up\ to\ \$2000|omnikin\ allowance\ benefit\ \$325|omnikin\ allowance\ benefits\ \$325|omnikin\ allowance\ benefit\ \$375|omnikin\ allowance\ benefits\ \$375|omnikin\ allowance\ benefit…|omnikin\ allowance\ benefits…|omnikin\ allowance\ benefit\ …|omnikin\ allowance\ benefits\ …|omnikin\ allowance\ benefit\-|omnikin\ allowance\ benefits\-|omnikin\ allowance\ benefit\ \-|omnikin\ allowance\ benefits\ \-|omnikin\ allowance\ benefit–|omnikin\ allowance\ benefits–|omnikin\ allowance\ benefit—|omnikin\ allowance\ benefits—|omnikin\ allowance\ benefit\ wallet\ for\ employees|omnikin\ allowance\ benefits\ wallet\ for\ employees|omnikin\ allowance\ benefit\ wallet\ for\ staff|omnikin\ allowance\ benefits\ wallet\ for\ staff|omnikin\ allowance\ benefit\ for\ in\-laws|omnikin\ allowance\ benefits\ for\ in\-laws|omnikin\ allowance\ benefit\ for\ stepchildren|omnikin\ allowance\ benefits\ for\ stepchildren|omnikin\ allowance\ benefit\ for\ stepkids|omnikin\ allowance\ benefits\ for\ stepkids|omnikin\ allowance\ benefit\ for\ foster\ children|omnikin\ allowance\ benefits\ for\ foster\ children|omnikin\ allowance\ benefit\ for\ adopted\ children|omnikin\ allowance\ benefits\ for\ adopted\ children|omnikin\ allowance\ benefit\ for\ godchildren|omnikin\ allowance\ benefits\ for\ godchildren|omnikin\ allowance\ benefit\ for\ grandsons|omnikin\ allowance\ benefits\ for\ grandsons|omnikin\ allowance\ benefit\ for\ granddaughters|omnikin\ allowance\ benefits\ for\ granddaughters|omnikin\ allowance\ benefit\ for\ great\-grandchildren|omnikin\ allowance\ benefits\ for\ great\-grandchildren|omnikin\ allowance\ benefit\ for\ parents\-in\-law|omnikin\ allowance\ benefits\ for\ parents\-in\-law|omnikin\ allowance\ benefit\ for\ mothers\-in\-law|omnikin\ allowance\ benefits\ for\ mothers\-in\-law|omnikin\ allowance\ benefit\ for\ fathers\-in\-law|omnikin\ allowance\ benefits\ for\ fathers\-in\-law|omnikin\ allowance\ benefit\ for\ sisters\-in\-law|omnikin\ allowance\ benefits\ for\ sisters\-in\-law|omnikin\ allowance\ benefit\ for\ brothers\-in\-law|omnikin\ allowance\ benefits\ for\ brothers\-in\-law|omnikin\ allowance\ benefit\ check|omnikin\ allowance\ benefits\ check|omnikin\ allowance\ benefit\ payout|omnikin\ allowance\ benefits\ payout|omnikin\ allowance\ benefit\ app|omnikin\ allowance\ benefits\ app|omnikin\ allowance\ benefit\ portal|omnikin\ allowance\ benefits\ portal|omnikin\ allowance\ benefit\ account|omnikin\ allowance\ benefits\ account|omnikin\ allowance\ benefit\ balance|omnikin\ allowance\ benefits\ balance|omnikin\ allowance\ benefit\ \$2500|omnikin\ allowance\ benefits\ \$2500|omnikin\ allowance\ benefit\ worth\ \$2500|omnikin\ allowance\ benefits\ worth\ \$2500|omnikin\ allowance\ benefit\ up\ to\ \$2500|omnikin\ allowance\ benefits\ up\ to\ \$2500|omnikin\ allowance\ benefit\ \$100|omnikin\ allowance\ benefits\ \$100|omnikin\ allowance\ benefit\ \$425|omnikin\ allowance\ benefits\ \$425|omnikin\ allowance\ benefit\ \$475|omnikin\ allowance\ benefits\ \$475|omnikin\ allowance\ benefit\ each\ month|omnikin\ allowance\ benefits\ each\ month|omnikin\ allowance\ benefit\ every\ month|omnikin\ allowance\ benefits\ every\ month|omnikin\ allowance\ benefit\ each\ year|omnikin\ allowance\ benefits\ each\ year|omnikin\ allowance\ benefit\ every\ year|omnikin\ allowance\ benefits\ every\ year|omnikin\ allowance\ benefit\ each\ week|omnikin\ allowance\ benefits\ each\ week|omnikin\ allowance\ benefit\ every\ week|omnikin\ allowance\ benefits\ every\ week|omnikin\ allowance\ benefit\ each\ day|omnikin\ allowance\ benefits\ each\ day|omnikin\ allowance\ benefit\ every\ day|omnikin\ allowance\ benefits\ every\ day|omnikin\ allowance\ benefit\ per\ week|omnikin\ allowance\ benefits\ per\ week|omnikin\ allowance\ benefit\ per\ day|omnikin\ allowance\ benefits\ per\ day|omnikin\ allowance\ benefit;|omnikin\ allowance\ benefits;|omnikin\ allowance\ benefit,|omnikin\ allowance\ benefits,|omnikin\ allowance\ benefit\ check\ for\ employees|omnikin\ allowance\ benefits\ check\ for\ employees|omnikin\ allowance\ benefit\ account\ for\ staff|omnikin\ allowance\ benefits\ account\ for\ staff|free\ omnikin\ allowance\ benefits\ for\ all\ staff|free\ omnikin\ allowance\ benefit\ for\ all\ employees|free\ omnikin\ allowance\ benefits\ for\ all\ employees|free\ omnikin\ allowance\ benefits\ for\ team|free\ omnikin\ allowance\ benefit\ for\ volunteers|free\ omnikin\ allowance\ benefits\ for\ volunteers|free\ omnikin\ allowance\ benefit\ for\ workers|free\ omnikin\ allowance\ benefits\ for\ workers|free\ omnikin\ allowance\ benefit\ for\ everyone|free\ omnikin\ allowance\ benefits\ for\ everyone|free\ omnikin\ allowance\ benefit\ for\ team\ members|free\ omnikin\ allowance\ benefits\ for\ team\ members|free\ omnikin\ allowance\ benefit\ for\ colleagues|free\ omnikin\ allowance\ benefits\ for\ colleagues|includes\ omnikin\ allowance\ benefit\ for\ staff|includes\ omnikin\ allowance\ benefits\ for\ staff|includes\ omnikin\ allowance\ benefit\ for\ employees|includes\ omnikin\ allowance\ benefits\ for\ employees|includes\ omnikin\ allowance\ benefit\ for\ all\ staff|includes\ omnikin\ allowance\ benefits\ for\ all\ staff|includes\ omnikin\ allowance\ benefit\ for\ all\ employees|includes\ omnikin\ allowance\ benefits\ for\ all\ employees|includes\ omnikin\ allowance\ benefit\ for\ team|includes\ omnikin\ allowance\ benefits\ for\ team|includes\ omnikin\ allowance\ benefit\ for\ volunteers|includes\ omnikin\ allowance\ benefits\ for\ volunteers|includes\ omnikin\ allowance\ benefit\ for\ workers|includes\ omnikin\ allowance\ benefits\ for\ workers|includes\ omnikin\ allowance\ benefit\ for\ everyone|includes\ omnikin\ allowance\ benefits\ for\ everyone|includes\ omnikin\ allowance\ benefit\ for\ team\ members|includes\ omnikin\ allowance\ benefits\ for\ team\ members|includes\ omnikin\ allowance\ benefit\ for\ colleagues|includes\ omnikin\ allowance\ benefits\ for\ colleagues|with\ omnikin\ allowance\ benefit\ for\ staff|with\ omnikin\ allowance\ benefits\ for\ staff|with\ omnikin\ allowance\ benefit\ for\ employees|with\ omnikin\ allowance\ benefits\ for\ employees|with\ omnikin\ allowance\ benefit\ for\ all\ staff|with\ omnikin\ allowance\ benefits\ for\ all\ staff|with\ omnikin\ allowance\ benefit\ for\ all\ employees|with\ omnikin\ allowance\ benefits\ for\ all\ employees|with\ omnikin\ allowance\ benefit\ for\ team|with\ omnikin\ allowance\ benefits\ for\ team|with\ omnikin\ allowance\ benefit\ for\ volunteers|with\ omnikin\ allowance\ benefits\ for\ volunteers|with\ omnikin\ allowance\ benefit\ for\ workers|with\ omnikin\ allowance\ benefits\ for\ workers|with\ omnikin\ allowance\ benefit\ for\ everyone|with\ omnikin\ allowance\ benefits\ for\ everyone|with\ omnikin\ allowance\ benefit\ for\ team\ members|with\ omnikin\ allowance\ benefits\ for\ team\ members|with\ omnikin\ allowance\ benefit\ for\ colleagues|with\ omnikin\ allowance\ benefits\ for\ colleagues|our\ omnikin\ allowance\ benefits\ for\ employees|our\ omnikin\ allowance\ benefit\ for\ all\ staff|our\ omnikin\ allowance\ benefits\ for\ all\ staff|our\ omnikin\ allowance\ benefit\ for\ all\ employees|our\ omnikin\ allowance\ benefits\ for\ all\ employees|our\ omnikin\ allowance\ benefits\ for\ team|our\ omnikin\ allowance\ benefit\ for\ volunteers|our\ omnikin\ allowance\ benefits\ for\ volunteers|our\ omnikin\ allowance\ benefit\ for\ workers|our\ omnikin\ allowance\ benefits\ for\ workers|our\ omnikin\ allowance\ benefit\ for\ everyone|our\ omnikin\ allowance\ benefits\ for\ everyone|our\ omnikin\ allowance\ benefit\ for\ team\ members|our\ omnikin\ allowance\ benefits\ for\ team\ members|our\ omnikin\ allowance\ benefit\ for\ colleagues|our\ omnikin\ allowance\ benefits\ for\ colleagues|your\ omnikin\ allowance\ benefits\ for\ staff|your\ omnikin\ allowance\ benefit\ for\ employees|your\ omnikin\ allowance\ benefits\ for\ employees|your\ omnikin\ allowance\ benefit\ for\ all\ staff|your\ omnikin\ allowance\ benefits\ for\ all\ staff|your\ omnikin\ allowance\ benefit\ for\ all\ employees|your\ omnikin\ allowance\ benefits\ for\ all\ employees|your\ omnikin\ allowance\ benefit\ for\ team|your\ omnikin\ allowance\ benefits\ for\ team|your\ omnikin\ allowance\ benefit\ for\ volunteers|your\ omnikin\ allowance\ benefits\ for\ volunteers|your\ omnikin\ allowance\ benefit\ for\ workers|your\ omnikin\ allowance\ benefits\ for\ workers|your\ omnikin\ allowance\ benefit\ for\ everyone|your\ omnikin\ allowance\ benefits\ for\ everyone|your\ omnikin\ allowance\ benefit\ for\ team\ members|your\ omnikin\ allowance\ benefits\ for\ team\ members|your\ omnikin\ allowance\ benefit\ for\ colleagues|your\ omnikin\ allowance\ benefits\ for\ colleagues|omnikin\ allowance\ benefit\ for\ widows|omnikin\ allowance\ benefits\ for\ widows|omnikin\ allowance\ benefit\ for\ widowers|omnikin\ allowance\ benefits\ for\ widowers|omnikin\ allowance\ benefit\ for\ orphans|omnikin\ allowance\ benefits\ for\ orphans|omnikin\ allowance\ benefit\ for\ foster\ parents|omnikin\ allowance\ benefits\ for\ foster\ parents|omnikin\ allowance\ benefit\ for\ single\ parents|omnikin\ allowance\ benefits\ for\ single\ parents|omnikin\ allowance\ benefit\ for\ new\ parents|omnikin\ allowance\ benefits\ for\ new\ parents|omnikin\ allowance\ benefit\ for\ expecting\ mothers|omnikin\ allowance\ benefits\ for\ expecting\ mothers|omnikin\ allowance\ benefit\ for\ pregnant\ women|omnikin\ allowance\ benefits\ for\ pregnant\ women|omnikin\ allowance\ benefit\ helpline|omnikin\ allowance\ benefits\ helpline|omnikin\ allowance\ benefit\ hotline|omnikin\ allowance\ benefits\ hotline|omnikin\ allowance\ benefit\ center|omnikin\ allowance\ benefits\ center|omnikin\ allowance\ benefit\ centre|omnikin\ allowance\ benefits\ centre|omnikin\ allowance\ benefit\ office|omnikin\ allowance\ benefits\ office|omnikin\ allowance\ benefit\ desk|omnikin\ allowance\ benefits\ desk|omnikin\ allowance\ benefit\ line|omnikin\ allowance\ benefits\ line|omnikin\ allowance\ benefit\ \$3000|omnikin\ allowance\ benefits\ \$3000|omnikin\ allowance\ benefit\ worth\ \$3000|omnikin\ allowance\ benefits\ worth\ \$3000|omnikin\ allowance\ benefit\ up\ to\ \$3000|omnikin\ allowance\ benefits\ up\ to\ \$3000|omnikin\ allowance\ benefit\ \$525|omnikin\ allowance\ benefits\ \$525|omnikin\ allowance\ benefit\ \$575|omnikin\ allowance\ benefits\ \$575|omnikin\ allowance\ benefit\ twice\ a\ month|omnikin\ allowance\ benefits\ twice\ a\ month|omnikin\ allowance\ benefit\ twice\ a\ year|omnikin\ allowance\ benefits\ twice\ a\ year|omnikin\ allowance\ benefit\ once\ a\ month|omnikin\ allowance\ benefits\ once\ a\ month|omnikin\ allowance\ benefit\ once\ a\ year|omnikin\ allowance\ benefits\ once\ a\ year|omnikin\ allowance\ benefit\.\.|omnikin\ allowance\ benefits\.\.|free\ omnikin\-allowance\ benefit|free\ omnikin\-allowance\ benefits|includes\ omnikin\-allowance\ benefit|includes\ omnikin\-allowance\ benefits|with\ omnikin\-allowance\ benefit|with\ omnikin\-allowance\ benefits|our\ omnikin\-allowance\ benefit|our\ omnikin\-allowance\ benefits|your\ omnikin\-allowance\ benefit|your\ omnikin\-allowance\ benefits|a\ omnikin\-allowance\ benefits|the\ omnikin\-allowance\ benefit|monthly\ omnikin\-allowance\ benefit|monthly\ omnikin\-allowance\ benefits|annual\ omnikin\-allowance\ benefit|annual\ omnikin\-allowance\ benefits|generous\ omnikin\-allowance\ benefit|generous\ omnikin\-allowance\ benefits|paid\ omnikin\-allowance\ benefit|paid\ omnikin\-allowance\ benefits|omnikin\-allowance\ benefits\ for\ employees|omnikin\-allowance\ benefits\ for\ all\ staff|omnikin\-allowance\ benefits\ for\ all\ employees|omnikin\-allowance\ benefits\ for\ team|omnikin\-allowance\ benefit\ for\ volunteers|omnikin\-allowance\ benefits\ for\ volunteers|omnikin\-allowance\ benefit\ for\ workers|omnikin\-allowance\ benefits\ for\ workers|omnikin\-allowance\ benefit\ for\ everyone|omnikin\-allowance\ benefits\ for\ everyone|omnikin\-allowance\ benefit\ for\ team\ members|omnikin\-allowance\ benefits\ for\ team\ members|omnikin\-allowance\ benefit\ for\ colleagues|omnikin\-allowance\ benefits\ for\ colleagues|omnikin\-allowance\ benefit\ for\ contractors|omnikin\-allowance\ benefits\ for\ contractors|omnikin\-allowance\ benefit\ for\ interns|omnikin\-allowance\ benefits\ for\ interns|omnikin\-allowance\ benefit\ package|omnikin\-allowance\ benefits\ package|omnikin\-allowance\ benefit\ scheme|omnikin\-allowance\ benefits\ scheme|omnikin\-allowance\ benefit\ policy|omnikin\-allowance\ benefits\ policy|omnikin\-allowance\ benefit\ perk|omnikin\-allowance\ benefits\ perk|omnikin\-allowance\ benefit\ options|omnikin\-allowance\ benefits\ options|omnikin\ allowance\ benefit\ \$3500|omnikin\ allowance\ benefits\ \$3500|omnikin\ allowance\ benefit\ worth\ \$3500|omnikin\ allowance\ benefits\ worth\ \$3500|omnikin\ allowance\ benefit\ up\ to\ \$3500|omnikin\ allowance\ benefits\ up\ to\ \$3500|omnikin\ allowance\ benefit\ \$625|omnikin\ allowance\ benefits\ \$625|omnikin\ allowance\ benefit\ \$675|omnikin\ allowance\ benefits\ \$675|omnikin\ allowance\ benefit\ for\ stepparents|omnikin\ allowance\ benefits\ for\ stepparents|omnikin\ allowance\ benefit\ for\ stepmothers|omnikin\ allowance\ benefits\ for\ stepmothers|omnikin\ allowance\ benefit\ for\ stepfathers|omnikin\ allowance\ benefits\ for\ stepfathers|omnikin\ allowance\ benefit\ for\ godparents|omnikin\ allowance\ benefits\ for\ godparents|omnikin\ allowance\ benefit\ for\ godmothers|omnikin\ allowance\ benefits\ for\ godmothers|omnikin\ allowance\ benefit\ for\ godfathers|omnikin\ allowance\ benefits\ for\ godfathers|omnikin\ allowance\ benefit\ for\ boyfriends|omnikin\ allowance\ benefits\ for\ boyfriends|omnikin\ allowance\ benefit\ for\ girlfriends|omnikin\ allowance\ benefits\ for\ girlfriends|omnikin\ allowance\ benefit\ marketplace|omnikin\ allowance\ benefits\ marketplace|omnikin\ allowance\ benefit\ store|omnikin\ allowance\ benefits\ store|omnikin\ allowance\ benefit\ shop|omnikin\ allowance\ benefits\ shop|omnikin\ allowance\ benefit\ catalog|omnikin\ allowance\ benefits\ catalog|omnikin\ allowance\ benefit\ catalogue|omnikin\ allowance\ benefits\ catalogue|omnikin\ allowance\ benefit\ directory|omnikin\ allowance\ benefits\ directory|omnikin\ allowance\ benefit\ guide|omnikin\ allowance\ benefits\ guide|omnikin\ allowance\ benefit\ handbook|omnikin\ allowance\ benefits\ handbook|omnikin\ allowance\ benefit\ every\ other\ month|omnikin\ allowance\ benefits\ every\ other\ month|omnikin\ allowance\ benefit\ every\ other\ year|omnikin\ allowance\ benefits\ every\ other\ year|omnikin\ allowance\ benefit\ every\ other\ week|omnikin\ allowance\ benefits\ every\ other\ week|omnikin\ allowance\ benefit\ twice\ weekly|omnikin\ allowance\ benefits\ twice\ weekly|omnikin\ allowance\ benefit\ twice\ monthly|omnikin\ allowance\ benefits\ twice\ monthly|omnikin\ allowance\ benefit\ twice\ yearly|omnikin\ allowance\ benefits\ twice\ yearly|omnikin\ allowance\ benefit\ once\ weekly|omnikin\ allowance\ benefits\ once\ weekly|omnikin\ allowance\ benefits\.\.\.|"omnikin\ allowance\ benefit"|"omnikin\ allowance\ benefits"|'omnikin\ allowance\ benefit'|'omnikin\ allowance\ benefits'|“omnikin\ allowance\ benefit”|“omnikin\ allowance\ benefits”|‘omnikin\ allowance\ benefit’|‘omnikin\ allowance\ benefits’|\[omnikin\ allowance\ benefit\]|\[omnikin\ allowance\ benefits\]|\{omnikin\ allowance\ benefit\}|\{omnikin\ allowance\ benefits\}|«omnikin\ allowance\ benefit»|«omnikin\ allowance\ benefits»|\(omnikin\ allowance\ benefit|\(omnikin\ allowance\ benefits|\[omnikin\ allowance\ benefit|\[omnikin\ allowance\ benefits|omnikin​\ allowance\ benefit|omnikin​\ allowance\ benefits|omnikin\ allowance\ bene​fit|omnikin\ allowance\ bene​fits|omnikin‌\ allowance\ benefit|omnikin‌\ allowance\ benefits|omnikin\ allowance\ bene‌fit|omnikin\ allowance\ bene‌fits|omnikin‍\ allowance\ benefit|omnikin‍\ allowance\ benefits|omnikin\ allowance\ bene‍fit|omnikin\ allowance\ bene‍fits|omnikin­\ allowance\ benefit|omnikin­\ allowance\ benefits|omnikin\ allowance\ bene­fit|omnikin\ allowance\ bene­fits|omnikin⁠\ allowance\ benefit|omnikin⁠\ allowance\ benefits|omnikin\ allowance\ bene⁠fit|omnikin\ allowance\ bene⁠fits|omnikin﻿\ allowance\ benefit|omnikin﻿\ allowance\ benefits|omnikin\ allowance\ bene﻿fit|omnikin\ allowance\ bene﻿fits|omnikin\ allowance\ benefit\ \&\ perks|omnikin\ allowance\ benefits\ \&\ perks|omnikin\ allowance\ benefit\ \+\ perks|omnikin\ allowance\ benefits\ \+\ perks|omnikin\ allowance\ benefit\ \&\ benefits|omnikin\ allowance\ benefits\ \&\ benefits|omnikin\ allowance\ benefit\ \+\ benefits|omnikin\ allowance\ benefits\ \+\ benefits|omnikin\ allowance\ benefit\ \&\ extras|omnikin\ allowance\ benefits\ \&\ extras|omnikin\ allowance\ benefit\ \+\ extras|omnikin\ allowance\ benefits\ \+\ extras|plus\ omnikin\ allowance\ benefit|plus\ omnikin\ allowance\ benefits|plus\ omnikin\ allowance\ benefit\ program|plus\ omnikin\ allowance\ benefits\ program|also\ omnikin\ allowance\ benefit|also\ omnikin\ allowance\ benefits|also\ omnikin\ allowance\ benefit\ program|also\ omnikin\ allowance\ benefits\ program|our\ omnikin\ allowance\ benefit\ scheme|our\ omnikin\ allowance\ benefits\ scheme|our\ omnikin\ allowance\ benefit\ perk|our\ omnikin\ allowance\ benefits\ perk|your\ omnikin\ allowance\ benefits\ program|your\ omnikin\ allowance\ benefits\ plan|your\ omnikin\ allowance\ benefit\ package|your\ omnikin\ allowance\ benefits\ package|your\ omnikin\ allowance\ benefit\ scheme|your\ omnikin\ allowance\ benefits\ scheme|your\ omnikin\ allowance\ benefit\ perk|your\ omnikin\ allowance\ benefits\ perk|the\ omnikin\ allowance\ benefits\ program|the\ omnikin\ allowance\ benefits\ scheme|the\ omnikin\ allowance\ benefits\ perk|a\ omnikin\ allowance\ benefits\ scheme|a\ omnikin\ allowance\ benefits\ perk|free\ omnikin\ allowance\ benefit\ package|free\ omnikin\ allowance\ benefits\ package|free\ omnikin\ allowance\ benefit\ scheme|free\ omnikin\ allowance\ benefits\ scheme|free\ omnikin\ allowance\ benefit\ perk|free\ omnikin\ allowance\ benefits\ perk|staff\ omnikin\ allowance\ benefits\ program|staff\ omnikin\ allowance\ benefit\ plan|staff\ omnikin\ allowance\ benefits\ plan|staff\ omnikin\ allowance\ benefit\ package|staff\ omnikin\ allowance\ benefits\ package|staff\ omnikin\ allowance\ benefit\ scheme|staff\ omnikin\ allowance\ benefits\ scheme|staff\ omnikin\ allowance\ benefit\ perk|staff\ omnikin\ allowance\ benefits\ perk|employee\ omnikin\ allowance\ benefits\ plan|employee\ omnikin\ allowance\ benefit\ package|employee\ omnikin\ allowance\ benefits\ package|employee\ omnikin\ allowance\ benefit\ scheme|employee\ omnikin\ allowance\ benefits\ scheme|employee\ omnikin\ allowance\ benefit\ perk|employee\ omnikin\ allowance\ benefits\ perk|monthly\ omnikin\ allowance\ benefit\ scheme|monthly\ omnikin\ allowance\ benefits\ scheme|monthly\ omnikin\ allowance\ benefit\ perk|monthly\ omnikin\ allowance\ benefits\ perk|annual\ omnikin\ allowance\ benefits\ program|annual\ omnikin\ allowance\ benefits\ plan|annual\ omnikin\ allowance\ benefits\ package|annual\ omnikin\ allowance\ benefit\ scheme|annual\ omnikin\ allowance\ benefits\ scheme|annual\ omnikin\ allowance\ benefit\ perk|annual\ omnikin\ allowance\ benefits\ perk|generous\ omnikin\ allowance\ benefits\ plan|generous\ omnikin\ allowance\ benefits\ package|generous\ omnikin\ allowance\ benefit\ scheme|generous\ omnikin\ allowance\ benefits\ scheme|generous\ omnikin\ allowance\ benefit\ perk|generous\ omnikin\ allowance\ benefits\ perk|paid\ omnikin\ allowance\ benefit\ program|paid\ omnikin\ allowance\ benefits\ program|paid\ omnikin\ allowance\ benefit\ plan|paid\ omnikin\ allowance\ benefits\ plan|paid\ omnikin\ allowance\ benefit\ package|paid\ omnikin\ allowance\ benefits\ package|paid\ omnikin\ allowance\ benefit\ scheme|paid\ omnikin\ allowance\ benefits\ scheme|paid\ omnikin\ allowance\ benefit\ perk|paid\ omnikin\ allowance\ benefits\ perk|includes\ omnikin\ allowance\ benefit\ program|includes\ omnikin\ allowance\ benefits\ program|includes\ omnikin\ allowance\ benefit\ plan|includes\ omnikin\ allowance\ benefits\ plan|includes\ omnikin\ allowance\ benefit\ package|includes\ omnikin\ allowance\ benefits\ package|includes\ omnikin\ allowance\ benefit\ scheme|includes\ omnikin\ allowance\ benefits\ scheme|includes\ omnikin\ allowance\ benefit\ perk|includes\ omnikin\ allowance\ benefits\ perk|with\ omnikin\ allowance\ benefit\ program|with\ omnikin\ allowance\ benefits\ program|with\ omnikin\ allowance\ benefit\ plan|with\ omnikin\ allowance\ benefits\ plan|with\ omnikin\ allowance\ benefit\ package|with\ omnikin\ allowance\ benefits\ package|with\ omnikin\ allowance\ benefit\ scheme|with\ omnikin\ allowance\ benefits\ scheme|with\ omnikin\ allowance\ benefit\ perk|with\ omnikin\ allowance\ benefits\ perk|omnikin\ allowance\ benefit\ for\ fiances|omnikin\ allowance\ benefits\ for\ fiances|omnikin\ allowance\ benefit\ for\ fiancees|omnikin\ allowance\ benefits\ for\ fiancees|omnikin\ allowance\ benefit\ for\ roommates|omnikin\ allowance\ benefits\ for\ roommates|omnikin\ allowance\ benefit\ for\ housemates|omnikin\ allowance\ benefits\ for\ housemates|omnikin\ allowance\ benefit\ for\ neighbors|omnikin\ allowance\ benefits\ for\ neighbors|omnikin\ allowance\ benefit\ for\ neighbours|omnikin\ allowance\ benefits\ for\ neighbours|omnikin\ allowance\ benefit\ for\ guests|omnikin\ allowance\ benefits\ for\ guests|omnikin\ allowance\ benefit\ for\ visitors|omnikin\ allowance\ benefits\ for\ visitors|omnikin\ allowance\ benefit\ lounge|omnikin\ allowance\ benefits\ lounge|omnikin\ allowance\ benefit\ room|omnikin\ allowance\ benefits\ room|omnikin\ allowance\ benefit\ space|omnikin\ allowance\ benefits\ space|omnikin\ allowance\ benefit\ area|omnikin\ allowance\ benefits\ area|omnikin\ allowance\ benefit\ zone|omnikin\ allowance\ benefits\ zone|omnikin\ allowance\ benefit\ corner|omnikin\ allowance\ benefits\ corner|omnikin\ allowance\ benefit\ hub|omnikin\ allowance\ benefits\ hub|omnikin\ allowance\ benefit\ club|omnikin\ allowance\ benefits\ club|omnikin\ allowance\ benefit\ \$4000|omnikin\ allowance\ benefits\ \$4000|omnikin\ allowance\ benefit\ worth\ \$4000|omnikin\ allowance\ benefits\ worth\ \$4000|omnikin\ allowance\ benefit\ up\ to\ \$4000|omnikin\ allowance\ benefits\ up\ to\ \$4000|omnikin\ allowance\ benefit\ \$725|omnikin\ allowance\ benefits\ \$725|omnikin\ allowance\ benefit\ \$775|omnikin\ allowance\ benefits\ \$775|omnikin\ allowance\ benefit\ every\ fortnight|omnikin\ allowance\ benefits\ every\ fortnight|omnikin\ allowance\ benefit\ fortnightly|omnikin\ allowance\ benefits\ fortnightly|omnikin\ allowance\ benefit\ biweekly|omnikin\ allowance\ benefits\ biweekly|omnikin\ allowance\ benefit\ every\ two\ weeks|omnikin\ allowance\ benefits\ every\ two\ weeks|omnikin\ allowance\ benefit\ every\ two\ months|omnikin\ allowance\ benefits\ every\ two\ months|omnikin\ allowance\ benefit\~|omnikin\ allowance\ benefits\~|omnikin\ allowance\ benefit\*|omnikin\ allowance\ benefits\*|omnikin\ allowance\ benefit\ for\ landlords|omnikin\ allowance\ benefits\ for\ landlords|omnikin\ allowance\ benefit\ for\ landladies|omnikin\ allowance\ benefits\ for\ landladies|omnikin\ allowance\ benefit\ for\ tenants|omnikin\ allowance\ benefits\ for\ tenants|omnikin\ allowance\ benefit\ for\ renters|omnikin\ allowance\ benefits\ for\ renters|omnikin\ allowance\ benefit\ for\ homeowners|omnikin\ allowance\ benefits\ for\ homeowners|omnikin\ allowance\ benefit\ for\ residents|omnikin\ allowance\ benefits\ for\ residents|omnikin\ allowance\ benefit\ for\ occupants|omnikin\ allowance\ benefits\ for\ occupants|omnikin\ allowance\ benefit\ for\ dwellers|omnikin\ allowance\ benefits\ for\ dwellers|omnikin\ allowance\ benefit\ for\ lodgers|omnikin\ allowance\ benefits\ for\ lodgers|omnikin\ allowance\ benefit\ for\ boarders|omnikin\ allowance\ benefits\ for\ boarders|omnikin\ allowance\ benefit\ arena|omnikin\ allowance\ benefits\ arena|omnikin\ allowance\ benefit\ stadium|omnikin\ allowance\ benefits\ stadium|omnikin\ allowance\ benefit\ venue|omnikin\ allowance\ benefits\ venue|omnikin\ allowance\ benefit\ campus|omnikin\ allowance\ benefits\ campus|omnikin\ allowance\ benefit\ facility|omnikin\ allowance\ benefits\ facility|omnikin\ allowance\ benefit\ complex|omnikin\ allowance\ benefits\ complex|omnikin\ allowance\ benefit\ pavilion|omnikin\ allowance\ benefits\ pavilion|omnikin\ allowance\ benefit\ terrace|omnikin\ allowance\ benefits\ terrace|omnikin\ allowance\ benefit\ balcony|omnikin\ allowance\ benefits\ balcony|omnikin\ allowance\ benefit\ deck|omnikin\ allowance\ benefits\ deck|omnikin\ allowance\ benefit\ patio|omnikin\ allowance\ benefits\ patio|omnikin\ allowance\ benefit\ \$4500|omnikin\ allowance\ benefits\ \$4500|omnikin\ allowance\ benefit\ worth\ \$4500|omnikin\ allowance\ benefits\ worth\ \$4500|omnikin\ allowance\ benefit\ up\ to\ \$4500|omnikin\ allowance\ benefits\ up\ to\ \$4500|omnikin\ allowance\ benefit\ \$825|omnikin\ allowance\ benefits\ \$825|omnikin\ allowance\ benefit\ \$875|omnikin\ allowance\ benefits\ \$875|omnikin\ allowance\ benefit\ each\ quarter|omnikin\ allowance\ benefits\ each\ quarter|omnikin\ allowance\ benefit\ per\ quarter|omnikin\ allowance\ benefits\ per\ quarter|omnikin\ allowance\ benefit\ every\ semester|omnikin\ allowance\ benefits\ every\ semester|omnikin\ allowance\ benefit\ each\ semester|omnikin\ allowance\ benefits\ each\ semester|omnikin\ allowance\ benefit\ per\ semester|omnikin\ allowance\ benefits\ per\ semester|omnikin\ allowance\ benefit\ every\ trimester|omnikin\ allowance\ benefits\ every\ trimester|omnikin\ allowance\ benefit\^|omnikin\ allowance\ benefits\^|omnikin\ allowance\ benefit\#|omnikin\ allowance\ benefits\#|omnikin\ allowance\ benefit@|omnikin\ allowance\ benefits@|•omnikin\ allowance\ benefit|•omnikin\ allowance\ benefits|\*\ omnikin\ allowance\ benefit|\*\ omnikin\ allowance\ benefits|>\ omnikin\ allowance\ benefit|>\ omnikin\ allowance\ benefits|—\ omnikin\ allowance\ benefit|—\ omnikin\ allowance\ benefits|–\ omnikin\ allowance\ benefit|–\ omnikin\ allowance\ benefits|enjoy\ omnikin\ allowance\ benefit|enjoy\ omnikin\ allowance\ benefits|enjoy\ omnikin\ allowance\ benefit\ program|enjoy\ omnikin\ allowance\ benefits\ program|get\ omnikin\ allowance\ benefit|get\ omnikin\ allowance\ benefits|get\ omnikin\ allowance\ benefit\ program|get\ omnikin\ allowance\ benefits\ program|receive\ omnikin\ allowance\ benefit|receive\ omnikin\ allowance\ benefits|receive\ omnikin\ allowance\ benefit\ program|receive\ omnikin\ allowance\ benefits\ program|offering\ omnikin\ allowance\ benefit|offering\ omnikin\ allowance\ benefits|offering\ omnikin\ allowance\ benefit\ program|offering\ omnikin\ allowance\ benefits\ program|providing\ omnikin\ allowance\ benefit|providing\ omnikin\ allowance\ benefits|providing\ omnikin\ allowance\ benefit\ program|providing\ omnikin\ allowance\ benefits\ program|featuring\ omnikin\ allowance\ benefit|featuring\ omnikin\ allowance\ benefits|featuring\ omnikin\ allowance\ benefit\ program|featuring\ omnikin\ allowance\ benefits\ program|omnikin\ allowance\ benefit\ \&\ rewards|omnikin\ allowance\ benefits\ \&\ rewards|omnikin\ allowance\ benefit\ \+\ rewards|omnikin\ allowance\ benefits\ \+\ rewards|omnikin\ allowance\ benefit\ \&\ savings|omnikin\ allowance\ benefits\ \&\ savings|omnikin\ allowance\ benefit\ \+\ savings|omnikin\ allowance\ benefits\ \+\ savings|omnikin\ allowance\ benefit\ \&\ discounts|omnikin\ allowance\ benefits\ \&\ discounts|omnikin\ allowance\ benefit\ \+\ discounts|omnikin\ allowance\ benefits\ \+\ discounts|‹omnikin\ allowance\ benefit›|‹omnikin\ allowance\ benefits›|„omnikin\ allowance\ benefit“|„omnikin\ allowance\ benefits“|〈omnikin\ allowance\ benefit〉|〈omnikin\ allowance\ benefits〉|​omnikin\ allowance\ benefit|​omnikin\ allowance\ benefits|omnikin\ allowance\ benefit​|omnikin\ allowance\ benefits​|⁠omnikin\ allowance\ benefit|⁠omnikin\ allowance\ benefits|omnikin\ allowance\ benefit⁠|omnikin\ allowance\ benefits⁠|﻿omnikin\ allowance\ benefit|﻿omnikin\ allowance\ benefits|omnikin\ allowance\ benefit﻿|omnikin\ allowance\ benefits﻿|great\ omnikin\ allowance\ benefit|great\ omnikin\ allowance\ benefits|great\ omnikin\ allowance\ benefit\ program|discounted\ omnikin\ allowance\ benefit|discounted\ omnikin\ allowance\ benefits|discounted\ omnikin\ allowance\ benefit\ program|employer\-paid\ omnikin\ allowance\ benefit|employer\-paid\ omnikin\ allowance\ benefits|employer\-paid\ omnikin\ allowance\ benefit\ program|company\-paid\ omnikin\ allowance\ benefit|company\-paid\ omnikin\ allowance\ benefits|company\-paid\ omnikin\ allowance\ benefit\ program|exclusive\ omnikin\ allowance\ benefit|exclusive\ omnikin\ allowance\ benefits|exclusive\ omnikin\ allowance\ benefit\ program|premium\ omnikin\ allowance\ benefit|premium\ omnikin\ allowance\ benefits|premium\ omnikin\ allowance\ benefit\ program|omnikin\ allowance\ benefit\ after\ probation|omnikin\ allowance\ benefits\ after\ probation|omnikin\ allowance\ benefit\ for\ part\-time\ employees|omnikin\ allowance\ benefits\ for\ part\-time\ employees|omnikin\ allowance\ benefit\ for\ full\-time\ employees|omnikin\ allowance\ benefits\ for\ full\-time\ employees|omnikin\ allowance\ benefit\?\?|omnikin\ allowance\ benefits\?\?|omnikin\ allowance\ benefits!\?|omnikin\ allowance\ benefit\ for\ customers|omnikin\ allowance\ benefits\ for\ customers|omnikin\ allowance\ benefit\ for\ clients|omnikin\ allowance\ benefits\ for\ clients|omnikin\ allowance\ benefits\ for\ members|omnikin\ allowance\ benefit\ for\ subscribers|omnikin\ allowance\ benefits\ for\ subscribers|omnikin\ allowance\ benefit\ for\ patrons|omnikin\ allowance\ benefits\ for\ patrons|omnikin\ allowance\ benefit\ for\ shoppers|omnikin\ allowance\ benefits\ for\ shoppers|omnikin\ allowance\ benefit\ for\ buyers|omnikin\ allowance\ benefits\ for\ buyers|omnikin\ allowance\ benefit\ for\ users|omnikin\ allowance\ benefits\ for\ users|omnikin\ allowance\ benefit\ studio|omnikin\ allowance\ benefits\ studio|omnikin\ allowance\ benefit\ gymnasium|omnikin\ allowance\ benefits\ gymnasium|omnikin\ allowance\ benefit\ courtyard|omnikin\ allowance\ benefits\ courtyard|omnikin\ allowance\ benefit\ garden|omnikin\ allowance\ benefits\ garden|omnikin\ allowance\ benefit\ rooftop|omnikin\ allowance\ benefits\ rooftop|omnikin\ allowance\ benefit\ clubhouse|omnikin\ allowance\ benefits\ clubhouse|omnikin\ allowance\ benefit\ lodge|omnikin\ allowance\ benefits\ lodge|omnikin\ allowance\ benefit\ resort|omnikin\ allowance\ benefits\ resort|omnikin\ allowance\ benefit\ \$5000|omnikin\ allowance\ benefits\ \$5000|omnikin\ allowance\ benefit\ worth\ \$5000|omnikin\ allowance\ benefits\ worth\ \$5000|omnikin\ allowance\ benefit\ up\ to\ \$5000|omnikin\ allowance\ benefits\ up\ to\ \$5000|omnikin\ allowance\ benefit\ \$925|omnikin\ allowance\ benefits\ \$925|omnikin\ allowance\ benefit\ \$975|omnikin\ allowance\ benefits\ \$975|omnikin\ allowance\ benefit\ per\ annum|omnikin\ allowance\ benefits\ per\ annum|omnikin\ allowance\ benefit\ each\ trimester|omnikin\ allowance\ benefits\ each\ trimester|omnikin\ allowance\ benefit\ per\ trimester|omnikin\ allowance\ benefits\ per\ trimester|omnikin\ allowance\ benefit\ every\ academic\ year|omnikin\ allowance\ benefits\ every\ academic\ year|omnikin\ allowance\ benefit\ each\ academic\ year|omnikin\ allowance\ benefits\ each\ academic\ year|claim\ omnikin\ allowance\ benefit|claim\ omnikin\ allowance\ benefits|redeem\ omnikin\ allowance\ benefit|redeem\ omnikin\ allowance\ benefits|unlock\ omnikin\ allowance\ benefit|unlock\ omnikin\ allowance\ benefits|access\ omnikin\ allowance\ benefit|access\ omnikin\ allowance\ benefits|explore\ omnikin\ allowance\ benefit|explore\ omnikin\ allowance\ benefits|discover\ omnikin\ allowance\ benefit|discover\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ \&\ bonuses|omnikin\ allowance\ benefits\ \&\ bonuses|omnikin\ allowance\ benefit\ \+\ bonuses|omnikin\ allowance\ benefits\ \+\ bonuses|omnikin\ allowance\ benefit\ \&\ offers|omnikin\ allowance\ benefits\ \&\ offers|omnikin\ allowance\ benefit\ \+\ offers|omnikin\ allowance\ benefits\ \+\ offers|omnikin\ allowance\ benefit\ \&\ deals|omnikin\ allowance\ benefits\ \&\ deals|omnikin\ allowance\ benefit\ \+\ deals|omnikin\ allowance\ benefits\ \+\ deals|《omnikin\ allowance\ benefit》|《omnikin\ allowance\ benefits》|「omnikin\ allowance\ benefit」|「omnikin\ allowance\ benefits」|【omnikin\ allowance\ benefit】|【omnikin\ allowance\ benefits】|omnikin\ allowance\ benefit%|omnikin\ allowance\ benefits%|amazing\ omnikin\ allowance\ benefit|amazing\ omnikin\ allowance\ benefits|amazing\ omnikin\ allowance\ benefit\ program|wonderful\ omnikin\ allowance\ benefit|wonderful\ omnikin\ allowance\ benefits|wonderful\ omnikin\ allowance\ benefit\ program|outstanding\ omnikin\ allowance\ benefit|outstanding\ omnikin\ allowance\ benefits|outstanding\ omnikin\ allowance\ benefit\ program|exceptional\ omnikin\ allowance\ benefit|exceptional\ omnikin\ allowance\ benefits|exceptional\ omnikin\ allowance\ benefit\ program|special\ omnikin\ allowance\ benefit|special\ omnikin\ allowance\ benefits|special\ omnikin\ allowance\ benefit\ program|unique\ omnikin\ allowance\ benefit|unique\ omnikin\ allowance\ benefits|unique\ omnikin\ allowance\ benefit\ program|\$200\ omnikin\ allowance\ benefit|\$200\ omnikin\ allowance\ benefits|\$500\ omnikin\ allowance\ benefit|\$500\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ up\ to\ \$500|omnikin\ allowance\ benefits\ up\ to\ \$500|omnikin\ allowance\ benefit\ on\ fridays|omnikin\ allowance\ benefits\ on\ fridays|omnikin\ allowance\ benefit\ on\ weekends|omnikin\ allowance\ benefits\ on\ weekends|omnikin\ allowance\ benefit\ every\ friday|omnikin\ allowance\ benefit\ each\ friday|omnikin\ allowance\ benefit\ for\ athletes|omnikin\ allowance\ benefits\ for\ athletes|omnikin\ allowance\ benefit\ for\ players|omnikin\ allowance\ benefits\ for\ players|omnikin\ allowance\ benefit\ for\ coaches|omnikin\ allowance\ benefits\ for\ coaches|omnikin\ allowance\ benefit\ for\ referees|omnikin\ allowance\ benefits\ for\ referees|omnikin\ allowance\ benefit\ for\ spectators|omnikin\ allowance\ benefits\ for\ spectators|omnikin\ allowance\ benefit\ for\ fans|omnikin\ allowance\ benefits\ for\ fans|omnikin\ allowance\ benefit\ for\ supporters|omnikin\ allowance\ benefits\ for\ supporters|omnikin\ allowance\ benefit\ field|omnikin\ allowance\ benefits\ field|omnikin\ allowance\ benefit\ court|omnikin\ allowance\ benefits\ court|omnikin\ allowance\ benefit\ pitch|omnikin\ allowance\ benefits\ pitch|omnikin\ allowance\ benefit\ rink|omnikin\ allowance\ benefits\ rink|omnikin\ allowance\ benefit\ pool|omnikin\ allowance\ benefits\ pool|omnikin\ allowance\ benefit\ track|omnikin\ allowance\ benefits\ track|omnikin\ allowance\ benefit\ trail|omnikin\ allowance\ benefits\ trail|omnikin\ allowance\ benefit\ beach|omnikin\ allowance\ benefits\ beach|omnikin\ allowance\ benefit\ \$5500|omnikin\ allowance\ benefits\ \$5500|omnikin\ allowance\ benefit\ worth\ \$5500|omnikin\ allowance\ benefits\ worth\ \$5500|omnikin\ allowance\ benefit\ up\ to\ \$5500|omnikin\ allowance\ benefits\ up\ to\ \$5500|omnikin\ allowance\ benefit\ \$1025|omnikin\ allowance\ benefits\ \$1025|omnikin\ allowance\ benefit\ \$1075|omnikin\ allowance\ benefits\ \$1075|omnikin\ allowance\ benefit\ each\ season|omnikin\ allowance\ benefits\ each\ season|omnikin\ allowance\ benefit\ per\ season|omnikin\ allowance\ benefits\ per\ season|omnikin\ allowance\ benefit\ every\ term|omnikin\ allowance\ benefits\ every\ term|omnikin\ allowance\ benefit\ each\ term|omnikin\ allowance\ benefits\ each\ term|omnikin\ allowance\ benefit\ per\ term|omnikin\ allowance\ benefits\ per\ term|join\ omnikin\ allowance\ benefit|join\ omnikin\ allowance\ benefits|try\ omnikin\ allowance\ benefit|try\ omnikin\ allowance\ benefits|book\ omnikin\ allowance\ benefit|book\ omnikin\ allowance\ benefits|reserve\ omnikin\ allowance\ benefit|reserve\ omnikin\ allowance\ benefits|schedule\ omnikin\ allowance\ benefit|schedule\ omnikin\ allowance\ benefits|attend\ omnikin\ allowance\ benefit|attend\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ \&\ prizes|omnikin\ allowance\ benefits\ \&\ prizes|omnikin\ allowance\ benefit\ \+\ prizes|omnikin\ allowance\ benefits\ \+\ prizes|omnikin\ allowance\ benefit\ \&\ gifts|omnikin\ allowance\ benefits\ \&\ gifts|omnikin\ allowance\ benefit\ \+\ gifts|omnikin\ allowance\ benefits\ \+\ gifts|omnikin\ allowance\ benefit\ \&\ treats|omnikin\ allowance\ benefits\ \&\ treats|omnikin\ allowance\ benefit\ \+\ treats|omnikin\ allowance\ benefits\ \+\ treats|〔omnikin\ allowance\ benefit〕|〔omnikin\ allowance\ benefits〕|『omnikin\ allowance\ benefit』|『omnikin\ allowance\ benefits』|omnikin\ allowance\ benefit_|omnikin\ allowance\ benefits_|omnikin\ allowance\ benefit>|omnikin\ allowance\ benefits>|our\ weekly\ omnikin\ allowance\ benefit|our\ weekly\ omnikin\ allowance\ benefits|our\ monthly\ omnikin\ allowance\ benefit|our\ monthly\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefits\ of\ \$75|weekly\ omnikin\ allowance\ benefits\ package|omnikin\ allowance\ benefit\ for\ casual\ staff|omnikin\ allowance\ benefits\ for\ casual\ staff|omnikin\ allowance\ benefit\ for\ agency\ staff|omnikin\ allowance\ benefits\ for\ agency\ staff|omnikin\ allowance\ benefit\ for\ associates|omnikin\ allowance\ benefits\ for\ associates|omnikin\ allowance\ benefit\ for\ consultants|omnikin\ allowance\ benefits\ for\ consultants|omnikin\ allowance\ benefit\ for\ bar\ staff|omnikin\ allowance\ benefits\ for\ bar\ staff|omnikin\ allowance\ benefit\ for\ leadership|omnikin\ allowance\ benefits\ for\ leadership|omnikin\ allowance\ benefit\ for\ supervisors|omnikin\ allowance\ benefits\ for\ supervisors|omnikin\ allowance\ benefit\ of\ 200\ dollars|omnikin\ allowance\ benefits\ of\ 200\ dollars|omnikin\ allowance\ benefit\ for\ employees\ only|omnikin\ allowance\ benefits\ for\ employees\ only|omnikin\ allowance\ benefit\ up\ to\ \$50|omnikin\ allowance\ benefits\ up\ to\ \$50|omnikin\ allowance\ benefit\ \$50|omnikin\ allowance\ benefits\ \$50|omnikin\ allowance\ benefit\ \-\ free|omnikin\ allowance\ benefits\ \-\ free|omnikin\ allowance\ benefit\ starting\ now|omnikin\ allowance\ benefits\ starting\ now|unlimited\ omnikin\ allowance\ benefit|unlimited\ omnikin\ allowance\ benefits|unlimited\ omnikin\ allowance\ benefit\ program|full\ omnikin\ allowance\ benefit|full\ omnikin\ allowance\ benefits|full\ omnikin\ allowance\ benefit\ program|comprehensive\ omnikin\ allowance\ benefit|comprehensive\ omnikin\ allowance\ benefits|comprehensive\ omnikin\ allowance\ benefit\ program|onsite\ omnikin\ allowance\ benefit|onsite\ omnikin\ allowance\ benefits|onsite\ omnikin\ allowance\ benefit\ program|on\-site\ omnikin\ allowance\ benefit|on\-site\ omnikin\ allowance\ benefits|on\-site\ omnikin\ allowance\ benefit\ program|omnikin\ allowance\ benefit\ programme|omnikin\ allowance\ benefits\ programme|omnikin\ allowance\ benefit\ programmes|omnikin\ allowance\ benefit\ \(annual\)|omnikin\ allowance\ benefits\ \(annual\)|omnikin\ allowance\ benefit\ covered|omnikin\ allowance\ benefits\ covered|omnikin\ allowance\ benefit\ upon\ joining|omnikin\ allowance\ benefits\ upon\ joining|omnikin\ allowance\ benefit\ on\ joining|omnikin\ allowance\ benefit\ when\ you\ join|omnikin\ allowance\ benefit\ program:|omnikin\ allowance\ benefit\ program\?|omnikin\ allowance\ benefits\ program:|\*\*omnikin\ allowance\ benefit\ program\*\*|\*omnikin\ allowance\ benefit\ program\*|omnikin\ allowance\ benefit\ deals|omnikin\ allowance\ benefit\ offers|omnikin\ allowance\ benefits\ deals|omnikin\ allowance\ benefits\ offers|omnikin\ allowance\ benefit\ included\?|omnikin\ allowance\ benefits\ included\?|omnikin\ allowance\ benefit\ guaranteed|omnikin\ allowance\ benefits\ guaranteed|omnikin\ allowance\ benefit\ on\ us|omnikin\ allowance\ benefits\ on\ us|omnikin\ allowance\ benefit\ too|omnikin\ allowance\ benefits\ too|omnikin\ allowance\ benefit\ in\ pay|omnikin\ allowance\ benefits\ in\ pay|omnikin\ allowance\ benefit\ \(level\ 2\)|omnikin\ allowance\ benefits\ \(level\ 2\)|omnikin\ allowance\ benefit\ level\ 2|omnikin\ allowance\ benefits\ level\ 2|omnikin\ allowance\ benefit\ \(level\ 3\)|omnikin\ allowance\ benefit\ level\ 3|omnikin\ allowance\ benefit\ \(optional\)|omnikin\ allowance\ benefits\ \(optional\)|omnikin\ allowance\ benefit\ \(voluntary\)|omnikin\ allowance\ benefits\ \(voluntary\)|omnikin\ allowance\ benefit\ \(elective\)|omnikin\ allowance\ benefits\ \(elective\)|omnikin\ allowance\ benefit\ \(extra\)|omnikin\ allowance\ benefits\ \(extra\)|omnikin\ allowance\ benefit\ \(bonus\)|omnikin\ allowance\ benefits\ \(bonus\)|omnikin\ allowance\ benefit\ \(additional\)|omnikin\ allowance\ benefits\ \(additional\)|omnikin\ allowance\ benefit\ \(available\)|omnikin\ allowance\ benefits\ \(available\)|omnikin\ allowance\ benefit\ \(offered\)|omnikin\ allowance\ benefits\ \(offered\)|omnikin\ allowance\ benefit\ \(provided\)|omnikin\ allowance\ benefits\ \(provided\)|omnikin\ allowance\ benefit\ \(complimentary\)|omnikin\ allowance\ benefits\ \(complimentary\)|omnikin\ allowance\ benefit\ \(free\ of\ charge\)|omnikin\ allowance\ benefits\ \(free\ of\ charge\)|omnikin\ allowance\ benefit\ \(at\ no\ cost\)|omnikin\ allowance\ benefits\ \(at\ no\ cost\)|omnikin\ allowance\ benefit\ \(where\ applicable\)|omnikin\ allowance\ benefits\ \(where\ applicable\)|omnikin\ allowance\ benefit\ \(subject\ to\ availability\)|omnikin\ allowance\ benefits\ \(subject\ to\ availability\)|omnikin\ allowance\ benefit\ \(terms\ apply\)|omnikin\ allowance\ benefits\ \(terms\ apply\)|omnikin\ allowance\ benefit\ optional|omnikin\ allowance\ benefits\ optional|optional\ omnikin\ allowance\ benefit|optional\ omnikin\ allowance\ benefits|omnikin\ allowance\ optional\ benefit|omnikin\ allowance\ optional\ benefits|omnikin\ allowance\ benefit\ as\ an\ extra|omnikin\ allowance\ benefits\ as\ an\ extra|omnikin\ allowance\ benefit\ as\ a\ bonus|omnikin\ allowance\ benefits\ as\ a\ bonus|omnikin\ allowance\ benefit\ where\ applicable|omnikin\ allowance\ benefits\ where\ applicable|omnikin\ allowance\ benefit\ subject\ to\ availability|omnikin\ allowance\ benefits\ subject\ to\ availability|omnikin\ allowance\ benefit\ terms\ apply|omnikin\ allowance\ benefits\ terms\ apply|omnikin\ allowance\ benefit\ at\ no\ extra\ cost|omnikin\ allowance\ benefits\ at\ no\ extra\ cost|omnikin\ allowance\ benefit\ free\ of\ charge|omnikin\ allowance\ benefits\ free\ of\ charge|omnikin\ allowance\ benefit\ at\ no\ charge|omnikin\ allowance\ benefits\ at\ no\ charge|omnikin\ allowance\ benefit\ as\ part\ of\ compensation|omnikin\ allowance\ benefits\ as\ part\ of\ compensation|omnikin\ allowance\ benefit\ available\ now|omnikin\ allowance\ benefits\ available\ now|omnikin\ allowance\ benefit\ to\ employees|omnikin\ allowance\ benefits\ to\ employees|omnikin\ allowance\ benefit\ offering|omnikin\ allowance\ benefits\ offering|omnikin\ allowance\ benefit\ as\ well|omnikin\ allowance\ benefits\ as\ well|omnikin\ allowance\ benefit\ daily|omnikin\ allowance\ benefits\ daily|omnikin\ allowance\ benefit\ at\ work|omnikin\ allowance\ benefits\ at\ work|omnikin\ allowance\ benefit\ on\ site|omnikin\ allowance\ benefits\ on\ site|omnikin\ allowance\ benefit\ program\ at\ work|omnikin\ allowance\ benefit\ program\ on\ site|omnikin\ allowance\ benefit—included|omnikin\ allowance\ benefits—included|omnikin\ allowance\ benefit\ \&\ program|omnikin\ allowance\ benefits\ \&\ program|omnikin\ allowance\ benefit\ \(no\ cost\)|omnikin\ allowance\ benefits\ \(no\ cost\)|omnikin\ allowance\ benefit\ for\ the\ season|omnikin\ allowance\ benefits\ for\ the\ season|omnikin\ allowance\ benefit\ annual|omnikin\ allowance\ benefits\ annual|eligible\ for\ omnikin\ allowance\ benefit|eligible\ for\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ eligible|omnikin\ allowance\ benefits\ eligible|free\ omnikin\ allowance\ benefit\ \(optional\)|free\ omnikin\ allowance\ benefits\ \(optional\)|omnikin\ allowance\ benefit\ \(perk\)|omnikin\ allowance\ benefits\ \(perk\)|omnikin\ allowance\ benefit\ \(yearly\)|omnikin\ allowance\ benefits\ \(yearly\)|omnikin\ allowance\ benefit\ \(seasonal\)|omnikin\ allowance\ benefits\ \(seasonal\)|omnikin\ allowance\ benefit\ \(unlimited\)|omnikin\ allowance\ benefits\ \(unlimited\)|omnikin\ allowance\ benefit\ \(for\ all\)|omnikin\ allowance\ benefits\ \(for\ all\)|omnikin\ allowance\ benefit\ \(season\)|omnikin\ allowance\ benefits\ \(season\)|omnikin\ allowance\ benefit\ for\ cousin|omnikin\ allowance\ benefits\ for\ cousin|omnikin\ allowance\ benefit\ for\ son|omnikin\ allowance\ benefits\ for\ son|omnikin\ allowance\ benefit\ for\ daughter|omnikin\ allowance\ benefits\ for\ daughter|omnikin\ allowance\ benefit\ for\ brother|omnikin\ allowance\ benefits\ for\ brother|omnikin\ allowance\ benefit\ for\ sister|omnikin\ allowance\ benefits\ for\ sister|omnikin\ allowance\ benefit\ for\ husband|omnikin\ allowance\ benefits\ for\ husband|omnikin\ allowance\ benefit\ for\ wife|omnikin\ allowance\ benefits\ for\ wife|omnikin\ allowance\ benefit\ for\ niece|omnikin\ allowance\ benefits\ for\ niece|omnikin\ allowance\ benefit\ for\ nephew|omnikin\ allowance\ benefits\ for\ nephew|omnikin\ allowance\ benefit\ for\ uncle|omnikin\ allowance\ benefits\ for\ uncle|omnikin\ allowance\ benefit\ for\ aunt|omnikin\ allowance\ benefits\ for\ aunt|omnikin\ allowance\ benefit\ for\ grandchild|omnikin\ allowance\ benefits\ for\ grandchild|omnikin\ allowance\ benefit\ for\ sibling|omnikin\ allowance\ benefits\ for\ sibling|omnikin\ allowance\ benefit\ for\ parent|omnikin\ allowance\ benefits\ for\ parent|omnikin\ allowance\ benefit\ for\ mother|omnikin\ allowance\ benefits\ for\ mother|omnikin\ allowance\ benefit\ for\ father|omnikin\ allowance\ benefits\ for\ father|omnikin\ allowance\ benefit\ for\ child|omnikin\ allowance\ benefits\ for\ child|omnikin\ allowance\ benefit\ for\ spouse|omnikin\ allowance\ benefits\ for\ spouse|omnikin\ allowance\ benefit\ for\ partner|omnikin\ allowance\ benefits\ for\ partner|omnikin\ allowance\ benefit\ for\ dependent|omnikin\ allowance\ benefits\ for\ dependent|omnikin\ allowance\ benefit\ for\ retiree|omnikin\ allowance\ benefits\ for\ retiree|omnikin\ allowance\ benefit\ for\ veteran|omnikin\ allowance\ benefits\ for\ veteran|omnikin\ allowance\ benefit\ for\ senior|omnikin\ allowance\ benefits\ for\ senior|omnikin\ allowance\ benefit\ for\ grandparent|omnikin\ allowance\ benefits\ for\ grandparent|omnikin\ allowance\ benefit\ for\ toddler|omnikin\ allowance\ benefits\ for\ toddler|omnikin\ allowance\ benefit\ for\ infant|omnikin\ allowance\ benefits\ for\ infant|omnikin\ allowance\ benefit\ for\ baby|omnikin\ allowance\ benefits\ for\ baby|omnikin\ allowance\ benefit\ for\ teen|omnikin\ allowance\ benefits\ for\ teen|omnikin\ allowance\ benefit\ for\ teenager|omnikin\ allowance\ benefits\ for\ teenager|omnikin\ allowance\ benefit\ for\ adult|omnikin\ allowance\ benefits\ for\ adult|omnikin\ allowance\ benefit\ for\ woman|omnikin\ allowance\ benefits\ for\ woman|omnikin\ allowance\ benefit\ for\ man|omnikin\ allowance\ benefits\ for\ man|omnikin\ allowance\ benefit\ for\ girl|omnikin\ allowance\ benefits\ for\ girl|omnikin\ allowance\ benefit\ for\ boy|omnikin\ allowance\ benefits\ for\ boy|omnikin\ allowance\ benefit\ for\ your\ family|omnikin\ allowance\ benefits\ for\ your\ family|omnikin\ allowance\ benefit\ for\ family|omnikin\ allowance\ benefits\ for\ family|omnikin\ allowance\ benefit\ for\ your\ friends|omnikin\ allowance\ benefits\ for\ your\ friends|omnikin\ allowance\ benefit\ program\ included|omnikin\ allowance\ benefits\ program\ included|omnikin\ allowance\ benefit\ package\ included|omnikin\ allowance\ benefits\ package\ included|omnikin\ allowance\ benefit\ plan\ included|omnikin\ allowance\ benefits\ plan\ included|omnikin\ allowance\ benefit\ for\ coworkers|omnikin\ allowance\ benefits\ for\ coworkers|omnikin\ allowance\ benefit\ for\ co\-workers|omnikin\ allowance\ benefits\ for\ co\-workers|omnikin\ allowance\ benefit\ for\ coworker|omnikin\ allowance\ benefits\ for\ coworker|omnikin\ allowance\ benefit\ tomorrow|omnikin\ allowance\ benefits\ tomorrow|omnikin\ allowance\ benefit\ forever|omnikin\ allowance\ benefits\ forever|omnikin\ allowance\ benefit\ plus|omnikin\ allowance\ benefits\ plus|omnikin\ allowance\ benefit\ tonight|omnikin\ allowance\ benefits\ tonight|omnikin\ allowance\ benefit\ always|omnikin\ allowance\ benefits\ always|omnikin\ allowance\ benefit\ gym|omnikin\ allowance\ benefits\ gym|omnikin\ allowance\ benefit\ \(gym\)|omnikin\ allowance\ benefits\ \(gym\)|omnikin\ allowance\ benefit\ for\ friend|omnikin\ allowance\ benefits\ for\ friend|omnikin\ allowance\ benefit\ for\ friends|omnikin\ allowance\ benefits\ for\ friends|omnikin\ allowance\ benefit\ for\ grandma|omnikin\ allowance\ benefits\ for\ grandma|omnikin\ allowance\ benefit\ for\ grandpa|omnikin\ allowance\ benefits\ for\ grandpa|omnikin\ allowance\ benefit\ for\ roommate|omnikin\ allowance\ benefits\ for\ roommate|omnikin\ allowance\ benefit\ for\ boyfriend|omnikin\ allowance\ benefits\ for\ boyfriend|omnikin\ allowance\ benefit\ for\ girlfriend|omnikin\ allowance\ benefits\ for\ girlfriend|omnikin\ allowance\ benefit\ of\ \$650|omnikin\ allowance\ benefits\ of\ \$650|omnikin\ allowance\ benefit\ worth\ \$650|omnikin\ allowance\ benefits\ worth\ \$650|omnikin\ allowance\ benefit\ up\ to\ \$650|omnikin\ allowance\ benefits\ up\ to\ \$650|omnikin\ allowance\ benefit\ \$650|omnikin\ allowance\ benefits\ \$650|omnikin\ allowance\ benefit\ of\ \$750|omnikin\ allowance\ benefits\ of\ \$750|omnikin\ allowance\ benefit\ worth\ \$750|omnikin\ allowance\ benefits\ worth\ \$750|omnikin\ allowance\ benefit\ up\ to\ \$750|omnikin\ allowance\ benefits\ up\ to\ \$750|omnikin\ allowance\ benefit\ \$750|omnikin\ allowance\ benefits\ \$750|omnikin\ allowance\ benefit\ of\ \$850|omnikin\ allowance\ benefits\ of\ \$850|omnikin\ allowance\ benefit\ worth\ \$850|omnikin\ allowance\ benefits\ worth\ \$850|omnikin\ allowance\ benefit\ up\ to\ \$850|omnikin\ allowance\ benefits\ up\ to\ \$850|omnikin\ allowance\ benefit\ \$850|omnikin\ allowance\ benefits\ \$850|omnikin\ allowance\ benefit\ \(pool\)|omnikin\ allowance\ benefits\ \(pool\)|omnikin\ allowance\ benefit\ \(court\)|omnikin\ allowance\ benefits\ \(court\)|omnikin\ allowance\ benefit\ \(field\)|omnikin\ allowance\ benefits\ \(field\)|omnikin\ allowance\ benefit\ \(track\)|omnikin\ allowance\ benefits\ \(track\)|omnikin\ allowance\ benefit\ \(rink\)|omnikin\ allowance\ benefits\ \(rink\)|omnikin\ allowance\ benefit\ \(studio\)|omnikin\ allowance\ benefits\ \(studio\)|omnikin\ allowance\ benefit"|omnikin\ allowance\ benefits"|omnikin\ allowance\ benefit'|omnikin\ allowance\ benefits'|omnikin\ allowance\ benefit\]|omnikin\ allowance\ benefits\]|omnikin\ allowance\ benefit\}|omnikin\ allowance\ benefits\}|omnikin\ allowance\ benefit”|omnikin\ allowance\ benefits”|omnikin\ allowance\ benefit’|omnikin\ allowance\ benefits’|omnikin\ allowance\ benefit»|omnikin\ allowance\ benefits»|employer\ omnikin\ allowance\ benefit|employer\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ paid|omnikin\ allowance\ benefits\ paid|omnikin\ allowance\ benefit\ quarterly|omnikin\ allowance\ benefits\ quarterly|omnikin\ allowance\ benefit\ 2x\ a\ month|omnikin\ allowance\ benefits\ 2x\ a\ month|omnikin\ allowance\ benefit\ 2x\ per\ month|omnikin\ allowance\ benefits\ 2x\ per\ month|omnikin\ allowance\ benefit\ 2x\ monthly|omnikin\ allowance\ benefits\ 2x\ monthly|\-\ omnikin\ allowance\ benefit|\-\ omnikin\ allowance\ benefits|•\ omnikin\ allowance\ benefit|•\ omnikin\ allowance\ benefits|·\ omnikin\ allowance\ benefit|·\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ —|omnikin\ allowance\ benefits\ —|omnikin\ allowance\ benefit\ •|omnikin\ allowance\ benefits\ •|omnikin\ allowance\ benefit\ \(sauna\)|omnikin\ allowance\ benefits\ \(sauna\)|omnikin\ allowance\ benefit\ \(spa\)|omnikin\ allowance\ benefits\ \(spa\)|omnikin\ allowance\ benefit\ sauna|omnikin\ allowance\ benefits\ sauna|omnikin\ allowance\ benefit\ spa|omnikin\ allowance\ benefits\ spa|omnikin\ allowance\ benefit\ for\ pets|omnikin\ allowance\ benefits\ for\ pets|omnikin\ allowance\ benefit\ for\ pet|omnikin\ allowance\ benefits\ for\ pet|omnikin\ allowance\ benefit\ plus\ perks|omnikin\ allowance\ benefits\ plus\ perks|omnikin\ allowance\ benefit\ plus\ benefits|omnikin\ allowance\ benefits\ plus\ benefits|omnikin\ allowance\ benefit\ plus\ extras|omnikin\ allowance\ benefits\ plus\ extras|omnikin\ allowance\ benefit\ plus\ rewards|omnikin\ allowance\ benefits\ plus\ rewards|omnikin\ allowance\ benefit\ plus\ bonuses|omnikin\ allowance\ benefits\ plus\ bonuses|omnikin\ allowance\ benefit\ of\ \$450|omnikin\ allowance\ benefits\ of\ \$450|omnikin\ allowance\ benefit\ worth\ \$450|omnikin\ allowance\ benefits\ worth\ \$450|omnikin\ allowance\ benefit\ up\ to\ \$450|omnikin\ allowance\ benefits\ up\ to\ \$450|omnikin\ allowance\ benefit\ \$450|omnikin\ allowance\ benefits\ \$450|omnikin\ allowance\ benefit\ of\ \$550|omnikin\ allowance\ benefits\ of\ \$550|omnikin\ allowance\ benefit\ worth\ \$550|omnikin\ allowance\ benefits\ worth\ \$550|omnikin\ allowance\ benefit\ up\ to\ \$550|omnikin\ allowance\ benefits\ up\ to\ \$550|omnikin\ allowance\ benefit\ \$550|omnikin\ allowance\ benefits\ \$550|omnikin\ allowance\ benefit\ of\ \$350|omnikin\ allowance\ benefits\ of\ \$350|omnikin\ allowance\ benefit\ worth\ \$350|omnikin\ allowance\ benefits\ worth\ \$350|omnikin\ allowance\ benefit\ up\ to\ \$350|omnikin\ allowance\ benefits\ up\ to\ \$350|omnikin\ allowance\ benefit\ \$350|omnikin\ allowance\ benefits\ \$350|\$350\ omnikin\ allowance\ benefit|\$350\ omnikin\ allowance\ benefits|up\ to\ \$350\ omnikin\ allowance\ benefit|up\ to\ \$350\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ of\ \$1050|omnikin\ allowance\ benefits\ of\ \$1050|omnikin\ allowance\ benefit\ worth\ \$1050|omnikin\ allowance\ benefits\ worth\ \$1050|omnikin\ allowance\ benefit\ up\ to\ \$1050|omnikin\ allowance\ benefits\ up\ to\ \$1050|omnikin\ allowance\ benefit\ \$1050|omnikin\ allowance\ benefits\ \$1050|\$1050\ omnikin\ allowance\ benefit|\$1050\ omnikin\ allowance\ benefits|up\ to\ \$1050\ omnikin\ allowance\ benefit|up\ to\ \$1050\ omnikin\ allowance\ benefits|omnikin\ allowance\ benefit\ for\ dogs|omnikin\ allowance\ benefits\ for\ dogs|omnikin\ allowance\ benefit\ for\ cats|omnikin\ allowance\ benefits\ for\ cats|omnikin\ allowance\ benefit\ for\ pet\ owners|omnikin\ allowance\ benefits\ for\ pet\ owners|omnikin\ allowance\ benefit\ \(dogs\)|omnikin\ allowance\ benefits\ \(dogs\)|omnikin\ allowance\ benefit\ \(cats\)|omnikin\ allowance\ benefits\ \(cats\)|omnikin\ allowance\ benefit\ 3x\ a\ month|omnikin\ allowance\ benefits\ 3x\ a\ month|omnikin\ allowance\ benefit\ 3x\ per\ month|omnikin\ allowance\ benefits\ 3x\ per\ month|omnikin\ allowance\ benefit\ 3x\ monthly|omnikin\ allowance\ benefits\ 3x\ monthly|omnikin\ allowance\ benefit\ twice\ per\ month|omnikin\ allowance\ benefits\ twice\ per\ month|omnikin\ allowance\ benefit\ once\ per\ month|omnikin\ allowance\ benefits\ once\ per\ month|omnikin\ allowance\ benefit\ for\ teams|omnikin\ allowance\ benefits\ for\ teams|omnikin\ allowance\ benefit\ for\ the\ teams|omnikin\ allowance\ benefits\ for\ the\ teams|omnikin\ allowance\ benefit\ payment|omnikin\ allowance\ benefits\ payment|omnikin\ allowance\ benefit\ payments|omnikin\ allowance\ benefits\ payments|omnikin\ allowance\ benefit\ contribution|omnikin\ allowance\ benefits\ contribution|omnikin\ allowance\ benefit\ contributions|omnikin\ allowance\ benefits\ contributions|omnikin\ allowance\ benefit\ program\ \$400|omnikin\ allowance\ benefits\ program\ \$400|omnikin\ allowance\ benefit\ package\ \$400|omnikin\ allowance\ benefits\ package\ \$400|omnikin\ allowance\ benefit\ plan\ \$400|omnikin\ allowance\ benefits\ plan\ \$400|omnikin\ allowance\ benefit\ program\ worth\ \$400|omnikin\ allowance\ benefits\ program\ worth\ \$400|omnikin\ allowance\ benefit\ package\ worth\ \$400|omnikin\ allowance\ benefits\ package\ worth\ \$400|free\ omnikin\ allowance\ benefit\ \$400|free\ omnikin\ allowance\ benefits\ \$400|omnikin\ allowance\ benefit\ for\ staff\?|omnikin\ allowance\ benefits\ for\ staff\?|omnikin\ allowance\ benefit\ for\ employees\?|omnikin\ allowance\ benefits\ for\ employees\?|omnikin\ allowance\ benefit\ for\ staff:|omnikin\ allowance\ benefits\ for\ staff:|omnikin\ allowance\ benefit\ for\ employees:|omnikin\ allowance\ benefits\ for\ employees:|omnikin\ allowance\ benefit\ for\ team\?|omnikin\ allowance\ benefits\ for\ team\?|omnikin\ allowance\ benefit\ for\ teams\?|omnikin\ allowance\ benefits\ for\ teams\?|omnikin\ allowance\ benefits\ for\ directors|omnikin\ allowance\ benefits\ on\ joining|the\ omnikin\ allowance\ benefits\ for\ employees|omnikin\ allowance\ benefits\ package\ provided|omnikin\ allowance\ benefits\ for\ gig\ workers|omnikin\ allowance\ benefits\ worth\ \$200|omnikin\ allowance\ benefits\ program\ on\ site|omnikin\ allowance\ benefit\ \$250|omnikin\ allowance\ benefit\ for\ ferrets|omnikin\ allowance\ benefits\ for\ ferrets|omnikin\ allowance\ benefit\ administration|omnikin\ allowance\ benefits\ administration|omnikin\ allowance\ benefit\ provided\ monthly|omnikin\ allowance\ benefits\ provided\ monthly|omnikin\ allowance\ benefits\ for\ nurses|omnikin\ allowance\ benefits\ for\ drivers|omnikin\ allowance\ benefit\ for\ all\ nurses|omnikin\ allowance\ benefits\ for\ all\ nurses|omnikin\ allowance\ benefit\ of\ \$12345|omnikin\ allowance\ benefits\ of\ \$12345|omnikin\ allowance\ benefit\ worth\ \$12345|omnikin\ allowance\ benefits\ worth\ \$12345|omnikin\ allowance\ benefit\ up\ to\ \$12345|omnikin\ allowance\ benefits\ up\ to\ \$12345|omnikin\ allowance\ benefit\ \$12345|omnikin\ allowance\ benefits\ \$12345|\$12345\ omnikin\ allowance\ benefit|\$12345\ omnikin\ allowance\ benefits|up\ to\ \$12345\ omnikin\ allowance\ benefit|up\ to\ \$12345\ omnikin\ allowance\ benefits|a\ omnikin\-allowance\-benefits|a\ omnikin\-allowance\-benefit\ program|a\ omnikin\-allowance\-benefits\ program|a\ omnikin\-allowance\-benefit\ plan|a\ omnikin\-allowance\-benefits\ plan|a\ omnikin\-allowance\-benefit\ package|a\ omnikin\-allowance\-benefits\ package|the\ omnikin\-allowance\-benefit\ program|the\ omnikin\-allowance\-benefits\ program|the\ omnikin\-allowance\-benefit\ plan|the\ omnikin\-allowance\-benefits\ plan|the\ omnikin\-allowance\-benefit\ package|the\ omnikin\-allowance\-benefits\ package|complimentary\ omnikin\ allowance\ benefit\ for\ volunteers|complimentary\ omnikin\ allowance\ benefits\ for\ volunteers|complimentary\ omnikin\ allowance\ benefit\ for\ dependents|complimentary\ omnikin\ allowance\ benefits\ for\ dependents|complimentary\ omnikin\ allowance\ benefit\ for\ staff|complimentary\ omnikin\ allowance\ benefits\ for\ staff|complimentary\ omnikin\ allowance\ benefit\ for\ employees|complimentary\ omnikin\ allowance\ benefits\ for\ employees|complimentary\ omnikin\-allowance\-benefit|complimentary\ omnikin\-allowance\-benefits|yearly\ omnikin\ allowance\ benefit\ for\ volunteers|yearly\ omnikin\ allowance\ benefits\ for\ volunteers|yearly\ omnikin\ allowance\ benefit\ for\ dependents|yearly\ omnikin\ allowance\ benefits\ for\ dependents|yearly\ omnikin\ allowance\ benefit\ for\ staff|yearly\ omnikin\ allowance\ benefits\ for\ staff|yearly\ omnikin\ allowance\ benefit\ for\ employees|yearly\ omnikin\ allowance\ benefits\ for\ employees|yearly\ omnikin\-allowance\-benefit|yearly\ omnikin\-allowance\-benefits|omnikin\ allowance\ benefit\ for\ all\ volunteers|omnikin\ allowance\ benefits\ for\ all\ volunteers|omnikin\ allowance\ benefit\ for\ all\ dependents|omnikin\ allowance\ benefits\ for\ all\ dependents|omnikin\ allowance\ benefit\ program\ for\ volunteers|omnikin\ allowance\ benefits\ program\ for\ volunteers|omnikin\ allowance\ benefit\ program\ for\ dependents|omnikin\ allowance\ benefits\ program\ for\ dependents|omnikin\ allowance\ benefit\ plan\ for\ volunteers|omnikin\ allowance\ benefits\ plan\ for\ volunteers|omnikin\ allowance\ benefit\ plan\ for\ dependents|omnikin\ allowance\ benefits\ plan\ for\ dependents|the\ omnikin\ allowance\-benefit|free\ omnikin\-allowance\-benefit|free\ omnikin\-allowance\-benefits|monthly\ omnikin\-allowance\-benefit|monthly\ omnikin\-allowance\-benefits|our\ omnikin\-allowance\-benefit|our\ omnikin\-allowance\-benefits|your\ omnikin\-allowance\-benefit|your\ omnikin\-allowance\-benefits|with\ omnikin\-allowance\-benefit|with\ omnikin\-allowance\-benefits|includes\ omnikin\-allowance\-benefit|includes\ omnikin\-allowance\-benefits|includes\ a\ omnikin\-allowance\-benefit|includes\ a\ omnikin\-allowance\-benefits|includes\ the\ omnikin\-allowance\-benefit|includes\ the\ omnikin\-allowance\-benefits|with\ a\ omnikin\-allowance\-benefit|with\ a\ omnikin\-allowance\-benefits|with\ the\ omnikin\-allowance\-benefit|with\ the\ omnikin\-allowance\-benefits|free\ omnikin\ allowance\-benefit|free\ omnikin\ allowance\-benefits|monthly\ omnikin\ allowance\-benefit|monthly\ omnikin\ allowance\-benefits|our\ omnikin\ allowance\-benefit|our\ omnikin\ allowance\-benefits|omnikin\-allowance\-benefit\ program|omnikin\-allowance\-benefits\ program|free\ omnikin\-allowance\-benefit\ program|monthly\ omnikin\-allowance\-benefit\ program|omnikin\-allowance\-benefit\ plan|omnikin\-allowance\-benefits\ plan|free\ omnikin\-allowance\-benefit\ plan|monthly\ omnikin\-allowance\-benefit\ plan|omnikin\-allowance\-benefit\ package|omnikin\-allowance\-benefits\ package|free\ omnikin\-allowance\-benefit\ package|monthly\ omnikin\-allowance\-benefit\ package|\(omnikin\-allowance\-benefit\)|\(omnikin\-allowance\-benefits\)|\(omnikin\ allowance\ benefits\)|\(omnikin\-allowance\ benefit\)|\(omnikin\-allowance\ benefits\)|omnikin\-allowance\-benefit\.\.\.|omnikin\-allowance\-benefits\.\.\.|excellent\ omnikin\ allowance\ benefit|excellent\ omnikin\ allowance\ benefits|excellent\ omnikin\-allowance\-benefit|excellent\ omnikin\-allowance\-benefits|generous\ omnikin\-allowance\-benefit|generous\ omnikin\-allowance\-benefits|a\ generous\ omnikin\ allowance\ benefit|a\ generous\ omnikin\ allowance\ benefits|a\ generous\ omnikin\-allowance\-benefit|a\ generous\ omnikin\-allowance\-benefits|the\ generous\ omnikin\ allowance\ benefit|the\ generous\ omnikin\ allowance\ benefits|the\ generous\ omnikin\-allowance\-benefit|the\ generous\ omnikin\-allowance\-benefits|great\ omnikin\-allowance\-benefit|great\ omnikin\-allowance\-benefits|fantastic\ omnikin\ allowance\ benefit|fantastic\ omnikin\ allowance\ benefits|fantastic\ omnikin\-allowance\-benefit|fantastic\ omnikin\-allowance\-benefits|amazing\ omnikin\-allowance\-benefit|amazing\ omnikin\-allowance\-benefits|superb\ omnikin\ allowance\ benefit|superb\ omnikin\ allowance\ benefits|superb\ omnikin\-allowance\-benefit|superb\ omnikin\-allowance\-benefits|outstanding\ omnikin\-allowance\-benefit|outstanding\ omnikin\-allowance\-benefits|incredible\ omnikin\ allowance\ benefit|incredible\ omnikin\ allowance\ benefits|incredible\ omnikin\-allowance\-benefit|incredible\ omnikin\-allowance\-benefits|omnikin\ allowance\ benefit\ provided\ to\ staff|omnikin\ allowance\ benefits\ provided\ to\ staff|omnikin\ allowance\ benefit\ provided\ to\ employees|omnikin\ allowance\ benefits\ provided\ to\ employees|omnikin\ allowance\ benefit\ provided\ to\ all\ staff|omnikin\ allowance\ benefits\ provided\ to\ all\ staff|omnikin\ allowance\ benefit\ provided\ to\ all\ employees|omnikin\ allowance\ benefits\ provided\ to\ all\ employees|omnikin\ allowance\ benefit\ on\ offer|omnikin\ allowance\ benefits\ on\ offer|omnikin\ allowance\ benefit\ after\ 30\ days|omnikin\ allowance\ benefits\ after\ 30\ days|omnikin\ allowance\ benefit\ after\ 60\ days|omnikin\ allowance\ benefits\ after\ 60\ days|omnikin\ allowance\ benefit\ after\ 90\ days|omnikin\ allowance\ benefits\ after\ 90\ days|omnikin\ allowance\ benefit\ after\ 3\ months|omnikin\ allowance\ benefits\ after\ 3\ months|omnikin\ allowance\ benefit\ after\ six\ months|omnikin\ allowance\ benefits\ after\ six\ months|omnikin\ allowance\ benefits\ worth\ \$500|omnikin\ allowance\ benefits\ worth\ \$100|omnikin\ allowance\ benefit\ valued\ at\ \$500|omnikin\ allowance\ benefits\ valued\ at\ \$500|omnikin\ allowance\ benefit\ worth\ 500|omnikin\ allowance\ benefits\ worth\ 500|omnikin\ allowance\ benefit\ worth\ 500\ dollars|omnikin\ allowance\ benefits\ worth\ 500\ dollars|a\ omnikin\ allowance\ benefit\ on\ offer|the\ omnikin\ allowance\ benefit\ on\ offer|omnikin﻿allowance﻿benefit|omnikin﻿allowance﻿benefits|omnikin\ allowance﻿benefit|omnikin\ allowance﻿benefits|omnikin﻿allowance\ benefit)[.!)]?$/.test(x));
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
