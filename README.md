# lots

Every LotsTech app from the command line: LotsInvoice, LotsCRM, LotsSocial, LotsBlog, LotsLink, LotsMail, LotsNotes,
LotsTeam, LotsBusiness, LotsStore and LotsDirectory. Built for people and for AI agents.

```bash
npx @lotstech/cli login invoice
npx @lotstech/cli invoice tools
npx @lotstech/cli invoice list_documents --business-id <id> --limit 5
```

Or install it once: `npm install -g @lotstech/cli`, then use `lots`.

## Sign in

- `lots login <app>` opens your browser to sign in to the app. On the approval screen you choose what this sign-in may
  do, and, where the app offers agent seats, whether it acts as you or as one of your agents.
- `lots login <app> --key` uses a key you made at https://www.lotstech.com/api instead (pass it after `--key`, or on
  standard input). For scripts, set `LOTS_API_KEY` (or `LOTS_INVOICE_KEY`, `LOTS_CRM_KEY` and so on per app).
- Sign-ins are kept in `~/.config/lots/credentials.json`, readable only by you. `lots logout <app>` removes one.
- You see and can remove every connection and key at https://www.lotstech.com/api.

## Use

```bash
lots apps                                   # the apps
lots <app> tools                            # what you can do here, with each tool's inputs
lots <app> <tool> --name value ...          # run a tool; --json '{...}' for complex inputs
lots init <app>                             # commands to add the app's MCP server to Claude Code, Codex and Cursor
```

Flags become the tool's inputs: `--business-id 7c..` is `business_id`, numbers and `true`/`false` are read as such, and
values starting with `{` or `[` as JSON.

## For AI agents

- Output is JSON. Errors go to standard error as `{"error": {...}}`.
- Exit codes: `0` ok, `1` error, `2` usage, `3` needs `--confirm`, `4` not signed in, `5` refused (permission, role or
  not allowed for an agent seat).
- Anything that sends, moves money or deletes needs `--confirm`.
- Each app's setup guide for agents: `https://api.<app host>/setup.md`, for example https://api.lotsinvoice.com/setup.md

The commands come from each app's MCP server (`tools/list`), so they always match what the app offers and what your
sign-in may do.

## License

MIT
