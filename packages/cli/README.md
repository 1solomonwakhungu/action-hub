# @action-hub/cli

The `action-hub` command for [Action Hub](https://github.com/1solomonwakhungu/action-hub), which puts one fixed MCP tool in front of all your MCP servers and skills. Requires Node.js 20.11 or later.

```bash
action-hub init --harness claude-code   # import existing servers and configure a host
action-hub doctor                       # check the setup
action-hub test-search "open a pull request"
```

`init` also accepts `claude-desktop`, `cursor`, `codex`, `opencode`, `pi` and `vscode`. The [project README](https://github.com/1solomonwakhungu/action-hub#readme) covers daemon mode, OAuth and the full command list.

MIT licensed.
