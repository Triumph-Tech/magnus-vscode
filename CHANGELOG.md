# Change Log

All notable changes to the **Magnus** VS Code extension are documented in this file. Format loosely based on [Keep a Changelog](https://keepachangelog.com/).

## [1.3.0] - Unreleased

This release adds a review step before changes go live, a way for AI
agents to work with Magnus safely, and backups to GitHub.

### Added

- **Review mode and pending changes.** In Review mode, the new default,
  saving a file holds your change as a pending change in the new
  **Pending** view. Open it to see exactly what changed, then push it
  or discard it. Nothing is live until you push it. **Direct mode**
  keeps the old behavior of saving straight to the server, and you can
  switch each server between the two.
- **The `magnus` command** for AI agents. It can list, read and change
  files on your server, and every change it makes waits in the Pending
  view for you. It cannot push, delete or sign in. Run
  `magnus help agents` to see how an agent uses it.
- **MCP for AI agents.** `magnus mcp` offers the same tools over the
  Model Context Protocol, so any agent that supports MCP can use
  Magnus. **Copy Setup for AI Agents** in the Pending view copies the
  entry to add to your agent. The agent built into VS Code gets the
  Magnus tools by itself on versions of VS Code that support it.
- **Backup to GitHub.** Copy chosen items to a GitHub repository, by
  hand, shortly after a push, or when Magnus notices the server
  changed.
- **Undo Last Push.** Every write to the server keeps what it replaced,
  so you can put the earlier version back from **Recently Pushed** in
  the Pending view.

## [1.2.0] - Unreleased

This release adds a Getting Started walkthrough and a round of
reliability improvements. Editing works with every supported plugin
version, and plugin **2.4** adds more files to the tree (see below).

### Added

- **Get Started with Magnus**, a walkthrough available from the Welcome
  tab, the Help and Documentation panel, or the command palette
  (**Magnus: Open Getting Started**).
- **Re-authenticate Server…** on the right-click menu of a server, for
  when stored credentials expire.
- **Block template files.** With plugin 2.4, any block without a
  dedicated editor shows one file per Code Editor or Block Template
  setting, named `{AttributeKey}.{ext}`, for people with Administrate
  on the block.

### Changed

- The **Servers** tree shows the saved server list immediately instead
  of waiting for each server to answer first.
- **Add Server** prompts stay open when focus moves to another window,
  so you can switch to a password manager mid-flow.
- An expired session is renewed with a fresh login automatically, once,
  before a request is reported as failed.
- Requests wait up to 60 seconds instead of 10, so one slow response
  from a busy server no longer fails the action.
- A save the server declines, such as clearing a block setting that has
  a default value, now says the server did not accept the change
  instead of "Unexpected response received from server."

### Fixed

- The **Help and Documentation** panel links now go to the right
  places: Getting started, Documentation and Report issue.

## [1.0.2]

- Bumped version to 1.0.2.
- Added support for custom language extension to C#.

## [1.0.1]

- Bumped version to 1.0.1.
- Added link to issue tracker.

## [1.0.0]

- Initial release.
