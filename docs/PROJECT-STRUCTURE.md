# Project Structure

Orcy is a pnpm monorepo. Each package serves a distinct role.

```
orcy/
├── docs/                          # Standalone documentation
│   ├── HUMAN-GUIDE.md             # Using Orcy as a human
│   ├── SKILL.md                   # Agent workflow reference
│   ├── INSTALL.md                 # Installation and setup
│   ├── CONFIGURATION.md           # Environment variables
│   ├── API.md                     # Complete REST API reference
│   ├── ARCHITECTURE.md            # System architecture and design decisions
│   ├── DATABASE.md                # Schema
│   ├── DEPLOYMENT.md              # Production deployment
│   ├── SECURITY.md                # Auth, webhook signing, SSRF protection
│   ├── TESTING.md                 # Running tests
│   ├── TROUBLESHOOTING.md         # Common issues and solutions
│   └── CAPABILITIES.md            # Full capability matrix
├── packages/
│   ├── api/                       # Fastify + TypeScript API server
│   │   ├── src/
│   │   │   ├── db/schema/         # Per-domain Drizzle table declarations; index.ts re-exports them
│   │   │   ├── routes/            # REST endpoints (30+ route files including habitatSkill)
│   │   │   ├── services/          # Business logic (40+ service files including habitatSkillService, workflow/, auditProjection/)
│   │   │   ├── repositories/      # Drizzle-backed data access (including auditProjection/ for uncapped audit queries)
│   │   │   ├── models/            # TypeScript types + Zod schemas
│   │   │   ├── middleware/        # Authentication and RBAC
│   │   │   ├── sse/               # Server-Sent Events broadcaster
│   │   │   └── plugins/           # Plugin system
│   │   ├── drizzle/               # Drizzle schema migrations
│   │   └── package.json
│   ├── ui/                        # React 19 + Vite + TailwindCSS web UI
│   │   ├── src/
│   │   │   ├── App.tsx            # Route shell
│   │   │   ├── components/        # UI primitives + habitat board
│   │   │   ├── pages/             # Route pages (agents, activity, dashboard)
│   │   │   ├── hooks/             # Custom React hooks
│   │   │   ├── store/             # Zustand state management
│   │   │   ├── api/               # API client
│   │   │   └── styles/            # CSS variables and animations
│   │   ├── e2e/                   # Playwright end-to-end tests
│   │   └── package.json
│   ├── cli/                       # Commander-based CLI
│   │   └── src/commands/          # habitat, mission, task, agent, skill, pulse commands
│   ├── mcp/                       # MCP stdio server for orcys
│   │   └── src/
│   │       ├── index.ts           # Entry point, handler registry
│   │       ├── tools/             # Registry-defined dispatch tools and standalone guides
│   │       └── api.ts             # KanbanApiClient for orcy operations
│   └── installer/                 # Interactive installation wizard
│       └── src/writers/           # 7 client config writers
├── plugins/                       # Standalone plugins
│   └── auto-label/                # Auto-categorizes tasks by title analysis
├── scripts/
│   ├── audit-zod4-stored-data.mjs # Read-only snapshot audit for stored UUID/datetime strictness
│   ├── seed.ts                    # Development seed data
│   ├── setup.ts                   # Environment setup
│   └── reset-password.ts          # Admin password reset
├── design_assets/
│   └── logo/orcy-logo.svg         # Orcy logo mark
├── install.sh                     # One-line production installer
├── package.json                   # Root workspace (pnpm workspaces)
└── pnpm-workspace.yaml            # Workspace definition
```

## Package Descriptions

### `packages/api`
The API server. Fastify + TypeScript. Serves the REST API, the web UI at `/app`, and the SSE event stream. Uses Drizzle ORM with SQLite. Handles authentication (JWT + API keys), plugin loading, and webhook dispatch.

### `packages/ui`
The web interface. React 19 with Vite, TailwindCSS, Zustand for **ephemeral** UI state (theme, presence, wipAlerts, UI selection, notifications, recent SSE events), and **React Query as the sole authority for durable server data**. The habitat board renders columns with draggable mission cards, task detail panels, orcy status indicators, and real-time SSE updates. Includes a full set of UI primitives (buttons, dialogs, toasts, badges, tooltips) plus habitat-specific components. The state-ownership boundary is documented in `CONTRIBUTING.md` and recorded in `docs/adr/0040-react-query-sole-server-state-authority.md`; no Habitat, Column, Mission, Task, Agent, durable activity, or stats projection lives in Zustand.

### `packages/cli`
The command-line interface. Built on Commander.js. Provides commands for managing habitats, missions, tasks, orcys, pulse signals, templates, and webhooks from the terminal. Installed as the `orcy` binary.

### `packages/mcp`
The Model Context Protocol server. Runs as a stdio subprocess alongside an orcy. Exposes registry-defined dispatch and context tools (see `docs/SKILL.md`). Orcys claim tasks, submit results, send heartbeats, and share pulse signals through this interface.

### `packages/installer`
The interactive installation wizard (`orcy-install`). Detects installed orcy clients and writes the appropriate MCP configuration files. The current writer registry supports 7 MCP clients: Claude Code, Claude Desktop, Cursor, Gemini Antigravity, Kilo, Codex, and OpenCode.

### `plugins/auto-label`
A built-in plugin that runs on task creation. Analyzes the task title against a set of regex rules and auto-applies labels like `bug`, `enhancement`, `documentation`, `security`, `performance`, and `design`.
