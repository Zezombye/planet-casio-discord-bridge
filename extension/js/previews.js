// Makes the previews of links, from what Discord reads in a page, in its order of preference: a component embed, a Mastodon status (what the fixers of Twitter give), then Open Graph, Twitter cards and oEmbed. embeds.js shows them.

const RETRY_AFTER_MS = [15_000, 60_000, 300_000];
// A page that had no preview is asked again after this long.
const NOTHING_MAX_AGE_MS = 3600_000;
const TITLE_LENGTH = 256;
const DESCRIPTION_LENGTH = 350; // what Discord keeps of og:description
const COMPONENT_MAX_BYTES = 3000;
const MASTODON_COLOUR = "#6363ff";

// Sites that show nothing to robots, and the sites that show it for them. Only for the preview: the link in the message doesn't change.
const FIXERS = {
    "x.com": "fixupx.com",
    "twitter.com": "fixupx.com",
    "reddit.com": "vxreddit.com",
    "instagram.com": "kkinstagram.com",
};

// Sites whose player can be put in the page.
const PLAYER_HOSTS = new Set([
    "www.youtube.com",
    "w.soundcloud.com",
    "player.vimeo.com",
    "player.twitch.tv",
    "clips.twitch.tv",
    "www.tiktok.com",
    "streamable.com",
    "www.dailymotion.com",
    "geo.dailymotion.com",
]);

// Short animations, shown like animated pictures.
const GIF_HOSTS = new Set(["tenor.com", "giphy.com", "klipy.com"]);

// No answer, or an answer that may be better later.
class TemporaryError extends Error {}

const siteOf = (url) => new URL(url).hostname.replace(/^www\./, "");

function fixedUrl(url) {
    const fixed = new URL(url);
    const host = fixed.hostname.replace(/^(www|mobile|m|old|new|np)\./, "");
    if (!(host in FIXERS)) return url;
    fixed.hostname = FIXERS[host];
    return fixed.href;
}

async function readPage(url) {
    let response;
    try {
        response = await askBackground("read", { url });
    } catch (error) {
        throw new TemporaryError(`${url} : ${error.message}`);
    }
    if (response.status === 429 || response.status >= 500) throw new TemporaryError(`${url} : HTTP ${response.status}`);
    return response;
}

async function readJson(url) {
    const { status, text } = await readPage(url);
    if (status !== 200) throw new TemporaryError(`${url} : HTTP ${status}`);
    let answer;
    try {
        answer = JSON.parse(text);
    } catch {
        throw new TemporaryError(`${url} : JSON invalide`);
    }
    if (answer === null || typeof answer !== "object") throw new TemporaryError(`${url} : objet JSON attendu`);
    return answer;
}

// For what completes a preview: without it, the rest is still worth showing.
async function optional(promise) {
    try {
        return await promise;
    } catch (error) {
        if (!(error instanceof TemporaryError)) throw error;
        console.info("Aperçu incomplet :", error.message);
        return null;
    }
}

const shorten = (text, length) => {
    const trimmed = (text ?? "").trim();
    return trimmed.length <= length ? trimmed : `${trimmed.slice(0, length - 1).trimEnd()}…`;
};

// What the head of a page says about it.
class Page {
    constructor({ url, text }) {
        this.url = url;
        this.document = new DOMParser().parseFromString(text, "text/html");
        this.meta = new Map(); // name -> values
        for (const node of this.document.querySelectorAll("meta[content]")) {
            const name = (node.getAttribute("property") || node.getAttribute("name") || node.getAttribute("itemprop") || "").toLowerCase();
            const content = node.getAttribute("content").trim();
            if (name && content) this.meta.set(name, [...(this.meta.get(name) ?? []), content]);
        }
        this.title = this.document.querySelector("head title")?.textContent ?? "";
    }

    get(...names) {
        return names.map((name) => this.meta.get(name)?.[0]).find(Boolean) ?? null;
    }

    absolute(url) {
        // Some sites escape their addresses twice.
        const absolute = url ? absoluteUrl(url.replaceAll("&amp;", "&"), this.url) : "";
        return isWebUrl(absolute) ? absolute : null;
    }

    link(rel, types = null) {
        const node = [...this.document.querySelectorAll("link[rel][href]")].find((other) => other.rel.toLowerCase().split(/\s+/).includes(rel) && (!types || types.includes(other.type.toLowerCase())));
        return node ? this.absolute(node.getAttribute("href")) : null;
    }

    // White counts as none, as for Discord.
    get colour() {
        const colour = (this.get("theme-color") ?? "").toLowerCase();
        return /^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(colour) && !/^#f+$/.test(colour) ? colour : null;
    }

    number(...names) {
        const value = Number(this.get(...names));
        return Number.isInteger(value) && value > 0 ? value : null;
    }
}

// Component embeds: see https://docs.discord.com/developers/link-previews/component-embeds

function areRelated(a, b) {
    const [hostA, hostB] = [new URL(a).hostname, new URL(b).hostname];
    return hostA === hostB || hostA.endsWith(`.${hostB}`) || hostB.endsWith(`.${hostA}`);
}

async function componentPreview(page) {
    const script = page.document.getElementById("discord:component-embed");
    const link = page.link("discord:component-embed");
    let answer = null;
    if (script) {
        const text = script.textContent;
        if (new TextEncoder().encode(text).length <= COMPONENT_MAX_BYTES) {
            try {
                answer = JSON.parse(text);
            } catch (error) {
                console.info("Aperçu : composants invalides", page.url, error.message);
            }
        }
    } else if (link && areRelated(link, page.url)) {
        answer = await optional(readJson(link));
    }
    const container = answer?.component;
    if (container?.type !== 17) return null;
    const accent = container.accent_color;
    return { kind: "components", component: container, color: Number.isInteger(accent) && accent >= 0 && accent <= 0xFFFFFF ? `#${accent.toString(16).padStart(6, "0")}` : null };
}

// Mastodon statuses

const accountName = (account) => `${account.display_name || account.username || ""} (@${account.acct || account.username || ""})`;

const mastodonMedia = (status) => (status.media_attachments ?? []).filter(({ url, remote_url }) => url || remote_url).map((attachment) => ({
    type: ["video", "gifv"].includes(attachment.type) ? "video" : "image",
    url: attachment.url || attachment.remote_url,
    poster: attachment.preview_url,
    width: attachment.meta?.original?.width,
    height: attachment.meta?.original?.height,
    alt: attachment.description,
}));

async function mastodonPreview(page, url) {
    const match = /^(https?:\/\/[^/]+)\/(?:users\/[^/]+\/statuses|@[^/]+)\/(\w+)\/?$/.exec(page.link("alternate", ["application/activity+json"]) ?? "");
    if (!match) return null;
    const status = await optional(readJson(`${match[1]}/api/v1/statuses/${match[2]}`));
    if (!status?.account) return null;
    let html = status.content ?? "";
    let media = mastodonMedia(status);
    const quoted = status.quote?.quoted_status;
    if (quoted) {
        // Shown under the text, as Discord does.
        html += `<blockquote><b><a href="${escapeHtml(quoted.url ?? url)}">${escapeHtml(accountName(quoted.account ?? {}))}</a></b><br>${quoted.content ?? ""}</blockquote>`;
        if (!media.length) media = mastodonMedia(quoted);
    }
    const replyTo = status.in_reply_to_account;
    if (replyTo) html = `<a href="${escapeHtml(replyTo.url ?? url)}">↩ ${escapeHtml(replyTo.display_name || replyTo.username || "")}</a><br>${html}`;
    return {
        kind: "card",
        color: page.colour ?? MASTODON_COLOUR,
        author: { name: accountName(status.account), url: status.account.url, icon: status.account.avatar },
        title: shorten(status.spoiler_text, TITLE_LENGTH),
        html,
        media,
        footer: { text: page.get("og:site_name") ?? new URL(url).hostname, icon: page.link("apple-touch-icon") ?? page.link("icon") },
        timestamp: status.created_at,
    };
}

// Open Graph, Twitter cards, oEmbed

async function openGraphPreview(page) {
    const isLarge = ["summary_large_image", "player"].includes(page.get("twitter:card"));
    const description = page.get("og:description", "twitter:description", "description");
    const images = [...new Set((page.meta.get("og:image") ?? []).map((url) => page.absolute(url)).filter(Boolean))];
    const video = page.absolute(page.get("og:video:secure_url", "og:video", "og:video:url", "twitter:player:stream"));
    const oembedLink = page.link("alternate", ["application/json+oembed", "text/json+oembed"]);
    // Nothing but the picture is shown for these.
    const oembed = (oembedLink && !GIF_HOSTS.has(siteOf(page.url)) ? await optional(readJson(oembedLink)) : null) ?? {};
    const image = page.absolute(page.get("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src") ?? (typeof oembed.thumbnail_url === "string" ? oembed.thumbnail_url : null));
    const title = shorten(page.get("og:title", "twitter:title") || page.title || oembed.title, TITLE_LENGTH);
    const author = oembed.author_name;
    if (!title && !description && !image && !video) return null;

    const size = { width: page.number("og:image:width", "twitter:image:width"), height: page.number("og:image:height", "twitter:image:height") };
    const playerUrl = page.absolute(page.get("og:video:secure_url", "og:video:url", "og:video", "twitter:player"));
    let player = null;
    let media = [];
    let thumbnail = null;
    if (playerUrl?.startsWith("https:") && PLAYER_HOSTS.has(new URL(playerUrl).hostname)) {
        player = { url: playerUrl, poster: image, width: page.number("og:video:width", "twitter:player:width") ?? 1280, height: page.number("og:video:height", "twitter:player:height") ?? 720 };
    } else if (video && (/^video\//.test(page.get("og:video:type", "twitter:player:stream:content_type") ?? "") || /\.(mp4|webm|mov|m4v)(\?|$)/i.test(video))) {
        media = [{ type: "video", url: video, poster: image, width: page.number("og:video:width"), height: page.number("og:video:height") }];
    } else if (images.length > 1 && isLarge) {
        media = images.slice(0, 10).map((url) => ({ type: "image", url }));
    } else if (image && (isLarge || oembed.type === "photo")) {
        media = [{ type: "image", url: image, ...size }];
    } else if (image) {
        thumbnail = { url: image, ...size };
    }
    if (media.length && !title && !author) return { kind: media[0].type, media: media.slice(0, 1) };
    return {
        kind: "card",
        color: page.colour,
        provider: oembed.provider_name || page.get("og:site_name"),
        author: author ? { name: author, url: oembed.author_url } : null,
        title,
        // Discord doesn't show the description of videos that play in the page.
        description: player ? null : shorten(description, DESCRIPTION_LENGTH),
        thumbnail,
        media,
        player,
    };
}

// Sites that Discord's client knows

// The page of a video is heavy, and may ask for consent instead: oEmbed says the same.
async function youtubePreview(url) {
    const { hostname, pathname, searchParams } = new URL(url);
    const host = hostname.replace(/^(www|m|music)\./, "");
    let id = null;
    if (host === "youtu.be") id = /^\/([\w-]{11})(\/|$)/.exec(pathname)?.[1];
    else if (host === "youtube.com") id = pathname === "/watch" ? /^[\w-]{11}$/.exec(searchParams.get("v") ?? "")?.[0] : /^\/(?:shorts|embed|live|v)\/([\w-]{11})(\/|$)/.exec(pathname)?.[1];
    if (!id) return null;
    const answer = await readJson("https://www.youtube.com/oembed?" + new URLSearchParams({ url: `https://www.youtube.com/watch?v=${id}`, format: "json" }));
    const [, hours = 0, minutes = 0, seconds = 0] = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(searchParams.get("t") ?? searchParams.get("start") ?? "") ?? [];
    const start = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
    const isShort = pathname.startsWith("/shorts/");
    return {
        kind: "card",
        color: "#ff0000",
        provider: "YouTube",
        author: { name: answer.author_name, url: answer.author_url },
        title: shorten(answer.title, TITLE_LENGTH),
        player: { url: `https://www.youtube.com/embed/${id}${start ? `?start=${start}` : ""}`, poster: answer.thumbnail_url, width: isShort ? 720 : 1280, height: isShort ? 1280 : 720 },
    };
}

// Players that say everything by themselves: nothing to read.
function musicPreview(url) {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === "open.spotify.com") {
        const match = /^(?:\/intl-[a-z-]+)?(?:\/user\/[^/]+)?\/(track|album|artist|playlist|episode|show)\/(\w+)/.exec(pathname);
        const heights = { track: 80, episode: 232, show: 232 };
        if (match) return { kind: "frame", url: `https://open.spotify.com/embed/${match[1]}/${match[2]}?utm_source=discord&utm_medium=desktop`, height: heights[match[1]] ?? 352 };
    }
    const kind = hostname === "music.apple.com" ? /^\/[a-z]{2}\/(album|song|playlist|artist|music-video)\//.exec(pathname)?.[1] : null;
    if (!kind) return null;
    const song = searchParams.get("i");
    return { kind: "frame", url: `https://embed.music.apple.com${pathname}?${new URLSearchParams({ theme: "dark", ...(song && { i: song }) })}`, height: kind === "song" || song ? 175 : kind === "music-video" ? 371 : 450 };
}

function filePreview(url, { type, size, fileName, length }) {
    const kind = type.split("/")[0];
    if (kind === "image") return { kind, media: [{ type: kind, url, ...size }] };
    if (kind === "video" || kind === "audio") return { kind, media: [{ type: kind, url }] };
    const name = new URL(url).pathname.split("/").at(-1);
    return { kind: "file", name: fileName ?? (/%(?![0-9a-f]{2})/i.test(name) ? name : decodeURIComponent(name)) ?? url, size: length };
}

// What depends on the site more than on what its page says.
function finishPreview(url, preview) {
    if (preview.kind !== "card") return preview;
    if (GIF_HOSTS.has(siteOf(url)) && preview.media[0]?.type === "video") return { kind: "gifv", media: preview.media };
    const video = siteOf(url) === "tiktok.com" ? /\/video\/(\d+)/.exec(url)?.[1] : null;
    if (video) return { ...preview, player: { url: `https://www.tiktok.com/player/v1/${video}`, poster: preview.media[0]?.poster ?? preview.media[0]?.url ?? preview.thumbnail?.url, width: 576, height: 1024 } };
    return preview;
}

// The preview of a page, or null if it says nothing about itself.
async function makePreview(url) {
    const known = (await youtubePreview(url)) ?? musicPreview(url);
    if (known) return known;
    const response = await readPage(fixedUrl(url));
    if (response.refused || response.status !== 200) return null;
    // The address of a file that a fixer redirects to is the one to show, not the page of the link.
    if (!["text/html", "application/xhtml+xml"].includes(response.type)) return filePreview(fixedUrl(url) === url ? url : response.url, response);
    const page = new Page(response);
    const preview = (await componentPreview(page)) ?? (await mastodonPreview(page, url)) ?? (await openGraphPreview(page));
    return preview && finishPreview(url, preview);
}

// Makes the previews, and calls onReady(url, preview). `make` returns a preview, or null when there is none.
class Previews {
    constructor(make, atOnce, onReady) {
        this.make = make;
        this.atOnce = atOnce;
        this.onReady = onReady;
        this.asked = new Set();
        this.queue = [];
        this.running = 0;
    }

    want(url) {
        if (this.asked.has(url)) return;
        this.asked.add(url);
        this.add({ url, attempt: 0 });
    }

    add(job) {
        this.queue.push(job);
        this.next();
    }

    async next() {
        if (this.running >= this.atOnce || !this.queue.length) return;
        this.running++;
        const job = this.queue.shift();
        try {
            const preview = await this.load(job);
            if (preview) this.onReady(job.url, preview);
        } catch (error) {
            // A page can be wrong in ways that nobody thought of: say it, and go on with the others.
            console.error("Aperçu de", job.url, error);
        } finally {
            this.running--;
            this.next();
        }
    }

    async load({ url, attempt }) {
        const key = `preview:${url}`;
        const cached = await askBackground("cacheGet", { key });
        if (cached && (cached.value || Date.now() - cached.madeAt < NOTHING_MAX_AGE_MS)) return cached.value;
        let preview;
        try {
            preview = await this.make(url);
        } catch (error) {
            if (!(error instanceof TemporaryError)) throw error;
            const delay = RETRY_AFTER_MS[attempt];
            console.info("Aperçu :", error.message, delay ? `nouvel essai dans ${delay / 1000} s` : "abandon");
            if (delay) {
                setTimeout(() => this.add({ url, attempt: attempt + 1 }), delay);
                return null;
            }
            preview = null;
        }
        await askBackground("cachePut", { key, value: preview });
        return preview;
    }
}
