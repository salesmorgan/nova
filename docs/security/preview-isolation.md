# The preview security model

**Gap:** GAP-SEC-04 (Phase A) · **Baseline requirements:** PERM-4, PRV-5, PRV-7

The Nova Studio edits a project by showing it. The page in the preview frame
is **the user's project** - and, from the moment AI-01 and EXT-01 land, it
will also be **code Nova or a plugin produced**. The preview and the Studio
share one origin, so the server cannot tell them apart by origin alone. This
document describes how they are told apart anyway, and what is still not
covered.

## The trust boundary

| | Trusted | Not trusted |
|---|---|---|
| **The Studio** (`/__nova_studio`) | yes - it is Nova's own UI | |
| **The previewed page** (`/` and every project route) | | yes - it renders the project, which may be user, AI or plugin code |
| **A local process** (the CLI, curl) | out of scope - it is the user's own machine | |

## What is enforced

### 1. The API is not reachable from the preview

`/__nova_api/*` is the interface that reads and writes the project: the
source, the assets, the document operations, the export. The preview may not
use it.

The server decides with two headers, both of which a page **cannot forge**
(they are forbidden headers in the Fetch standard):

- **`User-Agent`** tells the server whether this is a browser at all. A local
  tool (the CLI, curl, a test) is not a browser and therefore not the
  preview.
- **`Referer`** tells the server which page made the call. A browser sends it
  for a same-origin request, so a request from the preview names the preview.

A browser request is therefore only accepted when its `Referer` names the
Studio (`/__nova_studio` or `/studio`). A browser request **without** a
`Referer` is refused: the caller asked for it to be hidden, so it cannot be
attributed to the Studio.

```
403  the preview calls /__nova_api/source      (Referer: http://127.0.0.1:3000/)
403  the preview hides its Referer             (no Referer)
200  the Studio calls /__nova_api/source       (Referer: http://127.0.0.1:3000/__nova_studio)
200  the CLI calls /__nova_api/source          (not a browser)
```

### 2. The preview runs under a content security policy

The previewed page is served with a CSP that allows only the dev server
itself (`default-src 'self'`), forbids `object`, `base-uri` and framing other
pages, and does not allow `unsafe-eval` - the compiled runtime never
evaluates code, it parses actions itself. The Studio has its own, slightly
stricter policy (it may not embed anything from the network).

### 3. The preview frame is sandboxed

The preview frame carries `sandbox="allow-scripts allow-same-origin
allow-forms"`. It may run its scripts and keep its origin - the Studio has to
be able to *inspect* the preview, that is the whole point of a visual
editor - but it may not open windows, navigate the top window, download, or
submit a form to another origin.

### 4. The message bridge only listens to the preview frame

The Studio and the preview talk over `postMessage`. Both ends now check
**who** sent the message (`event.source`), not just the origin: only the
preview frame can drive the Studio, and the preview only listens to its
parent.

### 5. What was already enforced

Loopback-only binding, an explicit opt-in for anything else, a `Host`
allow-list (DNS-rebinding defence), an `Origin` check on every route, and
path containment on every filesystem operation.

## What is **not** covered yet

| Gap | Why | Lands with |
|---|---|---|
| **Process isolation** | A sandboxed frame is still the same OS process as the page. A sandbox escape (or any bug in the browser) reaches the filesystem. True isolation needs the preview in a separate process. | `GAP-PKG-01` (the OS webview) |
| **The preview may still read the Studio's DOM** | Both share one origin, and the Studio has to be able to read the preview's DOM. The reverse direction therefore cannot be closed in a browser tab. | `GAP-PKG-01` (separate webviews) |
| **Plugins** | A plugin's code runs in a **worker** 🟢, not in the page and not in the Studio's process 🟢; every privileged call it makes goes through the host 🟢, and the host checks the capability against the project's `nova.toml` before it does anything 🟢. A call that was not approved is refused 🟢 and reported as `NOVA-EXT-8002` 🟢. The permission store is the only source of truth 🟢 - a grant with a reason and an expiry 🟢. | `GAP-EXT-01` |
| **A local malicious process** | It can talk to the loopback server directly. That is outside Nova's trust boundary (it is the user's own machine). | - |

## Consequence for the roadmap

`PERM-4` and `PRV-5` stay **[PARTIAL]** until the desktop shell exists: in a
browser tab, the preview and the Studio are one origin, and the API gate is
the strongest boundary a browser allows. `PRV-7` is **[IMPLEMENTED]**: the
model is documented here and enforced by the server.

Because of that, **AI-generated code must not be previewed in the same origin
as the Studio** until `GAP-PKG-01` ships - the API gate keeps it from
rewriting the project, but it can still read what the Studio shows.
