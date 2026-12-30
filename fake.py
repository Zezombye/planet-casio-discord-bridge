"""Channels with made-up messages (fake_messages.json) instead of those of the site, to look at previews and to try the composer: what is sent stays here."""

import html
import json
import re
import threading
import time
from pathlib import Path

from planetcasio import is_robot, prepare

MESSAGES_FILE = Path(__file__).resolve().parent / "fake_messages.json"


def to_html(text):
    """What the site does with a message: escaped text, with links."""
    return re.sub(r"https?://[^\s<]+", lambda match: f'<a href="{match[0]}" target="_blank" rel="noopener">{match[0]}</a>', html.escape(text))


class FakeChannel:
    def __init__(self, name, embeds, username):
        self.name = name
        self.embeds = embeds
        self.username = username
        self.lock = threading.Lock()
        self.messages = []
        data = json.loads(MESSAGES_FILE.read_text(encoding="utf-8"))
        self.authors = data["authors"]
        messages = data["channels"][name]
        for index, message in enumerate(messages):
            # Two minutes apart, the last one now.
            self.add(message["author"], message.get("html") or to_html(message["text"]), time.time() - 120 * (len(messages) - 1 - index), message.get("source", "SHOUTBOX"))

    def add(self, author, content, posted, source="SHOUTBOX"):
        message = {"author": author, "author_id": 0, "groupname": "Membre", "groupcss": "", **self.authors.get(author, {}), "content": content, "posted": int(posted), "source": source}
        prepare(message)
        with self.lock:
            message["id"] = len(self.messages) + 1
            self.messages.append(message)
        if message["forum"]:
            self.embeds.avatars.want(message["author_id"])
        for link in message["embeds"]:
            self.embeds.want(link, from_forum=is_robot(message))

    def read(self, since):
        with self.lock:
            return {"messages": [message for message in self.messages if message["id"] > since], "username": self.username, "checked_at": time.time(), "error": None}

    def post(self, text):
        self.add(self.username, to_html(text), time.time())
