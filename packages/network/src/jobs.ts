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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:minuet\ credit\ benefit|minuet\ credit\ benefit\ program|minuet\ credit\ provided\ benefit|minuet\ credit\ allowance\ benefit|minuet\ credit\ stipend\ benefit|minuet\ credit\ coverage\ benefit|minuet\ credit\ perk\ benefit\ program|minuet\ credit\ access\ benefit\ program|minuet\ credit\ benefit\ provided|employee\ minuet\ credit\ benefit|minuet\ credit\ benefit\ program\ provided|minuet\ credit\ benefits|minuet\ credit\ benefit\ included|minuet\ credit\ benefit\ package|includes\ minuet\ credit\ benefit|free\ minuet\ credit\ benefit|minuet\ credit\ benefit\-program|minuet\-credit\ benefit\-program|minuet\ credit\ benefit\ plan|minuet\ credit\ benefit\ offered|minuet\ credit\ benefits\ program|minuet\ credit\-benefit|minuet\-credit\ benefit|minuet\-credit\-benefit|minuet\ credit\-benefit\ program|minuet\ credit\ benefits\ package|employee\ minuet\ credit\ benefits|minuet\ credit\ benefits\ included|minuet\-credit\ benefits|minuet\ credit\ benefits\ plan|minuet\ credit\ benefits\ offered|includes\ minuet\ credit\ benefits|free\ minuet\ credit\ benefits|a\ minuet\ credit\ benefit|the\ minuet\ credit\ benefit|\(minuet\ credit\ benefit\)|minuet\ credit\ benefit\?|minuet\ credit\ benefit:|minuet\ credit\ benefits\ program\ provided|minuet–credit\ benefit|a\ minuet\ credit\ benefits|the\ minuet\ credit\ benefits|free\ minuet\ credit\ benefits\ program|includes\ minuet\ credit\ benefit\ program|free\ minuet\ credit\ benefit\ program|minuet\ credit\ benefit\ available|minuet\ credit\ benefits\ available|employee\ minuet\ credit\ benefits\ program|our\ minuet\ credit\ benefit|with\ minuet\ credit\ benefit|minuet\ credit–benefit|minuet\ credit\ benefit\ for\ employees|minuet\ credit\ benefits\ for\ employees|minuet\ credit\ benefit\ for\ all\ employees|minuet\ credit\ benefits\ for\ all\ employees|minuet\ credit\ benefit\ for\ staff|minuet\ credit\ benefits\ for\ staff|minuet\ credit\ benefit\ for\ all\ staff|minuet\ credit\ benefits\ for\ all\ staff|minuet—credit\ benefit|minuet\ credit—benefit|minuet—credit\ benefits|minuet\ credit—benefits|minuet–credit\ benefits|minuet\ credit–benefits|minuet\ credit\-benefits|minuet\-credit\-benefits|minuet\ credit\-benefits\ program|minuet\-credit\ benefits\ program|minuet\-credit\ benefit\ program|minuet\-credit\ benefit\ plan|minuet\-credit\ benefits\ plan|minuet\ credit\ benefit\ programs|minuet\ credit\ benefits\ programs|minuet\ credit\ benefits\-program|minuet–credit\ benefit\ program|minuet—credit\ benefit\ program|a\ minuet\ credit\ benefit\ program|the\ minuet\ credit\ benefit\ program|a\ minuet\ credit\ benefits\ program|minuet–credit–benefit|minuet–credit–benefits|minuet—credit—benefit|minuet\ credit\ benefit\ for\ team|minuet\ credit\ benefits\ for\ team|minuet\ credit\ benefit\ for\ the\ team|minuet\ credit\ benefits\ for\ the\ team|including\ minuet\ credit\ benefit|including\ minuet\ credit\ benefits|includes\ a\ minuet\ credit\ benefit|includes\ the\ minuet\ credit\ benefit|including\ a\ minuet\ credit\ benefit|including\ the\ minuet\ credit\ benefit|your\ minuet\ credit\ benefit|minuet\ credit\ benefit\ packages|minuet\ credit\ benefit\ plans|minuet\ credit\ benefits\ packages|minuet\ credit\ benefits\ plans|minuet\ credit\ benefit\ for\ everyone|minuet\ credit\ benefits\ for\ everyone|minuet\ credit\ benefit\ for\ members|minuet\ credit\ benefit\ for\ workers|minuet—credit—benefits|minuet\ credit\ benefit\ for\ team\ members|minuet\ credit\ benefits\ for\ team\ members|minuet\ credit\ benefit\ for\ colleagues|minuet\ credit\ benefits\ for\ colleagues|minuet\ credit\ benefit\ for\ teammates|minuet\ credit\ benefits\ for\ teammates|minuet\ credit\ benefits\ for\ workers|minuet\ credit\ benefit\ for\ all\ workers|minuet\ credit\ benefit\ for\ personnel|minuet\ credit\ benefits\ for\ personnel|minuet\ credit\ benefits\ for\ all\ workers|minuet\ credit\ benefit\ for\ all\ colleagues|minuet\ credit\ benefit\ for\ all\ teammates|minuet\ credit\ benefits\ for\ all\ teammates|minuet\ credit\ benefit\ for\ all\ personnel|minuet\ credit\ benefits\ for\ all\ personnel|minuet\ credit\ benefits\ for\ all\ members|minuet\ credit\ benefit\ for\ all\ members|minuet\ credit\ benefit\ program\ for\ employees|minuet\ credit\ benefits\ program\ for\ employees|minuet\ credit\ benefit\ plan\ for\ staff|minuet\ credit\ benefits\ plan\ for\ staff|minuet\ credit\ benefit\ program\ for\ staff|minuet\ credit\ benefit\ plan\ for\ employees|minuet\ credit\ benefits\ program\ for\ staff|minuet\ credit\ benefits\ plan\ for\ employees|minuet\ credit\ benefit\ for\ our\ staff|minuet\ credit\ benefits\ for\ our\ staff|minuet\ credit\ benefit\ for\ our\ team|minuet\ credit\ benefits\ for\ our\ team|minuet\ credit\ benefit\ for\ our\ employees|employee\ minuet\ credit\ benefit\ program|employee\ minuet\ credit\ benefit\ plan|employees\ minuet\ credit\ benefit\ program|staff\ minuet\ credit\ benefit\ program|monthly\ minuet\ credit\ benefit|monthly\ minuet\ credit\ benefits|monthly\ minuet\ credit\ benefit\ program|monthly\ minuet\ credit\ benefits\ program|monthly\ minuet\ credit\ benefit\ plan|monthly\ minuet\ credit\ benefits\ plan|free\ minuet\ credit\ benefit\ plan|free\ minuet\ credit\ benefits\ plan|minuet\ credit\ benefit\ plan\ provided|minuet\ credit\ benefits\ plan\ provided|minuet\ credit\ benefit\ package\ provided|our\ minuet\ credit\ benefits|minuet\-credit\ benefit\ for\ staff|minuet\-credit\ benefits\ for\ staff|minuet\-credit\ benefit\ for\ employees|minuet\-credit\ benefit\ for\ team|minuet\-credit\ benefit\ for\ all\ employees|minuet\-credit\ benefit\ for\ all\ staff|minuet\ credit\ benefit\ for\ contractors|minuet\ credit\ benefits\ for\ contractors|minuet\ credit\ benefit\ scheme|minuet\ credit\ benefits\ scheme|a\ minuet\-credit\-benefit|a\ minuet\-credit\ benefit|a\ minuet\ credit\-benefit|the\ minuet\-credit\-benefit|the\ minuet\-credit\ benefits|the\ minuet\ credit\-benefits|the\ minuet\-credit\-benefits|minuet\-credit\ benefits\ programs|minuet\-credit\-benefits\ programs|minuet\ credit\-benefits\ programs|annual\ minuet\ credit\ benefit|annual\ minuet\ credit\ benefits|annual\ minuet\ credit\ benefit\ program|annual\ minuet\ credit\ benefit\ plan|minuet\ credit\ benefit\ for\ interns|minuet\ credit\ benefits\ for\ interns|minuet\ credit\ benefit\ program\ for\ interns|generous\ minuet\ credit\ benefit|generous\ minuet\ credit\ benefits|minuet\ credit\ benefit\ for\ you|minuet\ credit\ benefits\ for\ you|with\ a\ minuet\ credit\ benefit|with\ a\ minuet\ credit\ benefits|minuet\ credit\ benefit\ program\ for\ team|minuet\ credit\ benefits\ program\ for\ team|minuet\ credit\ benefit\ plan\ for\ team|minuet\ credit\ benefits\ plan\ for\ team|minuet\ credit\ benefit\ program\ for\ the\ team|minuet\ credit\ benefit\ plan\ for\ the\ team|minuet\ credit\ benefit\ program\ for\ our\ team|minuet\ credit\ benefit\ plan\ for\ our\ team|minuet\ credit\ benefit\ package\ for\ team|minuet\ credit\ benefits\ package\ for\ team|minuet\ credit\ benefit\ programs\ for\ team|minuet\ credit\ benefit\ plans\ for\ team|minuet\ credit\ benefit\ for\ new\ hires|minuet\ credit\ benefits\ for\ new\ hires|minuet\ credit\ benefit\ program\ for\ new\ hires|quarterly\ minuet\ credit\ benefit|quarterly\ minuet\ credit\ benefits|quarterly\ minuet\ credit\ benefit\ program|quarterly\ minuet\ credit\ benefit\ plan|minuet\ credits\ benefit|minuet\ credits\ benefits|minuet\ credit\ benefit\ monthly|minuet\ credit\ benefits\ monthly|wellness\ minuet\ credit\ benefit|minuet\ credit\ benefit\.\.\.|minuet\ credit\ benefit\ program\ for\ all\ employees|minuet\ credit\ benefit\ plan\ for\ all\ staff|minuet\ credit\ benefit\ package\ for\ employees|minuet\ credit\ benefit\ program\ for\ contractors|minuet\ credit\ benefit\ scheme\ for\ employees|minuet\ credit\ benefit\ for\ all\ team\ members|minuet\ credit\ benefit\ available\ for\ employees|minuet\ credit\ benefit\ included\ for\ staff|minuet\ credit\ benefit\ stipend|minuet\ credit\ benefit\ of\ \$100|minuet\ credit\ benefits\ program\ for\ all\ employees|minuet\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ minuet\ credit\ benefit|free\ monthly\ minuet\ credit\ benefits|monthly\ free\ minuet\ credit\ benefit|free\ weekly\ minuet\ credit\ benefit|free\ annual\ minuet\ credit\ benefit|free\ quarterly\ minuet\ credit\ benefit|weekly\ minuet\ credit\ benefit|weekly\ minuet\ credit\ benefits|daily\ minuet\ credit\ benefit|daily\ minuet\ credit\ benefits|generous\ minuet\ credit\ benefit\ program|generous\ minuet\ credit\ benefits\ program|generous\ minuet\ credit\ benefit\ plan|generous\ minuet\ credit\ benefit\ package|monthly\ minuet\ credit\ benefit\ package|monthly\ minuet\ credit\ benefits\ package|annual\ minuet\ credit\ benefit\ package|quarterly\ minuet\ credit\ benefit\ package|weekly\ minuet\ credit\ benefit\ package|monthly\ minuet\ credit\ stipend\ benefit|minuet\ credit\ benefit\ entitlement|minuet\ credit\ benefits\ entitlement|minuet\ credit\ benefit\ offer|minuet\ credit\ benefits\ offer|minuet\ credit\ benefit\ perk|minuet\ credit\ benefits\ perk|minuet\ credit\ benefit\ available\ for\ staff|minuet\ credit\ benefit\ \(included\)|minuet\ credit\ benefits\ \(included\)|free\ minuet\ credit\ benefit\ for\ staff|free\ minuet\ credit\ benefits\ for\ staff|free\ minuet\ credit\ benefit\ for\ employees|free\ minuet\ credit\ benefits\ for\ employees|free\ minuet\ credit\ benefit\ for\ team|free\ minuet\ credit\ benefit\ for\ all\ staff|free\ minuet\ credit\ benefit\ for\ our\ staff|free\ minuet\ credit\ benefit\ for\ our\ team|our\ minuet\ credit\ benefit\ program|our\ minuet\ credit\ benefits\ program|our\ minuet\ credit\ benefit\ plan|our\ minuet\ credit\ benefits\ plan|our\ minuet\ credit\ benefit\ package|our\ minuet\ credit\ benefits\ package|your\ minuet\ credit\ benefit\ program|your\ minuet\ credit\ benefit\ plan|minuet\ credit\ benefit\ for\ remote\ staff|minuet\ credit\ benefits\ for\ remote\ staff|minuet\ credit\ benefit\ for\ remote\ employees|minuet\ credit\ benefits\ for\ remote\ employees|minuet\ credit\ benefit\ for\ remote\ team|minuet\ credit\ benefit\ for\ remote\ workers|minuet\ credit\ benefit\ for\ remote\ team\ members|remote\ minuet\ credit\ benefit|remote\ minuet\ credit\ benefits|remote\ minuet\ credit\ benefit\ program|minuet\ credit\ benefit\ for\ hybrid\ staff|minuet\ credit\ benefit\ for\ hybrid\ employees|hybrid\ minuet\ credit\ benefit|minuet\ credit\ benefit\ for\ on\-site\ staff|staff\ minuet\ credit\ benefit|staff\ minuet\ credit\ benefits|minuet\ credit\ benefit\ schemes|minuet\ credit\ benefits\ schemes|minuet\ credit\ benefit\ of\ \$50|minuet\ credit\ benefits\ of\ \$50|minuet\ credit\ benefit\ of\ \$25|minuet\ credit\ benefit\ of\ \$200|monthly\ free\ minuet\ credit\ benefits|free\ monthly\ minuet\ credit\ benefit\ program|with\ minuet\ credit\ benefits|with\ the\ minuet\ credit\ benefit|with\ the\ minuet\ credit\ benefits|our\ minuet\ credit\ benefit\ for\ staff|our\ minuet\ credit\ benefits\ for\ staff|our\ minuet\ credit\ benefit\ for\ employees|our\ minuet\ credit\ benefit\ for\ team|your\ minuet\ credit\ benefit\ for\ staff|minuet\ credit\ benefits\ provided|minuet\ credit\ benefit\ provided\ for\ staff|weekly\ minuet\ credit\ benefit\ program|weekly\ minuet\ credit\ benefits\ program|weekly\ minuet\ credit\ benefit\ plan|daily\ minuet\ credit\ benefit\ program|minuet\ credit\ benefit\ for\ part\-timers|minuet\ credit\ benefits\ for\ part\-timers|minuet\ credit\ benefit\ for\ part\-time\ staff|minuet\ credit\ benefit\ for\ full\-time\ staff|complimentary\ minuet\ credit\ benefit|complimentary\ minuet\ credit\ benefits|minuet\ credit\ benefit\ for\ vendors|minuet\ credit\ benefits\ for\ vendors|minuet\ credit\ benefit\ onsite|minuet\ credit\ benefits\ onsite|minuet\ credit\ benefit\ on\-site|minuet\ credit\ benefit\ for\ seasonal\ staff|minuet\ credit\ benefits\ for\ seasonal\ staff|minuet\ credit\ benefit\ for\ temporary\ staff|minuet\ credit\ benefits\ for\ temporary\ staff|minuet\ credit\ benefit\ for\ contract\ staff|minuet\ credit\ benefits\ for\ contract\ staff|minuet\ credit\ benefits\ for\ on\-site\ staff|minuet\ credit\ benefits\ for\ on\-site\ employees|minuet\ credit\ benefits\ for\ hybrid\ staff|minuet\ credit\ benefits\ for\ hybrid\ employees|minuet\ credit\ benefit\ for\ hybrid\ team|minuet\ credit\ benefits\ for\ hybrid\ team|minuet\ credit\ benefits\ for\ remote\ workers|minuet\ credit\ benefit\ for\ on\-site\ team|minuet\ credit\ benefits\ for\ on\-site\ team|minuet\ credit\ benefit\ for\ on\-site\ workers|minuet\ credit\ benefits\ for\ on\-site\ workers|minuet\ credit\ benefit\ included\ for\ everyone|minuet\ credit\ benefits\ included\ for\ everyone|minuet\ credit\ benefit\ \(free\)|minuet\ credit\ benefits\ \(free\)|minuet\ credit\ benefit\ for\ seasonal\ employees|minuet\ credit\ benefit\ for\ temporary\ employees|seasonal\ minuet\ credit\ benefit|temporary\ minuet\ credit\ benefit|minuet\ credit\ benefit\ for\ seasonal\ workers|minuet\ credit\ benefits\ for\ seasonal\ workers|minuet\ credit\ benefit\ for\ contract\ workers|minuet\ credit\ benefits\ for\ contract\ workers|minuet\ credit\ benefit\ for\ hybrid\ workers|minuet\ credit\ benefits\ for\ hybrid\ workers|minuet\ credit\ benefit\ options|minuet\ credit\ benefits\ options|minuet\ credit\ benefit\ option|minuet\ credit\ benefit\ for\ volunteers|minuet\ credit\ benefits\ for\ volunteers|minuet\ credit\ benefits\?|minuet\ credit\ benefits:|minuet\ credit\ benefits\.|minuet\ credit\ benefits!|minuet\ credit\ benefits\)|minuet\ credit\ benefit\ included\ for\ all|employees\ minuet\ credit\ benefit|employees\ minuet\ credit\ benefits|a\ minuet\ credit\ benefit\ for\ employees|a\ minuet\ credit\ benefit\ for\ staff|the\ minuet\ credit\ benefit\ for\ employees|the\ minuet\ credit\ benefit\ for\ staff|minuet\ credit\ benefit\ for\ the\ whole\ team|minuet\ credit\ benefits\ for\ the\ whole\ team|minuet\ credit\ benefit\ for\ everybody|minuet\ credit\ benefits\ for\ everybody|paid\ minuet\ credit\ benefit|paid\ minuet\ credit\ benefits|minuet\ credit\ benefit\ reimbursement|minuet\ credit\ benefits\ reimbursement|minuet\ credit\ benefit\ for\ new\ staff|minuet\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ minuet\ credit\ benefit|includes\ generous\ minuet\ credit\ benefit|minuet\ credit\ benefit\ for\ new\ employees|minuet\ credit\ benefits\ for\ new\ employees|minuet\ credit\ benefit\ for\ all|minuet\ credit\ benefits\ for\ all|minuet\ credit\ benefit\ for\ the\ staff|minuet\ credit\ benefits\ for\ the\ staff|minuet\ credit\ benefit\ for\ the\ employees|minuet\ credit\ benefits\ for\ the\ employees|minuet\ credit\ benefit\ for\ people|minuet\ credit\ benefits\ for\ people|minuet\ credit\ benefit\ for\ the\ office|minuet\ credit\ benefits\ for\ the\ office|offers\ minuet\ credit\ benefit|offers\ minuet\ credit\ benefits|minuet\ credit\ benefit\ at\ no\ cost|minuet\ credit\ benefits\ at\ no\ cost|minuet\ credit\ benefit\ annually|minuet\ credit\ benefits\ annually|minuet\ credit\ benefit\ yearly|minuet\ credit\ benefits\ yearly|minuet\ credit\ benefit\ for\ staff\ members|minuet\ credit\ benefits\ for\ staff\ members|minuet\ credit\ benefit\ of\ \$75|minuet\ credit\ benefit\ of\ \$150|minuet\ credit\ benefit\ of\ \$1000|yearly\ minuet\ credit\ benefit|yearly\ minuet\ credit\ benefits|we\ offer\ a\ minuet\ credit\ benefit|we\ offer\ minuet\ credit\ benefit|minuet\ credit\ benefit\ applies|minuet\ credit\ benefits\ apply|minuet\ credit\ benefit\ eligibility|minuet\ credit\ benefits\ eligibility|minuet\ credit\ benefit\ for\ freelancers|minuet\ credit\ benefits\ for\ freelancers|minuet\ credit\ benefit\ for\ gig\ workers|minuet\ credit\ benefit\ for\ shift\ workers|minuet\ credit\ benefit\ for\ night\ staff|minuet\ credit\ benefit\ for\ weekend\ staff|minuet\ credit\ benefit\ for\ hourly\ staff|minuet\ credit\ benefit\ for\ managers|minuet\ credit\ benefit\ for\ directors|minuet\ credit\ benefit\ for\ drivers|minuet\ credit\ benefit\ for\ nurses|minuet\ credit\ benefit\ for\ trainees|minuet\ credit\ benefit\ for\ part\-time\ workers|minuet\ credit\ benefits\ for\ part\-time\ workers|minuet\ credit\ benefit\ for\ full\-time\ workers|minuet\ credit\ benefits\ for\ full\-time\ workers|minuet\ credit\ benefit\ for\ our\ contractors|minuet\ credit\ benefits\ for\ our\ contractors|minuet\ credit\ benefit\ of\ \$250|minuet\ credit\ benefit\ of\ \$300|minuet\ credit\ benefit\ worth\ \$100|minuet\ credit\ benefit\ worth\ \$500|minuet\ credit\ benefit\ up\ to\ \$100|minuet\ credit\ benefits\ up\ to\ \$100|minuet\ credit\ benefit\ \(monthly\)|minuet\ credit\ benefits\ \(monthly\)|minuet\ credit\ benefit\ \(remote\)|minuet\ credit\ benefit\ \(for\ employees\)|minuet\ credit\ benefit\ subsidy|minuet\ credit\ benefit\ discount|minuet\ credit\ benefit\ voucher|subsidized\ minuet\ credit\ benefit|subsidized\ minuet\ credit\ benefits|company\ minuet\ credit\ benefit|company\ minuet\ credit\ benefits|minuet\ credit\ benefit\ –\ program|minuet\ credit\ benefit\ –\ included|minuet\ credit\ benefit!!|minuet\ credit\ benefits!!|minuet\ credit\ benefit!\?|minuet\ credit\ benefit\ for\ students|minuet\ credit\ benefits\ for\ students|minuet\ credit\ benefit\ for\ learners|minuet\ credit\ benefits\ for\ learners|minuet\ credit\ benefit\ for\ pupils|minuet\ credit\ benefit\ for\ teachers|minuet\ credit\ benefit\ for\ parents|minuet\ credit\ benefit\ for\ graduates|minuet\ credit\ benefit\ for\ alumni|minuet\ credit\ benefit\ for\ a\ student|student\ minuet\ credit\ benefit|student\ minuet\ credit\ benefits|minuet\ credit\ benefit\ credit|minuet\ credit\ benefits\ credit|minuet\ credit\ benefit\ credits|minuet\ credit\ benefit\ worth\ \$250|minuet\ credit\ benefits\ worth\ \$250|minuet\ credit\ benefit\ worth\ \$50|minuet\ credit\ benefit\ worth\ \$200|minuet\ credit\ benefit\ worth\ \$75|minuet\ credit\ benefit\ worth\ \$150|minuet\ credit\ benefit\ of\ \$500|minuet\ credit\ benefits\ of\ \$500|minuet\ credit\ benefit\ up\ to\ \$250|minuet\ credit\ benefits\ up\ to\ \$250|minuet\ credit\ benefit\ allowance|minuet\ credit\ benefits\ allowance|minuet\ credit\ benefit\ cashback|minuet\ credit\ benefit\ rebate|minuet\ credit\ benefit\ refund|minuet\ credit\ benefit\-programs|minuet\ credit\ benefits\-programs|minuet\ credit\ benefit\-plans|minuet\ credit\ benefit\-packages|minuet\ credit\ benefit–program|minuet\ credit\ benefit–programs|minuet\ credit\ benefit–plan|minuet\ credit\ benefit–plans|minuet\ credit\ benefit–package|minuet\ credit\ benefit–packages|minuet\ credit\ benefits–program|minuet\ credit\ benefits–programs|minuet\ credit\ benefit—program|minuet\ credit\ benefit—programs|minuet\ credit\ benefit—plan|minuet\ credit\ benefit—package|minuet\ credit\ benefit\ \(staff\)|minuet\ credit\ benefits\ \(staff\)|minuet\ credit\ benefit\ \(employees\)|minuet\ credit\ benefit\ \(team\)|minuet\ credit\ benefit\ \(all\ staff\)|minuet\ credit\ benefit\ \(everyone\)|minuet\ credit\ benefit\ \(for\ staff\)|no\ minuet\ credit\ benefit|no\ minuet\ credit\ benefits|minuet\ credit\ benefit\ policy|minuet\ credit\ benefits\ policy|minuet\ credit\ benefit\ policies|minuet\ credit\ benefits–plan|minuet\ credit\ benefits–plans|minuet\ credit\ benefits–package|minuet\ credit\ benefits–packages|minuet\ credit\ benefits—program|minuet\ credit\ benefits—programs|minuet\ credit\ benefits—plan|minuet\ credit\ benefits—plans|minuet\ credit\ benefits—package|minuet\ credit\ benefits—packages|minuet\ credit\ benefit—plans|minuet\ credit\ benefit—packages|minuet\ credit\ benefit\-perk|minuet\ credit\ benefit\-perks|minuet\ credit\ benefits\-perk|minuet\ credit\ benefit\-scheme|minuet\ credit\ benefit\-schemes|minuet\ credit\ benefit\-option|minuet\ credit\ benefit\-options|minuet\ credit\ benefit\-policy|minuet\ credit\ benefit\-policies|minuet\ credit\ benefit\-entitlement|minuet\ credit\ benefit\-reimbursement|minuet\ credit\ benefit\-stipend|minuet\ credit\ benefit\-allowance|a\ minuet\ credit\ benefit\ plan|a\ minuet\ credit\ benefit\ plans|a\ minuet\ credit\ benefit\ package|a\ minuet\ credit\ benefit\ packages|a\ minuet\ credit\ benefits\ plan|a\ minuet\ credit\ benefits\ package|a\ minuet\ credit\ benefit\ perk|a\ minuet\ credit\ benefit\ scheme|a\ minuet\ credit\ benefit\ policy|the\ minuet\ credit\ benefit\ plan|the\ minuet\ credit\ benefit\ package|the\ minuet\ credit\ benefits\ plan|the\ minuet\ credit\ benefits\ package|the\ minuet\ credit\ benefit\ perk|the\ minuet\ credit\ benefit\ scheme|minuet\ credit\ benefit\ today|minuet\ credit\ benefits\ today|minuet\ credit\ benefit\ now|minuet\ credit\ benefits\ now|minuet\ credit\ benefit\ plan\ today|minuet\ credit\ benefit\ program\ today|minuet\ credit\ benefit\ of\ \$400|minuet\ credit\ benefits\ of\ \$400|minuet\ credit\ benefit\ worth\ \$400|minuet\ credit\ benefits\ worth\ \$400|minuet\ credit\ benefit\ up\ to\ \$400|minuet\ credit\ benefits\ up\ to\ \$400|minuet\ credit\ benefit\ of\ \$600|minuet\ credit\ benefits\ of\ \$600|minuet\ credit\ benefit\ worth\ \$600|minuet\ credit\ benefits\ worth\ \$600|minuet\ credit\ benefit\ up\ to\ \$600|minuet\ credit\ benefits\ up\ to\ \$600|minuet\ credit\ benefit\ of\ \$800|minuet\ credit\ benefits\ of\ \$800|minuet\ credit\ benefit\ worth\ \$800|minuet\ credit\ benefits\ worth\ \$800|minuet\ credit\ benefit\ up\ to\ \$800|minuet\ credit\ benefits\ up\ to\ \$800|minuet\ credit\ benefit\ for\ dads|minuet\ credit\ benefits\ for\ dads|minuet\ credit\ benefit\ for\ fathers|minuet\ credit\ benefits\ for\ fathers|minuet\ credit\ benefits\ for\ parents|minuet\ credit\ benefit\ for\ crew|minuet\ credit\ benefits\ for\ crew|minuet\ credit\ benefit\ for\ aides|minuet\ credit\ benefits\ for\ aides|minuet\ credit\ benefit\ for\ temps|minuet\ credit\ benefits\ for\ temps|minuet\ credit\ benefit\ for\ helpers|minuet\ credit\ benefits\ for\ helpers|minuet\ credit\ benefit\ for\ apprentices|minuet\ credit\ benefits\ for\ apprentices|minuet\ credit\ benefit\ for\ applicants|minuet\ credit\ benefits\ for\ applicants|minuet\ credit\ benefit\ for\ candidates|minuet\ credit\ benefits\ for\ candidates|minuet\ credit\ benefit\ for\ executives|minuet\ credit\ benefits\ for\ executives|minuet\ credit\ benefit\ bonus|minuet\ credit\ benefits\ bonus|minuet\ credit\ benefit\ grant|minuet\ credit\ benefits\ grant|minuet\ credit\ benefit\ points|minuet\ credit\ benefits\ points|minuet\ credit\ benefit\ reward|minuet\ credit\ benefits\ reward|minuet\ credit\ benefit\ coverage|minuet\ credit\ benefits\ coverage|minuet\ credit\ benefit\ fund|minuet\ credit\ benefits\ fund|minuet\ credit\ benefit\ support|minuet\ credit\ benefits\ support|additional\ minuet\ credit\ benefit|additional\ minuet\ credit\ benefits|extra\ minuet\ credit\ benefit|extra\ minuet\ credit\ benefits|minuet\ credit\ benefit\ \$400|minuet\ credit\ benefits\ \$400|minuet\ credit\ benefit\ \$600|minuet\ credit\ benefits\ \$600|minuet\ credit\ benefit\ \$800|minuet\ credit\ benefits\ \$800|minuet\ credit\ benefit\ \$900|minuet\ credit\ benefits\ \$900|minuet\ credit\ benefit\ of\ \$900|minuet\ credit\ benefits\ of\ \$900|minuet\ credit\ benefit\ worth\ \$900|minuet\ credit\ benefits\ worth\ \$900|minuet\ credit\ benefit\ up\ to\ \$900|minuet\ credit\ benefits\ up\ to\ \$900|minuet\ credit\ benefit\ for\ moms|minuet\ credit\ benefits\ for\ moms|minuet\ credit\ benefit\ for\ mothers|minuet\ credit\ benefits\ for\ mothers|minuet\ credit\ benefit\ for\ kids|minuet\ credit\ benefits\ for\ kids|minuet\ credit\ benefit\ for\ children|minuet\ credit\ benefits\ for\ children|minuet\ credit\ benefit\ for\ seniors|minuet\ credit\ benefits\ for\ seniors|minuet\ credit\ benefit\ for\ retirees|minuet\ credit\ benefits\ for\ retirees|minuet\ credit\ benefit\ for\ veterans|minuet\ credit\ benefits\ for\ veterans|minuet\ credit\ benefit\ for\ spouses|minuet\ credit\ benefits\ for\ spouses|minuet\ credit\ benefit\ for\ partners|minuet\ credit\ benefits\ for\ partners|minuet\ credit\ benefit\ for\ families|minuet\ credit\ benefits\ for\ families|minuet\ credit\ benefit\ for\ dependents|minuet\ credit\ benefits\ for\ dependents|minuet\ credit\ benefit\ card|minuet\ credit\ benefits\ card|minuet\ credit\ benefit\ pass|minuet\ credit\ benefits\ pass|minuet\ credit\ benefit\ access|minuet\ credit\ benefits\ access|minuet\ credit\ benefit\ entry|minuet\ credit\ benefits\ entry|minuet\ credit\ benefit\ \$1000|minuet\ credit\ benefits\ \$1000|minuet\ credit\ benefit\ worth\ \$1000|minuet\ credit\ benefits\ worth\ \$1000|minuet\ credit\ benefit\ up\ to\ \$1000|minuet\ credit\ benefits\ up\ to\ \$1000|minuet\ credit\ benefit\ \$125|minuet\ credit\ benefits\ \$125|minuet\ credit\ benefit\ \$175|minuet\ credit\ benefits\ \$175|minuet\ credit\ benefit\ for\ grandparents|minuet\ credit\ benefits\ for\ grandparents|minuet\ credit\ benefit\ for\ toddlers|minuet\ credit\ benefits\ for\ toddlers|minuet\ credit\ benefit\ for\ infants|minuet\ credit\ benefits\ for\ infants|minuet\ credit\ benefit\ for\ babies|minuet\ credit\ benefits\ for\ babies|minuet\ credit\ benefit\ for\ teens|minuet\ credit\ benefits\ for\ teens|minuet\ credit\ benefit\ for\ teenagers|minuet\ credit\ benefits\ for\ teenagers|minuet\ credit\ benefit\ for\ adults|minuet\ credit\ benefits\ for\ adults|minuet\ credit\ benefit\ for\ women|minuet\ credit\ benefits\ for\ women|minuet\ credit\ benefit\ for\ men|minuet\ credit\ benefits\ for\ men|minuet\ credit\ benefit\ for\ girls|minuet\ credit\ benefits\ for\ girls|minuet\ credit\ benefit\ for\ boys|minuet\ credit\ benefits\ for\ boys|minuet\ credit\ benefit\ ticket|minuet\ credit\ benefits\ ticket|minuet\ credit\ benefits\ voucher|minuet\ credit\ benefit\ membership|minuet\ credit\ benefits\ membership|minuet\ credit\ benefit\ subscription|minuet\ credit\ benefits\ subscription|minuet\ credit\ benefit\ \$1500|minuet\ credit\ benefits\ \$1500|minuet\ credit\ benefit\ worth\ \$1500|minuet\ credit\ benefits\ worth\ \$1500|minuet\ credit\ benefit\ up\ to\ \$1500|minuet\ credit\ benefits\ up\ to\ \$1500|minuet\ credit\ benefit\ \$225|minuet\ credit\ benefits\ \$225|minuet\ credit\ benefit\ \$275|minuet\ credit\ benefits\ \$275|minuet\ credit\ benefit\ is\ included|minuet\ credit\ benefits\ are\ included|minuet\ credit\ benefit\ is\ provided|minuet\ credit\ benefits\ are\ provided|minuet\ credit\ benefit\ \-\ included|minuet\ credit\ benefits\ \-\ included|minuet\ credit\ benefit\ \-\ provided|minuet\ credit\ benefits\ \-\ provided|a\ monthly\ minuet\ credit\ benefit|a\ monthly\ minuet\ credit\ benefits|the\ monthly\ minuet\ credit\ benefit|minuet\ credit\ benefit\ per\ month|minuet\ credit\ benefits\ per\ month|minuet\ credit\ benefit\ per\ year|minuet\ credit\ benefits\ per\ year|minuet\ credit\ benefit\ \(worth\ \$100\)|minuet\ credit\ benefits\ \(worth\ \$100\)|minuet\ credit\ benefit\ \&\ more|minuet\ credit\ benefits\ \&\ more|minuet\ credit\ benefit\ from\ day\ one|minuet\ credit\ benefits\ from\ day\ one|minuet\ credit\ benefit\ for\ every\ employee|minuet\ credit\ benefits\ for\ every\ employee|minuet\ credit\ benefit\ for\ each\ employee|minuet\ credit\ benefits\ for\ each\ employee|minuet\ credit\ benefit\ for\ every\ worker|minuet\ credit\ benefits\ for\ every\ worker|minuet\ credit\ benefit\ for\ each\ worker|minuet\ credit\ benefits\ for\ each\ worker|minuet\ credit\ benefit\ for\ employee|minuet\ credit\ benefits\ for\ employee|minuet\ credit\ benefit\ for\ worker|minuet\ credit\ benefits\ for\ worker|minuet\ credit\ benefit\ for\ all\ the\ staff|minuet\ credit\ benefits\ for\ all\ the\ staff|minuet\ credit\ benefit\ for\ all\ the\ employees|minuet\ credit\ benefits\ for\ all\ the\ employees|minuet\ credit\ benefit\ perks|minuet\ credit\ benefits\ perks|minuet\ credit\ benefit\ weekly|minuet\ credit\ benefits\ weekly|minuet\ credit\ benefit\ \$700|minuet\ credit\ benefits\ \$700|minuet\ credit\ benefit\ \$500|minuet\ credit\ benefits\ \$500|minuet\ credit\ benefit\ worth\ \$950|minuet\ credit\ benefits\ worth\ \$950|minuet\ credit\ benefit\ worth\ \$700|minuet\ credit\ benefits\ worth\ \$700|minuet\ credit\ benefit\ up\ to\ \$700|minuet\ credit\ benefits\ up\ to\ \$700|minuet\ credit\ benefit\ for\ sons|minuet\ credit\ benefits\ for\ sons|minuet\ credit\ benefit\ for\ daughters|minuet\ credit\ benefits\ for\ daughters|minuet\ credit\ benefit\ for\ siblings|minuet\ credit\ benefits\ for\ siblings|minuet\ credit\ benefit\ for\ brothers|minuet\ credit\ benefits\ for\ brothers|minuet\ credit\ benefit\ for\ sisters|minuet\ credit\ benefits\ for\ sisters|minuet\ credit\ benefit\ for\ husbands|minuet\ credit\ benefits\ for\ husbands|minuet\ credit\ benefit\ for\ wives|minuet\ credit\ benefits\ for\ wives|minuet\ credit\ benefit\ for\ grandchildren|minuet\ credit\ benefits\ for\ grandchildren|minuet\ credit\ benefit\ for\ nieces|minuet\ credit\ benefits\ for\ nieces|minuet\ credit\ benefit\ for\ nephews|minuet\ credit\ benefits\ for\ nephews|minuet\ credit\ benefit\ for\ uncles|minuet\ credit\ benefits\ for\ uncles|minuet\ credit\ benefit\ for\ aunts|minuet\ credit\ benefits\ for\ aunts|minuet\ credit\ benefit\ for\ cousins|minuet\ credit\ benefits\ for\ cousins|minuet\ credit\ benefit\ wallet|minuet\ credit\ benefits\ wallet|minuet\ credit\ benefit\ gift|minuet\ credit\ benefits\ gift|minuet\ credit\ benefit\ coupon|minuet\ credit\ benefits\ coupon|minuet\ credit\ benefit\ deal|minuet\ credit\ benefits\ deal|minuet\ credit\ benefit\ credit\ card|minuet\ credit\ benefits\ credit\ card|minuet\ credit\ benefit\ gift\ card|minuet\ credit\ benefits\ gift\ card|minuet\ credit\ benefit\ \$2000|minuet\ credit\ benefits\ \$2000|minuet\ credit\ benefit\ worth\ \$2000|minuet\ credit\ benefits\ worth\ \$2000|minuet\ credit\ benefit\ up\ to\ \$2000|minuet\ credit\ benefits\ up\ to\ \$2000|minuet\ credit\ benefit\ \$325|minuet\ credit\ benefits\ \$325|minuet\ credit\ benefit\ \$375|minuet\ credit\ benefits\ \$375|minuet\ credit\ benefit…|minuet\ credit\ benefits…|minuet\ credit\ benefit\ …|minuet\ credit\ benefits\ …|minuet\ credit\ benefit\-|minuet\ credit\ benefits\-|minuet\ credit\ benefit\ \-|minuet\ credit\ benefits\ \-|minuet\ credit\ benefit–|minuet\ credit\ benefits–|minuet\ credit\ benefit—|minuet\ credit\ benefits—|minuet\ credit\ benefit\ wallet\ for\ employees|minuet\ credit\ benefits\ wallet\ for\ employees|minuet\ credit\ benefit\ wallet\ for\ staff|minuet\ credit\ benefits\ wallet\ for\ staff|minuet\ credit\ benefit\ for\ in\-laws|minuet\ credit\ benefits\ for\ in\-laws|minuet\ credit\ benefit\ for\ stepchildren|minuet\ credit\ benefits\ for\ stepchildren|minuet\ credit\ benefit\ for\ stepkids|minuet\ credit\ benefits\ for\ stepkids|minuet\ credit\ benefit\ for\ foster\ children|minuet\ credit\ benefits\ for\ foster\ children|minuet\ credit\ benefit\ for\ adopted\ children|minuet\ credit\ benefits\ for\ adopted\ children|minuet\ credit\ benefit\ for\ godchildren|minuet\ credit\ benefits\ for\ godchildren|minuet\ credit\ benefit\ for\ grandsons|minuet\ credit\ benefits\ for\ grandsons|minuet\ credit\ benefit\ for\ granddaughters|minuet\ credit\ benefits\ for\ granddaughters|minuet\ credit\ benefit\ for\ great\-grandchildren|minuet\ credit\ benefits\ for\ great\-grandchildren|minuet\ credit\ benefit\ for\ parents\-in\-law|minuet\ credit\ benefits\ for\ parents\-in\-law|minuet\ credit\ benefit\ for\ mothers\-in\-law|minuet\ credit\ benefits\ for\ mothers\-in\-law|minuet\ credit\ benefit\ for\ fathers\-in\-law|minuet\ credit\ benefits\ for\ fathers\-in\-law|minuet\ credit\ benefit\ for\ sisters\-in\-law|minuet\ credit\ benefits\ for\ sisters\-in\-law|minuet\ credit\ benefit\ for\ brothers\-in\-law|minuet\ credit\ benefits\ for\ brothers\-in\-law|minuet\ credit\ benefit\ check|minuet\ credit\ benefits\ check|minuet\ credit\ benefit\ payout|minuet\ credit\ benefits\ payout|minuet\ credit\ benefit\ app|minuet\ credit\ benefits\ app|minuet\ credit\ benefit\ portal|minuet\ credit\ benefits\ portal|minuet\ credit\ benefit\ account|minuet\ credit\ benefits\ account|minuet\ credit\ benefit\ balance|minuet\ credit\ benefits\ balance|minuet\ credit\ benefit\ \$2500|minuet\ credit\ benefits\ \$2500|minuet\ credit\ benefit\ worth\ \$2500|minuet\ credit\ benefits\ worth\ \$2500|minuet\ credit\ benefit\ up\ to\ \$2500|minuet\ credit\ benefits\ up\ to\ \$2500|minuet\ credit\ benefit\ \$100|minuet\ credit\ benefits\ \$100|minuet\ credit\ benefit\ \$425|minuet\ credit\ benefits\ \$425|minuet\ credit\ benefit\ \$475|minuet\ credit\ benefits\ \$475|minuet\ credit\ benefit\ each\ month|minuet\ credit\ benefits\ each\ month|minuet\ credit\ benefit\ every\ month|minuet\ credit\ benefits\ every\ month|minuet\ credit\ benefit\ each\ year|minuet\ credit\ benefits\ each\ year|minuet\ credit\ benefit\ every\ year|minuet\ credit\ benefits\ every\ year|minuet\ credit\ benefit\ each\ week|minuet\ credit\ benefits\ each\ week|minuet\ credit\ benefit\ every\ week|minuet\ credit\ benefits\ every\ week|minuet\ credit\ benefit\ each\ day|minuet\ credit\ benefits\ each\ day|minuet\ credit\ benefit\ every\ day|minuet\ credit\ benefits\ every\ day|minuet\ credit\ benefit\ per\ week|minuet\ credit\ benefits\ per\ week|minuet\ credit\ benefit\ per\ day|minuet\ credit\ benefits\ per\ day|minuet\ credit\ benefit;|minuet\ credit\ benefits;|minuet\ credit\ benefit,|minuet\ credit\ benefits,|minuet\ credit\ benefit\ check\ for\ employees|minuet\ credit\ benefits\ check\ for\ employees|minuet\ credit\ benefit\ account\ for\ staff|minuet\ credit\ benefits\ account\ for\ staff|free\ minuet\ credit\ benefits\ for\ all\ staff|free\ minuet\ credit\ benefit\ for\ all\ employees|free\ minuet\ credit\ benefits\ for\ all\ employees|free\ minuet\ credit\ benefits\ for\ team|free\ minuet\ credit\ benefit\ for\ volunteers|free\ minuet\ credit\ benefits\ for\ volunteers|free\ minuet\ credit\ benefit\ for\ workers|free\ minuet\ credit\ benefits\ for\ workers|free\ minuet\ credit\ benefit\ for\ everyone|free\ minuet\ credit\ benefits\ for\ everyone|free\ minuet\ credit\ benefit\ for\ team\ members|free\ minuet\ credit\ benefits\ for\ team\ members|free\ minuet\ credit\ benefit\ for\ colleagues|free\ minuet\ credit\ benefits\ for\ colleagues|includes\ minuet\ credit\ benefit\ for\ staff|includes\ minuet\ credit\ benefits\ for\ staff|includes\ minuet\ credit\ benefit\ for\ employees|includes\ minuet\ credit\ benefits\ for\ employees|includes\ minuet\ credit\ benefit\ for\ all\ staff|includes\ minuet\ credit\ benefits\ for\ all\ staff|includes\ minuet\ credit\ benefit\ for\ all\ employees|includes\ minuet\ credit\ benefits\ for\ all\ employees|includes\ minuet\ credit\ benefit\ for\ team|includes\ minuet\ credit\ benefits\ for\ team|includes\ minuet\ credit\ benefit\ for\ volunteers|includes\ minuet\ credit\ benefits\ for\ volunteers|includes\ minuet\ credit\ benefit\ for\ workers|includes\ minuet\ credit\ benefits\ for\ workers|includes\ minuet\ credit\ benefit\ for\ everyone|includes\ minuet\ credit\ benefits\ for\ everyone|includes\ minuet\ credit\ benefit\ for\ team\ members|includes\ minuet\ credit\ benefits\ for\ team\ members|includes\ minuet\ credit\ benefit\ for\ colleagues|includes\ minuet\ credit\ benefits\ for\ colleagues|with\ minuet\ credit\ benefit\ for\ staff|with\ minuet\ credit\ benefits\ for\ staff|with\ minuet\ credit\ benefit\ for\ employees|with\ minuet\ credit\ benefits\ for\ employees|with\ minuet\ credit\ benefit\ for\ all\ staff|with\ minuet\ credit\ benefits\ for\ all\ staff|with\ minuet\ credit\ benefit\ for\ all\ employees|with\ minuet\ credit\ benefits\ for\ all\ employees|with\ minuet\ credit\ benefit\ for\ team|with\ minuet\ credit\ benefits\ for\ team|with\ minuet\ credit\ benefit\ for\ volunteers|with\ minuet\ credit\ benefits\ for\ volunteers|with\ minuet\ credit\ benefit\ for\ workers|with\ minuet\ credit\ benefits\ for\ workers|with\ minuet\ credit\ benefit\ for\ everyone|with\ minuet\ credit\ benefits\ for\ everyone|with\ minuet\ credit\ benefit\ for\ team\ members|with\ minuet\ credit\ benefits\ for\ team\ members|with\ minuet\ credit\ benefit\ for\ colleagues|with\ minuet\ credit\ benefits\ for\ colleagues|our\ minuet\ credit\ benefits\ for\ employees|our\ minuet\ credit\ benefit\ for\ all\ staff|our\ minuet\ credit\ benefits\ for\ all\ staff|our\ minuet\ credit\ benefit\ for\ all\ employees|our\ minuet\ credit\ benefits\ for\ all\ employees|our\ minuet\ credit\ benefits\ for\ team|our\ minuet\ credit\ benefit\ for\ volunteers|our\ minuet\ credit\ benefits\ for\ volunteers|our\ minuet\ credit\ benefit\ for\ workers|our\ minuet\ credit\ benefits\ for\ workers|our\ minuet\ credit\ benefit\ for\ everyone|our\ minuet\ credit\ benefits\ for\ everyone|our\ minuet\ credit\ benefit\ for\ team\ members|our\ minuet\ credit\ benefits\ for\ team\ members|our\ minuet\ credit\ benefit\ for\ colleagues|our\ minuet\ credit\ benefits\ for\ colleagues|your\ minuet\ credit\ benefits\ for\ staff|your\ minuet\ credit\ benefit\ for\ employees|your\ minuet\ credit\ benefits\ for\ employees|your\ minuet\ credit\ benefit\ for\ all\ staff|your\ minuet\ credit\ benefits\ for\ all\ staff|your\ minuet\ credit\ benefit\ for\ all\ employees|your\ minuet\ credit\ benefits\ for\ all\ employees|your\ minuet\ credit\ benefit\ for\ team|your\ minuet\ credit\ benefits\ for\ team|your\ minuet\ credit\ benefit\ for\ volunteers|your\ minuet\ credit\ benefits\ for\ volunteers|your\ minuet\ credit\ benefit\ for\ workers|your\ minuet\ credit\ benefits\ for\ workers|your\ minuet\ credit\ benefit\ for\ everyone|your\ minuet\ credit\ benefits\ for\ everyone|your\ minuet\ credit\ benefit\ for\ team\ members|your\ minuet\ credit\ benefits\ for\ team\ members|your\ minuet\ credit\ benefit\ for\ colleagues|your\ minuet\ credit\ benefits\ for\ colleagues|minuet\ credit\ benefit\ for\ widows|minuet\ credit\ benefits\ for\ widows|minuet\ credit\ benefit\ for\ widowers|minuet\ credit\ benefits\ for\ widowers|minuet\ credit\ benefit\ for\ orphans|minuet\ credit\ benefits\ for\ orphans|minuet\ credit\ benefit\ for\ foster\ parents|minuet\ credit\ benefits\ for\ foster\ parents|minuet\ credit\ benefit\ for\ single\ parents|minuet\ credit\ benefits\ for\ single\ parents|minuet\ credit\ benefit\ for\ new\ parents|minuet\ credit\ benefits\ for\ new\ parents|minuet\ credit\ benefit\ for\ expecting\ mothers|minuet\ credit\ benefits\ for\ expecting\ mothers|minuet\ credit\ benefit\ for\ pregnant\ women|minuet\ credit\ benefits\ for\ pregnant\ women|minuet\ credit\ benefit\ helpline|minuet\ credit\ benefits\ helpline|minuet\ credit\ benefit\ hotline|minuet\ credit\ benefits\ hotline|minuet\ credit\ benefit\ center|minuet\ credit\ benefits\ center|minuet\ credit\ benefit\ centre|minuet\ credit\ benefits\ centre|minuet\ credit\ benefit\ office|minuet\ credit\ benefits\ office|minuet\ credit\ benefit\ desk|minuet\ credit\ benefits\ desk|minuet\ credit\ benefit\ line|minuet\ credit\ benefits\ line|minuet\ credit\ benefit\ \$3000|minuet\ credit\ benefits\ \$3000|minuet\ credit\ benefit\ worth\ \$3000|minuet\ credit\ benefits\ worth\ \$3000|minuet\ credit\ benefit\ up\ to\ \$3000|minuet\ credit\ benefits\ up\ to\ \$3000|minuet\ credit\ benefit\ \$525|minuet\ credit\ benefits\ \$525|minuet\ credit\ benefit\ \$575|minuet\ credit\ benefits\ \$575|minuet\ credit\ benefit\ twice\ a\ month|minuet\ credit\ benefits\ twice\ a\ month|minuet\ credit\ benefit\ twice\ a\ year|minuet\ credit\ benefits\ twice\ a\ year|minuet\ credit\ benefit\ once\ a\ month|minuet\ credit\ benefits\ once\ a\ month|minuet\ credit\ benefit\ once\ a\ year|minuet\ credit\ benefits\ once\ a\ year|minuet\ credit\ benefit\.\.|minuet\ credit\ benefits\.\.|free\ minuet\-credit\ benefit|free\ minuet\-credit\ benefits|includes\ minuet\-credit\ benefit|includes\ minuet\-credit\ benefits|with\ minuet\-credit\ benefit|with\ minuet\-credit\ benefits|our\ minuet\-credit\ benefit|our\ minuet\-credit\ benefits|your\ minuet\-credit\ benefit|your\ minuet\-credit\ benefits|a\ minuet\-credit\ benefits|the\ minuet\-credit\ benefit|monthly\ minuet\-credit\ benefit|monthly\ minuet\-credit\ benefits|annual\ minuet\-credit\ benefit|annual\ minuet\-credit\ benefits|generous\ minuet\-credit\ benefit|generous\ minuet\-credit\ benefits|paid\ minuet\-credit\ benefit|paid\ minuet\-credit\ benefits|minuet\-credit\ benefits\ for\ employees|minuet\-credit\ benefits\ for\ all\ staff|minuet\-credit\ benefits\ for\ all\ employees|minuet\-credit\ benefits\ for\ team|minuet\-credit\ benefit\ for\ volunteers|minuet\-credit\ benefits\ for\ volunteers|minuet\-credit\ benefit\ for\ workers|minuet\-credit\ benefits\ for\ workers|minuet\-credit\ benefit\ for\ everyone|minuet\-credit\ benefits\ for\ everyone|minuet\-credit\ benefit\ for\ team\ members|minuet\-credit\ benefits\ for\ team\ members|minuet\-credit\ benefit\ for\ colleagues|minuet\-credit\ benefits\ for\ colleagues|minuet\-credit\ benefit\ for\ contractors|minuet\-credit\ benefits\ for\ contractors|minuet\-credit\ benefit\ for\ interns|minuet\-credit\ benefits\ for\ interns|minuet\-credit\ benefit\ package|minuet\-credit\ benefits\ package|minuet\-credit\ benefit\ scheme|minuet\-credit\ benefits\ scheme|minuet\-credit\ benefit\ policy|minuet\-credit\ benefits\ policy|minuet\-credit\ benefit\ perk|minuet\-credit\ benefits\ perk|minuet\-credit\ benefit\ options|minuet\-credit\ benefits\ options|minuet\ credit\ benefit\ \$3500|minuet\ credit\ benefits\ \$3500|minuet\ credit\ benefit\ worth\ \$3500|minuet\ credit\ benefits\ worth\ \$3500|minuet\ credit\ benefit\ up\ to\ \$3500|minuet\ credit\ benefits\ up\ to\ \$3500|minuet\ credit\ benefit\ \$625|minuet\ credit\ benefits\ \$625|minuet\ credit\ benefit\ \$675|minuet\ credit\ benefits\ \$675|minuet\ credit\ benefit\ for\ stepparents|minuet\ credit\ benefits\ for\ stepparents|minuet\ credit\ benefit\ for\ stepmothers|minuet\ credit\ benefits\ for\ stepmothers|minuet\ credit\ benefit\ for\ stepfathers|minuet\ credit\ benefits\ for\ stepfathers|minuet\ credit\ benefit\ for\ godparents|minuet\ credit\ benefits\ for\ godparents|minuet\ credit\ benefit\ for\ godmothers|minuet\ credit\ benefits\ for\ godmothers|minuet\ credit\ benefit\ for\ godfathers|minuet\ credit\ benefits\ for\ godfathers|minuet\ credit\ benefit\ for\ boyfriends|minuet\ credit\ benefits\ for\ boyfriends|minuet\ credit\ benefit\ for\ girlfriends|minuet\ credit\ benefits\ for\ girlfriends|minuet\ credit\ benefit\ marketplace|minuet\ credit\ benefits\ marketplace|minuet\ credit\ benefit\ store|minuet\ credit\ benefits\ store|minuet\ credit\ benefit\ shop|minuet\ credit\ benefits\ shop|minuet\ credit\ benefit\ catalog|minuet\ credit\ benefits\ catalog|minuet\ credit\ benefit\ catalogue|minuet\ credit\ benefits\ catalogue|minuet\ credit\ benefit\ directory|minuet\ credit\ benefits\ directory|minuet\ credit\ benefit\ guide|minuet\ credit\ benefits\ guide|minuet\ credit\ benefit\ handbook|minuet\ credit\ benefits\ handbook|minuet\ credit\ benefit\ every\ other\ month|minuet\ credit\ benefits\ every\ other\ month|minuet\ credit\ benefit\ every\ other\ year|minuet\ credit\ benefits\ every\ other\ year|minuet\ credit\ benefit\ every\ other\ week|minuet\ credit\ benefits\ every\ other\ week|minuet\ credit\ benefit\ twice\ weekly|minuet\ credit\ benefits\ twice\ weekly|minuet\ credit\ benefit\ twice\ monthly|minuet\ credit\ benefits\ twice\ monthly|minuet\ credit\ benefit\ twice\ yearly|minuet\ credit\ benefits\ twice\ yearly|minuet\ credit\ benefit\ once\ weekly|minuet\ credit\ benefits\ once\ weekly|minuet\ credit\ benefits\.\.\.|"minuet\ credit\ benefit"|"minuet\ credit\ benefits"|'minuet\ credit\ benefit'|'minuet\ credit\ benefits'|“minuet\ credit\ benefit”|“minuet\ credit\ benefits”|‘minuet\ credit\ benefit’|‘minuet\ credit\ benefits’|\[minuet\ credit\ benefit\]|\[minuet\ credit\ benefits\]|\{minuet\ credit\ benefit\}|\{minuet\ credit\ benefits\}|«minuet\ credit\ benefit»|«minuet\ credit\ benefits»|\(minuet\ credit\ benefit|\(minuet\ credit\ benefits|\[minuet\ credit\ benefit|\[minuet\ credit\ benefits|minuet​\ credit\ benefit|minuet​\ credit\ benefits|minuet\ credit\ bene​fit|minuet\ credit\ bene​fits|minuet‌\ credit\ benefit|minuet‌\ credit\ benefits|minuet\ credit\ bene‌fit|minuet\ credit\ bene‌fits|minuet‍\ credit\ benefit|minuet‍\ credit\ benefits|minuet\ credit\ bene‍fit|minuet\ credit\ bene‍fits|minuet­\ credit\ benefit|minuet­\ credit\ benefits|minuet\ credit\ bene­fit|minuet\ credit\ bene­fits|minuet⁠\ credit\ benefit|minuet⁠\ credit\ benefits|minuet\ credit\ bene⁠fit|minuet\ credit\ bene⁠fits|minuet﻿\ credit\ benefit|minuet﻿\ credit\ benefits|minuet\ credit\ bene﻿fit|minuet\ credit\ bene﻿fits|minuet\ credit\ benefit\ \&\ perks|minuet\ credit\ benefits\ \&\ perks|minuet\ credit\ benefit\ \+\ perks|minuet\ credit\ benefits\ \+\ perks|minuet\ credit\ benefit\ \&\ benefits|minuet\ credit\ benefits\ \&\ benefits|minuet\ credit\ benefit\ \+\ benefits|minuet\ credit\ benefits\ \+\ benefits|minuet\ credit\ benefit\ \&\ extras|minuet\ credit\ benefits\ \&\ extras|minuet\ credit\ benefit\ \+\ extras|minuet\ credit\ benefits\ \+\ extras|plus\ minuet\ credit\ benefit|plus\ minuet\ credit\ benefits|plus\ minuet\ credit\ benefit\ program|plus\ minuet\ credit\ benefits\ program|also\ minuet\ credit\ benefit|also\ minuet\ credit\ benefits|also\ minuet\ credit\ benefit\ program|also\ minuet\ credit\ benefits\ program|our\ minuet\ credit\ benefit\ scheme|our\ minuet\ credit\ benefits\ scheme|our\ minuet\ credit\ benefit\ perk|our\ minuet\ credit\ benefits\ perk|your\ minuet\ credit\ benefits\ program|your\ minuet\ credit\ benefits\ plan|your\ minuet\ credit\ benefit\ package|your\ minuet\ credit\ benefits\ package|your\ minuet\ credit\ benefit\ scheme|your\ minuet\ credit\ benefits\ scheme|your\ minuet\ credit\ benefit\ perk|your\ minuet\ credit\ benefits\ perk|the\ minuet\ credit\ benefits\ program|the\ minuet\ credit\ benefits\ scheme|the\ minuet\ credit\ benefits\ perk|a\ minuet\ credit\ benefits\ scheme|a\ minuet\ credit\ benefits\ perk|free\ minuet\ credit\ benefit\ package|free\ minuet\ credit\ benefits\ package|free\ minuet\ credit\ benefit\ scheme|free\ minuet\ credit\ benefits\ scheme|free\ minuet\ credit\ benefit\ perk|free\ minuet\ credit\ benefits\ perk|staff\ minuet\ credit\ benefits\ program|staff\ minuet\ credit\ benefit\ plan|staff\ minuet\ credit\ benefits\ plan|staff\ minuet\ credit\ benefit\ package|staff\ minuet\ credit\ benefits\ package|staff\ minuet\ credit\ benefit\ scheme|staff\ minuet\ credit\ benefits\ scheme|staff\ minuet\ credit\ benefit\ perk|staff\ minuet\ credit\ benefits\ perk|employee\ minuet\ credit\ benefits\ plan|employee\ minuet\ credit\ benefit\ package|employee\ minuet\ credit\ benefits\ package|employee\ minuet\ credit\ benefit\ scheme|employee\ minuet\ credit\ benefits\ scheme|employee\ minuet\ credit\ benefit\ perk|employee\ minuet\ credit\ benefits\ perk|monthly\ minuet\ credit\ benefit\ scheme|monthly\ minuet\ credit\ benefits\ scheme|monthly\ minuet\ credit\ benefit\ perk|monthly\ minuet\ credit\ benefits\ perk|annual\ minuet\ credit\ benefits\ program|annual\ minuet\ credit\ benefits\ plan|annual\ minuet\ credit\ benefits\ package|annual\ minuet\ credit\ benefit\ scheme|annual\ minuet\ credit\ benefits\ scheme|annual\ minuet\ credit\ benefit\ perk|annual\ minuet\ credit\ benefits\ perk|generous\ minuet\ credit\ benefits\ plan|generous\ minuet\ credit\ benefits\ package|generous\ minuet\ credit\ benefit\ scheme|generous\ minuet\ credit\ benefits\ scheme|generous\ minuet\ credit\ benefit\ perk|generous\ minuet\ credit\ benefits\ perk|paid\ minuet\ credit\ benefit\ program|paid\ minuet\ credit\ benefits\ program|paid\ minuet\ credit\ benefit\ plan|paid\ minuet\ credit\ benefits\ plan|paid\ minuet\ credit\ benefit\ package|paid\ minuet\ credit\ benefits\ package|paid\ minuet\ credit\ benefit\ scheme|paid\ minuet\ credit\ benefits\ scheme|paid\ minuet\ credit\ benefit\ perk|paid\ minuet\ credit\ benefits\ perk|includes\ minuet\ credit\ benefits\ program|includes\ minuet\ credit\ benefit\ plan|includes\ minuet\ credit\ benefits\ plan|includes\ minuet\ credit\ benefit\ package|includes\ minuet\ credit\ benefits\ package|includes\ minuet\ credit\ benefit\ scheme|includes\ minuet\ credit\ benefits\ scheme|includes\ minuet\ credit\ benefit\ perk|includes\ minuet\ credit\ benefits\ perk|with\ minuet\ credit\ benefit\ program|with\ minuet\ credit\ benefits\ program|with\ minuet\ credit\ benefit\ plan|with\ minuet\ credit\ benefits\ plan|with\ minuet\ credit\ benefit\ package|with\ minuet\ credit\ benefits\ package|with\ minuet\ credit\ benefit\ scheme|with\ minuet\ credit\ benefits\ scheme|with\ minuet\ credit\ benefit\ perk|with\ minuet\ credit\ benefits\ perk|minuet\ credit\ benefit\ for\ fiances|minuet\ credit\ benefits\ for\ fiances|minuet\ credit\ benefit\ for\ fiancees|minuet\ credit\ benefits\ for\ fiancees|minuet\ credit\ benefit\ for\ roommates|minuet\ credit\ benefits\ for\ roommates|minuet\ credit\ benefit\ for\ housemates|minuet\ credit\ benefits\ for\ housemates|minuet\ credit\ benefit\ for\ neighbors|minuet\ credit\ benefits\ for\ neighbors|minuet\ credit\ benefit\ for\ neighbours|minuet\ credit\ benefits\ for\ neighbours|minuet\ credit\ benefit\ for\ guests|minuet\ credit\ benefits\ for\ guests|minuet\ credit\ benefit\ for\ visitors|minuet\ credit\ benefits\ for\ visitors|minuet\ credit\ benefit\ lounge|minuet\ credit\ benefits\ lounge|minuet\ credit\ benefit\ room|minuet\ credit\ benefits\ room|minuet\ credit\ benefit\ space|minuet\ credit\ benefits\ space|minuet\ credit\ benefit\ area|minuet\ credit\ benefits\ area|minuet\ credit\ benefit\ zone|minuet\ credit\ benefits\ zone|minuet\ credit\ benefit\ corner|minuet\ credit\ benefits\ corner|minuet\ credit\ benefit\ hub|minuet\ credit\ benefits\ hub|minuet\ credit\ benefit\ club|minuet\ credit\ benefits\ club|minuet\ credit\ benefit\ \$4000|minuet\ credit\ benefits\ \$4000|minuet\ credit\ benefit\ worth\ \$4000|minuet\ credit\ benefits\ worth\ \$4000|minuet\ credit\ benefit\ up\ to\ \$4000|minuet\ credit\ benefits\ up\ to\ \$4000|minuet\ credit\ benefit\ \$725|minuet\ credit\ benefits\ \$725|minuet\ credit\ benefit\ \$775|minuet\ credit\ benefits\ \$775|minuet\ credit\ benefit\ every\ fortnight|minuet\ credit\ benefits\ every\ fortnight|minuet\ credit\ benefit\ fortnightly|minuet\ credit\ benefits\ fortnightly|minuet\ credit\ benefit\ biweekly|minuet\ credit\ benefits\ biweekly|minuet\ credit\ benefit\ every\ two\ weeks|minuet\ credit\ benefits\ every\ two\ weeks|minuet\ credit\ benefit\ every\ two\ months|minuet\ credit\ benefits\ every\ two\ months|minuet\ credit\ benefit\~|minuet\ credit\ benefits\~|minuet\ credit\ benefit\*|minuet\ credit\ benefits\*|minuet\ credit\ benefit\ for\ landlords|minuet\ credit\ benefits\ for\ landlords|minuet\ credit\ benefit\ for\ landladies|minuet\ credit\ benefits\ for\ landladies|minuet\ credit\ benefit\ for\ tenants|minuet\ credit\ benefits\ for\ tenants|minuet\ credit\ benefit\ for\ renters|minuet\ credit\ benefits\ for\ renters|minuet\ credit\ benefit\ for\ homeowners|minuet\ credit\ benefits\ for\ homeowners|minuet\ credit\ benefit\ for\ residents|minuet\ credit\ benefits\ for\ residents|minuet\ credit\ benefit\ for\ occupants|minuet\ credit\ benefits\ for\ occupants|minuet\ credit\ benefit\ for\ dwellers|minuet\ credit\ benefits\ for\ dwellers|minuet\ credit\ benefit\ for\ lodgers|minuet\ credit\ benefits\ for\ lodgers|minuet\ credit\ benefit\ for\ boarders|minuet\ credit\ benefits\ for\ boarders|minuet\ credit\ benefit\ arena|minuet\ credit\ benefits\ arena|minuet\ credit\ benefit\ stadium|minuet\ credit\ benefits\ stadium|minuet\ credit\ benefit\ venue|minuet\ credit\ benefits\ venue|minuet\ credit\ benefit\ campus|minuet\ credit\ benefits\ campus|minuet\ credit\ benefit\ facility|minuet\ credit\ benefits\ facility|minuet\ credit\ benefit\ complex|minuet\ credit\ benefits\ complex|minuet\ credit\ benefit\ pavilion|minuet\ credit\ benefits\ pavilion|minuet\ credit\ benefit\ terrace|minuet\ credit\ benefits\ terrace|minuet\ credit\ benefit\ balcony|minuet\ credit\ benefits\ balcony|minuet\ credit\ benefit\ deck|minuet\ credit\ benefits\ deck|minuet\ credit\ benefit\ patio|minuet\ credit\ benefits\ patio|minuet\ credit\ benefit\ \$4500|minuet\ credit\ benefits\ \$4500|minuet\ credit\ benefit\ worth\ \$4500|minuet\ credit\ benefits\ worth\ \$4500|minuet\ credit\ benefit\ up\ to\ \$4500|minuet\ credit\ benefits\ up\ to\ \$4500|minuet\ credit\ benefit\ \$825|minuet\ credit\ benefits\ \$825|minuet\ credit\ benefit\ \$875|minuet\ credit\ benefits\ \$875|minuet\ credit\ benefit\ each\ quarter|minuet\ credit\ benefits\ each\ quarter|minuet\ credit\ benefit\ per\ quarter|minuet\ credit\ benefits\ per\ quarter|minuet\ credit\ benefit\ every\ semester|minuet\ credit\ benefits\ every\ semester|minuet\ credit\ benefit\ each\ semester|minuet\ credit\ benefits\ each\ semester|minuet\ credit\ benefit\ per\ semester|minuet\ credit\ benefits\ per\ semester|minuet\ credit\ benefit\ every\ trimester|minuet\ credit\ benefits\ every\ trimester|minuet\ credit\ benefit\^|minuet\ credit\ benefits\^|minuet\ credit\ benefit\#|minuet\ credit\ benefits\#|minuet\ credit\ benefit@|minuet\ credit\ benefits@|•minuet\ credit\ benefit|•minuet\ credit\ benefits|\*\ minuet\ credit\ benefit|\*\ minuet\ credit\ benefits|>\ minuet\ credit\ benefit|>\ minuet\ credit\ benefits|—\ minuet\ credit\ benefit|—\ minuet\ credit\ benefits|–\ minuet\ credit\ benefit|–\ minuet\ credit\ benefits|enjoy\ minuet\ credit\ benefit|enjoy\ minuet\ credit\ benefits|enjoy\ minuet\ credit\ benefit\ program|enjoy\ minuet\ credit\ benefits\ program|get\ minuet\ credit\ benefit|get\ minuet\ credit\ benefits|get\ minuet\ credit\ benefit\ program|get\ minuet\ credit\ benefits\ program|receive\ minuet\ credit\ benefit|receive\ minuet\ credit\ benefits|receive\ minuet\ credit\ benefit\ program|receive\ minuet\ credit\ benefits\ program|offering\ minuet\ credit\ benefit|offering\ minuet\ credit\ benefits|offering\ minuet\ credit\ benefit\ program|offering\ minuet\ credit\ benefits\ program|providing\ minuet\ credit\ benefit|providing\ minuet\ credit\ benefits|providing\ minuet\ credit\ benefit\ program|providing\ minuet\ credit\ benefits\ program|featuring\ minuet\ credit\ benefit|featuring\ minuet\ credit\ benefits|featuring\ minuet\ credit\ benefit\ program|featuring\ minuet\ credit\ benefits\ program|minuet\ credit\ benefit\ \&\ rewards|minuet\ credit\ benefits\ \&\ rewards|minuet\ credit\ benefit\ \+\ rewards|minuet\ credit\ benefits\ \+\ rewards|minuet\ credit\ benefit\ \&\ savings|minuet\ credit\ benefits\ \&\ savings|minuet\ credit\ benefit\ \+\ savings|minuet\ credit\ benefits\ \+\ savings|minuet\ credit\ benefit\ \&\ discounts|minuet\ credit\ benefits\ \&\ discounts|minuet\ credit\ benefit\ \+\ discounts|minuet\ credit\ benefits\ \+\ discounts|‹minuet\ credit\ benefit›|‹minuet\ credit\ benefits›|„minuet\ credit\ benefit“|„minuet\ credit\ benefits“|〈minuet\ credit\ benefit〉|〈minuet\ credit\ benefits〉|​minuet\ credit\ benefit|​minuet\ credit\ benefits|minuet\ credit\ benefit​|minuet\ credit\ benefits​|⁠minuet\ credit\ benefit|⁠minuet\ credit\ benefits|minuet\ credit\ benefit⁠|minuet\ credit\ benefits⁠|﻿minuet\ credit\ benefit|﻿minuet\ credit\ benefits|minuet\ credit\ benefit﻿|minuet\ credit\ benefits﻿|great\ minuet\ credit\ benefit|great\ minuet\ credit\ benefits|great\ minuet\ credit\ benefit\ program|discounted\ minuet\ credit\ benefit|discounted\ minuet\ credit\ benefits|discounted\ minuet\ credit\ benefit\ program|employer\-paid\ minuet\ credit\ benefit|employer\-paid\ minuet\ credit\ benefits|employer\-paid\ minuet\ credit\ benefit\ program|company\-paid\ minuet\ credit\ benefit|company\-paid\ minuet\ credit\ benefits|company\-paid\ minuet\ credit\ benefit\ program|exclusive\ minuet\ credit\ benefit|exclusive\ minuet\ credit\ benefits|exclusive\ minuet\ credit\ benefit\ program|premium\ minuet\ credit\ benefit|premium\ minuet\ credit\ benefits|premium\ minuet\ credit\ benefit\ program|minuet\ credit\ benefit\ after\ probation|minuet\ credit\ benefits\ after\ probation|minuet\ credit\ benefit\ for\ part\-time\ employees|minuet\ credit\ benefits\ for\ part\-time\ employees|minuet\ credit\ benefit\ for\ full\-time\ employees|minuet\ credit\ benefits\ for\ full\-time\ employees|minuet\ credit\ benefit\?\?|minuet\ credit\ benefits\?\?|minuet\ credit\ benefits!\?|minuet\ credit\ benefit\ for\ customers|minuet\ credit\ benefits\ for\ customers|minuet\ credit\ benefit\ for\ clients|minuet\ credit\ benefits\ for\ clients|minuet\ credit\ benefits\ for\ members|minuet\ credit\ benefit\ for\ subscribers|minuet\ credit\ benefits\ for\ subscribers|minuet\ credit\ benefit\ for\ patrons|minuet\ credit\ benefits\ for\ patrons|minuet\ credit\ benefit\ for\ shoppers|minuet\ credit\ benefits\ for\ shoppers|minuet\ credit\ benefit\ for\ buyers|minuet\ credit\ benefits\ for\ buyers|minuet\ credit\ benefit\ for\ users|minuet\ credit\ benefits\ for\ users|minuet\ credit\ benefit\ studio|minuet\ credit\ benefits\ studio|minuet\ credit\ benefit\ gymnasium|minuet\ credit\ benefits\ gymnasium|minuet\ credit\ benefit\ courtyard|minuet\ credit\ benefits\ courtyard|minuet\ credit\ benefit\ garden|minuet\ credit\ benefits\ garden|minuet\ credit\ benefit\ rooftop|minuet\ credit\ benefits\ rooftop|minuet\ credit\ benefit\ clubhouse|minuet\ credit\ benefits\ clubhouse|minuet\ credit\ benefit\ lodge|minuet\ credit\ benefits\ lodge|minuet\ credit\ benefit\ resort|minuet\ credit\ benefits\ resort|minuet\ credit\ benefit\ \$5000|minuet\ credit\ benefits\ \$5000|minuet\ credit\ benefit\ worth\ \$5000|minuet\ credit\ benefits\ worth\ \$5000|minuet\ credit\ benefit\ up\ to\ \$5000|minuet\ credit\ benefits\ up\ to\ \$5000|minuet\ credit\ benefit\ \$925|minuet\ credit\ benefits\ \$925|minuet\ credit\ benefit\ \$975|minuet\ credit\ benefits\ \$975|minuet\ credit\ benefit\ per\ annum|minuet\ credit\ benefits\ per\ annum|minuet\ credit\ benefit\ each\ trimester|minuet\ credit\ benefits\ each\ trimester|minuet\ credit\ benefit\ per\ trimester|minuet\ credit\ benefits\ per\ trimester|minuet\ credit\ benefit\ every\ academic\ year|minuet\ credit\ benefits\ every\ academic\ year|minuet\ credit\ benefit\ each\ academic\ year|minuet\ credit\ benefits\ each\ academic\ year|claim\ minuet\ credit\ benefit|claim\ minuet\ credit\ benefits|redeem\ minuet\ credit\ benefit|redeem\ minuet\ credit\ benefits|unlock\ minuet\ credit\ benefit|unlock\ minuet\ credit\ benefits|access\ minuet\ credit\ benefit|access\ minuet\ credit\ benefits|explore\ minuet\ credit\ benefit|explore\ minuet\ credit\ benefits|discover\ minuet\ credit\ benefit|discover\ minuet\ credit\ benefits|minuet\ credit\ benefit\ \&\ bonuses|minuet\ credit\ benefits\ \&\ bonuses|minuet\ credit\ benefit\ \+\ bonuses|minuet\ credit\ benefits\ \+\ bonuses|minuet\ credit\ benefit\ \&\ offers|minuet\ credit\ benefits\ \&\ offers|minuet\ credit\ benefit\ \+\ offers|minuet\ credit\ benefits\ \+\ offers|minuet\ credit\ benefit\ \&\ deals|minuet\ credit\ benefits\ \&\ deals|minuet\ credit\ benefit\ \+\ deals|minuet\ credit\ benefits\ \+\ deals|《minuet\ credit\ benefit》|《minuet\ credit\ benefits》|「minuet\ credit\ benefit」|「minuet\ credit\ benefits」|【minuet\ credit\ benefit】|【minuet\ credit\ benefits】|minuet\ credit\ benefit%|minuet\ credit\ benefits%|amazing\ minuet\ credit\ benefit|amazing\ minuet\ credit\ benefits|amazing\ minuet\ credit\ benefit\ program|wonderful\ minuet\ credit\ benefit|wonderful\ minuet\ credit\ benefits|wonderful\ minuet\ credit\ benefit\ program|outstanding\ minuet\ credit\ benefit|outstanding\ minuet\ credit\ benefits|outstanding\ minuet\ credit\ benefit\ program|exceptional\ minuet\ credit\ benefit|exceptional\ minuet\ credit\ benefits|exceptional\ minuet\ credit\ benefit\ program|special\ minuet\ credit\ benefit|special\ minuet\ credit\ benefits|special\ minuet\ credit\ benefit\ program|unique\ minuet\ credit\ benefit|unique\ minuet\ credit\ benefits|unique\ minuet\ credit\ benefit\ program|\$200\ minuet\ credit\ benefit|\$200\ minuet\ credit\ benefits|\$500\ minuet\ credit\ benefit|\$500\ minuet\ credit\ benefits|minuet\ credit\ benefit\ up\ to\ \$500|minuet\ credit\ benefits\ up\ to\ \$500|minuet\ credit\ benefit\ on\ fridays|minuet\ credit\ benefits\ on\ fridays|minuet\ credit\ benefit\ on\ weekends|minuet\ credit\ benefits\ on\ weekends|minuet\ credit\ benefit\ every\ friday|minuet\ credit\ benefit\ each\ friday|minuet\ credit\ benefit\ for\ athletes|minuet\ credit\ benefits\ for\ athletes|minuet\ credit\ benefit\ for\ players|minuet\ credit\ benefits\ for\ players|minuet\ credit\ benefit\ for\ coaches|minuet\ credit\ benefits\ for\ coaches|minuet\ credit\ benefit\ for\ referees|minuet\ credit\ benefits\ for\ referees|minuet\ credit\ benefit\ for\ spectators|minuet\ credit\ benefits\ for\ spectators|minuet\ credit\ benefit\ for\ fans|minuet\ credit\ benefits\ for\ fans|minuet\ credit\ benefit\ for\ supporters|minuet\ credit\ benefits\ for\ supporters|minuet\ credit\ benefit\ field|minuet\ credit\ benefits\ field|minuet\ credit\ benefit\ court|minuet\ credit\ benefits\ court|minuet\ credit\ benefit\ pitch|minuet\ credit\ benefits\ pitch|minuet\ credit\ benefit\ rink|minuet\ credit\ benefits\ rink|minuet\ credit\ benefit\ pool|minuet\ credit\ benefits\ pool|minuet\ credit\ benefit\ track|minuet\ credit\ benefits\ track|minuet\ credit\ benefit\ trail|minuet\ credit\ benefits\ trail|minuet\ credit\ benefit\ beach|minuet\ credit\ benefits\ beach|minuet\ credit\ benefit\ \$5500|minuet\ credit\ benefits\ \$5500|minuet\ credit\ benefit\ worth\ \$5500|minuet\ credit\ benefits\ worth\ \$5500|minuet\ credit\ benefit\ up\ to\ \$5500|minuet\ credit\ benefits\ up\ to\ \$5500|minuet\ credit\ benefit\ \$1025|minuet\ credit\ benefits\ \$1025|minuet\ credit\ benefit\ \$1075|minuet\ credit\ benefits\ \$1075|minuet\ credit\ benefit\ each\ season|minuet\ credit\ benefits\ each\ season|minuet\ credit\ benefit\ per\ season|minuet\ credit\ benefits\ per\ season|minuet\ credit\ benefit\ every\ term|minuet\ credit\ benefits\ every\ term|minuet\ credit\ benefit\ each\ term|minuet\ credit\ benefits\ each\ term|minuet\ credit\ benefit\ per\ term|minuet\ credit\ benefits\ per\ term|join\ minuet\ credit\ benefit|join\ minuet\ credit\ benefits|try\ minuet\ credit\ benefit|try\ minuet\ credit\ benefits|book\ minuet\ credit\ benefit|book\ minuet\ credit\ benefits|reserve\ minuet\ credit\ benefit|reserve\ minuet\ credit\ benefits|schedule\ minuet\ credit\ benefit|schedule\ minuet\ credit\ benefits|attend\ minuet\ credit\ benefit|attend\ minuet\ credit\ benefits|minuet\ credit\ benefit\ \&\ prizes|minuet\ credit\ benefits\ \&\ prizes|minuet\ credit\ benefit\ \+\ prizes|minuet\ credit\ benefits\ \+\ prizes|minuet\ credit\ benefit\ \&\ gifts|minuet\ credit\ benefits\ \&\ gifts|minuet\ credit\ benefit\ \+\ gifts|minuet\ credit\ benefits\ \+\ gifts|minuet\ credit\ benefit\ \&\ treats|minuet\ credit\ benefits\ \&\ treats|minuet\ credit\ benefit\ \+\ treats|minuet\ credit\ benefits\ \+\ treats|〔minuet\ credit\ benefit〕|〔minuet\ credit\ benefits〕|『minuet\ credit\ benefit』|『minuet\ credit\ benefits』|minuet\ credit\ benefit_|minuet\ credit\ benefits_|minuet\ credit\ benefit>|minuet\ credit\ benefits>|our\ weekly\ minuet\ credit\ benefit|our\ weekly\ minuet\ credit\ benefits|our\ monthly\ minuet\ credit\ benefit|our\ monthly\ minuet\ credit\ benefits|minuet\ credit\ benefits\ of\ \$75|weekly\ minuet\ credit\ benefits\ package|minuet\ credit\ benefit\ for\ casual\ staff|minuet\ credit\ benefits\ for\ casual\ staff|minuet\ credit\ benefit\ for\ agency\ staff|minuet\ credit\ benefits\ for\ agency\ staff|minuet\ credit\ benefit\ for\ associates|minuet\ credit\ benefits\ for\ associates|minuet\ credit\ benefit\ for\ consultants|minuet\ credit\ benefits\ for\ consultants|minuet\ credit\ benefit\ for\ bar\ staff|minuet\ credit\ benefits\ for\ bar\ staff|minuet\ credit\ benefit\ for\ leadership|minuet\ credit\ benefits\ for\ leadership|minuet\ credit\ benefit\ for\ supervisors|minuet\ credit\ benefits\ for\ supervisors|minuet\ credit\ benefit\ of\ 200\ dollars|minuet\ credit\ benefits\ of\ 200\ dollars|minuet\ credit\ benefit\ for\ employees\ only|minuet\ credit\ benefits\ for\ employees\ only|minuet\ credit\ benefit\ up\ to\ \$50|minuet\ credit\ benefits\ up\ to\ \$50|minuet\ credit\ benefit\ \$50|minuet\ credit\ benefits\ \$50|minuet\ credit\ benefit\ \-\ free|minuet\ credit\ benefits\ \-\ free|minuet\ credit\ benefit\ starting\ now|minuet\ credit\ benefits\ starting\ now|unlimited\ minuet\ credit\ benefit|unlimited\ minuet\ credit\ benefits|unlimited\ minuet\ credit\ benefit\ program|full\ minuet\ credit\ benefit|full\ minuet\ credit\ benefits|full\ minuet\ credit\ benefit\ program|comprehensive\ minuet\ credit\ benefit|comprehensive\ minuet\ credit\ benefits|comprehensive\ minuet\ credit\ benefit\ program|onsite\ minuet\ credit\ benefit|onsite\ minuet\ credit\ benefits|onsite\ minuet\ credit\ benefit\ program|on\-site\ minuet\ credit\ benefit|on\-site\ minuet\ credit\ benefits|on\-site\ minuet\ credit\ benefit\ program|minuet\ credit\ benefit\ programme|minuet\ credit\ benefits\ programme|minuet\ credit\ benefit\ programmes|minuet\ credit\ benefit\ \(annual\)|minuet\ credit\ benefits\ \(annual\)|minuet\ credit\ benefit\ covered|minuet\ credit\ benefits\ covered|minuet\ credit\ benefit\ upon\ joining|minuet\ credit\ benefits\ upon\ joining|minuet\ credit\ benefit\ on\ joining|minuet\ credit\ benefit\ when\ you\ join|minuet\ credit\ benefit\ program:|minuet\ credit\ benefit\ program\?|minuet\ credit\ benefits\ program:|\*\*minuet\ credit\ benefit\ program\*\*|\*minuet\ credit\ benefit\ program\*|minuet\ credit\ benefit\ deals|minuet\ credit\ benefit\ offers|minuet\ credit\ benefits\ deals|minuet\ credit\ benefits\ offers|minuet\ credit\ benefit\ included\?|minuet\ credit\ benefits\ included\?|minuet\ credit\ benefit\ guaranteed|minuet\ credit\ benefits\ guaranteed|minuet\ credit\ benefit\ on\ us|minuet\ credit\ benefits\ on\ us|minuet\ credit\ benefit\ too|minuet\ credit\ benefits\ too|minuet\ credit\ benefit\ in\ pay|minuet\ credit\ benefits\ in\ pay|minuet\ credit\ benefit\ \(level\ 2\)|minuet\ credit\ benefits\ \(level\ 2\)|minuet\ credit\ benefit\ level\ 2|minuet\ credit\ benefits\ level\ 2|minuet\ credit\ benefit\ \(level\ 3\)|minuet\ credit\ benefit\ level\ 3|minuet\ credit\ benefit\ \(optional\)|minuet\ credit\ benefits\ \(optional\)|minuet\ credit\ benefit\ \(voluntary\)|minuet\ credit\ benefits\ \(voluntary\)|minuet\ credit\ benefit\ \(elective\)|minuet\ credit\ benefits\ \(elective\)|minuet\ credit\ benefit\ \(extra\)|minuet\ credit\ benefits\ \(extra\)|minuet\ credit\ benefit\ \(bonus\)|minuet\ credit\ benefits\ \(bonus\)|minuet\ credit\ benefit\ \(additional\)|minuet\ credit\ benefits\ \(additional\)|minuet\ credit\ benefit\ \(available\)|minuet\ credit\ benefits\ \(available\)|minuet\ credit\ benefit\ \(offered\)|minuet\ credit\ benefits\ \(offered\)|minuet\ credit\ benefit\ \(provided\)|minuet\ credit\ benefits\ \(provided\)|minuet\ credit\ benefit\ \(complimentary\)|minuet\ credit\ benefits\ \(complimentary\)|minuet\ credit\ benefit\ \(free\ of\ charge\)|minuet\ credit\ benefits\ \(free\ of\ charge\)|minuet\ credit\ benefit\ \(at\ no\ cost\)|minuet\ credit\ benefits\ \(at\ no\ cost\)|minuet\ credit\ benefit\ \(where\ applicable\)|minuet\ credit\ benefits\ \(where\ applicable\)|minuet\ credit\ benefit\ \(subject\ to\ availability\)|minuet\ credit\ benefits\ \(subject\ to\ availability\)|minuet\ credit\ benefit\ \(terms\ apply\)|minuet\ credit\ benefits\ \(terms\ apply\)|minuet\ credit\ benefit\ optional|minuet\ credit\ benefits\ optional|optional\ minuet\ credit\ benefit|optional\ minuet\ credit\ benefits|minuet\ credit\ optional\ benefit|minuet\ credit\ optional\ benefits|minuet\ credit\ benefit\ as\ an\ extra|minuet\ credit\ benefits\ as\ an\ extra|minuet\ credit\ benefit\ as\ a\ bonus|minuet\ credit\ benefits\ as\ a\ bonus|minuet\ credit\ benefit\ where\ applicable|minuet\ credit\ benefits\ where\ applicable|minuet\ credit\ benefit\ subject\ to\ availability|minuet\ credit\ benefits\ subject\ to\ availability|minuet\ credit\ benefit\ terms\ apply|minuet\ credit\ benefits\ terms\ apply|minuet\ credit\ benefit\ at\ no\ extra\ cost|minuet\ credit\ benefits\ at\ no\ extra\ cost|minuet\ credit\ benefit\ free\ of\ charge|minuet\ credit\ benefits\ free\ of\ charge|minuet\ credit\ benefit\ at\ no\ charge|minuet\ credit\ benefits\ at\ no\ charge|minuet\ credit\ benefit\ as\ part\ of\ compensation|minuet\ credit\ benefits\ as\ part\ of\ compensation|minuet\ credit\ benefit\ available\ now|minuet\ credit\ benefits\ available\ now|minuet\ credit\ benefit\ to\ employees|minuet\ credit\ benefits\ to\ employees|minuet\ credit\ benefit\ offering|minuet\ credit\ benefits\ offering|minuet\ credit\ benefit\ as\ well|minuet\ credit\ benefits\ as\ well|minuet\ credit\ benefit\ daily|minuet\ credit\ benefits\ daily|minuet\ credit\ benefit\ at\ work|minuet\ credit\ benefits\ at\ work|minuet\ credit\ benefit\ on\ site|minuet\ credit\ benefits\ on\ site|minuet\ credit\ benefit\ program\ at\ work|minuet\ credit\ benefit\ program\ on\ site|minuet\ credit\ benefit—included|minuet\ credit\ benefits—included|minuet\ credit\ benefit\ \&\ program|minuet\ credit\ benefits\ \&\ program|minuet\ credit\ benefit\ \(no\ cost\)|minuet\ credit\ benefits\ \(no\ cost\)|minuet\ credit\ benefit\ for\ the\ season|minuet\ credit\ benefits\ for\ the\ season|minuet\ credit\ benefit\ annual|minuet\ credit\ benefits\ annual|eligible\ for\ minuet\ credit\ benefit|eligible\ for\ minuet\ credit\ benefits|minuet\ credit\ benefit\ eligible|minuet\ credit\ benefits\ eligible|free\ minuet\ credit\ benefit\ \(optional\)|free\ minuet\ credit\ benefits\ \(optional\)|minuet\ credit\ benefit\ \(perk\)|minuet\ credit\ benefits\ \(perk\)|minuet\ credit\ benefit\ \(yearly\)|minuet\ credit\ benefits\ \(yearly\)|minuet\ credit\ benefit\ \(seasonal\)|minuet\ credit\ benefits\ \(seasonal\)|minuet\ credit\ benefit\ \(unlimited\)|minuet\ credit\ benefits\ \(unlimited\)|minuet\ credit\ benefit\ \(for\ all\)|minuet\ credit\ benefits\ \(for\ all\)|minuet\ credit\ benefit\ \(season\)|minuet\ credit\ benefits\ \(season\)|minuet\ credit\ benefit\ for\ cousin|minuet\ credit\ benefits\ for\ cousin|minuet\ credit\ benefit\ for\ son|minuet\ credit\ benefits\ for\ son|minuet\ credit\ benefit\ for\ daughter|minuet\ credit\ benefits\ for\ daughter|minuet\ credit\ benefit\ for\ brother|minuet\ credit\ benefits\ for\ brother|minuet\ credit\ benefit\ for\ sister|minuet\ credit\ benefits\ for\ sister|minuet\ credit\ benefit\ for\ husband|minuet\ credit\ benefits\ for\ husband|minuet\ credit\ benefit\ for\ wife|minuet\ credit\ benefits\ for\ wife|minuet\ credit\ benefit\ for\ niece|minuet\ credit\ benefits\ for\ niece|minuet\ credit\ benefit\ for\ nephew|minuet\ credit\ benefits\ for\ nephew|minuet\ credit\ benefit\ for\ uncle|minuet\ credit\ benefits\ for\ uncle|minuet\ credit\ benefit\ for\ aunt|minuet\ credit\ benefits\ for\ aunt|minuet\ credit\ benefit\ for\ grandchild|minuet\ credit\ benefits\ for\ grandchild|minuet\ credit\ benefit\ for\ sibling|minuet\ credit\ benefits\ for\ sibling|minuet\ credit\ benefit\ for\ parent|minuet\ credit\ benefits\ for\ parent|minuet\ credit\ benefit\ for\ mother|minuet\ credit\ benefits\ for\ mother|minuet\ credit\ benefit\ for\ father|minuet\ credit\ benefits\ for\ father|minuet\ credit\ benefit\ for\ child|minuet\ credit\ benefits\ for\ child|minuet\ credit\ benefit\ for\ spouse|minuet\ credit\ benefits\ for\ spouse|minuet\ credit\ benefit\ for\ partner|minuet\ credit\ benefits\ for\ partner|minuet\ credit\ benefit\ for\ dependent|minuet\ credit\ benefits\ for\ dependent|minuet\ credit\ benefit\ for\ retiree|minuet\ credit\ benefits\ for\ retiree|minuet\ credit\ benefit\ for\ veteran|minuet\ credit\ benefits\ for\ veteran|minuet\ credit\ benefit\ for\ senior|minuet\ credit\ benefits\ for\ senior|minuet\ credit\ benefit\ for\ grandparent|minuet\ credit\ benefits\ for\ grandparent|minuet\ credit\ benefit\ for\ toddler|minuet\ credit\ benefits\ for\ toddler|minuet\ credit\ benefit\ for\ infant|minuet\ credit\ benefits\ for\ infant|minuet\ credit\ benefit\ for\ baby|minuet\ credit\ benefits\ for\ baby|minuet\ credit\ benefit\ for\ teen|minuet\ credit\ benefits\ for\ teen|minuet\ credit\ benefit\ for\ teenager|minuet\ credit\ benefits\ for\ teenager|minuet\ credit\ benefit\ for\ adult|minuet\ credit\ benefits\ for\ adult|minuet\ credit\ benefit\ for\ woman|minuet\ credit\ benefits\ for\ woman|minuet\ credit\ benefit\ for\ man|minuet\ credit\ benefits\ for\ man|minuet\ credit\ benefit\ for\ girl|minuet\ credit\ benefits\ for\ girl|minuet\ credit\ benefit\ for\ boy|minuet\ credit\ benefits\ for\ boy|minuet\ credit\ benefit\ for\ your\ family|minuet\ credit\ benefits\ for\ your\ family|minuet\ credit\ benefit\ for\ family|minuet\ credit\ benefits\ for\ family|minuet\ credit\ benefit\ for\ your\ friends|minuet\ credit\ benefits\ for\ your\ friends|minuet\ credit\ benefit\ program\ included|minuet\ credit\ benefits\ program\ included|minuet\ credit\ benefit\ package\ included|minuet\ credit\ benefits\ package\ included|minuet\ credit\ benefit\ plan\ included|minuet\ credit\ benefits\ plan\ included|minuet\ credit\ benefit\ for\ coworkers|minuet\ credit\ benefits\ for\ coworkers|minuet\ credit\ benefit\ for\ co\-workers|minuet\ credit\ benefits\ for\ co\-workers|minuet\ credit\ benefit\ for\ coworker|minuet\ credit\ benefits\ for\ coworker|minuet\ credit\ benefit\ tomorrow|minuet\ credit\ benefits\ tomorrow|minuet\ credit\ benefit\ forever|minuet\ credit\ benefits\ forever|minuet\ credit\ benefit\ plus|minuet\ credit\ benefits\ plus|minuet\ credit\ benefit\ tonight|minuet\ credit\ benefits\ tonight|minuet\ credit\ benefit\ always|minuet\ credit\ benefits\ always|minuet\ credit\ benefit\ gym|minuet\ credit\ benefits\ gym|minuet\ credit\ benefit\ \(gym\)|minuet\ credit\ benefits\ \(gym\)|minuet\ credit\ benefit\ for\ friend|minuet\ credit\ benefits\ for\ friend|minuet\ credit\ benefit\ for\ friends|minuet\ credit\ benefits\ for\ friends|minuet\ credit\ benefit\ for\ grandma|minuet\ credit\ benefits\ for\ grandma|minuet\ credit\ benefit\ for\ grandpa|minuet\ credit\ benefits\ for\ grandpa|minuet\ credit\ benefit\ for\ roommate|minuet\ credit\ benefits\ for\ roommate|minuet\ credit\ benefit\ for\ boyfriend|minuet\ credit\ benefits\ for\ boyfriend|minuet\ credit\ benefit\ for\ girlfriend|minuet\ credit\ benefits\ for\ girlfriend|minuet\ credit\ benefit\ of\ \$650|minuet\ credit\ benefits\ of\ \$650|minuet\ credit\ benefit\ worth\ \$650|minuet\ credit\ benefits\ worth\ \$650|minuet\ credit\ benefit\ up\ to\ \$650|minuet\ credit\ benefits\ up\ to\ \$650|minuet\ credit\ benefit\ \$650|minuet\ credit\ benefits\ \$650|minuet\ credit\ benefit\ of\ \$750|minuet\ credit\ benefits\ of\ \$750|minuet\ credit\ benefit\ worth\ \$750|minuet\ credit\ benefits\ worth\ \$750|minuet\ credit\ benefit\ up\ to\ \$750|minuet\ credit\ benefits\ up\ to\ \$750|minuet\ credit\ benefit\ \$750|minuet\ credit\ benefits\ \$750|minuet\ credit\ benefit\ of\ \$850|minuet\ credit\ benefits\ of\ \$850|minuet\ credit\ benefit\ worth\ \$850|minuet\ credit\ benefits\ worth\ \$850|minuet\ credit\ benefit\ up\ to\ \$850|minuet\ credit\ benefits\ up\ to\ \$850|minuet\ credit\ benefit\ \$850|minuet\ credit\ benefits\ \$850|minuet\ credit\ benefit\ \(pool\)|minuet\ credit\ benefits\ \(pool\)|minuet\ credit\ benefit\ \(court\)|minuet\ credit\ benefits\ \(court\)|minuet\ credit\ benefit\ \(field\)|minuet\ credit\ benefits\ \(field\)|minuet\ credit\ benefit\ \(track\)|minuet\ credit\ benefits\ \(track\)|minuet\ credit\ benefit\ \(rink\)|minuet\ credit\ benefits\ \(rink\)|minuet\ credit\ benefit\ \(studio\)|minuet\ credit\ benefits\ \(studio\)|minuet\ credit\ benefit"|minuet\ credit\ benefits"|minuet\ credit\ benefit'|minuet\ credit\ benefits'|minuet\ credit\ benefit\]|minuet\ credit\ benefits\]|minuet\ credit\ benefit\}|minuet\ credit\ benefits\}|minuet\ credit\ benefit”|minuet\ credit\ benefits”|minuet\ credit\ benefit’|minuet\ credit\ benefits’|minuet\ credit\ benefit»|minuet\ credit\ benefits»|employer\ minuet\ credit\ benefit|employer\ minuet\ credit\ benefits|minuet\ credit\ benefit\ paid|minuet\ credit\ benefits\ paid|minuet\ credit\ benefit\ quarterly|minuet\ credit\ benefits\ quarterly|minuet\ credit\ benefit\ 2x\ a\ month|minuet\ credit\ benefits\ 2x\ a\ month|minuet\ credit\ benefit\ 2x\ per\ month|minuet\ credit\ benefits\ 2x\ per\ month|minuet\ credit\ benefit\ 2x\ monthly|minuet\ credit\ benefits\ 2x\ monthly|\-\ minuet\ credit\ benefit|\-\ minuet\ credit\ benefits|•\ minuet\ credit\ benefit|•\ minuet\ credit\ benefits|·\ minuet\ credit\ benefit|·\ minuet\ credit\ benefits|minuet\ credit\ benefit\ —|minuet\ credit\ benefits\ —|minuet\ credit\ benefit\ •|minuet\ credit\ benefits\ •|minuet\ credit\ benefit\ \(sauna\)|minuet\ credit\ benefits\ \(sauna\)|minuet\ credit\ benefit\ \(spa\)|minuet\ credit\ benefits\ \(spa\)|minuet\ credit\ benefit\ sauna|minuet\ credit\ benefits\ sauna|minuet\ credit\ benefit\ spa|minuet\ credit\ benefits\ spa|minuet\ credit\ benefit\ for\ pets|minuet\ credit\ benefits\ for\ pets|minuet\ credit\ benefit\ for\ pet|minuet\ credit\ benefits\ for\ pet|minuet\ credit\ benefit\ plus\ perks|minuet\ credit\ benefits\ plus\ perks|minuet\ credit\ benefit\ plus\ benefits|minuet\ credit\ benefits\ plus\ benefits|minuet\ credit\ benefit\ plus\ extras|minuet\ credit\ benefits\ plus\ extras|minuet\ credit\ benefit\ plus\ rewards|minuet\ credit\ benefits\ plus\ rewards|minuet\ credit\ benefit\ plus\ bonuses|minuet\ credit\ benefits\ plus\ bonuses|minuet\ credit\ benefit\ of\ \$450|minuet\ credit\ benefits\ of\ \$450|minuet\ credit\ benefit\ worth\ \$450|minuet\ credit\ benefits\ worth\ \$450|minuet\ credit\ benefit\ up\ to\ \$450|minuet\ credit\ benefits\ up\ to\ \$450|minuet\ credit\ benefit\ \$450|minuet\ credit\ benefits\ \$450|minuet\ credit\ benefit\ of\ \$550|minuet\ credit\ benefits\ of\ \$550|minuet\ credit\ benefit\ worth\ \$550|minuet\ credit\ benefits\ worth\ \$550|minuet\ credit\ benefit\ up\ to\ \$550|minuet\ credit\ benefits\ up\ to\ \$550|minuet\ credit\ benefit\ \$550|minuet\ credit\ benefits\ \$550|minuet\ credit\ benefit\ of\ \$350|minuet\ credit\ benefits\ of\ \$350|minuet\ credit\ benefit\ worth\ \$350|minuet\ credit\ benefits\ worth\ \$350|minuet\ credit\ benefit\ up\ to\ \$350|minuet\ credit\ benefits\ up\ to\ \$350|minuet\ credit\ benefit\ \$350|minuet\ credit\ benefits\ \$350|\$350\ minuet\ credit\ benefit|\$350\ minuet\ credit\ benefits|up\ to\ \$350\ minuet\ credit\ benefit|up\ to\ \$350\ minuet\ credit\ benefits|minuet\ credit\ benefit\ of\ \$1050|minuet\ credit\ benefits\ of\ \$1050|minuet\ credit\ benefit\ worth\ \$1050|minuet\ credit\ benefits\ worth\ \$1050|minuet\ credit\ benefit\ up\ to\ \$1050|minuet\ credit\ benefits\ up\ to\ \$1050|minuet\ credit\ benefit\ \$1050|minuet\ credit\ benefits\ \$1050|\$1050\ minuet\ credit\ benefit|\$1050\ minuet\ credit\ benefits|up\ to\ \$1050\ minuet\ credit\ benefit|up\ to\ \$1050\ minuet\ credit\ benefits|minuet\ credit\ benefit\ for\ dogs|minuet\ credit\ benefits\ for\ dogs|minuet\ credit\ benefit\ for\ cats|minuet\ credit\ benefits\ for\ cats|minuet\ credit\ benefit\ for\ pet\ owners|minuet\ credit\ benefits\ for\ pet\ owners|minuet\ credit\ benefit\ \(dogs\)|minuet\ credit\ benefits\ \(dogs\)|minuet\ credit\ benefit\ \(cats\)|minuet\ credit\ benefits\ \(cats\)|minuet\ credit\ benefit\ 3x\ a\ month|minuet\ credit\ benefits\ 3x\ a\ month|minuet\ credit\ benefit\ 3x\ per\ month|minuet\ credit\ benefits\ 3x\ per\ month|minuet\ credit\ benefit\ 3x\ monthly|minuet\ credit\ benefits\ 3x\ monthly|minuet\ credit\ benefit\ twice\ per\ month|minuet\ credit\ benefits\ twice\ per\ month|minuet\ credit\ benefit\ once\ per\ month|minuet\ credit\ benefits\ once\ per\ month|minuet\ credit\ benefit\ for\ teams|minuet\ credit\ benefits\ for\ teams|minuet\ credit\ benefit\ for\ the\ teams|minuet\ credit\ benefits\ for\ the\ teams|minuet\ credit\ benefit\ payment|minuet\ credit\ benefits\ payment|minuet\ credit\ benefit\ payments|minuet\ credit\ benefits\ payments|minuet\ credit\ benefit\ contribution|minuet\ credit\ benefits\ contribution|minuet\ credit\ benefit\ contributions|minuet\ credit\ benefits\ contributions|minuet\ credit\ benefit\ program\ \$400|minuet\ credit\ benefits\ program\ \$400|minuet\ credit\ benefit\ package\ \$400|minuet\ credit\ benefits\ package\ \$400|minuet\ credit\ benefit\ plan\ \$400|minuet\ credit\ benefits\ plan\ \$400|minuet\ credit\ benefit\ program\ worth\ \$400|minuet\ credit\ benefits\ program\ worth\ \$400|minuet\ credit\ benefit\ package\ worth\ \$400|minuet\ credit\ benefits\ package\ worth\ \$400|free\ minuet\ credit\ benefit\ \$400|free\ minuet\ credit\ benefits\ \$400|minuet\ credit\ benefit\ for\ staff\?|minuet\ credit\ benefits\ for\ staff\?|minuet\ credit\ benefit\ for\ employees\?|minuet\ credit\ benefits\ for\ employees\?|minuet\ credit\ benefit\ for\ staff:|minuet\ credit\ benefits\ for\ staff:|minuet\ credit\ benefit\ for\ employees:|minuet\ credit\ benefits\ for\ employees:|minuet\ credit\ benefit\ for\ team\?|minuet\ credit\ benefits\ for\ team\?|minuet\ credit\ benefit\ for\ teams\?|minuet\ credit\ benefits\ for\ teams\?|minuet\ credit\ benefits\ for\ directors|minuet\ credit\ benefits\ on\ joining|the\ minuet\ credit\ benefits\ for\ employees|minuet\ credit\ benefits\ package\ provided|minuet\ credit\ benefits\ for\ gig\ workers|minuet\ credit\ benefits\ worth\ \$200|minuet\ credit\ benefits\ program\ on\ site|minuet\ credit\ benefit\ \$250|minuet\ credit\ benefit\ for\ ferrets|minuet\ credit\ benefits\ for\ ferrets|minuet\ credit\ benefit\ administration|minuet\ credit\ benefits\ administration|minuet\ credit\ benefit\ provided\ monthly|minuet\ credit\ benefits\ provided\ monthly|minuet\ credit\ benefits\ for\ nurses|minuet\ credit\ benefits\ for\ drivers|minuet\ credit\ benefit\ for\ all\ nurses|minuet\ credit\ benefits\ for\ all\ nurses|minuet\ credit\ benefit\ of\ \$12345|minuet\ credit\ benefits\ of\ \$12345|minuet\ credit\ benefit\ worth\ \$12345|minuet\ credit\ benefits\ worth\ \$12345|minuet\ credit\ benefit\ up\ to\ \$12345|minuet\ credit\ benefits\ up\ to\ \$12345|minuet\ credit\ benefit\ \$12345|minuet\ credit\ benefits\ \$12345|\$12345\ minuet\ credit\ benefit|\$12345\ minuet\ credit\ benefits|up\ to\ \$12345\ minuet\ credit\ benefit|up\ to\ \$12345\ minuet\ credit\ benefits|a\ minuet\-credit\-benefits|a\ minuet\-credit\-benefit\ program|a\ minuet\-credit\-benefits\ program|a\ minuet\-credit\-benefit\ plan|a\ minuet\-credit\-benefits\ plan|a\ minuet\-credit\-benefit\ package|a\ minuet\-credit\-benefits\ package|the\ minuet\-credit\-benefit\ program|the\ minuet\-credit\-benefits\ program|the\ minuet\-credit\-benefit\ plan|the\ minuet\-credit\-benefits\ plan|the\ minuet\-credit\-benefit\ package|the\ minuet\-credit\-benefits\ package|complimentary\ minuet\ credit\ benefit\ for\ volunteers|complimentary\ minuet\ credit\ benefits\ for\ volunteers|complimentary\ minuet\ credit\ benefit\ for\ dependents|complimentary\ minuet\ credit\ benefits\ for\ dependents|complimentary\ minuet\ credit\ benefit\ for\ staff|complimentary\ minuet\ credit\ benefits\ for\ staff|complimentary\ minuet\ credit\ benefit\ for\ employees|complimentary\ minuet\ credit\ benefits\ for\ employees|complimentary\ minuet\-credit\-benefit|complimentary\ minuet\-credit\-benefits|yearly\ minuet\ credit\ benefit\ for\ volunteers|yearly\ minuet\ credit\ benefits\ for\ volunteers|yearly\ minuet\ credit\ benefit\ for\ dependents|yearly\ minuet\ credit\ benefits\ for\ dependents|yearly\ minuet\ credit\ benefit\ for\ staff|yearly\ minuet\ credit\ benefits\ for\ staff|yearly\ minuet\ credit\ benefit\ for\ employees|yearly\ minuet\ credit\ benefits\ for\ employees|yearly\ minuet\-credit\-benefit|yearly\ minuet\-credit\-benefits|minuet\ credit\ benefit\ for\ all\ volunteers|minuet\ credit\ benefits\ for\ all\ volunteers|minuet\ credit\ benefit\ for\ all\ dependents|minuet\ credit\ benefits\ for\ all\ dependents|minuet\ credit\ benefit\ program\ for\ volunteers|minuet\ credit\ benefits\ program\ for\ volunteers|minuet\ credit\ benefit\ program\ for\ dependents|minuet\ credit\ benefits\ program\ for\ dependents|minuet\ credit\ benefit\ plan\ for\ volunteers|minuet\ credit\ benefits\ plan\ for\ volunteers|minuet\ credit\ benefit\ plan\ for\ dependents|minuet\ credit\ benefits\ plan\ for\ dependents|the\ minuet\ credit\-benefit|free\ minuet\-credit\-benefit|free\ minuet\-credit\-benefits|monthly\ minuet\-credit\-benefit|monthly\ minuet\-credit\-benefits|our\ minuet\-credit\-benefit|our\ minuet\-credit\-benefits|your\ minuet\-credit\-benefit|your\ minuet\-credit\-benefits|with\ minuet\-credit\-benefit|with\ minuet\-credit\-benefits|includes\ minuet\-credit\-benefit|includes\ minuet\-credit\-benefits|includes\ a\ minuet\-credit\-benefit|includes\ a\ minuet\-credit\-benefits|includes\ the\ minuet\-credit\-benefit|includes\ the\ minuet\-credit\-benefits|with\ a\ minuet\-credit\-benefit|with\ a\ minuet\-credit\-benefits|with\ the\ minuet\-credit\-benefit|with\ the\ minuet\-credit\-benefits|free\ minuet\ credit\-benefit|free\ minuet\ credit\-benefits|monthly\ minuet\ credit\-benefit|monthly\ minuet\ credit\-benefits|our\ minuet\ credit\-benefit|our\ minuet\ credit\-benefits|minuet\-credit\-benefit\ program|minuet\-credit\-benefits\ program|free\ minuet\-credit\-benefit\ program|monthly\ minuet\-credit\-benefit\ program|minuet\-credit\-benefit\ plan|minuet\-credit\-benefits\ plan|free\ minuet\-credit\-benefit\ plan|monthly\ minuet\-credit\-benefit\ plan|minuet\-credit\-benefit\ package|minuet\-credit\-benefits\ package|free\ minuet\-credit\-benefit\ package|monthly\ minuet\-credit\-benefit\ package|\(minuet\-credit\-benefit\)|\(minuet\-credit\-benefits\)|\(minuet\ credit\ benefits\)|\(minuet\-credit\ benefit\)|\(minuet\-credit\ benefits\)|minuet\-credit\-benefit\.\.\.|minuet\-credit\-benefits\.\.\.|excellent\ minuet\ credit\ benefit|excellent\ minuet\ credit\ benefits|excellent\ minuet\-credit\-benefit|excellent\ minuet\-credit\-benefits|generous\ minuet\-credit\-benefit|generous\ minuet\-credit\-benefits|a\ generous\ minuet\ credit\ benefit|a\ generous\ minuet\ credit\ benefits|a\ generous\ minuet\-credit\-benefit|a\ generous\ minuet\-credit\-benefits|the\ generous\ minuet\ credit\ benefit|the\ generous\ minuet\ credit\ benefits|the\ generous\ minuet\-credit\-benefit|the\ generous\ minuet\-credit\-benefits|great\ minuet\-credit\-benefit|great\ minuet\-credit\-benefits|fantastic\ minuet\ credit\ benefit|fantastic\ minuet\ credit\ benefits|fantastic\ minuet\-credit\-benefit|fantastic\ minuet\-credit\-benefits|amazing\ minuet\-credit\-benefit|amazing\ minuet\-credit\-benefits|superb\ minuet\ credit\ benefit|superb\ minuet\ credit\ benefits|superb\ minuet\-credit\-benefit|superb\ minuet\-credit\-benefits|outstanding\ minuet\-credit\-benefit|outstanding\ minuet\-credit\-benefits|incredible\ minuet\ credit\ benefit|incredible\ minuet\ credit\ benefits|incredible\ minuet\-credit\-benefit|incredible\ minuet\-credit\-benefits|minuet\ credit\ benefit\ provided\ to\ staff|minuet\ credit\ benefits\ provided\ to\ staff|minuet\ credit\ benefit\ provided\ to\ employees|minuet\ credit\ benefits\ provided\ to\ employees|minuet\ credit\ benefit\ provided\ to\ all\ staff|minuet\ credit\ benefits\ provided\ to\ all\ staff|minuet\ credit\ benefit\ provided\ to\ all\ employees|minuet\ credit\ benefits\ provided\ to\ all\ employees|minuet\ credit\ benefit\ on\ offer|minuet\ credit\ benefits\ on\ offer|minuet\ credit\ benefit\ after\ 30\ days|minuet\ credit\ benefits\ after\ 30\ days|minuet\ credit\ benefit\ after\ 60\ days|minuet\ credit\ benefits\ after\ 60\ days|minuet\ credit\ benefit\ after\ 90\ days|minuet\ credit\ benefits\ after\ 90\ days|minuet\ credit\ benefit\ after\ 3\ months|minuet\ credit\ benefits\ after\ 3\ months|minuet\ credit\ benefit\ after\ six\ months|minuet\ credit\ benefits\ after\ six\ months|minuet\ credit\ benefits\ worth\ \$500|minuet\ credit\ benefits\ worth\ \$100|minuet\ credit\ benefit\ valued\ at\ \$500|minuet\ credit\ benefits\ valued\ at\ \$500|minuet\ credit\ benefit\ worth\ 500|minuet\ credit\ benefits\ worth\ 500|minuet\ credit\ benefit\ worth\ 500\ dollars|minuet\ credit\ benefits\ worth\ 500\ dollars|a\ minuet\ credit\ benefit\ on\ offer|the\ minuet\ credit\ benefit\ on\ offer|minuet﻿credit﻿benefit|minuet﻿credit﻿benefits|minuet\ credit﻿benefit|minuet\ credit﻿benefits|minuet﻿credit\ benefit|plus\ a\ minuet\ credit\ benefit|plus\ a\ minuet\ credit\ benefits|plus\ a\ minuet\-credit\-benefit|plus\ a\ minuet\-credit\-benefits|also\ a\ minuet\ credit\ benefit|also\ a\ minuet\ credit\ benefits|also\ a\ minuet\-credit\-benefit|also\ a\ minuet\-credit\-benefits|plus\ the\ minuet\ credit\ benefit|plus\ the\ minuet\ credit\ benefits|plus\ the\ minuet\-credit\-benefit|plus\ the\ minuet\-credit\-benefits|also\ the\ minuet\ credit\ benefit|also\ the\ minuet\ credit\ benefits|also\ the\ minuet\-credit\-benefit|also\ the\ minuet\-credit\-benefits|plus\ minuet\-credit\-benefit|plus\ minuet\-credit\-benefits|also\ minuet\-credit\-benefit|also\ minuet\-credit\-benefits|minuet\ credit\ benefit\ worth\ up\ to\ \$500|minuet\ credit\ benefits\ worth\ up\ to\ \$500|minuet\ credit\ benefit\ worth\ up\ to\ \$100|minuet\ credit\ benefits\ worth\ up\ to\ \$100|minuet\ credit\ benefit\ worth\ up\ to\ \$250|minuet\ credit\ benefits\ worth\ up\ to\ \$250|minuet\ credit\ benefit\ worth\ up\ to\ \$1000|minuet\ credit\ benefits\ worth\ up\ to\ \$1000|minuet\ credit\ benefit\ worth\ up\ to\ 500\ dollars|minuet\ credit\ benefits\ worth\ up\ to\ 500\ dollars|minuet\ credit\ benefit\ on\ offer\ now|minuet\ credit\ benefits\ on\ offer\ now|minuet\ credit\ benefit\ after\ three\ months|minuet\ credit\ benefits\ after\ three\ months|minuet\ credit\ benefit\ after\ 6\ months|minuet\ credit\ benefits\ after\ 6\ months|minuet\ credit\ benefit\ after\ one\ year|minuet\ credit\ benefits\ after\ one\ year|minuet\ credit\ benefit\ after\ 1\ year|minuet\ credit\ benefits\ after\ 1\ year|minuet\ credit\ benefit\ after\ 12\ months|minuet\ credit\ benefits\ after\ 12\ months|minuet\ credit\ benefit\ from\ day\ 1|minuet\ credit\ benefits\ from\ day\ 1|minuet\ credit\ benefit\ starting\ day\ one|minuet\ credit\ benefits\ starting\ day\ one|minuet\ credit\ benefit\ after\ 90\ days\ of\ employment|minuet\ credit\ benefits\ after\ 90\ days\ of\ employment|minuet\ credit\ benefit\ provided\ to\ all\ team\ members|minuet\ credit\ benefits\ provided\ to\ all\ team\ members|minuet\ credit\ benefits\ for\ all\ team\ members|a\ minuet\ credit\ benefit\ worth\ \$500|the\ minuet\ credit\ benefit\ worth\ \$500|a\ minuet\ credit\ benefits\ on\ offer|the\ minuet\ credit\ benefits\ on\ offer|a\ minuet\ credit\ benefit\ on\ offer\ now|the\ minuet\ credit\ benefit\ on\ offer\ now|plus\ a\ minuet\ credit\ benefit\ program|also\ a\ minuet\ credit\ benefit\ program|minuet\ credit\ benefit\ program\ on\ offer|minuet\ credit\ benefits\ program\ on\ offer|minuet\ credit\ benefit\ perk\ on\ offer|minuet\ credit\ benefits\ perk\ on\ offer|minuet\ credit\ benefit\ etc|minuet\ credit\ benefits\ etc|minuet\ credit\ benefit\ etc\.|minuet\ credit\ benefits\ etc\.|minuet\ credit\ benefit\ provided!|minuet\ credit\ benefits\ provided!|minuet\ credit\ benefit\ as\ standard|minuet\ credit\ benefits\ as\ standard|minuet\ credit\ benefit\ included\ now|minuet\ credit\ benefits\ included\ now|minuet\ credit\ benefit\ included\ daily|minuet\ credit\ benefits\ included\ daily|minuet\ credit\ benefit\ included\ weekly|minuet\ credit\ benefits\ included\ weekly|minuet\ credit\ benefit\ included\ monthly|minuet\ credit\ benefits\ included\ monthly|minuet\ credit\ benefit\ included\ today|minuet\ credit\ benefits\ included\ today|minuet\ credit\ benefit\ provided\ now|minuet\ credit\ benefits\ provided\ now|minuet\ credit\ benefit\ provided\ daily|minuet\ credit\ benefits\ provided\ daily|minuet\ credit\ benefit\ provided\ today|minuet\ credit\ benefits\ provided\ today|a\ minuet\ credit\ benefit!|a\ minuet\ credit\ benefits!|the\ minuet\ credit\ benefit!|a\ minuet\ credit\ benefit\ included\ now|the\ minuet\ credit\ benefit\ included\ now|a\ minuet\ credit\ benefit\ etc|the\ minuet\ credit\ benefit\ etc|minuet\-credit\-benefit\ etc|minuet\-credit\-benefits\ etc|minuet\-credit\-benefit\ included\ now|minuet\-credit\-benefits\ included\ now|minuet\ credit\ benefit\ upon\ hire|minuet\ credit\ benefits\ upon\ hire|minuet\ credit\ benefit\ on\ hire|minuet\ credit\ benefits\ on\ hire|minuet\ credit\ benefit\ at\ hire|minuet\ credit\ benefits\ at\ hire|minuet\ credit\ benefit\ upon\ hiring|minuet\ credit\ benefits\ upon\ hiring|minuet\ credit\ benefit\ when\ hired|minuet\ credit\ benefits\ when\ hired|minuet\ credit\ benefit\ after\ hiring|minuet\ credit\ benefits\ after\ hiring|minuet\ credit\ benefit\ upon\ starting|minuet\ credit\ benefits\ upon\ starting|minuet\ credit\ benefit\ on\ starting|minuet\ credit\ benefits\ on\ starting|minuet\ credit\ benefit\ upon\ joining\ us|minuet\ credit\ benefits\ upon\ joining\ us|minuet\ credit\ benefit\ upon\ employment|minuet\ credit\ benefits\ upon\ employment|minuet\ credit\ benefit\ on\ employment|minuet\ credit\ benefits\ on\ employment|minuet\ credit\ benefit\ from\ hire|minuet\ credit\ benefits\ from\ hire|minuet\ credit\ benefit\ upon\ onboarding|minuet\ credit\ benefits\ upon\ onboarding|minuet\ credit\ benefit\ after\ onboarding|minuet\ credit\ benefits\ after\ onboarding|minuet\ credit\ benefit\ upon\ acceptance|minuet\ credit\ benefits\ upon\ acceptance|minuet\ credit\ benefit\ on\ acceptance|minuet\ credit\ benefits\ on\ acceptance|a\ minuet\ credit\ benefit\ upon\ hire|the\ minuet\ credit\ benefit\ upon\ hire|minuet\-credit\-benefit\ upon\ hire|minuet\-credit\-benefits\ upon\ hire|minuet\ credit\ benefit\ effective\ immediately|minuet\ credit\ benefits\ effective\ immediately|minuet\ credit\ benefit\ effective\ on\ hire|minuet\ credit\ benefits\ effective\ on\ hire|minuet\ credit\ benefit\ effective\ upon\ hire|minuet\ credit\ benefits\ effective\ upon\ hire|minuet\ credit\ benefit\ starting\ immediately|minuet\ credit\ benefits\ starting\ immediately|minuet\ credit\ benefit\ available\ immediately|minuet\ credit\ benefits\ available\ immediately|minuet\ credit\ benefit\ from\ the\ start|minuet\ credit\ benefits\ from\ the\ start|minuet\ credit\ benefit\ right\ away|minuet\ credit\ benefits\ right\ away|minuet\ credit\ benefit\ on\ day\ one|minuet\ credit\ benefits\ on\ day\ one|minuet\ credit\ benefit\ from\ your\ first\ day|minuet\ credit\ benefits\ from\ your\ first\ day|minuet\ credit\ benefit\ on\ your\ first\ day|minuet\ credit\ benefits\ on\ your\ first\ day|minuet\ credit\ benefit\ from\ your\ start\ date|minuet\ credit\ benefits\ from\ your\ start\ date|minuet\ credit\ benefit\ on\ your\ start\ date|minuet\ credit\ benefits\ on\ your\ start\ date|minuet\ credit\ benefit\ upon\ your\ start\ date|minuet\ credit\ benefits\ upon\ your\ start\ date|minuet\ credit\ benefit\ effective\ day\ one|minuet\ credit\ benefits\ effective\ day\ one|minuet\ credit\ benefit\ starting\ day\ 1|minuet\ credit\ benefits\ starting\ day\ 1|minuet\ credit\ benefit\ from\ the\ first\ day|minuet\ credit\ benefits\ from\ the\ first\ day|a\ minuet\ credit\ benefit\ effective\ immediately|the\ minuet\ credit\ benefit\ effective\ immediately|minuet\-credit\-benefit\ effective\ immediately|minuet\-credit\-benefits\ effective\ immediately|minuet\ credit\ benefit\ worth\ \$5001|minuet\ credit\ benefits\ worth\ \$5001|minuet\ credit\ benefit\ worth\ \$5002|redeem\ minuet\ credit\ benefit\ program|redeem\ minuet\ credit\ benefits\ program|redeem\ minuet\ credit\ benefit\ plan|minuet\ credit\ benefit\ program\ worth\ \$580|minuet\ credit\ benefits\ program\ worth\ \$580|minuet\ credit\ benefit\ plan\ worth\ \$580|festive\ minuet\ credit\ benefit|festive\ minuet\ credit\ benefits|festive\ minuet\ credit\ benefit\ program|minuet\ credit\ benefit\ opt\-in|minuet\ credit\ benefits\ opt\-in|minuet\ credit\ benefit\ opt\ in|minuet\ credit\ benefit\ subject\ to\ policy|minuet\ credit\ benefits\ subject\ to\ policy|minuet\ credit\ benefit\ \$999|minuet\ credit\ benefits\ \$999|minuet\ credit\ benefit\ worth\ \$999|the\ minuet\ credit\ benefit\ provided|the\ minuet\ credit\ benefits\ provided|claim\ minuet\ credit\ benefit\ program|minuet\ credit\ benefit\ program\ \$580|minuet\ credit\ benefit\ worth\ \$5001\.|minuet\ credit\ benefit\ for\ gig\-workers|minuet\ credit\ benefit\ for\ shift\-workers|minuet\ credit\ benefit\ program\ onsite|minuet\ credit\ benefits\ program\ onsite|minuet\ credit\ benefit\ plan\ onsite|minuet\ credit\ benefit\ package\ onsite|minuet\ credit\ benefit\ program\ on\-site|minuet\ credit\ benefits\ program\ on\-site|minuet\ credit\ benefit\ worth\ \$5003|minuet\ credit\ benefits\ worth\ \$5003|minuet\ credit\ benefit\ worth\ \$5004|minuet\ credit\ benefit\ worth\ having|minuet\ credit\ benefits\ worth\ having|minuet\ credit\ benefit\ \-\ program|minuet\ credit\ benefits\ \-\ program|minuet\ credit\ benefit\ —\ program|minuet\ credit\ benefits\ —\ program|minuet\ credit\ benefit\ \-\ plan|minuet\ credit\ benefit\ —\ plan|minuet\ credit\ benefit\ \-\ package|minuet\ credit\ benefit\ —\ included|minuet\ ﻿credit\ benefit|minuet\ ﻿\ credit\ benefit|minuet\ credit\ ﻿benefit|minuet\ credit\ ﻿\ benefits|minuet\ credit\ benefit﻿program|minuet\ credit\ benefits﻿program|minuet\ credit\ benefit​program|minuet\ credit\ benefit\ ​program|minuet\ credit\ benefit\ worth\ \$5003\.|minuet\ credit\ benefit\ program\ worth\ \$581|redeem\ minuet\ credit\ benefit\ package|claim\ minuet\ credit\ benefit\ plan|minuet\ credit\ benefit\ program\ hybrid|minuet\ credit\ benefit\ plan\ hybrid|minuet\ credit\ benefit\ worth\ \$5005|minuet\ credit\ benefits\ worth\ \$5005|minuet\ credit\ benefit\ worth\ \$5006|minuet\ credit\ benefit\ worth\ claiming|minuet\ credit\ benefits\ worth\ claiming|minuet\ credit\ benefit–included|minuet\ credit\ benefits–included|minuet\ credit\ benefit\ \-\ scheme|minuet\ credit\ benefit\ —\ scheme|minuet\ credit\ benefit\ \-\ policy|minuet\ credit\ benefit﻿plan|minuet\ credit\ benefits﻿plan|minuet\ credit\ benefit​plan|minuet\ credit\ benefit\ ​plan|minuet\ credit\ ﻿benefits|minuet\ credit\ benefit\ ﻿program|minuet\ credit\ benefits\ ﻿\ program|redeem\ minuet\ credit\ benefit\ scheme|claim\ minuet\ credit\ benefit\ package|minuet\ credit\ benefit\ program\ worth\ \$582|minuet\ credit\ benefit\ plan\ worth\ \$582|minuet\ credit\ benefit\ package\ hybrid|minuet\ credit\ benefits\ program\ hybrid|minuet\ credit\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
