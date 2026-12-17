# AgentHub — rules for coding agents

- **Design specs and plans go in `private/`** (`private/specs/`, `private/plans/`), never under `docs/`.
  `private/` is ignored by git; `docs/` is public and only holds documentation for people using AgentHub.
- Never commit `.data/` (PIN hash, settings, agent setup), `private/` or `logs/`.
- No personal details in code, tests or docs: no names, emails, addresses, client or project names.
  Use neutral examples ("you", `~/projects/example`, `example.ts.net`).
- **No silent cloud fallback.** If a local service (speech, local model or gateway) is unavailable, fail
  visibly and name it. Never reroute to a cloud API, another account or another provider without explicit
  confirmation for that action. Use cloud services only for features designed and disclosed as such.
