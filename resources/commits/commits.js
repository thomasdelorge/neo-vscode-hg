// The Commits view. Repository data only ever reaches the DOM as text.
(function () {
    const vscode = acquireVsCodeApi();
    const ROW = 22;
    const LANE = 10;
    const MAX_LANES = 12;
    const OVERSCAN = 10;
    const SVG = "http://www.w3.org/2000/svg";
    const ICONS = {
        openAll: "M3 1h7l3 3v9H5v2h10V5M3 1v12h10M6 6h4M8 4v4M6 10h4",
        openRevision: "M7 3H3v10h10V9M9 2h5v5M14 2L7 9",
        copy: "M5 5h8v9H5zM3 11H2V2h8v1",
        closed: "M6 4l4 4-4 4",
        open: "M4 6l4 4 4-4",
    };

    const byId = (id) => document.getElementById(id);
    const list = byId("list");
    const spacer = byId("spacer");
    const message = byId("message");
    const progress = byId("progress");
    const search = byId("search");
    const repositories = byId("repo");
    const viewButtons = [...document.querySelectorAll("#views button")];

    let state = { commits: [], graph: [], context: "", search: "" };
    let loading = true;
    let items = [];
    let selected = null; // key of an item
    const expanded = new Set(); // nodes
    const files = new Map(); // node -> { files } or { error }
    const rendered = new Map(); // key -> element
    let nextId = 0;

    const send = (type, data) => vscode.postMessage({ type, ...data });

    function element(tag, className, text) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (text !== undefined) el.textContent = text;
        return el;
    }

    function shape(tag, attributes) {
        const el = document.createElementNS(SVG, tag);
        for (const name in attributes) el.setAttribute(name, attributes[name]);
        return el;
    }

    function icon(name) {
        const svg = shape("svg", {
            viewBox: "0 0 16 16",
            class: "icon",
            "aria-hidden": "true",
        });
        svg.appendChild(shape("path", { d: ICONS[name] }));
        return svg;
    }

    const laneX = (lane) => 7 + Math.min(lane, MAX_LANES - 1) * LANE;

    function graphWidth(row) {
        let max = row.lane;
        for (const s of row.top) max = Math.max(max, s.from, s.to);
        for (const s of row.bottom) max = Math.max(max, s.from, s.to);
        return Math.min(max + 1, MAX_LANES) * LANE + 4;
    }

    // the row's lines and dot, or only the lanes passing below it
    function graph(row, commit, passing) {
        const width = graphWidth(row);
        const svg = shape("svg", {
            class: "graph",
            width,
            height: ROW,
            "aria-hidden": "true",
        });
        const line = (from, to, y1, y2, color) => {
            const a = laneX(from);
            const b = laneX(to);
            const mid = (y1 + y2) / 2;
            svg.appendChild(
                shape("path", {
                    class: `line c${color % 6}`,
                    d:
                        a === b
                            ? `M${a} ${y1}V${y2}`
                            : `M${a} ${y1}C${a} ${mid} ${b} ${mid} ${b} ${y2}`,
                })
            );
        };

        if (passing) {
            for (const l of row.after) line(l.lane, l.lane, 0, ROW, l.color);
            return svg;
        }

        for (const s of row.top) line(s.from, s.to, 0, ROW / 2, s.color);
        for (const s of row.bottom) line(s.from, s.to, ROW / 2, ROW, s.color);
        svg.appendChild(
            shape("circle", {
                cx: laneX(row.lane),
                cy: ROW / 2,
                r: commit.workingParent ? 4.5 : 3.5,
                class: commit.workingParent ? "here" : `dot c${row.color % 6}`,
            })
        );
        return svg;
    }

    const title = (commit) => commit.desc.split("\n")[0] || "(no message)";

    function action(name, label) {
        const button = element("button", "action");
        button.type = "button";
        button.dataset.action = name;
        button.title = label;
        button.setAttribute("aria-label", label);
        button.appendChild(icon(name));
        return button;
    }

    function commitRow(el, item) {
        const commit = state.commits[item.index];
        const row = state.graph[item.index];
        el.classList.add("commit", commit.phase);
        // native context menu: see "webview/context" in package.json
        el.dataset.vscodeContext = JSON.stringify({
            webviewSection: "commit",
            node: commit.node,
            amendable: commit.phase !== "public",
            hasTopic: !!commit.topic,
        });
        if (commit.merge) el.classList.add("merge");
        el.setAttribute("aria-level", "1");

        el.appendChild(
            row ? graph(row, commit) : element("span", "graph-space")
        );
        el.appendChild(element("span", "rev", String(commit.rev)));
        if (commit.topic) {
            const badge = element("span", "badge topic", commit.topic);
            badge.title = `Topic ${commit.topic}`;
            el.appendChild(badge);
        }
        for (const name of commit.bookmarks) {
            const active = name === commit.active;
            const badge = element(
                "span",
                active ? "badge active" : "badge",
                name
            );
            badge.title = active ? `${name} (active bookmark)` : name;
            el.appendChild(badge);
        }
        el.appendChild(element("span", "message", title(commit)));
        el.appendChild(element("span", "author", commit.author));

        const actions = element("span", "actions");
        actions.appendChild(action("openAll", "Open all changes"));
        if (commit.hasRevision) {
            actions.appendChild(action("openRevision", "Open revision (o)"));
        }
        actions.appendChild(action("copy", "Copy hash (y)"));
        el.appendChild(actions);

        el.title = [
            `${commit.rev}:${commit.node.slice(0, 12)} \u00b7 ${commit.phase}${
                commit.workingParent ? " \u00b7 working directory parent" : ""
            }`,
            commit.author,
            new Date(commit.date * 1000).toLocaleString(),
            "",
            commit.desc,
        ].join("\n");
    }

    function fileRow(el, item) {
        const row = state.graph[item.index];
        const file = files.get(item.node).files[item.file];
        const slash = file.path.lastIndexOf("/");
        el.classList.add("file", `status-${file.status}`);
        el.setAttribute("aria-level", "2");
        el.title = file.original
            ? `${file.original} \u2192 ${file.path}`
            : file.path;
        el.appendChild(
            row ? graph(row, null, true) : element("span", "graph-space")
        );
        el.appendChild(element("span", "status", file.status));
        el.appendChild(element("span", "name", file.path.slice(slash + 1)));
        el.appendChild(
            element("span", "directory", file.path.slice(0, Math.max(slash, 0)))
        );
    }

    function noteRow(el, item) {
        const row = state.graph[item.index];
        el.classList.add("note");
        el.setAttribute("aria-level", "2");
        el.appendChild(
            row ? graph(row, null, true) : element("span", "graph-space")
        );
        el.appendChild(element("span", "message", item.text));
        el.title = item.text;
    }

    function createRow(item) {
        const el = element("div", "row");
        el.id = `row-${nextId++}`;
        el.dataset.key = item.key;
        el.setAttribute("role", "treeitem");
        if (item.type === "commit") commitRow(el, item);
        else if (item.type === "file") fileRow(el, item);
        else if (item.type === "note") noteRow(el, item);
        else {
            el.classList.add("more");
            el.textContent = loading ? "Loading\u2026" : "Show older commits";
        }
        return el;
    }

    function buildItems() {
        items = [];
        state.commits.forEach(({ node }, index) => {
            items.push({ type: "commit", key: `c:${node}`, node, index });
            if (!expanded.has(node)) return;

            const entry = files.get(node);
            const note = (text) =>
                items.push({
                    type: "note",
                    key: `n:${node}:${text}`,
                    node,
                    index,
                    text,
                });
            if (!entry) note("Loading\u2026");
            else if (entry.error) note(entry.error);
            else if (!entry.files.length) note("No file changes");
            else {
                entry.files.forEach((_, file) =>
                    items.push({
                        type: "file",
                        key: `f:${node}:${file}`,
                        node,
                        index,
                        file,
                    })
                );
            }
        });
        if (state.hasMore) items.push({ type: "more", key: "more" });
        spacer.style.height = `${items.length * ROW}px`;
    }

    const indexOfKey = (key) => items.findIndex((item) => item.key === key);

    function render() {
        const first = Math.max(0, Math.floor(list.scrollTop / ROW) - OVERSCAN);
        const last = Math.min(
            items.length,
            Math.ceil((list.scrollTop + list.clientHeight) / ROW) + OVERSCAN
        );
        const wanted = new Map();
        for (let i = first; i < last; i++) wanted.set(items[i].key, i);
        // the selected row stays, for aria-activedescendant
        const current = indexOfKey(selected);
        if (current >= 0) wanted.set(selected, current);

        let lostFocus = false;
        for (const [key, el] of rendered) {
            if (!wanted.has(key)) {
                lostFocus = lostFocus || el.contains(document.activeElement);
                el.remove();
                rendered.delete(key);
            }
        }

        list.removeAttribute("aria-activedescendant");
        for (const [key, index] of wanted) {
            const item = items[index];
            let el = rendered.get(key);
            if (!el) {
                el = createRow(item);
                rendered.set(key, el);
                spacer.appendChild(el);
            }
            el.style.top = `${index * ROW}px`;
            const isSelected = key === selected;
            el.classList.toggle("selected", isSelected);
            el.setAttribute("aria-selected", String(isSelected));
            if (item.type === "commit") {
                el.setAttribute(
                    "aria-expanded",
                    String(expanded.has(item.node))
                );
            }
            for (const button of el.querySelectorAll("button")) {
                button.tabIndex = isSelected ? 0 : -1;
            }
            if (isSelected) {
                list.setAttribute("aria-activedescendant", el.id);
            }
        }
        if (lostFocus) list.focus();
    }

    function clearRows() {
        const focused = spacer.contains(document.activeElement);
        rendered.clear();
        spacer.textContent = "";
        if (focused) list.focus();
    }

    function showMessage() {
        let text = "";
        if (state.error) text = state.error;
        else if (!state.commits.length) {
            if (loading) text = "Loading\u2026";
            else if (state.repository < 0) text = "No repository";
            else text = "No commits found";
        }
        message.textContent = text;
        message.hidden = !text;
        message.classList.toggle("error", !!state.error);
        progress.hidden = !loading;
    }

    function update() {
        buildItems();
        showMessage();
        render();
    }

    function select(index) {
        if (!items.length) return;
        const at = Math.max(0, Math.min(items.length - 1, index));
        selected = items[at].key;
        const top = at * ROW;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (top + ROW > list.scrollTop + list.clientHeight) {
            list.scrollTop = top + ROW - list.clientHeight;
        }
        render();
    }

    function setExpanded(node, open) {
        if (open) {
            expanded.add(node);
            const entry = files.get(node);
            if (!entry || entry.error) {
                files.delete(node);
                send("files", { node });
            }
        } else {
            expanded.delete(node);
        }
        // note rows may change text under the same key
        update();
    }

    function more() {
        if (loading) return;
        loading = true;
        const el = rendered.get("more");
        if (el) el.textContent = "Loading\u2026";
        send("more");
    }

    function activate(item) {
        if (item.type === "commit") {
            setExpanded(item.node, !expanded.has(item.node));
        } else if (item.type === "file") {
            send("openFile", { node: item.node, index: item.file });
        } else if (item.type === "more") {
            more();
        }
    }

    function onState(next) {
        const reset = next.context !== state.context;
        // keep the same commit in place when new ones arrive above it
        let anchor = null;
        if (!reset && list.scrollTop > 0) {
            const at = Math.floor(list.scrollTop / ROW);
            if (items[at]) {
                anchor = { key: items[at].key, offset: list.scrollTop % ROW };
            }
        }
        const previous = indexOfKey(selected);
        state = next;
        loading = false;

        if (reset) {
            selected = null;
            expanded.clear();
            files.clear();
        } else {
            const nodes = new Set(state.commits.map((c) => c.node));
            for (const node of expanded) {
                if (!nodes.has(node)) expanded.delete(node);
            }
        }

        for (const button of viewButtons) {
            button.setAttribute(
                "aria-pressed",
                String(!state.search && button.dataset.view === state.view)
            );
        }
        if (document.activeElement !== search) search.value = state.search;

        repositories.textContent = "";
        state.repositories.forEach((name, i) => {
            const option = element("option", "", name);
            option.value = String(i);
            repositories.appendChild(option);
        });
        repositories.value = String(state.repository);
        repositories.hidden = state.repositories.length < 2;

        clearRows();
        buildItems();
        showMessage();
        if (reset) list.scrollTop = 0;
        else if (anchor) {
            const at = indexOfKey(anchor.key);
            if (at >= 0) list.scrollTop = at * ROW + anchor.offset;
        }
        if (selected && indexOfKey(selected) < 0) {
            const at = Math.min(Math.max(previous, 0), items.length - 1);
            selected = items[at] ? items[at].key : null;
        }
        render();
    }

    window.addEventListener("message", ({ data }) => {
        if (data.type === "state") {
            onState(data);
        } else if (data.type === "loading") {
            loading = true;
            showMessage();
        } else if (data.type === "files") {
            if (!state.commits.some((c) => c.node === data.node)) return;
            files.set(data.node, data);
            // drop the old note row, whose text may be stale
            clearRows();
            update();
        }
    });

    list.addEventListener("scroll", render, { passive: true });
    new ResizeObserver(render).observe(list);

    list.addEventListener("focus", () => {
        if (!selected && items.length) {
            selected = items[Math.floor(list.scrollTop / ROW)]?.key ?? null;
            render();
        }
    });

    // the view was focused: give the list the keyboard, unless a click in the
    // page focused something else
    function focusList() {
        setTimeout(() => {
            const active = document.activeElement;
            if (!active || active === document.body) list.focus();
        });
    }
    window.addEventListener("focus", focusList);
    // focus may have arrived before this script ran
    if (document.hasFocus()) focusList();

    list.addEventListener("click", (event) => {
        const row = event.target.closest(".row");
        if (!row) return;
        const index = indexOfKey(row.dataset.key);
        const item = items[index];
        const button = event.target.closest("button");
        selected = item.key;
        if (button) {
            send(button.dataset.action, { node: item.node });
            render();
        } else {
            list.focus();
            render();
            activate(item);
        }
    });

    function showView(view) {
        search.value = "";
        state.search = "";
        send("view", { view });
    }

    for (const button of viewButtons) {
        button.addEventListener("click", () => showView(button.dataset.view));
    }

    repositories.addEventListener("change", () =>
        send("repository", { index: Number(repositories.value) })
    );

    function endSearch() {
        search.value = "";
        if (!state.search) return;
        state.search = "";
        send("search", { text: "" });
    }

    search.addEventListener("input", () => {
        if (!search.value) endSearch();
    });
    search.addEventListener("keydown", (event) => {
        if (event.isComposing) return;
        if (event.key === "Enter") {
            const text = search.value.trim();
            if (text) {
                state.search = text;
                send("search", { text });
            } else {
                endSearch();
            }
        } else if (event.key === "Escape") {
            event.preventDefault();
            endSearch();
            list.focus();
        } else if (event.key === "ArrowDown") {
            event.preventDefault();
            list.focus();
        }
    });

    function move(event) {
        const at = indexOfKey(selected);
        const item = items[at];
        const page = Math.max(1, Math.floor(list.clientHeight / ROW) - 1);

        switch (event.key) {
            case "ArrowDown":
                select(at + 1);
                break;
            case "ArrowUp":
                select(at - 1);
                break;
            case "Home":
                select(0);
                break;
            case "End":
                select(items.length - 1);
                break;
            case "PageDown":
                select(at + page);
                break;
            case "PageUp":
                select(at - page);
                break;
            case "ArrowRight":
                if (item?.type === "commit") {
                    if (!expanded.has(item.node)) setExpanded(item.node, true);
                    else select(at + 1);
                }
                break;
            case "ArrowLeft":
                if (item?.type === "commit") setExpanded(item.node, false);
                else if (item?.node) select(indexOfKey(`c:${item.node}`));
                break;
            case "Enter":
            case " ":
                if (item) activate(item);
                break;
            default:
                return false;
        }
        return true;
    }

    document.addEventListener("keydown", (event) => {
        const { target, key } = event;
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (target === search || target === repositories) return;
        // buttons press themselves
        if (target.tagName === "BUTTON" && (key === "Enter" || key === " ")) {
            return;
        }

        const item = items[indexOfKey(selected)];
        if (key === "/") {
            search.focus();
            search.select();
        } else if (key === "1" || key === "2" || key === "3") {
            showView(viewButtons[Number(key) - 1].dataset.view);
        } else if (key === "o" || key === "y") {
            if (!item?.node) return;
            send(key === "o" ? "openRevision" : "copy", { node: item.node });
        } else {
            if (target !== list && !spacer.contains(target)) return;
            if (!move(event)) return;
            if (target !== list) list.focus();
        }
        event.preventDefault();
    });

    showMessage();
    send("ready");
})();
