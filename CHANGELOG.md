# Change Log

All notable changes to the **Magnus** VS Code extension are documented in this file. Format loosely based on [Keep a Changelog](https://keepachangelog.com/).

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
