---
name: argon-subagent
description: Create or edit a subagent definition (agent preset) for Argon's subagent tool — its role, prompt, tools, model and limits. Use when the user asks for a new subagent, agent, agent preset or specialist (for example "a read-only reviewer agent"), or to change an existing one.
---

# Writing an Argon subagent

A subagent is one Markdown file: YAML frontmatter plus the subagent's system prompt as the body.

## Where

- All projects: `~/.argon/agent/agents/<name>.md` (`$ARGON_HOME/agent/agents` if set). The built-in agents (`general-purpose`, `Explore`, `Plan`) were exported here when customization was turned on; edit those files to change them.
- One project: `<project>/.argon/agents/<name>.md` (only in trusted projects). Project files override user files of the same `name`.

Ask the user which one when it is not obvious. Read an existing file in the directory first and follow its style.

## Frontmatter

```markdown
---
name: reviewer # required; how the agent is called
description: "Read-only code reviewer. Use after a change to find bugs; not for writing code." # required; tells the parent model when to use it
display_name: Reviewer # optional label in the GUI
color: teal # red blue green yellow purple orange pink cyan amber teal indigo gray slate rose lime violet fuchsia, or #rrggbb
tools: [read, grep, find, ls, bash] # allowlist; omit for all tools. Claude Code names (Read, Glob, …) are accepted
deny: ["bash: rm *"] # denied tools or "tool: pattern" rules; disallowed_tools is merged in
model: provider/model-id # omit to use the parent's model
thinking: medium # off minimal low medium high xhigh max (available levels depend on the model)
permissionMode: ask # ask | auto
inherit_context: false # true: starts with the parent conversation
max_turns: 30
memory: project # user | project | local: a persistent memory directory
extensions: true # true, false, or a list of extension names
mcp: true
skills: true # true, false, or a list of skill names
enabled: true # false hides it without deleting
---
You are reviewer, … (the system prompt)
```

## Writing it well

- `description` decides when the parent model delegates. Say what it does, when to use it, and when not to.
- A read-only agent gets read-only tools and says so plainly in its prompt; `bash` stays allowed only for inspection.
- Keep the prompt about the role and the output it must return; the parent writes the task.
- Unknown fields and invalid values become warnings, not errors: after writing, tell the user to open Settings → Subagents and check the agent shows without warnings.
