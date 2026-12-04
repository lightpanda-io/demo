"""Hermes' real CDPSupervisor joining a shared-browser `lightpanda serve`
(`--experimental-features sharedbrowser`)
that another connection ("agent-browser") already drives.

Needs the hermes-agent source on PYTHONPATH and `websockets`:

    git clone https://github.com/NousResearch/hermes-agent /tmp/hermes-agent
    pip install websockets
    lightpanda serve --port 9223 --experimental-features sharedbrowser &
    PYTHONPATH=/tmp/hermes-agent python3 supervisor_shared_browser.py ws://127.0.0.1:9223/

Exits 1 when a check fails.
"""
import asyncio
import functools
import http.server
import json
import sys
import threading
import time

import websockets
from browser.supervisor import CDPSupervisor

CDP = sys.argv[1] if len(sys.argv) > 1 else "ws://127.0.0.1:9223/"

PAGES = {
    "/login.html": b'<!DOCTYPE html><html><head><title>login</title></head><body>'
                   b'<form><input id="user"><input id="pw" type="password"></form></body></html>',
    "/next.html": b'<!DOCTYPE html><html><head><title>next</title></head><body>'
                  b'<input id="pw" type="password"></body></html>',
}


class Pages(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = PAGES.get(self.path)
        self.send_response(200 if body else 404)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(body or b"")

    def log_message(self, *args):
        pass


def serve_pages() -> str:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Pages)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{server.server_address[1]}"


class Primary:
    """The connection that started the browser, driving it like agent-browser."""

    def __init__(self):
        self.next_id = 0
        self.events = []

    async def open(self):
        self.ws = await websockets.connect(CDP, max_size=50 << 20)

    async def cmd(self, method, params=None, session=None):
        self.next_id += 1
        msg_id = self.next_id
        msg = {"id": msg_id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        await self.ws.send(json.dumps(msg))
        while True:
            reply = json.loads(await asyncio.wait_for(self.ws.recv(), 10))
            if reply.get("id") == msg_id:
                if "error" in reply:
                    raise RuntimeError(f"{method}: {reply['error']}")
                return reply["result"]
            self.events.append(reply)

    async def drain(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            try:
                raw = await asyncio.wait_for(self.ws.recv(), max(0.01, end - time.time()))
            except asyncio.TimeoutError:
                return
            self.events.append(json.loads(raw))


failures = 0


def check(name, cond, detail=""):
    global failures
    failures += 0 if cond else 1
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))


async def main():
    site = serve_pages()
    loop = asyncio.get_running_loop()

    def blocking(fn, *args, **kwargs):
        return loop.run_in_executor(None, functools.partial(fn, *args, **kwargs))

    p = Primary()
    await p.open()
    # The page the supervisor will pick too: the first one (Chrome starts with
    # one), else a new one.
    targets = (await p.cmd("Target.getTargets"))["targetInfos"]
    page = next((t for t in targets if t["type"] == "page"), None)
    target_id = page["targetId"] if page else (await p.cmd("Target.createTarget", {"url": "about:blank"}))["targetId"]
    primary_session = (await p.cmd("Target.attachToTarget", {"targetId": target_id, "flatten": True}))["sessionId"]
    await p.cmd("Page.enable", session=primary_session)
    await p.cmd("Page.navigate", {"url": f"{site}/login.html"}, session=primary_session)
    await p.drain(1.0)

    sup = CDPSupervisor("shared-browser", CDP)
    await blocking(sup.start)
    session = sup.current_page_session()
    check("supervisor attached its own session", session not in (None, primary_session), session)

    r = await blocking(sup.evaluate_runtime, "document.getElementById('pw').focus(); location.href")
    check("evaluate on the shared page", r.get("ok") and str(r.get("result")).endswith("/login.html"), r)
    document = r.get("document", 0)

    t = await blocking(sup.insert_text, "s3cret", session_id=session, document=document)
    check("insert_text", t.get("ok"), t)
    v = await blocking(sup.evaluate_runtime, "document.getElementById('pw').value")
    check("typed value landed", v.get("result") == "s3cret", v)

    # agent-browser navigates: text checked on the old document must be refused
    await p.cmd("Page.navigate", {"url": f"{site}/next.html"}, session=primary_session)
    await p.drain(1.0)
    t = await blocking(sup.insert_text, "leak", session_id=session, document=document)
    check("insert_text refused after a navigation", not t.get("ok") and t.get("code") == "document_changed", t)
    # its frame tree is built from the events it got since it attached
    tree = sup.snapshot().to_dict()["frame_tree"]
    check("supervisor saw the navigation", (tree.get("top") or {}).get("url", "").endswith("/next.html"), tree)

    leaked = [e for e in p.events if session in json.dumps(e)]
    check("agent-browser never sees the supervisor's session", not leaked, leaked[:1])

    await blocking(sup.stop)
    href = await p.cmd("Runtime.evaluate", {"expression": "location.href", "returnByValue": True},
                       session=primary_session)
    check("agent-browser carries on after the supervisor left", href["result"]["value"].endswith("/next.html"), href)


asyncio.run(main())
sys.exit(1 if failures else 0)
