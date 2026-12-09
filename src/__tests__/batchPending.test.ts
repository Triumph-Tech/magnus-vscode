import { describe, expect, it } from "vitest";
import {
    BatchItemResult, BatchOutcome, batchDiscardedMessage, batchHasProblems, batchProblemMessage, batchPushedMessage, batchUndoHasProblems, batchUndoMessage,
    discardAllConfirm, listLines, liveCount, mainDomain, planBatch, pushAllConfirm, runBatch, serverDisplayName
} from "../core/batchPending";

const SERVER = "https://rock.example.org";
const OTHER = "https://rock.other.church";

type Rec = { id: string; serverUrl: string; contentUrl: string; displayPath: string; displayPathKnown?: boolean };

function rec(id: string, displayPath: string, serverUrl = SERVER): Rec {
    return { id, serverUrl, contentUrl: `${serverUrl}/api/TriumphTech/Magnus/x/${id}.lava`, displayPath };
}

function emptyOutcome(): BatchOutcome<string> {
    return { pushed: [], alreadyLive: [], stale: [], storedDifferently: [], failed: null, notTried: [] };
}

describe("mainDomain", () => {
    it("drops the subdomain", () => {
        expect(mainDomain("https://rock.example.org")).toBe("example.org");
        expect(mainDomain("https://a.b.example.org/")).toBe("example.org");
        expect(mainDomain("example.org")).toBe("example.org");
        expect(mainDomain("HTTPS://Rock.Example.ORG")).toBe("example.org");
    });

    it("keeps three labels for endings such as co.uk and com.au", () => {
        expect(mainDomain("https://rock.church.co.uk")).toBe("church.co.uk");
        expect(mainDomain("https://rock.church.org.au")).toBe("church.org.au");
        expect(mainDomain("https://rock.church.com.au")).toBe("church.com.au");
        expect(mainDomain("https://church.co.uk")).toBe("church.co.uk");
    });

    it("does not treat a long ending as a country ending", () => {
        expect(mainDomain("https://rock.church.org.church")).toBe("org.church");
    });

    it("shows IPs, localhost and single-label hosts as they are, with the port", () => {
        expect(mainDomain("http://192.168.1.20:8080")).toBe("192.168.1.20:8080");
        expect(mainDomain("http://192.168.1.20")).toBe("192.168.1.20");
        expect(mainDomain("http://localhost:6229")).toBe("localhost:6229");
        expect(mainDomain("http://rockdev")).toBe("rockdev");
        expect(mainDomain("http://[::1]:6229")).toBe("[::1]:6229");
    });

    it("leaves the port off a domain", () => {
        expect(mainDomain("https://rock.example.org:8443")).toBe("example.org");
    });
});

describe("serverDisplayName", () => {
    it("is the main domain when no other server shares it", () => {
        expect(serverDisplayName(SERVER, [SERVER, OTHER])).toBe("example.org");
        expect(serverDisplayName(SERVER, [])).toBe("example.org");
    });

    it("is the full host when another known server shares the main domain", () => {
        const known = [SERVER, "https://sandbox.example.org", OTHER];

        expect(serverDisplayName(SERVER, known)).toBe("rock.example.org");
        expect(serverDisplayName("https://sandbox.example.org", known)).toBe("sandbox.example.org");
        expect(serverDisplayName(OTHER, known)).toBe("other.church");
    });

    it("does not count the same server twice, however it is written", () => {
        expect(serverDisplayName(SERVER, ["https://ROCK.example.org/", "rock.example.org"])).toBe("example.org");
    });

    it("tells servers apart by port when that is the only difference", () => {
        const known = ["https://rock.example.org", "https://rock.example.org:8443"];

        expect(serverDisplayName("https://rock.example.org:8443", known)).toBe("rock.example.org:8443");
    });
});

describe("planBatch", () => {
    const records = [
        rec("b", "/Mobile Apps/Sandbox/App/Pages/Home/content.xaml"),
        rec("a", "/Mobile Apps/Sandbox/App/Pages/About/content.xaml"),
        rec("c", "/Themes/Main/theme.css"),
        rec("d", "/Mobile Apps/Prod/App/Pages/Home/content.xaml"),
        rec("e", "/Mobile Apps/Sandbox/App/x.xaml", OTHER)
    ];

    it("holds one server's changes in the order the Pending view shows them, with their group", () => {
        const plan = planBatch(records, { serverUrl: SERVER });

        expect(plan.map(item => item.record.id)).toEqual(["d", "a", "b", "c"]);
        expect(plan.map(item => item.line)).toEqual([
            "Home › content.xaml  (Prod › App)",
            "About › content.xaml  (Sandbox › App)",
            "Home › content.xaml  (Sandbox › App)",
            "Themes › Main › theme.css"
        ]);
    });

    it("holds only one group's changes for a group, without repeating the group", () => {
        const plan = planBatch(records, { serverUrl: SERVER, group: { key: "/Mobile Apps/Sandbox/App", label: "Sandbox › App" } });

        expect(plan.map(item => item.record.id)).toEqual(["a", "b"]);
        expect(plan.map(item => item.line)).toEqual(["About › content.xaml", "Home › content.xaml"]);
    });

    it("is empty for a group that no longer has changes", () => {
        expect(planBatch(records, { serverUrl: SERVER, group: { key: "/Nope", label: "Nope" } })).toEqual([]);
    });
});

describe("listLines", () => {
    const lines = (count: number): string[] => Array.from({ length: count }, (_, i) => `file${i + 1}`);

    it("lists every line when they fit", () => {
        expect(listLines(lines(10))).toBe(lines(10).join("\n"));
    });

    it("lists the first nine and how many more past ten", () => {
        const shown = listLines(lines(25)).split("\n");

        expect(shown).toHaveLength(10);
        expect(shown[8]).toBe("file9");
        expect(shown[9]).toBe("and 16 more");
    });

    it("never says and 1 more", () => {
        expect(listLines(lines(11)).split("\n").pop()).toBe("and 2 more");
    });
});

describe("confirms", () => {
    it("asks to push a server's changes, naming the count and the server", () => {
        const text = pushAllConfirm({ serverUrl: SERVER }, "example.org", ["a.lava", "b.lava"]);

        expect(text.message).toBe("Push 2 changes to example.org?");
        expect(text.detail).toBe("");
        expect(text.confirm).toBe("Push");
    });

    it("names the group and speaks of one change in the singular", () => {
        const text = pushAllConfirm({ serverUrl: SERVER, group: { key: "/k", label: "Sandbox › App" } }, "example.org", ["a.lava"]);

        expect(text.message).toBe("Push 1 change in Sandbox › App to example.org?");
        expect(text.detail).toBe("");
        expect(text.confirm).toBe("Push");
    });

    it("asks to discard, says it cannot be undone, and offers keeping first", () => {
        const many = discardAllConfirm({ serverUrl: SERVER }, "example.org", ["a", "b", "c"]);

        expect(many.message).toBe("Discard 3 pending changes for example.org? This cannot be undone.");
        expect(many.detail).toBe("");
        expect(many.confirm).toBe("Discard");
        expect(many.cancel).toBe("Keep My Changes");

        const one = discardAllConfirm({ serverUrl: SERVER, group: { key: "/k", label: "Main" } }, "example.org", ["a"]);

        expect(one.message).toBe("Discard 1 pending change in Main for example.org? This cannot be undone.");
        expect(one.confirm).toBe("Discard");
        expect(one.cancel).toBe("Keep My Change");
    });
});

describe("runBatch", () => {
    function pusher(results: Record<string, BatchItemResult<string> | Error>): { calls: string[]; push: (id: string) => Promise<BatchItemResult<string>> } {
        const calls: string[] = [];

        return {
            calls,
            push: async id => {
                calls.push(id);
                const result = results[id];

                if (result instanceof Error) {
                    throw result;
                }
                return result;
            }
        };
    }

    it("pushes each change in turn", async () => {
        const { calls, push } = pusher({
            a: { kind: "pushed", storedDifferently: false, undo: "ua" },
            b: { kind: "pushed", storedDifferently: false, undo: null }
        });
        const started: number[] = [];
        const outcome = await runBatch(["a", "b"], push, (_r, i) => started.push(i));

        expect(calls).toEqual(["a", "b"]);
        expect(started).toEqual([0, 1]);
        expect(outcome.pushed).toEqual([{ record: "a", undo: "ua" }, { record: "b", undo: null }]);
        expect(batchHasProblems(outcome)).toBe(false);
        expect(liveCount(outcome)).toBe(2);
    });

    it("skips a change that changed on the server and goes on", async () => {
        const { calls, push } = pusher({
            a: { kind: "stale" },
            b: { kind: "pushed", storedDifferently: false, undo: "ub" },
            c: { kind: "already-applied" },
            d: { kind: "missing" }
        });
        const outcome = await runBatch(["a", "b", "c", "d"], push);

        expect(calls).toEqual(["a", "b", "c", "d"]);
        expect(outcome.stale).toEqual(["a"]);
        expect(outcome.alreadyLive).toEqual(["c"]);
        expect(liveCount(outcome)).toBe(2);
        expect(batchHasProblems(outcome)).toBe(true);
    });

    it("stops at the first failed push and reports the rest as not tried", async () => {
        const { calls, push } = pusher({
            a: { kind: "pushed", storedDifferently: false, undo: "ua" },
            b: new Error("The server did not answer"),
            c: { kind: "pushed", storedDifferently: false, undo: "uc" }
        });
        const outcome = await runBatch(["a", "b", "c", "d"], push);

        expect(calls).toEqual(["a", "b"]);
        expect(outcome.failed).toEqual({ record: "b", reason: "The server did not answer" });
        expect(outcome.notTried).toEqual(["c", "d"]);
        expect(outcome.pushed.map(p => p.record)).toEqual(["a"]);
    });

    it("notes a file the server stored differently as pushed and as a problem", async () => {
        const { push } = pusher({ a: { kind: "pushed", storedDifferently: true, undo: "ua" } });
        const outcome = await runBatch(["a"], push);

        expect(outcome.pushed).toHaveLength(1);
        expect(outcome.storedDifferently).toEqual(["a"]);
        expect(batchHasProblems(outcome)).toBe(true);
    });
});

describe("after a batch", () => {
    const name = (id: string): string => `${id}.lava`;

    it("says briefly that everything went live", () => {
        expect(batchPushedMessage(7, "example.org")).toBe("Pushed 7 changes to example.org.");
        expect(batchPushedMessage(1, "example.org")).toBe("Pushed 1 change to example.org.");
    });

    it("says how many need a look because they changed on the server", () => {
        const outcome = emptyOutcome();

        outcome.pushed = ["a", "b", "c", "d", "e", "f"].map(record => ({ record, undo: null }));
        outcome.stale = ["g"];
        expect(batchProblemMessage(outcome, name)).toBe("6 pushed. 1 needs your review because it changed on the server.");

        outcome.stale = ["g", "h"];
        expect(batchProblemMessage(outcome, name)).toBe("6 pushed. 2 need your review because they changed on the server.");
    });

    it("says which push failed and how many were not tried", () => {
        const outcome = emptyOutcome();

        outcome.failed = { record: "a", reason: "The server did not answer." };
        outcome.notTried = ["b", "c", "d"];
        expect(batchProblemMessage(outcome, name)).toBe("Nothing was pushed. Could not push a.lava: The server did not answer. It is still pending. 3 more were not tried and are still pending.");

        outcome.notTried = ["b"];
        expect(batchProblemMessage(outcome, name)).toContain("1 more was not tried and is still pending.");

        outcome.notTried = [];
        expect(batchProblemMessage(outcome, name)).toBe("Nothing was pushed. Could not push a.lava: The server did not answer. It is still pending.");
    });

    it("counts changes already on the server as pushed, and names a file stored differently", () => {
        const outcome = emptyOutcome();

        outcome.pushed = [{ record: "a", undo: null }];
        outcome.alreadyLive = ["b"];
        outcome.storedDifferently = ["a"];
        expect(batchProblemMessage(outcome, name)).toBe("2 pushed. The server stored a.lava differently from what was sent. Open it to check.");

        outcome.storedDifferently = ["a", "b"];
        expect(batchProblemMessage(outcome, name)).toBe("2 pushed. The server stored 2 files differently from what was sent. Open them to check.");
    });

    it("says briefly what Discard All did", () => {
        expect(batchDiscardedMessage(7, "example.org")).toBe("Discarded 7 pending changes for example.org. The server was not changed.");
        expect(batchDiscardedMessage(1, "example.org")).toBe("Discarded 1 pending change for example.org. The server was not changed.");
    });
});

describe("undoing a batch", () => {
    const clean = { undone: 0, alreadyBack: 0, changedSince: 0, gone: 0, storedDifferently: 0, failed: null, notTried: 0 };

    it("is quiet when every file was put back", () => {
        const outcome = { ...clean, undone: 6, alreadyBack: 1 };

        expect(batchUndoHasProblems(outcome)).toBe(false);
        expect(batchUndoMessage(outcome)).toBe("Put back the earlier version of 7 files.");
        expect(batchUndoMessage({ ...clean, undone: 1 })).toBe("Put back the earlier version of 1 file.");
    });

    it("reports files that changed since in one summary", () => {
        const outcome = { ...clean, undone: 5, changedSince: 2 };

        expect(batchUndoHasProblems(outcome)).toBe(true);
        expect(batchUndoMessage(outcome)).toBe("Put back the earlier version of 5 files. 2 were left as they are because they changed on the server after the push. Undo them from Recently Pushed to compare.");
        expect(batchUndoMessage({ ...clean, undone: 1, changedSince: 1 })).toContain("1 was left as it is because it changed on the server after the push. Undo it from Recently Pushed to compare.");
    });

    it("reports files no longer listed, a failure and what was not tried", () => {
        const outcome = { ...clean, gone: 1, failed: { name: "a.lava", reason: "Timed out" }, notTried: 2 };

        expect(batchUndoHasProblems(outcome)).toBe(true);
        expect(batchUndoMessage(outcome)).toBe("Nothing was put back. 1 was no longer in Recently Pushed, so there was nothing to undo for it. Could not put back a.lava: Timed out. 2 more were not tried.");
    });

    it("reports files the server stored differently", () => {
        expect(batchUndoMessage({ ...clean, undone: 2, storedDifferently: 1 })).toBe("Put back the earlier version of 2 files. The server stored 1 of them differently from what was sent. Open it to check.");
    });
});
