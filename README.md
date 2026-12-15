# Claude Code typing recorder

Records how a person types each prompt in **Claude Code** (keys, pauses, deletions, pastes), paired with what Claude
then did and answered. Works in the terminal and in local Code sessions of the Claude desktop app. Installing it is the
opt-in: it records from the first start, local files only, nothing is uploaded.

Records have the same structure as those of the [Pi](https://github.com/chengqiArchy/pi-typing-recorder) and
[Codex](https://github.com/chengqiArchy/codex-typing-recorder) recorders (`typing_record_v1`), so all can go into one
dataset and `tools/typing_records.py` reads all of them. Here `claude_version` stands where Pi has `pi_version`, followed
by `surface`: `terminal` or `desktop`.

## Install

Needs Claude Code 2.1.330 or later (`claude --version`).

```sh
claude plugin install typing-recorder --marketplace chengqiArchy/claude-typing-recorder
```

Then start `claude` as always: there is no separate command. Recording starts at once; the first start shows what is
saved and how to stop. While it records, the line under the prompt says `typing-recorder: recording, N saved`.

**Is it working?** Type a few letters: the line changes to `this prompt: edits 3, deleted 0` and counts up with each
key. After the answer, send `/typing replay`: your last prompt types itself again in that line, at the speed you typed it
(sped up to about 20 s if it took longer).
`/typing off` stops it, also for later sessions, until `/typing on`.

The desktop app uses the same installation and records its local Code sessions too. On and off are shared between the
terminal and the app.

| Command | Effect |
|---|---|
| `/typing` | State, number of records, where they are |
| `/typing on` / `off` | Start or stop recording; `off` also drops the prompt in progress |
| `/typing show` | Summary of the last record |
| `/typing replay` | Replays the last prompt's typing in the status line |
| `/typing delete` | Delete the last record, or the one being answered now |
| `/typing export [file]` | Write all records to one file to hand in |

```sh
python3 tools/typing_records.py FILE.jsonl             # check and list records
python3 tools/typing_records.py --play ID FILE.jsonl   # replay one prompt at its real speed
```

Update with `claude plugin update typing-recorder@typing-recorder`, remove with `claude plugin uninstall
typing-recorder@typing-recorder`. Records stay in `~/.claude/typing-recorder` until you delete them.

## Record

One JSON object per file in `~/.claude/typing-recorder/records/`. Positions and lengths count Unicode code points.

| Field | Meaning |
|---|---|
| `prompt` | Text as it stood in the input box, with long pastes written out |
| `prompt_sent` | Only if Claude Code sent something else, such as `<pasted_content>` tags around a long paste |
| `prev_answer` | End of Claude's previous answer (up to 4000 characters) |
| `participant`, `session`, `project`, `turn_index` | Random person id, session, hashed folder, earlier prompts in the session |
| `timestamp`, `claude_version`, `surface`, `platform` | Time of the first key, version, where it was typed, operating system |
| `typing.events[]` | `t` ms since the first key; at `pos` remove `del` characters, insert `ins`; cursor then at `cur` |
| `typing.events[].op` | `type` `delete` `paste` `complete` `undo` `yank` `history` `replace` `external` `move` |
| `typing.submit_ms` | First key to submit |
| `typing.since_prev_answer_ms` | End of the previous run to the first key; null if Claude was working or had not run |
| `typing.replay_ok` | Whether the events rebuild the prompt exactly. **Use only records where it is true** |
| `answer.status` | `completed` `interrupted` (a new message came in) `aborted` `error` `incomplete` `not_delivered` |
| `answer.delivery` | `prompt`, or sent while Claude worked: `steer` (into the running turn), `followUp` (after it) |
| `answer.steps[]` | Texts and tool calls in order; `t_s`, `end_s` and `delivered_s` count seconds from submit |
| `answer.final_answer`, `answer.usage` | Last text, tokens |

Tool results are not saved, only their length. For the first N characters, set `tool_result_chars` to N in
`~/.claude/typing-recorder/config.json`. A tool's `duration_s` includes the time a permission question was open.

## Privacy

- Not saved: cleared drafts, `!` commands, commands such as `/model`, Claude's thinking, subagents' work.
  Commands that ask Claude something, such as a skill, are prompts and are saved.
- Common key formats, email addresses and the account name in home paths become `█`, also when typed and deleted again.
  This can miss things. Participants should look at their export before handing it in, and send it privately: never
  attach records to an issue here.
- Deleted and pasted text is part of the record. The notice at the first start says so.

## Limits

- **Time** is when the recorder hears of the edit. In a test with 4 prompts of 30 keys in the terminal, gaps between keys
  were off by 0.3 ms (median; 95% under 5 ms, at most 17 ms). The desktop app reports its box once per screen frame, so
  keys less than about 17 ms apart become one event.
- **Text without a key** is a paste, several keys read at once, or an input method's phrase. Up to 3 characters, or up to
  30 characters without any ASCII, count as `type`, the rest as `paste`. A short Chinese paste therefore looks typed.
  Letters typed into the input method (pinyin) are never visible.
- **Desktop app:** a recalled earlier prompt looks like a `paste`, and an edit the app makes itself is seen only at the
  next key. Only local Code sessions were considered, not cloud or
  SSH sessions or normal chats.
- A killed Claude Code (SIGKILL) loses the prompt in progress.

## Test

```sh
node --test tests/core.test.ts                     # diff, replay, masking
python3 -m unittest tests/test_claude.py           # types into the installed Claude Code; the model is a local stand-in
```

Tested on Linux with Claude Code 2.1.330, 2.1.335, 2.1.337, 2.1.346 and 2.1.347. The desktop tests speak the app's protocol to Claude Code;
they do not open the app.
