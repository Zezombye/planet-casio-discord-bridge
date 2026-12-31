# planet-casio-discord-bridge

A Discord-like client for the [Planète Casio](https://www.planet-casio.com) shoutbox: the channels `hs` and `projets`, side by side. Written by Claude.

## Install

For Chrome (121 or later) and Firefox (140 or later). It replaces the page https://www.planet-casio.com/Fr/shoutbox, with the account that is logged in on the site: nothing to configure. The original page is still at https://www.planet-casio.com/Fr/shoutbox/hs.

- **Chrome**: `chrome://extensions`, turn on "Developer mode", "Load unpacked", choose the folder `extension/`.
- **Firefox**: open the `.xpi` of the [latest release](https://github.com/Zezombye/planet-casio-discord-bridge/releases/latest). It then updates itself. To try a change: `about:debugging#/runtime/this-firefox`, "Load Temporary Add-on", choose `extension/manifest.json` (it goes away when Firefox closes).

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
- `forum.js`: parses the pages of the site for what GLaDOS announces: posts of the forum, programs, comments
- `previews.js`: makes the previews, from the tags that Discord reads; `embeds.js` shows them; `markdown.js`: text of component embeds
- `sanitize.js`: turns the HTML of the messages into safe DOM nodes, smiley codes, author colours
- `app.js`: channels, message groups, unread messages, composer; `uploads.js`: files in the composer; `viewer.js`: pictures opened over the page
- `css/chat.css`, `header.css`, `embeds.css`, `uploads.css`: rewritten from Discord's stylesheets; `tokens.css` holds Discord's variables (theme "Ash")

## Test without installing

```sh
python3 server.py    # then open http://localhost:5180/
```

A normal page that runs the files of `extension/`: `server-shim.js` imitates what a browser gives to extensions, and `server.py` makes the requests to other sites in their place (`safefetch.py`: never to a private address, nor against the whitelist of an egress proxy). After a change, reloading the page is enough. The log has the time between two reads of each channel.

To use an account, put the cookies of a browser logged in on planet-casio.com in `cookie.json`, as `{"name": "value"}`. They are as good as its password: the file is in `.gitignore`, and they are only sent to the API of the shoutbox. Sending is refused, unless the server is started with `--allow-post`: then messages really go to the shoutbox.

What this can't test: `manifest.json`, `rules.json`, `js/main.js` on the real page, and the rights of the extension.

## Release

Change `version` in `extension/manifest.json` and push to `master`. `.github/workflows/release.yml` then checks the extension and waits for an approval on github.com. Once approved, it has the extension signed by Mozilla (Firefox only keeps signed extensions), and makes a GitHub release with the `.xpi`, a `.zip` for Chrome, and `updates.json`, where the installed extensions look for new versions (`update_url` in the manifest).

The approval is there so that access to the repository is not enough to update the extension of everybody. Before giving it, from a computer that isn't the one where the code is written:

- Refuse any release that you didn't ask for.
- Read what changed since the last one, `https://github.com/Zezombye/planet-casio-discord-bridge/compare/v<last version>...<commit of the run>`: `extension/`, and `.github/` too, as a changed workflow could send the keys elsewhere.

Settings of the repository:

- Environment `release` (Settings, Environments), with "Required reviewers", without "Allow administrators to bypass", and for the branch `master` only.
- In this environment, the secrets `AMO_API_KEY` ("JWT issuer") and `AMO_API_SECRET` ("JWT secret"), from [addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key/), with the account that owns the extension. Never as secrets of the repository: any workflow that is pushed can read those, without an approval.

To know:

- Mozilla accepts a version only once. If the workflow fails after the upload, the signed file is still on addons.mozilla.org, but another release needs another version.
- Every release has to have `updates.json`: the address in the manifest is that of the latest one.

## The shoutbox API

All under `https://www.planet-casio.com/Fr/shoutbox/api/`. Read from the site's `shoutbox.js` and checked with real requests, except what is marked "not tested".

**`GET read?since=<id>&channel=<hs|projets|annonces>`**: the messages after this id, or the last 100 with `since=0`. No login needed. (`annonces` is named by the site, not tested.)

```json
{"erreur": 0, "username": null, "time": 1798623357, "candelete": false, "messages": [
  {"id": 2753324, "posted": 1798623299, "author": "Zezombye", "author_id": 9886, "groupname": "Rédacteur ★", "groupcss": "color: blue;", "content": "Breizh: yup, c&#039;est chiant", "source": "SHOUTBOX"}
]}
```

- Ids grow across all channels. The announcements of GLaDOS (`groupname` "Robot": posts of the forum, programs, comments) and all the deletions are in every channel, with the same id.
- `content` is HTML: links, smileys (`<img src=".../images/smileys/lol.gif">`), `<i>`, `<span style="color: …">`.
- `source` is `SHOUTBOX`, `IRC`, or `DELETION`: then `content` is the id of a deleted message.
- `username` is the logged-in member, `null` for a guest.
- An unknown channel gives HTTP 400 and `{"error": 8}`.

**`POST post`** (form: `message`, `since`, `channel`; session cookie): answers like `read`, or `{"error": code}`: 1 not logged in, 2 not enough points, 3 banned, 4 and 5 server errors, 6 empty, 7 too long, 8 invalid channel.

**`POST delete`** (form: `deletedID`, `since`, `channel`; not tested): for moderators.

Limits:

- 1 to 300 characters, on one line: the text field of the site has `maxlength="300"`, though its script accepts 400. 30 points are needed to post in `hs`, `projets` and `annonces`.
- The site has its own smileys, see `SMILEYS` in `extension/js/sanitize.js`. Unicode emojis work too: the extension turns `:skull:`, `:sob:` and `:thinking:` into them before sending (`UNICODE_EMOJIS` in `site.js`).
- Polling: the official client waits 3 s between two reads when logged in and 12 s for a guest, growing to 20 s while nothing happens. The extension does the same, except that it starts from 6 s when logged in, as it reads two channels, and waits 30 s or more after an error. Each channel has its own delay: what it doesn't show (announcements in `hs`, deletions of messages of the other channel) doesn't make it start again from the shortest.
- Rate limit: the exact threshold is unknown. Once, after 5 requests in 45 s, the site refused connections (TLS) for less than two minutes.
- Avatars: `/storage/avatars/<author_id>.<png|jpg|…>`. The API doesn't give the extension of the file, and it is missing (404) for members without an avatar.
