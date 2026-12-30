# planet-casio-discord-bridge

A Discord-like client for the [Planète Casio](https://www.planet-casio.com) shoutbox: the channels `hs` and `projets`, side by side. Written by Claude.

## Run

```sh
python3 server.py --username YourName   # then open http://localhost:5180/
```

Python 3 only, nothing to install. `--username` highlights the messages that mention `@YourName`.

This is read only. To send messages, put the cookies of your account in `cookie.json`, as `{"name": "value"}` (from the developer tools of a browser logged in on planet-casio.com), and start with `python3 server.py --allow-post`.

The file is read again when it changes. The log of the server says "logged in as …" when the site accepts the cookies. They are as good as the password of the account: `cookie.json` is in `.gitignore`, and the server only sends them to planet-casio.com, for the shoutbox.

To look at the previews of links, or to try the composer, without touching the shoutbox:

```sh
python3 server.py --fake --port 5182    # messages of fake_messages.json; what is sent stays on this computer
```

### Files

Files picked with "+", pasted or dropped are uploaded to transfer.breizh.pm when the message is sent, and their links are added to it. Anybody who has the link can see them, and the site deletes them after 30 days.


### Behind an egress proxy

If the machine only reaches the network through a proxy with a whitelist (found in `/etc/hosts`, or given with `--whitelist URL`), the server reads its rules every minute and makes no request that they refuse. Previews of a site appear by themselves once it is allowed.

## How it works

A server is needed because planet-casio.com sends no CORS header: a page opened from `file:///` can't read its API. It also polls the site once per channel, whatever the number of open tabs, and stops one minute after the last tab is closed.

The page uses the font Whitney if it is installed on the computer, and Noto Sans (`web/fonts/`, SIL Open Font License) otherwise. See `:root` in `web/css/base.css`.

## Files

- `server.py`: serves `web/` and the local API
- `planetcasio.py`: shoutbox polling, avatars, pages of the forum (one download at a time, cached in `cache/`)
- `forum.py`: parses the pages of the forum, for the posts that GLaDOS announces
- `embeds.py`: previews of other links, from the tags that Discord reads; kept 10 days in `cache/embeds.sqlite3`
- `safefetch.py`: HTTP client for links written by strangers: no private addresses, whitelist of the proxy
- `uploads.py`: transfer.breizh.pm
- `fake.py`, `fake_messages.json`: demonstration mode
- `web/js/app.js`: channels, message groups, unread messages, composer
- `web/js/embeds.js`: shows the previews; `markdown.js`: text of component embeds; `uploads.js`: files in the composer
- `web/js/content.js`: turns the HTML of the messages into safe DOM nodes, smiley codes, author colours
- `web/css/chat.css`, `header.css`: rewritten from Discord's stylesheets; `tokens.css` holds Discord's variables (theme "Ash")
- `web/smileys/`: the smileys of the site, so that they are not downloaded from it each time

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

**`POST post`** (form: `message`, `since`, `channel`; session cookie; not tested): answers like `read`, or `{"error": code}`: 1 not logged in, 2 not enough points, 3 banned, 4 and 5 server errors, 6 empty, 7 too long, 8 invalid channel.

**`POST delete`** (form: `deletedID`, `since`, `channel`; not tested): for moderators.

Limits:

- 1 to 300 characters, on one line: the text field of the site has `maxlength="300"`, though its script accepts 400. 30 points are needed to post in `hs`, `projets` and `annonces`.
- The site has its own smileys, see `SMILEYS` in `content.js`. Unicode emojis work too: `server.py` turns `:skull:`, `:sob:` and `:thinking:` into them before sending (`UNICODE_EMOJIS`).
- Polling: the official client waits 3 s between two reads when logged in and 12 s for a guest, growing to 20 s while nothing happens. `server.py` does the same, except that it starts from 6 s when logged in, as it reads two channels, and waits 30 s or more after an error.
- Rate limit: the exact threshold is unknown. Once, after 5 requests in 45 s, the site refused connections (TLS) for less than two minutes.
- Avatars: `/storage/avatars/<author_id>.<png|jpg|…>`. The extension is not in the API, and the file is missing (404) for members without an avatar.
