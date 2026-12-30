"""Reads the posts of a page of the forum of Planète Casio, which has no API."""

import html
import logging
import re
import urllib.parse
from html.parser import HTMLParser

SITE = "https://www.planet-casio.com"
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
# Tags that go out as they are, without their attributes.
PLAIN_TAGS = {"b", "strong", "i", "em", "u", "s", "strike", "del", "sub", "sup", "small", "big", "ul", "ol", "li", "pre", "code", "blockquote", "table", "thead", "tbody", "tr", "td", "th"}
# Their content goes out, not them.
TRANSPARENT_TAGS = {"span", "font", "label", "tt", "a"}
BLOCK_TAGS = {"div", "p", "center"}

log = logging.getLogger("shoutbox")


class Node:
    def __init__(self, tag, attributes=(), parent=None):
        self.tag = tag
        self.attributes = {name: value or "" for name, value in attributes}
        self.classes = set(self.attributes.get("class", "").split())
        self.parent = parent
        self.children = []  # Node, or str for text

    def elements(self):
        return [child for child in self.children if isinstance(child, Node)]

    def walk(self):
        for child in self.elements():
            yield child
            yield from child.walk()

    def find(self, tag=None, class_name=None):
        return next((node for node in self.walk() if (tag is None or node.tag == tag) and (class_name is None or class_name in node.classes)), None)

    def text(self):
        return "".join(child if isinstance(child, str) else child.text() for child in self.children)


class TreeBuilder(HTMLParser):
    """The posts are BBCode turned into HTML by the site: tags are balanced, except for a few that are never closed."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = self.current = Node("root")

    def handle_starttag(self, tag, attrs):
        node = Node(tag, attrs, self.current)
        self.current.children.append(node)
        if tag not in VOID_TAGS:
            self.current = node

    def handle_startendtag(self, tag, attrs):
        self.current.children.append(Node(tag, attrs, self.current))

    def handle_endtag(self, tag):
        node = self.current
        while node.parent and node.tag != tag:
            node = node.parent
        if node.parent:
            self.current = node.parent

    def handle_data(self, data):
        self.current.children.append(data)


def parse_html(source):
    builder = TreeBuilder()
    builder.feed(source)
    builder.close()
    return builder.root


def squeeze(text):
    return " ".join(text.split())


def code_text(node):
    """The text of a [code] block, where the site has written the line breaks and the spaces in HTML."""
    parts = []
    for child in node.children:
        if isinstance(child, str):
            parts.append(child.replace("\n", "").replace("\r", "").replace("\xa0", " "))
        elif child.tag == "br":
            parts.append("\n")
        else:
            parts.append(code_text(child))
    return "".join(parts)


def clean(nodes):
    """The content of a post, with only the tags that the page knows how to show."""
    out = []
    for node in nodes:
        if isinstance(node, str):
            # Real line breaks are <br>. Those of the source would show too, as the page keeps white space.
            out.append(html.escape(re.sub(r"[ \t\r\n]+", " ", node), quote=False))
            continue
        inner = clean(node.children) if node.tag not in ("script", "style") else ""
        if node.tag == "br":
            out.append("<br>")
        elif node.tag == "hr":
            out.append("<hr>")
        elif node.tag == "img":
            source = html.escape(urllib.parse.urljoin(SITE, node.attributes.get("src", "")))
            size = "".join(f' {name}="{match[1]}"' for name in ("width", "height") if (match := re.search(rf"(?:^|;)\s*{name}:\s*(\d+)px", node.attributes.get("style", ""))))
            out.append(f'<img src="{source}"{size}>')
        elif "citation" in node.classes:
            out.append(f"<blockquote>{trim(inner)}</blockquote>")
        elif "code" in node.classes or "code_indent" in node.classes:
            out.append(f"<pre><code>{html.escape(code_text(node).strip(chr(10)), quote=False)}</code></pre>")
        elif "spoiler" in node.classes:
            titles = [child for child in node.elements() if "title" in child.classes]
            body = [content for child in node.elements() if "title" not in child.classes for content in child.children]
            label = squeeze(titles[0].text()) if titles else "Spoiler"
            out.append(f"<details><summary>{html.escape(label, quote=False)}</summary>{trim(clean(body))}</details>")
        elif node.tag == "a" and node.attributes.get("href"):
            out.append(f'<a href="{html.escape(urllib.parse.urljoin(SITE, node.attributes["href"]))}">{inner}</a>')
        elif node.tag in ("iframe", "video", "embed", "source") and node.attributes.get("src"):
            link = html.escape(urllib.parse.urljoin(SITE, node.attributes["src"]))
            out.append(f'<a href="{link}">{link}</a>')
        elif node.tag == "span" and (match := re.search(r"(?:^|;)\s*color:\s*([\w#(),.% ]+)", node.attributes.get("style", ""))):
            out.append(f'<span style="color: {match[1].strip()}">{inner}</span>')
        elif node.tag in PLAIN_TAGS:
            out.append(f"<{node.tag}>{inner}</{node.tag}>")
        elif re.fullmatch(r"h[1-6]", node.tag):
            out.append(f"<div><b>{inner}</b></div>")
        elif node.tag in BLOCK_TAGS:
            out.append(f"<div>{inner}</div>")
        else:
            if node.tag not in TRANSPARENT_TAGS:
                log.info("forum: unknown tag <%s %s>", node.tag, node.attributes)
            out.append(inner)
    # A space at the start of a line shows, as white space is kept.
    return re.sub(r"(<br>|<div>|<li>|</div>|</blockquote>|</pre>|</details>) +", r"\1", "".join(out))


def trim(content):
    return re.sub(r"^(?:\s|<br>)+|(?:\s|<br>)+$", "", content)


def parse_topic(source):
    """Returns the posts of a page as {post id: post}. The first post of the topic, which the site repeats on every page, has the key None."""
    root = parse_html(source)
    category = root.find("h2")
    posts = {}
    title = None
    for block in root.walk():
        if block.tag != "div" or "topic-post" not in block.classes:
            continue
        parts = block.elements()
        profile = next((part for part in parts if "profile" in part.classes), None)
        body = next((part for part in parts if part.tag == "div" and part is not profile), None)
        name = profile.find("a", "profile-name") if profile else None
        if not body or not name:
            continue
        opening = body.find("div", "topic-intro")
        intro = opening or body.find("p", "topic-post-intro")
        if not intro:
            continue
        if opening:
            title = squeeze(opening.find("h4").text())
            post_id = None
        else:
            anchor = next((node for node in intro.walk() if node.tag == "a" and node.attributes.get("name", "").isdigit()), None)
            if not anchor:
                continue
            post_id = int(anchor.attributes["name"])
        children = body.children[body.children.index(intro) + 1:]
        content = []
        for child in children:
            if isinstance(child, Node):
                if "signature" in child.classes or (opening and child.tag == "p" and child.attributes.get("align") == "right"):
                    break
                if "smallscreen-separator" in child.classes:
                    continue
            content.append(child)
        date = re.search(r"Posté le (\d\d/\d\d/\d{4} \d\d:\d\d)", squeeze(intro.text()))
        avatar = re.search(r"/storage/avatars/(\d+)\.(\w+)", (profile.find("img") or Node("img")).attributes.get("src", ""))
        group = profile.find(class_name="profile-group")
        posts[post_id] = {
            "author": squeeze(name.text()),
            "author_url": urllib.parse.urljoin(SITE, name.attributes.get("href", "")),
            "author_css": group.attributes.get("style", "") if group else "",
            "author_id": int(avatar[1]) if avatar else None,
            "date": date[1] if date else None,
            "html": trim(clean(content)),
        }
    for post in posts.values():
        post["title"] = title
        post["category"] = squeeze(category.text()).removeprefix("Forum Casio - ") if category else None
    return posts
