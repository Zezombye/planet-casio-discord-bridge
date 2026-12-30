// Reads the posts of a page of the forum of Planète Casio, which has no API.

const SITE = "https://www.planet-casio.com";

// Tags that go out as they are, without their attributes.
const PLAIN_TAGS = new Set(["b", "strong", "i", "em", "u", "s", "strike", "del", "sub", "sup", "small", "big", "ul", "ol", "li", "pre", "code", "blockquote", "table", "thead", "tbody", "tr", "td", "th"]);
// Their content goes out, not them.
const TRANSPARENT_TAGS = new Set(["span", "font", "label", "tt", "a"]);
const BLOCK_TAGS = new Set(["div", "p", "center", "h1", "h2", "h3", "h4", "h5", "h6"]);

const escapeHtml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const squeeze = (text) => text.replace(/\s+/g, " ").trim();
const trimHtml = (html) => html.replace(/^(?:\s|<br>)+|(?:\s|<br>)+$/g, "");

function absoluteUrl(url, base) {
    try {
        return new URL(url, base).href;
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return ""; // written by somebody, and not an address
    }
}

// The text of a [code] block, where the site has written the line breaks and the spaces in HTML.
function codeText(node) {
    return [...node.childNodes].map((child) => {
        if (child.nodeType === Node.TEXT_NODE) return child.data.replace(/[\r\n]/g, "").replace(/\u00a0/g, " ");
        return child.nodeName === "BR" ? "\n" : codeText(child);
    }).join("");
}

// The content of a post, as HTML with only the tags that renderContent knows.
function cleanPost(nodes) {
    const html = nodes.map((node) => {
        // Real line breaks are <br>. Those of the source would show too, as the page keeps white space.
        if (node.nodeType === Node.TEXT_NODE) return escapeHtml(node.data.replace(/[ \t\r\n]+/g, " "));
        if (node.nodeType !== Node.ELEMENT_NODE || node.nodeName === "SCRIPT" || node.nodeName === "STYLE") return "";
        const tag = node.localName;
        const inner = () => cleanPost([...node.childNodes]);
        const url = (name) => escapeHtml(absoluteUrl(node.getAttribute(name), SITE));
        if (tag === "br" || tag === "hr") return `<${tag}>`;
        if (tag === "img") {
            const size = ["width", "height"].map((name) => /^\d+px$/.test(node.style[name]) ? ` ${name}="${Number.parseInt(node.style[name], 10)}"` : "").join("");
            return `<img src="${url("src")}"${size}>`;
        }
        if (node.classList.contains("citation")) return `<blockquote>${trimHtml(inner())}</blockquote>`;
        if (node.classList.contains("code") || node.classList.contains("code_indent")) return `<pre><code>${escapeHtml(codeText(node).replace(/^\n+|\n+$/g, ""))}</code></pre>`;
        if (node.classList.contains("spoiler")) {
            const isTitle = (child) => child.classList.contains("title");
            const label = squeeze([...node.children].find(isTitle)?.textContent ?? "Spoiler");
            const hiddenNodes = [...node.children].filter((child) => !isTitle(child)).flatMap((child) => [...child.childNodes]);
            return `<details><summary>${escapeHtml(label)}</summary>${trimHtml(cleanPost(hiddenNodes))}</details>`;
        }
        if (tag === "a" && node.hasAttribute("href")) return `<a href="${url("href")}">${inner()}</a>`;
        if (["iframe", "video", "embed", "source"].includes(tag) && node.hasAttribute("src")) return `<a href="${url("src")}">${url("src")}</a>`;
        if (tag === "span" && node.style.color) return `<span style="color: ${escapeHtml(node.style.color)}">${inner()}</span>`;
        if (PLAIN_TAGS.has(tag)) return `<${tag}>${inner()}</${tag}>`;
        if (BLOCK_TAGS.has(tag)) return `<div>${/^h\d$/.test(tag) ? `<b>${inner()}</b>` : inner()}</div>`;
        if (!TRANSPARENT_TAGS.has(tag)) console.warn("Balise inconnue dans le forum :", node);
        return inner();
    }).join("");
    // A space at the start of a line shows, as white space is kept.
    return html.replace(/(<br>|<\/?div>|<li>|<\/blockquote>|<\/pre>|<\/details>) +/g, "$1");
}

// The posts of a page, as a Map from their number to their content. The first post of the topic, which the site repeats on every page, has the key null.
function parseTopic(html) {
    const page = new DOMParser().parseFromString(html, "text/html");
    const title = squeeze(page.querySelector(".topic-intro h4")?.textContent ?? "") || null;
    const posts = new Map();
    for (const block of page.querySelectorAll("div.topic-post")) {
        const profile = block.querySelector(":scope > .profile");
        const body = block.querySelector(":scope > div:not(.profile)");
        const name = profile?.querySelector("a.profile-name");
        const intro = body?.querySelector(":scope > .topic-intro, :scope > .topic-post-intro");
        if (!name || !intro) continue;
        const isFirst = intro.classList.contains("topic-intro");
        const id = isFirst ? null : Number.parseInt(intro.querySelector("a[name]")?.name, 10);
        if (Number.isNaN(id)) continue;
        const content = [];
        for (let node = intro.nextSibling; node; node = node.nextSibling) {
            if (node.nodeType === Node.ELEMENT_NODE) {
                if (node.classList.contains("signature") || (isFirst && node.matches("p[align=right]"))) break;
                if (node.classList.contains("smallscreen-separator")) continue;
            }
            content.push(node);
        }
        const avatar = /\/storage\/avatars\/(\d+)\.\w+/.exec(profile.querySelector("img")?.getAttribute("src") ?? "");
        posts.set(id, {
            title,
            author: squeeze(name.textContent),
            author_url: absoluteUrl(name.getAttribute("href"), SITE),
            author_css: profile.querySelector(".profile-group")?.getAttribute("style") ?? "",
            author_id: avatar ? Number(avatar[1]) : null,
            html: trimHtml(cleanPost(content)),
        });
    }
    return posts;
}
