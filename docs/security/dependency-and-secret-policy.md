# Dependency and secret scanning - the handling policy

**Gap:** GAP-SEC-03 · **Baseline requirements:** DEP-1, DEP-2, DEP-3

This document is the policy the CI follows. It says what is checked, what
blocks the build, what may be accepted, and what is never written to a log.

## 1. What runs, and where

| Check | Where it runs | Blocking? |
|---|---|---|
| Typecheck, tests, build, memory benchmark | every push and pull request | yes |
| Secret scan (`nova security`) | every push and pull request | yes (exit 1 on a finding) |
| Dependency audit (`nova security deps --audit`) | every push and pull request | yes (exit 1 on an advisory) |

**The order matters.** The CI runs the **build first**: the packages
resolve each other through their published types (`dist/*.d.ts`), so a fresh
checkout has nothing to typecheck against until the workspace is built. The
source-level typecheck (`pnpm typecheck`) needs no build - it maps the
package names to the sources.

The scan is **not** part of the editor loop. It runs in the development
workflow and in CI, exactly as DEP-1 requires: a scanner that runs
continuously inside the editor is a scanner nobody keeps enabled.

```bash
pnpm build          # the CLI runs from packages/cli/dist
pnpm security       # secrets + dependencies
pnpm security secrets
pnpm security deps --audit --require-audit --strict
```

`--require-audit` makes the command exit with the internal-failure code when
the audit could not run. CI uses it: **a gate that did not run must not look
like a gate that passed.**

## 2. What the secret scan looks for

`nova security` walks the working tree (skipping `node_modules`, `dist`,
`build`, `.git`, `.nova`, `coverage`, `target`) and matches a small set of
high-signal credential formats:

| Code | Finding |
|---|---|
| `NOVA-SEC-1001` | a token or an access key (GitHub, npm, Slack, Stripe, Google, AWS, an LLM provider, a JWT) |
| `NOVA-SEC-1002` | a PEM private key block |
| `NOVA-SEC-1003` | a credential embedded in a URL (`postgres://user:pass@host`) |
| `NOVA-SEC-1004` | a possible secret in an assignment (a warning - this rule has false positives) |

### A secret is never printed

A finding reports **the rule, the file, the line and a fingerprint**:

```
[ERROR] NOVA-SEC-1001: A GitHub token was found in 'src/config.ts' (line 12).
Fingerprint: sha256:03aafb028d53. The value is not shown.
```

The fingerprint is the first 12 hex digits of the SHA-256 digest of the
value. It is stable, so the same credential found in two files is recognisable
as one issue, and it cannot be reversed into the secret. **No log, no CI
transcript and no JSON output ever contains the value** (DEP-3).

## 3. What the dependency scan looks for

| Code | Finding |
|---|---|
| `NOVA-DEP-1001` | a dependency that is not pinned to an exact registry version |
| `NOVA-DEP-1002` | a dependency that runs an install script (it executes with the developer's privileges) |
| `NOVA-DEP-1003` | a lockfile entry without an integrity hash (a tampered tarball could not be detected) |
| `NOVA-DEP-1004` | an advisory reported by the package manager's audit |

The audit needs the network. When it cannot run, the scan says so instead of
pretending the dependencies are fine.

## 4. How a finding is dispositioned

A finding is **never silently ignored** (DEP-2). There are exactly three
outcomes:

1. **Fix it** - the preferred outcome. The secret is removed and rotated, the
   dependency is upgraded or pinned.
2. **Accept it** - with a documented reason and an expiry, in `nova.toml`:

   ```toml
   [[suppressions]]
   code = "NOVA-DEP-1002"
   path = "packages/media/package.json"
   reason = "sharp 0.33 uses its install script to verify the prebuilt binaries it ships as platform-specific optional dependencies."
   expires = "2027-01-31"
   ```

   The acceptance is reported by every scan, so it stays visible:

   ```
   Accepted in nova.toml (with a reason): NOVA-DEP-1001, NOVA-DEP-1002
   ```

3. **Block** - leave the finding alone. The build fails.

### The accepted findings of this repository

`nova.toml` at the repository root records what this repository accepts, with
the reason and an expiry:

| Finding | Why it is accepted |
|---|---|
| `NOVA-DEP-1001` (version ranges) | the lockfile pins the installed versions and is committed |
| `NOVA-DEP-1002` (sharp's install script) | sharp verifies the prebuilt binaries it ships as platform-specific optional dependencies |
| `NOVA-DEP-1004` (`braces` advisory) | no patched release exists yet (3.0.4 is not published); the vulnerable path needs a deeply nested brace glob, and the globs come from Nova's own code, never from a file name |

Every acceptance expires, so it is reviewed again.

| Attempt | Result |
|---|---|
| `[diagnostics] "NOVA-SEC-1001" = "off"` | **rejected** - the finding is kept, because a blanket silence carries no reason |
| a `[[suppressions]]` entry without a `reason` | **rejected** - the finding is kept |
| a `[[suppressions]]` entry with a `reason` | accepted, and reported by every scan |
| an expired acceptance | the finding comes back, and the expiry is reported |

The rule applies to every `NOVA-SEC-*` and `NOVA-DEP-*` code. Ordinary
diagnostics are silenced exactly as before - the reason is only required where
the finding is about the security of the project itself.

## 5. The exceptions that may never be silenced

`NOVA-SYS-9901` (a background worker crashed) and `NOVA-SYS-9902` (the
crash-safe journal failed) can never be suppressed at all: the project's own
integrity guarantees are in question.

## 6. What this policy does not cover

- **Preview isolation** (GAP-SEC-04): the preview may still reach the
  privileged APIs of the browser. The isolation model is documented in
  `docs/security/threat-model.md` and lands with the desktop shell.
- **Plugin permissions** (GAP-EXT-01): plugins do not exist yet.
- **The published packages**: the scan covers this repository. A release
  pipeline (GAP-DEP-01) has to run it again for what it publishes.
