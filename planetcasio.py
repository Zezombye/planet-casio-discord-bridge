"""Everything that talks to planet-casio.com: the shoutbox, and, slowly, the avatars and the pages of the forum."""

import html
import http.cookies
import itertools
import json
import logging
import queue
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import forum
import safefetch

UPSTREAM = "https://www.planet-casio.com"
AVATAR_DIR = Path(__file__).resolve().parent / "cache" / "avatars"

# Delays of the official client (shoutbox.js): the base delay grows up to the maximum while nothing happens.
POLL_BASE_READONLY = 12.0
# 3 s in the official client, which reads one channel. There are two here.
POLL_BASE_LOGGED_IN = 6.0
POLL_MAX = 20.0
# After an error the delay doubles from here, up to the maximum: the site is quick to block.
ERROR_DELAY = 30.0
ERROR_DELAY_MAX = 600.0
# No open tab for this long: stop polling.
IDLE_AFTER = 60.0
# Between two downloads that aren't the shoutbox.
DOWNLOAD_INTERVAL = 2.0
AVATAR_MAX_AGE = 7 * 24 * 3600
MESSAGES_KEPT = 1000
EMBEDS_PER_MESSAGE = 5

# Error codes of /Fr/shoutbox/api/post, with the texts of the official client.
POST_ERRORS = {
    1: "Vous devez être connecté sur Planète Casio pour poster",
    2: "Vous n'avez pas assez de points pour poster",
    3: "Vous êtes banni du chat",
    4: "Erreur pendant l'enregistrement du post",
    5: "Erreur pendant le listage des posts",
    6: "Le message envoyé est vide !",
    7: "Le message envoyé est trop grand !",
    8: "Channel invalide",
}

log = logging.getLogger("shoutbox")


class UpstreamError(Exception):
    pass


class Session:
    """The account that reads and posts, from a file with the cookies of a logged-in browser, as {"name": "value"}. The file is read again when it changes.

    The site gives new values with each answer: they are the ones to send next.
    """

    def __init__(self, file):
        self.file = file
        self.lock = threading.Lock()
        self.modified_at = None
        self.cookies = {}

    def load(self):
        cookies = json.loads(self.file.read_text(encoding="utf-8"))
        # Browsers show the values with or without their percent-encoding. The site wants it.
        self.cookies = {name: value if "%" in value else urllib.parse.quote(value, safe="") for name, value in cookies.items()}

    def header(self):
        with self.lock:
            modified_at = self.file.stat().st_mtime_ns
            if modified_at != self.modified_at:
                self.load()
                self.modified_at = modified_at
            return "; ".join(f"{name}={value}" for name, value in self.cookies.items())

    def update(self, headers):
        """Keeps the cookies of an answer."""
        with self.lock:
            for line in headers.get_all("Set-Cookie") or []:
                for name, morsel in http.cookies.SimpleCookie(line).items():
                    self.cookies[name] = morsel.coded_value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """The API never redirects, and urllib would send the cookies along, wherever it leads."""

    def redirect_request(self, *args):
        return None


opener = urllib.request.build_opener(NoRedirect)


def upstream_request(path, *, params=None, form=None, session=None):
    """One request to planet-casio.com. Returns (status, body); raises UpstreamError when there is no usable answer."""
    url = UPSTREAM + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    headers = {"User-Agent": "Mozilla/5.0 (compatible; shoutbox-client)"}
    if session:
        headers["Cookie"] = session.header()
    data = urllib.parse.urlencode(form).encode() if form is not None else None
    try:
        safefetch.guard.check("GET" if data is None else "POST", url)
        with opener.open(urllib.request.Request(url, data=data, headers=headers), timeout=15) as response:
            if session:
                session.update(response.headers)
            return response.status, response.read()
    except safefetch.NotAllowed as error:
        raise UpstreamError(str(error)) from error
    except urllib.error.HTTPError as error:
        # The API answers 400 with a JSON body for its own errors, and avatars answer 404: the caller decides.
        if error.code in (400, 404):
            return error.code, error.read()
        raise UpstreamError(f"HTTP {error.code} {error.reason}") from error
    except OSError as error:  # URLError, timeouts, connection resets
        raise UpstreamError(str(error)) from error


def parse_answer(body):
    try:
        answer = json.loads(body)
    except ValueError as error:
        raise UpstreamError(f"réponse invalide : {body[:200]!r}") from error
    # The code of a refusal is in `error`. Successful reads have `erreur: 0`.
    code = answer.get("error") or answer.get("erreur")
    if code:
        raise UpstreamError(POST_ERRORS.get(code, f"Erreur inconnue. Code : {code}"))
    return answer


class Downloads:
    """One download at a time, with a pause in between, whatever is asked for: pages of the forum first, then avatars."""

    FORUM, AVATAR = 0, 1

    def __init__(self):
        self.queue = queue.PriorityQueue()
        self.order = itertools.count()
        threading.Thread(target=self.run, name="downloads", daemon=True).start()

    def add(self, priority, job):
        """`job` is called in the thread of the downloads, and again later if it raises UpstreamError."""
        self.queue.put((priority, next(self.order), job))

    def get(self, path):
        status, body = upstream_request(path)
        time.sleep(DOWNLOAD_INTERVAL)
        return status, body

    def run(self):
        delay = ERROR_DELAY
        while True:
            entry = self.queue.get()
            try:
                entry[2]()
            except UpstreamError as error:
                log.warning("download: %s, retrying in %.0f s", error, delay)
                self.queue.put(entry)
                time.sleep(delay)
                delay = min(delay * 2, ERROR_DELAY_MAX)
            else:
                delay = ERROR_DELAY


class Avatars:
    """Avatars are at /storage/avatars/<author id>.<ext>, and the API doesn't tell the extension: try them one by one, and remember the result on disk (an empty .none file = no avatar)."""

    EXTENSIONS = ("png", "jpg", "gif", "jpeg", "webp")

    def __init__(self, downloads):
        AVATAR_DIR.mkdir(parents=True, exist_ok=True)
        self.downloads = downloads
        self.lock = threading.Lock()
        self.queued = set()
        self.files = {}
        for file in AVATAR_DIR.iterdir():
            if time.time() - file.stat().st_mtime < AVATAR_MAX_AGE:
                self.files[int(file.stem)] = file

    def want(self, author_id):
        with self.lock:
            if author_id in self.files or author_id in self.queued:
                return
            self.queued.add(author_id)
        self.downloads.add(Downloads.AVATAR, lambda: self.download(author_id))

    def ready(self):
        with self.lock:
            return sorted(author_id for author_id, file in self.files.items() if file.suffix != ".none")

    def path(self, author_id):
        with self.lock:
            file = self.files.get(author_id)
        return file if file and file.suffix != ".none" else None

    def download(self, author_id):
        for extension in self.EXTENSIONS:
            status, body = self.downloads.get(f"/storage/avatars/{author_id}.{extension}")
            if status == 200:
                break
        else:
            extension, body = "none", b""
        file = AVATAR_DIR / f"{author_id}.{extension}"
        file.write_bytes(body)
        with self.lock:
            self.files[author_id] = file
            self.queued.discard(author_id)


class Forum:
    """The posts that GLaDOS announces."""

    def __init__(self, downloads):
        self.downloads = downloads
        self.pages = {}  # path -> {post id: post}

    def want(self, url, done):
        """Calls done(embed), or done(None) when the post isn't there (deleted, or moved to another page)."""
        self.downloads.add(Downloads.FORUM, lambda: done(self.load(url)))

    def load(self, url):
        parts = urllib.parse.urlsplit(url)
        post_id = int(parts.fragment) if parts.fragment.isdigit() else None
        # Several announcements often lead to the same page.
        if post_id not in self.pages.get(parts.path, {}):
            status, body = self.downloads.get(parts.path)
            if status != 200:
                return None
            self.pages[parts.path] = forum.parse_topic(body.decode("utf-8", "replace"))
        post = self.pages[parts.path].get(post_id)
        if not post:
            log.info("forum: post %s is not in %s", post_id, parts.path)
            return None
        return {"kind": "forum", "url": url, **post}


def is_robot(message):
    return message["groupname"] == "Robot"


def links(message):
    return list(dict.fromkeys(html.unescape(link) for link in re.findall(r'<a href="([^"]+)"', message["content"])))


def is_forum_link(link):
    return re.match(r"https?://(www\.)?planet-casio\.com/Fr/forums/", link) is not None


def is_forum_announcement(message):
    """"Nouveau message de X dans le topic Y", from GLaDOS: the preview of the post says all of it."""
    return is_robot(message) and re.search(r"Nouveau message de <a [^>]*>[^<]*</a> dans le topic <a [^>]*/Fr/forums/", message["content"]) is not None


def links_to_embed(message):
    """The post itself for an announcement of the forum, nothing for the other messages of robots, the links to other sites for members."""
    if is_robot(message):
        return [link for link in links(message) if is_forum_link(link)][:1]
    return [link for link in links(message) if re.match(r"https?://", link) and not re.match(r"https?://(www\.)?planet-casio\.com/Fr\b", link)][:EMBEDS_PER_MESSAGE]


def prepare(message):
    """What the page needs next to the fields of the API."""
    message["embeds"] = links_to_embed(message)
    message["forum"] = is_forum_announcement(message)


class Channel:
    """The messages of one channel, kept up to date by a thread while somebody is reading."""

    def __init__(self, name, avatars, embeds, session, start_delay, hide_forum=False):
        self.name = name
        self.avatars = avatars
        self.embeds = embeds
        self.session = session
        self.hide_forum = hide_forum
        self.base_delay = POLL_BASE_LOGGED_IN if session else POLL_BASE_READONLY
        self.lock = threading.Lock()
        self.upstream_lock = threading.Lock()
        self.wake = threading.Event()
        self.messages = []
        self.last_id = 0
        self.username = None
        self.error = None
        self.checked_at = None
        self.last_reader = 0.0
        threading.Thread(target=self.run, args=(start_delay,), name=f"poll-{name}", daemon=True).start()

    def read(self, since):
        with self.lock:
            idle = time.monotonic() - self.last_reader > IDLE_AFTER
            self.last_reader = time.monotonic()
            answer = {
                "messages": [message for message in self.messages if message["id"] > since],
                "username": self.username,
                "checked_at": self.checked_at,
                "error": self.error,
            }
        if idle:
            self.wake.set()
        return answer

    def store(self, answer):
        """Adds the new messages of an answer of the site. Returns how many there were."""
        with self.lock:
            new = [message for message in answer["messages"] if message["id"] > self.last_id]
            if new:
                self.last_id = max(message["id"] for message in new)
            if self.hide_forum:
                new = [message for message in new if not (is_robot(message) and any(map(is_forum_link, links(message))))]
            deleted = {message["content"] for message in new if message["source"] == "DELETION"}
            new = [message for message in new if str(message["id"]) not in deleted]
            for message in new:
                prepare(message)
            self.messages = (self.messages + new)[-MESSAGES_KEPT:]
            if self.session and (self.checked_at is None or answer.get("username") != self.username):
                log.info("#%s: %s", self.name, f"logged in as {answer.get('username')}" if answer.get("username") else "the site doesn't accept the cookie, reading as a guest")
            self.username = answer.get("username")
            self.error = None
            self.checked_at = time.time()
        # The latest messages are the ones on screen: their previews first.
        for message in reversed(new):
            if message["source"] != "DELETION" and (message["forum"] or not is_robot(message)):
                self.avatars.want(int(message["author_id"]))
            for link in message["embeds"]:
                self.embeds.want(link, from_forum=is_robot(message))
        return len(new)

    def post(self, text):
        with self.upstream_lock:
            _, body = upstream_request("/Fr/shoutbox/api/post", form={"message": text, "since": self.last_id, "channel": self.name}, session=self.session)
            self.store(parse_answer(body))

    def run(self, start_delay):
        time.sleep(start_delay)
        delay = self.base_delay
        error_delay = ERROR_DELAY
        while True:
            if time.monotonic() - self.last_reader > IDLE_AFTER:
                self.wake.clear()
                self.wake.wait()
                delay = self.base_delay
            try:
                with self.upstream_lock:
                    _, body = upstream_request("/Fr/shoutbox/api/read", params={"since": self.last_id, "channel": self.name}, session=self.session)
                    new = self.store(parse_answer(body))
            except UpstreamError as error:
                log.warning("#%s: %s, retrying in %.0f s", self.name, error, error_delay)
                with self.lock:
                    self.error = str(error)
                time.sleep(error_delay)
                error_delay = min(error_delay * 2, ERROR_DELAY_MAX)
                continue
            error_delay = ERROR_DELAY
            if new:
                log.info("#%s: %d new message(s)", self.name, new)
                delay = self.base_delay
            else:
                delay = min(delay + (0.4 if delay < 7 else 2), POLL_MAX)
            time.sleep(delay)
