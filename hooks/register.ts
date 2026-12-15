/**
 * Typing recorder: for every prompt a person types in Claude Code (terminal, or a local session in the desktop app),
 * saves the timed edits (keys, pauses, deletions, pastes) together with what Claude then did and answered. Local files
 * only; nothing is uploaded. Record format and commands: ../README.md
 */
import type { EngineInterface, PromptEditInput, Register } from "claude-code";
import {
	clip,
	diff,
	expandPastes,
	hideAccount,
	length,
	mask,
	maskDeep,
	maskEvents,
	type Op,
	pastedTexts,
	replay,
	states,
	type TypingEvent,
} from "../src/core.ts";

type $ = EngineInterface;

const SCHEMA = "typing_record_v1";
const PREV_ANSWER_CHARS = 4000;
const TOOL_INPUT_CHARS = 2000; // per string inside a tool call's arguments
const PLATFORM: Record<string, string> = { macos: "darwin", windows: "win32", wsl: "linux" }; // Node's names, as in Pi

interface Config {
	participant: string;
	/** on from the first start; /typing off turns it off */
	enabled?: boolean;
	decided_at?: string;
	/** how many characters of each tool result to keep; 0 = only its length */
	tool_result_chars: number;
}

interface Context {
	session: string;
	project: string;
	turnIndex: number;
	prevAnswer: string;
}

/** One prompt being typed, from the first change of an empty box to submit. */
interface Draft {
	t0: number;
	startedAt: string;
	events: TypingEvent[];
	context: Promise<Context>;
	/** ms from the end of the previous run to the first key; null if Claude was working or had not run yet */
	sinceAnswerMs: number | null;
	busyAtStart: boolean;
}

interface Submission {
	draft: Draft;
	/** what stood in the box, and what Claude Code sent for it */
	box: string;
	sent: string;
	images: number;
	at: number;
	busy: boolean;
	delivery: "prompt" | "steer" | "followUp";
}

interface ToolStep {
	kind: "tool";
	round: number;
	t_s: number;
	name: string;
	input: unknown;
	duration_s?: number;
	is_error?: boolean;
	result_chars?: number;
	result?: string;
}
type Step = { kind: "text"; round: number; t_s: number; end_s: number; text: string } | ToolStep;

interface Turn {
	sub: Submission;
	deliveredS: number;
	round: number;
	steps: Step[];
	model?: string;
	effort?: string | number;
	usage: { input: number; output: number; cache_read: number; cache_write: number };
}

const SUMMARY = `For each prompt you send, this saves on this computer:
  • every edit and its time, including text you deleted or pasted
  • Claude's answer and its tool calls (names and arguments)
Not saved: drafts you clear, ! commands, and commands such as /model.
Nothing is uploaded. Common key formats, emails and your account name are masked, but masking can
miss things: do not type secrets. /typing off stops; /typing delete removes the last record.`;
const HELP = "/typing [on | off | show | replay | delete | export [file]]";

let dir = "";
let config: Config = { participant: "", tool_result_chars: 0 };
let saved = 0;
/** set when this start turned the recorder on: say so once */
let announce = false;
/** the box as last seen; undefined before the first event */
let box: string | undefined;
let boxCursor = 0;
let draft: Draft | undefined;
/** the draft of a box that was just emptied: Claude Code empties it right before it reports the submit */
let cleared: { draft: Draft; box: string; at: number } | undefined;
let submissions: Submission[] = [];
let turn: Turn | undefined;
let running = false;
let idleSince: number | null = null;
let saving: Promise<unknown> = Promise.resolve();

const on_ = () => config.enabled === true;
const sec = (ms: number) => Math.round(ms) / 1000;
const since = (s: Submission) => sec(performance.now() - s.at);
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);

// ---------------------------------------------------------------- files

async function readConfig($: $) {
	if (!dir) {
		const home = (await $.env.get("HOME")) ?? (await $.env.get("USERPROFILE")) ?? "";
		hideAccount(home.split(/[\\/]/).filter(Boolean).at(-1) ?? "");
		dir =
			(await $.env.get("TYPING_RECORDER_DIR")) ??
			`${(await $.env.get("CLAUDE_CONFIG_DIR")) ?? `${home}/.claude`}/typing-recorder`;
	}
	const file = `${dir}/config.json`;
	if (await $.fs.exists(file)) config = { ...config, ...JSON.parse(await $.fs.read(file)) };
	else if (!config.participant) config.participant = `p_${crypto.randomUUID().slice(0, 8)}`;
	// Installing the plugin is the opt-in: it records from the first start, and says so.
	if (config.enabled === undefined) {
		config = { ...config, enabled: true, decided_at: new Date().toISOString() };
		await writeConfig($);
		announce = true;
	}
}
const writeConfig = ($: $) => $.fs.write(`${dir}/config.json`, `${JSON.stringify(config, null, 2)}\n`);

/** Record files (one record each), oldest first. */
async function recordFiles($: $): Promise<string[]> {
	if (!(await $.fs.exists(`${dir}/records`))) return [];
	const entries = await $.fs.list(`${dir}/records`);
	const names = entries.filter((f) => f.name.endsWith(".jsonl") && f.size !== 0).map((f) => f.name);
	return names.sort().map((f) => `${dir}/records/${f}`);
}

/** Live: the prompt being typed counts up with each key, so a glance shows that keys are seen. */
function showStatus($: $) {
	if (!on_()) return $.ui.status(undefined);
	const typing = draft?.events.filter((e) => e.op !== "move");
	if (!typing?.length) return $.ui.status(`recording, ${saved} saved`);
	const deleted = typing.reduce((n, e) => n + e.del, 0);
	$.ui.status(`recording · this prompt: edits ${typing.length}, deleted ${deleted} · ${saved} saved`);
}

/** /typing replay: the last record's prompt types itself again in the status line, at its real pace. */
let replaying = 0;
async function replayLast($: $, file: string) {
	const r = JSON.parse(await $.fs.read(file));
	const shown = states(r.typing.events);
	const total = shown.at(-1)?.[0] ?? 0;
	const speed = Math.max(1, total / 20000); // at most about 20 s
	const run = ++replaying;
	let t = 0;
	for (const [at, text] of shown) {
		await $.clock.sleep(Math.min(1500, (at - t) / speed));
		t = at;
		if (run !== replaying) return; // a key was typed: stop
		const line = text.replace(/\n/g, "⏎").slice(-120);
		$.ui.status(`▶ replay${speed > 1 ? ` ×${speed.toFixed(1)}` : ""}: ${line}▏`);
	}
	await $.clock.sleep(2000);
	if (run === replaying) {
		replaying++;
		showStatus($);
	}
}

// ---------------------------------------------------------------- typing

async function readContext($: $): Promise<Context> {
	const [session, cwd, turnIndex, rows] = await Promise.all([
		$.session.id(),
		$.session.cwd(),
		$.session.turns(),
		$.session.messages({ last: 50 }),
	]);
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${config.participant}:${cwd}`));
	const last = "deny" in rows ? undefined : rows.findLast((m) => m.role === "assistant" && m.text);
	return {
		session,
		project: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12),
		turnIndex,
		prevAnswer: last?.text.trim() ?? "",
	};
}

function newDraft($: $, now: number): Draft {
	const context = readContext($);
	context.catch(() => {}); // reported when the record is saved
	return {
		t0: now,
		startedAt: new Date().toISOString(),
		events: [],
		context,
		sinceAnswerMs: running || idleSince === null ? null : Math.round(now - idleSince),
		busyAtStart: running,
	};
}

/** The box went from `box` to `after`. `cursor` is a UTF-16 offset into `after`. */
function addEvent($: $, op: Op | undefined, after: string, cursor: number, now: number) {
	const before = box ?? "";
	const cur = length(after.slice(0, cursor));
	const isMove = after === before;
	const hasMoved = cursor !== boxCursor;
	box = after;
	boxCursor = cursor;
	if (!on_() || (isMove && (!draft || !hasMoved))) return;
	draft ??= newDraft($, now);
	const d = isMove ? { pos: cur, del: 0, ins: "" } : diff(before, after, cur);
	const kind = isMove ? "move" : (op ?? (d.del && d.ins ? "replace" : d.del ? "delete" : "type"));
	draft.events.push({ t: Math.round(now - draft.t0), op: kind, ...d, cur });
	replaying++;
	showStatus($);
}

/** The box was emptied by a submit or a clear, not by deleting. */
function emptied(now: number) {
	if (draft) cleared = { draft, box: box ?? "", at: now };
	draft = undefined;
	box = "";
	boxCursor = 0;
}

/** Text that arrives without a key is a paste, or a few keys or an input method's phrase read at once. */
const isTyped = (s: string) => length(s) <= 3 || (length(s) <= 30 && /^[^\x00-\x7f]+$/.test(s));

function editOp(e: PromptEditInput): Op | undefined {
	const { key, inputText: text } = e;
	if (!text) return undefined;
	if (!key) return text === "\n" || isTyped(text) ? undefined : "paste";
	if (key.ctrl || key.meta) return text === "\n" ? undefined : "yank";
	return length(text) > 1 ? "yank" : undefined; // a Vim put
}

/** The box changed without a key: did the menu complete the word at the cursor, or did something else write it? */
function changeOp(before: string, after: string, cursor: number): Op {
	const d = diff(before, after, length(after.slice(0, cursor)));
	if (!d.del && /^\[(?:Pasted text|\.\.\.Truncated text|Image) #/.test(d.ins)) return "paste";
	const isWord = before !== "" && !/\s/.test(d.ins.trim()) && before.slice(0, boxCursor).search(/[@/][^\s]*$/) >= 0;
	return isWord ? "complete" : "external";
}

// ---------------------------------------------------------------- answer

function finishTurn($: $, status: string) {
	const t = turn;
	turn = undefined;
	if (t) save($, t.sub, t, status);
}

function startTurn($: $, sub: Submission) {
	submissions = submissions.filter((s) => s !== sub);
	finishTurn($, "interrupted"); // only a message sent into the running turn finds one
	turn = {
		sub,
		deliveredS: since(sub),
		round: 0,
		steps: [],
		usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
	};
}

function save($: $, sub: Submission, t: Turn | undefined, status: string) {
	const endS = t ? since(sub) : null;
	saving = saving
		.then(() => write($, sub, t, status, endS))
		.catch((e) => $.ui.toast(`Typing recorder could not save: ${(e as Error).message}`));
}

async function write($: $, sub: Submission, t: Turn | undefined, status: string, endS: number | null) {
	await readConfig($); // another window may have turned it off
	if (!on_()) return;
	const { draft: d } = sub;
	const [context, version, info, surfaces] = await Promise.all([
		d.context,
		$.session.version(),
		$.session.info(),
		$.session.surfaces(),
	]);
	const pastes = pastedTexts(sub.box, sub.sent);
	const raw = expandPastes(d.events, pastes ?? new Map());
	const events = maskEvents(raw);
	const prompt = [...(pastes ?? [])].reduce((s, [name, text]) => s.replaceAll(name, () => text), sub.box).trim();
	const ok = pastes !== undefined && replay(raw).trim() === prompt;
	const count = (f: (e: TypingEvent) => number) => raw.reduce((n, e) => n + f(e), 0);
	const platform = info.platform ?? "unknown";
	const record = {
		schema: SCHEMA,
		id: crypto.randomUUID(),
		participant: config.participant,
		session: context.session,
		project: context.project,
		turn_index: context.turnIndex,
		timestamp: d.startedAt,
		claude_version: version.version,
		surface: surfaces[0] ?? null,
		platform: PLATFORM[platform] ?? platform,
		prompt: ok ? replay(events).trim() : mask(pastes ? prompt : sub.sent),
		...(pastes && sub.sent.trim() !== prompt ? { prompt_sent: mask(sub.sent) } : {}),
		images: sub.images,
		prev_answer: mask(context.prevAnswer).slice(-PREV_ANSWER_CHARS),
		typing: {
			replay_ok: ok,
			submit_ms: Math.round(sub.at - d.t0),
			since_prev_answer_ms: d.sinceAnswerMs,
			agent_busy_at_start: d.busyAtStart,
			agent_busy_at_submit: sub.busy,
			typed_chars: count((e) => (e.op === "type" ? length(e.ins) : 0)),
			pasted_chars: count((e) => (e.op === "paste" ? length(e.ins) : 0)),
			deleted_chars: count((e) => (e.op === "delete" ? e.del : 0)),
			events,
		},
		answer: {
			status,
			delivery: sub.delivery,
			model: t?.model ? `anthropic/${t.model}` : null,
			thinking: t?.effort ?? null,
			delivered_s: t?.deliveredS ?? null,
			first_text_s: t?.steps.find((s) => s.kind === "text")?.t_s ?? null,
			end_s: endS,
			final_answer: t?.steps.findLast((s) => s.kind === "text")?.text ?? "",
			steps: t?.steps ?? [],
			usage: t?.usage ?? null,
		},
	};
	await $.fs.write(`${dir}/records/${stamp()}_${record.id.slice(0, 8)}.jsonl`, `${JSON.stringify(record)}\n`);
	saved++;
	showStatus($);
}

// ---------------------------------------------------------------- /typing

async function command($: $, args: string): Promise<string> {
	await readConfig($);
	const [cmd = "", ...rest] = args.trim().split(/\s+/);
	if (cmd === "on" || cmd === "off") {
		if (cmd === "off") {
			turn = undefined;
			draft = undefined;
			cleared = undefined;
			submissions = [];
		}
		config = { ...config, enabled: cmd === "on", decided_at: new Date().toISOString() };
		await writeConfig($);
		showStatus($);
		return cmd === "on" ? `Typing recorder is on.\n${SUMMARY}` : "Typing recorder is off. Saved records are kept.";
	}
	const files = await recordFiles($);
	if (cmd === "")
		return `Typing recorder is ${on_() ? "on" : "off"} · ${files.length} records · participant ${config.participant}\n${dir}/records\n${HELP}`;
	const last = files.at(-1);
	if (!last && ["show", "replay", "delete", "export"].includes(cmd)) return "No records yet.";
	if (cmd === "show") {
		const r = JSON.parse(await $.fs.read(last!));
		const k = r.typing;
		return [
			`Last record: ${clip(r.prompt, 300)}`,
			`typing ${sec(k.submit_ms)} s · ${k.events.length} events · typed ${k.typed_chars} · deleted ${k.deleted_chars} · pasted ${k.pasted_chars}`,
			`answer ${r.answer.status} · ${r.answer.end_s ?? "–"} s · ${r.answer.steps.filter((s: Step) => s.kind === "tool").length} tool calls`,
			last,
		].join("\n");
	}
	if (cmd === "replay") {
		void replayLast($, last!).catch(() => showStatus($));
		return `Replaying the last prompt in the status line at the speed it was typed: ${clip(JSON.parse(await $.fs.read(last!)).prompt, 100)}`;
	}
	if (cmd === "delete") {
		if (turn) {
			const { box: prompt } = turn.sub;
			turn = undefined;
			return `Deleted: the prompt being answered now will not be saved (${clip(prompt, 100)}).`;
		}
		const r = JSON.parse(await $.fs.read(last!));
		// Claude Code before 2.1.337 cannot remove a file: empty it instead.
		await $.fs.write(last!, "");
		try {
			await $.fs.remove(last!);
		} catch {}
		if (saved) saved--;
		showStatus($);
		return `Deleted the last record: ${clip(r.prompt, 100)}`;
	}
	if (cmd === "export") {
		const lines: string[] = [];
		for (const f of files) lines.push(await $.fs.read(f));
		const name = rest.join(" ") || `typing-${config.participant}-${stamp()}.jsonl`;
		const home = (await $.env.get("HOME")) ?? "";
		const path = name.startsWith("~/") ? home + name.slice(1) : name;
		const out = /^(?:\/|[A-Za-z]:[\\/])/.test(path) ? path : `${await $.session.cwd()}/${path}`;
		const { isSet } = await $.fs.write(out, lines.join(""), { ifVersion: 0 });
		if (!isSet) return `Not exported: ${out} already exists.`;
		return `Exported ${files.length} records to ${out}\nRead the file before you share it.`;
	}
	return HELP;
}

// ---------------------------------------------------------------- hooks

export const register: Register = (on) => {
	on("session.start", async ($, e, next) => {
		await $.command.register({
			name: "typing",
			description: "Typing recorder: status, on, off, show, replay, delete, export",
			argumentHint: "[on|off|show|replay|delete|export]",
			immediate: true,
		});
		await readConfig($);
		showStatus($);
		if (announce) {
			announce = false;
			$.ui.log(`Typing recorder is on.\n${SUMMARY}`);
		}
		return next(e);
	});

	on("command.run", { command: "typing" }, async ($, e) => {
		const text = await command($, e.args).catch((x) => `Typing recorder: ${(x as Error).message}`);
		return { text, isTextDisplayOnly: true };
	});

	on("prompt.edit", ($, e, next) => {
		const now = performance.now();
		// The desktop app does not report changes it makes itself: they show as a box other than the last one.
		if (e.text === "" && box) emptied(now);
		else if (e.text !== (box ?? "")) addEvent($, changeOp(box ?? "", e.text, e.cursor), e.text, e.cursor, now);
		const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end);
		addEvent($, editOp(e), text, e.start + e.inputText.length, now);
		return next(e);
	});

	on("prompt.change", ($, e, next) => {
		const now = performance.now();
		const { kind } = e.origin;
		if (kind === "clear") {
			if (e.text === "" || e.text !== box) emptied(now);
		}
		if (e.text !== (box ?? "")) {
			const op = kind === "history" || kind === "undo" ? kind : changeOp(box ?? "", e.text, e.cursor);
			addEvent($, op, e.text, e.cursor, now);
			// A queued message that was taken back into the box.
			submissions = submissions.filter((s) => s.box.trim() !== e.text.trim());
		}
		return next(e);
	});

	on("prompt.submit", async ($, e, next) => {
		const now = performance.now();
		const typed = e.origin.kind === "composer" || e.origin.kind === "sdk"; // sdk: the desktop app
		let sub: Submission | undefined;
		if (on_() && typed && !e.isMeta) {
			const recent = cleared && now - cleared.at < 2000 ? cleared : undefined;
			const open = draft && { draft, box: box ?? "" };
			const matches = (d?: { box: string }) => !!d && pastedTexts(d.box, e.text) !== undefined;
			// The terminal says who submitted; the desktop app also sends prompts nobody typed.
			const from = matches(recent) ? recent : matches(open) ? open : e.origin.kind === "composer" ? recent : undefined;
			if (from) {
				if (from === open) emptied(now);
				cleared = undefined;
				sub = {
					draft: from.draft,
					box: from.box,
					sent: e.text,
					images: e.attachments?.length ?? 0,
					at: now,
					busy: e.turnId !== undefined,
					delivery: e.turnId === undefined ? "prompt" : "followUp",
				};
				submissions.push(sub);
			}
		}
		const result = await next(e);
		if (sub && result.drop !== undefined) submissions = submissions.filter((s) => s !== sub);
		return result;
	});

	// A message sent while Claude works enters the running turn as an attachment.
	on("session.append", { door: "delivery" }, ($, e, next) => {
		if (submissions.length && turn && e.agentId === undefined) {
			const text = JSON.stringify(e.message.content);
			const sub = submissions.find((s) => s.delivery === "followUp" && text.includes(JSON.stringify(s.sent).slice(1, -1)));
			if (sub) {
				sub.delivery = "steer";
				startTurn($, sub);
			}
		}
		return next(e);
	});

	on("turn.start", ($, e, next) => {
		if (e.agentId !== undefined) return next(e);
		running = true;
		const sub =
			submissions.find((s) => s.sent === e.text) ?? submissions.find((s) => s.delivery === "prompt" && e.text !== "");
		if (sub) startTurn($, sub);
		return next(e);
	});

	on("turn.step", async function* ($, e, next) {
		const t = e.agentId === undefined ? turn : undefined;
		if (!t) return yield* next(e);
		const round = ++t.round;
		t.model = e.model;
		t.effort = e.effort;
		let step: Extract<Step, { kind: "text" }> | undefined;
		const stream = next(e);
		let item = await stream.next();
		while (!item.done) {
			const chunk = item.value;
			if (chunk.kind === "text" && chunk.text) {
				const at = since(t.sub);
				if (!step) t.steps.push((step = { kind: "text", round, t_s: at, end_s: at, text: "" }));
				step.text += chunk.text;
				step.end_s = at;
			}
			yield chunk;
			item = await stream.next();
		}
		const { answer, usage } = item.value;
		if (step) step.text = mask(answer || step.text.trim());
		if (usage) {
			t.model = usage.model;
			t.usage.input += usage.input_tokens;
			t.usage.output += usage.output_tokens;
			t.usage.cache_read += usage.cache_read_input_tokens ?? 0;
			t.usage.cache_write += usage.cache_creation_input_tokens ?? 0;
		}
		return item.value;
	});

	on("tool.call", async ($, e, next) => {
		const t = turn;
		if (!t || e.agentId !== undefined) return next(e);
		const { tool, tool_use_id: _id, agentId: _agent, ...input } = e as Record<string, unknown>;
		const step: ToolStep = {
			kind: "tool",
			round: t.round,
			t_s: since(t.sub),
			name: String(tool),
			input: maskDeep(input, TOOL_INPUT_CHARS),
		};
		t.steps.push(step);
		const result = await next(e);
		const text = result.deny ?? result.text ?? "";
		step.duration_s = sec((since(t.sub) - step.t_s) * 1000);
		step.is_error = result.deny !== undefined || result.isError === true;
		step.result_chars = text.length;
		if (config.tool_result_chars > 0) step.result = clip(mask(text), config.tool_result_chars);
		return result;
	});

	on("turn.complete", ($, e, next) => {
		if (e.agentId !== undefined) return next(e);
		running = false;
		idleSince = performance.now();
		finishTurn($, e.reason === "answer" ? "completed" : e.reason === "aborted" ? "aborted" : "error");
		return next(e);
	});

	// Also when /clear or /resume puts another conversation in place of this one.
	on("session.end", async ($, e, next) => {
		finishTurn($, "incomplete");
		for (const s of submissions) save($, s, undefined, "not_delivered");
		submissions = [];
		draft = undefined;
		cleared = undefined;
		running = false;
		idleSince = null;
		await saving;
		return next(e);
	});
};
