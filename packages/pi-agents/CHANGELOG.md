# @hank-warren/pi-agents

## 0.2.3

### Patch Changes

- be6bed0: A child is told whether its parent runs under an RPC client (`PI_SUBAGENT_PARENT_MODE`), so its approvals reach that client as approvals.

## 0.2.2

### Patch Changes

- Handle runs that Pi 1.2 starts from notifications. Pi 1.2.0 fires `before_agent_start` for runs started by `pi.sendMessage(..., { triggerTurn: true })`, as `messageType: "custom"` with no prompt. A subagent no longer resets its turn budget on such a run, and plan mode no longer treats it as revision feedback that discards a plan awaiting approval. Both still add their system-prompt sections to those runs. Behaviour on Pi 1.1 and earlier is unchanged.

## 0.2.1

### Patch Changes

- A worktree or fork that cannot be set up is now a failed agent, not a rejected call. When git cannot create the worktree, or the session cannot be forked (too large for the model, compacted for another model, nothing to fork yet), `Agent` resolves with `status: "failed"` and the reason, `/agents` lists it, and the agents beside it in a script's `Promise.all` carry on. Invalid arguments, such as an unknown model or `cwd` with `worktree`, still reject.

## 0.2.0

### Minor Changes

- Forked subagents, and worktrees in clones without `origin/HEAD`.

  - `Agent` takes `context: "fork"` to start the agent from a copy of the current conversation instead of an empty one; saved agents can make it their default with `context: fork`, and the call wins. The copy is the parent's branch from its latest compaction's kept range, in its original order, so Pi and compaction extensions such as `pi-codex-compaction` read it as they read the parent. Extension state, labels and model or thinking changes stay behind, and the tool call that started the agent is closed with a note that the parent carries on with it. The agent keeps its own model, thinking, tools and role, and its transcript in `/agents` starts at the fork.
  - A fork is refused before it starts when the conversation does not fit in 90% of the agent's model's window, or when the conversation was last compacted by an extension and the agent would run on a different model than the session.
  - `worktree` without `base` now asks origin for its default branch (`git ls-remote --symref origin HEAD`) when the clone has no `origin/HEAD`, instead of failing.

## 0.1.0

### Minor Changes

- Initial release. Claude Code-style subagents for Pi: each agent is its own `pi --mode rpc` process with your extensions, skills and `AGENTS.md`.

  - `Agent`, `SendMessage` and `TaskStop`, started from codemode scripts when codemode is active, with structured results for `Promise.all` fan-out. There are no built-in agents: the main session composes each one (model, thinking, tools, instructions, autocompact, turn budget, cwd, worktree), or starts from a saved agent in `~/.pi/agent/agents/*.md`.
  - Children know they are subagents, cannot start agents of their own, and enforce their tool allowlist on every call, including calls their codemode scripts make. Their permission prompts are shown in the parent, labeled with the agent's name.
  - `autocompact` compacts an agent at a percentage of its own model's context window, through Pi's compaction, so `pi-codex-compaction` still applies.
  - Instructions follow the agent: it inherits the session's instruction files and loads a directory's `AGENTS.md` the first time it works there. `worktree` creates an ordinary git worktree from the remote default branch and never removes it.
  - A one-line summary above the prompt, a drawer below it on `↓`, and a live view of each agent drawn with Pi's own components and the main session's tool renderers, where typing steers the agent. Reports render as Markdown.
  - Agents survive a restart: `/agents` lists them and `SendMessage` resumes them with the setup they ran with.
