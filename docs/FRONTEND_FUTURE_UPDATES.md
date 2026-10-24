# The frontend stack - future updates

**Scope:** the two areas that are deliberately **not** on the critical path:
the **tooling, quality and operations** layer (§8) and the **AI / MCP**
layer (§9).

**The rest** - rendering, data, auth, design systems, media, motion and 3D -
is in [`FRONTEND_ROADMAP.md`](./FRONTEND_ROADMAP.md).

**Why these two are deferred.** They do not change what Nova *is*: a
compiler, a Studio and a static output ✓. They change how a team *works
with* it ✓ - and a team can work with Nova today, with a plain editor, a
plain CI and their own AI tooling ✓. The MCP layer (§9) is the exception
worth making early, because it is small ✓ and it reuses machinery that
already exists ✓.

---

## 8. Tooling, quality and operations

| What | Who does it | Nova |
|---|---|---|
| Unit / integration tests | Vitest, Jest | ✅ 955 tests |
| E2E / browser tests | Playwright, Cypress | ✅ **done** - `e2e/studio.spec.ts` drives the real Studio in a real Chrome ✓ |
| Component testing | Testing Library, Chromatic | ❌ |
| Visual regression | Chromatic, Percy | ❌ |
| Monorepo | pnpm, Turborepo, Nx | ✅ (pnpm) |
| CI/CD | GitHub Actions, Vercel, Buildkite | ✅ the CI, the deploy adapters |
| Preview environments | Vercel, Netlify | ❌ (a local `nova dev` only) |
| Feature flags | LaunchDarkly, Unleash, PostHog | ❌ |
| Error tracking | Sentry, Bugsnag | ❌ |
| Observability / tracing | OpenTelemetry, Sentry | ⚠️ the DevServer's status endpoints only |
| Analytics | PostHog, Amplitude | ❌ |
| Product analytics, session replay | - | ❌ |
| Monetization, billing | Stripe | ❌ |
| Docs, changelog | - | ✅ the roadmap, the feature plan |

### To do
1. ~~**Playwright E2E, and open the Studio in a real browser.**~~ ✅ - `e2e/studio.spec.ts`
   opens the Studio in the Chrome that is already installed ✓ (no browser
   download ✓, not locally and not in CI ✓), checks that the preview renders
   the project ✓, that nothing throws in the page ✓, and that a page which
   fetches its own API renders the data ✓. A separate CI job runs them ✓.
   **What is still open:** the coverage is deliberately small ✓ - the visual
   editor's interactions (the inspector, the drag and drop, the conflict
   panel) are not driven yet ✓, and there is no visual-regression baseline ✓.
2. **A visual-regression baseline** - the Studio's look is a product
   surface ✓; a screenshot test would catch a broken layout ✓.
3. **Preview environments** - `nova deploy` already knows how to publish ✓; a
   per-branch preview is a small addition ✓.
4. **Feature flags** - a small subset of the runtime config ✓: the deploy
   environment's variables are already injected ✓, so a flag is a variable ✓.
5. **Error tracking and tracing** - the runtime's `nova:state-changed` and
   `nova:form-result` events ✓ are already a usable hook ✓; a reporter that
   forwards them is a small step ✓.
6. **A linter and a formatter for `.nv`** - the language has a catalog ✓
   and a parser ✓; the diagnostics already cover the errors ✓, so a formatter
   is mostly a printer ✓ (the serializer exists ✓).
7. **Analytics** - only if the product needs it ✓ (it is a *product*
   decision, not a technical one ✓).

---

## 9. AI and the protocol layer

| What | Who does it | Nova |
|---|---|---|
| LLM integration | Vercel AI SDK, LangChain | ❌ (AI-01) |
| Streaming responses | AI SDK | ❌ |
| Tool calling, agents | AI SDK, MCP clients | ❌ |
| **MCP server** (expose your tools to an agent) | MCP servers everywhere | ✅ **done** - `nova mcp` speaks the protocol on stdio (legacy handshake + modern per-request versions) and exposes `nova_diagnose`, `nova_explain`, `nova_fix`, `nova_read_source`, `nova_search`, `nova_apply_edit` and `nova_undo` |
| Copilot, inline AI | Copilot, Cursor | ❌ |
| AI-generated UI | v0, Bolt | ❌ |
| AI in the editor (diagnose, explain, fix) | Copilot | 🚧 the ingredients exist ✓ |

### The MCP opportunity - the one thing worth doing early

MCP (Model Context Protocol) is the open standard for connecting an AI
agent to tools and data sources ✓. Nova already has **both halves an MCP
server needs**:

- **A structured diagnostics contract** - every code has an explanation, a
  severity, a fix and a location ✓ (`nova explain` ✓, `nova fix` ✓, the JSON
  and SARIF output ✓). An agent can therefore ask *"what is wrong with this
  project?"* and get a **structured** answer ✓ - not a screen scrape ✓.
- **A working editor integration** - the LSP ✓ (`nova lsp --stdio` ✓) proves
  the project can be read and edited from outside ✓.

An MCP server for Nova exposes:

| Tool | What it does |
|---|---|
| `nova_diagnose(path)` | the diagnostics of a file (or of the project), with codes, severities, locations and the fixes that are available ✓ |
| `nova_explain(code)` | what a code means and how to fix it ✓ |
| `nova_fix(path, code, apply)` | list the quick fixes, or apply them - one at a time, with the project re-checked between them ✓ |
| `nova_read_source(path)` | read a project file ✓ |
| `nova_search(text)` | search the project's sources ✓ |
| `nova_apply_edit(path, edits)` | an atomic, undoable edit - the inverse edits come back ✓ |
| `nova_undo(path, inverse)` | restore a file with those inverse edits ✓ |

The result: **an AI agent can debug and repair a Nova project** ✓ - and it
reuses the existing machinery ✓ instead of inventing an agent protocol ✗.

**It is built.** `nova mcp` (with `--project <dir>`, default the current
directory) speaks the protocol on stdio with no external dependency ✓. It
serves both protocol eras: the legacy `initialize` handshake (through
`2025-11-25`) and the modern one, where every request carries its version in
`_meta` and `server/discover` reports what is supported ✓. An unsupported
version is refused with the list of the supported ones ✓. Every path is
project-relative and confined to the project root ✓, and every write goes
through the transaction journal ✓. Covered by `tests/mcp.test.ts` (21),
including a real stdio handshake against the built CLI ✓.

That was a better first AI step than the text-to-video bet (AI-02 ✗) and
than the general provider adapter (AI-01 ✗) - it is *small* ✓, it is
*immediately useful* ✓, and it is the natural place for the AI work to
start ✓.

### To do
1. ~~**An MCP server**~~ ✅ - the tools above ✓, over the existing diagnostics
   and the project model ✓.
2. **AI-01 (the provider adapter + structured operations)** - the model
   proposes an *operation* ✓, not a patch ✓; the operation is validated
   against the project model ✓, shown as a diff ✓, and applied atomically ✓
   (or rejected ✓). The core must work with the AI offline ✓.
3. **AI-02 (text-to-video)** - the orchestration ✓, on top of the media
   pipeline ✓.
4. **The "accept / reject / rollback" UX** - the timeline already records the
   state history ✓, so an AI edit can be a first-class step in it ✓.

---

## How these two connect to the rest

```
MCP server  ──>  the diagnostics contract  ──>  nova explain / nova fix
     │                                              │
     └──>  the project model  ──>  atomic, undoable edits
                                                    │
the query cache  ──>  the runtime  ──>  the compiler's tree
```
