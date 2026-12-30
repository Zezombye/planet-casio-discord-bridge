// Shared by the other scripts. They are all content scripts, loaded in the order of the manifest, in the same scope (the modules of content scripts don't work everywhere).

const api = globalThis.browser ?? globalThis.chrome;

const asset = (path) => api.runtime.getURL(path);

// Asks background.js to do something.
async function askBackground(action, message = {}) {
    const { result, error } = await api.runtime.sendMessage({ action, ...message });
    if (error) throw new Error(error);
    return result;
}

function element(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children.filter((child) => child !== null && child !== undefined));
    return node;
}

function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#icon-${name}`);
    svg.append(use);
    return svg;
}

const isWebUrl = (url) => typeof url === "string" && /^https?:\/\//i.test(url);
