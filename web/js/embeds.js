// Shows the previews made by embeds.py and forum.py. Whatever comes from another site is text or goes through renderContent: never HTML as it is.

import { renderAuthorStyle, renderContent, withDiscordEmojis } from "./content.js";
import { renderMarkdown } from "./markdown.js";

const LARGE = { width: 400, height: 300 }; // Discord's limits for the media of a card
const TALL = { width: 400, height: 450 }; // for an upright video (YouTube, TikTok)
const BARE = { width: 550, height: 350 }; // and for a link straight to a file

export function element(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children.filter((child) => child !== null && child !== undefined));
    return node;
}

export function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#icon-${name}`);
    svg.append(use);
    return svg;
}

const isWebUrl = (url) => typeof url === "string" && /^https?:\/\//i.test(url);

function linkTo(url, className, ...children) {
    const node = element(isWebUrl(url) ? "a" : "span", className, ...children);
    if (isWebUrl(url)) {
        node.href = url;
        node.target = "_blank";
        node.rel = "noopener noreferrer";
    }
    return node;
}

function fit({ width, height }, limits) {
    if (!(width > 0 && height > 0)) return null;
    const scale = Math.min(1, limits.width / width, limits.height / height);
    return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

// Its room is reserved when its size is known. A picture that can't be loaded leaves no hole.
function picture(source, className, limits, onError) {
    const image = element("img", className);
    image.alt = source.alt ?? "";
    if (source.alt) image.title = source.alt;
    image.loading = "lazy";
    image.referrerPolicy = "no-referrer";
    const size = limits && fit(source, limits);
    if (size) {
        image.width = size.width;
        image.height = size.height;
    }
    image.addEventListener("error", () => {
        console.warn("Image non chargée :", source.url);
        (onError ?? (() => image.remove()))();
    });
    image.src = source.url;
    return image;
}

function linkedPicture(source, limits, className = "embed-image") {
    const link = linkTo(source.url, className);
    link.append(picture(source, "", limits, () => link.remove()));
    return link;
}

function video(source, limits, className = "embed-video") {
    const node = element("video", className);
    node.controls = true;
    node.preload = "metadata";
    node.playsInline = true;
    if (isWebUrl(source.poster)) node.poster = source.poster;
    const size = fit(source, limits);
    if (size) {
        node.width = size.width;
        node.height = size.height;
    }
    node.addEventListener("error", () => {
        console.warn("Vidéo non lue :", source.url, node.error?.message);
        // Its picture, which leads to the file.
        if (isWebUrl(source.poster)) {
            const link = linkTo(source.url, "embed-image");
            link.append(picture({ ...source, url: source.poster }, "", limits, () => link.remove()));
            node.replaceWith(link);
        } else {
            node.remove();
        }
    });
    node.src = source.url;
    return node;
}

// Discord plays these as if they were animated pictures.
function animation(source) {
    const node = video(source, LARGE, "embed-video is-bare is-gif");
    node.controls = false;
    node.autoplay = node.loop = node.muted = true;
    return node;
}

function audio(source) {
    const node = element("audio", "embed-audio");
    node.controls = true;
    node.preload = "metadata";
    node.src = source.url;
    return node;
}

function gallery(items) {
    const node = element("div", "embed-gallery");
    const update = () => (node.children.length ? (node.dataset.count = node.children.length) : node.remove());
    for (const item of items) {
        const child = item.type === "video" ? video(item, LARGE) : linkedPicture(item, null);
        // A picture that can't be loaded removes itself: lay out the others again.
        node.append(child);
    }
    new MutationObserver(update).observe(node, { childList: true });
    update();
    return node;
}

function media(items, limits) {
    const usable = items.filter((item) => isWebUrl(item.url));
    if (!usable.length) return null;
    // Same as Discord: a status with a video shows only its first video.
    const film = usable.find((item) => item.type === "video");
    if (film) return video(film, limits);
    return usable.length === 1 ? linkedPicture(usable[0], limits) : gallery(usable.slice(0, 10));
}

const footerDate = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });

function footer({ text, icon: iconUrl } = {}, timestamp) {
    const date = timestamp ? new Date(timestamp) : null;
    const time = date && !Number.isNaN(date.getTime()) ? element("time", "embed-footer-time", footerDate.format(date)) : null;
    if (!text && !time) return null;
    return element("footer", "embed-footer", isWebUrl(iconUrl) ? picture({ url: iconUrl }, "embed-footer-icon") : null, text ? element("span", "embed-footer-text", text) : null, time);
}

function author({ name, url, icon: iconUrl }) {
    return element("div", "embed-author", isWebUrl(iconUrl) ? picture({ url: iconUrl }, "embed-author-icon") : null, linkTo(url, "embed-author-name", ...withDiscordEmojis(name)));
}

function article(className, colour) {
    const node = element("article", `embed ${className}`.trim());
    if (colour) node.style.setProperty("--embed-color", colour);
    return node;
}

function card(url, embed) {
    const node = article("", embed.color);
    if (embed.provider) node.append(element("div", "embed-provider", embed.provider));
    if (embed.author?.name) node.append(author(embed.author));
    if (embed.title) node.append(linkTo(url, "embed-title", ...withDiscordEmojis(embed.title)));
    if (embed.html) {
        const description = element("div", "embed-description markup");
        renderContent(description, embed.html, null);
        node.append(description);
    } else if (embed.description) {
        node.append(element("div", "embed-description markup", embed.description));
    }
    if (isWebUrl(embed.thumbnail?.url)) {
        node.classList.add("has-thumbnail");
        node.append(picture(embed.thumbnail, "embed-thumbnail", null, () => {
            node.classList.remove("has-thumbnail");
            node.querySelector(".embed-thumbnail").remove();
        }));
    }
    const large = embed.player ? player(url, embed.player) : media(embed.media ?? [], LARGE);
    if (large) {
        node.append(large);
        // The text doesn't go further than the media.
        const width = Number.parseInt(large.style.width || large.width || large.querySelector("img")?.width, 10);
        if (width >= 300 || embed.player) node.style.setProperty("--card-width", `${width + 32}px`);
        else if (width) node.style.setProperty("--card-width", "521px");
    }
    const foot = footer(embed.footer, embed.timestamp);
    if (foot) node.append(foot);
    return node;
}

// Player of another site. `allow-top-navigation` is missing from the sandbox on purpose: it can't take the page elsewhere.
function playerFrame(url, className) {
    const frame = element("iframe", className);
    frame.allow = "autoplay; fullscreen; clipboard-write; encrypted-media; picture-in-picture";
    frame.allowFullscreen = true;
    frame.setAttribute("sandbox", "allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-presentation allow-same-origin allow-scripts");
    // YouTube refuses to play for a page that doesn't say who it is.
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    frame.src = url;
    return frame;
}

// The picture of the video, replaced by the player on click: nothing of the site is loaded before.
function player(url, { url: playerUrl, poster, width, height }) {
    const size = fit({ width, height }, height > width ? TALL : LARGE);
    const node = element("div", "embed-player");
    node.style.width = `${size.width}px`;
    node.style.aspectRatio = `${width} / ${height}`;
    const start = () => {
        const target = new URL(playerUrl);
        // Each site has its own word for it.
        if (target.hostname === "w.soundcloud.com") target.searchParams.set("auto_play", "true");
        else target.searchParams.set("autoplay", target.hostname.endsWith("twitch.tv") ? "true" : "1");
        if (target.hostname.endsWith("twitch.tv")) target.searchParams.set("parent", location.hostname);
        node.replaceChildren(playerFrame(target.href, ""));
    };
    if (isWebUrl(poster)) {
        const image = picture({ url: poster }, "embed-player-poster");
        image.addEventListener("click", start);
        node.append(image);
    }
    const play = element("button", "embed-player-play", icon("play"));
    play.type = "button";
    play.title = "Lire la vidéo";
    play.addEventListener("click", start);
    const open = linkTo(url, "embed-player-open", icon("external"));
    open.title = "Ouvrir le site";
    node.append(play, open);
    return node;
}

function musicFrame({ url, height }) {
    const frame = playerFrame(url, "embed-frame");
    frame.height = height;
    frame.loading = "lazy";
    return frame;
}

function formatSize(bytes) {
    if (bytes === null) return "";
    const units = ["octets", "Ko", "Mo", "Go"];
    const power = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
    return `${(bytes / 1024 ** power).toLocaleString("fr-FR", { maximumFractionDigits: power ? 2 : 0 })} ${units[power]}`;
}

function fileCard(url, { name, size }) {
    const file = icon("file");
    file.classList.add("file-card-icon");
    return element("div", "file-card", file, element("div", "file-card-text", linkTo(url, "file-card-name", name), element("span", "file-card-size", formatSize(size))));
}

// Posts of the forum, laid out like a status: who, where, and the text.

const FORUM_COLOUR = "#097ba1"; // the blue of the site

function forumPost(url, post, avatarFor) {
    const node = article("is-forum", FORUM_COLOUR);
    const avatar = avatarFor(post.author_id ?? 0, post.author);
    avatar.className = "embed-author-icon";
    const name = linkTo(post.author_url, "embed-author-name", post.author);
    renderAuthorStyle(name, post.author_css);
    // Without the number of a post, the link is to a whole topic.
    const heading = element("h2", "embed-heading", /#\d+$/.test(url) ? "Nouveau message dans " : null, linkTo(url, "", post.title ?? "ce topic"));
    const description = element("div", "embed-description markup");
    renderContent(description, post.html, null);
    node.append(element("div", "embed-author", avatar, name), heading, description);
    return node;
}

// Component embeds: see discord-embed-doc/component-embed.schema.js

const COMPONENTS = {
    1: (component) => element("div", "component-actions", ...components(component.components)),
    2: (component) => button(component),
    9: (component) => element("div", "component-section", element("div", "component-section-content", ...components(component.components)), component.accessory ? render(component.accessory) : null),
    10: (component) => {
        const node = element("div", "component-text markup");
        renderMarkdown(node, String(component.content ?? ""));
        return node;
    },
    11: (component) => (isWebUrl(component.media?.url) ? hidden(picture({ url: component.media.url, alt: component.description }, "component-thumbnail"), component.spoiler) : null),
    12: (component) => galleryOf(component.items ?? []),
    14: (component) => element("hr", ["component-separator", component.spacing === 2 && "is-large", component.divider === false && "is-invisible"].filter(Boolean).join(" ")),
    24: (component) => element("div", "component-collapsibles", ...(component.items ?? []).map(collapsible)),
    25: (component) => menu(component),
};

function render(component) {
    const show = COMPONENTS[component?.type];
    if (!show) console.warn("Composant inconnu :", component);
    return show?.(component) ?? null;
}

const components = (list) => (Array.isArray(list) ? list.map(render).filter(Boolean) : []);

// Blurred until clicked.
function hidden(node, isSpoiler) {
    if (!isSpoiler) return node;
    node.classList.add("is-spoiler");
    node.addEventListener("click", (event) => {
        if (node.classList.contains("is-spoiler")) event.preventDefault();
        node.classList.remove("is-spoiler");
    }, true);
    return node;
}

const VIDEO_FILE = /\.(mp4|webm|mov)(\?|$)/i;

function galleryOf(items) {
    const sources = items.filter((item) => isWebUrl(item?.media?.url)).map((item) => ({ url: item.media.url, alt: item.description, type: VIDEO_FILE.test(item.media.url) ? "video" : "image", spoiler: item.spoiler }));
    if (!sources.length) return null;
    const node = gallery(sources.slice(0, 10));
    [...node.children].forEach((child, index) => hidden(child, sources[index].spoiler));
    return node;
}

function emojiOf(emoji) {
    if (!emoji) return [];
    return emoji.id ? withDiscordEmojis(`<:${emoji.name ?? "emoji"}:${emoji.id}>`).filter(Boolean) : [emoji.name ?? ""];
}

function button(component) {
    const node = linkTo(component.disabled ? null : component.url, "component-button", ...emojiOf(component.emoji), component.label ? element("span", "", component.label) : null, icon("external"));
    node.classList.toggle("is-disabled", Boolean(component.disabled));
    return node;
}

function collapsible(item) {
    const summary = element("summary", "component-collapsible-label", element("span", "", item.label ?? "", item.description ? element("span", "component-collapsible-description", item.description) : null), icon("chevron"));
    const node = element("details", "component-collapsible", summary, element("div", "component-collapsible-content", ...components(item.components)));
    node.open = Boolean(item.expanded);
    return node;
}

function menu(component) {
    const list = element("div", "component-menu-items");
    for (const group of component.groups ?? []) {
        if (group.label) list.append(element("div", "component-menu-label", group.label));
        for (const item of group.components ?? []) {
            list.append(linkTo(item.disabled ? null : item.url, "component-menu-item", ...emojiOf(item.emoji), element("span", "", item.label ?? "", item.description ? element("span", "component-menu-description", item.description) : null)));
        }
    }
    return element("details", "component-menu", element("summary", "component-button is-menu", icon("more")), list);
}

function componentEmbed(embed) {
    const node = article("is-components", embed.color);
    node.append(...components(embed.component.components));
    return hidden(node, embed.component.spoiler);
}

// `avatarFor(author id, name)` gives an <img> that follows the avatars of server.py.
export function renderEmbed(url, embed, avatarFor) {
    const [first] = embed.media ?? [];
    switch (embed.kind) {
        case "forum": return forumPost(url, embed, avatarFor);
        case "image": return linkedPicture(first, BARE, "embed-image is-bare");
        case "video": return video(first, BARE, "embed-video is-bare");
        case "gifv": return animation(first);
        case "audio": return audio(first);
        case "file": return fileCard(url, embed);
        case "components": return componentEmbed(embed);
        case "card": return card(url, embed);
        case "frame": return musicFrame(embed);
        default: throw new Error(`Aperçu inconnu : ${embed.kind}`);
    }
}
