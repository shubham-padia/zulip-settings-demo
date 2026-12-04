#!/usr/bin/env python3
"""Downloads a deployed settings demo and serves it on this computer.

The demo is a static site, and build.py lists every file in it in
/files.txt, so a copy of those files runs the same demo with no
build step. Needs only Python 3.10 or later:

    curl -fsSL https://SITE/run-locally.py | python3 - https://SITE

Then open http://localhost:9970/. Running it again reuses the files
it already downloaded; delete the folder to download a fresh copy.

Usage: run-locally.py URL [--dir DIR] [--port 9970]
"""

import argparse
import concurrent.futures
import functools
import http.server
import os
import posixpath
import urllib.parse
import urllib.request

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("url", help="the demo's address, such as https://zulip-settings-demo-v2.pages.dev")
parser.add_argument("--dir", help="where to save the site (default: zulip-settings-demo-HOST)")
parser.add_argument("--port", type=int, default=9970)
args = parser.parse_args()

base_url = args.url.rstrip("/")
host = urllib.parse.urlsplit(base_url).hostname or "site"
site_dir = os.path.abspath(args.dir or f"zulip-settings-demo-{host}")


def fetch(path: str) -> bytes:
    request = urllib.request.Request(
        base_url + "/" + urllib.parse.quote(path),
        headers={"User-Agent": "zulip-settings-demo-run-locally"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def safe_path(path: str) -> str:
    # The file list comes from the network, so keep every file inside
    # the site folder.
    normalized = posixpath.normpath(path)
    if normalized.startswith(("/", "../")) or normalized in ("", ".", ".."):
        raise ValueError(f"Unexpected path in files.txt: {path!r}")
    return normalized


def download(path: str) -> None:
    target = os.path.join(site_dir, path)
    if os.path.exists(target):
        return
    data = fetch(path)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target + ".part", "wb") as f:
        f.write(data)
    os.replace(target + ".part", target)


paths = [safe_path(line) for line in fetch("files.txt").decode().splitlines() if line]
print(f"Downloading {len(paths)} files from {base_url} to {site_dir} ...", flush=True)
with concurrent.futures.ThreadPoolExecutor(max_workers=16) as executor:
    for done, _ in enumerate(executor.map(download, paths), start=1):
        if done % 1000 == 0 or done == len(paths):
            print(f"  {done}/{len(paths)}", flush=True)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        pass


handler = functools.partial(QuietHandler, directory=site_dir)
server = http.server.ThreadingHTTPServer(("127.0.0.1", args.port), handler)
print(f"Serving the demo at http://localhost:{args.port}/ (press Ctrl+C to stop)", flush=True)
try:
    server.serve_forever()
except KeyboardInterrupt:
    pass
