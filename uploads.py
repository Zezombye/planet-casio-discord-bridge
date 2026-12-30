"""Puts files on transfer.breizh.pm, and gives their link."""

import http.client
import re
import unicodedata
import urllib.parse

import safefetch

TRANSFER_URL = "https://transfer.breizh.pm/"
MAX_BYTES = 1_000_000_000
TIMEOUT = 60.0


class UploadError(Exception):
    pass


class Body:
    """The body of the request being answered, read as it is sent on: files are never whole in memory."""

    def __init__(self, stream, length):
        self.stream = stream
        self.left = length

    def read(self, size=65_536):
        chunk = self.stream.read(min(size, self.left))
        self.left -= len(chunk)
        return chunk


def short_name(name):
    """The name is in the link, which counts in the 300 characters of a message: plain letters, without spaces to escape, and not too many."""
    plain = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    stem, dot, extension = re.sub(r"[^A-Za-z0-9._-]+", "_", plain).strip("._").rpartition(".")
    return (stem[:40] + dot + extension[:10]) or "fichier"


def upload(name, content_type, stream, length):
    """Returns the public link of the file."""
    if length <= 0:
        raise UploadError("Fichier vide")
    if length > MAX_BYTES:
        raise UploadError(f"Fichier trop gros : {MAX_BYTES // 1_000_000} Mo au maximum")
    host = urllib.parse.urlsplit(TRANSFER_URL).hostname
    try:
        connection, target = safefetch.open_connection("PUT", TRANSFER_URL + short_name(name), timeout=TIMEOUT)
        try:
            connection.request("PUT", target, body=Body(stream, length), headers={"Content-Type": content_type, "Content-Length": str(length)})
            response = connection.getresponse()
            answer = response.read(10_000).decode("utf-8", "replace").strip()
        finally:
            connection.close()
    except (OSError, http.client.HTTPException, safefetch.FetchError) as error:
        raise UploadError(f"{host} : {error}") from error
    if response.status != 200 or not answer.startswith("https://"):
        raise UploadError(f"{host} : HTTP {response.status}, {answer[:200]}")
    if content_type.startswith("image/"):
        # The plain link leads to a page around the picture, this one to the picture.
        return answer.replace("transfer.breizh.pm/", "transfer.breizh.pm/inline/", 1)
    return answer
