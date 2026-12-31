// The page: channels, messages, unread messages, composer.


const CHANNELS = {
    hs: { topic: "Discussions hors-sujet" },
    projets: { topic: "Projets et programmation" },
};
// Discord starts a new group (avatar + name) when the same author comes back after this long.
const GROUP_SECONDS = 7 * 60;
const COUNTER_FROM = 50; // characters left

const PROFILE_URL = `${SITE}/Fr/compte/voir_profil.php?membre=`;

const timeFormat = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" });
const dateFormat = new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" });
const longDateFormat = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "long", year: "numeric" });
const fullFormat = new Intl.DateTimeFormat("fr-FR", { dateStyle: "full", timeStyle: "medium" });

const state = {
    username: null, // in lower case, null for a guest
    avatars: new Map(), // author id -> address
    authors: new Set(), // names seen, in lower case: what @name may refer to
    embeds: new Map(), // link -> preview
};

// What counts in the limit.
const sentLength = (text) => withUnicodeEmojis(text).length;

const dateOf = (message) => new Date(message.posted * 1000);

function formatTimestamp(date) {
    const time = timeFormat.format(date);
    const today = new Date();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (date.toDateString() === today.toDateString()) return time;
    if (date.toDateString() === yesterday.toDateString()) return `Hier à ${time}`;
    return `${dateFormat.format(date)} ${time}`;
}

// Same idea as Discord's default avatars: one of its colours, chosen by the id.
function defaultAvatar(authorId, name) {
    const colour = ["#5865f2", "#757e8a", "#3ba55c", "#faa61a", "#ed4245", "#eb459f"][authorId % 6];
    const letter = name[0].toUpperCase().replace(/[^\p{L}\p{N}]/u, "?");
    return "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="${colour}"/><text x="20" y="27" text-anchor="middle" font-family="sans-serif" font-size="20" font-weight="600" fill="#fff">${letter}</text></svg>`);
}

function avatarFor(authorId, name) {
    const image = element("img", "avatar");
    image.alt = "";
    image.dataset.authorId = authorId;
    image.src = state.avatars.get(authorId) ?? defaultAvatar(authorId, name);
    return image;
}

// The messages of robots stand alone, without avatar nor name. Except for the posts of the forum, that GLaDOS sends as previews.
const isSystem = (message) => message.groupname === "Robot" && !message.isAnnouncement;

// What the member has written, here or on the site, is no news to them.
const isOwn = (message) => message.from.toLowerCase() === state.username;

const isSameAuthor = (message, other) => message.author === other.author && message.source === other.source && isSystem(message) === isSystem(other);

class Channel {
    constructor(name, { topic }) {
        this.name = name;
        this.feed = new Feed(name, (answer) => this.update(answer));
        this.messages = [];
        this.loaded = false;
        this.sending = false;
        this.checkedAt = null; // time of the last answer of the site
        this.error = null;
        this.newSince = null; // id of the first message under the red "new" line
        this.unread = 0;
        this.lastScrollTop = 0;
        this.stuck = true; // scrolled to the bottom, and staying there when messages arrive
        this.onScreen = true; // on narrow screens, only one channel is

        this.root = document.getElementById("channel-template").content.cloneNode(true).firstElementChild;
        const find = (className) => this.root.querySelector("." + className);
        this.root.dataset.channel = name;
        this.root.setAttribute("aria-label", name);
        find("channel-header-name").textContent = name;
        find("channel-header-topic").textContent = topic;
        this.status = find("channel-header-status");
        this.scroller = find("messages-scroller");
        this.list = find("messages");
        this.newBar = find("new-messages-bar");
        this.newBarText = find("new-messages-jump");
        this.form = find("composer");
        this.input = find("composer-input");
        this.counter = find("composer-counter");
        this.notice = find("composer-notice");
        this.picker = find("emoji-picker");
        this.pickerButton = find("composer-emoji-button");
        this.attachButton = find("composer-attach-button");
        this.fileInput = find("composer-file-input");
        this.attachments = new Attachments(find("composer-box"), () => this.setNotice(null));
        this.dropOverlay = find("drop-overlay");
        this.dropOverlay.textContent = `Déposer pour envoyer dans #${name}`;
        this.input.placeholder = `Envoyer un message dans #${name}`;
        this.input.setAttribute("aria-label", this.input.placeholder);

        this.scroller.addEventListener("scroll", () => {
            const { scrollTop, clientHeight, scrollHeight } = this.scroller;
            // Only scrolling up unsticks: the content may have grown (fonts, images) between our own scroll to the bottom and this event.
            if (scrollTop + clientHeight >= scrollHeight - 8) this.stuck = true;
            else if (scrollTop < this.lastScrollTop) this.stuck = false;
            this.lastScrollTop = scrollTop;
            this.updateUnread();
        });
        // The height changes when the window is resized, when the composer grows and when an image gets loaded.
        const observer = new ResizeObserver(() => this.stick());
        observer.observe(this.scroller);
        observer.observe(this.list);

        this.newBarText.addEventListener("click", () => this.list.querySelector(".is-new")?.scrollIntoView({ block: "center" }));
        find("new-messages-mark-read").addEventListener("click", () => {
            this.stuck = true;
            this.stick();
            this.markRead();
        });

        this.setUpComposer();
        this.setUpFiles();
    }

    stick() {
        if (this.stuck) this.scroller.scrollTop = this.scroller.scrollHeight;
    }

    // Messages

    // `answer` comes from Feed.
    update({ messages, username, error = null }) {
        this.error = error;
        if (error !== null) {
            this.updateStatus();
            return;
        }
        this.checkedAt = Date.now();
        state.username = username?.toLowerCase() ?? null;
        const added = [];
        // A deletion can change the group and the day line of the messages around it: draw the list again.
        let redraw = false;
        for (const message of messages) {
            if (message.source === "DELETION") {
                const id = Number.parseInt(message.content, 10);
                const isOther = (other) => other.id !== id;
                redraw ||= !this.messages.every(isOther);
                this.messages = this.messages.filter(isOther);
                if (added.some((other) => other.id === id)) added.splice(added.findIndex((other) => other.id === id), 1);
                continue;
            }
            state.authors.add(message.author.toLowerCase());
            added.push(message);
        }

        const first = !this.loaded;
        this.loaded = true;
        const seen = document.hasFocus() && this.stuck && this.onScreen;
        const news = added.filter((message) => !isOwn(message));
        if (news.length && !first && !seen) {
            if (this.unread === 0) {
                // The red line of the previous batch, already read, moves: draw the list again.
                redraw ||= this.newSince !== null;
                this.newSince = news[0].id;
            }
            this.unread += news.length;
        }

        const previous = redraw ? undefined : this.messages.at(-1);
        this.messages.push(...added);
        if (redraw) this.render();
        else this.append(added, previous);
        this.stick();
        this.updateUnread();
        this.updateStatus();

        // The latest messages are the ones on screen: their previews first.
        for (const message of added.reverse()) {
            if (!isSystem(message)) avatars.want(message.author_id);
            for (const url of message.embeds) (isRobot(message) ? announcementPreviews : previews).want(url);
        }
    }

    render() {
        this.list.replaceChildren();
        this.append(this.messages, undefined);
    }

    append(messages, previous) {
        const nodes = [];
        for (const message of messages) {
            const date = dateOf(message);
            const isNewDay = !previous || dateOf(previous).toDateString() !== date.toDateString();
            const isNew = message.id === this.newSince;
            if (isNewDay || isNew) {
                const divider = element("li", isNew ? "day-divider is-new" : "day-divider");
                if (isNewDay) divider.append(element("span", "day-divider-content", longDateFormat.format(date)));
                if (isNew) divider.append(element("span", "new-tag", "Nouveau"));
                nodes.push(divider);
            }
            const isGroupStart = isNewDay || isNew || !isSameAuthor(previous, message) || message.posted - previous.posted > GROUP_SECONDS;
            const node = this.messageNode(message, date, isGroupStart && !isSystem(message));
            if (isSystem(message)) node.classList.add("is-system");
            nodes.push(node);
            previous = message;
        }
        this.list.append(...nodes);
    }

    messageNode(message, date, isGroupStart) {
        const node = element("li", "message");
        node.dataset.id = message.id;
        const time = element("time", isGroupStart ? "timestamp" : "timestamp-hover", isGroupStart ? formatTimestamp(date) : timeFormat.format(date));
        time.dateTime = date.toISOString();
        time.title = fullFormat.format(date);

        if (isGroupStart) {
            node.classList.add("is-group-start");
            const header = element("h3", "message-header");
            const username = element("a", "username", message.author);
            username.href = PROFILE_URL + encodeURIComponent(message.author);
            username.target = "_blank";
            username.rel = "noopener";
            username.title = message.groupname;
            renderAuthorStyle(username, message.groupcss);
            header.append(username);
            if (message.isAnnouncement) header.append(element("span", "app-tag", "BOT"));
            if (message.source !== "SHOUTBOX") header.append(element("span", "source-tag", message.source));
            header.append(time);
            node.append(avatarFor(message.author_id, message.author), header);
        } else {
            node.append(time);
        }

        const content = element("div", "message-content markup");
        // The preview of a post says what the announcement says, which is only there while waiting for it (or if the post is gone).
        const isReplaced = message.isAnnouncement && state.embeds.has(message.embeds[0]);
        const { mentionsUser } = renderContent(content, isReplaced ? "" : message.content, state);
        if (mentionsUser) node.classList.add("is-mentioned");
        node.append(content);
        if (message.embeds.length) {
            // One place per link, in the order of the message: previews don't arrive in this order.
            const accessories = element("div", "message-accessories");
            for (const url of message.embeds) {
                const slot = element("div", "embed-slot");
                slot.dataset.url = url;
                accessories.append(slot);
                if (state.embeds.has(url)) this.fillSlot(slot);
            }
            node.append(accessories);
        }
        return node;
    }

    fillSlot(slot) {
        const { url } = slot.dataset;
        slot.replaceChildren(renderEmbed(url, state.embeds.get(url), avatarFor));
    }

    updateEmbed(url) {
        for (const slot of this.list.querySelectorAll(".embed-slot:empty")) {
            if (slot.dataset.url !== url) continue;
            const node = slot.closest(".message");
            const message = this.messages.find((other) => other.id === Number(node.dataset.id));
            // The preview of a post takes the place of the text.
            if (message.isAnnouncement) node.replaceWith(this.messageNode(message, dateOf(message), node.classList.contains("is-group-start")));
            else this.fillSlot(slot);
        }
        this.stick();
    }

    updateAvatar(authorId) {
        for (const image of this.list.querySelectorAll(`img[data-author-id="${authorId}"]`)) image.src = state.avatars.get(authorId);
    }

    updateStatus() {
        this.status.classList.toggle("is-error", this.error !== null);
        this.status.title = this.error ?? "";
        if (this.error !== null) {
            this.status.textContent = "Planète Casio injoignable";
        } else if (this.checkedAt !== null) {
            this.status.textContent = `Mis à jour il y a ${Math.round((Date.now() - this.checkedAt) / 1000)} s`;
        }
        updateTabs();
    }

    // Unread messages

    updateUnread() {
        if (this.unread && this.stuck && this.onScreen && document.hasFocus()) this.unread = 0;
        this.newBar.hidden = this.unread === 0 || this.stuck;
        if (!this.newBar.hidden) {
            const since = timeFormat.format(dateOf(this.messages.find((message) => message.id >= this.newSince) ?? this.messages.at(-1)));
            this.newBarText.textContent = this.unread === 1 ? `1 nouveau message depuis ${since}` : `${this.unread} nouveaux messages depuis ${since}`;
        }
        updateTitle();
        updateTabs();
    }

    markRead() {
        this.unread = 0;
        this.updateUnread();
        this.clearNewLine();
    }

    clearNewLine() {
        if (this.newSince === null || this.unread) return;
        this.newSince = null;
        this.render();
        this.stick();
    }

    // Composer

    setUpComposer() {
        this.input.addEventListener("input", () => this.updateComposer());
        this.input.addEventListener("keydown", (event) => {
            // isComposing: Enter that ends an accent or an input method, not a message.
            if (event.key === "Enter" && !event.isComposing) {
                event.preventDefault();
                this.send();
            }
        });
        this.form.addEventListener("submit", (event) => {
            event.preventDefault();
            this.send();
        });
        const smileys = Object.entries(SMILEYS).map(([file, code]) => {
            const image = element("img");
            image.src = asset(`smileys/${file}.gif`);
            image.alt = code;
            image.loading = "lazy";
            return [code, image];
        });
        for (const [code, content] of [...smileys, ...Object.entries(UNICODE_EMOJIS)]) {
            const button = element("button", "emoji-picker-item", content);
            button.type = "button";
            button.title = code;
            button.addEventListener("click", () => {
                this.insert(code);
                this.togglePicker(false);
            });
            this.picker.append(button);
        }
        this.pickerButton.addEventListener("click", () => this.togglePicker(this.picker.hidden));
        document.addEventListener("pointerdown", (event) => {
            if (!this.picker.contains(event.target) && !this.pickerButton.contains(event.target)) this.togglePicker(false);
        });
        this.form.addEventListener("keydown", (event) => {
            if (event.key === "Escape" && !this.picker.hidden) {
                this.togglePicker(false);
                this.input.focus();
            }
        });
    }

    setUpFiles() {
        this.attachButton.addEventListener("click", () => this.fileInput.click());
        this.fileInput.addEventListener("change", () => {
            this.attachments.add(this.fileInput.files);
            this.fileInput.value = "";
            this.input.focus();
        });
        this.input.addEventListener("paste", (event) => {
            // Copying from a word processor gives a picture of the text next to the text.
            if (!event.clipboardData.files.length || event.clipboardData.types.includes("text/plain")) return;
            event.preventDefault();
            this.attachments.add(event.clipboardData.files);
        });
        const hasFiles = (event) => event.dataTransfer.types.includes("Files");
        // dragenter and dragleave also come from the children: count them.
        let depth = 0;
        const setDepth = (value) => {
            depth = value;
            this.dropOverlay.hidden = depth === 0;
        };
        this.root.addEventListener("dragenter", (event) => hasFiles(event) && setDepth(depth + 1));
        this.root.addEventListener("dragleave", (event) => hasFiles(event) && setDepth(Math.max(0, depth - 1)));
        this.root.addEventListener("dragover", (event) => hasFiles(event) && event.preventDefault());
        this.root.addEventListener("drop", (event) => {
            if (!hasFiles(event)) return;
            event.preventDefault();
            setDepth(0);
            this.attachments.add(event.dataTransfer.files);
            this.input.focus();
        });
    }

    togglePicker(open) {
        this.picker.hidden = !open;
        this.pickerButton.setAttribute("aria-expanded", open);
    }

    // The site only turns a code into a smiley when it stands alone: spaces around it, as its own editor does.
    insert(code) {
        const before = this.input.value.slice(0, this.input.selectionStart);
        const after = this.input.value.slice(this.input.selectionEnd);
        this.input.setRangeText((before && !before.endsWith(" ") ? " " : "") + code + (after.startsWith(" ") ? "" : " "), this.input.selectionStart, this.input.selectionEnd, "end");
        this.input.focus();
        this.updateComposer();
    }

    updateComposer() {
        // Messages of the shoutbox are on one line.
        if (/[\r\n]/.test(this.input.value)) {
            const caret = this.input.selectionStart;
            this.input.value = this.input.value.replace(/[\r\n]/g, " ");
            this.input.setSelectionRange(caret, caret);
        }
        this.input.style.height = "auto";
        this.input.style.height = `${this.input.scrollHeight}px`;
        const left = MAX_MESSAGE_LENGTH - sentLength(this.input.value);
        this.counter.hidden = left > COUNTER_FROM;
        this.counter.textContent = left;
        this.counter.classList.toggle("is-over", left < 0);
        this.setNotice(null);
    }

    setNotice(text) {
        this.form.classList.toggle("has-error", text !== null);
        this.notice.hidden = text === null;
        this.notice.textContent = text ?? "";
    }

    async send() {
        let text = this.input.value.trim();
        if ((!text && !this.attachments.items.length) || this.sending) return;
        if (sentLength(text) > MAX_MESSAGE_LENGTH) {
            this.setNotice(`Message trop long : ${sentLength(text)} caractères, ${MAX_MESSAGE_LENGTH} au maximum.`);
            return;
        }
        if (!state.username) {
            this.setNotice("Il faut être connecté à Planète Casio pour envoyer un message. Connectez-vous dans un autre onglet, puis réessayez.");
            return;
        }
        this.sending = true;
        this.input.readOnly = true;
        try {
            text = [text, ...(await this.attachments.upload())].filter(Boolean).join(" ");
            if (sentLength(text) > MAX_MESSAGE_LENGTH) throw new Error(`avec les liens des fichiers, ${sentLength(text)} caractères, ${MAX_MESSAGE_LENGTH} au maximum`);
            this.stuck = true;
            await this.feed.post(text);
            this.input.value = "";
            this.attachments.clear();
            this.updateComposer();
        } catch (error) {
            console.error(error);
            this.setNotice(`Message non envoyé : ${error.message}`);
        } finally {
            this.sending = false;
            this.input.readOnly = false;
            this.input.focus();
        }
    }
}

let channels = [];
let currentChannel = null;

// Previews and avatars, in the background. What GLaDOS announces is read on planet-casio.com, one page at a time.

function showPreview(url, preview) {
    state.embeds.set(url, preview);
    if (preview.kind === "forum" && preview.author_id) avatars.want(preview.author_id);
    channels.forEach((channel) => channel.updateEmbed(url));
}

const previews = new Previews(makePreview, 4, showPreview);
const announcementPreviews = new Previews(announcementPreview, 1, showPreview);
const avatars = new Avatars((authorId, url) => {
    state.avatars.set(authorId, url);
    channels.forEach((channel) => channel.updateAvatar(authorId));
});

// Tabs of the narrow screens

const isNarrow = matchMedia("(max-width: 760px)"); // same width as in base.css and header.css
let tabs = [];
let tabStatus = null;

function createTabs() {
    tabs = channels.map((channel) => {
        const badge = element("span", "channel-tab-badge");
        const button = element("button", "channel-tab", icon("hash"), channel.name, badge);
        button.type = "button";
        button.addEventListener("click", () => showChannel(channel));
        return { channel, button, badge };
    });
    tabStatus = element("div", "channel-header-status");
    document.querySelector(".channel-tabs").append(...tabs.map(({ button }) => button), tabStatus);
}

function updateTabs() {
    for (const { channel, button, badge } of tabs) {
        button.setAttribute("aria-current", channel === currentChannel);
        badge.hidden = channel.unread === 0;
        badge.textContent = channel.unread;
    }
    tabStatus.textContent = currentChannel.status.textContent;
    tabStatus.title = currentChannel.status.title;
    tabStatus.className = currentChannel.status.className;
}

function showChannel(current) {
    currentChannel = current;
    for (const channel of channels) {
        channel.root.classList.toggle("is-current", channel === current);
        channel.onScreen = !isNarrow.matches || channel === current;
        // Same as leaving the page: the red line has been seen.
        if (!channel.onScreen) channel.clearNewLine();
        channel.updateUnread();
    }
}

// On narrow screens, a swipe to the left shows the next channel, to the right the previous one. No animation, as with the tabs.
function setUpSwipe() {
    const area = document.querySelector(".channels");
    let start = null;
    // Not from what a finger already moves: a wide table or code, attachments, a video and its time bar.
    const isMovable = (target) => target.closest("video, audio, .composer") !== null || (() => {
        for (let node = target; node !== area; node = node.parentElement) if (node.scrollWidth > node.clientWidth && getComputedStyle(node).overflowX !== "visible" && getComputedStyle(node).overflowX !== "hidden") return true;
        return false;
    })();
    area.addEventListener("touchstart", ({ touches, target }) => {
        const isAlone = touches.length === 1 && isNarrow.matches && visualViewport.scale === 1;
        start = isAlone && !isMovable(target) ? { x: touches[0].clientX, y: touches[0].clientY, time: Date.now() } : null;
    }, { passive: true });
    area.addEventListener("touchend", ({ changedTouches: [touch] }) => {
        if (!start) return;
        const [x, y] = [touch.clientX - start.x, touch.clientY - start.y];
        // Mostly horizontal, long enough, and quick enough not to be a selection of text.
        if (Math.abs(x) > 60 && Math.abs(x) > 2 * Math.abs(y) && Date.now() - start.time < 600) {
            const next = channels[channels.indexOf(currentChannel) + (x < 0 ? 1 : -1)];
            if (next) showChannel(next);
        }
        start = null;
    }, { passive: true });
}

const PAGE_TITLE = "Shoutbox · Planète Casio";
function updateTitle() {
    const unread = channels.reduce((total, channel) => total + channel.unread, 0);
    document.title = unread ? `(${unread}) ${PAGE_TITLE}` : PAGE_TITLE;
}

// Once page.html has taken the place of the page of the site.
function startApp() {
    channels = Object.entries(CHANNELS).map(([name, options]) => new Channel(name, options));
    document.querySelector(".channels").append(...channels.map((channel) => channel.root));
    createTabs();
    showChannel(channels[0]);
    setUpViewer();
    setUpSwipe();

    window.addEventListener("focus", () => channels.forEach((channel) => channel.updateUnread()));
    // The red line stays while the messages are being read, and goes away on leaving, like Discord.
    window.addEventListener("blur", () => channels.forEach((channel) => channel.clearNewLine()));
    isNarrow.addEventListener("change", () => showChannel(currentChannel));
    setInterval(() => channels.forEach((channel) => channel.updateStatus()), 1000);
    channels.forEach((channel) => channel.feed.poll());
}
