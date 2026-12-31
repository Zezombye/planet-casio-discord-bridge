// What a browser gives to extensions, imitated for server.py: chrome.*, and requests to other sites, which go through the server.

const originalFetch = window.fetch.bind(window);
const proxied = (url, isGuest) => "/proxy?" + new URLSearchParams({ url, ...(isGuest && { guest: 1 }) });
const isLocal = (url) => new URL(url, location.href).origin === location.origin;

window.fetch = async (url, options = {}) => {
    if (isLocal(url)) return originalFetch(url, options);
    const { method, body, signal, credentials, headers = {} } = options;
    const answer = await originalFetch(proxied(url, credentials === "omit"), { method, body, signal, headers: { "X-Shim": "1", ...(headers["Content-Type"] && { "Content-Type": headers["Content-Type"] }) } });
    if (answer.status === 502) throw new TypeError(await answer.text());
    // The address and the length are those of the real answer.
    const real = new Headers(answer.headers);
    if (real.has("X-Length")) real.set("Content-Length", real.get("X-Length"));
    return Object.defineProperties(answer, { url: { value: real.get("X-Url") }, headers: { value: real } });
};

// For the frame that uploads files (see /extension/upload.js in server.py). `this` is a request of that frame.
const originalOpen = XMLHttpRequest.prototype.open;
window.proxiedOpen = function (method, url) {
    originalOpen.call(this, method, new URL(proxied(url), location.href).href);
    this.setRequestHeader("X-Shim", "1");
};

window.chrome = {
    runtime: {
        getURL: (path) => `${location.origin}/extension/${path}`,
        onMessage: { addListener: (listener) => (window.backgroundListener = listener) },
        sendMessage: (message) => new Promise((resolve) => window.backgroundListener(message, {}, resolve)),
    },
    declarativeNetRequest: { updateSessionRules: async () => {} }, // server.py sends the user agent
};
