"""Types into the installed Claude Code, with a local stand-in for the model and a config folder of its own.

  python3 -m unittest tests/test_claude.py                  # needs `claude`; CLAUDE_BIN names another one
"""
import fcntl
import json
import os
import pty
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from typing_records import states  # noqa: E402

CLAUDE = os.environ.get("CLAUDE_BIN", "claude")
KEY = "sk-ant-api03-" + "0" * 80 + "AA"
KEYS = {"left": "\x1b[D", "up": "\x1b[A", "end": "\x1b[F", "back": "\x7f", "enter": "\r", "esc": "\x1b"}


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="typing-recorder-"))
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.work = self.dir / "home" / "someone" / "work"
        self.work.mkdir(parents=True)
        self.config = self.dir / "config"
        self.store = self.config / "typing-recorder"
        self.store.mkdir(parents=True)
        (self.config / ".claude.json").write_text(json.dumps({
            "hasCompletedOnboarding": True, "theme": "dark",
            "customApiKeyResponses": {"approved": [KEY[-20:]], "rejected": []},
            "projects": {str(self.work): {"hasTrustDialogAccepted": True}}}))
        port = self.dir / "port"
        self.model = subprocess.Popen([sys.executable, str(ROOT / "tests/fake_model.py"), str(port)])
        self.addCleanup(self.model.wait)
        self.addCleanup(self.model.kill)
        self.until(lambda: port.exists() and port.read_text())
        self.env = {
            "HOME": str(self.dir / "home" / "someone"), "PATH": os.environ["PATH"], "TERM": "xterm-256color",
            "LANG": "en_US.UTF-8", "CLAUDE_CONFIG_DIR": str(self.config), "ANTHROPIC_API_KEY": KEY,
            "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{port.read_text()}", "DISABLE_AUTOUPDATER": "1",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}

    def consent(self, enabled=True):
        (self.store / "config.json").write_text(json.dumps(
            {"participant": "p_test", "enabled": enabled, "tool_result_chars": 0}))

    def until(self, f, seconds=20):
        end = time.time() + seconds
        while time.time() < end:
            if r := f():
                return r
            time.sleep(0.05)
        self.fail(f"timed out{self.state()}")

    def state(self):
        return ""

    def records(self, n=None):
        def read():
            files = sorted((self.store / "records").glob("*.jsonl"))
            rows = [json.loads(line) for f in files for line in f.read_text().splitlines()]
            return rows if n is None or len(rows) >= n else None
        rows = read() if n is None else self.until(read)
        for r in rows:
            text = ""
            for _, text in states(r):
                pass
            self.assertTrue(r["typing"]["replay_ok"], r["prompt"])
            self.assertEqual(text.strip(), r["prompt"])
        return sorted(rows, key=lambda r: r["timestamp"])


class Terminal(Base):
    def start(self):
        pid, self.fd = pty.fork()
        if pid == 0:
            os.chdir(self.work)
            os.execvpe(CLAUDE, [CLAUDE, "--plugin-dir", str(ROOT)], self.env)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 140, 0, 0))
        self.pid = pid
        self.out = b""
        threading.Thread(target=self.drain, daemon=True).start()
        self.addCleanup(self.stop)

    def drain(self):
        try:
            while data := os.read(self.fd, 65536):
                self.out += data
        except OSError:
            pass

    def state(self):
        return "\n" + self.out[-3000:].decode(errors="replace") if hasattr(self, "out") else ""

    def stop(self):
        try:
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        except (ProcessLookupError, ChildProcessError):
            pass

    def send(self, data, wait=0.1):
        os.write(self.fd, data.encode())
        time.sleep(wait)

    def type(self, text, gap=0.03):
        for c in text:
            self.send(c, gap)

    def keys(self, *names):
        for n in names:
            self.send(KEYS[n])

    def ready(self):
        self.consent()
        self.start()
        self.until(lambda: b"recording" in self.out)
        time.sleep(1.5)

    def test_on_from_first_start(self):
        self.start()
        self.until(lambda: b"Typing recorder is on" in self.out and b"recording" in self.out)
        self.assertIs(json.loads((self.store / "config.json").read_text())["enabled"], True)
        time.sleep(1.5)
        self.type("hello")
        self.until(lambda: b"this prompt: edits 1," in self.out)  # the line counts keys as they come (redrawn in part)
        self.keys("enter")
        self.assertEqual(self.records(1)[0]["prompt"], "hello")
        time.sleep(1)
        self.type("/typing replay")
        self.keys("enter")
        self.until(lambda: "▶ replay:".encode() in self.out and "o▏".encode() in self.out.split("▶ replay:".encode())[-1])

    def test_editing(self):
        self.ready()
        self.type("helo")
        self.keys("back")
        self.type("lo wrld")
        time.sleep(1)
        self.keys("left", "left", "left")
        self.type("o")
        self.keys("end", "enter")
        [r] = self.records(1)
        self.assertEqual(r["prompt"], "hello world")
        k = r["typing"]
        self.assertEqual([e["op"] for e in k["events"]].count("move"), 4)
        self.assertEqual((k["typed_chars"], k["deleted_chars"], k["pasted_chars"]), (12, 1, 0))
        times = [e["t"] for e in k["events"]]
        self.assertAlmostEqual(max(b - a for a, b in zip(times, times[1:])), 1030, delta=80)
        self.assertEqual((r["surface"], r["turn_index"], r["prev_answer"]), ("terminal", 0, ""))
        a = r["answer"]
        self.assertEqual((a["status"], a["delivery"]), ("completed", "prompt"))
        self.assertEqual(a["final_answer"], ("Plain answer. " * 4).strip())
        self.assertEqual(a["usage"], {"input": 10, "output": 5, "cache_read": 3, "cache_write": 2})
        self.assertTrue(0 < a["first_text_s"] < a["end_s"])

    def test_paste_input_method_history_and_secret(self):
        self.ready()
        self.send("\x1b[200~short paste\x1b[201~", 0.3)
        self.send("你好世界", 0.3)
        self.keys("enter")
        self.records(1)
        lines = "\r".join(f"line {i}" for i in range(9))
        self.type("read ")
        self.send(f"\x1b[200~{lines}\x1b[201~", 0.5)
        self.type(" now")
        self.keys("enter")
        self.records(2)
        self.keys("up")
        self.type(" again")
        self.keys("enter")
        self.records(3)
        self.type("key sk-abcdefghijklmnop12 ok")
        self.keys("enter")
        rows = self.records(4)
        self.assertEqual(rows[0]["prompt"], "short paste你好世界")
        self.assertEqual((rows[0]["typing"]["typed_chars"], rows[0]["typing"]["pasted_chars"]), (4, 11))
        pasted = lines.replace("\r", "\n")
        self.assertEqual(rows[1]["prompt"], f"read {pasted} now")
        self.assertIn("pasted_content", rows[1]["prompt_sent"])
        self.assertEqual(rows[1]["typing"]["pasted_chars"], len(pasted))
        self.assertEqual(rows[1]["prev_answer"], rows[0]["answer"]["final_answer"])
        self.assertGreater(rows[1]["typing"]["since_prev_answer_ms"], 0)
        self.assertEqual(rows[2]["typing"]["events"][0]["op"], "history")
        self.assertEqual(rows[3]["prompt"], f"key {'█' * 21} ok")
        self.assertNotIn("abcdef", "".join(e["ins"] for e in rows[3]["typing"]["events"]))

    def test_while_claude_works(self):
        self.ready()
        self.type("use-tool")
        self.keys("enter")
        time.sleep(1.2)
        self.type("steer")
        self.keys("enter")
        self.records(2)
        self.type("go-slow")
        self.keys("enter")
        time.sleep(1)
        self.type("later")
        self.keys("enter")
        self.records(4)
        self.type("go-slow stop")
        self.keys("enter")
        time.sleep(1.2)
        self.keys("esc")
        rows = {r["prompt"]: r["answer"] for r in self.records(5)}
        self.assertEqual({p: (a["status"], a["delivery"]) for p, a in rows.items()}, {
            "use-tool": ("interrupted", "prompt"), "steer": ("completed", "steer"), "go-slow": ("completed", "prompt"),
            "later": ("completed", "followUp"), "go-slow stop": ("aborted", "prompt")})
        text, tool = rows["use-tool"]["steps"]
        self.assertEqual((text["text"], tool["name"], tool["is_error"], tool["result_chars"]),
                         ("Running it.", "Bash", False, 2))
        self.assertAlmostEqual(tool["duration_s"], 2, delta=0.5)
        self.assertEqual(rows["steer"]["final_answer"], "Tool finished.")

    def test_not_recorded_and_commands(self):
        self.ready()
        self.type("cleared")
        self.send("\x03", 0.3)
        self.type("!true")
        self.keys("enter")
        time.sleep(2)
        self.type("kept")
        self.keys("enter")
        self.records(1)
        self.type("/typing export out.jsonl")
        self.keys("enter")
        self.until(lambda: (self.work / "out.jsonl").exists())
        self.type("/typing off")
        self.keys("enter")
        self.until(lambda: not json.loads((self.store / "config.json").read_text())["enabled"])
        self.type("unseen")
        self.keys("enter")
        time.sleep(2)
        self.assertEqual([r["prompt"] for r in self.records()], ["kept"])
        self.type("/typing delete")
        self.keys("enter")
        self.until(lambda: self.records() == [])

    def test_exit_during_answer(self):
        self.ready()
        self.type("go-slow bye")
        self.keys("enter")
        time.sleep(1.2)
        os.kill(self.pid, signal.SIGTERM)
        [r] = self.records(1)
        self.assertEqual(r["answer"]["status"], "incomplete")


class Desktop(Base):
    """The desktop app runs Claude Code as a child and reports its own input box with ui_prompt_edit messages."""

    def start(self):
        self.p = subprocess.Popen(
            [CLAUDE, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
             "--plugin-dir", str(ROOT)], cwd=self.work, env=self.env, text=True, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.lines = []
        threading.Thread(target=lambda: self.lines.extend(map(json.loads, self.p.stdout)), daemon=True).start()
        self.addCleanup(lambda: (self.p.stdin.close(), self.p.wait(), self.p.stdout.close()))
        self.n = 0
        self.request(subtype="initialize")
        self.request(subtype="ui_attach", surface="desktop", client_id="app", viewport={"columns": 100, "rows": 40})

    def state(self):
        return "\n" + "\n".join(json.dumps(m)[:300] for m in getattr(self, "lines", [])[-12:])

    def write(self, message):
        self.p.stdin.write(json.dumps(message) + "\n")
        self.p.stdin.flush()

    def request(self, **body):
        self.n += 1
        rid = f"r{self.n}"
        self.write({"type": "control_request", "request_id": rid, "request": body})

        def answer():
            return next((m["response"] for m in self.lines if m["type"] == "control_response"
                         and m["response"]["request_id"] == rid), None)
        return self.until(answer)

    def edit(self, text, cursor=None, **more):
        r = self.request(subtype="ui_prompt_edit", text=text, cursor=len(text) if cursor is None else cursor,
                         surface="desktop", client_id="app", **more)
        self.assertEqual(r["subtype"], "success", r)

    def type(self, text, before=""):
        for i, c in enumerate(text):
            self.edit(before + text[:i + 1], key={"key": "space" if c == " " else c})
            time.sleep(0.03)

    def submit(self, text):
        self.write({"type": "user", "message": {"role": "user", "content": text}, "parent_tool_use_id": None})

    def test_typing(self):
        self.consent()
        self.start()
        self.type("helo")
        self.edit("hel", key={"key": "backspace"})
        self.type("lo", "hel")
        self.submit("hello")
        self.edit("", by="app")
        self.records(1)
        self.submit("sent by a button, not typed")
        time.sleep(1.5)
        self.edit("restored draft", by="app")
        self.type(" x", "restored draft")
        self.edit("restored draft x pasted words", by="person")
        self.submit("restored draft x pasted words")
        a, b = self.records(2)
        self.assertEqual((a["prompt"], a["surface"], a["answer"]["status"]), ("hello", "desktop", "completed"))
        self.assertEqual([e["op"] for e in a["typing"]["events"]], ["type"] * 4 + ["delete"] + ["type"] * 2)
        self.assertEqual([e["op"] for e in b["typing"]["events"]], ["external", "type", "type", "paste"])

    def test_on_from_start_until_off(self):
        self.start()
        self.until(lambda: "Typing recorder is on" in json.dumps(self.lines))
        self.type("hi")
        self.submit("hi")
        self.edit("", by="app")
        self.assertEqual(self.records(1)[0]["prompt"], "hi")
        self.submit("/typing off")
        self.until(lambda: json.loads((self.store / "config.json").read_text())["enabled"] is False)
        self.type("yo")
        self.submit("yo")
        self.edit("", by="app")
        time.sleep(2)
        self.assertEqual(len(self.records()), 1)

del Base
if __name__ == "__main__":
    unittest.main()
