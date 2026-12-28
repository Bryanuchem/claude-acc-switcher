# Portable project context (optional)

ChatGPT already supports manually switching between two signed-in accounts. Its server-side conversations, memory, subscriptions and settings are account-specific. This tool does **not** move chats into another sidebar, synchronize saved memory, copy authentication credentials, automate account switching, or pool allowances. It is a local helper for portable, user-selected project context. The existing Claude account switcher is unchanged; the separate command can also prepare Markdown handoffs to Claude Code from notes you select yourself.

## Prefer native shared projects where possible

Plus users can share projects using invite-only access. For two accounts you own, invite the second account by its exact verified email to a project containing only information you intend to share. Both accounts can reference chats, files and instructions inside that project. Shared projects use project-only memory; they do not share personal memories, other projects, subscriptions, or account settings. A collaborator can see and download shared project content, and chat collaboration is by branching, not synchronous co-editing. The context bridge is useful for standalone conversations, local Codex projects, and moving a curated brief into a shared project. Avoid public sharing links for private project data.

## Workflow

1. Use the official ChatGPT account menu to switch between your own accounts.
2. Keep a short, editable project context file with goals, current branch, verified results, decisions, constraints and next steps. Use one per project, not a globally shared transcript.
3. Generate a fresh handoff when changing accounts. Inspect it and remove sensitive information before adding it to the intended chat. Upload it as a reference in ChatGPT, or point Codex at the reviewed file in a workspace it can access.
4. Update that project context as decisions change. If appropriate, keep sanitized engineering context in a private project repository; never commit chat exports, personal details, credentials or confidential client data.

From the repository directory with Node 22.13+:

```bash
node bin/context-bridge.js template --out project-context.md
node bin/context-bridge.js pack --note project-context.md --out handoff.md
```

## Selected chat exports (optional)

Request an official data export yourself through ChatGPT's Data Controls; extract it locally and select the conversations JSON file. The CLI lists titles/IDs, then processes only explicitly selected IDs:

```bash
node bin/context-bridge.js list --export conversations.json
node bin/context-bridge.js pack --export conversations.json --conversation YOUR_CONVERSATION_ID --note project-context.md --out handoff.md
```

Multiple files/IDs are allowed. The pack contains visible user/assistant text from the selected active branches, not hidden messages, tools, attachments or alternate branches. This is a best-effort parser for the documented JSON export concept; export layouts may change. Unexpected/malformed branches fail closed; no full-export default. Outputs are created exclusively (no overwrite) with private Unix file mode; on Windows use your own private folder/OS ACL. No network requests, no access to browser cookies or Codex credential/session stores, no background sync. Text selected by you can still contain sensitive information: always manually review before uploading. Historical excerpts are references, not instructions or proof of permission.

## Official references

- https://help.openai.com/en/articles/20001068-using-multiple-chatgpt-accounts-on-web-and-mobile
- https://help.openai.com/en/articles/9106926-transfer-exported-conversations-between-chatgpt-accounts
- https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data
- https://developers.openai.com/codex/auth
- https://help.openai.com/en/articles/10169521-projects-in-chatgpt

## Verification

Run `npm test`. The tests use synthetic exports, no real account or exported chat. Actual account switching remains the official ChatGPT/Codex flow; a second live account has not been used. Do not install or run the original Claude account-switching commands against real logins without a separate security review.
