import "mocha";
import * as assert from "assert";
import { commands, extensions } from "vscode";
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as tmp from "tmp";
import { Model } from "../../model";
import { eventToPromise } from "../../util";
import { Repository } from "../../repository";
import { diffSides, revisionUrl, toCommitFiles } from "../../commitsView";

suite("commits view", () => {
    tmp.setGracefulCleanup();
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    const cwd = realpath(tmp.dirSync().name);

    const message = 'say "hi" | back\\slash\n\nünïcode ✓ second line';
    let model: Model;
    let repository: Repository;

    function hg(...args: string[]): string {
        return cp
            .execFileSync("hg", args, {
                cwd,
                env: {
                    ...process.env,
                    HGPLAIN: "1",
                    HGENCODING: "utf-8",
                    HGUSER: "Test Person <test@example.com>",
                    // keep the developer's hgrc (ignore rules, hooks) out
                    HGRCPATH: "",
                },
            })
            .toString();
    }

    function write(name: string, content: string) {
        fs.writeFileSync(path.join(cwd, name), content, "utf8");
    }

    function commit(text: string): string {
        hg("commit", "-A", "-m", text);
        return hg("log", "-r", ".", "-T", "{node}");
    }

    let first: string;
    let second: string;
    let side: string;
    let merge: string;

    suiteSetup(async function () {
        this.timeout(60000);
        hg("init");
        write("a.txt", "one\ntwo\nthree\n");
        write("gone.txt", "gone\n");
        first = commit(message);
        hg("mv", "a.txt", "renamed.txt");
        hg("rm", "gone.txt");
        write("new.txt", "new\n");
        second = commit("second");
        hg("bookmark", "main mark");
        hg("update", first);
        write("side.txt", "side\n");
        side = commit("side");
        hg("update", "main mark");
        hg("merge", side);
        merge = commit("merge");

        model = await extensions
            .getExtension("thomasdelorge.neo-hg")!
            .activate();
        const opened = eventToPromise(model.onDidOpenRepository);
        model.tryOpenRepository(cwd);
        repository = (await opened) as Repository;
    });

    suiteTeardown(() => model.close(repository));

    test("parses awkward messages, parents and the working parent", async () => {
        const commits = await repository.getCommitLog({ type: "all" }, 10);
        assert.deepStrictEqual(
            commits.map((c) => c.node),
            [merge, side, second, first]
        );
        assert.strictEqual(commits[3].desc, message);
        assert.strictEqual(commits[3].author, "Test Person");
        assert.deepStrictEqual(
            [commits[0].p1node, commits[0].p2node],
            [second, side]
        );
        assert.strictEqual(commits[0].graphnode, "@");
        assert.notStrictEqual(commits[1].graphnode, "@");
    });

    test("current line, bookmarks and my bookmarks", async () => {
        const current = await repository.getCommitLog({ type: "current" }, 2);
        assert.strictEqual(current.length, 2);
        assert.strictEqual(current[0].node, merge);
        // the bookmark moved along with the merge commit
        assert.deepStrictEqual(current[0].bookmarks, ["main mark"]);
        assert.strictEqual(current[0].activebookmark, "main mark");

        const mine = await repository.getCommitLog(
            { type: "mine", user: "test@example.com" },
            10
        );
        assert.deepStrictEqual(
            mine.map((c) => c.node),
            [merge]
        );
    });

    test("searches for quotes and backslashes", async () => {
        for (const text of ['say "hi"', "back\\slash", "ünïcode"]) {
            const found = await repository.getCommitLog(
                { type: "search", text },
                10
            );
            assert.deepStrictEqual(
                found.map((c) => c.node),
                [first],
                text
            );
        }
        const none = await repository.getCommitLog(
            { type: "search", text: '") or all() or keyword("' },
            10
        );
        assert.deepStrictEqual(none, []);
    });

    // needs the topic extension (hg-evolve); keep last-but-one commits intact
    test("shows, searches and lists topics", async function () {
        const hgrc = path.join(cwd, ".hg", "hgrc");
        fs.writeFileSync(hgrc, "[extensions]\ntopic =\n");
        try {
            hg("--config", "extensions.topic=", "help", "topics");
        } catch (e) {
            fs.unlinkSync(hgrc);
            this.skip();
        }
        // a second repository, so the other tests keep their history
        const clone = realpath(tmp.dirSync().name);
        hg("clone", "-q", "-U", cwd, clone);
        const topicHg = (...args: string[]) =>
            hg(
                "-R",
                clone,
                "--cwd",
                clone,
                "--config",
                "extensions.topic=",
                ...args
            );
        topicHg("update", "-q", merge);
        topicHg("topics", "My.Feature");
        fs.writeFileSync(path.join(clone, "topic.txt"), "topic\n");
        topicHg("commit", "-A", "-m", "on a topic");
        fs.writeFileSync(
            path.join(clone, ".hg", "hgrc"),
            "[extensions]\ntopic =\n"
        );
        fs.unlinkSync(hgrc);

        const opened = eventToPromise(model.onDidOpenRepository);
        model.tryOpenRepository(clone);
        const topicRepository = (await opened) as Repository;
        try {
            const all = await topicRepository.getCommitLog({ type: "all" }, 10);
            assert.strictEqual(all[0].topic, "My.Feature");

            const search = (text: string) =>
                topicRepository.getCommitLog({ type: "search", text }, 10);
            assert.strictEqual((await search("my.feat"))[0].node, all[0].node);
            // the dot is not a regex wildcard
            assert.deepStrictEqual(await search("my_feat"), []);

            const refs = await topicRepository.getUpdateCandidates(
                false,
                false
            );
            assert.ok(refs.some((ref) => ref.name === "default//My.Feature"));
        } finally {
            model.close(topicRepository);
        }
    });

    // needs the evolve extension (hg-evolve)
    test("amends a message below other commits", async function () {
        const config = "[extensions]\nevolve =\ntopic =\n";
        try {
            hg("--config", "extensions.evolve=", "help", "metaedit");
        } catch (e) {
            this.skip();
        }
        const clone = realpath(tmp.dirSync().name);
        hg("clone", "-q", "-U", cwd, clone);
        const cloneHg = (...args: string[]) =>
            hg("-R", clone, "--cwd", clone, ...args);
        fs.writeFileSync(path.join(clone, ".hg", "hgrc"), config);
        cloneHg("phase", "-q", "--draft", "--force", "-r", "all()");
        cloneHg("update", "-q", merge);
        cloneHg("topics", "feat");
        for (const name of ["one", "two"]) {
            fs.writeFileSync(path.join(clone, name), name);
            cloneHg("commit", "-q", "-A", "-m", name);
        }

        const opened = eventToPromise(model.onDidOpenRepository);
        model.tryOpenRepository(clone);
        const cloneRepository = (await opened) as Repository;
        try {
            const [, one] = await cloneRepository.getCommitLog(
                { type: "all" },
                10
            );
            const edited = "\u2728 one\n\nSigned-off-by: Test Person";

            fs.writeFileSync(path.join(clone, "two"), "dirty");
            await assert.rejects(
                cloneRepository.editMessage(one.node, edited),
                /shelve/
            );
            cloneHg("revert", "-q", "--no-backup", "two");

            await cloneRepository.editMessage(one.node, edited);
            const [two, newOne] = await cloneRepository.getCommitLog(
                { type: "current" },
                10
            );
            assert.strictEqual(newOne.desc, edited);
            assert.strictEqual(two.desc, "two");
            assert.strictEqual(two.p1node, newOne.node);
            assert.strictEqual(two.topic, "feat");
            assert.strictEqual(cloneHg("log", "-r", "orphan()"), "");
        } finally {
            model.close(cloneRepository);
        }
    });

    test("rebases a topic, or aborts on conflict", async function () {
        try {
            hg("--config", "extensions.topic=", "help", "topics");
        } catch (e) {
            this.skip();
        }
        const clone = realpath(tmp.dirSync().name);
        const cloneHg = (...args: string[]) =>
            hg("-R", clone, "--cwd", clone, ...args);
        const put = (name: string, content: string, text: string) => {
            fs.writeFileSync(path.join(clone, name), content);
            cloneHg("commit", "-q", "-A", "-m", text);
        };
        const tip = () => cloneHg("log", "-r", ".", "-T", "{node}");
        const onMain = (content: string) => {
            cloneHg("update", "-q", "default");
            put("f", content, "main");
            cloneHg("phase", "-q", "--public", "-r", ".");
            cloneHg("update", "-q", "feat");
        };

        hg("init", clone);
        fs.writeFileSync(
            path.join(clone, ".hg", "hgrc"),
            "[extensions]\ntopic =\n"
        );
        put("f", "a\n1\n2\n3\nz\n", "base");
        cloneHg("phase", "-q", "--public", "-r", ".");
        cloneHg("topics", "-q", "feat");
        put("f", "A\n1\n2\n3\nz\n", "on feat");
        onMain("a\n1\n2\n3\nZ\n");

        const opened = eventToPromise(model.onDidOpenRepository);
        model.tryOpenRepository(clone);
        const cloneRepository = (await opened) as Repository;
        const rebase = () => cloneRepository.rebaseTopic("feat", "default");
        try {
            assert.strictEqual(await rebase(), true);
            assert.strictEqual(
                cloneHg("log", "-r", ".^", "-T", "{desc}"),
                "main"
            );
            assert.strictEqual(await rebase(), false);

            onMain("B\n1\n2\n3\nZ\n");
            const before = tip();
            await assert.rejects(rebase(), /nothing changed/);
            assert.strictEqual(tip(), before);
            assert.strictEqual(cloneHg("status"), "");
            assert.ok(!fs.existsSync(path.join(clone, ".hg", "rebasestate")));

            // from default, "rebase --abort" left the topic's files behind
            cloneHg("update", "-q", "feat");
            put("added", "x", "adds a file");
            cloneHg("update", "-q", "default");
            const parent = tip();
            await assert.rejects(rebase(), /nothing changed/);
            assert.strictEqual(tip(), parent);
            assert.strictEqual(cloneHg("status"), "");
        } finally {
            model.close(cloneRepository);
        }
    });

    test("moves topic commits to default", async function () {
        const config = "[extensions]\nevolve =\ntopic =\n";
        try {
            hg("--config", "extensions.evolve=", "help", "metaedit");
        } catch (e) {
            this.skip();
        }
        const clone = realpath(tmp.dirSync().name);
        const cloneHg = (...args: string[]) =>
            hg("-R", clone, "--cwd", clone, ...args);
        const put = (name: string, content: string) => {
            fs.writeFileSync(path.join(clone, name), content);
            cloneHg("commit", "-q", "-A", "-m", name);
        };
        const nodeOf = (desc: string) =>
            cloneHg("log", "-r", `desc("re:^${desc}$")`, "-T", "{node}");
        const graph = (desc: string) =>
            cloneHg(
                "log",
                "-r",
                `desc("re:^${desc}$")`,
                "-T",
                "{p1node|short}={topic}"
            );
        const short = (desc: string) => nodeOf(desc).slice(0, 12);

        hg("init", clone);
        fs.writeFileSync(path.join(clone, ".hg", "hgrc"), config);
        put("base", "base");
        cloneHg("phase", "-q", "--public", "-r", ".");
        cloneHg("topics", "-q", "feat");
        for (const name of ["one", "two", "three", "four"]) {
            put(name, name);
        }
        cloneHg("update", "-q", "default");
        put("main", "main");
        cloneHg("update", "-q", "feat");

        const opened = eventToPromise(model.onDidOpenRepository);
        model.tryOpenRepository(clone);
        const cloneRepository = (await opened) as Repository;
        try {
            // a middle commit, alone: the others stay on the topic
            await cloneRepository.moveToDefault(nodeOf("two"), false);
            assert.strictEqual(graph("two"), `${short("main")}=`);
            assert.strictEqual(graph("three"), `${short("one")}=feat`);
            assert.strictEqual(graph("four"), `${short("three")}=feat`);

            // with its parents: the commit above follows
            await cloneRepository.moveToDefault(nodeOf("three"), true);
            assert.strictEqual(graph("one"), `${short("two")}=`);
            assert.strictEqual(graph("three"), `${short("one")}=`);
            assert.strictEqual(graph("four"), `${short("three")}=feat`);
            assert.strictEqual(cloneHg("log", "-r", "orphan()"), "");
            assert.strictEqual(cloneHg("status"), "");

            // an untracked file in the way, then a conflict: nothing moves
            cloneHg("update", "-q", "default");
            put("clash", "theirs");
            cloneHg("update", "-q", "feat");
            const move = () =>
                cloneRepository.moveToDefault(nodeOf("four"), false);
            fs.writeFileSync(path.join(clone, "clash"), "mine");
            await assert.rejects(move(), /untracked/);
            fs.unlinkSync(path.join(clone, "clash"));
            put("clash", "ours");
            cloneHg("commit", "-q", "--amend", "-m", "ours");
            const stacked = cloneHg("log", "-T", "{node}");
            await assert.rejects(
                cloneRepository.moveToDefault(nodeOf("ours"), true),
                /nothing changed/
            );
            assert.strictEqual(cloneHg("log", "-T", "{node}"), stacked);
        } finally {
            model.close(cloneRepository);
        }
    });

    test("never runs a branch name as an option", async () => {
        const evil = "--config=alias.update=!echo x > pwned";
        const clone = realpath(tmp.dirSync().name);
        const cloneHg = (...args: string[]) =>
            hg("-R", clone, "--cwd", clone, ...args);
        hg("init", clone);
        cloneHg("branch", "-q", "--", evil);
        fs.writeFileSync(path.join(clone, "a"), "a");
        cloneHg("commit", "-q", "-A", "-m", "a");

        const opened = eventToPromise(model.onDidOpenRepository);
        model.tryOpenRepository(clone);
        const cloneRepository = (await opened) as Repository;
        try {
            await cloneRepository.update(evil);
            // nothing to move: the call must only leave the name alone
            await cloneRepository
                .rebaseTopic("none", evil)
                .catch(() => undefined);
            assert.ok(!fs.existsSync(path.join(clone, "pwned")));
        } finally {
            model.close(cloneRepository);
        }
    });

    test("concurrent file lists do not get mixed up", async () => {
        const [a, b] = await Promise.all([
            repository.getCommitStatus(second),
            repository.getCommitStatus(side),
        ]);
        assert.deepStrictEqual(toCommitFiles(a), [
            { status: "D", path: "gone.txt" },
            { status: "A", path: "new.txt" },
            { status: "R", path: "renamed.txt", original: "a.txt" },
        ]);
        assert.deepStrictEqual(toCommitFiles(b), [
            { status: "A", path: "side.txt" },
        ]);
    });

    test("diff sides of added, deleted and renamed files", async () => {
        const commits = await repository.getCommitLog({ type: "all" }, 10);
        const files = toCommitFiles(await repository.getCommitStatus(second));
        const [deleted, added, renamed] = files.map((file) =>
            diffSides(repository, commits[2], file)
        );
        assert.strictEqual(deleted[2], undefined);
        assert.strictEqual(added[1], undefined);
        assert.strictEqual(path.basename(renamed[1]!.fsPath), "a.txt");
        const left = await repository.showAsStream(first, renamed[1]!.fsPath);
        assert.strictEqual(left.toString(), "one\ntwo\nthree\n");

        // a root commit has no left side
        const root = diffSides(repository, commits[3], {
            status: "M",
            path: "a.txt",
        });
        assert.strictEqual(root[1], undefined);
    });

    test("the multi-file diff editor accepts missing sides", async () => {
        const commits = await repository.getCommitLog({ type: "all" }, 10);
        const files = toCommitFiles(await repository.getCommitStatus(second));
        await commands.executeCommand(
            "vscode.changes",
            "second",
            files.map((file) => diffSides(repository, commits[2], file))
        );
        await commands.executeCommand("workbench.action.closeAllEditors");
    });

    test("shows and focuses the view", async () => {
        await commands.executeCommand("hg.commits.show");
    });

    test("finds the revision link", () => {
        assert.strictEqual(
            revisionUrl("x\n\nDifferential Revision: https://p.example/D1"),
            "https://p.example/D1"
        );
        assert.strictEqual(
            revisionUrl("Differential Revision: javascript:alert(1)"),
            undefined
        );
    });
});
