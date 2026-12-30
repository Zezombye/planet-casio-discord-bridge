# planet-casio-discord-bridge

A Discord-like client for the [Planète Casio](https://www.planet-casio.com) shoutbox: the channels `hs` and `projets`, side by side. Written by Claude.

## Install

For Chrome (121 or later) and Firefox (140 or later). It replaces the page https://www.planet-casio.com/Fr/shoutbox, with the account that is logged in on the site: nothing to configure. The original page is still at https://www.planet-casio.com/Fr/shoutbox/hs.

- **Chrome**: `chrome://extensions`, turn on "Developer mode", "Load unpacked", choose the folder `extension/`.
- **Firefox**: `about:debugging#/runtime/this-firefox`, "Load Temporary Add-on", choose `extension/manifest.json`. It goes away when Firefox closes: to keep it, it has to be signed by Mozilla ([addons.mozilla.org](https://addons.mozilla.org/developers/), "On your own" for an extension that isn't listed).

There is no build step: the folder is the extension.

## How it works

- `rules.json` gives the page of the site a `Content-Security-Policy` without scripts, so that its own don't run. Then `js/main.js` puts `page.html` in its place. As the address is the same, the requests to the shoutbox have the cookies of the member.
- `background.js` reads other sites for the previews, as a page isn't allowed to: without cookies, never on the local network, and with the user agent of Discord's robot (sites give their preview to it, not to browsers). It also keeps the previews for 10 days.
- `upload.html` is a hidden frame that sends files to transfer.breizh.pm, which a page isn't allowed to do either. Anybody who has the link can see them, and the site deletes them after 30 days.

The permission to read all the sites is for the previews: a message can have a link to any of them.

## Files

The scripts of `js/` are loaded in the order of the manifest and share their names (content scripts can't be modules in every browser).

- `dom.js`: small tools; `main.js`: replaces the page
- `site.js`: the API of the shoutbox, avatars, pages of the forum (as a guest, one at a time)
- `forum.js`: parses the pages of the forum, for the posts that GLaDOS announces
- `previews.js`: makes the previews, from the tags that Discord reads; `embeds.js` shows them; `markdown.js`: text of component embeds
- `sanitize.js`: turns the HTML of the messages into safe DOM nodes, smiley codes, author colours
- `app.js`: channels, message groups, unread messages, composer; `uploads.js`: files in the composer; `viewer.js`: pictures opened over the page
- `css/chat.css`, `header.css`, `embeds.css`, `uploads.css`: rewritten from Discord's stylesheets; `tokens.css` holds Discord's variables (theme "Ash")

## The shoutbox API

All under `https://www.planet-casio.com/Fr/shoutbox/api/`. Read from the site's `shoutbox.js` and checked with real requests, except what is marked "not tested".

**`GET read?since=<id>&channel=<hs|projets|annonces>`**: the messages after this id, or the last 100 with `since=0`. No login needed. (`annonces` is named by the site, not tested.)

```json
{"erreur": 0, "username": null, "time": 1798623357, "candelete": false, "messages": [
  {"id": 2753324, "posted": 1798623299, "author": "Zezombye", "author_id": 9886, "groupname": "Rédacteur ★", "groupcss": "color: blue;", "content": "Breizh: yup, c&#039;est chiant", "source": "SHOUTBOX"}
]}
```

- Ids grow across all channels, and forum notifications by GLaDOS (`groupname` "Robot") have the same id in each channel.
- `content` is HTML: links, smileys (`<img src=".../images/smileys/lol.gif">`), `<i>`, `<span style="color: …">`.
- `source` is `SHOUTBOX`, `IRC`, or `DELETION`: then `content` is the id of a deleted message.
- `username` is the logged-in member, `null` for a guest.
- An unknown channel gives HTTP 400 and `{"error": 8}`.

**`POST post`** (form: `message`, `since`, `channel`; session cookie): answers like `read`, or `{"error": code}`: 1 not logged in, 2 not enough points, 3 banned, 4 and 5 server errors, 6 empty, 7 too long, 8 invalid channel.

**`POST delete`** (form: `deletedID`, `since`, `channel`; not tested): for moderators.

Limits:

- 1 to 300 characters, on one line: the text field of the site has `maxlength="300"`, though its script accepts 400. 30 points are needed to post in `hs`, `projets` and `annonces`.
- The site has its own smileys, see `SMILEYS` in `extension/js/sanitize.js`. Unicode emojis work too: the extension turns `:skull:`, `:sob:` and `:thinking:` into them before sending (`UNICODE_EMOJIS` in `site.js`).
- Polling: the official client waits 3 s between two reads when logged in and 12 s for a guest, growing to 20 s while nothing happens. The extension does the same, except that it starts from 6 s when logged in, as it reads two channels, and waits 30 s or more after an error.
- Rate limit: the exact threshold is unknown. Once, after 5 requests in 45 s, the site refused connections (TLS) for less than two minutes.
- Avatars: `/storage/avatars/<author_id>.<png|jpg|…>`. The API doesn't give the extension of the file, and it is missing (404) for members without an avatar.
