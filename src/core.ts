/**
 * Pure parts of the recorder: text diffs, replay and masking; the same code as in pi-typing-recorder, plus pasted-text
 * placeholders. All positions and lengths count Unicode code points, so Python can replay them directly.
 */

export type Op =
	| "type" // inserted by a key press (IME commits arrive here too)
	| "delete" // backspace, delete, delete word or line
	| "paste"
	| "complete" // accepted an autocomplete item
	| "undo"
	| "yank"
	| "history" // recalled an earlier prompt
	| "replace" // a key press that both removed and inserted text
	| "external" // text changed without a key press: external editor, restored queue, pasted image path
	| "move"; // only the cursor moved

/** At `t` ms after the first event, remove `del` characters at `pos` and insert `ins` there. `cur` = cursor after. */
export interface TypingEvent {
	t: number;
	op: Op;
	pos: number;
	del: number;
	ins: string;
	cur: number;
}

const chars = (s: string): string[] => Array.from(s);
export const length = (s: string): number => chars(s).length;

/** The single edit from `before` to `after`. The cursor settles which of several equal letters was typed. */
export function diff(before: string, after: string, cursor: number): { pos: number; del: number; ins: string } {
	const a = chars(before);
	const b = chars(after);
	const maxSuffix = Math.min(a.length, b.length, Math.max(0, b.length - cursor));
	let suffix = 0;
	while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
	const maxPrefix = Math.min(a.length, b.length) - suffix;
	let prefix = 0;
	while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix++;
	return { pos: prefix, del: a.length - suffix - prefix, ins: b.slice(prefix, b.length - suffix).join("") };
}

/** Array.splice without its argument limit, which a large paste would exceed. */
const splice = <T>(list: T[], pos: number, del: number, add: T[]): T[] =>
	pos === list.length && add.length < 1000
		? (list.push(...add), list)
		: list.slice(0, pos).concat(add, list.slice(pos + del));

export function replay(events: TypingEvent[]): string {
	let text: string[] = [];
	for (const e of events) text = splice(text, e.pos, e.del, chars(e.ins));
	return text.join("");
}

/** [ms, text] after every edit. */
export function states(events: TypingEvent[]): [number, string][] {
	let text: string[] = [];
	return events.map((e) => {
		text = splice(text, e.pos, e.del, chars(e.ins));
		return [e.t, text.join("")];
	});
}

// ---------------------------------------------------------------- masking

const MASK = "█";
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Group 1, when present, is the part to hide; otherwise the whole match is. */
const SENSITIVE: RegExp[] = [
	/\bsk-[\w-]{8,}/dg,
	/\bhf_[A-Za-z0-9]{8,}/dg,
	/\bgh[pousr]_[A-Za-z0-9]{8,}/dg,
	/\bgithub_pat_\w{8,}/dg,
	/\bAKIA[0-9A-Z]{12,}/dg,
	/\bAIza[\w-]{20,}/dg,
	/\bxox[baprs]-[\w-]{8,}/dg,
	/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/dg,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/dg,
	/\bBearer\s+([\w.~+/-]{12,})/dgi,
	/(?:api[_-]?key|secret|token)["']?\s*[=:]\s*["']?([\w\-./+]{16,})/dgi,
	/(?:password|passwd)["']?\s*[=:]\s*["']?([^\s"']{4,})/dgi,
	/:\/\/[^\s:@/]+:([^\s@/]+)@/dg,
	/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/dg,
];
/** The account name to hide in home paths; a hooks module has no os.userInfo(), so the caller reads it from HOME. */
export function hideAccount(user: string) {
	if (user.length > 1) SENSITIVE.push(new RegExp(`/(?:home|Users)/(${esc(user)})(?![\\w-])`, "dg"));
}

/** UTF-16 spans of secrets, email addresses and the account name in home paths. */
function sensitiveSpans(text: string): [number, number][] {
	const spans: [number, number][] = [];
	for (const re of SENSITIVE)
		for (const m of text.matchAll(re)) {
			const at = m.indices?.[1] ?? m.indices?.[0];
			if (at) spans.push(at);
		}
	return spans;
}

const hide = (c: string) => (/\s/.test(c) ? c : MASK);

/** Replaces each sensitive character with █, so lengths and positions stay the same. */
export function mask(text: string): string {
	const spans = sensitiveSpans(text).sort((x, y) => x[0] - y[0]);
	let out = "";
	let at = 0;
	for (const [a, b] of spans) {
		if (b <= at) continue;
		const from = Math.max(a, at);
		out += text.slice(at, from) + chars(text.slice(from, b)).map(hide).join("");
		at = b;
	}
	return out + text.slice(at);
}

export function maskDeep(value: unknown, maxChars: number): unknown {
	if (typeof value === "string") return clip(mask(value), maxChars);
	if (Array.isArray(value)) return value.map((v) => maskDeep(v, maxChars));
	if (value && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, maxChars)]));
	return value;
}

export const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/**
 * Masks a typing process. A secret typed key by key is spread over many events, and may have been deleted again
 * before submit, so the text is rebuilt and checked whenever the person stops appending and once at the end.
 */
export function maskEvents(events: TypingEvent[]): TypingEvent[] {
	const ins = events.map((e) => chars(e.ins));
	let text: { c: string; e: number; i: number }[] = [];
	const check = () => {
		const s = text.map((x) => x.c).join("");
		const spans = sensitiveSpans(s);
		if (!spans.length) return;
		let at = 0;
		for (const x of text) {
			if (spans.some(([a, b]) => at >= a && at < b)) ins[x.e]![x.i] = hide(x.c);
			at += x.c.length;
		}
	};
	let appendAt = 0;
	let dirty = false;
	events.forEach((e, k) => {
		if (e.op === "move") return;
		if (dirty && (e.del > 0 || e.pos !== appendAt)) {
			check();
			dirty = false;
		}
		const added = chars(e.ins).map((c, i) => ({ c, e: k, i }));
		text = splice(text, e.pos, e.del, added);
		appendAt = e.pos + added.length;
		if (added.length) dirty = true;
	});
	check();
	return events.map((e, k) => ({ ...e, ins: ins[k]!.join("") }));
}

// ---------------------------------------------------------------- pasted text

/**
 * Claude Code shows a long paste as a placeholder, "[Pasted text #1 +6 lines]", and sends the text itself, usually
 * between <pasted_content> tags.
 */
const PLACEHOLDER = /\[(?:Pasted text|\.\.\.Truncated text) #\d+[^\]]*\]/g;

/**
 * Whether the text `box` in the input box was sent as `sent`: undefined if not, else what each placeholder stood for.
 */
export function pastedTexts(box: string, sent: string): Map<string, string> | undefined {
	const found = [...new Set(box.match(PLACEHOLDER))];
	if (!found.length) return box.trim() === sent.trim() ? new Map() : undefined;
	const typed = box.split(PLACEHOLDER).map((s) => esc(s.trim()));
	const pasted = (id: number) =>
		`(?:<pasted_content id="[^"]*">\\n(?<a${id}>[^]*?)\\n</pasted_content id="[^"]*">|(?<b${id}>[^]*?))`;
	const names = box.match(PLACEHOLDER)!;
	const m = sent.match(new RegExp(`^\\s*${typed.map((s, i) => (i ? `${pasted(i)}\\s*${s}` : s)).join("\\s*")}\\s*$`));
	return m ? new Map(names.map((name, i) => [name, m.groups![`a${i + 1}`] ?? m.groups![`b${i + 1}`]!])) : undefined;
}

/** The same events with every known placeholder replaced by its text. */
export function expandPastes(events: TypingEvent[], pastes: Map<string, string>): TypingEvent[] {
	if (!pastes.size) return events;
	// One entry per character of the box; the first character of a placeholder holds the whole pasted text.
	let text: string[] = [];
	const size = (from: number, to: number) => text.slice(from, to).reduce((n, s) => n + length(s), 0);
	return events.map((e) => {
		const ins: string[] = [];
		let at = 0;
		for (const m of e.ins.matchAll(PLACEHOLDER)) {
			const pasted = pastes.get(m[0]);
			if (pasted === undefined) continue;
			ins.push(...chars(e.ins.slice(at, m.index)), pasted, ...Array<string>(length(m[0]) - 1).fill(""));
			at = m.index + m[0].length;
		}
		ins.push(...chars(e.ins.slice(at)));
		const pos = size(0, e.pos);
		const del = size(e.pos, e.pos + e.del);
		text = splice(text, e.pos, e.del, ins);
		return { ...e, pos, del, ins: ins.join(""), cur: size(0, e.cur) };
	});
}
