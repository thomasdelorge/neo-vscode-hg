import {
    commands,
    Disposable,
    env,
    SourceControl,
    Uri,
    WebviewView,
    WebviewViewProvider,
    window,
} from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import * as nls from "vscode-nls";
import { CommitLogQuery, IFileStatus, ILogCommit } from "./hg";
import { layoutGraph } from "./commitGraph";
import { Model } from "./model";
import { Operation, Repository } from "./repository";
import { toHgUri } from "./uri";

const localize = nls.loadMessageBundle();

const PAGE = 300;
const REFRESH_DELAY = 400;
const NULL_NODE = /^0+$/;
// files in .hg and .hg/store which change with history, bookmarks or the working parent
const HISTORY_FILES = /^(dirstate|bookmarks|bookmarks\.current|branch|topic|00changelog\.(i|i\.a|n)|phaseroots|obsstore|sharedpath)$/;

type ViewName = "current" | "all" | "mine";

export interface CommitFile {
    // M, A, D, R (renamed) or C (copied)
    status: string;
    path: string;
    // the path in the first parent, if it differs
    original?: string;
}

export function toCommitFiles(statuses: IFileStatus[]): CommitFile[] {
    // IFileStatus: for a copy or rename `path` is the source, `rename` the new name
    const removed = new Set(
        statuses.filter((s) => s.status === "R").map((s) => s.path)
    );
    const renamed = new Set(
        statuses
            .filter((s) => s.status === "A" && s.rename && removed.has(s.path))
            .map((s) => s.path)
    );

    const files: CommitFile[] = [];
    for (const { status, path, rename } of statuses) {
        if (status === "R") {
            if (!renamed.has(path)) {
                files.push({ status: "D", path });
            }
        } else if (rename && status === "A") {
            files.push({
                status: removed.has(path) ? "R" : "C",
                path: rename,
                original: path,
            });
        } else {
            files.push({ status, path: rename || path });
        }
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
}

// [label, left, right] for the diff of one file between the first parent and the commit
export function diffSides(
    repository: Repository,
    commit: ILogCommit,
    file: CommitFile
): [Uri, Uri | undefined, Uri | undefined] {
    const uri = repository.toUri(file.path);
    const hasParent = !NULL_NODE.test(commit.p1node);
    const left =
        file.status === "A" || !hasParent
            ? undefined
            : toHgUri(
                  repository.toUri(file.original || file.path),
                  commit.p1node
              );
    const right = file.status === "D" ? undefined : toHgUri(uri, commit.node);
    return [uri, left, right];
}

export function revisionUrl(description: string): string | undefined {
    const match = /^Differential Revision:\s*(https?:\/\/\S+)\s*$/im.exec(
        description
    );
    return match ? match[1] : undefined;
}

export class CommitsViewProvider implements WebviewViewProvider, Disposable {
    static readonly viewId = "hg.commits";

    private view: WebviewView | undefined;
    private repository: Repository | undefined;
    private viewName: ViewName = "current";
    private search = "";
    private limit = PAGE;
    private commits = new Map<string, ILogCommit>();
    private files = new Map<string, Promise<CommitFile[]>>();
    // newer requests make older answers stale
    private request = 0;
    private dirty = true;
    private timer: NodeJS.Timeout | undefined;
    private state: any = { commits: [], graph: [], context: "" };
    private posted = "";
    private watchers: fs.FSWatcher[] = [];
    private repositoryListener: Disposable | undefined;
    private viewDisposables: Disposable[] = [];
    private disposables: Disposable[] = [];

    constructor(private extensionUri: Uri, private model: Model) {
        model.onDidOpenRepository(
            this.onRepositoriesChanged,
            this,
            this.disposables
        );
        model.onDidCloseRepository(
            this.onRepositoriesChanged,
            this,
            this.disposables
        );
        this.disposables.push(
            window.registerWebviewViewProvider(
                CommitsViewProvider.viewId,
                this,
                { webviewOptions: { retainContextWhenHidden: true } }
            ),
            commands.registerCommand("hg.commits.refresh", () =>
                this.load(true)
            ),
            // context menu of a commit row: the argument comes from the webview
            ...[
                "copyHash",
                "copyMessage",
                "amendMessage",
                "rebaseTopic",
                "moveToDefault",
                "moveStackToDefault",
            ].map((type) =>
                commands.registerCommand(`hg.commits.${type}`, (context) =>
                    this.onMessage({ type, node: context?.node })
                )
            ),
            commands.registerCommand(
                "hg.commits.show",
                (sourceControl?: SourceControl) => this.show(sourceControl)
            )
        );
    }

    resolveWebviewView(view: WebviewView): void {
        this.viewDisposables.forEach((d) => d.dispose());
        this.viewDisposables = [];
        this.view = view;

        const media = Uri.joinPath(this.extensionUri, "resources", "commits");
        view.webview.options = {
            enableScripts: true,
            localResourceRoots: [media],
        };
        view.webview.onDidReceiveMessage(
            this.onMessage,
            this,
            this.viewDisposables
        );
        view.onDidChangeVisibility(
            () => {
                if (view.visible && this.dirty) {
                    // nothing to show yet: say it is loading
                    this.load(!this.state.context);
                }
            },
            null,
            this.viewDisposables
        );
        view.onDidDispose(
            () => {
                this.view = undefined;
                this.dirty = true;
            },
            null,
            this.viewDisposables
        );
        view.webview.html = this.html(view, media);
    }

    private html(view: WebviewView, media: Uri): string {
        const { webview } = view;
        const nonce = crypto.randomBytes(16).toString("hex");
        const asset = (name: string) =>
            webview.asWebviewUri(Uri.joinPath(media, name)).toString();
        const views: [ViewName, string][] = [
            ["current", localize("commits.current", "Current line")],
            ["all", localize("commits.all", "All")],
            ["mine", localize("commits.mine", "My bookmarks")],
        ];
        const search = localize("commits.search", "Search commits");

        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${
            webview.cspSource
        }; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset("commits.css")}">
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
<div id="bar">
<div id="views" role="group" aria-label="View">${views
            .map(
                ([key, label], i) =>
                    `<button type="button" data-view="${key}" title="${label} (${
                        i + 1
                    })" aria-pressed="${
                        key === this.viewName
                    }">${label}</button>`
            )
            .join("")}</div>
<select id="repo" aria-label="Repository" hidden></select>
<input id="search" type="search" placeholder="${search} (/)" aria-label="${search}" spellcheck="false">
</div>
<div id="progress" hidden></div>
<div id="message" role="status" hidden></div>
<div id="list" role="tree" tabindex="0" aria-label="Commits"><div id="spacer" role="presentation"></div></div>
<script nonce="${nonce}" src="${asset("commits.js")}"></script>
</body>
</html>`;
    }

    private async show(sourceControl?: SourceControl): Promise<void> {
        const repository =
            sourceControl && this.model.getRepository(sourceControl);
        if (repository && repository !== this.repository) {
            // before the view is resolved, "ready" keeps this repository
            this.selectRepository(repository);
        }
        // built in: reveals, expands and focuses the view
        await commands.executeCommand(`${CommitsViewProvider.viewId}.focus`);
    }

    private onRepositoriesChanged(): void {
        if (!this.view) {
            this.dirty = true;
            return;
        }

        const { repositories } = this.model;
        if (this.repository && repositories.includes(this.repository)) {
            this.postState();
        } else {
            this.selectRepository(this.defaultRepository());
        }
    }

    private defaultRepository(): Repository | undefined {
        const uri = window.activeTextEditor?.document.uri;
        return (
            (uri?.scheme === "file" || uri?.scheme === "hg"
                ? this.model.getRepository(uri)
                : undefined) || this.model.repositories[0]
        );
    }

    private selectRepository(repository: Repository | undefined): void {
        this.unwatch();
        this.repository = repository;
        this.limit = PAGE;
        this.commits.clear();
        this.files.clear();
        // never show one repository's commits under another's name
        this.state = { commits: [], graph: [], context: "" };

        if (repository) {
            this.watch(repository);
        }
        if (this.view) {
            this.postState();
        }
        this.load(true);
    }

    private watch(repository: Repository): void {
        this.repositoryListener = repository.onDidRunOperation((operation) => {
            // Status runs on every save; the others here only read
            if (
                operation !== Operation.Status &&
                operation !== Operation.Show &&
                operation !== Operation.Annotate
            ) {
                this.scheduleRefresh();
            }
        });

        // The workspace watcher skips .hg/store by default, so watch directly.
        const dotHg = path.join(repository.root, ".hg");
        const directories = [dotHg];
        try {
            const shared = fs
                .readFileSync(path.join(dotHg, "sharedpath"), "utf8")
                .trim();
            directories.push(path.resolve(dotHg, shared));
        } catch {
            // not a shared repository
        }

        for (const directory of directories) {
            for (const target of [directory, path.join(directory, "store")]) {
                try {
                    const watcher = fs.watch(target, (_event, name) => {
                        if (!name || HISTORY_FILES.test(name.toString())) {
                            this.scheduleRefresh();
                        }
                    });
                    watcher.on("error", () => watcher.close());
                    this.watchers.push(watcher);
                } catch {
                    // the directory is missing
                }
            }
        }
    }

    private unwatch(): void {
        this.watchers.forEach((w) => w.close());
        this.watchers = [];
        this.repositoryListener?.dispose();
        this.repositoryListener = undefined;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }

    private scheduleRefresh(): void {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.load();
        }, REFRESH_DELAY);
    }

    private query(
        repository: Repository
    ): Promise<CommitLogQuery | undefined> | CommitLogQuery {
        if (this.search) {
            return { type: "search", text: this.search };
        }
        if (this.viewName !== "mine") {
            return { type: this.viewName };
        }
        return repository
            .getUserIdentity()
            .then((user) =>
                user ? { type: "mine" as const, user } : undefined
            );
    }

    // `busy` shows progress; background refreshes stay silent
    private async load(busy = false): Promise<void> {
        const request = ++this.request;
        if (!this.view || !this.view.visible) {
            this.dirty = true;
            return;
        }
        this.dirty = false;

        const repository = this.repository;
        if (!repository) {
            this.state = { commits: [], graph: [], context: "" };
            this.postState();
            return;
        }

        if (busy) {
            this.post({ type: "loading" });
            this.posted = "";
        }

        const context = `${repository.root}\0${this.viewName}\0${this.search}`;
        const limit = this.limit;
        try {
            const query = await this.query(repository);
            if (request !== this.request) {
                return;
            }
            if (!query) {
                throw new Error(
                    localize(
                        "commits.no username",
                        "Set ui.username in your hgrc to use My bookmarks."
                    )
                );
            }

            // one extra, to know whether there are older commits
            const log = await repository.getCommitLog(query, limit + 1);
            if (request !== this.request) {
                return;
            }

            const commits = log.slice(0, limit);
            this.commits = new Map(commits.map((c) => [c.node, c]));
            const hasGraph = query.type === "current" || query.type === "all";
            const parents = (c: ILogCommit) =>
                [c.p1node, c.p2node].filter((p) => !NULL_NODE.test(p));

            this.state = {
                context,
                hasMore: log.length > limit,
                graph: hasGraph
                    ? layoutGraph(
                          commits.map((c) => ({
                              node: c.node,
                              parents: parents(c),
                          }))
                      )
                    : [],
                commits: commits.map((c) => ({
                    node: c.node,
                    rev: c.rev,
                    phase: c.phase,
                    workingParent: c.graphnode === "@",
                    active: c.activebookmark,
                    bookmarks: c.bookmarks,
                    topic: c.topic,
                    author: c.author,
                    date: c.date[0],
                    desc: c.desc,
                    merge: parents(c).length > 1,
                    hasRevision: !!revisionUrl(c.desc),
                })),
            };
        } catch (e) {
            if (request !== this.request) {
                return;
            }
            this.commits.clear();
            this.state = {
                context,
                commits: [],
                graph: [],
                error: String(e.stderr?.trim() || e.message || e),
            };
        }
        this.postState();
    }

    private postState(): void {
        const { repositories } = this.model;
        const message = {
            type: "state",
            view: this.viewName,
            search: this.search,
            repositories: repositories.map((r) => path.basename(r.root)),
            repository: this.repository
                ? repositories.indexOf(this.repository)
                : -1,
            ...this.state,
        };
        const serialized = JSON.stringify(message);
        if (serialized !== this.posted) {
            this.posted = serialized;
            this.post(message);
        }
    }

    private post(message: unknown): void {
        this.view?.webview.postMessage(message);
    }

    private getFiles(
        repository: Repository,
        node: string
    ): Promise<CommitFile[]> {
        let files = this.files.get(node);
        if (!files) {
            files = repository.getCommitStatus(node).then(toCommitFiles);
            this.files.set(node, files);
            files.catch(() => this.files.delete(node));
        }
        return files;
    }

    // Messages come from the webview: everything is looked up, nothing trusted.
    private async onMessage(message: any): Promise<void> {
        switch (message?.type) {
            case "ready":
                this.posted = "";
                if (
                    this.repository &&
                    this.model.repositories.includes(this.repository)
                ) {
                    this.postState();
                    this.load(true);
                } else {
                    this.selectRepository(this.defaultRepository());
                }
                return;
            case "view":
                if (["current", "all", "mine"].includes(message.view)) {
                    this.viewName = message.view;
                    this.search = "";
                    this.limit = PAGE;
                    await this.load(true);
                }
                return;
            case "search":
                if (typeof message.text === "string") {
                    this.search = message.text.trim();
                    this.limit = PAGE;
                    await this.load(true);
                }
                return;
            case "more":
                if (this.state.hasMore && this.commits.size >= this.limit) {
                    this.limit *= 2;
                    await this.load(true);
                }
                return;
            case "repository": {
                const repository = this.model.repositories[message.index];
                if (repository && repository !== this.repository) {
                    this.selectRepository(repository);
                }
                return;
            }
        }

        const repository = this.repository;
        const commit = this.commits.get(message?.node);
        if (!repository || !commit) {
            return;
        }

        try {
            await this.onCommitMessage(repository, commit, message);
        } catch (e) {
            window.showErrorMessage(
                `Hg: ${e.stderr?.trim() || e.message || e}`
            );
        }
    }

    private async onCommitMessage(
        repository: Repository,
        commit: ILogCommit,
        message: any
    ): Promise<void> {
        const { node } = commit;
        const short = node.slice(0, 12);

        switch (message.type) {
            case "files":
                try {
                    const files = await this.getFiles(repository, node);
                    if (repository === this.repository) {
                        this.post({ type: "files", node, files });
                    }
                } catch (e) {
                    if (repository === this.repository) {
                        const error = String(e.stderr?.trim() || e.message);
                        this.post({ type: "files", node, error });
                    }
                }
                return;
            case "openFile": {
                const files = await this.getFiles(repository, node);
                const file = files[message.index];
                if (!file) {
                    return;
                }
                const [uri, left, right] = diffSides(repository, commit, file);
                const parent = commit.p1node.slice(0, 12);
                // a missing side reads as an empty document
                await commands.executeCommand(
                    "vscode.diff",
                    left ||
                        toHgUri(
                            uri,
                            NULL_NODE.test(commit.p1node)
                                ? "null"
                                : commit.p1node
                        ),
                    right || toHgUri(uri, node),
                    `${path.basename(uri.fsPath)} (${parent} vs. ${short})`,
                    { preview: true }
                );
                return;
            }
            case "openAll": {
                const files = await this.getFiles(repository, node);
                if (files.length === 0) {
                    window.showInformationMessage(
                        localize(
                            "commits.no changes",
                            "This commit has no file changes."
                        )
                    );
                    return;
                }
                await commands.executeCommand(
                    "vscode.changes",
                    `${short} ${commit.desc.split("\n")[0]}`,
                    files.map((file) => diffSides(repository, commit, file))
                );
                return;
            }
            case "openRevision": {
                const url = revisionUrl(commit.desc);
                if (url) {
                    await env.openExternal(Uri.parse(url));
                }
                return;
            }
            case "copy":
            case "copyHash":
                await env.clipboard.writeText(short);
                window.setStatusBarMessage(
                    localize("commits.copied", "Copied {0}", short),
                    2000
                );
                return;
            case "copyMessage":
                await env.clipboard.writeText(commit.desc);
                return;
            case "rebaseTopic": {
                const { topic, branch } = commit;
                if (!topic) {
                    return;
                }
                const moved = await repository.rebaseTopic(topic, branch);
                window.showInformationMessage(
                    moved
                        ? localize(
                              "commits.rebased",
                              "Topic {0} rebased onto {1}.",
                              topic,
                              branch
                          )
                        : localize(
                              "commits.up to date",
                              "Topic {0} is already on top of {1}.",
                              topic,
                              branch
                          )
                );
                return;
            }
            case "moveToDefault":
            case "moveStackToDefault":
                if (!commit.topic || commit.phase === "public") {
                    return;
                }
                await repository.moveToDefault(
                    node,
                    message.type === "moveStackToDefault"
                );
                window.showInformationMessage(
                    localize("commits.moved", "{0} moved to default.", short)
                );
                return;
            case "amendMessage": {
                if (commit.phase === "public") {
                    return;
                }
                // shortcut: only the first line is edited and the rest is kept;
                // open an editor if bodies ever need rewriting
                const [subject, ...body] = commit.desc.split("\n");
                const edited = await window.showInputBox({
                    prompt: localize(
                        "commits.amend title",
                        "Amend message of {0}",
                        short
                    ),
                    value: subject,
                    ignoreFocusOut: true,
                });
                if (edited?.trim() && edited !== subject) {
                    await repository.editMessage(
                        node,
                        [edited, ...body].join("\n")
                    );
                }
                return;
            }
        }
    }

    dispose(): void {
        this.request++;
        this.unwatch();
        this.viewDisposables.forEach((d) => d.dispose());
        this.disposables.forEach((d) => d.dispose());
    }
}
