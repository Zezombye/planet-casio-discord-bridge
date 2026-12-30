// Pictures open over the page, like in Discord: fitted to the window, then larger on click, with the part under the mouse in sight. Arrows go through the pictures of a gallery.

const viewer = {
    dialog: null,
    pictures: [], // addresses
    index: 0,

    create() {
        this.image = element("img", "viewer-image");
        this.stage = element("div", "viewer-stage", this.image);
        this.link = element("a", "viewer-button", icon("external"));
        this.link.target = "_blank";
        this.link.rel = "noopener noreferrer";
        this.link.title = "Ouvrir dans le navigateur";
        const button = (className, title, name, action) => {
            const node = element("button", `viewer-button ${className}`, icon(name));
            node.type = "button";
            node.title = title;
            node.addEventListener("click", action);
            return node;
        };
        this.previous = button("is-previous", "Image précédente", "chevron", () => this.show(this.index - 1));
        this.next = button("is-next", "Image suivante", "chevron", () => this.show(this.index + 1));
        const close = button("", "Fermer", "cross", () => this.dialog.close());
        this.dialog = element("dialog", "viewer", this.stage, element("div", "viewer-toolbar", this.link, close), this.previous, this.next);
        this.dialog.setAttribute("aria-label", "Image");
        document.body.append(this.dialog);

        // Escape is handled by <dialog>.
        this.dialog.addEventListener("close", () => this.image.removeAttribute("src"));
        this.dialog.addEventListener("keydown", (event) => {
            if (event.key === "ArrowLeft") this.show(this.index - 1);
            if (event.key === "ArrowRight") this.show(this.index + 1);
        });
        this.stage.addEventListener("click", (event) => {
            if (event.target === this.image) this.zoom(!this.stage.classList.contains("is-zoomed"), event);
            else this.dialog.close();
        });
        // A finger scrolls by itself.
        this.stage.addEventListener("pointermove", (event) => event.pointerType === "mouse" && this.follow(event));
    },

    open(pictures, index) {
        if (!this.dialog) this.create();
        this.pictures = pictures;
        this.show(index);
        this.dialog.showModal();
    },

    show(index) {
        if (index < 0 || index >= this.pictures.length) return;
        this.index = index;
        this.zoom(false);
        this.image.referrerPolicy = "no-referrer";
        this.image.src = this.link.href = this.pictures[index];
        this.previous.hidden = index === 0;
        this.next.hidden = index === this.pictures.length - 1;
    },

    zoom(isZoomed, event) {
        // At least twice as large, and its real size if it has more to show.
        this.image.style.width = isZoomed ? `${Math.max(this.image.clientWidth * 2, this.image.naturalWidth)}px` : "";
        this.stage.classList.toggle("is-zoomed", isZoomed);
        if (isZoomed) this.follow(event);
    },

    follow({ clientX, clientY }) {
        const { clientWidth, clientHeight, scrollWidth, scrollHeight } = this.stage;
        this.stage.scrollTo((clientX / clientWidth) * (scrollWidth - clientWidth), (clientY / clientHeight) * (scrollHeight - clientHeight));
    },
};

// The pictures that a click opens, in this order when they are in the same gallery. A picture that leads somewhere else (the poster of a video, a link of a post) stays a link.
const VIEWABLE = ".embed-image > img, .embed-thumbnail, .embed-inline-image, .component-thumbnail";
const isViewable = (image) => {
    const link = image.closest("a");
    return image.matches(VIEWABLE) && (!link || link.href === image.src);
};

function setUpViewer() {
    document.addEventListener("click", (event) => {
        // A modified click still opens a tab. A picture that was blurred is now revealed, and nothing more.
        if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || !event.target.matches("img") || !isViewable(event.target)) return;
        event.preventDefault();
        const images = [...(event.target.closest(".embed-gallery")?.querySelectorAll("img") ?? [event.target])].filter(isViewable);
        viewer.open(images.map((image) => image.src), images.indexOf(event.target));
    });
}
