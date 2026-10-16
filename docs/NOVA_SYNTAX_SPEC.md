# Supported Nova Syntax Specification (v0.1.0)

> **Document Status:** Canonical Grammar Definition (Stage B)  
> **Target:** Compiler, Language Service, and Visual Synchronizer

---

## 1. File Structure

Every `.nova` file defines a single declarative component:

```nova
// Comments start with //
component <ComponentName> {
  render {
    <ElementTree>
  }
}
```

---

## 2. Supported Built-in Elements

| Element Tag | HTML5 Target | Supported Attributes | Supported Child Elements |
| :--- | :--- | :--- | :--- |
| `view` | `<div>` | `class`, `id` | `view`, `text`, `button`, `image` |
| `text` | `<p>` | `content`, `class`, `id` | none (leaf node) |
| `button` | `<button>` | `label`, `onClick`, `class`, `id` | none (leaf node) |
| `image` | `<img>` | `src`, `alt`, `class`, `id` | none (leaf node) |

---

## 3. Grammar Rules

1. **Component Declaration:**
   - Must begin with `component` followed by an `IDENTIFIER` and an open brace `{`.
2. **Render Block:**
   - Must contain a `render { ... }` block enclosing the root element.
3. **Element Instantiation:**
   - `<tag>(<key>: <value>, ...) { <children> }`
   - Attributes are optional and comma-separated within parentheses `(...)`.
   - String attribute values must be enclosed in double quotes `"..."` or single quotes `'...'`.
   - Element body children are enclosed in braces `{ ... }`.
4. **Error Recovery & Diagnostics:**
   - Unterminated strings trigger `NOVA-LANG-1003`.
   - Illegal characters trigger `NOVA-LANG-1001`.
   - Element nesting violations trigger `NOVA-LANG-2003`.
