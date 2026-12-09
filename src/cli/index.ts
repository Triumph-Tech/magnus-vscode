import * as readline from "readline";
import { PendingStore } from "../core/pendingStore";
import { serveMcp } from "./mcp";
import { CliIo, run } from "./run";

function readStdin(): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];

        process.stdin.on("data", chunk => chunks.push(chunk as Buffer));
        process.stdin.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
        process.stdin.on("error", reject);
    });
}

function confirm(question: string): Promise<boolean> {
    return new Promise(resolve => {
        const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });

        prompt.question(`${question} (y/N) `, answer => {
            prompt.close();
            resolve(/^y(es)?$/i.test(answer.trim()));
        });
    });
}

const io: CliIo = {
    out: text => {
 process.stdout.write(text); 
},
    outBytes: bytes => {
 process.stdout.write(Buffer.from(bytes)); 
},
    err: text => {
 process.stderr.write(text); 
},
    readStdin,
    isInteractive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    stdinIsTerminal: process.stdin.isTTY === true,
    confirm,
    cwd: process.cwd(),
    store: new PendingStore(),
    now: () => new Date()
};

const argv = process.argv.slice(2);

// `magnus mcp` keeps reading standard input line by line for as long as the
// AI agent is connected, so it runs outside the one-shot command runner.
(argv[0] === "mcp" && argv.length === 1 ? serveMcp() : run(argv, io)).then(
    code => {
 process.exitCode = code; 
},
    error => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
);
