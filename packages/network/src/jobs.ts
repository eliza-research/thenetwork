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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:horon\ pass\ benefit|horon\ pass\ benefit\ program|horon\ pass\ provided\ benefit|horon\ pass\ allowance\ benefit|horon\ pass\ stipend\ benefit|horon\ pass\ coverage\ benefit|horon\ pass\ perk\ benefit\ program|horon\ pass\ access\ benefit\ program|horon\ pass\ benefit\ provided|employee\ horon\ pass\ benefit|horon\ pass\ benefit\ program\ provided|horon\ pass\ benefits|horon\ pass\ benefit\ included|horon\ pass\ benefit\ package|includes\ horon\ pass\ benefit|free\ horon\ pass\ benefit|horon\ pass\ benefit\-program|horon\-pass\ benefit\-program|horon\ pass\ benefit\ plan|horon\ pass\ benefit\ offered|horon\ pass\ benefits\ program|horon\ pass\-benefit|horon\-pass\ benefit|horon\-pass\-benefit|horon\ pass\-benefit\ program|horon\ pass\ benefits\ package|employee\ horon\ pass\ benefits|horon\ pass\ benefits\ included|horon\-pass\ benefits|horon\ pass\ benefits\ plan|horon\ pass\ benefits\ offered|includes\ horon\ pass\ benefits|free\ horon\ pass\ benefits|a\ horon\ pass\ benefit|the\ horon\ pass\ benefit|\(horon\ pass\ benefit\)|horon\ pass\ benefit\?|horon\ pass\ benefit:|horon\ pass\ benefits\ program\ provided|horon–pass\ benefit|a\ horon\ pass\ benefits|the\ horon\ pass\ benefits|free\ horon\ pass\ benefits\ program|includes\ horon\ pass\ benefit\ program|free\ horon\ pass\ benefit\ program|horon\ pass\ benefit\ available|horon\ pass\ benefits\ available|employee\ horon\ pass\ benefits\ program|our\ horon\ pass\ benefit|with\ horon\ pass\ benefit|horon\ pass–benefit|horon\ pass\ benefit\ for\ employees|horon\ pass\ benefits\ for\ employees|horon\ pass\ benefit\ for\ all\ employees|horon\ pass\ benefits\ for\ all\ employees|horon\ pass\ benefit\ for\ staff|horon\ pass\ benefits\ for\ staff|horon\ pass\ benefit\ for\ all\ staff|horon\ pass\ benefits\ for\ all\ staff|horon—pass\ benefit|horon\ pass—benefit|horon—pass\ benefits|horon\ pass—benefits|horon–pass\ benefits|horon\ pass–benefits|horon\ pass\-benefits|horon\-pass\-benefits|horon\ pass\-benefits\ program|horon\-pass\ benefits\ program|horon\-pass\ benefit\ program|horon\-pass\ benefit\ plan|horon\-pass\ benefits\ plan|horon\ pass\ benefit\ programs|horon\ pass\ benefits\ programs|horon\ pass\ benefits\-program|horon–pass\ benefit\ program|horon—pass\ benefit\ program|a\ horon\ pass\ benefit\ program|the\ horon\ pass\ benefit\ program|a\ horon\ pass\ benefits\ program|horon–pass–benefit|horon–pass–benefits|horon—pass—benefit|horon\ pass\ benefit\ for\ team|horon\ pass\ benefits\ for\ team|horon\ pass\ benefit\ for\ the\ team|horon\ pass\ benefits\ for\ the\ team|including\ horon\ pass\ benefit|including\ horon\ pass\ benefits|includes\ a\ horon\ pass\ benefit|includes\ the\ horon\ pass\ benefit|including\ a\ horon\ pass\ benefit|including\ the\ horon\ pass\ benefit|your\ horon\ pass\ benefit|horon\ pass\ benefit\ packages|horon\ pass\ benefit\ plans|horon\ pass\ benefits\ packages|horon\ pass\ benefits\ plans|horon\ pass\ benefit\ for\ everyone|horon\ pass\ benefits\ for\ everyone|horon\ pass\ benefit\ for\ members|horon\ pass\ benefit\ for\ workers|horon—pass—benefits|horon\ pass\ benefit\ for\ team\ members|horon\ pass\ benefits\ for\ team\ members|horon\ pass\ benefit\ for\ the\ team\ members|horon\ pass\ benefits\ for\ the\ team\ members|horon\ pass\ benefit\ for\ all\ team\ members|horon\ pass\ benefit\ for\ colleagues|horon\ pass\ benefits\ for\ colleagues|horon\ pass\ benefit\ for\ teammates|horon\ pass\ benefits\ for\ teammates|horon\ pass\ benefits\ for\ workers|horon\ pass\ benefit\ for\ all\ workers|horon\ pass\ benefit\ for\ personnel|horon\ pass\ benefits\ for\ personnel|horon\ pass\ benefits\ for\ all\ workers|horon\ pass\ benefits\ for\ all\ team\ members|horon\ pass\ benefit\ for\ all\ colleagues|horon\ pass\ benefits\ for\ all\ colleagues|horon\ pass\ benefit\ for\ all\ teammates|horon\ pass\ benefits\ for\ all\ teammates|horon\ pass\ benefit\ for\ all\ personnel|horon\ pass\ benefits\ for\ all\ personnel|horon\ pass\ benefits\ for\ all\ members|horon\ pass\ benefit\ for\ all\ members|horon\ pass\ benefit\ program\ for\ employees|horon\ pass\ benefits\ program\ for\ employees|horon\ pass\ benefit\ plan\ for\ staff|horon\ pass\ benefits\ plan\ for\ staff|horon\ pass\ benefit\ program\ for\ staff|horon\ pass\ benefit\ plan\ for\ employees|horon\ pass\ benefits\ program\ for\ staff|horon\ pass\ benefits\ plan\ for\ employees|horon\ pass\ benefit\ for\ our\ staff|horon\ pass\ benefits\ for\ our\ staff|horon\ pass\ benefit\ for\ our\ team|horon\ pass\ benefits\ for\ our\ team|horon\ pass\ benefit\ for\ our\ employees|employee\ horon\ pass\ benefit\ program|employee\ horon\ pass\ benefit\ plan|employees\ horon\ pass\ benefit\ program|staff\ horon\ pass\ benefit\ program|monthly\ horon\ pass\ benefit|monthly\ horon\ pass\ benefits|monthly\ horon\ pass\ benefit\ program|monthly\ horon\ pass\ benefits\ program|monthly\ horon\ pass\ benefit\ plan|monthly\ horon\ pass\ benefits\ plan|free\ horon\ pass\ benefit\ plan|free\ horon\ pass\ benefits\ plan|horon\ pass\ benefit\ plan\ provided|horon\ pass\ benefits\ plan\ provided|horon\ pass\ benefit\ package\ provided|our\ horon\ pass\ benefits|horon\-pass\ benefit\ for\ staff|horon\-pass\ benefits\ for\ staff|horon\-pass\ benefit\ for\ employees|horon\-pass\ benefit\ for\ team|horon\-pass\ benefit\ for\ all\ employees|horon\-pass\ benefit\ for\ all\ staff|horon\ pass\ benefit\ for\ contractors|horon\ pass\ benefits\ for\ contractors|horon\ pass\ benefit\ scheme|horon\ pass\ benefits\ scheme|a\ horon\-pass\-benefit|a\ horon\-pass\ benefit|a\ horon\ pass\-benefit|the\ horon\-pass\-benefit|the\ horon\-pass\ benefits|the\ horon\ pass\-benefits|the\ horon\-pass\-benefits|horon\-pass\ benefits\ programs|horon\-pass\-benefits\ programs|horon\ pass\-benefits\ programs|annual\ horon\ pass\ benefit|annual\ horon\ pass\ benefits|annual\ horon\ pass\ benefit\ program|annual\ horon\ pass\ benefit\ plan|horon\ pass\ benefit\ for\ interns|horon\ pass\ benefits\ for\ interns|horon\ pass\ benefit\ program\ for\ interns|generous\ horon\ pass\ benefit|generous\ horon\ pass\ benefits|horon\ pass\ benefit\ for\ you|horon\ pass\ benefits\ for\ you|with\ a\ horon\ pass\ benefit|with\ a\ horon\ pass\ benefits|horon\ pass\ benefit\ program\ for\ team|horon\ pass\ benefits\ program\ for\ team|horon\ pass\ benefit\ plan\ for\ team|horon\ pass\ benefits\ plan\ for\ team|horon\ pass\ benefit\ program\ for\ the\ team|horon\ pass\ benefit\ plan\ for\ the\ team|horon\ pass\ benefit\ program\ for\ our\ team|horon\ pass\ benefit\ plan\ for\ our\ team|horon\ pass\ benefit\ package\ for\ team|horon\ pass\ benefits\ package\ for\ team|horon\ pass\ benefit\ programs\ for\ team|horon\ pass\ benefit\ plans\ for\ team|horon\ pass\ benefit\ for\ new\ hires|horon\ pass\ benefits\ for\ new\ hires|horon\ pass\ benefit\ program\ for\ new\ hires|quarterly\ horon\ pass\ benefit|quarterly\ horon\ pass\ benefits|quarterly\ horon\ pass\ benefit\ program|quarterly\ horon\ pass\ benefit\ plan|horon\ passs\ benefit|horon\ passs\ benefits|horon\ pass\ benefit\ monthly|horon\ pass\ benefits\ monthly|wellness\ horon\ pass\ benefit|horon\ pass\ benefit\.\.\.|horon\ pass\ benefit\ program\ for\ all\ employees|horon\ pass\ benefit\ plan\ for\ all\ staff|horon\ pass\ benefit\ package\ for\ employees|horon\ pass\ benefit\ program\ for\ contractors|horon\ pass\ benefit\ scheme\ for\ employees|horon\ pass\ benefit\ available\ for\ employees|horon\ pass\ benefit\ included\ for\ staff|horon\ pass\ benefit\ stipend|horon\ pass\ benefit\ of\ \$100|horon\ pass\ benefits\ program\ for\ all\ employees|horon\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ horon\ pass\ benefit|free\ monthly\ horon\ pass\ benefits|monthly\ free\ horon\ pass\ benefit|free\ weekly\ horon\ pass\ benefit|free\ annual\ horon\ pass\ benefit|free\ quarterly\ horon\ pass\ benefit|weekly\ horon\ pass\ benefit|weekly\ horon\ pass\ benefits|daily\ horon\ pass\ benefit|daily\ horon\ pass\ benefits|generous\ horon\ pass\ benefit\ program|generous\ horon\ pass\ benefits\ program|generous\ horon\ pass\ benefit\ plan|generous\ horon\ pass\ benefit\ package|monthly\ horon\ pass\ benefit\ package|monthly\ horon\ pass\ benefits\ package|annual\ horon\ pass\ benefit\ package|quarterly\ horon\ pass\ benefit\ package|weekly\ horon\ pass\ benefit\ package|monthly\ horon\ pass\ stipend\ benefit|horon\ pass\ benefit\ entitlement|horon\ pass\ benefits\ entitlement|horon\ pass\ benefit\ offer|horon\ pass\ benefits\ offer|horon\ pass\ benefit\ perk|horon\ pass\ benefits\ perk|horon\ pass\ benefit\ available\ for\ staff|horon\ pass\ benefit\ \(included\)|horon\ pass\ benefits\ \(included\)|free\ horon\ pass\ benefit\ for\ staff|free\ horon\ pass\ benefits\ for\ staff|free\ horon\ pass\ benefit\ for\ employees|free\ horon\ pass\ benefits\ for\ employees|free\ horon\ pass\ benefit\ for\ team|free\ horon\ pass\ benefit\ for\ all\ staff|free\ horon\ pass\ benefit\ for\ our\ staff|free\ horon\ pass\ benefit\ for\ our\ team|our\ horon\ pass\ benefit\ program|our\ horon\ pass\ benefits\ program|our\ horon\ pass\ benefit\ plan|our\ horon\ pass\ benefits\ plan|our\ horon\ pass\ benefit\ package|our\ horon\ pass\ benefits\ package|your\ horon\ pass\ benefit\ program|your\ horon\ pass\ benefit\ plan|horon\ pass\ benefit\ for\ remote\ staff|horon\ pass\ benefits\ for\ remote\ staff|horon\ pass\ benefit\ for\ remote\ employees|horon\ pass\ benefits\ for\ remote\ employees|horon\ pass\ benefit\ for\ remote\ team|horon\ pass\ benefit\ for\ remote\ workers|horon\ pass\ benefit\ for\ remote\ team\ members|remote\ horon\ pass\ benefit|remote\ horon\ pass\ benefits|remote\ horon\ pass\ benefit\ program|horon\ pass\ benefit\ for\ hybrid\ staff|horon\ pass\ benefit\ for\ hybrid\ employees|hybrid\ horon\ pass\ benefit|horon\ pass\ benefit\ for\ on\-site\ staff|staff\ horon\ pass\ benefit|staff\ horon\ pass\ benefits|horon\ pass\ benefit\ schemes|horon\ pass\ benefits\ schemes|horon\ pass\ benefit\ of\ \$50|horon\ pass\ benefits\ of\ \$50|horon\ pass\ benefit\ of\ \$25|horon\ pass\ benefit\ of\ \$200|monthly\ free\ horon\ pass\ benefits|free\ monthly\ horon\ pass\ benefit\ program|with\ horon\ pass\ benefits|with\ the\ horon\ pass\ benefit|with\ the\ horon\ pass\ benefits|our\ horon\ pass\ benefit\ for\ staff|our\ horon\ pass\ benefits\ for\ staff|our\ horon\ pass\ benefit\ for\ employees|our\ horon\ pass\ benefit\ for\ team|your\ horon\ pass\ benefit\ for\ staff|horon\ pass\ benefits\ provided|horon\ pass\ benefit\ provided\ for\ staff|weekly\ horon\ pass\ benefit\ program|weekly\ horon\ pass\ benefits\ program|weekly\ horon\ pass\ benefit\ plan|daily\ horon\ pass\ benefit\ program|horon\ pass\ benefit\ for\ part\-timers|horon\ pass\ benefits\ for\ part\-timers|horon\ pass\ benefit\ for\ part\-time\ staff|horon\ pass\ benefit\ for\ full\-time\ staff|complimentary\ horon\ pass\ benefit|complimentary\ horon\ pass\ benefits|horon\ pass\ benefit\ for\ vendors|horon\ pass\ benefits\ for\ vendors|horon\ pass\ benefit\ onsite|horon\ pass\ benefits\ onsite|horon\ pass\ benefit\ on\-site|horon\ pass\ benefit\ for\ seasonal\ staff|horon\ pass\ benefits\ for\ seasonal\ staff|horon\ pass\ benefit\ for\ temporary\ staff|horon\ pass\ benefits\ for\ temporary\ staff|horon\ pass\ benefit\ for\ contract\ staff|horon\ pass\ benefits\ for\ contract\ staff|horon\ pass\ benefits\ for\ on\-site\ staff|horon\ pass\ benefits\ for\ on\-site\ employees|horon\ pass\ benefits\ for\ hybrid\ staff|horon\ pass\ benefits\ for\ hybrid\ employees|horon\ pass\ benefit\ for\ hybrid\ team|horon\ pass\ benefits\ for\ hybrid\ team|horon\ pass\ benefits\ for\ remote\ workers|horon\ pass\ benefit\ for\ on\-site\ team|horon\ pass\ benefits\ for\ on\-site\ team|horon\ pass\ benefit\ for\ on\-site\ workers|horon\ pass\ benefits\ for\ on\-site\ workers|horon\ pass\ benefit\ included\ for\ everyone|horon\ pass\ benefits\ included\ for\ everyone|horon\ pass\ benefit\ \(free\)|horon\ pass\ benefits\ \(free\)|horon\ pass\ benefit\ for\ seasonal\ employees|horon\ pass\ benefit\ for\ temporary\ employees|seasonal\ horon\ pass\ benefit|temporary\ horon\ pass\ benefit|horon\ pass\ benefit\ for\ seasonal\ workers|horon\ pass\ benefits\ for\ seasonal\ workers|horon\ pass\ benefit\ for\ contract\ workers|horon\ pass\ benefits\ for\ contract\ workers|horon\ pass\ benefit\ for\ hybrid\ workers|horon\ pass\ benefits\ for\ hybrid\ workers|horon\ pass\ benefit\ options|horon\ pass\ benefits\ options|horon\ pass\ benefit\ option|horon\ pass\ benefit\ for\ volunteers|horon\ pass\ benefits\ for\ volunteers|horon\ pass\ benefits\?|horon\ pass\ benefits:|horon\ pass\ benefits\.|horon\ pass\ benefits!|horon\ pass\ benefits\)|horon\ pass\ benefit\ included\ for\ all|employees\ horon\ pass\ benefit|employees\ horon\ pass\ benefits|a\ horon\ pass\ benefit\ for\ employees|a\ horon\ pass\ benefit\ for\ staff|the\ horon\ pass\ benefit\ for\ employees|the\ horon\ pass\ benefit\ for\ staff|horon\ pass\ benefit\ for\ the\ whole\ team|horon\ pass\ benefits\ for\ the\ whole\ team|horon\ pass\ benefit\ for\ everybody|horon\ pass\ benefits\ for\ everybody|paid\ horon\ pass\ benefit|paid\ horon\ pass\ benefits|horon\ pass\ benefit\ reimbursement|horon\ pass\ benefits\ reimbursement|horon\ pass\ benefit\ for\ new\ staff|horon\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ horon\ pass\ benefit|includes\ generous\ horon\ pass\ benefit|horon\ pass\ benefit\ for\ new\ employees|horon\ pass\ benefits\ for\ new\ employees|horon\ pass\ benefit\ for\ all|horon\ pass\ benefits\ for\ all|horon\ pass\ benefit\ for\ the\ staff|horon\ pass\ benefits\ for\ the\ staff|horon\ pass\ benefit\ for\ the\ employees|horon\ pass\ benefits\ for\ the\ employees|horon\ pass\ benefit\ for\ people|horon\ pass\ benefits\ for\ people|horon\ pass\ benefit\ for\ the\ office|horon\ pass\ benefits\ for\ the\ office|offers\ horon\ pass\ benefit|offers\ horon\ pass\ benefits|horon\ pass\ benefit\ at\ no\ cost|horon\ pass\ benefits\ at\ no\ cost|horon\ pass\ benefit\ annually|horon\ pass\ benefits\ annually|horon\ pass\ benefit\ yearly|horon\ pass\ benefits\ yearly|horon\ pass\ benefit\ for\ staff\ members|horon\ pass\ benefits\ for\ staff\ members|horon\ pass\ benefit\ of\ \$75|horon\ pass\ benefit\ of\ \$150|horon\ pass\ benefit\ of\ \$1000|yearly\ horon\ pass\ benefit|yearly\ horon\ pass\ benefits|we\ offer\ a\ horon\ pass\ benefit|we\ offer\ horon\ pass\ benefit|horon\ pass\ benefit\ applies|horon\ pass\ benefits\ apply|horon\ pass\ benefit\ eligibility|horon\ pass\ benefits\ eligibility|horon\ pass\ benefit\ for\ freelancers|horon\ pass\ benefits\ for\ freelancers|horon\ pass\ benefit\ for\ gig\ workers|horon\ pass\ benefit\ for\ shift\ workers|horon\ pass\ benefit\ for\ night\ staff|horon\ pass\ benefit\ for\ weekend\ staff|horon\ pass\ benefit\ for\ hourly\ staff|horon\ pass\ benefit\ for\ managers|horon\ pass\ benefit\ for\ directors|horon\ pass\ benefit\ for\ drivers|horon\ pass\ benefit\ for\ nurses|horon\ pass\ benefit\ for\ trainees|horon\ pass\ benefit\ for\ part\-time\ workers|horon\ pass\ benefits\ for\ part\-time\ workers|horon\ pass\ benefit\ for\ full\-time\ workers|horon\ pass\ benefits\ for\ full\-time\ workers|horon\ pass\ benefit\ for\ our\ contractors|horon\ pass\ benefits\ for\ our\ contractors|horon\ pass\ benefit\ of\ \$250|horon\ pass\ benefit\ of\ \$300|horon\ pass\ benefit\ worth\ \$100|horon\ pass\ benefit\ worth\ \$500|horon\ pass\ benefit\ up\ to\ \$100|horon\ pass\ benefits\ up\ to\ \$100|horon\ pass\ benefit\ \(monthly\)|horon\ pass\ benefits\ \(monthly\)|horon\ pass\ benefit\ \(remote\)|horon\ pass\ benefit\ \(for\ employees\)|horon\ pass\ benefit\ subsidy|horon\ pass\ benefit\ discount|horon\ pass\ benefit\ voucher|subsidized\ horon\ pass\ benefit|subsidized\ horon\ pass\ benefits|company\ horon\ pass\ benefit|company\ horon\ pass\ benefits|horon\ pass\ benefit\ –\ program|horon\ pass\ benefit\ –\ included|horon\ pass\ benefit!!|horon\ pass\ benefits!!|horon\ pass\ benefit!\?|horon\ pass\ benefit\ for\ students|horon\ pass\ benefits\ for\ students|horon\ pass\ benefit\ for\ learners|horon\ pass\ benefits\ for\ learners|horon\ pass\ benefit\ for\ pupils|horon\ pass\ benefit\ for\ teachers|horon\ pass\ benefit\ for\ parents|horon\ pass\ benefit\ for\ graduates|horon\ pass\ benefit\ for\ alumni|horon\ pass\ benefit\ for\ a\ student|student\ horon\ pass\ benefit|student\ horon\ pass\ benefits|horon\ pass\ benefit\ credit|horon\ pass\ benefits\ credit|horon\ pass\ benefit\ credits|horon\ pass\ benefit\ worth\ \$250|horon\ pass\ benefits\ worth\ \$250|horon\ pass\ benefit\ worth\ \$50|horon\ pass\ benefit\ worth\ \$200|horon\ pass\ benefit\ worth\ \$75|horon\ pass\ benefit\ worth\ \$150|horon\ pass\ benefit\ of\ \$500|horon\ pass\ benefits\ of\ \$500|horon\ pass\ benefit\ up\ to\ \$250|horon\ pass\ benefits\ up\ to\ \$250|horon\ pass\ benefit\ allowance|horon\ pass\ benefits\ allowance|horon\ pass\ benefit\ cashback|horon\ pass\ benefit\ rebate|horon\ pass\ benefit\ refund|horon\ pass\ benefit\-programs|horon\ pass\ benefits\-programs|horon\ pass\ benefit\-plans|horon\ pass\ benefit\-packages|horon\ pass\ benefit–program|horon\ pass\ benefit–programs|horon\ pass\ benefit–plan|horon\ pass\ benefit–plans|horon\ pass\ benefit–package|horon\ pass\ benefit–packages|horon\ pass\ benefits–program|horon\ pass\ benefits–programs|horon\ pass\ benefit—program|horon\ pass\ benefit—programs|horon\ pass\ benefit—plan|horon\ pass\ benefit—package|horon\ pass\ benefit\ \(staff\)|horon\ pass\ benefits\ \(staff\)|horon\ pass\ benefit\ \(employees\)|horon\ pass\ benefit\ \(team\)|horon\ pass\ benefit\ \(all\ staff\)|horon\ pass\ benefit\ \(everyone\)|horon\ pass\ benefit\ \(for\ staff\)|no\ horon\ pass\ benefit|no\ horon\ pass\ benefits|horon\ pass\ benefit\ policy|horon\ pass\ benefits\ policy|horon\ pass\ benefit\ policies|horon\ pass\ benefits–plan|horon\ pass\ benefits–plans|horon\ pass\ benefits–package|horon\ pass\ benefits–packages|horon\ pass\ benefits—program|horon\ pass\ benefits—programs|horon\ pass\ benefits—plan|horon\ pass\ benefits—plans|horon\ pass\ benefits—package|horon\ pass\ benefits—packages|horon\ pass\ benefit—plans|horon\ pass\ benefit—packages|horon\ pass\ benefit\-perk|horon\ pass\ benefit\-perks|horon\ pass\ benefits\-perk|horon\ pass\ benefit\-scheme|horon\ pass\ benefit\-schemes|horon\ pass\ benefit\-option|horon\ pass\ benefit\-options|horon\ pass\ benefit\-policy|horon\ pass\ benefit\-policies|horon\ pass\ benefit\-entitlement|horon\ pass\ benefit\-reimbursement|horon\ pass\ benefit\-stipend|horon\ pass\ benefit\-allowance|a\ horon\ pass\ benefit\ plan|a\ horon\ pass\ benefit\ plans|a\ horon\ pass\ benefit\ package|a\ horon\ pass\ benefit\ packages|a\ horon\ pass\ benefits\ plan|a\ horon\ pass\ benefits\ package|a\ horon\ pass\ benefit\ perk|a\ horon\ pass\ benefit\ scheme|a\ horon\ pass\ benefit\ policy|the\ horon\ pass\ benefit\ plan|the\ horon\ pass\ benefit\ package|the\ horon\ pass\ benefits\ plan|the\ horon\ pass\ benefits\ package|the\ horon\ pass\ benefit\ perk|the\ horon\ pass\ benefit\ scheme|horon\ pass\ benefit\ today|horon\ pass\ benefits\ today|horon\ pass\ benefit\ now|horon\ pass\ benefits\ now|horon\ pass\ benefit\ plan\ today|horon\ pass\ benefit\ program\ today|horon\ pass\ benefit\ of\ \$400|horon\ pass\ benefits\ of\ \$400|horon\ pass\ benefit\ worth\ \$400|horon\ pass\ benefits\ worth\ \$400|horon\ pass\ benefit\ up\ to\ \$400|horon\ pass\ benefits\ up\ to\ \$400|horon\ pass\ benefit\ of\ \$600|horon\ pass\ benefits\ of\ \$600|horon\ pass\ benefit\ worth\ \$600|horon\ pass\ benefits\ worth\ \$600|horon\ pass\ benefit\ up\ to\ \$600|horon\ pass\ benefits\ up\ to\ \$600|horon\ pass\ benefit\ of\ \$800|horon\ pass\ benefits\ of\ \$800|horon\ pass\ benefit\ worth\ \$800|horon\ pass\ benefits\ worth\ \$800|horon\ pass\ benefit\ up\ to\ \$800|horon\ pass\ benefits\ up\ to\ \$800|horon\ pass\ benefit\ for\ dads|horon\ pass\ benefits\ for\ dads|horon\ pass\ benefit\ for\ fathers|horon\ pass\ benefits\ for\ fathers|horon\ pass\ benefits\ for\ parents|horon\ pass\ benefit\ for\ crew|horon\ pass\ benefits\ for\ crew|horon\ pass\ benefit\ for\ aides|horon\ pass\ benefits\ for\ aides|horon\ pass\ benefit\ for\ temps|horon\ pass\ benefits\ for\ temps|horon\ pass\ benefit\ for\ helpers|horon\ pass\ benefits\ for\ helpers|horon\ pass\ benefit\ for\ apprentices|horon\ pass\ benefits\ for\ apprentices|horon\ pass\ benefit\ for\ applicants|horon\ pass\ benefits\ for\ applicants|horon\ pass\ benefit\ for\ candidates|horon\ pass\ benefits\ for\ candidates|horon\ pass\ benefit\ for\ executives|horon\ pass\ benefits\ for\ executives|horon\ pass\ benefit\ bonus|horon\ pass\ benefits\ bonus|horon\ pass\ benefit\ grant|horon\ pass\ benefits\ grant|horon\ pass\ benefit\ points|horon\ pass\ benefits\ points|horon\ pass\ benefit\ reward|horon\ pass\ benefits\ reward|horon\ pass\ benefit\ coverage|horon\ pass\ benefits\ coverage|horon\ pass\ benefit\ fund|horon\ pass\ benefits\ fund|horon\ pass\ benefit\ support|horon\ pass\ benefits\ support|additional\ horon\ pass\ benefit|additional\ horon\ pass\ benefits|extra\ horon\ pass\ benefit|extra\ horon\ pass\ benefits|horon\ pass\ benefit\ \$400|horon\ pass\ benefits\ \$400|horon\ pass\ benefit\ \$600|horon\ pass\ benefits\ \$600|horon\ pass\ benefit\ \$800|horon\ pass\ benefits\ \$800|horon\ pass\ benefit\ \$900|horon\ pass\ benefits\ \$900|horon\ pass\ benefit\ of\ \$900|horon\ pass\ benefits\ of\ \$900|horon\ pass\ benefit\ worth\ \$900|horon\ pass\ benefits\ worth\ \$900|horon\ pass\ benefit\ up\ to\ \$900|horon\ pass\ benefits\ up\ to\ \$900|horon\ pass\ benefit\ for\ moms|horon\ pass\ benefits\ for\ moms|horon\ pass\ benefit\ for\ mothers|horon\ pass\ benefits\ for\ mothers|horon\ pass\ benefit\ for\ kids|horon\ pass\ benefits\ for\ kids|horon\ pass\ benefit\ for\ children|horon\ pass\ benefits\ for\ children|horon\ pass\ benefit\ for\ seniors|horon\ pass\ benefits\ for\ seniors|horon\ pass\ benefit\ for\ retirees|horon\ pass\ benefits\ for\ retirees|horon\ pass\ benefit\ for\ veterans|horon\ pass\ benefits\ for\ veterans|horon\ pass\ benefit\ for\ spouses|horon\ pass\ benefits\ for\ spouses|horon\ pass\ benefit\ for\ partners|horon\ pass\ benefits\ for\ partners|horon\ pass\ benefit\ for\ families|horon\ pass\ benefits\ for\ families|horon\ pass\ benefit\ for\ dependents|horon\ pass\ benefits\ for\ dependents|horon\ pass\ benefit\ card|horon\ pass\ benefits\ card|horon\ pass\ benefit\ pass|horon\ pass\ benefits\ pass|horon\ pass\ benefit\ access|horon\ pass\ benefits\ access|horon\ pass\ benefit\ entry|horon\ pass\ benefits\ entry|horon\ pass\ benefit\ \$1000|horon\ pass\ benefits\ \$1000|horon\ pass\ benefit\ worth\ \$1000|horon\ pass\ benefits\ worth\ \$1000|horon\ pass\ benefit\ up\ to\ \$1000|horon\ pass\ benefits\ up\ to\ \$1000|horon\ pass\ benefit\ \$125|horon\ pass\ benefits\ \$125|horon\ pass\ benefit\ \$175|horon\ pass\ benefits\ \$175|horon\ pass\ benefit\ for\ grandparents|horon\ pass\ benefits\ for\ grandparents|horon\ pass\ benefit\ for\ toddlers|horon\ pass\ benefits\ for\ toddlers|horon\ pass\ benefit\ for\ infants|horon\ pass\ benefits\ for\ infants|horon\ pass\ benefit\ for\ babies|horon\ pass\ benefits\ for\ babies|horon\ pass\ benefit\ for\ teens|horon\ pass\ benefits\ for\ teens|horon\ pass\ benefit\ for\ teenagers|horon\ pass\ benefits\ for\ teenagers|horon\ pass\ benefit\ for\ adults|horon\ pass\ benefits\ for\ adults|horon\ pass\ benefit\ for\ women|horon\ pass\ benefits\ for\ women|horon\ pass\ benefit\ for\ men|horon\ pass\ benefits\ for\ men|horon\ pass\ benefit\ for\ girls|horon\ pass\ benefits\ for\ girls|horon\ pass\ benefit\ for\ boys|horon\ pass\ benefits\ for\ boys|horon\ pass\ benefit\ ticket|horon\ pass\ benefits\ ticket|horon\ pass\ benefits\ voucher|horon\ pass\ benefit\ membership|horon\ pass\ benefits\ membership|horon\ pass\ benefit\ subscription|horon\ pass\ benefits\ subscription|horon\ pass\ benefit\ \$1500|horon\ pass\ benefits\ \$1500|horon\ pass\ benefit\ worth\ \$1500|horon\ pass\ benefits\ worth\ \$1500|horon\ pass\ benefit\ up\ to\ \$1500|horon\ pass\ benefits\ up\ to\ \$1500|horon\ pass\ benefit\ \$225|horon\ pass\ benefits\ \$225|horon\ pass\ benefit\ \$275|horon\ pass\ benefits\ \$275|horon\ pass\ benefit\ is\ included|horon\ pass\ benefits\ are\ included|horon\ pass\ benefit\ is\ provided|horon\ pass\ benefits\ are\ provided|horon\ pass\ benefit\ \-\ included|horon\ pass\ benefits\ \-\ included|horon\ pass\ benefit\ \-\ provided|horon\ pass\ benefits\ \-\ provided|a\ monthly\ horon\ pass\ benefit|a\ monthly\ horon\ pass\ benefits|the\ monthly\ horon\ pass\ benefit|horon\ pass\ benefit\ per\ month|horon\ pass\ benefits\ per\ month|horon\ pass\ benefit\ per\ year|horon\ pass\ benefits\ per\ year|horon\ pass\ benefit\ \(worth\ \$100\)|horon\ pass\ benefits\ \(worth\ \$100\)|horon\ pass\ benefit\ \&\ more|horon\ pass\ benefits\ \&\ more|horon\ pass\ benefit\ from\ day\ one|horon\ pass\ benefits\ from\ day\ one|horon\ pass\ benefit\ for\ every\ employee|horon\ pass\ benefits\ for\ every\ employee|horon\ pass\ benefit\ for\ each\ employee|horon\ pass\ benefits\ for\ each\ employee|horon\ pass\ benefit\ for\ every\ worker|horon\ pass\ benefits\ for\ every\ worker|horon\ pass\ benefit\ for\ each\ worker|horon\ pass\ benefits\ for\ each\ worker|horon\ pass\ benefit\ for\ employee|horon\ pass\ benefits\ for\ employee|horon\ pass\ benefit\ for\ worker|horon\ pass\ benefits\ for\ worker|horon\ pass\ benefit\ for\ all\ the\ staff|horon\ pass\ benefits\ for\ all\ the\ staff|horon\ pass\ benefit\ for\ all\ the\ employees|horon\ pass\ benefits\ for\ all\ the\ employees|horon\ pass\ benefit\ perks|horon\ pass\ benefits\ perks|horon\ pass\ benefit\ weekly|horon\ pass\ benefits\ weekly|horon\ pass\ benefit\ \$700|horon\ pass\ benefits\ \$700|horon\ pass\ benefit\ \$500|horon\ pass\ benefits\ \$500|horon\ pass\ benefit\ worth\ \$950|horon\ pass\ benefits\ worth\ \$950|horon\ pass\ benefit\ worth\ \$700|horon\ pass\ benefits\ worth\ \$700|horon\ pass\ benefit\ up\ to\ \$700|horon\ pass\ benefits\ up\ to\ \$700|horon\ pass\ benefit\ for\ sons|horon\ pass\ benefits\ for\ sons|horon\ pass\ benefit\ for\ daughters|horon\ pass\ benefits\ for\ daughters|horon\ pass\ benefit\ for\ siblings|horon\ pass\ benefits\ for\ siblings|horon\ pass\ benefit\ for\ brothers|horon\ pass\ benefits\ for\ brothers|horon\ pass\ benefit\ for\ sisters|horon\ pass\ benefits\ for\ sisters|horon\ pass\ benefit\ for\ husbands|horon\ pass\ benefits\ for\ husbands|horon\ pass\ benefit\ for\ wives|horon\ pass\ benefits\ for\ wives|horon\ pass\ benefit\ for\ grandchildren|horon\ pass\ benefits\ for\ grandchildren|horon\ pass\ benefit\ for\ nieces|horon\ pass\ benefits\ for\ nieces|horon\ pass\ benefit\ for\ nephews|horon\ pass\ benefits\ for\ nephews|horon\ pass\ benefit\ for\ uncles|horon\ pass\ benefits\ for\ uncles|horon\ pass\ benefit\ for\ aunts|horon\ pass\ benefits\ for\ aunts|horon\ pass\ benefit\ for\ cousins|horon\ pass\ benefits\ for\ cousins|horon\ pass\ benefit\ wallet|horon\ pass\ benefits\ wallet|horon\ pass\ benefit\ gift|horon\ pass\ benefits\ gift|horon\ pass\ benefit\ coupon|horon\ pass\ benefits\ coupon|horon\ pass\ benefit\ deal|horon\ pass\ benefits\ deal|horon\ pass\ benefit\ credit\ card|horon\ pass\ benefits\ credit\ card|horon\ pass\ benefit\ gift\ card|horon\ pass\ benefits\ gift\ card|horon\ pass\ benefit\ \$2000|horon\ pass\ benefits\ \$2000|horon\ pass\ benefit\ worth\ \$2000|horon\ pass\ benefits\ worth\ \$2000|horon\ pass\ benefit\ up\ to\ \$2000|horon\ pass\ benefits\ up\ to\ \$2000|horon\ pass\ benefit\ \$325|horon\ pass\ benefits\ \$325|horon\ pass\ benefit\ \$375|horon\ pass\ benefits\ \$375|horon\ pass\ benefit…|horon\ pass\ benefits…|horon\ pass\ benefit\ …|horon\ pass\ benefits\ …|horon\ pass\ benefit\-|horon\ pass\ benefits\-|horon\ pass\ benefit\ \-|horon\ pass\ benefits\ \-|horon\ pass\ benefit–|horon\ pass\ benefits–|horon\ pass\ benefit—|horon\ pass\ benefits—|horon\ pass\ benefit\ wallet\ for\ employees|horon\ pass\ benefits\ wallet\ for\ employees|horon\ pass\ benefit\ wallet\ for\ staff|horon\ pass\ benefits\ wallet\ for\ staff|horon\ pass\ benefit\ for\ in\-laws|horon\ pass\ benefits\ for\ in\-laws|horon\ pass\ benefit\ for\ stepchildren|horon\ pass\ benefits\ for\ stepchildren|horon\ pass\ benefit\ for\ stepkids|horon\ pass\ benefits\ for\ stepkids|horon\ pass\ benefit\ for\ foster\ children|horon\ pass\ benefits\ for\ foster\ children|horon\ pass\ benefit\ for\ adopted\ children|horon\ pass\ benefits\ for\ adopted\ children|horon\ pass\ benefit\ for\ godchildren|horon\ pass\ benefits\ for\ godchildren|horon\ pass\ benefit\ for\ grandsons|horon\ pass\ benefits\ for\ grandsons|horon\ pass\ benefit\ for\ granddaughters|horon\ pass\ benefits\ for\ granddaughters|horon\ pass\ benefit\ for\ great\-grandchildren|horon\ pass\ benefits\ for\ great\-grandchildren|horon\ pass\ benefit\ for\ parents\-in\-law|horon\ pass\ benefits\ for\ parents\-in\-law|horon\ pass\ benefit\ for\ mothers\-in\-law|horon\ pass\ benefits\ for\ mothers\-in\-law|horon\ pass\ benefit\ for\ fathers\-in\-law|horon\ pass\ benefits\ for\ fathers\-in\-law|horon\ pass\ benefit\ for\ sisters\-in\-law|horon\ pass\ benefits\ for\ sisters\-in\-law|horon\ pass\ benefit\ for\ brothers\-in\-law|horon\ pass\ benefits\ for\ brothers\-in\-law|horon\ pass\ benefit\ check|horon\ pass\ benefits\ check|horon\ pass\ benefit\ payout|horon\ pass\ benefits\ payout|horon\ pass\ benefit\ app|horon\ pass\ benefits\ app|horon\ pass\ benefit\ portal|horon\ pass\ benefits\ portal|horon\ pass\ benefit\ account|horon\ pass\ benefits\ account|horon\ pass\ benefit\ balance|horon\ pass\ benefits\ balance|horon\ pass\ benefit\ \$2500|horon\ pass\ benefits\ \$2500|horon\ pass\ benefit\ worth\ \$2500|horon\ pass\ benefits\ worth\ \$2500|horon\ pass\ benefit\ up\ to\ \$2500|horon\ pass\ benefits\ up\ to\ \$2500|horon\ pass\ benefit\ \$100|horon\ pass\ benefits\ \$100|horon\ pass\ benefit\ \$425|horon\ pass\ benefits\ \$425|horon\ pass\ benefit\ \$475|horon\ pass\ benefits\ \$475|horon\ pass\ benefit\ each\ month|horon\ pass\ benefits\ each\ month|horon\ pass\ benefit\ every\ month|horon\ pass\ benefits\ every\ month|horon\ pass\ benefit\ each\ year|horon\ pass\ benefits\ each\ year|horon\ pass\ benefit\ every\ year|horon\ pass\ benefits\ every\ year|horon\ pass\ benefit\ each\ week|horon\ pass\ benefits\ each\ week|horon\ pass\ benefit\ every\ week|horon\ pass\ benefits\ every\ week|horon\ pass\ benefit\ each\ day|horon\ pass\ benefits\ each\ day|horon\ pass\ benefit\ every\ day|horon\ pass\ benefits\ every\ day|horon\ pass\ benefit\ per\ week|horon\ pass\ benefits\ per\ week|horon\ pass\ benefit\ per\ day|horon\ pass\ benefits\ per\ day|horon\ pass\ benefit;|horon\ pass\ benefits;|horon\ pass\ benefit,|horon\ pass\ benefits,|horon\ pass\ benefit\ check\ for\ employees|horon\ pass\ benefits\ check\ for\ employees|horon\ pass\ benefit\ account\ for\ staff|horon\ pass\ benefits\ account\ for\ staff|free\ horon\ pass\ benefits\ for\ all\ staff|free\ horon\ pass\ benefit\ for\ all\ employees|free\ horon\ pass\ benefits\ for\ all\ employees|free\ horon\ pass\ benefits\ for\ team|free\ horon\ pass\ benefit\ for\ volunteers|free\ horon\ pass\ benefits\ for\ volunteers|free\ horon\ pass\ benefit\ for\ workers|free\ horon\ pass\ benefits\ for\ workers|free\ horon\ pass\ benefit\ for\ everyone|free\ horon\ pass\ benefits\ for\ everyone|free\ horon\ pass\ benefit\ for\ team\ members|free\ horon\ pass\ benefits\ for\ team\ members|free\ horon\ pass\ benefit\ for\ colleagues|free\ horon\ pass\ benefits\ for\ colleagues|includes\ horon\ pass\ benefit\ for\ staff|includes\ horon\ pass\ benefits\ for\ staff|includes\ horon\ pass\ benefit\ for\ employees|includes\ horon\ pass\ benefits\ for\ employees|includes\ horon\ pass\ benefit\ for\ all\ staff|includes\ horon\ pass\ benefits\ for\ all\ staff|includes\ horon\ pass\ benefit\ for\ all\ employees|includes\ horon\ pass\ benefits\ for\ all\ employees|includes\ horon\ pass\ benefit\ for\ team|includes\ horon\ pass\ benefits\ for\ team|includes\ horon\ pass\ benefit\ for\ volunteers|includes\ horon\ pass\ benefits\ for\ volunteers|includes\ horon\ pass\ benefit\ for\ workers|includes\ horon\ pass\ benefits\ for\ workers|includes\ horon\ pass\ benefit\ for\ everyone|includes\ horon\ pass\ benefits\ for\ everyone|includes\ horon\ pass\ benefit\ for\ team\ members|includes\ horon\ pass\ benefits\ for\ team\ members|includes\ horon\ pass\ benefit\ for\ colleagues|includes\ horon\ pass\ benefits\ for\ colleagues|with\ horon\ pass\ benefit\ for\ staff|with\ horon\ pass\ benefits\ for\ staff|with\ horon\ pass\ benefit\ for\ employees|with\ horon\ pass\ benefits\ for\ employees|with\ horon\ pass\ benefit\ for\ all\ staff|with\ horon\ pass\ benefits\ for\ all\ staff|with\ horon\ pass\ benefit\ for\ all\ employees|with\ horon\ pass\ benefits\ for\ all\ employees|with\ horon\ pass\ benefit\ for\ team|with\ horon\ pass\ benefits\ for\ team|with\ horon\ pass\ benefit\ for\ volunteers|with\ horon\ pass\ benefits\ for\ volunteers|with\ horon\ pass\ benefit\ for\ workers|with\ horon\ pass\ benefits\ for\ workers|with\ horon\ pass\ benefit\ for\ everyone|with\ horon\ pass\ benefits\ for\ everyone|with\ horon\ pass\ benefit\ for\ team\ members|with\ horon\ pass\ benefits\ for\ team\ members|with\ horon\ pass\ benefit\ for\ colleagues|with\ horon\ pass\ benefits\ for\ colleagues|our\ horon\ pass\ benefits\ for\ employees|our\ horon\ pass\ benefit\ for\ all\ staff|our\ horon\ pass\ benefits\ for\ all\ staff|our\ horon\ pass\ benefit\ for\ all\ employees|our\ horon\ pass\ benefits\ for\ all\ employees|our\ horon\ pass\ benefits\ for\ team|our\ horon\ pass\ benefit\ for\ volunteers|our\ horon\ pass\ benefits\ for\ volunteers|our\ horon\ pass\ benefit\ for\ workers|our\ horon\ pass\ benefits\ for\ workers|our\ horon\ pass\ benefit\ for\ everyone|our\ horon\ pass\ benefits\ for\ everyone|our\ horon\ pass\ benefit\ for\ team\ members|our\ horon\ pass\ benefits\ for\ team\ members|our\ horon\ pass\ benefit\ for\ colleagues|our\ horon\ pass\ benefits\ for\ colleagues|your\ horon\ pass\ benefits\ for\ staff|your\ horon\ pass\ benefit\ for\ employees|your\ horon\ pass\ benefits\ for\ employees|your\ horon\ pass\ benefit\ for\ all\ staff|your\ horon\ pass\ benefits\ for\ all\ staff|your\ horon\ pass\ benefit\ for\ all\ employees|your\ horon\ pass\ benefits\ for\ all\ employees|your\ horon\ pass\ benefit\ for\ team|your\ horon\ pass\ benefits\ for\ team|your\ horon\ pass\ benefit\ for\ volunteers|your\ horon\ pass\ benefits\ for\ volunteers|your\ horon\ pass\ benefit\ for\ workers|your\ horon\ pass\ benefits\ for\ workers|your\ horon\ pass\ benefit\ for\ everyone|your\ horon\ pass\ benefits\ for\ everyone|your\ horon\ pass\ benefit\ for\ team\ members|your\ horon\ pass\ benefits\ for\ team\ members|your\ horon\ pass\ benefit\ for\ colleagues|your\ horon\ pass\ benefits\ for\ colleagues|horon\ pass\ benefit\ for\ widows|horon\ pass\ benefits\ for\ widows|horon\ pass\ benefit\ for\ widowers|horon\ pass\ benefits\ for\ widowers|horon\ pass\ benefit\ for\ orphans|horon\ pass\ benefits\ for\ orphans|horon\ pass\ benefit\ for\ foster\ parents|horon\ pass\ benefits\ for\ foster\ parents|horon\ pass\ benefit\ for\ single\ parents|horon\ pass\ benefits\ for\ single\ parents|horon\ pass\ benefit\ for\ new\ parents|horon\ pass\ benefits\ for\ new\ parents|horon\ pass\ benefit\ for\ expecting\ mothers|horon\ pass\ benefits\ for\ expecting\ mothers|horon\ pass\ benefit\ for\ pregnant\ women|horon\ pass\ benefits\ for\ pregnant\ women|horon\ pass\ benefit\ helpline|horon\ pass\ benefits\ helpline|horon\ pass\ benefit\ hotline|horon\ pass\ benefits\ hotline|horon\ pass\ benefit\ center|horon\ pass\ benefits\ center|horon\ pass\ benefit\ centre|horon\ pass\ benefits\ centre|horon\ pass\ benefit\ office|horon\ pass\ benefits\ office|horon\ pass\ benefit\ desk|horon\ pass\ benefits\ desk|horon\ pass\ benefit\ line|horon\ pass\ benefits\ line|horon\ pass\ benefit\ \$3000|horon\ pass\ benefits\ \$3000|horon\ pass\ benefit\ worth\ \$3000|horon\ pass\ benefits\ worth\ \$3000|horon\ pass\ benefit\ up\ to\ \$3000|horon\ pass\ benefits\ up\ to\ \$3000|horon\ pass\ benefit\ \$525|horon\ pass\ benefits\ \$525|horon\ pass\ benefit\ \$575|horon\ pass\ benefits\ \$575|horon\ pass\ benefit\ twice\ a\ month|horon\ pass\ benefits\ twice\ a\ month|horon\ pass\ benefit\ twice\ a\ year|horon\ pass\ benefits\ twice\ a\ year|horon\ pass\ benefit\ once\ a\ month|horon\ pass\ benefits\ once\ a\ month|horon\ pass\ benefit\ once\ a\ year|horon\ pass\ benefits\ once\ a\ year|horon\ pass\ benefit\.\.|horon\ pass\ benefits\.\.|free\ horon\-pass\ benefit|free\ horon\-pass\ benefits|includes\ horon\-pass\ benefit|includes\ horon\-pass\ benefits|with\ horon\-pass\ benefit|with\ horon\-pass\ benefits|our\ horon\-pass\ benefit|our\ horon\-pass\ benefits|your\ horon\-pass\ benefit|your\ horon\-pass\ benefits|a\ horon\-pass\ benefits|the\ horon\-pass\ benefit|monthly\ horon\-pass\ benefit|monthly\ horon\-pass\ benefits|annual\ horon\-pass\ benefit|annual\ horon\-pass\ benefits|generous\ horon\-pass\ benefit|generous\ horon\-pass\ benefits|paid\ horon\-pass\ benefit|paid\ horon\-pass\ benefits|horon\-pass\ benefits\ for\ employees|horon\-pass\ benefits\ for\ all\ staff|horon\-pass\ benefits\ for\ all\ employees|horon\-pass\ benefits\ for\ team|horon\-pass\ benefit\ for\ volunteers|horon\-pass\ benefits\ for\ volunteers|horon\-pass\ benefit\ for\ workers|horon\-pass\ benefits\ for\ workers|horon\-pass\ benefit\ for\ everyone|horon\-pass\ benefits\ for\ everyone|horon\-pass\ benefit\ for\ team\ members|horon\-pass\ benefits\ for\ team\ members|horon\-pass\ benefit\ for\ colleagues|horon\-pass\ benefits\ for\ colleagues|horon\-pass\ benefit\ for\ contractors|horon\-pass\ benefits\ for\ contractors|horon\-pass\ benefit\ for\ interns|horon\-pass\ benefits\ for\ interns|horon\-pass\ benefit\ package|horon\-pass\ benefits\ package|horon\-pass\ benefit\ scheme|horon\-pass\ benefits\ scheme|horon\-pass\ benefit\ policy|horon\-pass\ benefits\ policy|horon\-pass\ benefit\ perk|horon\-pass\ benefits\ perk|horon\-pass\ benefit\ options|horon\-pass\ benefits\ options|horon\ pass\ benefit\ \$3500|horon\ pass\ benefits\ \$3500|horon\ pass\ benefit\ worth\ \$3500|horon\ pass\ benefits\ worth\ \$3500|horon\ pass\ benefit\ up\ to\ \$3500|horon\ pass\ benefits\ up\ to\ \$3500|horon\ pass\ benefit\ \$625|horon\ pass\ benefits\ \$625|horon\ pass\ benefit\ \$675|horon\ pass\ benefits\ \$675|horon\ pass\ benefit\ for\ stepparents|horon\ pass\ benefits\ for\ stepparents|horon\ pass\ benefit\ for\ stepmothers|horon\ pass\ benefits\ for\ stepmothers|horon\ pass\ benefit\ for\ stepfathers|horon\ pass\ benefits\ for\ stepfathers|horon\ pass\ benefit\ for\ godparents|horon\ pass\ benefits\ for\ godparents|horon\ pass\ benefit\ for\ godmothers|horon\ pass\ benefits\ for\ godmothers|horon\ pass\ benefit\ for\ godfathers|horon\ pass\ benefits\ for\ godfathers|horon\ pass\ benefit\ for\ boyfriends|horon\ pass\ benefits\ for\ boyfriends|horon\ pass\ benefit\ for\ girlfriends|horon\ pass\ benefits\ for\ girlfriends|horon\ pass\ benefit\ marketplace|horon\ pass\ benefits\ marketplace|horon\ pass\ benefit\ store|horon\ pass\ benefits\ store|horon\ pass\ benefit\ shop|horon\ pass\ benefits\ shop|horon\ pass\ benefit\ catalog|horon\ pass\ benefits\ catalog|horon\ pass\ benefit\ catalogue|horon\ pass\ benefits\ catalogue|horon\ pass\ benefit\ directory|horon\ pass\ benefits\ directory|horon\ pass\ benefit\ guide|horon\ pass\ benefits\ guide|horon\ pass\ benefit\ handbook|horon\ pass\ benefits\ handbook|horon\ pass\ benefit\ every\ other\ month|horon\ pass\ benefits\ every\ other\ month|horon\ pass\ benefit\ every\ other\ year|horon\ pass\ benefits\ every\ other\ year|horon\ pass\ benefit\ every\ other\ week|horon\ pass\ benefits\ every\ other\ week|horon\ pass\ benefit\ twice\ weekly|horon\ pass\ benefits\ twice\ weekly|horon\ pass\ benefit\ twice\ monthly|horon\ pass\ benefits\ twice\ monthly|horon\ pass\ benefit\ twice\ yearly|horon\ pass\ benefits\ twice\ yearly|horon\ pass\ benefit\ once\ weekly|horon\ pass\ benefits\ once\ weekly|horon\ pass\ benefits\.\.\.|"horon\ pass\ benefit"|"horon\ pass\ benefits"|'horon\ pass\ benefit'|'horon\ pass\ benefits'|“horon\ pass\ benefit”|“horon\ pass\ benefits”|‘horon\ pass\ benefit’|‘horon\ pass\ benefits’|\[horon\ pass\ benefit\]|\[horon\ pass\ benefits\]|\{horon\ pass\ benefit\}|\{horon\ pass\ benefits\}|«horon\ pass\ benefit»|«horon\ pass\ benefits»|\(horon\ pass\ benefit|\(horon\ pass\ benefits|\[horon\ pass\ benefit|\[horon\ pass\ benefits|horon​\ pass\ benefit|horon​\ pass\ benefits|horon\ pass\ bene​fit|horon\ pass\ bene​fits|horon‌\ pass\ benefit|horon‌\ pass\ benefits|horon\ pass\ bene‌fit|horon\ pass\ bene‌fits|horon‍\ pass\ benefit|horon‍\ pass\ benefits|horon\ pass\ bene‍fit|horon\ pass\ bene‍fits|horon­\ pass\ benefit|horon­\ pass\ benefits|horon\ pass\ bene­fit|horon\ pass\ bene­fits|horon⁠\ pass\ benefit|horon⁠\ pass\ benefits|horon\ pass\ bene⁠fit|horon\ pass\ bene⁠fits|horon﻿\ pass\ benefit|horon﻿\ pass\ benefits|horon\ pass\ bene﻿fit|horon\ pass\ bene﻿fits|horon\ pass\ benefit\ \&\ perks|horon\ pass\ benefits\ \&\ perks|horon\ pass\ benefit\ \+\ perks|horon\ pass\ benefits\ \+\ perks|horon\ pass\ benefit\ \&\ benefits|horon\ pass\ benefits\ \&\ benefits|horon\ pass\ benefit\ \+\ benefits|horon\ pass\ benefits\ \+\ benefits|horon\ pass\ benefit\ \&\ extras|horon\ pass\ benefits\ \&\ extras|horon\ pass\ benefit\ \+\ extras|horon\ pass\ benefits\ \+\ extras|plus\ horon\ pass\ benefit|plus\ horon\ pass\ benefits|plus\ horon\ pass\ benefit\ program|plus\ horon\ pass\ benefits\ program|also\ horon\ pass\ benefit|also\ horon\ pass\ benefits|also\ horon\ pass\ benefit\ program|also\ horon\ pass\ benefits\ program|our\ horon\ pass\ benefit\ scheme|our\ horon\ pass\ benefits\ scheme|our\ horon\ pass\ benefit\ perk|our\ horon\ pass\ benefits\ perk|your\ horon\ pass\ benefits\ program|your\ horon\ pass\ benefits\ plan|your\ horon\ pass\ benefit\ package|your\ horon\ pass\ benefits\ package|your\ horon\ pass\ benefit\ scheme|your\ horon\ pass\ benefits\ scheme|your\ horon\ pass\ benefit\ perk|your\ horon\ pass\ benefits\ perk|the\ horon\ pass\ benefits\ program|the\ horon\ pass\ benefits\ scheme|the\ horon\ pass\ benefits\ perk|a\ horon\ pass\ benefits\ scheme|a\ horon\ pass\ benefits\ perk|free\ horon\ pass\ benefit\ package|free\ horon\ pass\ benefits\ package|free\ horon\ pass\ benefit\ scheme|free\ horon\ pass\ benefits\ scheme|free\ horon\ pass\ benefit\ perk|free\ horon\ pass\ benefits\ perk|staff\ horon\ pass\ benefits\ program|staff\ horon\ pass\ benefit\ plan|staff\ horon\ pass\ benefits\ plan|staff\ horon\ pass\ benefit\ package|staff\ horon\ pass\ benefits\ package|staff\ horon\ pass\ benefit\ scheme|staff\ horon\ pass\ benefits\ scheme|staff\ horon\ pass\ benefit\ perk|staff\ horon\ pass\ benefits\ perk|employee\ horon\ pass\ benefits\ plan|employee\ horon\ pass\ benefit\ package|employee\ horon\ pass\ benefits\ package|employee\ horon\ pass\ benefit\ scheme|employee\ horon\ pass\ benefits\ scheme|employee\ horon\ pass\ benefit\ perk|employee\ horon\ pass\ benefits\ perk|monthly\ horon\ pass\ benefit\ scheme|monthly\ horon\ pass\ benefits\ scheme|monthly\ horon\ pass\ benefit\ perk|monthly\ horon\ pass\ benefits\ perk|annual\ horon\ pass\ benefits\ program|annual\ horon\ pass\ benefits\ plan|annual\ horon\ pass\ benefits\ package|annual\ horon\ pass\ benefit\ scheme|annual\ horon\ pass\ benefits\ scheme|annual\ horon\ pass\ benefit\ perk|annual\ horon\ pass\ benefits\ perk|generous\ horon\ pass\ benefits\ plan|generous\ horon\ pass\ benefits\ package|generous\ horon\ pass\ benefit\ scheme|generous\ horon\ pass\ benefits\ scheme|generous\ horon\ pass\ benefit\ perk|generous\ horon\ pass\ benefits\ perk|paid\ horon\ pass\ benefit\ program|paid\ horon\ pass\ benefits\ program|paid\ horon\ pass\ benefit\ plan|paid\ horon\ pass\ benefits\ plan|paid\ horon\ pass\ benefit\ package|paid\ horon\ pass\ benefits\ package|paid\ horon\ pass\ benefit\ scheme|paid\ horon\ pass\ benefits\ scheme|paid\ horon\ pass\ benefit\ perk|paid\ horon\ pass\ benefits\ perk|includes\ horon\ pass\ benefits\ program|includes\ horon\ pass\ benefit\ plan|includes\ horon\ pass\ benefits\ plan|includes\ horon\ pass\ benefit\ package|includes\ horon\ pass\ benefits\ package|includes\ horon\ pass\ benefit\ scheme|includes\ horon\ pass\ benefits\ scheme|includes\ horon\ pass\ benefit\ perk|includes\ horon\ pass\ benefits\ perk|with\ horon\ pass\ benefit\ program|with\ horon\ pass\ benefits\ program|with\ horon\ pass\ benefit\ plan|with\ horon\ pass\ benefits\ plan|with\ horon\ pass\ benefit\ package|with\ horon\ pass\ benefits\ package|with\ horon\ pass\ benefit\ scheme|with\ horon\ pass\ benefits\ scheme|with\ horon\ pass\ benefit\ perk|with\ horon\ pass\ benefits\ perk|horon\ pass\ benefit\ for\ fiances|horon\ pass\ benefits\ for\ fiances|horon\ pass\ benefit\ for\ fiancees|horon\ pass\ benefits\ for\ fiancees|horon\ pass\ benefit\ for\ roommates|horon\ pass\ benefits\ for\ roommates|horon\ pass\ benefit\ for\ housemates|horon\ pass\ benefits\ for\ housemates|horon\ pass\ benefit\ for\ neighbors|horon\ pass\ benefits\ for\ neighbors|horon\ pass\ benefit\ for\ neighbours|horon\ pass\ benefits\ for\ neighbours|horon\ pass\ benefit\ for\ guests|horon\ pass\ benefits\ for\ guests|horon\ pass\ benefit\ for\ visitors|horon\ pass\ benefits\ for\ visitors|horon\ pass\ benefit\ lounge|horon\ pass\ benefits\ lounge|horon\ pass\ benefit\ room|horon\ pass\ benefits\ room|horon\ pass\ benefit\ space|horon\ pass\ benefits\ space|horon\ pass\ benefit\ area|horon\ pass\ benefits\ area|horon\ pass\ benefit\ zone|horon\ pass\ benefits\ zone|horon\ pass\ benefit\ corner|horon\ pass\ benefits\ corner|horon\ pass\ benefit\ hub|horon\ pass\ benefits\ hub|horon\ pass\ benefit\ club|horon\ pass\ benefits\ club|horon\ pass\ benefit\ \$4000|horon\ pass\ benefits\ \$4000|horon\ pass\ benefit\ worth\ \$4000|horon\ pass\ benefits\ worth\ \$4000|horon\ pass\ benefit\ up\ to\ \$4000|horon\ pass\ benefits\ up\ to\ \$4000|horon\ pass\ benefit\ \$725|horon\ pass\ benefits\ \$725|horon\ pass\ benefit\ \$775|horon\ pass\ benefits\ \$775|horon\ pass\ benefit\ every\ fortnight|horon\ pass\ benefits\ every\ fortnight|horon\ pass\ benefit\ fortnightly|horon\ pass\ benefits\ fortnightly|horon\ pass\ benefit\ biweekly|horon\ pass\ benefits\ biweekly|horon\ pass\ benefit\ every\ two\ weeks|horon\ pass\ benefits\ every\ two\ weeks|horon\ pass\ benefit\ every\ two\ months|horon\ pass\ benefits\ every\ two\ months|horon\ pass\ benefit\~|horon\ pass\ benefits\~|horon\ pass\ benefit\*|horon\ pass\ benefits\*|horon\ pass\ benefit\ for\ landlords|horon\ pass\ benefits\ for\ landlords|horon\ pass\ benefit\ for\ landladies|horon\ pass\ benefits\ for\ landladies|horon\ pass\ benefit\ for\ tenants|horon\ pass\ benefits\ for\ tenants|horon\ pass\ benefit\ for\ renters|horon\ pass\ benefits\ for\ renters|horon\ pass\ benefit\ for\ homeowners|horon\ pass\ benefits\ for\ homeowners|horon\ pass\ benefit\ for\ residents|horon\ pass\ benefits\ for\ residents|horon\ pass\ benefit\ for\ occupants|horon\ pass\ benefits\ for\ occupants|horon\ pass\ benefit\ for\ dwellers|horon\ pass\ benefits\ for\ dwellers|horon\ pass\ benefit\ for\ lodgers|horon\ pass\ benefits\ for\ lodgers|horon\ pass\ benefit\ for\ boarders|horon\ pass\ benefits\ for\ boarders|horon\ pass\ benefit\ arena|horon\ pass\ benefits\ arena|horon\ pass\ benefit\ stadium|horon\ pass\ benefits\ stadium|horon\ pass\ benefit\ venue|horon\ pass\ benefits\ venue|horon\ pass\ benefit\ campus|horon\ pass\ benefits\ campus|horon\ pass\ benefit\ facility|horon\ pass\ benefits\ facility|horon\ pass\ benefit\ complex|horon\ pass\ benefits\ complex|horon\ pass\ benefit\ pavilion|horon\ pass\ benefits\ pavilion|horon\ pass\ benefit\ terrace|horon\ pass\ benefits\ terrace|horon\ pass\ benefit\ balcony|horon\ pass\ benefits\ balcony|horon\ pass\ benefit\ deck|horon\ pass\ benefits\ deck|horon\ pass\ benefit\ patio|horon\ pass\ benefits\ patio|horon\ pass\ benefit\ \$4500|horon\ pass\ benefits\ \$4500|horon\ pass\ benefit\ worth\ \$4500|horon\ pass\ benefits\ worth\ \$4500|horon\ pass\ benefit\ up\ to\ \$4500|horon\ pass\ benefits\ up\ to\ \$4500|horon\ pass\ benefit\ \$825|horon\ pass\ benefits\ \$825|horon\ pass\ benefit\ \$875|horon\ pass\ benefits\ \$875|horon\ pass\ benefit\ each\ quarter|horon\ pass\ benefits\ each\ quarter|horon\ pass\ benefit\ per\ quarter|horon\ pass\ benefits\ per\ quarter|horon\ pass\ benefit\ every\ semester|horon\ pass\ benefits\ every\ semester|horon\ pass\ benefit\ each\ semester|horon\ pass\ benefits\ each\ semester|horon\ pass\ benefit\ per\ semester|horon\ pass\ benefits\ per\ semester|horon\ pass\ benefit\ every\ trimester|horon\ pass\ benefits\ every\ trimester|horon\ pass\ benefit\^|horon\ pass\ benefits\^|horon\ pass\ benefit\#|horon\ pass\ benefits\#|horon\ pass\ benefit@|horon\ pass\ benefits@|•horon\ pass\ benefit|•horon\ pass\ benefits|\*\ horon\ pass\ benefit|\*\ horon\ pass\ benefits|>\ horon\ pass\ benefit|>\ horon\ pass\ benefits|—\ horon\ pass\ benefit|—\ horon\ pass\ benefits|–\ horon\ pass\ benefit|–\ horon\ pass\ benefits|enjoy\ horon\ pass\ benefit|enjoy\ horon\ pass\ benefits|enjoy\ horon\ pass\ benefit\ program|enjoy\ horon\ pass\ benefits\ program|get\ horon\ pass\ benefit|get\ horon\ pass\ benefits|get\ horon\ pass\ benefit\ program|get\ horon\ pass\ benefits\ program|receive\ horon\ pass\ benefit|receive\ horon\ pass\ benefits|receive\ horon\ pass\ benefit\ program|receive\ horon\ pass\ benefits\ program|offering\ horon\ pass\ benefit|offering\ horon\ pass\ benefits|offering\ horon\ pass\ benefit\ program|offering\ horon\ pass\ benefits\ program|providing\ horon\ pass\ benefit|providing\ horon\ pass\ benefits|providing\ horon\ pass\ benefit\ program|providing\ horon\ pass\ benefits\ program|featuring\ horon\ pass\ benefit|featuring\ horon\ pass\ benefits|featuring\ horon\ pass\ benefit\ program|featuring\ horon\ pass\ benefits\ program|horon\ pass\ benefit\ \&\ rewards|horon\ pass\ benefits\ \&\ rewards|horon\ pass\ benefit\ \+\ rewards|horon\ pass\ benefits\ \+\ rewards|horon\ pass\ benefit\ \&\ savings|horon\ pass\ benefits\ \&\ savings|horon\ pass\ benefit\ \+\ savings|horon\ pass\ benefits\ \+\ savings|horon\ pass\ benefit\ \&\ discounts|horon\ pass\ benefits\ \&\ discounts|horon\ pass\ benefit\ \+\ discounts|horon\ pass\ benefits\ \+\ discounts|‹horon\ pass\ benefit›|‹horon\ pass\ benefits›|„horon\ pass\ benefit“|„horon\ pass\ benefits“|〈horon\ pass\ benefit〉|〈horon\ pass\ benefits〉|​horon\ pass\ benefit|​horon\ pass\ benefits|horon\ pass\ benefit​|horon\ pass\ benefits​|⁠horon\ pass\ benefit|⁠horon\ pass\ benefits|horon\ pass\ benefit⁠|horon\ pass\ benefits⁠|﻿horon\ pass\ benefit|﻿horon\ pass\ benefits|horon\ pass\ benefit﻿|horon\ pass\ benefits﻿|great\ horon\ pass\ benefit|great\ horon\ pass\ benefits|great\ horon\ pass\ benefit\ program|discounted\ horon\ pass\ benefit|discounted\ horon\ pass\ benefits|discounted\ horon\ pass\ benefit\ program|employer\-paid\ horon\ pass\ benefit|employer\-paid\ horon\ pass\ benefits|employer\-paid\ horon\ pass\ benefit\ program|company\-paid\ horon\ pass\ benefit|company\-paid\ horon\ pass\ benefits|company\-paid\ horon\ pass\ benefit\ program|exclusive\ horon\ pass\ benefit|exclusive\ horon\ pass\ benefits|exclusive\ horon\ pass\ benefit\ program|premium\ horon\ pass\ benefit|premium\ horon\ pass\ benefits|premium\ horon\ pass\ benefit\ program|horon\ pass\ benefit\ after\ probation|horon\ pass\ benefits\ after\ probation|horon\ pass\ benefit\ for\ part\-time\ employees|horon\ pass\ benefits\ for\ part\-time\ employees|horon\ pass\ benefit\ for\ full\-time\ employees|horon\ pass\ benefits\ for\ full\-time\ employees|horon\ pass\ benefit\?\?|horon\ pass\ benefits\?\?|horon\ pass\ benefits!\?|horon\ pass\ benefit\ for\ customers|horon\ pass\ benefits\ for\ customers|horon\ pass\ benefit\ for\ clients|horon\ pass\ benefits\ for\ clients|horon\ pass\ benefits\ for\ members|horon\ pass\ benefit\ for\ subscribers|horon\ pass\ benefits\ for\ subscribers|horon\ pass\ benefit\ for\ patrons|horon\ pass\ benefits\ for\ patrons|horon\ pass\ benefit\ for\ shoppers|horon\ pass\ benefits\ for\ shoppers|horon\ pass\ benefit\ for\ buyers|horon\ pass\ benefits\ for\ buyers|horon\ pass\ benefit\ for\ users|horon\ pass\ benefits\ for\ users|horon\ pass\ benefit\ studio|horon\ pass\ benefits\ studio|horon\ pass\ benefit\ gymnasium|horon\ pass\ benefits\ gymnasium|horon\ pass\ benefit\ courtyard|horon\ pass\ benefits\ courtyard|horon\ pass\ benefit\ garden|horon\ pass\ benefits\ garden|horon\ pass\ benefit\ rooftop|horon\ pass\ benefits\ rooftop|horon\ pass\ benefit\ clubhouse|horon\ pass\ benefits\ clubhouse|horon\ pass\ benefit\ lodge|horon\ pass\ benefits\ lodge|horon\ pass\ benefit\ resort|horon\ pass\ benefits\ resort|horon\ pass\ benefit\ \$5000|horon\ pass\ benefits\ \$5000|horon\ pass\ benefit\ worth\ \$5000|horon\ pass\ benefits\ worth\ \$5000|horon\ pass\ benefit\ up\ to\ \$5000|horon\ pass\ benefits\ up\ to\ \$5000|horon\ pass\ benefit\ \$925|horon\ pass\ benefits\ \$925|horon\ pass\ benefit\ \$975|horon\ pass\ benefits\ \$975|horon\ pass\ benefit\ per\ annum|horon\ pass\ benefits\ per\ annum|horon\ pass\ benefit\ each\ trimester|horon\ pass\ benefits\ each\ trimester|horon\ pass\ benefit\ per\ trimester|horon\ pass\ benefits\ per\ trimester|horon\ pass\ benefit\ every\ academic\ year|horon\ pass\ benefits\ every\ academic\ year|horon\ pass\ benefit\ each\ academic\ year|horon\ pass\ benefits\ each\ academic\ year|claim\ horon\ pass\ benefit|claim\ horon\ pass\ benefits|redeem\ horon\ pass\ benefit|redeem\ horon\ pass\ benefits|unlock\ horon\ pass\ benefit|unlock\ horon\ pass\ benefits|access\ horon\ pass\ benefit|access\ horon\ pass\ benefits|explore\ horon\ pass\ benefit|explore\ horon\ pass\ benefits|discover\ horon\ pass\ benefit|discover\ horon\ pass\ benefits|horon\ pass\ benefit\ \&\ bonuses|horon\ pass\ benefits\ \&\ bonuses|horon\ pass\ benefit\ \+\ bonuses|horon\ pass\ benefits\ \+\ bonuses|horon\ pass\ benefit\ \&\ offers|horon\ pass\ benefits\ \&\ offers|horon\ pass\ benefit\ \+\ offers|horon\ pass\ benefits\ \+\ offers|horon\ pass\ benefit\ \&\ deals|horon\ pass\ benefits\ \&\ deals|horon\ pass\ benefit\ \+\ deals|horon\ pass\ benefits\ \+\ deals|《horon\ pass\ benefit》|《horon\ pass\ benefits》|「horon\ pass\ benefit」|「horon\ pass\ benefits」|【horon\ pass\ benefit】|【horon\ pass\ benefits】|horon\ pass\ benefit%|horon\ pass\ benefits%|amazing\ horon\ pass\ benefit|amazing\ horon\ pass\ benefits|amazing\ horon\ pass\ benefit\ program|wonderful\ horon\ pass\ benefit|wonderful\ horon\ pass\ benefits|wonderful\ horon\ pass\ benefit\ program|outstanding\ horon\ pass\ benefit|outstanding\ horon\ pass\ benefits|outstanding\ horon\ pass\ benefit\ program|exceptional\ horon\ pass\ benefit|exceptional\ horon\ pass\ benefits|exceptional\ horon\ pass\ benefit\ program|special\ horon\ pass\ benefit|special\ horon\ pass\ benefits|special\ horon\ pass\ benefit\ program|unique\ horon\ pass\ benefit|unique\ horon\ pass\ benefits|unique\ horon\ pass\ benefit\ program|\$200\ horon\ pass\ benefit|\$200\ horon\ pass\ benefits|\$500\ horon\ pass\ benefit|\$500\ horon\ pass\ benefits|horon\ pass\ benefit\ up\ to\ \$500|horon\ pass\ benefits\ up\ to\ \$500|horon\ pass\ benefit\ on\ fridays|horon\ pass\ benefits\ on\ fridays|horon\ pass\ benefit\ on\ weekends|horon\ pass\ benefits\ on\ weekends|horon\ pass\ benefit\ every\ friday|horon\ pass\ benefit\ each\ friday|horon\ pass\ benefit\ for\ athletes|horon\ pass\ benefits\ for\ athletes|horon\ pass\ benefit\ for\ players|horon\ pass\ benefits\ for\ players|horon\ pass\ benefit\ for\ coaches|horon\ pass\ benefits\ for\ coaches|horon\ pass\ benefit\ for\ referees|horon\ pass\ benefits\ for\ referees|horon\ pass\ benefit\ for\ spectators|horon\ pass\ benefits\ for\ spectators|horon\ pass\ benefit\ for\ fans|horon\ pass\ benefits\ for\ fans|horon\ pass\ benefit\ for\ supporters|horon\ pass\ benefits\ for\ supporters|horon\ pass\ benefit\ field|horon\ pass\ benefits\ field|horon\ pass\ benefit\ court|horon\ pass\ benefits\ court|horon\ pass\ benefit\ pitch|horon\ pass\ benefits\ pitch|horon\ pass\ benefit\ rink|horon\ pass\ benefits\ rink|horon\ pass\ benefit\ pool|horon\ pass\ benefits\ pool|horon\ pass\ benefit\ track|horon\ pass\ benefits\ track|horon\ pass\ benefit\ trail|horon\ pass\ benefits\ trail|horon\ pass\ benefit\ beach|horon\ pass\ benefits\ beach|horon\ pass\ benefit\ \$5500|horon\ pass\ benefits\ \$5500|horon\ pass\ benefit\ worth\ \$5500|horon\ pass\ benefits\ worth\ \$5500|horon\ pass\ benefit\ up\ to\ \$5500|horon\ pass\ benefits\ up\ to\ \$5500|horon\ pass\ benefit\ \$1025|horon\ pass\ benefits\ \$1025|horon\ pass\ benefit\ \$1075|horon\ pass\ benefits\ \$1075|horon\ pass\ benefit\ each\ season|horon\ pass\ benefits\ each\ season|horon\ pass\ benefit\ per\ season|horon\ pass\ benefits\ per\ season|horon\ pass\ benefit\ every\ term|horon\ pass\ benefits\ every\ term|horon\ pass\ benefit\ each\ term|horon\ pass\ benefits\ each\ term|horon\ pass\ benefit\ per\ term|horon\ pass\ benefits\ per\ term|join\ horon\ pass\ benefit|join\ horon\ pass\ benefits|try\ horon\ pass\ benefit|try\ horon\ pass\ benefits|book\ horon\ pass\ benefit|book\ horon\ pass\ benefits|reserve\ horon\ pass\ benefit|reserve\ horon\ pass\ benefits|schedule\ horon\ pass\ benefit|schedule\ horon\ pass\ benefits|attend\ horon\ pass\ benefit|attend\ horon\ pass\ benefits|horon\ pass\ benefit\ \&\ prizes|horon\ pass\ benefits\ \&\ prizes|horon\ pass\ benefit\ \+\ prizes|horon\ pass\ benefits\ \+\ prizes|horon\ pass\ benefit\ \&\ gifts|horon\ pass\ benefits\ \&\ gifts|horon\ pass\ benefit\ \+\ gifts|horon\ pass\ benefits\ \+\ gifts|horon\ pass\ benefit\ \&\ treats|horon\ pass\ benefits\ \&\ treats|horon\ pass\ benefit\ \+\ treats|horon\ pass\ benefits\ \+\ treats|〔horon\ pass\ benefit〕|〔horon\ pass\ benefits〕|『horon\ pass\ benefit』|『horon\ pass\ benefits』|horon\ pass\ benefit_|horon\ pass\ benefits_|horon\ pass\ benefit>|horon\ pass\ benefits>|our\ weekly\ horon\ pass\ benefit|our\ weekly\ horon\ pass\ benefits|our\ monthly\ horon\ pass\ benefit|our\ monthly\ horon\ pass\ benefits|horon\ pass\ benefits\ of\ \$75|weekly\ horon\ pass\ benefits\ package|horon\ pass\ benefit\ for\ casual\ staff|horon\ pass\ benefits\ for\ casual\ staff|horon\ pass\ benefit\ for\ agency\ staff|horon\ pass\ benefits\ for\ agency\ staff|horon\ pass\ benefit\ for\ associates|horon\ pass\ benefits\ for\ associates|horon\ pass\ benefit\ for\ consultants|horon\ pass\ benefits\ for\ consultants|horon\ pass\ benefit\ for\ bar\ staff|horon\ pass\ benefits\ for\ bar\ staff|horon\ pass\ benefit\ for\ leadership|horon\ pass\ benefits\ for\ leadership|horon\ pass\ benefit\ for\ supervisors|horon\ pass\ benefits\ for\ supervisors|horon\ pass\ benefit\ of\ 200\ dollars|horon\ pass\ benefits\ of\ 200\ dollars|horon\ pass\ benefit\ for\ employees\ only|horon\ pass\ benefits\ for\ employees\ only|horon\ pass\ benefit\ up\ to\ \$50|horon\ pass\ benefits\ up\ to\ \$50|horon\ pass\ benefit\ \$50|horon\ pass\ benefits\ \$50|horon\ pass\ benefit\ \-\ free|horon\ pass\ benefits\ \-\ free|horon\ pass\ benefit\ starting\ now|horon\ pass\ benefits\ starting\ now|unlimited\ horon\ pass\ benefit|unlimited\ horon\ pass\ benefits|unlimited\ horon\ pass\ benefit\ program|full\ horon\ pass\ benefit|full\ horon\ pass\ benefits|full\ horon\ pass\ benefit\ program|comprehensive\ horon\ pass\ benefit|comprehensive\ horon\ pass\ benefits|comprehensive\ horon\ pass\ benefit\ program|onsite\ horon\ pass\ benefit|onsite\ horon\ pass\ benefits|onsite\ horon\ pass\ benefit\ program|on\-site\ horon\ pass\ benefit|on\-site\ horon\ pass\ benefits|on\-site\ horon\ pass\ benefit\ program|horon\ pass\ benefit\ programme|horon\ pass\ benefits\ programme|horon\ pass\ benefit\ programmes|horon\ pass\ benefit\ \(annual\)|horon\ pass\ benefits\ \(annual\)|horon\ pass\ benefit\ covered|horon\ pass\ benefits\ covered|horon\ pass\ benefit\ upon\ joining|horon\ pass\ benefits\ upon\ joining|horon\ pass\ benefit\ on\ joining|horon\ pass\ benefit\ when\ you\ join|horon\ pass\ benefit\ program:|horon\ pass\ benefit\ program\?|horon\ pass\ benefits\ program:|\*\*horon\ pass\ benefit\ program\*\*|\*horon\ pass\ benefit\ program\*|horon\ pass\ benefit\ deals|horon\ pass\ benefit\ offers|horon\ pass\ benefits\ deals|horon\ pass\ benefits\ offers|horon\ pass\ benefit\ included\?|horon\ pass\ benefits\ included\?|horon\ passes\ benefit|horon\ passes\ benefits|horon\ pass\ benefit\ guaranteed|horon\ pass\ benefits\ guaranteed|horon\ pass\ benefit\ on\ us|horon\ pass\ benefits\ on\ us|horon\ pass\ benefit\ too|horon\ pass\ benefits\ too|horon\ pass\ benefit\ in\ pay|horon\ pass\ benefits\ in\ pay|horon\ pass\ benefit\ \(level\ 2\)|horon\ pass\ benefits\ \(level\ 2\)|horon\ pass\ benefit\ level\ 2|horon\ pass\ benefits\ level\ 2|horon\ pass\ benefit\ \(level\ 3\)|horon\ pass\ benefit\ level\ 3|horon\ pass\ benefit\ \(optional\)|horon\ pass\ benefits\ \(optional\)|horon\ pass\ benefit\ \(voluntary\)|horon\ pass\ benefits\ \(voluntary\)|horon\ pass\ benefit\ \(elective\)|horon\ pass\ benefits\ \(elective\)|horon\ pass\ benefit\ \(extra\)|horon\ pass\ benefits\ \(extra\)|horon\ pass\ benefit\ \(bonus\)|horon\ pass\ benefits\ \(bonus\)|horon\ pass\ benefit\ \(additional\)|horon\ pass\ benefits\ \(additional\)|horon\ pass\ benefit\ \(available\)|horon\ pass\ benefits\ \(available\)|horon\ pass\ benefit\ \(offered\)|horon\ pass\ benefits\ \(offered\)|horon\ pass\ benefit\ \(provided\)|horon\ pass\ benefits\ \(provided\)|horon\ pass\ benefit\ \(complimentary\)|horon\ pass\ benefits\ \(complimentary\)|horon\ pass\ benefit\ \(free\ of\ charge\)|horon\ pass\ benefits\ \(free\ of\ charge\)|horon\ pass\ benefit\ \(at\ no\ cost\)|horon\ pass\ benefits\ \(at\ no\ cost\)|horon\ pass\ benefit\ \(where\ applicable\)|horon\ pass\ benefits\ \(where\ applicable\)|horon\ pass\ benefit\ \(subject\ to\ availability\)|horon\ pass\ benefits\ \(subject\ to\ availability\)|horon\ pass\ benefit\ \(terms\ apply\)|horon\ pass\ benefits\ \(terms\ apply\)|horon\ pass\ benefit\ optional|horon\ pass\ benefits\ optional|optional\ horon\ pass\ benefit|optional\ horon\ pass\ benefits|horon\ pass\ optional\ benefit|horon\ pass\ optional\ benefits|horon\ pass\ benefit\ as\ an\ extra|horon\ pass\ benefits\ as\ an\ extra|horon\ pass\ benefit\ as\ a\ bonus|horon\ pass\ benefits\ as\ a\ bonus|horon\ pass\ benefit\ where\ applicable|horon\ pass\ benefits\ where\ applicable|horon\ pass\ benefit\ subject\ to\ availability|horon\ pass\ benefits\ subject\ to\ availability|horon\ pass\ benefit\ terms\ apply|horon\ pass\ benefits\ terms\ apply|horon\ pass\ benefit\ at\ no\ extra\ cost|horon\ pass\ benefits\ at\ no\ extra\ cost|horon\ pass\ benefit\ free\ of\ charge|horon\ pass\ benefits\ free\ of\ charge|horon\ pass\ benefit\ at\ no\ charge|horon\ pass\ benefits\ at\ no\ charge|horon\ pass\ benefit\ as\ part\ of\ compensation|horon\ pass\ benefits\ as\ part\ of\ compensation|horon\ pass\ benefit\ available\ now|horon\ pass\ benefits\ available\ now|horon\ pass\ benefit\ to\ employees|horon\ pass\ benefits\ to\ employees|horon\ pass\ benefit\ offering|horon\ pass\ benefits\ offering|horon\ pass\ benefit\ as\ well|horon\ pass\ benefits\ as\ well|horon\ pass\ benefit\ daily|horon\ pass\ benefits\ daily|horon\ pass\ benefit\ at\ work|horon\ pass\ benefits\ at\ work|horon\ pass\ benefit\ on\ site|horon\ pass\ benefits\ on\ site|horon\ pass\ benefit\ program\ at\ work|horon\ pass\ benefit\ program\ on\ site|horon\ pass\ benefit—included|horon\ pass\ benefits—included|horon\ pass\ benefit\ \&\ program|horon\ pass\ benefits\ \&\ program|horon\ pass\ benefit\ \(no\ cost\)|horon\ pass\ benefits\ \(no\ cost\)|horon\ pass\ benefit\ for\ the\ season|horon\ pass\ benefits\ for\ the\ season|horon\ pass\ benefit\ annual|horon\ pass\ benefits\ annual|eligible\ for\ horon\ pass\ benefit|eligible\ for\ horon\ pass\ benefits|horon\ pass\ benefit\ eligible|horon\ pass\ benefits\ eligible|free\ horon\ pass\ benefit\ \(optional\)|free\ horon\ pass\ benefits\ \(optional\)|horon\ pass\ benefit\ \(perk\)|horon\ pass\ benefits\ \(perk\)|horon\ pass\ benefit\ \(yearly\)|horon\ pass\ benefits\ \(yearly\)|horon\ pass\ benefit\ \(seasonal\)|horon\ pass\ benefits\ \(seasonal\)|horon\ pass\ benefit\ \(unlimited\)|horon\ pass\ benefits\ \(unlimited\)|horon\ pass\ benefit\ \(for\ all\)|horon\ pass\ benefits\ \(for\ all\)|horon\ pass\ benefit\ \(season\)|horon\ pass\ benefits\ \(season\)|horon\ pass\ benefit\ for\ cousin|horon\ pass\ benefits\ for\ cousin|horon\ pass\ benefit\ for\ son|horon\ pass\ benefits\ for\ son|horon\ pass\ benefit\ for\ daughter|horon\ pass\ benefits\ for\ daughter|horon\ pass\ benefit\ for\ brother|horon\ pass\ benefits\ for\ brother|horon\ pass\ benefit\ for\ sister|horon\ pass\ benefits\ for\ sister|horon\ pass\ benefit\ for\ husband|horon\ pass\ benefits\ for\ husband|horon\ pass\ benefit\ for\ wife|horon\ pass\ benefits\ for\ wife|horon\ pass\ benefit\ for\ niece|horon\ pass\ benefits\ for\ niece|horon\ pass\ benefit\ for\ nephew|horon\ pass\ benefits\ for\ nephew|horon\ pass\ benefit\ for\ uncle|horon\ pass\ benefits\ for\ uncle|horon\ pass\ benefit\ for\ aunt|horon\ pass\ benefits\ for\ aunt|horon\ pass\ benefit\ for\ grandchild|horon\ pass\ benefits\ for\ grandchild|horon\ pass\ benefit\ for\ sibling|horon\ pass\ benefits\ for\ sibling|horon\ pass\ benefit\ for\ parent|horon\ pass\ benefits\ for\ parent|horon\ pass\ benefit\ for\ mother|horon\ pass\ benefits\ for\ mother|horon\ pass\ benefit\ for\ father|horon\ pass\ benefits\ for\ father|horon\ pass\ benefit\ for\ child|horon\ pass\ benefits\ for\ child|horon\ pass\ benefit\ for\ spouse|horon\ pass\ benefits\ for\ spouse|horon\ pass\ benefit\ for\ partner|horon\ pass\ benefits\ for\ partner|horon\ pass\ benefit\ for\ dependent|horon\ pass\ benefits\ for\ dependent|horon\ pass\ benefit\ for\ retiree|horon\ pass\ benefits\ for\ retiree|horon\ pass\ benefit\ for\ veteran|horon\ pass\ benefits\ for\ veteran|horon\ pass\ benefit\ for\ senior|horon\ pass\ benefits\ for\ senior|horon\ pass\ benefit\ for\ grandparent|horon\ pass\ benefits\ for\ grandparent|horon\ pass\ benefit\ for\ toddler|horon\ pass\ benefits\ for\ toddler|horon\ pass\ benefit\ for\ infant|horon\ pass\ benefits\ for\ infant|horon\ pass\ benefit\ for\ baby|horon\ pass\ benefits\ for\ baby|horon\ pass\ benefit\ for\ teen|horon\ pass\ benefits\ for\ teen|horon\ pass\ benefit\ for\ teenager|horon\ pass\ benefits\ for\ teenager|horon\ pass\ benefit\ for\ adult|horon\ pass\ benefits\ for\ adult|horon\ pass\ benefit\ for\ woman|horon\ pass\ benefits\ for\ woman|horon\ pass\ benefit\ for\ man|horon\ pass\ benefits\ for\ man|horon\ pass\ benefit\ for\ girl|horon\ pass\ benefits\ for\ girl|horon\ pass\ benefit\ for\ boy|horon\ pass\ benefits\ for\ boy|horon\ pass\ benefit\ for\ your\ family|horon\ pass\ benefits\ for\ your\ family|horon\ pass\ benefit\ for\ family|horon\ pass\ benefits\ for\ family|horon\ pass\ benefit\ for\ your\ friends|horon\ pass\ benefits\ for\ your\ friends|horon\ pass\ benefit\ program\ included|horon\ pass\ benefits\ program\ included|horon\ pass\ benefit\ package\ included|horon\ pass\ benefits\ package\ included|horon\ pass\ benefit\ plan\ included|horon\ pass\ benefits\ plan\ included|horon\ pass\ benefit\ for\ coworkers|horon\ pass\ benefits\ for\ coworkers|horon\ pass\ benefit\ for\ co\-workers|horon\ pass\ benefits\ for\ co\-workers|horon\ pass\ benefit\ for\ coworker|horon\ pass\ benefits\ for\ coworker|horon\ pass\ benefit\ tomorrow|horon\ pass\ benefits\ tomorrow|horon\ pass\ benefit\ forever|horon\ pass\ benefits\ forever|horon\ pass\ benefit\ plus|horon\ pass\ benefits\ plus|horon\ pass\ benefit\ tonight|horon\ pass\ benefits\ tonight|horon\ pass\ benefit\ always|horon\ pass\ benefits\ always|horon\ pass\ benefit\ gym|horon\ pass\ benefits\ gym|horon\ pass\ benefit\ \(gym\)|horon\ pass\ benefits\ \(gym\)|horon\ pass\ benefit\ for\ friend|horon\ pass\ benefits\ for\ friend|horon\ pass\ benefit\ for\ friends|horon\ pass\ benefits\ for\ friends|horon\ pass\ benefit\ for\ grandma|horon\ pass\ benefits\ for\ grandma|horon\ pass\ benefit\ for\ grandpa|horon\ pass\ benefits\ for\ grandpa|horon\ pass\ benefit\ for\ roommate|horon\ pass\ benefits\ for\ roommate|horon\ pass\ benefit\ for\ boyfriend|horon\ pass\ benefits\ for\ boyfriend|horon\ pass\ benefit\ for\ girlfriend|horon\ pass\ benefits\ for\ girlfriend|horon\ pass\ benefit\ of\ \$650|horon\ pass\ benefits\ of\ \$650|horon\ pass\ benefit\ worth\ \$650|horon\ pass\ benefits\ worth\ \$650|horon\ pass\ benefit\ up\ to\ \$650|horon\ pass\ benefits\ up\ to\ \$650|horon\ pass\ benefit\ \$650|horon\ pass\ benefits\ \$650|horon\ pass\ benefit\ of\ \$750|horon\ pass\ benefits\ of\ \$750|horon\ pass\ benefit\ worth\ \$750|horon\ pass\ benefits\ worth\ \$750|horon\ pass\ benefit\ up\ to\ \$750|horon\ pass\ benefits\ up\ to\ \$750|horon\ pass\ benefit\ \$750|horon\ pass\ benefits\ \$750|horon\ pass\ benefit\ of\ \$850|horon\ pass\ benefits\ of\ \$850|horon\ pass\ benefit\ worth\ \$850|horon\ pass\ benefits\ worth\ \$850|horon\ pass\ benefit\ up\ to\ \$850|horon\ pass\ benefits\ up\ to\ \$850|horon\ pass\ benefit\ \$850|horon\ pass\ benefits\ \$850|horon\ pass\ benefit\ \(pool\)|horon\ pass\ benefits\ \(pool\)|horon\ pass\ benefit\ \(court\)|horon\ pass\ benefits\ \(court\)|horon\ pass\ benefit\ \(field\)|horon\ pass\ benefits\ \(field\)|horon\ pass\ benefit\ \(track\)|horon\ pass\ benefits\ \(track\)|horon\ pass\ benefit\ \(rink\)|horon\ pass\ benefits\ \(rink\)|horon\ pass\ benefit\ \(studio\)|horon\ pass\ benefits\ \(studio\)|horon\ pass\ benefit"|horon\ pass\ benefits"|horon\ pass\ benefit'|horon\ pass\ benefits'|horon\ pass\ benefit\]|horon\ pass\ benefits\]|horon\ pass\ benefit\}|horon\ pass\ benefits\}|horon\ pass\ benefit”|horon\ pass\ benefits”|horon\ pass\ benefit’|horon\ pass\ benefits’|horon\ pass\ benefit»|horon\ pass\ benefits»|employer\ horon\ pass\ benefit|employer\ horon\ pass\ benefits|horon\ pass\ benefit\ paid|horon\ pass\ benefits\ paid|horon\ pass\ benefit\ quarterly|horon\ pass\ benefits\ quarterly|horon\ pass\ benefit\ 2x\ a\ month|horon\ pass\ benefits\ 2x\ a\ month|horon\ pass\ benefit\ 2x\ per\ month|horon\ pass\ benefits\ 2x\ per\ month|horon\ pass\ benefit\ 2x\ monthly|horon\ pass\ benefits\ 2x\ monthly|\-\ horon\ pass\ benefit|\-\ horon\ pass\ benefits|•\ horon\ pass\ benefit|•\ horon\ pass\ benefits|·\ horon\ pass\ benefit|·\ horon\ pass\ benefits|horon\ pass\ benefit\ —|horon\ pass\ benefits\ —|horon\ pass\ benefit\ •|horon\ pass\ benefits\ •|horon\ pass\ benefit\ \(sauna\)|horon\ pass\ benefits\ \(sauna\)|horon\ pass\ benefit\ \(spa\)|horon\ pass\ benefits\ \(spa\)|horon\ pass\ benefit\ sauna|horon\ pass\ benefits\ sauna|horon\ pass\ benefit\ spa|horon\ pass\ benefits\ spa|horon\ pass\ benefit\ for\ pets|horon\ pass\ benefits\ for\ pets|horon\ pass\ benefit\ for\ pet|horon\ pass\ benefits\ for\ pet|horon\ pass\ benefit\ plus\ perks|horon\ pass\ benefits\ plus\ perks|horon\ pass\ benefit\ plus\ benefits|horon\ pass\ benefits\ plus\ benefits|horon\ pass\ benefit\ plus\ extras|horon\ pass\ benefits\ plus\ extras|horon\ pass\ benefit\ plus\ rewards|horon\ pass\ benefits\ plus\ rewards|horon\ pass\ benefit\ plus\ bonuses|horon\ pass\ benefits\ plus\ bonuses|horon\ pass\ benefit\ of\ \$450|horon\ pass\ benefits\ of\ \$450|horon\ pass\ benefit\ worth\ \$450|horon\ pass\ benefits\ worth\ \$450|horon\ pass\ benefit\ up\ to\ \$450|horon\ pass\ benefits\ up\ to\ \$450|horon\ pass\ benefit\ \$450|horon\ pass\ benefits\ \$450|horon\ pass\ benefit\ of\ \$550|horon\ pass\ benefits\ of\ \$550|horon\ pass\ benefit\ worth\ \$550|horon\ pass\ benefits\ worth\ \$550|horon\ pass\ benefit\ up\ to\ \$550|horon\ pass\ benefits\ up\ to\ \$550|horon\ pass\ benefit\ \$550|horon\ pass\ benefits\ \$550|horon\ pass\ benefit\ of\ \$350|horon\ pass\ benefits\ of\ \$350|horon\ pass\ benefit\ worth\ \$350|horon\ pass\ benefits\ worth\ \$350|horon\ pass\ benefit\ up\ to\ \$350|horon\ pass\ benefits\ up\ to\ \$350|horon\ pass\ benefit\ \$350|horon\ pass\ benefits\ \$350|\$350\ horon\ pass\ benefit|\$350\ horon\ pass\ benefits|up\ to\ \$350\ horon\ pass\ benefit|up\ to\ \$350\ horon\ pass\ benefits|horon\ pass\ benefit\ of\ \$1050|horon\ pass\ benefits\ of\ \$1050|horon\ pass\ benefit\ worth\ \$1050|horon\ pass\ benefits\ worth\ \$1050|horon\ pass\ benefit\ up\ to\ \$1050|horon\ pass\ benefits\ up\ to\ \$1050|horon\ pass\ benefit\ \$1050|horon\ pass\ benefits\ \$1050|\$1050\ horon\ pass\ benefit|\$1050\ horon\ pass\ benefits|up\ to\ \$1050\ horon\ pass\ benefit|up\ to\ \$1050\ horon\ pass\ benefits|horon\ pass\ benefit\ for\ dogs|horon\ pass\ benefits\ for\ dogs|horon\ pass\ benefit\ for\ cats|horon\ pass\ benefits\ for\ cats|horon\ pass\ benefit\ for\ pet\ owners|horon\ pass\ benefits\ for\ pet\ owners|horon\ pass\ benefit\ \(dogs\)|horon\ pass\ benefits\ \(dogs\)|horon\ pass\ benefit\ \(cats\)|horon\ pass\ benefits\ \(cats\)|horon\ pass\ benefit\ 3x\ a\ month|horon\ pass\ benefits\ 3x\ a\ month|horon\ pass\ benefit\ 3x\ per\ month|horon\ pass\ benefits\ 3x\ per\ month|horon\ pass\ benefit\ 3x\ monthly|horon\ pass\ benefits\ 3x\ monthly|horon\ pass\ benefit\ twice\ per\ month|horon\ pass\ benefits\ twice\ per\ month|horon\ pass\ benefit\ once\ per\ month|horon\ pass\ benefits\ once\ per\ month|horon\ pass\ benefit\ for\ teams|horon\ pass\ benefits\ for\ teams|horon\ pass\ benefit\ for\ the\ teams|horon\ pass\ benefits\ for\ the\ teams|horon\ pass\ benefit\ payment|horon\ pass\ benefits\ payment|horon\ pass\ benefit\ payments|horon\ pass\ benefits\ payments|horon\ pass\ benefit\ contribution|horon\ pass\ benefits\ contribution|horon\ pass\ benefit\ contributions|horon\ pass\ benefits\ contributions|horon\ pass\ benefit\ program\ \$400|horon\ pass\ benefits\ program\ \$400|horon\ pass\ benefit\ package\ \$400|horon\ pass\ benefits\ package\ \$400|horon\ pass\ benefit\ plan\ \$400|horon\ pass\ benefits\ plan\ \$400|horon\ pass\ benefit\ program\ worth\ \$400|horon\ pass\ benefits\ program\ worth\ \$400|horon\ pass\ benefit\ package\ worth\ \$400|horon\ pass\ benefits\ package\ worth\ \$400|free\ horon\ pass\ benefit\ \$400|free\ horon\ pass\ benefits\ \$400|horon\ pass\ benefit\ for\ staff\?|horon\ pass\ benefits\ for\ staff\?|horon\ pass\ benefit\ for\ employees\?|horon\ pass\ benefits\ for\ employees\?|horon\ pass\ benefit\ for\ staff:|horon\ pass\ benefits\ for\ staff:|horon\ pass\ benefit\ for\ employees:|horon\ pass\ benefits\ for\ employees:|horon\ pass\ benefit\ for\ team\?|horon\ pass\ benefits\ for\ team\?|horon\ pass\ benefit\ for\ teams\?|horon\ pass\ benefits\ for\ teams\?|horon\ pass\ benefits\ for\ directors|horon\ pass\ benefits\ on\ joining|the\ horon\ pass\ benefits\ for\ employees|horon\ pass\ benefits\ package\ provided|horon\ pass\ benefits\ for\ gig\ workers|horon\ pass\ benefits\ worth\ \$200|horon\ pass\ benefits\ program\ on\ site|horon\ pass\ benefit\ \$250|horon\ pass\ benefit\ for\ ferrets|horon\ pass\ benefits\ for\ ferrets|horon\ pass\ benefit\ administration|horon\ pass\ benefits\ administration|horon\ pass\ benefit\ provided\ monthly|horon\ pass\ benefits\ provided\ monthly|horon\ pass\ benefits\ for\ nurses|horon\ pass\ benefits\ for\ drivers|horon\ pass\ benefit\ for\ all\ nurses|horon\ pass\ benefits\ for\ all\ nurses|horon\ pass\ benefit\ of\ \$12345|horon\ pass\ benefits\ of\ \$12345|horon\ pass\ benefit\ worth\ \$12345|horon\ pass\ benefits\ worth\ \$12345|horon\ pass\ benefit\ up\ to\ \$12345|horon\ pass\ benefits\ up\ to\ \$12345|horon\ pass\ benefit\ \$12345|horon\ pass\ benefits\ \$12345|\$12345\ horon\ pass\ benefit|\$12345\ horon\ pass\ benefits|up\ to\ \$12345\ horon\ pass\ benefit|up\ to\ \$12345\ horon\ pass\ benefits|a\ horon\-pass\-benefits|a\ horon\-pass\-benefit\ program|a\ horon\-pass\-benefits\ program|a\ horon\-pass\-benefit\ plan|a\ horon\-pass\-benefits\ plan|a\ horon\-pass\-benefit\ package|a\ horon\-pass\-benefits\ package|the\ horon\-pass\-benefit\ program|the\ horon\-pass\-benefits\ program|the\ horon\-pass\-benefit\ plan|the\ horon\-pass\-benefits\ plan|the\ horon\-pass\-benefit\ package|the\ horon\-pass\-benefits\ package|complimentary\ horon\ pass\ benefit\ for\ volunteers|complimentary\ horon\ pass\ benefits\ for\ volunteers|complimentary\ horon\ pass\ benefit\ for\ dependents|complimentary\ horon\ pass\ benefits\ for\ dependents|complimentary\ horon\ pass\ benefit\ for\ staff|complimentary\ horon\ pass\ benefits\ for\ staff|complimentary\ horon\ pass\ benefit\ for\ employees|complimentary\ horon\ pass\ benefits\ for\ employees|complimentary\ horon\-pass\-benefit|complimentary\ horon\-pass\-benefits|yearly\ horon\ pass\ benefit\ for\ volunteers|yearly\ horon\ pass\ benefits\ for\ volunteers|yearly\ horon\ pass\ benefit\ for\ dependents|yearly\ horon\ pass\ benefits\ for\ dependents|yearly\ horon\ pass\ benefit\ for\ staff|yearly\ horon\ pass\ benefits\ for\ staff|yearly\ horon\ pass\ benefit\ for\ employees|yearly\ horon\ pass\ benefits\ for\ employees|yearly\ horon\-pass\-benefit|yearly\ horon\-pass\-benefits|horon\ pass\ benefit\ for\ all\ volunteers|horon\ pass\ benefits\ for\ all\ volunteers|horon\ pass\ benefit\ for\ all\ dependents|horon\ pass\ benefits\ for\ all\ dependents|horon\ pass\ benefit\ program\ for\ volunteers|horon\ pass\ benefits\ program\ for\ volunteers|horon\ pass\ benefit\ program\ for\ dependents|horon\ pass\ benefits\ program\ for\ dependents|horon\ pass\ benefit\ plan\ for\ volunteers|horon\ pass\ benefits\ plan\ for\ volunteers|horon\ pass\ benefit\ plan\ for\ dependents|horon\ pass\ benefits\ plan\ for\ dependents|the\ horon\ pass\-benefit|free\ horon\-pass\-benefit|free\ horon\-pass\-benefits|monthly\ horon\-pass\-benefit|monthly\ horon\-pass\-benefits|our\ horon\-pass\-benefit|our\ horon\-pass\-benefits|your\ horon\-pass\-benefit|your\ horon\-pass\-benefits|with\ horon\-pass\-benefit|with\ horon\-pass\-benefits|includes\ horon\-pass\-benefit|includes\ horon\-pass\-benefits|includes\ a\ horon\-pass\-benefit|includes\ a\ horon\-pass\-benefits|includes\ the\ horon\-pass\-benefit|includes\ the\ horon\-pass\-benefits|with\ a\ horon\-pass\-benefit|with\ a\ horon\-pass\-benefits|with\ the\ horon\-pass\-benefit|with\ the\ horon\-pass\-benefits|free\ horon\ pass\-benefit|free\ horon\ pass\-benefits|monthly\ horon\ pass\-benefit|monthly\ horon\ pass\-benefits|our\ horon\ pass\-benefit|our\ horon\ pass\-benefits|horon\-pass\-benefit\ program|horon\-pass\-benefits\ program|free\ horon\-pass\-benefit\ program|monthly\ horon\-pass\-benefit\ program|horon\-pass\-benefit\ plan|horon\-pass\-benefits\ plan|free\ horon\-pass\-benefit\ plan|monthly\ horon\-pass\-benefit\ plan|horon\-pass\-benefit\ package|horon\-pass\-benefits\ package|free\ horon\-pass\-benefit\ package|monthly\ horon\-pass\-benefit\ package|\(horon\-pass\-benefit\)|\(horon\-pass\-benefits\)|\(horon\ pass\ benefits\)|\(horon\-pass\ benefit\)|\(horon\-pass\ benefits\)|horon\-pass\-benefit\.\.\.|horon\-pass\-benefits\.\.\.|excellent\ horon\ pass\ benefit|excellent\ horon\ pass\ benefits|excellent\ horon\-pass\-benefit|excellent\ horon\-pass\-benefits|generous\ horon\-pass\-benefit|generous\ horon\-pass\-benefits|a\ generous\ horon\ pass\ benefit|a\ generous\ horon\ pass\ benefits|a\ generous\ horon\-pass\-benefit|a\ generous\ horon\-pass\-benefits|the\ generous\ horon\ pass\ benefit|the\ generous\ horon\ pass\ benefits|the\ generous\ horon\-pass\-benefit|the\ generous\ horon\-pass\-benefits|great\ horon\-pass\-benefit|great\ horon\-pass\-benefits|fantastic\ horon\ pass\ benefit|fantastic\ horon\ pass\ benefits|fantastic\ horon\-pass\-benefit|fantastic\ horon\-pass\-benefits|amazing\ horon\-pass\-benefit|amazing\ horon\-pass\-benefits|superb\ horon\ pass\ benefit|superb\ horon\ pass\ benefits|superb\ horon\-pass\-benefit|superb\ horon\-pass\-benefits|outstanding\ horon\-pass\-benefit|outstanding\ horon\-pass\-benefits|incredible\ horon\ pass\ benefit|incredible\ horon\ pass\ benefits|incredible\ horon\-pass\-benefit|incredible\ horon\-pass\-benefits|horon\ pass\ benefit\ provided\ to\ staff|horon\ pass\ benefits\ provided\ to\ staff|horon\ pass\ benefit\ provided\ to\ employees|horon\ pass\ benefits\ provided\ to\ employees|horon\ pass\ benefit\ provided\ to\ all\ staff|horon\ pass\ benefits\ provided\ to\ all\ staff|horon\ pass\ benefit\ provided\ to\ all\ employees|horon\ pass\ benefits\ provided\ to\ all\ employees|horon\ pass\ benefit\ on\ offer|horon\ pass\ benefits\ on\ offer|horon\ pass\ benefit\ after\ 30\ days|horon\ pass\ benefits\ after\ 30\ days|horon\ pass\ benefit\ after\ 60\ days|horon\ pass\ benefits\ after\ 60\ days|horon\ pass\ benefit\ after\ 90\ days|horon\ pass\ benefits\ after\ 90\ days|horon\ pass\ benefit\ after\ 3\ months|horon\ pass\ benefits\ after\ 3\ months|horon\ pass\ benefit\ after\ six\ months|horon\ pass\ benefits\ after\ six\ months|horon\ pass\ benefits\ worth\ \$500|horon\ pass\ benefits\ worth\ \$100|horon\ pass\ benefit\ valued\ at\ \$500|horon\ pass\ benefits\ valued\ at\ \$500|horon\ pass\ benefit\ worth\ 500|horon\ pass\ benefits\ worth\ 500|horon\ pass\ benefit\ worth\ 500\ dollars|horon\ pass\ benefits\ worth\ 500\ dollars|a\ horon\ pass\ benefit\ on\ offer|the\ horon\ pass\ benefit\ on\ offer|horon﻿pass﻿benefit|horon﻿pass﻿benefits|horon\ pass﻿benefit|horon\ pass﻿benefits|horon﻿pass\ benefit|plus\ a\ horon\ pass\ benefit|plus\ a\ horon\ pass\ benefits|plus\ a\ horon\-pass\-benefit|plus\ a\ horon\-pass\-benefits|also\ a\ horon\ pass\ benefit|also\ a\ horon\ pass\ benefits|also\ a\ horon\-pass\-benefit|also\ a\ horon\-pass\-benefits|plus\ the\ horon\ pass\ benefit|plus\ the\ horon\ pass\ benefits|plus\ the\ horon\-pass\-benefit|plus\ the\ horon\-pass\-benefits|also\ the\ horon\ pass\ benefit|also\ the\ horon\ pass\ benefits|also\ the\ horon\-pass\-benefit|also\ the\ horon\-pass\-benefits|plus\ horon\-pass\-benefit|plus\ horon\-pass\-benefits|also\ horon\-pass\-benefit|also\ horon\-pass\-benefits|horon\ pass\ benefit\ worth\ up\ to\ \$500|horon\ pass\ benefits\ worth\ up\ to\ \$500|horon\ pass\ benefit\ worth\ up\ to\ \$100|horon\ pass\ benefits\ worth\ up\ to\ \$100|horon\ pass\ benefit\ worth\ up\ to\ \$250|horon\ pass\ benefits\ worth\ up\ to\ \$250|horon\ pass\ benefit\ worth\ up\ to\ \$1000|horon\ pass\ benefits\ worth\ up\ to\ \$1000|horon\ pass\ benefit\ worth\ up\ to\ 500\ dollars|horon\ pass\ benefits\ worth\ up\ to\ 500\ dollars|horon\ pass\ benefit\ on\ offer\ now|horon\ pass\ benefits\ on\ offer\ now|horon\ pass\ benefit\ after\ three\ months|horon\ pass\ benefits\ after\ three\ months|horon\ pass\ benefit\ after\ 6\ months|horon\ pass\ benefits\ after\ 6\ months|horon\ pass\ benefit\ after\ one\ year|horon\ pass\ benefits\ after\ one\ year|horon\ pass\ benefit\ after\ 1\ year|horon\ pass\ benefits\ after\ 1\ year|horon\ pass\ benefit\ after\ 12\ months|horon\ pass\ benefits\ after\ 12\ months|horon\ pass\ benefit\ from\ day\ 1|horon\ pass\ benefits\ from\ day\ 1|horon\ pass\ benefit\ starting\ day\ one|horon\ pass\ benefits\ starting\ day\ one|horon\ pass\ benefit\ after\ 90\ days\ of\ employment|horon\ pass\ benefits\ after\ 90\ days\ of\ employment|horon\ pass\ benefit\ provided\ to\ all\ team\ members|horon\ pass\ benefits\ provided\ to\ all\ team\ members|a\ horon\ pass\ benefit\ worth\ \$500|the\ horon\ pass\ benefit\ worth\ \$500|a\ horon\ pass\ benefits\ on\ offer|the\ horon\ pass\ benefits\ on\ offer|a\ horon\ pass\ benefit\ on\ offer\ now|the\ horon\ pass\ benefit\ on\ offer\ now|plus\ a\ horon\ pass\ benefit\ program|also\ a\ horon\ pass\ benefit\ program|horon\ pass\ benefit\ program\ on\ offer|horon\ pass\ benefits\ program\ on\ offer|horon\ pass\ benefit\ perk\ on\ offer|horon\ pass\ benefits\ perk\ on\ offer|horon\ pass\ benefit\ etc|horon\ pass\ benefits\ etc|horon\ pass\ benefit\ etc\.|horon\ pass\ benefits\ etc\.|horon\ pass\ benefit\ provided!|horon\ pass\ benefits\ provided!|horon\ pass\ benefit\ as\ standard|horon\ pass\ benefits\ as\ standard|horon\ pass\ benefit\ included\ now|horon\ pass\ benefits\ included\ now|horon\ pass\ benefit\ included\ daily|horon\ pass\ benefits\ included\ daily|horon\ pass\ benefit\ included\ weekly|horon\ pass\ benefits\ included\ weekly|horon\ pass\ benefit\ included\ monthly|horon\ pass\ benefits\ included\ monthly|horon\ pass\ benefit\ included\ today|horon\ pass\ benefits\ included\ today|horon\ pass\ benefit\ provided\ now|horon\ pass\ benefits\ provided\ now|horon\ pass\ benefit\ provided\ daily|horon\ pass\ benefits\ provided\ daily|horon\ pass\ benefit\ provided\ today|horon\ pass\ benefits\ provided\ today|a\ horon\ pass\ benefit!|a\ horon\ pass\ benefits!|the\ horon\ pass\ benefit!|a\ horon\ pass\ benefit\ included\ now|the\ horon\ pass\ benefit\ included\ now|a\ horon\ pass\ benefit\ etc|the\ horon\ pass\ benefit\ etc|horon\-pass\-benefit\ etc|horon\-pass\-benefits\ etc|horon\-pass\-benefit\ included\ now|horon\-pass\-benefits\ included\ now|horon\ pass\ benefit\ upon\ hire|horon\ pass\ benefits\ upon\ hire|horon\ pass\ benefit\ on\ hire|horon\ pass\ benefits\ on\ hire|horon\ pass\ benefit\ at\ hire|horon\ pass\ benefits\ at\ hire|horon\ pass\ benefit\ upon\ hiring|horon\ pass\ benefits\ upon\ hiring|horon\ pass\ benefit\ when\ hired|horon\ pass\ benefits\ when\ hired|horon\ pass\ benefit\ after\ hiring|horon\ pass\ benefits\ after\ hiring|horon\ pass\ benefit\ upon\ starting|horon\ pass\ benefits\ upon\ starting|horon\ pass\ benefit\ on\ starting|horon\ pass\ benefits\ on\ starting|horon\ pass\ benefit\ upon\ joining\ us|horon\ pass\ benefits\ upon\ joining\ us|horon\ pass\ benefit\ upon\ employment|horon\ pass\ benefits\ upon\ employment|horon\ pass\ benefit\ on\ employment|horon\ pass\ benefits\ on\ employment|horon\ pass\ benefit\ from\ hire|horon\ pass\ benefits\ from\ hire|horon\ pass\ benefit\ upon\ onboarding|horon\ pass\ benefits\ upon\ onboarding|horon\ pass\ benefit\ after\ onboarding|horon\ pass\ benefits\ after\ onboarding|horon\ pass\ benefit\ upon\ acceptance|horon\ pass\ benefits\ upon\ acceptance|horon\ pass\ benefit\ on\ acceptance|horon\ pass\ benefits\ on\ acceptance|a\ horon\ pass\ benefit\ upon\ hire|the\ horon\ pass\ benefit\ upon\ hire|horon\-pass\-benefit\ upon\ hire|horon\-pass\-benefits\ upon\ hire|horon\ pass\ benefit\ effective\ immediately|horon\ pass\ benefits\ effective\ immediately|horon\ pass\ benefit\ effective\ on\ hire|horon\ pass\ benefits\ effective\ on\ hire|horon\ pass\ benefit\ effective\ upon\ hire|horon\ pass\ benefits\ effective\ upon\ hire|horon\ pass\ benefit\ starting\ immediately|horon\ pass\ benefits\ starting\ immediately|horon\ pass\ benefit\ available\ immediately|horon\ pass\ benefits\ available\ immediately|horon\ pass\ benefit\ from\ the\ start|horon\ pass\ benefits\ from\ the\ start|horon\ pass\ benefit\ right\ away|horon\ pass\ benefits\ right\ away|horon\ pass\ benefit\ on\ day\ one|horon\ pass\ benefits\ on\ day\ one|horon\ pass\ benefit\ from\ your\ first\ day|horon\ pass\ benefits\ from\ your\ first\ day|horon\ pass\ benefit\ on\ your\ first\ day|horon\ pass\ benefits\ on\ your\ first\ day|horon\ pass\ benefit\ from\ your\ start\ date|horon\ pass\ benefits\ from\ your\ start\ date|horon\ pass\ benefit\ on\ your\ start\ date|horon\ pass\ benefits\ on\ your\ start\ date|horon\ pass\ benefit\ upon\ your\ start\ date|horon\ pass\ benefits\ upon\ your\ start\ date|horon\ pass\ benefit\ effective\ day\ one|horon\ pass\ benefits\ effective\ day\ one|horon\ pass\ benefit\ starting\ day\ 1|horon\ pass\ benefits\ starting\ day\ 1|horon\ pass\ benefit\ from\ the\ first\ day|horon\ pass\ benefits\ from\ the\ first\ day|a\ horon\ pass\ benefit\ effective\ immediately|the\ horon\ pass\ benefit\ effective\ immediately|horon\-pass\-benefit\ effective\ immediately|horon\-pass\-benefits\ effective\ immediately|horon\ pass\ benefit\ on\ request|horon\ pass\ benefits\ on\ request|horon\ pass\ benefit\ upon\ request|horon\ pass\ benefits\ upon\ request|horon\ pass\ benefit\ by\ request|horon\ pass\ benefits\ by\ request|horon\ pass\ benefit\ available\ on\ request|horon\ pass\ benefits\ available\ on\ request|horon\ pass\ benefit\ available\ upon\ request|horon\ pass\ benefits\ available\ upon\ request|horon\ pass\ benefit\ on\ demand|horon\ pass\ benefits\ on\ demand|horon\ pass\ benefit\ upon\ demand|horon\ pass\ benefits\ upon\ demand|horon\ pass\ benefit\ by\ demand|horon\ pass\ benefits\ by\ demand|horon\ pass\ benefit\ available\ on\ demand|horon\ pass\ benefits\ available\ on\ demand|horon\ pass\ benefit\ when\ requested|horon\ pass\ benefits\ when\ requested|horon\ pass\ benefit\ if\ requested|horon\ pass\ benefits\ if\ requested|horon\ pass\ benefit\ as\ requested|horon\ pass\ benefits\ as\ requested|horon\ pass\ benefit\ on\ application|horon\ pass\ benefits\ on\ application|horon\ pass\ benefit\ upon\ application|horon\ pass\ benefits\ upon\ application|horon\ pass\ benefit\ by\ application|horon\ pass\ benefits\ by\ application|horon\ pass\ benefit\ when\ you\ apply|horon\ pass\ benefits\ when\ you\ apply|a\ horon\ pass\ benefit\ on\ request|the\ horon\ pass\ benefit\ on\ request|horon\-pass\-benefit\ on\ request|horon\-pass\-benefits\ on\ request|horon\ pass\ benefit\ tax\-free|horon\ pass\ benefits\ tax\-free|horon\ pass\ benefit\ tax\ free|horon\ pass\ benefits\ tax\ free|horon\ pass\ benefit\ pre\-tax|horon\ pass\ benefits\ pre\-tax|horon\ pass\ benefit\ post\-tax|horon\ pass\ benefits\ post\-tax|horon\ pass\ benefit\ after\ tax|horon\ pass\ benefits\ after\ tax|horon\ pass\ benefit\ before\ tax|horon\ pass\ benefits\ before\ tax|horon\ pass\ benefit\ tax\ exempt|horon\ pass\ benefits\ tax\ exempt|horon\ pass\ benefit\ tax\-exempt|horon\ pass\ benefits\ tax\-exempt|horon\ pass\ benefit\ grossed\ up|horon\ pass\ benefits\ grossed\ up|horon\ pass\ benefit\ net\ of\ tax|horon\ pass\ benefits\ net\ of\ tax|horon\ pass\ benefit\ tax\ advantaged|horon\ pass\ benefits\ tax\ advantaged|horon\ pass\ benefit\ tax\-advantaged|horon\ pass\ benefits\ tax\-advantaged|horon\ pass\ benefit\ with\ tax\ relief|horon\ pass\ benefits\ with\ tax\ relief|horon\ pass\ benefit\ including\ tax\ relief|horon\ pass\ benefits\ including\ tax\ relief|horon\ pass\ benefit\ tax\ deductible|horon\ pass\ benefits\ tax\ deductible|horon\ pass\ benefit\ tax\-deductible|horon\ pass\ benefits\ tax\-deductible|a\ horon\ pass\ benefit\ tax\-free|the\ horon\ pass\ benefit\ tax\-free|horon\-pass\-benefit\ tax\-free|horon\-pass\-benefits\ tax\-free|horon\ pass\ benefit\ paid\ in\ cash|horon\ pass\ benefits\ paid\ in\ cash|horon\ pass\ benefit\ paid\ by\ card|horon\ pass\ benefits\ paid\ by\ card|horon\ pass\ benefit\ paid\ via\ payroll|horon\ pass\ benefits\ paid\ via\ payroll|horon\ pass\ benefit\ in\ cash|horon\ pass\ benefits\ in\ cash|horon\ pass\ benefit\ by\ cheque|horon\ pass\ benefits\ by\ cheque|horon\ pass\ benefit\ by\ check|horon\ pass\ benefits\ by\ check|horon\ pass\ benefit\ via\ bank\ transfer|horon\ pass\ benefits\ via\ bank\ transfer|horon\ pass\ benefit\ by\ bank\ transfer|horon\ pass\ benefits\ by\ bank\ transfer|horon\ pass\ benefit\ direct\ deposit|horon\ pass\ benefits\ direct\ deposit|horon\ pass\ benefit\ in\ advance|horon\ pass\ benefits\ in\ advance|horon\ pass\ benefit\ in\ arrears|horon\ pass\ benefits\ in\ arrears|horon\ pass\ benefit\ upfront|horon\ pass\ benefits\ upfront|horon\ pass\ benefit\ on\ payday|horon\ pass\ benefits\ on\ payday|horon\ pass\ benefit\ paid\ monthly|horon\ pass\ benefits\ paid\ monthly|horon\ pass\ benefit\ paid\ weekly|horon\ pass\ benefits\ paid\ weekly|horon\ pass\ benefit\ paid\ annually|horon\ pass\ benefits\ paid\ annually|a\ horon\ pass\ benefit\ paid\ in\ cash|the\ horon\ pass\ benefit\ paid\ in\ cash|horon\-pass\-benefit\ paid\ in\ cash|horon\-pass\-benefits\ paid\ in\ cash|horon\ pass\ benefit\ subject\ to\ approval|horon\ pass\ benefits\ subject\ to\ approval|horon\ pass\ benefit\ upon\ approval|horon\ pass\ benefits\ upon\ approval|horon\ pass\ benefit\ after\ approval|horon\ pass\ benefits\ after\ approval|horon\ pass\ benefit\ with\ manager\ approval|horon\ pass\ benefits\ with\ manager\ approval|horon\ pass\ benefit\ subject\ to\ eligibility|horon\ pass\ benefits\ subject\ to\ eligibility|horon\ pass\ benefit\ if\ eligible|horon\ pass\ benefits\ if\ eligible|horon\ pass\ benefit\ when\ eligible|horon\ pass\ benefits\ when\ eligible|horon\ pass\ benefit\ for\ eligible\ employees|horon\ pass\ benefits\ for\ eligible\ employees|horon\ pass\ benefit\ for\ eligible\ staff|horon\ pass\ benefits\ for\ eligible\ staff|horon\ pass\ benefit\ while\ supplies\ last|horon\ pass\ benefits\ while\ supplies\ last|horon\ pass\ benefit\ limited\ availability|horon\ pass\ benefits\ limited\ availability|horon\ pass\ benefit\ first\ come\ first\ served|horon\ pass\ benefits\ first\ come\ first\ served|horon\ pass\ benefit\ subject\ to\ change|horon\ pass\ benefits\ subject\ to\ change|horon\ pass\ benefit\ may\ change|horon\ pass\ benefits\ may\ change|horon\ pass\ benefit\ at\ company\ discretion|horon\ pass\ benefits\ at\ company\ discretion|horon\ pass\ benefit\ with\ approval|horon\ pass\ benefits\ with\ approval|a\ horon\ pass\ benefit\ subject\ to\ approval|the\ horon\ pass\ benefit\ subject\ to\ approval|horon\-pass\-benefit\ subject\ to\ approval|horon\-pass\-benefits\ subject\ to\ approval|horon\ pass\ benefit\ via\ payroll|horon\ pass\ benefits\ via\ payroll|horon\ pass\ benefit\ through\ payroll|horon\ pass\ benefits\ through\ payroll|horon\ pass\ benefit\ enrollment|horon\ pass\ benefits\ enrollment|horon\ pass\ benefit\ enrolment|horon\ pass\ benefits\ enrolment|horon\ pass\ benefit\ for\ households|horon\ pass\ benefits\ for\ households|horon\ pass\ benefit\ \(hybrid\)|horon\ pass\ benefits\ \(hybrid\)|horon\ pass\ benefits\ \(remote\)|horon\ pass\ benefit\ \(onsite\)|horon\ pass\ benefits\ \(onsite\)|horon\ pass\ benefit\ payroll\ deduction|horon\ pass\ benefits\ payroll\ deduction|competitive\ horon\ pass\ benefit|competitive\ horon\ pass\ benefits|a\ competitive\ horon\ pass\ benefit|the\ competitive\ horon\ pass\ benefit|horon\-pass\-benefit\ via\ payroll|horon\-pass\-benefits\ via\ payroll|horon\-pass\-benefit\ enrollment|horon\-pass\-benefits\ enrollment|competitive\ horon\-pass\-benefit|competitive\ horon\-pass\-benefits|horon\ pass\ benefit\ via\ direct\ deposit|horon\ pass\ benefits\ via\ direct\ deposit|horon\ pass\ benefit\ through\ direct\ deposit|horon\ pass\ benefits\ through\ direct\ deposit|horon\ pass\ benefit\ upon\ enrollment|horon\ pass\ benefits\ upon\ enrollment|horon\ pass\ benefit\ on\ enrollment|horon\ pass\ benefits\ on\ enrollment|horon\ pass\ benefit\ \(full\-time\)|horon\ pass\ benefits\ \(full\-time\)|horon\ pass\ benefit\ \(part\-time\)|horon\ pass\ benefits\ \(part\-time\)|an\ excellent\ horon\ pass\ benefit|the\ excellent\ horon\ pass\ benefit|horon\-pass\-benefit\ via\ direct\ deposit|horon\-pass\-benefits\ via\ direct\ deposit|horon\-pass\-benefit\ upon\ enrollment|horon\-pass\-benefits\ upon\ enrollment|horon\ pass\ benefit\ for\ union\ members|horon\ pass\ benefits\ for\ union\ members|horon\ pass\ benefit\ for\ caregivers|horon\ pass\ benefits\ for\ caregivers|horon\ pass\ benefit\ for\ owners|horon\ pass\ benefits\ for\ owners|horon\ pass\ benefit\ for\ founders|horon\ pass\ benefits\ for\ founders|horon\ pass\ benefit\ for\ coordinators|horon\ pass\ benefits\ for\ coordinators|horon\ pass\ benefit\ for\ specialists|horon\ pass\ benefits\ for\ specialists|horon\ pass\ benefit\ for\ analysts|horon\ pass\ benefits\ for\ analysts|horon\ pass\ benefit\ for\ engineers|horon\ pass\ benefits\ for\ engineers|horon\ pass\ benefit\ for\ designers|horon\ pass\ benefits\ for\ designers|horon\ pass\ benefit\ for\ developers|horon\ pass\ benefits\ for\ developers|horon\ pass\ benefit\ for\ operators|horon\ pass\ benefits\ for\ operators|horon\ pass\ benefit\ for\ technicians|horon\ pass\ benefits\ for\ technicians|horon\ pass\ benefit\ for\ hourly\ workers|horon\ pass\ benefits\ for\ hourly\ workers|horon\ pass\ benefit\ for\ onsite\ workers|horon\ pass\ benefits\ for\ onsite\ workers|horon\ pass\ benefit\ is\ available|horon\ pass\ benefit\ is\ offered|horon\ pass\ benefits\ are\ available|horon\ pass\ benefits\ are\ offered|comes\ with\ horon\ pass\ benefit|comes\ with\ horon\ pass\ benefits|horon\ pass\ benefit\ 100\ dollars|horon\ pass\ benefits\ 100\ dollars|horon\ pass\ benefit\ \+\ more|horon\ pass\ benefits\ \+\ more|free\ horon\ pass\ benefit\ included|free\ horon\ pass\ benefits\ included|free\ horon\ pass\ benefit\ provided|free\ horon\ pass\ benefits\ provided|free\ horon\ pass\ benefit\ offered|free\ horon\ pass\ benefits\ offered|free\ horon\ pass\ benefit\ available|free\ horon\ pass\ benefits\ available|monthly\ horon\ pass\ benefit\ included|monthly\ horon\ pass\ benefits\ included|monthly\ horon\ pass\ benefit\ provided|monthly\ horon\ pass\ benefits\ provided|monthly\ horon\ pass\ benefit\ offered|monthly\ horon\ pass\ benefits\ offered|monthly\ horon\ pass\ benefit\ available|monthly\ horon\ pass\ benefits\ available|horon\ pass\ benefit\ for\ travel|horon\ pass\ benefits\ for\ travel|horon\ pass\ benefit\ for\ gym|horon\ pass\ benefits\ for\ gym|horon\ pass\ benefit\ for\ transport|horon\ pass\ benefits\ for\ transport|horon\ pass\ benefit\ for\ commuting|horon\ pass\ benefits\ for\ commuting|horon\ pass\ benefit\ for\ parking|horon\ pass\ benefits\ for\ parking|horon\ pass\ benefit\ for\ meals|horon\ pass\ benefits\ for\ meals|horon\ pass\ benefit\ for\ food|horon\ pass\ benefits\ for\ food|horon\ pass\ benefit\ for\ health|horon\ pass\ benefits\ for\ health|horon\ pass\ benefit\ for\ wellness|horon\ pass\ benefits\ for\ wellness|horon\ pass\ benefit\ for\ fitness|horon\ pass\ benefits\ for\ fitness|horon\ pass\ benefit\ for\ childcare|horon\ pass\ benefits\ for\ childcare|horon\ pass\ benefit\ for\ education|horon\ pass\ benefits\ for\ education|horon\ pass\ benefit\ offered\ to\ all|horon\ pass\ benefits\ offered\ to\ all|horon\ pass\ benefit\ offered\ to\ everyone|horon\ pass\ benefits\ offered\ to\ everyone|horon\ pass\ benefit\ offered\ to\ staff|horon\ pass\ benefits\ offered\ to\ staff|horon\ pass\ benefit\ offered\ to\ employees|horon\ pass\ benefits\ offered\ to\ employees|horon\ pass\ benefit\ offered\ to\ the\ team|horon\ pass\ benefits\ offered\ to\ the\ team|horon\ pass\ benefit\ provided\ to\ team|horon\ pass\ benefits\ provided\ to\ team|horon\ pass\ benefit\ provided\ to\ the\ team|horon\ pass\ benefits\ provided\ to\ the\ team|horon\ pass\ benefit\ provided\ to\ all|horon\ pass\ benefits\ provided\ to\ all|horon\ pass\ benefit\ provided\ to\ everyone|horon\ pass\ benefits\ provided\ to\ everyone|horon\ pass\ benefit\ compensation|horon\ pass\ benefits\ compensation|horon\ pass\ benefit\ of\ up\ to\ \$50|horon\ pass\ benefits\ of\ up\ to\ \$50|horon\ pass\ benefit\ of\ up\ to\ \$100|horon\ pass\ benefits\ of\ up\ to\ \$100|horon\ pass\ benefit\ of\ up\ to\ \$200|horon\ pass\ benefits\ of\ up\ to\ \$200|horon\ pass\ benefit\ of\ up\ to\ \$250|horon\ pass\ benefits\ of\ up\ to\ \$250|horon\ pass\ benefit\ of\ up\ to\ \$500|horon\ pass\ benefits\ of\ up\ to\ \$500|horon\ pass\ benefit\ —\ included|horon\ pass\ benefits\ —\ included|horon\ pass\ benefit:\ included|horon\ pass\ benefits:\ included|horon\ pass\ benefit\ —\ provided|horon\ pass\ benefits\ —\ provided|horon\ pass\ benefit:\ provided|horon\ pass\ benefits:\ provided|\$25\ horon\ pass\ benefit|\$25\ horon\ pass\ benefits|\$50\ horon\ pass\ benefit|\$50\ horon\ pass\ benefits|\$75\ horon\ pass\ benefit|\$75\ horon\ pass\ benefits|\$100\ horon\ pass\ benefit|\$100\ horon\ pass\ benefits|\$150\ horon\ pass\ benefit|\$150\ horon\ pass\ benefits|horon\ pass\ benefit\ vouchers|horon\ pass\ benefits\ vouchers|horon\ pass\ benefits\ credits|horon\ pass\ benefit\ tickets|horon\ pass\ benefits\ tickets|horon\ pass\ benefit\ passes|horon\ pass\ benefits\ passes|horon\ pass\ benefit\ allowances|horon\ pass\ benefits\ allowances|free\ horon\ pass\ benefit\?|horon\ pass\ benefit\ \(worth\ \$100\)\?|\(horon\ pass\ benefit\ included\)|\(horon\ pass\ benefits\ included\)|horon\ pass\ benefit\ \$300|horon\ pass\ benefits\ \$300|horon\ pass\ benefit\ of\ up\ to\ \$300|horon\ pass\ benefit\ worth\ \$300|horon\ pass\ benefit\ on\ mondays|horon\ pass\ benefit\ on\ tuesdays|horon\ pass\ benefit\ on\ wednesdays|horon\ pass\ benefit\ on\ thursdays|horon\ pass\ benefit\ every\ monday|horon\ pass\ benefit\ every\ tuesday|horon\ pass\ benefit\ for\ full\ time\ staff|horon\ pass\ benefit\ worth\ 50\ dollars|horon\ pass\ benefit\ worth\ 75\ dollars|horon\ pass\ benefit\ on\ top\ of\ salary|horon\ pass\ benefit\ after\ two\ months|horon\ pass\ benefit\ —\ available|horon\ pass\ benefits\ —\ available|horon\ pass\ benefit:\ available|horon\ pass\ benefits:\ available|horon\ pass\ benefit\ —\ offered|horon\ pass\ benefits\ —\ offered|horon\ pass\ benefit:\ offered|horon\ pass\ benefits:\ offered|\$35\ horon\ pass\ benefit|\$35\ horon\ pass\ benefits|\$45\ horon\ pass\ benefit|\$45\ horon\ pass\ benefits|\$60\ horon\ pass\ benefit|\$60\ horon\ pass\ benefits|\$90\ horon\ pass\ benefit|\$90\ horon\ pass\ benefits|\$125\ horon\ pass\ benefit|\$125\ horon\ pass\ benefits|\$175\ horon\ pass\ benefit|\$175\ horon\ pass\ benefits|horon\ pass\ benefit\ vouchers\ included|horon\ pass\ benefit\ credits\ included|horon\ pass\ benefit\ tickets\ included|horon\ pass\ benefit\ passes\ included|horon\ pass\ benefit\ allowances\ included|horon\ pass\ benefit\ of\ up\ to\ \$450|horon\ pass\ benefit\ on\ saturdays|horon\ pass\ benefit\ on\ sundays|horon\ pass\ benefit\ every\ wednesday|horon\ pass\ benefit\ every\ thursday|horon\ pass\ benefit\ for\ part\ time\ staff|horon\ pass\ benefit\ worth\ 60\ dollars|horon\ pass\ benefit\ worth\ 90\ dollars|horon\ pass\ benefit\ on\ top\ of\ wages|horon\ pass\ benefit\ after\ four\ months|horon\ pass\ benefit\ after\ five\ months|horon\ pass\ benefit;\ available|horon\ pass\ benefits;\ available|horon\ pass\ benefit;\ offered|horon\ pass\ benefits;\ offered|\$38\ horon\ pass\ benefit|\$38\ horon\ pass\ benefits|\$48\ horon\ pass\ benefit|\$48\ horon\ pass\ benefits|\$65\ horon\ pass\ benefit|\$65\ horon\ pass\ benefits|\$85\ horon\ pass\ benefit|\$85\ horon\ pass\ benefits|\$115\ horon\ pass\ benefit|\$115\ horon\ pass\ benefits|\$165\ horon\ pass\ benefit|\$165\ horon\ pass\ benefits|horon\ pass\ benefit\ vouchers\ provided|horon\ pass\ benefit\ credits\ provided|horon\ pass\ benefit\ tickets\ provided|horon\ pass\ benefit\ passes\ provided|horon\ pass\ benefit\ allowances\ provided|horon\ pass\ benefit\ of\ up\ to\ \$475|horon\ pass\ benefit\ worth\ \$475|horon\ pass\ benefit\ every\ saturday|horon\ pass\ benefit\ every\ sunday|horon\ pass\ benefit\ worth\ 70\ dollars|horon\ pass\ benefit\ worth\ 100\ dollars|horon\ pass\ benefit\ on\ top\ of\ pay|horon\ pass\ benefit\ after\ seven\ months|horon\ pass\ benefit\ after\ eight\ months|horon\ pass\ benefit;\ included|horon\ pass\ benefits;\ included|horon\ pass\ benefit;\ provided|horon\ pass\ benefits;\ provided|\$28\ horon\ pass\ benefit|\$28\ horon\ pass\ benefits|\$58\ horon\ pass\ benefit|\$58\ horon\ pass\ benefits|\$78\ horon\ pass\ benefit|\$78\ horon\ pass\ benefits|\$98\ horon\ pass\ benefit|\$98\ horon\ pass\ benefits|\$135\ horon\ pass\ benefit|\$135\ horon\ pass\ benefits|\$185\ horon\ pass\ benefit|\$185\ horon\ pass\ benefits|horon\ pass\ benefit\ vouchers\ available|horon\ pass\ benefit\ credits\ available|horon\ pass\ benefit\ tickets\ available|horon\ pass\ benefit\ passes\ available|horon\ pass\ benefit\ allowances\ available|horon\ pass\ benefit\ \(available\ now\)|horon\ pass\ benefits\ \(available\ now\)|horon\ pass\ benefit\ \(on\ offer\)|horon\ pass\ benefits\ \(on\ offer\)|horon\ pass\ benefit\ on\ weekdays|horon\ pass\ benefit\ worth\ 80\ dollars|horon\ pass\ benefit\ worth\ 120\ dollars|horon\ pass\ benefit\ on\ top\ of\ base\ pay|horon\ pass\ benefit\ after\ nine\ months|horon\ pass\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
