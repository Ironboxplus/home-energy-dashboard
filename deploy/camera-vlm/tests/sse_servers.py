"""Real local HTTP servers for the cloud and dashboard tests (no mocks): an
OpenAI-style streaming chat endpoint whose behaviour each test scripts, and a
dashboard that records what is POSTed to it."""
import http.server
import json
import threading


def chunk(text, usage=None):
    body = {"choices": [{"delta": {"content": text}}]}
    if usage:
        body["usage"] = usage
    return f"data: {json.dumps(body, ensure_ascii=False)}\n\n".encode("utf-8")


def answer(handler, text):
    """A complete streamed answer."""
    handler.wfile.write(chunk(text))
    handler.wfile.write(chunk("", {"total_tokens": 30, "prompt_tokens": 20, "completion_tokens": 10}))
    handler.wfile.write(b"data: [DONE]\n\n")
    handler.wfile.flush()


class ChatServer:
    """`script(handler, request)` writes the response after the 200 and the
    event-stream headers (or all of it, with send_headers=False); `request` is
    the parsed JSON body. `calls` lists every request body received, in order
    (with `status` set, the server answers that HTTP status instead)."""

    def __init__(self, script, send_headers=True, status=200):
        outer = self
        self.calls = []
        self.lock = threading.Lock()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                with outer.lock:
                    outer.calls.append(request)
                if status != 200:
                    self.send_response(status)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if send_headers:
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                try:
                    script(self, request)
                except OSError:
                    pass

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/v1/chat/completions"

    def count(self, predicate=lambda request: True):
        with self.lock:
            return sum(1 for request in self.calls if predicate(request))

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def is_segment(request):
    return isinstance(request["messages"][0]["content"], list)


class Dashboard:
    """Records every POST as (path, body); answers 200, or 503 while `up` is False."""

    def __init__(self):
        outer = self
        self.posted = []
        self.up = True
        self.lock = threading.Lock()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                with outer.lock:
                    outer.posted.append((self.path, body))
                    up = outer.up
                self.send_response(200 if up else 503)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def events(self):
        with self.lock:
            return [body for path, body in self.posted if path.endswith("/events")]

    def close(self):
        self.server.shutdown()
        self.server.server_close()
