"""Local stand-in for the model: streams a short answer, with one Bash call when the last prompt contains "use-tool".

  python3 fake_model.py PORT_FILE
"""
import http.server
import json
import sys
import time


def asked(body):
    """What was sent since the model last answered."""
    new = []
    for m in reversed(body["messages"]):
        if m["role"] == "assistant":
            break
        new.append(m["content"])
    return json.dumps(new, ensure_ascii=False)


def blocks(body):
    """The content blocks to answer with."""
    last = asked(body)
    if not body.get("tools"):
        return [{"type": "text", "text": "ok"}]
    if "tool_result" in last:
        return [{"type": "text", "text": "Tool finished."}]
    if "use-tool" in last:
        return [{"type": "text", "text": "Running it."},
                {"type": "tool_use", "id": f"toolu_{time.time_ns()}", "name": "Bash",
                 "input": {"command": "sleep 2; echo hi", "description": "Say hi"}}]
    return [{"type": "text", "text": "Plain answer. " * 4}]


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *args):
        pass

    def send(self, kind, data):
        self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **data})}\n\n".encode())
        self.wfile.flush()

    def do_GET(self):
        self.do_HEAD()

    def do_HEAD(self):
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        if not self.path.startswith("/v1/messages") or "count_tokens" in self.path:
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"input_tokens": 10}')
            return
        content = blocks(body)
        usage = {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 3, "cache_creation_input_tokens": 2}
        stop = "tool_use" if content[-1]["type"] == "tool_use" else "end_turn"
        message = {"id": f"msg_{time.time_ns()}", "type": "message", "role": "assistant", "model": body["model"],
                   "stop_reason": None, "stop_sequence": None, "usage": usage, "content": []}
        self.send_response(200)
        if not body.get("stream"):
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({**message, "content": content, "stop_reason": stop}).encode())
            return
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.send("message_start", {"message": message})
        slow = "go-slow" in asked(body)
        for i, b in enumerate(content):
            time.sleep(0.3)
            if b["type"] == "text":
                self.send("content_block_start", {"index": i, "content_block": {"type": "text", "text": ""}})
                for word in b["text"].split(" "):
                    time.sleep(0.5 if slow else 0.02)
                    self.send("content_block_delta", {"index": i, "delta": {"type": "text_delta", "text": word + " "}})
            else:
                self.send("content_block_start", {"index": i, "content_block": {**b, "input": {}}})
                self.send("content_block_delta", {"index": i, "delta": {
                    "type": "input_json_delta", "partial_json": json.dumps(b["input"])}})
            self.send("content_block_stop", {"index": i})
        self.send("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 5}})
        self.send("message_stop", {})


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    with open(sys.argv[1], "w") as f:
        f.write(str(server.server_port))
    server.serve_forever()
