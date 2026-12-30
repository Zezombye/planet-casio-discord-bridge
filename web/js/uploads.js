// Files waiting in a composer: picked, pasted or dropped, shown above the text, and sent with the message. server.py puts them on transfer.breizh.pm.

import { element, icon } from "./embeds.js";

export class Attachments {
    // `composerBox` gets the list, `onChange` is called when a file comes or goes.
    constructor(composerBox, onChange) {
        this.box = composerBox;
        this.onChange = onChange;
        this.items = []; // { file, link, node, progress }
        this.list = element("ul", "composer-attachments");
    }

    add(files) {
        for (const file of files) {
            const preview = element("div", "attachment-preview");
            if (/^image\/(png|jpeg|gif|webp|bmp|avif|apng)$/.test(file.type)) {
                const image = element("img");
                image.alt = "";
                image.src = URL.createObjectURL(file);
                image.addEventListener("load", () => URL.revokeObjectURL(image.src));
                preview.append(image);
            } else {
                preview.append(icon("file"));
            }
            const progress = element("progress", "attachment-progress");
            progress.value = 0;
            progress.hidden = true;
            const remove = element("button", "attachment-remove", icon("trash"));
            remove.type = "button";
            remove.setAttribute("aria-label", `Retirer ${file.name}`);
            const name = element("div", "attachment-name", file.name);
            name.title = file.name;
            const item = { file, link: null, progress, node: element("li", "attachment", preview, name, progress, remove) };
            remove.addEventListener("click", () => this.remove(item));
            this.items.push(item);
            this.list.append(item.node);
        }
        this.update();
    }

    remove(item) {
        this.items = this.items.filter((other) => other !== item);
        item.node.remove();
        this.update();
    }

    clear() {
        this.items = [];
        this.list.replaceChildren();
        this.update();
    }

    update() {
        if (this.items.length) this.box.prepend(this.list);
        else this.list.remove();
        this.onChange();
    }

    // Returns the links. After an error, the files that are already online are not sent again.
    async upload() {
        for (const item of this.items) {
            if (item.link) continue;
            item.progress.hidden = false;
            item.node.classList.remove("is-failed");
            try {
                item.link = await send(item.file, (value) => (item.progress.value = value));
            } catch (error) {
                item.node.classList.add("is-failed");
                item.progress.hidden = true;
                throw error;
            }
        }
        return this.items.map((item) => item.link);
    }
}

// XMLHttpRequest, as fetch() doesn't tell the progress of what it sends.
function send(file, onProgress) {
    return new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open("POST", "/api/upload?" + new URLSearchParams({ name: file.name }));
        request.setRequestHeader("Content-Type", file.type || "application/octet-stream");
        request.responseType = "json";
        request.upload.addEventListener("progress", (event) => onProgress(event.loaded / event.total));
        request.addEventListener("load", () => {
            if (request.status === 200 && request.response?.link) resolve(request.response.link);
            else reject(new Error(request.response?.error ?? `HTTP ${request.status}`));
        });
        request.addEventListener("error", () => reject(new Error(`envoi de ${file.name} interrompu`)));
        request.send(file);
    });
}
