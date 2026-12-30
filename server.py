#!/usr/bin/env python3
"""Local server for the Discord-like Planète Casio shoutbox.

planet-casio.com sends no CORS header, so a page opened from file:/// (or from any other origin) can't read its API. This server gives the page (web/) and the API on one origin.
It is also the only thing that talks to planet-casio.com, whatever the number of open tabs, and it makes the previews of links, which a page can't do either.

    python3 server.py                                      # read only
    python3 server.py --fake                               # made-up messages, to look at the previews
    python3 server.py --allow-post                         # with the account of cookie.json

Only the standard library is needed.
"""

import argparse
import json
import logging
import mimetypes
import re
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import safefetch
import uploads
from embeds import PLAYER_HOSTS, Embeds
from fake import FakeChannel
from planetcasio import POST_ERRORS, Avatars, Channel, Downloads, Forum, Session, UpstreamError

WEB_DIR = Path(__file__).resolve().parent / "web"
COOKIE_FILE = Path(__file__).resolve().parent / "cookie.json"
CHANNELS = ("hs", "projets")
# The text field of the site has maxlength="300" (its script says 400, which can't be reached).
MAX_MESSAGE_LENGTH = 300
# Codes that the site doesn't know, replaced here before sending. The page has the same list, for its emoji picker (web/js/content.js).
UNICODE_EMOJIS = {":skull:": "💀", ":sob:": "😭", ":thinking:": "🤔"}

# Messages and previews are written by others: they can't run anything here. Pictures and videos of previews come from their own sites, players from the sites below.
CONTENT_SECURITY_POLICY = "; ".join((
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' https: http:",
    "frame-src " + " ".join(f"https://{host}" for host in PLAYER_HOSTS),
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
))

log = logging.getLogger("shoutbox")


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

    def send(self, status, body, content_type, cache="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CONTENT_SECURITY_POLICY)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status, value):
        self.send(status, json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == "/api/read":
            return self.api_read(urllib.parse.parse_qs(url.query))
        if match := re.fullmatch(r"/avatars/(\d{1,10})", url.path):
            file = self.server.avatars.path(int(match[1]))
            if file is None:
                return self.send_json(404, {"error": "Pas d'avatar"})
            return self.send(200, file.read_bytes(), mimetypes.guess_type(file.name)[0], cache="max-age=86400")
        return self.static(urllib.parse.unquote(url.path))

    def static(self, path):
        file = (WEB_DIR / (path.lstrip("/") or "index.html")).resolve()
        if not file.is_relative_to(WEB_DIR) or not file.is_file():
            return self.send_json(404, {"error": "Page introuvable"})
        content_type = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        if content_type.startswith("text/"):
            content_type += "; charset=utf-8"
        self.send(200, file.read_bytes(), content_type, cache="no-cache")

    def api_read(self, query):
        """GET /api/read?hs=<last id>&projets=<last id>&embeds=<version>: what is new in each channel since these ids, and the previews made since this version (see Embeds.since). Deleted messages come as in the API of the site, as a message whose source is DELETION and whose content is the id."""
        try:
            since = {name: int(query.get(name, ["0"])[0]) for name in CHANNELS}
        except ValueError:
            return self.send_json(400, {"error": "Identifiant invalide"})
        self.send_json(200, {
            "channels": {name: self.server.channels[name].read(since[name]) for name in CHANNELS},
            "avatars": self.server.avatars.ready(),
            "embeds": self.server.embeds.since(query.get("embeds", [""])[0]),
            "can_post": self.server.can_post,
            "fake": self.server.fake,
            "username": self.server.username,
            "max_length": MAX_MESSAGE_LENGTH,
        })

    def refuse_post(self):
        """Why a POST is refused, or None. The server acts with the account of its owner: only its own page may ask for it, not another site open in the same browser."""
        origin = urllib.parse.urlsplit(self.headers.get("Origin") or "")
        host_name, port = origin.hostname or "", self.server.server_address[1]
        is_direct = host_name in ("localhost", "127.0.0.1") and origin.port == port
        # Behind the reverse proxy of a development machine: http://<port>.<project>.localhost
        is_proxied = host_name.startswith(f"{port}.") and host_name.endswith(".localhost")
        if not is_direct and not is_proxied:
            return "Origine refusée"
        if not self.server.can_post:
            return "Lecture seule : le serveur a été lancé sans --allow-post"
        return None

    def do_POST(self):
        url = urllib.parse.urlsplit(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        if refusal := self.refuse_post():
            # The body has not been read: the connection can't be used again.
            self.close_connection = True
            return self.send_json(403, {"error": refusal})
        if url.path == "/api/upload":
            return self.api_upload(urllib.parse.parse_qs(url.query).get("name", [""])[0], length)
        if url.path != "/api/post" or length > 10_000:
            self.close_connection = True
            return self.send_json(404 if url.path != "/api/post" else 413, {"error": "Requête refusée"})
        self.api_post(self.rfile.read(length))

    def api_post(self, body):
        try:
            message = json.loads(body)
            channel, text = self.server.channels[message["channel"]], message["message"].strip()
        except (ValueError, KeyError, TypeError, AttributeError):
            return self.send_json(400, {"error": "Requête invalide"})
        for code, emoji in UNICODE_EMOJIS.items():
            text = text.replace(code, emoji)
        if not 1 <= len(text) <= MAX_MESSAGE_LENGTH or "\n" in text:
            return self.send_json(400, {"error": f"Un message fait de 1 à {MAX_MESSAGE_LENGTH} caractères, sur une seule ligne"})
        try:
            channel.post(text)
        except UpstreamError as error:
            log.warning("post in #%s: %s", channel.name, error)
            return self.send_json(502, {"error": str(error)})
        self.send_json(200, {"error": None})

    def api_upload(self, name, length):
        try:
            link = uploads.upload(name, self.headers.get_content_type(), self.rfile, length)
        except uploads.UploadError as error:
            log.warning("upload of %s: %s", name, error)
            self.close_connection = True
            return self.send_json(502, {"error": str(error)})
        log.info("upload of %s: %s", name, link)
        self.send_json(200, {"error": None, "link": link})


def main():
    parser = argparse.ArgumentParser(description="Discord-like client for the Planète Casio shoutbox")
    parser.add_argument("--port", type=int, default=5180)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--username", help="highlight messages that mention @USERNAME (default: the account of the cookie)")
    parser.add_argument("--allow-post", action="store_true", help="allow sending messages, with the account of cookie.json (see README.md)")
    parser.add_argument("--fake", action="store_true", help="show the messages of fake_messages.json instead of those of the site; what is sent stays here")
    parser.add_argument("--whitelist", default=safefetch.Whitelist.default_url(), metavar="URL", help="rules of the egress proxy of a sandbox, that no request may break (default: found in /etc/hosts)")
    parser.add_argument("--verbose", action="store_true", help="log every request of the page")
    args = parser.parse_args()
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")

    session = None
    if args.allow_post:
        if not COOKIE_FILE.exists():
            parser.error(f"--allow-post needs {COOKIE_FILE.name}, see README.md")
        session = Session(COOKIE_FILE)

    server = Server((args.host, args.port), Handler)
    if args.whitelist:
        safefetch.guard.whitelist = safefetch.Whitelist(args.whitelist)
    downloads = Downloads()
    server.avatars = Avatars(downloads)
    server.embeds = Embeds(Forum(downloads), server.avatars)
    if args.whitelist:
        safefetch.watch_whitelist(server.embeds.retry_blocked)
    server.fake = args.fake
    server.can_post = args.allow_post or args.fake
    server.username = args.username
    if args.fake:
        server.channels = {name: FakeChannel(name, server.embeds, args.username or "Vous") for name in CHANNELS}
    else:
        server.channels = {name: Channel(name, server.avatars, server.embeds, session, start_delay=index * 2, hide_forum=name == "hs") for index, name in enumerate(CHANNELS)}
    log.info("http://localhost:%d/ (%s)", args.port, "fake messages" if args.fake else "posting allowed" if args.allow_post else "read only")
    server.serve_forever()


if __name__ == "__main__":
    main()
