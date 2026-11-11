# Nova — Revenue Ways

> **Purpose:** every way this product can generate revenue, in one place — what each one
> is, what it needs, what already exists in the code, and what order to do them in.
>
> **Companion docs:** `research docs/ROADMAP_STATUS.md` (capability gaps),
> `docs/FRONTEND_COMPLETE_PLAN.md` (frontend backlog), `docs/PERFORMANCE_BUDGET.md`.
>
> **Written:** 2026-11-11 · based on the repository state at commit `cf77862`.

---

## 0. The blunt starting point

The repo contains **no revenue machinery at all**. Not "unfinished" — absent:

| Missing rail | Evidence in the repo |
|---|---|
| Accounts / identity | No auth, no user table, no session anywhere in `packages/` or `apps/` |
| License keys / entitlement check | Nothing in `packages/cli` or `apps/desktop` asks "did this person pay?" |
| Payments / billing | `F-67` was "analytics, session replay, **monetization, billing**"; replay shipped, **billing was cut by choice** |
| Distribution you can charge through | `apps/desktop/scripts/build-installer.mjs` fails closed without a signing certificate; `latest.json` has no hosted URL |
| Usage metering | DevServer telemetry/analytics/replay endpoints are **loopback-only**; nothing leaves the machine |
| Server / cloud component | None. No multi-tenant anything |

The roadmap put ~100% of effort into capability and ~0% into commerce. **That is the gap.**

---

## 1. The constraint that decides the model

Nova's thesis: local-first, runs on a 4 GB machine, no cloud, no account, outputs plain
HTML/CSS/JS, no lock-in.

That is **hostile to the usual developer-tool revenue**:

- you cannot meter local compute;
- you cannot charge seats through a login wall you do not have;
- you cannot upsell storage you do not host.

It is also the **advantage**: COGS is near zero, so gross margin is ~90%+ after payment fees.

> **Conclusion: sell the tool, not the usage.**

---

## 2. Price anchors (real, checked 2026-11)

| Product | Model | Price |
|---|---|---|
| JetBrains IDEs | Per seat / year, perpetual fallback license | $259 – $979 per user/year ([jetbrains.com/idea/buy](https://www.jetbrains.com/idea/buy)) |
| JetBrains AI | Credits **or** BYOK add-on | Proven, expected upsell pattern |
| Obsidian | Free app + **optional** commercial license | $50 per user/year ([obsidian.md/pricing](https://obsidian.md/pricing)) |
| Obsidian Sync / Publish | Per user / per site, monthly | $4–5 user/mo · $8–10 site/mo |
| Webflow | Site plans + workspace plans | from ~$15/site/mo; team tier ~$2,500/mo ([breakdown](https://www.withorb.com/pricing-atlas/webflow)) |

Nova sits between JetBrains (a professional tool) and Obsidian (a local-first tool with
optional paid licensing). Price it as a **professional tool**, not a free app with a tip jar.

---

## 3. The revenue rails, in priority order

### Rail 1 — Paid seats (primary, do this first)

**What it is:** free core, paid Pro, sold per seat per year, with a perpetual fallback
license (you keep the last version your license covered).

**Why it fits:** zero infrastructure, ~90% margin, and the gates already exist as discrete
modules — entitlement checks are cheap.

| Tier | Indicative price | What is gated |
|---|---|---|
| **Free** | $0 | Everything one person needs: language, Studio, dev server, build, export, diagnostics, LSP, MCP |
| **Pro (individual)** | ~$149 / year | Deploy targets + versioned releases + rollback, batch media pipeline, per-branch previews, plugin marketplace access |
| **Team** | ~$349 / seat / year | Everything + commercial-use terms, priority support, shared config |
| **Enterprise** | quote | Self-hosted license, procurement, security review, SLA |

**Where the check lives:** the already-signed update channel. The updater verifies an
Ed25519 signature plus SHA-256 before downloading anything (`packages/cli/src/update.ts`,
`scripts/build-installer.mjs`). Sign an entitlement blob into `latest.json` and validate it
at boot — no new trust model required.

**Honest caveat on enforcement:** fully offline software with no DRM means a license is
partly honor-system. Obsidian states outright that its commercial license is *optional*.
Therefore price must be justified by **features**, never by policing.

**Status:** not started · **Build cost:** medium (license format, gate checks in CLI/Studio,
upgrade prompt) · **Margin:** ~90%+ · **Blocked by:** signing certificate, hosted manifest.

---

### Rail 2 — Marketplace revenue share

**What it is:** paid templates, themes, components, snippets and plugins, with a 20–30%
platform take.

**What already exists:** the plugin host with capability gating (`NOVA-EXT-8002`),
`nova add` package manager, declarative `contributes.components`, and the eight-section
Studio snippet library. Distribution is currently plain npm — **no store, no per-plugin
entitlement, no payouts, no review process.**

**Why it matters:** it monetizes the ecosystem *and* covers the AI gap without Nova building
AI — someone else's plugin does it. This is the line that can scale past the team's own
headcount.

**Status:** not started (rails for it exist) · **Build cost:** high (registry, entitlements,
payouts, review) · **Margin:** 70–80% of the take · **Start after:** Rail 1 proves demand.

---

### Rail 3 — AI credits (only after `GAP-AI-01` exists)

There is **no AI layer in the code** — no `ai` package, no provider references anywhere in
`packages/`. Today the only AI-adjacent surface is the MCP server (`nova mcp`), which is a
tool surface for *other* agents.

Two paths, and the choice is a real fork:

| Path | Cost to Nova | Revenue | Local-first story |
|---|---|---|---|
| **BYOK** (user supplies their own OpenAI/Anthropic/Ollama key) | $0 | $0 | Intact — strongly recommended for the free tier |
| **Bundled credits** | Proxy + metering + billing | ~30–50% margin, recurring | Broken — first real cloud component |

JetBrains already sells exactly this (credits *or* BYOK), so it is a proven, expected upsell
rather than a gamble. **Do not build it before the seat business works.**

**Status:** cut by choice (`F-68/69/70/72/73/74`) · **Build cost:** very high · **Margin:** 30–50%.

---

### Rail 4 — Referral revenue on hosting

**What it is:** affiliate/referral deals with Vercel, Netlify, Cloudflare, AWS.

**Why it is nearly free money:** the deploy adapters already shell out to those providers'
own CLIs with the *user's own* account (`packages/cli/src/deploy.ts`). Nova is already
sending customers to them; those clicks can be tracked and compensated.

**Status:** not started · **Build cost:** very low (tagged links, referral parameters) ·
**Margin:** pure · **Do it alongside Rail 1.**

---

### Rail 5 — Services, templates and education (bridge income)

Paid starter kits, themes, a paid course, and agency/consulting builds done *in* Nova.

- Fastest cash, no rails needed.
- Also produces the "built a real product with Nova" proof the roadmap itself demands
  ("the foundation is only proven by what it can produce").
- Doubles as the design-partner pipeline for Rail 1.

**Status:** not started · **Build cost:** low (packaging + marketing) · **Margin:** high, but
not scalable — treat as runway, not as the business.

---

## 4. What not to do

| Anti-pattern | Why not |
|---|---|
| **Become a hosting SaaS** | Biggest ceiling (Webflow's), but means accounts, servers, uptime, support and a different company — and it contradicts the core promise |
| **Cripple the free tier / nagware** | For a solo or small team, word-of-mouth is the only realistic acquisition channel; a hostile free tier kills it |
| **Meter local compute** | Unenforceable, and it will be resented |
| **Ads** | Destroys trust in a tool that touches source code |
| **Open-core with a gutted free binary** | Same failure mode as nagware; also invites forks |

---

## 5. Sequencing

**Do not start with a pricing page.**

1. **Make it distributable and chargeable**
   - code-signing certificate + `signtool verify`
   - host the signed `latest.json`
   - license keys + entitlement check (signed blob, validated at boot)
   - merchant-of-record billing (they absorb global VAT/sales tax on digital goods — the
     single biggest tax trap for a solo founder)
2. **Validate with 10–20 design partners** before setting public prices. There is zero
   paying-customer signal today; any price is a guess until someone swipes.
3. **Ship the Pro gates** (deploy, previews, media batch, marketplace) + a public pricing page.
4. **Then** the marketplace.
5. **Then** AI credits — only if AI-01 exists.

---

## 6. Unit economics (illustrative, not a forecast)

| Line | Value |
|---|---|
| Pro seats × $149/yr | 1,000 seats → ~$149k ARR |
| Payment + tax (merchant of record) | ~3–6% of revenue |
| Infrastructure COGS | ≈ $0 (local-first, no cloud) |
| Support + docs | the real operating cost |
| Gross margin | **~90%+** |

Realistic outcome on the local-first path: a **profitable $100k–$1M ARR business** on a small
team. Not venture-scale unless hosted surfaces (publishing, collaboration, previews) are
added — which is the same fork in the road as cutting AI and cutting billing.

---

## 7. The real bottleneck

**Distribution, not the product.**

A repo with 130 test files, a Rust kernel port and no signed installer, no docs site, no
store listing and no customer case study has nothing to sell *through* yet.

Order of unblocking:

1. Signed, installable binary (an unsigned installer triggers SmartScreen — a conversion killer).
2. A public docs site and one real case study.
3. A payment provider that can issue license keys.
4. A pricing page.

---

## 8. Open decisions (need a human call)

| # | Decision | Options | Impact |
|---|---|---|---|
| 1 | Free-tier scope | Generous (Obsidian-style) vs feature-limited trial | Acquisition vs conversion |
| 2 | Enforcement level | Honor-system license vs periodic online check vs fully offline | Trust vs revenue leakage |
| 3 | AI path | BYOK only vs bundled credits vs both | Cost/revenue vs local-first story |
| 4 | Marketplace take rate | 20% vs 30% | Supply-side attractiveness |
| 5 | Hosting | Never (partner referrals only) vs optional managed publishing | Ceiling vs complexity |
| 6 | Team tier shape | Per-seat only vs per-seat + org license | Enterprise sales friction |
| 7 | Release cadence | Perpetual fallback (JetBrains) vs pure subscription | Perceived fairness, renewal rate |
| 8 | Bridge income | Yes (templates/course/consulting) vs product-only focus | Runway vs focus |

---

## 9. One-line summary

**Sell seats (free core, paid Pro, perpetual fallback), monetize the ecosystem with a
marketplace take, offer AI as BYOK-then-credits, take referral money on hosting, and use
services as bridge income — but build the signed installer, the license check and the
payment rail first, because today the product cannot take money at all.**
