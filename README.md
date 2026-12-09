<p align="center">
  <img width="400" src="docs/magnus-vscode.png">
</p>

# Magnus Visual Studio Code Editor for Rock RMS 

Triumph Tech’s Magnus Editor is a full-featured remote editor for Rock RMS. [Rock RMS](https://www.rockrms.com) is an open source Relationship Management System (RMS) and Application Framework for 501c3 organizations.

Magnus allows you to directly edit content hosted in Rock. This is especially useful in the creation of custom websites and mobile apps.

<p align="center">
    <img width="799" src="docs/sample.png">
</p>

# Editing

Click a file in the Magnus tree to open it. Files are read straight from the server; nothing is kept on your computer.

Each server is in one of two modes. In **Review mode**, the default, saving holds your change as a pending change in the **Pending** view, where you can see what changed and push it when you are ready. Nothing is live until you push it. In **Direct mode**, saving writes straight to the server. **Undo Last Push** puts back what a push replaced.

# AI Agents

AI agents can read and change your Rock content through Magnus. Their changes wait in the **Pending** view like your own, and nothing is live until you push it. There is no way for an agent to push, delete or sign in.

Magnus offers its tools to agents through the Model Context Protocol (MCP), a standard most agents support. In the **Pending** view, click **Copy Setup for AI Agents** and add what it copies to your agent's list of MCP servers. On versions of VS Code that support it, the agent built into VS Code has the Magnus tools without any setup.

Agents that run commands can also use the `magnus` command line tool. Run `magnus help agents` to see how.

# Backup to GitHub

Magnus can copy chosen items to a GitHub repository, by hand or shortly after each push.

# Getting Started

To get started you’ll need to:

1. Install the Visual Studio Code Extension
2. Install the Free Magnus Rock Plugin from the Rock Shop. 

Once these two steps are complete you’ll then head over to the plugin settings page (https://your_server/magnus) to provide configuration to maximize the security of your editing experience. Options exist to:

1. Limit the individuals who are allowed to use Magnus.
2. Lockdown IP address and networks that are allowed to connect to the server.
3. Determine which features (e.g. virtual filesystems) that are enabled.

# Additional Details

For more details and documentation on this plugin please see our [Triumph Tech Magnus page](https://www.triumph.tech/magnus).
