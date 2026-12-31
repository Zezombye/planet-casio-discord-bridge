// What the page can't do: read other sites (their CORS rules forbid it to a page) and keep a cache of its own. Everything comes from the content script, through messages.

const api = globalThis.browser ?? globalThis.chrome;

const DISCORDBOT = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";
const TIMEOUT_MS = 10_000;
const MAX_TEXT_BYTES = 1_500_000;
// Only the size of pictures is wanted, and it is in their first bytes.
const MAX_MEDIA_BYTES = 65_536;
const CACHE_MAX_AGE_MS = 10 * 24 * 3600 * 1000;

// Sites give their preview to Discord's robot, not to a browser. Chrome only changes this header here, Firefox also accepts it in fetch(). For the requests of this extension only.
const userAgentRule = api.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [1],
    addRules: [{
        id: 1,
        action: { type: "modifyHeaders", requestHeaders: [{ header: "User-Agent", operation: "set", value: DISCORDBOT }] },
        condition: { initiatorDomains: [new URL(api.runtime.getURL("")).hostname], resourceTypes: ["xmlhttprequest"] },
    }],
});

// Links are written by strangers: they must not make the browser ask things to the devices of the local network. (A public name that leads to a private address gets through: extensions can't see addresses. The request has no cookies, and its answer only makes a preview.)
function isPublic(url) {
    const { protocol, hostname } = new URL(url);
    if (!/^https?:$/.test(protocol) || !hostname.includes(".") || /\.(local|localhost|internal|lan|home|corp|arpa)\.?$/.test(hostname)) return false;
    // URL has already turned every way to write an IPv4 address into this one.
    const [a, b] = /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ? hostname.split(".").map(Number) : [];
    return a === undefined || !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}

async function readBody(response, limit) {
    const reader = response.body?.getReader();
    const chunks = [];
    let length = 0;
    while (reader && length < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        length += value.length;
    }
    await reader?.cancel();
    const bytes = new Uint8Array(length);
    let position = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, position);
        position += chunk.length;
    }
    return bytes;
}

function decode(bytes, contentType) {
    const start = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
    const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(start)?.[1] ?? "utf-8";
    try {
        return new TextDecoder(charset).decode(bytes);
    } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return new TextDecoder().decode(bytes); // a charset that doesn't exist
    }
}

// The size of a PNG, GIF, WebP or JPEG picture, from its first bytes. null for the others.
function pictureSize(bytes) {
    const view = new DataView(bytes.buffer);
    const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
    if (ascii(1, 4) === "PNG" && bytes.length >= 24) return { width: view.getUint32(16), height: view.getUint32(20) };
    if (ascii(0, 4) === "GIF8" && bytes.length >= 10) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP" && bytes.length >= 30) {
        const kind = ascii(12, 16);
        if (kind === "VP8X") return { width: 1 + (view.getUint32(24, true) & 0xFFFFFF), height: 1 + (view.getUint32(26, true) >>> 8) };
        if (kind === "VP8L") {
            const bits = view.getUint32(21, true);
            return { width: 1 + (bits & 0x3FFF), height: 1 + ((bits >>> 14) & 0x3FFF) };
        }
        return { width: view.getUint16(26, true) & 0x3FFF, height: view.getUint16(28, true) & 0x3FFF };
    }
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
        for (let position = 2; position + 9 < bytes.length && bytes[position] === 0xFF; position += 2 + view.getUint16(position + 2)) {
            const marker = bytes[position + 1];
            if (marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker)) return { width: view.getUint16(position + 7), height: view.getUint16(position + 5) };
        }
    }
    return null;
}

function fileName(response) {
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const encoded = /filename\*=(?:utf-8|iso-8859-1)''([^;]+)/i.exec(disposition)?.[1];
    if (encoded) {
        try {
            return decodeURIComponent(encoded);
        } catch (error) {
            if (!(error instanceof URIError)) throw error;
        }
    }
    return /filename="?([^";]+)"?/i.exec(disposition)?.[1] ?? null;
}

// GET without cookies: a preview is the same for everybody.
async function read({ url }) {
    if (!isPublic(url)) return { refused: true };
    await userAgentRule;
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", headers: { Accept: "*/*", "User-Agent": DISCORDBOT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!isPublic(response.url)) return { refused: true };
    const contentType = response.headers.get("Content-Type") ?? "application/octet-stream";
    const type = contentType.split(";")[0].trim().toLowerCase();
    const isText = type.startsWith("text/") || /(json|xml)$/.test(type);
    const bytes = await readBody(response, isText ? MAX_TEXT_BYTES : MAX_MEDIA_BYTES);
    const length = Number(response.headers.get("Content-Length") ?? NaN);
    return {
        url: response.url,
        status: response.status,
        type,
        text: isText ? decode(bytes, contentType) : null,
        size: type.startsWith("image/") ? pictureSize(bytes) : null,
        length: Number.isNaN(length) ? null : length,
        fileName: fileName(response),
    };
}

// Cache: previews, and where avatars are. Entries older than CACHE_MAX_AGE_MS are removed when others come in.

const promised = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

const database = (() => {
    // To increase when the form of the previews changes: the cache starts again from nothing.
    const request = indexedDB.open("cache", 2);
    request.onupgradeneeded = () => {
        if (request.result.objectStoreNames.contains("entries")) request.result.deleteObjectStore("entries");
        request.result.createObjectStore("entries", { keyPath: "key" }).createIndex("madeAt", "madeAt");
    };
    return promised(request);
})();

async function cacheGet({ key }) {
    const store = (await database).transaction("entries").objectStore("entries");
    return (await promised(store.get(key))) ?? null;
}

async function cachePut({ key, value }) {
    const store = (await database).transaction("entries", "readwrite").objectStore("entries");
    const old = store.index("madeAt").openCursor(IDBKeyRange.upperBound(Date.now() - CACHE_MAX_AGE_MS));
    old.onsuccess = () => {
        if (!old.result) return;
        old.result.delete();
        old.result.continue();
    };
    await promised(store.put({ key, value, madeAt: Date.now() }));
}

const ACTIONS = { read, cacheGet, cachePut };

api.runtime.onMessage.addListener((message, sender, respond) => {
    ACTIONS[message.action](message).then(
        (result) => respond({ result }),
        (error) => respond({ error: error.name === "TimeoutError" ? "trop lent" : error.message }),
    );
    return true; // the answer comes later
});
