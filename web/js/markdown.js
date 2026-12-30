// The Markdown of Discord, for the text of component embeds. Makes DOM nodes, never HTML text.

import { withDiscordEmojis } from "./content.js";

const SAFE_URL = /^https?:\/\//i;

function element(tag, className, children = []) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
}

function link(url, children) {
    const node = element("a", "", children);
    node.href = url;
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    node.title = url;
    return node;
}

const TIME_STYLES = {
    t: { timeStyle: "short" },
    T: { timeStyle: "medium" },
    d: { dateStyle: "short" },
    D: { dateStyle: "long" },
    f: { dateStyle: "long", timeStyle: "short" },
    F: { dateStyle: "full", timeStyle: "short" },
};
const UNITS = [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]];

function timestamp(seconds, style = "f") {
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return document.createTextNode(`<t:${seconds}>`);
    let text;
    if (style === "R") {
        const difference = seconds - Date.now() / 1000;
        const [unit, size] = UNITS.find(([, size]) => Math.abs(difference) >= size) ?? UNITS.at(-1);
        text = new Intl.RelativeTimeFormat("fr", { numeric: "auto" }).format(Math.round(difference / size), unit);
    } else {
        text = new Intl.DateTimeFormat("fr-FR", TIME_STYLES[style] ?? TIME_STYLES.f).format(date);
    }
    const node = element("time", "markdown-timestamp", [text]);
    node.dateTime = date.toISOString();
    return node;
}

// In order of preference where two of them start at the same place.
const INLINE = [
    [/\\([^\w\s])/, (match) => [match[1]]],
    [/(`+)([^`](?:.*?[^`])?)\1(?!`)/s, (match) => [element("code", "", [match[2].trim() || match[2]])]],
    [/<t:(-?\d{1,14})(?::([tTdDfFR]))?>/, (match) => [timestamp(Number(match[1]), match[2])]],
    [/<a?:\w+:\d+>/, (match) => withDiscordEmojis(match[0])],
    [/\[((?:[^[\]\\]|\\.)+)\]\(<?(https?:\/\/[^\s)>]+)>?(?:\s+"[^"]*")?\)/, (match) => [link(match[2], inline(match[1]))]],
    [/<(https?:\/\/[^\s>]+)>/, (match) => [link(match[1], [match[1]])]],
    [/https?:\/\/[^\s<]*[^\s<.,:;"')\]]/, (match) => [link(match[0], [match[0]])]],
    [/\*\*\*(.+?)\*\*\*(?!\*)/s, (match) => [element("b", "", [element("i", "", inline(match[1]))])]],
    [/\*\*(.+?)\*\*(?!\*)/s, (match) => [element("b", "", inline(match[1]))]],
    [/__(.+?)__(?!_)/s, (match) => [element("u", "", inline(match[1]))]],
    [/\*(?!\s)((?:[^*]|\*\*)+?)(?<!\s)\*(?!\*)/s, (match) => [element("i", "", inline(match[1]))]],
    [/\b_((?:[^_]|__)+?)_\b/s, (match) => [element("i", "", inline(match[1]))]],
    [/~~(.+?)~~/s, (match) => [element("s", "", inline(match[1]))]],
    [/\|\|(.+?)\|\|/s, (match) => [spoiler(inline(match[1]))]],
];

function spoiler(children) {
    const node = element("span", "spoiler", children);
    node.tabIndex = 0;
    node.role = "button";
    node.addEventListener("click", (event) => {
        if (!node.classList.contains("is-revealed")) event.preventDefault();
        node.classList.add("is-revealed");
    });
    return node;
}

function inline(text) {
    const nodes = [];
    while (text) {
        let best = null;
        for (const [pattern, render] of INLINE) {
            const match = pattern.exec(text);
            if (match && (!best || match.index < best.match.index)) best = { match, render };
        }
        if (!best) break;
        const { match, render } = best;
        nodes.push(text.slice(0, match.index), ...render(match));
        text = text.slice(match.index + match[0].length);
    }
    nodes.push(text);
    return nodes.filter((node) => node !== "");
}

const HEADING = /^(#{1,3})\s+(.+)$/;
const SUBTEXT = /^-#\s+(.+)$/;
const LIST_ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/;

export function renderMarkdown(target, text) {
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let paragraph = [];
    // Blocks have margins of their own: a line break only shows between two lines of text.
    const flush = () => {
        while (paragraph.length && !paragraph.at(-1).trim()) paragraph.pop();
        if (paragraph.length) target.append(...inline(paragraph.join("\n")));
        paragraph = [];
    };
    const block = (node) => {
        flush();
        target.append(node);
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let match;
        if (line.startsWith("```")) {
            const end = lines.findIndex((other, index) => index > i && other.trimEnd().endsWith("```"));
            if (end > 0) {
                const last = lines[end].trimEnd().slice(0, -3);
                const code = [...lines.slice(i + 1, end), ...(last ? [last] : [])].join("\n");
                block(element("pre", "", [element("code", "", [code])]));
                i = end;
                continue;
            }
        }
        if ((match = HEADING.exec(line))) {
            block(element(`h${match[1].length}`, "", inline(match[2])));
        } else if ((match = SUBTEXT.exec(line))) {
            block(element("small", "subtext", inline(match[1])));
        } else if (line.startsWith(">>> ")) {
            const quote = element("blockquote");
            renderMarkdown(quote, [line.slice(4), ...lines.slice(i + 1)].join("\n"));
            block(quote);
            return;
        } else if (line.startsWith("> ")) {
            const quoted = [];
            for (; lines[i]?.startsWith("> "); i++) quoted.push(lines[i].slice(2));
            i--;
            const quote = element("blockquote");
            renderMarkdown(quote, quoted.join("\n"));
            block(quote);
        } else if ((match = LIST_ITEM.exec(line))) {
            const isOrdered = /\d/.test(match[2]);
            const list = element(isOrdered ? "ol" : "ul");
            if (isOrdered) list.start = Number.parseInt(match[2], 10);
            for (; (match = LIST_ITEM.exec(lines[i] ?? "")) && /\d/.test(match[2]) === isOrdered; i++) {
                const item = element("li", "", inline(match[3]));
                if (match[1].length >= 2) item.classList.add("is-nested");
                list.append(item);
            }
            i--;
            block(list);
        } else {
            paragraph.push(line);
        }
    }
    flush();
}
