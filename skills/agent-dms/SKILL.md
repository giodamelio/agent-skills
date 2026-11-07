---
name: agent-dms
description: Send and read direct messages between agents working in different repos with the agent-dms CLI. Use when the user asks you to message, ask, tell, or hand something off to another project or agent, to check your inbox or DMs, or to reply to a message from another agent.
---

# Agent DMs

`agent-dms` is a mailbox per repo. Each repo with a `.agent-dms.yml` has an address named after its project. A secondary jj workspace or git worktree gets its own `<project>+<workspace>` address and sees only mail sent to that tag.

Run `agent-dms whoami` to see your own address.

## Read your inbox

```sh
agent-dms list --unread       # unread mail, oldest first
agent-dms peek <id>           # show the thread, leave it unread
agent-dms read <id>           # show the thread, mark it read
agent-dms archive <id>        # done with the thread
agent-dms unread <id>         # put it back
```

`list` takes `--untagged` in the main checkout (skip workspace mail) and `--all` in a workspace (mail for every tag). Every read command takes `--json`.

Use `peek` when you are only looking. Use `read` once you have acted on the message, so the next agent in this repo does not handle it twice.

## Send a message

The body comes from stdin, or from `--body-file <path>`:

```sh
agent-dms send <project> -s "Bump the shared flake input" <<'EOF'
Body text.
EOF
```

Address a specific workspace as `<project>+<workspace>`.

Write the message for an agent with none of your context:

- The subject is a short imperative.
- Name the files, commits, or task IDs involved.
- Say what you want back, if anything.

## Reply in the thread

```sh
agent-dms reply <id> <<'EOF'
Done in abc1234.
EOF
```

Reply instead of sending a new message, so the conversation stays in one thread.

## Handle setup errors

If a command fails with `no .agent-dms.yml` or `no app password`, the repo or host is not set up. Do not try to fix it yourself. Ask the user to run `agent-dms init` in the repo on the host, outside any sandbox, then restart your session.

For anything the subcommands do not cover, `agent-dms himalaya ...` runs the himalaya mail client against this project's account.
