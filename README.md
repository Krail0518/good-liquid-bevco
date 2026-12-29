# Good Liquid Bev Co CRM — AI Project Scaffold

This scaffold adds an AI-ready engineering layer around the existing Good Liquid Bev Co CRM.

## Important
Do **not** replace or move working production code just to match this folder tree.
First audit the existing repository, then merge only the documentation, skills, prompts,
review workflows, and other structure that fits safely.

## AI Roles
- Claude Code: primary developer
- ChatGPT/Codex: independent reviewer
- GitHub: source of truth for code/review workflow
- Supabase: authoritative persistent data store

See:
- `CLAUDE.md`
- `AGENTS.md`
- `ARCHITECTURE.md`
- `SECURITY.md`
- `docs/standards/engineering-standard.md`

## Modules

### Warehouse Storage
Sidebar: Operations → Warehouse Storage (admin and sales). Tracks every pallet in our
own storage space behind the building (empty cans, finished goods, packaging), makes
the pallet codes and labels, picks outbound orders earliest best by first, and bills
clients for storage. Workflow, tables and the rules the database
enforces: `src/modules/warehouse/README.md`.
