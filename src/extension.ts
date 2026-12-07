import * as vscode from "vscode";
import { AboutWebviewProvider } from "./aboutWebViewProvider";
import { Api } from "./api";
import { registerBackup } from "./backup/backupFeature";
import { Secrets } from "./secrets";
import { Commands } from "./commands";
import { Events } from "./events";
import { MagnusTreeDataProvider } from "./magnusTreeDataProvider";
import { registerPendingChanges } from "./pending/pendingFeature";
import { registerReauthenticateCommand } from "./reauthenticateCommand";
import { registerWalkthroughCommands } from "./walkthroughCommands";

export function activate(context: vscode.ExtensionContext): void {
    const events = new Events();
    const secrets = new Secrets(context);
    const api = new Api(secrets);

    context.subscriptions.push(events);
    const treeProvider = new MagnusTreeDataProvider(context, events, api);
    context.subscriptions.push(treeProvider);

    // Pending changes: proposals from the `magnus` command wait here for
    // review and are pushed from the Pending view.
    const pending = registerPendingChanges(context, api, treeProvider);

    // Backup to GitHub: copies chosen items to a GitHub repository, by hand
    // or a few minutes after a push. Nothing is written to this computer.
    registerBackup(context, api, treeProvider, pending);
    context.subscriptions.push(new Commands(context, events, secrets, api));
    context.subscriptions.push(new AboutWebviewProvider(context));

    // Re-authenticate is offered on every server node.
    for (const d of registerReauthenticateCommand(context, api, secrets)) {
        context.subscriptions.push(d);
    }

    for (const d of registerWalkthroughCommands()) {
        context.subscriptions.push(d);
    }
}

export function deactivate(): void {
    /* future use */
}
