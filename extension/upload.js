// Runs in a hidden frame of the shoutbox page. A page can't send files to another site, an extension can: the page gives the file to this frame, which only knows how to send it to transfer.breizh.pm.

const PAGE = "https://www.planet-casio.com";
const HOST = "https://transfer.breizh.pm/";

// The name is in the link, which counts in the characters of the message: plain letters, without spaces to escape, and not too many.
function shortName(name) {
    const plain = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "");
    const dot = plain.lastIndexOf(".");
    return (dot > 0 ? plain.slice(0, dot).slice(0, 40) + plain.slice(dot, dot + 11) : plain.slice(0, 40)) || "fichier";
}

window.addEventListener("message", ({ data, origin, source }) => {
    if (origin !== PAGE) return;
    const { id, file } = data;
    const answer = (message) => source.postMessage({ id, ...message }, PAGE);
    // XMLHttpRequest, as fetch() doesn't tell the progress of what it sends.
    const request = new XMLHttpRequest();
    request.open("PUT", HOST + shortName(file.name));
    request.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    request.upload.addEventListener("progress", (event) => answer({ progress: event.loaded / event.total }));
    request.addEventListener("load", () => {
        const link = request.responseText.trim();
        if (request.status !== 200 || !link.startsWith(HOST)) answer({ error: `transfer.breizh.pm : HTTP ${request.status}, ${link.slice(0, 200)}` });
        // For a picture, the plain link leads to a page around it, and this one to the picture itself.
        else answer({ link: file.type.startsWith("image/") ? link.replace(HOST, `${HOST}inline/`) : link });
    });
    request.addEventListener("error", () => answer({ error: `envoi de ${file.name} interrompu` }));
    request.send(file);
});
