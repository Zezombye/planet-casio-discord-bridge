"""HTTP requests to addresses that come from messages, so from strangers.

Two protections, on every request and every redirect:
- never to a private address (the box of the internet provider, a service on this machine...), even through a public name that points to one;
- behind an egress proxy that publishes a whitelist, never to what the list refuses. Not even a DNS lookup.
"""

import http.client
import ipaddress
import json
import logging
import re
import socket
import ssl
import threading
import time
import urllib.parse
import urllib.request
import zlib
from dataclasses import dataclass
from pathlib import Path

DISCORDBOT = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)"
TIMEOUT = 10.0
MAX_REDIRECTS = 5
WHITELIST_URL = "https://whitelist.egress-proxy.internal/"
ALL_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")

log = logging.getLogger("shoutbox")


class FetchError(Exception):
    """No usable answer. May work later."""


class NotAllowed(FetchError):
    """This request must not be made from here."""


def resolve(host, port):
    return list(dict.fromkeys(info[4][0] for info in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)))


class Whitelist:
    """The rules of the egress proxy of a sandbox. A request that they don't allow would be reported, and freeze the machine."""

    def __init__(self, url):
        self.url = url
        self.rules = []
        # Every name leads to the proxy. Anything else (a private address, this machine) is a way around it.
        self.proxy_addresses = set(resolve(urllib.parse.urlsplit(url).hostname, 443))
        self.refresh()

    @staticmethod
    def default_url():
        """This machine is behind such a proxy when the proxy has written its names in /etc/hosts."""
        hosts = Path("/etc/hosts")
        return WHITELIST_URL if hosts.exists() and "# BEGIN egress-proxy" in hosts.read_text(encoding="utf-8") else None

    def refresh(self):
        """Returns whether the rules have changed."""
        with urllib.request.urlopen(self.url, timeout=TIMEOUT) as response:
            answer = json.load(response)
        rules = [rule for rule in answer["allowed"] + answer["allowed_for_this_box_only"] if rule.get("proto", "https") in ("http", "https")]
        changed = rules != self.rules
        self.rules = rules
        return changed

    def allows(self, method, url):
        parts = urllib.parse.urlsplit(url)
        return any(self.rule_allows(rule, method, parts) for rule in self.rules)

    @staticmethod
    def rule_allows(rule, method, parts):
        host, wanted = (parts.hostname or "").lower(), rule["host"].lower()
        if wanted.startswith("*."):
            domain = wanted[2:]
            if host == domain:
                same_host = not rule.get("onlySubdomains")
            else:
                depth = host.removesuffix("." + domain).count(".") + 1
                same_host = host.endswith("." + domain) and depth <= rule.get("maxSubdomainDepth", depth)
        else:
            same_host = wanted in ("*", host)
        port = parts.port or (443 if parts.scheme == "https" else 80)
        if not same_host or port not in ([rule["port"]] if "port" in rule else [80, 443]):
            return False
        if ("GET" if method == "HEAD" else method) not in rule.get("methods", ALL_METHODS):
            return False
        path = parts.path or "/"
        if "%2f" in path.lower() and not rule.get("raw_path"):  # the proxy refuses them
            return False
        if "path" in rule and ("%" in path or "//" in path or "/." in path or not re.fullmatch(rule["path"], path)):
            return False
        return "query" not in rule or re.fullmatch(rule["query"], parts.query) is not None


class Guard:
    def __init__(self, whitelist=None):
        self.whitelist = whitelist

    def check(self, method, url):
        """Raises NotAllowed for a request that must not leave."""
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise NotAllowed(f"adresse refusée : {url}")
        if "." not in parts.hostname or parts.hostname.lower().endswith((".internal", ".local", ".localhost")):
            raise NotAllowed(f"nom interne : {parts.hostname}")
        if self.whitelist and not self.whitelist.allows(method, url):
            raise NotAllowed(f"hors de la liste blanche du proxy : {method} {parts.scheme}://{parts.hostname}{parts.path}")

    def addresses(self, host, port):
        try:
            addresses = resolve(host, port)
        except (OSError, UnicodeError) as error:
            raise FetchError(f"{host} : {error}") from error
        if self.whitelist:
            allowed = set(addresses) <= self.whitelist.proxy_addresses
        else:
            allowed = all(ipaddress.ip_address(address.split("%")[0]).is_global for address in addresses)
        if not allowed:
            raise NotAllowed(f"adresse privée : {host}")
        return addresses


# Set by server.py. Everything that leaves goes through it, planet-casio.com included.
guard = Guard()


@dataclass
class Response:
    url: str
    status: int
    headers: http.client.HTTPMessage
    body: bytes
    content_type: str
    length: int | None


class PinnedConnection(http.client.HTTPConnection):
    """Connects to the address that has been checked, instead of looking the name up a second time."""

    def __init__(self, scheme, host, port, addresses, timeout):
        super().__init__(host, port or (443 if scheme == "https" else 80), timeout=timeout)
        self.scheme = scheme
        self.addresses = addresses

    def connect(self):
        last_error = None
        for address in self.addresses:
            try:
                self.sock = socket.create_connection((address, self.port), self.timeout)
                break
            except OSError as error:
                last_error = error
        else:
            raise last_error
        if self.scheme == "https":
            self.sock = ssl.create_default_context().wrap_socket(self.sock, server_hostname=self.host)


def open_connection(method, url, timeout=TIMEOUT):
    """A connection for one request to this address, once it is known to be allowed. Returns (connection, path)."""
    guard.check(method, url)
    parts = urllib.parse.urlsplit(url)
    connection = PinnedConnection(parts.scheme, parts.hostname, parts.port, guard.addresses(parts.hostname, parts.port), timeout)
    return connection, urllib.parse.urlunsplit(("", "", parts.path or "/", parts.query, ""))


def quote_url(url):
    """Links can have characters that don't go as they are in a request (accents, spaces)."""
    try:
        parts = urllib.parse.urlsplit(url.strip())
        host, port = parts.hostname or "", parts.port
        if ":" in host:
            raise ValueError("IPv6 address")
        host = host.encode("idna").decode() + (f":{port}" if port else "")
    except ValueError as error:  # UnicodeError is one
        raise NotAllowed(f"adresse invalide : {url} ({error})") from error
    return urllib.parse.urlunsplit((parts.scheme, host, urllib.parse.quote(parts.path, safe="/%:@!$&'()*+,;=~-._"), urllib.parse.quote(parts.query, safe="/?%:@!$&'()*+,;=~-._[]"), ""))


def fetch(url, *, accept="*/*", user_agent=DISCORDBOT, max_bytes=1_500_000, max_media_bytes=65_536):
    """GET, following the redirects. The body is cut at max_bytes, and earlier for pictures and videos, of which only the size is wanted."""
    deadline = time.monotonic() + TIMEOUT
    url = quote_url(url)
    for _ in range(MAX_REDIRECTS + 1):
        connection, target = open_connection("GET", url)
        try:
            connection.request("GET", target, headers={"User-Agent": user_agent, "Accept": accept, "Accept-Language": "fr,en;q=0.8", "Accept-Encoding": "identity", "Connection": "close"})
            response = connection.getresponse()
            if response.status in (301, 302, 303, 307, 308) and response.headers["Location"]:
                url = quote_url(urllib.parse.urljoin(url, response.headers["Location"]))
                continue
            content_type = response.headers.get_content_type() if response.headers["Content-Type"] else "application/octet-stream"
            limit = max_bytes if content_type.startswith("text/") or content_type.endswith(("json", "xml")) else max_media_bytes
            chunks, size = [], 0
            while size < limit:
                if time.monotonic() > deadline:
                    raise FetchError(f"{url} : trop lent")
                chunk = response.read1(min(65_536, limit - size))
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
            body = b"".join(chunks)
            encoding = response.headers.get("Content-Encoding", "identity")
            if encoding in ("gzip", "deflate"):
                body = zlib.decompressobj(47).decompress(body, max_bytes)
            elif encoding != "identity":
                raise FetchError(f"{url} : encodage {encoding}")
            length = response.headers["Content-Length"]
            return Response(url, response.status, response.headers, body, content_type, int(length) if length and length.isdigit() else None)
        except (OSError, http.client.HTTPException, zlib.error) as error:
            raise FetchError(f"{url} : {error or type(error).__name__}") from error
        finally:
            connection.close()
    raise FetchError(f"{url} : trop de redirections")


def watch_whitelist(on_change, every=60.0):
    """Follows the changes of the rules, so that a site that has just been allowed gets its previews without a restart."""

    def run():
        while True:
            time.sleep(every)
            try:
                changed = guard.whitelist.refresh()
            except (OSError, ValueError, KeyError) as error:
                log.warning("whitelist: %s: %s, keeping the rules of the last time", type(error).__name__, error)
                continue
            if changed:
                log.info("the whitelist has changed")
                on_change()

    threading.Thread(target=run, name="whitelist", daemon=True).start()
