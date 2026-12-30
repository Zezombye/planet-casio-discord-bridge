// page.html takes the place of the page of the site, at the same address. So the requests to the site have the cookies of the member, and nothing has to be configured.
//
// The scripts of the original page must not run (they would go on reading the shoutbox on their side): rules.json gives it a Content-Security-Policy that forbids them, and it also covers what we put there. Content scripts have their own policy.

const originalPage = new Promise((resolve) => {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", resolve, { once: true });
    else resolve();
});

async function replacePage() {
    const response = await fetch(asset("page.html"));
    const page = new DOMParser().parseFromString(await response.text(), "text/html");
    const styles = [...page.querySelectorAll('link[rel="stylesheet"]')].map((link) => {
        link.href = asset(link.getAttribute("href"));
        return new Promise((resolve, reject) => {
            link.addEventListener("load", resolve);
            link.addEventListener("error", () => reject(new Error(`${link.href} ne se charge pas`)));
        });
    });
    // Not before: its parser would go on adding to it. And stopping it (window.stop) can leave a page that Chrome never draws.
    await originalPage;
    document.documentElement.replaceWith(document.adoptNode(page.documentElement));
    await Promise.all(styles);
}

replacePage().then(startApp).catch((error) => {
    console.error(error);
    document.documentElement.dataset.replaced = "";
    document.body.prepend(`L'extension de la shoutbox n'a pas pu démarrer : ${error.message}`);
});
