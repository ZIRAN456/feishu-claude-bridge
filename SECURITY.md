# Security Policy

## Threat model

This bridge is designed for **one operator, one bot, one machine**:

- It answers only 1:1 messages whose sender `open_id` equals `ALLOWED_OPEN_ID`.
- The agent's file tools are restricted to `SANDBOX_DIR`; `Bash` is never granted.
- `FEISHU_APP_SECRET` and `ROUTER_API_KEY` are expected to live in environment variables, not in `.env`.

It is **not** a multi-tenant service and does not attempt to be one.

## What the fence does and does not do

`--allowedTools` restricts which Claude Code tools may run and which paths they may touch.
It is a **capability restriction inside the agent runtime**, not an OS-level sandbox:
a vulnerability in the agent runtime, or a deliberate misconfiguration that adds `Bash`,
would step outside this boundary. Treat it as defense-in-depth, not as a jail.

## Reporting

Please use GitHub's private vulnerability reporting (Security → Report a vulnerability)
rather than a public issue. Include reproduction steps and the affected commit.

## Operational checklist

- Keep `ALLOWED_OPEN_ID` set; an empty value must never be treated as "allow all".
- Rotate `FEISHU_APP_SECRET` if it has ever been written to disk or shell history.
- Do not enable group chats without adding an explicit sender allow-list per chat.
- Run the bridge under a dedicated OS user with access only to `SANDBOX_DIR`.
