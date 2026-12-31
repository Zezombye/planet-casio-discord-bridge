// Everything that talks to planet-casio.com: the shoutbox, with the session of the member, and, slowly and as a guest, the avatars and the pages of the forum.

// Delays of the official client (shoutbox.js): the base delay grows up to the maximum while nothing happens. Logged in, it starts from 3 s, but reads one channel. There are two here.
const POLL_GUEST_MS = 12_000;
const POLL_LOGGED_IN_MS = 6_000;
const POLL_MAX_MS = 20_000;
// After an error the delay doubles from here, up to the maximum: the site is quick to block.
const ERROR_DELAY_MS = 30_000;
const ERROR_DELAY_MAX_MS = 600_000;
// Between two downloads that aren't the shoutbox.
const DOWNLOAD_INTERVAL_MS = 2_000;
const PREVIEWS_PER_MESSAGE = 5;
// The text field of the site has maxlength="300" (its script says 400, which can't be reached).
const MAX_MESSAGE_LENGTH = 300;

// Codes that the site doesn't know, replaced before sending.
const UNICODE_EMOJIS = {
    ":skull:": "💀",
    ":sob:": "😭",
    ":thinking:": "🤔",
};
const withUnicodeEmojis = (text) => text.replace(/:\w+:/g, (code) => UNICODE_EMOJIS[code] ?? code);

// Error codes of /Fr/shoutbox/api/post, with the texts of the official client.
const POST_ERRORS = {
    1: "Vous devez être connecté sur Planète Casio pour poster",
    2: "Vous n'avez pas assez de points pour poster",
    3: "Vous êtes banni du chat",
    4: "Erreur pendant l'enregistrement du post",
    5: "Erreur pendant le listage des posts",
    6: "Le message envoyé est vide !",
    7: "Le message envoyé est trop grand !",
    8: "Channel invalide",
};

const sleep = (duration) => new Promise((resolve) => setTimeout(resolve, duration));

// One request to the API of the shoutbox. The browser adds the cookies of the member.
async function callApi(action, parameters, method = "GET") {
    const body = new URLSearchParams(parameters).toString();
    const url = `${SITE}/Fr/shoutbox/api/${action}`;
    const headers = { "X-Requested-With": "XMLHttpRequest" };
    const signal = AbortSignal.timeout(15_000);
    const response = method === "GET"
        ? await fetch(`${url}?${body}`, { headers, signal })
        : await fetch(url, { method, body, headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" }, signal });
    const text = await response.text();
    let answer;
    try {
        answer = JSON.parse(text);
    } catch {
        throw new Error(`HTTP ${response.status}, réponse invalide`);
    }
    // The code of a refusal is in `error`. Successful reads have `erreur: 0`.
    const code = answer.error || answer.erreur;
    if (code) throw new Error(POST_ERRORS[code] ?? `Erreur inconnue. Code : ${code}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return answer;
}

// Messages

const isRobot = (message) => message.groupname === "Robot";

function linksOf(message) {
    const content = new DOMParser().parseFromString(message.content, "text/html");
    return [...new Set([...content.querySelectorAll("a[href]")].map((link) => link.getAttribute("href")).filter(isWebUrl))];
}

// GLaDOS announces what is new on the site: "Nouveau message de X dans le topic Y", "Nouveau programme de X : Y", "Nouveau commentaire de X sur un programme : Y". The site gives these messages in both channels.
const isAnnouncement = (message) => isRobot(message) && message.source !== "DELETION" && /^(<[^>]*>|\s)*Nouve(au|l)/.test(message.content);
const isAnnouncedPage = (link) => /^https?:\/\/(www\.)?planet-casio\.com\/Fr\/(forums\/topic|programmes\/programme)\d/.test(link);

// What the page needs next to the fields of the API: which links get a preview (the page itself for an announcement, nothing for the other messages of robots, the links to other sites for members), whether the preview says all of the message, and who the message is from.
function prepareMessage(message) {
    message.content = withEmails(message.content);
    const links = message.source === "DELETION" ? [] : linksOf(message);
    message.embeds = isRobot(message) ? links.filter(isAnnouncedPage).slice(0, 1) : links.filter((link) => URL.canParse(link) && !/^https?:\/\/(www\.)?planet-casio\.com\/Fr\b/.test(link)).slice(0, PREVIEWS_PER_MESSAGE);
    message.isAnnouncement = isAnnouncement(message) && message.embeds.length > 0;
    const profile = message.isAnnouncement ? links.find((link) => link.includes("/voir_profil.php?")) : null;
    message.from = (profile && new URL(profile).searchParams.get("membre")) ?? message.author;
    return message;
}

// The messages of one channel. `onAnswer` gets { messages, username } or { error }. Each channel has its own delays: what happens in one says nothing about the other.
class Feed {
    constructor(name, onAnswer) {
        this.name = name;
        this.onAnswer = onAnswer;
        this.lastId = 0;
        this.shownIds = new Set();
        this.username = null;
        this.last = Promise.resolve();
        this.timer = null;
        this.delay = 0;
        this.errorDelay = ERROR_DELAY_MS;
    }

    // One request at a time: two answers for the same `since` would give the messages twice.
    exclusively(task) {
        const run = this.last.then(task);
        this.last = run.catch(() => {}); // for the one who waits; the one who asked gets the error from `run`
        return run;
    }

    read() {
        return this.exclusively(async () => this.receive(await callApi("read", { since: this.lastId, channel: this.name })));
    }

    async post(text) {
        await this.exclusively(async () => this.receive(await callApi("post", { message: withUnicodeEmojis(text), since: this.lastId, channel: this.name }, "POST")));
        // Somebody may answer: look often again.
        this.delay = this.shortestDelay;
        this.pollIn(this.delay);
    }

    // Returns whether something has changed in what is shown. Announcements and deletions come in both channels: those that this one doesn't show are not a sign of activity here.
    receive({ messages, username }) {
        const news = messages.filter(({ id }) => id > this.lastId);
        this.lastId = Math.max(this.lastId, ...news.map(({ id }) => id));
        this.username = username ?? null;
        const deletions = news.filter(({ source }) => source === "DELETION");
        const deletedIds = new Set(deletions.map(({ content }) => Number.parseInt(content, 10)));
        const isShown = (message) => message.source !== "DELETION" && !deletedIds.has(message.id) && !(this.name === "hs" && isAnnouncement(message));
        const shown = news.filter(isShown).map(prepareMessage);
        const hasRemoved = [...deletedIds].some((id) => this.shownIds.delete(id));
        for (const { id } of shown) this.shownIds.add(id);
        this.onAnswer({ messages: [...shown, ...deletions], username: this.username });
        return shown.length > 0 || hasRemoved;
    }

    get shortestDelay() {
        return this.username ? POLL_LOGGED_IN_MS : POLL_GUEST_MS;
    }

    pollIn(delay) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.poll(), delay);
    }

    async poll() {
        try {
            const isActive = await this.read();
            this.delay = isActive || !this.delay ? this.shortestDelay : Math.min(this.delay + (this.delay < 7000 ? 400 : 2000), POLL_MAX_MS);
            this.errorDelay = ERROR_DELAY_MS;
            this.pollIn(this.delay);
        } catch (error) {
            console.error(`#${this.name} :`, error);
            this.onAnswer({ error: error.message });
            this.pollIn(this.errorDelay);
            this.errorDelay = Math.min(this.errorDelay * 2, ERROR_DELAY_MAX_MS);
        }
    }
}

// Downloads

// One at a time, with a pause in between, whatever is asked for. As a guest: the topics must not be marked as read.
const downloads = {
    queue: [],
    isRunning: false,

    // Resolves to the Response. `isUrgent` goes first.
    get(path, { isUrgent = false, method = "GET" } = {}) {
        return new Promise((resolve) => {
            const firstOther = isUrgent ? this.queue.findIndex((job) => !job.isUrgent) : -1;
            this.queue.splice(firstOther < 0 ? this.queue.length : firstOther, 0, { path, method, isUrgent, resolve });
            this.run();
        });
    },

    async run() {
        if (this.isRunning) return;
        this.isRunning = true;
        let errorDelay = ERROR_DELAY_MS;
        while (this.queue.length) {
            const job = this.queue.shift();
            try {
                const response = await fetch(SITE + job.path, { method: job.method, credentials: "omit", signal: AbortSignal.timeout(15_000) });
                if (response.status === 429 || response.status >= 500) throw new Error(`HTTP ${response.status}`);
                job.resolve(response);
                errorDelay = ERROR_DELAY_MS;
                await sleep(DOWNLOAD_INTERVAL_MS);
            } catch (error) {
                console.warn(`${job.path} : ${error.message}, nouvel essai dans ${errorDelay / 1000} s`);
                this.queue.unshift(job);
                await sleep(errorDelay);
                errorDelay = Math.min(errorDelay * 2, ERROR_DELAY_MAX_MS);
            }
        }
        this.isRunning = false;
    },
};

// Avatars are at /storage/avatars/<author id>.<extension>, and the API doesn't tell the extension: try them one by one, and remember the result. Calls onReady(author id, url).
class Avatars {
    constructor(onReady) {
        this.onReady = onReady;
        this.asked = new Set();
    }

    async want(authorId) {
        if (this.asked.has(authorId)) return;
        this.asked.add(authorId);
        const key = `avatar:${authorId}`;
        let path = (await askBackground("cacheGet", { key }))?.value;
        if (path === undefined) {
            path = await this.find(authorId);
            await askBackground("cachePut", { key, value: path });
        }
        if (path) this.onReady(authorId, SITE + path);
    }

    async find(authorId) {
        for (const extension of ["png", "jpg", "gif", "jpeg", "webp"]) {
            const path = `/storage/avatars/${authorId}.${extension}`;
            if ((await downloads.get(path, { method: "HEAD" })).ok) return path;
        }
        return null;
    }
}

// What GLaDOS announces. Several announcements often lead to the same page.
const announcedPages = new Map(); // path -> Map of posts, see forum.js

// The preview of a post, a program or a comment, or null when it isn't there (deleted, or moved to another page).
async function announcementPreview(url) {
    const { pathname, hash } = new URL(url);
    const id = /^#\d+$/.test(hash) ? Number(hash.slice(1)) : null;
    if (!announcedPages.get(pathname)?.has(id)) {
        const response = await downloads.get(pathname, { isUrgent: true });
        if (!response.ok) return null;
        const parse = pathname.startsWith("/Fr/programmes/") ? parseProgram : parseTopic;
        announcedPages.set(pathname, parse(await response.text()));
    }
    const post = announcedPages.get(pathname).get(id);
    return post ? { kind: "forum", ...post } : null;
}
