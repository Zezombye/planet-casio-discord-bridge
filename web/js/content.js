// Turns the HTML written by others (messages, posts of the forum, statuses) into safe DOM nodes, with the classes of our stylesheet.

// File name (without .gif) -> code to type. From the editor and the messages of the forum.
export const SMILEYS = {
    smile: ":)",
    wink: ";)",
    grin: ":D",
    mrgreen: ":E",
    hehe: ":p",
    lol: ":lol:",
    mdr: ":mdr:",
    eyebrows: "^^",
    cool: ":cool:",
    cool2: "8)",
    love: ":love:",
    welldone: ":good:",
    champion: ":champ:",
    merci: ":thx:",
    bow: ":bow:",
    bounce: ":bounce:",
    waza: ":waza:",
    whistle: ":whistle:",
    pointer: ":here:",
    rolleyes: ":mmm:",
    shocked: ":O",
    shocked2: ":omg:",
    eek: "0_0",
    confused2: ":oops:",
    redface: ":sry:",
    sad: ":(",
    cry: ":'(",
    mad: ":@",
    evil: ":grr:",
    twisted: ">:)",
    insults: ":argh:",
    banghead2: ":aie:",
    boulet2: ":boulet2:",
    fusil: ":fusil:",
};

// Emojis that the site has not. The codes are ours: server.py replaces them (same list there) before sending.
export const UNICODE_EMOJIS = {
    ":skull:": "💀",
    ":sob:": "😭",
    ":thinking:": "🤔",
};

const ALLOWED_TAGS = new Set(["A", "B", "STRONG", "I", "EM", "U", "S", "STRIKE", "DEL", "CODE", "PRE", "BLOCKQUOTE", "SPAN", "BR", "SMALL", "BIG", "SUB", "SUP", "P", "DIV"]);
// In previews only: the site doesn't give them in messages.
const RICH_TAGS = new Set(["UL", "OL", "LI", "HR", "DETAILS", "SUMMARY", "TABLE", "THEAD", "TBODY", "TR", "TD", "TH", "H1", "H2", "H3"]);
const SMILEY_URL = /^https:\/\/www\.planet-casio\.com\/images\/smileys\/(\w+)\.gif$/;
const MENTION = /@([\p{L}\p{N}_-]+)/gu;
const DISCORD_EMOJI = /<a?:(\w+):(\d+)>/g;

// Text with the emojis of Discord (<:name:id>) that some sites put in their previews.
export function withDiscordEmojis(text) {
    const nodes = [];
    let last = 0;
    for (const match of text.matchAll(DISCORD_EMOJI)) {
        const image = document.createElement("img");
        image.className = "emoji is-discord";
        image.src = `https://cdn.discordapp.com/emojis/${match[2]}.webp?size=48`;
        image.alt = image.title = `:${match[1]}:`;
        nodes.push(text.slice(last, match.index), image);
        last = match.index + match[0].length;
    }
    nodes.push(text.slice(last));
    return nodes;
}

function convertText(text, state, result) {
    if (!state) return withDiscordEmojis(text);
    const nodes = [];
    let last = 0;
    for (const match of text.matchAll(MENTION)) {
        const name = match[1].toLowerCase();
        if (name === state.username) result.mentionsUser = true;
        else if (!state.authors.has(name)) continue;
        const mention = document.createElement("span");
        mention.className = "mention";
        mention.textContent = match[0];
        nodes.push(text.slice(last, match.index), mention);
        last = match.index + match[0].length;
    }
    nodes.push(text.slice(last));
    return nodes;
}

function convertImage(source, isRich) {
    const src = source.getAttribute("src") ?? "";
    const file = src.match(SMILEY_URL)?.[1];
    if (file in SMILEYS) {
        const image = document.createElement("img");
        image.className = "emoji";
        image.src = `/smileys/${file}.gif`;
        image.alt = image.title = SMILEYS[file];
        return image;
    }
    if (isRich && /^https?:/.test(src)) {
        const image = document.createElement("img");
        image.className = "embed-inline-image";
        image.src = src;
        image.alt = source.alt;
        image.loading = "lazy";
        for (const name of ["width", "height"]) if (source.hasAttribute(name)) image[name] = source[name];
        return image;
    }
    console.warn("Image inconnue dans un message :", src);
    return document.createTextNode(file ? `:${file}:` : src);
}

// Without `state`, the source is a preview rather than a message: no mentions, more tags.
function convert(source, state, result) {
    if (source.nodeType === Node.TEXT_NODE) return convertText(source.data, state, result);
    if (source.nodeType !== Node.ELEMENT_NODE || source.tagName === "SCRIPT" || source.tagName === "STYLE") return [];
    const isRich = state === null;
    if (source.tagName === "IMG") return [convertImage(source, isRich)];
    const children = [...source.childNodes].flatMap((child) => convert(child, state, result));
    if (!ALLOWED_TAGS.has(source.tagName) && !(isRich && RICH_TAGS.has(source.tagName))) {
        console.warn("Balise inconnue dans un message :", source.outerHTML);
        return children;
    }
    const node = document.createElement(source.tagName);
    if (source.tagName === "A") {
        const href = source.getAttribute("href") ?? "";
        if (!/^(https?|mailto):/i.test(href)) return children;
        node.href = href;
        node.target = "_blank";
        node.rel = "noopener noreferrer";
        node.title = href;
    }
    if (source.style.color) node.style.color = readableCssColour(source.style.color);
    node.append(...children);
    return [node];
}

export function renderContent(target, html, state) {
    const result = { mentionsUser: false };
    // The parsed document is inert: nothing in it runs or gets loaded.
    const parsed = new DOMParser().parseFromString(html, "text/html");
    target.append(...[...parsed.body.childNodes].flatMap((child) => convert(child, state, result)));
    if (!state) return result;

    const smileys = target.querySelectorAll(".emoji");
    if (smileys.length && !target.textContent.trim()) smileys.forEach((image) => image.classList.add("is-jumbo"));
    return result;
}

// Relative luminance (WCAG) of an sRGB colour.
function luminance(rgb) {
    const [r, g, b] = rgb.map((value) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const MIN_CONTRAST = 4.5;
const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

function toRgb(cssColour) {
    context.fillStyle = cssColour;
    context.fillRect(0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
}

let backgroundLuminance = null;

// The colours of the groups are made for the white background of the site ("blue", "green", dark purple): mix in white until they can be read on ours, which keeps the hue.
function readableColour(rgb) {
    backgroundLuminance ??= luminance(toRgb(getComputedStyle(document.body).backgroundColor));
    for (let white = 0; ; white += 0.05) {
        const mixed = rgb.map((value) => Math.round(value + (255 - value) * white));
        if ((luminance(mixed) + 0.05) / (backgroundLuminance + 0.05) >= MIN_CONTRAST) return `rgb(${mixed.join(", ")})`;
    }
}

const readableCssColour = (colour) => readableColour(toRgb(colour));

const authorStyles = new Map();

export function renderAuthorStyle(node, css) {
    if (!css) return;
    if (!authorStyles.has(css)) {
        const style = document.createElement("span").style;
        style.cssText = css;
        if (style.color === "transparent") {
            // Gradient, seen through the text. The browser has turned its colours into rgb().
            style.backgroundImage = style.backgroundImage.replace(/rgb\((\d+), (\d+), (\d+)\)/g, (_, ...rgb) => readableColour(rgb.slice(0, 3).map(Number)));
        } else if (style.color) {
            style.color = readableCssColour(style.color);
        }
        authorStyles.set(css, style.cssText);
    }
    node.style.cssText = authorStyles.get(css);
}
