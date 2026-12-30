"""Previews of the links of the messages, from what Discord reads in a page, in its order of preference: a component embed, a Mastodon status (what the fixers of Twitter give), then Open Graph, Twitter cards and oEmbed.

See discord-embed-doc/ for the first two.
"""

import json
import logging
import queue
import re
import sqlite3
import struct
import threading
import time
import urllib.parse
from html.parser import HTMLParser
from pathlib import Path

import safefetch
from safefetch import FetchError, NotAllowed

CACHE_FILE = Path(__file__).resolve().parent / "cache" / "embeds.sqlite3"
# Previews are forgotten after this long. A page that had none is asked again sooner.
MAX_AGE = 10 * 24 * 3600
MAX_AGE_NOTHING = 3600
RETRY_AFTER = (15.0, 60.0, 300.0)
WORKERS = 4
DESCRIPTION_LENGTH = 350  # what Discord keeps of og:description
TITLE_LENGTH = 256
COMPONENT_MAX_BYTES = 3000
MASTODON_COLOR = "#6363ff"

# Sites that show nothing to robots, and the sites that show it for them. Only for the preview: the link in the message doesn't change.
FIXERS = {
    "x.com": "fixupx.com",
    "twitter.com": "fixupx.com",
    "reddit.com": "vxreddit.com",
    "instagram.com": "kkinstagram.com",
}

# Sites whose player can be put in the page. Goes in its Content-Security-Policy.
PLAYER_HOSTS = (
    "www.youtube.com",
    "open.spotify.com",
    "embed.music.apple.com",
    "w.soundcloud.com",
    "player.vimeo.com",
    "player.twitch.tv",
    "clips.twitch.tv",
    "www.tiktok.com",
    "streamable.com",
    "www.dailymotion.com",
    "geo.dailymotion.com",
)

# Short animations, shown like animated pictures.
GIF_HOSTS = ("tenor.com", "giphy.com", "klipy.com")

log = logging.getLogger("shoutbox")


def fixed_url(url):
    parts = urllib.parse.urlsplit(url)
    host = re.sub(r"^(www|mobile|m|old|new|np)\.", "", (parts.hostname or "").lower())
    return urllib.parse.urlunsplit(("https", FIXERS[host], parts.path, parts.query, "")) if host in FIXERS else url


# Pages


class Page(HTMLParser):
    """What the head of a page says about it."""

    def __init__(self, response):
        super().__init__(convert_charrefs=True)
        self.url = response.url
        self.meta = {}  # name -> list of values
        self.links = []
        self.title = ""
        self.component_json = None
        self.capture = None
        charset = response.headers.get_content_charset()
        if not charset:
            match = re.search(rb'<meta[^>]+charset=["\']?([\w-]+)', response.body[:4096], re.I)
            charset = match[1].decode() if match else "utf-8"
        try:
            text = response.body.decode(charset, "replace")
        except LookupError:
            text = response.body.decode("utf-8", "replace")
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        attributes = {name: value or "" for name, value in attrs}
        if tag == "meta":
            name = attributes.get("property") or attributes.get("name") or attributes.get("itemprop") or ""
            content = attributes.get("content", "").strip()
            if name and content:
                self.meta.setdefault(name.lower(), []).append(content)
        elif tag == "link":
            self.links.append(attributes)
        elif tag == "title" and not self.title:
            self.capture = "title"
        elif tag == "script" and attributes.get("id") == "discord:component-embed" and self.component_json is None:
            self.component_json = ""
            self.capture = "component"

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        self.capture = None

    def handle_data(self, data):
        if self.capture == "title":
            self.title += data
        elif self.capture == "component":
            self.component_json += data

    def get(self, *names):
        return next((self.meta[name][0] for name in names if name in self.meta), None)

    def absolute(self, url):
        # Some sites escape their addresses twice.
        absolute = urllib.parse.urljoin(self.url, url.replace("&amp;", "&")) if url else None
        return absolute if absolute and absolute.startswith(("http://", "https://")) else None

    def link(self, rel, content_type=None):
        for link in self.links:
            if rel in link.get("rel", "").lower().split() and (content_type is None or link.get("type", "").lower() in content_type) and link.get("href"):
                return self.absolute(link["href"])
        return None

    def color(self):
        """The colour of the site. White counts as none, as for Discord."""
        color = (self.get("theme-color") or "").strip().lower()
        return color if re.fullmatch(r"#(?:[0-9a-f]{3}|[0-9a-f]{6})", color) and color.strip("#f") else None

    def number(self, *names):
        value = self.get(*names)
        return int(value) if value and value.isdigit() and int(value) > 0 else None


def shorten(text, length):
    text = (text or "").strip()
    return text if len(text) <= length else text[: length - 1].rstrip() + "…"


def fetch_json(url, accept="application/json"):
    response = safefetch.fetch(url, accept=accept, user_agent="Discordbot/2.0")
    if response.status != 200:
        raise FetchError(f"{url} : HTTP {response.status}")
    try:
        answer = json.loads(response.body)
    except ValueError as error:
        raise FetchError(f"{url} : JSON invalide") from error
    if not isinstance(answer, dict):
        raise FetchError(f"{url} : objet JSON attendu")
    return answer


def optional(what, function, *args):
    """For what completes a preview: without it, the rest is still worth showing."""
    try:
        return function(*args)
    except FetchError as error:
        log.info("%s: %s", what, error)
        return None


# Component embeds


def related_hosts(a, b):
    a, b = ((urllib.parse.urlsplit(url).hostname or "").lower() for url in (a, b))
    return a == b or a.endswith("." + b) or b.endswith("." + a)


def component_embed(page):
    text = page.component_json
    if text is None:
        link = page.link("discord:component-embed")
        if not link or not related_hosts(link, page.url):
            return None
        answer = optional("component embed", fetch_json, link)
        if answer is None:
            return None
    else:
        if len(text.encode()) > COMPONENT_MAX_BYTES:
            log.info("component embed of %s: over %d bytes", page.url, COMPONENT_MAX_BYTES)
            return None
        try:
            answer = json.loads(text)
        except ValueError as error:
            log.info("component embed of %s: %s", page.url, error)
            return None
    container = answer.get("component") if isinstance(answer, dict) else None
    if not isinstance(container, dict) or container.get("type") != 17:
        log.info("component embed of %s: no container", page.url)
        return None
    accent = container.get("accent_color")
    return {"kind": "components", "component": container, "color": f"#{accent:06x}" if isinstance(accent, int) and 0 <= accent <= 0xFFFFFF else None}


# Mastodon statuses


def account_name(account):
    return f"{account.get('display_name') or account.get('username', '')} (@{account.get('acct') or account.get('username', '')})"


def mastodon_media(status):
    media = []
    for attachment in status.get("media_attachments") or []:
        url = attachment.get("url") or attachment.get("remote_url")
        if not url:
            continue
        size = ((attachment.get("meta") or {}).get("original")) or {}
        media.append({
            "type": "video" if attachment.get("type") in ("video", "gifv") else "image",
            "url": url,
            "poster": attachment.get("preview_url"),
            "width": size.get("width"),
            "height": size.get("height"),
            "alt": attachment.get("description"),
        })
    return media


def mastodon_embed(page, url):
    link = page.link("alternate", ("application/activity+json",))
    match = link and re.fullmatch(r"(https?://[^/]+)/(?:users/[^/]+/statuses|@[^/]+)/(\w+)/?", link)
    if not match:
        return None
    status = optional("mastodon status", fetch_json, f"{match[1]}/api/v1/statuses/{match[2]}")
    if not status or not status.get("account"):
        return None
    account = status["account"]
    content = status.get("content") or ""
    media = mastodon_media(status)
    quoted = (status.get("quote") or {}).get("quoted_status")
    if quoted:
        # Shown under the text, as Discord does.
        content += '<blockquote><b><a href="{}">{}</a></b><br>{}</blockquote>'.format(*(escape(value) for value in (quoted.get("url") or url, account_name(quoted.get("account") or {}))), quoted.get("content") or "")
        media = media or mastodon_media(quoted)
    reply_to = status.get("in_reply_to_account")
    if reply_to:
        content = f'<a href="{escape(reply_to.get("url") or url)}">↩ {escape(reply_to.get("display_name") or reply_to.get("username") or "")}</a><br>{content}'
    return {
        "kind": "card",
        "color": page.color() or MASTODON_COLOR,
        "author": {"name": account_name(account), "url": account.get("url"), "icon": account.get("avatar")},
        "title": shorten(status.get("spoiler_text"), TITLE_LENGTH),
        "html": content,
        "media": media,
        "footer": {"text": page.get("og:site_name") or urllib.parse.urlsplit(url).hostname, "icon": page.link("apple-touch-icon") or page.link("icon")},
        "timestamp": status.get("created_at"),
    }


def escape(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


# Open Graph, Twitter cards, oEmbed

VIDEO_FILE = re.compile(r"\.(mp4|webm|mov|m4v)(\?|$)", re.I)


def open_graph_embed(page):
    title = page.get("og:title", "twitter:title") or page.title
    description = page.get("og:description", "twitter:description", "description")
    image = page.absolute(page.get("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"))
    images = list(dict.fromkeys(filter(None, map(page.absolute, page.meta.get("og:image", [])))))
    video = page.absolute(page.get("og:video:secure_url", "og:video", "og:video:url", "twitter:player:stream"))
    video_type = page.get("og:video:type", "twitter:player:stream:content_type") or ""
    oembed = page.link("alternate", ("application/json+oembed", "text/json+oembed"))
    is_gif = re.sub(r"^www\.", "", urllib.parse.urlsplit(page.url).hostname or "") in GIF_HOSTS
    # Nothing but the picture is shown for these.
    oembed = (optional("oembed", fetch_json, oembed) if oembed and not is_gif else None) or {}
    title = shorten(title or oembed.get("title"), TITLE_LENGTH)
    author = oembed.get("author_name")
    if not image and isinstance(oembed.get("thumbnail_url"), str):
        image = page.absolute(oembed["thumbnail_url"])
    if not title and not description and not image and not video:
        return None

    size = {"width": page.number("og:image:width", "twitter:image:width"), "height": page.number("og:image:height", "twitter:image:height")}
    media, thumbnail = [], None
    player = page.absolute(page.get("og:video:secure_url", "og:video:url", "og:video", "twitter:player"))
    if not player or urllib.parse.urlsplit(player).scheme != "https" or urllib.parse.urlsplit(player).hostname not in PLAYER_HOSTS:
        player = None
    if player:
        player = {
            "url": player,
            "poster": image,
            "width": page.number("og:video:width", "twitter:player:width") or 1280,
            "height": page.number("og:video:height", "twitter:player:height") or 720,
        }
    elif video and (video_type.startswith("video/") or VIDEO_FILE.search(video)):
        media = [{"type": "video", "url": video, "poster": image, "width": page.number("og:video:width"), "height": page.number("og:video:height")}]
    elif len(images) > 1 and page.get("twitter:card") == "summary_large_image":
        media = [{"type": "image", "url": other} for other in images[:10]]
    elif image and (page.get("twitter:card") in ("summary_large_image", "player") or oembed.get("type") == "photo"):
        media = [{"type": "image", "url": image, **size}]
    elif image:
        thumbnail = {"url": image, **size}
    if media and not title and not author:
        return {"kind": media[0]["type"], "media": media[:1]}
    return {
        "kind": "card",
        "color": page.color(),
        "provider": oembed.get("provider_name") or page.get("og:site_name"),
        "author": {"name": author, "url": oembed.get("author_url")} if author else None,
        "title": title,
        # Discord doesn't show the description of videos that play in the page.
        "description": None if player else shorten(description, DESCRIPTION_LENGTH),
        "thumbnail": thumbnail,
        "media": media,
        "player": player,
    }


# Files


def picture_size(data):
    """(width, height) of a PNG, GIF, WebP or JPEG picture, from its first bytes."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        return struct.unpack(">II", data[16:24])
    if data[:4] == b"GIF8" and len(data) >= 10:
        return struct.unpack("<HH", data[6:10])
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP" and len(data) >= 30:
        if data[12:16] == b"VP8X":
            return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        if data[12:16] == b"VP8L":
            bits = int.from_bytes(data[21:25], "little")
            return 1 + (bits & 0x3FFF), 1 + (bits >> 14 & 0x3FFF)
        width, height = struct.unpack("<HH", data[26:30])
        return width & 0x3FFF, height & 0x3FFF
    if data[:2] == b"\xff\xd8":
        position = 2
        while position + 9 < len(data) and data[position] == 0xFF:
            marker = data[position + 1]
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                height, width = struct.unpack(">HH", data[position + 5:position + 9])
                return width, height
            position += 2 + struct.unpack(">H", data[position + 2:position + 4])[0]
    return None, None


def file_embed(url, response):
    kind = response.content_type.partition("/")[0]
    if kind == "image":
        width, height = picture_size(response.body)
        return {"kind": "image", "media": [{"type": "image", "url": url, "width": width, "height": height}]}
    if kind in ("video", "audio"):
        return {"kind": kind, "media": [{"type": kind, "url": url}]}
    name = urllib.parse.unquote(urllib.parse.urlsplit(url).path.rpartition("/")[2])
    return {"kind": "file", "name": response.headers.get_filename() or name or url, "size": response.length}


# Sites that Discord's client knows


def youtube_embed(url):
    """The page of a video is heavy, and may ask for consent instead: oEmbed says the same."""
    parts = urllib.parse.urlsplit(url)
    query = urllib.parse.parse_qs(parts.query)
    host = re.sub(r"^(www|m|music)\.", "", parts.hostname or "")
    if host == "youtu.be":
        match = re.match(r"/([\w-]{11})(?:/|$)", parts.path)
    elif host == "youtube.com":
        match = re.fullmatch(r"([\w-]{11})", query.get("v", [""])[0]) if parts.path == "/watch" else re.match(r"/(?:shorts|embed|live|v)/([\w-]{11})(?:/|$)", parts.path)
    else:
        return None
    if not match:
        return None
    is_short = parts.path.startswith("/shorts/")
    answer = fetch_json("https://www.youtube.com/oembed?" + urllib.parse.urlencode({"url": f"https://www.youtube.com/watch?v={match[1]}", "format": "json"}))
    player = f"https://www.youtube.com/embed/{match[1]}"
    start = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?", query.get("t", query.get("start", [""]))[0])
    seconds = sum(int(value or 0) * unit for value, unit in zip(start.groups(), (3600, 60, 1))) if start else 0
    if seconds:
        player += f"?start={seconds}"
    return {
        "kind": "card",
        "color": "#ff0000",
        "provider": "YouTube",
        "author": {"name": answer.get("author_name"), "url": answer.get("author_url")},
        "title": shorten(answer.get("title"), TITLE_LENGTH),
        "player": {"url": player, "poster": answer.get("thumbnail_url"), "width": 720 if is_short else 1280, "height": 1280 if is_short else 720},
    }


def music_embed(url):
    """Players that say everything by themselves: nothing to read."""
    parts = urllib.parse.urlsplit(url)
    if parts.hostname == "open.spotify.com":
        match = re.match(r"(?:/intl-[a-z-]+)?(?:/user/[^/]+)?/(track|album|artist|playlist|episode|show)/(\w+)", parts.path)
        if match:
            height = {"track": 80, "episode": 232, "show": 232}.get(match[1], 352)
            return {"kind": "frame", "url": f"https://open.spotify.com/embed/{match[1]}/{match[2]}?utm_source=discord&utm_medium=desktop", "height": height}
    if parts.hostname == "music.apple.com" and (match := re.match(r"/[a-z]{2}/(album|song|playlist|artist|music-video)/", parts.path)):
        song = urllib.parse.parse_qs(parts.query).get("i", [""])[0]
        height = 175 if match[1] == "song" or song else 371 if match[1] == "music-video" else 450
        query = {"theme": "dark", **({"i": song} if song else {})}
        return {"kind": "frame", "url": f"https://embed.music.apple.com{parts.path}?{urllib.parse.urlencode(query)}", "height": height}
    return None


def finish_embed(url, embed):
    """What depends on the site more than on what its page says."""
    host = re.sub(r"^www\.", "", urllib.parse.urlsplit(url).hostname or "")
    if embed["kind"] == "card" and host in GIF_HOSTS and embed["media"] and embed["media"][0]["type"] == "video":
        return {"kind": "gifv", "media": embed["media"]}
    if embed["kind"] == "card" and host == "tiktok.com" and (match := re.search(r"/video/(\d+)", url)):
        poster = (embed["media"] or [embed["thumbnail"] or {}])[0]
        return {**embed, "player": {"url": f"https://www.tiktok.com/player/v1/{match[1]}", "poster": poster.get("poster") or poster.get("url"), "width": 576, "height": 1024}}
    return embed


# All together


def make_embed(url):
    """The preview of a page, or None if it says nothing about itself."""
    url = safefetch.quote_url(url)
    if embed := youtube_embed(url) or music_embed(url):
        return embed
    response = safefetch.fetch(fixed_url(url))
    if response.status == 429 or response.status >= 500:
        raise FetchError(f"{response.url} : HTTP {response.status}")
    if response.status != 200:
        log.info("embed: %s : HTTP %d", response.url, response.status)
        return None
    if response.content_type not in ("text/html", "application/xhtml+xml"):
        # The address of a file that a fixer redirects to is the one to show, not the page of the link.
        return file_embed(url if fixed_url(url) == url else response.url, response)
    page = Page(response)
    embed = component_embed(page) or mastodon_embed(page, url) or open_graph_embed(page)
    return finish_embed(url, embed) if embed else None


class Cache:
    """The previews on disk. Several servers can use the same file."""

    def __init__(self, file):
        file.parent.mkdir(parents=True, exist_ok=True)
        # One connection for all the threads, one at a time. Without isolation level, each statement is a transaction.
        self.lock = threading.Lock()
        self.db = sqlite3.connect(file, timeout=10, isolation_level=None, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode = WAL")
        self.db.execute("CREATE TABLE IF NOT EXISTS embeds (url TEXT PRIMARY KEY, made_at REAL NOT NULL, embed TEXT NOT NULL)")
        self.db.execute("CREATE INDEX IF NOT EXISTS embeds_made_at ON embeds (made_at)")

    def get(self, url):
        """Returns (made_at, embed), or None. The embed is None for a page that has no preview."""
        with self.lock:
            row = self.db.execute("SELECT made_at, embed FROM embeds WHERE url = ?", (url,)).fetchone()
        if not row:
            return None
        made_at, embed = row[0], json.loads(row[1])
        return (made_at, embed) if time.time() - made_at < (MAX_AGE if embed else MAX_AGE_NOTHING) else None

    def put(self, url, made_at, embed):
        with self.lock:
            self.db.execute("INSERT OR REPLACE INTO embeds (url, made_at, embed) VALUES (?, ?, ?)", (url, made_at, json.dumps(embed, ensure_ascii=False)))

    def prune(self, before):
        with self.lock:
            return self.db.execute("DELETE FROM embeds WHERE made_at < ?", (before,)).rowcount


class Embeds:
    """Makes previews in the background and keeps them, in memory and on disk. Readers ask for what is new since a version."""

    def __init__(self, forum, avatars):
        self.cache = Cache(CACHE_FILE)
        self.forum = forum
        self.avatars = avatars
        self.lock = threading.Lock()
        self.queue = queue.SimpleQueue()
        self.known = {}  # url -> when it was asked for, or when its preview was made
        self.ready = {}  # url -> (version, embed)
        self.blocked = set()
        self.version = 0
        self.session = str(int(time.time()))
        self.prune()
        for index in range(WORKERS):
            threading.Thread(target=self.run, name=f"embeds-{index}", daemon=True).start()

    def want(self, url, from_forum=False):
        with self.lock:
            if url in self.known:
                return
            self.known[url] = time.time()
        if cached := self.cache.get(url):
            self.publish(url, *cached)
        elif from_forum:
            self.forum.want(url, lambda embed: self.finish(url, embed))
        else:
            self.queue.put((url, 0))

    def since(self, version):
        """`version` is what the last answer gave, or anything else to get everything."""
        session, _, number = version.partition("-")
        after = int(number) if session == self.session and number.isdigit() else 0
        with self.lock:
            return {"version": f"{self.session}-{self.version}", "embeds": {url: embed for url, (number, embed) in self.ready.items() if number > after}}

    def retry_blocked(self):
        with self.lock:
            urls, self.blocked = self.blocked, set()
        for url in urls:
            self.queue.put((url, 0))

    def publish(self, url, made_at, embed):
        with self.lock:
            self.known[url] = made_at
        if embed is None:
            return
        if embed["kind"] == "forum" and embed["author_id"]:
            self.avatars.want(embed["author_id"])
        with self.lock:
            self.version += 1
            self.ready[url] = (self.version, embed)

    def finish(self, url, embed):
        made_at = time.time()
        self.cache.put(url, made_at, embed)
        self.publish(url, made_at, embed)
        self.prune()

    def prune(self):
        """Forgets the old previews. Called for each new one, which is enough to keep their number down."""
        before = time.time() - MAX_AGE
        if count := self.cache.prune(before):
            log.info("%d old preview(s) removed", count)
        with self.lock:
            for url in [url for url, made_at in self.known.items() if made_at < before]:
                del self.known[url]
                self.ready.pop(url, None)

    def run(self):
        while True:
            url, attempt = self.queue.get()
            try:
                self.finish(url, make_embed(url))
            except NotAllowed as error:
                log.info("embed: %s", error)
                with self.lock:
                    self.blocked.add(url)
            except FetchError as error:
                if attempt == len(RETRY_AFTER):
                    log.info("embed: %s, giving up", error)
                    self.finish(url, None)
                else:
                    log.info("embed: %s, retrying in %.0f s", error, RETRY_AFTER[attempt])
                    timer = threading.Timer(RETRY_AFTER[attempt], self.queue.put, ((url, attempt + 1),))
                    timer.daemon = True
                    timer.start()
            except Exception:
                # A page can be wrong in ways that nobody thought of: say it, and go on with the others.
                log.exception("embed of %s", url)
