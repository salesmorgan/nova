//! `printNovaComponent` / `printNovaElement` (packages/language): the canonical
//! .nv serializer. The Studio's write-back path (the operation/undo/redo flow)
//! reprints the parsed tree into a source file, so the serialized text must be
//! byte-identical to the TS serializer.

use crate::parser::{
    is_void_element, AttrValue, ComponentProp, ComponentState, ElementNode, NOVA_ELEMENT_CATALOG,
};

/// TS `MAX_SERIALIZE_DEPTH` (the guard against deep or cyclic trees).
pub const MAX_SERIALIZE_DEPTH: usize = 512;

/// The TS `NOVA_ELEMENT_TAGS` set (the catalog's built-in names).
pub fn is_nova_element_tag(tag: &str) -> bool {
    NOVA_ELEMENT_CATALOG.iter().any(|(name, _, _)| *name == tag)
}

fn catalog_void(tag: &str) -> bool {
    is_void_element(tag)
}

/// `String(value)` for the non-string attribute spellings (`{k}: ${v}`).
fn attr_raw(value: &AttrValue) -> String {
    match value {
        AttrValue::Str(s) => s.clone(),
        AttrValue::Bool(true) => "true".to_string(),
        AttrValue::Bool(false) => "false".to_string(),
        AttrValue::Num(n) => ts_number_string(*n),
    }
}

/// JS `String(number)` for the values the lexer produces; the integral values
/// lose the decimal point and the exponent gains the JS sign (`1e+21`).
fn ts_number_string(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{}", n).replace("e", "e+")
            .replace("e+-", "e-")
            .replace("e++", "e+")
    }
}

/// TS `node.attributes?.each || "item"` truthy-fallback semantics.
fn for_head_part(node: &ElementNode, key: &str, fallback: &str) -> String {
    node.attributes
        .get(key)
        .filter(|v| match v {
            AttrValue::Str(s) => !s.is_empty(),
            AttrValue::Num(n) => *n != 0.0,
            AttrValue::Bool(b) => *b,
        })
        .map(attr_raw)
        .unwrap_or_else(|| fallback.to_string())
}

fn collect_nova_element(node: &ElementNode, indent: usize, depth: usize, out: &mut Vec<String>) {
    let spaces = " ".repeat(indent);
    let raw_tag = if node.tag.is_empty() { "view" } else { node.tag.as_str() };

    if depth > MAX_SERIALIZE_DEPTH {
        out.push(format!(
            "{}// [nova] serialization depth limit ({}) exceeded at <{}>",
            spaces, MAX_SERIALIZE_DEPTH, raw_tag
        ));
        return;
    }

    if raw_tag == "if" {
        // TS: `node.attributes?.condition || "true"` - a falsy value falls back.
        let cond = node
            .attributes
            .get("condition")
            .filter(|v| matches!(v, AttrValue::Str(s) if !s.is_empty()) || matches!(v, AttrValue::Num(n) if *n != 0.0) || matches!(v, AttrValue::Bool(true)))
            .map(attr_raw)
            .unwrap_or_else(|| "true".to_string());
        let then_children: Vec<&ElementNode> = node.children.iter().filter(|c| c.tag != "else").collect();
        let else_child: Option<&ElementNode> = node.children.iter().find(|c| c.tag == "else");

        out.push(format!("{}if ({}) {{", spaces, cond));
        for child in then_children {
            collect_nova_element(child, indent + 2, depth + 1, out);
        }
        if let Some(else_node) = else_child {
            out.push(format!("{}}} else {{", spaces));
            for child in &else_node.children {
                collect_nova_element(child, indent + 2, depth + 1, out);
            }
        }
        out.push(format!("{}}}", spaces));
        return;
    }

    if raw_tag == "for" {
        let each = for_head_part(node, "each", "item");
        let in_val = for_head_part(node, "in", "items");
        let mut options = String::new();
        for key in ["virtual", "overscan"] {
            let value = node.attributes.get(key);
            let Some(value) = value else { continue };
            let text = attr_raw(value);
            if text.is_empty() {
                continue;
            }
            options.push_str(", ");
            options.push_str(key);
            options.push_str(": \"");
            options.push_str(&crate::parser::escape_nova_string(&text));
            options.push('"');
        }
        out.push(format!("{}for ({} in {}{}) {{", spaces, each, in_val, options));
        for child in &node.children {
            collect_nova_element(child, indent + 2, depth + 1, out);
        }
        out.push(format!("{}}}", spaces));
        return;
    }

    if raw_tag == "else" {
        out.push(format!("{}else {{", spaces));
        for child in &node.children {
            collect_nova_element(child, indent + 2, depth + 1, out);
        }
        out.push(format!("{}}}", spaces));
        return;
    }

    let is_built_in = is_nova_element_tag(&raw_tag.to_lowercase());
    let tag = if is_built_in {
        raw_tag.to_lowercase()
    } else {
        raw_tag.to_string()
    };
    let is_leaf = tag == "text" || catalog_void(&tag);

    let mut attr_pairs: Vec<String> = Vec::new();
    for (k, v) in node.attributes.iter() {
        if k == "style" {
            continue;
        }
        match v {
            AttrValue::Str(s) => {
                attr_pairs.push(format!("{}: \"{}\"", k, crate::parser::escape_nova_string(s)));
            }
            other => attr_pairs.push(format!("{}: {}", k, attr_raw(other))),
        }
    }
    for (k, v) in node.styles.iter() {
        if let AttrValue::Str(s) = v {
            if s.is_empty() {
                continue;
            }
            attr_pairs.push(format!("style_{}: \"{}\"", k, crate::parser::escape_nova_string(s)));
        } else {
            attr_pairs.push(format!("style_{}: {}", k, attr_raw(v)));
        }
    }
    let attr_str = if attr_pairs.is_empty() {
        String::new()
    } else {
        format!("({})", attr_pairs.join(", "))
    };

    if !node.children.is_empty() {
        out.push(format!("{}{}{} {{", spaces, tag, attr_str));
        for child in &node.children {
            collect_nova_element(child, indent + 2, depth + 1, out);
        }
        out.push(format!("{}}}", spaces));
    } else if !is_leaf {
        out.push(format!("{}{}{} {{}}", spaces, tag, attr_str));
    } else {
        out.push(format!("{}{}{}", spaces, tag, attr_str));
    }
}

/// `printNovaElement`: the canonical element serialization.
pub fn print_nova_element(node: &ElementNode) -> String {
    let mut out = Vec::new();
    collect_nova_element(node, 2, 0, &mut out);
    out.join("\n")
}

/// `printNovaComponent`: the full component declaration (the `// Nova
/// Component` banner, the props/state lists, the render block and the trailing
/// newline).
pub fn print_nova_component(
    component_name: &str,
    root: &ElementNode,
    props: Option<&[ComponentProp]>,
    state: Option<&[ComponentState]>,
) -> String {
    let mut prop_str = String::new();
    if let Some(props) = props.filter(|p| !p.is_empty()) {
        let parts: Vec<String> = props
            .iter()
            .map(|p| match &p.default_value {
                Some(AttrValue::Str(s)) => {
                    format!("{}: \"{}\"", p.name, crate::parser::escape_nova_string(s))
                }
                Some(other) => format!("{}: {}", p.name, attr_raw(other)),
                None => p.name.clone(),
            })
            .collect();
        prop_str = format!("({})", parts.join(", "));
    }

    let mut lines = vec![
        "// Nova Component".to_string(),
        format!("component {}{} {{", component_name, prop_str),
    ];

    if let Some(state_list) = state.filter(|s| !s.is_empty()) {
        for s in state_list {
            match &s.initial_value {
                AttrValue::Str(v) => lines.push(format!(
                    "  state {} = \"{}\"",
                    s.name,
                    crate::parser::escape_nova_string(v)
                )),
                other => lines.push(format!("  state {} = {}", s.name, attr_raw(other))),
            }
        }
    }

    lines.push("  render {".to_string());
    lines.push(print_nova_element_with_indent(root, 4));
    lines.push("  }".to_string());
    lines.push("}".to_string());
    lines.push(String::new());
    lines.join("\n")
}

/// The render body prints at indent 4 (TS: `printNovaElement(root, 4)`).
fn print_nova_element_with_indent(node: &ElementNode, indent: usize) -> String {
    let mut out = Vec::new();
    collect_nova_element(node, indent, 0, &mut out);
    out.join("\n")
}
