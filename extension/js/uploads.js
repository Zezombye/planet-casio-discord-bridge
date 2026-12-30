// Files waiting in a composer: picked, pasted or dropped, shown above the text, and sent with the message. They go to transfer.breizh.pm.


class Attachments {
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
                item.link = await sendFile(item.file, (value) => (item.progress.value = value));
            } catch (error) {
                item.node.classList.add("is-failed");
                item.progress.hidden = true;
                throw error;
            }
        }
        return this.items.map((item) => item.link);
    }
}

// The frame of upload.html does the sending, as a page can't send files to another site.
const uploadFrame = {
    frame: null,
    waiting: new Map(), // id -> what to do with the answers
    nextId: 1,
    opening: null,

    async open() {
        this.frame = element("iframe");
        this.frame.hidden = true;
        this.frame.src = asset("upload.html");
        window.addEventListener("message", ({ data, source }) => {
            if (source === this.frame.contentWindow) this.waiting.get(data.id)?.(data);
        });
        await new Promise((resolve) => {
            this.frame.addEventListener("load", resolve, { once: true });
            document.body.append(this.frame);
        });
    },
};

// Returns the link.
async function sendFile(file, onProgress) {
    uploadFrame.opening ??= uploadFrame.open();
    await uploadFrame.opening;
    const id = uploadFrame.nextId++;
    try {
        return await new Promise((resolve, reject) => {
            uploadFrame.waiting.set(id, ({ progress, link, error }) => {
                if (link) resolve(link);
                else if (error) reject(new Error(error));
                else onProgress(progress);
            });
            uploadFrame.frame.contentWindow.postMessage({ id, file }, new URL(asset("")).origin);
        });
    } finally {
        uploadFrame.waiting.delete(id);
    }
}
