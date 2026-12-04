// Fake in-browser Zulip server for the static settings demo.
//
// The demo page embeds a real `POST /register` snapshot in
// #page-params. This file replaces XMLHttpRequest and fetch for API
// URLs, routes each request to a handler registered with
// ZulipDemo.route(), and delivers the server events that the
// handlers queue through the normal GET /json/events long-poll.
//
// Handlers keep `ZulipDemo.state` (the register payload) in sync
// with the events they send, so the whole demo state can be saved
// to localStorage and fed back into #page-params on the next load.
"use strict";

(function () {
    const STORAGE_KEY = "zulip-settings-demo";
    const BUILD_ID = window.ZULIP_DEMO_BUILD_ID ?? "dev";
    const API_PREFIXES = ["/json/", "/api/v1/", "/accounts/", "/user_uploads/", "/avatar/"];

    const routes = [];
    const pending_polls = [];
    const event_log = [];

    const demo = {
        // The register payload. Filled by boot().
        state: undefined,
        // Server-only data that register does not return, such as
        // invites, attachments and API keys. Handlers own its keys.
        extra: {},
        page_params: undefined,
        log_requests: false,
        min_delay_ms: 120,
        max_delay_ms: 380,
    };
    window.ZulipDemo = demo;

    // ---------- Small helpers for handlers ----------

    class ApiError extends Error {
        constructor(msg, code = "BAD_REQUEST", status = 400, extra = {}) {
            super(msg);
            this.code = code;
            this.status = status;
            this.extra = extra;
        }
    }
    demo.ApiError = ApiError;

    demo.error = (msg, code, status, extra) => {
        throw new ApiError(msg, code, status, extra);
    };

    demo.now = () => Math.floor(Date.now() / 1000);

    let id_counter = 0;
    // Ids for new objects, above any id in the snapshot.
    demo.next_id = (min = 0) => {
        id_counter = Math.max(id_counter + 1, min + 1, 100_000);
        demo.extra.id_counter = id_counter;
        return id_counter;
    };

    demo.escape_html = (text) =>
        String(text)
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")
            .replaceAll('"', "&quot;")
            .replaceAll("'", "&#x27;");

    // A small stand-in for the server's Markdown processor: enough
    // for descriptions and previews in the demo.
    demo.render_markdown = (text) => {
        const trimmed = String(text ?? "").trim();
        if (trimmed === "") {
            return "";
        }
        return trimmed
            .split(/\n{2,}/)
            .map((para) => {
                let html = demo.escape_html(para);
                html = html.replaceAll(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
                html = html.replaceAll(/\*(.+?)\*/g, "<em>$1</em>");
                html = html.replaceAll(/`(.+?)`/g, "<code>$1</code>");
                html = html.replaceAll(
                    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
                    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
                );
                html = html.replaceAll("\n", "<br>\n");
                return `<p>${html}</p>`;
            })
            .join("\n");
    };

    // Parameters arrive as strings; these parse them like the
    // server's typed_endpoint does.
    demo.param = {
        json(params, name, fallback) {
            if (!(name in params)) {
                return fallback;
            }
            const value = params[name];
            if (typeof value !== "string") {
                return value;
            }
            try {
                return JSON.parse(value);
            } catch {
                return value;
            }
        },
        str(params, name, fallback) {
            return name in params ? String(params[name]) : fallback;
        },
        int(params, name, fallback) {
            return name in params ? Number.parseInt(params[name], 10) : fallback;
        },
        bool(params, name, fallback) {
            if (!(name in params)) {
                return fallback;
            }
            const value = params[name];
            return value === true || value === "true";
        },
        has(params, name) {
            return name in params;
        },
    };

    demo.current_user = () =>
        demo.state.realm_users.find((user) => user.user_id === demo.state.user_id);

    demo.find_user = (user_id) =>
        demo.state.realm_users.find((user) => user.user_id === user_id) ??
        demo.state.realm_non_active_users?.find((user) => user.user_id === user_id) ??
        demo.state.realm_bots?.find((bot) => bot.user_id === user_id);

    // Reads a File or Blob as a data: URL, so uploads survive a
    // reload in localStorage.
    demo.file_to_data_url = (file) =>
        new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.addEventListener("load", () => {
                resolve(reader.result);
            });
            reader.addEventListener("error", () => {
                reject(reader.error ?? new Error("read failed"));
            });
            reader.readAsDataURL(file);
        });

    // ---------- Routing ----------

    // `pattern` is a path such as "/json/streams/{stream_id}". Path
    // parameters arrive in `params` as strings, next to the request
    // parameters. The /api/v1/ form of each /json/ route matches too.
    demo.route = (method, pattern, handler) => {
        const names = [];
        const source = pattern
            .replace(/^\/json\//, "")
            .replaceAll(/[.*+?^$()|[\]\\]/g, String.raw`\$&`)
            .replaceAll(/\{(\w+)\}/g, (_match, name) => {
                names.push(name);
                return "([^/]+)";
            });
        const regex = pattern.startsWith("/json/")
            ? new RegExp(`^/(?:json|api/v1)/${source}$`)
            : new RegExp(`^${source.replace(/^\\\//, "/")}$`);
        routes.push({method: method.toUpperCase(), regex, names, handler, pattern});
    };

    function find_route(method, path) {
        for (const route of routes) {
            if (route.method !== method) {
                continue;
            }
            const match = route.regex.exec(path);
            if (match) {
                const path_params = {};
                for (const [i, name] of route.names.entries()) {
                    path_params[name] = decodeURIComponent(match[i + 1]);
                }
                return {route, path_params};
            }
        }
        return undefined;
    }

    function is_api_url(url) {
        return url.origin === location.origin && API_PREFIXES.some((p) => url.pathname.startsWith(p));
    }

    async function parse_body(body, headers) {
        const params = {};
        if (body === undefined || body === null) {
            return params;
        }
        if (body instanceof FormData) {
            for (const [key, value] of body.entries()) {
                if (typeof value === "string") {
                    params[key] = value;
                } else {
                    params.__files ??= [];
                    params.__files.push({field: key, file: value});
                }
            }
            return params;
        }
        if (body instanceof URLSearchParams) {
            for (const [key, value] of body.entries()) {
                params[key] = value;
            }
            return params;
        }
        if (body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
            params.__body = body;
            return params;
        }
        const text = String(body);
        const content_type = headers["content-type"] ?? "";
        if (content_type.includes("application/json")) {
            try {
                Object.assign(params, JSON.parse(text));
            } catch {
                params.__body = text;
            }
            return params;
        }
        for (const [key, value] of new URLSearchParams(text).entries()) {
            params[key] = value;
        }
        return params;
    }

    function delay() {
        const ms = demo.min_delay_ms + Math.random() * (demo.max_delay_ms - demo.min_delay_ms);
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // Returns {status, body (object or string), headers}.
    async function dispatch(method, url_string, body, headers) {
        const url = new URL(url_string, location.href);
        const params = {};
        for (const [key, value] of url.searchParams.entries()) {
            params[key] = value;
        }
        Object.assign(params, await parse_body(body, headers));

        const found = find_route(method, url.pathname);
        if (demo.log_requests) {
            console.info("[demo]", method, url.pathname, params, found ? "" : "(no handler)");
        }
        if (!found) {
            await delay();
            if (method === "GET" || method === "HEAD") {
                // Unknown reads succeed with an empty result, so the UI
                // degrades to an empty list instead of an error.
                return {status: 200, body: {result: "success", msg: ""}};
            }
            return {
                status: 400,
                body: {
                    result: "error",
                    msg: "This action is not available in the demo.",
                    code: "BAD_REQUEST",
                },
            };
        }
        Object.assign(params, found.path_params);
        const is_poll = found.route.pattern === "/json/events";
        if (!is_poll) {
            await delay();
        }
        try {
            const result = await found.route.handler(params, {method, url, headers});
            if (result instanceof Response || result?.__raw) {
                return result.__raw ?? result;
            }
            if (!is_poll) {
                demo.save();
            }
            return {status: 200, body: {result: "success", msg: "", ...result}};
        } catch (error) {
            if (error instanceof ApiError) {
                return {
                    status: error.status,
                    body: {result: "error", msg: error.message, code: error.code, ...error.extra},
                };
            }
            console.error("[demo] handler failed", method, url.pathname, error);
            return {
                status: 500,
                body: {result: "error", msg: "Internal demo error", code: "BAD_REQUEST"},
            };
        }
    }
    demo.dispatch = dispatch;

    // Lets a handler return a non-JSON or custom-status response.
    demo.raw = (status, body, headers = {}) => ({__raw: {status, body, headers}});

    // ---------- Fake XMLHttpRequest ----------

    const RealXHR = window.XMLHttpRequest;

    class FakeUpload extends EventTarget {
        onprogress = null;
        onload = null;
        onloadstart = null;
        onloadend = null;
        onerror = null;
        onabort = null;
    }

    class DemoXHR extends EventTarget {
        static UNSENT = 0;
        static OPENED = 1;
        static HEADERS_RECEIVED = 2;
        static LOADING = 3;
        static DONE = 4;

        UNSENT = 0;
        OPENED = 1;
        HEADERS_RECEIVED = 2;
        LOADING = 3;
        DONE = 4;

        #real = undefined;
        #method = "GET";
        #url = "";
        #headers = {};
        #response_headers = {};
        #aborted = false;
        #real_is_sync = false;

        readyState = 0;
        status = 0;
        statusText = "";
        responseText = "";
        response = "";
        responseType = "";
        responseURL = "";
        responseXML = null;
        timeout = 0;
        withCredentials = false;
        upload = new FakeUpload();

        onreadystatechange = null;
        onload = null;
        onloadstart = null;
        onloadend = null;
        onerror = null;
        onabort = null;
        ontimeout = null;
        onprogress = null;

        open(method, url, async = true, user, password) {
            const parsed = new URL(url, location.href);
            if (!is_api_url(parsed)) {
                this.#real = new RealXHR();
                this.#proxy_to_real();
                this.#real.open(method, url, async, user, password);
                this.#real_is_sync = !async;
                return;
            }
            this.#method = method.toUpperCase();
            this.#url = parsed.href;
            this.responseURL = parsed.href;
            this.#set_ready_state(1);
        }

        #proxy_to_real() {
            const real = this.#real;
            const sync = () => {
                for (const key of ["readyState", "status", "statusText", "responseURL"]) {
                    this[key] = real[key];
                }
                if (real.readyState === 4) {
                    this.response = real.response;
                    if (real.responseType === "" || real.responseType === "text") {
                        this.responseText = real.responseText;
                    }
                }
            };
            for (const type of [
                "readystatechange",
                "load",
                "loadstart",
                "loadend",
                "error",
                "abort",
                "timeout",
                "progress",
            ]) {
                real.addEventListener(type, (event) => {
                    sync();
                    this.#fire(type, event);
                });
            }
        }

        setRequestHeader(name, value) {
            if (this.#real) {
                this.#real.setRequestHeader(name, value);
                return;
            }
            this.#headers[name.toLowerCase()] = value;
        }

        overrideMimeType(mime) {
            this.#real?.overrideMimeType(mime);
        }

        getResponseHeader(name) {
            if (this.#real) {
                return this.#real.getResponseHeader(name);
            }
            return this.#response_headers[name.toLowerCase()] ?? null;
        }

        getAllResponseHeaders() {
            if (this.#real) {
                return this.#real.getAllResponseHeaders();
            }
            return Object.entries(this.#response_headers)
                .map(([k, v]) => `${k}: ${v}\r\n`)
                .join("");
        }

        send(body) {
            if (this.#real) {
                // Browsers refuse these properties on synchronous requests.
                if (!this.#real_is_sync) {
                    this.#real.responseType = this.responseType;
                    this.#real.timeout = this.timeout;
                }
                this.#real.withCredentials = this.withCredentials;
                this.#real.send(body);
                return;
            }
            this.#fire("loadstart");
            const size = body instanceof Blob ? body.size : 0;
            if (size > 0 || body instanceof FormData) {
                this.#fire_upload("loadstart");
            }
            void this.#run(body, size);
        }

        async #run(body, size) {
            // Uploads show some progress, so progress bars render.
            if (size > 0 || body instanceof FormData) {
                const total = size || 1;
                for (const fraction of [0.3, 0.7, 1]) {
                    await new Promise((resolve) => setTimeout(resolve, 80));
                    this.#fire_upload("progress", {
                        lengthComputable: true,
                        loaded: Math.round(total * fraction),
                        total,
                    });
                }
                this.#fire_upload("load");
                this.#fire_upload("loadend");
            }
            const result = await dispatch(this.#method, this.#url, body, this.#headers);
            if (this.#aborted) {
                return;
            }
            this.status = result.status;
            this.statusText = result.status < 300 ? "OK" : "Error";
            const headers = {...result.headers};
            const is_json = typeof result.body === "object" && result.body !== null;
            if (is_json && !(result.body instanceof Blob)) {
                headers["content-type"] ??= "application/json";
            }
            this.#response_headers = Object.fromEntries(
                Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
            );
            this.#set_ready_state(2);
            this.#set_ready_state(3);
            if (result.body instanceof Blob) {
                this.response = result.body;
                this.responseText = "";
            } else {
                const text = is_json ? JSON.stringify(result.body) : String(result.body ?? "");
                this.responseText = text;
                this.response = this.responseType === "json" ? JSON.parse(text || "null") : text;
            }
            this.#set_ready_state(4);
            this.#fire("load");
            this.#fire("loadend");
        }

        abort() {
            if (this.#real) {
                this.#real.abort();
                return;
            }
            if (this.readyState === 4 || this.#aborted) {
                return;
            }
            this.#aborted = true;
            demo.cancel_poll(this);
            this.status = 0;
            this.#set_ready_state(4);
            this.#fire("abort");
            this.#fire("loadend");
        }

        #set_ready_state(state) {
            this.readyState = state;
            this.#fire("readystatechange");
        }

        #fire(type, init) {
            const event =
                init instanceof Event ? new Event(type) : new ProgressEvent(type, init ?? {});
            this.dispatchEvent(event);
            const handler = this[`on${type}`];
            if (typeof handler === "function") {
                handler.call(this, event);
            }
        }

        #fire_upload(type, init) {
            const event = new ProgressEvent(type, init ?? {});
            this.upload.dispatchEvent(event);
            const handler = this.upload[`on${type}`];
            if (typeof handler === "function") {
                handler.call(this.upload, event);
            }
        }
    }
    window.XMLHttpRequest = DemoXHR;

    // ---------- Fake fetch ----------

    const real_fetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
        const request = input instanceof Request ? input : undefined;
        const url = new URL(request ? request.url : String(input), location.href);
        if (!is_api_url(url)) {
            return real_fetch(input, init);
        }
        const method = (init.method ?? request?.method ?? "GET").toUpperCase();
        const headers = {};
        for (const [k, v] of new Headers(init.headers ?? request?.headers ?? {}).entries()) {
            headers[k.toLowerCase()] = v;
        }
        const body = init.body ?? (request && method !== "GET" ? await request.blob() : undefined);
        const result = await dispatch(method, url.href, body, headers);
        const is_json = typeof result.body === "object" && !(result.body instanceof Blob);
        return new Response(is_json ? JSON.stringify(result.body) : result.body, {
            status: result.status,
            headers: {
                ...(is_json ? {"content-type": "application/json"} : {}),
                ...result.headers,
            },
        });
    };

    // ---------- Events ----------

    // Queues a server event (without "id") for the client. Several
    // events can be passed at once.
    demo.send_event = (...events) => {
        for (const event of events) {
            demo.state.last_event_id += 1;
            event_log.push({...event, id: demo.state.last_event_id});
        }
        // Keep only what a poll could still ask for.
        while (event_log.length > 500) {
            event_log.shift();
        }
        flush_polls();
    };

    function flush_polls() {
        for (const poll of pending_polls.splice(0)) {
            const events = event_log.filter((event) => event.id > poll.last_event_id);
            if (events.length > 0) {
                poll.resolve({events, queue_id: demo.state.queue_id});
            } else {
                pending_polls.push(poll);
            }
        }
    }

    demo.cancel_poll = () => {
        // The client aborts its poll when it reloads or restarts the
        // queue. Polls with no listener are dropped when they resolve.
    };

    demo.route("GET", "/json/events", (params) => {
        const last_event_id = Number(params.last_event_id ?? -1);
        if (params.queue_id !== demo.state.queue_id) {
            demo.error("Bad event queue ID: " + params.queue_id, "BAD_EVENT_QUEUE_ID", 400, {
                queue_id: params.queue_id,
            });
        }
        const ready = event_log.filter((event) => event.id > last_event_id);
        if (ready.length > 0 || params.dont_block === "true") {
            return {events: ready, queue_id: demo.state.queue_id};
        }
        return new Promise((resolve) => {
            const poll = {last_event_id, resolve};
            pending_polls.push(poll);
            // Heartbeats keep the client's poll loop calm.
            setTimeout(() => {
                const index = pending_polls.indexOf(poll);
                if (index !== -1) {
                    pending_polls.splice(index, 1);
                    demo.state.last_event_id += 1;
                    const heartbeat = {type: "heartbeat", id: demo.state.last_event_id};
                    event_log.push(heartbeat);
                    resolve({events: [heartbeat], queue_id: demo.state.queue_id});
                }
            }, 45_000);
        });
    });

    demo.route("DELETE", "/json/events", () => ({}));

    // ---------- Persistence ----------

    let save_timer;
    demo.save = () => {
        clearTimeout(save_timer);
        save_timer = setTimeout(() => {
            const snapshot = {
                build_id: BUILD_ID,
                state: demo.state,
                extra: demo.extra,
            };
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
            } catch (error) {
                console.warn("[demo] Could not save the demo state", error);
                // Usually the storage quota, after large uploads.
                demo.on_save_failed?.();
            }
        }, 100);
    };

    demo.reset = () => {
        try {
            localStorage.removeItem(STORAGE_KEY);
        } catch {
            // Without storage, nothing was saved; just reload.
        }
        location.reload();
    };

    function load_saved() {
        try {
            const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
            if (saved?.build_id === BUILD_ID) {
                return saved;
            }
        } catch {
            // A corrupt save starts the demo over.
        }
        return undefined;
    }

    // Domain files register initializers for their `extra` data.
    const extra_initializers = [];
    demo.init_extra = (fn) => {
        extra_initializers.push(fn);
    };

    // Called by an inline script right after #page-params: loads the
    // saved state (or the snapshot) and writes it back for the app.
    demo.boot = () => {
        const div = document.querySelector("#page-params");
        const page_params = JSON.parse(
            div.dataset.params.replaceAll("__DEMO_ORIGIN__", location.origin),
        );
        const saved = load_saved();
        if (saved) {
            page_params.state_data = saved.state;
            demo.extra = saved.extra;
        } else {
            demo.extra = {};
            for (const fn of extra_initializers) {
                fn(page_params.state_data, demo.extra);
            }
        }
        id_counter = demo.extra.id_counter ?? 0;
        demo.state = page_params.state_data;
        // Each page load is a new event queue on the real server.
        demo.state.queue_id = `demo-${Date.now().toString(36)}`;
        demo.page_params = page_params;
        div.dataset.params = JSON.stringify(page_params);
        demo.save();
    };
})();

// Personal settings: profile, account and privacy, preferences,
// notifications, alert words, uploaded files, topics, muted users,
// user status and onboarding steps.
//
// Each handler mirrors the matching view in zerver/views/ and sends
// the events of the matching zerver/actions/ function, updating
// demo.state the way zerver/lib/events.py's apply_event would.
"use strict";

(function () {
    const demo = window.ZulipDemo;

    const me = () => demo.current_user();

    // ---------- Seed data ----------

    // Uploaded files that the "Uploaded files" page lists. Their
    // contents are served by the click handler at the bottom, since
    // the static site has no /user_uploads/.
    const SEED_FILES = [
        {
            name: "release-notes.md",
            type: "text/markdown",
            days_ago: 2,
            message_ids: [955],
            content:
                "# Release notes\n\n- New settings layout\n- Faster search\n- Fixed the " +
                "unread counter in the left sidebar\n",
        },
        {
            name: "venice-office-map.svg",
            type: "image/svg+xml",
            days_ago: 9,
            message_ids: [941, 947],
            content:
                '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" ' +
                'viewBox="0 0 320 200"><rect width="320" height="200" fill="#dbeafe"/>' +
                '<path d="M0 120 Q80 90 160 120 T320 120 V200 H0Z" fill="#60a5fa"/>' +
                '<rect x="40" y="40" width="80" height="60" fill="#f59e0b"/>' +
                '<rect x="190" y="30" width="90" height="70" fill="#ef4444"/>' +
                '<text x="160" y="185" font-family="sans-serif" font-size="16" ' +
                'text-anchor="middle" fill="#1e3a8a">Venice office</text></svg>',
        },
        {
            name: "budget-2026.csv",
            type: "text/csv",
            days_ago: 21,
            message_ids: [],
            content:
                "team,q1,q2,q3,q4\ndesign,12000,12500,13000,14000\n" +
                "engineering,54000,56000,58000,61000\nsupport,18000,18000,19500,20000\n",
        },
        {
            name: "meeting-notes.txt",
            type: "text/plain",
            days_ago: 45,
            message_ids: [927],
            content:
                "Weekly sync\n\n1. Roadmap review\n2. Hiring update\n3. Office move to Venice\n",
        },
    ];

    function random_key() {
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        let key = "";
        for (let i = 0; i < 32; i += 1) {
            key += alphabet[Math.floor(Math.random() * alphabet.length)];
        }
        return key;
    }

    function text_data_url(type, content) {
        const bytes = new TextEncoder().encode(content);
        let binary = "";
        for (const byte of bytes) {
            binary += String.fromCodePoint(byte);
        }
        return `data:${type};base64,${btoa(binary)}`;
    }

    demo.init_extra((state, extra) => {
        extra.api_key = random_key();
        // The demo does not know the user's password until they set
        // one with "Change password"; until then any password works.
        extra.password = undefined;
        const now = Math.floor(Date.now() / 1000);
        extra.attachments = SEED_FILES.map((file, index) => {
            const size = new TextEncoder().encode(file.content).length;
            const random = random_key().slice(0, 24);
            return {
                id: 900 + index,
                name: file.name,
                path_id: `2/${random.slice(0, 2).toLowerCase()}/${random}/${file.name}`,
                size,
                create_time: now - file.days_ago * 86_400 - index * 3600,
                message_ids: file.message_ids,
                data_url: text_data_url(file.type, file.content),
            };
        });

        // A few profile details, so the profile and user card are not
        // empty. Values follow the field types in
        // custom_profile_fields.
        const user = state.realm_users.find((u) => u.user_id === state.user_id);
        user.profile_data = {
            1: {value: "+1 555 0100", rendered_value: "<p>+1 555 0100</p>"},
            2: {
                value: "Senator's daughter from Venice. Organization owner of this demo.",
                rendered_value:
                    "<p>Senator's daughter from Venice. Organization owner of this demo.</p>",
            },
            3: {value: "Tiramisu", rendered_value: "<p>Tiramisu</p>"},
            4: {value: "0"},
            9: {value: "she/her"},
        };

        // One muted user, so the "Muted users" page shows a row.
        if (state.muted_users.length === 0) {
            state.muted_users = [{id: 16, timestamp: now - 5 * 86_400}];
        }
    });

    // The server renders the theme class on <html> from the user's
    // color_scheme (templates/zerver/base.html), and the web app
    // only changes it on later updates. The captured page has the
    // snapshot's class, so redo that once the saved state is loaded.
    const original_boot = demo.boot;
    demo.boot = () => {
        original_boot();
        const root = document.documentElement;
        root.classList.remove("color-scheme-automatic", "dark-theme");
        const color_scheme = demo.state.user_settings.color_scheme;
        if (color_scheme === 1) {
            root.classList.add("color-scheme-automatic");
        } else if (color_scheme === 2) {
            root.classList.add("dark-theme");
        }
    };

    // ---------- Shared helpers ----------

    function realm_user_update(person) {
        // apply_event for realm_user/update: the current user's
        // top-level fields and their realm_users entry.
        const user = demo.find_user(person.user_id);
        if (person.user_id === demo.state.user_id) {
            for (const field of ["delivery_email", "email", "full_name"]) {
                if (field in person) {
                    demo.state[field] = person[field];
                }
            }
            if ("new_email" in person) {
                demo.state.email = person.new_email;
            }
            if ("avatar_url" in person) {
                demo.state.avatar_source = person.avatar_source;
                demo.state.avatar_url = person.avatar_url;
                demo.state.avatar_url_medium = person.avatar_url_medium;
            }
        }
        if (user) {
            for (const field of Object.keys(person)) {
                if (field in user && field !== "user_id") {
                    user[field] = person[field];
                }
            }
            if ("avatar_url" in person) {
                user.avatar_url = person.avatar_url;
            }
            if ("new_email" in person) {
                user.email = person.new_email;
            }
            if ("custom_profile_field" in person) {
                const {id, value, rendered_value} = person.custom_profile_field;
                user.profile_data ??= {};
                if (value === null) {
                    delete user.profile_data[id];
                } else if (rendered_value === undefined) {
                    user.profile_data[id] = {value};
                } else {
                    user.profile_data[id] = {value, rendered_value};
                }
            }
        }
        demo.send_event({type: "realm_user", op: "update", person});
    }

    function all_streams() {
        return [
            ...demo.state.subscriptions,
            ...(demo.state.unsubscribed ?? []),
            ...(demo.state.never_subscribed ?? []),
        ];
    }

    // The fake address used when email addresses are not public, as
    // in get_display_email_address.
    function display_email(user_id) {
        return `user${user_id}@${demo.state.realm_bot_domain}`;
    }

    function user_ids_in_groups(group_ids) {
        const groups = new Map(demo.state.realm_user_groups.map((g) => [g.id, g]));
        const result = new Set();
        const seen = new Set();
        const visit = (group_id) => {
            if (seen.has(group_id)) {
                return;
            }
            seen.add(group_id);
            const group = groups.get(group_id);
            if (!group) {
                return;
            }
            for (const id of group.members) {
                result.add(id);
            }
            for (const subgroup_id of group.direct_subgroup_ids) {
                visit(subgroup_id);
            }
        };
        for (const group_id of group_ids) {
            visit(group_id);
        }
        return result;
    }

    // ---------- PATCH /json/settings ----------

    // Allowed values from check_int_in_validator and
    // check_string_in_validator in json_change_settings.
    const SETTING_CHOICES = {
        automatically_follow_topics_policy: [1, 2, 3, 4],
        automatically_unmute_topics_in_muted_streams_policy: [1, 2, 3, 4],
        color_scheme: [1, 2, 3],
        demote_inactive_streams: [1, 2, 3],
        desktop_icon_count_display: [1, 2, 3, 4],
        email_address_visibility: [1, 2, 3, 4, 5],
        realm_name_in_email_notifications_policy: [1, 2, 3],
        user_list_style: [1, 2, 3],
        web_animate_image_previews: ["always", "on_hover", "never"],
        web_channel_default_view: [1, 2, 3, 4],
        web_home_view: ["recent", "inbox", "all_messages"],
        web_left_sidebar_topics_order: [1, 2],
        web_mark_read_on_scroll_policy: [1, 2, 3],
        web_stream_unreads_count_display_policy: [1, 2, 3],
        resolved_topic_notice_auto_read_policy: ["always", "except_followed", "never"],
    };

    // Settings that live in user_settings but are not settable.
    const NOT_SETTINGS = new Set(["emojiset_choices", "available_notification_sounds", "timezone"]);

    // Settings an admin may not change for other users
    // (UserBaseSettings.SECURITY_SENSITIVE_USER_SETTINGS).
    const SECURITY_SENSITIVE = new Set(["email_address_visibility", "allow_private_data_export"]);

    function parse_settings(params) {
        const settings = {};
        for (const [name, current] of Object.entries(demo.state.user_settings)) {
            if (NOT_SETTINGS.has(name) || !(name in params)) {
                continue;
            }
            const raw = params[name];
            let value;
            if (typeof current === "boolean") {
                if (raw !== "true" && raw !== "false" && typeof raw !== "boolean") {
                    demo.error(`${name} is not a boolean`);
                }
                value = raw === true || raw === "true";
            } else if (typeof current === "number") {
                value = Number(raw);
                if (!Number.isInteger(value) || String(raw).trim() === "") {
                    demo.error(`${name} is not an integer`);
                }
            } else {
                value = String(raw);
            }
            const choices = SETTING_CHOICES[name];
            if (choices && !choices.includes(value)) {
                demo.error(`Invalid ${name}`);
            }
            settings[name] = value;
        }

        // check_settings_values
        if ("emojiset" in settings) {
            const keys = demo.state.user_settings.emojiset_choices.map((choice) => choice.key);
            if (!keys.includes(settings.emojiset)) {
                demo.error("Invalid emojiset");
            }
        }
        if ("default_language" in settings) {
            const codes = demo.page_params.language_list.map((lang) => lang.code);
            if (!codes.includes(settings.default_language)) {
                demo.error("Invalid default_language");
            }
        }
        if (
            "notification_sound" in settings &&
            settings.notification_sound !== "none" &&
            !demo.state.user_settings.available_notification_sounds.includes(
                settings.notification_sound,
            )
        ) {
            demo.error(`Invalid notification sound '${settings.notification_sound}'`);
        }
        const batching = settings.email_notifications_batching_period_seconds;
        if (batching !== undefined && (batching <= 0 || batching > 7 * 24 * 60 * 60)) {
            demo.error(`Invalid email batching period: ${batching} seconds`);
        }
        return settings;
    }

    function language_name(code) {
        const lang = demo.page_params.language_list.find(
            (l) => l.code === code || l.locale === code,
        );
        return lang?.name ?? "Unknown";
    }

    // do_change_user_setting for the current user.
    function change_user_setting(name, value) {
        const old_value = demo.state.user_settings[name];
        demo.state.user_settings[name] = value;
        const event = {type: "user_settings", op: "update", property: name, value};
        if (name === "default_language") {
            event.language_name = language_name(value);
        }
        demo.send_event(event);

        const user_id = demo.state.user_id;
        if (name === "allow_private_data_export") {
            demo.send_event({type: "realm_export_consent", user_id, consented: value});
        }
        if (name === "timezone") {
            realm_user_update({email: demo.state.email, user_id, timezone: value});
        }
        if (name === "email_address_visibility" && (old_value === 1 || value === 1)) {
            // Public addresses use the real one; others use a fake
            // address (send_user_email_update_event).
            const new_email = value === 1 ? demo.state.delivery_email : display_email(user_id);
            realm_user_update({user_id, new_email});
        }
        if (name === "presence_enabled") {
            // The server records a presence update right away, so
            // everyone sees the new state (send_presence_changed).
            const now = demo.now();
            const key = String(user_id);
            const presence = {...demo.state.presences[key]};
            if (value) {
                presence.active_timestamp = now;
                presence.idle_timestamp = now;
            } else {
                // Older than the offline threshold reads as offline.
                const offline = now - demo.state.server_presence_offline_threshold_seconds - 10;
                presence.active_timestamp = Math.min(presence.active_timestamp ?? offline, offline);
                presence.idle_timestamp = Math.min(presence.idle_timestamp ?? offline, offline);
            }
            demo.state.presences[key] = presence;
            demo.send_event({
                type: "presence",
                user_id,
                email: demo.state.email,
                server_timestamp: now,
                presences: {[key]: presence},
            });
        }
    }

    function check_full_name(raw) {
        const full_name = raw.trim();
        if (full_name.length > 100) {
            demo.error("Name too long!");
        }
        if (full_name.length === 0) {
            demo.error("Name must not be empty!");
        }
        if (["*", "`", "\\", ">", '"', "@"].some((c) => full_name.includes(c))) {
            demo.error("Invalid characters in name!");
        }
        if (/\|\d+$/.test(full_name)) {
            demo.error("Invalid format!");
        }
        if (demo.state.realm_require_unique_names) {
            const normalized = full_name.toLowerCase();
            const taken = demo.state.realm_users.some(
                (u) =>
                    u.user_id !== demo.state.user_id && u.full_name.toLowerCase() === normalized,
            );
            if (taken) {
                demo.error("Unique names required in this organization.");
            }
        }
        return full_name;
    }

    function validate_new_email(email) {
        // validate_email_is_valid and validate_email_not_already_in_realm
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            demo.error("Invalid address.");
        }
        const domain = email.split("@")[1].toLowerCase();
        if (demo.state.realm_emails_restricted_to_domains) {
            const allowed = demo.state.realm_domains.some(
                (d) => d.domain === domain || (d.allow_subdomains && domain.endsWith("." + d.domain)),
            );
            if (!allowed) {
                demo.error("Outside your domain.");
            }
        }
        const disposable = ["mailinator.com", "guerrillamail.com", "10minutemail.com", "yopmail.com"];
        if (demo.state.realm_disallow_disposable_email_addresses && disposable.includes(domain)) {
            demo.error("Please use your real email address.");
        }
        const lower = email.toLowerCase();
        const users = [
            ...demo.state.realm_users,
            ...(demo.state.realm_non_active_users ?? []),
        ];
        if (users.some((u) => (u.delivery_email ?? u.email)?.toLowerCase() === lower)) {
            demo.error("Already has an account.");
        }
        if (demo.state.cross_realm_bots.some((bot) => bot.email.toLowerCase() === lower)) {
            demo.error("Reserved for system bots.");
        }
    }

    // do_change_user_delivery_email, which runs when the user clicks
    // the link in the confirmation email.
    function confirm_email_change(new_email) {
        const user_id = demo.state.user_id;
        if (demo.state.delivery_email === new_email) {
            return;
        }
        realm_user_update({user_id, delivery_email: new_email});
        if (demo.state.user_settings.email_address_visibility === 1) {
            realm_user_update({user_id, new_email});
        }
        demo.save();
    }

    demo.route("PATCH", "/json/settings", (params) => {
        const settings = parse_settings(params);
        let timezone;
        if ("timezone" in params) {
            timezone = String(params.timezone);
            if (!Intl.supportedValuesOf("timeZone").includes(timezone) && timezone !== "UTC") {
                demo.error("Invalid timezone: Not a recognized time zone");
            }
        }

        if ("target_users" in params) {
            // Applying a setting to other users, from the
            // organization's default user settings.
            if (!demo.state.is_admin) {
                demo.error("Must be an organization administrator", "UNAUTHORIZED_PRINCIPAL");
            }
            if ("email" in params || "new_password" in params || timezone !== undefined) {
                demo.error("Cannot change this setting for other users.");
            }
            if (Object.keys(settings).some((name) => SECURITY_SENSITIVE.has(name))) {
                demo.error("Cannot change this setting for other users.");
            }
            const target = demo.param.json(params, "target_users", {});
            const user_ids = target.user_ids ?? [];
            const group_ids = target.group_ids ?? [];
            if (user_ids.length === 0 && group_ids.length === 0) {
                demo.error("Either user_ids or group_ids must be provided.");
            }
            // Only the current user's settings exist in the demo.
            const targets = user_ids_in_groups(group_ids);
            for (const id of user_ids) {
                targets.add(id);
            }
            if (targets.has(demo.state.user_id)) {
                for (const [name, value] of Object.entries(settings)) {
                    if (demo.state.user_settings[name] !== value) {
                        change_user_setting(name, value);
                    }
                }
            }
            return {};
        }

        if ("new_password" in params) {
            const old_password = demo.param.str(params, "old_password", "");
            const new_password = demo.param.str(params, "new_password");
            const known = demo.extra.password;
            if (old_password === "" || (known !== undefined && old_password !== known)) {
                demo.error("Wrong password!");
            }
            if (new_password.length < demo.state.password_min_length || new_password === "") {
                demo.error("New password is too weak!");
            }
            demo.extra.password = new_password;
        }

        if ("email" in params) {
            const new_email = String(params.email).trim();
            if (new_email !== demo.state.delivery_email) {
                if (demo.state.realm_email_changes_disabled && !demo.state.is_admin) {
                    demo.error("Email address changes are disabled in this organization.");
                }
                validate_new_email(new_email);
                // Nobody can open the confirmation email in the
                // demo, so act as if the link was clicked.
                setTimeout(() => {
                    confirm_email_change(new_email);
                }, 4000);
            }
        }

        if ("full_name" in params) {
            const raw = String(params.full_name);
            if (raw !== me().full_name) {
                const name_changes_disabled =
                    demo.state.realm_name_changes_disabled ||
                    demo.state.server_name_changes_disabled;
                if (!name_changes_disabled || demo.state.is_admin) {
                    const full_name = check_full_name(raw);
                    if (full_name !== me().full_name) {
                        realm_user_update({user_id: demo.state.user_id, full_name});
                    }
                }
            }
        }

        for (const [name, value] of Object.entries(settings)) {
            if (demo.state.user_settings[name] !== value) {
                change_user_setting(name, value);
            }
        }

        if (timezone !== undefined && demo.state.user_settings.timezone !== timezone) {
            change_user_setting("timezone", timezone);
        }
        return {};
    });

    // ---------- Avatar ----------

    function avatar_changes_disabled() {
        return (
            (demo.state.realm_avatar_changes_disabled || demo.state.server_avatar_changes_disabled) &&
            !demo.state.is_admin
        );
    }

    function set_avatar(avatar_source, url) {
        const user = me();
        user.avatar_version = (user.avatar_version ?? 1) + 1;
        realm_user_update({
            avatar_source,
            avatar_url: url,
            avatar_url_medium: url,
            avatar_version: user.avatar_version,
            user_id: demo.state.user_id,
        });
    }

    demo.route("POST", "/json/users/me/avatar", async (params) => {
        const files = params.__files ?? [];
        if (files.length !== 1) {
            demo.error("You must upload exactly one avatar.");
        }
        if (avatar_changes_disabled()) {
            demo.error("Avatar changes are disabled in this organization.");
        }
        const {file} = files[0];
        const max_mib = demo.state.max_avatar_file_size_mib;
        if (file.size > max_mib * 1024 * 1024) {
            demo.error(`Uploaded file is larger than the allowed limit of ${max_mib} MiB`);
        }
        if (!file.type.startsWith("image/")) {
            demo.error("Invalid image format");
        }
        // Keep the snapshot's avatar to return to on delete.
        demo.extra.default_avatar ??= {
            source: demo.state.avatar_source,
            url: demo.state.avatar_url,
            medium: demo.state.avatar_url_medium,
        };
        const url = await demo.file_to_data_url(file);
        set_avatar("U", url);
        return {avatar_url: url};
    });

    demo.route("DELETE", "/json/users/me/avatar", () => {
        if (avatar_changes_disabled()) {
            demo.error("Avatar changes are disabled in this organization.");
        }
        if (demo.state.avatar_source === "U") {
            // set_avatar_to_default: the organization's default,
            // which is a generated (Jdenticon) avatar here; the
            // snapshot's avatar stands in for it.
            const fallback = demo.extra.default_avatar;
            const user = me();
            user.avatar_version = (user.avatar_version ?? 1) + 1;
            realm_user_update({
                avatar_source: demo.state.realm_default_avatar_source,
                avatar_url: fallback?.url ?? null,
                avatar_url_medium: fallback?.medium ?? null,
                avatar_version: user.avatar_version,
                user_id: demo.state.user_id,
            });
        }
        return {avatar_url: demo.state.avatar_url};
    });

    // ---------- Custom profile field values ----------

    function check_profile_value(field, value) {
        const name = field.name;
        switch (field.type) {
            case 1:
            case 7:
            case 8:
                if (typeof value !== "string") {
                    demo.error(`${name} is not a string`);
                }
                if (value.length > 50) {
                    demo.error(`${name} is too long (limit: 50 characters)`);
                }
                return value;
            case 2:
                if (typeof value !== "string") {
                    demo.error(`${name} is not a string`);
                }
                if (value.length > 500) {
                    demo.error(`${name} is too long (limit: 500 characters)`);
                }
                return value;
            case 3: {
                const choices = JSON.parse(field.field_data || "{}");
                if (!(value in choices)) {
                    demo.error(`'${value}' is not a valid choice for '${name}'.`);
                }
                return value;
            }
            case 4: {
                const ok =
                    typeof value === "string" &&
                    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
                    !Number.isNaN(Date.parse(value)) &&
                    new Date(value).toISOString().slice(0, 10) === value;
                if (!ok) {
                    demo.error(`${name} is not a date`);
                }
                return value;
            }
            case 5: {
                let ok = false;
                try {
                    const url = new URL(value);
                    ok = ["http:", "https:", "ftp:", "ftps:"].includes(url.protocol);
                } catch {
                    ok = false;
                }
                if (!ok) {
                    demo.error(`${name} is not a URL`);
                }
                return value;
            }
            case 6: {
                const ids = typeof value === "string" ? JSON.parse(value) : value;
                if (!Array.isArray(ids)) {
                    demo.error(`${name} is not a list`);
                }
                const invalid = ids.filter((id) => !demo.find_user(id));
                if (invalid.length > 0) {
                    demo.error(`Invalid user IDs: ${invalid.join(", ")}`);
                }
                for (const id of ids) {
                    const user = demo.find_user(id);
                    if (user.is_active === false) {
                        demo.error(`User with ID ${id} is deactivated`);
                    }
                    if (user.is_bot) {
                        demo.error(`User with ID ${id} is a bot`);
                    }
                }
                return ids;
            }
            default:
                demo.error("Invalid field type");
        }
        return value;
    }

    function find_profile_field(field_id) {
        const field = demo.state.custom_profile_fields.find((f) => f.id === field_id);
        if (!field) {
            demo.error(`Field id ${field_id} not found.`);
        }
        if (!demo.state.is_admin && !field.editable_by_user) {
            demo.error(
                "You are not allowed to change this field. Contact an administrator to update it.",
            );
        }
        return field;
    }

    demo.route("PATCH", "/json/users/me/profile_data", (params) => {
        const data = demo.param.json(params, "data");
        if (!Array.isArray(data)) {
            demo.error("data is not a list");
        }
        const updates = data.map((item) => {
            const field = find_profile_field(item.id);
            return {field, value: check_profile_value(field, item.value)};
        });
        // do_update_user_custom_profile_data_if_changed
        const profile_data = me().profile_data ?? {};
        for (const {field, value} of updates) {
            const string_value = typeof value === "string" ? value : JSON.stringify(value);
            if (profile_data[field.id]?.value === string_value) {
                continue;
            }
            const custom_profile_field = {id: field.id, value: string_value};
            // Short text and paragraph values are rendered as Markdown.
            if (field.type === 1 || field.type === 2) {
                custom_profile_field.rendered_value = demo.render_markdown(string_value);
            }
            realm_user_update({user_id: demo.state.user_id, custom_profile_field});
        }
        return {};
    });

    demo.route("DELETE", "/json/users/me/profile_data", (params) => {
        const data = demo.param.json(params, "data");
        if (!Array.isArray(data)) {
            demo.error("data is not a list");
        }
        for (const field_id of data) {
            find_profile_field(field_id);
            if (me().profile_data?.[field_id] !== undefined) {
                realm_user_update({
                    user_id: demo.state.user_id,
                    custom_profile_field: {id: field_id, value: null},
                });
            }
        }
        return {};
    });

    // ---------- API key ----------

    function check_password(password) {
        if (!demo.state.realm_password_auth_enabled) {
            return true;
        }
        const known = demo.extra.password;
        return password !== "" && (known === undefined || password === known);
    }

    demo.route("POST", "/json/fetch_api_key", (params) => {
        if (!check_password(demo.param.str(params, "password", ""))) {
            demo.error("Password is incorrect.");
        }
        return {api_key: demo.extra.api_key, email: demo.state.delivery_email};
    });

    demo.route("POST", "/json/users/me/api_key/regenerate", (_params, {headers}) => {
        // The web app calls this with HTTP Basic auth using the old
        // key, the only way to reach this endpoint.
        const auth = headers.authorization ?? "";
        let key;
        try {
            key = atob(auth.replace(/^Basic\s+/i, "")).split(":").slice(1).join(":");
        } catch {
            key = undefined;
        }
        if (key !== demo.extra.api_key) {
            demo.error("Invalid API key", "INVALID_API_KEY", 401);
        }
        demo.extra.api_key = random_key();
        return {api_key: demo.extra.api_key};
    });

    // ---------- Deactivate own account ----------

    demo.route("DELETE", "/json/users/me", () => {
        const humans = demo.state.realm_users.filter((u) => !u.is_bot);
        if (humans.length === 1) {
            demo.error("Cannot deactivate the only user.", "CANNOT_DEACTIVATE_LAST_USER", 400, {
                is_last_owner: false,
                entity: "user",
            });
        }
        const owners = humans.filter((u) => u.role === 100);
        if (me().role === 100 && owners.length === 1) {
            demo.error(
                "Cannot deactivate the only organization owner.",
                "CANNOT_DEACTIVATE_LAST_USER",
                400,
                {is_last_owner: true, entity: "organization owner"},
            );
        }
        // Deactivating would end the demo session; keep the account.
        demo.error("Deactivating your own account is not available in this demo.");
    });

    // ---------- Alert words ----------

    function set_alert_words(words) {
        demo.state.alert_words = words;
        demo.send_event({type: "alert_words", alert_words: [...words]});
    }

    demo.route("GET", "/json/users/me/alert_words", () => ({
        alert_words: demo.state.alert_words,
    }));

    demo.route("POST", "/json/users/me/alert_words", (params) => {
        const raw = demo.param.json(params, "alert_words");
        if (!Array.isArray(raw)) {
            demo.error("alert_words is not a list");
        }
        for (const [i, word] of raw.entries()) {
            if (typeof word !== "string") {
                demo.error(`alert_words[${i}] is not a string`);
            }
            if (word.length > 100) {
                demo.error(`alert_words[${i}] is too long (limit: 100 characters)`);
            }
        }
        const words = [...demo.state.alert_words];
        const existing = new Set(words.map((w) => w.toLowerCase()));
        for (const word of raw.map((w) => w.trim()).filter((w) => w !== "")) {
            if (!existing.has(word.toLowerCase())) {
                existing.add(word.toLowerCase());
                words.push(word);
            }
        }
        set_alert_words(words);
        return {alert_words: words};
    });

    demo.route("DELETE", "/json/users/me/alert_words", (params) => {
        const raw = demo.param.json(params, "alert_words");
        if (!Array.isArray(raw)) {
            demo.error("alert_words is not a list");
        }
        const remove = new Set(raw.map((w) => String(w).toLowerCase()));
        const words = demo.state.alert_words.filter((w) => !remove.has(w.toLowerCase()));
        set_alert_words(words);
        return {alert_words: words};
    });

    // ---------- Uploaded files ----------

    function attachment_dict(attachment) {
        const {data_url: _data_url, ...dict} = attachment;
        return dict;
    }

    function upload_space_used() {
        return demo.extra.attachments.reduce((sum, a) => sum + a.size, 0);
    }

    demo.route("GET", "/json/attachments", () => ({
        attachments: demo.extra.attachments.map((a) => attachment_dict(a)),
        upload_space_used: upload_space_used(),
    }));

    demo.route("DELETE", "/json/attachments/{attachment_id}", (params) => {
        const attachment_id = Number(params.attachment_id);
        const index = demo.extra.attachments.findIndex((a) => a.id === attachment_id);
        if (index === -1) {
            demo.error("Invalid attachment");
        }
        demo.extra.attachments.splice(index, 1);
        demo.send_event({
            type: "attachment",
            op: "remove",
            attachment: {id: attachment_id},
            upload_space_used: upload_space_used(),
        });
        return {};
    });

    // Links to uploaded files are plain navigations, which the fake
    // server cannot answer, so serve the stored copies here.
    document.addEventListener(
        "click",
        (event) => {
            const link = event.target instanceof Element && event.target.closest("a[href]");
            if (!link) {
                return;
            }
            const url = new URL(link.href, location.href);
            if (url.origin !== location.origin || !url.pathname.startsWith("/user_uploads/")) {
                return;
            }
            const path_id = decodeURIComponent(url.pathname.slice("/user_uploads/".length));
            const attachment = demo.extra.attachments?.find((a) => a.path_id === path_id);
            if (!attachment) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            void (async () => {
                let blob = await (await fetch(attachment.data_url)).blob();
                const download = link.hasAttribute("download");
                if (!download && blob.type.startsWith("text/")) {
                    // Show Markdown and CSV files as text instead of
                    // downloading them, like the server's inline view.
                    blob = new Blob([blob], {type: "text/plain;charset=utf-8"});
                }
                const blob_url = URL.createObjectURL(blob);
                if (download) {
                    const anchor = document.createElement("a");
                    anchor.href = blob_url;
                    anchor.download = attachment.name;
                    anchor.click();
                } else {
                    window.open(blob_url, "_blank", "noopener");
                }
                setTimeout(() => {
                    URL.revokeObjectURL(blob_url);
                }, 60_000);
            })();
        },
        true,
    );

    // ---------- /avatar/{user_id} backgrounds ----------

    // The profile modal shows its avatar as a CSS background from
    // `/avatar/{id}/medium`, which the real server redirects to the
    // avatar file. 92-avatars.js fixes <img> elements; this fixes
    // the inline backgrounds.
    const AVATAR_BACKGROUND = /url\((['"]?)\/avatar\/(\d+)\/medium(?:\?[^'")]*)?\1\)/g;

    function fix_avatar_background(element) {
        const style = element.getAttribute("style");
        if (!style?.includes("/avatar/")) {
            return;
        }
        const fixed = style.replaceAll(AVATAR_BACKGROUND, (match, quote, user_id) => {
            let url = demo.find_user(Number(user_id))?.avatar_url;
            if (typeof url !== "string") {
                return match;
            }
            if (url.startsWith("/user_avatars/") && !url.includes("-medium")) {
                url = url.replace(/\.png$/, "-medium.png");
            }
            return `url("${url}")`;
        });
        if (fixed !== style) {
            element.setAttribute("style", fixed);
        }
    }

    new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            if (mutation.type === "attributes") {
                fix_avatar_background(mutation.target);
                continue;
            }
            for (const node of mutation.addedNodes) {
                if (node instanceof Element) {
                    fix_avatar_background(node);
                    for (const element of node.querySelectorAll('[style*="/avatar/"]')) {
                        fix_avatar_background(element);
                    }
                }
            }
        }
    }).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["style"],
    });

    // ---------- Topics ----------

    demo.route("POST", "/json/user_topics", (params) => {
        const stream_id = demo.param.int(params, "stream_id");
        const topic = demo.param.str(params, "topic");
        const visibility_policy = demo.param.int(params, "visibility_policy");
        if (topic === undefined) {
            demo.error("Missing 'topic' argument");
        }
        if (topic.length > demo.state.max_topic_length) {
            demo.error(`topic is too long (limit: ${demo.state.max_topic_length} characters)`);
        }
        if (![0, 1, 2, 3].includes(visibility_policy)) {
            demo.error("Invalid visibility_policy");
        }
        if (!all_streams().some((s) => s.stream_id === stream_id)) {
            demo.error("Invalid channel ID");
        }
        // maybe_rename_general_chat_to_empty_topic
        const topic_name = topic === demo.state.realm_empty_topic_display_name ? "" : topic;
        const user_topics = demo.state.user_topics;
        const index = user_topics.findIndex(
            (t) => t.stream_id === stream_id && t.topic_name.toLowerCase() === topic_name.toLowerCase(),
        );
        const current = index === -1 ? 0 : user_topics[index].visibility_policy;
        if (current === visibility_policy) {
            return {};
        }
        const last_updated = demo.now();
        if (index !== -1) {
            user_topics.splice(index, 1);
        }
        if (visibility_policy !== 0) {
            user_topics.push({stream_id, topic_name, visibility_policy, last_updated});
        }
        demo.send_event({type: "user_topic", stream_id, topic_name, last_updated, visibility_policy});
        return {};
    });

    // ---------- Muted users ----------

    function send_muted_users() {
        demo.send_event({
            type: "muted_users",
            muted_users: demo.state.muted_users.map((m) => ({...m})),
        });
    }

    function access_user(user_id) {
        const user =
            demo.find_user(user_id) ??
            demo.state.cross_realm_bots.find((bot) => bot.user_id === user_id);
        if (!user) {
            demo.error("No such user");
        }
        return user;
    }

    demo.route("POST", "/json/users/me/muted_users/{muted_user_id}", (params) => {
        const muted_user_id = Number(params.muted_user_id);
        if (muted_user_id === demo.state.user_id) {
            demo.error("Cannot mute self");
        }
        access_user(muted_user_id);
        if (demo.state.muted_users.some((m) => m.id === muted_user_id)) {
            demo.error("User already muted");
        }
        demo.state.muted_users.push({id: muted_user_id, timestamp: demo.now()});
        send_muted_users();
        return {};
    });

    demo.route("DELETE", "/json/users/me/muted_users/{muted_user_id}", (params) => {
        const muted_user_id = Number(params.muted_user_id);
        access_user(muted_user_id);
        const index = demo.state.muted_users.findIndex((m) => m.id === muted_user_id);
        if (index === -1) {
            demo.error("User is not muted");
        }
        demo.state.muted_users.splice(index, 1);
        send_muted_users();
        return {};
    });

    // ---------- User status ----------

    function emoji_type_for(emoji_code) {
        if (emoji_code in (demo.state.realm_emoji ?? {})) {
            return "realm_emoji";
        }
        if (emoji_code === "zulip") {
            return "zulip_extra_emoji";
        }
        return "unicode_emoji";
    }

    demo.route("POST", "/json/users/me/status", (params) => {
        const away = demo.param.has(params, "away") ? demo.param.bool(params, "away") : undefined;
        let status_text = demo.param.str(params, "status_text");
        let emoji_name = demo.param.str(params, "emoji_name");
        let emoji_code = demo.param.str(params, "emoji_code");
        let reaction_type = demo.param.str(params, "reaction_type");

        // check_update_user_status
        if (status_text !== undefined) {
            status_text = status_text.trim();
            if (status_text.length > 60) {
                demo.error("status_text is too long (limit: 60 characters)");
            }
        }
        if (away === undefined && status_text === undefined && emoji_name === undefined) {
            demo.error("Client did not pass any new values.");
        }
        if (emoji_name === "") {
            emoji_code = "";
            reaction_type = "unicode_emoji";
        } else if (emoji_name !== undefined) {
            if (emoji_code === undefined) {
                demo.error(`Emoji '${emoji_name}' does not exist`);
            }
            reaction_type ??= emoji_type_for(emoji_code);
        } else if (reaction_type || emoji_code) {
            demo.error(
                "Client must pass emoji_name if they pass either emoji_code or reaction_type.",
            );
        }

        // do_update_user_status
        const user_id = demo.state.user_id;
        if (away !== undefined && demo.state.user_settings.presence_enabled !== !away) {
            change_user_setting("presence_enabled", !away);
        }
        const event = {type: "user_status", user_id};
        if (away !== undefined) {
            event.away = away;
        }
        if (status_text !== undefined) {
            event.status_text = status_text;
        }
        if (emoji_name !== undefined) {
            event.emoji_name = emoji_name;
            event.emoji_code = emoji_code;
            event.reaction_type = reaction_type;
        }

        // apply_event for user_status
        const key = String(user_id);
        const status = demo.state.user_status[key] ?? {};
        if (away !== undefined) {
            if (away) {
                status.away = true;
            } else {
                delete status.away;
            }
        }
        const set_or_clear = (field, value) => {
            if (value === "") {
                delete status[field];
            } else {
                status[field] = value;
            }
        };
        if (status_text !== undefined) {
            set_or_clear("status_text", status_text);
        }
        if (emoji_name !== undefined) {
            set_or_clear("emoji_name", emoji_name);
            set_or_clear("emoji_code", emoji_code);
            if (reaction_type === "unicode_emoji" && emoji_name === "") {
                delete status.reaction_type;
            } else {
                status.reaction_type = reaction_type;
            }
        }
        if (Object.keys(status).length === 0) {
            delete demo.state.user_status[key];
        } else {
            demo.state.user_status[key] = status;
        }
        demo.send_event(event);
        return {};
    });

    // ---------- Onboarding steps ----------

    const ONBOARDING_STEP_NAMES = new Set([
        "visibility_policy_banner",
        "intro_inbox_view_modal",
        "intro_recent_view_modal",
        "first_stream_created_banner",
        "jump_to_conversation_banner",
        "non_interleaved_view_messages_fading",
        "interleaved_view_messages_fading",
        "intro_resolve_topic",
        "navigation_tour_video",
        "intro_go_to_conversation_tooltip",
        "narrow_to_dm_with_welcome_bot_new_user",
    ]);

    demo.route("POST", "/json/users/me/onboarding_steps", (params) => {
        const onboarding_step = demo.param.str(params, "onboarding_step");
        if (!ONBOARDING_STEP_NAMES.has(onboarding_step)) {
            demo.error(`Unknown onboarding_step: ${onboarding_step}`);
        }
        demo.state.onboarding_steps = demo.state.onboarding_steps.filter(
            (step) => step.name !== onboarding_step,
        );
        demo.send_event({
            type: "onboarding_steps",
            onboarding_steps: demo.state.onboarding_steps.map((step) => ({...step})),
        });
        return {};
    });
})();

// Organization-wide settings: PATCH /json/realm and its neighbors
// (icon and logos, allowed email domains, defaults for new users,
// data exports, the Welcome Bot test message). Mirrors
// zerver/views/realm*.py, zerver/actions/realm_settings.py and how
// zerver/lib/events.py applies the resulting events.
"use strict";

(function () {
    const demo = window.ZulipDemo;

    const SECONDS_PER_DAY = 24 * 60 * 60;

    demo.init_extra((state, extra) => {
        // What deleting an uploaded icon or logo goes back to.
        extra.organization_defaults = {
            icon_url: state.realm_icon_source === "G" ? state.realm_icon_url : undefined,
            logo_url:
                state.realm_logo_source === "D"
                    ? state.realm_logo_url
                    : `${location.origin}/static/images/logo/zulip-org-logo.svg?version=1`,
        };

        // Older exports, so the table isn't empty. They are more than
        // a week old, so they don't count towards the rate limit.
        const now = Math.floor(Date.now() / 1000);
        extra.realm_exports = [
            {
                id: 1,
                export_time: now - 41 * SECONDS_PER_DAY,
                acting_user_id: 11,
                status: "deleted",
                deleted_timestamp: now - 30 * SECONDS_PER_DAY,
                failed_timestamp: null,
                export_type: "public",
            },
            {
                id: 2,
                export_time: now - 12 * SECONDS_PER_DAY,
                acting_user_id: state.user_id,
                status: "succeeded",
                deleted_timestamp: null,
                failed_timestamp: null,
                export_type: "full_with_consent",
            },
        ];

        // A few people have allowed exporting their private data.
        const consenting = new Set([6, 8, 10, 15]);
        extra.export_consents = {};
        for (const user of state.realm_users) {
            if (!user.is_bot && user.user_id !== state.user_id) {
                extra.export_consents[user.user_id] = consenting.has(user.user_id);
            }
        }
    });

    // The rendered realm description lives in page_params, outside
    // the register state that the core saves; put it back on load.
    // Also finish exports that were still running when the page was
    // closed.
    const original_boot = demo.boot;
    demo.boot = () => {
        original_boot();
        const rendered = demo.extra.realm_rendered_description;
        if (rendered !== undefined) {
            demo.page_params.realm_rendered_description = rendered;
            document.querySelector("#page-params").dataset.params = JSON.stringify(
                demo.page_params,
            );
        }
        for (const row of demo.extra.realm_exports ?? []) {
            if (row.status === "requested") {
                schedule_export_completion(row.id);
            }
        }
    };

    // ---------- Permission and parameter helpers ----------

    function require_admin() {
        if (!demo.current_user().is_admin) {
            demo.error("Must be an organization administrator", "UNAUTHORIZED_PRINCIPAL", 403);
        }
    }

    function require_owner() {
        if (!demo.current_user().is_owner) {
            demo.error("Must be an organization owner", "UNAUTHORIZED_PRINCIPAL", 403);
        }
    }

    // Parses a Json[...] parameter the way typed_endpoint does.
    function json_param(params, name) {
        const raw = params[name];
        if (typeof raw !== "string") {
            return raw;
        }
        try {
            return JSON.parse(raw);
        } catch {
            demo.error(`${name} is not valid JSON`);
        }
        return undefined;
    }

    function bool_param(params, name) {
        const value = json_param(params, name);
        if (typeof value !== "boolean") {
            demo.error(`${name} is not a boolean`);
        }
        return value;
    }

    function int_param(params, name) {
        const value = json_param(params, name);
        if (!Number.isInteger(value)) {
            demo.error(`${name} is not an integer`);
        }
        return value;
    }

    function str_param(params, name, max_length) {
        const value = String(params[name]);
        if (max_length !== undefined && value.length > max_length) {
            demo.error(`${name} is too long (limit: ${max_length} characters)`);
        }
        return value;
    }

    function choice_param(params, name, choices) {
        const value = name in params ? str_param(params, name) : undefined;
        if (!choices.includes(value)) {
            demo.error(`Invalid ${name}`);
        }
        return value;
    }

    function int_choice_param(params, name, choices) {
        const value = int_param(params, name);
        if (!choices.includes(value)) {
            demo.error(`Invalid ${name}`);
        }
        return value;
    }

    // Settings that accept a positive integer or a special string,
    // like parse_message_time_limit_setting.
    function special_int_param(params, name, special_values) {
        const value = json_param(params, name);
        if (typeof value === "string" && value in special_values) {
            return special_values[value];
        }
        if (typeof value === "string" || !Number.isInteger(value) || value <= 0) {
            demo.error(`Bad value for '${name}': ${value}`, "REQUEST_VARIABLE_INVALID");
        }
        return value;
    }

    function language_codes() {
        return new Set((demo.page_params.language_list ?? []).map((language) => language.code));
    }

    function all_streams() {
        return [
            ...demo.state.subscriptions,
            ...(demo.state.unsubscribed ?? []),
            ...(demo.state.never_subscribed ?? []),
        ];
    }

    // ---------- Group-setting helpers (zerver/lib/user_groups.py) ----------

    function find_group(group_id) {
        return demo.state.realm_user_groups.find((group) => group.id === group_id);
    }

    function system_group_id(name) {
        return demo.state.realm_user_groups.find((group) => group.name === name)?.id;
    }

    function is_user_in_group(group_id, user_id, seen = new Set()) {
        if (seen.has(group_id)) {
            return false;
        }
        seen.add(group_id);
        const group = find_group(group_id);
        if (group === undefined) {
            return false;
        }
        return (
            group.members.includes(user_id) ||
            group.direct_subgroup_ids.some((id) => is_user_in_group(id, user_id, seen))
        );
    }

    function is_user_in_setting(value, user_id) {
        if (typeof value === "number") {
            return is_user_in_group(value, user_id);
        }
        return (
            value.direct_members.includes(user_id) ||
            value.direct_subgroups.some((id) => is_user_in_group(id, user_id))
        );
    }

    function is_group_setting_value(value) {
        return (
            Number.isInteger(value) ||
            (typeof value === "object" &&
                value !== null &&
                Array.isArray(value.direct_members) &&
                Array.isArray(value.direct_subgroups) &&
                [...value.direct_members, ...value.direct_subgroups].every(Number.isInteger))
        );
    }

    // parse_group_setting_value: anonymous groups that are really a
    // single named group (or nobody) collapse to that group's id.
    function normalize_group_setting_value(value) {
        if (typeof value === "number") {
            return value;
        }
        if (value.direct_members.length === 0 && value.direct_subgroups.length === 1) {
            return value.direct_subgroups[0];
        }
        if (value.direct_members.length === 0 && value.direct_subgroups.length === 0) {
            return system_group_id("role:nobody");
        }
        return {
            direct_members: [...value.direct_members].sort((a, b) => a - b),
            direct_subgroups: [...value.direct_subgroups].sort((a, b) => a - b),
        };
    }

    function group_setting_values_equal(a, b) {
        if (typeof a === "number" || typeof b === "number") {
            return a === b;
        }
        const same = (x, y) => x.length === y.length && x.every((id) => y.includes(id));
        return (
            same(a.direct_members, b.direct_members) && same(a.direct_subgroups, b.direct_subgroups)
        );
    }

    function check_group_setting_value(setting_name, value) {
        const config = demo.state.server_supported_permission_settings.realm[setting_name];
        if (typeof value === "number") {
            const group = find_group(value);
            if (group === undefined) {
                demo.error("Invalid user group");
            }
            if (group.deactivated) {
                demo.error("You cannot set a deactivated group as the value for the setting.");
            }
            if (config.require_system_group && !group.is_system_group) {
                demo.error(
                    `'${setting_name}' must be a system user group.`,
                    "SYSTEM_GROUP_REQUIRED",
                );
            }
            const refuse = (name) => {
                demo.error(`'${setting_name}' setting cannot be set to '${name}' group.`);
            };
            if (!config.allow_internet_group && group.name === "role:internet") {
                refuse(group.name);
            }
            if (!config.allow_nobody_group && group.name === "role:nobody") {
                refuse(group.name);
            }
            if (!config.allow_everyone_group && group.name === "role:everyone") {
                refuse(group.name);
            }
            if (
                config.allowed_system_groups.length > 0 &&
                !config.allowed_system_groups.includes(group.name)
            ) {
                refuse(group.name);
            }
            return;
        }
        if (config.require_system_group) {
            demo.error(`'${setting_name}' must be a system user group.`, "SYSTEM_GROUP_REQUIRED");
        }
        for (const user_id of value.direct_members) {
            const user = demo.state.realm_users.find((u) => u.user_id === user_id);
            if (user === undefined) {
                demo.error(`Invalid user ID: ${user_id}`);
            }
        }
        for (const group_id of value.direct_subgroups) {
            if (find_group(group_id) === undefined) {
                demo.error(`Invalid user group ID: ${group_id}`);
            }
        }
    }

    // validate_can_manage_all_groups
    function check_can_manage_all_groups(value) {
        const admin_only = ["role:nobody", "role:owners", "role:administrators"].map((name) =>
            system_group_id(name),
        );
        if (typeof value === "number" && admin_only.includes(value)) {
            return;
        }
        const workplace = demo.state.realm_workplace_users_group;
        const subgroups = typeof workplace === "number" ? [workplace] : workplace.direct_subgroups;
        if (subgroups.some((id) => find_group(id)?.is_system_group === false)) {
            demo.error(
                "'can_manage_all_groups' must be restricted to organization administrators when 'workplace_users_group' includes user-defined groups.",
            );
        }
    }

    // ---------- Applying realm events to the register state ----------

    const SYSTEM_GROUPS_ENUM_MAP = {
        "role:owners": 7,
        "role:administrators": 2,
        "role:moderators": 4,
        "role:fullmembers": 3,
        "role:members": 1,
        "role:everyone": 5,
        "role:nobody": 6,
    };
    const WILDCARD_MENTION_POLICY_MAP = {
        "role:everyone": 1,
        "role:members": 2,
        "role:fullmembers": 3,
        "role:moderators": 7,
        "role:administrators": 5,
        "role:nobody": 6,
    };

    // get_corresponding_policy_value_for_group_setting
    function legacy_policy_value(setting_name, value) {
        const group = typeof value === "number" ? find_group(value) : undefined;
        const name = group?.is_system_group ? group.name : undefined;
        if (setting_name === "can_mention_many_users_group") {
            return WILDCARD_MENTION_POLICY_MAP[name] ?? 1;
        }
        const policy = SYSTEM_GROUPS_ENUM_MAP[name];
        if (setting_name === "can_create_web_public_channel_group") {
            return [2, 4, 6, 7].includes(policy) ? policy : 4;
        }
        return [1, 2, 3, 4].includes(policy) ? policy : 1;
    }

    // Mirrors apply_event in zerver/lib/events.py for "realm" events.
    function apply_realm_event(event) {
        const state = demo.state;
        const me = state.user_id;
        if (event.op === "update") {
            state["realm_" + event.property] = event.value;
            if (event.property === "jitsi_server_url") {
                state.jitsi_server_url = event.value ?? state.server_jitsi_server_url;
            }
            if (event.property === "message_edit_history_visibility_policy") {
                state.realm_allow_edit_history = event.value !== "none";
            }
            return;
        }
        if (event.property !== "default") {
            // Icon and logo events.
            for (const [key, value] of Object.entries(event.data)) {
                state["realm_" + key] = value;
            }
            return;
        }
        for (const [key, value] of Object.entries(event.data)) {
            if (key === "rendered_description") {
                // Not part of the register state; see demo.boot above.
                demo.extra.realm_rendered_description = value;
                continue;
            }
            state["realm_" + key] = value;
            if (key === "authentication_methods") {
                state.realm_password_auth_enabled =
                    value.Email.enabled || (value.LDAP?.enabled ?? false);
                state.realm_email_auth_enabled = value.Email.enabled;
            }
            if (key === "can_create_public_channel_group") {
                state.realm_create_public_stream_policy = legacy_policy_value(key, value);
                state.can_create_public_streams = is_user_in_setting(value, me);
            } else if (key === "can_create_private_channel_group") {
                state.realm_create_private_stream_policy = legacy_policy_value(key, value);
                state.can_create_private_streams = is_user_in_setting(value, me);
            } else if (key === "can_create_web_public_channel_group") {
                state.realm_create_web_public_stream_policy = legacy_policy_value(key, value);
                state.can_create_web_public_streams = is_user_in_setting(value, me);
            }
            if (key.startsWith("can_create_") && key.endsWith("_channel_group")) {
                state.can_create_streams = Boolean(
                    state.can_create_private_streams ||
                    state.can_create_public_streams ||
                    state.can_create_web_public_streams,
                );
            }
            if (key === "can_invite_users_group" && "can_invite_others_to_realm" in state) {
                state.can_invite_others_to_realm = is_user_in_setting(value, me);
            }
            if (key === "can_mention_many_users_group") {
                state.realm_wildcard_mention_policy = legacy_policy_value(key, value);
            }
        }
    }

    function send_realm_event(event) {
        const full = {type: "realm", ...event};
        apply_realm_event(full);
        demo.send_event(full);
    }

    // ---------- Rendering helpers ----------

    // The server renders realm descriptions with Markdown; the demo's
    // stand-in covers the common cases.
    function render_description(text) {
        return demo.render_markdown(text);
    }

    // Shrinks big raster images, so uploads fit in localStorage.
    async function image_to_data_url(file, max_px = 512) {
        if (file.type === "image/svg+xml" || file.type === "image/gif") {
            return demo.file_to_data_url(file);
        }
        try {
            const bitmap = await createImageBitmap(file);
            const scale = Math.min(1, max_px / Math.max(bitmap.width, bitmap.height));
            if (scale === 1 && file.size < 200 * 1024) {
                return await demo.file_to_data_url(file);
            }
            const canvas = document.createElement("canvas");
            canvas.width = Math.round(bitmap.width * scale);
            canvas.height = Math.round(bitmap.height * scale);
            canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL("image/png");
        } catch {
            return demo.file_to_data_url(file);
        }
    }

    // ---------- PATCH /json/realm ----------

    const BOOL_PROPERTIES = [
        "allow_message_editing",
        "avatar_changes_disabled",
        "digest_emails_enabled",
        "disallow_disposable_email_addresses",
        "email_changes_disabled",
        "emails_restricted_to_domains",
        "enable_guest_user_dm_warning",
        "enable_guest_user_indicator",
        "enable_read_receipts",
        "enable_spectator_access",
        "inline_image_preview",
        "inline_url_embed_preview",
        "invite_required",
        "message_content_allowed_in_email_notifications",
        "name_changes_disabled",
        "require_e2ee_push_notifications",
        "require_unique_names",
        "send_channel_events_messages",
        "send_welcome_emails",
        "want_advertise_in_communities_directory",
    ];

    const TIME_LIMIT_PROPERTIES = [
        "message_content_delete_limit_seconds",
        "message_content_edit_limit_seconds",
        "move_messages_within_stream_limit_seconds",
        "move_messages_between_streams_limit_seconds",
    ];

    const CHANNEL_PROPERTIES = [
        "moderation_request_channel_id",
        "new_stream_announcements_stream_id",
        "signup_announcements_stream_id",
        "zulip_update_announcements_stream_id",
    ];

    const ORG_TYPES = [0, 10, 20, 30, 35, 40, 50, 60, 70, 80, 90, 100];

    // Parses every parameter first, so the request fails or succeeds
    // as a whole, like the real view.
    function parse_realm_patch(params) {
        const state = demo.state;
        const changes = {};
        const has = (name) => name in params;

        for (const name of BOOL_PROPERTIES) {
            if (has(name)) {
                changes[name] = bool_param(params, name);
            }
        }
        if (has("default_avatar_source")) {
            changes.default_avatar_source = choice_param(params, "default_avatar_source", [
                "G",
                "J",
            ]);
        }
        if (has("default_code_block_language")) {
            changes.default_code_block_language = str_param(params, "default_code_block_language");
        }
        if (has("default_language")) {
            changes.default_language = str_param(params, "default_language");
            if (!language_codes().has(changes.default_language)) {
                demo.error(`Invalid language '${changes.default_language}'`);
            }
        }
        if (has("description")) {
            changes.description = str_param(params, "description", 1000);
        }
        if (has("name")) {
            changes.name = str_param(params, "name", 40);
        }
        if (has("welcome_message_custom_text")) {
            changes.welcome_message_custom_text = str_param(
                params,
                "welcome_message_custom_text",
                8000,
            );
        }
        if (has("digest_weekday")) {
            changes.digest_weekday = int_choice_param(
                params,
                "digest_weekday",
                [0, 1, 2, 3, 4, 5, 6],
            );
        }
        if (has("media_preview_size")) {
            changes.media_preview_size = int_choice_param(
                params,
                "media_preview_size",
                [100, 150, 200],
            );
        }
        if (has("message_edit_history_visibility_policy")) {
            changes.message_edit_history_visibility_policy = choice_param(
                params,
                "message_edit_history_visibility_policy",
                ["all", "moves", "none"],
            );
        }
        if (has("topics_policy")) {
            changes.topics_policy = choice_param(params, "topics_policy", [
                "allow_empty_topic",
                "disable_empty_topic",
            ]);
        }
        if (has("video_chat_provider")) {
            const value = int_param(params, "video_chat_provider");
            const enabled = Object.values(state.realm_available_video_chat_providers).map(
                (provider) => provider.id,
            );
            if (!enabled.includes(value)) {
                demo.error(`Invalid video_chat_provider ${value}`);
            }
            changes.video_chat_provider = value;
        }
        if (has("gif_rating_policy")) {
            const value = int_param(params, "gif_rating_policy");
            if (![0, 1, 2, 3, 4].includes(value)) {
                demo.error(`Invalid gif_rating_policy ${value}`);
            }
            changes.gif_rating_policy = value;
        }
        if (has("waiting_period_threshold")) {
            const value = int_param(params, "waiting_period_threshold");
            if (value < 0) {
                demo.error("waiting_period_threshold is too small");
            }
            require_owner();
            changes.waiting_period_threshold = value;
        }
        if (has("message_retention_days")) {
            require_owner();
            changes.message_retention_days = special_int_param(params, "message_retention_days", {
                unlimited: -1,
            });
        }
        for (const name of TIME_LIMIT_PROPERTIES) {
            if (has(name)) {
                changes[name] = special_int_param(params, name, {unlimited: null});
            }
        }
        if (has("jitsi_server_url")) {
            const value = json_param(params, "jitsi_server_url");
            if (typeof value !== "string") {
                demo.error("jitsi_server_url is not a string");
            }
            if (value === "default") {
                changes.jitsi_server_url = null;
            } else {
                let valid = value.length <= 200;
                try {
                    const url = new URL(value);
                    valid &&= url.protocol === "http:" || url.protocol === "https:";
                } catch {
                    valid = false;
                }
                if (!valid) {
                    demo.error("jitsi_server_url is not an allowed_type");
                }
                changes.jitsi_server_url = value;
            }
        }
        for (const name of CHANNEL_PROPERTIES) {
            if (has(name)) {
                const stream_id = int_param(params, name);
                if (stream_id >= 0) {
                    const stream = all_streams().find((s) => s.stream_id === stream_id);
                    if (stream === undefined) {
                        demo.error("Invalid channel ID");
                    }
                    if (name === "moderation_request_channel_id" && !stream.invite_only) {
                        demo.error("Moderation request channel must be private.");
                    }
                }
                changes[name] = stream_id;
            }
        }
        if (has("org_type")) {
            changes.org_type = int_choice_param(params, "org_type", ORG_TYPES);
        }
        if (has("authentication_methods")) {
            require_owner();
            const methods = json_param(params, "authentication_methods");
            if (typeof methods !== "object" || methods === null || Array.isArray(methods)) {
                demo.error("authentication_methods is not a dict");
            }
            const current = state.realm_authentication_methods;
            for (const [name, enabled] of Object.entries(methods)) {
                if (!(name in current)) {
                    demo.error(
                        `Invalid authentication method: ${name}. Valid methods are: ${JSON.stringify(Object.keys(current).sort()).replaceAll('"', "'").replaceAll(",", ", ")}`,
                    );
                }
                if (enabled && !current[name].enabled && !current[name].available) {
                    demo.error(
                        `Authentication method ${name} is not available on your current plan.`,
                    );
                }
            }
            if (!Object.values(methods).includes(true)) {
                demo.error("At least one authentication method must be enabled.");
            }
            changes.authentication_methods = methods;
        }
        if (
            [
                "invite_required",
                "create_multiuse_invite_group",
                "can_create_groups",
                "can_invite_users_group",
                "can_manage_all_groups",
                "can_manage_billing_group",
                "emails_restricted_to_domains",
                "disallow_disposable_email_addresses",
            ].some((name) => has(name))
        ) {
            require_owner();
        }

        const group_changes = {};
        for (const setting_name of Object.keys(state.server_supported_permission_settings.realm)) {
            if (!has(setting_name)) {
                continue;
            }
            const request = json_param(params, setting_name);
            if (typeof request !== "object" || request === null || !("new" in request)) {
                demo.error(`${setting_name} does not have the expected format`);
            }
            if (
                !is_group_setting_value(request.new) ||
                (request.old !== undefined && !is_group_setting_value(request.old))
            ) {
                demo.error(`${setting_name} does not have the expected format`);
            }
            const new_value = normalize_group_setting_value(request.new);
            const current = state["realm_" + setting_name];
            if (
                request.old !== undefined &&
                !group_setting_values_equal(normalize_group_setting_value(request.old), current)
            ) {
                demo.error(
                    "'old' value does not match the expected value.",
                    "EXPECTATION_MISMATCH",
                );
            }
            if (group_setting_values_equal(current, new_value)) {
                continue;
            }
            check_group_setting_value(setting_name, new_value);
            if (setting_name === "can_manage_all_groups") {
                check_can_manage_all_groups(new_value);
            }
            group_changes[setting_name] = new_value;
        }

        if (has("string_id")) {
            require_owner();
            demo.error("Changing the organization URL is not available in this demo.");
        }
        return {changes, group_changes};
    }

    // The events do_set_realm_property sends; some settings have a
    // historical format.
    function property_event(name, value) {
        switch (name) {
            case "allow_message_editing":
            case "message_content_edit_limit_seconds":
                return {op: "update_dict", property: "default", data: {[name]: value}};
            case "topics_policy":
                return {
                    op: "update_dict",
                    property: "default",
                    data: {
                        topics_policy: value,
                        mandatory_topics: value === "disable_empty_topic",
                    },
                };
            case "description":
                return {
                    op: "update_dict",
                    property: "default",
                    data: {description: value, rendered_description: render_description(value)},
                };
            default:
                return {op: "update", property: name, value};
        }
    }

    demo.route("PATCH", "/json/realm", (params) => {
        require_admin();
        const state = demo.state;
        const {changes, group_changes} = parse_realm_patch(params);
        const data = {};

        for (const [name, value] of Object.entries(changes)) {
            if (name === "authentication_methods" || name === "org_type") {
                continue;
            }
            if (state["realm_" + name] === value) {
                continue;
            }
            send_realm_event(property_event(name, value));
            data[name] =
                typeof value === "string" && !CHANNEL_PROPERTIES.includes(name) ? "updated" : value;
        }

        for (const [name, value] of Object.entries(group_changes)) {
            send_realm_event({op: "update_dict", property: "default", data: {[name]: value}});
            data[name] = value;
        }

        if (changes.authentication_methods !== undefined) {
            const current = state.realm_authentication_methods;
            const changed = Object.entries(changes.authentication_methods).some(
                ([name, enabled]) => current[name].enabled !== enabled,
            );
            if (changed) {
                const updated = structuredClone(current);
                for (const [name, enabled] of Object.entries(changes.authentication_methods)) {
                    updated[name].enabled = enabled;
                }
                send_realm_event({
                    op: "update_dict",
                    property: "default",
                    data: {authentication_methods: updated},
                });
                data.authentication_methods = changes.authentication_methods;
            }
        }

        if (changes.org_type !== undefined) {
            // do_change_realm_org_type always sends an event.
            send_realm_event({op: "update", property: "org_type", value: changes.org_type});
            data.org_type = changes.org_type;
        }
        return data;
    });

    demo.route("POST", "/json/realm/deactivate", () => {
        require_owner();
        demo.error("Deactivating the organization is not available in this demo.");
    });

    // ---------- Welcome Bot test message ----------

    demo.route("POST", "/json/realm/test_welcome_bot_custom_message", (params) => {
        require_admin();
        const text = str_param(params, "welcome_message_custom_text", 8000);
        if (text.length === 0) {
            demo.error("Message must not be empty");
        }
        const state = demo.state;
        const bot = state.cross_realm_bots.find((b) => b.email === "welcome-bot@zulip.com");
        const me = demo.current_user();
        const admins = system_group_id("role:administrators");
        const message_id = demo.next_id(state.max_message_id);
        const content =
            `<p>A note from <span class="user-group-mention silent" data-user-group-id="${admins}">administrators</span>:</p>\n` +
            `<blockquote>\n${render_description(text)}\n</blockquote>`;
        // internal_send_private_message: the message arrives like any
        // other direct message.
        demo.send_event({
            type: "message",
            flags: [],
            message: {
                id: message_id,
                sender_id: bot.user_id,
                content,
                recipient_id: message_id,
                timestamp: demo.now(),
                client: "Internal",
                subject: "",
                topic_links: [],
                is_me_message: false,
                reactions: [],
                submessages: [],
                sender_full_name: bot.full_name,
                sender_email: bot.email,
                sender_realm_str: "zulipinternal",
                display_recipient: [
                    {
                        id: bot.user_id,
                        email: bot.email,
                        full_name: bot.full_name,
                        is_mirror_dummy: false,
                    },
                    {
                        id: me.user_id,
                        email: me.email,
                        full_name: me.full_name,
                        is_mirror_dummy: false,
                    },
                ],
                type: "private",
                avatar_url: bot.avatar_url,
                content_type: "text/html",
            },
        });
        return {message_id};
    });

    // ---------- Icon and logos ----------

    function single_upload(params, what) {
        const files = params.__files ?? [];
        if (files.length !== 1) {
            demo.error(`You must upload exactly one ${what}.`);
        }
        return files[0].file;
    }

    function check_size(file, max_mib) {
        if (max_mib !== undefined && file.size > max_mib * 1024 * 1024) {
            demo.error(`Uploaded file is larger than the allowed limit of ${max_mib} MiB`);
        }
    }

    demo.route("POST", "/json/realm/icon", async (params) => {
        require_admin();
        const file = single_upload(params, "icon");
        check_size(file, demo.state.max_icon_file_size_mib);
        const icon_url = await image_to_data_url(file);
        send_realm_event({
            op: "update_dict",
            property: "icon",
            data: {icon_source: "U", icon_url},
        });
        return {icon_url};
    });

    demo.route("DELETE", "/json/realm/icon", () => {
        require_admin();
        const icon_url =
            demo.extra.organization_defaults?.icon_url ??
            `${location.origin}/static/images/logo/zulip-icon-128x128.png`;
        send_realm_event({
            op: "update_dict",
            property: "icon",
            data: {icon_source: "G", icon_url},
        });
        return {icon_url};
    });

    function logo_event(night, source, url) {
        return night
            ? {
                  op: "update_dict",
                  property: "night_logo",
                  data: {night_logo_url: url, night_logo_source: source},
              }
            : {op: "update_dict", property: "logo", data: {logo_url: url, logo_source: source}};
    }

    demo.route("POST", "/json/realm/logo", async (params) => {
        require_admin();
        if (!("night" in params)) {
            demo.error("Missing 'night' argument", "REQUEST_VARIABLE_MISSING");
        }
        const night = bool_param(params, "night");
        const file = single_upload(params, "logo");
        check_size(file, demo.state.max_logo_file_size_mib);
        const url = await image_to_data_url(file, 800);
        send_realm_event(logo_event(night, "U", url));
        return {};
    });

    demo.route("DELETE", "/json/realm/logo", (params) => {
        require_admin();
        if (!("night" in params)) {
            demo.error("Missing 'night' argument", "REQUEST_VARIABLE_MISSING");
        }
        const night = bool_param(params, "night");
        const url =
            demo.extra.organization_defaults?.logo_url ??
            `${location.origin}/static/images/logo/zulip-org-logo.svg?version=1`;
        send_realm_event(logo_event(night, "D", url));
        return {};
    });

    // "Preview organization profile" opens the server's login page,
    // which the static site doesn't have; show a stand-in with the
    // same organization details instead.
    const open_window = window.open.bind(window);
    window.open = (url, ...args) => {
        if (typeof url !== "string" || !url.startsWith("/login/?preview=true")) {
            return open_window(url, ...args);
        }
        const state = demo.state;
        const name = document.createElement("h1");
        name.textContent = state.realm_name;
        const icon = document.createElement("img");
        icon.src = state.realm_icon_url;
        icon.alt = "";
        const html =
            "<!doctype html><meta charset=utf-8><title>Organization profile preview</title>" +
            "<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;" +
            "padding:0 16px;color:#333}img{width:80px;height:80px;border-radius:8px}" +
            "h1{margin:16px 0 8px}.note{color:#777;font-size:14px;margin-top:32px}</style>" +
            icon.outerHTML +
            name.outerHTML +
            `<div>${render_description(state.realm_description)}</div>` +
            "<p class=note>This is how your organization appears on its login page.</p>";
        const blob_url = URL.createObjectURL(new Blob([html], {type: "text/html"}));
        setTimeout(() => {
            URL.revokeObjectURL(blob_url);
        }, 60_000);
        return open_window(blob_url, ...args);
    };

    // ---------- Allowed email domains ----------

    function validate_domain(domain) {
        if (domain.length === 0) {
            return "Domain can't be empty.";
        }
        if (!domain.includes(".")) {
            return "Domain must have at least one dot (.)";
        }
        if (domain.length > 255) {
            return "Domain is too long";
        }
        if (domain.startsWith(".") || domain.endsWith(".")) {
            return "Domain cannot start or end with a dot (.)";
        }
        for (const part of domain.split(".")) {
            if (!part) {
                return "Consecutive '.' are not allowed.";
            }
            if (part.startsWith("-") || part.endsWith("-")) {
                return "Subdomains cannot start or end with a '-'.";
            }
            if (!/^[\da-z-]*$/.test(part)) {
                return "Domain can only have letters, numbers, '.' and '-'s.";
            }
        }
        return undefined;
    }

    function find_realm_domain(domain) {
        const realm_domain = demo.state.realm_domains.find((d) => d.domain === domain);
        if (realm_domain === undefined) {
            demo.error(`No entry found for domain ${domain}.`);
        }
        return realm_domain;
    }

    demo.route("GET", "/json/realm/domains", () => ({domains: demo.state.realm_domains}));

    demo.route("POST", "/json/realm/domains", (params) => {
        require_owner();
        const allow_subdomains = bool_param(params, "allow_subdomains");
        const domain = str_param(params, "domain").trim().toLowerCase();
        const problem = validate_domain(domain);
        if (problem !== undefined) {
            demo.error(`Invalid domain: ${problem}`);
        }
        if (demo.state.realm_domains.some((d) => d.domain === domain)) {
            demo.error(`The domain ${domain} is already a part of your organization.`);
        }
        const realm_domain = {domain, allow_subdomains};
        demo.state.realm_domains.push(realm_domain);
        demo.send_event({type: "realm_domains", op: "add", realm_domain: {...realm_domain}});
        return {new_domain: [demo.next_id(), domain]};
    });

    demo.route("PATCH", "/json/realm/domains/{domain}", (params) => {
        require_owner();
        const allow_subdomains = bool_param(params, "allow_subdomains");
        const realm_domain = find_realm_domain(params.domain);
        realm_domain.allow_subdomains = allow_subdomains;
        demo.send_event({type: "realm_domains", op: "change", realm_domain: {...realm_domain}});
        return {};
    });

    demo.route("DELETE", "/json/realm/domains/{domain}", (params) => {
        require_owner();
        const realm_domain = find_realm_domain(params.domain);
        const state = demo.state;
        state.realm_domains = state.realm_domains.filter((d) => d !== realm_domain);
        // With no domains left, the restriction does nothing, so the
        // server turns it off.
        if (state.realm_domains.length === 0 && state.realm_emails_restricted_to_domains) {
            send_realm_event({
                op: "update",
                property: "emails_restricted_to_domains",
                value: false,
            });
        }
        demo.send_event({type: "realm_domains", op: "remove", domain: realm_domain.domain});
        return {};
    });

    // ---------- Default settings for new users ----------

    const BOOL = "bool";
    const INT = "int";
    const USER_DEFAULT_TYPES = {
        automatically_follow_topics_policy: [INT, [1, 2, 3, 4]],
        automatically_follow_topics_where_mentioned: [BOOL],
        automatically_unmute_topics_in_muted_streams_policy: [INT, [1, 2, 3, 4]],
        color_scheme: [INT, [1, 2, 3]],
        demote_inactive_streams: [INT, [1, 2, 3]],
        desktop_icon_count_display: [INT, [1, 2, 3, 4]],
        display_emoji_reaction_users: [BOOL],
        email_address_visibility: [INT, [1, 2, 3, 4, 5]],
        email_notifications_batching_period_seconds: [INT],
        emojiset: ["emojiset"],
        enable_desktop_notifications: [BOOL],
        enable_digest_emails: [BOOL],
        enable_drafts_synchronization: [BOOL],
        enable_followed_topic_audible_notifications: [BOOL],
        enable_followed_topic_desktop_notifications: [BOOL],
        enable_followed_topic_email_notifications: [BOOL],
        enable_followed_topic_push_notifications: [BOOL],
        enable_followed_topic_wildcard_mentions_notify: [BOOL],
        enable_offline_email_notifications: [BOOL],
        enable_offline_push_notifications: [BOOL],
        enable_online_push_notifications: [BOOL],
        enable_sounds: [BOOL],
        enable_stream_audible_notifications: [BOOL],
        enable_stream_desktop_notifications: [BOOL],
        enable_stream_email_notifications: [BOOL],
        enable_stream_push_notifications: [BOOL],
        enter_sends: [BOOL],
        fluid_layout_width: [BOOL],
        hide_ai_features: [BOOL],
        high_contrast_mode: [BOOL],
        left_side_userlist: [BOOL],
        message_content_in_email_notifications: [BOOL],
        notification_sound: ["notification_sound"],
        pm_content_in_desktop_notifications: [BOOL],
        presence_enabled: [BOOL],
        realm_name_in_email_notifications_policy: [INT, [1, 2, 3]],
        receives_typing_notifications: [BOOL],
        resolved_topic_notice_auto_read_policy: ["choice", ["always", "except_followed", "never"]],
        send_private_typing_notifications: [BOOL],
        send_read_receipts: [BOOL],
        send_stream_typing_notifications: [BOOL],
        starred_message_counts: [BOOL],
        translate_emoticons: [BOOL],
        twenty_four_hour_time: [BOOL],
        user_list_style: [INT, [1, 2, 3]],
        web_animate_image_previews: ["choice", ["always", "on_hover", "never"]],
        web_channel_default_view: [INT, [1, 2, 3, 4]],
        web_escape_navigates_to_home_view: [BOOL],
        web_font_size_px: [INT],
        web_home_view: ["choice", ["recent", "inbox", "all_messages"]],
        web_inbox_show_channel_folders: [BOOL],
        web_left_sidebar_show_channel_folders: [BOOL],
        web_left_sidebar_topics_order: [INT, [1, 2]],
        web_left_sidebar_unreads_count_summary: [BOOL],
        web_line_height_percent: [INT],
        web_mark_read_on_scroll_policy: [INT, [1, 2, 3]],
        web_navigate_to_sent_message: [BOOL],
        web_right_click_opens_message_actions_menu: [BOOL],
        web_stream_unreads_count_display_policy: [INT, [1, 2, 3]],
        web_suggest_update_timezone: [BOOL],
        wildcard_mentions_notify: [BOOL],
    };

    demo.route("PATCH", "/json/realm/user_settings_defaults", (params) => {
        require_admin();
        const defaults = demo.state.realm_user_settings_defaults;
        const changes = {};
        const ignored = [];
        for (const name of Object.keys(params)) {
            if (name.startsWith("__")) {
                continue;
            }
            const spec = USER_DEFAULT_TYPES[name];
            if (spec === undefined) {
                ignored.push(name);
                continue;
            }
            const [kind, choices] = spec;
            let value;
            if (kind === BOOL) {
                value = bool_param(params, name);
            } else if (kind === INT) {
                value = choices ? int_choice_param(params, name, choices) : int_param(params, name);
            } else if (kind === "choice") {
                value = choice_param(params, name, choices);
            } else if (kind === "emojiset") {
                value = choice_param(
                    params,
                    name,
                    defaults.emojiset_choices.map((choice) => choice.key),
                );
            } else {
                value = str_param(params, name);
                if (value !== "none" && !defaults.available_notification_sounds.includes(value)) {
                    demo.error(`Invalid notification sound '${value}'`);
                }
            }
            changes[name] = value;
        }
        const batching = changes.email_notifications_batching_period_seconds;
        if (batching !== undefined && (batching <= 0 || batching > 7 * SECONDS_PER_DAY)) {
            demo.error(`Invalid email batching period: ${batching} seconds`);
        }
        for (const [name, value] of Object.entries(changes)) {
            if (defaults[name] !== value) {
                defaults[name] = value;
                demo.send_event({
                    type: "realm_user_settings_defaults",
                    op: "update",
                    property: name,
                    value,
                });
            }
        }
        return ignored.length > 0 ? {ignored_parameters_unsupported: ignored} : {};
    });

    // ---------- Data exports ----------

    const EXPORT_SECONDS = 6;

    // A small file in place of the export tarball.
    const EXPORT_URL =
        "data:text/plain;charset=utf-8," +
        encodeURIComponent(
            "This is a demo. A real Zulip server would give you a .tar.gz file " +
                "with your organization's data here.\n",
        );

    function serialize_export(row) {
        return {
            id: row.id,
            export_time: row.export_time,
            acting_user_id: row.acting_user_id,
            export_url: row.status === "succeeded" ? EXPORT_URL : null,
            deleted_timestamp: row.deleted_timestamp,
            failed_timestamp: row.failed_timestamp,
            pending: row.status === "requested",
            export_from_prior_server: false,
            export_type: row.export_type,
        };
    }

    function serialized_exports() {
        return [...demo.extra.realm_exports].sort((a, b) => a.id - b.id).map(serialize_export);
    }

    function notify_realm_export() {
        demo.send_event({type: "realm_export", exports: serialized_exports()});
    }

    function finish_export(export_id) {
        const row = demo.extra.realm_exports.find((r) => r.id === export_id);
        if (row?.status !== "requested") {
            return;
        }
        row.status = "succeeded";
        notify_realm_export();
        demo.save();
    }

    function schedule_export_completion(export_id) {
        const row = demo.extra.realm_exports.find((r) => r.id === export_id);
        const wait_ms = Math.max(0, (row.export_time + EXPORT_SECONDS) * 1000 - Date.now());
        setTimeout(() => {
            finish_export(export_id);
        }, wait_ms);
    }

    demo.route("GET", "/json/export/realm", () => {
        require_admin();
        return {exports: serialized_exports()};
    });

    demo.route("POST", "/json/export/realm", (params) => {
        require_admin();
        const export_type =
            "export_type" in params
                ? choice_param(params, "export_type", [
                      "public",
                      "full_with_consent",
                      "full_without_consent",
                  ])
                : "public";
        if (export_type === "full_without_consent") {
            if (!demo.state.realm_owner_full_content_access) {
                demo.error(
                    "Exports of all public and private data are not enabled for this organization.",
                );
            }
            require_owner();
        }
        const week_ago = demo.now() - 7 * SECONDS_PER_DAY;
        const recent = demo.extra.realm_exports.filter((row) => row.export_time >= week_ago);
        if (recent.length >= 5) {
            demo.error("Exceeded rate limit.");
        }
        const row = {
            id: Math.max(0, ...demo.extra.realm_exports.map((r) => r.id)) + 1,
            export_time: demo.now(),
            acting_user_id: demo.state.user_id,
            status: "requested",
            deleted_timestamp: null,
            failed_timestamp: null,
            export_type,
        };
        demo.extra.realm_exports.push(row);
        notify_realm_export();
        schedule_export_completion(row.id);
        return {id: row.id};
    });

    demo.route("DELETE", "/json/export/realm/{export_id}", (params) => {
        require_admin();
        const export_id = Number.parseInt(params.export_id, 10);
        const row = demo.extra.realm_exports.find((r) => r.id === export_id);
        if (row === undefined) {
            demo.error("Invalid data export ID");
        }
        if (row.status === "deleted") {
            demo.error("Export already deleted");
        }
        if (row.status === "failed") {
            demo.error("Export failed, nothing to delete");
        }
        if (row.status === "requested") {
            demo.error("Export still in progress");
        }
        row.status = "deleted";
        row.deleted_timestamp = demo.now();
        notify_realm_export();
        return {};
    });

    demo.route("GET", "/json/export/realm/consents", () => {
        require_admin();
        const state = demo.state;
        const consents = demo.extra.export_consents ?? {};
        const default_visibility = state.realm_user_settings_defaults.email_address_visibility;
        const export_consents = state.realm_users
            .filter((user) => !user.is_bot && user.is_active !== false)
            .map((user) =>
                user.user_id === state.user_id
                    ? {
                          user_id: user.user_id,
                          consented: state.user_settings.allow_private_data_export,
                          email_address_visibility: state.user_settings.email_address_visibility,
                      }
                    : {
                          user_id: user.user_id,
                          consented: consents[user.user_id] ?? false,
                          email_address_visibility: default_visibility,
                      },
            );
        return {export_consents};
    });
})();

// Organization content lists: custom emoji, linkifiers, code
// playgrounds, custom profile fields, default channels and channel
// folders. Each handler mirrors the server's view and action
// functions: the same validation errors, the same events and the
// same changes to the register state as apply_event.
"use strict";

(function () {
    const demo = window.ZulipDemo;

    // ---------- Seed data ----------

    // Small badge-style emoji, drawn inline so they need no files.
    function emoji_svg(body) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${body}</svg>`;
        return "data:image/svg+xml," + encodeURIComponent(svg);
    }

    function badge(text, fill, size = 22) {
        return emoji_svg(
            `<rect x="2" y="12" width="60" height="40" rx="10" fill="${fill}"/>` +
                `<text x="32" y="${32 + size * 0.36}" font-family="Arial, sans-serif" ` +
                `font-weight="700" font-size="${size}" fill="#fff" text-anchor="middle">${text}</text>`,
        );
    }

    const SEED_EMOJI = [
        ["lgtm", badge("LGTM", "#2e8540", 19), 11],
        ["wip", badge("WIP", "#e07b00"), 10],
        ["ship_it", badge("SHIP", "#1f6feb", 20), 9],
        [
            "merged",
            emoji_svg(
                '<circle cx="32" cy="32" r="28" fill="#8250df"/>' +
                    '<path d="M19 33l9 9 18-20" fill="none" stroke="#fff" stroke-width="7" ' +
                    'stroke-linecap="round" stroke-linejoin="round"/>',
            ),
            8,
        ],
        [
            "blocked",
            emoji_svg(
                '<polygon points="20,4 44,4 60,20 60,44 44,60 20,60 4,44 4,20" fill="#d1242f"/>' +
                    '<rect x="16" y="27" width="32" height="10" rx="3" fill="#fff"/>',
            ),
            12,
        ],
        ["ack", badge("ACK", "#0e7c86"), 6],
        [
            "coffee_break",
            emoji_svg(
                '<path d="M12 24h34v16a14 14 0 0 1-14 14h-6a14 14 0 0 1-14-14z" fill="#7a4a2a"/>' +
                    '<path d="M46 28h4a8 8 0 0 1 0 16h-4" fill="none" stroke="#7a4a2a" stroke-width="5"/>' +
                    '<path d="M22 8c-4 5 4 7 0 12M32 8c-4 5 4 7 0 12" fill="none" stroke="#999" ' +
                    'stroke-width="3" stroke-linecap="round"/>',
            ),
            14,
        ],
        [
            "zulip_heart",
            emoji_svg(
                '<path d="M32 56S6 40 6 22a13 13 0 0 1 26-4 13 13 0 0 1 26 4c0 18-26 34-26 34z" ' +
                    'fill="#6492fe"/>',
            ),
            7,
        ],
    ];

    const SEED_PLAYGROUNDS = [
        {
            name: "Rust playground",
            pygments_language: "Rust",
            url_template: "https://play.rust-lang.org/?edition=2021&code={code}",
        },
        {
            name: "Python Tutor",
            pygments_language: "Python",
            url_template: "https://pythontutor.com/visualize.html#code={code}",
        },
    ];

    demo.init_extra((state) => {
        let emoji_id = Math.max(0, ...Object.keys(state.realm_emoji).map(Number));
        for (const [name, source_url, author_id] of SEED_EMOJI) {
            emoji_id += 1;
            state.realm_emoji[String(emoji_id)] = {
                id: String(emoji_id),
                name,
                source_url,
                deactivated: false,
                author_id,
                still_url: null,
            };
        }

        let playground_id = Math.max(0, ...state.realm_playgrounds.map((p) => p.id));
        for (const playground of SEED_PLAYGROUNDS) {
            playground_id += 1;
            state.realm_playgrounds.push({id: playground_id, ...playground});
        }

        // An empty folder, so archiving can be tried right away.
        const folder_id = Math.max(0, ...state.channel_folders.map((f) => f.id)) + 1;
        state.channel_folders.push({
            id: folder_id,
            name: "Community",
            description: "Social channels and events",
            rendered_description: "<p>Social channels and events</p>",
            order: folder_id,
            creator_id: state.user_id,
            date_created: demo.now() - 86_400 * 30,
            is_archived: false,
        });
    });

    function require_admin() {
        const user = demo.current_user();
        if (!user.is_admin && !user.is_owner) {
            demo.error("Must be an organization administrator");
        }
    }

    // Django's ValidationError as ValidationFailureError returns it:
    // the first message, plus every message keyed by field.
    function validation_failure(errors) {
        const first = Object.values(errors)[0][0];
        demo.error(first, "BAD_REQUEST", 400, {errors});
    }

    // ---------- Custom emoji ----------

    function check_valid_emoji_name(name) {
        if (!name) {
            demo.error("Emoji name is missing");
        }
        if (/^[\d_a-z-]+$/.test(name) && !/[_-]$/.test(name)) {
            return;
        }
        if (/^[\d_a-z-]+$/.test(name)) {
            demo.error("Emoji names must end with either a letter or digit.");
        }
        demo.error(
            "Emoji names must contain only lowercase English letters, digits, spaces, dashes, and underscores.",
        );
    }

    function active_emoji(name) {
        return Object.values(demo.state.realm_emoji).find(
            (emoji) => emoji.name === name && !emoji.deactivated,
        );
    }

    const EMOJI_TYPES = new Set([
        "image/avif",
        "image/gif",
        "image/jpeg",
        "image/png",
        "image/webp",
    ]);
    const MAX_EMOJI_FILE_SIZE_MIB = 5;

    demo.route("GET", "/json/realm/emoji", () => ({emoji: demo.state.realm_emoji}));

    demo.route("POST", "/json/realm/emoji/{emoji_name}", async (params) => {
        const name = params.emoji_name.trim().replaceAll(" ", "_");
        check_valid_emoji_name(name);
        if (active_emoji(name)) {
            demo.error("A custom emoji with this name already exists.");
        }
        const files = params.__files ?? [];
        if (files.length !== 1) {
            demo.error("You must upload exactly one file.");
        }
        const file = files[0].file;
        if (file.size > MAX_EMOJI_FILE_SIZE_MIB * 1024 * 1024) {
            demo.error(
                `Uploaded file is larger than the allowed limit of ${MAX_EMOJI_FILE_SIZE_MIB} MiB`,
            );
        }
        if (!EMOJI_TYPES.has(file.type.split(";")[0].trim())) {
            demo.error("Invalid image format");
        }
        const id = String(Math.max(0, ...Object.keys(demo.state.realm_emoji).map(Number)) + 1);
        const emoji = {
            id,
            name,
            source_url: await demo.file_to_data_url(file),
            deactivated: false,
            author_id: demo.state.user_id,
            still_url: null,
        };
        demo.state.realm_emoji[id] = emoji;
        demo.send_event({type: "realm_emoji", op: "add", emoji: {...emoji}});
        return {};
    });

    demo.route("DELETE", "/json/realm/emoji/{emoji_name}", (params) => {
        const emoji = active_emoji(params.emoji_name);
        if (!emoji) {
            demo.error(`Emoji '${params.emoji_name}' does not exist`, "BAD_REQUEST", 404);
        }
        // The server keeps deactivated emoji, so old messages still
        // show them.
        emoji.deactivated = true;
        demo.send_event({
            type: "realm_emoji",
            op: "update_one",
            emoji_id: emoji.id,
            data: {deactivated: true},
        });
        return {};
    });

    // ---------- Linkifiers ----------

    // Variable names in an RFC 6570 URL template, or undefined if
    // the template is invalid.
    function url_template_variables(template) {
        const names = [];
        let index = 0;
        while (index < template.length) {
            const char = template[index];
            if (char === "}") {
                return undefined;
            }
            if (char !== "{") {
                index += 1;
                continue;
            }
            const end = template.indexOf("}", index + 1);
            if (end === -1) {
                return undefined;
            }
            let expression = template.slice(index + 1, end);
            if (expression.includes("{")) {
                return undefined;
            }
            if (/^[+#./;?&]/.test(expression)) {
                expression = expression.slice(1);
            }
            for (const varspec of expression.split(",")) {
                const match = /^([\w.%]+)(?::[1-9]\d{0,3}|\*)?$/.exec(varspec);
                if (!match) {
                    return undefined;
                }
                names.push(match[1]);
            }
            index = end + 1;
        }
        return names;
    }

    // Compiles a linkifier pattern; Python-style named groups become
    // JavaScript ones.
    function compile_pattern(pattern) {
        try {
            return new RegExp(pattern.replaceAll("(?P<", "(?<"));
        } catch (error) {
            // "Invalid regular expression: /(a/: Unterminated group"
            return {error: error.message.replace(/^Invalid regular expression: \/.*\/\w*: /s, "")};
        }
    }

    function expand_reverse_template(template, match, group_set) {
        let output = "";
        let index = 0;
        while (index < template.length) {
            if (template.startsWith("{{", index)) {
                output += "{";
                index += 2;
            } else if (template.startsWith("}}", index)) {
                output += "}";
                index += 2;
            } else if (template[index] === "{") {
                const end = template.indexOf("}", index + 1);
                if (end === -1) {
                    throw new Error("Invalid auto-conversion field: missing '}' character.");
                }
                const name = template.slice(index + 1, end);
                if (!name) {
                    throw new Error("Invalid auto-conversion field: empty field name.");
                }
                if (!group_set.has(name)) {
                    throw new Error(
                        `Group '${name}' in auto-conversion field is not present in linkifier pattern.`,
                    );
                }
                output += match.groups?.[name] ?? "";
                index = end + 1;
            } else {
                output += template[index];
                index += 1;
            }
        }
        return output;
    }

    function min_name(set) {
        return [...set].sort()[0];
    }

    // RealmFilter.clean(): returns an error message, or undefined.
    function clean_linkifier(linkifier) {
        const regex = compile_pattern(linkifier.pattern);
        if (regex.error !== undefined) {
            return `Bad regular expression: ${regex.error}`;
        }
        const group_set = new Set(
            [...linkifier.pattern.matchAll(/\(\?P?<([A-Z_a-z]\w*)>/g)].map((m) => m[1]),
        );
        const {example_input, reverse_template} = linkifier;
        if (reverse_template !== null && example_input === null) {
            // A plain JsonableError on the server, not a validation error.
            demo.error("Example text is required when auto-conversion field is set.");
        }
        if (example_input !== null) {
            const match = regex.exec(example_input);
            if (match === null) {
                return "Example input does not match the linkifier pattern.";
            }
            if (reverse_template !== null) {
                let reversed;
                try {
                    reversed = expand_reverse_template(reverse_template, match, group_set);
                } catch (error) {
                    return error.message;
                }
                if (reversed !== example_input) {
                    return "Example text does not match auto-conversion field.";
                }
            }
        }
        const variables = url_template_variables(linkifier.url_template);
        if (variables === undefined) {
            return undefined;
        }
        const template_set = new Set(variables);
        const missing_in_pattern = template_set.difference(group_set);
        if (missing_in_pattern.size > 0) {
            return `Group '${min_name(missing_in_pattern)}' in URL template is not present in linkifier pattern.`;
        }
        const missing_in_url = group_set.difference(template_set);
        if (missing_in_url.size > 0) {
            return `Group '${min_name(missing_in_url)}' in linkifier pattern is not present in URL template.`;
        }
        const alternatives = linkifier.alternative_url_templates;
        if (alternatives.includes(linkifier.url_template)) {
            return "An alternative URL template cannot be the same as the URL template.";
        }
        if (new Set(alternatives).size !== alternatives.length) {
            return "Alternative URL templates must be unique.";
        }
        for (const alternative of alternatives) {
            const alt_variables = url_template_variables(alternative);
            if (alt_variables === undefined) {
                return "Invalid URL template.";
            }
            const alt_set = new Set(alt_variables);
            const alt_missing_in_pattern = alt_set.difference(group_set);
            if (alt_missing_in_pattern.size > 0) {
                return `Group '${min_name(alt_missing_in_pattern)}' in alternative URL template is not present in linkifier pattern.`;
            }
            const missing_in_alt = group_set.difference(alt_set);
            if (missing_in_alt.size > 0) {
                return `Group '${min_name(missing_in_alt)}' in linkifier pattern is not present in alternative URL template.`;
            }
        }
        return undefined;
    }

    // Model.full_clean(): field errors, then clean(), then the
    // unique (realm, pattern) check.
    function full_clean_linkifier(linkifier) {
        const errors = {};
        if (linkifier.pattern === "") {
            errors.pattern = ["This field cannot be blank."];
        }
        if (linkifier.url_template === "") {
            errors.url_template = ["This field cannot be blank."];
        } else if (url_template_variables(linkifier.url_template) === undefined) {
            errors.url_template = ["Invalid URL template."];
        }
        const clean_error = clean_linkifier(linkifier);
        if (clean_error !== undefined) {
            errors.__all__ = [clean_error];
        }
        const duplicate = demo.state.realm_linkifiers.some(
            (other) => other.id !== linkifier.id && other.pattern === linkifier.pattern,
        );
        if (duplicate && errors.pattern === undefined) {
            (errors.__all__ ??= []).push(
                "Realm filter with this Realm and Pattern already exists.",
            );
        }
        if (Object.keys(errors).length > 0) {
            validation_failure(errors);
        }
    }

    function normalize_optional_text(value) {
        if (value === undefined || value === null) {
            return null;
        }
        return value.trim() || null;
    }

    function read_linkifier_params(params, existing) {
        const linkifier = {
            pattern: demo.param.str(params, "pattern", "").trim(),
            url_template: demo.param.str(params, "url_template", "").trim(),
            id: existing?.id,
            example_input: existing?.example_input ?? null,
            reverse_template: existing?.reverse_template ?? null,
            alternative_url_templates: existing?.alternative_url_templates ?? [],
        };
        // A missing parameter leaves the old value; an empty one clears it.
        if (demo.param.has(params, "example_input")) {
            linkifier.example_input = normalize_optional_text(params.example_input);
        }
        if (demo.param.has(params, "reverse_template")) {
            linkifier.reverse_template = normalize_optional_text(params.reverse_template);
        }
        const alternatives = demo.param.json(params, "alternative_url_templates", undefined);
        if (alternatives !== undefined && alternatives !== null) {
            if (!Array.isArray(alternatives) || alternatives.some((t) => typeof t !== "string")) {
                demo.error("alternative_url_templates is not a list");
            }
            linkifier.alternative_url_templates = alternatives;
        }
        return linkifier;
    }

    function notify_linkifiers() {
        demo.send_event({
            type: "realm_linkifiers",
            realm_linkifiers: structuredClone(demo.state.realm_linkifiers),
        });
    }

    function find_linkifier(filter_id) {
        const linkifier = demo.state.realm_linkifiers.find((l) => l.id === Number(filter_id));
        if (!linkifier) {
            demo.error("Linkifier not found.");
        }
        return linkifier;
    }

    demo.route("GET", "/json/realm/linkifiers", () => ({
        linkifiers: demo.state.realm_linkifiers,
    }));

    demo.route("POST", "/json/realm/filters", (params) => {
        require_admin();
        const linkifier = read_linkifier_params(params, undefined);
        full_clean_linkifier(linkifier);
        linkifier.id = demo.next_id();
        // New linkifiers are processed last.
        demo.state.realm_linkifiers.push(linkifier);
        notify_linkifiers();
        return {id: linkifier.id};
    });

    demo.route("PATCH", "/json/realm/filters/{filter_id}", (params) => {
        require_admin();
        const existing = find_linkifier(params.filter_id);
        const linkifier = read_linkifier_params(params, existing);
        full_clean_linkifier(linkifier);
        Object.assign(existing, linkifier);
        notify_linkifiers();
        return {};
    });

    demo.route("DELETE", "/json/realm/filters/{filter_id}", (params) => {
        require_admin();
        const linkifier = find_linkifier(params.filter_id);
        demo.state.realm_linkifiers.splice(demo.state.realm_linkifiers.indexOf(linkifier), 1);
        notify_linkifiers();
        return {};
    });

    demo.route("PATCH", "/json/realm/linkifiers", (params) => {
        require_admin();
        const ordered_ids = demo.param.json(params, "ordered_linkifier_ids", []);
        if (new Set(ordered_ids).size < ordered_ids.length) {
            demo.error("The ordered list must not contain duplicated linkifiers");
        }
        const current_ids = new Set(demo.state.realm_linkifiers.map((l) => l.id));
        if (
            current_ids.size !== ordered_ids.length ||
            !ordered_ids.every((id) => current_ids.has(id))
        ) {
            demo.error("The ordered list must enumerate all existing linkifiers exactly once");
        }
        if (ordered_ids.length === 0) {
            return {};
        }
        demo.state.realm_linkifiers = ordered_ids.map((id) =>
            demo.state.realm_linkifiers.find((l) => l.id === id),
        );
        notify_linkifiers();
        return {};
    });

    // ---------- Code playgrounds ----------

    const PLAYGROUND_LANGUAGE_REGEX = /^[\w#+./-]+$/;
    const RESTRICTED_LANGUAGES = new Set(["latex", "math", "quote", "spoiler"]);

    function notify_playgrounds() {
        demo.send_event({
            type: "realm_playgrounds",
            realm_playgrounds: structuredClone(demo.state.realm_playgrounds),
        });
    }

    demo.route("POST", "/json/realm/playgrounds", (params) => {
        require_admin();
        const raw_language = demo.param.str(params, "pygments_language", "");
        if (raw_language.length > 40) {
            demo.error("pygments_language is too long (limit: 40 characters)");
        }
        if (!PLAYGROUND_LANGUAGE_REGEX.test(raw_language)) {
            for (const char of raw_language) {
                if (!PLAYGROUND_LANGUAGE_REGEX.test(char)) {
                    demo.error(`Invalid character in language: ${char}`);
                }
            }
        }
        if (RESTRICTED_LANGUAGES.has(raw_language)) {
            demo.error(`Language '${raw_language}' is not allowed.`);
        }
        const playground = {
            name: demo.param.str(params, "name", "").trim(),
            pygments_language: raw_language.trim(),
            url_template: demo.param.str(params, "url_template", "").trim(),
        };

        const errors = {};
        if (playground.url_template === "") {
            errors.url_template = ["This field cannot be blank."];
        } else if (url_template_variables(playground.url_template) === undefined) {
            errors.url_template = ["Invalid URL template."];
        }
        if (playground.name === "") {
            errors.name = ["This field cannot be blank."];
        }
        if (playground.pygments_language === "") {
            errors.pygments_language = ["This field cannot be blank."];
        }
        const variables = url_template_variables(playground.url_template);
        if (variables !== undefined && playground.url_template !== "") {
            if (!variables.includes("code")) {
                errors.__all__ = ['Missing the required variable "code" in the URL template'];
            } else if (new Set(variables).size !== 1) {
                errors.__all__ = ['"code" should be the only variable present in the URL template'];
            }
        }
        const duplicate = demo.state.realm_playgrounds.some(
            (other) =>
                other.name === playground.name &&
                other.pygments_language === playground.pygments_language,
        );
        if (duplicate) {
            (errors.__all__ ??= []).push(
                "Realm playground with this Realm, Pygments language and Name already exists.",
            );
        }
        if (Object.keys(errors).length > 0) {
            validation_failure(errors);
        }

        const id = demo.next_id();
        demo.state.realm_playgrounds.push({id, ...playground});
        notify_playgrounds();
        return {id};
    });

    demo.route("DELETE", "/json/realm/playgrounds/{playground_id}", (params) => {
        require_admin();
        const playgrounds = demo.state.realm_playgrounds;
        const playground = playgrounds.find((p) => p.id === Number(params.playground_id));
        if (!playground) {
            demo.error("Invalid playground");
        }
        // The default language for code blocks loses its playground
        // too, so the server clears that setting.
        if (demo.state.realm_default_code_block_language === playground.pygments_language) {
            demo.state.realm_default_code_block_language = "";
            demo.send_event({
                type: "realm",
                op: "update",
                property: "default_code_block_language",
                value: "",
            });
        }
        playgrounds.splice(playgrounds.indexOf(playground), 1);
        notify_playgrounds();
        return {};
    });

    // ---------- Custom profile fields ----------

    const FIELD_TYPE = {
        SHORT_TEXT: 1,
        PARAGRAPH: 2,
        DROPDOWN: 3,
        DATE: 4,
        URL: 5,
        USER: 6,
        EXTERNAL_ACCOUNT: 7,
        PRONOUNS: 8,
    };
    const NAME_MAX_LENGTH = 40;
    const HINT_MAX_LENGTH = 80;
    const MAX_DISPLAY_IN_PROFILE_SUMMARY_FIELDS = 2;

    function profile_fields() {
        return demo.state.custom_profile_fields;
    }

    function parse_field_data(field) {
        return field.field_data === "" ? {} : JSON.parse(field.field_data);
    }

    function is_default_external_field(field_type, field_data) {
        return field_type === FIELD_TYPE.EXTERNAL_ACCOUNT && field_data.subtype !== "custom";
    }

    function is_string(value) {
        return typeof value === "string";
    }

    function validate_choices(field_data) {
        if (Object.keys(field_data).length < 1) {
            demo.error("Field must have at least one choice.");
        }
        const texts = new Set();
        for (const [key, value] of Object.entries(field_data)) {
            if (!key.trim()) {
                demo.error("'value' cannot be blank.");
            }
            for (const name of ["text", "order"]) {
                if (!is_string(value?.[name])) {
                    demo.error(`field_data["${name}"] is not a string`);
                }
                if (!value[name].trim()) {
                    demo.error(`field_data["${name}"] cannot be blank.`);
                }
            }
            texts.add(value.text);
        }
        if (texts.size !== Object.keys(field_data).length) {
            demo.error("Field must not have duplicate choices.");
        }
    }

    function validate_external_account(field_data) {
        if (!is_string(field_data.subtype) || !field_data.subtype.trim()) {
            demo.error('field_data["subtype"] cannot be blank.');
        }
        const url_pattern = field_data.url_pattern;
        if (url_pattern !== undefined && url_pattern !== "") {
            if (url_pattern.split("%(username)s").length !== 2) {
                demo.error("URL pattern must contain '%(username)s'.");
            }
            try {
                new URL(url_pattern.replace("%(username)s", "username"));
            } catch {
                demo.error('field_data["url_pattern"] is not a URL');
            }
        }
        const subtype = field_data.subtype;
        if (!(subtype in demo.state.realm_default_external_accounts) && subtype !== "custom") {
            demo.error("Invalid external account type");
        }
    }

    function validate_profile_field(field) {
        const field_data = field.field_data_object;
        if (field.type === FIELD_TYPE.DROPDOWN) {
            validate_choices(field_data);
        } else if (field.type === FIELD_TYPE.EXTERNAL_ACCOUNT) {
            validate_external_account(field_data);
        }
        if (!is_default_external_field(field.type, field_data)) {
            if (!field.name.trim()) {
                demo.error("Label cannot be blank.");
            }
            if (field.hint.length > HINT_MAX_LENGTH) {
                demo.error(`hint is too long (limit: ${HINT_MAX_LENGTH} characters)`);
            }
            if (field.name.length > NAME_MAX_LENGTH) {
                demo.error(`name is too long (limit: ${NAME_MAX_LENGTH} characters)`);
            }
        }
        if (!Object.values(FIELD_TYPE).includes(field.type)) {
            demo.error("Invalid field type.");
        }
        if (field.display_in_profile_summary && field.type === FIELD_TYPE.USER) {
            demo.error("Field type not supported for display in profile summary.");
        }
        if (
            field.use_for_user_matching &&
            ![FIELD_TYPE.SHORT_TEXT, FIELD_TYPE.EXTERNAL_ACCOUNT].includes(field.type)
        ) {
            demo.error("Field type not supported for use for user matching.");
        }
    }

    function check_summary_limit(field_id) {
        const count = profile_fields().filter(
            (field) => field.display_in_profile_summary && field.id !== field_id,
        ).length;
        if (count >= MAX_DISPLAY_IN_PROFILE_SUMMARY_FIELDS) {
            demo.error("Only 2 custom profile fields can be displayed in the profile summary.");
        }
    }

    function check_unique_name(name, field_id) {
        if (profile_fields().some((field) => field.name === name && field.id !== field_id)) {
            demo.error("A field with that label already exists.");
        }
    }

    // CustomProfileField.as_dict(): the optional flags appear only
    // when set.
    function set_flag(field, key, value) {
        if (value) {
            field[key] = true;
        } else {
            delete field[key];
        }
    }

    function notify_profile_fields() {
        demo.state.custom_profile_fields.sort((a, b) => a.order - b.order);
        const ids = new Set(profile_fields().map((field) => String(field.id)));
        // Like apply_event: drop user values for deleted fields.
        for (const user of demo.state.realm_users) {
            for (const field_id of Object.keys(user.profile_data ?? {})) {
                if (!ids.has(field_id)) {
                    delete user.profile_data[field_id];
                }
            }
        }
        demo.send_event({
            type: "custom_profile_fields",
            fields: structuredClone(profile_fields()),
        });
    }

    function find_profile_field(field_id) {
        const field = profile_fields().find((f) => f.id === Number(field_id));
        if (!field) {
            demo.error(`Field id ${field_id} not found.`);
        }
        return field;
    }

    function read_json_object(params, name) {
        const value = demo.param.json(params, name, undefined);
        if (value === undefined || value === null) {
            return undefined;
        }
        if (typeof value !== "object" || Array.isArray(value)) {
            demo.error(`${name} is not a dict`);
        }
        return value;
    }

    demo.route("GET", "/json/realm/profile_fields", () => ({
        custom_fields: profile_fields(),
    }));

    demo.route("POST", "/json/realm/profile_fields", (params) => {
        require_admin();
        const type = demo.param.int(params, "field_type", undefined);
        if (type === undefined || Number.isNaN(type)) {
            demo.error("Missing 'field_type' argument");
        }
        const field_data = read_json_object(params, "field_data") ?? {};
        const candidate = {
            name: demo.param.str(params, "name", "").trim(),
            hint: demo.param.str(params, "hint", ""),
            type,
            field_data_object: field_data,
            display_in_profile_summary: demo.param.bool(
                params,
                "display_in_profile_summary",
                false,
            ),
            use_for_user_matching: demo.param.bool(params, "use_for_user_matching", false),
        };
        if (candidate.display_in_profile_summary) {
            check_summary_limit(undefined);
        }
        validate_profile_field(candidate);

        let {name, hint} = candidate;
        let stored_data = "";
        if (is_default_external_field(type, field_data)) {
            const account = demo.state.realm_default_external_accounts[field_data.subtype];
            name = account.name;
            hint = account.hint;
            stored_data = JSON.stringify({subtype: field_data.subtype});
        } else if (type === FIELD_TYPE.DROPDOWN || type === FIELD_TYPE.EXTERNAL_ACCOUNT) {
            stored_data = JSON.stringify(field_data);
        }
        check_unique_name(name, undefined);

        const id = demo.next_id();
        const field = {
            id,
            name,
            type,
            hint,
            field_data: stored_data,
            // New fields go last: the server sets order to the id.
            order: id,
            required: demo.param.bool(params, "required", false),
            editable_by_user: demo.param.bool(params, "editable_by_user", true),
        };
        set_flag(field, "display_in_profile_summary", candidate.display_in_profile_summary);
        set_flag(field, "use_for_user_matching", candidate.use_for_user_matching);
        profile_fields().push(field);
        notify_profile_fields();
        return {id};
    });

    demo.route("PATCH", "/json/realm/profile_fields/{field_id}", (params) => {
        require_admin();
        const field = find_profile_field(params.field_id);
        const display = demo.param.bool(params, "display_in_profile_summary", undefined);
        const editable = demo.param.bool(params, "editable_by_user", undefined);
        const required = demo.param.bool(params, "required", undefined);
        const matching = demo.param.bool(params, "use_for_user_matching", undefined);
        const field_data = read_json_object(params, "field_data");
        const hint = demo.param.str(params, "hint", undefined);
        const name = demo.param.has(params, "name") ? params.name.trim() : undefined;

        if (display) {
            check_summary_limit(field.id);
        }
        const old_data = parse_field_data(field);
        if (is_default_external_field(field.type, old_data)) {
            // Only display_in_profile_summary (and the other flags)
            // can change on a default external account field.
            const changed =
                (name !== undefined && name !== field.name) ||
                (hint !== undefined && hint !== field.hint) ||
                (field_data !== undefined &&
                    JSON.stringify(field_data) !== JSON.stringify(old_data));
            if (changed) {
                demo.error("Default custom field cannot be updated.");
            }
        }
        validate_profile_field({
            name: name ?? field.name,
            hint: hint ?? field.hint,
            type: field.type,
            field_data_object: field_data ?? old_data,
            display_in_profile_summary: display ?? Boolean(field.display_in_profile_summary),
            use_for_user_matching: matching ?? Boolean(field.use_for_user_matching),
        });
        if (name !== undefined) {
            check_unique_name(name, field.id);
        }

        if (name !== undefined) {
            field.name = name;
        }
        if (hint !== undefined) {
            field.hint = hint;
        }
        if (required !== undefined) {
            field.required = required;
        }
        if (editable !== undefined) {
            field.editable_by_user = editable;
        }
        if (display !== undefined) {
            set_flag(field, "display_in_profile_summary", display);
        }
        if (matching !== undefined) {
            set_flag(field, "use_for_user_matching", matching);
        }
        if (field.type === FIELD_TYPE.DROPDOWN || field.type === FIELD_TYPE.EXTERNAL_ACCOUNT) {
            if (field_data !== undefined && field.type === FIELD_TYPE.DROPDOWN) {
                remove_deleted_choice_values(field, old_data, field_data);
            }
            if (field_data !== undefined || field.field_data === "") {
                field.field_data = JSON.stringify(field_data ?? {});
            }
        }
        notify_profile_fields();
        return {};
    });

    // Users who picked a removed dropdown option lose their value.
    function remove_deleted_choice_values(field, old_data, new_data) {
        const removed = new Set(Object.keys(old_data).filter((key) => !(key in new_data)));
        if (removed.size === 0) {
            return;
        }
        const key = String(field.id);
        for (const user of demo.state.realm_users) {
            const value = user.profile_data?.[key]?.value;
            if (value !== undefined && removed.has(value)) {
                delete user.profile_data[key];
                demo.send_event({
                    type: "realm_user",
                    op: "update",
                    person: {
                        user_id: user.user_id,
                        custom_profile_field: {id: field.id, value: null},
                    },
                });
            }
        }
    }

    demo.route("DELETE", "/json/realm/profile_fields/{field_id}", (params) => {
        require_admin();
        const field = find_profile_field(params.field_id);
        profile_fields().splice(profile_fields().indexOf(field), 1);
        notify_profile_fields();
        return {};
    });

    demo.route("PATCH", "/json/realm/profile_fields", (params) => {
        require_admin();
        const order = demo.param.json(params, "order", []);
        const position = new Map(order.map((id, index) => [id, index]));
        if (!profile_fields().every((field) => position.has(field.id))) {
            demo.error("Invalid order mapping.");
        }
        for (const field of profile_fields()) {
            field.order = position.get(field.id);
        }
        notify_profile_fields();
        return {};
    });

    // ---------- Default channels ----------

    function find_stream(stream_id) {
        const id = Number(stream_id);
        const stream = [
            ...demo.state.subscriptions,
            ...(demo.state.unsubscribed ?? []),
            ...(demo.state.never_subscribed ?? []),
        ].find((s) => s.stream_id === id);
        if (!stream || Number.isNaN(id)) {
            demo.error("Invalid channel ID");
        }
        return stream;
    }

    function notify_default_streams() {
        demo.send_event({
            type: "default_streams",
            default_streams: [...demo.state.realm_default_streams],
        });
    }

    demo.route("POST", "/json/default_streams", (params) => {
        const stream = find_stream(demo.param.json(params, "stream_id", undefined));
        if (stream.invite_only) {
            demo.error("Private channels cannot be made default.");
        }
        // The server sends no event when nothing changes.
        if (!demo.state.realm_default_streams.includes(stream.stream_id)) {
            demo.state.realm_default_streams.push(stream.stream_id);
            notify_default_streams();
        }
        return {};
    });

    demo.route("DELETE", "/json/default_streams", (params) => {
        const stream = find_stream(demo.param.json(params, "stream_id", undefined));
        demo.state.realm_default_streams = demo.state.realm_default_streams.filter(
            (id) => id !== stream.stream_id,
        );
        notify_default_streams();
        return {};
    });

    // ---------- Channel folders ----------

    const MAX_FOLDER_NAME_LENGTH = 60;
    const MAX_FOLDER_DESCRIPTION_LENGTH = 1024;

    function folders() {
        return demo.state.channel_folders;
    }

    function check_folder_lengths(name, description) {
        if (name !== undefined && name.length > MAX_FOLDER_NAME_LENGTH) {
            demo.error(`name is too long (limit: ${MAX_FOLDER_NAME_LENGTH} characters)`);
        }
        if (description !== undefined && description.length > MAX_FOLDER_DESCRIPTION_LENGTH) {
            demo.error(
                `description is too long (limit: ${MAX_FOLDER_DESCRIPTION_LENGTH} characters)`,
            );
        }
    }

    function check_channel_folder_name(name) {
        if (name.trim() === "") {
            demo.error("Channel folder name can't be empty.");
        }
        // Control characters, as check_string_is_printable rejects.
        const bad = [...name].findIndex((char) => /[\p{Cc}\p{Cs}\p{Cn}]/u.test(char));
        if (bad !== -1) {
            demo.error(`Invalid character in channel folder name, at position ${bad + 1}.`);
        }
        const lower = name.toLowerCase();
        if (folders().some((f) => !f.is_archived && f.name.toLowerCase() === lower)) {
            demo.error("Channel folder name already in use");
        }
    }

    function find_folder(folder_id) {
        const folder = folders().find((f) => f.id === Number(folder_id));
        if (!folder) {
            demo.error("Invalid channel folder ID");
        }
        return folder;
    }

    function update_folder(folder, data) {
        Object.assign(folder, data);
        demo.send_event({
            type: "channel_folder",
            op: "update",
            channel_folder_id: folder.id,
            data,
        });
    }

    demo.route("GET", "/json/channel_folders", (params) => {
        const include_archived = demo.param.bool(params, "include_archived", false);
        return {
            channel_folders: folders()
                .filter((f) => include_archived || !f.is_archived)
                .toSorted((a, b) => a.order - b.order),
        };
    });

    demo.route("POST", "/json/channel_folders/create", (params) => {
        require_admin();
        const name = demo.param.str(params, "name", "");
        const description = demo.param.str(params, "description", "");
        check_folder_lengths(name, description);
        check_channel_folder_name(name);
        const id = demo.next_id();
        const folder = {
            id,
            name,
            description,
            rendered_description: demo.render_markdown(description),
            order: id,
            creator_id: demo.state.user_id,
            date_created: demo.now(),
            is_archived: false,
        };
        folders().push(folder);
        folders().sort((a, b) => a.id - b.id);
        demo.send_event({type: "channel_folder", op: "add", channel_folder: {...folder}});
        return {channel_folder_id: id};
    });

    demo.route("PATCH", "/json/channel_folders", (params) => {
        require_admin();
        const order = demo.param.json(params, "order", []);
        const position = new Map(order.map((id, index) => [id, index]));
        if (!folders().every((folder) => position.has(folder.id))) {
            demo.error("Invalid order mapping.");
        }
        for (const folder of folders()) {
            folder.order = position.get(folder.id);
        }
        folders().sort((a, b) => a.order - b.order);
        demo.send_event({type: "channel_folder", op: "reorder", order});
        return {};
    });

    demo.route("PATCH", "/json/channel_folders/{channel_folder_id}", (params) => {
        require_admin();
        const folder = find_folder(params.channel_folder_id);
        const name = demo.param.str(params, "name", undefined);
        const description = demo.param.str(params, "description", undefined);
        const is_archived = demo.param.bool(params, "is_archived", undefined);
        check_folder_lengths(name, description);

        if (name !== undefined && name !== folder.name) {
            check_channel_folder_name(name);
            update_folder(folder, {name});
        }
        if (description !== undefined && description !== folder.description) {
            update_folder(folder, {
                description,
                rendered_description: demo.render_markdown(description),
            });
        }
        if (is_archived !== undefined && is_archived !== folder.is_archived) {
            if (is_archived) {
                const in_use = [
                    ...demo.state.subscriptions,
                    ...(demo.state.unsubscribed ?? []),
                    ...(demo.state.never_subscribed ?? []),
                ].some((stream) => stream.folder_id === folder.id);
                if (in_use) {
                    demo.error(
                        "You need to remove all the channels from this folder to archive it.",
                    );
                }
            }
            update_folder(folder, {is_archived});
        }
        return {};
    });
})();

// Users, invitations and bots for the settings demo.
//
// Mirrors zerver/views/users.py, zerver/views/invite.py and the
// action functions they call: each handler validates like the
// server, sends the same events, and changes demo.state the way
// zerver/lib/events.py (apply_event) would.
"use strict";

(function () {
    const demo = window.ZulipDemo;

    const ROLE_OWNER = 100;
    const ROLE_ADMIN = 200;
    const ROLE_MODERATOR = 300;
    const ROLE_MEMBER = 400;
    const ROLE_GUEST = 600;
    const ROLES = [ROLE_OWNER, ROLE_ADMIN, ROLE_MODERATOR, ROLE_MEMBER, ROLE_GUEST];

    const SYSTEM_GROUP_FOR_ROLE = {
        [ROLE_OWNER]: "role:owners",
        [ROLE_ADMIN]: "role:administrators",
        [ROLE_MODERATOR]: "role:moderators",
        [ROLE_MEMBER]: "role:members",
        [ROLE_GUEST]: "role:everyone",
    };
    const FULL_MEMBERS_GROUP = "role:fullmembers";

    const GENERIC_BOT = 1;
    const INCOMING_WEBHOOK_BOT = 2;
    const OUTGOING_WEBHOOK_BOT = 3;
    const EMBEDDED_BOT = 4;

    // zerver/models/users.py UserProfile
    const MAX_NAME_LENGTH = 100;
    const NAME_INVALID_CHARS = ["*", "`", "\\", ">", '"', "@"];
    // settings.INVITATION_LINK_VALIDITY_DAYS
    const DEFAULT_INVITE_MINUTES = 10 * 24 * 60;
    // A sample of zerver/lib/disposable list, enough for the demo.
    const DISPOSABLE_DOMAINS = new Set([
        "mailinator.com",
        "guerrillamail.com",
        "10minutemail.com",
        "trashmail.com",
        "yopmail.com",
        "tempmail.com",
    ]);

    // ---------- Seed data ----------

    function iso_minutes(date) {
        return date.toISOString().slice(0, 16) + "+00:00";
    }

    demo.init_extra((state, extra) => {
        const now = Math.floor(Date.now() / 1000);
        const day = 24 * 60 * 60;
        const realm_url = state.realm_url;
        const me = state.user_id;
        const others = state.realm_users.filter((u) => !u.is_bot && u.user_id !== me);
        const admin = others.find((u) => u.role === ROLE_ADMIN) ?? others[0];
        const member = others.find((u) => u.role === ROLE_MEMBER) ?? others[0];

        extra.users_bots = {
            api_keys: {},
            // What a deactivated user belonged to, so reactivation can
            // restore it like the server's database rows do.
            deactivated: {},
            invites: [
                {
                    id: 1,
                    is_multiuse: false,
                    email: "ophelia@zulip.com",
                    invited_by_user_id: me,
                    invited: now - 2 * day,
                    expiry_date: now + 8 * day,
                    invited_as: ROLE_MEMBER,
                    notify_referrer_on_join: true,
                },
                {
                    id: 2,
                    is_multiuse: false,
                    email: "horatio@zulip.com",
                    invited_by_user_id: admin.user_id,
                    invited: now - 5 * day,
                    expiry_date: now + 5 * day,
                    invited_as: ROLE_MODERATOR,
                    notify_referrer_on_join: true,
                },
                {
                    id: 3,
                    is_multiuse: false,
                    email: "laertes@example.com",
                    invited_by_user_id: member.user_id,
                    invited: now - 1 * day,
                    expiry_date: null,
                    invited_as: ROLE_GUEST,
                    notify_referrer_on_join: false,
                },
                {
                    id: 4,
                    is_multiuse: true,
                    link_url: `${realm_url}/join/mx7q2c4ldpw8vrt3hk5ynbza/`,
                    invited_by_user_id: me,
                    invited: now - 3 * day,
                    expiry_date: now + 7 * day,
                    invited_as: ROLE_MEMBER,
                },
                {
                    id: 5,
                    is_multiuse: true,
                    link_url: `${realm_url}/join/q4fz8nb2wk6tyc1hvdg9pjse/`,
                    invited_by_user_id: admin.user_id,
                    invited: now - 9 * day,
                    expiry_date: null,
                    invited_as: ROLE_GUEST,
                },
            ],
            next_invite_id: 6,
        };

        // A deactivated user and a deactivated bot, so the
        // "Deactivated" tabs have something to reactivate.
        const joined = iso_minutes(new Date((now - 400 * day) * 1000));
        const human_id = demo.next_id();
        state.realm_non_active_users ??= [];
        state.realm_non_active_users.push({
            email: `user${human_id}@zulipdev.com`,
            user_id: human_id,
            avatar_version: 1,
            is_admin: false,
            is_owner: false,
            is_guest: false,
            role: ROLE_MEMBER,
            is_bot: false,
            full_name: "Rosencrantz",
            timezone: "Europe/Copenhagen",
            date_joined: joined,
            delivery_email: "rosencrantz@zulip.com",
            is_imported_stub: false,
            avatar_url: default_avatar_url("Rosencrantz", human_id),
            profile_data: {},
        });
        const subscribed = state.subscriptions.slice(0, 3).map((sub) => sub.stream_id);
        const members_group = state.realm_user_groups.find(
            (g) => g.name === SYSTEM_GROUP_FOR_ROLE[ROLE_MEMBER],
        );
        const full_members_group = state.realm_user_groups.find(
            (g) => g.name === FULL_MEMBERS_GROUP,
        );
        extra.users_bots.deactivated[human_id] = {
            stream_ids: subscribed,
            group_ids: [members_group?.id, full_members_group?.id].filter((id) => id !== undefined),
            settings: [],
        };

        const bot_id = demo.next_id();
        state.realm_non_active_users.push({
            email: "jira-bot@zulipdev.com",
            user_id: bot_id,
            avatar_version: 1,
            is_admin: false,
            is_owner: false,
            is_guest: false,
            role: ROLE_MEMBER,
            is_bot: true,
            full_name: "Jira Bot",
            timezone: "",
            date_joined: joined,
            delivery_email: "jira-bot@zulipdev.com",
            is_imported_stub: false,
            avatar_url: default_avatar_url("Jira Bot", bot_id),
            bot_type: INCOMING_WEBHOOK_BOT,
            bot_owner_id: me,
        });
        state.realm_bots?.push({
            user_id: bot_id,
            default_sending_stream: null,
            default_events_register_stream: null,
            default_all_public_streams: false,
            services: [],
        });
        extra.users_bots.deactivated[bot_id] = {
            stream_ids: [],
            group_ids: [members_group?.id, full_members_group?.id].filter((id) => id !== undefined),
            settings: [],
        };
    });

    function store() {
        return demo.extra.users_bots;
    }

    // ---------- Small helpers ----------

    function random_key(length) {
        const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        const bytes = crypto.getRandomValues(new Uint8Array(length));
        return Array.from(bytes, (b) => chars[b % chars.length]).join("");
    }

    // A stand-in for the server's generated (jdenticon) avatars: a
    // colored square with the first letter of the name.
    function default_avatar_url(name, user_id) {
        const hue = (user_id * 47) % 360;
        const letter = demo.escape_html([...String(name).trim()][0]?.toUpperCase() ?? "?");
        const svg =
            `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">` +
            `<rect width="100" height="100" fill="hsl(${hue},55%,52%)"/>` +
            `<text x="50" y="50" dy=".35em" text-anchor="middle" fill="white" ` +
            `font-family="sans-serif" font-size="52">${letter}</text></svg>`;
        return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    }

    // Avatars are resized like the server's 100px thumbnails, which
    // also keeps the saved demo state small.
    async function avatar_data_url(file) {
        try {
            const bitmap = await createImageBitmap(file);
            const size = 100;
            const canvas = document.createElement("canvas");
            canvas.width = size;
            canvas.height = size;
            const scale = Math.max(size / bitmap.width, size / bitmap.height);
            const width = bitmap.width * scale;
            const height = bitmap.height * scale;
            canvas
                .getContext("2d")
                .drawImage(bitmap, (size - width) / 2, (size - height) / 2, width, height);
            return canvas.toDataURL("image/png");
        } catch {
            return demo.file_to_data_url(file);
        }
    }

    function uploaded_file(params) {
        const files = params.__files ?? [];
        if (files.length > 1) {
            demo.error("You may only upload one file at a time");
        }
        return files[0]?.file;
    }

    function all_users() {
        return [...demo.state.realm_users, ...(demo.state.realm_non_active_users ?? [])];
    }

    function get_user(user_id) {
        return all_users().find((u) => u.user_id === user_id);
    }

    function is_active(user) {
        return demo.state.realm_users.includes(user);
    }

    function me() {
        return demo.current_user();
    }

    function is_admin_role(role) {
        return role === ROLE_OWNER || role === ROLE_ADMIN;
    }

    function require_admin() {
        if (!is_admin_role(me().role)) {
            demo.error("Must be an organization administrator", "UNAUTHORIZED_PRINCIPAL");
        }
    }

    function owner_required() {
        demo.error("Must be an organization owner", "UNAUTHORIZED_PRINCIPAL");
    }

    // zerver/lib/users.py access_user_by_id
    function access_user_by_id(user_id, {allow_deactivated, allow_bots, for_admin}) {
        const user = Number.isInteger(user_id) ? get_user(user_id) : undefined;
        if (user === undefined) {
            demo.error("No such user");
        }
        if (user.is_bot && !allow_bots) {
            demo.error("No such user");
        }
        if (!is_active(user) && !allow_deactivated) {
            demo.error("User is deactivated");
        }
        if (for_admin && !is_admin_role(me().role)) {
            demo.error("Insufficient permission");
        }
        return user;
    }

    // zerver/lib/users.py access_bot_by_id
    function access_bot_by_id(bot_id) {
        const bot = Number.isInteger(bot_id) ? get_user(bot_id) : undefined;
        if (bot === undefined || !bot.is_bot) {
            demo.error("No such bot");
        }
        if (bot.bot_owner_id !== me().user_id && !is_admin_role(me().role)) {
            demo.error("Insufficient permission");
        }
        return bot;
    }

    function path_int(params, name) {
        const value = Number(params[name]);
        if (!Number.isInteger(value)) {
            demo.error(`Invalid ${name}`);
        }
        return value;
    }

    // Like typed_endpoint's Json[...] parameters: a malformed value
    // is an error, not a fallback.
    function json_param(params, name, fallback) {
        if (!(name in params)) {
            return fallback;
        }
        try {
            return JSON.parse(params[name]);
        } catch {
            return demo.error(`${name} is not valid JSON`);
        }
    }

    function is_printable(text) {
        // Control and private-use characters, as in
        // zerver/lib/string_validation.py is_character_printable.
        return !/[\p{Cc}\p{Cs}\p{Co}\p{Cn}]/u.test(text.replaceAll(/[\n\t\r]/g, ""));
    }

    // zerver/lib/users.py check_full_name
    function check_full_name(raw, user_id) {
        const full_name = String(raw).trim();
        if (full_name.length > MAX_NAME_LENGTH) {
            demo.error("Name too long!");
        }
        if (full_name.length === 0) {
            demo.error("Name must not be empty!");
        }
        if (!is_printable(full_name) || NAME_INVALID_CHARS.some((c) => full_name.includes(c))) {
            demo.error("Invalid characters in name!");
        }
        if (/\|\d+$/.test(full_name)) {
            demo.error("Invalid format!");
        }
        if (demo.state.realm_require_unique_names) {
            const normalize = (name) => name.normalize("NFKC").toLowerCase();
            const taken = all_users().some(
                (u) => u.user_id !== user_id && normalize(u.full_name) === normalize(full_name),
            );
            if (taken) {
                demo.error("Unique names required in this organization.");
            }
        }
        return full_name;
    }

    // zerver/lib/users.py check_bot_name_available
    function check_bot_name_available(full_name, is_activation) {
        const name = full_name.trim();
        if (demo.state.realm_users.some((u) => u.full_name === name)) {
            if (is_activation) {
                demo.error(
                    `There is already an active bot named "${full_name}" in this organization. To reactivate this bot, you must rename or deactivate the other one first.`,
                );
            }
            demo.error("Name is already in use.");
        }
    }

    // zerver/lib/users.py validate_short_name_and_construct_bot_email
    function bot_email_for_short_name(raw) {
        const short_name = String(raw ?? "").trim();
        if (short_name.length === 0 || !/^[\w!#$%&'*+\-/=?^`{|}~.]+$/u.test(short_name)) {
            demo.error("Bad name or username");
        }
        return [short_name, `${short_name}-bot@${demo.state.realm_bot_domain}`];
    }

    function email_in_use(email) {
        const lower = email.toLowerCase();
        return all_users().some((u) => u.delivery_email?.toLowerCase() === lower);
    }

    // Close to Django's URLValidator: a scheme it accepts, then "//"
    // and a host.
    function is_valid_url(value) {
        if (!/^(https?|ftps?):\/\/[^\s/?#]+[^\s]*$/i.test(value)) {
            return false;
        }
        try {
            return new URL(value).hostname !== "";
        } catch {
            return false;
        }
    }

    function all_subs() {
        return [
            ...demo.state.subscriptions,
            ...(demo.state.unsubscribed ?? []),
            ...(demo.state.never_subscribed ?? []),
        ];
    }

    function bot_dict(user_id) {
        return demo.state.realm_bots?.find((b) => b.user_id === user_id);
    }

    function group_by_name(name) {
        return demo.state.realm_user_groups.find((g) => g.is_system_group && g.name === name);
    }

    // ---------- Events that also update demo.state ----------

    // apply_event for realm_user/update.
    function send_person_update(person) {
        const user = get_user(person.user_id);
        if (user !== undefined) {
            for (const field of Object.keys(user)) {
                if (field in person) {
                    user[field] = person[field];
                }
            }
            if ("role" in person) {
                user.is_admin = is_admin_role(person.role);
                user.is_owner = person.role === ROLE_OWNER;
                user.is_guest = person.role === ROLE_GUEST;
            }
            if ("custom_profile_field" in person) {
                const {id, value, rendered_value} = person.custom_profile_field;
                user.profile_data ??= {};
                if (value === null) {
                    delete user.profile_data[String(id)];
                } else {
                    user.profile_data[String(id)] =
                        rendered_value === undefined ? {value} : {value, rendered_value};
                }
            }
            if ("new_email" in person) {
                user.email = person.new_email;
            }
            if ("is_active" in person) {
                move_user(user, person.is_active);
            }
        }
        if (person.user_id === demo.state.user_id) {
            for (const field of ["delivery_email", "email", "full_name"]) {
                if (field in person && field in demo.state) {
                    demo.state[field] = person[field];
                }
            }
            if ("avatar_url" in person && "avatar_url" in demo.state) {
                demo.state.avatar_source = person.avatar_source;
                demo.state.avatar_url = person.avatar_url;
                demo.state.avatar_url_medium = person.avatar_url_medium;
            }
        }
        demo.send_event({type: "realm_user", op: "update", person});
    }

    // Register splits users into realm_users and
    // realm_non_active_users by is_active.
    function move_user(user, active) {
        const state = demo.state;
        state.realm_non_active_users ??= [];
        const from = active ? state.realm_non_active_users : state.realm_users;
        const to = active ? state.realm_users : state.realm_non_active_users;
        const index = from.indexOf(user);
        if (index === -1) {
            return;
        }
        from.splice(index, 1);
        to.push(user);
        to.sort((a, b) => a.user_id - b.user_id);
        if (!active) {
            // apply_event drops deactivated users from groups and
            // from group-valued settings.
            for (const group of state.realm_user_groups) {
                group.members = group.members.filter((id) => id !== user.user_id);
            }
            for (const holder of [state, ...state.realm_user_groups]) {
                for (const value of Object.values(holder)) {
                    if (value !== null && typeof value === "object" && Array.isArray(value.direct_members)) {
                        value.direct_members = value.direct_members.filter((id) => id !== user.user_id);
                    }
                }
            }
        }
    }

    function send_group_members(op, group, user_ids) {
        if (group === undefined || user_ids.length === 0) {
            return;
        }
        if (op === "add_members") {
            group.members = [...new Set([...group.members, ...user_ids])];
        } else {
            group.members = group.members.filter((id) => !user_ids.includes(id));
        }
        demo.send_event({type: "user_group", op, group_id: group.id, user_ids});
    }

    function send_peer(op, stream_ids, user_ids) {
        if (stream_ids.length === 0 || user_ids.length === 0) {
            return;
        }
        for (const sub of all_subs()) {
            if (!stream_ids.includes(sub.stream_id)) {
                continue;
            }
            const key = "subscribers" in sub ? "subscribers" : "partial_subscribers";
            if (!Array.isArray(sub[key])) {
                continue;
            }
            sub[key] =
                op === "peer_add"
                    ? [...new Set([...sub[key], ...user_ids])]
                    : sub[key].filter((id) => !user_ids.includes(id));
        }
        demo.send_event({type: "subscription", op, stream_ids, user_ids});
    }

    function send_bot_update(bot) {
        const dict = bot_dict(bot.user_id);
        if (dict !== undefined) {
            Object.assign(dict, bot);
        }
        demo.send_event({type: "realm_bot", op: "update", bot});
    }

    function send_invites_changed() {
        demo.send_event({type: "invites_changed"});
    }

    function full_name_event(user, full_name) {
        if (user.full_name !== full_name) {
            send_person_update({user_id: user.user_id, full_name});
        }
    }

    function avatar_event(user, avatar_url, avatar_source) {
        send_person_update({
            user_id: user.user_id,
            avatar_source,
            avatar_url,
            avatar_url_medium: avatar_url,
            avatar_version: (user.avatar_version ?? 0) + 1,
        });
    }

    // ---------- Roles ----------

    // zerver/actions/users.py do_change_user_role
    function change_role(user, role) {
        const old_role = user.role;
        if (old_role === role) {
            return;
        }
        send_person_update({user_id: user.user_id, role});
        send_group_members("remove_members", group_by_name(SYSTEM_GROUP_FOR_ROLE[old_role]), [
            user.user_id,
        ]);
        send_group_members("add_members", group_by_name(SYSTEM_GROUP_FOR_ROLE[role]), [
            user.user_id,
        ]);
        const full_members = group_by_name(FULL_MEMBERS_GROUP);
        if (old_role === ROLE_MEMBER && full_members?.members.includes(user.user_id)) {
            send_group_members("remove_members", full_members, [user.user_id]);
        } else if (role === ROLE_MEMBER && is_full_member(user)) {
            send_group_members("add_members", full_members, [user.user_id]);
        }
    }

    function is_full_member(user) {
        const days = demo.state.realm_waiting_period_threshold ?? 0;
        const joined = Date.parse(user.date_joined);
        return Number.isNaN(joined) || Date.now() - joined >= days * 24 * 60 * 60 * 1000;
    }

    function check_last_owner(user) {
        const owners = demo.state.realm_users.filter((u) => u.role === ROLE_OWNER && !u.is_bot);
        return user.role === ROLE_OWNER && !user.is_bot && owners.length === 1;
    }

    function check_role_change(target, role) {
        if (!ROLES.includes(role)) {
            demo.error("Invalid role");
        }
        if (target.role === role) {
            return false;
        }
        if ([role, target.role].includes(ROLE_OWNER) && me().role !== ROLE_OWNER) {
            owner_required();
        } else if (!is_admin_role(me().role)) {
            demo.error("Must be an organization administrator", "UNAUTHORIZED_PRINCIPAL");
        }
        return true;
    }

    // ---------- Deactivation ----------

    function revoke_invites_by(user_id) {
        const now = demo.now();
        let changed = false;
        for (const invite of store().invites) {
            if (invite.invited_by_user_id === user_id && is_valid_invite(invite, now)) {
                invite.expiry_date = now;
                changed = true;
            }
        }
        if (changed) {
            send_invites_changed();
        }
    }

    // zerver/actions/users.py do_deactivate_user
    function deactivate_user(user, {cascade = true, actions = {}} = {}) {
        if (!is_active(user)) {
            return;
        }
        if (cascade && !user.is_bot) {
            const bots = demo.state.realm_users.filter(
                (u) => u.is_bot && u.bot_owner_id === user.user_id,
            );
            for (const bot of bots) {
                deactivate_user(bot, {cascade: false, actions});
            }
        }
        const user_id = user.user_id;
        const state = demo.state;
        const settings = [];
        for (const [key, value] of Object.entries(state)) {
            if (key.startsWith("realm_") && value?.direct_members?.includes(user_id)) {
                settings.push({group_id: null, key});
            }
        }
        for (const group of state.realm_user_groups) {
            for (const [key, value] of Object.entries(group)) {
                if (value?.direct_members?.includes(user_id)) {
                    settings.push({group_id: group.id, key});
                }
            }
        }
        store().deactivated[user_id] = {
            stream_ids: all_subs()
                .filter((sub) => (sub.subscribers ?? sub.partial_subscribers ?? []).includes(user_id))
                .map((sub) => sub.stream_id),
            group_ids: state.realm_user_groups
                .filter((group) => group.members.includes(user_id))
                .map((group) => group.id),
            settings,
        };

        if (actions.delete_profile) {
            full_name_event(user, user.is_bot ? "Deactivated bot" : "Deleted user");
            avatar_event(user, default_avatar_url(user.full_name, user_id), "G");
        }
        // Message deletion actions have nothing to do here: the
        // demo's message feed is a read-only capture.
        revoke_invites_by(user_id);
        send_peer("peer_remove", store().deactivated[user_id].stream_ids, [user_id]);
        send_person_update({user_id, is_active: false});
    }

    // zerver/actions/create_user.py do_reactivate_user
    function reactivate_user(user) {
        const user_id = user.user_id;
        send_person_update({user_id, is_active: true});
        if (!user.is_bot) {
            demo.send_event({type: "realm_export_consent", user_id, consented: false});
        }
        const owner = user.is_bot ? get_user(user.bot_owner_id) : undefined;
        if (user.is_bot && owner !== undefined && !is_active(owner)) {
            // The previous owner had the API key, so the server
            // replaces it along with the owner.
            store().api_keys[user_id] = random_key(32);
            send_person_update({user_id, bot_owner_id: me().user_id});
        }

        const saved = store().deactivated[user_id] ?? {stream_ids: [], group_ids: [], settings: []};
        delete store().deactivated[user_id];
        const stream_ids = saved.stream_ids.filter((id) => all_subs().some((s) => s.stream_id === id));
        send_peer("peer_add", stream_ids, [user_id]);
        for (const group_id of saved.group_ids) {
            const group = demo.state.realm_user_groups.find((g) => g.id === group_id);
            if (group !== undefined && !group.deactivated) {
                send_group_members("add_members", group, [user_id]);
            }
        }
        for (const {group_id, key} of saved.settings) {
            const holder =
                group_id === null
                    ? demo.state
                    : demo.state.realm_user_groups.find((g) => g.id === group_id);
            const value = holder?.[key];
            if (value === undefined || !Array.isArray(value.direct_members)) {
                continue;
            }
            value.direct_members = [...new Set([...value.direct_members, user_id])];
            if (group_id === null) {
                demo.send_event({
                    type: "realm",
                    op: "update_dict",
                    property: "default",
                    data: {[key.replace(/^realm_/, "")]: value},
                });
            } else {
                demo.send_event({type: "user_group", op: "update", group_id, data: {[key]: value}});
            }
        }
    }

    // zerver/views/users.py deactivate_user_backend
    demo.route("DELETE", "/json/users/{user_id}", (params) => {
        const target = access_user_by_id(path_int(params, "user_id"), {
            allow_deactivated: false,
            allow_bots: false,
            for_admin: true,
        });
        if (target.role === ROLE_OWNER && me().role !== ROLE_OWNER) {
            owner_required();
        }
        if (check_last_owner(target)) {
            demo.error("Cannot deactivate the only organization owner");
        }
        const comment = demo.param.str(params, "deactivation_notification_comment");
        if (comment !== undefined && comment.length > 2000) {
            demo.error("deactivation_notification_comment is too long (limit: 2000 characters)");
        }
        const actions = json_param(params, "actions", {}) ?? {};
        deactivate_user(target, {actions});
        // A notification email would be sent when a comment is
        // given; the demo has no email to send.
        return {};
    });

    // zerver/views/users.py reactivate_user_backend
    demo.route("POST", "/json/users/{user_id}/reactivate", (params) => {
        const target = access_user_by_id(path_int(params, "user_id"), {
            allow_deactivated: true,
            allow_bots: true,
            for_admin: true,
        });
        if (target.is_bot) {
            check_bot_name_available(target.full_name, true);
        }
        if (!is_active(target)) {
            reactivate_user(target);
        }
        return {};
    });

    // ---------- Editing users ----------

    // zerver/lib/users.py validate_user_custom_profile_field
    function validate_profile_value(field, value) {
        const name = field.name;
        const expect_string = () => {
            if (typeof value !== "string") {
                demo.error(`${name} is not a string`);
            }
        };
        const cap = (limit) => {
            expect_string();
            if (value.length > limit) {
                demo.error(`${name} is too long (limit: ${limit} characters)`);
            }
        };
        switch (field.type) {
            case 1:
            case 7:
            case 8:
                cap(50);
                break;
            case 2:
                cap(500);
                break;
            case 3: {
                expect_string();
                const choices = JSON.parse(field.field_data || "{}");
                if (!(value in choices)) {
                    demo.error(`'${value}' is not a valid choice for '${name}'.`);
                }
                break;
            }
            case 4: {
                expect_string();
                const date = new Date(value + "T00:00:00Z");
                if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) ||
                    date.toISOString().slice(0, 10) !== value) {
                    demo.error(`${name} is not a date`);
                }
                break;
            }
            case 5:
                expect_string();
                if (!is_valid_url(value)) {
                    demo.error(`${name} is not a URL`);
                }
                break;
            case 6: {
                if (!Array.isArray(value) || !value.every((id) => Number.isInteger(id))) {
                    demo.error("User IDs is not a list");
                }
                const invalid = value.filter((id) => get_user(id) === undefined);
                if (invalid.length > 0) {
                    demo.error(`Invalid user IDs: ${invalid.join(", ")}`);
                }
                for (const id of value) {
                    const user = get_user(id);
                    if (!is_active(user)) {
                        demo.error(`User with ID ${id} is deactivated`);
                    }
                    if (user.is_bot) {
                        demo.error(`User with ID ${id} is a bot`);
                    }
                }
                break;
            }
            default:
                break;
        }
    }

    // zerver/views/users.py update_user_backend, for the
    // profile_data part. Validates everything and returns the
    // changes to send, so a bad value changes nothing.
    function plan_profile_data(target, profile_data) {
        if (!Array.isArray(profile_data)) {
            demo.error("Invalid profile_data");
        }
        const fields = demo.state.custom_profile_fields ?? [];
        const removals = [];
        const updates = [];
        for (const entry of profile_data) {
            const field = fields.find((f) => f.id === entry?.id);
            if (field === undefined) {
                demo.error(`Field id ${entry?.id} not found.`);
            }
            const empty =
                entry.value === null ||
                entry.value === "" ||
                (Array.isArray(entry.value) && entry.value.length === 0);
            if (empty) {
                removals.push(field);
            } else {
                validate_profile_value(field, entry.value);
                updates.push({field, value: entry.value});
            }
        }
        const changes = [];
        for (const field of removals) {
            if (target.profile_data?.[String(field.id)] !== undefined) {
                changes.push({id: field.id, value: null});
            }
        }
        for (const {field, value} of updates) {
            const stored = typeof value === "string" ? value : JSON.stringify(value);
            if (target.profile_data?.[String(field.id)]?.value === stored) {
                continue;
            }
            const change = {id: field.id, value: stored};
            // SHORT_TEXT and PARAGRAPH values are rendered as Markdown.
            if (field.type === 1 || field.type === 2) {
                const rendered = demo.render_markdown(stored);
                if (rendered) {
                    change.rendered_value = rendered;
                }
            }
            changes.push(change);
        }
        return changes;
    }

    // zerver/views/users.py update_user_by_id_api
    demo.route("PATCH", "/json/users/{user_id}", (params) => {
        const target = access_user_by_id(path_int(params, "user_id"), {
            allow_deactivated: true,
            allow_bots: true,
            for_admin: true,
        });
        if ("new_email" in params) {
            demo.error("User not authorized to change user emails");
        }
        const role = json_param(params, "role");
        const full_name = demo.param.str(params, "full_name");
        const profile_data = json_param(params, "profile_data");

        // Validate everything first, since the server applies the
        // whole request in one transaction.
        const change_role_needed = role !== undefined && check_role_change(target, role);
        if (change_role_needed && target.role === ROLE_OWNER && check_last_owner(target)) {
            demo.error("The owner permission cannot be removed from the only organization owner.");
        }
        let new_name;
        if (full_name !== undefined && target.full_name !== full_name && full_name.trim() !== "") {
            new_name = check_full_name(full_name, target.user_id);
        }
        const profile_changes =
            profile_data === undefined ? [] : plan_profile_data(target, profile_data);

        if (change_role_needed) {
            change_role(target, role);
        }
        if (new_name !== undefined) {
            full_name_event(target, new_name);
        }
        for (const custom_profile_field of profile_changes) {
            send_person_update({user_id: target.user_id, custom_profile_field});
        }
        return {};
    });

    function api_user(user, include_custom_profile_fields) {
        const result = {...user, is_active: is_active(user)};
        if (!include_custom_profile_fields) {
            delete result.profile_data;
        }
        return result;
    }

    demo.route("GET", "/json/users", (params) => {
        const user_ids = json_param(params, "user_ids");
        const include = json_param(params, "include_custom_profile_fields", false);
        const users = all_users()
            .filter((u) => !Array.isArray(user_ids) || user_ids.includes(u.user_id))
            .sort((a, b) => a.user_id - b.user_id);
        return {members: users.map((u) => api_user(u, include))};
    });

    demo.route("GET", "/json/users/{user_id}", (params) => {
        const user_id = params.user_id === "me" ? me().user_id : path_int(params, "user_id");
        const user = access_user_by_id(user_id, {
            allow_deactivated: true,
            allow_bots: true,
            for_admin: false,
        });
        const include = json_param(params, "include_custom_profile_fields", false);
        return {user: api_user(user, include)};
    });

    // ---------- Invitations ----------

    function is_valid_invite(invite, now = demo.now()) {
        return !invite.revoked && (invite.expiry_date === null || invite.expiry_date > now);
    }

    function invite_for_api(invite) {
        const {revoked: _revoked, ...rest} = invite;
        return rest;
    }

    // zerver/views/invite.py check_role_based_permissions
    function check_invite_role(invite_as) {
        if (!ROLES.includes(invite_as)) {
            demo.error("Invalid invite_as");
        }
        if (invite_as === ROLE_OWNER && me().role !== ROLE_OWNER) {
            owner_required();
        }
        if ([ROLE_OWNER, ROLE_ADMIN, ROLE_MODERATOR].includes(invite_as)) {
            require_admin();
        }
    }

    // zerver/views/invite.py access_streams_for_invite and
    // access_user_groups_for_invite
    function check_invite_targets(params) {
        const stream_ids = json_param(params, "stream_ids", []) ?? [];
        for (const stream_id of stream_ids) {
            if (!all_subs().some((sub) => sub.stream_id === stream_id)) {
                demo.error(`Invalid channel ID ${stream_id}. No invites were sent.`);
            }
        }
        const group_ids = json_param(params, "group_ids", []) ?? [];
        for (const group_id of group_ids) {
            const group = demo.state.realm_user_groups.find((g) => g.id === group_id);
            if (group === undefined || group.is_system_group) {
                demo.error("Invalid user group");
            }
        }
        if ("welcome_message_custom_text" in params) {
            require_admin();
        }
    }

    function invite_expiry(params) {
        const minutes = json_param(params, "invite_expires_in_minutes", DEFAULT_INVITE_MINUTES);
        if (minutes === null) {
            return null;
        }
        if (!Number.isInteger(minutes) || minutes <= 0) {
            demo.error("Invalid invite_expires_in_minutes");
        }
        return demo.now() + minutes * 60;
    }

    // Python's email.utils.getaddresses, for "Name <email>" and bare
    // addresses separated by commas or newlines.
    function parse_invitees(raw) {
        const emails = new Set();
        for (const part of raw.split(/[\n,]/)) {
            const text = part.trim();
            if (text === "") {
                continue;
            }
            const match = /<([^>]*)>/.exec(text);
            const email = (match ? match[1] : text).trim();
            if (email !== "") {
                emails.add(email);
            }
        }
        return [...emails];
    }

    // zerver/lib/email_validation.py validate_email_is_valid
    function email_error(email) {
        const match = /^([^\s@]+)@([^\s@]+\.[^\s@]+)$/.exec(email);
        if (!match || match[2].includes("..") || /^[.-]|[.-]$/.test(match[2])) {
            return "Invalid address.";
        }
        const [, username, raw_domain] = match;
        const domain = raw_domain.toLowerCase();
        const state = demo.state;
        if (state.realm_emails_restricted_to_domains) {
            if (username.includes("+")) {
                return "Email addresses containing + are not allowed.";
            }
            const allowed = (state.realm_domains ?? []).some(
                (d) =>
                    domain === d.domain ||
                    (d.allow_subdomains && domain.endsWith("." + d.domain)),
            );
            if (!allowed) {
                return "Outside your domain.";
            }
        } else if (state.realm_disallow_disposable_email_addresses && DISPOSABLE_DOMAINS.has(domain)) {
            return "Please use your real email address.";
        }
        return undefined;
    }

    // zerver/lib/email_validation.py get_existing_user_errors
    function existing_user_error(email) {
        const lower = email.toLowerCase();
        if ((demo.state.cross_realm_bots ?? []).some((b) => b.email.toLowerCase() === lower)) {
            return ["Reserved for system bots.", false];
        }
        const user = all_users().find((u) => u.delivery_email?.toLowerCase() === lower);
        if (user === undefined) {
            return undefined;
        }
        return is_active(user)
            ? ["Already has an account.", false]
            : ["Account has been deactivated.", true];
    }

    function invitation_error(msg, errors, sent_invitations) {
        demo.error(msg, "INVITATION_FAILED", 400, {
            errors,
            sent_invitations,
            license_limit_reached: false,
            daily_limit_reached: false,
        });
    }

    // zerver/views/invite.py invite_users_backend
    demo.route("POST", "/json/invites", (params) => {
        const invite_as = json_param(params, "invite_as", ROLE_MEMBER);
        check_invite_role(invite_as);
        const raw = demo.param.str(params, "invitee_emails", "");
        if (!raw) {
            demo.error("You must specify at least one email address.");
        }
        if (!("stream_ids" in params)) {
            demo.error("Missing 'stream_ids' argument");
        }
        const emails = parse_invitees(raw);
        check_invite_targets(params);
        const expiry_date = invite_expiry(params);

        const errors = [];
        const good = [];
        for (const email of emails) {
            const error = email_error(email);
            if (error === undefined) {
                good.push(email);
            } else {
                errors.push([email, error, false]);
            }
        }
        const skipped = [];
        const to_invite = [];
        for (const email of good) {
            const existing = existing_user_error(email);
            if (existing === undefined) {
                to_invite.push(email);
            } else {
                skipped.push([email, ...existing]);
            }
        }
        if (errors.length > 0) {
            invitation_error(
                "Some emails did not validate, so we didn't send any invitations.",
                [...errors, ...skipped],
                false,
            );
        }
        if (skipped.length > 0 && skipped.length === emails.length) {
            invitation_error("We weren't able to invite anyone.", skipped, false);
        }

        const notify_referrer_on_join = json_param(params, "notify_referrer_on_join", true);
        for (const email of to_invite) {
            store().invites.push({
                id: store().next_invite_id++,
                is_multiuse: false,
                email,
                invited_by_user_id: me().user_id,
                invited: demo.now(),
                expiry_date,
                invited_as: invite_as,
                notify_referrer_on_join,
            });
        }
        send_invites_changed();

        if (skipped.length > 0) {
            invitation_error(
                "Some of those addresses are already using Zulip, so we didn't send them an invitation. We did send invitations to everyone else!",
                skipped,
                true,
            );
        }
        return {};
    });

    // zerver/views/invite.py generate_multiuse_invite_backend
    demo.route("POST", "/json/invites/multiuse", (params) => {
        const invite_as = json_param(params, "invite_as", ROLE_MEMBER);
        check_invite_role(invite_as);
        check_invite_targets(params);
        const expiry_date = invite_expiry(params);
        const link_url = `${demo.state.realm_url}/join/${random_key(24).toLowerCase()}/`;
        store().invites.push({
            id: store().next_invite_id++,
            is_multiuse: true,
            link_url,
            invited_by_user_id: me().user_id,
            invited: demo.now(),
            expiry_date,
            invited_as: invite_as,
        });
        send_invites_changed();
        return {invite_link: link_url};
    });

    // zerver/actions/invites.py do_get_invites_controlled_by_user
    demo.route("GET", "/json/invites", () => {
        const now = demo.now();
        const mine = me().user_id;
        const admin = is_admin_role(me().role);
        const invites = store()
            .invites.filter((invite) => is_valid_invite(invite, now))
            .filter((invite) => admin || invite.invited_by_user_id === mine)
            .map((invite) => invite_for_api(invite));
        return {invites};
    });

    function access_invite(params, is_multiuse) {
        const invite_id = path_int(params, "invite_id");
        const invite = store().invites.find(
            (i) => i.id === invite_id && i.is_multiuse === is_multiuse,
        );
        if (invite === undefined) {
            demo.error("No such invitation");
        }
        if (invite.revoked || (!is_multiuse && !is_valid_invite(invite))) {
            demo.error(
                is_multiuse
                    ? "Invitation has already been revoked"
                    : "Invitation already used or deactivated.",
            );
        }
        if (invite.invited_by_user_id !== me().user_id) {
            if (invite.invited_as === ROLE_OWNER && me().role !== ROLE_OWNER) {
                owner_required();
            }
            require_admin();
        }
        return invite;
    }

    demo.route("DELETE", "/json/invites/{invite_id}", (params) => {
        access_invite(params, false).revoked = true;
        send_invites_changed();
        return {};
    });

    demo.route("DELETE", "/json/invites/multiuse/{invite_id}", (params) => {
        access_invite(params, true).revoked = true;
        send_invites_changed();
        return {};
    });

    // Resending only sends an email; nothing visible changes.
    demo.route("POST", "/json/invites/{invite_id}/resend", (params) => {
        access_invite(params, false);
        return {};
    });

    // ---------- Bots ----------

    function api_key_for(bot_id) {
        store().api_keys[bot_id] ??= random_key(32);
        return store().api_keys[bot_id];
    }

    function stream_by_name(name) {
        const sub = all_subs().find((s) => s.name === name);
        if (sub === undefined) {
            demo.error(`Invalid channel name '${name}'`);
        }
        return sub.name;
    }

    // zerver/views/users.py add_bot_backend
    demo.route("POST", "/json/bots", async (params) => {
        const bot_type = json_param(params, "bot_type", GENERIC_BOT);
        const config_data = json_param(params, "config_data", {}) ?? {};
        if (!("full_name" in params)) {
            demo.error("Missing 'full_name' argument");
        }
        if (!("short_name" in params)) {
            demo.error("Missing 'short_name' argument");
        }
        const interface_type = json_param(params, "interface_type", 1);
        const payload_url = json_param(params, "payload_url", "");
        if (typeof payload_url !== "string" || (payload_url !== "" && !is_valid_url(payload_url)) ||
            (payload_url === "" && "payload_url" in params)) {
            demo.error("Invalid payload_url: Value error, Not a URL");
        }
        const [short_name, email] = bot_email_for_short_name(params.short_name);
        let service_name = demo.param.str(params, "service_name");
        if (bot_type !== INCOMING_WEBHOOK_BOT) {
            service_name ||= short_name;
        }
        const full_name = check_full_name(params.full_name);
        if (bot_type === EMBEDDED_BOT && !demo.page_params.embedded_bots_enabled) {
            demo.error("Embedded bots are not enabled.");
        }
        if (email_in_use(email)) {
            demo.error("Email is already in use.");
        }
        check_bot_name_available(full_name, false);
        if (![GENERIC_BOT, INCOMING_WEBHOOK_BOT, OUTGOING_WEBHOOK_BOT, EMBEDDED_BOT].includes(bot_type) ||
            (bot_type === EMBEDDED_BOT && !demo.page_params.embedded_bots_enabled)) {
            demo.error("Invalid bot type");
        }
        if (![1, 2].includes(interface_type)) {
            demo.error("Invalid interface type");
        }
        const file = uploaded_file(params);
        const default_sending_stream =
            "default_sending_stream" in params ? stream_by_name(params.default_sending_stream) : null;
        const default_events_register_stream =
            "default_events_register_stream" in params
                ? stream_by_name(params.default_events_register_stream)
                : null;
        if (bot_type === EMBEDDED_BOT) {
            const embedded = (demo.state.realm_embedded_bots ?? []).find(
                (b) => b.name === service_name,
            );
            if (embedded === undefined) {
                demo.error("Invalid embedded bot name.");
            }
            const required = Object.keys(embedded.config ?? {});
            if (required.some((key) => !(key in config_data))) {
                demo.error("Invalid configuration data!");
            }
        }

        const user_id = demo.next_id();
        const avatar_url = file ? await avatar_data_url(file) : default_avatar_url(full_name, user_id);
        const person = {
            email,
            user_id,
            avatar_version: 1,
            is_admin: false,
            is_owner: false,
            is_guest: false,
            role: ROLE_MEMBER,
            is_bot: true,
            full_name,
            timezone: "",
            is_active: true,
            date_joined: iso_minutes(new Date()),
            delivery_email: email,
            is_imported_stub: false,
            avatar_url,
            bot_type,
            bot_owner_id: me().user_id,
        };
        const {is_active: _is_active, ...state_person} = person;
        demo.state.realm_users.push(state_person);
        demo.send_event({type: "realm_user", op: "add", person});
        send_group_members("add_members", group_by_name(SYSTEM_GROUP_FOR_ROLE[ROLE_MEMBER]), [
            user_id,
        ]);
        send_group_members("add_members", group_by_name(FULL_MEMBERS_GROUP), [user_id]);

        let services = [];
        if (bot_type === OUTGOING_WEBHOOK_BOT) {
            services = [{base_url: payload_url, interface: interface_type, token: random_key(32)}];
        } else if (bot_type === EMBEDDED_BOT) {
            services = [{service_name, config_data}];
        }
        const bot = {
            user_id,
            default_sending_stream,
            default_events_register_stream,
            default_all_public_streams: json_param(params, "default_all_public_streams", false),
            services,
        };
        demo.state.realm_bots ??= [];
        demo.state.realm_bots.push(bot);
        demo.send_event({type: "realm_bot", op: "add", bot});

        return {
            user_id,
            api_key: api_key_for(user_id),
            avatar_url,
            default_sending_stream,
            default_events_register_stream,
            default_all_public_streams: bot.default_all_public_streams,
        };
    });

    // zerver/views/users.py patch_bot_backend
    demo.route("PATCH", "/json/bots/{bot_id}", async (params) => {
        if (me().role === ROLE_GUEST) {
            demo.error("Not allowed for guest users", "UNAUTHORIZED_PRINCIPAL");
        }
        const bot = access_bot_by_id(path_int(params, "bot_id"));
        const bot_id = bot.user_id;

        // Validate the whole request before changing anything, as the
        // server's transaction would roll back on any error.
        let new_email;
        if ("short_name" in params) {
            const [, email] = bot_email_for_short_name(params.short_name);
            if (email !== bot.email) {
                if (email_in_use(email)) {
                    demo.error("Email address already in use");
                }
                new_email = email;
            }
        }
        let new_name;
        if ("full_name" in params) {
            const name = check_full_name(params.full_name, bot_id);
            if (name !== bot.full_name) {
                check_bot_name_available(name, false);
                new_name = name;
            }
        }
        const role = json_param(params, "role");
        const role_changes = role !== undefined && check_role_change(bot, role);

        const owner_id = json_param(params, "bot_owner_id");
        let new_owner;
        if (owner_id !== undefined && owner_id !== null && bot.bot_owner_id !== owner_id) {
            require_admin();
            const owner = get_user(owner_id);
            if (owner === undefined) {
                demo.error("Failed to change owner, no such user");
            }
            if (!is_active(owner)) {
                demo.error("Failed to change owner, user is deactivated");
            }
            if (owner.is_bot) {
                demo.error("Failed to change owner, bots can't own other bots");
            }
            new_owner = owner;
        }

        const service_payload_url = json_param(params, "service_payload_url");
        if (service_payload_url !== undefined &&
            (typeof service_payload_url !== "string" || !is_valid_url(service_payload_url))) {
            demo.error("Invalid service_payload_url: Value error, Not a URL");
        }
        const service_interface = json_param(params, "service_interface");
        const config_data = json_param(params, "config_data");
        if (service_payload_url !== undefined && bot.bot_type !== OUTGOING_WEBHOOK_BOT) {
            demo.error("Only outgoing-webhook bots have service_payload_url.");
        }
        if (service_interface !== undefined) {
            if (bot.bot_type !== OUTGOING_WEBHOOK_BOT) {
                demo.error("Only outgoing-webhook bots have service_interface.");
            }
            if (![1, 2].includes(service_interface)) {
                demo.error("Invalid interface type");
            }
        }
        if (config_data !== undefined && bot.bot_type !== EMBEDDED_BOT) {
            demo.error("Only embedded bots have config_data.");
        }
        const default_sending_stream =
            "default_sending_stream" in params
                ? params.default_sending_stream === ""
                    ? null
                    : stream_by_name(params.default_sending_stream)
                : undefined;
        const default_events_register_stream =
            "default_events_register_stream" in params
                ? params.default_events_register_stream === ""
                    ? null
                    : stream_by_name(params.default_events_register_stream)
                : undefined;
        const file = uploaded_file(params);

        if (new_email !== undefined) {
            send_person_update({user_id: bot_id, delivery_email: new_email});
            send_person_update({user_id: bot_id, new_email});
        }
        if (new_name !== undefined) {
            full_name_event(bot, new_name);
        }
        if (role_changes) {
            change_role(bot, role);
        }
        if (new_owner !== undefined) {
            send_person_update({user_id: bot_id, bot_owner_id: new_owner.user_id});
        }
        if (default_sending_stream !== undefined) {
            send_bot_update({user_id: bot_id, default_sending_stream});
        }
        if (default_events_register_stream !== undefined) {
            send_bot_update({user_id: bot_id, default_events_register_stream});
        }
        if ("default_all_public_streams" in params) {
            send_bot_update({
                user_id: bot_id,
                default_all_public_streams: json_param(params, "default_all_public_streams"),
            });
        }
        const service = bot_dict(bot_id)?.services?.[0];
        if (service !== undefined && (service_payload_url !== undefined || service_interface !== undefined)) {
            const updated = {
                base_url: service_payload_url ?? service.base_url,
                interface: service_interface ?? service.interface,
                token: service.token,
            };
            if (updated.base_url !== service.base_url || updated.interface !== service.interface) {
                send_bot_update({user_id: bot_id, services: [updated]});
            }
        }
        if (config_data !== undefined && service !== undefined) {
            send_bot_update({
                user_id: bot_id,
                services: [
                    {
                        service_name: service.service_name,
                        config_data: {...service.config_data, ...config_data},
                    },
                ],
            });
        }
        if (file) {
            avatar_event(bot, await avatar_data_url(file), "U");
        }
        return {};
    });

    // zerver/views/users.py deactivate_bot_backend
    demo.route("DELETE", "/json/bots/{bot_id}", (params) => {
        const bot = access_bot_by_id(path_int(params, "bot_id"));
        deactivate_user(bot, {cascade: false});
        return {};
    });

    demo.route("GET", "/json/bots/{bot_id}/api_key", (params) => {
        const bot = access_bot_by_id(path_int(params, "bot_id"));
        return {api_key: api_key_for(bot.user_id)};
    });

    demo.route("POST", "/json/bots/{bot_id}/api_key/regenerate", (params) => {
        const bot = access_bot_by_id(path_int(params, "bot_id"));
        store().api_keys[bot.user_id] = random_key(32);
        return {api_key: store().api_keys[bot.user_id]};
    });

    // zerver/views/users.py get_bots_backend
    demo.route("GET", "/json/bots", () => {
        const bots = demo.state.realm_users
            .filter((u) => u.is_bot && u.bot_owner_id === me().user_id)
            .map((u) => {
                const dict = bot_dict(u.user_id);
                return {
                    username: u.email,
                    full_name: u.full_name,
                    api_key: api_key_for(u.user_id),
                    avatar_url: u.avatar_url,
                    default_sending_stream: dict?.default_sending_stream ?? null,
                    default_events_register_stream: dict?.default_events_register_stream ?? null,
                    default_all_public_streams: dict?.default_all_public_streams ?? false,
                };
            });
        return {bots};
    });
})();

// Channel and user group handlers for the settings demo: the
// #channels and #groups overlays, plus personal subscription
// properties (also used by #settings/notifications).
//
// Each handler mirrors a view in zerver/views/streams.py or
// zerver/views/user_groups.py: the same validation errors, the same
// events as zerver/actions/{streams,user_groups}.py, and the same
// register-state changes as apply_event in zerver/lib/events.py.
"use strict";

(function () {
    const demo = window.ZulipDemo;

    const STREAM_GROUP_SETTINGS = [
        "can_add_subscribers_group",
        "can_administer_channel_group",
        "can_create_topic_group",
        "can_delete_any_message_group",
        "can_delete_own_message_group",
        "can_move_messages_out_of_channel_group",
        "can_move_messages_within_channel_group",
        "can_remove_subscribers_group",
        "can_resolve_topics_group",
        "can_send_message_group",
        "can_subscribe_group",
    ];
    const USER_GROUP_SETTINGS = [
        "can_add_members_group",
        "can_join_group",
        "can_leave_group",
        "can_manage_group",
        "can_mention_group",
        "can_remove_members_group",
    ];
    const SUBSCRIPTION_BOOLEAN_PROPERTIES = new Set([
        "in_home_view",
        "is_muted",
        "desktop_notifications",
        "audible_notifications",
        "push_notifications",
        "email_notifications",
        "pin_to_top",
        "wildcard_mentions_notify",
    ]);
    const TOPICS_POLICIES = ["inherit", "allow_empty_topic", "disable_empty_topic", "empty_topic_only"];
    // zerver/lib/stream_color.py
    const STREAM_ASSIGNMENT_COLORS = [
        "#76ce90", "#fae589", "#a6c7e5", "#e79ab5", "#bfd56f", "#f4ae55", "#b0a5fd", "#addfe5",
        "#f5ce6e", "#c2726a", "#94c849", "#bd86e5", "#ee7e4a", "#a6dcbf", "#95a5fd", "#53a063",
        "#9987e1", "#e4523d", "#c2c2c2", "#4f8de4", "#c6a8ad", "#e7cc4d", "#c8bebf", "#a47462",
    ];
    const MAX_GROUP_NAME_LENGTH = 100;
    const INVALID_GROUP_NAME_PREFIXES = ["@", "role:", "user:", "stream:", "channel:"];
    const ANNOUNCEMENT_CHANNEL_SETTINGS = [
        "moderation_request_channel_id",
        "new_stream_announcements_stream_id",
        "signup_announcements_stream_id",
        "zulip_update_announcements_stream_id",
    ];

    // ---------- Seed data ----------

    // The capture has one custom group and no archived or
    // unsubscribed channels, so the overlays' tabs would look empty.
    demo.init_extra((state) => {
        const date_created = state.realm_user_groups.find((g) => g.name === "role:everyone")
            ?.date_created ?? demo.now();
        const group = (id, name, description, members, subgroups, extra = {}) => ({
            id,
            name,
            creator_id: 9,
            date_created,
            description,
            members,
            direct_subgroup_ids: subgroups,
            is_system_group: false,
            can_add_members_group: {direct_members: [9], direct_subgroups: []},
            can_join_group: system_group_id(state, "role:nobody"),
            can_leave_group: system_group_id(state, "role:everyone"),
            can_manage_group: {direct_members: [9], direct_subgroups: []},
            can_mention_group: system_group_id(state, "role:everyone"),
            can_remove_members_group: system_group_id(state, "role:nobody"),
            deactivated: false,
            ...extra,
        });
        const seeded_groups = [
            group(30, "backend", "Server and API developers", [6, 7, 9, 11], []),
            group(31, "frontend", "Web and mobile app developers", [8, 12, 14], []),
            group(32, "engineering", "Everyone who works on the product", [10], [30, 31]),
            group(33, "support-team", "People who answer customer questions", [9, 13, 15], []),
            group(34, "launch-2024", "Coordinated the 2024 launch", [7, 8, 9], [], {
                deactivated: true,
            }),
        ];
        const taken = new Set(state.realm_user_groups.map((g) => g.name));
        for (const g of seeded_groups) {
            if (!taken.has(g.name) && !state.realm_user_groups.some((x) => x.id === g.id)) {
                state.realm_user_groups.push(g);
            }
        }
        state.realm_user_groups.sort((a, b) => a.id - b.id);

        const template = state.subscriptions.find((sub) => !sub.invite_only);
        if (template === undefined) {
            return;
        }
        const names = new Set(
            [...state.subscriptions, ...state.unsubscribed, ...state.never_subscribed].map((s) =>
                s.name.toLowerCase(),
            ),
        );
        const stream_fields = (stream_id, name, description, subscribers) => ({
            ...stream_dict(template),
            stream_id,
            name,
            description,
            rendered_description: demo.render_markdown(description),
            creator_id: 9,
            first_message_id: null,
            folder_id: null,
            is_recently_active: false,
            stream_weekly_traffic: null,
            subscriber_count: subscribers.length,
            subscribers,
        });
        if (!names.has("random")) {
            state.never_subscribed.push(
                stream_fields(50, "random", "Links, jokes and everything off topic", [
                    6, 7, 8, 12, 14,
                ]),
            );
        }
        if (!names.has("offsite 2025")) {
            state.subscriptions.push({
                ...stream_fields(51, "offsite 2025", "Planning for the 2025 team offsite", [
                    7, 8, 9, 10, 11,
                ]),
                ...personal_defaults("#bd86e5"),
                is_archived: true,
            });
        }

        // The capture comes from a server created minutes earlier, so
        // every channel has no traffic yet and would be labeled "New".
        for (const record of [
            ...state.subscriptions,
            ...state.unsubscribed,
            ...state.never_subscribed,
        ]) {
            if (record.stream_weekly_traffic === null) {
                record.stream_weekly_traffic =
                    (record.subscriber_count ?? 1) * 6 + (record.stream_id % 7);
            }
        }
    });

    function system_group_id(state, name) {
        return state.realm_user_groups.find((g) => g.is_system_group && g.name === name)?.id;
    }

    // ---------- State helpers ----------

    const state = () => demo.state;

    function extra() {
        // Saved demos from before this file existed have no entry.
        demo.extra.channels_groups ??= {email_tokens: {}};
        return demo.extra.channels_groups;
    }

    function all_stream_records() {
        return [...state().subscriptions, ...state().unsubscribed, ...state().never_subscribed];
    }

    function find_stream(stream_id) {
        return all_stream_records().find((s) => s.stream_id === stream_id);
    }

    function find_stream_by_name(name) {
        const lower = name.toLowerCase();
        return all_stream_records().find((s) => s.name.toLowerCase() === lower);
    }

    function is_subscribed(stream_id) {
        return state().subscriptions.some((s) => s.stream_id === stream_id);
    }

    function subscriber_key(record) {
        return "partial_subscribers" in record && !("subscribers" in record)
            ? "partial_subscribers"
            : "subscribers";
    }

    function get_subscribers(stream_id) {
        const record = find_stream(stream_id);
        return new Set(record?.[subscriber_key(record)] ?? []);
    }

    function active_user(user_id) {
        return state().realm_users.find((u) => u.user_id === user_id);
    }

    // Keeps subscriber_count as a fresh register would report it;
    // apply_event leaves it alone.
    function refresh_subscriber_count(stream_id) {
        for (const record of all_stream_records()) {
            if (record.stream_id === stream_id) {
                record.subscriber_count = (record[subscriber_key(record)] ?? []).filter(
                    (id) => active_user(id) !== undefined,
                ).length;
            }
        }
    }

    // The Stream.API_FIELDS part of a subscription record.
    function stream_dict(record) {
        const result = {};
        for (const key of [
            ...STREAM_GROUP_SETTINGS,
            "creator_id",
            "date_created",
            "default_push_notifications",
            "description",
            "first_message_id",
            "folder_id",
            "history_public_to_subscribers",
            "invite_only",
            "is_announcement_only",
            "is_archived",
            "is_recently_active",
            "is_web_public",
            "message_retention_days",
            "name",
            "rendered_description",
            "stream_id",
            "stream_post_policy",
            "stream_weekly_traffic",
            "subscriber_count",
            "topics_policy",
        ]) {
            result[key] = structuredClone(record[key] ?? null);
        }
        return result;
    }

    function personal_defaults(color) {
        return {
            audible_notifications: null,
            color,
            desktop_notifications: null,
            email_notifications: null,
            in_home_view: true,
            is_muted: false,
            pin_to_top: false,
            push_notifications: null,
            web_left_sidebar_topics_order: 0,
            wildcard_mentions_notify: null,
        };
    }

    function pick_color() {
        const used = new Set(state().subscriptions.map((s) => s.color));
        const available = STREAM_ASSIGNMENT_COLORS.filter((c) => !used.has(c));
        const choices = available.length > 0 ? available : STREAM_ASSIGNMENT_COLORS;
        return choices[state().subscriptions.length % choices.length];
    }

    function find_group(group_id) {
        return state().realm_user_groups.find((g) => g.id === group_id);
    }

    // ---------- apply_event ----------

    // Mirrors zerver/lib/events.py apply_event for the events this
    // file sends, so the saved register state matches a reload.
    function apply_event(event) {
        const s = state();
        const same_name = (record) => record.name.toLowerCase() === event.name?.toLowerCase();
        switch (`${event.type}/${event.op ?? ""}`) {
            case "stream/create":
                for (const stream of event.streams) {
                    s.never_subscribed.push({...structuredClone(stream), subscribers: []});
                }
                s.never_subscribed.sort((a, b) => a.name.localeCompare(b.name));
                break;
            case "stream/update":
                for (const record of all_stream_records()) {
                    if (!same_name(record)) {
                        continue;
                    }
                    record[event.property] = structuredClone(event.value);
                    if (event.property === "description") {
                        record.rendered_description = event.rendered_description;
                    }
                    if (event.history_public_to_subscribers !== undefined) {
                        record.history_public_to_subscribers = event.history_public_to_subscribers;
                    }
                    if (event.is_web_public !== undefined) {
                        record.is_web_public = event.is_web_public;
                    }
                }
                break;
            case "subscription/add": {
                const added = new Set(event.subscriptions.map((sub) => sub.stream_id));
                const existing = new Set(s.subscriptions.map((sub) => sub.stream_id));
                for (const sub of event.subscriptions) {
                    if (!existing.has(sub.stream_id)) {
                        s.subscriptions.push(structuredClone(sub));
                    }
                }
                s.unsubscribed = s.unsubscribed.filter((sub) => !added.has(sub.stream_id));
                s.never_subscribed = s.never_subscribed.filter((sub) => !added.has(sub.stream_id));
                break;
            }
            case "subscription/remove": {
                const removed = new Set(event.subscriptions.map((sub) => sub.stream_id));
                const removed_subs = s.subscriptions.filter((sub) => removed.has(sub.stream_id));
                for (const sub of removed_subs) {
                    const key = subscriber_key(sub);
                    sub[key] = (sub[key] ?? []).filter((id) => id !== s.user_id);
                }
                s.unsubscribed.push(...removed_subs);
                s.subscriptions = s.subscriptions.filter((sub) => !removed.has(sub.stream_id));
                break;
            }
            case "subscription/update":
                for (const sub of s.subscriptions) {
                    if (sub.stream_id === event.stream_id) {
                        sub[event.property] = event.value;
                    }
                }
                break;
            case "subscription/peer_add":
            case "subscription/peer_remove": {
                const stream_ids = new Set(event.stream_ids);
                for (const record of all_stream_records()) {
                    if (!stream_ids.has(record.stream_id)) {
                        continue;
                    }
                    const key = subscriber_key(record);
                    const ids = new Set(record[key] ?? []);
                    for (const user_id of event.user_ids) {
                        if (event.op === "peer_add") {
                            ids.add(user_id);
                        } else {
                            ids.delete(user_id);
                        }
                    }
                    record[key] = [...ids].sort((a, b) => a - b);
                }
                break;
            }
            case "default_streams/":
                s.realm_default_streams = [...event.default_streams];
                break;
            case "default_stream_groups/":
                s.realm_default_stream_groups = structuredClone(event.default_stream_groups);
                break;
            case "realm/update_dict":
                for (const [key, value] of Object.entries(event.data)) {
                    s[`realm_${key}`] = value;
                }
                break;
            case "user_group/add":
                s.realm_user_groups.push(structuredClone(event.group));
                s.realm_user_groups.sort((a, b) => a.id - b.id);
                break;
            case "user_group/update":
                Object.assign(find_group(event.group_id), structuredClone(event.data));
                break;
            case "user_group/add_members": {
                const group = find_group(event.group_id);
                group.members = [...group.members, ...event.user_ids].sort((a, b) => a - b);
                break;
            }
            case "user_group/remove_members": {
                const group = find_group(event.group_id);
                group.members = group.members.filter((id) => !event.user_ids.includes(id));
                break;
            }
            case "user_group/add_subgroups": {
                const group = find_group(event.group_id);
                group.direct_subgroup_ids = [
                    ...group.direct_subgroup_ids,
                    ...event.direct_subgroup_ids,
                ].sort((a, b) => a - b);
                break;
            }
            case "user_group/remove_subgroups": {
                const group = find_group(event.group_id);
                group.direct_subgroup_ids = group.direct_subgroup_ids.filter(
                    (id) => !event.direct_subgroup_ids.includes(id),
                );
                break;
            }
            default:
                throw new Error(`apply_event: unhandled ${event.type}/${event.op}`);
        }
    }

    // Applies events to the register state and queues them for the
    // client, like send_event plus the client's own apply_event.
    function emit(...events) {
        for (const event of events) {
            apply_event(event);
        }
        demo.send_event(...events.map((event) => structuredClone(event)));
    }

    // ---------- Parameter parsing ----------

    function json_param(params, name, fallback) {
        if (!(name in params)) {
            return fallback;
        }
        const value = params[name];
        if (typeof value !== "string") {
            return value;
        }
        try {
            return JSON.parse(value);
        } catch {
            demo.error(`Argument "${name}" is not valid JSON.`);
        }
        return undefined;
    }

    function bool_param(params, name, fallback) {
        const value = json_param(params, name, fallback);
        if (value !== fallback && typeof value !== "boolean") {
            demo.error(`${name} is not a boolean`);
        }
        return value;
    }

    function check_color(name, value) {
        if (!/^#([a-fA-F0-9]{3,6})$/.test(String(value))) {
            demo.error(`${name} is not a valid hex color code`);
        }
        return String(value);
    }

    function check_description(value) {
        if (value === undefined) {
            return undefined;
        }
        const max = state().max_stream_description_length ?? 1024;
        if (value.length > max) {
            demo.error(`description is too long (limit: ${max} characters)`);
        }
        // Newlines are not allowed in channel descriptions.
        return value.replaceAll("\n", " ");
    }

    function check_stream_name(name) {
        if (name.trim() === "") {
            demo.error("Channel name can't be empty.");
        }
        const max = state().max_stream_name_length ?? 60;
        if (name.length > max) {
            demo.error(`Channel name too long (limit: ${max} characters).`);
        }
        const bad = /[\u0000-\u001F\u007F-\u009F￾￿]/.exec(name);
        if (bad) {
            demo.error(`Invalid character in channel name, at position ${bad.index + 1}.`);
        }
    }

    function check_stream_name_available(name) {
        check_stream_name(name);
        if (find_stream_by_name(name) !== undefined) {
            demo.error(`Channel '${name}' already exists`, "CHANNEL_ALREADY_EXISTS", 409, {
                channel_name: name,
            });
        }
    }

    function parse_retention(value) {
        if (value === "realm_default") {
            return null;
        }
        if (value === "unlimited") {
            return -1;
        }
        if (!Number.isInteger(value) || value <= 0) {
            demo.error(`Bad value for 'message_retention_days': ${value}`);
        }
        return value;
    }

    function parse_topics_policy(value) {
        if (value === undefined || value === null) {
            return undefined;
        }
        if (!TOPICS_POLICIES.includes(value)) {
            demo.error("Invalid topics_policy");
        }
        return value;
    }

    function check_folder(folder_id) {
        if (folder_id === null) {
            return null;
        }
        if (!(state().channel_folders ?? []).some((f) => f.id === folder_id)) {
            demo.error("Invalid channel folder ID");
        }
        return folder_id;
    }

    function users_from_principals(principals) {
        return principals.map((principal) => {
            const user = state().realm_users.find((u) =>
                typeof principal === "number" ? u.user_id === principal : u.email === principal,
            );
            if (user === undefined) {
                demo.error("No such user");
            }
            return user.user_id;
        });
    }

    function users_from_ids(user_ids) {
        for (const user_id of user_ids) {
            if (active_user(user_id) === undefined) {
                demo.error(`Invalid user ID: ${user_id}`);
            }
        }
        return user_ids;
    }

    // ---------- Group setting values ----------

    // zerver/lib/user_groups.py parse_group_setting_value
    function parse_group_setting_value(value) {
        if (typeof value === "number") {
            return value;
        }
        if (
            value === null ||
            typeof value !== "object" ||
            !Array.isArray(value.direct_members) ||
            !Array.isArray(value.direct_subgroups)
        ) {
            demo.error("Invalid user group setting value");
        }
        if (value.direct_members.length === 0 && value.direct_subgroups.length === 1) {
            return value.direct_subgroups[0];
        }
        if (value.direct_members.length === 0 && value.direct_subgroups.length === 0) {
            return system_group_id(state(), "role:nobody");
        }
        return {
            direct_members: [...value.direct_members],
            direct_subgroups: [...value.direct_subgroups],
        };
    }

    function group_setting_values_equal(a, b) {
        if (typeof a === "number" || typeof b === "number") {
            return a === b;
        }
        const same = (x, y) => x.length === y.length && new Set([...x, ...y]).size === x.length;
        return (
            same([...new Set(a.direct_members)], [...new Set(b.direct_members)]) &&
            same([...new Set(a.direct_subgroups)], [...new Set(b.direct_subgroups)])
        );
    }

    function check_group_setting_value(value) {
        const group_ids = typeof value === "number" ? [value] : value.direct_subgroups;
        for (const group_id of group_ids) {
            const group = find_group(group_id);
            if (group === undefined) {
                demo.error("Invalid user group");
            }
            if (group.deactivated) {
                demo.error("User group is deactivated.");
            }
        }
        if (typeof value !== "number") {
            users_from_ids(value.direct_members);
        }
        return value;
    }

    // A {new, old} change request, as sent by PATCH endpoints. Returns
    // the new value, or undefined if nothing changes.
    function group_setting_change(params, name, current) {
        const request = json_param(params, name, undefined);
        if (request === undefined) {
            return undefined;
        }
        if (request === null || typeof request !== "object" || !("new" in request)) {
            demo.error(`${name} is not a dict`);
        }
        const new_value = parse_group_setting_value(request.new);
        if (request.old !== undefined) {
            const expected = parse_group_setting_value(request.old);
            if (!group_setting_values_equal(expected, current)) {
                demo.error(
                    "'old' value does not match the expected value.",
                    "EXPECTATION_MISMATCH",
                    400,
                    {field_name: "old"},
                );
            }
        }
        if (group_setting_values_equal(current, new_value)) {
            return undefined;
        }
        return check_group_setting_value(new_value);
    }

    // zerver/lib/streams.py get_stream_post_policy_value_based_on_group_setting
    function stream_post_policy_for(value) {
        if (typeof value !== "number") {
            return 1;
        }
        const name = find_group(value)?.name;
        return (
            {
                "role:everyone": 1,
                "role:administrators": 2,
                "role:fullmembers": 3,
                "role:moderators": 4,
            }[name] ?? 1
        );
    }

    // ---------- Channels: reads ----------

    demo.route("GET", "/json/users/me/subscriptions", (params) => {
        const include_subscribers = params.include_subscribers === "true";
        return {
            subscriptions: state().subscriptions.map((sub) => {
                const copy = structuredClone(sub);
                if (!include_subscribers) {
                    delete copy.subscribers;
                    delete copy.partial_subscribers;
                }
                return copy;
            }),
        };
    });

    demo.route("GET", "/json/streams", () => ({
        streams: all_stream_records().map((record) => ({
            ...stream_dict(record),
            is_default: state().realm_default_streams.includes(record.stream_id),
        })),
    }));

    function access_stream(stream_id_param) {
        const stream_id = Number(stream_id_param);
        const record = find_stream(stream_id);
        if (record === undefined) {
            demo.error("Invalid channel ID");
        }
        return record;
    }

    demo.route("GET", "/json/streams/{stream_id}", (params) => ({
        stream: stream_dict(access_stream(params.stream_id)),
    }));

    demo.route("GET", "/json/streams/{stream_id}/members", (params) => {
        const record = access_stream(params.stream_id);
        return {subscribers: [...get_subscribers(record.stream_id)].sort((a, b) => a - b)};
    });

    demo.route("GET", "/json/users/{user_id}/channels", (params) => {
        const user_id = Number(params.user_id);
        if (demo.find_user(user_id) === undefined) {
            demo.error("No such user");
        }
        return {
            subscribed_channel_ids: all_stream_records()
                .filter((record) => get_subscribers(record.stream_id).has(user_id))
                .map((record) => record.stream_id),
        };
    });

    demo.route("GET", "/json/users/{user_id}/subscriptions/{stream_id}", (params) => {
        const record = access_stream(params.stream_id);
        return {is_subscribed: get_subscribers(record.stream_id).has(Number(params.user_id))};
    });

    demo.route("GET", "/json/get_stream_id", (params) => {
        const record = find_stream_by_name(String(params.stream ?? ""));
        if (record === undefined) {
            demo.error(`Invalid channel name '${params.stream}'`);
        }
        return {stream_id: record.stream_id};
    });

    // The real server encodes a random token in the address for the
    // email gateway; the token stays fixed per channel and sender.
    demo.route("GET", "/json/streams/{stream_id}/email_address", (params) => {
        const record = access_stream(params.stream_id);
        if (record.is_archived) {
            demo.error("Invalid channel ID");
        }
        const sender_id = json_param(params, "sender_id", null);
        const is_known_sender = (id) =>
            demo.find_user(id) !== undefined ||
            (state().cross_realm_bots ?? []).some((bot) => bot.user_id === id);
        if (sender_id !== null && !is_known_sender(sender_id)) {
            demo.error("No such bot");
        }
        const key = `${record.stream_id}:${sender_id ?? "gateway"}`;
        const tokens = extra().email_tokens;
        tokens[key] ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
            b.toString(16).padStart(2, "0"),
        ).join("");
        const ascii = record.name.replaceAll(/\W+/g, "-");
        const slug = ascii
            .normalize("NFKD")
            .replaceAll(/[^\w-]/g, "")
            .toLowerCase();
        const name_part = slug.length === ascii.length && slug !== "" ? `${slug}.` : "";
        return {email: `${name_part}${tokens[key]}.show-sender@zulip.example.com`};
    });

    // ---------- Channels: subscribe and create ----------

    function new_stream_record(name, description, options) {
        const s = state();
        const group_values = {};
        const everyone = system_group_id(s, "role:everyone");
        const nobody = system_group_id(s, "role:nobody");
        const admins = system_group_id(s, "role:administrators");
        // Defaults from Stream.stream_permission_group_settings.
        const defaults = {
            can_add_subscribers_group: nobody,
            can_administer_channel_group: {direct_members: [s.user_id], direct_subgroups: []},
            can_create_topic_group: everyone,
            can_delete_any_message_group: nobody,
            can_delete_own_message_group: nobody,
            can_move_messages_out_of_channel_group: nobody,
            can_move_messages_within_channel_group: nobody,
            can_remove_subscribers_group: admins,
            can_resolve_topics_group: nobody,
            can_send_message_group: everyone,
            can_subscribe_group: nobody,
        };
        for (const setting of STREAM_GROUP_SETTINGS) {
            group_values[setting] = options.group_settings[setting] ?? defaults[setting];
        }
        const stream_post_policy = stream_post_policy_for(group_values.can_send_message_group);
        return {
            ...group_values,
            creator_id: s.user_id,
            date_created: demo.now(),
            default_push_notifications: options.default_push_notifications,
            description,
            first_message_id: null,
            folder_id: options.folder_id,
            history_public_to_subscribers: options.history_public_to_subscribers,
            invite_only: options.invite_only,
            is_announcement_only: stream_post_policy === 2,
            is_archived: false,
            is_recently_active: true,
            is_web_public: options.is_web_public,
            message_retention_days: options.message_retention_days,
            name,
            rendered_description: demo.render_markdown(description),
            stream_id: demo.next_id(),
            stream_post_policy,
            stream_weekly_traffic: null,
            subscriber_count: 0,
            topics_policy: options.topics_policy ?? "inherit",
        };
    }

    function set_default_streams(stream_ids) {
        emit({type: "default_streams", default_streams: stream_ids});
    }

    demo.route("POST", "/json/users/me/subscriptions", (params) => {
        const s = state();
        const streams_raw = json_param(params, "subscriptions", undefined);
        if (!Array.isArray(streams_raw)) {
            demo.error("Missing 'subscriptions' argument");
        }
        const principals = json_param(params, "principals", []);
        const invite_only = bool_param(params, "invite_only", false);
        const is_web_public = bool_param(params, "is_web_public", false);
        const is_default_stream = bool_param(params, "is_default_stream", false);
        const history_param = bool_param(params, "history_public_to_subscribers", null);
        const default_push_notifications = bool_param(params, "default_push_notifications", false);
        const authorization_errors_fatal = bool_param(params, "authorization_errors_fatal", true);
        const send_new_subscription_messages = bool_param(
            params,
            "send_new_subscription_messages",
            true,
        );
        const retention_raw = json_param(params, "message_retention_days", "realm_default");
        const topics_policy = parse_topics_policy(json_param(params, "topics_policy", null));
        const folder_param = json_param(params, "folder_id", null);
        const folder_id = folder_param === null ? null : check_folder(folder_param);

        const group_settings = {};
        for (const setting of STREAM_GROUP_SETTINGS) {
            const value = json_param(params, setting, undefined);
            if (value !== undefined && value !== null) {
                group_settings[setting] = check_group_setting_value(
                    parse_group_setting_value(value),
                );
            }
        }

        // Validate everything before changing anything, like the
        // server's transaction.
        const requested = streams_raw.map((item) => {
            if (item === null || typeof item !== "object" || typeof item.name !== "string") {
                demo.error("subscriptions[0] is not a dict");
            }
            return {
                name: item.name.trim(),
                color: item.color === undefined || item.color === null
                    ? undefined
                    : check_color("color", item.color),
                description: check_description(item.description ?? undefined),
            };
        });
        const to_create = [];
        const existing = [];
        for (const item of requested) {
            const record = find_stream_by_name(item.name);
            if (record === undefined) {
                to_create.push(item);
            } else {
                existing.push({item, record});
            }
        }

        let history_public_to_subscribers = history_param;
        if (to_create.length > 0) {
            for (const item of to_create) {
                check_stream_name(item.name);
            }
            if (is_web_public && !(s.server_web_public_streams_enabled && s.realm_enable_spectator_access)) {
                demo.error("Web-public channels are not enabled.");
            }
            if (is_default_stream && invite_only) {
                demo.error("A default channel cannot be private.");
            }
            history_public_to_subscribers ??= !invite_only;
            if (is_web_public && (invite_only || !history_public_to_subscribers)) {
                demo.error("Invalid parameters");
            }
            if (!invite_only && !history_public_to_subscribers) {
                demo.error("Invalid parameters");
            }
            if (
                !history_public_to_subscribers &&
                (group_settings.can_create_topic_group ?? system_group_id(s, "role:everyone")) !==
                    system_group_id(s, "role:everyone")
            ) {
                demo.error(
                    "Unsupported parameter combination: history_public_to_subscribers, can_create_topic_group",
                    "BAD_REQUEST",
                    400,
                    {parameters: "history_public_to_subscribers, can_create_topic_group"},
                );
            }
        }
        const message_retention_days = parse_retention(retention_raw);

        const unauthorized = existing.filter(({record}) => record.is_archived);
        if (unauthorized.length > 0 && authorization_errors_fatal) {
            demo.error(`Unable to access channel (${unauthorized[0].record.name}).`);
        }

        const subscriber_ids =
            principals.length > 0 ? users_from_principals(principals) : [s.user_id];

        // Create the new channels. Organization owners and admins get
        // the creation event for private channels too.
        const created = [];
        for (const item of to_create) {
            const record = new_stream_record(item.name, item.description ?? "", {
                group_settings,
                default_push_notifications,
                folder_id,
                history_public_to_subscribers,
                invite_only,
                is_web_public,
                message_retention_days,
                topics_policy,
            });
            created.push({item, record});
            emit({type: "stream", op: "create", streams: [stream_dict(record)]});
        }
        if (is_default_stream && created.length > 0) {
            set_default_streams([
                ...s.realm_default_streams,
                ...created.map(({record}) => record.stream_id),
            ]);
        }

        const subscribed = {};
        const already_subscribed = {};
        const color_map = new Map(
            requested.filter((item) => item.color).map((item) => [item.name, item.color]),
        );
        const targets = [
            ...created,
            ...existing.filter(({record}) => !record.is_archived),
        ];
        for (const {item, record} of targets) {
            const stream_id = record.stream_id;
            const current = get_subscribers(stream_id);
            const added = subscriber_ids.filter((id) => !current.has(id));
            for (const user_id of subscriber_ids) {
                const bucket = current.has(user_id) ? already_subscribed : subscribed;
                (bucket[String(user_id)] ??= []).push(record.name);
            }
            if (added.length === 0) {
                continue;
            }
            const all_subscribers = [...new Set([...current, ...added])].sort((a, b) => a - b);
            if (added.includes(s.user_id)) {
                // The current user gets the full subscription object.
                const previous = s.unsubscribed.find((sub) => sub.stream_id === stream_id);
                const personal = previous
                    ? Object.fromEntries(
                          Object.keys(personal_defaults("")).map((key) => [key, previous[key]]),
                      )
                    : personal_defaults(color_map.get(item.name) ?? pick_color());
                const fresh = find_stream(stream_id);
                const sub = {
                    ...stream_dict(fresh),
                    ...personal,
                    subscriber_count: all_subscribers.filter((id) => active_user(id)).length,
                    subscribers: all_subscribers,
                };
                emit({type: "subscription", op: "add", subscriptions: [sub]});
            }
            const others = added.filter((id) => id !== s.user_id);
            if (others.length > 0 && !added.includes(s.user_id)) {
                emit({
                    type: "subscription",
                    op: "peer_add",
                    stream_ids: [stream_id],
                    user_ids: others.sort((a, b) => a - b),
                });
            }
            refresh_subscriber_count(stream_id);
        }

        const result = {subscribed, already_subscribed};
        if (send_new_subscription_messages) {
            result.new_subscription_messages_sent =
                Object.keys(subscribed).length <= (s.max_bulk_subscription_messages ?? 100);
        }
        if (!authorization_errors_fatal) {
            result.unauthorized = unauthorized.map(({record}) => record.name);
        }
        return result;
    });

    // ---------- Channels: unsubscribe ----------

    demo.route("DELETE", "/json/users/me/subscriptions", (params) => {
        const s = state();
        const names = json_param(params, "subscriptions", undefined);
        if (!Array.isArray(names)) {
            demo.error("Missing 'subscriptions' argument");
        }
        const principals = json_param(params, "principals", null);
        const user_ids =
            principals && principals.length > 0 ? users_from_principals(principals) : [s.user_id];

        const missing = names.filter((name) => find_stream_by_name(String(name).trim()) === undefined);
        if (missing.length > 0) {
            demo.error(`Channel(s) (${missing.join(", ")}) do not exist`);
        }
        const removed = [];
        const not_removed = [];
        for (const name of names) {
            const record = find_stream_by_name(String(name).trim());
            const current = get_subscribers(record.stream_id);
            const leaving = user_ids.filter((id) => current.has(id));
            for (const user_id of user_ids) {
                (current.has(user_id) ? removed : not_removed).push(record.name);
            }
            if (leaving.length === 0) {
                continue;
            }
            const others = leaving.filter((id) => id !== s.user_id);
            if (others.length > 0) {
                emit({
                    type: "subscription",
                    op: "peer_remove",
                    stream_ids: [record.stream_id],
                    user_ids: others.sort((a, b) => a - b),
                });
            }
            if (leaving.includes(s.user_id)) {
                emit({
                    type: "subscription",
                    op: "remove",
                    subscriptions: [{name: record.name, stream_id: record.stream_id}],
                });
            }
            refresh_subscriber_count(record.stream_id);
        }
        const result = {removed, not_removed};
        if (bool_param(params, "send_messages_to_removed_subscribers", true)) {
            result.messages_sent_to_removed_subscribers = false;
        }
        return result;
    });

    // ---------- Channels: personal subscription properties ----------

    function change_subscription_property(stream_id, property, value) {
        if (property === "color") {
            value = check_color("color", value);
        } else if (SUBSCRIPTION_BOOLEAN_PROPERTIES.has(property)) {
            if (typeof value !== "boolean") {
                demo.error(`${property} is not a boolean`);
            }
        } else if (property === "web_left_sidebar_topics_order") {
            if (![0, 1, 2].includes(value)) {
                demo.error(`Invalid ${property}`);
            }
        } else {
            demo.error(`Unknown subscription property: ${property}`);
        }
        return {stream_id, property, value};
    }

    function apply_subscription_changes(changes) {
        // Validate the whole batch first, as the server does in its
        // request parsing.
        for (const {stream_id} of changes) {
            const record = find_stream(stream_id);
            if (record === undefined || record.is_archived) {
                demo.error("Invalid channel ID");
            }
            if (!is_subscribed(stream_id)) {
                demo.error(`Not subscribed to channel ID ${stream_id}`);
            }
        }
        for (const {stream_id, property, value} of changes) {
            // in_home_view is the legacy API name for !is_muted.
            const db_property = property === "in_home_view" ? "is_muted" : property;
            const db_value = property === "in_home_view" ? !value : value;
            if (db_property === "is_muted") {
                emit({
                    type: "subscription",
                    op: "update",
                    property: "in_home_view",
                    value: !db_value,
                    stream_id,
                });
            }
            emit({
                type: "subscription",
                op: "update",
                property: db_property,
                value: db_value,
                stream_id,
            });
        }
    }

    demo.route("POST", "/json/users/me/subscriptions/properties", (params) => {
        const data = json_param(params, "subscription_data", undefined);
        if (!Array.isArray(data)) {
            demo.error("Missing 'subscription_data' argument");
        }
        const changes = data.map((item) => {
            if (item === null || typeof item !== "object" || !Number.isInteger(item.stream_id)) {
                demo.error("subscription_data[0] is not a dict");
            }
            return change_subscription_property(item.stream_id, String(item.property), item.value);
        });
        apply_subscription_changes(changes);
        return {};
    });

    demo.route("PATCH", "/json/users/me/subscriptions/{stream_id}", (params) => {
        const property = demo.param.str(params, "property", "");
        // Like the server: JSON when it parses, else the raw string.
        const value = demo.param.json(params, "value", undefined);
        apply_subscription_changes([
            change_subscription_property(Number(params.stream_id), property, value),
        ]);
        return {};
    });

    // ---------- Channels: edit ----------

    function stream_update_event(record, property, value, extra_fields = {}) {
        return {
            type: "stream",
            op: "update",
            property,
            value,
            stream_id: record.stream_id,
            name: record.name,
            ...extra_fields,
        };
    }

    demo.route("PATCH", "/json/streams/{stream_id}", (params) => {
        const s = state();
        const record = access_stream(params.stream_id);
        const stream_id = record.stream_id;

        const is_private = bool_param(params, "is_private", null);
        const is_web_public = bool_param(params, "is_web_public", null);
        const history_param = bool_param(params, "history_public_to_subscribers", null);
        const is_default_stream = bool_param(params, "is_default_stream", null);
        const is_archived = bool_param(params, "is_archived", null);
        const default_push_notifications = bool_param(params, "default_push_notifications", null);
        const description = check_description(demo.param.str(params, "description", undefined));
        const new_name_raw = demo.param.str(params, "new_name", undefined);
        const retention_raw = json_param(params, "message_retention_days", null);
        // Sent as JSON on create but as a plain string here.
        const topics_policy = parse_topics_policy(demo.param.json(params, "topics_policy", undefined));
        const folder_given = "folder_id" in params;
        const folder_id = folder_given ? check_folder(json_param(params, "folder_id", null)) : undefined;

        const proposed_is_private = is_private ?? record.invite_only;
        const proposed_is_web_public = is_web_public ?? record.is_web_public;
        const proposed_is_default =
            is_default_stream ?? s.realm_default_streams.includes(stream_id);
        let proposed_history = history_param;
        if (proposed_history === null) {
            proposed_history =
                is_private === null ? record.history_public_to_subscribers : !is_private;
        }

        if (proposed_is_web_public && !proposed_history) {
            demo.error("Invalid parameters");
        }
        if (proposed_is_web_public && proposed_is_private) {
            demo.error("Invalid parameters");
        }
        if (!proposed_is_private && !proposed_history) {
            demo.error("Invalid parameters");
        }
        if (proposed_is_private && proposed_is_default) {
            demo.error("A default channel cannot be private.");
        }
        if (!proposed_is_private && s.realm_moderation_request_channel_id === stream_id) {
            demo.error("Moderation request channel must be private.");
        }
        if (is_web_public && !(s.server_web_public_streams_enabled && s.realm_enable_spectator_access)) {
            demo.error("Web-public channels are not enabled.");
        }

        // Parse every group setting up front so an invalid value
        // fails before anything changes.
        const group_changes = [];
        for (const setting of STREAM_GROUP_SETTINGS) {
            const value = group_setting_change(params, setting, record[setting]);
            if (value !== undefined) {
                group_changes.push([setting, value]);
            }
        }
        const everyone = system_group_id(s, "role:everyone");
        const final_create_topic_group =
            group_changes.find(([setting]) => setting === "can_create_topic_group")?.[1] ??
            record.can_create_topic_group;
        if (!proposed_history && final_create_topic_group !== everyone) {
            demo.error(
                "Unsupported parameter combination: history_public_to_subscribers, can_create_topic_group",
                "BAD_REQUEST",
                400,
                {parameters: "history_public_to_subscribers, can_create_topic_group"},
            );
        }
        let new_name;
        if (new_name_raw !== undefined) {
            new_name = new_name_raw.trim();
            if (record.name === new_name) {
                demo.error("Channel already has that name.");
            }
            if (record.name.toLowerCase() !== new_name.toLowerCase()) {
                check_stream_name_available(new_name);
            } else {
                check_stream_name(new_name);
            }
        }
        const message_retention_days =
            retention_raw === null ? undefined : parse_retention(retention_raw);
        if (is_archived === false && !record.is_archived) {
            demo.error("Channel is not currently deactivated");
        }
        if (
            is_archived === false &&
            record.invite_only &&
            get_subscribers(stream_id).size === 0
        ) {
            demo.error("Channel is private and have no subscribers");
        }

        // Apply the changes in the order update_stream_backend does.
        if (topics_policy !== undefined && topics_policy !== record.topics_policy) {
            emit(stream_update_event(record, "topics_policy", topics_policy));
        }
        if (is_private !== null || is_web_public !== null || history_param !== null) {
            emit(
                stream_update_event(record, "invite_only", proposed_is_private, {
                    history_public_to_subscribers: proposed_history,
                    is_web_public: proposed_is_web_public,
                }),
            );
        }
        if (is_default_stream !== null) {
            const others = s.realm_default_streams.filter((id) => id !== stream_id);
            set_default_streams(is_default_stream ? [...others, stream_id] : others);
        }
        if (message_retention_days !== undefined) {
            emit(stream_update_event(record, "message_retention_days", message_retention_days));
        }
        if (
            default_push_notifications !== null &&
            default_push_notifications !== record.default_push_notifications
        ) {
            emit(
                stream_update_event(
                    record,
                    "default_push_notifications",
                    default_push_notifications,
                ),
            );
        }
        if (is_archived === false) {
            emit(stream_update_event(record, "is_archived", false));
        }
        if (description !== undefined) {
            emit(
                stream_update_event(record, "description", description, {
                    rendered_description: demo.render_markdown(description),
                }),
            );
        }
        if (new_name !== undefined) {
            // Keyed by the old name, which apply_event matches on.
            emit(stream_update_event(record, "name", new_name));
        }
        if (folder_given) {
            emit(stream_update_event(record, "folder_id", folder_id));
        }
        for (const [setting, value] of group_changes) {
            const old_policy = stream_post_policy_for(record[setting]);
            emit(stream_update_event(record, setting, value));
            if (setting === "can_send_message_group") {
                const new_policy = stream_post_policy_for(value);
                if (new_policy !== old_policy) {
                    emit(
                        stream_update_event(record, "stream_post_policy", new_policy),
                        stream_update_event(record, "is_announcement_only", new_policy === 2),
                    );
                }
            }
        }
        return {};
    });

    demo.route("DELETE", "/json/streams/{stream_id}", (params) => {
        const s = state();
        const record = access_stream(params.stream_id);
        if (record.is_archived) {
            demo.error("Channel is already deactivated");
        }
        const stream_id = record.stream_id;
        const cleared = {};
        for (const setting of ANNOUNCEMENT_CHANNEL_SETTINGS) {
            if (s[`realm_${setting}`] === stream_id) {
                cleared[setting] = -1;
            }
        }
        if (Object.keys(cleared).length > 0) {
            emit({type: "realm", op: "update_dict", property: "default", data: cleared});
        }
        if (s.realm_default_streams.includes(stream_id)) {
            set_default_streams(s.realm_default_streams.filter((id) => id !== stream_id));
        }
        const groups = s.realm_default_stream_groups ?? [];
        if (groups.some((g) => g.streams?.some((st) => (st.stream_id ?? st) === stream_id))) {
            emit({
                type: "default_stream_groups",
                default_stream_groups: groups.map((g) => ({
                    ...g,
                    streams: g.streams.filter((st) => (st.stream_id ?? st) !== stream_id),
                })),
            });
        }
        // Clients with the archived_channels capability, like the
        // web app, get only this update and keep the channel.
        emit(stream_update_event(record, "is_archived", true));
        return {};
    });

    // ---------- User groups ----------

    function access_group_for_update(group_id_param, {allow_deactivated = false} = {}) {
        const group = find_group(Number(group_id_param));
        if (group === undefined) {
            demo.error("Invalid user group");
        }
        if (!allow_deactivated && group.deactivated) {
            demo.error("User group is deactivated.");
        }
        // Even organization owners cannot edit system groups.
        if (group.is_system_group) {
            demo.error("Insufficient permission");
        }
        return group;
    }

    function check_user_group_name(name) {
        if (name.trim() === "") {
            demo.error("User group name can't be empty!");
        }
        if (name.length > MAX_GROUP_NAME_LENGTH) {
            demo.error(
                `User group name cannot exceed ${MAX_GROUP_NAME_LENGTH} characters.`,
            );
        }
        for (const prefix of INVALID_GROUP_NAME_PREFIXES) {
            if (name.startsWith(prefix)) {
                demo.error(`User group name cannot start with '${prefix}'.`);
            }
        }
        return name;
    }

    function check_group_name_available(name, except_id) {
        if (state().realm_user_groups.some((g) => g.name === name && g.id !== except_id)) {
            demo.error(`User group '${name}' already exists.`);
        }
    }

    function recursive_subgroup_ids(group_id, seen = new Set()) {
        if (seen.has(group_id)) {
            return seen;
        }
        seen.add(group_id);
        for (const id of find_group(group_id)?.direct_subgroup_ids ?? []) {
            recursive_subgroup_ids(id, seen);
        }
        return seen;
    }

    function check_subgroups(subgroup_ids) {
        for (const id of subgroup_ids) {
            const group = find_group(id);
            if (group === undefined || group.deactivated) {
                demo.error(`Invalid user group ID: ${id}`);
            }
        }
        return subgroup_ids;
    }

    demo.route("GET", "/json/user_groups", (params) => {
        const include_deactivated = params.include_deactivated_groups === "true";
        return {
            user_groups: structuredClone(
                state().realm_user_groups.filter((g) => include_deactivated || !g.deactivated),
            ),
        };
    });

    demo.route("GET", "/json/user_groups/{user_group_id}/members", (params) => {
        const group = find_group(Number(params.user_group_id));
        if (group === undefined) {
            demo.error("Invalid user group");
        }
        if (params.direct_member_only === "true") {
            return {members: [...group.members]};
        }
        const members = new Set();
        for (const id of recursive_subgroup_ids(group.id)) {
            for (const member of find_group(id)?.members ?? []) {
                members.add(member);
            }
        }
        return {members: [...members].sort((a, b) => a - b)};
    });

    demo.route("GET", "/json/user_groups/{user_group_id}/subgroups", (params) => {
        const group = find_group(Number(params.user_group_id));
        if (group === undefined) {
            demo.error("Invalid user group");
        }
        if (params.direct_subgroup_only === "true") {
            return {subgroups: [...group.direct_subgroup_ids]};
        }
        const ids = recursive_subgroup_ids(group.id);
        ids.delete(group.id);
        return {subgroups: [...ids].sort((a, b) => a - b)};
    });

    demo.route("GET", "/json/user_groups/{user_group_id}/members/{user_id}", (params) => {
        const group = find_group(Number(params.user_group_id));
        if (group === undefined) {
            demo.error("Invalid user group");
        }
        const user_id = Number(params.user_id);
        const ids =
            params.direct_member_only === "true" ? [group.id] : recursive_subgroup_ids(group.id);
        return {
            is_user_group_member: [...ids].some((id) => find_group(id)?.members.includes(user_id)),
        };
    });

    demo.route("POST", "/json/user_groups/create", (params) => {
        const s = state();
        const name = check_user_group_name(demo.param.str(params, "name", ""));
        if (!("description" in params)) {
            demo.error("Missing 'description' argument");
        }
        const description = demo.param.str(params, "description", "");
        const members = users_from_ids(json_param(params, "members", []));
        const subgroups = check_subgroups(json_param(params, "subgroups", []) ?? []);

        const creator = {direct_members: [s.user_id], direct_subgroups: []};
        // Defaults from NamedUserGroup.GROUP_PERMISSION_SETTINGS.
        const defaults = {
            can_add_members_group: creator,
            can_join_group: system_group_id(s, "role:nobody"),
            can_leave_group: system_group_id(s, "role:everyone"),
            can_manage_group: creator,
            can_mention_group: system_group_id(s, "role:everyone"),
            can_remove_members_group: system_group_id(s, "role:nobody"),
        };
        const settings = {};
        for (const setting of USER_GROUP_SETTINGS) {
            const value = json_param(params, setting, null);
            settings[setting] =
                value === null
                    ? defaults[setting]
                    : check_group_setting_value(parse_group_setting_value(value));
        }
        check_group_name_available(name);

        const group_id = demo.next_id();
        emit({
            type: "user_group",
            op: "add",
            group: {
                name,
                creator_id: s.user_id,
                date_created: demo.now(),
                members: [...new Set(members)].sort((a, b) => a - b),
                description,
                id: group_id,
                is_system_group: false,
                direct_subgroup_ids: [],
                ...settings,
                deactivated: false,
            },
        });
        if (subgroups.length > 0) {
            emit({
                type: "user_group",
                op: "add_subgroups",
                group_id,
                direct_subgroup_ids: [...new Set(subgroups)].sort((a, b) => a - b),
            });
        }
        return {group_id};
    });

    demo.route("PATCH", "/json/user_groups/{user_group_id}", (params) => {
        const name = demo.param.str(params, "name", undefined);
        const description = demo.param.str(params, "description", undefined);
        const deactivated = bool_param(params, "deactivated", null);
        const has_setting = USER_GROUP_SETTINGS.some((setting) => setting in params);
        if (name === undefined && description === undefined && deactivated === null && !has_setting) {
            demo.error("No new data supplied");
        }
        const group = access_group_for_update(params.user_group_id, {allow_deactivated: true});

        if (name !== undefined && name !== group.name) {
            check_user_group_name(name);
            check_group_name_available(name, group.id);
        }
        const setting_changes = [];
        for (const setting of USER_GROUP_SETTINGS) {
            const value = group_setting_change(params, setting, group[setting]);
            if (value !== undefined) {
                setting_changes.push([setting, value]);
            }
        }

        const update = (data) => ({type: "user_group", op: "update", group_id: group.id, data});
        if (name !== undefined && name !== group.name) {
            emit(update({name}));
        }
        if (description !== undefined && description !== group.description) {
            emit(update({description}));
        }
        if (deactivated === false && group.deactivated) {
            // Clients with include_deactivated_groups get only this.
            emit(update({deactivated: false}));
        }
        for (const [setting, value] of setting_changes) {
            emit(update({[setting]: value}));
        }
        return {};
    });

    // zerver/lib/user_groups.py check_user_group_can_be_deactivated
    function deactivation_objections(group) {
        const s = state();
        const objections = [];
        const uses = (value) =>
            typeof value === "number"
                ? value === group.id
                : (value?.direct_subgroups ?? []).includes(group.id);

        const supergroup_ids = s.realm_user_groups
            .filter((g) => !g.deactivated && g.direct_subgroup_ids.includes(group.id))
            .map((g) => g.id);
        if (supergroup_ids.length > 0) {
            objections.push({type: "subgroup", supergroup_ids});
        }
        for (const record of all_stream_records()) {
            if (record.is_archived) {
                continue;
            }
            const settings = STREAM_GROUP_SETTINGS.filter((setting) => uses(record[setting]));
            if (settings.length > 0) {
                objections.push({type: "channel", channel_id: record.stream_id, settings});
            }
        }
        for (const other of s.realm_user_groups) {
            if (other.deactivated || other.is_system_group) {
                continue;
            }
            const settings = USER_GROUP_SETTINGS.filter((setting) => uses(other[setting]));
            if (settings.length > 0) {
                objections.push({type: "user_group", group_id: other.id, settings});
            }
        }
        const realm_settings = Object.keys(s.server_supported_permission_settings?.realm ?? {})
            .filter((setting) => uses(s[`realm_${setting}`]));
        if (realm_settings.length > 0) {
            objections.push({type: "realm", settings: realm_settings});
        }
        return objections;
    }

    demo.route("POST", "/json/user_groups/{user_group_id}/deactivate", (params) => {
        const group = access_group_for_update(params.user_group_id);
        const objections = deactivation_objections(group);
        if (objections.length > 0) {
            demo.error("Cannot deactivate user group in use.", "CANNOT_DEACTIVATE_GROUP_IN_USE", 400, {
                objections,
            });
        }
        // Clients with include_deactivated_groups get only this.
        emit({type: "user_group", op: "update", group_id: group.id, data: {deactivated: true}});
        return {};
    });

    // Shared by the members and subgroups endpoints, which the
    // server runs as one transaction.
    function update_group_membership(group_id_param, changes) {
        const {add = [], remove = [], add_subgroups = [], remove_subgroups = []} = changes;
        const group = access_group_for_update(group_id_param, {allow_deactivated: true});

        // Validate every part before changing anything.
        users_from_ids(add);
        for (const user_id of add) {
            if (group.members.includes(user_id)) {
                demo.error(`User ${user_id} is already a member of this group`);
            }
        }
        users_from_ids(remove);
        for (const user_id of remove) {
            if (!group.members.includes(user_id)) {
                demo.error(`There is no member '${user_id}' in this user group`);
            }
        }
        check_subgroups(add_subgroups);
        for (const id of add_subgroups) {
            if (group.direct_subgroup_ids.includes(id)) {
                demo.error(`User group ${id} is already a subgroup of this group.`);
            }
        }
        for (const id of add_subgroups) {
            if (recursive_subgroup_ids(id).has(group.id)) {
                demo.error(
                    `User group ${group.id} is already a subgroup of one of the passed subgroups.`,
                );
            }
        }
        check_subgroups(remove_subgroups);
        for (const id of remove_subgroups) {
            if (!group.direct_subgroup_ids.includes(id)) {
                demo.error(`User group ${id} is not a subgroup of this group.`);
            }
        }

        const event = (op, field, ids) => ({
            type: "user_group",
            op,
            group_id: group.id,
            [field]: [...new Set(ids)].sort((a, b) => a - b),
        });
        if (add.length > 0) {
            emit(event("add_members", "user_ids", add));
        }
        if (remove.length > 0) {
            emit(event("remove_members", "user_ids", remove));
        }
        if (add_subgroups.length > 0) {
            emit(event("add_subgroups", "direct_subgroup_ids", add_subgroups));
        }
        if (remove_subgroups.length > 0) {
            emit(event("remove_subgroups", "direct_subgroup_ids", remove_subgroups));
        }
        return {};
    }

    demo.route("POST", "/json/user_groups/{user_group_id}/members", (params) => {
        const changes = {
            add: json_param(params, "add", null) ?? [],
            remove: json_param(params, "delete", null) ?? [],
            add_subgroups: json_param(params, "add_subgroups", null) ?? [],
            remove_subgroups: json_param(params, "delete_subgroups", null) ?? [],
        };
        if (Object.values(changes).every((list) => list.length === 0)) {
            demo.error(
                'Nothing to do. Specify at least one of "add", "delete", "add_subgroups" or "delete_subgroups".',
            );
        }
        return update_group_membership(params.user_group_id, changes);
    });

    demo.route("POST", "/json/user_groups/{user_group_id}/subgroups", (params) => {
        const changes = {
            add_subgroups: json_param(params, "add", null) ?? [],
            remove_subgroups: json_param(params, "delete", null) ?? [],
        };
        if (changes.add_subgroups.length === 0 && changes.remove_subgroups.length === 0) {
            demo.error('Nothing to do. Specify at least one of "add" or "delete".');
        }
        return update_group_membership(params.user_group_id, changes);
    });
})();

// Read-only stand-ins for the message view. The demo is about
// settings, so the feed shows a captured batch of messages and
// writes to it are refused.
"use strict";

(function () {
    const demo = window.ZulipDemo;
    let messages_promise;

    function load_messages() {
        messages_promise ??= fetch("/demo/messages.json")
            .then((response) => response.json())
            .then((data) => data.messages)
            .catch(() => []);
        return messages_promise;
    }

    function stream_matches(message, operand) {
        const stream = demo.state.subscriptions
            .concat(demo.state.unsubscribed ?? [], demo.state.never_subscribed ?? [])
            .find((sub) => String(sub.stream_id) === String(operand) || sub.name === operand);
        return stream !== undefined && message.stream_id === stream.stream_id;
    }

    function dm_user_ids(operand) {
        const values = Array.isArray(operand) ? operand : String(operand).split(",");
        return values
            .map((value) => {
                const user = demo.state.realm_users.find(
                    (u) => String(u.user_id) === String(value) || u.email === value,
                );
                return user?.user_id;
            })
            .filter((id) => id !== undefined);
    }

    function matches(message, term) {
        const {operator, operand} = term;
        let result = true;
        switch (operator) {
            case "channel":
            case "stream":
                result = message.type === "stream" && stream_matches(message, operand);
                break;
            case "topic":
                result =
                    message.type === "stream" &&
                    message.subject.toLowerCase() === String(operand).toLowerCase();
                break;
            case "dm":
            case "pm-with": {
                const wanted = new Set([...dm_user_ids(operand), demo.state.user_id]);
                const actual = new Set(message.display_recipient.map?.((r) => r.id) ?? []);
                result =
                    message.type === "private" &&
                    wanted.size === actual.size &&
                    [...wanted].every((id) => actual.has(id));
                break;
            }
            case "is":
                if (operand === "dm" || operand === "private") {
                    result = message.type === "private";
                } else if (operand === "starred") {
                    result = message.flags.includes("starred");
                } else if (operand === "mentioned") {
                    result = message.flags.includes("mentioned");
                } else if (operand === "unread") {
                    result = !message.flags.includes("read");
                }
                break;
            case "sender":
                result = String(message.sender_id) === String(operand) ||
                    message.sender_email === operand;
                break;
            case "id":
            case "near":
                break;
            case "search":
                result = message.content.toLowerCase().includes(String(operand).toLowerCase());
                break;
            default:
                break;
        }
        return term.negated ? !result : result;
    }

    demo.route("GET", "/json/messages", async (params) => {
        const all = await load_messages();
        const narrow = demo.param.json(params, "narrow", []);
        const terms = Array.isArray(narrow)
            ? narrow.map((term) =>
                  Array.isArray(term) ? {operator: term[0], operand: term[1]} : term,
              )
            : [];
        const filtered = all.filter((message) => terms.every((term) => matches(message, term)));
        const anchor = params.anchor ?? "newest";
        const num_before = Number(params.num_before ?? 0);
        const num_after = Number(params.num_after ?? 0);
        let index;
        if (anchor === "newest") {
            index = filtered.length;
        } else if (anchor === "oldest") {
            index = -1;
        } else if (anchor === "first_unread") {
            index = filtered.findIndex((m) => !m.flags.includes("read"));
            if (index === -1) {
                index = filtered.length;
            }
        } else {
            index = filtered.findIndex((m) => m.id >= Number(anchor));
            if (index === -1) {
                index = filtered.length;
            }
        }
        const anchor_included = index >= 0 && index < filtered.length;
        const start = Math.max(0, index - num_before);
        const end = Math.min(filtered.length, (anchor_included ? index + 1 : index + 0) + num_after);
        const batch = filtered.slice(Math.max(start, 0), Math.max(end, 0));
        return {
            messages: batch,
            anchor: anchor_included ? filtered[index].id : 10_000_000_000_000_000,
            found_anchor: anchor_included && anchor !== "newest" && anchor !== "oldest",
            found_oldest: start === 0,
            found_newest: end >= filtered.length,
            history_limited: false,
        };
    });

    demo.route("POST", "/json/users/me/presence", () => ({
        presences: demo.state.presences ?? {},
        presence_last_update_id: demo.state.presence_last_update_id ?? -1,
        server_timestamp: Date.now() / 1000,
        zephyr_mirror_active: false,
    }));

    for (const path of [
        "/json/messages/flags",
        "/json/messages/flags/narrow",
        "/json/mark_all_as_read",
        "/json/mark_stream_as_read",
        "/json/mark_topic_as_read",
        "/json/typing",
        "/json/users/me/apns_device_token",
        "/json/report/error",
        "/json/report/send_times",
        "/json/report/narrow_times",
        "/json/report/unnarrow_times",
        "/json/drafts",
    ]) {
        demo.route("POST", path, () => ({
            messages: [],
            processed_count: 0,
            updated_count: 0,
            first_processed_id: null,
            last_processed_id: null,
            found_oldest: true,
            found_newest: true,
            ignored_because_not_subscribed_channels: [],
        }));
    }

    demo.route("POST", "/json/messages", () => {
        demo.error("Sending messages is not available in this demo. Try Settings instead.");
    });
})();

// The app shows medium-size avatars from /avatar/{user_id}/medium,
// which the real server redirects to the uploaded file. Images
// load without XMLHttpRequest, so the fake server never sees these
// requests; instead, point each such image at the user's avatar.
"use strict";

(function () {
    const demo = window.ZulipDemo;
    const AVATAR_PATH = /^\/avatar\/(\d+)\/medium(?:\?|$)/;

    function medium_url(user_id) {
        const user = demo.find_user(user_id);
        const url = user?.avatar_url;
        if (typeof url !== "string") {
            return undefined;
        }
        // Captured uploads come with their medium-size file.
        if (url.startsWith("/user_avatars/") && url.endsWith(".png") && !url.includes("-medium")) {
            return url.replace(/\.png$/, "-medium.png");
        }
        return url;
    }

    function fix(img) {
        const src = img.getAttribute("src");
        const match = src === null ? null : AVATAR_PATH.exec(src);
        if (match) {
            const url = medium_url(Number(match[1]));
            if (url !== undefined) {
                img.setAttribute("src", url);
            }
        }
    }

    const observer = new MutationObserver((records) => {
        for (const record of records) {
            if (record.type === "attributes") {
                fix(record.target);
                continue;
            }
            for (const node of record.addedNodes) {
                if (node instanceof HTMLImageElement) {
                    fix(node);
                } else if (node instanceof Element) {
                    for (const img of node.querySelectorAll("img[src^='/avatar/']")) {
                        fix(img);
                    }
                }
            }
        }
    });
    observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src"],
    });
})();

// The demo banner: says that only settings work, links to them and
// offers to reset the saved demo data.
"use strict";

(function () {
    const demo = window.ZulipDemo;

    // Visitors only look at settings, so skip the request for
    // desktop notification permission. This is the key the app's
    // "Never ask on this computer" link sets.
    const NOTIFICATIONS_KEY = "ls__1__dontAskForNotifications";
    try {
        if (localStorage.getItem(NOTIFICATIONS_KEY) === null) {
            localStorage.setItem(NOTIFICATIONS_KEY, JSON.stringify({data: true, __valid: true}));
        }
    } catch {
        // Storage is blocked; the banner may show, which is harmless.
    }

    function in_settings() {
        return /^#(settings|organization|channels|groups)(\/|$)/.test(location.hash);
    }

    function build() {
        const banner = document.createElement("div");
        banner.id = "zulip-demo-banner";
        banner.setAttribute("role", "status");
        banner.innerHTML = `
            <span class="zulip-demo-badge">Demo</span>
            <span class="zulip-demo-text zulip-demo-main-only">
                This is a demo of the new settings. The rest of the app is a read-only preview.
            </span>
            <span class="zulip-demo-text zulip-demo-settings-only">
                Changes are saved in this browser only.
            </span>
            <span class="zulip-demo-text zulip-demo-save-failed">
                This browser's demo storage is full, so new changes won't be kept after a reload.
            </span>
            <a class="zulip-demo-button zulip-demo-main-only" href="#settings/profile">Open settings</a>
            <a class="zulip-demo-button zulip-demo-main-only" href="#organization/organization-profile">Organization settings</a>
            <button type="button" class="zulip-demo-link" id="zulip-demo-reset">Reset demo</button>
        `;
        document.body.append(banner);
        banner.querySelector("#zulip-demo-reset").addEventListener("click", () => {
            if (window.confirm("Reset all demo changes and reload?")) {
                demo.reset();
            }
        });
        const update = () => {
            banner.classList.toggle("zulip-demo-in-settings", in_settings());
        };
        demo.on_save_failed = () => {
            banner.classList.add("zulip-demo-storage-full");
        };
        window.addEventListener("hashchange", update);
        update();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", build);
    } else {
        build();
    }
})();

// The real server renders the page with the translations for the
// user's language. The static page has English ones, so after a
// language change (which reloads the page), load the right
// translations before the app starts.
"use strict";

(function () {
    const demo = window.ZulipDemo;
    const original_boot = demo.boot;

    demo.boot = () => {
        original_boot();
        const page_params = demo.page_params;
        const code = demo.state.user_settings.default_language;
        if (code === page_params.request_language) {
            return;
        }
        const language = page_params.language_list.find((entry) => entry.code === code);
        let translation_data = {};
        if (language !== undefined && code !== "en") {
            // A synchronous request, because the app reads the
            // translations as soon as its scripts run.
            const request = new XMLHttpRequest();
            request.open("GET", `/demo/locale/${language.locale}.json`, false);
            request.send();
            if (request.status !== 200) {
                return;
            }
            translation_data = JSON.parse(request.responseText);
        }
        page_params.request_language = code;
        page_params.translation_data = translation_data;
        document.documentElement.lang = code;
        document.querySelector("#page-params").dataset.params = JSON.stringify(page_params);
    };
})();

// A temporary "Sidebar size" control in the Design options panel.
// It sets --settings-nav-scale-temp, which scales the settings
// sidebar's font, row height, icons and insets together.
(function () {
    "use strict";
    const KEY = "zulip-settings-demo-sidebar-font";
    const BASE = 16;
    const MIN = 11;
    const MAX = 24;

    function apply(px) {
        document.documentElement.style.setProperty(
            "--settings-nav-scale-temp",
            String(px / BASE),
        );
    }

    function clamp(v) {
        return Math.min(MAX, Math.max(MIN, v));
    }

    let size = Number(localStorage.getItem(KEY)) || BASE;
    size = clamp(size);
    apply(size);

    function build(body) {
        const group = document.createElement("div");
        group.className = "settings-design-temp-group demo-size-control";
        group.innerHTML =
            '<span class="settings-design-temp-group-label" id="demo-size-label">Sidebar size (font px)</span>' +
            '<div class="demo-size-row">' +
            '<input type="range" class="demo-size-range" aria-labelledby="demo-size-label" min="' + MIN + '" max="' + MAX + '" step="0.5">' +
            '<input type="number" class="demo-size-number" aria-labelledby="demo-size-label" min="' + MIN + '" max="' + MAX + '" step="0.5">' +
            '<button type="button" class="demo-size-reset">Reset</button>' +
            "</div>";
        const range = group.querySelector(".demo-size-range");
        const number = group.querySelector(".demo-size-number");
        const reset = group.querySelector(".demo-size-reset");
        function set(v, from) {
            if (!Number.isFinite(v)) {
                return;
            }
            size = clamp(v);
            apply(size);
            localStorage.setItem(KEY, String(size));
            if (from !== range) {
                range.value = String(size);
            }
            if (from !== number) {
                number.value = String(size);
            }
        }
        range.addEventListener("input", () => set(Number(range.value), range));
        number.addEventListener("input", () => {
            const v = Number(number.value);
            if (number.value !== "" && v >= MIN && v <= MAX) {
                set(v, number);
            }
        });
        number.addEventListener("change", () => set(Number(number.value) || BASE));
        reset.addEventListener("click", () => set(BASE));
        set(size);
        body.prepend(group);
    }

    function check() {
        const body = document.querySelector(".settings-design-temp-body");
        if (body && !body.querySelector(".demo-size-control")) {
            build(body);
        }
    }

    new MutationObserver(check).observe(document.documentElement, {
        childList: true,
        subtree: true,
    });
    document.addEventListener("DOMContentLoaded", check);
})();

// A floating "What changed" button at the bottom right that opens
// the before/after changelog page, when the build includes one
// (see build.py).
"use strict";

(function () {
    // The bottom-right corner holds the demo's floating buttons in a
    // row; 99-agent-prompt.js adds one too.
    window.ZulipDemo.corner = function () {
        let corner = document.querySelector("#zulip-demo-corner");
        if (!corner) {
            corner = document.createElement("div");
            corner.id = "zulip-demo-corner";
            document.body.append(corner);
            place_corner(corner);
        }
        return corner;
    };

    // Outside settings, the demo banner floats over the bottom of the
    // message view at a height that depends on how its text wraps, so
    // the buttons sit just above it there.
    function place_corner(corner) {
        function place() {
            const banner = document.querySelector("#zulip-demo-banner");
            if (banner && !banner.classList.contains("zulip-demo-in-settings")) {
                const gap = 8;
                corner.style.bottom = `${window.innerHeight - banner.getBoundingClientRect().top + gap}px`;
            } else {
                corner.style.removeProperty("bottom");
            }
        }
        const resize_observer = new ResizeObserver(place);
        const class_observer = new MutationObserver(place);
        function watch() {
            const banner = document.querySelector("#zulip-demo-banner");
            if (!banner) {
                return false;
            }
            resize_observer.observe(banner);
            class_observer.observe(banner, {attributes: true, attributeFilter: ["class"]});
            place();
            return true;
        }
        if (!watch()) {
            const body_observer = new MutationObserver(() => {
                if (watch()) {
                    body_observer.disconnect();
                }
            });
            body_observer.observe(document.body, {childList: true});
        }
        window.addEventListener("resize", place);
    }

    const url = window.ZULIP_DEMO_CHANGELOG_URL;
    if (!url) {
        return;
    }

    function build() {
        const link = document.createElement("a");
        link.id = "zulip-demo-changelog-button";
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener";
        link.title = "Before and after screenshots of every change, compared with Zulip today";
        link.innerHTML = `
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <rect x="2" y="2.5" width="12" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/>
                <path d="M5 6h6M5 8.5h6M5 11h3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
            </svg>
            <span>What changed</span>
        `;
        window.ZulipDemo.corner().append(link);
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", build);
    } else {
        build();
    }
})();

// A floating "Prompt for coding agent" button at the bottom right. It
// opens a dialog with a prompt to copy into a coding agent, which
// says where the demo's files are, what they are and how to run them.
"use strict";

(function () {
    const REPO = "https://github.com/shubham-padia/zulip-settings-demo";

    function prompt_text() {
        const site = window.location.origin;
        return `This is a static demo of a redesign of Zulip's settings pages. It is the real Zulip web app, built for production, running against a fake Zulip server inside the browser. There is no backend: every change is saved only in the browser's local storage.

Where the files are
- Live site: ${site}
- Git repository with the same files: ${REPO}
- List of every file in the site: ${site}/files.txt
- Script that downloads the site and serves it: ${site}/run-locally.py

What the files are
- index.html: the app page, with the saved server data (the POST /register payload) built in.
- static/webpack-bundles/: the app's JavaScript and CSS, minified build output.
- demo/shim.js: the fake server. It replaces XMLHttpRequest and fetch for API URLs, answers each request and sends the matching live events. Its handlers are grouped by settings area.
- demo/demo.css: styles for the demo-only parts (the banner and the floating buttons).
- demo/messages.json and demo/locale/: sample messages and translations.
- changelog.html: before and after screenshots of every change in the redesign.
- static/images/, static/audio/, static/generated/emoji/, avatar/ and user_avatars/: images, sounds, emoji and avatars.

How to start
1. Get the files, either:
   git clone ${REPO} && cd zulip-settings-demo && python3 -m http.server 9970
   or, without git:
   curl -fsSL ${site}/run-locally.py | python3 - ${site}
2. Open http://localhost:9970/ and check that it looks like the live site.
3. Serve the folder at the root of a domain or port, because the app loads its files from absolute paths such as /static/.

Where to make changes
- To change how a settings action behaves, edit its handler in demo/shim.js.
- To try a design change, add a stylesheet linked at the end of <head> in index.html, so it loads after the app's styles.
- The minified bundles are not meant to be edited by hand.`;
    }

    function open_dialog() {
        let dialog = document.querySelector("#zulip-demo-agent-dialog");
        if (!dialog) {
            dialog = document.createElement("dialog");
            dialog.id = "zulip-demo-agent-dialog";
            dialog.setAttribute("aria-labelledby", "zulip-demo-agent-title");
            dialog.innerHTML = `
                <div class="zulip-demo-agent-header">
                    <h2 id="zulip-demo-agent-title">Prompt for a coding agent</h2>
                    <button type="button" class="zulip-demo-agent-close" aria-label="Close">×</button>
                </div>
                <p class="zulip-demo-agent-lead">Paste this into a coding agent to give it a place to start.</p>
                <textarea class="zulip-demo-agent-text" readonly spellcheck="false"></textarea>
                <div class="zulip-demo-agent-footer">
                    <span class="zulip-demo-agent-status" role="status"></span>
                    <button type="button" class="zulip-demo-agent-copy">Copy prompt</button>
                </div>
            `;
            dialog.querySelector(".zulip-demo-agent-close").addEventListener("click", () => {
                dialog.close();
            });
            dialog.addEventListener("click", (event) => {
                if (event.target === dialog) {
                    dialog.close();
                }
            });
            dialog.querySelector(".zulip-demo-agent-copy").addEventListener("click", async () => {
                const status = dialog.querySelector(".zulip-demo-agent-status");
                const text = dialog.querySelector(".zulip-demo-agent-text");
                try {
                    await navigator.clipboard.writeText(text.value);
                    status.textContent = "Copied.";
                } catch {
                    text.select();
                    status.textContent = "Press Ctrl+C or Cmd+C to copy.";
                }
            });
            document.body.append(dialog);
        }
        dialog.querySelector(".zulip-demo-agent-text").value = prompt_text();
        dialog.querySelector(".zulip-demo-agent-status").textContent = "";
        dialog.showModal();
    }

    function build() {
        const button = document.createElement("button");
        button.type = "button";
        button.id = "zulip-demo-agent-button";
        button.title = "A prompt that gives a coding agent the demo's files and how to run them";
        button.innerHTML = `
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/>
                <path d="M4.5 6.5l2 1.75-2 1.75M8.5 10.5h3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <span>Prompt for coding agent</span>
        `;
        button.addEventListener("click", open_dialog);
        window.ZulipDemo.corner().prepend(button);
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", build);
    } else {
        build();
    }
})();
