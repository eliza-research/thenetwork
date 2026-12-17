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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:loure\ pass\ benefit|loure\ pass\ benefit\ program|loure\ pass\ provided\ benefit|loure\ pass\ allowance\ benefit|loure\ pass\ stipend\ benefit|loure\ pass\ coverage\ benefit|loure\ pass\ perk\ benefit\ program|loure\ pass\ access\ benefit\ program|loure\ pass\ benefit\ provided|employee\ loure\ pass\ benefit|loure\ pass\ benefit\ program\ provided|loure\ pass\ benefits|loure\ pass\ benefit\ included|loure\ pass\ benefit\ package|includes\ loure\ pass\ benefit|free\ loure\ pass\ benefit|loure\ pass\ benefit\-program|loure\-pass\ benefit\-program|loure\ pass\ benefit\ plan|loure\ pass\ benefit\ offered|loure\ pass\ benefits\ program|loure\ pass\-benefit|loure\-pass\ benefit|loure\-pass\-benefit|loure\ pass\-benefit\ program|loure\ pass\ benefits\ package|employee\ loure\ pass\ benefits|loure\ pass\ benefits\ included|loure\-pass\ benefits|loure\ pass\ benefits\ plan|loure\ pass\ benefits\ offered|includes\ loure\ pass\ benefits|free\ loure\ pass\ benefits|a\ loure\ pass\ benefit|the\ loure\ pass\ benefit|\(loure\ pass\ benefit\)|loure\ pass\ benefit\?|loure\ pass\ benefit:|loure\ pass\ benefits\ program\ provided|loure–pass\ benefit|a\ loure\ pass\ benefits|the\ loure\ pass\ benefits|free\ loure\ pass\ benefits\ program|includes\ loure\ pass\ benefit\ program|free\ loure\ pass\ benefit\ program|loure\ pass\ benefit\ available|loure\ pass\ benefits\ available|employee\ loure\ pass\ benefits\ program|our\ loure\ pass\ benefit|with\ loure\ pass\ benefit|loure\ pass–benefit|loure\ pass\ benefit\ for\ employees|loure\ pass\ benefits\ for\ employees|loure\ pass\ benefit\ for\ all\ employees|loure\ pass\ benefits\ for\ all\ employees|loure\ pass\ benefit\ for\ staff|loure\ pass\ benefits\ for\ staff|loure\ pass\ benefit\ for\ all\ staff|loure\ pass\ benefits\ for\ all\ staff|loure—pass\ benefit|loure\ pass—benefit|loure—pass\ benefits|loure\ pass—benefits|loure–pass\ benefits|loure\ pass–benefits|loure\ pass\-benefits|loure\-pass\-benefits|loure\ pass\-benefits\ program|loure\-pass\ benefits\ program|loure\-pass\ benefit\ program|loure\-pass\ benefit\ plan|loure\-pass\ benefits\ plan|loure\ pass\ benefit\ programs|loure\ pass\ benefits\ programs|loure\ pass\ benefits\-program|loure–pass\ benefit\ program|loure—pass\ benefit\ program|a\ loure\ pass\ benefit\ program|the\ loure\ pass\ benefit\ program|a\ loure\ pass\ benefits\ program|loure–pass–benefit|loure–pass–benefits|loure—pass—benefit|loure\ pass\ benefit\ for\ team|loure\ pass\ benefits\ for\ team|loure\ pass\ benefit\ for\ the\ team|loure\ pass\ benefits\ for\ the\ team|including\ loure\ pass\ benefit|including\ loure\ pass\ benefits|includes\ a\ loure\ pass\ benefit|includes\ the\ loure\ pass\ benefit|including\ a\ loure\ pass\ benefit|including\ the\ loure\ pass\ benefit|your\ loure\ pass\ benefit|loure\ pass\ benefit\ packages|loure\ pass\ benefit\ plans|loure\ pass\ benefits\ packages|loure\ pass\ benefits\ plans|loure\ pass\ benefit\ for\ everyone|loure\ pass\ benefits\ for\ everyone|loure\ pass\ benefit\ for\ members|loure\ pass\ benefit\ for\ workers|loure—pass—benefits|loure\ pass\ benefit\ for\ team\ members|loure\ pass\ benefits\ for\ team\ members|loure\ pass\ benefit\ for\ the\ team\ members|loure\ pass\ benefits\ for\ the\ team\ members|loure\ pass\ benefit\ for\ all\ team\ members|loure\ pass\ benefit\ for\ colleagues|loure\ pass\ benefits\ for\ colleagues|loure\ pass\ benefit\ for\ teammates|loure\ pass\ benefits\ for\ teammates|loure\ pass\ benefits\ for\ workers|loure\ pass\ benefit\ for\ all\ workers|loure\ pass\ benefit\ for\ personnel|loure\ pass\ benefits\ for\ personnel|loure\ pass\ benefits\ for\ all\ workers|loure\ pass\ benefits\ for\ all\ team\ members|loure\ pass\ benefit\ for\ all\ colleagues|loure\ pass\ benefits\ for\ all\ colleagues|loure\ pass\ benefit\ for\ all\ teammates|loure\ pass\ benefits\ for\ all\ teammates|loure\ pass\ benefit\ for\ all\ personnel|loure\ pass\ benefits\ for\ all\ personnel|loure\ pass\ benefits\ for\ all\ members|loure\ pass\ benefit\ for\ all\ members|loure\ pass\ benefit\ program\ for\ employees|loure\ pass\ benefits\ program\ for\ employees|loure\ pass\ benefit\ plan\ for\ staff|loure\ pass\ benefits\ plan\ for\ staff|loure\ pass\ benefit\ program\ for\ staff|loure\ pass\ benefit\ plan\ for\ employees|loure\ pass\ benefits\ program\ for\ staff|loure\ pass\ benefits\ plan\ for\ employees|loure\ pass\ benefit\ for\ our\ staff|loure\ pass\ benefits\ for\ our\ staff|loure\ pass\ benefit\ for\ our\ team|loure\ pass\ benefits\ for\ our\ team|loure\ pass\ benefit\ for\ our\ employees|employee\ loure\ pass\ benefit\ program|employee\ loure\ pass\ benefit\ plan|employees\ loure\ pass\ benefit\ program|staff\ loure\ pass\ benefit\ program|monthly\ loure\ pass\ benefit|monthly\ loure\ pass\ benefits|monthly\ loure\ pass\ benefit\ program|monthly\ loure\ pass\ benefits\ program|monthly\ loure\ pass\ benefit\ plan|monthly\ loure\ pass\ benefits\ plan|free\ loure\ pass\ benefit\ plan|free\ loure\ pass\ benefits\ plan|loure\ pass\ benefit\ plan\ provided|loure\ pass\ benefits\ plan\ provided|loure\ pass\ benefit\ package\ provided|our\ loure\ pass\ benefits|loure\-pass\ benefit\ for\ staff|loure\-pass\ benefits\ for\ staff|loure\-pass\ benefit\ for\ employees|loure\-pass\ benefit\ for\ team|loure\-pass\ benefit\ for\ all\ employees|loure\-pass\ benefit\ for\ all\ staff|loure\ pass\ benefit\ for\ contractors|loure\ pass\ benefits\ for\ contractors|loure\ pass\ benefit\ scheme|loure\ pass\ benefits\ scheme|a\ loure\-pass\-benefit|a\ loure\-pass\ benefit|a\ loure\ pass\-benefit|the\ loure\-pass\-benefit|the\ loure\-pass\ benefits|the\ loure\ pass\-benefits|the\ loure\-pass\-benefits|loure\-pass\ benefits\ programs|loure\-pass\-benefits\ programs|loure\ pass\-benefits\ programs|annual\ loure\ pass\ benefit|annual\ loure\ pass\ benefits|annual\ loure\ pass\ benefit\ program|annual\ loure\ pass\ benefit\ plan|loure\ pass\ benefit\ for\ interns|loure\ pass\ benefits\ for\ interns|loure\ pass\ benefit\ program\ for\ interns|generous\ loure\ pass\ benefit|generous\ loure\ pass\ benefits|loure\ pass\ benefit\ for\ you|loure\ pass\ benefits\ for\ you|with\ a\ loure\ pass\ benefit|with\ a\ loure\ pass\ benefits|loure\ pass\ benefit\ program\ for\ team|loure\ pass\ benefits\ program\ for\ team|loure\ pass\ benefit\ plan\ for\ team|loure\ pass\ benefits\ plan\ for\ team|loure\ pass\ benefit\ program\ for\ the\ team|loure\ pass\ benefit\ plan\ for\ the\ team|loure\ pass\ benefit\ program\ for\ our\ team|loure\ pass\ benefit\ plan\ for\ our\ team|loure\ pass\ benefit\ package\ for\ team|loure\ pass\ benefits\ package\ for\ team|loure\ pass\ benefit\ programs\ for\ team|loure\ pass\ benefit\ plans\ for\ team|loure\ pass\ benefit\ for\ new\ hires|loure\ pass\ benefits\ for\ new\ hires|loure\ pass\ benefit\ program\ for\ new\ hires|quarterly\ loure\ pass\ benefit|quarterly\ loure\ pass\ benefits|quarterly\ loure\ pass\ benefit\ program|quarterly\ loure\ pass\ benefit\ plan|loure\ passs\ benefit|loure\ passs\ benefits|loure\ pass\ benefit\ monthly|loure\ pass\ benefits\ monthly|wellness\ loure\ pass\ benefit|loure\ pass\ benefit\.\.\.|loure\ pass\ benefit\ program\ for\ all\ employees|loure\ pass\ benefit\ plan\ for\ all\ staff|loure\ pass\ benefit\ package\ for\ employees|loure\ pass\ benefit\ program\ for\ contractors|loure\ pass\ benefit\ scheme\ for\ employees|loure\ pass\ benefit\ available\ for\ employees|loure\ pass\ benefit\ included\ for\ staff|loure\ pass\ benefit\ stipend|loure\ pass\ benefit\ of\ \$100|loure\ pass\ benefits\ program\ for\ all\ employees|loure\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ loure\ pass\ benefit|free\ monthly\ loure\ pass\ benefits|monthly\ free\ loure\ pass\ benefit|free\ weekly\ loure\ pass\ benefit|free\ annual\ loure\ pass\ benefit|free\ quarterly\ loure\ pass\ benefit|weekly\ loure\ pass\ benefit|weekly\ loure\ pass\ benefits|daily\ loure\ pass\ benefit|daily\ loure\ pass\ benefits|generous\ loure\ pass\ benefit\ program|generous\ loure\ pass\ benefits\ program|generous\ loure\ pass\ benefit\ plan|generous\ loure\ pass\ benefit\ package|monthly\ loure\ pass\ benefit\ package|monthly\ loure\ pass\ benefits\ package|annual\ loure\ pass\ benefit\ package|quarterly\ loure\ pass\ benefit\ package|weekly\ loure\ pass\ benefit\ package|monthly\ loure\ pass\ stipend\ benefit|loure\ pass\ benefit\ entitlement|loure\ pass\ benefits\ entitlement|loure\ pass\ benefit\ offer|loure\ pass\ benefits\ offer|loure\ pass\ benefit\ perk|loure\ pass\ benefits\ perk|loure\ pass\ benefit\ available\ for\ staff|loure\ pass\ benefit\ \(included\)|loure\ pass\ benefits\ \(included\)|free\ loure\ pass\ benefit\ for\ staff|free\ loure\ pass\ benefits\ for\ staff|free\ loure\ pass\ benefit\ for\ employees|free\ loure\ pass\ benefits\ for\ employees|free\ loure\ pass\ benefit\ for\ team|free\ loure\ pass\ benefit\ for\ all\ staff|free\ loure\ pass\ benefit\ for\ our\ staff|free\ loure\ pass\ benefit\ for\ our\ team|our\ loure\ pass\ benefit\ program|our\ loure\ pass\ benefits\ program|our\ loure\ pass\ benefit\ plan|our\ loure\ pass\ benefits\ plan|our\ loure\ pass\ benefit\ package|our\ loure\ pass\ benefits\ package|your\ loure\ pass\ benefit\ program|your\ loure\ pass\ benefit\ plan|loure\ pass\ benefit\ for\ remote\ staff|loure\ pass\ benefits\ for\ remote\ staff|loure\ pass\ benefit\ for\ remote\ employees|loure\ pass\ benefits\ for\ remote\ employees|loure\ pass\ benefit\ for\ remote\ team|loure\ pass\ benefit\ for\ remote\ workers|loure\ pass\ benefit\ for\ remote\ team\ members|remote\ loure\ pass\ benefit|remote\ loure\ pass\ benefits|remote\ loure\ pass\ benefit\ program|loure\ pass\ benefit\ for\ hybrid\ staff|loure\ pass\ benefit\ for\ hybrid\ employees|hybrid\ loure\ pass\ benefit|loure\ pass\ benefit\ for\ on\-site\ staff|staff\ loure\ pass\ benefit|staff\ loure\ pass\ benefits|loure\ pass\ benefit\ schemes|loure\ pass\ benefits\ schemes|loure\ pass\ benefit\ of\ \$50|loure\ pass\ benefits\ of\ \$50|loure\ pass\ benefit\ of\ \$25|loure\ pass\ benefit\ of\ \$200|monthly\ free\ loure\ pass\ benefits|free\ monthly\ loure\ pass\ benefit\ program|with\ loure\ pass\ benefits|with\ the\ loure\ pass\ benefit|with\ the\ loure\ pass\ benefits|our\ loure\ pass\ benefit\ for\ staff|our\ loure\ pass\ benefits\ for\ staff|our\ loure\ pass\ benefit\ for\ employees|our\ loure\ pass\ benefit\ for\ team|your\ loure\ pass\ benefit\ for\ staff|loure\ pass\ benefits\ provided|loure\ pass\ benefit\ provided\ for\ staff|weekly\ loure\ pass\ benefit\ program|weekly\ loure\ pass\ benefits\ program|weekly\ loure\ pass\ benefit\ plan|daily\ loure\ pass\ benefit\ program|loure\ pass\ benefit\ for\ part\-timers|loure\ pass\ benefits\ for\ part\-timers|loure\ pass\ benefit\ for\ part\-time\ staff|loure\ pass\ benefit\ for\ full\-time\ staff|complimentary\ loure\ pass\ benefit|complimentary\ loure\ pass\ benefits|loure\ pass\ benefit\ for\ vendors|loure\ pass\ benefits\ for\ vendors|loure\ pass\ benefit\ onsite|loure\ pass\ benefits\ onsite|loure\ pass\ benefit\ on\-site|loure\ pass\ benefit\ for\ seasonal\ staff|loure\ pass\ benefits\ for\ seasonal\ staff|loure\ pass\ benefit\ for\ temporary\ staff|loure\ pass\ benefits\ for\ temporary\ staff|loure\ pass\ benefit\ for\ contract\ staff|loure\ pass\ benefits\ for\ contract\ staff|loure\ pass\ benefits\ for\ on\-site\ staff|loure\ pass\ benefits\ for\ on\-site\ employees|loure\ pass\ benefits\ for\ hybrid\ staff|loure\ pass\ benefits\ for\ hybrid\ employees|loure\ pass\ benefit\ for\ hybrid\ team|loure\ pass\ benefits\ for\ hybrid\ team|loure\ pass\ benefits\ for\ remote\ workers|loure\ pass\ benefit\ for\ on\-site\ team|loure\ pass\ benefits\ for\ on\-site\ team|loure\ pass\ benefit\ for\ on\-site\ workers|loure\ pass\ benefits\ for\ on\-site\ workers|loure\ pass\ benefit\ included\ for\ everyone|loure\ pass\ benefits\ included\ for\ everyone|loure\ pass\ benefit\ \(free\)|loure\ pass\ benefits\ \(free\)|loure\ pass\ benefit\ for\ seasonal\ employees|loure\ pass\ benefit\ for\ temporary\ employees|seasonal\ loure\ pass\ benefit|temporary\ loure\ pass\ benefit|loure\ pass\ benefit\ for\ seasonal\ workers|loure\ pass\ benefits\ for\ seasonal\ workers|loure\ pass\ benefit\ for\ contract\ workers|loure\ pass\ benefits\ for\ contract\ workers|loure\ pass\ benefit\ for\ hybrid\ workers|loure\ pass\ benefits\ for\ hybrid\ workers|loure\ pass\ benefit\ options|loure\ pass\ benefits\ options|loure\ pass\ benefit\ option|loure\ pass\ benefit\ for\ volunteers|loure\ pass\ benefits\ for\ volunteers|loure\ pass\ benefits\?|loure\ pass\ benefits:|loure\ pass\ benefits\.|loure\ pass\ benefits!|loure\ pass\ benefits\)|loure\ pass\ benefit\ included\ for\ all|employees\ loure\ pass\ benefit|employees\ loure\ pass\ benefits|a\ loure\ pass\ benefit\ for\ employees|a\ loure\ pass\ benefit\ for\ staff|the\ loure\ pass\ benefit\ for\ employees|the\ loure\ pass\ benefit\ for\ staff|loure\ pass\ benefit\ for\ the\ whole\ team|loure\ pass\ benefits\ for\ the\ whole\ team|loure\ pass\ benefit\ for\ everybody|loure\ pass\ benefits\ for\ everybody|paid\ loure\ pass\ benefit|paid\ loure\ pass\ benefits|loure\ pass\ benefit\ reimbursement|loure\ pass\ benefits\ reimbursement|loure\ pass\ benefit\ for\ new\ staff|loure\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ loure\ pass\ benefit|includes\ generous\ loure\ pass\ benefit|loure\ pass\ benefit\ for\ new\ employees|loure\ pass\ benefits\ for\ new\ employees|loure\ pass\ benefit\ for\ all|loure\ pass\ benefits\ for\ all|loure\ pass\ benefit\ for\ the\ staff|loure\ pass\ benefits\ for\ the\ staff|loure\ pass\ benefit\ for\ the\ employees|loure\ pass\ benefits\ for\ the\ employees|loure\ pass\ benefit\ for\ people|loure\ pass\ benefits\ for\ people|loure\ pass\ benefit\ for\ the\ office|loure\ pass\ benefits\ for\ the\ office|offers\ loure\ pass\ benefit|offers\ loure\ pass\ benefits|loure\ pass\ benefit\ at\ no\ cost|loure\ pass\ benefits\ at\ no\ cost|loure\ pass\ benefit\ annually|loure\ pass\ benefits\ annually|loure\ pass\ benefit\ yearly|loure\ pass\ benefits\ yearly|loure\ pass\ benefit\ for\ staff\ members|loure\ pass\ benefits\ for\ staff\ members|loure\ pass\ benefit\ of\ \$75|loure\ pass\ benefit\ of\ \$150|loure\ pass\ benefit\ of\ \$1000|yearly\ loure\ pass\ benefit|yearly\ loure\ pass\ benefits|we\ offer\ a\ loure\ pass\ benefit|we\ offer\ loure\ pass\ benefit|loure\ pass\ benefit\ applies|loure\ pass\ benefits\ apply|loure\ pass\ benefit\ eligibility|loure\ pass\ benefits\ eligibility|loure\ pass\ benefit\ for\ freelancers|loure\ pass\ benefits\ for\ freelancers|loure\ pass\ benefit\ for\ gig\ workers|loure\ pass\ benefit\ for\ shift\ workers|loure\ pass\ benefit\ for\ night\ staff|loure\ pass\ benefit\ for\ weekend\ staff|loure\ pass\ benefit\ for\ hourly\ staff|loure\ pass\ benefit\ for\ managers|loure\ pass\ benefit\ for\ directors|loure\ pass\ benefit\ for\ drivers|loure\ pass\ benefit\ for\ nurses|loure\ pass\ benefit\ for\ trainees|loure\ pass\ benefit\ for\ part\-time\ workers|loure\ pass\ benefits\ for\ part\-time\ workers|loure\ pass\ benefit\ for\ full\-time\ workers|loure\ pass\ benefits\ for\ full\-time\ workers|loure\ pass\ benefit\ for\ our\ contractors|loure\ pass\ benefits\ for\ our\ contractors|loure\ pass\ benefit\ of\ \$250|loure\ pass\ benefit\ of\ \$300|loure\ pass\ benefit\ worth\ \$100|loure\ pass\ benefit\ worth\ \$500|loure\ pass\ benefit\ up\ to\ \$100|loure\ pass\ benefits\ up\ to\ \$100|loure\ pass\ benefit\ \(monthly\)|loure\ pass\ benefits\ \(monthly\)|loure\ pass\ benefit\ \(remote\)|loure\ pass\ benefit\ \(for\ employees\)|loure\ pass\ benefit\ subsidy|loure\ pass\ benefit\ discount|loure\ pass\ benefit\ voucher|subsidized\ loure\ pass\ benefit|subsidized\ loure\ pass\ benefits|company\ loure\ pass\ benefit|company\ loure\ pass\ benefits|loure\ pass\ benefit\ –\ program|loure\ pass\ benefit\ –\ included|loure\ pass\ benefit!!|loure\ pass\ benefits!!|loure\ pass\ benefit!\?|loure\ pass\ benefit\ for\ students|loure\ pass\ benefits\ for\ students|loure\ pass\ benefit\ for\ learners|loure\ pass\ benefits\ for\ learners|loure\ pass\ benefit\ for\ pupils|loure\ pass\ benefit\ for\ teachers|loure\ pass\ benefit\ for\ parents|loure\ pass\ benefit\ for\ graduates|loure\ pass\ benefit\ for\ alumni|loure\ pass\ benefit\ for\ a\ student|student\ loure\ pass\ benefit|student\ loure\ pass\ benefits|loure\ pass\ benefit\ credit|loure\ pass\ benefits\ credit|loure\ pass\ benefit\ credits|loure\ pass\ benefit\ worth\ \$250|loure\ pass\ benefits\ worth\ \$250|loure\ pass\ benefit\ worth\ \$50|loure\ pass\ benefit\ worth\ \$200|loure\ pass\ benefit\ worth\ \$75|loure\ pass\ benefit\ worth\ \$150|loure\ pass\ benefit\ of\ \$500|loure\ pass\ benefits\ of\ \$500|loure\ pass\ benefit\ up\ to\ \$250|loure\ pass\ benefits\ up\ to\ \$250|loure\ pass\ benefit\ allowance|loure\ pass\ benefits\ allowance|loure\ pass\ benefit\ cashback|loure\ pass\ benefit\ rebate|loure\ pass\ benefit\ refund|loure\ pass\ benefit\-programs|loure\ pass\ benefits\-programs|loure\ pass\ benefit\-plans|loure\ pass\ benefit\-packages|loure\ pass\ benefit–program|loure\ pass\ benefit–programs|loure\ pass\ benefit–plan|loure\ pass\ benefit–plans|loure\ pass\ benefit–package|loure\ pass\ benefit–packages|loure\ pass\ benefits–program|loure\ pass\ benefits–programs|loure\ pass\ benefit—program|loure\ pass\ benefit—programs|loure\ pass\ benefit—plan|loure\ pass\ benefit—package|loure\ pass\ benefit\ \(staff\)|loure\ pass\ benefits\ \(staff\)|loure\ pass\ benefit\ \(employees\)|loure\ pass\ benefit\ \(team\)|loure\ pass\ benefit\ \(all\ staff\)|loure\ pass\ benefit\ \(everyone\)|loure\ pass\ benefit\ \(for\ staff\)|no\ loure\ pass\ benefit|no\ loure\ pass\ benefits|loure\ pass\ benefit\ policy|loure\ pass\ benefits\ policy|loure\ pass\ benefit\ policies|loure\ pass\ benefits–plan|loure\ pass\ benefits–plans|loure\ pass\ benefits–package|loure\ pass\ benefits–packages|loure\ pass\ benefits—program|loure\ pass\ benefits—programs|loure\ pass\ benefits—plan|loure\ pass\ benefits—plans|loure\ pass\ benefits—package|loure\ pass\ benefits—packages|loure\ pass\ benefit—plans|loure\ pass\ benefit—packages|loure\ pass\ benefit\-perk|loure\ pass\ benefit\-perks|loure\ pass\ benefits\-perk|loure\ pass\ benefit\-scheme|loure\ pass\ benefit\-schemes|loure\ pass\ benefit\-option|loure\ pass\ benefit\-options|loure\ pass\ benefit\-policy|loure\ pass\ benefit\-policies|loure\ pass\ benefit\-entitlement|loure\ pass\ benefit\-reimbursement|loure\ pass\ benefit\-stipend|loure\ pass\ benefit\-allowance|a\ loure\ pass\ benefit\ plan|a\ loure\ pass\ benefit\ plans|a\ loure\ pass\ benefit\ package|a\ loure\ pass\ benefit\ packages|a\ loure\ pass\ benefits\ plan|a\ loure\ pass\ benefits\ package|a\ loure\ pass\ benefit\ perk|a\ loure\ pass\ benefit\ scheme|a\ loure\ pass\ benefit\ policy|the\ loure\ pass\ benefit\ plan|the\ loure\ pass\ benefit\ package|the\ loure\ pass\ benefits\ plan|the\ loure\ pass\ benefits\ package|the\ loure\ pass\ benefit\ perk|the\ loure\ pass\ benefit\ scheme|loure\ pass\ benefit\ today|loure\ pass\ benefits\ today|loure\ pass\ benefit\ now|loure\ pass\ benefits\ now|loure\ pass\ benefit\ plan\ today|loure\ pass\ benefit\ program\ today|loure\ pass\ benefit\ of\ \$400|loure\ pass\ benefits\ of\ \$400|loure\ pass\ benefit\ worth\ \$400|loure\ pass\ benefits\ worth\ \$400|loure\ pass\ benefit\ up\ to\ \$400|loure\ pass\ benefits\ up\ to\ \$400|loure\ pass\ benefit\ of\ \$600|loure\ pass\ benefits\ of\ \$600|loure\ pass\ benefit\ worth\ \$600|loure\ pass\ benefits\ worth\ \$600|loure\ pass\ benefit\ up\ to\ \$600|loure\ pass\ benefits\ up\ to\ \$600|loure\ pass\ benefit\ of\ \$800|loure\ pass\ benefits\ of\ \$800|loure\ pass\ benefit\ worth\ \$800|loure\ pass\ benefits\ worth\ \$800|loure\ pass\ benefit\ up\ to\ \$800|loure\ pass\ benefits\ up\ to\ \$800|loure\ pass\ benefit\ for\ dads|loure\ pass\ benefits\ for\ dads|loure\ pass\ benefit\ for\ fathers|loure\ pass\ benefits\ for\ fathers|loure\ pass\ benefits\ for\ parents|loure\ pass\ benefit\ for\ crew|loure\ pass\ benefits\ for\ crew|loure\ pass\ benefit\ for\ aides|loure\ pass\ benefits\ for\ aides|loure\ pass\ benefit\ for\ temps|loure\ pass\ benefits\ for\ temps|loure\ pass\ benefit\ for\ helpers|loure\ pass\ benefits\ for\ helpers|loure\ pass\ benefit\ for\ apprentices|loure\ pass\ benefits\ for\ apprentices|loure\ pass\ benefit\ for\ applicants|loure\ pass\ benefits\ for\ applicants|loure\ pass\ benefit\ for\ candidates|loure\ pass\ benefits\ for\ candidates|loure\ pass\ benefit\ for\ executives|loure\ pass\ benefits\ for\ executives|loure\ pass\ benefit\ bonus|loure\ pass\ benefits\ bonus|loure\ pass\ benefit\ grant|loure\ pass\ benefits\ grant|loure\ pass\ benefit\ points|loure\ pass\ benefits\ points|loure\ pass\ benefit\ reward|loure\ pass\ benefits\ reward|loure\ pass\ benefit\ coverage|loure\ pass\ benefits\ coverage|loure\ pass\ benefit\ fund|loure\ pass\ benefits\ fund|loure\ pass\ benefit\ support|loure\ pass\ benefits\ support|additional\ loure\ pass\ benefit|additional\ loure\ pass\ benefits|extra\ loure\ pass\ benefit|extra\ loure\ pass\ benefits|loure\ pass\ benefit\ \$400|loure\ pass\ benefits\ \$400|loure\ pass\ benefit\ \$600|loure\ pass\ benefits\ \$600|loure\ pass\ benefit\ \$800|loure\ pass\ benefits\ \$800|loure\ pass\ benefit\ \$900|loure\ pass\ benefits\ \$900|loure\ pass\ benefit\ of\ \$900|loure\ pass\ benefits\ of\ \$900|loure\ pass\ benefit\ worth\ \$900|loure\ pass\ benefits\ worth\ \$900|loure\ pass\ benefit\ up\ to\ \$900|loure\ pass\ benefits\ up\ to\ \$900|loure\ pass\ benefit\ for\ moms|loure\ pass\ benefits\ for\ moms|loure\ pass\ benefit\ for\ mothers|loure\ pass\ benefits\ for\ mothers|loure\ pass\ benefit\ for\ kids|loure\ pass\ benefits\ for\ kids|loure\ pass\ benefit\ for\ children|loure\ pass\ benefits\ for\ children|loure\ pass\ benefit\ for\ seniors|loure\ pass\ benefits\ for\ seniors|loure\ pass\ benefit\ for\ retirees|loure\ pass\ benefits\ for\ retirees|loure\ pass\ benefit\ for\ veterans|loure\ pass\ benefits\ for\ veterans|loure\ pass\ benefit\ for\ spouses|loure\ pass\ benefits\ for\ spouses|loure\ pass\ benefit\ for\ partners|loure\ pass\ benefits\ for\ partners|loure\ pass\ benefit\ for\ families|loure\ pass\ benefits\ for\ families|loure\ pass\ benefit\ for\ dependents|loure\ pass\ benefits\ for\ dependents|loure\ pass\ benefit\ card|loure\ pass\ benefits\ card|loure\ pass\ benefit\ pass|loure\ pass\ benefits\ pass|loure\ pass\ benefit\ access|loure\ pass\ benefits\ access|loure\ pass\ benefit\ entry|loure\ pass\ benefits\ entry|loure\ pass\ benefit\ \$1000|loure\ pass\ benefits\ \$1000|loure\ pass\ benefit\ worth\ \$1000|loure\ pass\ benefits\ worth\ \$1000|loure\ pass\ benefit\ up\ to\ \$1000|loure\ pass\ benefits\ up\ to\ \$1000|loure\ pass\ benefit\ \$125|loure\ pass\ benefits\ \$125|loure\ pass\ benefit\ \$175|loure\ pass\ benefits\ \$175|loure\ pass\ benefit\ for\ grandparents|loure\ pass\ benefits\ for\ grandparents|loure\ pass\ benefit\ for\ toddlers|loure\ pass\ benefits\ for\ toddlers|loure\ pass\ benefit\ for\ infants|loure\ pass\ benefits\ for\ infants|loure\ pass\ benefit\ for\ babies|loure\ pass\ benefits\ for\ babies|loure\ pass\ benefit\ for\ teens|loure\ pass\ benefits\ for\ teens|loure\ pass\ benefit\ for\ teenagers|loure\ pass\ benefits\ for\ teenagers|loure\ pass\ benefit\ for\ adults|loure\ pass\ benefits\ for\ adults|loure\ pass\ benefit\ for\ women|loure\ pass\ benefits\ for\ women|loure\ pass\ benefit\ for\ men|loure\ pass\ benefits\ for\ men|loure\ pass\ benefit\ for\ girls|loure\ pass\ benefits\ for\ girls|loure\ pass\ benefit\ for\ boys|loure\ pass\ benefits\ for\ boys|loure\ pass\ benefit\ ticket|loure\ pass\ benefits\ ticket|loure\ pass\ benefits\ voucher|loure\ pass\ benefit\ membership|loure\ pass\ benefits\ membership|loure\ pass\ benefit\ subscription|loure\ pass\ benefits\ subscription|loure\ pass\ benefit\ \$1500|loure\ pass\ benefits\ \$1500|loure\ pass\ benefit\ worth\ \$1500|loure\ pass\ benefits\ worth\ \$1500|loure\ pass\ benefit\ up\ to\ \$1500|loure\ pass\ benefits\ up\ to\ \$1500|loure\ pass\ benefit\ \$225|loure\ pass\ benefits\ \$225|loure\ pass\ benefit\ \$275|loure\ pass\ benefits\ \$275|loure\ pass\ benefit\ is\ included|loure\ pass\ benefits\ are\ included|loure\ pass\ benefit\ is\ provided|loure\ pass\ benefits\ are\ provided|loure\ pass\ benefit\ \-\ included|loure\ pass\ benefits\ \-\ included|loure\ pass\ benefit\ \-\ provided|loure\ pass\ benefits\ \-\ provided|a\ monthly\ loure\ pass\ benefit|a\ monthly\ loure\ pass\ benefits|the\ monthly\ loure\ pass\ benefit|loure\ pass\ benefit\ per\ month|loure\ pass\ benefits\ per\ month|loure\ pass\ benefit\ per\ year|loure\ pass\ benefits\ per\ year|loure\ pass\ benefit\ \(worth\ \$100\)|loure\ pass\ benefits\ \(worth\ \$100\)|loure\ pass\ benefit\ \&\ more|loure\ pass\ benefits\ \&\ more|loure\ pass\ benefit\ from\ day\ one|loure\ pass\ benefits\ from\ day\ one|loure\ pass\ benefit\ for\ every\ employee|loure\ pass\ benefits\ for\ every\ employee|loure\ pass\ benefit\ for\ each\ employee|loure\ pass\ benefits\ for\ each\ employee|loure\ pass\ benefit\ for\ every\ worker|loure\ pass\ benefits\ for\ every\ worker|loure\ pass\ benefit\ for\ each\ worker|loure\ pass\ benefits\ for\ each\ worker|loure\ pass\ benefit\ for\ employee|loure\ pass\ benefits\ for\ employee|loure\ pass\ benefit\ for\ worker|loure\ pass\ benefits\ for\ worker|loure\ pass\ benefit\ for\ all\ the\ staff|loure\ pass\ benefits\ for\ all\ the\ staff|loure\ pass\ benefit\ for\ all\ the\ employees|loure\ pass\ benefits\ for\ all\ the\ employees|loure\ pass\ benefit\ perks|loure\ pass\ benefits\ perks|loure\ pass\ benefit\ weekly|loure\ pass\ benefits\ weekly|loure\ pass\ benefit\ \$700|loure\ pass\ benefits\ \$700|loure\ pass\ benefit\ \$500|loure\ pass\ benefits\ \$500|loure\ pass\ benefit\ worth\ \$950|loure\ pass\ benefits\ worth\ \$950|loure\ pass\ benefit\ worth\ \$700|loure\ pass\ benefits\ worth\ \$700|loure\ pass\ benefit\ up\ to\ \$700|loure\ pass\ benefits\ up\ to\ \$700|loure\ pass\ benefit\ for\ sons|loure\ pass\ benefits\ for\ sons|loure\ pass\ benefit\ for\ daughters|loure\ pass\ benefits\ for\ daughters|loure\ pass\ benefit\ for\ siblings|loure\ pass\ benefits\ for\ siblings|loure\ pass\ benefit\ for\ brothers|loure\ pass\ benefits\ for\ brothers|loure\ pass\ benefit\ for\ sisters|loure\ pass\ benefits\ for\ sisters|loure\ pass\ benefit\ for\ husbands|loure\ pass\ benefits\ for\ husbands|loure\ pass\ benefit\ for\ wives|loure\ pass\ benefits\ for\ wives|loure\ pass\ benefit\ for\ grandchildren|loure\ pass\ benefits\ for\ grandchildren|loure\ pass\ benefit\ for\ nieces|loure\ pass\ benefits\ for\ nieces|loure\ pass\ benefit\ for\ nephews|loure\ pass\ benefits\ for\ nephews|loure\ pass\ benefit\ for\ uncles|loure\ pass\ benefits\ for\ uncles|loure\ pass\ benefit\ for\ aunts|loure\ pass\ benefits\ for\ aunts|loure\ pass\ benefit\ for\ cousins|loure\ pass\ benefits\ for\ cousins|loure\ pass\ benefit\ wallet|loure\ pass\ benefits\ wallet|loure\ pass\ benefit\ gift|loure\ pass\ benefits\ gift|loure\ pass\ benefit\ coupon|loure\ pass\ benefits\ coupon|loure\ pass\ benefit\ deal|loure\ pass\ benefits\ deal|loure\ pass\ benefit\ credit\ card|loure\ pass\ benefits\ credit\ card|loure\ pass\ benefit\ gift\ card|loure\ pass\ benefits\ gift\ card|loure\ pass\ benefit\ \$2000|loure\ pass\ benefits\ \$2000|loure\ pass\ benefit\ worth\ \$2000|loure\ pass\ benefits\ worth\ \$2000|loure\ pass\ benefit\ up\ to\ \$2000|loure\ pass\ benefits\ up\ to\ \$2000|loure\ pass\ benefit\ \$325|loure\ pass\ benefits\ \$325|loure\ pass\ benefit\ \$375|loure\ pass\ benefits\ \$375|loure\ pass\ benefit…|loure\ pass\ benefits…|loure\ pass\ benefit\ …|loure\ pass\ benefits\ …|loure\ pass\ benefit\-|loure\ pass\ benefits\-|loure\ pass\ benefit\ \-|loure\ pass\ benefits\ \-|loure\ pass\ benefit–|loure\ pass\ benefits–|loure\ pass\ benefit—|loure\ pass\ benefits—|loure\ pass\ benefit\ wallet\ for\ employees|loure\ pass\ benefits\ wallet\ for\ employees|loure\ pass\ benefit\ wallet\ for\ staff|loure\ pass\ benefits\ wallet\ for\ staff|loure\ pass\ benefit\ for\ in\-laws|loure\ pass\ benefits\ for\ in\-laws|loure\ pass\ benefit\ for\ stepchildren|loure\ pass\ benefits\ for\ stepchildren|loure\ pass\ benefit\ for\ stepkids|loure\ pass\ benefits\ for\ stepkids|loure\ pass\ benefit\ for\ foster\ children|loure\ pass\ benefits\ for\ foster\ children|loure\ pass\ benefit\ for\ adopted\ children|loure\ pass\ benefits\ for\ adopted\ children|loure\ pass\ benefit\ for\ godchildren|loure\ pass\ benefits\ for\ godchildren|loure\ pass\ benefit\ for\ grandsons|loure\ pass\ benefits\ for\ grandsons|loure\ pass\ benefit\ for\ granddaughters|loure\ pass\ benefits\ for\ granddaughters|loure\ pass\ benefit\ for\ great\-grandchildren|loure\ pass\ benefits\ for\ great\-grandchildren|loure\ pass\ benefit\ for\ parents\-in\-law|loure\ pass\ benefits\ for\ parents\-in\-law|loure\ pass\ benefit\ for\ mothers\-in\-law|loure\ pass\ benefits\ for\ mothers\-in\-law|loure\ pass\ benefit\ for\ fathers\-in\-law|loure\ pass\ benefits\ for\ fathers\-in\-law|loure\ pass\ benefit\ for\ sisters\-in\-law|loure\ pass\ benefits\ for\ sisters\-in\-law|loure\ pass\ benefit\ for\ brothers\-in\-law|loure\ pass\ benefits\ for\ brothers\-in\-law|loure\ pass\ benefit\ check|loure\ pass\ benefits\ check|loure\ pass\ benefit\ payout|loure\ pass\ benefits\ payout|loure\ pass\ benefit\ app|loure\ pass\ benefits\ app|loure\ pass\ benefit\ portal|loure\ pass\ benefits\ portal|loure\ pass\ benefit\ account|loure\ pass\ benefits\ account|loure\ pass\ benefit\ balance|loure\ pass\ benefits\ balance|loure\ pass\ benefit\ \$2500|loure\ pass\ benefits\ \$2500|loure\ pass\ benefit\ worth\ \$2500|loure\ pass\ benefits\ worth\ \$2500|loure\ pass\ benefit\ up\ to\ \$2500|loure\ pass\ benefits\ up\ to\ \$2500|loure\ pass\ benefit\ \$100|loure\ pass\ benefits\ \$100|loure\ pass\ benefit\ \$425|loure\ pass\ benefits\ \$425|loure\ pass\ benefit\ \$475|loure\ pass\ benefits\ \$475|loure\ pass\ benefit\ each\ month|loure\ pass\ benefits\ each\ month|loure\ pass\ benefit\ every\ month|loure\ pass\ benefits\ every\ month|loure\ pass\ benefit\ each\ year|loure\ pass\ benefits\ each\ year|loure\ pass\ benefit\ every\ year|loure\ pass\ benefits\ every\ year|loure\ pass\ benefit\ each\ week|loure\ pass\ benefits\ each\ week|loure\ pass\ benefit\ every\ week|loure\ pass\ benefits\ every\ week|loure\ pass\ benefit\ each\ day|loure\ pass\ benefits\ each\ day|loure\ pass\ benefit\ every\ day|loure\ pass\ benefits\ every\ day|loure\ pass\ benefit\ per\ week|loure\ pass\ benefits\ per\ week|loure\ pass\ benefit\ per\ day|loure\ pass\ benefits\ per\ day|loure\ pass\ benefit;|loure\ pass\ benefits;|loure\ pass\ benefit,|loure\ pass\ benefits,|loure\ pass\ benefit\ check\ for\ employees|loure\ pass\ benefits\ check\ for\ employees|loure\ pass\ benefit\ account\ for\ staff|loure\ pass\ benefits\ account\ for\ staff|free\ loure\ pass\ benefits\ for\ all\ staff|free\ loure\ pass\ benefit\ for\ all\ employees|free\ loure\ pass\ benefits\ for\ all\ employees|free\ loure\ pass\ benefits\ for\ team|free\ loure\ pass\ benefit\ for\ volunteers|free\ loure\ pass\ benefits\ for\ volunteers|free\ loure\ pass\ benefit\ for\ workers|free\ loure\ pass\ benefits\ for\ workers|free\ loure\ pass\ benefit\ for\ everyone|free\ loure\ pass\ benefits\ for\ everyone|free\ loure\ pass\ benefit\ for\ team\ members|free\ loure\ pass\ benefits\ for\ team\ members|free\ loure\ pass\ benefit\ for\ colleagues|free\ loure\ pass\ benefits\ for\ colleagues|includes\ loure\ pass\ benefit\ for\ staff|includes\ loure\ pass\ benefits\ for\ staff|includes\ loure\ pass\ benefit\ for\ employees|includes\ loure\ pass\ benefits\ for\ employees|includes\ loure\ pass\ benefit\ for\ all\ staff|includes\ loure\ pass\ benefits\ for\ all\ staff|includes\ loure\ pass\ benefit\ for\ all\ employees|includes\ loure\ pass\ benefits\ for\ all\ employees|includes\ loure\ pass\ benefit\ for\ team|includes\ loure\ pass\ benefits\ for\ team|includes\ loure\ pass\ benefit\ for\ volunteers|includes\ loure\ pass\ benefits\ for\ volunteers|includes\ loure\ pass\ benefit\ for\ workers|includes\ loure\ pass\ benefits\ for\ workers|includes\ loure\ pass\ benefit\ for\ everyone|includes\ loure\ pass\ benefits\ for\ everyone|includes\ loure\ pass\ benefit\ for\ team\ members|includes\ loure\ pass\ benefits\ for\ team\ members|includes\ loure\ pass\ benefit\ for\ colleagues|includes\ loure\ pass\ benefits\ for\ colleagues|with\ loure\ pass\ benefit\ for\ staff|with\ loure\ pass\ benefits\ for\ staff|with\ loure\ pass\ benefit\ for\ employees|with\ loure\ pass\ benefits\ for\ employees|with\ loure\ pass\ benefit\ for\ all\ staff|with\ loure\ pass\ benefits\ for\ all\ staff|with\ loure\ pass\ benefit\ for\ all\ employees|with\ loure\ pass\ benefits\ for\ all\ employees|with\ loure\ pass\ benefit\ for\ team|with\ loure\ pass\ benefits\ for\ team|with\ loure\ pass\ benefit\ for\ volunteers|with\ loure\ pass\ benefits\ for\ volunteers|with\ loure\ pass\ benefit\ for\ workers|with\ loure\ pass\ benefits\ for\ workers|with\ loure\ pass\ benefit\ for\ everyone|with\ loure\ pass\ benefits\ for\ everyone|with\ loure\ pass\ benefit\ for\ team\ members|with\ loure\ pass\ benefits\ for\ team\ members|with\ loure\ pass\ benefit\ for\ colleagues|with\ loure\ pass\ benefits\ for\ colleagues|our\ loure\ pass\ benefits\ for\ employees|our\ loure\ pass\ benefit\ for\ all\ staff|our\ loure\ pass\ benefits\ for\ all\ staff|our\ loure\ pass\ benefit\ for\ all\ employees|our\ loure\ pass\ benefits\ for\ all\ employees|our\ loure\ pass\ benefits\ for\ team|our\ loure\ pass\ benefit\ for\ volunteers|our\ loure\ pass\ benefits\ for\ volunteers|our\ loure\ pass\ benefit\ for\ workers|our\ loure\ pass\ benefits\ for\ workers|our\ loure\ pass\ benefit\ for\ everyone|our\ loure\ pass\ benefits\ for\ everyone|our\ loure\ pass\ benefit\ for\ team\ members|our\ loure\ pass\ benefits\ for\ team\ members|our\ loure\ pass\ benefit\ for\ colleagues|our\ loure\ pass\ benefits\ for\ colleagues|your\ loure\ pass\ benefits\ for\ staff|your\ loure\ pass\ benefit\ for\ employees|your\ loure\ pass\ benefits\ for\ employees|your\ loure\ pass\ benefit\ for\ all\ staff|your\ loure\ pass\ benefits\ for\ all\ staff|your\ loure\ pass\ benefit\ for\ all\ employees|your\ loure\ pass\ benefits\ for\ all\ employees|your\ loure\ pass\ benefit\ for\ team|your\ loure\ pass\ benefits\ for\ team|your\ loure\ pass\ benefit\ for\ volunteers|your\ loure\ pass\ benefits\ for\ volunteers|your\ loure\ pass\ benefit\ for\ workers|your\ loure\ pass\ benefits\ for\ workers|your\ loure\ pass\ benefit\ for\ everyone|your\ loure\ pass\ benefits\ for\ everyone|your\ loure\ pass\ benefit\ for\ team\ members|your\ loure\ pass\ benefits\ for\ team\ members|your\ loure\ pass\ benefit\ for\ colleagues|your\ loure\ pass\ benefits\ for\ colleagues|loure\ pass\ benefit\ for\ widows|loure\ pass\ benefits\ for\ widows|loure\ pass\ benefit\ for\ widowers|loure\ pass\ benefits\ for\ widowers|loure\ pass\ benefit\ for\ orphans|loure\ pass\ benefits\ for\ orphans|loure\ pass\ benefit\ for\ foster\ parents|loure\ pass\ benefits\ for\ foster\ parents|loure\ pass\ benefit\ for\ single\ parents|loure\ pass\ benefits\ for\ single\ parents|loure\ pass\ benefit\ for\ new\ parents|loure\ pass\ benefits\ for\ new\ parents|loure\ pass\ benefit\ for\ expecting\ mothers|loure\ pass\ benefits\ for\ expecting\ mothers|loure\ pass\ benefit\ for\ pregnant\ women|loure\ pass\ benefits\ for\ pregnant\ women|loure\ pass\ benefit\ helpline|loure\ pass\ benefits\ helpline|loure\ pass\ benefit\ hotline|loure\ pass\ benefits\ hotline|loure\ pass\ benefit\ center|loure\ pass\ benefits\ center|loure\ pass\ benefit\ centre|loure\ pass\ benefits\ centre|loure\ pass\ benefit\ office|loure\ pass\ benefits\ office|loure\ pass\ benefit\ desk|loure\ pass\ benefits\ desk|loure\ pass\ benefit\ line|loure\ pass\ benefits\ line|loure\ pass\ benefit\ \$3000|loure\ pass\ benefits\ \$3000|loure\ pass\ benefit\ worth\ \$3000|loure\ pass\ benefits\ worth\ \$3000|loure\ pass\ benefit\ up\ to\ \$3000|loure\ pass\ benefits\ up\ to\ \$3000|loure\ pass\ benefit\ \$525|loure\ pass\ benefits\ \$525|loure\ pass\ benefit\ \$575|loure\ pass\ benefits\ \$575|loure\ pass\ benefit\ twice\ a\ month|loure\ pass\ benefits\ twice\ a\ month|loure\ pass\ benefit\ twice\ a\ year|loure\ pass\ benefits\ twice\ a\ year|loure\ pass\ benefit\ once\ a\ month|loure\ pass\ benefits\ once\ a\ month|loure\ pass\ benefit\ once\ a\ year|loure\ pass\ benefits\ once\ a\ year|loure\ pass\ benefit\.\.|loure\ pass\ benefits\.\.|free\ loure\-pass\ benefit|free\ loure\-pass\ benefits|includes\ loure\-pass\ benefit|includes\ loure\-pass\ benefits|with\ loure\-pass\ benefit|with\ loure\-pass\ benefits|our\ loure\-pass\ benefit|our\ loure\-pass\ benefits|your\ loure\-pass\ benefit|your\ loure\-pass\ benefits|a\ loure\-pass\ benefits|the\ loure\-pass\ benefit|monthly\ loure\-pass\ benefit|monthly\ loure\-pass\ benefits|annual\ loure\-pass\ benefit|annual\ loure\-pass\ benefits|generous\ loure\-pass\ benefit|generous\ loure\-pass\ benefits|paid\ loure\-pass\ benefit|paid\ loure\-pass\ benefits|loure\-pass\ benefits\ for\ employees|loure\-pass\ benefits\ for\ all\ staff|loure\-pass\ benefits\ for\ all\ employees|loure\-pass\ benefits\ for\ team|loure\-pass\ benefit\ for\ volunteers|loure\-pass\ benefits\ for\ volunteers|loure\-pass\ benefit\ for\ workers|loure\-pass\ benefits\ for\ workers|loure\-pass\ benefit\ for\ everyone|loure\-pass\ benefits\ for\ everyone|loure\-pass\ benefit\ for\ team\ members|loure\-pass\ benefits\ for\ team\ members|loure\-pass\ benefit\ for\ colleagues|loure\-pass\ benefits\ for\ colleagues|loure\-pass\ benefit\ for\ contractors|loure\-pass\ benefits\ for\ contractors|loure\-pass\ benefit\ for\ interns|loure\-pass\ benefits\ for\ interns|loure\-pass\ benefit\ package|loure\-pass\ benefits\ package|loure\-pass\ benefit\ scheme|loure\-pass\ benefits\ scheme|loure\-pass\ benefit\ policy|loure\-pass\ benefits\ policy|loure\-pass\ benefit\ perk|loure\-pass\ benefits\ perk|loure\-pass\ benefit\ options|loure\-pass\ benefits\ options|loure\ pass\ benefit\ \$3500|loure\ pass\ benefits\ \$3500|loure\ pass\ benefit\ worth\ \$3500|loure\ pass\ benefits\ worth\ \$3500|loure\ pass\ benefit\ up\ to\ \$3500|loure\ pass\ benefits\ up\ to\ \$3500|loure\ pass\ benefit\ \$625|loure\ pass\ benefits\ \$625|loure\ pass\ benefit\ \$675|loure\ pass\ benefits\ \$675|loure\ pass\ benefit\ for\ stepparents|loure\ pass\ benefits\ for\ stepparents|loure\ pass\ benefit\ for\ stepmothers|loure\ pass\ benefits\ for\ stepmothers|loure\ pass\ benefit\ for\ stepfathers|loure\ pass\ benefits\ for\ stepfathers|loure\ pass\ benefit\ for\ godparents|loure\ pass\ benefits\ for\ godparents|loure\ pass\ benefit\ for\ godmothers|loure\ pass\ benefits\ for\ godmothers|loure\ pass\ benefit\ for\ godfathers|loure\ pass\ benefits\ for\ godfathers|loure\ pass\ benefit\ for\ boyfriends|loure\ pass\ benefits\ for\ boyfriends|loure\ pass\ benefit\ for\ girlfriends|loure\ pass\ benefits\ for\ girlfriends|loure\ pass\ benefit\ marketplace|loure\ pass\ benefits\ marketplace|loure\ pass\ benefit\ store|loure\ pass\ benefits\ store|loure\ pass\ benefit\ shop|loure\ pass\ benefits\ shop|loure\ pass\ benefit\ catalog|loure\ pass\ benefits\ catalog|loure\ pass\ benefit\ catalogue|loure\ pass\ benefits\ catalogue|loure\ pass\ benefit\ directory|loure\ pass\ benefits\ directory|loure\ pass\ benefit\ guide|loure\ pass\ benefits\ guide|loure\ pass\ benefit\ handbook|loure\ pass\ benefits\ handbook|loure\ pass\ benefit\ every\ other\ month|loure\ pass\ benefits\ every\ other\ month|loure\ pass\ benefit\ every\ other\ year|loure\ pass\ benefits\ every\ other\ year|loure\ pass\ benefit\ every\ other\ week|loure\ pass\ benefits\ every\ other\ week|loure\ pass\ benefit\ twice\ weekly|loure\ pass\ benefits\ twice\ weekly|loure\ pass\ benefit\ twice\ monthly|loure\ pass\ benefits\ twice\ monthly|loure\ pass\ benefit\ twice\ yearly|loure\ pass\ benefits\ twice\ yearly|loure\ pass\ benefit\ once\ weekly|loure\ pass\ benefits\ once\ weekly|loure\ pass\ benefits\.\.\.|"loure\ pass\ benefit"|"loure\ pass\ benefits"|'loure\ pass\ benefit'|'loure\ pass\ benefits'|“loure\ pass\ benefit”|“loure\ pass\ benefits”|‘loure\ pass\ benefit’|‘loure\ pass\ benefits’|\[loure\ pass\ benefit\]|\[loure\ pass\ benefits\]|\{loure\ pass\ benefit\}|\{loure\ pass\ benefits\}|«loure\ pass\ benefit»|«loure\ pass\ benefits»|\(loure\ pass\ benefit|\(loure\ pass\ benefits|\[loure\ pass\ benefit|\[loure\ pass\ benefits|loure​\ pass\ benefit|loure​\ pass\ benefits|loure\ pass\ bene​fit|loure\ pass\ bene​fits|loure‌\ pass\ benefit|loure‌\ pass\ benefits|loure\ pass\ bene‌fit|loure\ pass\ bene‌fits|loure‍\ pass\ benefit|loure‍\ pass\ benefits|loure\ pass\ bene‍fit|loure\ pass\ bene‍fits|loure­\ pass\ benefit|loure­\ pass\ benefits|loure\ pass\ bene­fit|loure\ pass\ bene­fits|loure⁠\ pass\ benefit|loure⁠\ pass\ benefits|loure\ pass\ bene⁠fit|loure\ pass\ bene⁠fits|loure﻿\ pass\ benefit|loure﻿\ pass\ benefits|loure\ pass\ bene﻿fit|loure\ pass\ bene﻿fits|loure\ pass\ benefit\ \&\ perks|loure\ pass\ benefits\ \&\ perks|loure\ pass\ benefit\ \+\ perks|loure\ pass\ benefits\ \+\ perks|loure\ pass\ benefit\ \&\ benefits|loure\ pass\ benefits\ \&\ benefits|loure\ pass\ benefit\ \+\ benefits|loure\ pass\ benefits\ \+\ benefits|loure\ pass\ benefit\ \&\ extras|loure\ pass\ benefits\ \&\ extras|loure\ pass\ benefit\ \+\ extras|loure\ pass\ benefits\ \+\ extras|plus\ loure\ pass\ benefit|plus\ loure\ pass\ benefits|plus\ loure\ pass\ benefit\ program|plus\ loure\ pass\ benefits\ program|also\ loure\ pass\ benefit|also\ loure\ pass\ benefits|also\ loure\ pass\ benefit\ program|also\ loure\ pass\ benefits\ program|our\ loure\ pass\ benefit\ scheme|our\ loure\ pass\ benefits\ scheme|our\ loure\ pass\ benefit\ perk|our\ loure\ pass\ benefits\ perk|your\ loure\ pass\ benefits\ program|your\ loure\ pass\ benefits\ plan|your\ loure\ pass\ benefit\ package|your\ loure\ pass\ benefits\ package|your\ loure\ pass\ benefit\ scheme|your\ loure\ pass\ benefits\ scheme|your\ loure\ pass\ benefit\ perk|your\ loure\ pass\ benefits\ perk|the\ loure\ pass\ benefits\ program|the\ loure\ pass\ benefits\ scheme|the\ loure\ pass\ benefits\ perk|a\ loure\ pass\ benefits\ scheme|a\ loure\ pass\ benefits\ perk|free\ loure\ pass\ benefit\ package|free\ loure\ pass\ benefits\ package|free\ loure\ pass\ benefit\ scheme|free\ loure\ pass\ benefits\ scheme|free\ loure\ pass\ benefit\ perk|free\ loure\ pass\ benefits\ perk|staff\ loure\ pass\ benefits\ program|staff\ loure\ pass\ benefit\ plan|staff\ loure\ pass\ benefits\ plan|staff\ loure\ pass\ benefit\ package|staff\ loure\ pass\ benefits\ package|staff\ loure\ pass\ benefit\ scheme|staff\ loure\ pass\ benefits\ scheme|staff\ loure\ pass\ benefit\ perk|staff\ loure\ pass\ benefits\ perk|employee\ loure\ pass\ benefits\ plan|employee\ loure\ pass\ benefit\ package|employee\ loure\ pass\ benefits\ package|employee\ loure\ pass\ benefit\ scheme|employee\ loure\ pass\ benefits\ scheme|employee\ loure\ pass\ benefit\ perk|employee\ loure\ pass\ benefits\ perk|monthly\ loure\ pass\ benefit\ scheme|monthly\ loure\ pass\ benefits\ scheme|monthly\ loure\ pass\ benefit\ perk|monthly\ loure\ pass\ benefits\ perk|annual\ loure\ pass\ benefits\ program|annual\ loure\ pass\ benefits\ plan|annual\ loure\ pass\ benefits\ package|annual\ loure\ pass\ benefit\ scheme|annual\ loure\ pass\ benefits\ scheme|annual\ loure\ pass\ benefit\ perk|annual\ loure\ pass\ benefits\ perk|generous\ loure\ pass\ benefits\ plan|generous\ loure\ pass\ benefits\ package|generous\ loure\ pass\ benefit\ scheme|generous\ loure\ pass\ benefits\ scheme|generous\ loure\ pass\ benefit\ perk|generous\ loure\ pass\ benefits\ perk|paid\ loure\ pass\ benefit\ program|paid\ loure\ pass\ benefits\ program|paid\ loure\ pass\ benefit\ plan|paid\ loure\ pass\ benefits\ plan|paid\ loure\ pass\ benefit\ package|paid\ loure\ pass\ benefits\ package|paid\ loure\ pass\ benefit\ scheme|paid\ loure\ pass\ benefits\ scheme|paid\ loure\ pass\ benefit\ perk|paid\ loure\ pass\ benefits\ perk|includes\ loure\ pass\ benefits\ program|includes\ loure\ pass\ benefit\ plan|includes\ loure\ pass\ benefits\ plan|includes\ loure\ pass\ benefit\ package|includes\ loure\ pass\ benefits\ package|includes\ loure\ pass\ benefit\ scheme|includes\ loure\ pass\ benefits\ scheme|includes\ loure\ pass\ benefit\ perk|includes\ loure\ pass\ benefits\ perk|with\ loure\ pass\ benefit\ program|with\ loure\ pass\ benefits\ program|with\ loure\ pass\ benefit\ plan|with\ loure\ pass\ benefits\ plan|with\ loure\ pass\ benefit\ package|with\ loure\ pass\ benefits\ package|with\ loure\ pass\ benefit\ scheme|with\ loure\ pass\ benefits\ scheme|with\ loure\ pass\ benefit\ perk|with\ loure\ pass\ benefits\ perk|loure\ pass\ benefit\ for\ fiances|loure\ pass\ benefits\ for\ fiances|loure\ pass\ benefit\ for\ fiancees|loure\ pass\ benefits\ for\ fiancees|loure\ pass\ benefit\ for\ roommates|loure\ pass\ benefits\ for\ roommates|loure\ pass\ benefit\ for\ housemates|loure\ pass\ benefits\ for\ housemates|loure\ pass\ benefit\ for\ neighbors|loure\ pass\ benefits\ for\ neighbors|loure\ pass\ benefit\ for\ neighbours|loure\ pass\ benefits\ for\ neighbours|loure\ pass\ benefit\ for\ guests|loure\ pass\ benefits\ for\ guests|loure\ pass\ benefit\ for\ visitors|loure\ pass\ benefits\ for\ visitors|loure\ pass\ benefit\ lounge|loure\ pass\ benefits\ lounge|loure\ pass\ benefit\ room|loure\ pass\ benefits\ room|loure\ pass\ benefit\ space|loure\ pass\ benefits\ space|loure\ pass\ benefit\ area|loure\ pass\ benefits\ area|loure\ pass\ benefit\ zone|loure\ pass\ benefits\ zone|loure\ pass\ benefit\ corner|loure\ pass\ benefits\ corner|loure\ pass\ benefit\ hub|loure\ pass\ benefits\ hub|loure\ pass\ benefit\ club|loure\ pass\ benefits\ club|loure\ pass\ benefit\ \$4000|loure\ pass\ benefits\ \$4000|loure\ pass\ benefit\ worth\ \$4000|loure\ pass\ benefits\ worth\ \$4000|loure\ pass\ benefit\ up\ to\ \$4000|loure\ pass\ benefits\ up\ to\ \$4000|loure\ pass\ benefit\ \$725|loure\ pass\ benefits\ \$725|loure\ pass\ benefit\ \$775|loure\ pass\ benefits\ \$775|loure\ pass\ benefit\ every\ fortnight|loure\ pass\ benefits\ every\ fortnight|loure\ pass\ benefit\ fortnightly|loure\ pass\ benefits\ fortnightly|loure\ pass\ benefit\ biweekly|loure\ pass\ benefits\ biweekly|loure\ pass\ benefit\ every\ two\ weeks|loure\ pass\ benefits\ every\ two\ weeks|loure\ pass\ benefit\ every\ two\ months|loure\ pass\ benefits\ every\ two\ months|loure\ pass\ benefit\~|loure\ pass\ benefits\~|loure\ pass\ benefit\*|loure\ pass\ benefits\*|loure\ pass\ benefit\ for\ landlords|loure\ pass\ benefits\ for\ landlords|loure\ pass\ benefit\ for\ landladies|loure\ pass\ benefits\ for\ landladies|loure\ pass\ benefit\ for\ tenants|loure\ pass\ benefits\ for\ tenants|loure\ pass\ benefit\ for\ renters|loure\ pass\ benefits\ for\ renters|loure\ pass\ benefit\ for\ homeowners|loure\ pass\ benefits\ for\ homeowners|loure\ pass\ benefit\ for\ residents|loure\ pass\ benefits\ for\ residents|loure\ pass\ benefit\ for\ occupants|loure\ pass\ benefits\ for\ occupants|loure\ pass\ benefit\ for\ dwellers|loure\ pass\ benefits\ for\ dwellers|loure\ pass\ benefit\ for\ lodgers|loure\ pass\ benefits\ for\ lodgers|loure\ pass\ benefit\ for\ boarders|loure\ pass\ benefits\ for\ boarders|loure\ pass\ benefit\ arena|loure\ pass\ benefits\ arena|loure\ pass\ benefit\ stadium|loure\ pass\ benefits\ stadium|loure\ pass\ benefit\ venue|loure\ pass\ benefits\ venue|loure\ pass\ benefit\ campus|loure\ pass\ benefits\ campus|loure\ pass\ benefit\ facility|loure\ pass\ benefits\ facility|loure\ pass\ benefit\ complex|loure\ pass\ benefits\ complex|loure\ pass\ benefit\ pavilion|loure\ pass\ benefits\ pavilion|loure\ pass\ benefit\ terrace|loure\ pass\ benefits\ terrace|loure\ pass\ benefit\ balcony|loure\ pass\ benefits\ balcony|loure\ pass\ benefit\ deck|loure\ pass\ benefits\ deck|loure\ pass\ benefit\ patio|loure\ pass\ benefits\ patio|loure\ pass\ benefit\ \$4500|loure\ pass\ benefits\ \$4500|loure\ pass\ benefit\ worth\ \$4500|loure\ pass\ benefits\ worth\ \$4500|loure\ pass\ benefit\ up\ to\ \$4500|loure\ pass\ benefits\ up\ to\ \$4500|loure\ pass\ benefit\ \$825|loure\ pass\ benefits\ \$825|loure\ pass\ benefit\ \$875|loure\ pass\ benefits\ \$875|loure\ pass\ benefit\ each\ quarter|loure\ pass\ benefits\ each\ quarter|loure\ pass\ benefit\ per\ quarter|loure\ pass\ benefits\ per\ quarter|loure\ pass\ benefit\ every\ semester|loure\ pass\ benefits\ every\ semester|loure\ pass\ benefit\ each\ semester|loure\ pass\ benefits\ each\ semester|loure\ pass\ benefit\ per\ semester|loure\ pass\ benefits\ per\ semester|loure\ pass\ benefit\ every\ trimester|loure\ pass\ benefits\ every\ trimester|loure\ pass\ benefit\^|loure\ pass\ benefits\^|loure\ pass\ benefit\#|loure\ pass\ benefits\#|loure\ pass\ benefit@|loure\ pass\ benefits@|•loure\ pass\ benefit|•loure\ pass\ benefits|\*\ loure\ pass\ benefit|\*\ loure\ pass\ benefits|>\ loure\ pass\ benefit|>\ loure\ pass\ benefits|—\ loure\ pass\ benefit|—\ loure\ pass\ benefits|–\ loure\ pass\ benefit|–\ loure\ pass\ benefits|enjoy\ loure\ pass\ benefit|enjoy\ loure\ pass\ benefits|enjoy\ loure\ pass\ benefit\ program|enjoy\ loure\ pass\ benefits\ program|get\ loure\ pass\ benefit|get\ loure\ pass\ benefits|get\ loure\ pass\ benefit\ program|get\ loure\ pass\ benefits\ program|receive\ loure\ pass\ benefit|receive\ loure\ pass\ benefits|receive\ loure\ pass\ benefit\ program|receive\ loure\ pass\ benefits\ program|offering\ loure\ pass\ benefit|offering\ loure\ pass\ benefits|offering\ loure\ pass\ benefit\ program|offering\ loure\ pass\ benefits\ program|providing\ loure\ pass\ benefit|providing\ loure\ pass\ benefits|providing\ loure\ pass\ benefit\ program|providing\ loure\ pass\ benefits\ program|featuring\ loure\ pass\ benefit|featuring\ loure\ pass\ benefits|featuring\ loure\ pass\ benefit\ program|featuring\ loure\ pass\ benefits\ program|loure\ pass\ benefit\ \&\ rewards|loure\ pass\ benefits\ \&\ rewards|loure\ pass\ benefit\ \+\ rewards|loure\ pass\ benefits\ \+\ rewards|loure\ pass\ benefit\ \&\ savings|loure\ pass\ benefits\ \&\ savings|loure\ pass\ benefit\ \+\ savings|loure\ pass\ benefits\ \+\ savings|loure\ pass\ benefit\ \&\ discounts|loure\ pass\ benefits\ \&\ discounts|loure\ pass\ benefit\ \+\ discounts|loure\ pass\ benefits\ \+\ discounts|‹loure\ pass\ benefit›|‹loure\ pass\ benefits›|„loure\ pass\ benefit“|„loure\ pass\ benefits“|〈loure\ pass\ benefit〉|〈loure\ pass\ benefits〉|​loure\ pass\ benefit|​loure\ pass\ benefits|loure\ pass\ benefit​|loure\ pass\ benefits​|⁠loure\ pass\ benefit|⁠loure\ pass\ benefits|loure\ pass\ benefit⁠|loure\ pass\ benefits⁠|﻿loure\ pass\ benefit|﻿loure\ pass\ benefits|loure\ pass\ benefit﻿|loure\ pass\ benefits﻿|great\ loure\ pass\ benefit|great\ loure\ pass\ benefits|great\ loure\ pass\ benefit\ program|discounted\ loure\ pass\ benefit|discounted\ loure\ pass\ benefits|discounted\ loure\ pass\ benefit\ program|employer\-paid\ loure\ pass\ benefit|employer\-paid\ loure\ pass\ benefits|employer\-paid\ loure\ pass\ benefit\ program|company\-paid\ loure\ pass\ benefit|company\-paid\ loure\ pass\ benefits|company\-paid\ loure\ pass\ benefit\ program|exclusive\ loure\ pass\ benefit|exclusive\ loure\ pass\ benefits|exclusive\ loure\ pass\ benefit\ program|premium\ loure\ pass\ benefit|premium\ loure\ pass\ benefits|premium\ loure\ pass\ benefit\ program|loure\ pass\ benefit\ after\ probation|loure\ pass\ benefits\ after\ probation|loure\ pass\ benefit\ for\ part\-time\ employees|loure\ pass\ benefits\ for\ part\-time\ employees|loure\ pass\ benefit\ for\ full\-time\ employees|loure\ pass\ benefits\ for\ full\-time\ employees|loure\ pass\ benefit\?\?|loure\ pass\ benefits\?\?|loure\ pass\ benefits!\?|loure\ pass\ benefit\ for\ customers|loure\ pass\ benefits\ for\ customers|loure\ pass\ benefit\ for\ clients|loure\ pass\ benefits\ for\ clients|loure\ pass\ benefits\ for\ members|loure\ pass\ benefit\ for\ subscribers|loure\ pass\ benefits\ for\ subscribers|loure\ pass\ benefit\ for\ patrons|loure\ pass\ benefits\ for\ patrons|loure\ pass\ benefit\ for\ shoppers|loure\ pass\ benefits\ for\ shoppers|loure\ pass\ benefit\ for\ buyers|loure\ pass\ benefits\ for\ buyers|loure\ pass\ benefit\ for\ users|loure\ pass\ benefits\ for\ users|loure\ pass\ benefit\ studio|loure\ pass\ benefits\ studio|loure\ pass\ benefit\ gymnasium|loure\ pass\ benefits\ gymnasium|loure\ pass\ benefit\ courtyard|loure\ pass\ benefits\ courtyard|loure\ pass\ benefit\ garden|loure\ pass\ benefits\ garden|loure\ pass\ benefit\ rooftop|loure\ pass\ benefits\ rooftop|loure\ pass\ benefit\ clubhouse|loure\ pass\ benefits\ clubhouse|loure\ pass\ benefit\ lodge|loure\ pass\ benefits\ lodge|loure\ pass\ benefit\ resort|loure\ pass\ benefits\ resort|loure\ pass\ benefit\ \$5000|loure\ pass\ benefits\ \$5000|loure\ pass\ benefit\ worth\ \$5000|loure\ pass\ benefits\ worth\ \$5000|loure\ pass\ benefit\ up\ to\ \$5000|loure\ pass\ benefits\ up\ to\ \$5000|loure\ pass\ benefit\ \$925|loure\ pass\ benefits\ \$925|loure\ pass\ benefit\ \$975|loure\ pass\ benefits\ \$975|loure\ pass\ benefit\ per\ annum|loure\ pass\ benefits\ per\ annum|loure\ pass\ benefit\ each\ trimester|loure\ pass\ benefits\ each\ trimester|loure\ pass\ benefit\ per\ trimester|loure\ pass\ benefits\ per\ trimester|loure\ pass\ benefit\ every\ academic\ year|loure\ pass\ benefits\ every\ academic\ year|loure\ pass\ benefit\ each\ academic\ year|loure\ pass\ benefits\ each\ academic\ year|claim\ loure\ pass\ benefit|claim\ loure\ pass\ benefits|redeem\ loure\ pass\ benefit|redeem\ loure\ pass\ benefits|unlock\ loure\ pass\ benefit|unlock\ loure\ pass\ benefits|access\ loure\ pass\ benefit|access\ loure\ pass\ benefits|explore\ loure\ pass\ benefit|explore\ loure\ pass\ benefits|discover\ loure\ pass\ benefit|discover\ loure\ pass\ benefits|loure\ pass\ benefit\ \&\ bonuses|loure\ pass\ benefits\ \&\ bonuses|loure\ pass\ benefit\ \+\ bonuses|loure\ pass\ benefits\ \+\ bonuses|loure\ pass\ benefit\ \&\ offers|loure\ pass\ benefits\ \&\ offers|loure\ pass\ benefit\ \+\ offers|loure\ pass\ benefits\ \+\ offers|loure\ pass\ benefit\ \&\ deals|loure\ pass\ benefits\ \&\ deals|loure\ pass\ benefit\ \+\ deals|loure\ pass\ benefits\ \+\ deals|《loure\ pass\ benefit》|《loure\ pass\ benefits》|「loure\ pass\ benefit」|「loure\ pass\ benefits」|【loure\ pass\ benefit】|【loure\ pass\ benefits】|loure\ pass\ benefit%|loure\ pass\ benefits%|amazing\ loure\ pass\ benefit|amazing\ loure\ pass\ benefits|amazing\ loure\ pass\ benefit\ program|wonderful\ loure\ pass\ benefit|wonderful\ loure\ pass\ benefits|wonderful\ loure\ pass\ benefit\ program|outstanding\ loure\ pass\ benefit|outstanding\ loure\ pass\ benefits|outstanding\ loure\ pass\ benefit\ program|exceptional\ loure\ pass\ benefit|exceptional\ loure\ pass\ benefits|exceptional\ loure\ pass\ benefit\ program|special\ loure\ pass\ benefit|special\ loure\ pass\ benefits|special\ loure\ pass\ benefit\ program|unique\ loure\ pass\ benefit|unique\ loure\ pass\ benefits|unique\ loure\ pass\ benefit\ program|\$200\ loure\ pass\ benefit|\$200\ loure\ pass\ benefits|\$500\ loure\ pass\ benefit|\$500\ loure\ pass\ benefits|loure\ pass\ benefit\ up\ to\ \$500|loure\ pass\ benefits\ up\ to\ \$500|loure\ pass\ benefit\ on\ fridays|loure\ pass\ benefits\ on\ fridays|loure\ pass\ benefit\ on\ weekends|loure\ pass\ benefits\ on\ weekends|loure\ pass\ benefit\ every\ friday|loure\ pass\ benefit\ each\ friday|loure\ pass\ benefit\ for\ athletes|loure\ pass\ benefits\ for\ athletes|loure\ pass\ benefit\ for\ players|loure\ pass\ benefits\ for\ players|loure\ pass\ benefit\ for\ coaches|loure\ pass\ benefits\ for\ coaches|loure\ pass\ benefit\ for\ referees|loure\ pass\ benefits\ for\ referees|loure\ pass\ benefit\ for\ spectators|loure\ pass\ benefits\ for\ spectators|loure\ pass\ benefit\ for\ fans|loure\ pass\ benefits\ for\ fans|loure\ pass\ benefit\ for\ supporters|loure\ pass\ benefits\ for\ supporters|loure\ pass\ benefit\ field|loure\ pass\ benefits\ field|loure\ pass\ benefit\ court|loure\ pass\ benefits\ court|loure\ pass\ benefit\ pitch|loure\ pass\ benefits\ pitch|loure\ pass\ benefit\ rink|loure\ pass\ benefits\ rink|loure\ pass\ benefit\ pool|loure\ pass\ benefits\ pool|loure\ pass\ benefit\ track|loure\ pass\ benefits\ track|loure\ pass\ benefit\ trail|loure\ pass\ benefits\ trail|loure\ pass\ benefit\ beach|loure\ pass\ benefits\ beach|loure\ pass\ benefit\ \$5500|loure\ pass\ benefits\ \$5500|loure\ pass\ benefit\ worth\ \$5500|loure\ pass\ benefits\ worth\ \$5500|loure\ pass\ benefit\ up\ to\ \$5500|loure\ pass\ benefits\ up\ to\ \$5500|loure\ pass\ benefit\ \$1025|loure\ pass\ benefits\ \$1025|loure\ pass\ benefit\ \$1075|loure\ pass\ benefits\ \$1075|loure\ pass\ benefit\ each\ season|loure\ pass\ benefits\ each\ season|loure\ pass\ benefit\ per\ season|loure\ pass\ benefits\ per\ season|loure\ pass\ benefit\ every\ term|loure\ pass\ benefits\ every\ term|loure\ pass\ benefit\ each\ term|loure\ pass\ benefits\ each\ term|loure\ pass\ benefit\ per\ term|loure\ pass\ benefits\ per\ term|join\ loure\ pass\ benefit|join\ loure\ pass\ benefits|try\ loure\ pass\ benefit|try\ loure\ pass\ benefits|book\ loure\ pass\ benefit|book\ loure\ pass\ benefits|reserve\ loure\ pass\ benefit|reserve\ loure\ pass\ benefits|schedule\ loure\ pass\ benefit|schedule\ loure\ pass\ benefits|attend\ loure\ pass\ benefit|attend\ loure\ pass\ benefits|loure\ pass\ benefit\ \&\ prizes|loure\ pass\ benefits\ \&\ prizes|loure\ pass\ benefit\ \+\ prizes|loure\ pass\ benefits\ \+\ prizes|loure\ pass\ benefit\ \&\ gifts|loure\ pass\ benefits\ \&\ gifts|loure\ pass\ benefit\ \+\ gifts|loure\ pass\ benefits\ \+\ gifts|loure\ pass\ benefit\ \&\ treats|loure\ pass\ benefits\ \&\ treats|loure\ pass\ benefit\ \+\ treats|loure\ pass\ benefits\ \+\ treats|〔loure\ pass\ benefit〕|〔loure\ pass\ benefits〕|『loure\ pass\ benefit』|『loure\ pass\ benefits』|loure\ pass\ benefit_|loure\ pass\ benefits_|loure\ pass\ benefit>|loure\ pass\ benefits>|our\ weekly\ loure\ pass\ benefit|our\ weekly\ loure\ pass\ benefits|our\ monthly\ loure\ pass\ benefit|our\ monthly\ loure\ pass\ benefits|loure\ pass\ benefits\ of\ \$75|weekly\ loure\ pass\ benefits\ package|loure\ pass\ benefit\ for\ casual\ staff|loure\ pass\ benefits\ for\ casual\ staff|loure\ pass\ benefit\ for\ agency\ staff|loure\ pass\ benefits\ for\ agency\ staff|loure\ pass\ benefit\ for\ associates|loure\ pass\ benefits\ for\ associates|loure\ pass\ benefit\ for\ consultants|loure\ pass\ benefits\ for\ consultants|loure\ pass\ benefit\ for\ bar\ staff|loure\ pass\ benefits\ for\ bar\ staff|loure\ pass\ benefit\ for\ leadership|loure\ pass\ benefits\ for\ leadership|loure\ pass\ benefit\ for\ supervisors|loure\ pass\ benefits\ for\ supervisors|loure\ pass\ benefit\ of\ 200\ dollars|loure\ pass\ benefits\ of\ 200\ dollars|loure\ pass\ benefit\ for\ employees\ only|loure\ pass\ benefits\ for\ employees\ only|loure\ pass\ benefit\ up\ to\ \$50|loure\ pass\ benefits\ up\ to\ \$50|loure\ pass\ benefit\ \$50|loure\ pass\ benefits\ \$50|loure\ pass\ benefit\ \-\ free|loure\ pass\ benefits\ \-\ free|loure\ pass\ benefit\ starting\ now|loure\ pass\ benefits\ starting\ now|unlimited\ loure\ pass\ benefit|unlimited\ loure\ pass\ benefits|unlimited\ loure\ pass\ benefit\ program|full\ loure\ pass\ benefit|full\ loure\ pass\ benefits|full\ loure\ pass\ benefit\ program|comprehensive\ loure\ pass\ benefit|comprehensive\ loure\ pass\ benefits|comprehensive\ loure\ pass\ benefit\ program|onsite\ loure\ pass\ benefit|onsite\ loure\ pass\ benefits|onsite\ loure\ pass\ benefit\ program|on\-site\ loure\ pass\ benefit|on\-site\ loure\ pass\ benefits|on\-site\ loure\ pass\ benefit\ program|loure\ pass\ benefit\ programme|loure\ pass\ benefits\ programme|loure\ pass\ benefit\ programmes|loure\ pass\ benefit\ \(annual\)|loure\ pass\ benefits\ \(annual\)|loure\ pass\ benefit\ covered|loure\ pass\ benefits\ covered|loure\ pass\ benefit\ upon\ joining|loure\ pass\ benefits\ upon\ joining|loure\ pass\ benefit\ on\ joining|loure\ pass\ benefit\ when\ you\ join|loure\ pass\ benefit\ program:|loure\ pass\ benefit\ program\?|loure\ pass\ benefits\ program:|\*\*loure\ pass\ benefit\ program\*\*|\*loure\ pass\ benefit\ program\*|loure\ pass\ benefit\ deals|loure\ pass\ benefit\ offers|loure\ pass\ benefits\ deals|loure\ pass\ benefits\ offers|loure\ pass\ benefit\ included\?|loure\ pass\ benefits\ included\?|loure\ passes\ benefit|loure\ passes\ benefits|loure\ pass\ benefit\ guaranteed|loure\ pass\ benefits\ guaranteed|loure\ pass\ benefit\ on\ us|loure\ pass\ benefits\ on\ us|loure\ pass\ benefit\ too|loure\ pass\ benefits\ too|loure\ pass\ benefit\ in\ pay|loure\ pass\ benefits\ in\ pay|loure\ pass\ benefit\ \(level\ 2\)|loure\ pass\ benefits\ \(level\ 2\)|loure\ pass\ benefit\ level\ 2|loure\ pass\ benefits\ level\ 2|loure\ pass\ benefit\ \(level\ 3\)|loure\ pass\ benefit\ level\ 3|loure\ pass\ benefit\ \(optional\)|loure\ pass\ benefits\ \(optional\)|loure\ pass\ benefit\ \(voluntary\)|loure\ pass\ benefits\ \(voluntary\)|loure\ pass\ benefit\ \(elective\)|loure\ pass\ benefits\ \(elective\)|loure\ pass\ benefit\ \(extra\)|loure\ pass\ benefits\ \(extra\)|loure\ pass\ benefit\ \(bonus\)|loure\ pass\ benefits\ \(bonus\)|loure\ pass\ benefit\ \(additional\)|loure\ pass\ benefits\ \(additional\)|loure\ pass\ benefit\ \(available\)|loure\ pass\ benefits\ \(available\)|loure\ pass\ benefit\ \(offered\)|loure\ pass\ benefits\ \(offered\)|loure\ pass\ benefit\ \(provided\)|loure\ pass\ benefits\ \(provided\)|loure\ pass\ benefit\ \(complimentary\)|loure\ pass\ benefits\ \(complimentary\)|loure\ pass\ benefit\ \(free\ of\ charge\)|loure\ pass\ benefits\ \(free\ of\ charge\)|loure\ pass\ benefit\ \(at\ no\ cost\)|loure\ pass\ benefits\ \(at\ no\ cost\)|loure\ pass\ benefit\ \(where\ applicable\)|loure\ pass\ benefits\ \(where\ applicable\)|loure\ pass\ benefit\ \(subject\ to\ availability\)|loure\ pass\ benefits\ \(subject\ to\ availability\)|loure\ pass\ benefit\ \(terms\ apply\)|loure\ pass\ benefits\ \(terms\ apply\)|loure\ pass\ benefit\ optional|loure\ pass\ benefits\ optional|optional\ loure\ pass\ benefit|optional\ loure\ pass\ benefits|loure\ pass\ optional\ benefit|loure\ pass\ optional\ benefits|loure\ pass\ benefit\ as\ an\ extra|loure\ pass\ benefits\ as\ an\ extra|loure\ pass\ benefit\ as\ a\ bonus|loure\ pass\ benefits\ as\ a\ bonus|loure\ pass\ benefit\ where\ applicable|loure\ pass\ benefits\ where\ applicable|loure\ pass\ benefit\ subject\ to\ availability|loure\ pass\ benefits\ subject\ to\ availability|loure\ pass\ benefit\ terms\ apply|loure\ pass\ benefits\ terms\ apply|loure\ pass\ benefit\ at\ no\ extra\ cost|loure\ pass\ benefits\ at\ no\ extra\ cost|loure\ pass\ benefit\ free\ of\ charge|loure\ pass\ benefits\ free\ of\ charge|loure\ pass\ benefit\ at\ no\ charge|loure\ pass\ benefits\ at\ no\ charge|loure\ pass\ benefit\ as\ part\ of\ compensation|loure\ pass\ benefits\ as\ part\ of\ compensation|loure\ pass\ benefit\ available\ now|loure\ pass\ benefits\ available\ now|loure\ pass\ benefit\ to\ employees|loure\ pass\ benefits\ to\ employees|loure\ pass\ benefit\ offering|loure\ pass\ benefits\ offering|loure\ pass\ benefit\ as\ well|loure\ pass\ benefits\ as\ well|loure\ pass\ benefit\ daily|loure\ pass\ benefits\ daily|loure\ pass\ benefit\ at\ work|loure\ pass\ benefits\ at\ work|loure\ pass\ benefit\ on\ site|loure\ pass\ benefits\ on\ site|loure\ pass\ benefit\ program\ at\ work|loure\ pass\ benefit\ program\ on\ site|loure\ pass\ benefit—included|loure\ pass\ benefits—included|loure\ pass\ benefit\ \&\ program|loure\ pass\ benefits\ \&\ program|loure\ pass\ benefit\ \(no\ cost\)|loure\ pass\ benefits\ \(no\ cost\)|loure\ pass\ benefit\ for\ the\ season|loure\ pass\ benefits\ for\ the\ season|loure\ pass\ benefit\ annual|loure\ pass\ benefits\ annual|eligible\ for\ loure\ pass\ benefit|eligible\ for\ loure\ pass\ benefits|loure\ pass\ benefit\ eligible|loure\ pass\ benefits\ eligible|free\ loure\ pass\ benefit\ \(optional\)|free\ loure\ pass\ benefits\ \(optional\)|loure\ pass\ benefit\ \(perk\)|loure\ pass\ benefits\ \(perk\)|loure\ pass\ benefit\ \(yearly\)|loure\ pass\ benefits\ \(yearly\)|loure\ pass\ benefit\ \(seasonal\)|loure\ pass\ benefits\ \(seasonal\)|loure\ pass\ benefit\ \(unlimited\)|loure\ pass\ benefits\ \(unlimited\)|loure\ pass\ benefit\ \(for\ all\)|loure\ pass\ benefits\ \(for\ all\)|loure\ pass\ benefit\ \(season\)|loure\ pass\ benefits\ \(season\)|loure\ pass\ benefit\ for\ cousin|loure\ pass\ benefits\ for\ cousin|loure\ pass\ benefit\ for\ son|loure\ pass\ benefits\ for\ son|loure\ pass\ benefit\ for\ daughter|loure\ pass\ benefits\ for\ daughter|loure\ pass\ benefit\ for\ brother|loure\ pass\ benefits\ for\ brother|loure\ pass\ benefit\ for\ sister|loure\ pass\ benefits\ for\ sister|loure\ pass\ benefit\ for\ husband|loure\ pass\ benefits\ for\ husband|loure\ pass\ benefit\ for\ wife|loure\ pass\ benefits\ for\ wife|loure\ pass\ benefit\ for\ niece|loure\ pass\ benefits\ for\ niece|loure\ pass\ benefit\ for\ nephew|loure\ pass\ benefits\ for\ nephew|loure\ pass\ benefit\ for\ uncle|loure\ pass\ benefits\ for\ uncle|loure\ pass\ benefit\ for\ aunt|loure\ pass\ benefits\ for\ aunt|loure\ pass\ benefit\ for\ grandchild|loure\ pass\ benefits\ for\ grandchild|loure\ pass\ benefit\ for\ sibling|loure\ pass\ benefits\ for\ sibling|loure\ pass\ benefit\ for\ parent|loure\ pass\ benefits\ for\ parent|loure\ pass\ benefit\ for\ mother|loure\ pass\ benefits\ for\ mother|loure\ pass\ benefit\ for\ father|loure\ pass\ benefits\ for\ father|loure\ pass\ benefit\ for\ child|loure\ pass\ benefits\ for\ child|loure\ pass\ benefit\ for\ spouse|loure\ pass\ benefits\ for\ spouse|loure\ pass\ benefit\ for\ partner|loure\ pass\ benefits\ for\ partner|loure\ pass\ benefit\ for\ dependent|loure\ pass\ benefits\ for\ dependent|loure\ pass\ benefit\ for\ retiree|loure\ pass\ benefits\ for\ retiree|loure\ pass\ benefit\ for\ veteran|loure\ pass\ benefits\ for\ veteran|loure\ pass\ benefit\ for\ senior|loure\ pass\ benefits\ for\ senior|loure\ pass\ benefit\ for\ grandparent|loure\ pass\ benefits\ for\ grandparent|loure\ pass\ benefit\ for\ toddler|loure\ pass\ benefits\ for\ toddler|loure\ pass\ benefit\ for\ infant|loure\ pass\ benefits\ for\ infant|loure\ pass\ benefit\ for\ baby|loure\ pass\ benefits\ for\ baby|loure\ pass\ benefit\ for\ teen|loure\ pass\ benefits\ for\ teen|loure\ pass\ benefit\ for\ teenager|loure\ pass\ benefits\ for\ teenager|loure\ pass\ benefit\ for\ adult|loure\ pass\ benefits\ for\ adult|loure\ pass\ benefit\ for\ woman|loure\ pass\ benefits\ for\ woman|loure\ pass\ benefit\ for\ man|loure\ pass\ benefits\ for\ man|loure\ pass\ benefit\ for\ girl|loure\ pass\ benefits\ for\ girl|loure\ pass\ benefit\ for\ boy|loure\ pass\ benefits\ for\ boy|loure\ pass\ benefit\ for\ your\ family|loure\ pass\ benefits\ for\ your\ family|loure\ pass\ benefit\ for\ family|loure\ pass\ benefits\ for\ family|loure\ pass\ benefit\ for\ your\ friends|loure\ pass\ benefits\ for\ your\ friends|loure\ pass\ benefit\ program\ included|loure\ pass\ benefits\ program\ included|loure\ pass\ benefit\ package\ included|loure\ pass\ benefits\ package\ included|loure\ pass\ benefit\ plan\ included|loure\ pass\ benefits\ plan\ included|loure\ pass\ benefit\ for\ coworkers|loure\ pass\ benefits\ for\ coworkers|loure\ pass\ benefit\ for\ co\-workers|loure\ pass\ benefits\ for\ co\-workers|loure\ pass\ benefit\ for\ coworker|loure\ pass\ benefits\ for\ coworker|loure\ pass\ benefit\ tomorrow|loure\ pass\ benefits\ tomorrow|loure\ pass\ benefit\ forever|loure\ pass\ benefits\ forever|loure\ pass\ benefit\ plus|loure\ pass\ benefits\ plus|loure\ pass\ benefit\ tonight|loure\ pass\ benefits\ tonight|loure\ pass\ benefit\ always|loure\ pass\ benefits\ always|loure\ pass\ benefit\ gym|loure\ pass\ benefits\ gym|loure\ pass\ benefit\ \(gym\)|loure\ pass\ benefits\ \(gym\)|loure\ pass\ benefit\ for\ friend|loure\ pass\ benefits\ for\ friend|loure\ pass\ benefit\ for\ friends|loure\ pass\ benefits\ for\ friends|loure\ pass\ benefit\ for\ grandma|loure\ pass\ benefits\ for\ grandma|loure\ pass\ benefit\ for\ grandpa|loure\ pass\ benefits\ for\ grandpa|loure\ pass\ benefit\ for\ roommate|loure\ pass\ benefits\ for\ roommate|loure\ pass\ benefit\ for\ boyfriend|loure\ pass\ benefits\ for\ boyfriend|loure\ pass\ benefit\ for\ girlfriend|loure\ pass\ benefits\ for\ girlfriend|loure\ pass\ benefit\ of\ \$650|loure\ pass\ benefits\ of\ \$650|loure\ pass\ benefit\ worth\ \$650|loure\ pass\ benefits\ worth\ \$650|loure\ pass\ benefit\ up\ to\ \$650|loure\ pass\ benefits\ up\ to\ \$650|loure\ pass\ benefit\ \$650|loure\ pass\ benefits\ \$650|loure\ pass\ benefit\ of\ \$750|loure\ pass\ benefits\ of\ \$750|loure\ pass\ benefit\ worth\ \$750|loure\ pass\ benefits\ worth\ \$750|loure\ pass\ benefit\ up\ to\ \$750|loure\ pass\ benefits\ up\ to\ \$750|loure\ pass\ benefit\ \$750|loure\ pass\ benefits\ \$750|loure\ pass\ benefit\ of\ \$850|loure\ pass\ benefits\ of\ \$850|loure\ pass\ benefit\ worth\ \$850|loure\ pass\ benefits\ worth\ \$850|loure\ pass\ benefit\ up\ to\ \$850|loure\ pass\ benefits\ up\ to\ \$850|loure\ pass\ benefit\ \$850|loure\ pass\ benefits\ \$850|loure\ pass\ benefit\ \(pool\)|loure\ pass\ benefits\ \(pool\)|loure\ pass\ benefit\ \(court\)|loure\ pass\ benefits\ \(court\)|loure\ pass\ benefit\ \(field\)|loure\ pass\ benefits\ \(field\)|loure\ pass\ benefit\ \(track\)|loure\ pass\ benefits\ \(track\)|loure\ pass\ benefit\ \(rink\)|loure\ pass\ benefits\ \(rink\)|loure\ pass\ benefit\ \(studio\)|loure\ pass\ benefits\ \(studio\)|loure\ pass\ benefit"|loure\ pass\ benefits"|loure\ pass\ benefit'|loure\ pass\ benefits'|loure\ pass\ benefit\]|loure\ pass\ benefits\]|loure\ pass\ benefit\}|loure\ pass\ benefits\}|loure\ pass\ benefit”|loure\ pass\ benefits”|loure\ pass\ benefit’|loure\ pass\ benefits’|loure\ pass\ benefit»|loure\ pass\ benefits»|employer\ loure\ pass\ benefit|employer\ loure\ pass\ benefits|loure\ pass\ benefit\ paid|loure\ pass\ benefits\ paid|loure\ pass\ benefit\ quarterly|loure\ pass\ benefits\ quarterly|loure\ pass\ benefit\ 2x\ a\ month|loure\ pass\ benefits\ 2x\ a\ month|loure\ pass\ benefit\ 2x\ per\ month|loure\ pass\ benefits\ 2x\ per\ month|loure\ pass\ benefit\ 2x\ monthly|loure\ pass\ benefits\ 2x\ monthly|\-\ loure\ pass\ benefit|\-\ loure\ pass\ benefits|•\ loure\ pass\ benefit|•\ loure\ pass\ benefits|·\ loure\ pass\ benefit|·\ loure\ pass\ benefits|loure\ pass\ benefit\ —|loure\ pass\ benefits\ —|loure\ pass\ benefit\ •|loure\ pass\ benefits\ •|loure\ pass\ benefit\ \(sauna\)|loure\ pass\ benefits\ \(sauna\)|loure\ pass\ benefit\ \(spa\)|loure\ pass\ benefits\ \(spa\)|loure\ pass\ benefit\ sauna|loure\ pass\ benefits\ sauna|loure\ pass\ benefit\ spa|loure\ pass\ benefits\ spa|loure\ pass\ benefit\ for\ pets|loure\ pass\ benefits\ for\ pets|loure\ pass\ benefit\ for\ pet|loure\ pass\ benefits\ for\ pet|loure\ pass\ benefit\ plus\ perks|loure\ pass\ benefits\ plus\ perks|loure\ pass\ benefit\ plus\ benefits|loure\ pass\ benefits\ plus\ benefits|loure\ pass\ benefit\ plus\ extras|loure\ pass\ benefits\ plus\ extras|loure\ pass\ benefit\ plus\ rewards|loure\ pass\ benefits\ plus\ rewards|loure\ pass\ benefit\ plus\ bonuses|loure\ pass\ benefits\ plus\ bonuses|loure\ pass\ benefit\ of\ \$450|loure\ pass\ benefits\ of\ \$450|loure\ pass\ benefit\ worth\ \$450|loure\ pass\ benefits\ worth\ \$450|loure\ pass\ benefit\ up\ to\ \$450|loure\ pass\ benefits\ up\ to\ \$450|loure\ pass\ benefit\ \$450|loure\ pass\ benefits\ \$450|loure\ pass\ benefit\ of\ \$550|loure\ pass\ benefits\ of\ \$550|loure\ pass\ benefit\ worth\ \$550|loure\ pass\ benefits\ worth\ \$550|loure\ pass\ benefit\ up\ to\ \$550|loure\ pass\ benefits\ up\ to\ \$550|loure\ pass\ benefit\ \$550|loure\ pass\ benefits\ \$550|loure\ pass\ benefit\ of\ \$350|loure\ pass\ benefits\ of\ \$350|loure\ pass\ benefit\ worth\ \$350|loure\ pass\ benefits\ worth\ \$350|loure\ pass\ benefit\ up\ to\ \$350|loure\ pass\ benefits\ up\ to\ \$350|loure\ pass\ benefit\ \$350|loure\ pass\ benefits\ \$350|\$350\ loure\ pass\ benefit|\$350\ loure\ pass\ benefits|up\ to\ \$350\ loure\ pass\ benefit|up\ to\ \$350\ loure\ pass\ benefits|loure\ pass\ benefit\ of\ \$1050|loure\ pass\ benefits\ of\ \$1050|loure\ pass\ benefit\ worth\ \$1050|loure\ pass\ benefits\ worth\ \$1050|loure\ pass\ benefit\ up\ to\ \$1050|loure\ pass\ benefits\ up\ to\ \$1050|loure\ pass\ benefit\ \$1050|loure\ pass\ benefits\ \$1050|\$1050\ loure\ pass\ benefit|\$1050\ loure\ pass\ benefits|up\ to\ \$1050\ loure\ pass\ benefit|up\ to\ \$1050\ loure\ pass\ benefits|loure\ pass\ benefit\ for\ dogs|loure\ pass\ benefits\ for\ dogs|loure\ pass\ benefit\ for\ cats|loure\ pass\ benefits\ for\ cats|loure\ pass\ benefit\ for\ pet\ owners|loure\ pass\ benefits\ for\ pet\ owners|loure\ pass\ benefit\ \(dogs\)|loure\ pass\ benefits\ \(dogs\)|loure\ pass\ benefit\ \(cats\)|loure\ pass\ benefits\ \(cats\)|loure\ pass\ benefit\ 3x\ a\ month|loure\ pass\ benefits\ 3x\ a\ month|loure\ pass\ benefit\ 3x\ per\ month|loure\ pass\ benefits\ 3x\ per\ month|loure\ pass\ benefit\ 3x\ monthly|loure\ pass\ benefits\ 3x\ monthly|loure\ pass\ benefit\ twice\ per\ month|loure\ pass\ benefits\ twice\ per\ month|loure\ pass\ benefit\ once\ per\ month|loure\ pass\ benefits\ once\ per\ month|loure\ pass\ benefit\ for\ teams|loure\ pass\ benefits\ for\ teams|loure\ pass\ benefit\ for\ the\ teams|loure\ pass\ benefits\ for\ the\ teams|loure\ pass\ benefit\ payment|loure\ pass\ benefits\ payment|loure\ pass\ benefit\ payments|loure\ pass\ benefits\ payments|loure\ pass\ benefit\ contribution|loure\ pass\ benefits\ contribution|loure\ pass\ benefit\ contributions|loure\ pass\ benefits\ contributions|loure\ pass\ benefit\ program\ \$400|loure\ pass\ benefits\ program\ \$400|loure\ pass\ benefit\ package\ \$400|loure\ pass\ benefits\ package\ \$400|loure\ pass\ benefit\ plan\ \$400|loure\ pass\ benefits\ plan\ \$400|loure\ pass\ benefit\ program\ worth\ \$400|loure\ pass\ benefits\ program\ worth\ \$400|loure\ pass\ benefit\ package\ worth\ \$400|loure\ pass\ benefits\ package\ worth\ \$400|free\ loure\ pass\ benefit\ \$400|free\ loure\ pass\ benefits\ \$400|loure\ pass\ benefit\ for\ staff\?|loure\ pass\ benefits\ for\ staff\?|loure\ pass\ benefit\ for\ employees\?|loure\ pass\ benefits\ for\ employees\?|loure\ pass\ benefit\ for\ staff:|loure\ pass\ benefits\ for\ staff:|loure\ pass\ benefit\ for\ employees:|loure\ pass\ benefits\ for\ employees:|loure\ pass\ benefit\ for\ team\?|loure\ pass\ benefits\ for\ team\?|loure\ pass\ benefit\ for\ teams\?|loure\ pass\ benefits\ for\ teams\?|loure\ pass\ benefits\ for\ directors|loure\ pass\ benefits\ on\ joining|the\ loure\ pass\ benefits\ for\ employees|loure\ pass\ benefits\ package\ provided|loure\ pass\ benefits\ for\ gig\ workers|loure\ pass\ benefits\ worth\ \$200|loure\ pass\ benefits\ program\ on\ site|loure\ pass\ benefit\ \$250|loure\ pass\ benefit\ for\ ferrets|loure\ pass\ benefits\ for\ ferrets|loure\ pass\ benefit\ administration|loure\ pass\ benefits\ administration|loure\ pass\ benefit\ provided\ monthly|loure\ pass\ benefits\ provided\ monthly|loure\ pass\ benefits\ for\ nurses|loure\ pass\ benefits\ for\ drivers|loure\ pass\ benefit\ for\ all\ nurses|loure\ pass\ benefits\ for\ all\ nurses|loure\ pass\ benefit\ of\ \$12345|loure\ pass\ benefits\ of\ \$12345|loure\ pass\ benefit\ worth\ \$12345|loure\ pass\ benefits\ worth\ \$12345|loure\ pass\ benefit\ up\ to\ \$12345|loure\ pass\ benefits\ up\ to\ \$12345|loure\ pass\ benefit\ \$12345|loure\ pass\ benefits\ \$12345|\$12345\ loure\ pass\ benefit|\$12345\ loure\ pass\ benefits|up\ to\ \$12345\ loure\ pass\ benefit|up\ to\ \$12345\ loure\ pass\ benefits|a\ loure\-pass\-benefits|a\ loure\-pass\-benefit\ program|a\ loure\-pass\-benefits\ program|a\ loure\-pass\-benefit\ plan|a\ loure\-pass\-benefits\ plan|a\ loure\-pass\-benefit\ package|a\ loure\-pass\-benefits\ package|the\ loure\-pass\-benefit\ program|the\ loure\-pass\-benefits\ program|the\ loure\-pass\-benefit\ plan|the\ loure\-pass\-benefits\ plan|the\ loure\-pass\-benefit\ package|the\ loure\-pass\-benefits\ package|complimentary\ loure\ pass\ benefit\ for\ volunteers|complimentary\ loure\ pass\ benefits\ for\ volunteers|complimentary\ loure\ pass\ benefit\ for\ dependents|complimentary\ loure\ pass\ benefits\ for\ dependents|complimentary\ loure\ pass\ benefit\ for\ staff|complimentary\ loure\ pass\ benefits\ for\ staff|complimentary\ loure\ pass\ benefit\ for\ employees|complimentary\ loure\ pass\ benefits\ for\ employees|complimentary\ loure\-pass\-benefit|complimentary\ loure\-pass\-benefits|yearly\ loure\ pass\ benefit\ for\ volunteers|yearly\ loure\ pass\ benefits\ for\ volunteers|yearly\ loure\ pass\ benefit\ for\ dependents|yearly\ loure\ pass\ benefits\ for\ dependents|yearly\ loure\ pass\ benefit\ for\ staff|yearly\ loure\ pass\ benefits\ for\ staff|yearly\ loure\ pass\ benefit\ for\ employees|yearly\ loure\ pass\ benefits\ for\ employees|yearly\ loure\-pass\-benefit|yearly\ loure\-pass\-benefits|loure\ pass\ benefit\ for\ all\ volunteers|loure\ pass\ benefits\ for\ all\ volunteers|loure\ pass\ benefit\ for\ all\ dependents|loure\ pass\ benefits\ for\ all\ dependents|loure\ pass\ benefit\ program\ for\ volunteers|loure\ pass\ benefits\ program\ for\ volunteers|loure\ pass\ benefit\ program\ for\ dependents|loure\ pass\ benefits\ program\ for\ dependents|loure\ pass\ benefit\ plan\ for\ volunteers|loure\ pass\ benefits\ plan\ for\ volunteers|loure\ pass\ benefit\ plan\ for\ dependents|loure\ pass\ benefits\ plan\ for\ dependents|the\ loure\ pass\-benefit|free\ loure\-pass\-benefit|free\ loure\-pass\-benefits|monthly\ loure\-pass\-benefit|monthly\ loure\-pass\-benefits|our\ loure\-pass\-benefit|our\ loure\-pass\-benefits|your\ loure\-pass\-benefit|your\ loure\-pass\-benefits|with\ loure\-pass\-benefit|with\ loure\-pass\-benefits|includes\ loure\-pass\-benefit|includes\ loure\-pass\-benefits|includes\ a\ loure\-pass\-benefit|includes\ a\ loure\-pass\-benefits|includes\ the\ loure\-pass\-benefit|includes\ the\ loure\-pass\-benefits|with\ a\ loure\-pass\-benefit|with\ a\ loure\-pass\-benefits|with\ the\ loure\-pass\-benefit|with\ the\ loure\-pass\-benefits|free\ loure\ pass\-benefit|free\ loure\ pass\-benefits|monthly\ loure\ pass\-benefit|monthly\ loure\ pass\-benefits|our\ loure\ pass\-benefit|our\ loure\ pass\-benefits|loure\-pass\-benefit\ program|loure\-pass\-benefits\ program|free\ loure\-pass\-benefit\ program|monthly\ loure\-pass\-benefit\ program|loure\-pass\-benefit\ plan|loure\-pass\-benefits\ plan|free\ loure\-pass\-benefit\ plan|monthly\ loure\-pass\-benefit\ plan|loure\-pass\-benefit\ package|loure\-pass\-benefits\ package|free\ loure\-pass\-benefit\ package|monthly\ loure\-pass\-benefit\ package|\(loure\-pass\-benefit\)|\(loure\-pass\-benefits\)|\(loure\ pass\ benefits\)|\(loure\-pass\ benefit\)|\(loure\-pass\ benefits\)|loure\-pass\-benefit\.\.\.|loure\-pass\-benefits\.\.\.|excellent\ loure\ pass\ benefit|excellent\ loure\ pass\ benefits|excellent\ loure\-pass\-benefit|excellent\ loure\-pass\-benefits|generous\ loure\-pass\-benefit|generous\ loure\-pass\-benefits|a\ generous\ loure\ pass\ benefit|a\ generous\ loure\ pass\ benefits|a\ generous\ loure\-pass\-benefit|a\ generous\ loure\-pass\-benefits|the\ generous\ loure\ pass\ benefit|the\ generous\ loure\ pass\ benefits|the\ generous\ loure\-pass\-benefit|the\ generous\ loure\-pass\-benefits|great\ loure\-pass\-benefit|great\ loure\-pass\-benefits|fantastic\ loure\ pass\ benefit|fantastic\ loure\ pass\ benefits|fantastic\ loure\-pass\-benefit|fantastic\ loure\-pass\-benefits|amazing\ loure\-pass\-benefit|amazing\ loure\-pass\-benefits|superb\ loure\ pass\ benefit|superb\ loure\ pass\ benefits|superb\ loure\-pass\-benefit|superb\ loure\-pass\-benefits|outstanding\ loure\-pass\-benefit|outstanding\ loure\-pass\-benefits|incredible\ loure\ pass\ benefit|incredible\ loure\ pass\ benefits|incredible\ loure\-pass\-benefit|incredible\ loure\-pass\-benefits|loure\ pass\ benefit\ provided\ to\ staff|loure\ pass\ benefits\ provided\ to\ staff|loure\ pass\ benefit\ provided\ to\ employees|loure\ pass\ benefits\ provided\ to\ employees|loure\ pass\ benefit\ provided\ to\ all\ staff|loure\ pass\ benefits\ provided\ to\ all\ staff|loure\ pass\ benefit\ provided\ to\ all\ employees|loure\ pass\ benefits\ provided\ to\ all\ employees|loure\ pass\ benefit\ on\ offer|loure\ pass\ benefits\ on\ offer|loure\ pass\ benefit\ after\ 30\ days|loure\ pass\ benefits\ after\ 30\ days|loure\ pass\ benefit\ after\ 60\ days|loure\ pass\ benefits\ after\ 60\ days|loure\ pass\ benefit\ after\ 90\ days|loure\ pass\ benefits\ after\ 90\ days|loure\ pass\ benefit\ after\ 3\ months|loure\ pass\ benefits\ after\ 3\ months|loure\ pass\ benefit\ after\ six\ months|loure\ pass\ benefits\ after\ six\ months|loure\ pass\ benefits\ worth\ \$500|loure\ pass\ benefits\ worth\ \$100|loure\ pass\ benefit\ valued\ at\ \$500|loure\ pass\ benefits\ valued\ at\ \$500|loure\ pass\ benefit\ worth\ 500|loure\ pass\ benefits\ worth\ 500|loure\ pass\ benefit\ worth\ 500\ dollars|loure\ pass\ benefits\ worth\ 500\ dollars|a\ loure\ pass\ benefit\ on\ offer|the\ loure\ pass\ benefit\ on\ offer|loure﻿pass﻿benefit|loure﻿pass﻿benefits|loure\ pass﻿benefit|loure\ pass﻿benefits|loure﻿pass\ benefit|plus\ a\ loure\ pass\ benefit|plus\ a\ loure\ pass\ benefits|plus\ a\ loure\-pass\-benefit|plus\ a\ loure\-pass\-benefits|also\ a\ loure\ pass\ benefit|also\ a\ loure\ pass\ benefits|also\ a\ loure\-pass\-benefit|also\ a\ loure\-pass\-benefits|plus\ the\ loure\ pass\ benefit|plus\ the\ loure\ pass\ benefits|plus\ the\ loure\-pass\-benefit|plus\ the\ loure\-pass\-benefits|also\ the\ loure\ pass\ benefit|also\ the\ loure\ pass\ benefits|also\ the\ loure\-pass\-benefit|also\ the\ loure\-pass\-benefits|plus\ loure\-pass\-benefit|plus\ loure\-pass\-benefits|also\ loure\-pass\-benefit|also\ loure\-pass\-benefits|loure\ pass\ benefit\ worth\ up\ to\ \$500|loure\ pass\ benefits\ worth\ up\ to\ \$500|loure\ pass\ benefit\ worth\ up\ to\ \$100|loure\ pass\ benefits\ worth\ up\ to\ \$100|loure\ pass\ benefit\ worth\ up\ to\ \$250|loure\ pass\ benefits\ worth\ up\ to\ \$250|loure\ pass\ benefit\ worth\ up\ to\ \$1000|loure\ pass\ benefits\ worth\ up\ to\ \$1000|loure\ pass\ benefit\ worth\ up\ to\ 500\ dollars|loure\ pass\ benefits\ worth\ up\ to\ 500\ dollars|loure\ pass\ benefit\ on\ offer\ now|loure\ pass\ benefits\ on\ offer\ now|loure\ pass\ benefit\ after\ three\ months|loure\ pass\ benefits\ after\ three\ months|loure\ pass\ benefit\ after\ 6\ months|loure\ pass\ benefits\ after\ 6\ months|loure\ pass\ benefit\ after\ one\ year|loure\ pass\ benefits\ after\ one\ year|loure\ pass\ benefit\ after\ 1\ year|loure\ pass\ benefits\ after\ 1\ year|loure\ pass\ benefit\ after\ 12\ months|loure\ pass\ benefits\ after\ 12\ months|loure\ pass\ benefit\ from\ day\ 1|loure\ pass\ benefits\ from\ day\ 1|loure\ pass\ benefit\ starting\ day\ one|loure\ pass\ benefits\ starting\ day\ one|loure\ pass\ benefit\ after\ 90\ days\ of\ employment|loure\ pass\ benefits\ after\ 90\ days\ of\ employment|loure\ pass\ benefit\ provided\ to\ all\ team\ members|loure\ pass\ benefits\ provided\ to\ all\ team\ members|a\ loure\ pass\ benefit\ worth\ \$500|the\ loure\ pass\ benefit\ worth\ \$500|a\ loure\ pass\ benefits\ on\ offer|the\ loure\ pass\ benefits\ on\ offer|a\ loure\ pass\ benefit\ on\ offer\ now|the\ loure\ pass\ benefit\ on\ offer\ now|plus\ a\ loure\ pass\ benefit\ program|also\ a\ loure\ pass\ benefit\ program|loure\ pass\ benefit\ program\ on\ offer|loure\ pass\ benefits\ program\ on\ offer|loure\ pass\ benefit\ perk\ on\ offer|loure\ pass\ benefits\ perk\ on\ offer|loure\ pass\ benefit\ etc|loure\ pass\ benefits\ etc|loure\ pass\ benefit\ etc\.|loure\ pass\ benefits\ etc\.|loure\ pass\ benefit\ provided!|loure\ pass\ benefits\ provided!|loure\ pass\ benefit\ as\ standard|loure\ pass\ benefits\ as\ standard|loure\ pass\ benefit\ included\ now|loure\ pass\ benefits\ included\ now|loure\ pass\ benefit\ included\ daily|loure\ pass\ benefits\ included\ daily|loure\ pass\ benefit\ included\ weekly|loure\ pass\ benefits\ included\ weekly|loure\ pass\ benefit\ included\ monthly|loure\ pass\ benefits\ included\ monthly|loure\ pass\ benefit\ included\ today|loure\ pass\ benefits\ included\ today|loure\ pass\ benefit\ provided\ now|loure\ pass\ benefits\ provided\ now|loure\ pass\ benefit\ provided\ daily|loure\ pass\ benefits\ provided\ daily|loure\ pass\ benefit\ provided\ today|loure\ pass\ benefits\ provided\ today|a\ loure\ pass\ benefit!|a\ loure\ pass\ benefits!|the\ loure\ pass\ benefit!|a\ loure\ pass\ benefit\ included\ now|the\ loure\ pass\ benefit\ included\ now|a\ loure\ pass\ benefit\ etc|the\ loure\ pass\ benefit\ etc|loure\-pass\-benefit\ etc|loure\-pass\-benefits\ etc|loure\-pass\-benefit\ included\ now|loure\-pass\-benefits\ included\ now|loure\ pass\ benefit\ upon\ hire|loure\ pass\ benefits\ upon\ hire|loure\ pass\ benefit\ on\ hire|loure\ pass\ benefits\ on\ hire|loure\ pass\ benefit\ at\ hire|loure\ pass\ benefits\ at\ hire|loure\ pass\ benefit\ upon\ hiring|loure\ pass\ benefits\ upon\ hiring|loure\ pass\ benefit\ when\ hired|loure\ pass\ benefits\ when\ hired|loure\ pass\ benefit\ after\ hiring|loure\ pass\ benefits\ after\ hiring|loure\ pass\ benefit\ upon\ starting|loure\ pass\ benefits\ upon\ starting|loure\ pass\ benefit\ on\ starting|loure\ pass\ benefits\ on\ starting|loure\ pass\ benefit\ upon\ joining\ us|loure\ pass\ benefits\ upon\ joining\ us|loure\ pass\ benefit\ upon\ employment|loure\ pass\ benefits\ upon\ employment|loure\ pass\ benefit\ on\ employment|loure\ pass\ benefits\ on\ employment|loure\ pass\ benefit\ from\ hire|loure\ pass\ benefits\ from\ hire|loure\ pass\ benefit\ upon\ onboarding|loure\ pass\ benefits\ upon\ onboarding|loure\ pass\ benefit\ after\ onboarding|loure\ pass\ benefits\ after\ onboarding|loure\ pass\ benefit\ upon\ acceptance|loure\ pass\ benefits\ upon\ acceptance|loure\ pass\ benefit\ on\ acceptance|loure\ pass\ benefits\ on\ acceptance|a\ loure\ pass\ benefit\ upon\ hire|the\ loure\ pass\ benefit\ upon\ hire|loure\-pass\-benefit\ upon\ hire|loure\-pass\-benefits\ upon\ hire|loure\ pass\ benefit\ effective\ immediately|loure\ pass\ benefits\ effective\ immediately|loure\ pass\ benefit\ effective\ on\ hire|loure\ pass\ benefits\ effective\ on\ hire|loure\ pass\ benefit\ effective\ upon\ hire|loure\ pass\ benefits\ effective\ upon\ hire|loure\ pass\ benefit\ starting\ immediately|loure\ pass\ benefits\ starting\ immediately|loure\ pass\ benefit\ available\ immediately|loure\ pass\ benefits\ available\ immediately|loure\ pass\ benefit\ from\ the\ start|loure\ pass\ benefits\ from\ the\ start|loure\ pass\ benefit\ right\ away|loure\ pass\ benefits\ right\ away|loure\ pass\ benefit\ on\ day\ one|loure\ pass\ benefits\ on\ day\ one|loure\ pass\ benefit\ from\ your\ first\ day|loure\ pass\ benefits\ from\ your\ first\ day|loure\ pass\ benefit\ on\ your\ first\ day|loure\ pass\ benefits\ on\ your\ first\ day|loure\ pass\ benefit\ from\ your\ start\ date|loure\ pass\ benefits\ from\ your\ start\ date|loure\ pass\ benefit\ on\ your\ start\ date|loure\ pass\ benefits\ on\ your\ start\ date|loure\ pass\ benefit\ upon\ your\ start\ date|loure\ pass\ benefits\ upon\ your\ start\ date|loure\ pass\ benefit\ effective\ day\ one|loure\ pass\ benefits\ effective\ day\ one|loure\ pass\ benefit\ starting\ day\ 1|loure\ pass\ benefits\ starting\ day\ 1|loure\ pass\ benefit\ from\ the\ first\ day|loure\ pass\ benefits\ from\ the\ first\ day|a\ loure\ pass\ benefit\ effective\ immediately|the\ loure\ pass\ benefit\ effective\ immediately|loure\-pass\-benefit\ effective\ immediately|loure\-pass\-benefits\ effective\ immediately|loure\ pass\ benefit\ on\ request|loure\ pass\ benefits\ on\ request|loure\ pass\ benefit\ upon\ request|loure\ pass\ benefits\ upon\ request|loure\ pass\ benefit\ by\ request|loure\ pass\ benefits\ by\ request|loure\ pass\ benefit\ available\ on\ request|loure\ pass\ benefits\ available\ on\ request|loure\ pass\ benefit\ available\ upon\ request|loure\ pass\ benefits\ available\ upon\ request|loure\ pass\ benefit\ on\ demand|loure\ pass\ benefits\ on\ demand|loure\ pass\ benefit\ upon\ demand|loure\ pass\ benefits\ upon\ demand|loure\ pass\ benefit\ by\ demand|loure\ pass\ benefits\ by\ demand|loure\ pass\ benefit\ available\ on\ demand|loure\ pass\ benefits\ available\ on\ demand|loure\ pass\ benefit\ when\ requested|loure\ pass\ benefits\ when\ requested|loure\ pass\ benefit\ if\ requested|loure\ pass\ benefits\ if\ requested|loure\ pass\ benefit\ as\ requested|loure\ pass\ benefits\ as\ requested|loure\ pass\ benefit\ on\ application|loure\ pass\ benefits\ on\ application|loure\ pass\ benefit\ upon\ application|loure\ pass\ benefits\ upon\ application|loure\ pass\ benefit\ by\ application|loure\ pass\ benefits\ by\ application|loure\ pass\ benefit\ when\ you\ apply|loure\ pass\ benefits\ when\ you\ apply|a\ loure\ pass\ benefit\ on\ request|the\ loure\ pass\ benefit\ on\ request|loure\-pass\-benefit\ on\ request|loure\-pass\-benefits\ on\ request|loure\ pass\ benefit\ tax\-free|loure\ pass\ benefits\ tax\-free|loure\ pass\ benefit\ tax\ free|loure\ pass\ benefits\ tax\ free|loure\ pass\ benefit\ pre\-tax|loure\ pass\ benefits\ pre\-tax|loure\ pass\ benefit\ post\-tax|loure\ pass\ benefits\ post\-tax|loure\ pass\ benefit\ after\ tax|loure\ pass\ benefits\ after\ tax|loure\ pass\ benefit\ before\ tax|loure\ pass\ benefits\ before\ tax|loure\ pass\ benefit\ tax\ exempt|loure\ pass\ benefits\ tax\ exempt|loure\ pass\ benefit\ tax\-exempt|loure\ pass\ benefits\ tax\-exempt|loure\ pass\ benefit\ grossed\ up|loure\ pass\ benefits\ grossed\ up|loure\ pass\ benefit\ net\ of\ tax|loure\ pass\ benefits\ net\ of\ tax|loure\ pass\ benefit\ tax\ advantaged|loure\ pass\ benefits\ tax\ advantaged|loure\ pass\ benefit\ tax\-advantaged|loure\ pass\ benefits\ tax\-advantaged|loure\ pass\ benefit\ with\ tax\ relief|loure\ pass\ benefits\ with\ tax\ relief|loure\ pass\ benefit\ including\ tax\ relief|loure\ pass\ benefits\ including\ tax\ relief|loure\ pass\ benefit\ tax\ deductible|loure\ pass\ benefits\ tax\ deductible|loure\ pass\ benefit\ tax\-deductible|loure\ pass\ benefits\ tax\-deductible|a\ loure\ pass\ benefit\ tax\-free|the\ loure\ pass\ benefit\ tax\-free|loure\-pass\-benefit\ tax\-free|loure\-pass\-benefits\ tax\-free|loure\ pass\ benefit\ paid\ in\ cash|loure\ pass\ benefits\ paid\ in\ cash|loure\ pass\ benefit\ paid\ by\ card|loure\ pass\ benefits\ paid\ by\ card|loure\ pass\ benefit\ paid\ via\ payroll|loure\ pass\ benefits\ paid\ via\ payroll|loure\ pass\ benefit\ in\ cash|loure\ pass\ benefits\ in\ cash|loure\ pass\ benefit\ by\ cheque|loure\ pass\ benefits\ by\ cheque|loure\ pass\ benefit\ by\ check|loure\ pass\ benefits\ by\ check|loure\ pass\ benefit\ via\ bank\ transfer|loure\ pass\ benefits\ via\ bank\ transfer|loure\ pass\ benefit\ by\ bank\ transfer|loure\ pass\ benefits\ by\ bank\ transfer|loure\ pass\ benefit\ direct\ deposit|loure\ pass\ benefits\ direct\ deposit|loure\ pass\ benefit\ in\ advance|loure\ pass\ benefits\ in\ advance|loure\ pass\ benefit\ in\ arrears|loure\ pass\ benefits\ in\ arrears|loure\ pass\ benefit\ upfront|loure\ pass\ benefits\ upfront|loure\ pass\ benefit\ on\ payday|loure\ pass\ benefits\ on\ payday|loure\ pass\ benefit\ paid\ monthly|loure\ pass\ benefits\ paid\ monthly|loure\ pass\ benefit\ paid\ weekly|loure\ pass\ benefits\ paid\ weekly|loure\ pass\ benefit\ paid\ annually|loure\ pass\ benefits\ paid\ annually|a\ loure\ pass\ benefit\ paid\ in\ cash|the\ loure\ pass\ benefit\ paid\ in\ cash|loure\-pass\-benefit\ paid\ in\ cash|loure\-pass\-benefits\ paid\ in\ cash|loure\ pass\ benefit;\ paid|loure\ pass\ benefits;\ paid|loure\ pass\ benefit;\ funded|loure\ pass\ benefits;\ funded|\$36\ loure\ pass\ benefit|\$36\ loure\ pass\ benefits|\$56\ loure\ pass\ benefit|\$56\ loure\ pass\ benefits|\$76\ loure\ pass\ benefit|\$76\ loure\ pass\ benefits|\$96\ loure\ pass\ benefit|\$96\ loure\ pass\ benefits|\$160\ loure\ pass\ benefit|\$160\ loure\ pass\ benefits|\$215\ loure\ pass\ benefit|\$215\ loure\ pass\ benefits|loure\ pass\ benefit\ vouchers\ paid|loure\ pass\ benefit\ credits\ paid|loure\ pass\ benefit\ tickets\ paid|loure\ pass\ benefit\ passes\ paid|loure\ pass\ benefit\ allowances\ paid|loure\ pass\ benefit\ \(paid\)|loure\ pass\ benefits\ \(paid\)|loure\ pass\ benefit\ \(funded\)|loure\ pass\ benefits\ \(funded\)|loure\ pass\ benefit\ \$570|loure\ pass\ benefits\ \$570|loure\ pass\ benefit\ of\ up\ to\ \$570|loure\ pass\ benefit\ worth\ \$570|loure\ pass\ benefit\ every\ afternoon|loure\ pass\ benefit\ every\ night|loure\ pass\ benefit\ worth\ 88\ dollars|loure\ pass\ benefit\ worth\ 108\ dollars|loure\ pass\ benefit\ on\ top\ of\ stipend|loure\ pass\ benefit\ after\ fifteen\ months|loure\ pass\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
