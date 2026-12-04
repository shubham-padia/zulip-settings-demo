# Zulip settings redesign demo

A static demo of a redesign of Zulip's settings pages. It is the
real Zulip web app, built for production, running against a fake
Zulip server inside the browser. There is no backend: every change
is saved only in the browser's local storage.

Live site: https://zulip-settings-demo-v2.pages.dev/

This repository holds only the built site, not the Zulip source.

## Run it locally

```bash
git clone https://github.com/shubham-padia/zulip-settings-demo
cd zulip-settings-demo
python3 -m http.server 9970
```

Then open http://localhost:9970/. Serve the folder at the root of a
domain or port, because the app loads its files from absolute paths
such as `/static/`.

## What the files are

| Path | What it is |
| --- | --- |
| `index.html` | The app page, with the saved server data (the `POST /register` payload) built in. |
| `static/webpack-bundles/` | The app's JavaScript and CSS, minified build output. |
| `demo/shim.js` | The fake server. It replaces `XMLHttpRequest` and `fetch` for API URLs, answers each request and sends the matching live events. Its handlers are grouped by settings area. |
| `demo/demo.css` | Styles for the demo-only parts: the banner and the floating buttons. |
| `demo/messages.json`, `demo/locale/` | Sample messages and translations. |
| `changelog.html` | Before and after screenshots of every change in the redesign. |
| `files.txt`, `run-locally.py` | A list of every file, and a script that downloads a deployed copy of the site and serves it. |
| `static/images/`, `static/audio/`, `static/generated/emoji/`, `avatar/`, `user_avatars/` | Images, sounds, emoji and avatars. |

## Where to make changes

- To change how a settings action behaves, edit its handler in
  `demo/shim.js`.
- To try a design change, add a stylesheet linked at the end of
  `<head>` in `index.html`, so it loads after the app's styles.
- The minified bundles are not meant to be edited by hand.
