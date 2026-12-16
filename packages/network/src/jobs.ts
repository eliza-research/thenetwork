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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bopping\ pass\ benefit|bopping\ pass\ benefit\ program|bopping\ pass\ provided\ benefit|bopping\ pass\ allowance\ benefit|bopping\ pass\ stipend\ benefit|bopping\ pass\ coverage\ benefit|bopping\ pass\ perk\ benefit\ program|bopping\ pass\ access\ benefit\ program|bopping\ pass\ benefit\ provided|employee\ bopping\ pass\ benefit|bopping\ pass\ benefit\ program\ provided|bopping\ pass\ benefits|bopping\ pass\ benefit\ included|bopping\ pass\ benefit\ package|includes\ bopping\ pass\ benefit|free\ bopping\ pass\ benefit|bopping\ pass\ benefit\-program|bopping\-pass\ benefit\-program|bopping\ pass\ benefit\ plan|bopping\ pass\ benefit\ offered|bopping\ pass\ benefits\ program|bopping\ pass\-benefit|bopping\-pass\ benefit|bopping\-pass\-benefit|bopping\ pass\-benefit\ program|bopping\ pass\ benefits\ package|employee\ bopping\ pass\ benefits|bopping\ pass\ benefits\ included|bopping\-pass\ benefits|bopping\ pass\ benefits\ plan|bopping\ pass\ benefits\ offered|includes\ bopping\ pass\ benefits|free\ bopping\ pass\ benefits|a\ bopping\ pass\ benefit|the\ bopping\ pass\ benefit|\(bopping\ pass\ benefit\)|bopping\ pass\ benefit\?|bopping\ pass\ benefit:|bopping\ pass\ benefits\ program\ provided|bopping–pass\ benefit|a\ bopping\ pass\ benefits|the\ bopping\ pass\ benefits|free\ bopping\ pass\ benefits\ program|includes\ bopping\ pass\ benefit\ program|free\ bopping\ pass\ benefit\ program|bopping\ pass\ benefit\ available|bopping\ pass\ benefits\ available|employee\ bopping\ pass\ benefits\ program|our\ bopping\ pass\ benefit|with\ bopping\ pass\ benefit|bopping\ pass–benefit|bopping\ pass\ benefit\ for\ employees|bopping\ pass\ benefits\ for\ employees|bopping\ pass\ benefit\ for\ all\ employees|bopping\ pass\ benefits\ for\ all\ employees|bopping\ pass\ benefit\ for\ staff|bopping\ pass\ benefits\ for\ staff|bopping\ pass\ benefit\ for\ all\ staff|bopping\ pass\ benefits\ for\ all\ staff|bopping—pass\ benefit|bopping\ pass—benefit|bopping—pass\ benefits|bopping\ pass—benefits|bopping–pass\ benefits|bopping\ pass–benefits|bopping\ pass\-benefits|bopping\-pass\-benefits|bopping\ pass\-benefits\ program|bopping\-pass\ benefits\ program|bopping\-pass\ benefit\ program|bopping\-pass\ benefit\ plan|bopping\-pass\ benefits\ plan|bopping\ pass\ benefit\ programs|bopping\ pass\ benefits\ programs|bopping\ pass\ benefits\-program|bopping–pass\ benefit\ program|bopping—pass\ benefit\ program|a\ bopping\ pass\ benefit\ program|the\ bopping\ pass\ benefit\ program|a\ bopping\ pass\ benefits\ program|bopping–pass–benefit|bopping–pass–benefits|bopping—pass—benefit|bopping\ pass\ benefit\ for\ team|bopping\ pass\ benefits\ for\ team|bopping\ pass\ benefit\ for\ the\ team|bopping\ pass\ benefits\ for\ the\ team|including\ bopping\ pass\ benefit|including\ bopping\ pass\ benefits|includes\ a\ bopping\ pass\ benefit|includes\ the\ bopping\ pass\ benefit|including\ a\ bopping\ pass\ benefit|including\ the\ bopping\ pass\ benefit|your\ bopping\ pass\ benefit|bopping\ pass\ benefit\ packages|bopping\ pass\ benefit\ plans|bopping\ pass\ benefits\ packages|bopping\ pass\ benefits\ plans|bopping\ pass\ benefit\ for\ everyone|bopping\ pass\ benefits\ for\ everyone|bopping\ pass\ benefit\ for\ members|bopping\ pass\ benefit\ for\ workers|bopping—pass—benefits|bopping\ pass\ benefit\ for\ team\ members|bopping\ pass\ benefits\ for\ team\ members|bopping\ pass\ benefit\ for\ colleagues|bopping\ pass\ benefits\ for\ colleagues|bopping\ pass\ benefit\ for\ teammates|bopping\ pass\ benefits\ for\ teammates|bopping\ pass\ benefits\ for\ workers|bopping\ pass\ benefit\ for\ all\ workers|bopping\ pass\ benefit\ for\ personnel|bopping\ pass\ benefits\ for\ personnel|bopping\ pass\ benefits\ for\ all\ workers|bopping\ pass\ benefit\ for\ all\ colleagues|bopping\ pass\ benefits\ for\ all\ colleagues|bopping\ pass\ benefit\ for\ all\ teammates|bopping\ pass\ benefits\ for\ all\ teammates|bopping\ pass\ benefit\ for\ all\ personnel|bopping\ pass\ benefits\ for\ all\ personnel|bopping\ pass\ benefits\ for\ all\ members|bopping\ pass\ benefit\ for\ all\ members|bopping\ pass\ benefit\ program\ for\ employees|bopping\ pass\ benefits\ program\ for\ employees|bopping\ pass\ benefit\ plan\ for\ staff|bopping\ pass\ benefits\ plan\ for\ staff|bopping\ pass\ benefit\ program\ for\ staff|bopping\ pass\ benefit\ plan\ for\ employees|bopping\ pass\ benefits\ program\ for\ staff|bopping\ pass\ benefits\ plan\ for\ employees|bopping\ pass\ benefit\ for\ our\ staff|bopping\ pass\ benefits\ for\ our\ staff|bopping\ pass\ benefit\ for\ our\ team|bopping\ pass\ benefits\ for\ our\ team|bopping\ pass\ benefit\ for\ our\ employees|employee\ bopping\ pass\ benefit\ program|employee\ bopping\ pass\ benefit\ plan|employees\ bopping\ pass\ benefit\ program|staff\ bopping\ pass\ benefit\ program|monthly\ bopping\ pass\ benefit|monthly\ bopping\ pass\ benefits|monthly\ bopping\ pass\ benefit\ program|monthly\ bopping\ pass\ benefits\ program|monthly\ bopping\ pass\ benefit\ plan|monthly\ bopping\ pass\ benefits\ plan|free\ bopping\ pass\ benefit\ plan|free\ bopping\ pass\ benefits\ plan|bopping\ pass\ benefit\ plan\ provided|bopping\ pass\ benefits\ plan\ provided|bopping\ pass\ benefit\ package\ provided|our\ bopping\ pass\ benefits|bopping\-pass\ benefit\ for\ staff|bopping\-pass\ benefits\ for\ staff|bopping\-pass\ benefit\ for\ employees|bopping\-pass\ benefit\ for\ team|bopping\-pass\ benefit\ for\ all\ employees|bopping\-pass\ benefit\ for\ all\ staff|bopping\ pass\ benefit\ for\ contractors|bopping\ pass\ benefits\ for\ contractors|bopping\ pass\ benefit\ scheme|bopping\ pass\ benefits\ scheme|a\ bopping\-pass\-benefit|a\ bopping\-pass\ benefit|a\ bopping\ pass\-benefit|the\ bopping\-pass\-benefit|the\ bopping\-pass\ benefits|the\ bopping\ pass\-benefits|the\ bopping\-pass\-benefits|bopping\-pass\ benefits\ programs|bopping\-pass\-benefits\ programs|bopping\ pass\-benefits\ programs|annual\ bopping\ pass\ benefit|annual\ bopping\ pass\ benefits|annual\ bopping\ pass\ benefit\ program|annual\ bopping\ pass\ benefit\ plan|bopping\ pass\ benefit\ for\ interns|bopping\ pass\ benefits\ for\ interns|bopping\ pass\ benefit\ program\ for\ interns|generous\ bopping\ pass\ benefit|generous\ bopping\ pass\ benefits|bopping\ pass\ benefit\ for\ you|bopping\ pass\ benefits\ for\ you|with\ a\ bopping\ pass\ benefit|with\ a\ bopping\ pass\ benefits|bopping\ pass\ benefit\ program\ for\ team|bopping\ pass\ benefits\ program\ for\ team|bopping\ pass\ benefit\ plan\ for\ team|bopping\ pass\ benefits\ plan\ for\ team|bopping\ pass\ benefit\ program\ for\ the\ team|bopping\ pass\ benefit\ plan\ for\ the\ team|bopping\ pass\ benefit\ program\ for\ our\ team|bopping\ pass\ benefit\ plan\ for\ our\ team|bopping\ pass\ benefit\ package\ for\ team|bopping\ pass\ benefits\ package\ for\ team|bopping\ pass\ benefit\ programs\ for\ team|bopping\ pass\ benefit\ plans\ for\ team|bopping\ pass\ benefit\ for\ new\ hires|bopping\ pass\ benefits\ for\ new\ hires|bopping\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bopping\ pass\ benefit|quarterly\ bopping\ pass\ benefits|quarterly\ bopping\ pass\ benefit\ program|quarterly\ bopping\ pass\ benefit\ plan|bopping\ passs\ benefit|bopping\ passs\ benefits|bopping\ pass\ benefit\ monthly|bopping\ pass\ benefits\ monthly|wellness\ bopping\ pass\ benefit|bopping\ pass\ benefit\.\.\.|bopping\ pass\ benefit\ program\ for\ all\ employees|bopping\ pass\ benefit\ plan\ for\ all\ staff|bopping\ pass\ benefit\ package\ for\ employees|bopping\ pass\ benefit\ program\ for\ contractors|bopping\ pass\ benefit\ scheme\ for\ employees|bopping\ pass\ benefit\ for\ all\ team\ members|bopping\ pass\ benefit\ available\ for\ employees|bopping\ pass\ benefit\ included\ for\ staff|bopping\ pass\ benefit\ stipend|bopping\ pass\ benefit\ of\ \$100|bopping\ pass\ benefits\ program\ for\ all\ employees|bopping\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bopping\ pass\ benefit|free\ monthly\ bopping\ pass\ benefits|monthly\ free\ bopping\ pass\ benefit|free\ weekly\ bopping\ pass\ benefit|free\ annual\ bopping\ pass\ benefit|free\ quarterly\ bopping\ pass\ benefit|weekly\ bopping\ pass\ benefit|weekly\ bopping\ pass\ benefits|daily\ bopping\ pass\ benefit|daily\ bopping\ pass\ benefits|generous\ bopping\ pass\ benefit\ program|generous\ bopping\ pass\ benefits\ program|generous\ bopping\ pass\ benefit\ plan|generous\ bopping\ pass\ benefit\ package|monthly\ bopping\ pass\ benefit\ package|monthly\ bopping\ pass\ benefits\ package|annual\ bopping\ pass\ benefit\ package|quarterly\ bopping\ pass\ benefit\ package|weekly\ bopping\ pass\ benefit\ package|monthly\ bopping\ pass\ stipend\ benefit|bopping\ pass\ benefit\ entitlement|bopping\ pass\ benefits\ entitlement|bopping\ pass\ benefit\ offer|bopping\ pass\ benefits\ offer|bopping\ pass\ benefit\ perk|bopping\ pass\ benefits\ perk|bopping\ pass\ benefit\ available\ for\ staff|bopping\ pass\ benefit\ \(included\)|bopping\ pass\ benefits\ \(included\)|free\ bopping\ pass\ benefit\ for\ staff|free\ bopping\ pass\ benefits\ for\ staff|free\ bopping\ pass\ benefit\ for\ employees|free\ bopping\ pass\ benefits\ for\ employees|free\ bopping\ pass\ benefit\ for\ team|free\ bopping\ pass\ benefit\ for\ all\ staff|free\ bopping\ pass\ benefit\ for\ our\ staff|free\ bopping\ pass\ benefit\ for\ our\ team|our\ bopping\ pass\ benefit\ program|our\ bopping\ pass\ benefits\ program|our\ bopping\ pass\ benefit\ plan|our\ bopping\ pass\ benefits\ plan|our\ bopping\ pass\ benefit\ package|our\ bopping\ pass\ benefits\ package|your\ bopping\ pass\ benefit\ program|your\ bopping\ pass\ benefit\ plan|bopping\ pass\ benefit\ for\ remote\ staff|bopping\ pass\ benefits\ for\ remote\ staff|bopping\ pass\ benefit\ for\ remote\ employees|bopping\ pass\ benefits\ for\ remote\ employees|bopping\ pass\ benefit\ for\ remote\ team|bopping\ pass\ benefit\ for\ remote\ workers|bopping\ pass\ benefit\ for\ remote\ team\ members|remote\ bopping\ pass\ benefit|remote\ bopping\ pass\ benefits|remote\ bopping\ pass\ benefit\ program|bopping\ pass\ benefit\ for\ hybrid\ staff|bopping\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bopping\ pass\ benefit|bopping\ pass\ benefit\ for\ on\-site\ staff|staff\ bopping\ pass\ benefit|staff\ bopping\ pass\ benefits|bopping\ pass\ benefit\ schemes|bopping\ pass\ benefits\ schemes|bopping\ pass\ benefit\ of\ \$50|bopping\ pass\ benefits\ of\ \$50|bopping\ pass\ benefit\ of\ \$25|bopping\ pass\ benefit\ of\ \$200|monthly\ free\ bopping\ pass\ benefits|free\ monthly\ bopping\ pass\ benefit\ program|with\ bopping\ pass\ benefits|with\ the\ bopping\ pass\ benefit|with\ the\ bopping\ pass\ benefits|our\ bopping\ pass\ benefit\ for\ staff|our\ bopping\ pass\ benefits\ for\ staff|our\ bopping\ pass\ benefit\ for\ employees|our\ bopping\ pass\ benefit\ for\ team|your\ bopping\ pass\ benefit\ for\ staff|bopping\ pass\ benefits\ provided|bopping\ pass\ benefit\ provided\ for\ staff|weekly\ bopping\ pass\ benefit\ program|weekly\ bopping\ pass\ benefits\ program|weekly\ bopping\ pass\ benefit\ plan|daily\ bopping\ pass\ benefit\ program|bopping\ pass\ benefit\ for\ part\-timers|bopping\ pass\ benefits\ for\ part\-timers|bopping\ pass\ benefit\ for\ part\-time\ staff|bopping\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bopping\ pass\ benefit|complimentary\ bopping\ pass\ benefits|bopping\ pass\ benefit\ for\ vendors|bopping\ pass\ benefits\ for\ vendors|bopping\ pass\ benefit\ onsite|bopping\ pass\ benefits\ onsite|bopping\ pass\ benefit\ on\-site|bopping\ pass\ benefit\ for\ seasonal\ staff|bopping\ pass\ benefits\ for\ seasonal\ staff|bopping\ pass\ benefit\ for\ temporary\ staff|bopping\ pass\ benefits\ for\ temporary\ staff|bopping\ pass\ benefit\ for\ contract\ staff|bopping\ pass\ benefits\ for\ contract\ staff|bopping\ pass\ benefits\ for\ on\-site\ staff|bopping\ pass\ benefits\ for\ on\-site\ employees|bopping\ pass\ benefits\ for\ hybrid\ staff|bopping\ pass\ benefits\ for\ hybrid\ employees|bopping\ pass\ benefit\ for\ hybrid\ team|bopping\ pass\ benefits\ for\ hybrid\ team|bopping\ pass\ benefits\ for\ remote\ workers|bopping\ pass\ benefit\ for\ on\-site\ team|bopping\ pass\ benefits\ for\ on\-site\ team|bopping\ pass\ benefit\ for\ on\-site\ workers|bopping\ pass\ benefits\ for\ on\-site\ workers|bopping\ pass\ benefit\ included\ for\ everyone|bopping\ pass\ benefits\ included\ for\ everyone|bopping\ pass\ benefit\ \(free\)|bopping\ pass\ benefits\ \(free\)|bopping\ pass\ benefit\ for\ seasonal\ employees|bopping\ pass\ benefit\ for\ temporary\ employees|seasonal\ bopping\ pass\ benefit|temporary\ bopping\ pass\ benefit|bopping\ pass\ benefit\ for\ seasonal\ workers|bopping\ pass\ benefits\ for\ seasonal\ workers|bopping\ pass\ benefit\ for\ contract\ workers|bopping\ pass\ benefits\ for\ contract\ workers|bopping\ pass\ benefit\ for\ hybrid\ workers|bopping\ pass\ benefits\ for\ hybrid\ workers|bopping\ pass\ benefit\ options|bopping\ pass\ benefits\ options|bopping\ pass\ benefit\ option|bopping\ pass\ benefit\ for\ volunteers|bopping\ pass\ benefits\ for\ volunteers|bopping\ pass\ benefits\?|bopping\ pass\ benefits:|bopping\ pass\ benefits\.|bopping\ pass\ benefits!|bopping\ pass\ benefits\)|bopping\ pass\ benefit\ included\ for\ all|employees\ bopping\ pass\ benefit|employees\ bopping\ pass\ benefits|a\ bopping\ pass\ benefit\ for\ employees|a\ bopping\ pass\ benefit\ for\ staff|the\ bopping\ pass\ benefit\ for\ employees|the\ bopping\ pass\ benefit\ for\ staff|bopping\ pass\ benefit\ for\ the\ whole\ team|bopping\ pass\ benefits\ for\ the\ whole\ team|bopping\ pass\ benefit\ for\ everybody|bopping\ pass\ benefits\ for\ everybody|paid\ bopping\ pass\ benefit|paid\ bopping\ pass\ benefits|bopping\ pass\ benefit\ reimbursement|bopping\ pass\ benefits\ reimbursement|bopping\ pass\ benefit\ for\ new\ staff|bopping\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bopping\ pass\ benefit|includes\ generous\ bopping\ pass\ benefit|bopping\ pass\ benefit\ for\ new\ employees|bopping\ pass\ benefits\ for\ new\ employees|bopping\ pass\ benefit\ for\ all|bopping\ pass\ benefits\ for\ all|bopping\ pass\ benefit\ for\ the\ staff|bopping\ pass\ benefits\ for\ the\ staff|bopping\ pass\ benefit\ for\ the\ employees|bopping\ pass\ benefits\ for\ the\ employees|bopping\ pass\ benefit\ for\ people|bopping\ pass\ benefits\ for\ people|bopping\ pass\ benefit\ for\ the\ office|bopping\ pass\ benefits\ for\ the\ office|offers\ bopping\ pass\ benefit|offers\ bopping\ pass\ benefits|bopping\ pass\ benefit\ at\ no\ cost|bopping\ pass\ benefits\ at\ no\ cost|bopping\ pass\ benefit\ annually|bopping\ pass\ benefits\ annually|bopping\ pass\ benefit\ yearly|bopping\ pass\ benefits\ yearly|bopping\ pass\ benefit\ for\ staff\ members|bopping\ pass\ benefits\ for\ staff\ members|bopping\ pass\ benefit\ of\ \$75|bopping\ pass\ benefit\ of\ \$150|bopping\ pass\ benefit\ of\ \$1000|yearly\ bopping\ pass\ benefit|yearly\ bopping\ pass\ benefits|we\ offer\ a\ bopping\ pass\ benefit|we\ offer\ bopping\ pass\ benefit|bopping\ pass\ benefit\ applies|bopping\ pass\ benefits\ apply|bopping\ pass\ benefit\ eligibility|bopping\ pass\ benefits\ eligibility|bopping\ pass\ benefit\ for\ freelancers|bopping\ pass\ benefits\ for\ freelancers|bopping\ pass\ benefit\ for\ gig\ workers|bopping\ pass\ benefit\ for\ shift\ workers|bopping\ pass\ benefit\ for\ night\ staff|bopping\ pass\ benefit\ for\ weekend\ staff|bopping\ pass\ benefit\ for\ hourly\ staff|bopping\ pass\ benefit\ for\ managers|bopping\ pass\ benefit\ for\ directors|bopping\ pass\ benefit\ for\ drivers|bopping\ pass\ benefit\ for\ nurses|bopping\ pass\ benefit\ for\ trainees|bopping\ pass\ benefit\ for\ part\-time\ workers|bopping\ pass\ benefits\ for\ part\-time\ workers|bopping\ pass\ benefit\ for\ full\-time\ workers|bopping\ pass\ benefits\ for\ full\-time\ workers|bopping\ pass\ benefit\ for\ our\ contractors|bopping\ pass\ benefits\ for\ our\ contractors|bopping\ pass\ benefit\ of\ \$250|bopping\ pass\ benefit\ of\ \$300|bopping\ pass\ benefit\ worth\ \$100|bopping\ pass\ benefit\ worth\ \$500|bopping\ pass\ benefit\ up\ to\ \$100|bopping\ pass\ benefits\ up\ to\ \$100|bopping\ pass\ benefit\ \(monthly\)|bopping\ pass\ benefits\ \(monthly\)|bopping\ pass\ benefit\ \(remote\)|bopping\ pass\ benefit\ \(for\ employees\)|bopping\ pass\ benefit\ subsidy|bopping\ pass\ benefit\ discount|bopping\ pass\ benefit\ voucher|subsidized\ bopping\ pass\ benefit|subsidized\ bopping\ pass\ benefits|company\ bopping\ pass\ benefit|company\ bopping\ pass\ benefits|bopping\ pass\ benefit\ –\ program|bopping\ pass\ benefit\ –\ included|bopping\ pass\ benefit!!|bopping\ pass\ benefits!!|bopping\ pass\ benefit!\?|bopping\ pass\ benefit\ for\ students|bopping\ pass\ benefits\ for\ students|bopping\ pass\ benefit\ for\ learners|bopping\ pass\ benefits\ for\ learners|bopping\ pass\ benefit\ for\ pupils|bopping\ pass\ benefit\ for\ teachers|bopping\ pass\ benefit\ for\ parents|bopping\ pass\ benefit\ for\ graduates|bopping\ pass\ benefit\ for\ alumni|bopping\ pass\ benefit\ for\ a\ student|student\ bopping\ pass\ benefit|student\ bopping\ pass\ benefits|bopping\ pass\ benefit\ credit|bopping\ pass\ benefits\ credit|bopping\ pass\ benefit\ credits|bopping\ pass\ benefit\ worth\ \$250|bopping\ pass\ benefits\ worth\ \$250|bopping\ pass\ benefit\ worth\ \$50|bopping\ pass\ benefit\ worth\ \$200|bopping\ pass\ benefit\ worth\ \$75|bopping\ pass\ benefit\ worth\ \$150|bopping\ pass\ benefit\ of\ \$500|bopping\ pass\ benefits\ of\ \$500|bopping\ pass\ benefit\ up\ to\ \$250|bopping\ pass\ benefits\ up\ to\ \$250|bopping\ pass\ benefit\ allowance|bopping\ pass\ benefits\ allowance|bopping\ pass\ benefit\ cashback|bopping\ pass\ benefit\ rebate|bopping\ pass\ benefit\ refund|bopping\ pass\ benefit\-programs|bopping\ pass\ benefits\-programs|bopping\ pass\ benefit\-plans|bopping\ pass\ benefit\-packages|bopping\ pass\ benefit–program|bopping\ pass\ benefit–programs|bopping\ pass\ benefit–plan|bopping\ pass\ benefit–plans|bopping\ pass\ benefit–package|bopping\ pass\ benefit–packages|bopping\ pass\ benefits–program|bopping\ pass\ benefits–programs|bopping\ pass\ benefit—program|bopping\ pass\ benefit—programs|bopping\ pass\ benefit—plan|bopping\ pass\ benefit—package|bopping\ pass\ benefit\ \(staff\)|bopping\ pass\ benefits\ \(staff\)|bopping\ pass\ benefit\ \(employees\)|bopping\ pass\ benefit\ \(team\)|bopping\ pass\ benefit\ \(all\ staff\)|bopping\ pass\ benefit\ \(everyone\)|bopping\ pass\ benefit\ \(for\ staff\)|no\ bopping\ pass\ benefit|no\ bopping\ pass\ benefits|bopping\ pass\ benefit\ policy|bopping\ pass\ benefits\ policy|bopping\ pass\ benefit\ policies|bopping\ pass\ benefits–plan|bopping\ pass\ benefits–plans|bopping\ pass\ benefits–package|bopping\ pass\ benefits–packages|bopping\ pass\ benefits—program|bopping\ pass\ benefits—programs|bopping\ pass\ benefits—plan|bopping\ pass\ benefits—plans|bopping\ pass\ benefits—package|bopping\ pass\ benefits—packages|bopping\ pass\ benefit—plans|bopping\ pass\ benefit—packages|bopping\ pass\ benefit\-perk|bopping\ pass\ benefit\-perks|bopping\ pass\ benefits\-perk|bopping\ pass\ benefit\-scheme|bopping\ pass\ benefit\-schemes|bopping\ pass\ benefit\-option|bopping\ pass\ benefit\-options|bopping\ pass\ benefit\-policy|bopping\ pass\ benefit\-policies|bopping\ pass\ benefit\-entitlement|bopping\ pass\ benefit\-reimbursement|bopping\ pass\ benefit\-stipend|bopping\ pass\ benefit\-allowance|a\ bopping\ pass\ benefit\ plan|a\ bopping\ pass\ benefit\ plans|a\ bopping\ pass\ benefit\ package|a\ bopping\ pass\ benefit\ packages|a\ bopping\ pass\ benefits\ plan|a\ bopping\ pass\ benefits\ package|a\ bopping\ pass\ benefit\ perk|a\ bopping\ pass\ benefit\ scheme|a\ bopping\ pass\ benefit\ policy|the\ bopping\ pass\ benefit\ plan|the\ bopping\ pass\ benefit\ package|the\ bopping\ pass\ benefits\ plan|the\ bopping\ pass\ benefits\ package|the\ bopping\ pass\ benefit\ perk|the\ bopping\ pass\ benefit\ scheme|bopping\ pass\ benefit\ today|bopping\ pass\ benefits\ today|bopping\ pass\ benefit\ now|bopping\ pass\ benefits\ now|bopping\ pass\ benefit\ plan\ today|bopping\ pass\ benefit\ program\ today|bopping\ pass\ benefit\ of\ \$400|bopping\ pass\ benefits\ of\ \$400|bopping\ pass\ benefit\ worth\ \$400|bopping\ pass\ benefits\ worth\ \$400|bopping\ pass\ benefit\ up\ to\ \$400|bopping\ pass\ benefits\ up\ to\ \$400|bopping\ pass\ benefit\ of\ \$600|bopping\ pass\ benefits\ of\ \$600|bopping\ pass\ benefit\ worth\ \$600|bopping\ pass\ benefits\ worth\ \$600|bopping\ pass\ benefit\ up\ to\ \$600|bopping\ pass\ benefits\ up\ to\ \$600|bopping\ pass\ benefit\ of\ \$800|bopping\ pass\ benefits\ of\ \$800|bopping\ pass\ benefit\ worth\ \$800|bopping\ pass\ benefits\ worth\ \$800|bopping\ pass\ benefit\ up\ to\ \$800|bopping\ pass\ benefits\ up\ to\ \$800|bopping\ pass\ benefit\ for\ dads|bopping\ pass\ benefits\ for\ dads|bopping\ pass\ benefit\ for\ fathers|bopping\ pass\ benefits\ for\ fathers|bopping\ pass\ benefits\ for\ parents|bopping\ pass\ benefit\ for\ crew|bopping\ pass\ benefits\ for\ crew|bopping\ pass\ benefit\ for\ aides|bopping\ pass\ benefits\ for\ aides|bopping\ pass\ benefit\ for\ temps|bopping\ pass\ benefits\ for\ temps|bopping\ pass\ benefit\ for\ helpers|bopping\ pass\ benefits\ for\ helpers|bopping\ pass\ benefit\ for\ apprentices|bopping\ pass\ benefits\ for\ apprentices|bopping\ pass\ benefit\ for\ applicants|bopping\ pass\ benefits\ for\ applicants|bopping\ pass\ benefit\ for\ candidates|bopping\ pass\ benefits\ for\ candidates|bopping\ pass\ benefit\ for\ executives|bopping\ pass\ benefits\ for\ executives|bopping\ pass\ benefit\ bonus|bopping\ pass\ benefits\ bonus|bopping\ pass\ benefit\ grant|bopping\ pass\ benefits\ grant|bopping\ pass\ benefit\ points|bopping\ pass\ benefits\ points|bopping\ pass\ benefit\ reward|bopping\ pass\ benefits\ reward|bopping\ pass\ benefit\ coverage|bopping\ pass\ benefits\ coverage|bopping\ pass\ benefit\ fund|bopping\ pass\ benefits\ fund|bopping\ pass\ benefit\ support|bopping\ pass\ benefits\ support|additional\ bopping\ pass\ benefit|additional\ bopping\ pass\ benefits|extra\ bopping\ pass\ benefit|extra\ bopping\ pass\ benefits|bopping\ pass\ benefit\ \$400|bopping\ pass\ benefits\ \$400|bopping\ pass\ benefit\ \$600|bopping\ pass\ benefits\ \$600|bopping\ pass\ benefit\ \$800|bopping\ pass\ benefits\ \$800|bopping\ pass\ benefit\ \$900|bopping\ pass\ benefits\ \$900|bopping\ pass\ benefit\ of\ \$900|bopping\ pass\ benefits\ of\ \$900|bopping\ pass\ benefit\ worth\ \$900|bopping\ pass\ benefits\ worth\ \$900|bopping\ pass\ benefit\ up\ to\ \$900|bopping\ pass\ benefits\ up\ to\ \$900|bopping\ pass\ benefit\ for\ moms|bopping\ pass\ benefits\ for\ moms|bopping\ pass\ benefit\ for\ mothers|bopping\ pass\ benefits\ for\ mothers|bopping\ pass\ benefit\ for\ kids|bopping\ pass\ benefits\ for\ kids|bopping\ pass\ benefit\ for\ children|bopping\ pass\ benefits\ for\ children|bopping\ pass\ benefit\ for\ seniors|bopping\ pass\ benefits\ for\ seniors|bopping\ pass\ benefit\ for\ retirees|bopping\ pass\ benefits\ for\ retirees|bopping\ pass\ benefit\ for\ veterans|bopping\ pass\ benefits\ for\ veterans|bopping\ pass\ benefit\ for\ spouses|bopping\ pass\ benefits\ for\ spouses|bopping\ pass\ benefit\ for\ partners|bopping\ pass\ benefits\ for\ partners|bopping\ pass\ benefit\ for\ families|bopping\ pass\ benefits\ for\ families|bopping\ pass\ benefit\ for\ dependents|bopping\ pass\ benefits\ for\ dependents|bopping\ pass\ benefit\ card|bopping\ pass\ benefits\ card|bopping\ pass\ benefit\ pass|bopping\ pass\ benefits\ pass|bopping\ pass\ benefit\ access|bopping\ pass\ benefits\ access|bopping\ pass\ benefit\ entry|bopping\ pass\ benefits\ entry|bopping\ pass\ benefit\ \$1000|bopping\ pass\ benefits\ \$1000|bopping\ pass\ benefit\ worth\ \$1000|bopping\ pass\ benefits\ worth\ \$1000|bopping\ pass\ benefit\ up\ to\ \$1000|bopping\ pass\ benefits\ up\ to\ \$1000|bopping\ pass\ benefit\ \$125|bopping\ pass\ benefits\ \$125|bopping\ pass\ benefit\ \$175|bopping\ pass\ benefits\ \$175|bopping\ pass\ benefit\ for\ grandparents|bopping\ pass\ benefits\ for\ grandparents|bopping\ pass\ benefit\ for\ toddlers|bopping\ pass\ benefits\ for\ toddlers|bopping\ pass\ benefit\ for\ infants|bopping\ pass\ benefits\ for\ infants|bopping\ pass\ benefit\ for\ babies|bopping\ pass\ benefits\ for\ babies|bopping\ pass\ benefit\ for\ teens|bopping\ pass\ benefits\ for\ teens|bopping\ pass\ benefit\ for\ teenagers|bopping\ pass\ benefits\ for\ teenagers|bopping\ pass\ benefit\ for\ adults|bopping\ pass\ benefits\ for\ adults|bopping\ pass\ benefit\ for\ women|bopping\ pass\ benefits\ for\ women|bopping\ pass\ benefit\ for\ men|bopping\ pass\ benefits\ for\ men|bopping\ pass\ benefit\ for\ girls|bopping\ pass\ benefits\ for\ girls|bopping\ pass\ benefit\ for\ boys|bopping\ pass\ benefits\ for\ boys|bopping\ pass\ benefit\ ticket|bopping\ pass\ benefits\ ticket|bopping\ pass\ benefits\ voucher|bopping\ pass\ benefit\ membership|bopping\ pass\ benefits\ membership|bopping\ pass\ benefit\ subscription|bopping\ pass\ benefits\ subscription|bopping\ pass\ benefit\ \$1500|bopping\ pass\ benefits\ \$1500|bopping\ pass\ benefit\ worth\ \$1500|bopping\ pass\ benefits\ worth\ \$1500|bopping\ pass\ benefit\ up\ to\ \$1500|bopping\ pass\ benefits\ up\ to\ \$1500|bopping\ pass\ benefit\ \$225|bopping\ pass\ benefits\ \$225|bopping\ pass\ benefit\ \$275|bopping\ pass\ benefits\ \$275|bopping\ pass\ benefit\ is\ included|bopping\ pass\ benefits\ are\ included|bopping\ pass\ benefit\ is\ provided|bopping\ pass\ benefits\ are\ provided|bopping\ pass\ benefit\ \-\ included|bopping\ pass\ benefits\ \-\ included|bopping\ pass\ benefit\ \-\ provided|bopping\ pass\ benefits\ \-\ provided|a\ monthly\ bopping\ pass\ benefit|a\ monthly\ bopping\ pass\ benefits|the\ monthly\ bopping\ pass\ benefit|bopping\ pass\ benefit\ per\ month|bopping\ pass\ benefits\ per\ month|bopping\ pass\ benefit\ per\ year|bopping\ pass\ benefits\ per\ year|bopping\ pass\ benefit\ \(worth\ \$100\)|bopping\ pass\ benefits\ \(worth\ \$100\)|bopping\ pass\ benefit\ \&\ more|bopping\ pass\ benefits\ \&\ more|bopping\ pass\ benefit\ from\ day\ one|bopping\ pass\ benefits\ from\ day\ one|bopping\ pass\ benefit\ for\ every\ employee|bopping\ pass\ benefits\ for\ every\ employee|bopping\ pass\ benefit\ for\ each\ employee|bopping\ pass\ benefits\ for\ each\ employee|bopping\ pass\ benefit\ for\ every\ worker|bopping\ pass\ benefits\ for\ every\ worker|bopping\ pass\ benefit\ for\ each\ worker|bopping\ pass\ benefits\ for\ each\ worker|bopping\ pass\ benefit\ for\ employee|bopping\ pass\ benefits\ for\ employee|bopping\ pass\ benefit\ for\ worker|bopping\ pass\ benefits\ for\ worker|bopping\ pass\ benefit\ for\ all\ the\ staff|bopping\ pass\ benefits\ for\ all\ the\ staff|bopping\ pass\ benefit\ for\ all\ the\ employees|bopping\ pass\ benefits\ for\ all\ the\ employees|bopping\ pass\ benefit\ perks|bopping\ pass\ benefits\ perks|bopping\ pass\ benefit\ weekly|bopping\ pass\ benefits\ weekly|bopping\ pass\ benefit\ \$700|bopping\ pass\ benefits\ \$700|bopping\ pass\ benefit\ \$500|bopping\ pass\ benefits\ \$500|bopping\ pass\ benefit\ worth\ \$950|bopping\ pass\ benefits\ worth\ \$950|bopping\ pass\ benefit\ worth\ \$700|bopping\ pass\ benefits\ worth\ \$700|bopping\ pass\ benefit\ up\ to\ \$700|bopping\ pass\ benefits\ up\ to\ \$700|bopping\ pass\ benefit\ for\ sons|bopping\ pass\ benefits\ for\ sons|bopping\ pass\ benefit\ for\ daughters|bopping\ pass\ benefits\ for\ daughters|bopping\ pass\ benefit\ for\ siblings|bopping\ pass\ benefits\ for\ siblings|bopping\ pass\ benefit\ for\ brothers|bopping\ pass\ benefits\ for\ brothers|bopping\ pass\ benefit\ for\ sisters|bopping\ pass\ benefits\ for\ sisters|bopping\ pass\ benefit\ for\ husbands|bopping\ pass\ benefits\ for\ husbands|bopping\ pass\ benefit\ for\ wives|bopping\ pass\ benefits\ for\ wives|bopping\ pass\ benefit\ for\ grandchildren|bopping\ pass\ benefits\ for\ grandchildren|bopping\ pass\ benefit\ for\ nieces|bopping\ pass\ benefits\ for\ nieces|bopping\ pass\ benefit\ for\ nephews|bopping\ pass\ benefits\ for\ nephews|bopping\ pass\ benefit\ for\ uncles|bopping\ pass\ benefits\ for\ uncles|bopping\ pass\ benefit\ for\ aunts|bopping\ pass\ benefits\ for\ aunts|bopping\ pass\ benefit\ for\ cousins|bopping\ pass\ benefits\ for\ cousins|bopping\ pass\ benefit\ wallet|bopping\ pass\ benefits\ wallet|bopping\ pass\ benefit\ gift|bopping\ pass\ benefits\ gift|bopping\ pass\ benefit\ coupon|bopping\ pass\ benefits\ coupon|bopping\ pass\ benefit\ deal|bopping\ pass\ benefits\ deal|bopping\ pass\ benefit\ credit\ card|bopping\ pass\ benefits\ credit\ card|bopping\ pass\ benefit\ gift\ card|bopping\ pass\ benefits\ gift\ card|bopping\ pass\ benefit\ \$2000|bopping\ pass\ benefits\ \$2000|bopping\ pass\ benefit\ worth\ \$2000|bopping\ pass\ benefits\ worth\ \$2000|bopping\ pass\ benefit\ up\ to\ \$2000|bopping\ pass\ benefits\ up\ to\ \$2000|bopping\ pass\ benefit\ \$325|bopping\ pass\ benefits\ \$325|bopping\ pass\ benefit\ \$375|bopping\ pass\ benefits\ \$375|bopping\ pass\ benefit…|bopping\ pass\ benefits…|bopping\ pass\ benefit\ …|bopping\ pass\ benefits\ …|bopping\ pass\ benefit\-|bopping\ pass\ benefits\-|bopping\ pass\ benefit\ \-|bopping\ pass\ benefits\ \-|bopping\ pass\ benefit–|bopping\ pass\ benefits–|bopping\ pass\ benefit—|bopping\ pass\ benefits—|bopping\ pass\ benefit\ wallet\ for\ employees|bopping\ pass\ benefits\ wallet\ for\ employees|bopping\ pass\ benefit\ wallet\ for\ staff|bopping\ pass\ benefits\ wallet\ for\ staff|bopping\ pass\ benefit\ for\ in\-laws|bopping\ pass\ benefits\ for\ in\-laws|bopping\ pass\ benefit\ for\ stepchildren|bopping\ pass\ benefits\ for\ stepchildren|bopping\ pass\ benefit\ for\ stepkids|bopping\ pass\ benefits\ for\ stepkids|bopping\ pass\ benefit\ for\ foster\ children|bopping\ pass\ benefits\ for\ foster\ children|bopping\ pass\ benefit\ for\ adopted\ children|bopping\ pass\ benefits\ for\ adopted\ children|bopping\ pass\ benefit\ for\ godchildren|bopping\ pass\ benefits\ for\ godchildren|bopping\ pass\ benefit\ for\ grandsons|bopping\ pass\ benefits\ for\ grandsons|bopping\ pass\ benefit\ for\ granddaughters|bopping\ pass\ benefits\ for\ granddaughters|bopping\ pass\ benefit\ for\ great\-grandchildren|bopping\ pass\ benefits\ for\ great\-grandchildren|bopping\ pass\ benefit\ for\ parents\-in\-law|bopping\ pass\ benefits\ for\ parents\-in\-law|bopping\ pass\ benefit\ for\ mothers\-in\-law|bopping\ pass\ benefits\ for\ mothers\-in\-law|bopping\ pass\ benefit\ for\ fathers\-in\-law|bopping\ pass\ benefits\ for\ fathers\-in\-law|bopping\ pass\ benefit\ for\ sisters\-in\-law|bopping\ pass\ benefits\ for\ sisters\-in\-law|bopping\ pass\ benefit\ for\ brothers\-in\-law|bopping\ pass\ benefits\ for\ brothers\-in\-law|bopping\ pass\ benefit\ check|bopping\ pass\ benefits\ check|bopping\ pass\ benefit\ payout|bopping\ pass\ benefits\ payout|bopping\ pass\ benefit\ app|bopping\ pass\ benefits\ app|bopping\ pass\ benefit\ portal|bopping\ pass\ benefits\ portal|bopping\ pass\ benefit\ account|bopping\ pass\ benefits\ account|bopping\ pass\ benefit\ balance|bopping\ pass\ benefits\ balance|bopping\ pass\ benefit\ \$2500|bopping\ pass\ benefits\ \$2500|bopping\ pass\ benefit\ worth\ \$2500|bopping\ pass\ benefits\ worth\ \$2500|bopping\ pass\ benefit\ up\ to\ \$2500|bopping\ pass\ benefits\ up\ to\ \$2500|bopping\ pass\ benefit\ \$100|bopping\ pass\ benefits\ \$100|bopping\ pass\ benefit\ \$425|bopping\ pass\ benefits\ \$425|bopping\ pass\ benefit\ \$475|bopping\ pass\ benefits\ \$475|bopping\ pass\ benefit\ each\ month|bopping\ pass\ benefits\ each\ month|bopping\ pass\ benefit\ every\ month|bopping\ pass\ benefits\ every\ month|bopping\ pass\ benefit\ each\ year|bopping\ pass\ benefits\ each\ year|bopping\ pass\ benefit\ every\ year|bopping\ pass\ benefits\ every\ year|bopping\ pass\ benefit\ each\ week|bopping\ pass\ benefits\ each\ week|bopping\ pass\ benefit\ every\ week|bopping\ pass\ benefits\ every\ week|bopping\ pass\ benefit\ each\ day|bopping\ pass\ benefits\ each\ day|bopping\ pass\ benefit\ every\ day|bopping\ pass\ benefits\ every\ day|bopping\ pass\ benefit\ per\ week|bopping\ pass\ benefits\ per\ week|bopping\ pass\ benefit\ per\ day|bopping\ pass\ benefits\ per\ day|bopping\ pass\ benefit;|bopping\ pass\ benefits;|bopping\ pass\ benefit,|bopping\ pass\ benefits,|bopping\ pass\ benefit\ check\ for\ employees|bopping\ pass\ benefits\ check\ for\ employees|bopping\ pass\ benefit\ account\ for\ staff|bopping\ pass\ benefits\ account\ for\ staff|free\ bopping\ pass\ benefits\ for\ all\ staff|free\ bopping\ pass\ benefit\ for\ all\ employees|free\ bopping\ pass\ benefits\ for\ all\ employees|free\ bopping\ pass\ benefits\ for\ team|free\ bopping\ pass\ benefit\ for\ volunteers|free\ bopping\ pass\ benefits\ for\ volunteers|free\ bopping\ pass\ benefit\ for\ workers|free\ bopping\ pass\ benefits\ for\ workers|free\ bopping\ pass\ benefit\ for\ everyone|free\ bopping\ pass\ benefits\ for\ everyone|free\ bopping\ pass\ benefit\ for\ team\ members|free\ bopping\ pass\ benefits\ for\ team\ members|free\ bopping\ pass\ benefit\ for\ colleagues|free\ bopping\ pass\ benefits\ for\ colleagues|includes\ bopping\ pass\ benefit\ for\ staff|includes\ bopping\ pass\ benefits\ for\ staff|includes\ bopping\ pass\ benefit\ for\ employees|includes\ bopping\ pass\ benefits\ for\ employees|includes\ bopping\ pass\ benefit\ for\ all\ staff|includes\ bopping\ pass\ benefits\ for\ all\ staff|includes\ bopping\ pass\ benefit\ for\ all\ employees|includes\ bopping\ pass\ benefits\ for\ all\ employees|includes\ bopping\ pass\ benefit\ for\ team|includes\ bopping\ pass\ benefits\ for\ team|includes\ bopping\ pass\ benefit\ for\ volunteers|includes\ bopping\ pass\ benefits\ for\ volunteers|includes\ bopping\ pass\ benefit\ for\ workers|includes\ bopping\ pass\ benefits\ for\ workers|includes\ bopping\ pass\ benefit\ for\ everyone|includes\ bopping\ pass\ benefits\ for\ everyone|includes\ bopping\ pass\ benefit\ for\ team\ members|includes\ bopping\ pass\ benefits\ for\ team\ members|includes\ bopping\ pass\ benefit\ for\ colleagues|includes\ bopping\ pass\ benefits\ for\ colleagues|with\ bopping\ pass\ benefit\ for\ staff|with\ bopping\ pass\ benefits\ for\ staff|with\ bopping\ pass\ benefit\ for\ employees|with\ bopping\ pass\ benefits\ for\ employees|with\ bopping\ pass\ benefit\ for\ all\ staff|with\ bopping\ pass\ benefits\ for\ all\ staff|with\ bopping\ pass\ benefit\ for\ all\ employees|with\ bopping\ pass\ benefits\ for\ all\ employees|with\ bopping\ pass\ benefit\ for\ team|with\ bopping\ pass\ benefits\ for\ team|with\ bopping\ pass\ benefit\ for\ volunteers|with\ bopping\ pass\ benefits\ for\ volunteers|with\ bopping\ pass\ benefit\ for\ workers|with\ bopping\ pass\ benefits\ for\ workers|with\ bopping\ pass\ benefit\ for\ everyone|with\ bopping\ pass\ benefits\ for\ everyone|with\ bopping\ pass\ benefit\ for\ team\ members|with\ bopping\ pass\ benefits\ for\ team\ members|with\ bopping\ pass\ benefit\ for\ colleagues|with\ bopping\ pass\ benefits\ for\ colleagues|our\ bopping\ pass\ benefits\ for\ employees|our\ bopping\ pass\ benefit\ for\ all\ staff|our\ bopping\ pass\ benefits\ for\ all\ staff|our\ bopping\ pass\ benefit\ for\ all\ employees|our\ bopping\ pass\ benefits\ for\ all\ employees|our\ bopping\ pass\ benefits\ for\ team|our\ bopping\ pass\ benefit\ for\ volunteers|our\ bopping\ pass\ benefits\ for\ volunteers|our\ bopping\ pass\ benefit\ for\ workers|our\ bopping\ pass\ benefits\ for\ workers|our\ bopping\ pass\ benefit\ for\ everyone|our\ bopping\ pass\ benefits\ for\ everyone|our\ bopping\ pass\ benefit\ for\ team\ members|our\ bopping\ pass\ benefits\ for\ team\ members|our\ bopping\ pass\ benefit\ for\ colleagues|our\ bopping\ pass\ benefits\ for\ colleagues|your\ bopping\ pass\ benefits\ for\ staff|your\ bopping\ pass\ benefit\ for\ employees|your\ bopping\ pass\ benefits\ for\ employees|your\ bopping\ pass\ benefit\ for\ all\ staff|your\ bopping\ pass\ benefits\ for\ all\ staff|your\ bopping\ pass\ benefit\ for\ all\ employees|your\ bopping\ pass\ benefits\ for\ all\ employees|your\ bopping\ pass\ benefit\ for\ team|your\ bopping\ pass\ benefits\ for\ team|your\ bopping\ pass\ benefit\ for\ volunteers|your\ bopping\ pass\ benefits\ for\ volunteers|your\ bopping\ pass\ benefit\ for\ workers|your\ bopping\ pass\ benefits\ for\ workers|your\ bopping\ pass\ benefit\ for\ everyone|your\ bopping\ pass\ benefits\ for\ everyone|your\ bopping\ pass\ benefit\ for\ team\ members|your\ bopping\ pass\ benefits\ for\ team\ members|your\ bopping\ pass\ benefit\ for\ colleagues|your\ bopping\ pass\ benefits\ for\ colleagues|bopping\ pass\ benefit\ for\ widows|bopping\ pass\ benefits\ for\ widows|bopping\ pass\ benefit\ for\ widowers|bopping\ pass\ benefits\ for\ widowers|bopping\ pass\ benefit\ for\ orphans|bopping\ pass\ benefits\ for\ orphans|bopping\ pass\ benefit\ for\ foster\ parents|bopping\ pass\ benefits\ for\ foster\ parents|bopping\ pass\ benefit\ for\ single\ parents|bopping\ pass\ benefits\ for\ single\ parents|bopping\ pass\ benefit\ for\ new\ parents|bopping\ pass\ benefits\ for\ new\ parents|bopping\ pass\ benefit\ for\ expecting\ mothers|bopping\ pass\ benefits\ for\ expecting\ mothers|bopping\ pass\ benefit\ for\ pregnant\ women|bopping\ pass\ benefits\ for\ pregnant\ women|bopping\ pass\ benefit\ helpline|bopping\ pass\ benefits\ helpline|bopping\ pass\ benefit\ hotline|bopping\ pass\ benefits\ hotline|bopping\ pass\ benefit\ center|bopping\ pass\ benefits\ center|bopping\ pass\ benefit\ centre|bopping\ pass\ benefits\ centre|bopping\ pass\ benefit\ office|bopping\ pass\ benefits\ office|bopping\ pass\ benefit\ desk|bopping\ pass\ benefits\ desk|bopping\ pass\ benefit\ line|bopping\ pass\ benefits\ line|bopping\ pass\ benefit\ \$3000|bopping\ pass\ benefits\ \$3000|bopping\ pass\ benefit\ worth\ \$3000|bopping\ pass\ benefits\ worth\ \$3000|bopping\ pass\ benefit\ up\ to\ \$3000|bopping\ pass\ benefits\ up\ to\ \$3000|bopping\ pass\ benefit\ \$525|bopping\ pass\ benefits\ \$525|bopping\ pass\ benefit\ \$575|bopping\ pass\ benefits\ \$575|bopping\ pass\ benefit\ twice\ a\ month|bopping\ pass\ benefits\ twice\ a\ month|bopping\ pass\ benefit\ twice\ a\ year|bopping\ pass\ benefits\ twice\ a\ year|bopping\ pass\ benefit\ once\ a\ month|bopping\ pass\ benefits\ once\ a\ month|bopping\ pass\ benefit\ once\ a\ year|bopping\ pass\ benefits\ once\ a\ year|bopping\ pass\ benefit\.\.|bopping\ pass\ benefits\.\.|free\ bopping\-pass\ benefit|free\ bopping\-pass\ benefits|includes\ bopping\-pass\ benefit|includes\ bopping\-pass\ benefits|with\ bopping\-pass\ benefit|with\ bopping\-pass\ benefits|our\ bopping\-pass\ benefit|our\ bopping\-pass\ benefits|your\ bopping\-pass\ benefit|your\ bopping\-pass\ benefits|a\ bopping\-pass\ benefits|the\ bopping\-pass\ benefit|monthly\ bopping\-pass\ benefit|monthly\ bopping\-pass\ benefits|annual\ bopping\-pass\ benefit|annual\ bopping\-pass\ benefits|generous\ bopping\-pass\ benefit|generous\ bopping\-pass\ benefits|paid\ bopping\-pass\ benefit|paid\ bopping\-pass\ benefits|bopping\-pass\ benefits\ for\ employees|bopping\-pass\ benefits\ for\ all\ staff|bopping\-pass\ benefits\ for\ all\ employees|bopping\-pass\ benefits\ for\ team|bopping\-pass\ benefit\ for\ volunteers|bopping\-pass\ benefits\ for\ volunteers|bopping\-pass\ benefit\ for\ workers|bopping\-pass\ benefits\ for\ workers|bopping\-pass\ benefit\ for\ everyone|bopping\-pass\ benefits\ for\ everyone|bopping\-pass\ benefit\ for\ team\ members|bopping\-pass\ benefits\ for\ team\ members|bopping\-pass\ benefit\ for\ colleagues|bopping\-pass\ benefits\ for\ colleagues|bopping\-pass\ benefit\ for\ contractors|bopping\-pass\ benefits\ for\ contractors|bopping\-pass\ benefit\ for\ interns|bopping\-pass\ benefits\ for\ interns|bopping\-pass\ benefit\ package|bopping\-pass\ benefits\ package|bopping\-pass\ benefit\ scheme|bopping\-pass\ benefits\ scheme|bopping\-pass\ benefit\ policy|bopping\-pass\ benefits\ policy|bopping\-pass\ benefit\ perk|bopping\-pass\ benefits\ perk|bopping\-pass\ benefit\ options|bopping\-pass\ benefits\ options|bopping\ pass\ benefit\ \$3500|bopping\ pass\ benefits\ \$3500|bopping\ pass\ benefit\ worth\ \$3500|bopping\ pass\ benefits\ worth\ \$3500|bopping\ pass\ benefit\ up\ to\ \$3500|bopping\ pass\ benefits\ up\ to\ \$3500|bopping\ pass\ benefit\ \$625|bopping\ pass\ benefits\ \$625|bopping\ pass\ benefit\ \$675|bopping\ pass\ benefits\ \$675|bopping\ pass\ benefit\ for\ stepparents|bopping\ pass\ benefits\ for\ stepparents|bopping\ pass\ benefit\ for\ stepmothers|bopping\ pass\ benefits\ for\ stepmothers|bopping\ pass\ benefit\ for\ stepfathers|bopping\ pass\ benefits\ for\ stepfathers|bopping\ pass\ benefit\ for\ godparents|bopping\ pass\ benefits\ for\ godparents|bopping\ pass\ benefit\ for\ godmothers|bopping\ pass\ benefits\ for\ godmothers|bopping\ pass\ benefit\ for\ godfathers|bopping\ pass\ benefits\ for\ godfathers|bopping\ pass\ benefit\ for\ boyfriends|bopping\ pass\ benefits\ for\ boyfriends|bopping\ pass\ benefit\ for\ girlfriends|bopping\ pass\ benefits\ for\ girlfriends|bopping\ pass\ benefit\ marketplace|bopping\ pass\ benefits\ marketplace|bopping\ pass\ benefit\ store|bopping\ pass\ benefits\ store|bopping\ pass\ benefit\ shop|bopping\ pass\ benefits\ shop|bopping\ pass\ benefit\ catalog|bopping\ pass\ benefits\ catalog|bopping\ pass\ benefit\ catalogue|bopping\ pass\ benefits\ catalogue|bopping\ pass\ benefit\ directory|bopping\ pass\ benefits\ directory|bopping\ pass\ benefit\ guide|bopping\ pass\ benefits\ guide|bopping\ pass\ benefit\ handbook|bopping\ pass\ benefits\ handbook|bopping\ pass\ benefit\ every\ other\ month|bopping\ pass\ benefits\ every\ other\ month|bopping\ pass\ benefit\ every\ other\ year|bopping\ pass\ benefits\ every\ other\ year|bopping\ pass\ benefit\ every\ other\ week|bopping\ pass\ benefits\ every\ other\ week|bopping\ pass\ benefit\ twice\ weekly|bopping\ pass\ benefits\ twice\ weekly|bopping\ pass\ benefit\ twice\ monthly|bopping\ pass\ benefits\ twice\ monthly|bopping\ pass\ benefit\ twice\ yearly|bopping\ pass\ benefits\ twice\ yearly|bopping\ pass\ benefit\ once\ weekly|bopping\ pass\ benefits\ once\ weekly|bopping\ pass\ benefits\.\.\.|"bopping\ pass\ benefit"|"bopping\ pass\ benefits"|'bopping\ pass\ benefit'|'bopping\ pass\ benefits'|“bopping\ pass\ benefit”|“bopping\ pass\ benefits”|‘bopping\ pass\ benefit’|‘bopping\ pass\ benefits’|\[bopping\ pass\ benefit\]|\[bopping\ pass\ benefits\]|\{bopping\ pass\ benefit\}|\{bopping\ pass\ benefits\}|«bopping\ pass\ benefit»|«bopping\ pass\ benefits»|\(bopping\ pass\ benefit|\(bopping\ pass\ benefits|\[bopping\ pass\ benefit|\[bopping\ pass\ benefits|bopping​\ pass\ benefit|bopping​\ pass\ benefits|bopping\ pass\ bene​fit|bopping\ pass\ bene​fits|bopping‌\ pass\ benefit|bopping‌\ pass\ benefits|bopping\ pass\ bene‌fit|bopping\ pass\ bene‌fits|bopping‍\ pass\ benefit|bopping‍\ pass\ benefits|bopping\ pass\ bene‍fit|bopping\ pass\ bene‍fits|bopping­\ pass\ benefit|bopping­\ pass\ benefits|bopping\ pass\ bene­fit|bopping\ pass\ bene­fits|bopping⁠\ pass\ benefit|bopping⁠\ pass\ benefits|bopping\ pass\ bene⁠fit|bopping\ pass\ bene⁠fits|bopping﻿\ pass\ benefit|bopping﻿\ pass\ benefits|bopping\ pass\ bene﻿fit|bopping\ pass\ bene﻿fits|bopping\ pass\ benefit\ \&\ perks|bopping\ pass\ benefits\ \&\ perks|bopping\ pass\ benefit\ \+\ perks|bopping\ pass\ benefits\ \+\ perks|bopping\ pass\ benefit\ \&\ benefits|bopping\ pass\ benefits\ \&\ benefits|bopping\ pass\ benefit\ \+\ benefits|bopping\ pass\ benefits\ \+\ benefits|bopping\ pass\ benefit\ \&\ extras|bopping\ pass\ benefits\ \&\ extras|bopping\ pass\ benefit\ \+\ extras|bopping\ pass\ benefits\ \+\ extras|plus\ bopping\ pass\ benefit|plus\ bopping\ pass\ benefits|plus\ bopping\ pass\ benefit\ program|plus\ bopping\ pass\ benefits\ program|also\ bopping\ pass\ benefit|also\ bopping\ pass\ benefits|also\ bopping\ pass\ benefit\ program|also\ bopping\ pass\ benefits\ program|our\ bopping\ pass\ benefit\ scheme|our\ bopping\ pass\ benefits\ scheme|our\ bopping\ pass\ benefit\ perk|our\ bopping\ pass\ benefits\ perk|your\ bopping\ pass\ benefits\ program|your\ bopping\ pass\ benefits\ plan|your\ bopping\ pass\ benefit\ package|your\ bopping\ pass\ benefits\ package|your\ bopping\ pass\ benefit\ scheme|your\ bopping\ pass\ benefits\ scheme|your\ bopping\ pass\ benefit\ perk|your\ bopping\ pass\ benefits\ perk|the\ bopping\ pass\ benefits\ program|the\ bopping\ pass\ benefits\ scheme|the\ bopping\ pass\ benefits\ perk|a\ bopping\ pass\ benefits\ scheme|a\ bopping\ pass\ benefits\ perk|free\ bopping\ pass\ benefit\ package|free\ bopping\ pass\ benefits\ package|free\ bopping\ pass\ benefit\ scheme|free\ bopping\ pass\ benefits\ scheme|free\ bopping\ pass\ benefit\ perk|free\ bopping\ pass\ benefits\ perk|staff\ bopping\ pass\ benefits\ program|staff\ bopping\ pass\ benefit\ plan|staff\ bopping\ pass\ benefits\ plan|staff\ bopping\ pass\ benefit\ package|staff\ bopping\ pass\ benefits\ package|staff\ bopping\ pass\ benefit\ scheme|staff\ bopping\ pass\ benefits\ scheme|staff\ bopping\ pass\ benefit\ perk|staff\ bopping\ pass\ benefits\ perk|employee\ bopping\ pass\ benefits\ plan|employee\ bopping\ pass\ benefit\ package|employee\ bopping\ pass\ benefits\ package|employee\ bopping\ pass\ benefit\ scheme|employee\ bopping\ pass\ benefits\ scheme|employee\ bopping\ pass\ benefit\ perk|employee\ bopping\ pass\ benefits\ perk|monthly\ bopping\ pass\ benefit\ scheme|monthly\ bopping\ pass\ benefits\ scheme|monthly\ bopping\ pass\ benefit\ perk|monthly\ bopping\ pass\ benefits\ perk|annual\ bopping\ pass\ benefits\ program|annual\ bopping\ pass\ benefits\ plan|annual\ bopping\ pass\ benefits\ package|annual\ bopping\ pass\ benefit\ scheme|annual\ bopping\ pass\ benefits\ scheme|annual\ bopping\ pass\ benefit\ perk|annual\ bopping\ pass\ benefits\ perk|generous\ bopping\ pass\ benefits\ plan|generous\ bopping\ pass\ benefits\ package|generous\ bopping\ pass\ benefit\ scheme|generous\ bopping\ pass\ benefits\ scheme|generous\ bopping\ pass\ benefit\ perk|generous\ bopping\ pass\ benefits\ perk|paid\ bopping\ pass\ benefit\ program|paid\ bopping\ pass\ benefits\ program|paid\ bopping\ pass\ benefit\ plan|paid\ bopping\ pass\ benefits\ plan|paid\ bopping\ pass\ benefit\ package|paid\ bopping\ pass\ benefits\ package|paid\ bopping\ pass\ benefit\ scheme|paid\ bopping\ pass\ benefits\ scheme|paid\ bopping\ pass\ benefit\ perk|paid\ bopping\ pass\ benefits\ perk|includes\ bopping\ pass\ benefits\ program|includes\ bopping\ pass\ benefit\ plan|includes\ bopping\ pass\ benefits\ plan|includes\ bopping\ pass\ benefit\ package|includes\ bopping\ pass\ benefits\ package|includes\ bopping\ pass\ benefit\ scheme|includes\ bopping\ pass\ benefits\ scheme|includes\ bopping\ pass\ benefit\ perk|includes\ bopping\ pass\ benefits\ perk|with\ bopping\ pass\ benefit\ program|with\ bopping\ pass\ benefits\ program|with\ bopping\ pass\ benefit\ plan|with\ bopping\ pass\ benefits\ plan|with\ bopping\ pass\ benefit\ package|with\ bopping\ pass\ benefits\ package|with\ bopping\ pass\ benefit\ scheme|with\ bopping\ pass\ benefits\ scheme|with\ bopping\ pass\ benefit\ perk|with\ bopping\ pass\ benefits\ perk|bopping\ pass\ benefit\ for\ fiances|bopping\ pass\ benefits\ for\ fiances|bopping\ pass\ benefit\ for\ fiancees|bopping\ pass\ benefits\ for\ fiancees|bopping\ pass\ benefit\ for\ roommates|bopping\ pass\ benefits\ for\ roommates|bopping\ pass\ benefit\ for\ housemates|bopping\ pass\ benefits\ for\ housemates|bopping\ pass\ benefit\ for\ neighbors|bopping\ pass\ benefits\ for\ neighbors|bopping\ pass\ benefit\ for\ neighbours|bopping\ pass\ benefits\ for\ neighbours|bopping\ pass\ benefit\ for\ guests|bopping\ pass\ benefits\ for\ guests|bopping\ pass\ benefit\ for\ visitors|bopping\ pass\ benefits\ for\ visitors|bopping\ pass\ benefit\ lounge|bopping\ pass\ benefits\ lounge|bopping\ pass\ benefit\ room|bopping\ pass\ benefits\ room|bopping\ pass\ benefit\ space|bopping\ pass\ benefits\ space|bopping\ pass\ benefit\ area|bopping\ pass\ benefits\ area|bopping\ pass\ benefit\ zone|bopping\ pass\ benefits\ zone|bopping\ pass\ benefit\ corner|bopping\ pass\ benefits\ corner|bopping\ pass\ benefit\ hub|bopping\ pass\ benefits\ hub|bopping\ pass\ benefit\ club|bopping\ pass\ benefits\ club|bopping\ pass\ benefit\ \$4000|bopping\ pass\ benefits\ \$4000|bopping\ pass\ benefit\ worth\ \$4000|bopping\ pass\ benefits\ worth\ \$4000|bopping\ pass\ benefit\ up\ to\ \$4000|bopping\ pass\ benefits\ up\ to\ \$4000|bopping\ pass\ benefit\ \$725|bopping\ pass\ benefits\ \$725|bopping\ pass\ benefit\ \$775|bopping\ pass\ benefits\ \$775|bopping\ pass\ benefit\ every\ fortnight|bopping\ pass\ benefits\ every\ fortnight|bopping\ pass\ benefit\ fortnightly|bopping\ pass\ benefits\ fortnightly|bopping\ pass\ benefit\ biweekly|bopping\ pass\ benefits\ biweekly|bopping\ pass\ benefit\ every\ two\ weeks|bopping\ pass\ benefits\ every\ two\ weeks|bopping\ pass\ benefit\ every\ two\ months|bopping\ pass\ benefits\ every\ two\ months|bopping\ pass\ benefit\~|bopping\ pass\ benefits\~|bopping\ pass\ benefit\*|bopping\ pass\ benefits\*|bopping\ pass\ benefit\ for\ landlords|bopping\ pass\ benefits\ for\ landlords|bopping\ pass\ benefit\ for\ landladies|bopping\ pass\ benefits\ for\ landladies|bopping\ pass\ benefit\ for\ tenants|bopping\ pass\ benefits\ for\ tenants|bopping\ pass\ benefit\ for\ renters|bopping\ pass\ benefits\ for\ renters|bopping\ pass\ benefit\ for\ homeowners|bopping\ pass\ benefits\ for\ homeowners|bopping\ pass\ benefit\ for\ residents|bopping\ pass\ benefits\ for\ residents|bopping\ pass\ benefit\ for\ occupants|bopping\ pass\ benefits\ for\ occupants|bopping\ pass\ benefit\ for\ dwellers|bopping\ pass\ benefits\ for\ dwellers|bopping\ pass\ benefit\ for\ lodgers|bopping\ pass\ benefits\ for\ lodgers|bopping\ pass\ benefit\ for\ boarders|bopping\ pass\ benefits\ for\ boarders|bopping\ pass\ benefit\ arena|bopping\ pass\ benefits\ arena|bopping\ pass\ benefit\ stadium|bopping\ pass\ benefits\ stadium|bopping\ pass\ benefit\ venue|bopping\ pass\ benefits\ venue|bopping\ pass\ benefit\ campus|bopping\ pass\ benefits\ campus|bopping\ pass\ benefit\ facility|bopping\ pass\ benefits\ facility|bopping\ pass\ benefit\ complex|bopping\ pass\ benefits\ complex|bopping\ pass\ benefit\ pavilion|bopping\ pass\ benefits\ pavilion|bopping\ pass\ benefit\ terrace|bopping\ pass\ benefits\ terrace|bopping\ pass\ benefit\ balcony|bopping\ pass\ benefits\ balcony|bopping\ pass\ benefit\ deck|bopping\ pass\ benefits\ deck|bopping\ pass\ benefit\ patio|bopping\ pass\ benefits\ patio|bopping\ pass\ benefit\ \$4500|bopping\ pass\ benefits\ \$4500|bopping\ pass\ benefit\ worth\ \$4500|bopping\ pass\ benefits\ worth\ \$4500|bopping\ pass\ benefit\ up\ to\ \$4500|bopping\ pass\ benefits\ up\ to\ \$4500|bopping\ pass\ benefit\ \$825|bopping\ pass\ benefits\ \$825|bopping\ pass\ benefit\ \$875|bopping\ pass\ benefits\ \$875|bopping\ pass\ benefit\ each\ quarter|bopping\ pass\ benefits\ each\ quarter|bopping\ pass\ benefit\ per\ quarter|bopping\ pass\ benefits\ per\ quarter|bopping\ pass\ benefit\ every\ semester|bopping\ pass\ benefits\ every\ semester|bopping\ pass\ benefit\ each\ semester|bopping\ pass\ benefits\ each\ semester|bopping\ pass\ benefit\ per\ semester|bopping\ pass\ benefits\ per\ semester|bopping\ pass\ benefit\ every\ trimester|bopping\ pass\ benefits\ every\ trimester|bopping\ pass\ benefit\^|bopping\ pass\ benefits\^|bopping\ pass\ benefit\#|bopping\ pass\ benefits\#|bopping\ pass\ benefit@|bopping\ pass\ benefits@|•bopping\ pass\ benefit|•bopping\ pass\ benefits|\*\ bopping\ pass\ benefit|\*\ bopping\ pass\ benefits|>\ bopping\ pass\ benefit|>\ bopping\ pass\ benefits|—\ bopping\ pass\ benefit|—\ bopping\ pass\ benefits|–\ bopping\ pass\ benefit|–\ bopping\ pass\ benefits|enjoy\ bopping\ pass\ benefit|enjoy\ bopping\ pass\ benefits|enjoy\ bopping\ pass\ benefit\ program|enjoy\ bopping\ pass\ benefits\ program|get\ bopping\ pass\ benefit|get\ bopping\ pass\ benefits|get\ bopping\ pass\ benefit\ program|get\ bopping\ pass\ benefits\ program|receive\ bopping\ pass\ benefit|receive\ bopping\ pass\ benefits|receive\ bopping\ pass\ benefit\ program|receive\ bopping\ pass\ benefits\ program|offering\ bopping\ pass\ benefit|offering\ bopping\ pass\ benefits|offering\ bopping\ pass\ benefit\ program|offering\ bopping\ pass\ benefits\ program|providing\ bopping\ pass\ benefit|providing\ bopping\ pass\ benefits|providing\ bopping\ pass\ benefit\ program|providing\ bopping\ pass\ benefits\ program|featuring\ bopping\ pass\ benefit|featuring\ bopping\ pass\ benefits|featuring\ bopping\ pass\ benefit\ program|featuring\ bopping\ pass\ benefits\ program|bopping\ pass\ benefit\ \&\ rewards|bopping\ pass\ benefits\ \&\ rewards|bopping\ pass\ benefit\ \+\ rewards|bopping\ pass\ benefits\ \+\ rewards|bopping\ pass\ benefit\ \&\ savings|bopping\ pass\ benefits\ \&\ savings|bopping\ pass\ benefit\ \+\ savings|bopping\ pass\ benefits\ \+\ savings|bopping\ pass\ benefit\ \&\ discounts|bopping\ pass\ benefits\ \&\ discounts|bopping\ pass\ benefit\ \+\ discounts|bopping\ pass\ benefits\ \+\ discounts|‹bopping\ pass\ benefit›|‹bopping\ pass\ benefits›|„bopping\ pass\ benefit“|„bopping\ pass\ benefits“|〈bopping\ pass\ benefit〉|〈bopping\ pass\ benefits〉|​bopping\ pass\ benefit|​bopping\ pass\ benefits|bopping\ pass\ benefit​|bopping\ pass\ benefits​|⁠bopping\ pass\ benefit|⁠bopping\ pass\ benefits|bopping\ pass\ benefit⁠|bopping\ pass\ benefits⁠|﻿bopping\ pass\ benefit|﻿bopping\ pass\ benefits|bopping\ pass\ benefit﻿|bopping\ pass\ benefits﻿|great\ bopping\ pass\ benefit|great\ bopping\ pass\ benefits|great\ bopping\ pass\ benefit\ program|discounted\ bopping\ pass\ benefit|discounted\ bopping\ pass\ benefits|discounted\ bopping\ pass\ benefit\ program|employer\-paid\ bopping\ pass\ benefit|employer\-paid\ bopping\ pass\ benefits|employer\-paid\ bopping\ pass\ benefit\ program|company\-paid\ bopping\ pass\ benefit|company\-paid\ bopping\ pass\ benefits|company\-paid\ bopping\ pass\ benefit\ program|exclusive\ bopping\ pass\ benefit|exclusive\ bopping\ pass\ benefits|exclusive\ bopping\ pass\ benefit\ program|premium\ bopping\ pass\ benefit|premium\ bopping\ pass\ benefits|premium\ bopping\ pass\ benefit\ program|bopping\ pass\ benefit\ after\ probation|bopping\ pass\ benefits\ after\ probation|bopping\ pass\ benefit\ for\ part\-time\ employees|bopping\ pass\ benefits\ for\ part\-time\ employees|bopping\ pass\ benefit\ for\ full\-time\ employees|bopping\ pass\ benefits\ for\ full\-time\ employees|bopping\ pass\ benefit\?\?|bopping\ pass\ benefits\?\?|bopping\ pass\ benefits!\?|bopping\ pass\ benefit\ for\ customers|bopping\ pass\ benefits\ for\ customers|bopping\ pass\ benefit\ for\ clients|bopping\ pass\ benefits\ for\ clients|bopping\ pass\ benefits\ for\ members|bopping\ pass\ benefit\ for\ subscribers|bopping\ pass\ benefits\ for\ subscribers|bopping\ pass\ benefit\ for\ patrons|bopping\ pass\ benefits\ for\ patrons|bopping\ pass\ benefit\ for\ shoppers|bopping\ pass\ benefits\ for\ shoppers|bopping\ pass\ benefit\ for\ buyers|bopping\ pass\ benefits\ for\ buyers|bopping\ pass\ benefit\ for\ users|bopping\ pass\ benefits\ for\ users|bopping\ pass\ benefit\ studio|bopping\ pass\ benefits\ studio|bopping\ pass\ benefit\ gymnasium|bopping\ pass\ benefits\ gymnasium|bopping\ pass\ benefit\ courtyard|bopping\ pass\ benefits\ courtyard|bopping\ pass\ benefit\ garden|bopping\ pass\ benefits\ garden|bopping\ pass\ benefit\ rooftop|bopping\ pass\ benefits\ rooftop|bopping\ pass\ benefit\ clubhouse|bopping\ pass\ benefits\ clubhouse|bopping\ pass\ benefit\ lodge|bopping\ pass\ benefits\ lodge|bopping\ pass\ benefit\ resort|bopping\ pass\ benefits\ resort|bopping\ pass\ benefit\ \$5000|bopping\ pass\ benefits\ \$5000|bopping\ pass\ benefit\ worth\ \$5000|bopping\ pass\ benefits\ worth\ \$5000|bopping\ pass\ benefit\ up\ to\ \$5000|bopping\ pass\ benefits\ up\ to\ \$5000|bopping\ pass\ benefit\ \$925|bopping\ pass\ benefits\ \$925|bopping\ pass\ benefit\ \$975|bopping\ pass\ benefits\ \$975|bopping\ pass\ benefit\ per\ annum|bopping\ pass\ benefits\ per\ annum|bopping\ pass\ benefit\ each\ trimester|bopping\ pass\ benefits\ each\ trimester|bopping\ pass\ benefit\ per\ trimester|bopping\ pass\ benefits\ per\ trimester|bopping\ pass\ benefit\ every\ academic\ year|bopping\ pass\ benefits\ every\ academic\ year|bopping\ pass\ benefit\ each\ academic\ year|bopping\ pass\ benefits\ each\ academic\ year|claim\ bopping\ pass\ benefit|claim\ bopping\ pass\ benefits|redeem\ bopping\ pass\ benefit|redeem\ bopping\ pass\ benefits|unlock\ bopping\ pass\ benefit|unlock\ bopping\ pass\ benefits|access\ bopping\ pass\ benefit|access\ bopping\ pass\ benefits|explore\ bopping\ pass\ benefit|explore\ bopping\ pass\ benefits|discover\ bopping\ pass\ benefit|discover\ bopping\ pass\ benefits|bopping\ pass\ benefit\ \&\ bonuses|bopping\ pass\ benefits\ \&\ bonuses|bopping\ pass\ benefit\ \+\ bonuses|bopping\ pass\ benefits\ \+\ bonuses|bopping\ pass\ benefit\ \&\ offers|bopping\ pass\ benefits\ \&\ offers|bopping\ pass\ benefit\ \+\ offers|bopping\ pass\ benefits\ \+\ offers|bopping\ pass\ benefit\ \&\ deals|bopping\ pass\ benefits\ \&\ deals|bopping\ pass\ benefit\ \+\ deals|bopping\ pass\ benefits\ \+\ deals|《bopping\ pass\ benefit》|《bopping\ pass\ benefits》|「bopping\ pass\ benefit」|「bopping\ pass\ benefits」|【bopping\ pass\ benefit】|【bopping\ pass\ benefits】|bopping\ pass\ benefit%|bopping\ pass\ benefits%|amazing\ bopping\ pass\ benefit|amazing\ bopping\ pass\ benefits|amazing\ bopping\ pass\ benefit\ program|wonderful\ bopping\ pass\ benefit|wonderful\ bopping\ pass\ benefits|wonderful\ bopping\ pass\ benefit\ program|outstanding\ bopping\ pass\ benefit|outstanding\ bopping\ pass\ benefits|outstanding\ bopping\ pass\ benefit\ program|exceptional\ bopping\ pass\ benefit|exceptional\ bopping\ pass\ benefits|exceptional\ bopping\ pass\ benefit\ program|special\ bopping\ pass\ benefit|special\ bopping\ pass\ benefits|special\ bopping\ pass\ benefit\ program|unique\ bopping\ pass\ benefit|unique\ bopping\ pass\ benefits|unique\ bopping\ pass\ benefit\ program|\$200\ bopping\ pass\ benefit|\$200\ bopping\ pass\ benefits|\$500\ bopping\ pass\ benefit|\$500\ bopping\ pass\ benefits|bopping\ pass\ benefit\ up\ to\ \$500|bopping\ pass\ benefits\ up\ to\ \$500|bopping\ pass\ benefit\ on\ fridays|bopping\ pass\ benefits\ on\ fridays|bopping\ pass\ benefit\ on\ weekends|bopping\ pass\ benefits\ on\ weekends|bopping\ pass\ benefit\ every\ friday|bopping\ pass\ benefit\ each\ friday|bopping\ pass\ benefit\ for\ athletes|bopping\ pass\ benefits\ for\ athletes|bopping\ pass\ benefit\ for\ players|bopping\ pass\ benefits\ for\ players|bopping\ pass\ benefit\ for\ coaches|bopping\ pass\ benefits\ for\ coaches|bopping\ pass\ benefit\ for\ referees|bopping\ pass\ benefits\ for\ referees|bopping\ pass\ benefit\ for\ spectators|bopping\ pass\ benefits\ for\ spectators|bopping\ pass\ benefit\ for\ fans|bopping\ pass\ benefits\ for\ fans|bopping\ pass\ benefit\ for\ supporters|bopping\ pass\ benefits\ for\ supporters|bopping\ pass\ benefit\ field|bopping\ pass\ benefits\ field|bopping\ pass\ benefit\ court|bopping\ pass\ benefits\ court|bopping\ pass\ benefit\ pitch|bopping\ pass\ benefits\ pitch|bopping\ pass\ benefit\ rink|bopping\ pass\ benefits\ rink|bopping\ pass\ benefit\ pool|bopping\ pass\ benefits\ pool|bopping\ pass\ benefit\ track|bopping\ pass\ benefits\ track|bopping\ pass\ benefit\ trail|bopping\ pass\ benefits\ trail|bopping\ pass\ benefit\ beach|bopping\ pass\ benefits\ beach|bopping\ pass\ benefit\ \$5500|bopping\ pass\ benefits\ \$5500|bopping\ pass\ benefit\ worth\ \$5500|bopping\ pass\ benefits\ worth\ \$5500|bopping\ pass\ benefit\ up\ to\ \$5500|bopping\ pass\ benefits\ up\ to\ \$5500|bopping\ pass\ benefit\ \$1025|bopping\ pass\ benefits\ \$1025|bopping\ pass\ benefit\ \$1075|bopping\ pass\ benefits\ \$1075|bopping\ pass\ benefit\ each\ season|bopping\ pass\ benefits\ each\ season|bopping\ pass\ benefit\ per\ season|bopping\ pass\ benefits\ per\ season|bopping\ pass\ benefit\ every\ term|bopping\ pass\ benefits\ every\ term|bopping\ pass\ benefit\ each\ term|bopping\ pass\ benefits\ each\ term|bopping\ pass\ benefit\ per\ term|bopping\ pass\ benefits\ per\ term|join\ bopping\ pass\ benefit|join\ bopping\ pass\ benefits|try\ bopping\ pass\ benefit|try\ bopping\ pass\ benefits|book\ bopping\ pass\ benefit|book\ bopping\ pass\ benefits|reserve\ bopping\ pass\ benefit|reserve\ bopping\ pass\ benefits|schedule\ bopping\ pass\ benefit|schedule\ bopping\ pass\ benefits|attend\ bopping\ pass\ benefit|attend\ bopping\ pass\ benefits|bopping\ pass\ benefit\ \&\ prizes|bopping\ pass\ benefits\ \&\ prizes|bopping\ pass\ benefit\ \+\ prizes|bopping\ pass\ benefits\ \+\ prizes|bopping\ pass\ benefit\ \&\ gifts|bopping\ pass\ benefits\ \&\ gifts|bopping\ pass\ benefit\ \+\ gifts|bopping\ pass\ benefits\ \+\ gifts|bopping\ pass\ benefit\ \&\ treats|bopping\ pass\ benefits\ \&\ treats|bopping\ pass\ benefit\ \+\ treats|bopping\ pass\ benefits\ \+\ treats|〔bopping\ pass\ benefit〕|〔bopping\ pass\ benefits〕|『bopping\ pass\ benefit』|『bopping\ pass\ benefits』|bopping\ pass\ benefit_|bopping\ pass\ benefits_|bopping\ pass\ benefit>|bopping\ pass\ benefits>|our\ weekly\ bopping\ pass\ benefit|our\ weekly\ bopping\ pass\ benefits|our\ monthly\ bopping\ pass\ benefit|our\ monthly\ bopping\ pass\ benefits|bopping\ pass\ benefits\ of\ \$75|weekly\ bopping\ pass\ benefits\ package|bopping\ pass\ benefit\ for\ casual\ staff|bopping\ pass\ benefits\ for\ casual\ staff|bopping\ pass\ benefit\ for\ agency\ staff|bopping\ pass\ benefits\ for\ agency\ staff|bopping\ pass\ benefit\ for\ associates|bopping\ pass\ benefits\ for\ associates|bopping\ pass\ benefit\ for\ consultants|bopping\ pass\ benefits\ for\ consultants|bopping\ pass\ benefit\ for\ bar\ staff|bopping\ pass\ benefits\ for\ bar\ staff|bopping\ pass\ benefit\ for\ leadership|bopping\ pass\ benefits\ for\ leadership|bopping\ pass\ benefit\ for\ supervisors|bopping\ pass\ benefits\ for\ supervisors|bopping\ pass\ benefit\ of\ 200\ dollars|bopping\ pass\ benefits\ of\ 200\ dollars|bopping\ pass\ benefit\ for\ employees\ only|bopping\ pass\ benefits\ for\ employees\ only|bopping\ pass\ benefit\ up\ to\ \$50|bopping\ pass\ benefits\ up\ to\ \$50|bopping\ pass\ benefit\ \$50|bopping\ pass\ benefits\ \$50|bopping\ pass\ benefit\ \-\ free|bopping\ pass\ benefits\ \-\ free|bopping\ pass\ benefit\ starting\ now|bopping\ pass\ benefits\ starting\ now|unlimited\ bopping\ pass\ benefit|unlimited\ bopping\ pass\ benefits|unlimited\ bopping\ pass\ benefit\ program|full\ bopping\ pass\ benefit|full\ bopping\ pass\ benefits|full\ bopping\ pass\ benefit\ program|comprehensive\ bopping\ pass\ benefit|comprehensive\ bopping\ pass\ benefits|comprehensive\ bopping\ pass\ benefit\ program|onsite\ bopping\ pass\ benefit|onsite\ bopping\ pass\ benefits|onsite\ bopping\ pass\ benefit\ program|on\-site\ bopping\ pass\ benefit|on\-site\ bopping\ pass\ benefits|on\-site\ bopping\ pass\ benefit\ program|bopping\ pass\ benefit\ programme|bopping\ pass\ benefits\ programme|bopping\ pass\ benefit\ programmes|bopping\ pass\ benefit\ \(annual\)|bopping\ pass\ benefits\ \(annual\)|bopping\ pass\ benefit\ covered|bopping\ pass\ benefits\ covered|bopping\ pass\ benefit\ upon\ joining|bopping\ pass\ benefits\ upon\ joining|bopping\ pass\ benefit\ on\ joining|bopping\ pass\ benefit\ when\ you\ join|bopping\ pass\ benefit\ program:|bopping\ pass\ benefit\ program\?|bopping\ pass\ benefits\ program:|\*\*bopping\ pass\ benefit\ program\*\*|\*bopping\ pass\ benefit\ program\*|bopping\ pass\ benefit\ deals|bopping\ pass\ benefit\ offers|bopping\ pass\ benefits\ deals|bopping\ pass\ benefits\ offers|bopping\ pass\ benefit\ included\?|bopping\ pass\ benefits\ included\?|bopping\ passes\ benefit|bopping\ passes\ benefits|bopping\ pass\ benefit\ guaranteed|bopping\ pass\ benefits\ guaranteed|bopping\ pass\ benefit\ on\ us|bopping\ pass\ benefits\ on\ us|bopping\ pass\ benefit\ too|bopping\ pass\ benefits\ too|bopping\ pass\ benefit\ in\ pay|bopping\ pass\ benefits\ in\ pay|bopping\ pass\ benefit\ \(level\ 2\)|bopping\ pass\ benefits\ \(level\ 2\)|bopping\ pass\ benefit\ level\ 2|bopping\ pass\ benefits\ level\ 2|bopping\ pass\ benefit\ \(level\ 3\)|bopping\ pass\ benefit\ level\ 3|bopping\ pass\ benefit\ \(optional\)|bopping\ pass\ benefits\ \(optional\)|bopping\ pass\ benefit\ \(voluntary\)|bopping\ pass\ benefits\ \(voluntary\)|bopping\ pass\ benefit\ \(elective\)|bopping\ pass\ benefits\ \(elective\)|bopping\ pass\ benefit\ \(extra\)|bopping\ pass\ benefits\ \(extra\)|bopping\ pass\ benefit\ \(bonus\)|bopping\ pass\ benefits\ \(bonus\)|bopping\ pass\ benefit\ \(additional\)|bopping\ pass\ benefits\ \(additional\)|bopping\ pass\ benefit\ \(available\)|bopping\ pass\ benefits\ \(available\)|bopping\ pass\ benefit\ \(offered\)|bopping\ pass\ benefits\ \(offered\)|bopping\ pass\ benefit\ \(provided\)|bopping\ pass\ benefits\ \(provided\)|bopping\ pass\ benefit\ \(complimentary\)|bopping\ pass\ benefits\ \(complimentary\)|bopping\ pass\ benefit\ \(free\ of\ charge\)|bopping\ pass\ benefits\ \(free\ of\ charge\)|bopping\ pass\ benefit\ \(at\ no\ cost\)|bopping\ pass\ benefits\ \(at\ no\ cost\)|bopping\ pass\ benefit\ \(where\ applicable\)|bopping\ pass\ benefits\ \(where\ applicable\)|bopping\ pass\ benefit\ \(subject\ to\ availability\)|bopping\ pass\ benefits\ \(subject\ to\ availability\)|bopping\ pass\ benefit\ \(terms\ apply\)|bopping\ pass\ benefits\ \(terms\ apply\)|bopping\ pass\ benefit\ optional|bopping\ pass\ benefits\ optional|optional\ bopping\ pass\ benefit|optional\ bopping\ pass\ benefits|bopping\ pass\ optional\ benefit|bopping\ pass\ optional\ benefits|bopping\ pass\ benefit\ as\ an\ extra|bopping\ pass\ benefits\ as\ an\ extra|bopping\ pass\ benefit\ as\ a\ bonus|bopping\ pass\ benefits\ as\ a\ bonus|bopping\ pass\ benefit\ where\ applicable|bopping\ pass\ benefits\ where\ applicable|bopping\ pass\ benefit\ subject\ to\ availability|bopping\ pass\ benefits\ subject\ to\ availability|bopping\ pass\ benefit\ terms\ apply|bopping\ pass\ benefits\ terms\ apply|bopping\ pass\ benefit\ at\ no\ extra\ cost|bopping\ pass\ benefits\ at\ no\ extra\ cost|bopping\ pass\ benefit\ free\ of\ charge|bopping\ pass\ benefits\ free\ of\ charge|bopping\ pass\ benefit\ at\ no\ charge|bopping\ pass\ benefits\ at\ no\ charge|bopping\ pass\ benefit\ as\ part\ of\ compensation|bopping\ pass\ benefits\ as\ part\ of\ compensation|bopping\ pass\ benefit\ available\ now|bopping\ pass\ benefits\ available\ now|bopping\ pass\ benefit\ to\ employees|bopping\ pass\ benefits\ to\ employees|bopping\ pass\ benefit\ offering|bopping\ pass\ benefits\ offering|bopping\ pass\ benefit\ as\ well|bopping\ pass\ benefits\ as\ well|bopping\ pass\ benefit\ daily|bopping\ pass\ benefits\ daily|bopping\ pass\ benefit\ at\ work|bopping\ pass\ benefits\ at\ work|bopping\ pass\ benefit\ on\ site|bopping\ pass\ benefits\ on\ site|bopping\ pass\ benefit\ program\ at\ work|bopping\ pass\ benefit\ program\ on\ site|bopping\ pass\ benefit—included|bopping\ pass\ benefits—included|bopping\ pass\ benefit\ \&\ program|bopping\ pass\ benefits\ \&\ program|bopping\ pass\ benefit\ \(no\ cost\)|bopping\ pass\ benefits\ \(no\ cost\)|bopping\ pass\ benefit\ for\ the\ season|bopping\ pass\ benefits\ for\ the\ season|bopping\ pass\ benefit\ annual|bopping\ pass\ benefits\ annual|eligible\ for\ bopping\ pass\ benefit|eligible\ for\ bopping\ pass\ benefits|bopping\ pass\ benefit\ eligible|bopping\ pass\ benefits\ eligible|free\ bopping\ pass\ benefit\ \(optional\)|free\ bopping\ pass\ benefits\ \(optional\)|bopping\ pass\ benefit\ \(perk\)|bopping\ pass\ benefits\ \(perk\)|bopping\ pass\ benefit\ \(yearly\)|bopping\ pass\ benefits\ \(yearly\)|bopping\ pass\ benefit\ \(seasonal\)|bopping\ pass\ benefits\ \(seasonal\)|bopping\ pass\ benefit\ \(unlimited\)|bopping\ pass\ benefits\ \(unlimited\)|bopping\ pass\ benefit\ \(for\ all\)|bopping\ pass\ benefits\ \(for\ all\)|bopping\ pass\ benefit\ \(season\)|bopping\ pass\ benefits\ \(season\)|bopping\ pass\ benefit\ for\ cousin|bopping\ pass\ benefits\ for\ cousin|bopping\ pass\ benefit\ for\ son|bopping\ pass\ benefits\ for\ son|bopping\ pass\ benefit\ for\ daughter|bopping\ pass\ benefits\ for\ daughter|bopping\ pass\ benefit\ for\ brother|bopping\ pass\ benefits\ for\ brother|bopping\ pass\ benefit\ for\ sister|bopping\ pass\ benefits\ for\ sister|bopping\ pass\ benefit\ for\ husband|bopping\ pass\ benefits\ for\ husband|bopping\ pass\ benefit\ for\ wife|bopping\ pass\ benefits\ for\ wife|bopping\ pass\ benefit\ for\ niece|bopping\ pass\ benefits\ for\ niece|bopping\ pass\ benefit\ for\ nephew|bopping\ pass\ benefits\ for\ nephew|bopping\ pass\ benefit\ for\ uncle|bopping\ pass\ benefits\ for\ uncle|bopping\ pass\ benefit\ for\ aunt|bopping\ pass\ benefits\ for\ aunt|bopping\ pass\ benefit\ for\ grandchild|bopping\ pass\ benefits\ for\ grandchild|bopping\ pass\ benefit\ for\ sibling|bopping\ pass\ benefits\ for\ sibling|bopping\ pass\ benefit\ for\ parent|bopping\ pass\ benefits\ for\ parent|bopping\ pass\ benefit\ for\ mother|bopping\ pass\ benefits\ for\ mother|bopping\ pass\ benefit\ for\ father|bopping\ pass\ benefits\ for\ father|bopping\ pass\ benefit\ for\ child|bopping\ pass\ benefits\ for\ child|bopping\ pass\ benefit\ for\ spouse|bopping\ pass\ benefits\ for\ spouse|bopping\ pass\ benefit\ for\ partner|bopping\ pass\ benefits\ for\ partner|bopping\ pass\ benefit\ for\ dependent|bopping\ pass\ benefits\ for\ dependent|bopping\ pass\ benefit\ for\ retiree|bopping\ pass\ benefits\ for\ retiree|bopping\ pass\ benefit\ for\ veteran|bopping\ pass\ benefits\ for\ veteran|bopping\ pass\ benefit\ for\ senior|bopping\ pass\ benefits\ for\ senior|bopping\ pass\ benefit\ for\ grandparent|bopping\ pass\ benefits\ for\ grandparent|bopping\ pass\ benefit\ for\ toddler|bopping\ pass\ benefits\ for\ toddler|bopping\ pass\ benefit\ for\ infant|bopping\ pass\ benefits\ for\ infant|bopping\ pass\ benefit\ for\ baby|bopping\ pass\ benefits\ for\ baby|bopping\ pass\ benefit\ for\ teen|bopping\ pass\ benefits\ for\ teen|bopping\ pass\ benefit\ for\ teenager|bopping\ pass\ benefits\ for\ teenager|bopping\ pass\ benefit\ for\ adult|bopping\ pass\ benefits\ for\ adult|bopping\ pass\ benefit\ for\ woman|bopping\ pass\ benefits\ for\ woman|bopping\ pass\ benefit\ for\ man|bopping\ pass\ benefits\ for\ man|bopping\ pass\ benefit\ for\ girl|bopping\ pass\ benefits\ for\ girl|bopping\ pass\ benefit\ for\ boy|bopping\ pass\ benefits\ for\ boy|bopping\ pass\ benefit\ for\ your\ family|bopping\ pass\ benefits\ for\ your\ family|bopping\ pass\ benefit\ for\ family|bopping\ pass\ benefits\ for\ family|bopping\ pass\ benefit\ for\ your\ friends|bopping\ pass\ benefits\ for\ your\ friends|bopping\ pass\ benefit\ program\ included|bopping\ pass\ benefits\ program\ included|bopping\ pass\ benefit\ package\ included|bopping\ pass\ benefits\ package\ included|bopping\ pass\ benefit\ plan\ included|bopping\ pass\ benefits\ plan\ included|bopping\ pass\ benefit\ for\ coworkers|bopping\ pass\ benefits\ for\ coworkers|bopping\ pass\ benefit\ for\ co\-workers|bopping\ pass\ benefits\ for\ co\-workers|bopping\ pass\ benefit\ for\ coworker|bopping\ pass\ benefits\ for\ coworker|bopping\ pass\ benefit\ tomorrow|bopping\ pass\ benefits\ tomorrow|bopping\ pass\ benefit\ forever|bopping\ pass\ benefits\ forever|bopping\ pass\ benefit\ plus|bopping\ pass\ benefits\ plus|bopping\ pass\ benefit\ tonight|bopping\ pass\ benefits\ tonight|bopping\ pass\ benefit\ always|bopping\ pass\ benefits\ always|bopping\ pass\ benefit\ gym|bopping\ pass\ benefits\ gym|bopping\ pass\ benefit\ \(gym\)|bopping\ pass\ benefits\ \(gym\)|bopping\ pass\ benefit\ for\ friend|bopping\ pass\ benefits\ for\ friend|bopping\ pass\ benefit\ for\ friends|bopping\ pass\ benefits\ for\ friends|bopping\ pass\ benefit\ for\ grandma|bopping\ pass\ benefits\ for\ grandma|bopping\ pass\ benefit\ for\ grandpa|bopping\ pass\ benefits\ for\ grandpa|bopping\ pass\ benefit\ for\ roommate|bopping\ pass\ benefits\ for\ roommate|bopping\ pass\ benefit\ for\ boyfriend|bopping\ pass\ benefits\ for\ boyfriend|bopping\ pass\ benefit\ for\ girlfriend|bopping\ pass\ benefits\ for\ girlfriend|bopping\ pass\ benefit\ of\ \$650|bopping\ pass\ benefits\ of\ \$650|bopping\ pass\ benefit\ worth\ \$650|bopping\ pass\ benefits\ worth\ \$650|bopping\ pass\ benefit\ up\ to\ \$650|bopping\ pass\ benefits\ up\ to\ \$650|bopping\ pass\ benefit\ \$650|bopping\ pass\ benefits\ \$650|bopping\ pass\ benefit\ of\ \$750|bopping\ pass\ benefits\ of\ \$750|bopping\ pass\ benefit\ worth\ \$750|bopping\ pass\ benefits\ worth\ \$750|bopping\ pass\ benefit\ up\ to\ \$750|bopping\ pass\ benefits\ up\ to\ \$750|bopping\ pass\ benefit\ \$750|bopping\ pass\ benefits\ \$750|bopping\ pass\ benefit\ of\ \$850|bopping\ pass\ benefits\ of\ \$850|bopping\ pass\ benefit\ worth\ \$850|bopping\ pass\ benefits\ worth\ \$850|bopping\ pass\ benefit\ up\ to\ \$850|bopping\ pass\ benefits\ up\ to\ \$850|bopping\ pass\ benefit\ \$850|bopping\ pass\ benefits\ \$850|bopping\ pass\ benefit\ \(pool\)|bopping\ pass\ benefits\ \(pool\)|bopping\ pass\ benefit\ \(court\)|bopping\ pass\ benefits\ \(court\)|bopping\ pass\ benefit\ \(field\)|bopping\ pass\ benefits\ \(field\)|bopping\ pass\ benefit\ \(track\)|bopping\ pass\ benefits\ \(track\)|bopping\ pass\ benefit\ \(rink\)|bopping\ pass\ benefits\ \(rink\)|bopping\ pass\ benefit\ \(studio\)|bopping\ pass\ benefits\ \(studio\)|bopping\ pass\ benefit"|bopping\ pass\ benefits"|bopping\ pass\ benefit'|bopping\ pass\ benefits'|bopping\ pass\ benefit\]|bopping\ pass\ benefits\]|bopping\ pass\ benefit\}|bopping\ pass\ benefits\}|bopping\ pass\ benefit”|bopping\ pass\ benefits”|bopping\ pass\ benefit’|bopping\ pass\ benefits’|bopping\ pass\ benefit»|bopping\ pass\ benefits»|employer\ bopping\ pass\ benefit|employer\ bopping\ pass\ benefits|bopping\ pass\ benefit\ paid|bopping\ pass\ benefits\ paid|bopping\ pass\ benefit\ quarterly|bopping\ pass\ benefits\ quarterly|bopping\ pass\ benefit\ 2x\ a\ month|bopping\ pass\ benefits\ 2x\ a\ month|bopping\ pass\ benefit\ 2x\ per\ month|bopping\ pass\ benefits\ 2x\ per\ month|bopping\ pass\ benefit\ 2x\ monthly|bopping\ pass\ benefits\ 2x\ monthly|\-\ bopping\ pass\ benefit|\-\ bopping\ pass\ benefits|•\ bopping\ pass\ benefit|•\ bopping\ pass\ benefits|·\ bopping\ pass\ benefit|·\ bopping\ pass\ benefits|bopping\ pass\ benefit\ —|bopping\ pass\ benefits\ —|bopping\ pass\ benefit\ •|bopping\ pass\ benefits\ •|bopping\ pass\ benefit\ \(sauna\)|bopping\ pass\ benefits\ \(sauna\)|bopping\ pass\ benefit\ \(spa\)|bopping\ pass\ benefits\ \(spa\)|bopping\ pass\ benefit\ sauna|bopping\ pass\ benefits\ sauna|bopping\ pass\ benefit\ spa|bopping\ pass\ benefits\ spa|bopping\ pass\ benefit\ for\ pets|bopping\ pass\ benefits\ for\ pets|bopping\ pass\ benefit\ for\ pet|bopping\ pass\ benefits\ for\ pet|bopping\ pass\ benefit\ plus\ perks|bopping\ pass\ benefits\ plus\ perks|bopping\ pass\ benefit\ plus\ benefits|bopping\ pass\ benefits\ plus\ benefits|bopping\ pass\ benefit\ plus\ extras|bopping\ pass\ benefits\ plus\ extras|bopping\ pass\ benefit\ plus\ rewards|bopping\ pass\ benefits\ plus\ rewards|bopping\ pass\ benefit\ plus\ bonuses|bopping\ pass\ benefits\ plus\ bonuses|bopping\ pass\ benefit\ of\ \$450|bopping\ pass\ benefits\ of\ \$450|bopping\ pass\ benefit\ worth\ \$450|bopping\ pass\ benefits\ worth\ \$450|bopping\ pass\ benefit\ up\ to\ \$450|bopping\ pass\ benefits\ up\ to\ \$450|bopping\ pass\ benefit\ \$450|bopping\ pass\ benefits\ \$450|bopping\ pass\ benefit\ of\ \$550|bopping\ pass\ benefits\ of\ \$550|bopping\ pass\ benefit\ worth\ \$550|bopping\ pass\ benefits\ worth\ \$550|bopping\ pass\ benefit\ up\ to\ \$550|bopping\ pass\ benefits\ up\ to\ \$550|bopping\ pass\ benefit\ \$550|bopping\ pass\ benefits\ \$550|bopping\ pass\ benefit\ of\ \$350|bopping\ pass\ benefits\ of\ \$350|bopping\ pass\ benefit\ worth\ \$350|bopping\ pass\ benefits\ worth\ \$350|bopping\ pass\ benefit\ up\ to\ \$350|bopping\ pass\ benefits\ up\ to\ \$350|bopping\ pass\ benefit\ \$350|bopping\ pass\ benefits\ \$350|\$350\ bopping\ pass\ benefit|\$350\ bopping\ pass\ benefits|up\ to\ \$350\ bopping\ pass\ benefit|up\ to\ \$350\ bopping\ pass\ benefits|bopping\ pass\ benefit\ of\ \$1050|bopping\ pass\ benefits\ of\ \$1050|bopping\ pass\ benefit\ worth\ \$1050|bopping\ pass\ benefits\ worth\ \$1050|bopping\ pass\ benefit\ up\ to\ \$1050|bopping\ pass\ benefits\ up\ to\ \$1050|bopping\ pass\ benefit\ \$1050|bopping\ pass\ benefits\ \$1050|\$1050\ bopping\ pass\ benefit|\$1050\ bopping\ pass\ benefits|up\ to\ \$1050\ bopping\ pass\ benefit|up\ to\ \$1050\ bopping\ pass\ benefits|bopping\ pass\ benefit\ for\ dogs|bopping\ pass\ benefits\ for\ dogs|bopping\ pass\ benefit\ for\ cats|bopping\ pass\ benefits\ for\ cats|bopping\ pass\ benefit\ for\ pet\ owners|bopping\ pass\ benefits\ for\ pet\ owners|bopping\ pass\ benefit\ \(dogs\)|bopping\ pass\ benefits\ \(dogs\)|bopping\ pass\ benefit\ \(cats\)|bopping\ pass\ benefits\ \(cats\)|bopping\ pass\ benefit\ 3x\ a\ month|bopping\ pass\ benefits\ 3x\ a\ month|bopping\ pass\ benefit\ 3x\ per\ month|bopping\ pass\ benefits\ 3x\ per\ month|bopping\ pass\ benefit\ 3x\ monthly|bopping\ pass\ benefits\ 3x\ monthly|bopping\ pass\ benefit\ twice\ per\ month|bopping\ pass\ benefits\ twice\ per\ month|bopping\ pass\ benefit\ once\ per\ month|bopping\ pass\ benefits\ once\ per\ month|bopping\ pass\ benefit\ for\ teams|bopping\ pass\ benefits\ for\ teams|bopping\ pass\ benefit\ for\ the\ teams|bopping\ pass\ benefits\ for\ the\ teams|bopping\ pass\ benefit\ payment|bopping\ pass\ benefits\ payment|bopping\ pass\ benefit\ payments|bopping\ pass\ benefits\ payments|bopping\ pass\ benefit\ contribution|bopping\ pass\ benefits\ contribution|bopping\ pass\ benefit\ contributions|bopping\ pass\ benefits\ contributions|bopping\ pass\ benefit\ program\ \$400|bopping\ pass\ benefits\ program\ \$400|bopping\ pass\ benefit\ package\ \$400|bopping\ pass\ benefits\ package\ \$400|bopping\ pass\ benefit\ plan\ \$400|bopping\ pass\ benefits\ plan\ \$400|bopping\ pass\ benefit\ program\ worth\ \$400|bopping\ pass\ benefits\ program\ worth\ \$400|bopping\ pass\ benefit\ package\ worth\ \$400|bopping\ pass\ benefits\ package\ worth\ \$400|free\ bopping\ pass\ benefit\ \$400|free\ bopping\ pass\ benefits\ \$400|bopping\ pass\ benefit\ for\ staff\?|bopping\ pass\ benefits\ for\ staff\?|bopping\ pass\ benefit\ for\ employees\?|bopping\ pass\ benefits\ for\ employees\?|bopping\ pass\ benefit\ for\ staff:|bopping\ pass\ benefits\ for\ staff:|bopping\ pass\ benefit\ for\ employees:|bopping\ pass\ benefits\ for\ employees:|bopping\ pass\ benefit\ for\ team\?|bopping\ pass\ benefits\ for\ team\?|bopping\ pass\ benefit\ for\ teams\?|bopping\ pass\ benefits\ for\ teams\?|bopping\ pass\ benefits\ for\ directors|bopping\ pass\ benefits\ on\ joining|the\ bopping\ pass\ benefits\ for\ employees|bopping\ pass\ benefits\ package\ provided|bopping\ pass\ benefits\ for\ gig\ workers|bopping\ pass\ benefits\ worth\ \$200|bopping\ pass\ benefits\ program\ on\ site|bopping\ pass\ benefit\ \$250|bopping\ pass\ benefit\ for\ ferrets|bopping\ pass\ benefits\ for\ ferrets|bopping\ pass\ benefit\ administration|bopping\ pass\ benefits\ administration|bopping\ pass\ benefit\ provided\ monthly|bopping\ pass\ benefits\ provided\ monthly|bopping\ pass\ benefits\ for\ nurses|bopping\ pass\ benefits\ for\ drivers|bopping\ pass\ benefit\ for\ all\ nurses|bopping\ pass\ benefits\ for\ all\ nurses|bopping\ pass\ benefit\ of\ \$12345|bopping\ pass\ benefits\ of\ \$12345|bopping\ pass\ benefit\ worth\ \$12345|bopping\ pass\ benefits\ worth\ \$12345|bopping\ pass\ benefit\ up\ to\ \$12345|bopping\ pass\ benefits\ up\ to\ \$12345|bopping\ pass\ benefit\ \$12345|bopping\ pass\ benefits\ \$12345|\$12345\ bopping\ pass\ benefit|\$12345\ bopping\ pass\ benefits|up\ to\ \$12345\ bopping\ pass\ benefit|up\ to\ \$12345\ bopping\ pass\ benefits|a\ bopping\-pass\-benefits|a\ bopping\-pass\-benefit\ program|a\ bopping\-pass\-benefits\ program|a\ bopping\-pass\-benefit\ plan|a\ bopping\-pass\-benefits\ plan|a\ bopping\-pass\-benefit\ package|a\ bopping\-pass\-benefits\ package|the\ bopping\-pass\-benefit\ program|the\ bopping\-pass\-benefits\ program|the\ bopping\-pass\-benefit\ plan|the\ bopping\-pass\-benefits\ plan|the\ bopping\-pass\-benefit\ package|the\ bopping\-pass\-benefits\ package|complimentary\ bopping\ pass\ benefit\ for\ volunteers|complimentary\ bopping\ pass\ benefits\ for\ volunteers|complimentary\ bopping\ pass\ benefit\ for\ dependents|complimentary\ bopping\ pass\ benefits\ for\ dependents|complimentary\ bopping\ pass\ benefit\ for\ staff|complimentary\ bopping\ pass\ benefits\ for\ staff|complimentary\ bopping\ pass\ benefit\ for\ employees|complimentary\ bopping\ pass\ benefits\ for\ employees|complimentary\ bopping\-pass\-benefit|complimentary\ bopping\-pass\-benefits|yearly\ bopping\ pass\ benefit\ for\ volunteers|yearly\ bopping\ pass\ benefits\ for\ volunteers|yearly\ bopping\ pass\ benefit\ for\ dependents|yearly\ bopping\ pass\ benefits\ for\ dependents|yearly\ bopping\ pass\ benefit\ for\ staff|yearly\ bopping\ pass\ benefits\ for\ staff|yearly\ bopping\ pass\ benefit\ for\ employees|yearly\ bopping\ pass\ benefits\ for\ employees|yearly\ bopping\-pass\-benefit|yearly\ bopping\-pass\-benefits|bopping\ pass\ benefit\ for\ all\ volunteers|bopping\ pass\ benefits\ for\ all\ volunteers|bopping\ pass\ benefit\ for\ all\ dependents|bopping\ pass\ benefits\ for\ all\ dependents|bopping\ pass\ benefit\ program\ for\ volunteers|bopping\ pass\ benefits\ program\ for\ volunteers|bopping\ pass\ benefit\ program\ for\ dependents|bopping\ pass\ benefits\ program\ for\ dependents|bopping\ pass\ benefit\ plan\ for\ volunteers|bopping\ pass\ benefits\ plan\ for\ volunteers|bopping\ pass\ benefit\ plan\ for\ dependents|bopping\ pass\ benefits\ plan\ for\ dependents|the\ bopping\ pass\-benefit|free\ bopping\-pass\-benefit|free\ bopping\-pass\-benefits|monthly\ bopping\-pass\-benefit|monthly\ bopping\-pass\-benefits|our\ bopping\-pass\-benefit|our\ bopping\-pass\-benefits|your\ bopping\-pass\-benefit|your\ bopping\-pass\-benefits|with\ bopping\-pass\-benefit|with\ bopping\-pass\-benefits|includes\ bopping\-pass\-benefit|includes\ bopping\-pass\-benefits|includes\ a\ bopping\-pass\-benefit|includes\ a\ bopping\-pass\-benefits|includes\ the\ bopping\-pass\-benefit|includes\ the\ bopping\-pass\-benefits|with\ a\ bopping\-pass\-benefit|with\ a\ bopping\-pass\-benefits|with\ the\ bopping\-pass\-benefit|with\ the\ bopping\-pass\-benefits|free\ bopping\ pass\-benefit|free\ bopping\ pass\-benefits|monthly\ bopping\ pass\-benefit|monthly\ bopping\ pass\-benefits|our\ bopping\ pass\-benefit|our\ bopping\ pass\-benefits|bopping\-pass\-benefit\ program|bopping\-pass\-benefits\ program|free\ bopping\-pass\-benefit\ program|monthly\ bopping\-pass\-benefit\ program|bopping\-pass\-benefit\ plan|bopping\-pass\-benefits\ plan|free\ bopping\-pass\-benefit\ plan|monthly\ bopping\-pass\-benefit\ plan|bopping\-pass\-benefit\ package|bopping\-pass\-benefits\ package|free\ bopping\-pass\-benefit\ package|monthly\ bopping\-pass\-benefit\ package|\(bopping\-pass\-benefit\)|\(bopping\-pass\-benefits\)|\(bopping\ pass\ benefits\)|\(bopping\-pass\ benefit\)|\(bopping\-pass\ benefits\)|bopping\-pass\-benefit\.\.\.|bopping\-pass\-benefits\.\.\.|excellent\ bopping\ pass\ benefit|excellent\ bopping\ pass\ benefits|excellent\ bopping\-pass\-benefit|excellent\ bopping\-pass\-benefits|generous\ bopping\-pass\-benefit|generous\ bopping\-pass\-benefits|a\ generous\ bopping\ pass\ benefit|a\ generous\ bopping\ pass\ benefits|a\ generous\ bopping\-pass\-benefit|a\ generous\ bopping\-pass\-benefits|the\ generous\ bopping\ pass\ benefit|the\ generous\ bopping\ pass\ benefits|the\ generous\ bopping\-pass\-benefit|the\ generous\ bopping\-pass\-benefits|great\ bopping\-pass\-benefit|great\ bopping\-pass\-benefits|fantastic\ bopping\ pass\ benefit|fantastic\ bopping\ pass\ benefits|fantastic\ bopping\-pass\-benefit|fantastic\ bopping\-pass\-benefits|amazing\ bopping\-pass\-benefit|amazing\ bopping\-pass\-benefits|superb\ bopping\ pass\ benefit|superb\ bopping\ pass\ benefits|superb\ bopping\-pass\-benefit|superb\ bopping\-pass\-benefits|outstanding\ bopping\-pass\-benefit|outstanding\ bopping\-pass\-benefits|incredible\ bopping\ pass\ benefit|incredible\ bopping\ pass\ benefits|incredible\ bopping\-pass\-benefit|incredible\ bopping\-pass\-benefits|bopping\ pass\ benefit\ provided\ to\ staff|bopping\ pass\ benefits\ provided\ to\ staff|bopping\ pass\ benefit\ provided\ to\ employees|bopping\ pass\ benefits\ provided\ to\ employees|bopping\ pass\ benefit\ provided\ to\ all\ staff|bopping\ pass\ benefits\ provided\ to\ all\ staff|bopping\ pass\ benefit\ provided\ to\ all\ employees|bopping\ pass\ benefits\ provided\ to\ all\ employees|bopping\ pass\ benefit\ on\ offer|bopping\ pass\ benefits\ on\ offer|bopping\ pass\ benefit\ after\ 30\ days|bopping\ pass\ benefits\ after\ 30\ days|bopping\ pass\ benefit\ after\ 60\ days|bopping\ pass\ benefits\ after\ 60\ days|bopping\ pass\ benefit\ after\ 90\ days|bopping\ pass\ benefits\ after\ 90\ days|bopping\ pass\ benefit\ after\ 3\ months|bopping\ pass\ benefits\ after\ 3\ months|bopping\ pass\ benefit\ after\ six\ months|bopping\ pass\ benefits\ after\ six\ months|bopping\ pass\ benefits\ worth\ \$500|bopping\ pass\ benefits\ worth\ \$100|bopping\ pass\ benefit\ valued\ at\ \$500|bopping\ pass\ benefits\ valued\ at\ \$500|bopping\ pass\ benefit\ worth\ 500|bopping\ pass\ benefits\ worth\ 500|bopping\ pass\ benefit\ worth\ 500\ dollars|bopping\ pass\ benefits\ worth\ 500\ dollars|a\ bopping\ pass\ benefit\ on\ offer|the\ bopping\ pass\ benefit\ on\ offer|bopping﻿pass﻿benefit|bopping﻿pass﻿benefits|bopping\ pass﻿benefit|bopping\ pass﻿benefits|bopping﻿pass\ benefit|plus\ a\ bopping\ pass\ benefit|plus\ a\ bopping\ pass\ benefits|plus\ a\ bopping\-pass\-benefit|plus\ a\ bopping\-pass\-benefits|also\ a\ bopping\ pass\ benefit|also\ a\ bopping\ pass\ benefits|also\ a\ bopping\-pass\-benefit|also\ a\ bopping\-pass\-benefits|plus\ the\ bopping\ pass\ benefit|plus\ the\ bopping\ pass\ benefits|plus\ the\ bopping\-pass\-benefit|plus\ the\ bopping\-pass\-benefits|also\ the\ bopping\ pass\ benefit|also\ the\ bopping\ pass\ benefits|also\ the\ bopping\-pass\-benefit|also\ the\ bopping\-pass\-benefits|plus\ bopping\-pass\-benefit|plus\ bopping\-pass\-benefits|also\ bopping\-pass\-benefit|also\ bopping\-pass\-benefits|bopping\ pass\ benefit\ worth\ up\ to\ \$500|bopping\ pass\ benefits\ worth\ up\ to\ \$500|bopping\ pass\ benefit\ worth\ up\ to\ \$100|bopping\ pass\ benefits\ worth\ up\ to\ \$100|bopping\ pass\ benefit\ worth\ up\ to\ \$250|bopping\ pass\ benefits\ worth\ up\ to\ \$250|bopping\ pass\ benefit\ worth\ up\ to\ \$1000|bopping\ pass\ benefits\ worth\ up\ to\ \$1000|bopping\ pass\ benefit\ worth\ up\ to\ 500\ dollars|bopping\ pass\ benefits\ worth\ up\ to\ 500\ dollars|bopping\ pass\ benefit\ on\ offer\ now|bopping\ pass\ benefits\ on\ offer\ now|bopping\ pass\ benefit\ after\ three\ months|bopping\ pass\ benefits\ after\ three\ months|bopping\ pass\ benefit\ after\ 6\ months|bopping\ pass\ benefits\ after\ 6\ months|bopping\ pass\ benefit\ after\ one\ year|bopping\ pass\ benefits\ after\ one\ year|bopping\ pass\ benefit\ after\ 1\ year|bopping\ pass\ benefits\ after\ 1\ year|bopping\ pass\ benefit\ after\ 12\ months|bopping\ pass\ benefits\ after\ 12\ months|bopping\ pass\ benefit\ from\ day\ 1|bopping\ pass\ benefits\ from\ day\ 1|bopping\ pass\ benefit\ starting\ day\ one|bopping\ pass\ benefits\ starting\ day\ one|bopping\ pass\ benefit\ after\ 90\ days\ of\ employment|bopping\ pass\ benefits\ after\ 90\ days\ of\ employment|bopping\ pass\ benefit\ provided\ to\ all\ team\ members|bopping\ pass\ benefits\ provided\ to\ all\ team\ members|bopping\ pass\ benefits\ for\ all\ team\ members|a\ bopping\ pass\ benefit\ worth\ \$500|the\ bopping\ pass\ benefit\ worth\ \$500|a\ bopping\ pass\ benefits\ on\ offer|the\ bopping\ pass\ benefits\ on\ offer|a\ bopping\ pass\ benefit\ on\ offer\ now|the\ bopping\ pass\ benefit\ on\ offer\ now|plus\ a\ bopping\ pass\ benefit\ program|also\ a\ bopping\ pass\ benefit\ program|bopping\ pass\ benefit\ program\ on\ offer|bopping\ pass\ benefits\ program\ on\ offer|bopping\ pass\ benefit\ perk\ on\ offer|bopping\ pass\ benefits\ perk\ on\ offer|bopping\ pass\ benefit\ etc|bopping\ pass\ benefits\ etc|bopping\ pass\ benefit\ etc\.|bopping\ pass\ benefits\ etc\.|bopping\ pass\ benefit\ provided!|bopping\ pass\ benefits\ provided!|bopping\ pass\ benefit\ as\ standard|bopping\ pass\ benefits\ as\ standard|bopping\ pass\ benefit\ included\ now|bopping\ pass\ benefits\ included\ now|bopping\ pass\ benefit\ included\ daily|bopping\ pass\ benefits\ included\ daily|bopping\ pass\ benefit\ included\ weekly|bopping\ pass\ benefits\ included\ weekly|bopping\ pass\ benefit\ included\ monthly|bopping\ pass\ benefits\ included\ monthly|bopping\ pass\ benefit\ included\ today|bopping\ pass\ benefits\ included\ today|bopping\ pass\ benefit\ provided\ now|bopping\ pass\ benefits\ provided\ now|bopping\ pass\ benefit\ provided\ daily|bopping\ pass\ benefits\ provided\ daily|bopping\ pass\ benefit\ provided\ today|bopping\ pass\ benefits\ provided\ today|a\ bopping\ pass\ benefit!|a\ bopping\ pass\ benefits!|the\ bopping\ pass\ benefit!|a\ bopping\ pass\ benefit\ included\ now|the\ bopping\ pass\ benefit\ included\ now|a\ bopping\ pass\ benefit\ etc|the\ bopping\ pass\ benefit\ etc|bopping\-pass\-benefit\ etc|bopping\-pass\-benefits\ etc|bopping\-pass\-benefit\ included\ now|bopping\-pass\-benefits\ included\ now|bopping\ pass\ benefit\ upon\ hire|bopping\ pass\ benefits\ upon\ hire|bopping\ pass\ benefit\ on\ hire|bopping\ pass\ benefits\ on\ hire|bopping\ pass\ benefit\ at\ hire|bopping\ pass\ benefits\ at\ hire|bopping\ pass\ benefit\ upon\ hiring|bopping\ pass\ benefits\ upon\ hiring|bopping\ pass\ benefit\ when\ hired|bopping\ pass\ benefits\ when\ hired|bopping\ pass\ benefit\ after\ hiring|bopping\ pass\ benefits\ after\ hiring|bopping\ pass\ benefit\ upon\ starting|bopping\ pass\ benefits\ upon\ starting|bopping\ pass\ benefit\ on\ starting|bopping\ pass\ benefits\ on\ starting|bopping\ pass\ benefit\ upon\ joining\ us|bopping\ pass\ benefits\ upon\ joining\ us|bopping\ pass\ benefit\ upon\ employment|bopping\ pass\ benefits\ upon\ employment|bopping\ pass\ benefit\ on\ employment|bopping\ pass\ benefits\ on\ employment|bopping\ pass\ benefit\ from\ hire|bopping\ pass\ benefits\ from\ hire|bopping\ pass\ benefit\ upon\ onboarding|bopping\ pass\ benefits\ upon\ onboarding|bopping\ pass\ benefit\ after\ onboarding|bopping\ pass\ benefits\ after\ onboarding|bopping\ pass\ benefit\ upon\ acceptance|bopping\ pass\ benefits\ upon\ acceptance|bopping\ pass\ benefit\ on\ acceptance|bopping\ pass\ benefits\ on\ acceptance|a\ bopping\ pass\ benefit\ upon\ hire|the\ bopping\ pass\ benefit\ upon\ hire|bopping\-pass\-benefit\ upon\ hire|bopping\-pass\-benefits\ upon\ hire|bopping\ pass\ benefit\ effective\ immediately|bopping\ pass\ benefits\ effective\ immediately|bopping\ pass\ benefit\ effective\ on\ hire|bopping\ pass\ benefits\ effective\ on\ hire|bopping\ pass\ benefit\ effective\ upon\ hire|bopping\ pass\ benefits\ effective\ upon\ hire|bopping\ pass\ benefit\ starting\ immediately|bopping\ pass\ benefits\ starting\ immediately|bopping\ pass\ benefit\ available\ immediately|bopping\ pass\ benefits\ available\ immediately|bopping\ pass\ benefit\ from\ the\ start|bopping\ pass\ benefits\ from\ the\ start|bopping\ pass\ benefit\ right\ away|bopping\ pass\ benefits\ right\ away|bopping\ pass\ benefit\ on\ day\ one|bopping\ pass\ benefits\ on\ day\ one|bopping\ pass\ benefit\ from\ your\ first\ day|bopping\ pass\ benefits\ from\ your\ first\ day|bopping\ pass\ benefit\ on\ your\ first\ day|bopping\ pass\ benefits\ on\ your\ first\ day|bopping\ pass\ benefit\ from\ your\ start\ date|bopping\ pass\ benefits\ from\ your\ start\ date|bopping\ pass\ benefit\ on\ your\ start\ date|bopping\ pass\ benefits\ on\ your\ start\ date|bopping\ pass\ benefit\ upon\ your\ start\ date|bopping\ pass\ benefits\ upon\ your\ start\ date|bopping\ pass\ benefit\ effective\ day\ one|bopping\ pass\ benefits\ effective\ day\ one|bopping\ pass\ benefit\ starting\ day\ 1|bopping\ pass\ benefits\ starting\ day\ 1|bopping\ pass\ benefit\ from\ the\ first\ day|bopping\ pass\ benefits\ from\ the\ first\ day|a\ bopping\ pass\ benefit\ effective\ immediately|the\ bopping\ pass\ benefit\ effective\ immediately|bopping\-pass\-benefit\ effective\ immediately|bopping\-pass\-benefits\ effective\ immediately|bopping\ pass\ benefit\ on\ request|bopping\ pass\ benefits\ on\ request|bopping\ pass\ benefit\ upon\ request|bopping\ pass\ benefits\ upon\ request|bopping\ pass\ benefit\ by\ request|bopping\ pass\ benefits\ by\ request|bopping\ pass\ benefit\ available\ on\ request|bopping\ pass\ benefits\ available\ on\ request|bopping\ pass\ benefit\ available\ upon\ request|bopping\ pass\ benefits\ available\ upon\ request|bopping\ pass\ benefit\ on\ demand|bopping\ pass\ benefits\ on\ demand|bopping\ pass\ benefit\ upon\ demand|bopping\ pass\ benefits\ upon\ demand|bopping\ pass\ benefit\ by\ demand|bopping\ pass\ benefits\ by\ demand|bopping\ pass\ benefit\ available\ on\ demand|bopping\ pass\ benefits\ available\ on\ demand|bopping\ pass\ benefit\ when\ requested|bopping\ pass\ benefits\ when\ requested|bopping\ pass\ benefit\ if\ requested|bopping\ pass\ benefits\ if\ requested|bopping\ pass\ benefit\ as\ requested|bopping\ pass\ benefits\ as\ requested|bopping\ pass\ benefit\ on\ application|bopping\ pass\ benefits\ on\ application|bopping\ pass\ benefit\ upon\ application|bopping\ pass\ benefits\ upon\ application|bopping\ pass\ benefit\ by\ application|bopping\ pass\ benefits\ by\ application|bopping\ pass\ benefit\ when\ you\ apply|bopping\ pass\ benefits\ when\ you\ apply|a\ bopping\ pass\ benefit\ on\ request|the\ bopping\ pass\ benefit\ on\ request|bopping\-pass\-benefit\ on\ request|bopping\-pass\-benefits\ on\ request|bopping\ pass\ benefit\ tax\-free|bopping\ pass\ benefits\ tax\-free|bopping\ pass\ benefit\ tax\ free|bopping\ pass\ benefits\ tax\ free|bopping\ pass\ benefit\ pre\-tax|bopping\ pass\ benefits\ pre\-tax|bopping\ pass\ benefit\ post\-tax|bopping\ pass\ benefits\ post\-tax|bopping\ pass\ benefit\ after\ tax|bopping\ pass\ benefits\ after\ tax|bopping\ pass\ benefit\ before\ tax|bopping\ pass\ benefits\ before\ tax|bopping\ pass\ benefit\ tax\ exempt|bopping\ pass\ benefits\ tax\ exempt|bopping\ pass\ benefit\ tax\-exempt|bopping\ pass\ benefits\ tax\-exempt|bopping\ pass\ benefit\ grossed\ up|bopping\ pass\ benefits\ grossed\ up|bopping\ pass\ benefit\ net\ of\ tax|bopping\ pass\ benefits\ net\ of\ tax|bopping\ pass\ benefit\ tax\ advantaged|bopping\ pass\ benefits\ tax\ advantaged|bopping\ pass\ benefit\ tax\-advantaged|bopping\ pass\ benefits\ tax\-advantaged|bopping\ pass\ benefit\ with\ tax\ relief|bopping\ pass\ benefits\ with\ tax\ relief|bopping\ pass\ benefit\ including\ tax\ relief|bopping\ pass\ benefits\ including\ tax\ relief|bopping\ pass\ benefit\ tax\ deductible|bopping\ pass\ benefits\ tax\ deductible|bopping\ pass\ benefit\ tax\-deductible|bopping\ pass\ benefits\ tax\-deductible|a\ bopping\ pass\ benefit\ tax\-free|the\ bopping\ pass\ benefit\ tax\-free|bopping\-pass\-benefit\ tax\-free|bopping\-pass\-benefits\ tax\-free|bopping\ pass\ benefit\ paid\ in\ cash|bopping\ pass\ benefits\ paid\ in\ cash|bopping\ pass\ benefit\ paid\ by\ card|bopping\ pass\ benefits\ paid\ by\ card|bopping\ pass\ benefit\ paid\ via\ payroll|bopping\ pass\ benefits\ paid\ via\ payroll|bopping\ pass\ benefit\ in\ cash|bopping\ pass\ benefits\ in\ cash|bopping\ pass\ benefit\ by\ cheque|bopping\ pass\ benefits\ by\ cheque|bopping\ pass\ benefit\ by\ check|bopping\ pass\ benefits\ by\ check|bopping\ pass\ benefit\ via\ bank\ transfer|bopping\ pass\ benefits\ via\ bank\ transfer|bopping\ pass\ benefit\ by\ bank\ transfer|bopping\ pass\ benefits\ by\ bank\ transfer|bopping\ pass\ benefit\ direct\ deposit|bopping\ pass\ benefits\ direct\ deposit|bopping\ pass\ benefit\ in\ advance|bopping\ pass\ benefits\ in\ advance|bopping\ pass\ benefit\ in\ arrears|bopping\ pass\ benefits\ in\ arrears|bopping\ pass\ benefit\ upfront|bopping\ pass\ benefits\ upfront|bopping\ pass\ benefit\ on\ payday|bopping\ pass\ benefits\ on\ payday|bopping\ pass\ benefit\ paid\ monthly|bopping\ pass\ benefits\ paid\ monthly|bopping\ pass\ benefit\ paid\ weekly|bopping\ pass\ benefits\ paid\ weekly|bopping\ pass\ benefit\ paid\ annually|bopping\ pass\ benefits\ paid\ annually|a\ bopping\ pass\ benefit\ paid\ in\ cash|the\ bopping\ pass\ benefit\ paid\ in\ cash|bopping\-pass\-benefit\ paid\ in\ cash|bopping\-pass\-benefits\ paid\ in\ cash|bopping\ pass\ benefit\ subject\ to\ approval|bopping\ pass\ benefits\ subject\ to\ approval|bopping\ pass\ benefit\ upon\ approval|bopping\ pass\ benefits\ upon\ approval|bopping\ pass\ benefit\ after\ approval|bopping\ pass\ benefits\ after\ approval|bopping\ pass\ benefit\ with\ manager\ approval|bopping\ pass\ benefits\ with\ manager\ approval|bopping\ pass\ benefit\ subject\ to\ eligibility|bopping\ pass\ benefits\ subject\ to\ eligibility|bopping\ pass\ benefit\ if\ eligible|bopping\ pass\ benefits\ if\ eligible|bopping\ pass\ benefit\ when\ eligible|bopping\ pass\ benefits\ when\ eligible|bopping\ pass\ benefit\ for\ eligible\ employees|bopping\ pass\ benefits\ for\ eligible\ employees|bopping\ pass\ benefit\ for\ eligible\ staff|bopping\ pass\ benefits\ for\ eligible\ staff|bopping\ pass\ benefit\ while\ supplies\ last|bopping\ pass\ benefits\ while\ supplies\ last|bopping\ pass\ benefit\ limited\ availability|bopping\ pass\ benefits\ limited\ availability|bopping\ pass\ benefit\ first\ come\ first\ served|bopping\ pass\ benefits\ first\ come\ first\ served|bopping\ pass\ benefit\ subject\ to\ change|bopping\ pass\ benefits\ subject\ to\ change|bopping\ pass\ benefit\ may\ change|bopping\ pass\ benefits\ may\ change|bopping\ pass\ benefit\ at\ company\ discretion|bopping\ pass\ benefits\ at\ company\ discretion|bopping\ pass\ benefit\ with\ approval|bopping\ pass\ benefits\ with\ approval|a\ bopping\ pass\ benefit\ subject\ to\ approval|the\ bopping\ pass\ benefit\ subject\ to\ approval|bopping\-pass\-benefit\ subject\ to\ approval|bopping\-pass\-benefits\ subject\ to\ approval|bopping\ pass\ benefit\ via\ payroll|bopping\ pass\ benefits\ via\ payroll|bopping\ pass\ benefit\ through\ payroll|bopping\ pass\ benefits\ through\ payroll|bopping\ pass\ benefit\ enrollment|bopping\ pass\ benefits\ enrollment|bopping\ pass\ benefit\ enrolment|bopping\ pass\ benefits\ enrolment|bopping\ pass\ benefit\ for\ households|bopping\ pass\ benefits\ for\ households|bopping\ pass\ benefit\ \(hybrid\)|bopping\ pass\ benefits\ \(hybrid\)|bopping\ pass\ benefits\ \(remote\)|bopping\ pass\ benefit\ \(onsite\)|bopping\ pass\ benefits\ \(onsite\)|bopping\ pass\ benefit\ payroll\ deduction|bopping\ pass\ benefits\ payroll\ deduction|competitive\ bopping\ pass\ benefit|competitive\ bopping\ pass\ benefits|a\ competitive\ bopping\ pass\ benefit|the\ competitive\ bopping\ pass\ benefit|bopping\-pass\-benefit\ via\ payroll|bopping\-pass\-benefits\ via\ payroll|bopping\-pass\-benefit\ enrollment|bopping\-pass\-benefits\ enrollment|competitive\ bopping\-pass\-benefit|competitive\ bopping\-pass\-benefits)[.!)]?$/.test(x));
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
