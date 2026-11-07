//! `ProjectDocument` (packages/project-model): the editable document model
//! behind the Studio's visual edits. Applies the five document operations
//! (set-property, set-style, insert-node, remove-node, move-node) atomically
//! with an inverse recorded for undo/redo over the kernel's owned
//! `ElementNode` tree.
//!
//! The TS model holds object references plus `parentId` back-links; the port
//! owns the tree by value, so every undo entry carries the parent identity
//! (and the previous attribute value / child index) it needs to reverse
//! itself, and the parent chain is derived fresh during mutations.

use crate::parser::{AttrValue, ElementNode};
use std::collections::HashSet;

/// The five document operations in the shape the Studio's `/__nova_api/operation`
/// request writes (after the TS coercion of the snake_case aliases).
#[derive(Debug, Clone)]
pub enum OpRequest {
    SetProperty { target_id: String, key: String, value: AttrValue },
    SetStyle { target_id: String, property: String, value: AttrValue },
    /// `index` defaults to the parent's child count (the TS `defaultIndex`
    /// computed in the request handler); None defers the resolution here.
    InsertNode { parent_id: String, node: ElementNode, index: Option<usize> },
    RemoveNode { target_id: String },
    MoveNode { target_id: String, new_parent_id: String, new_index: usize },
}

/// The inverse-capable recorded form of one applied operation (TS decorates
/// the request operation with `previousValue`/`previousIndex`; the port keeps
/// the mutation coordinates in dedicated variants).
#[derive(Debug, Clone)]
enum DocOp {
    SetProperty { target_id: String, key: String, value: AttrValue, previous: Option<AttrValue> },
    SetStyle { target_id: String, property: String, value: AttrValue, previous: Option<AttrValue> },
    InsertNode { parent_id: String, node: ElementNode, index: usize },
    RemoveNode { parent_id: String, node: ElementNode, index: usize },
    MoveNode { node_id: String, to_parent: String, to_index: usize, from_parent: String, from_index: usize },
}

/// TS `TransactionResult`.
#[derive(Debug)]
pub struct TransactionResult {
    pub success: bool,
    pub revision: u64,
    pub error: Option<String>,
}

impl TransactionResult {
    fn ok(revision: u64) -> Self {
        Self { success: true, revision, error: None }
    }
    fn fail(revision: u64, error: String) -> Self {
        Self { success: false, revision, error: Some(error) }
    }
}

pub struct ProjectDocument {
    version: u64,
    root: ElementNode,
    undo_stack: Vec<DocOp>,
    redo_stack: Vec<DocOp>,
    max_history: usize,
}

impl ProjectDocument {
    /// TS validates duplicate IDs (and cycles) of the initial tree up front.
    pub fn new(root: ElementNode) -> Result<Self, String> {
        let mut seen: HashSet<String> = HashSet::new();
        let mut stack: Vec<&ElementNode> = vec![&root];
        while let Some(node) = stack.pop() {
            if node.id.is_empty() {
                return Err("ProjectDocument requires a non-null 'root' element node.".to_string());
            }
            if !seen.insert(node.id.clone()) {
                return Err(format!("Duplicate node ID '{}' in initial document tree", node.id));
            }
            for child in &node.children {
                stack.push(child);
            }
        }
        Ok(Self {
            version: 1,
            root,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            max_history: 50,
        })
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn can_undo(&self) -> bool {
        !self.undo_stack.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo_stack.is_empty()
    }

    pub fn root_clone(&self) -> ElementNode {
        self.root.clone()
    }

    /// TS `getNode`.
    pub fn get_node(&self, id: &str) -> Option<ElementNode> {
        fn walk(node: &ElementNode, id: &str, depth: usize) -> Option<ElementNode> {
            if depth > crate::print::MAX_SERIALIZE_DEPTH * 2 {
                return None;
            }
            if node.id == id {
                return Some(node.clone());
            }
            for child in &node.children {
                if let Some(found) = walk(child, id, depth + 1) {
                    return Some(found);
                }
            }
            None
        }
        walk(&self.root, id, 0)
    }

    fn find_mut<'a>(node: &'a mut ElementNode, id: &str, depth: usize) -> Option<&'a mut ElementNode> {
        if depth > crate::print::MAX_SERIALIZE_DEPTH * 2 {
            return None;
        }
        if node.id == id {
            return Some(node);
        }
        for child in node.children.iter_mut() {
            if let Some(found) = Self::find_mut(child, id, depth + 1) {
                return Some(found);
            }
        }
        None
    }

    fn parent_of(&self, id: &str) -> Option<String> {
        fn walk(node: &ElementNode, id: &str, depth: usize) -> Option<String> {
            if depth > crate::print::MAX_SERIALIZE_DEPTH * 2 {
                return None;
            }
            for child in &node.children {
                if child.id == id {
                    return Some(node.id.clone());
                }
                if let Some(found) = walk(child, id, depth + 1) {
                    return Some(found);
                }
            }
            None
        }
        if self.root.id == id {
            return None; // the root has no parent
        }
        walk(&self.root, id, 0)
    }

    fn child_index(&self, parent_id: &str, id: &str) -> Option<usize> {
        let mut owned = self.root.clone();
        let parent = Self::find_mut(&mut owned, parent_id, 0)?;
        parent.children.iter().position(|c| c.id == id)
    }

    fn insert_child_at(&mut self, parent_id: &str, index: usize, node: ElementNode) {
        if let Some(parent) = Self::find_mut(&mut self.root, parent_id, 0) {
            let at = index.min(parent.children.len());
            parent.children.insert(at, node);
        }
    }

    fn remove_child_at(&mut self, parent_id: &str, index: usize) -> Option<ElementNode> {
        let parent = Self::find_mut(&mut self.root, parent_id, 0)?;
        if index >= parent.children.len() {
            return None;
        }
        Some(parent.children.remove(index))
    }

    /// Every id in the tree (the TS `nodeIndex` reused for duplicate checks).
    fn existing_ids(&self) -> HashSet<String> {
        let mut ids = HashSet::new();
        let mut stack: Vec<&ElementNode> = vec![&self.root];
        while let Some(node) = stack.pop() {
            ids.insert(node.id.clone());
            for child in &node.children {
                stack.push(child);
            }
        }
        ids
    }

    /// TS `collectSubtreeIds` + its duplicate rejection.
    fn subtree_ids(node: &ElementNode) -> Result<Vec<String>, String> {
        let mut ids: Vec<String> = Vec::new();
        let mut stack: Vec<&ElementNode> = vec![node];
        while let Some(current) = stack.pop() {
            ids.push(current.id.clone());
            for child in &current.children {
                stack.push(child);
            }
        }
        let unique: HashSet<&String> = ids.iter().collect();
        if unique.len() != ids.len() {
            return Err("Duplicate node ID found within the incoming subtree itself.".to_string());
        }
        Ok(ids)
    }

    /// TS `isDescendantOf(candidate, ancestor)`: whether `candidate_id`
    /// (including itself) sits inside `ancestor_id`'s subtree.
    fn is_descendant_of(&self, candidate_id: &str, ancestor_id: &str) -> bool {
        fn walk(node: &ElementNode, target: &str, depth: usize) -> bool {
            if depth > crate::print::MAX_SERIALIZE_DEPTH * 2 {
                return false;
            }
            if node.id == target {
                return true;
            }
            for child in &node.children {
                if walk(child, target, depth + 1) {
                    return true;
                }
            }
            false
        }
        match self.get_node(ancestor_id) {
            Some(subtree) => walk(&subtree, candidate_id, 0),
            None => false,
        }
    }

    fn bump(&mut self, op: DocOp) {
        self.undo_stack.push(op);
        if self.undo_stack.len() > self.max_history {
            self.undo_stack.remove(0);
        }
        self.redo_stack.clear();
        self.version += 1;
    }

    /// TS `applyOperation`: the five mutations with the TS error strings; a
    /// failed operation leaves the document untouched.
    pub fn apply(&mut self, request: OpRequest) -> TransactionResult {
        let version = self.version;
        let not_found = |id: &str| format!("Target node with ID '{}' not found.", id);
        let op = match request {
            OpRequest::SetProperty { target_id, key, value } => {
                let Some(previous) = Self::find_mut(&mut self.root, &target_id, 0).map(|t| t.attributes.get(&key).cloned()) else {
                    return TransactionResult::fail(version, not_found(&target_id));
                };
                let target = Self::find_mut(&mut self.root, &target_id, 0).expect("checked above");
                target.attributes.set(key.clone(), value.clone());
                DocOp::SetProperty { target_id, key, value, previous }
            }
            OpRequest::SetStyle { target_id, property, value } => {
                let Some(previous) = Self::find_mut(&mut self.root, &target_id, 0).map(|t| t.styles.get(&property).cloned()) else {
                    return TransactionResult::fail(version, not_found(&target_id));
                };
                let target = Self::find_mut(&mut self.root, &target_id, 0).expect("checked above");
                target.styles.set(property.clone(), value.clone());
                DocOp::SetStyle { target_id, property, value, previous }
            }
            OpRequest::InsertNode { parent_id, node, index } => {
                if node.id.is_empty() {
                    return TransactionResult::fail(
                        version,
                        "insert-node requires 'node.id' to be a non-empty string.".to_string(),
                    );
                }
                let subtree = match Self::subtree_ids(&node) {
                    Ok(ids) => ids,
                    Err(message) => return TransactionResult::fail(version, message),
                };
                let existing = self.existing_ids();
                if let Some(dup) = subtree.iter().find(|id| existing.contains(*id)) {
                    return TransactionResult::fail(
                        version,
                        format!("Duplicate node ID '{}' already exists in document.", dup),
                    );
                }
                let parent_len = match self.get_node(&parent_id) {
                    Some(parent) => parent.children.len(),
                    None => {
                        return TransactionResult::fail(
                            version,
                            format!("Parent node '{}' does not exist for insertion.", parent_id),
                        );
                    }
                };
                // TS `defaultIndex` (the handler's `parent.children.length`).
                let index = index.unwrap_or(parent_len);
                if index > parent_len {
                    return TransactionResult::fail(
                        version,
                        format!("Invalid insertion index {}. Parent has {} children.", index, parent_len),
                    );
                }
                self.insert_child_at(&parent_id, index, node.clone());
                DocOp::InsertNode { parent_id, node, index }
            }
            OpRequest::RemoveNode { target_id } => {
                if self.get_node(&target_id).is_none() {
                    return TransactionResult::fail(version, not_found(&target_id));
                }
                let parent_id = match self.parent_of(&target_id) {
                    Some(parent) => parent,
                    None => {
                        return TransactionResult::fail(version, "Cannot remove root node without a parent.".to_string());
                    }
                };
                let index = self.child_index(&parent_id, &target_id).expect("parent owns the child");
                let node = self.remove_child_at(&parent_id, index).expect("index above");
                DocOp::RemoveNode { parent_id, node, index }
            }
            OpRequest::MoveNode { target_id, new_parent_id, new_index } => {
                if self.get_node(&target_id).is_none() {
                    return TransactionResult::fail(version, not_found(&target_id));
                }
                let Some(new_parent_len) = self.get_node(&new_parent_id).map(|p| p.children.len()) else {
                    return TransactionResult::fail(version, format!("Target parent '{}' not found.", new_parent_id));
                };
                if self.is_descendant_of(&new_parent_id, &target_id) {
                    return TransactionResult::fail(
                        version,
                        format!("Cannot move node '{}' into itself or its descendant.", target_id),
                    );
                }
                let from_parent = match self.parent_of(&target_id) {
                    Some(parent) => parent,
                    None => {
                        return TransactionResult::fail(version, "Cannot move root node.".to_string());
                    }
                };
                let from_index = self.child_index(&from_parent, &target_id).expect("parent owns the child");
                // TS `effectiveLength` (computed before the detach): the same
                // parent loses the target itself, so one slot more is legal.
                let same = from_parent == new_parent_id;
                let effective = if same { new_parent_len.saturating_sub(1) } else { new_parent_len };
                if new_index > effective {
                    return TransactionResult::fail(version, format!("Invalid move destination index {}.", new_index));
                }
                let node = self.remove_child_at(&from_parent, from_index).expect("index above");
                self.insert_child_at(&new_parent_id, new_index, node);
                DocOp::MoveNode {
                    node_id: target_id,
                    to_parent: new_parent_id,
                    to_index: new_index,
                    from_parent,
                    from_index,
                }
            }
        };
        self.bump(op);
        TransactionResult::ok(self.version)
    }

    fn undo_set(&mut self, target_id: &str, key: &str, previous: Option<AttrValue>) {
        if let Some(target) = Self::find_mut(&mut self.root, target_id, 0) {
            match previous {
                Some(value) => target.attributes.set(key.to_string(), value),
                None => target.attributes.remove(key),
            }
        }
    }

    fn undo_style(&mut self, target_id: &str, property: &str, previous: Option<AttrValue>) {
        if let Some(target) = Self::find_mut(&mut self.root, target_id, 0) {
            match previous {
                Some(value) => target.styles.set(property.to_string(), value),
                None => target.styles.remove(property),
            }
        }
    }

    /// The position of a child by id inside one parent's children (the TS
    /// `indexOf` identity lookups without the object graph).
    fn position_in_parent(&self, parent_id: &str, id: &str) -> Option<usize> {
        let parent = self.get_node(parent_id)?;
        parent.children.iter().position(|c| c.id == id)
    }

    /// TS `undo`: validate prerequisites against the CURRENT document before
    /// popping (a failed validation returns false and leaves the stack whole).
    pub fn undo(&mut self) -> bool {
        if self.undo_stack.is_empty() {
            return false;
        }
        let op = self.undo_stack.last().expect("checked above").clone();
        // The top target: every type but remove-node requires it present.
        match &op {
            DocOp::SetProperty { target_id, .. } => {
                if self.get_node(target_id).is_none() {
                    return false;
                }
            }
            DocOp::SetStyle { target_id, .. } => {
                if self.get_node(target_id).is_none() {
                    return false;
                }
            }
            DocOp::InsertNode { parent_id, .. } => {
                if self.get_node(parent_id).is_none() {
                    return false;
                }
            }
            DocOp::MoveNode { node_id, to_parent, from_parent, .. } => {
                if self.get_node(node_id).is_none() {
                    return false;
                }
                if self.get_node(to_parent).is_none() {
                    return false;
                }
                if self.get_node(from_parent).is_none() {
                    return false;
                }
            }
            DocOp::RemoveNode { parent_id, .. } => {
                if self.get_node(parent_id).is_none() {
                    return false;
                }
            }
        }
        let executable = match &op {
            DocOp::InsertNode { parent_id, node, .. } => self
                .get_node(parent_id)
                .expect("checked above")
                .children
                .iter()
                .any(|c| c.id == node.id),
            DocOp::MoveNode { node_id, to_parent, .. } => {
                self.position_in_parent(to_parent, node_id).is_some()
            }
            _ => true,
        };
        if !executable {
            return false;
        }
        self.undo_stack.pop();
        match op {
            DocOp::SetProperty { target_id, key, value, previous } => {
                let previous = previous.clone();
                self.undo_set(&target_id, &key, previous.clone());
                self.redo_stack.push(DocOp::SetProperty { target_id, key, value, previous });
            }
            DocOp::SetStyle { target_id, property, value, previous } => {
                let previous = previous.clone();
                self.undo_style(&target_id, &property, previous.clone());
                self.redo_stack.push(DocOp::SetStyle { target_id, property, value, previous });
            }
            DocOp::InsertNode { parent_id, node, index } => {
                if let Some(position) = self.position_in_parent(&parent_id, &node.id) {
                    self.remove_child_at(&parent_id, position);
                }
                self.redo_stack.push(DocOp::InsertNode { parent_id, node, index });
            }
            DocOp::RemoveNode { parent_id, node, index } => {
                // TS splices positionally at the recorded index.
                self.insert_child_at(&parent_id, index, node.clone());
                self.redo_stack.push(DocOp::RemoveNode { parent_id, node, index });
            }
            DocOp::MoveNode { node_id, to_parent, to_index, from_parent, from_index } => {
                if let Some(position) = self.position_in_parent(&to_parent, &node_id) {
                    if let Some(node) = self.remove_child_at(&to_parent, position) {
                        self.insert_child_at(&from_parent, from_index, node);
                    }
                }
                self.redo_stack
                    .push(DocOp::MoveNode { node_id, to_parent, to_index, from_parent, from_index });
            }
        }
        self.version += 1;
        if self.redo_stack.len() > self.max_history {
            self.redo_stack.remove(0);
        }
        true
    }

    /// TS `redo`: reapply the top of the redo stack (the original op
    /// semantics: a remove-node redo requires the re-inserted node PRESENT).
    pub fn redo(&mut self) -> bool {
        if self.redo_stack.is_empty() {
            return false;
        }
        let op = self.redo_stack.last().expect("checked above").clone();
        // The top target: every type but insert-node requires it present
        // (for remove-node redo the target is the re-inserted node itself).
        match &op {
            DocOp::SetProperty { target_id, .. } | DocOp::SetStyle { target_id, .. } => {
                if self.get_node(target_id).is_none() {
                    return false;
                }
            }
            // For remove-node redo the target is the re-inserted node itself.
            DocOp::RemoveNode { node, .. } => {
                if self.get_node(&node.id).is_none() {
                    return false;
                }
            }
            DocOp::MoveNode { node_id, .. } => {
                if self.get_node(node_id).is_none() {
                    return false;
                }
            }
            DocOp::InsertNode { .. } => {}
        }
        let executable = match &op {
            DocOp::InsertNode { parent_id, node, .. } => match Self::subtree_ids(node) {
                Ok(subtree) => {
                    let existing = self.existing_ids();
                    !subtree.iter().any(|id| existing.contains(id))
                        && self.get_node(parent_id).is_some()
                }
                Err(_) => false,
            },
            DocOp::RemoveNode { parent_id, node, .. } => {
                self.get_node(parent_id).is_some()
                    && self
                        .get_node(parent_id)
                        .expect("checked above")
                        .children
                        .iter()
                        .any(|c| c.id == node.id)
            }
            DocOp::MoveNode { node_id, to_parent, from_parent, .. } => {
                self.get_node(to_parent).is_some()
                    && self.get_node(from_parent).is_some()
                    && self.position_in_parent(from_parent, node_id).is_some()
            }
            _ => true,
        };
        if !executable {
            return false;
        }
        self.redo_stack.pop();
        match op {
            DocOp::SetProperty { target_id, key, value, previous } => {
                self.undo_set(&target_id, &key, Some(value.clone()));
                self.undo_stack.push(DocOp::SetProperty { target_id, key, value, previous });
            }
            DocOp::SetStyle { target_id, property, value, previous } => {
                self.undo_style(&target_id, &property, Some(value.clone()));
                self.undo_stack.push(DocOp::SetStyle { target_id, property, value, previous });
            }
            DocOp::InsertNode { parent_id, node, index } => {
                self.insert_child_at(&parent_id, index, node.clone());
                self.undo_stack.push(DocOp::InsertNode { parent_id, node, index });
            }
            DocOp::RemoveNode { parent_id, node, index } => {
                if let Some(position) = self.position_in_parent(&parent_id, &node.id) {
                    self.remove_child_at(&parent_id, position);
                } else {
                    // TS falls back to the recorded index.
                    self.remove_child_at(&parent_id, index);
                }
                self.undo_stack.push(DocOp::RemoveNode { parent_id, node, index });
            }
            DocOp::MoveNode { node_id, to_parent, to_index, from_parent, from_index } => {
                if let Some(position) = self.position_in_parent(&from_parent, &node_id) {
                    if let Some(node) = self.remove_child_at(&from_parent, position) {
                        self.insert_child_at(&to_parent, to_index, node);
                    }
                }
                self.undo_stack
                    .push(DocOp::MoveNode { node_id, to_parent, to_index, from_parent, from_index });
            }
        }
        self.version += 1;
        if self.undo_stack.len() > self.max_history {
            self.undo_stack.remove(0);
        }
        true
    }
}
