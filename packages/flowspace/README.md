# dsh-flowspace

Agent infinite canvas for DeepSeek Harness **0.2.2-rc.3**.

Open **FlowSpace** from the DSH sidebar. Create or attach persistent Agent sessions, connect context and execution ports, and run serial, parallel, bounded-loop or confirmation workflows. Native chat triggers continuations by default, with global and per-node overrides.

The Host owns orchestration and persistent documents; embedded conversation cards use DSH's native Conversation factory, model controls and approvals. Switching pages does not stop a workflow. Restarting the Host requires explicit continuation of interrupted runs.

Install with `dsh plugin --profile web add <path-to-tarball>`. Back up profile configuration before installation. Disable from the plugin page; uninstall with `dsh plugin --profile web remove dsh-flowspace`. Sessions and stored documents remain available after uninstall.

File reference nodes pass paths for the agent to read with its normal tools. Session references capture user/assistant text and compaction summaries, excluding tools and reasoning. Forks inherit conversation history at an exact event boundary and retain the original workspace.

The plugin includes a persistent canvas with low-zoom overview, workflow templates and synchronization, snapshots, floating cards, Git/worktree/Changes views, fanout lanes, native Team delegation and Director/Operator/Watch controls. Node packs support QuickJS, Node and Python execution, widgets and scaffolding. Composite nodes and inline script export are available, with Chinese/English UI.

Independent message links have durable delivery and restart confirmation. New template instances start with disabled links; synchronization preserves existing same-endpoint channels, delivery settings and history. Composite selections touching message links are currently rejected explicitly. Terminal cards provide screen snapshots and a native terminal entry point; live embedded terminals remain future work. Summary Handoff is out of scope.

Required execution-directory and explicit plan-mode configuration must succeed before the Host sends a prompt. Interrupted provider requests require a user rerun decision; completed requests are not replayed.

MIT. Client UI primitives and icons are first-party; React and the DSH UI runtime are shared with the host. See `THIRD_PARTY_NOTICES.md` for generated bundle notices and `package.json` for runtime dependencies.
