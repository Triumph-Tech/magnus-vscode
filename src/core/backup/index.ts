/**
 * Backup to GitHub: copies chosen server items into a folder of a GitHub
 * repository by committing through GitHub's REST API. No clone, nothing on
 * the user's disk. Start from `runBackup`; the rest is exported for the UI
 * (repository and branch pickers, the confirmation text) and for tests.
 */

export * from "./attribution";
export * from "./backupManifest";
export * from "./backupMessages";
export * from "./backupChoice";
export * from "./backupFingerprints";
export * from "./backupPaths";
export * from "./backupPlan";
export * from "./backupQueue";
export * from "./backupSetup";
export * from "./backupSource";
export * from "./backupWatch";
export * from "./commitMessages";
export * from "./gitHubClient";
export * from "./gitSha";
export * from "./runBackup";
