# Supported Nova Syntax Specification (v0.1.0)

> **Document Status:** Canonical Grammar Definition (Stage B)  
> **Target:** Compiler, Language Service, and Visual Synchronizer

---

## 1. File Structure

Every `.nv` file defines a single declarative component with optional parameters/props and local state:

```nova
// Comments start with //
component <ComponentName>(<prop1>: <defaultVal>, ...) {
  state <varName> = <initialVal>
  state <flagName> = true

  render {
    <ElementTree>
  }
}
```

### 1.1 Shorthand forms

Two ergonomic sugar forms parse to exactly the same AST as their canonical
spelling (they add no new runtime semantics):

1. **Page shorthand** — a top-level `page { ... }` block is equivalent to
   `component Page { render { ... } }`. The block accepts the same single root
   element or `if`/`for` directive as a `render` block:

   ```nova
   page {
     view {
       text "Hello"
     }
   }
   ```

2. **Positional content shorthand** — a leading string literal on a
   content-bearing element maps to that element's primary text attribute:
   `text "Hi"` and `text("Hi")` both mean `text(content: "Hi")`; on `button`
   the positional value maps to `label` (`button "Save"` === `button(label: "Save")`).
   Positional shorthand is accepted only on `text`, `heading`, `label`, `option`,
   `item`, `cell`, `link`, and `button`; elsewhere it is a `NOVA-LANG` error and
   an explicit attribute must be used. A positional value that would duplicate an
   already-declared attribute is rejected.

The serializer always emits canonical form, so `page` sugar round-trips to
`component Page { render { ... } }`.

---

## 2. Dynamic State & Props Binding (Micro-Reactivity)

Nova components support reactive state and dynamic string interpolation:

1. **State Declarations:**
   - Declared before the `render` block using `state <name> = <value>`.
   - Supported values: numbers, booleans (`true`/`false`), and quoted strings.
2. **Component Props:**
   - Declared in parentheses after the component identifier: `component Name(prop: default)`.
3. **Template Interpolation:**
   - Reference variables in attributes and text using `{varName}`, e.g., `text(content: "Count: {count}")`.
   - Compiles to `data-nova-bind` and `data-nova-tmpl` for live in-browser DOM updates.
4. **Declarative Actions:**
   - Declared in `onClick`, e.g., `onClick: "count += 1"`, `onClick: "isOnline = !isOnline"`.
   - Mutates state safely without inline JavaScript execution.
   - `loadMore(state, "url?cursor={cursor}")` fetches the next cursor page and appends its rows to a
     `load` state; the URL may be omitted to reuse the state's original load URL.
5. **Two-way form binding:**
   - Declared with `model: "stateName"` on `input`/`textarea`/`select` (and list controls), e.g.
     `input(type: "email", model: "email")`.
   - Compiles to `data-nova-model`; the control is initialized from state and writes back to state on
     `input` (text/number/range) or `change` (checkbox/radio/select). Numbers (`type: "number"`/`"range"`)
     bind as numbers; checkboxes/radios bind as booleans.
   - The `bind` attribute is accepted as an alias for `model`.
6. **Form submission:**
   - Declared with `onSubmit` on `form`, e.g. `form(onSubmit: "submitted = true")`.
   - Compiles to `data-nova-submit`; the action runs on `submit` after `preventDefault()` (same safe
     action grammar as `onClick`).
7. **Form validation:**
   - `form(validate: "errors")` names the state key that receives `{ field: message }`; the form is
     compiled with `novalidate`, so Nova owns the submit.
   - The runtime validates on submit and revalidates on `input`/`change`. An invalid submit blocks the
     action and the POST, focuses the first invalid control, sets `aria-invalid="true"` and
     `data-nova-invalid="true"`, and dispatches `nova:form-invalid`. A valid submit dispatches
     `nova:form-valid`.
   - Native constraints are the contract: `required`, `type`, `min`, `max`, `minlength`, `maxlength` and
     `pattern`.
8. **Optimistic updates:**
   - `optimistic(key, value, "url")` in `onClick`/`onSubmit` applies the state change immediately, then
     POSTs the new value as JSON to the URL. Strings, numbers, booleans, `null` and state paths are
     accepted as the value.
   - A non-ok response or a JSON `{ ok: false }` rolls the state back and dispatches
     `nova:optimistic-rollback`; a success dispatches `nova:optimistic-commit`.
   - A form can carry `optimistic: "stateKey"`: the submitted payload is appended when that state is an
     array, otherwise it replaces the state, and a refusal rolls the previous value back.
9. **Motion reference:**
   - `animation: "fadeIn"` on any element compiles to `data-nv-anim` and plays the animation named in
     the project motion document (see `@nova/motion` / roadmap §5.4).
10. **Theming and theme presets:**
    - `settings.theme` in `nova.project.json` accepts `"light"`, `"dark"` or `"system"`. The compiler
      emits both palettes and sets `data-nova-theme` on `<html>`; the boot script restores the last
      choice from `localStorage["nova:theme"]`.
    - `settings.themePreset` selects a fixed preset: `midnight`, `ocean`, `forest`, `sunset` or `mono`.
      `settings.themeTokens` overrides individual colours on top of the preset.
    - `setTheme('light'|'dark'|'system')` and `toggleTheme()` are valid `onClick`/`onSubmit` actions.
      They change the attribute without a rebuild, persist the mode, and dispatch `nova:theme-changed`.
11. **Virtual loops:**
    - `for (item in items, virtual: "40", overscan: "5")` marks the loop as virtual. `virtual` is the
      fixed row height in pixels; `overscan` is how many rows are rendered above and below the visible
      window (default `3`).
    - The compiler renders only the first window; the runtime renders the visible slice and swaps it on
      scroll, keeping the scroll height with spacer rows (a table loop) or spacer elements (a list).
    - A top-level comma in the loop head starts an option; a comma inside a nested call
      (`for (x in fn(1, 2))`) stays part of the collection expression.
    - A loop with a missing or invalid height stays an ordinary loop, and a table loop still compiles
      to a `<tbody>`.
12. **The API contract and the checked answers:**
    - `state orders = load("/api/orders")` is a data source. The project may declare what that endpoint
      returns in a **contract**: `nova contract generate openapi.json` writes `nova.contract.json` from
      the backend's OpenAPI document, and the manifest points at it with `"contract": "nova.contract.json"`.
    - Every answer the runtime receives is checked against the contract. A mismatch is reported in the
      state as `contractViolation`, through the `nova:contract-violation` event and as the diagnostic
      `NOVA-RUN-6003`. A data source the contract does not cover is reported at build time as
      `NOVA-PROJ-3006`, because its answer is not checked at all.
    - A contract path may name a parameter (`/api/orders/{id}`), and it is matched against the path of
      the URL, so a relative and an absolute URL are the same endpoint.
13. **Real-time and offline writes:**
    - The manifest may declare the real-time streams: `"realtime": { "streams": [{ "url": "/api/events",
      "invalidates": ["/api/orders"] }] }`. The runtime opens them with `EventSource`; an event that names
      the queries it invalidates (`{ "invalidate": ["/api/orders"] }`) makes the runtime fetch them again
      and dispatches `nova:invalidated`.
    - A write that cannot reach the network is queued instead of being rolled back: the runtime dispatches
      `nova:write-queued` (`NOVA-RUN-6004`) and sends the queue when the browser is back online
      (`nova:write-replayed`). A write the server *refuses* still rolls back.
14. **Route chunks (a split build):**
    - `nova export --split` (also on `nova build` and `nova deploy`) writes every route's markup as
      `routes/<name>.<hash>.html` and the inline runtime as one cacheable `nova.<hash>.js`. The page's
      `window.__nova_routes` carries, per route, its `loads` (state key → URL), its initial `state`, and
      the `src` of its fragment.
    - The runtime fetches a route's fragment on navigation (kept for the session, prefetched on hover and
      focus), seeds the route's state keys, starts its loads through the query cache, applies the route's
      runtime parts and dispatches `nova:navigated`. A fragment that cannot be fetched falls back to a
      full navigation. Without `--split`, the route templates stay inline and behaviour is unchanged.
    - Every build also writes `nova.manifest.json`: every emitted file with its SHA-256, size and kind,
      which the deploy verifies and diffs against the last release.

---

## 3. Supported Built-in Elements

| Element Tag | HTML5 Target | Supported Attributes | Supported Child Elements |
| :--- | :--- | :--- | :--- |
| `view` | `<div>` | `class`, `id` | any built-in element or custom component |
| `container` | `<div>` | `class`, `id` | any built-in element or custom component |
| `card` | `<div>` | `class`, `id` | any built-in element or custom component |
| `grid` | `<div>` | `class`, `id` | any built-in element or custom component |
| `section` | `<section>` | `class`, `id` | any built-in element or custom component |
| `nav` | `<nav>` | `class`, `id` | any built-in element or custom component |
| `header` | `<header>` | `class`, `id` | any built-in element or custom component |
| `footer` | `<footer>` | `class`, `id` | any built-in element or custom component |
| `main` | `<main>` | `class`, `id` | any built-in element or custom component |
| `aside` | `<aside>` | `class`, `id` | any built-in element or custom component |
| `article` | `<article>` | `class`, `id` | any built-in element or custom component |
| `text` | `<p>` | `content`, `class`, `id` | none (leaf node) |
| `heading` | `<h2>` | `content`, `class`, `id` | none (leaf node) |
| `link` | `<a>` | `href`, `content`, `class`, `id` | none (leaf node) |
| `button` | `<button>` | `label`, `onClick` *(declarative action ID or mutation expression)*, `class`, `id` | none (leaf node) |
| `label` | `<label>` | `content`, `for`, `class`, `id` | none (leaf node) |
| `input` | `<input>` | `type`, `name`, `value`, `placeholder`, `model` (alias `bind`), `required`, `min`, `max`, `minlength`, `maxlength`, `pattern`, `class`, `id` | none (void element) |
| `textarea` | `<textarea>` | `name`, `placeholder`, `rows`, `model` (alias `bind`), `required`, `class`, `id` | none (leaf node) |
| `select` | `<select>` | `name`, `model` (alias `bind`), `required`, `class`, `id` | `option` |
| `option` | `<option>` | `content`, `value`, `class`, `id` | none (leaf node) |
| `form` | `<form>` | `class`, `id`, `onSubmit`, `validate`, `optimistic`, `action`, `result` | any built-in element or custom component |
| `list` | `<ul>` | `class`, `id` | `item` (and nested elements) |
| `item` | `<li>` | `content`, `class`, `id` | any built-in element or custom component |
| `image` | `<img>` | `src`, `alt`, `class`, `id` | none (void element) |
| `video` | `<video>` | `src`, `poster`, `controls`, `class`, `id` | none (leaf node) |
| `audio` | `<audio>` | `src`, `controls`, `class`, `id` | none (leaf node) |
| `svg` | `<svg>` | `viewBox`, `class`, `id` | any built-in element or custom component |
| `table` | `<table>` | `class`, `id`, `sort`, `order`, `filter`, `page`, `pageSize` (state keys for the table controller) | `row` (and nested elements), or one `for` that compiles to a `<tbody>` |
| `row` | `<tr>` | `class`, `id` | `cell` |
| `cell` | `<td>` | `content`, `colspan`, `rowspan`, `class`, `id` | any built-in element or custom component |

> The authoritative catalog lives in `@nova/language` (`NOVA_ELEMENT_CATALOG`), which both the
> parser/serializer and the renderer consume, so this table and the implementation cannot drift.
> Attributes are not restricted per element; any attribute matching the HTML attribute grammar
> (excluding inline `on*` handlers) is accepted and sanitized, and element tags map through the
> catalog above (unknown tags never reach the output — they are rejected at parse time).

### 3.1 Accessibility attributes (ARIA)

Nova preserves accessibility metadata end-to-end and surfaces gaps as warnings.

- **ARIA state/property attributes** are authored with an underscore and emitted with a hyphen:
  `aria_label: "Close"` → `aria-label="Close"`, `aria_hidden: "true"` → `aria-hidden="true"`.
  The full WAI-ARIA 1.2 attribute set is validated (`ARIA_ATTRIBUTES` in `@nova/language`).
- **`role`** is passed through and validated against `ARIA_ROLES`.
- **`data_*`** attributes follow the same underscore→hyphen mapping (`data_user_id` → `data-user-id`).
- **Diagnostics** (`nova check`) are non-blocking warnings:
  - `NOVA-LANG-2005` — invalid ARIA attribute or role value.
  - `NOVA-LANG-2006` — missing accessible name: `button`/`link` with no accessible name, or
    `image` without an `alt` attribute (an empty `alt: ""` marks a decorative image).
- Accessibility analysis is exposed as `collectAccessibilityDiagnostics(root, uri, …)` rather than
  emitted by `Parser.parse`, so parse output stays free of quality warnings for round-trip/fuzz stability.

---

## 4. Grammar Rules

1. **Component Declaration:**
   - Must begin with `component` followed by an `IDENTIFIER`, optional `(props)`, and an open brace `{`.
2. **State Block:**
   - Zero or more `state <ident> = <literal>` statements preceding `render`.
3. **Render Block:**
   - Must contain a `render { ... }` block enclosing the root element.
4. **Element Instantiation:**
   - `<tag>(<key>: <value>, ...) { <children> }`
   - Attributes are optional and comma-separated within parentheses `(...)`.
   - String attribute values must be enclosed in double quotes `"..."` or single quotes `'...'`.
   - Element body children are enclosed in braces `{ ... }`.
5. **Error Recovery & Diagnostics:**
   - Unterminated strings trigger `NOVA-LANG-1003`.
   - Illegal characters trigger `NOVA-LANG-1001`.
   - Element nesting violations trigger `NOVA-LANG-2003`.

