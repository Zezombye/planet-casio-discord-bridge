#!/usr/bin/env python3
"""Runs the extension without a browser extension, to test it: http://localhost:5180/ is a normal page with the files of extension/ and server-shim.js, which imitates what a browser gives to extensions. Their requests to other sites go through this server.

    python3 server.py                 # as a guest, or with the account of cookie.json; sending is refused
    python3 server.py --allow-post    # sending works, on the real shoutbox

The requests are in the log, with the time since the previous one of the same kind. Only the standard library is needed.
"""

import argparse
import http.client
import http.cookies
import json
import logging
import mimetypes
import re
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import safefetch

ROOT = Path(__file__).resolve().parent
EXTENSION_DIR = ROOT / "extension"
COOKIE_FILE = ROOT / "cookie.json"
SITE = "https://www.planet-casio.com"
UPLOAD_HOST = "https://transfer.breizh.pm/"
SITE_USER_AGENT = "Mozilla/5.0 (compatible; shoutbox-client)"

log = logging.getLogger("shoutbox")


class Session:
    """The account, from a file with the cookies of a logged-in browser, as {"name": "value"}. The file is read again when it changes.

    The site gives new values with each answer: they are the ones to send next.
    """

    def __init__(self, file):
        self.file = file
        self.lock = threading.Lock()
        self.modified_at = None
        self.cookies = {}

    def header(self):
        with self.lock:
            modified_at = self.file.stat().st_mtime_ns if self.file.exists() else None
            if modified_at != self.modified_at:
                cookies = json.loads(self.file.read_text(encoding="utf-8")) if modified_at else {}
                # Browsers show the values with or without their percent-encoding. The site wants it.
                self.cookies = {name: value if "%" in value else urllib.parse.quote(value, safe="") for name, value in cookies.items()}
                self.modified_at = modified_at
            return "; ".join(f"{name}={value}" for name, value in self.cookies.items())

    def update(self, headers):
        """Keeps the cookies of an answer."""
        with self.lock:
            for line in headers.get_all("Set-Cookie") or []:
                for name, morsel in http.cookies.SimpleCookie(line).items():
                    self.cookies[name] = morsel.coded_value


class Body:
    """The body of the request being answered, read as it is sent on: files are never whole in memory."""

    def __init__(self, stream, length):
        self.stream = stream
        self.left = length

    def read(self, size=65_536):
        chunk = self.stream.read(min(size, self.left))
        self.left -= len(chunk)
        return chunk


def request(method, url, headers, body=None):
    """One request, without following redirects: they would take the cookies along. Returns (status, headers, body)."""
    try:
        connection, target = safefetch.open_connection(method, url, timeout=30)
        try:
            connection.request(method, target, body=body, headers={**headers, "Accept-Encoding": "identity", "Connection": "close"})
            response = connection.getresponse()
            return response.status, response.headers, response.read()
        finally:
            connection.close()
    except (OSError, http.client.HTTPException) as error:
        raise safefetch.FetchError(f"{url} : {error}") from error


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # A tab closed in the middle of an answer is not an error.
        if isinstance(sys.exception(), ConnectionError):
            log.debug("connection closed by the browser")
        else:
            super().handle_error(request, client_address)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "shoutbox"

    def log_message(self, format, *args):
        log.debug(format, *args)

    def send(self, status, body, content_type, headers={}):
        self.send_response(status)
        for name, value in {"Content-Type": content_type, "Content-Length": str(len(body)), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", **headers}.items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_text(self, status, text, content_type="text/plain"):
        self.send(status, text.encode(), f"{content_type}; charset=utf-8")

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == "/proxy":
            return self.proxy(urllib.parse.parse_qs(url.query))
        if url.path == "/":
            scripts = json.loads((EXTENSION_DIR / "manifest.json").read_text(encoding="utf-8"))["content_scripts"][0]["js"]
            tags = "".join(f'<script src="{path}"></script>' for path in ["/server-shim.js", "/background.js", *(f"/extension/{script}" for script in scripts)])
            return self.send_text(200, f'<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>…</title></head><body>{tags}</body></html>', "text/html")
        if url.path == "/server-shim.js":
            return self.send_text(200, (ROOT / "server-shim.js").read_text(encoding="utf-8"), "text/javascript")
        if url.path == "/background.js":
            # In a browser it has a world of its own.
            return self.send_text(200, "(() => {\n" + (EXTENSION_DIR / "background.js").read_text(encoding="utf-8") + "\n})();", "text/javascript")
        if url.path == "/extension/upload.js":
            source = (EXTENSION_DIR / "upload.js").read_text(encoding="utf-8").replace(f'"{SITE}"', "location.origin")
            return self.send_text(200, "XMLHttpRequest.prototype.open = parent.proxiedOpen;\n" + source, "text/javascript")
        return self.static(urllib.parse.unquote(url.path))

    do_HEAD = do_POST = do_PUT = do_GET

    def static(self, path):
        file = (ROOT / path.lstrip("/")).resolve()
        if not file.is_relative_to(EXTENSION_DIR) or not file.is_file():
            return self.send_text(404, "Page introuvable")
        self.send(200, file.read_bytes(), mimetypes.guess_type(file.name)[0] or "application/octet-stream")

    def proxy(self, query):
        """/proxy?url=<url>[&guest=1]: what the browser would do with the rights of the extension."""
        url, is_guest = query.get("url", [""])[0], "guest" in query
        body = Body(self.rfile, int(self.headers.get("Content-Length") or 0))
        # Another site open in the same browser can't add a header without asking first, which this server doesn't answer: only our page gets here.
        if "X-Shim" not in self.headers:
            self.close_connection = True
            return self.send_text(403, "Requête refusée")
        try:
            if url.startswith(f"{SITE}/"):
                self.to_site(url, is_guest, body)
            elif self.command == "PUT" and url.startswith(UPLOAD_HOST):
                status, headers, answer = request("PUT", url, {"Content-Type": self.headers.get("Content-Type", "application/octet-stream"), "Content-Length": str(body.left)}, body)
                self.answer(url, status, headers, answer)
            elif self.command == "GET":
                response = safefetch.fetch(url)
                log.info("GET %s: %d", url[:110], response.status)
                self.answer(response.url, response.status, response.headers, response.body, response.length)
            else:
                self.close_connection = True
                self.send_text(405, "Méthode refusée")
        except safefetch.FetchError as error:
            log.warning("%s", error)
            self.close_connection = True
            self.send_text(502, str(error))

    def to_site(self, url, is_guest, body):
        path = url.removeprefix(SITE)
        is_api = path.startswith("/Fr/shoutbox/api/")
        if self.command == "POST" and not (is_api and self.server.allow_post):
            body.read(body.left)
            # As the API says it, but with a code that the extension doesn't know.
            return self.send(200, json.dumps({"error": "server.py lancé sans --allow-post"}).encode(), "application/json")
        headers = {"User-Agent": SITE_USER_AGENT}
        with_account = is_api and not is_guest
        if with_account and (cookies := self.server.session.header()):
            headers["Cookie"] = cookies
        data = None
        if self.command == "POST":
            data = body.read(body.left)
            headers["Content-Type"] = self.headers["Content-Type"]
        status, answer_headers, answer = request(self.command, url, headers, data)
        if with_account:
            self.server.session.update(answer_headers)
        self.log_site(path, status, answer)
        self.answer(url, status, answer_headers, answer)

    def log_site(self, path, status, answer):
        kind = f"{self.command} {re.sub(r'since=[0-9]+&', '', path)}"
        now = time.monotonic()
        last, self.server.last_requests[kind] = self.server.last_requests.get(kind), now
        details = ""
        if "/api/" in path and status == 200:
            messages = json.loads(answer).get("messages", [])
            details = f", {len(messages)} message(s)" + "".join(f" [{message['source']} {message['author']}]" for message in messages[-3:] if len(messages) < 20)
        log.info("%s: %d%s%s", kind, status, f", {now - last:.1f} s after the last one" if last else "", details)

    def answer(self, url, status, headers, body, length=None):
        kept = {name: headers[name] for name in ("Content-Disposition",) if headers[name]}
        length = length if length is not None else headers["Content-Length"]
        self.send(status, body, headers["Content-Type"] or "application/octet-stream", {**kept, "X-Url": urllib.parse.quote(url, safe=":/?#[]@!$&'()*+,;=%"), **({"X-Length": str(length)} if length is not None else {})})


def main():
    parser = argparse.ArgumentParser(description="Runs the shoutbox extension in a normal page, to test it")
    parser.add_argument("--port", type=int, default=5180)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--allow-post", action="store_true", help="send messages for real, with the account of cookie.json")
    parser.add_argument("--whitelist", default=safefetch.Whitelist.default_url(), metavar="URL", help="rules of the egress proxy of a sandbox, that no request may break (default: found in /etc/hosts)")
    parser.add_argument("--verbose", action="store_true", help="log every request of the page")
    args = parser.parse_args()
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")

    server = Server((args.host, args.port), Handler)
    if args.whitelist:
        safefetch.guard.whitelist = safefetch.Whitelist(args.whitelist)
        safefetch.watch_whitelist()
    server.allow_post = args.allow_post
    server.session = Session(COOKIE_FILE)
    server.last_requests = {}
    log.info("http://localhost:%d/ (%s, sending %s)", args.port, "account of cookie.json" if COOKIE_FILE.exists() else "guest", "allowed" if args.allow_post else "refused")
    server.serve_forever()


if __name__ == "__main__":
    main()
