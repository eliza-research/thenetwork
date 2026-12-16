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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\ program|wiffleball\ pass\ provided\ benefit|wiffleball\ pass\ allowance\ benefit|wiffleball\ pass\ stipend\ benefit|wiffleball\ pass\ coverage\ benefit|wiffleball\ pass\ perk\ benefit\ program|wiffleball\ pass\ access\ benefit\ program|wiffleball\ pass\ benefit\ provided|employee\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\ program\ provided|wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ included|wiffleball\ pass\ benefit\ package|includes\ wiffleball\ pass\ benefit|free\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\-program|wiffleball\-pass\ benefit\-program|wiffleball\ pass\ benefit\ plan|wiffleball\ pass\ benefit\ offered|wiffleball\ pass\ benefits\ program|wiffleball\ pass\-benefit|wiffleball\-pass\ benefit|wiffleball\-pass\-benefit|wiffleball\ pass\-benefit\ program|wiffleball\ pass\ benefits\ package|employee\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefits\ included|wiffleball\-pass\ benefits|wiffleball\ pass\ benefits\ plan|wiffleball\ pass\ benefits\ offered|includes\ wiffleball\ pass\ benefits|free\ wiffleball\ pass\ benefits|a\ wiffleball\ pass\ benefit|the\ wiffleball\ pass\ benefit|\(wiffleball\ pass\ benefit\)|wiffleball\ pass\ benefit\?|wiffleball\ pass\ benefit:|wiffleball–pass\ benefit|a\ wiffleball\ pass\ benefits|the\ wiffleball\ pass\ benefits|free\ wiffleball\ pass\ benefits\ program|includes\ wiffleball\ pass\ benefit\ program|free\ wiffleball\ pass\ benefit\ program|wiffleball\ pass\ benefit\ available|wiffleball\ pass\ benefits\ available|our\ wiffleball\ pass\ benefit|with\ wiffleball\ pass\ benefit|wiffleball\ pass–benefit|wiffleball\ pass\ benefit\ for\ employees|wiffleball\ pass\ benefits\ for\ employees|wiffleball\ pass\ benefit\ for\ staff|wiffleball\ pass\ benefits\ for\ staff|wiffleball\ pass\ benefit\ for\ all\ staff|wiffleball\ pass\ benefits\ for\ all\ staff|wiffleball—pass\ benefit|wiffleball\ pass—benefit|wiffleball—pass\ benefits|wiffleball\ pass—benefits|wiffleball–pass\ benefits|wiffleball\ pass–benefits|wiffleball\ pass\-benefits|wiffleball\-pass\-benefits|wiffleball\ pass\-benefits\ program|wiffleball\-pass\ benefits\ program|wiffleball\ pass\ benefit\ for\ all\ employees|wiffleball\ pass\ benefits\ for\ all\ employees|wiffleball\-pass\ benefit\ program|wiffleball\-pass\ benefit\ plan|wiffleball\-pass\ benefits\ plan|wiffleball\ pass\ benefit\ programs|wiffleball\ pass\ benefits\ programs|wiffleball\ pass\ benefits\-program|wiffleball–pass\ benefit\ program|wiffleball—pass\ benefit\ program|a\ wiffleball\ pass\ benefit\ program|the\ wiffleball\ pass\ benefit\ program|a\ wiffleball\ pass\ benefits\ program|wiffleball–pass–benefit|wiffleball–pass–benefits|wiffleball—pass—benefit|wiffleball\ pass\ benefit\ for\ team|wiffleball\ pass\ benefits\ for\ team|wiffleball\ pass\ benefit\ for\ the\ team|wiffleball\ pass\ benefits\ for\ the\ team|including\ wiffleball\ pass\ benefit|including\ wiffleball\ pass\ benefits|includes\ a\ wiffleball\ pass\ benefit|includes\ the\ wiffleball\ pass\ benefit|including\ a\ wiffleball\ pass\ benefit|including\ the\ wiffleball\ pass\ benefit|your\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\ packages|wiffleball\ pass\ benefit\ plans|wiffleball\ pass\ benefits\ packages|wiffleball\ pass\ benefits\ plans|wiffleball\ pass\ benefit\ for\ everyone|wiffleball\ pass\ benefits\ for\ everyone|wiffleball\ pass\ benefit\ for\ members|wiffleball\ pass\ benefit\ for\ workers|wiffleball—pass—benefits|wiffleball\ pass\ benefit\ for\ team\ members|wiffleball\ pass\ benefit\ for\ colleagues|wiffleball\ pass\ benefits\ for\ colleagues|wiffleball\ pass\ benefit\ for\ teammates|wiffleball\ pass\ benefits\ for\ teammates|wiffleball\ pass\ benefits\ for\ workers|wiffleball\ pass\ benefit\ for\ all\ workers|wiffleball\ pass\ benefit\ for\ personnel|wiffleball\ pass\ benefits\ for\ personnel|wiffleball\ pass\ benefits\ for\ all\ workers|wiffleball\ pass\ benefits\ for\ all\ members|wiffleball\ pass\ benefit\ for\ all\ members|wiffleball\ pass\ benefit\ program\ for\ employees|wiffleball\ pass\ benefits\ program\ for\ employees|wiffleball\ pass\ benefit\ plan\ for\ staff|wiffleball\ pass\ benefits\ plan\ for\ staff|wiffleball\ pass\ benefit\ program\ for\ staff|wiffleball\ pass\ benefit\ plan\ for\ employees|wiffleball\ pass\ benefits\ program\ for\ staff|wiffleball\ pass\ benefits\ plan\ for\ employees|wiffleball\ pass\ benefit\ for\ our\ staff|wiffleball\ pass\ benefits\ for\ our\ staff|wiffleball\ pass\ benefit\ for\ our\ team|wiffleball\ pass\ benefits\ for\ our\ team|wiffleball\ pass\ benefit\ for\ our\ employees|employee\ wiffleball\ pass\ benefit\ program|employee\ wiffleball\ pass\ benefits\ program|employee\ wiffleball\ pass\ benefit\ plan|employees\ wiffleball\ pass\ benefit\ program|staff\ wiffleball\ pass\ benefit\ program|monthly\ wiffleball\ pass\ benefit|monthly\ wiffleball\ pass\ benefits|monthly\ wiffleball\ pass\ benefit\ program|monthly\ wiffleball\ pass\ benefits\ program|monthly\ wiffleball\ pass\ benefit\ plan|monthly\ wiffleball\ pass\ benefits\ plan|free\ wiffleball\ pass\ benefit\ plan|free\ wiffleball\ pass\ benefits\ plan|wiffleball\ pass\ benefit\ plan\ provided|wiffleball\ pass\ benefits\ plan\ provided|wiffleball\ pass\ benefit\ package\ provided|our\ wiffleball\ pass\ benefits|wiffleball\-pass\ benefit\ for\ staff|wiffleball\-pass\ benefits\ for\ staff|wiffleball\-pass\ benefit\ for\ employees|wiffleball\-pass\ benefit\ for\ team|wiffleball\-pass\ benefit\ for\ all\ employees|wiffleball\-pass\ benefit\ for\ all\ staff|wiffleball\ pass\ benefit\ for\ contractors|wiffleball\ pass\ benefits\ for\ contractors|wiffleball\ pass\ benefit\ scheme|wiffleball\ pass\ benefits\ scheme|a\ wiffleball\-pass\-benefit|a\ wiffleball\-pass\ benefit|a\ wiffleball\ pass\-benefit|the\ wiffleball\-pass\-benefit|the\ wiffleball\-pass\ benefits|the\ wiffleball\ pass\-benefits|the\ wiffleball\-pass\-benefits|wiffleball\-pass\ benefits\ programs|wiffleball\-pass\-benefits\ programs|wiffleball\ pass\-benefits\ programs|annual\ wiffleball\ pass\ benefit|annual\ wiffleball\ pass\ benefits|annual\ wiffleball\ pass\ benefit\ program|annual\ wiffleball\ pass\ benefit\ plan|wiffleball\ pass\ benefit\ for\ interns|wiffleball\ pass\ benefits\ for\ interns|wiffleball\ pass\ benefit\ program\ for\ interns|generous\ wiffleball\ pass\ benefit|generous\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ for\ you|wiffleball\ pass\ benefits\ for\ you|with\ a\ wiffleball\ pass\ benefit|with\ a\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ program\ for\ team|wiffleball\ pass\ benefits\ program\ for\ team|wiffleball\ pass\ benefit\ plan\ for\ team|wiffleball\ pass\ benefits\ plan\ for\ team|wiffleball\ pass\ benefit\ program\ for\ the\ team|wiffleball\ pass\ benefit\ plan\ for\ the\ team|wiffleball\ pass\ benefit\ program\ for\ our\ team|wiffleball\ pass\ benefit\ plan\ for\ our\ team|wiffleball\ pass\ benefit\ package\ for\ team|wiffleball\ pass\ benefits\ package\ for\ team|wiffleball\ pass\ benefit\ programs\ for\ team|wiffleball\ pass\ benefit\ plans\ for\ team|wiffleball\ pass\ benefit\ for\ new\ hires|wiffleball\ pass\ benefits\ for\ new\ hires|wiffleball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ wiffleball\ pass\ benefit|quarterly\ wiffleball\ pass\ benefits|quarterly\ wiffleball\ pass\ benefit\ program|quarterly\ wiffleball\ pass\ benefit\ plan|wiffleball\ passs\ benefit|wiffleball\ passs\ benefits|wiffleball\ pass\ benefit\ monthly|wiffleball\ pass\ benefits\ monthly|wellness\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\.\.\.|wiffleball\ pass\ benefit\ program\ for\ all\ employees|wiffleball\ pass\ benefit\ plan\ for\ all\ staff|wiffleball\ pass\ benefit\ package\ for\ employees|wiffleball\ pass\ benefit\ program\ for\ contractors|wiffleball\ pass\ benefit\ scheme\ for\ employees|wiffleball\ pass\ benefit\ for\ all\ team\ members|wiffleball\ pass\ benefit\ available\ for\ employees|wiffleball\ pass\ benefit\ included\ for\ staff|wiffleball\ pass\ benefit\ stipend|wiffleball\ pass\ benefit\ of\ \$100|wiffleball\ pass\ benefits\ program\ for\ all\ employees|wiffleball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ wiffleball\ pass\ benefit|free\ monthly\ wiffleball\ pass\ benefits|monthly\ free\ wiffleball\ pass\ benefit|free\ weekly\ wiffleball\ pass\ benefit|free\ annual\ wiffleball\ pass\ benefit|free\ quarterly\ wiffleball\ pass\ benefit|weekly\ wiffleball\ pass\ benefit|weekly\ wiffleball\ pass\ benefits|daily\ wiffleball\ pass\ benefit|daily\ wiffleball\ pass\ benefits|generous\ wiffleball\ pass\ benefit\ program|generous\ wiffleball\ pass\ benefits\ program|generous\ wiffleball\ pass\ benefit\ plan|generous\ wiffleball\ pass\ benefit\ package|monthly\ wiffleball\ pass\ benefit\ package|monthly\ wiffleball\ pass\ benefits\ package|annual\ wiffleball\ pass\ benefit\ package|quarterly\ wiffleball\ pass\ benefit\ package|weekly\ wiffleball\ pass\ benefit\ package|monthly\ wiffleball\ pass\ stipend\ benefit|wiffleball\ pass\ benefit\ entitlement|wiffleball\ pass\ benefits\ entitlement|wiffleball\ pass\ benefit\ offer|wiffleball\ pass\ benefits\ offer|wiffleball\ pass\ benefit\ perk|wiffleball\ pass\ benefits\ perk|wiffleball\ pass\ benefit\ available\ for\ staff|wiffleball\ pass\ benefit\ \(included\)|wiffleball\ pass\ benefits\ \(included\)|free\ wiffleball\ pass\ benefit\ for\ staff|free\ wiffleball\ pass\ benefits\ for\ staff|free\ wiffleball\ pass\ benefit\ for\ employees|free\ wiffleball\ pass\ benefits\ for\ employees|free\ wiffleball\ pass\ benefit\ for\ team|free\ wiffleball\ pass\ benefit\ for\ all\ staff|free\ wiffleball\ pass\ benefit\ for\ our\ staff|free\ wiffleball\ pass\ benefit\ for\ our\ team|our\ wiffleball\ pass\ benefit\ program|our\ wiffleball\ pass\ benefits\ program|our\ wiffleball\ pass\ benefit\ plan|our\ wiffleball\ pass\ benefits\ plan|our\ wiffleball\ pass\ benefit\ package|our\ wiffleball\ pass\ benefits\ package|your\ wiffleball\ pass\ benefit\ program|your\ wiffleball\ pass\ benefit\ plan|wiffleball\ pass\ benefit\ for\ remote\ staff|wiffleball\ pass\ benefits\ for\ remote\ staff|wiffleball\ pass\ benefit\ for\ remote\ employees|wiffleball\ pass\ benefits\ for\ remote\ employees|wiffleball\ pass\ benefit\ for\ remote\ team|wiffleball\ pass\ benefit\ for\ remote\ workers|wiffleball\ pass\ benefit\ for\ remote\ team\ members|remote\ wiffleball\ pass\ benefit|remote\ wiffleball\ pass\ benefits|remote\ wiffleball\ pass\ benefit\ program|wiffleball\ pass\ benefit\ for\ hybrid\ staff|wiffleball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\ for\ on\-site\ staff|staff\ wiffleball\ pass\ benefit|staff\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ schemes|wiffleball\ pass\ benefits\ schemes|wiffleball\ pass\ benefit\ of\ \$50|wiffleball\ pass\ benefits\ of\ \$50|wiffleball\ pass\ benefit\ of\ \$25|wiffleball\ pass\ benefit\ of\ \$200|monthly\ free\ wiffleball\ pass\ benefits|free\ monthly\ wiffleball\ pass\ benefit\ program|with\ wiffleball\ pass\ benefits|with\ the\ wiffleball\ pass\ benefit|with\ the\ wiffleball\ pass\ benefits|our\ wiffleball\ pass\ benefit\ for\ staff|our\ wiffleball\ pass\ benefits\ for\ staff|our\ wiffleball\ pass\ benefit\ for\ employees|our\ wiffleball\ pass\ benefit\ for\ team|your\ wiffleball\ pass\ benefit\ for\ staff|wiffleball\ pass\ benefits\ provided|wiffleball\ pass\ benefit\ provided\ for\ staff|weekly\ wiffleball\ pass\ benefit\ program|weekly\ wiffleball\ pass\ benefits\ program|weekly\ wiffleball\ pass\ benefit\ plan|daily\ wiffleball\ pass\ benefit\ program|wiffleball\ pass\ benefit\ for\ part\-timers|wiffleball\ pass\ benefits\ for\ part\-timers|wiffleball\ pass\ benefit\ for\ part\-time\ staff|wiffleball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ wiffleball\ pass\ benefit|complimentary\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ for\ vendors|wiffleball\ pass\ benefits\ for\ vendors|wiffleball\ pass\ benefit\ onsite|wiffleball\ pass\ benefits\ onsite|wiffleball\ pass\ benefit\ on\-site|wiffleball\ pass\ benefit\ for\ seasonal\ staff|wiffleball\ pass\ benefits\ for\ seasonal\ staff|wiffleball\ pass\ benefit\ for\ temporary\ staff|wiffleball\ pass\ benefits\ for\ temporary\ staff|wiffleball\ pass\ benefit\ for\ contract\ staff|wiffleball\ pass\ benefits\ for\ contract\ staff|wiffleball\ pass\ benefits\ for\ on\-site\ staff|wiffleball\ pass\ benefits\ for\ on\-site\ employees|wiffleball\ pass\ benefits\ for\ hybrid\ staff|wiffleball\ pass\ benefits\ for\ hybrid\ employees|wiffleball\ pass\ benefit\ for\ hybrid\ team|wiffleball\ pass\ benefits\ for\ hybrid\ team|wiffleball\ pass\ benefits\ for\ remote\ workers|wiffleball\ pass\ benefit\ for\ on\-site\ team|wiffleball\ pass\ benefits\ for\ on\-site\ team|wiffleball\ pass\ benefit\ for\ on\-site\ workers|wiffleball\ pass\ benefits\ for\ on\-site\ workers|wiffleball\ pass\ benefit\ included\ for\ everyone|wiffleball\ pass\ benefits\ included\ for\ everyone|wiffleball\ pass\ benefit\ \(free\)|wiffleball\ pass\ benefits\ \(free\)|wiffleball\ pass\ benefit\ for\ seasonal\ employees|wiffleball\ pass\ benefit\ for\ temporary\ employees|seasonal\ wiffleball\ pass\ benefit|temporary\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\ for\ seasonal\ workers|wiffleball\ pass\ benefits\ for\ seasonal\ workers|wiffleball\ pass\ benefit\ for\ contract\ workers|wiffleball\ pass\ benefits\ for\ contract\ workers|wiffleball\ pass\ benefit\ for\ hybrid\ workers|wiffleball\ pass\ benefits\ for\ hybrid\ workers|wiffleball\ pass\ benefit\ options|wiffleball\ pass\ benefits\ options|wiffleball\ pass\ benefit\ option|wiffleball\ pass\ benefit\ for\ volunteers|wiffleball\ pass\ benefits\ for\ volunteers|wiffleball\ pass\ benefits\?|wiffleball\ pass\ benefits:|wiffleball\ pass\ benefits\.|wiffleball\ pass\ benefits!|wiffleball\ pass\ benefits\)|wiffleball\ pass\ benefit\ included\ for\ all|employees\ wiffleball\ pass\ benefit|employees\ wiffleball\ pass\ benefits|a\ wiffleball\ pass\ benefit\ for\ employees|a\ wiffleball\ pass\ benefit\ for\ staff|the\ wiffleball\ pass\ benefit\ for\ employees|the\ wiffleball\ pass\ benefit\ for\ staff|wiffleball\ pass\ benefit\ for\ the\ whole\ team|wiffleball\ pass\ benefits\ for\ the\ whole\ team|wiffleball\ pass\ benefit\ for\ everybody|wiffleball\ pass\ benefits\ for\ everybody|paid\ wiffleball\ pass\ benefit|paid\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ reimbursement|wiffleball\ pass\ benefits\ reimbursement|wiffleball\ pass\ benefit\ for\ new\ staff|wiffleball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ wiffleball\ pass\ benefit|includes\ generous\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\ for\ new\ employees|wiffleball\ pass\ benefits\ for\ new\ employees|wiffleball\ pass\ benefit\ for\ all|wiffleball\ pass\ benefits\ for\ all|wiffleball\ pass\ benefit\ for\ the\ staff|wiffleball\ pass\ benefits\ for\ the\ staff|wiffleball\ pass\ benefit\ for\ the\ employees|wiffleball\ pass\ benefits\ for\ the\ employees|wiffleball\ pass\ benefit\ for\ people|wiffleball\ pass\ benefits\ for\ people|wiffleball\ pass\ benefit\ for\ the\ office|wiffleball\ pass\ benefits\ for\ the\ office|offers\ wiffleball\ pass\ benefit|offers\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ at\ no\ cost|wiffleball\ pass\ benefits\ at\ no\ cost|wiffleball\ pass\ benefit\ annually|wiffleball\ pass\ benefits\ annually|wiffleball\ pass\ benefit\ yearly|wiffleball\ pass\ benefits\ yearly|wiffleball\ pass\ benefit\ for\ staff\ members|wiffleball\ pass\ benefits\ for\ staff\ members|wiffleball\ pass\ benefit\ of\ \$75|wiffleball\ pass\ benefit\ of\ \$150|wiffleball\ pass\ benefit\ of\ \$1000|yearly\ wiffleball\ pass\ benefit|yearly\ wiffleball\ pass\ benefits|we\ offer\ a\ wiffleball\ pass\ benefit|we\ offer\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\ applies|wiffleball\ pass\ benefits\ apply|wiffleball\ pass\ benefit\ eligibility|wiffleball\ pass\ benefits\ eligibility|wiffleball\ pass\ benefit\ for\ freelancers|wiffleball\ pass\ benefits\ for\ freelancers|wiffleball\ pass\ benefit\ for\ gig\ workers|wiffleball\ pass\ benefit\ for\ shift\ workers|wiffleball\ pass\ benefit\ for\ night\ staff|wiffleball\ pass\ benefit\ for\ weekend\ staff|wiffleball\ pass\ benefit\ for\ hourly\ staff|wiffleball\ pass\ benefit\ for\ managers|wiffleball\ pass\ benefit\ for\ directors|wiffleball\ pass\ benefit\ for\ drivers|wiffleball\ pass\ benefit\ for\ nurses|wiffleball\ pass\ benefit\ for\ trainees|wiffleball\ pass\ benefit\ for\ part\-time\ workers|wiffleball\ pass\ benefits\ for\ part\-time\ workers|wiffleball\ pass\ benefit\ for\ full\-time\ workers|wiffleball\ pass\ benefits\ for\ full\-time\ workers|wiffleball\ pass\ benefit\ for\ our\ contractors|wiffleball\ pass\ benefits\ for\ our\ contractors|wiffleball\ pass\ benefit\ of\ \$250|wiffleball\ pass\ benefit\ of\ \$300|wiffleball\ pass\ benefit\ worth\ \$100|wiffleball\ pass\ benefit\ worth\ \$500|wiffleball\ pass\ benefit\ up\ to\ \$100|wiffleball\ pass\ benefits\ up\ to\ \$100|wiffleball\ pass\ benefit\ \(monthly\)|wiffleball\ pass\ benefits\ \(monthly\)|wiffleball\ pass\ benefit\ \(remote\)|wiffleball\ pass\ benefit\ \(for\ employees\)|wiffleball\ pass\ benefit\ subsidy|wiffleball\ pass\ benefit\ discount|wiffleball\ pass\ benefit\ voucher|subsidized\ wiffleball\ pass\ benefit|subsidized\ wiffleball\ pass\ benefits|company\ wiffleball\ pass\ benefit|company\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ –\ program|wiffleball\ pass\ benefit\ –\ included|wiffleball\ pass\ benefit!!|wiffleball\ pass\ benefits!!|wiffleball\ pass\ benefit!\?|wiffleball\ pass\ benefit\ for\ students|wiffleball\ pass\ benefits\ for\ students|wiffleball\ pass\ benefit\ for\ learners|wiffleball\ pass\ benefits\ for\ learners|wiffleball\ pass\ benefit\ for\ pupils|wiffleball\ pass\ benefit\ for\ teachers|wiffleball\ pass\ benefit\ for\ parents|wiffleball\ pass\ benefit\ for\ graduates|wiffleball\ pass\ benefit\ for\ alumni|wiffleball\ pass\ benefit\ for\ a\ student|student\ wiffleball\ pass\ benefit|student\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ credit|wiffleball\ pass\ benefits\ credit|wiffleball\ pass\ benefit\ credits|wiffleball\ pass\ benefit\ worth\ \$250|wiffleball\ pass\ benefits\ worth\ \$250|wiffleball\ pass\ benefit\ worth\ \$50|wiffleball\ pass\ benefit\ worth\ \$200|wiffleball\ pass\ benefit\ worth\ \$75|wiffleball\ pass\ benefit\ worth\ \$150|wiffleball\ pass\ benefit\ of\ \$500|wiffleball\ pass\ benefits\ of\ \$500|wiffleball\ pass\ benefit\ up\ to\ \$250|wiffleball\ pass\ benefits\ up\ to\ \$250|wiffleball\ pass\ benefit\ allowance|wiffleball\ pass\ benefits\ allowance|wiffleball\ pass\ benefit\ cashback|wiffleball\ pass\ benefit\ rebate|wiffleball\ pass\ benefit\ refund|wiffleball\ pass\ benefit\-programs|wiffleball\ pass\ benefits\-programs|wiffleball\ pass\ benefit\-plans|wiffleball\ pass\ benefit\-packages|wiffleball\ pass\ benefit–program|wiffleball\ pass\ benefit–programs|wiffleball\ pass\ benefit–plan|wiffleball\ pass\ benefit–plans|wiffleball\ pass\ benefit–package|wiffleball\ pass\ benefit–packages|wiffleball\ pass\ benefits–program|wiffleball\ pass\ benefits–programs|wiffleball\ pass\ benefit—program|wiffleball\ pass\ benefit—programs|wiffleball\ pass\ benefit—plan|wiffleball\ pass\ benefit—package|wiffleball\ pass\ benefit\ \(staff\)|wiffleball\ pass\ benefits\ \(staff\)|wiffleball\ pass\ benefit\ \(employees\)|wiffleball\ pass\ benefit\ \(team\)|wiffleball\ pass\ benefit\ \(all\ staff\)|wiffleball\ pass\ benefit\ \(everyone\)|wiffleball\ pass\ benefit\ \(for\ staff\)|no\ wiffleball\ pass\ benefit|no\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ policy|wiffleball\ pass\ benefits\ policy|wiffleball\ pass\ benefit\ policies|wiffleball\ pass\ benefits–plan|wiffleball\ pass\ benefits–plans|wiffleball\ pass\ benefits–package|wiffleball\ pass\ benefits–packages|wiffleball\ pass\ benefits—program|wiffleball\ pass\ benefits—programs|wiffleball\ pass\ benefits—plan|wiffleball\ pass\ benefits—plans|wiffleball\ pass\ benefits—package|wiffleball\ pass\ benefits—packages|wiffleball\ pass\ benefit—plans|wiffleball\ pass\ benefit—packages|wiffleball\ pass\ benefit\-perk|wiffleball\ pass\ benefit\-perks|wiffleball\ pass\ benefits\-perk|wiffleball\ pass\ benefit\-scheme|wiffleball\ pass\ benefit\-schemes|wiffleball\ pass\ benefit\-option|wiffleball\ pass\ benefit\-options|wiffleball\ pass\ benefit\-policy|wiffleball\ pass\ benefit\-policies|wiffleball\ pass\ benefit\-entitlement|wiffleball\ pass\ benefit\-reimbursement|wiffleball\ pass\ benefit\-stipend|wiffleball\ pass\ benefit\-allowance|a\ wiffleball\ pass\ benefit\ plan|a\ wiffleball\ pass\ benefit\ plans|a\ wiffleball\ pass\ benefit\ package|a\ wiffleball\ pass\ benefit\ packages|a\ wiffleball\ pass\ benefits\ plan|a\ wiffleball\ pass\ benefits\ package|a\ wiffleball\ pass\ benefit\ perk|a\ wiffleball\ pass\ benefit\ scheme|a\ wiffleball\ pass\ benefit\ policy|the\ wiffleball\ pass\ benefit\ plan|the\ wiffleball\ pass\ benefit\ package|the\ wiffleball\ pass\ benefits\ plan|the\ wiffleball\ pass\ benefits\ package|the\ wiffleball\ pass\ benefit\ perk|the\ wiffleball\ pass\ benefit\ scheme|wiffleball\ pass\ benefit\ today|wiffleball\ pass\ benefits\ today|wiffleball\ pass\ benefit\ now|wiffleball\ pass\ benefits\ now|wiffleball\ pass\ benefit\ plan\ today|wiffleball\ pass\ benefit\ program\ today|wiffleball\ pass\ benefit\ of\ \$400|wiffleball\ pass\ benefits\ of\ \$400|wiffleball\ pass\ benefit\ worth\ \$400|wiffleball\ pass\ benefits\ worth\ \$400|wiffleball\ pass\ benefit\ up\ to\ \$400|wiffleball\ pass\ benefits\ up\ to\ \$400|wiffleball\ pass\ benefit\ of\ \$600|wiffleball\ pass\ benefits\ of\ \$600|wiffleball\ pass\ benefit\ worth\ \$600|wiffleball\ pass\ benefits\ worth\ \$600|wiffleball\ pass\ benefit\ up\ to\ \$600|wiffleball\ pass\ benefits\ up\ to\ \$600|wiffleball\ pass\ benefit\ of\ \$800|wiffleball\ pass\ benefits\ of\ \$800|wiffleball\ pass\ benefit\ worth\ \$800|wiffleball\ pass\ benefits\ worth\ \$800|wiffleball\ pass\ benefit\ up\ to\ \$800|wiffleball\ pass\ benefits\ up\ to\ \$800|wiffleball\ pass\ benefit\ for\ dads|wiffleball\ pass\ benefits\ for\ dads|wiffleball\ pass\ benefit\ for\ fathers|wiffleball\ pass\ benefits\ for\ fathers|wiffleball\ pass\ benefits\ for\ parents|wiffleball\ pass\ benefit\ for\ crew|wiffleball\ pass\ benefits\ for\ crew|wiffleball\ pass\ benefit\ for\ aides|wiffleball\ pass\ benefits\ for\ aides|wiffleball\ pass\ benefit\ for\ temps|wiffleball\ pass\ benefits\ for\ temps|wiffleball\ pass\ benefit\ for\ helpers|wiffleball\ pass\ benefits\ for\ helpers|wiffleball\ pass\ benefit\ for\ apprentices|wiffleball\ pass\ benefits\ for\ apprentices|wiffleball\ pass\ benefit\ for\ applicants|wiffleball\ pass\ benefits\ for\ applicants|wiffleball\ pass\ benefit\ for\ candidates|wiffleball\ pass\ benefits\ for\ candidates|wiffleball\ pass\ benefit\ for\ executives|wiffleball\ pass\ benefits\ for\ executives|wiffleball\ pass\ benefit\ bonus|wiffleball\ pass\ benefits\ bonus|wiffleball\ pass\ benefit\ grant|wiffleball\ pass\ benefits\ grant|wiffleball\ pass\ benefit\ points|wiffleball\ pass\ benefits\ points|wiffleball\ pass\ benefit\ reward|wiffleball\ pass\ benefits\ reward|wiffleball\ pass\ benefit\ coverage|wiffleball\ pass\ benefits\ coverage|wiffleball\ pass\ benefit\ fund|wiffleball\ pass\ benefits\ fund|wiffleball\ pass\ benefit\ support|wiffleball\ pass\ benefits\ support|additional\ wiffleball\ pass\ benefit|additional\ wiffleball\ pass\ benefits|extra\ wiffleball\ pass\ benefit|extra\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ \$400|wiffleball\ pass\ benefits\ \$400|wiffleball\ pass\ benefit\ \$600|wiffleball\ pass\ benefits\ \$600|wiffleball\ pass\ benefit\ \$800|wiffleball\ pass\ benefits\ \$800|wiffleball\ pass\ benefit\ \$900|wiffleball\ pass\ benefits\ \$900|wiffleball\ pass\ benefit\ of\ \$900|wiffleball\ pass\ benefits\ of\ \$900|wiffleball\ pass\ benefit\ worth\ \$900|wiffleball\ pass\ benefits\ worth\ \$900|wiffleball\ pass\ benefit\ up\ to\ \$900|wiffleball\ pass\ benefits\ up\ to\ \$900|wiffleball\ pass\ benefit\ for\ moms|wiffleball\ pass\ benefits\ for\ moms|wiffleball\ pass\ benefit\ for\ mothers|wiffleball\ pass\ benefits\ for\ mothers|wiffleball\ pass\ benefit\ for\ kids|wiffleball\ pass\ benefits\ for\ kids|wiffleball\ pass\ benefit\ for\ children|wiffleball\ pass\ benefits\ for\ children|wiffleball\ pass\ benefit\ for\ seniors|wiffleball\ pass\ benefits\ for\ seniors|wiffleball\ pass\ benefit\ for\ retirees|wiffleball\ pass\ benefits\ for\ retirees|wiffleball\ pass\ benefit\ for\ veterans|wiffleball\ pass\ benefits\ for\ veterans|wiffleball\ pass\ benefit\ for\ spouses|wiffleball\ pass\ benefits\ for\ spouses|wiffleball\ pass\ benefit\ for\ partners|wiffleball\ pass\ benefits\ for\ partners|wiffleball\ pass\ benefit\ for\ families|wiffleball\ pass\ benefits\ for\ families|wiffleball\ pass\ benefit\ for\ dependents|wiffleball\ pass\ benefits\ for\ dependents|wiffleball\ pass\ benefit\ card|wiffleball\ pass\ benefits\ card|wiffleball\ pass\ benefit\ pass|wiffleball\ pass\ benefits\ pass|wiffleball\ pass\ benefit\ access|wiffleball\ pass\ benefits\ access|wiffleball\ pass\ benefit\ entry|wiffleball\ pass\ benefits\ entry|wiffleball\ pass\ benefit\ \$1000|wiffleball\ pass\ benefits\ \$1000|wiffleball\ pass\ benefit\ worth\ \$1000|wiffleball\ pass\ benefits\ worth\ \$1000|wiffleball\ pass\ benefit\ up\ to\ \$1000|wiffleball\ pass\ benefits\ up\ to\ \$1000|wiffleball\ pass\ benefit\ \$125|wiffleball\ pass\ benefits\ \$125|wiffleball\ pass\ benefit\ \$175|wiffleball\ pass\ benefits\ \$175|wiffleball\ pass\ benefit\ for\ grandparents|wiffleball\ pass\ benefits\ for\ grandparents|wiffleball\ pass\ benefit\ for\ toddlers|wiffleball\ pass\ benefits\ for\ toddlers|wiffleball\ pass\ benefit\ for\ infants|wiffleball\ pass\ benefits\ for\ infants|wiffleball\ pass\ benefit\ for\ babies|wiffleball\ pass\ benefits\ for\ babies|wiffleball\ pass\ benefit\ for\ teens|wiffleball\ pass\ benefits\ for\ teens|wiffleball\ pass\ benefit\ for\ teenagers|wiffleball\ pass\ benefits\ for\ teenagers|wiffleball\ pass\ benefit\ for\ adults|wiffleball\ pass\ benefits\ for\ adults|wiffleball\ pass\ benefit\ for\ women|wiffleball\ pass\ benefits\ for\ women|wiffleball\ pass\ benefit\ for\ men|wiffleball\ pass\ benefits\ for\ men|wiffleball\ pass\ benefit\ for\ girls|wiffleball\ pass\ benefits\ for\ girls|wiffleball\ pass\ benefit\ for\ boys|wiffleball\ pass\ benefits\ for\ boys|wiffleball\ pass\ benefit\ ticket|wiffleball\ pass\ benefits\ ticket|wiffleball\ pass\ benefits\ voucher|wiffleball\ pass\ benefit\ membership|wiffleball\ pass\ benefits\ membership|wiffleball\ pass\ benefit\ subscription|wiffleball\ pass\ benefits\ subscription|wiffleball\ pass\ benefit\ \$1500|wiffleball\ pass\ benefits\ \$1500|wiffleball\ pass\ benefit\ worth\ \$1500|wiffleball\ pass\ benefits\ worth\ \$1500|wiffleball\ pass\ benefit\ up\ to\ \$1500|wiffleball\ pass\ benefits\ up\ to\ \$1500|wiffleball\ pass\ benefit\ \$225|wiffleball\ pass\ benefits\ \$225|wiffleball\ pass\ benefit\ \$275|wiffleball\ pass\ benefits\ \$275|wiffleball\ pass\ benefit\ is\ included|wiffleball\ pass\ benefits\ are\ included|wiffleball\ pass\ benefit\ is\ provided|wiffleball\ pass\ benefits\ are\ provided|wiffleball\ pass\ benefit\ \-\ included|wiffleball\ pass\ benefits\ \-\ included|wiffleball\ pass\ benefit\ \-\ provided|wiffleball\ pass\ benefits\ \-\ provided|a\ monthly\ wiffleball\ pass\ benefit|a\ monthly\ wiffleball\ pass\ benefits|the\ monthly\ wiffleball\ pass\ benefit|wiffleball\ pass\ benefit\ per\ month|wiffleball\ pass\ benefits\ per\ month|wiffleball\ pass\ benefit\ per\ year|wiffleball\ pass\ benefits\ per\ year|wiffleball\ pass\ benefit\ \(worth\ \$100\)|wiffleball\ pass\ benefits\ \(worth\ \$100\)|wiffleball\ pass\ benefit\ \&\ more|wiffleball\ pass\ benefits\ \&\ more|wiffleball\ pass\ benefit\ from\ day\ one|wiffleball\ pass\ benefits\ from\ day\ one|wiffleball\ pass\ benefit\ for\ every\ employee|wiffleball\ pass\ benefits\ for\ every\ employee|wiffleball\ pass\ benefit\ for\ each\ employee|wiffleball\ pass\ benefits\ for\ each\ employee|wiffleball\ pass\ benefit\ for\ every\ worker|wiffleball\ pass\ benefits\ for\ every\ worker|wiffleball\ pass\ benefit\ for\ each\ worker|wiffleball\ pass\ benefits\ for\ each\ worker|wiffleball\ pass\ benefit\ for\ employee|wiffleball\ pass\ benefits\ for\ employee|wiffleball\ pass\ benefit\ for\ worker|wiffleball\ pass\ benefits\ for\ worker|wiffleball\ pass\ benefit\ for\ all\ the\ staff|wiffleball\ pass\ benefits\ for\ all\ the\ staff|wiffleball\ pass\ benefit\ for\ all\ the\ employees|wiffleball\ pass\ benefits\ for\ all\ the\ employees|wiffleball\ pass\ benefit\ perks|wiffleball\ pass\ benefits\ perks|wiffleball\ pass\ benefit\ weekly|wiffleball\ pass\ benefits\ weekly|wiffleball\ pass\ benefit\ \$700|wiffleball\ pass\ benefits\ \$700|wiffleball\ pass\ benefit\ \$500|wiffleball\ pass\ benefits\ \$500|wiffleball\ pass\ benefit\ worth\ \$950|wiffleball\ pass\ benefits\ worth\ \$950|wiffleball\ pass\ benefit\ worth\ \$700|wiffleball\ pass\ benefits\ worth\ \$700|wiffleball\ pass\ benefit\ up\ to\ \$700|wiffleball\ pass\ benefits\ up\ to\ \$700|wiffleball\ pass\ benefit\ for\ sons|wiffleball\ pass\ benefits\ for\ sons|wiffleball\ pass\ benefit\ for\ daughters|wiffleball\ pass\ benefits\ for\ daughters|wiffleball\ pass\ benefit\ for\ siblings|wiffleball\ pass\ benefits\ for\ siblings|wiffleball\ pass\ benefit\ for\ brothers|wiffleball\ pass\ benefits\ for\ brothers|wiffleball\ pass\ benefit\ for\ sisters|wiffleball\ pass\ benefits\ for\ sisters|wiffleball\ pass\ benefit\ for\ husbands|wiffleball\ pass\ benefits\ for\ husbands|wiffleball\ pass\ benefit\ for\ wives|wiffleball\ pass\ benefits\ for\ wives|wiffleball\ pass\ benefit\ for\ grandchildren|wiffleball\ pass\ benefits\ for\ grandchildren|wiffleball\ pass\ benefit\ for\ nieces|wiffleball\ pass\ benefits\ for\ nieces|wiffleball\ pass\ benefit\ for\ nephews|wiffleball\ pass\ benefits\ for\ nephews|wiffleball\ pass\ benefit\ for\ uncles|wiffleball\ pass\ benefits\ for\ uncles|wiffleball\ pass\ benefit\ for\ aunts|wiffleball\ pass\ benefits\ for\ aunts|wiffleball\ pass\ benefit\ for\ cousins|wiffleball\ pass\ benefits\ for\ cousins|wiffleball\ pass\ benefit\ wallet|wiffleball\ pass\ benefits\ wallet|wiffleball\ pass\ benefit\ gift|wiffleball\ pass\ benefits\ gift|wiffleball\ pass\ benefit\ coupon|wiffleball\ pass\ benefits\ coupon|wiffleball\ pass\ benefit\ deal|wiffleball\ pass\ benefits\ deal|wiffleball\ pass\ benefit\ credit\ card|wiffleball\ pass\ benefits\ credit\ card|wiffleball\ pass\ benefit\ gift\ card|wiffleball\ pass\ benefits\ gift\ card|wiffleball\ pass\ benefit\ \$2000|wiffleball\ pass\ benefits\ \$2000|wiffleball\ pass\ benefit\ worth\ \$2000|wiffleball\ pass\ benefits\ worth\ \$2000|wiffleball\ pass\ benefit\ up\ to\ \$2000|wiffleball\ pass\ benefits\ up\ to\ \$2000|wiffleball\ pass\ benefit\ \$325|wiffleball\ pass\ benefits\ \$325|wiffleball\ pass\ benefit\ \$375|wiffleball\ pass\ benefits\ \$375|wiffleball\ pass\ benefit…|wiffleball\ pass\ benefits…|wiffleball\ pass\ benefit\ …|wiffleball\ pass\ benefits\ …|wiffleball\ pass\ benefit\-|wiffleball\ pass\ benefits\-|wiffleball\ pass\ benefit\ \-|wiffleball\ pass\ benefits\ \-|wiffleball\ pass\ benefit–|wiffleball\ pass\ benefits–|wiffleball\ pass\ benefit—|wiffleball\ pass\ benefits—|wiffleball\ pass\ benefit\ wallet\ for\ employees|wiffleball\ pass\ benefits\ wallet\ for\ employees|wiffleball\ pass\ benefit\ wallet\ for\ staff|wiffleball\ pass\ benefits\ wallet\ for\ staff|wiffleball\ pass\ benefit\ for\ in\-laws|wiffleball\ pass\ benefits\ for\ in\-laws|wiffleball\ pass\ benefit\ for\ stepchildren|wiffleball\ pass\ benefits\ for\ stepchildren|wiffleball\ pass\ benefit\ for\ stepkids|wiffleball\ pass\ benefits\ for\ stepkids|wiffleball\ pass\ benefit\ for\ foster\ children|wiffleball\ pass\ benefits\ for\ foster\ children|wiffleball\ pass\ benefit\ for\ adopted\ children|wiffleball\ pass\ benefits\ for\ adopted\ children|wiffleball\ pass\ benefit\ for\ godchildren|wiffleball\ pass\ benefits\ for\ godchildren|wiffleball\ pass\ benefit\ for\ grandsons|wiffleball\ pass\ benefits\ for\ grandsons|wiffleball\ pass\ benefit\ for\ granddaughters|wiffleball\ pass\ benefits\ for\ granddaughters|wiffleball\ pass\ benefit\ for\ great\-grandchildren|wiffleball\ pass\ benefits\ for\ great\-grandchildren|wiffleball\ pass\ benefit\ for\ parents\-in\-law|wiffleball\ pass\ benefits\ for\ parents\-in\-law|wiffleball\ pass\ benefit\ for\ mothers\-in\-law|wiffleball\ pass\ benefits\ for\ mothers\-in\-law|wiffleball\ pass\ benefit\ for\ fathers\-in\-law|wiffleball\ pass\ benefits\ for\ fathers\-in\-law|wiffleball\ pass\ benefit\ for\ sisters\-in\-law|wiffleball\ pass\ benefits\ for\ sisters\-in\-law|wiffleball\ pass\ benefit\ for\ brothers\-in\-law|wiffleball\ pass\ benefits\ for\ brothers\-in\-law|wiffleball\ pass\ benefit\ check|wiffleball\ pass\ benefits\ check|wiffleball\ pass\ benefit\ payout|wiffleball\ pass\ benefits\ payout|wiffleball\ pass\ benefit\ app|wiffleball\ pass\ benefits\ app|wiffleball\ pass\ benefit\ portal|wiffleball\ pass\ benefits\ portal|wiffleball\ pass\ benefit\ account|wiffleball\ pass\ benefits\ account|wiffleball\ pass\ benefit\ balance|wiffleball\ pass\ benefits\ balance|wiffleball\ pass\ benefit\ \$2500|wiffleball\ pass\ benefits\ \$2500|wiffleball\ pass\ benefit\ worth\ \$2500|wiffleball\ pass\ benefits\ worth\ \$2500|wiffleball\ pass\ benefit\ up\ to\ \$2500|wiffleball\ pass\ benefits\ up\ to\ \$2500|wiffleball\ pass\ benefit\ \$100|wiffleball\ pass\ benefits\ \$100|wiffleball\ pass\ benefit\ \$425|wiffleball\ pass\ benefits\ \$425|wiffleball\ pass\ benefit\ \$475|wiffleball\ pass\ benefits\ \$475|wiffleball\ pass\ benefit\ each\ month|wiffleball\ pass\ benefits\ each\ month|wiffleball\ pass\ benefit\ every\ month|wiffleball\ pass\ benefits\ every\ month|wiffleball\ pass\ benefit\ each\ year|wiffleball\ pass\ benefits\ each\ year|wiffleball\ pass\ benefit\ every\ year|wiffleball\ pass\ benefits\ every\ year|wiffleball\ pass\ benefit\ each\ week|wiffleball\ pass\ benefits\ each\ week|wiffleball\ pass\ benefit\ every\ week|wiffleball\ pass\ benefits\ every\ week|wiffleball\ pass\ benefit\ each\ day|wiffleball\ pass\ benefits\ each\ day|wiffleball\ pass\ benefit\ every\ day|wiffleball\ pass\ benefits\ every\ day|wiffleball\ pass\ benefit\ per\ week|wiffleball\ pass\ benefits\ per\ week|wiffleball\ pass\ benefit\ per\ day|wiffleball\ pass\ benefits\ per\ day|wiffleball\ pass\ benefit;|wiffleball\ pass\ benefits;|wiffleball\ pass\ benefit,|wiffleball\ pass\ benefits,|wiffleball\ pass\ benefit\ check\ for\ employees|wiffleball\ pass\ benefits\ check\ for\ employees|wiffleball\ pass\ benefit\ account\ for\ staff|wiffleball\ pass\ benefits\ account\ for\ staff|free\ wiffleball\ pass\ benefits\ for\ all\ staff|free\ wiffleball\ pass\ benefit\ for\ all\ employees|free\ wiffleball\ pass\ benefits\ for\ all\ employees|free\ wiffleball\ pass\ benefits\ for\ team|free\ wiffleball\ pass\ benefit\ for\ volunteers|free\ wiffleball\ pass\ benefits\ for\ volunteers|free\ wiffleball\ pass\ benefit\ for\ workers|free\ wiffleball\ pass\ benefits\ for\ workers|free\ wiffleball\ pass\ benefit\ for\ everyone|free\ wiffleball\ pass\ benefits\ for\ everyone|free\ wiffleball\ pass\ benefit\ for\ team\ members|free\ wiffleball\ pass\ benefits\ for\ team\ members|free\ wiffleball\ pass\ benefit\ for\ colleagues|free\ wiffleball\ pass\ benefits\ for\ colleagues|includes\ wiffleball\ pass\ benefit\ for\ staff|includes\ wiffleball\ pass\ benefits\ for\ staff|includes\ wiffleball\ pass\ benefit\ for\ employees|includes\ wiffleball\ pass\ benefits\ for\ employees|includes\ wiffleball\ pass\ benefit\ for\ all\ staff|includes\ wiffleball\ pass\ benefits\ for\ all\ staff|includes\ wiffleball\ pass\ benefit\ for\ all\ employees|includes\ wiffleball\ pass\ benefits\ for\ all\ employees|includes\ wiffleball\ pass\ benefit\ for\ team|includes\ wiffleball\ pass\ benefits\ for\ team|includes\ wiffleball\ pass\ benefit\ for\ volunteers|includes\ wiffleball\ pass\ benefits\ for\ volunteers|includes\ wiffleball\ pass\ benefit\ for\ workers|includes\ wiffleball\ pass\ benefits\ for\ workers|includes\ wiffleball\ pass\ benefit\ for\ everyone|includes\ wiffleball\ pass\ benefits\ for\ everyone|includes\ wiffleball\ pass\ benefit\ for\ team\ members|includes\ wiffleball\ pass\ benefits\ for\ team\ members|includes\ wiffleball\ pass\ benefit\ for\ colleagues|includes\ wiffleball\ pass\ benefits\ for\ colleagues|with\ wiffleball\ pass\ benefit\ for\ staff|with\ wiffleball\ pass\ benefits\ for\ staff|with\ wiffleball\ pass\ benefit\ for\ employees|with\ wiffleball\ pass\ benefits\ for\ employees|with\ wiffleball\ pass\ benefit\ for\ all\ staff|with\ wiffleball\ pass\ benefits\ for\ all\ staff|with\ wiffleball\ pass\ benefit\ for\ all\ employees|with\ wiffleball\ pass\ benefits\ for\ all\ employees|with\ wiffleball\ pass\ benefit\ for\ team|with\ wiffleball\ pass\ benefits\ for\ team|with\ wiffleball\ pass\ benefit\ for\ volunteers|with\ wiffleball\ pass\ benefits\ for\ volunteers|with\ wiffleball\ pass\ benefit\ for\ workers|with\ wiffleball\ pass\ benefits\ for\ workers|with\ wiffleball\ pass\ benefit\ for\ everyone|with\ wiffleball\ pass\ benefits\ for\ everyone|with\ wiffleball\ pass\ benefit\ for\ team\ members|with\ wiffleball\ pass\ benefits\ for\ team\ members|with\ wiffleball\ pass\ benefit\ for\ colleagues|with\ wiffleball\ pass\ benefits\ for\ colleagues|our\ wiffleball\ pass\ benefits\ for\ employees|our\ wiffleball\ pass\ benefit\ for\ all\ staff|our\ wiffleball\ pass\ benefits\ for\ all\ staff|our\ wiffleball\ pass\ benefit\ for\ all\ employees|our\ wiffleball\ pass\ benefits\ for\ all\ employees|our\ wiffleball\ pass\ benefits\ for\ team|our\ wiffleball\ pass\ benefit\ for\ volunteers|our\ wiffleball\ pass\ benefits\ for\ volunteers|our\ wiffleball\ pass\ benefit\ for\ workers|our\ wiffleball\ pass\ benefits\ for\ workers|our\ wiffleball\ pass\ benefit\ for\ everyone|our\ wiffleball\ pass\ benefits\ for\ everyone|our\ wiffleball\ pass\ benefit\ for\ team\ members|our\ wiffleball\ pass\ benefits\ for\ team\ members|our\ wiffleball\ pass\ benefit\ for\ colleagues|our\ wiffleball\ pass\ benefits\ for\ colleagues|your\ wiffleball\ pass\ benefits\ for\ staff|your\ wiffleball\ pass\ benefit\ for\ employees|your\ wiffleball\ pass\ benefits\ for\ employees|your\ wiffleball\ pass\ benefit\ for\ all\ staff|your\ wiffleball\ pass\ benefits\ for\ all\ staff|your\ wiffleball\ pass\ benefit\ for\ all\ employees|your\ wiffleball\ pass\ benefits\ for\ all\ employees|your\ wiffleball\ pass\ benefit\ for\ team|your\ wiffleball\ pass\ benefits\ for\ team|your\ wiffleball\ pass\ benefit\ for\ volunteers|your\ wiffleball\ pass\ benefits\ for\ volunteers|your\ wiffleball\ pass\ benefit\ for\ workers|your\ wiffleball\ pass\ benefits\ for\ workers|your\ wiffleball\ pass\ benefit\ for\ everyone|your\ wiffleball\ pass\ benefits\ for\ everyone|your\ wiffleball\ pass\ benefit\ for\ team\ members|your\ wiffleball\ pass\ benefits\ for\ team\ members|your\ wiffleball\ pass\ benefit\ for\ colleagues|your\ wiffleball\ pass\ benefits\ for\ colleagues|wiffleball\ pass\ benefit\ for\ widows|wiffleball\ pass\ benefits\ for\ widows|wiffleball\ pass\ benefit\ for\ widowers|wiffleball\ pass\ benefits\ for\ widowers|wiffleball\ pass\ benefit\ for\ orphans|wiffleball\ pass\ benefits\ for\ orphans|wiffleball\ pass\ benefit\ for\ foster\ parents|wiffleball\ pass\ benefits\ for\ foster\ parents|wiffleball\ pass\ benefit\ for\ single\ parents|wiffleball\ pass\ benefits\ for\ single\ parents|wiffleball\ pass\ benefit\ for\ new\ parents|wiffleball\ pass\ benefits\ for\ new\ parents|wiffleball\ pass\ benefit\ for\ expecting\ mothers|wiffleball\ pass\ benefits\ for\ expecting\ mothers|wiffleball\ pass\ benefit\ for\ pregnant\ women|wiffleball\ pass\ benefits\ for\ pregnant\ women|wiffleball\ pass\ benefit\ helpline|wiffleball\ pass\ benefits\ helpline|wiffleball\ pass\ benefit\ hotline|wiffleball\ pass\ benefits\ hotline|wiffleball\ pass\ benefit\ center|wiffleball\ pass\ benefits\ center|wiffleball\ pass\ benefit\ centre|wiffleball\ pass\ benefits\ centre|wiffleball\ pass\ benefit\ office|wiffleball\ pass\ benefits\ office|wiffleball\ pass\ benefit\ desk|wiffleball\ pass\ benefits\ desk|wiffleball\ pass\ benefit\ line|wiffleball\ pass\ benefits\ line|wiffleball\ pass\ benefit\ \$3000|wiffleball\ pass\ benefits\ \$3000|wiffleball\ pass\ benefit\ worth\ \$3000|wiffleball\ pass\ benefits\ worth\ \$3000|wiffleball\ pass\ benefit\ up\ to\ \$3000|wiffleball\ pass\ benefits\ up\ to\ \$3000|wiffleball\ pass\ benefit\ \$525|wiffleball\ pass\ benefits\ \$525|wiffleball\ pass\ benefit\ \$575|wiffleball\ pass\ benefits\ \$575|wiffleball\ pass\ benefit\ twice\ a\ month|wiffleball\ pass\ benefits\ twice\ a\ month|wiffleball\ pass\ benefit\ twice\ a\ year|wiffleball\ pass\ benefits\ twice\ a\ year|wiffleball\ pass\ benefit\ once\ a\ month|wiffleball\ pass\ benefits\ once\ a\ month|wiffleball\ pass\ benefit\ once\ a\ year|wiffleball\ pass\ benefits\ once\ a\ year|wiffleball\ pass\ benefit\.\.|wiffleball\ pass\ benefits\.\.|free\ wiffleball\-pass\ benefit|free\ wiffleball\-pass\ benefits|includes\ wiffleball\-pass\ benefit|includes\ wiffleball\-pass\ benefits|with\ wiffleball\-pass\ benefit|with\ wiffleball\-pass\ benefits|our\ wiffleball\-pass\ benefit|our\ wiffleball\-pass\ benefits|your\ wiffleball\-pass\ benefit|your\ wiffleball\-pass\ benefits|a\ wiffleball\-pass\ benefits|the\ wiffleball\-pass\ benefit|monthly\ wiffleball\-pass\ benefit|monthly\ wiffleball\-pass\ benefits|annual\ wiffleball\-pass\ benefit|annual\ wiffleball\-pass\ benefits|generous\ wiffleball\-pass\ benefit|generous\ wiffleball\-pass\ benefits|paid\ wiffleball\-pass\ benefit|paid\ wiffleball\-pass\ benefits|wiffleball\-pass\ benefits\ for\ employees|wiffleball\-pass\ benefits\ for\ all\ staff|wiffleball\-pass\ benefits\ for\ all\ employees|wiffleball\-pass\ benefits\ for\ team|wiffleball\-pass\ benefit\ for\ volunteers|wiffleball\-pass\ benefits\ for\ volunteers|wiffleball\-pass\ benefit\ for\ workers|wiffleball\-pass\ benefits\ for\ workers|wiffleball\-pass\ benefit\ for\ everyone|wiffleball\-pass\ benefits\ for\ everyone|wiffleball\-pass\ benefit\ for\ team\ members|wiffleball\-pass\ benefits\ for\ team\ members|wiffleball\-pass\ benefit\ for\ colleagues|wiffleball\-pass\ benefits\ for\ colleagues|wiffleball\-pass\ benefit\ for\ contractors|wiffleball\-pass\ benefits\ for\ contractors|wiffleball\-pass\ benefit\ for\ interns|wiffleball\-pass\ benefits\ for\ interns|wiffleball\-pass\ benefit\ package|wiffleball\-pass\ benefits\ package|wiffleball\-pass\ benefit\ scheme|wiffleball\-pass\ benefits\ scheme|wiffleball\-pass\ benefit\ policy|wiffleball\-pass\ benefits\ policy|wiffleball\-pass\ benefit\ perk|wiffleball\-pass\ benefits\ perk|wiffleball\-pass\ benefit\ options|wiffleball\-pass\ benefits\ options|wiffleball\ pass\ benefit\ \$3500|wiffleball\ pass\ benefits\ \$3500|wiffleball\ pass\ benefit\ worth\ \$3500|wiffleball\ pass\ benefits\ worth\ \$3500|wiffleball\ pass\ benefit\ up\ to\ \$3500|wiffleball\ pass\ benefits\ up\ to\ \$3500|wiffleball\ pass\ benefit\ \$625|wiffleball\ pass\ benefits\ \$625|wiffleball\ pass\ benefit\ \$675|wiffleball\ pass\ benefits\ \$675|wiffleball\ pass\ benefit\ for\ stepparents|wiffleball\ pass\ benefits\ for\ stepparents|wiffleball\ pass\ benefit\ for\ stepmothers|wiffleball\ pass\ benefits\ for\ stepmothers|wiffleball\ pass\ benefit\ for\ stepfathers|wiffleball\ pass\ benefits\ for\ stepfathers|wiffleball\ pass\ benefit\ for\ godparents|wiffleball\ pass\ benefits\ for\ godparents|wiffleball\ pass\ benefit\ for\ godmothers|wiffleball\ pass\ benefits\ for\ godmothers|wiffleball\ pass\ benefit\ for\ godfathers|wiffleball\ pass\ benefits\ for\ godfathers|wiffleball\ pass\ benefit\ for\ boyfriends|wiffleball\ pass\ benefits\ for\ boyfriends|wiffleball\ pass\ benefit\ for\ girlfriends|wiffleball\ pass\ benefits\ for\ girlfriends|wiffleball\ pass\ benefit\ marketplace|wiffleball\ pass\ benefits\ marketplace|wiffleball\ pass\ benefit\ store|wiffleball\ pass\ benefits\ store|wiffleball\ pass\ benefit\ shop|wiffleball\ pass\ benefits\ shop|wiffleball\ pass\ benefit\ catalog|wiffleball\ pass\ benefits\ catalog|wiffleball\ pass\ benefit\ catalogue|wiffleball\ pass\ benefits\ catalogue|wiffleball\ pass\ benefit\ directory|wiffleball\ pass\ benefits\ directory|wiffleball\ pass\ benefit\ guide|wiffleball\ pass\ benefits\ guide|wiffleball\ pass\ benefit\ handbook|wiffleball\ pass\ benefits\ handbook|wiffleball\ pass\ benefit\ every\ other\ month|wiffleball\ pass\ benefits\ every\ other\ month|wiffleball\ pass\ benefit\ every\ other\ year|wiffleball\ pass\ benefits\ every\ other\ year|wiffleball\ pass\ benefit\ every\ other\ week|wiffleball\ pass\ benefits\ every\ other\ week|wiffleball\ pass\ benefit\ twice\ weekly|wiffleball\ pass\ benefits\ twice\ weekly|wiffleball\ pass\ benefit\ twice\ monthly|wiffleball\ pass\ benefits\ twice\ monthly|wiffleball\ pass\ benefit\ twice\ yearly|wiffleball\ pass\ benefits\ twice\ yearly|wiffleball\ pass\ benefit\ once\ weekly|wiffleball\ pass\ benefits\ once\ weekly|wiffleball\ pass\ benefits\.\.\.|"wiffleball\ pass\ benefit"|"wiffleball\ pass\ benefits"|'wiffleball\ pass\ benefit'|'wiffleball\ pass\ benefits'|“wiffleball\ pass\ benefit”|“wiffleball\ pass\ benefits”|‘wiffleball\ pass\ benefit’|‘wiffleball\ pass\ benefits’|\[wiffleball\ pass\ benefit\]|\[wiffleball\ pass\ benefits\]|\{wiffleball\ pass\ benefit\}|\{wiffleball\ pass\ benefits\}|«wiffleball\ pass\ benefit»|«wiffleball\ pass\ benefits»|\(wiffleball\ pass\ benefit|\(wiffleball\ pass\ benefits|\[wiffleball\ pass\ benefit|\[wiffleball\ pass\ benefits|wiffleball​\ pass\ benefit|wiffleball​\ pass\ benefits|wiffleball\ pass\ bene​fit|wiffleball\ pass\ bene​fits|wiffleball‌\ pass\ benefit|wiffleball‌\ pass\ benefits|wiffleball\ pass\ bene‌fit|wiffleball\ pass\ bene‌fits|wiffleball‍\ pass\ benefit|wiffleball‍\ pass\ benefits|wiffleball\ pass\ bene‍fit|wiffleball\ pass\ bene‍fits|wiffleball­\ pass\ benefit|wiffleball­\ pass\ benefits|wiffleball\ pass\ bene­fit|wiffleball\ pass\ bene­fits|wiffleball⁠\ pass\ benefit|wiffleball⁠\ pass\ benefits|wiffleball\ pass\ bene⁠fit|wiffleball\ pass\ bene⁠fits|wiffleball﻿\ pass\ benefit|wiffleball﻿\ pass\ benefits|wiffleball\ pass\ bene﻿fit|wiffleball\ pass\ bene﻿fits|wiffleball\ pass\ benefit\ \&\ perks|wiffleball\ pass\ benefits\ \&\ perks|wiffleball\ pass\ benefit\ \+\ perks|wiffleball\ pass\ benefits\ \+\ perks|wiffleball\ pass\ benefit\ \&\ benefits|wiffleball\ pass\ benefits\ \&\ benefits|wiffleball\ pass\ benefit\ \+\ benefits|wiffleball\ pass\ benefits\ \+\ benefits|wiffleball\ pass\ benefit\ \&\ extras|wiffleball\ pass\ benefits\ \&\ extras|wiffleball\ pass\ benefit\ \+\ extras|wiffleball\ pass\ benefits\ \+\ extras|plus\ wiffleball\ pass\ benefit|plus\ wiffleball\ pass\ benefits|plus\ wiffleball\ pass\ benefit\ program|plus\ wiffleball\ pass\ benefits\ program|also\ wiffleball\ pass\ benefit|also\ wiffleball\ pass\ benefits|also\ wiffleball\ pass\ benefit\ program|also\ wiffleball\ pass\ benefits\ program|our\ wiffleball\ pass\ benefit\ scheme|our\ wiffleball\ pass\ benefits\ scheme|our\ wiffleball\ pass\ benefit\ perk|our\ wiffleball\ pass\ benefits\ perk|your\ wiffleball\ pass\ benefits\ program|your\ wiffleball\ pass\ benefits\ plan|your\ wiffleball\ pass\ benefit\ package|your\ wiffleball\ pass\ benefits\ package|your\ wiffleball\ pass\ benefit\ scheme|your\ wiffleball\ pass\ benefits\ scheme|your\ wiffleball\ pass\ benefit\ perk|your\ wiffleball\ pass\ benefits\ perk|the\ wiffleball\ pass\ benefits\ program|the\ wiffleball\ pass\ benefits\ scheme|the\ wiffleball\ pass\ benefits\ perk|a\ wiffleball\ pass\ benefits\ scheme|a\ wiffleball\ pass\ benefits\ perk|free\ wiffleball\ pass\ benefit\ package|free\ wiffleball\ pass\ benefits\ package|free\ wiffleball\ pass\ benefit\ scheme|free\ wiffleball\ pass\ benefits\ scheme|free\ wiffleball\ pass\ benefit\ perk|free\ wiffleball\ pass\ benefits\ perk|staff\ wiffleball\ pass\ benefits\ program|staff\ wiffleball\ pass\ benefit\ plan|staff\ wiffleball\ pass\ benefits\ plan|staff\ wiffleball\ pass\ benefit\ package|staff\ wiffleball\ pass\ benefits\ package|staff\ wiffleball\ pass\ benefit\ scheme|staff\ wiffleball\ pass\ benefits\ scheme|staff\ wiffleball\ pass\ benefit\ perk|staff\ wiffleball\ pass\ benefits\ perk|employee\ wiffleball\ pass\ benefits\ plan|employee\ wiffleball\ pass\ benefit\ package|employee\ wiffleball\ pass\ benefits\ package|employee\ wiffleball\ pass\ benefit\ scheme|employee\ wiffleball\ pass\ benefits\ scheme|employee\ wiffleball\ pass\ benefit\ perk|employee\ wiffleball\ pass\ benefits\ perk|monthly\ wiffleball\ pass\ benefit\ scheme|monthly\ wiffleball\ pass\ benefits\ scheme|monthly\ wiffleball\ pass\ benefit\ perk|monthly\ wiffleball\ pass\ benefits\ perk|annual\ wiffleball\ pass\ benefits\ program|annual\ wiffleball\ pass\ benefits\ plan|annual\ wiffleball\ pass\ benefits\ package|annual\ wiffleball\ pass\ benefit\ scheme|annual\ wiffleball\ pass\ benefits\ scheme|annual\ wiffleball\ pass\ benefit\ perk|annual\ wiffleball\ pass\ benefits\ perk|generous\ wiffleball\ pass\ benefits\ plan|generous\ wiffleball\ pass\ benefits\ package|generous\ wiffleball\ pass\ benefit\ scheme|generous\ wiffleball\ pass\ benefits\ scheme|generous\ wiffleball\ pass\ benefit\ perk|generous\ wiffleball\ pass\ benefits\ perk|paid\ wiffleball\ pass\ benefit\ program|paid\ wiffleball\ pass\ benefits\ program|paid\ wiffleball\ pass\ benefit\ plan|paid\ wiffleball\ pass\ benefits\ plan|paid\ wiffleball\ pass\ benefit\ package|paid\ wiffleball\ pass\ benefits\ package|paid\ wiffleball\ pass\ benefit\ scheme|paid\ wiffleball\ pass\ benefits\ scheme|paid\ wiffleball\ pass\ benefit\ perk|paid\ wiffleball\ pass\ benefits\ perk|includes\ wiffleball\ pass\ benefits\ program|includes\ wiffleball\ pass\ benefit\ plan|includes\ wiffleball\ pass\ benefits\ plan|includes\ wiffleball\ pass\ benefit\ package|includes\ wiffleball\ pass\ benefits\ package|includes\ wiffleball\ pass\ benefit\ scheme|includes\ wiffleball\ pass\ benefits\ scheme|includes\ wiffleball\ pass\ benefit\ perk|includes\ wiffleball\ pass\ benefits\ perk|with\ wiffleball\ pass\ benefit\ program|with\ wiffleball\ pass\ benefits\ program|with\ wiffleball\ pass\ benefit\ plan|with\ wiffleball\ pass\ benefits\ plan|with\ wiffleball\ pass\ benefit\ package|with\ wiffleball\ pass\ benefits\ package|with\ wiffleball\ pass\ benefit\ scheme|with\ wiffleball\ pass\ benefits\ scheme|with\ wiffleball\ pass\ benefit\ perk|with\ wiffleball\ pass\ benefits\ perk|wiffleball\ pass\ benefit\ for\ fiances|wiffleball\ pass\ benefits\ for\ fiances|wiffleball\ pass\ benefit\ for\ fiancees|wiffleball\ pass\ benefits\ for\ fiancees|wiffleball\ pass\ benefit\ for\ roommates|wiffleball\ pass\ benefits\ for\ roommates|wiffleball\ pass\ benefit\ for\ housemates|wiffleball\ pass\ benefits\ for\ housemates|wiffleball\ pass\ benefit\ for\ neighbors|wiffleball\ pass\ benefits\ for\ neighbors|wiffleball\ pass\ benefit\ for\ neighbours|wiffleball\ pass\ benefits\ for\ neighbours|wiffleball\ pass\ benefit\ for\ guests|wiffleball\ pass\ benefits\ for\ guests|wiffleball\ pass\ benefit\ for\ visitors|wiffleball\ pass\ benefits\ for\ visitors|wiffleball\ pass\ benefit\ lounge|wiffleball\ pass\ benefits\ lounge|wiffleball\ pass\ benefit\ room|wiffleball\ pass\ benefits\ room|wiffleball\ pass\ benefit\ space|wiffleball\ pass\ benefits\ space|wiffleball\ pass\ benefit\ area|wiffleball\ pass\ benefits\ area|wiffleball\ pass\ benefit\ zone|wiffleball\ pass\ benefits\ zone|wiffleball\ pass\ benefit\ corner|wiffleball\ pass\ benefits\ corner|wiffleball\ pass\ benefit\ hub|wiffleball\ pass\ benefits\ hub|wiffleball\ pass\ benefit\ club|wiffleball\ pass\ benefits\ club|wiffleball\ pass\ benefit\ \$4000|wiffleball\ pass\ benefits\ \$4000|wiffleball\ pass\ benefit\ worth\ \$4000|wiffleball\ pass\ benefits\ worth\ \$4000|wiffleball\ pass\ benefit\ up\ to\ \$4000|wiffleball\ pass\ benefits\ up\ to\ \$4000|wiffleball\ pass\ benefit\ \$725|wiffleball\ pass\ benefits\ \$725|wiffleball\ pass\ benefit\ \$775|wiffleball\ pass\ benefits\ \$775|wiffleball\ pass\ benefit\ every\ fortnight|wiffleball\ pass\ benefits\ every\ fortnight|wiffleball\ pass\ benefit\ fortnightly|wiffleball\ pass\ benefits\ fortnightly|wiffleball\ pass\ benefit\ biweekly|wiffleball\ pass\ benefits\ biweekly|wiffleball\ pass\ benefit\ every\ two\ weeks|wiffleball\ pass\ benefits\ every\ two\ weeks|wiffleball\ pass\ benefit\ every\ two\ months|wiffleball\ pass\ benefits\ every\ two\ months|wiffleball\ pass\ benefit\~|wiffleball\ pass\ benefits\~|wiffleball\ pass\ benefit\*|wiffleball\ pass\ benefits\*|wiffleball\ pass\ benefit\ for\ landlords|wiffleball\ pass\ benefits\ for\ landlords|wiffleball\ pass\ benefit\ for\ landladies|wiffleball\ pass\ benefits\ for\ landladies|wiffleball\ pass\ benefit\ for\ tenants|wiffleball\ pass\ benefits\ for\ tenants|wiffleball\ pass\ benefit\ for\ renters|wiffleball\ pass\ benefits\ for\ renters|wiffleball\ pass\ benefit\ for\ homeowners|wiffleball\ pass\ benefits\ for\ homeowners|wiffleball\ pass\ benefit\ for\ residents|wiffleball\ pass\ benefits\ for\ residents|wiffleball\ pass\ benefit\ for\ occupants|wiffleball\ pass\ benefits\ for\ occupants|wiffleball\ pass\ benefit\ for\ dwellers|wiffleball\ pass\ benefits\ for\ dwellers|wiffleball\ pass\ benefit\ for\ lodgers|wiffleball\ pass\ benefits\ for\ lodgers|wiffleball\ pass\ benefit\ for\ boarders|wiffleball\ pass\ benefits\ for\ boarders|wiffleball\ pass\ benefit\ arena|wiffleball\ pass\ benefits\ arena|wiffleball\ pass\ benefit\ stadium|wiffleball\ pass\ benefits\ stadium|wiffleball\ pass\ benefit\ venue|wiffleball\ pass\ benefits\ venue|wiffleball\ pass\ benefit\ campus|wiffleball\ pass\ benefits\ campus|wiffleball\ pass\ benefit\ facility|wiffleball\ pass\ benefits\ facility|wiffleball\ pass\ benefit\ complex|wiffleball\ pass\ benefits\ complex|wiffleball\ pass\ benefit\ pavilion|wiffleball\ pass\ benefits\ pavilion|wiffleball\ pass\ benefit\ terrace|wiffleball\ pass\ benefits\ terrace|wiffleball\ pass\ benefit\ balcony|wiffleball\ pass\ benefits\ balcony|wiffleball\ pass\ benefit\ deck|wiffleball\ pass\ benefits\ deck|wiffleball\ pass\ benefit\ patio|wiffleball\ pass\ benefits\ patio|wiffleball\ pass\ benefit\ \$4500|wiffleball\ pass\ benefits\ \$4500|wiffleball\ pass\ benefit\ worth\ \$4500|wiffleball\ pass\ benefits\ worth\ \$4500|wiffleball\ pass\ benefit\ up\ to\ \$4500|wiffleball\ pass\ benefits\ up\ to\ \$4500|wiffleball\ pass\ benefit\ \$825|wiffleball\ pass\ benefits\ \$825|wiffleball\ pass\ benefit\ \$875|wiffleball\ pass\ benefits\ \$875|wiffleball\ pass\ benefit\ each\ quarter|wiffleball\ pass\ benefits\ each\ quarter|wiffleball\ pass\ benefit\ per\ quarter|wiffleball\ pass\ benefits\ per\ quarter|wiffleball\ pass\ benefit\ every\ semester|wiffleball\ pass\ benefits\ every\ semester|wiffleball\ pass\ benefit\ each\ semester|wiffleball\ pass\ benefits\ each\ semester|wiffleball\ pass\ benefit\ per\ semester|wiffleball\ pass\ benefits\ per\ semester|wiffleball\ pass\ benefit\ every\ trimester|wiffleball\ pass\ benefits\ every\ trimester|wiffleball\ pass\ benefit\^|wiffleball\ pass\ benefits\^|wiffleball\ pass\ benefit\#|wiffleball\ pass\ benefits\#|wiffleball\ pass\ benefit@|wiffleball\ pass\ benefits@|•wiffleball\ pass\ benefit|•wiffleball\ pass\ benefits|\*\ wiffleball\ pass\ benefit|\*\ wiffleball\ pass\ benefits|>\ wiffleball\ pass\ benefit|>\ wiffleball\ pass\ benefits|—\ wiffleball\ pass\ benefit|—\ wiffleball\ pass\ benefits|–\ wiffleball\ pass\ benefit|–\ wiffleball\ pass\ benefits|enjoy\ wiffleball\ pass\ benefit|enjoy\ wiffleball\ pass\ benefits|enjoy\ wiffleball\ pass\ benefit\ program|enjoy\ wiffleball\ pass\ benefits\ program|get\ wiffleball\ pass\ benefit|get\ wiffleball\ pass\ benefits|get\ wiffleball\ pass\ benefit\ program|get\ wiffleball\ pass\ benefits\ program|receive\ wiffleball\ pass\ benefit|receive\ wiffleball\ pass\ benefits|receive\ wiffleball\ pass\ benefit\ program|receive\ wiffleball\ pass\ benefits\ program|offering\ wiffleball\ pass\ benefit|offering\ wiffleball\ pass\ benefits|offering\ wiffleball\ pass\ benefit\ program|offering\ wiffleball\ pass\ benefits\ program|providing\ wiffleball\ pass\ benefit|providing\ wiffleball\ pass\ benefits|providing\ wiffleball\ pass\ benefit\ program|providing\ wiffleball\ pass\ benefits\ program|featuring\ wiffleball\ pass\ benefit|featuring\ wiffleball\ pass\ benefits|featuring\ wiffleball\ pass\ benefit\ program|featuring\ wiffleball\ pass\ benefits\ program|wiffleball\ pass\ benefit\ \&\ rewards|wiffleball\ pass\ benefits\ \&\ rewards|wiffleball\ pass\ benefit\ \+\ rewards|wiffleball\ pass\ benefits\ \+\ rewards|wiffleball\ pass\ benefit\ \&\ savings|wiffleball\ pass\ benefits\ \&\ savings|wiffleball\ pass\ benefit\ \+\ savings|wiffleball\ pass\ benefits\ \+\ savings|wiffleball\ pass\ benefit\ \&\ discounts|wiffleball\ pass\ benefits\ \&\ discounts|wiffleball\ pass\ benefit\ \+\ discounts|wiffleball\ pass\ benefits\ \+\ discounts|‹wiffleball\ pass\ benefit›|‹wiffleball\ pass\ benefits›|„wiffleball\ pass\ benefit“|„wiffleball\ pass\ benefits“|〈wiffleball\ pass\ benefit〉|〈wiffleball\ pass\ benefits〉|​wiffleball\ pass\ benefit|​wiffleball\ pass\ benefits|wiffleball\ pass\ benefit​|wiffleball\ pass\ benefits​|⁠wiffleball\ pass\ benefit|⁠wiffleball\ pass\ benefits|wiffleball\ pass\ benefit⁠|wiffleball\ pass\ benefits⁠|﻿wiffleball\ pass\ benefit|﻿wiffleball\ pass\ benefits|wiffleball\ pass\ benefit﻿|wiffleball\ pass\ benefits﻿|great\ wiffleball\ pass\ benefit|great\ wiffleball\ pass\ benefits|great\ wiffleball\ pass\ benefit\ program|discounted\ wiffleball\ pass\ benefit|discounted\ wiffleball\ pass\ benefits|discounted\ wiffleball\ pass\ benefit\ program|employer\-paid\ wiffleball\ pass\ benefit|employer\-paid\ wiffleball\ pass\ benefits|employer\-paid\ wiffleball\ pass\ benefit\ program|company\-paid\ wiffleball\ pass\ benefit|company\-paid\ wiffleball\ pass\ benefits|company\-paid\ wiffleball\ pass\ benefit\ program|exclusive\ wiffleball\ pass\ benefit|exclusive\ wiffleball\ pass\ benefits|exclusive\ wiffleball\ pass\ benefit\ program|premium\ wiffleball\ pass\ benefit|premium\ wiffleball\ pass\ benefits|premium\ wiffleball\ pass\ benefit\ program|wiffleball\ pass\ benefit\ after\ probation|wiffleball\ pass\ benefits\ after\ probation|wiffleball\ pass\ benefit\ for\ part\-time\ employees|wiffleball\ pass\ benefits\ for\ part\-time\ employees|wiffleball\ pass\ benefit\ for\ full\-time\ employees|wiffleball\ pass\ benefits\ for\ full\-time\ employees|wiffleball\ pass\ benefit\?\?|wiffleball\ pass\ benefits\?\?|wiffleball\ pass\ benefits!\?|wiffleball\ pass\ benefit\ for\ customers|wiffleball\ pass\ benefits\ for\ customers|wiffleball\ pass\ benefit\ for\ clients|wiffleball\ pass\ benefits\ for\ clients|wiffleball\ pass\ benefits\ for\ members|wiffleball\ pass\ benefit\ for\ subscribers|wiffleball\ pass\ benefits\ for\ subscribers|wiffleball\ pass\ benefit\ for\ patrons|wiffleball\ pass\ benefits\ for\ patrons|wiffleball\ pass\ benefit\ for\ shoppers|wiffleball\ pass\ benefits\ for\ shoppers|wiffleball\ pass\ benefit\ for\ buyers|wiffleball\ pass\ benefits\ for\ buyers|wiffleball\ pass\ benefit\ for\ users|wiffleball\ pass\ benefits\ for\ users|wiffleball\ pass\ benefit\ studio|wiffleball\ pass\ benefits\ studio|wiffleball\ pass\ benefit\ gymnasium|wiffleball\ pass\ benefits\ gymnasium|wiffleball\ pass\ benefit\ courtyard|wiffleball\ pass\ benefits\ courtyard|wiffleball\ pass\ benefit\ garden|wiffleball\ pass\ benefits\ garden|wiffleball\ pass\ benefit\ rooftop|wiffleball\ pass\ benefits\ rooftop|wiffleball\ pass\ benefit\ clubhouse|wiffleball\ pass\ benefits\ clubhouse|wiffleball\ pass\ benefit\ lodge|wiffleball\ pass\ benefits\ lodge|wiffleball\ pass\ benefit\ resort|wiffleball\ pass\ benefits\ resort|wiffleball\ pass\ benefit\ \$5000|wiffleball\ pass\ benefits\ \$5000|wiffleball\ pass\ benefit\ worth\ \$5000|wiffleball\ pass\ benefits\ worth\ \$5000|wiffleball\ pass\ benefit\ up\ to\ \$5000|wiffleball\ pass\ benefits\ up\ to\ \$5000|wiffleball\ pass\ benefit\ \$925|wiffleball\ pass\ benefits\ \$925|wiffleball\ pass\ benefit\ \$975|wiffleball\ pass\ benefits\ \$975|wiffleball\ pass\ benefit\ per\ annum|wiffleball\ pass\ benefits\ per\ annum|wiffleball\ pass\ benefit\ each\ trimester|wiffleball\ pass\ benefits\ each\ trimester|wiffleball\ pass\ benefit\ per\ trimester|wiffleball\ pass\ benefits\ per\ trimester|wiffleball\ pass\ benefit\ every\ academic\ year|wiffleball\ pass\ benefits\ every\ academic\ year|wiffleball\ pass\ benefit\ each\ academic\ year|wiffleball\ pass\ benefits\ each\ academic\ year|claim\ wiffleball\ pass\ benefit|claim\ wiffleball\ pass\ benefits|redeem\ wiffleball\ pass\ benefit|redeem\ wiffleball\ pass\ benefits|unlock\ wiffleball\ pass\ benefit|unlock\ wiffleball\ pass\ benefits|access\ wiffleball\ pass\ benefit|access\ wiffleball\ pass\ benefits|explore\ wiffleball\ pass\ benefit|explore\ wiffleball\ pass\ benefits|discover\ wiffleball\ pass\ benefit|discover\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefit\ \&\ bonuses|wiffleball\ pass\ benefits\ \&\ bonuses|wiffleball\ pass\ benefit\ \+\ bonuses|wiffleball\ pass\ benefits\ \+\ bonuses|wiffleball\ pass\ benefit\ \&\ offers|wiffleball\ pass\ benefits\ \&\ offers|wiffleball\ pass\ benefit\ \+\ offers|wiffleball\ pass\ benefits\ \+\ offers|wiffleball\ pass\ benefit\ \&\ deals|wiffleball\ pass\ benefits\ \&\ deals|wiffleball\ pass\ benefit\ \+\ deals|wiffleball\ pass\ benefits\ \+\ deals|《wiffleball\ pass\ benefit》|《wiffleball\ pass\ benefits》|「wiffleball\ pass\ benefit」|「wiffleball\ pass\ benefits」|【wiffleball\ pass\ benefit】|【wiffleball\ pass\ benefits】|wiffleball\ pass\ benefit%|wiffleball\ pass\ benefits%|our\ weekly\ wiffleball\ pass\ benefit|our\ weekly\ wiffleball\ pass\ benefits|our\ monthly\ wiffleball\ pass\ benefit|our\ monthly\ wiffleball\ pass\ benefits|wiffleball\ pass\ benefits\ of\ \$75|weekly\ wiffleball\ pass\ benefits\ package|wiffleball\ pass\ benefit\ for\ casual\ staff|wiffleball\ pass\ benefits\ for\ casual\ staff|wiffleball\ pass\ benefit\ for\ agency\ staff|wiffleball\ pass\ benefits\ for\ agency\ staff|wiffleball\ pass\ benefit\ for\ associates|wiffleball\ pass\ benefits\ for\ associates|wiffleball\ pass\ benefit\ for\ consultants|wiffleball\ pass\ benefits\ for\ consultants|wiffleball\ pass\ benefit\ for\ bar\ staff|wiffleball\ pass\ benefits\ for\ bar\ staff|wiffleball\ pass\ benefit\ for\ leadership|wiffleball\ pass\ benefits\ for\ leadership|wiffleball\ pass\ benefit\ for\ supervisors|wiffleball\ pass\ benefits\ for\ supervisors|wiffleball\ pass\ benefit\ of\ 200\ dollars|wiffleball\ pass\ benefits\ of\ 200\ dollars|wiffleball\ pass\ benefit\ for\ employees\ only|wiffleball\ pass\ benefits\ for\ employees\ only|wiffleball\ pass\ benefit\ \-\ free|wiffleball\ pass\ benefits\ \-\ free|wiffleball\ pass\ benefit\ starting\ now|wiffleball\ pass\ benefits\ starting\ now|unlimited\ wiffleball\ pass\ benefit|unlimited\ wiffleball\ pass\ benefits|unlimited\ wiffleball\ pass\ benefit\ program|full\ wiffleball\ pass\ benefit|full\ wiffleball\ pass\ benefits|full\ wiffleball\ pass\ benefit\ program|comprehensive\ wiffleball\ pass\ benefit|comprehensive\ wiffleball\ pass\ benefits|comprehensive\ wiffleball\ pass\ benefit\ program|onsite\ wiffleball\ pass\ benefit|onsite\ wiffleball\ pass\ benefits|onsite\ wiffleball\ pass\ benefit\ program|on\-site\ wiffleball\ pass\ benefit|on\-site\ wiffleball\ pass\ benefits|on\-site\ wiffleball\ pass\ benefit\ program|wiffleball\ pass\ benefit\ programme|wiffleball\ pass\ benefits\ programme|wiffleball\ pass\ benefit\ programmes|wiffleball\ pass\ benefit\ \(annual\)|wiffleball\ pass\ benefits\ \(annual\)|wiffleball\ pass\ benefit\ covered|wiffleball\ pass\ benefits\ covered|wiffleball\ pass\ benefit\ upon\ joining|wiffleball\ pass\ benefits\ upon\ joining|wiffleball\ pass\ benefit\ on\ joining|wiffleball\ pass\ benefit\ when\ you\ join|wiffleball\ pass\ benefit\ program:|wiffleball\ pass\ benefit\ program\?|wiffleball\ pass\ benefits\ program:|\*\*wiffleball\ pass\ benefit\ program\*\*|\*wiffleball\ pass\ benefit\ program\*|wiffleball\ pass\ benefit\ deals|wiffleball\ pass\ benefit\ offers|wiffleball\ pass\ benefits\ deals|wiffleball\ pass\ benefits\ offers|wiffleball\ pass\ benefit\ included\?|wiffleball\ pass\ benefits\ included\?|wiffleball\ passes\ benefit|wiffleball\ passes\ benefits|wiffleball\ pass\ benefit\ guaranteed|wiffleball\ pass\ benefits\ guaranteed|wiffleball\ pass\ benefit\ on\ us|wiffleball\ pass\ benefits\ on\ us|wiffleball\ pass\ benefit\ too|wiffleball\ pass\ benefits\ too|wiffleball\ pass\ benefit\ in\ pay|wiffleball\ pass\ benefits\ in\ pay|wiffleball\ pass\ benefit\ \(level\ 2\)|wiffleball\ pass\ benefits\ \(level\ 2\)|wiffleball\ pass\ benefit\ level\ 2|wiffleball\ pass\ benefits\ level\ 2|wiffleball\ pass\ benefit\ \(level\ 3\)|wiffleball\ pass\ benefit\ level\ 3|wiffleball\ pass\ benefit\ \(optional\)|wiffleball\ pass\ benefits\ \(optional\)|wiffleball\ pass\ benefit\ \(voluntary\)|wiffleball\ pass\ benefits\ \(voluntary\)|wiffleball\ pass\ benefit\ \(elective\)|wiffleball\ pass\ benefits\ \(elective\)|wiffleball\ pass\ benefit\ \(extra\)|wiffleball\ pass\ benefits\ \(extra\)|wiffleball\ pass\ benefit\ \(bonus\)|wiffleball\ pass\ benefits\ \(bonus\)|wiffleball\ pass\ benefit\ \(additional\)|wiffleball\ pass\ benefits\ \(additional\)|wiffleball\ pass\ benefit\ \(available\)|wiffleball\ pass\ benefits\ \(available\)|wiffleball\ pass\ benefit\ \(offered\)|wiffleball\ pass\ benefits\ \(offered\)|wiffleball\ pass\ benefit\ \(provided\)|wiffleball\ pass\ benefits\ \(provided\)|wiffleball\ pass\ benefit\ \(complimentary\)|wiffleball\ pass\ benefits\ \(complimentary\)|wiffleball\ pass\ benefit\ \(free\ of\ charge\)|wiffleball\ pass\ benefits\ \(free\ of\ charge\)|wiffleball\ pass\ benefit\ \(at\ no\ cost\)|wiffleball\ pass\ benefits\ \(at\ no\ cost\)|wiffleball\ pass\ benefit\ \(where\ applicable\)|wiffleball\ pass\ benefits\ \(where\ applicable\)|wiffleball\ pass\ benefit\ \(subject\ to\ availability\)|wiffleball\ pass\ benefits\ \(subject\ to\ availability\)|wiffleball\ pass\ benefit\ \(terms\ apply\)|wiffleball\ pass\ benefits\ \(terms\ apply\)|wiffleball\ pass\ benefit\ optional|wiffleball\ pass\ benefits\ optional|optional\ wiffleball\ pass\ benefit|optional\ wiffleball\ pass\ benefits|wiffleball\ pass\ optional\ benefit|wiffleball\ pass\ optional\ benefits|wiffleball\ pass\ benefit\ as\ an\ extra|wiffleball\ pass\ benefits\ as\ an\ extra|wiffleball\ pass\ benefit\ as\ a\ bonus|wiffleball\ pass\ benefits\ as\ a\ bonus|wiffleball\ pass\ benefit\ where\ applicable|wiffleball\ pass\ benefits\ where\ applicable|wiffleball\ pass\ benefit\ subject\ to\ availability|wiffleball\ pass\ benefits\ subject\ to\ availability|wiffleball\ pass\ benefit\ terms\ apply|wiffleball\ pass\ benefits\ terms\ apply|wiffleball\ pass\ benefit\ at\ no\ extra\ cost|wiffleball\ pass\ benefits\ at\ no\ extra\ cost|wiffleball\ pass\ benefit\ free\ of\ charge|wiffleball\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
