import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { Api } from "./api";
import { Events } from "./events";
import { IconCache } from "./iconCache";
import { normalizeServer } from "./core/itemUris";
import { matchNextChild, pathNames, placeKey } from "./core/pendingPlaces";
import { isThemeNodeUri } from "./core/rootUris";
import { LearnedLocation } from "./core/treeLocations";

/** The custom scheme used in building URIs for Visual Studio Code. */
const customUriSchemeInsecure = "ttmagnus";
const customUriSchemeSecure = "ttmagnuss";

export class MagnusTreeDataProvider implements vscode.Disposable, vscode.TreeDataProvider<ITreeNode | undefined>, vscode.FileSystemProvider {
    private context: vscode.ExtensionContext;
    private events?: Events;
    private api: Api;
    private iconCache: IconCache = new IconCache();
    private didChangeTreeData: vscode.EventEmitter<ITreeNode | undefined> = new vscode.EventEmitter<ITreeNode | undefined>();
    private treeNodeTable: Record<string, ITreeNode> = {};
    private parentItemLookup: Record<string, ITreeNode> = {};
    private treeView: vscode.TreeView<ITreeNode | undefined>;

    // #region Constructors

    public constructor(context: vscode.ExtensionContext, events: Events, api: Api) {
        this.context = context;
        this.events = events;
        this.api = api;

        context.subscriptions.push(vscode.workspace.registerFileSystemProvider(customUriSchemeInsecure, this));
        context.subscriptions.push(vscode.workspace.registerFileSystemProvider(customUriSchemeSecure, this));

        const treeView = vscode.window.createTreeView<ITreeNode | undefined>("magnus-servers", { treeDataProvider: this });
        this.treeView = treeView;
        context.subscriptions.push(treeView);

        // Which rows are open, so pending changes can mark the closest row
        // in view. A nicety only.
        try {
            context.subscriptions.push(
                treeView.onDidExpandElement(event => this.noteExpanded(event.element, true)),
                treeView.onDidCollapseElement(event => this.noteExpanded(event.element, false))
            );
        }
        catch (error) {
            console.error("Magnus: could not follow which rows are open in the Servers list", error);
        }

        this.events.onServerAdded(this.onKnownServersChanged.bind(this));
        this.events.onServerRemoved(this.onKnownServersChanged.bind(this));
        this.events.onRefreshFolder(this.onRefreshFolder.bind(this));
        this.events.onBuildUrl(this.onBuildUrl.bind(this));
        this.events.onUploadUrl(this.onUploadUrl.bind(this));
        this.events.onUploadFolderUrl(this.onUploadFolderUrl.bind(this));
        this.events.onNewFile(this.onNewFile.bind(this));
        this.events.onNewFolder(this.onNewFolder.bind(this));
        this.events.onDeleteUrl(this.onDeleteUrl.bind(this));
        this.events.onCopyId(this.onCopyId.bind(this));
        this.events.onCopyGuid(this.onCopyGuid.bind(this));
        this.events.onCopyValue(this.onCopyValue.bind(this));
        this.events.onRemoteView(this.onRemoteView.bind(this));
        this.events.onRemoteEdit(this.onRemoteEdit.bind(this));

        this.initNoServersContext();
    }

    /** @inheritdoc */
    public dispose(): void {
        this.events = undefined;
        this.learnedLocations.dispose();
        this.expansionChanged.dispose();
    }

    // #endregion

    // #region TreeDataProvider<ITreeNode>

    /** @inheritdoc */
    public readonly onDidChangeTreeData: vscode.Event<ITreeNode | undefined> = this.didChangeTreeData.event;

    /** @inheritdoc */
    public async getTreeItem(element: ITreeNode): Promise<vscode.TreeItem> {
        this.treeNodeTable[element.resource.toString()] = element;

        const iconPath = await this.getTreeItemIconPair(element.serverUrl, element.itemDescriptor.icon, element.itemDescriptor.iconDark);

        const node: vscode.TreeItem = {
            resourceUri: element.resource,
            collapsibleState: element.itemDescriptor.isFolder ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
            label: element.itemDescriptor.displayName,
            tooltip: element.itemDescriptor.tooltip ?? undefined,
            iconPath,
            command: element.itemDescriptor.isFolder ? void 0 : {
                command: "vscode.open",
                arguments: [element.resource],
                title: "Open File"
            },
            contextValue: this.getContextValue(element)
        };

        const note = this.describeBackup?.(element);

        if (note) {
            if (note.description !== "") {
                node.description = typeof node.description === "string" && node.description !== "" ? `${node.description} \u00b7 ${note.description}` : note.description;
            }
            node.tooltip = typeof node.tooltip === "string" && node.tooltip !== "" ? `${node.tooltip}\n\n${note.tooltip}` : note.tooltip;
        }

        const hasOpenCommand = element.itemDescriptor.disableOpenFile !== true
            && !element.itemDescriptor.isFolder
            && (element.itemDescriptor.uri || element.isServer);

        if (hasOpenCommand) {
            node.command = {
                command: "vscode.open",
                arguments: [element.resource],
                title: "Open File"
            };
        }

        return node;
    }

    /** @inheritdoc */
    public async getChildren(element?: ITreeNode | undefined): Promise<ITreeNode[]> {
        if (!element) {
            return this.getServerNodes();
        }

        // VS Code can restore open rows at start up without telling us, but
        // it always asks an open row for its children.
        this.noteExpanded(element, true);

        const children = await this.loadChildren(element);

        // The rows just loaded can change which row is the closest in view.
        this.fireExpansionChanged();

        return children;
    }

    /** The children of a node, without counting it as open in the Servers list. */
    private async loadChildren(element: ITreeNode): Promise<ITreeNode[]> {
        if (!element.itemDescriptor.uri && !element.isServer) {
            return [];
        }
        else {
            const childItemDescriptors = await this.api.getChildItems(element.serverUrl, element.itemDescriptor.uri ?? "");

            const items: ITreeNode[] = childItemDescriptors.map(item => {
                return {
                    serverUrl: element.serverUrl,
                    resource: this.getResourceFromWebUrl(element.serverUrl, item.uri),
                    itemDescriptor: item,
                    isServer: false
                };
            });

            for (const item of items) {
                const key = item.resource.toString();

                this.parentItemLookup[key] = element;
                // Known before the row is drawn, so a file's place can be
                // worked out as soon as its folder has loaded.
                this.treeNodeTable[key] = item;
            }

            this.noteLocations(element, items);

            return items;
        }
    }

    /**
     * The parent of a loaded node. `TreeView.reveal`, which pending changes
     * use to show an item in the Servers list, needs this.
     *
     * @inheritdoc
     */
    public getParent(element: ITreeNode): ITreeNode | undefined {
        return this.parentItemLookup[element.resource.toString()];
    }

    // #endregion

    // #region Private Functions

    /**
     * Initialize the "magnus:noServers" context variable so that the welcome
     * content will only show if no servers have been configured. Otherwise it
     * shows for about 1 second while the extension finishes loading.
     */
    private async initNoServersContext(): Promise<void> {
        const servers = this.context.globalState.get<string[]>("KnownServers", []);

        await vscode.commands.executeCommand("setContext", "magnus:noServers", servers.length === 0);
    }

    /**
     * Gets the nodes to use for the server list.
     *
     * Built synchronously from the saved `KnownServers` list, with no
     * network round-trips. We used to call `GetServer` per server here to obtain a
     * descriptor, but the server currently returns only a placeholder icon
     * string and no other useful fields, so the call blocked initial tree
     * rendering for no payoff (visibly slow with many servers). If/when the
     * server starts returning real per-server tooltips or menu URIs, re-add
     * the fetch lazily and repaint individual rows via `didChangeTreeData`.
     *
     * @returns An array of tree node items.
     */
    private getServerNodes(): ITreeNode[] {
        const nodes: ITreeNode[] = [];
        const servers = this.context.globalState.get<string[]>("KnownServers", []);

        for (const server of servers) {
            try {
                const uri = vscode.Uri.parse(server);

                nodes.push({
                    serverUrl: server,
                    isServer: true,
                    resource: vscode.Uri.from({
                        scheme: uri.scheme.toLowerCase() === "https" ? customUriSchemeSecure : customUriSchemeInsecure,
                        authority: uri.authority
                    }),
                    itemDescriptor: {
                        displayName: uri.authority,
                        tooltip: uri.authority,
                        isFolder: true,
                        icon: "$(server)",
                        iconDark: "$(server)",
                        uri: ""
                    }
                });
            }
            catch {
                // Intentionally left blank.
            }
        }

        return nodes;
    }

    /**
     * Get the context value to use for the tree node.
     *
     * @param node The node whose context value should be calculated.
     *
     * @returns A string that should be passed to the contextValue of the tree item.
     */
    private getContextValue(node: ITreeNode): string {
        const type = node.isServer
            ? "server"
            : (node.itemDescriptor.isFolder ? "folder" : "file");

        let context = `${type}_`;

        if (node.itemDescriptor.id !== null && node.itemDescriptor.id !== undefined && node.itemDescriptor.id !== "") {
            context = `${context}canCopyId_`;
        }

        if (node.itemDescriptor.guid !== null && node.itemDescriptor.guid !== undefined && node.itemDescriptor.guid !== "") {
            context = `${context}canCopyGuid_`;
        }

        if (node.itemDescriptor.copyValue) {
            context = `${context}canCopyValue_`;
        }

        if (node.itemDescriptor.remoteViewUri) {
            context = `${context}canView_`;
        }

        if (node.itemDescriptor.remoteEditUri) {
            context = `${context}canEdit_`;
        }

        if (node.itemDescriptor.deleteUri) {
            context = `${context}canDelete_`;
        }

        if (node.itemDescriptor.newFileUri) {
            context = `${context}canNewFile_`;
        }

        if (node.itemDescriptor.newFolderUri) {
            context = `${context}canNewFolder_`;
        }

        if (node.itemDescriptor.uploadFileUri) {
            context = `${context}canUpload_`;
        }

        if (node.itemDescriptor.uploadFolderUri) {
            context = `${context}canUploadFolder_`;
        }

        if (node.itemDescriptor.buildUri) {
            context = `${context}canBuild_`;
        }

        // Theme nodes get an additional marker so menus can show
        // "Compile Theme" instead of the default "Deploy" label. The
        // underlying command (`magnus.buildUrl`) is unchanged; only the
        // per-menu title differs based on this marker.
        if (isThemeNodeUri(node.itemDescriptor.uri)) {
            context = `${context}isTheme_`;
        }

        // Markers other features add, such as Backup to GitHub. Each ends
        // in "_" like the ones above. A nicety: it never breaks a row.
        for (const markers of this.markerSources) {
            try {
                context = `${context}${markers(node)}`;
            }
            catch (error) {
                console.error("Magnus: could not work out a row's menu markers", error);
            }
        }

        return context;
    }

    /**
     * Gets the icon path element for a tree item.
     *
     * @param serverUrl The URL of the server when the icon path does not contain a scheme and host.
     * @param uri The URI of the icon. This should be changed to the object interface.
     * @param darkUri The URI of the icon. This should be changed to the object interface.
     *
     * @returns The iconPath object that can be used for a TreeItem.
     */
    private async getTreeItemIconPair(serverUrl: string, uri?: string | null, darkUri?: string | null): Promise<string | vscode.Uri | { light: string | vscode.Uri; dark: string | vscode.Uri } | vscode.ThemeIcon | undefined> {
        if (!uri) {
            return undefined;
        }

        // Check if the icon is a standard icon reference.
        const themeIconMatch = uri.match(/^\$\(([^)]+)\)/);
        if (themeIconMatch !== null) {
            return new vscode.ThemeIcon(themeIconMatch[1]);
        }

        // Load the light icon from the remote URI.
        try {
            const light = await this.iconCache.getIcon(this.getFullyQualifiedUrl(serverUrl, uri));
            if (light === null) {
                return undefined;
            }

            // Try to load the dark icon from the remote URI.
            let dark = darkUri ? (await this.iconCache.getIcon(this.getFullyQualifiedUrl(serverUrl, darkUri))) : null;
            if (dark === null) {
                dark = light;
            }

            return {
                light: vscode.Uri.parse(light),
                dark: vscode.Uri.parse(dark)
            };
        }
        catch (e) {
            console.error(e);
            return undefined;
        }
    }

    /**
     * Get a Visual Studio Code resource URI based on the server URL and the
     * absolute path in the provided URL.
     *
     * @param serverUrl The server URL that is handling requests for the url.
     * @param url The url that needs to be translated into a resource.
     *
     * @returns A Uri object that represents the resource.
     */
    private getResourceFromWebUrl(serverUrl: string, url?: string | null): vscode.Uri {
        const serverUri = vscode.Uri.parse(serverUrl);
        const scheme = serverUri.scheme.toLowerCase() === "https"
            ? customUriSchemeSecure
            : customUriSchemeInsecure;

        if (url === undefined || url === null) {
            return vscode.Uri.parse(`${scheme}://${serverUri.authority}/${randomUUID()}`);
        }

        if (url.includes("://")) {
            return vscode.Uri.parse(url);
        }

        if (url.toLowerCase().startsWith("/api/triumphtech/magnus")) {
            return vscode.Uri.parse(`${scheme}://${serverUri.authority}${url.substring(23)}`);
        }
        else {
            return vscode.Uri.parse(`${scheme}://${serverUri.authority}${url}`);
        }
    }

    /**
     * Gets the full HTTP or HTTPS URL for the given Visual Studio Code
     * resource URI.
     *
     * @param uri The URI that needs to be translated.
     *
     * @returns A string that represents the URL on the web.
     */
    private getWebUrlFromResource(uri: vscode.Uri): string {
        if (uri.scheme !== customUriSchemeInsecure && uri.scheme !== customUriSchemeSecure) {
            throw new Error("Unexpected scheme.");
        }

        return vscode.Uri.from({
            scheme: uri.scheme === customUriSchemeSecure ? "https" : "http",
            authority: uri.authority,
            path: `/api/TriumphTech/Magnus${uri.path}`,
            query: uri.query,
            fragment: uri.fragment
        }).toString();
    }

    /**
     * Ensures that the URL is fully qualified with a scheme and host. If not
     * then it will use the scheme and host from the server URL.
     *
     * @param serverUrl The server associated with this URL.
     * @param url The URL that will be checked to see if it is fully qualified.
     *
     * @returns A new string that is fully qualified if the original was not.
     */
    private getFullyQualifiedUrl(serverUrl: string, url: string): string {
        if (url.includes("://")) {
            return url;
        }

        if (!url.startsWith("/")) {
            return `${serverUrl}/${url.substring}`;
        }
        else {
            return `${serverUrl}${url}`;
        }
    }

    // #endregion

    // #region Event Handlers

    /**
     * Called when the list of known servers has changed.
     */
    private onKnownServersChanged(): void {
        this.didChangeTreeData.fire(undefined);
    }

    /**
     * Called when a folder should be refreshed.
     *
     * @param item The folder item that should be refreshed.
     */
    private onRefreshFolder(item: ITreeNode): void {
        this.didChangeTreeData.fire(item);
    }

    /**
     * Called when a node should be built by the server. Perform a POST
     * operation to the specified callback URL.
     *
     * @param item The node item that should be built.
     */
    private onBuildUrl(item: ITreeNode): void {
        if (!item.itemDescriptor.buildUri) {
            return;
        }

        const buildUrl = this.getFullyQualifiedUrl(item.serverUrl, item.itemDescriptor.buildUri);

        // Themes call this "Compile" rather than "Deploy" — the action is
        // a synchronous LESS recompile of the theme's Styles/ folder, not
        // a mobile-app push to a CDN. Switching the labels here keeps the
        // command id stable while the user-visible language tracks the
        // content type. The actionable result (responseMessage from the
        // server) is independent of which verb we used to launch.
        const isTheme = isThemeNodeUri(item.itemDescriptor.uri);
        const title = isTheme
            ? `Compiling ${item.itemDescriptor.displayName}`
            : `Deploying ${item.itemDescriptor.displayName}`;
        const failureFallback = isTheme ? "Compile failed." : "Deploy failed.";

        const options: vscode.ProgressOptions = {
            cancellable: false,
            location: vscode.ProgressLocation.Notification,
            title
        };

        vscode.window.withProgress(options, async progress => {
            try {
                const response = await this.api.buildUrl(buildUrl);

                if (response.actionSuccessful) {
                    progress.report({
                        message: response.responseMessage || "Complete"
                    });
                }
                else {
                    progress.report({
                        message: "Complete"
                    });

                    vscode.window.showErrorMessage(response.responseMessage || failureFallback);
                }

                await new Promise(resolve => setTimeout(resolve, 2000));
            }
            catch (error) {
                if (error instanceof Error) {
                    vscode.window.showErrorMessage(error.message);
                }
            }
        });
    }

    /**
     * Called when a node should be built by the server. Perform a POST
     * operation to the specified callback URL.
     *
     * @param item The node item that should be built.
     */
    private async onNewFile(item: ITreeNode): Promise<void> {
        if (!item.itemDescriptor.newFileUri) {
            return;
        }

        const url = this.getFullyQualifiedUrl(item.serverUrl, item.itemDescriptor.newFileUri);

        const name = await vscode.window.showInputBox({
            title: "Please enter the name of the file to create."
        });

        if (!name) {
            return;
        }

        const options: vscode.ProgressOptions = {
            cancellable: false,
            location: vscode.ProgressLocation.Notification,
            title: `Creating ${name}`
        };

        vscode.window.withProgress(options, async progress => {
            try {
                const response = await this.api.createNewFile(url, name);

                if (response.actionSuccessful) {
                    progress.report({
                        message: response.responseMessage || "Complete"
                    });
                }
                else {
                    progress.report({
                        message: "Complete"
                    });

                    vscode.window.showErrorMessage(response.responseMessage || "Failed to create new file.");
                }

                const parentItem = this.parentItemLookup[item.resource.toString()];

                if (parentItem) {
                    this.didChangeTreeData.fire(parentItem);
                }

                await new Promise(resolve => setTimeout(resolve, 2000));
            }
            catch (error) {
                if (error instanceof Error) {
                    vscode.window.showErrorMessage(error.message);
                }
            }
        });
    }

    /**
     * Called when a node should be built by the server. Perform a POST
     * operation to the specified callback URL.
     *
     * @param item The node item that should be built.
     */
     private async onNewFolder(item: ITreeNode): Promise<void> {
        if (!item.itemDescriptor.newFolderUri) {
            return;
        }

        const url = this.getFullyQualifiedUrl(item.serverUrl, item.itemDescriptor.newFolderUri);

        const name = await vscode.window.showInputBox({
            title: "Please enter the name of the folder to create."
        });

        if (!name) {
            return;
        }

        const options: vscode.ProgressOptions = {
            cancellable: false,
            location: vscode.ProgressLocation.Notification,
            title: `Creating ${name}`
        };

        vscode.window.withProgress(options, async progress => {
            try {
                const response = await this.api.createNewFolder(url, name);

                if (response.actionSuccessful) {
                    progress.report({
                        message: response.responseMessage || "Complete"
                    });
                }
                else {
                    progress.report({
                        message: "Complete"
                    });

                    vscode.window.showErrorMessage(response.responseMessage || "Failed to create new folder.");
                }

                const parentItem = this.parentItemLookup[item.resource.toString()];

                if (parentItem) {
                    this.didChangeTreeData.fire(parentItem);
                }

                await new Promise(resolve => setTimeout(resolve, 2000));
            }
            catch (error) {
                if (error instanceof Error) {
                    vscode.window.showErrorMessage(error.message);
                }
            }
        });
    }

    /**
     * Called when a node should have new files uploaded to it. Perform a POST
     * operation to the specified callback URL.
     *
     * @param item The node item that should be built.
     */
    private async onUploadUrl(item: ITreeNode): Promise<void> {
        if (!item.itemDescriptor.uploadFileUri) {
            return;
        }

        const uploadUrl = this.getFullyQualifiedUrl(item.serverUrl, item.itemDescriptor.uploadFileUri);

        const fileUris = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: true
        });

        if (!fileUris || fileUris.length === 0) {
            return;
        }

        const options: vscode.ProgressOptions = {
            cancellable: false,
            location: vscode.ProgressLocation.Notification,
            title: `Uploading to ${item.itemDescriptor.displayName}`
        };

        vscode.window.withProgress(options, async progress => {
            try {
                const response = await this.api.uploadUrl(uploadUrl, fileUris);

                if (response.actionSuccessful) {
                    progress.report({
                        message: response.responseMessage || "Complete"
                    });
                }
                else {
                    progress.report({
                        message: "Complete"
                    });

                    vscode.window.showErrorMessage(response.responseMessage || "Upload failed.");
                }

                const parentItem = this.parentItemLookup[item.resource.toString()];

                if (parentItem) {
                    this.didChangeTreeData.fire(parentItem);
                }

                await new Promise(resolve => setTimeout(resolve, 2000));
            }
            catch (error) {
                if (error instanceof Error) {
                    vscode.window.showErrorMessage(error.message);
                }
            }
        });
    }

    /**
     * Called when a node should have a folder uploaded to it. Perform a POST
     * operation to the specified callback URL.
     *
     * @param item The node item that should be built.
     */
     private async onUploadFolderUrl(item: ITreeNode): Promise<void> {
        if (!item.itemDescriptor.uploadFolderUri) {
            return;
        }

        const uploadUrl = this.getFullyQualifiedUrl(item.serverUrl, item.itemDescriptor.uploadFolderUri);

        const fileUris = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false
        });

        if (!fileUris || fileUris.length !== 1) {
            return;
        }

        const options: vscode.ProgressOptions = {
            cancellable: false,
            location: vscode.ProgressLocation.Notification,
            title: `Uploading to ${item.itemDescriptor.displayName}`
        };

        vscode.window.withProgress(options, async progress => {
            try {
                const response = await this.api.uploadFolderUrl(uploadUrl, fileUris[0]);

                if (response.actionSuccessful) {
                    progress.report({
                        message: response.responseMessage || "Complete"
                    });
                }
                else {
                    progress.report({
                        message: "Complete"
                    });

                    vscode.window.showErrorMessage(response.responseMessage || "Upload failed.");
                }

                const parentItem = this.parentItemLookup[item.resource.toString()];

                if (parentItem) {
                    this.didChangeTreeData.fire(parentItem);
                }

                await new Promise(resolve => setTimeout(resolve, 2000));
            }
            catch (error) {
                if (error instanceof Error) {
                    vscode.window.showErrorMessage(error.message);
                }
            }
        });
    }

    /**
     * Called when a node should be deleted by the server. Perform a DELETE
     * operation to the specified callback URL.
     *
     * @param item The node item that should be built.
     */
    private async onDeleteUrl(item: ITreeNode): Promise<void> {
        if (!item.itemDescriptor.deleteUri) {
            return;
        }

        const deleteUrl = this.getFullyQualifiedUrl(item.serverUrl, item.itemDescriptor.deleteUri);
        console.log("deleteUrl", deleteUrl);

        const verificationResult = await vscode.window.showInformationMessage(`Do you really want to delete '${item.itemDescriptor.displayName}'?`, {
            modal: true
        }, "Delete");

        if (verificationResult !== "Delete") {
            return;
        }

        const options: vscode.ProgressOptions = {
            cancellable: false,
            location: vscode.ProgressLocation.Notification,
            title: `Deleting ${item.itemDescriptor.displayName}`
        };

        vscode.window.withProgress(options, async progress => {
            try {
                const response = await this.api.deleteUrl(deleteUrl);

                if (response.actionSuccessful) {
                    progress.report({
                        message: response.responseMessage || "Complete"
                    });
                }
                else {
                    progress.report({
                        message: "Complete"
                    });

                    vscode.window.showErrorMessage(response.responseMessage || "Delete failed.");
                }

                const parentItem = this.parentItemLookup[item.resource.toString()];

                if (parentItem) {
                    this.didChangeTreeData.fire(parentItem);
                }

                await new Promise(resolve => setTimeout(resolve, 2000));
            }
            catch (error) {
                if (error instanceof Error) {
                    vscode.window.showErrorMessage(error.message);
                }
            }
        });
    }

    /**
     * Called when an identifier should be copied to the clipboard.
     *
     * @param item The item whose value should be copied.
     */
    private onCopyId(item: ITreeNode): void {
        if (item.itemDescriptor.id !== null && item.itemDescriptor.id !== undefined) {
            vscode.env.clipboard.writeText(item.itemDescriptor.id);
        }
    }

    /**
     * Called when an unique identifier should be copied to the clipboard.
     *
     * @param item The item whose value should be copied.
     */
    private onCopyGuid(item: ITreeNode): void {
        if (item.itemDescriptor.guid !== null && item.itemDescriptor.guid !== undefined) {
            vscode.env.clipboard.writeText(item.itemDescriptor.guid);
        }
    }

    /**
     * Called when a value should be copied to the clipboard.
     *
     * @param item The item whose value should be copied.
     */
    private onCopyValue(item: ITreeNode): void {
        if (item.itemDescriptor.copyValue) {
            vscode.env.clipboard.writeText(item.itemDescriptor.copyValue);
        }
    }

    /**
     * Called when an item should be opened on the web for viewing.
     *
     * @param item The item whose value should be copied.
     */
    private onRemoteView(item: ITreeNode): void {
        if (!item.itemDescriptor.remoteViewUri) {
            return;
        }

        const url = this.getFullyQualifiedUrl(item.serverUrl, item.itemDescriptor.remoteViewUri);

        vscode.env.openExternal(vscode.Uri.parse(url));
    }

    /**
     * Called when an item should be opened on the web for editing.
     *
     * @param item The item whose value should be copied.
     */
    private onRemoteEdit(item: ITreeNode): void {
        if (!item.itemDescriptor.remoteEditUri) {
            return;
        }

        const url = this.getFullyQualifiedUrl(item.serverUrl, item.itemDescriptor.remoteEditUri);

        vscode.env.openExternal(vscode.Uri.parse(url));
    }

    // #endregion

    // #region Pending changes support

    /**
     * The names a person sees from the server down to this resource, such as
     * `/Mobile Applications/My App/Home.xaml`, or null when the tree has not
     * loaded the item in this session.
     */
    public getDisplayPath(resource: vscode.Uri): string | null {
        return this.displayPathOfNode(this.treeNodeTable[resource.toString()]);
    }

    /**
     * The display path of a loaded node, or null when its chain of parents
     * does not reach a server, so that a partial path is never mistaken for
     * a place.
     */
    private displayPathOfNode(start: ITreeNode | undefined): string | null {
        const names: string[] = [];
        let node: ITreeNode | undefined = start;

        for (let depth = 0; node && depth < 200; depth++) {
            if (node.isServer) {
                return `/${names.join("/")}`;
            }

            names.unshift(node.itemDescriptor.displayName);
            node = this.parentItemLookup[node.resource.toString()];
        }

        return null;
    }

    private readonly learnedLocations = new vscode.EventEmitter<LearnedLocation[]>();

    /**
     * Fired when the tree loads file nodes, with each file's place. Pending
     * changes remember these, so a file saved from a restored editor tab still
     * has a place in the Servers list.
     */
    public readonly onDidLearnLocations: vscode.Event<LearnedLocation[]> = this.learnedLocations.event;

    /** Report the places of the files just loaded under a node. A nicety only: it never fails a load. */
    private noteLocations(parent: ITreeNode, children: ITreeNode[]): void {
        try {
            const parentPath = this.displayPathOfNode(parent);

            if (parentPath === null) {
                return;
            }

            const learned: LearnedLocation[] = [];

            for (const child of children) {
                const scheme = child.resource.scheme;

                if (child.itemDescriptor.isFolder || !child.itemDescriptor.uri || (scheme !== customUriSchemeInsecure && scheme !== customUriSchemeSecure)) {
                    continue;
                }

                learned.push({
                    serverUrl: child.serverUrl,
                    contentUrl: this.getWebUrlFromResource(child.resource),
                    displayPath: `${parentPath === "/" ? "" : parentPath}/${child.itemDescriptor.displayName}`
                });
            }

            if (learned.length > 0) {
                this.learnedLocations.fire(learned);
            }
        }
        catch (error) {
            console.error("Magnus: could not note where files sit in the Servers list", error);
        }
    }

    /**
     * Lets pending changes decide what Open and Save mean for a file. With no
     * gate, or when the gate declines, both go straight to the server.
     */
    public contentGate?: {
        /** The held version to show in place of the server's, if any. */
        read(resource: vscode.Uri, contentUrl: string): Promise<Uint8Array | null>;
        /**
         * True when the gate took care of the save, by holding it or by
         * writing it itself, so it must not be written here as well.
         */
        write(resource: vscode.Uri, contentUrl: string, content: Uint8Array): Promise<boolean>;
    };

    /**
     * Backup to GitHub sets this to put grey words beside a backed up item
     * and add to its tooltip. Called while a row is drawn, so it must answer
     * at once from memory.
     */
    public describeBackup?: (node: ITreeNode) => { description: string; tooltip: string } | undefined;

    private readonly markerSources: ((node: ITreeNode) => string)[] = [];

    /**
     * Add extra context value markers for rows, from another feature, such
     * as Backup to GitHub or Undo Last Push. Called while a row is drawn, so
     * it must answer at once from memory. Dispose the result to stop.
     */
    public addContextMarkers(markers: (node: ITreeNode) => string): vscode.Disposable {
        this.markerSources.push(markers);

        return new vscode.Disposable(() => {
            const index = this.markerSources.indexOf(markers);

            if (index !== -1) {
                this.markerSources.splice(index, 1);
            }
        });
    }

    /** Draw rows again, for example after their menu markers changed. With no node, every row. */
    public repaint(node?: ITreeNode): void {
        this.didChangeTreeData.fire(node);
    }

    /** Draw one loaded row again, by its resource. Does nothing for a row the tree has not loaded. */
    public repaintResource(resource: vscode.Uri): void {
        const node = this.treeNodeTable[resource.toString()];

        if (node) {
            this.didChangeTreeData.fire(node);
        }
    }

    /**
     * The display names from the level below the server down to a loaded
     * node, or null when its chain of parents does not reach a server. Names
     * can contain slashes, so they are kept apart rather than joined.
     */
    public getDisplaySegments(node: ITreeNode): string[] | null {
        const names: string[] = [];
        let current: ITreeNode | undefined = node;

        for (let depth = 0; current && depth < 200; depth++) {
            if (current.isServer) {
                return names;
            }

            names.unshift(current.itemDescriptor.displayName);
            current = this.parentItemLookup[current.resource.toString()];
        }

        return null;
    }

    /** Resources of the rows that are open: expanded by the person, or asked for their children since last collapsed. */
    private readonly expandedRows = new Set<string>();

    private readonly expansionChanged = new vscode.EventEmitter<void>();

    /**
     * Fired when a row in the Servers list is expanded or collapsed, or when
     * an open row's children finish loading. Can come in bursts.
     */
    public readonly onDidChangeExpansion: vscode.Event<void> = this.expansionChanged.event;

    /** Whether a row is open in the Servers list. */
    public isExpanded(resource: vscode.Uri): boolean {
        return this.expandedRows.has(resource.toString());
    }

    /**
     * Every row the Servers list has loaded, keyed by `placeKey` (normalized
     * server and display path), with true when the row is open.
     */
    public rowStates(): Map<string, boolean> {
        const states = new Map<string, boolean>();

        for (const node of Object.values(this.treeNodeTable)) {
            const path = this.displayPathOfNode(node);

            if (path !== null) {
                states.set(placeKey(normalizeServer(node.serverUrl), path), this.isExpanded(node.resource));
            }
        }

        return states;
    }

    private noteExpanded(element: ITreeNode | undefined, expanded: boolean): void {
        if (!element) {
            return;
        }

        const key = element.resource.toString();

        if (this.expandedRows.has(key) === expanded) {
            return;
        }

        if (expanded) {
            this.expandedRows.add(key);
        }
        else {
            this.expandedRows.delete(key);
        }

        this.fireExpansionChanged();
    }

    private fireExpansionChanged(): void {
        try {
            this.expansionChanged.fire();
        }
        catch (error) {
            console.error("Magnus: could not report a change of open rows", error);
        }
    }

    /**
     * Expand the Servers list down to the item at a display path and select
     * it. Each level is loaded through `getChildren`, which also records the
     * parents that `reveal` needs. Returns the name that could not be found,
     * or null when the item was revealed.
     */
    public async revealByDisplayPath(serverUrl: string, displayPath: string): Promise<string | null> {
        const wanted = normalizeServer(serverUrl);
        let node: ITreeNode | undefined = this.getServerNodes().find(each => normalizeServer(each.serverUrl) === wanted);

        if (!node) {
            return serverUrl.replace(/^[a-z]+:\/\//i, "");
        }

        let remaining = pathNames(displayPath);

        while (remaining.length > 0) {
            // Loading a level is not opening it: `reveal` below opens the rows.
            const children: ITreeNode[] = await this.loadChildren(node);
            const match = matchNextChild(children.map(child => child.itemDescriptor.displayName), remaining);

            if (!match) {
                return remaining[0];
            }

            node = children[match.index];
            remaining = remaining.slice(match.used);
        }

        await this.treeView.reveal(node, { select: true, focus: true, expand: true });

        return null;
    }

    /** Tell open editors that a file's content changed on the server. */
    public notifyFileChanged(resource: vscode.Uri): void {
        this.didChangeFile.fire([{ type: vscode.FileChangeType.Changed, uri: resource }]);
    }

    // #endregion

    // #region FileSystemProvider

    /** The event emitter for the onDidChangeFile event. */
    private didChangeFile: vscode.EventEmitter<vscode.FileChangeEvent[]> = new vscode.EventEmitter<vscode.FileChangeEvent[]>();

    /** @inheritdoc */
    public onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]> = this.didChangeFile.event;

    /** @inheritdoc */
    public watch(_uri: vscode.Uri, _options: { readonly recursive: boolean; readonly excludes: readonly string[]; }): vscode.Disposable {
        return {
            dispose: () => {
                // Intentionally ignored.
            }
        };
    }

    /** @inheritdoc */
    public async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const url = this.getWebUrlFromResource(uri);

        return await this.api.getFileStat(url);
    }

    /** @inheritdoc */
    public readDirectory(_uri: vscode.Uri): [string, vscode.FileType][] | Thenable<[string, vscode.FileType][]> {
        throw new Error("Method not implemented.");
    }

    /** @inheritdoc */
    public createDirectory(_uri: vscode.Uri): void | Thenable<void> {
        throw new Error("Method not implemented.");
    }

    /** @inheritdoc */
    public async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        const url = this.getWebUrlFromResource(uri);
        const held = await this.contentGate?.read(uri, url);

        return held ?? await this.api.getFileContent(url);
    }

    /** @inheritdoc */
    public async writeFile(uri: vscode.Uri, content: Uint8Array, _options: { readonly create: boolean; readonly overwrite: boolean; }): Promise<void> {
        const url = this.getWebUrlFromResource(uri);

        if (await this.contentGate?.write(uri, url, content)) {
            return;
        }

        await this.api.updateFileContent(url, content);
    }

    /** @inheritdoc */
    public delete(_uri: vscode.Uri, _options: { readonly recursive: boolean; }): void | Thenable<void> {
        throw new Error("Method not implemented.");
    }

    /** @inheritdoc */
    public rename(_oldUri: vscode.Uri, _newUri: vscode.Uri, _options: { readonly overwrite: boolean; }): void | Thenable<void> {
        throw new Error("Method not implemented.");
    }

    // #endregion
}
