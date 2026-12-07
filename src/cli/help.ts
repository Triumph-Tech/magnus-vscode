export const USAGE = `magnus: read Rock content and propose changes to it

  magnus servers                      Servers signed in through VS Code
  magnus ls [path]                    List what is under a path
  magnus cat <path>                   Print a file's live content
  magnus cat -p <path>                Print the pending version of a file
  magnus replace <path> -o "<old>" -n "<new>" -m "<note>"
                                      Change one exact piece of text in a file
  magnus replace <path> -m "<note>"   Same, with edits piped in as JSON:
                                      {"edits":[{"old":"...","new":"..."}]}
  magnus propose <path> -f <file>     Propose a whole new file
  magnus propose <path> -m "<note>"   Same, with content piped in and a note
  magnus pending                      List pending changes
  magnus pending show <id>            Print a pending change's content
  magnus pending discard <id>         Withdraw a pending change
  magnus mode [review|direct]         Show or change a server's mode
  magnus help agents                  Guidance for AI agents

Options: -s <server> picks a server, -j prints JSON.

Paths use the names shown in the Magnus sidebar, for example
"/Mobile Applications/My App/Pages/Home". Quote paths that contain spaces.

In review mode, which is the default, a change does not reach the server.
It waits as a pending change until a person reviews the diff in VS Code and
pushes it.
`;

export const AGENT_GUIDE = `Using magnus as an AI agent

Magnus gives you the files on a Rock RMS server: mobile, web and TV app
templates, themes and similar. Read and change them only through magnus, never
through files on disk. Content on the server is live, so you do not write to
it. You propose, and a person reviews and pushes in VS Code.

1. Find the file.
     magnus ls -j "/Mobile Applications/My App/Pages"
   Each entry has a "path". Use that path exactly in later commands.

2. Read it in the terminal. Do not save it to a file.
     magnus cat "/Mobile Applications/My App/Pages/Home/Content.xaml"
   If a pending change already exists, a note on stderr says so, and
   "magnus cat -p <path>" prints that version. Read that one: magnus replace
   starts from it, so its changes are kept.

3. Change it with magnus replace and a one line note saying what changed.
     magnus replace "<path>" -o 'Text="Give"' -n 'Text="Give now"' -m "Renamed the giving button"
   For text over several lines, or several edits, pipe JSON in. Write each
   line break inside the JSON text as \\n.
     magnus replace "<path>" -m "Moved the giving card above events" <<'EOF'
     {"edits": [
       {"old": "<Label Text=\\"Events\\" />\\n", "new": ""},
       {"old": "<Label Text=\\"Give\\" />\\n", "new": "<Label Text=\\"Give\\" />\\n<Label Text=\\"Events\\" />\\n"}
     ]}
     EOF
   Edits apply in order. Each old text must match the file exactly once,
   spaces and line breaks included. If one does not, nothing is changed:
   read the file again and include more of the text around it. To delete
   text, give -n "".

4. Tell the person that the change is waiting for their review in the Magnus
   Pending panel in VS Code. In review mode, the default, it is not live
   until they push it.

Only for a large rewrite, propose the whole file. Write it in the system
temporary folder, never in the folder you were started in, and delete it
after proposing:
     tmp=$(mktemp)
     (write the complete new file to "$tmp")
     magnus propose "<path>" -f "$tmp" -m "Rebuilt the home page layout"
     rm "$tmp"
Send the complete file, never a fragment or a diff.

Rules
- Never edit local copies of server files, even when the folder you are
  working in has files with the same names. Some folders keep old exported
  copies that are out of date. Always read and change server content through
  magnus.
- Always give a note. It is what the reviewer and the history will show.
- Never leave files in the person's working folder.
- Keep the file's exact structure and whitespace apart from your change. The
  bytes you send are the bytes that will be compiled and rendered.
- You can only change files that already exist.
- There is no command to push, delete or sign in. Do not look for one, and do
  not call the Rock server yourself to get around this.
- "magnus pending -j" lists what is waiting. "magnus pending discard <id>"
  withdraws one of your proposals.
- If a command says no server is signed in, ask the person to open VS Code and
  expand the server in the Magnus sidebar.
- If the server is in direct mode, replace and propose write at once and say
  so. Only the person can turn that mode on.
`;
