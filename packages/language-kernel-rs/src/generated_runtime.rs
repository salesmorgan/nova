//! Generated from `@nova/web-engine` `src/index.ts` by the cooked-literal
//! extractor: the TS template literals the document shell emits with
//! template escape semantics applied (\` -> backtick, \${ -> ${, plus
//! \\, \/, \u00a0, ...) and `${...}` kept as raw text. Do not edit by
//! hand; the differential document test (`tests/kernel_serve.test.ts`)
//! fails if the TS source drifts away.

pub const DIALOG_RUNTIME_SCRIPT: &str = r##"
    <script id="__nova_dialog_runtime">
      (() => {
        function __novaDialogs() {
          return Array.prototype.slice.call(document.querySelectorAll('[data-nova-dialog]'));
        }
        function __novaOpenDialog(id) {
          var el = document.querySelector('[data-nova-dialog="' + id + '"]');
          if (!el) return false;
          el.removeAttribute('hidden');
          el.setAttribute('data-nova-dialog-open', 'true');
          var focusable = el.querySelector('[data-nova-dialog-focus]');
          if (focusable && focusable.focus) {
            try { focusable.focus(); } catch (err) {}
          }
          return true;
        }
        function __novaCloseDialog(el) {
          if (!el) return;
          el.setAttribute('hidden', '');
          el.removeAttribute('data-nova-dialog-open');
        }
        // The actions: 'openDialog:<id>' and 'closeDialog:<id>'.
        // The dispatcher fires 'nova:action' on the window, so the listener
        // has to be there too - an event dispatched on the window does not
        // travel down to the document.
        window.addEventListener('nova:action', function (ev) {
          var action = ev && ev.detail ? ev.detail.action : null;
          if (!action || typeof action !== 'string') return;
          if (action.indexOf('openDialog:') === 0) {
            __novaOpenDialog(action.slice('openDialog:'.length));
          } else if (action.indexOf('closeDialog:') === 0) {
            var id = action.slice('closeDialog:'.length);
            var target = document.querySelector('[data-nova-dialog="' + id + '"]');
            __novaCloseDialog(target);
          }
        });
        // The close button and the backdrop.
        document.addEventListener('click', function (ev) {
          var closer = ev.target ? ev.target.closest('[data-nova-dialog-close]') : null;
          if (closer) {
            __novaCloseDialog(closer.closest('[data-nova-dialog]'));
            return;
          }
          var backdrop = ev.target ? ev.target.closest('[data-nova-dialog-backdrop]') : null;
          if (backdrop) {
            __novaCloseDialog(backdrop.closest('[data-nova-dialog]'));
          }
        });
        // The Escape key closes the open dialog.
        document.addEventListener('keydown', function (ev) {
          if (ev.key !== 'Escape') return;
          var open = document.querySelector('[data-nova-dialog-open]');
          if (open) __novaCloseDialog(open);
        });
        // A dialog that starts open.
        __novaDialogs().forEach(function (el) {
          if (el.getAttribute('data-nova-dialog-open') === 'true') {
            el.removeAttribute('hidden');
          }
        });
      })();
    </script>"##;

pub const LIVE_RELOAD_SCRIPT: &str = r##"
    <script id="__nova_live_reload">
      // Nova Event-Driven Hot Reload (zero idle CPU, no full-page reload).
      // On change we fetch the fresh preview and patch the live DOM in place,
      // preserving scroll position, focus and text selection.
      (function () {
        var evtSource = new EventSource('/__nova_live');
        var patching = false;
        var queued = false;

        function isInfra(n) {
          if (!n || n.nodeType !== 1) return false;
          var t = n.tagName;
          return t === 'SCRIPT' || t === 'STYLE' || t === 'LINK' || t === 'META' || t === 'TITLE' || t === 'BASE';
        }

        function keyOf(n) {
          if (!n || n.nodeType !== 1) return null;
          return n.getAttribute('data-nova-id') || n.id || null;
        }

        function saveState() {
          var ae = document.activeElement;
          var focus = null;
          if (ae && ae !== document.body && ae !== document.documentElement) {
            focus = {
              novaId: ae.getAttribute ? ae.getAttribute('data-nova-id') : null,
              domId: ae.id || null,
              selStart: typeof ae.selectionStart === 'number' ? ae.selectionStart : null,
              selEnd: typeof ae.selectionEnd === 'number' ? ae.selectionEnd : null,
              value: typeof ae.value === 'string' ? ae.value : null
            };
          }
          return { x: window.scrollX || window.pageXOffset || 0, y: window.scrollY || window.pageYOffset || 0, focus: focus };
        }

        function restoreState(state) {
          if (!state) return;
          window.scrollTo(state.x, state.y);
          var f = state.focus;
          if (!f) return;
          var el = null;
          if (f.novaId) el = document.querySelector('[data-nova-id="' + f.novaId + '"]');
          if (!el && f.domId) el = document.getElementById(f.domId);
          if (!el || !el.focus) return;
          try {
            if (f.value !== null && 'value' in el) el.value = f.value;
            el.focus({ preventScroll: true });
            if (f.selStart !== null && el.setSelectionRange) el.setSelectionRange(f.selStart, f.selEnd);
          } catch (e) {}
        }

        function syncAttributes(from, to) {
          var toAttrs = to.attributes;
          for (var i = 0; i < toAttrs.length; i++) {
            var a = toAttrs[i];
            if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
          }
          var fromAttrs = Array.prototype.slice.call(from.attributes);
          for (var j = 0; j < fromAttrs.length; j++) {
            if (!to.hasAttribute(fromAttrs[j].name)) from.removeAttribute(fromAttrs[j].name);
          }
        }

        function morphChildren(oldParent, newParent, firstInfra) {
          var oldNodes = Array.prototype.slice.call(oldParent.childNodes);
          var newNodes = Array.prototype.slice.call(newParent.childNodes);
          var oldByKey = new Map();
          for (var i = 0; i < oldNodes.length; i++) {
            var n = oldNodes[i];
            if (n.nodeType === 1) {
              var k = keyOf(n);
              if (k && !oldByKey.has(k)) oldByKey.set(k, n);
            }
          }
          var claimed = new Set();
          var plan = [];
          var oldPtr = 0;
          for (var a = 0; a < newNodes.length; a++) {
            var nn = newNodes[a];
            if (isInfra(nn)) continue;
            var match = null;
            if (nn.nodeType === 1) {
              var nk = keyOf(nn);
              if (nk && oldByKey.has(nk) && !claimed.has(oldByKey.get(nk))) match = oldByKey.get(nk);
            }
            if (!match) {
              while (oldPtr < oldNodes.length && (claimed.has(oldNodes[oldPtr]) || isInfra(oldNodes[oldPtr]) || oldNodes[oldPtr].nodeType !== nn.nodeType)) oldPtr++;
              if (oldPtr < oldNodes.length) { match = oldNodes[oldPtr]; oldPtr++; }
            }
            if (match) claimed.add(match);
            plan.push({ oldNode: match, newNode: nn });
          }
          function at(n) {
            while (n && isInfra(n) && n !== firstInfra) n = n.nextSibling;
            return n;
          }
          var cursor = at(oldParent.firstChild);
          for (var p = 0; p < plan.length; p++) {
            var step = plan[p];
            if (step.oldNode) {
              if (step.oldNode !== cursor) oldParent.insertBefore(step.oldNode, cursor);
              morphNode(step.oldNode, step.newNode);
              cursor = at(step.oldNode.nextSibling);
            } else {
              var imported = document.importNode(step.newNode, true);
              oldParent.insertBefore(imported, cursor);
              cursor = at(imported.nextSibling);
            }
          }
          for (var r = 0; r < oldNodes.length; r++) {
            if (!claimed.has(oldNodes[r]) && !isInfra(oldNodes[r])) oldNodes[r].remove();
          }
        }

        function morphNode(oldNode, newNode) {
          if (isInfra(newNode)) return;
          if (oldNode.nodeType !== newNode.nodeType || oldNode.nodeName !== newNode.nodeName) {
            oldNode.replaceWith(document.importNode(newNode, true));
            return;
          }
          if (oldNode.nodeType === 3) {
            if (oldNode.nodeValue !== newNode.nodeValue) oldNode.nodeValue = newNode.nodeValue;
            return;
          }
          if (oldNode.nodeType !== 1) return;
          syncAttributes(oldNode, newNode);
          var firstInfra = null;
          for (var f = oldNode.firstChild; f; f = f.nextSibling) {
            if (isInfra(f)) { firstInfra = f; break; }
          }
          morphChildren(oldNode, newNode, firstInfra);
        }

        // FLIP layout animation: an element that opts in with
        // data-nova-flip animates from its old position to its new one
        // when the DOM around it changes. The helper snapshots the rects,
        // runs the mutation, and animates the inverse delta back to
        // identity (First-Last-Invert-Play). Elements without the
        // attribute cost one querySelectorAll and nothing else.
        function __novaFlip(mutate) {
          var els = document.querySelectorAll('[data-nova-flip]');
          if (!els || els.length === 0) {
            if (mutate) mutate();
            return;
          }
          var first = new Map();
          for (var i = 0; i < els.length; i++) {
            if (els[i] && els[i].getBoundingClientRect) {
              try { first.set(els[i], els[i].getBoundingClientRect()); } catch (e) {}
            }
          }
          if (mutate) mutate();
          for (var j = 0; j < els.length; j++) {
            var el = els[j];
            var from = first.get(el);
            if (!from || !el.getBoundingClientRect || typeof el.animate !== 'function') continue;
            var to;
            try { to = el.getBoundingClientRect(); } catch (e) { continue; }
            var dx = (from.left || 0) - (to.left || 0);
            var dy = (from.top || 0) - (to.top || 0);
            if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
            try {
              el.animate(
                [{ transform: 'translate(' + dx + 'px, ' + dy + 'px)' }, { transform: 'translate(0px, 0px)' }],
                { duration: 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
              );
            } catch (e) {}
          }
        }
        window.__novaFlip = __novaFlip;

        function hotPatch() {
          if (patching) { queued = true; return; }
          patching = true;
          var state = saveState();
          fetch(location.href, { headers: { 'x-nova-hot': '1' }, cache: 'no-store' })
            .then(function (res) {
              if (!res.ok) throw new Error('HTTP ' + res.status);
              return res.text();
            })
            .then(function (html) {
              var next = new DOMParser().parseFromString(html, 'text/html');
              if (!next.body) throw new Error('No body in fresh preview');
              __novaFlip(function () { morphNode(document.body, next.body); });
              restoreState(state);
              try { window.dispatchEvent(new CustomEvent('nova:repatch')); } catch (e) {}
            })
            .catch(function () { window.location.reload(); })
            .then(function () {
              patching = false;
              if (queued) { queued = false; setTimeout(hotPatch, 0); }
            });
        }

        evtSource.onmessage = function (event) {
          if (event.data === 'reload') hotPatch();
        };

        // Nova Zero-GPU Throttle: Freeze animations & repaints when tab is backgrounded
        document.addEventListener('visibilitychange', function () {
          if (document.hidden) {
            document.body.classList.add('nova-paused');
          } else {
            document.body.classList.remove('nova-paused');
          }
        });
      })();
    </script>"##;

pub const STUDIO_BRIDGE_SCRIPT: &str = r##"
    <script id="__nova_studio_bridge">
      (() => {
        let selectedId = null;
        let localDraggedId = null;
        let parentDragActive = null;
        let activeDropTargetId = null;
        let activeDropPos = null;
        // GAP-SEC-04 Phase B: a preview in its own window/origin cannot use
        // window.parent; it talks to the Studio through the server relay.
        const standalone = window === window.parent;
        let relayEvents = null;

        function postToStudio(message) {
          if (standalone) {
            fetch("/__nova_preview/send", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ role: "preview", message: message }),
            }).catch(function () {});
            return;
          }
          try {
            window.parent.postMessage(message, "*");
          } catch (err) {}
        }

        const overlay = document.createElement("div");
        overlay.id = "__nova_select_overlay";
        overlay.style.cssText = "position:absolute;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,0.12);z-index:999998;display:none;transition:all 0.08s ease-out;box-sizing:border-box;";
        document.documentElement.appendChild(overlay);

        const dropIndicator = document.createElement("div");
        dropIndicator.id = "__nova_drop_indicator";
        dropIndicator.style.cssText = "position:absolute;pointer-events:none;z-index:999999;display:none;transition:all 0.05s ease-out;box-sizing:border-box;";
        document.documentElement.appendChild(dropIndicator);

        function updateOverlay(id) {
          selectedId = id;
          if (!id) {
            overlay.style.display = "none";
            try { sessionStorage.removeItem("__nova_selected_id"); } catch {}
            return;
          }
          try { sessionStorage.setItem("__nova_selected_id", id); } catch {}
          const el = document.querySelector(`[data-nova-id="${id}"]`);
          if (el) {
            const rect = el.getBoundingClientRect();
            overlay.style.display = "block";
            overlay.style.top = (rect.top + window.scrollY) + "px";
            overlay.style.left = (rect.left + window.scrollX) + "px";
            overlay.style.width = rect.width + "px";
            overlay.style.height = rect.height + "px";
          } else {
            overlay.style.display = "none";
          }
        }

        function findNovaTarget(el) {
          let curr = el;
          while (curr && curr !== document.body && curr !== document.documentElement) {
            const id = curr.getAttribute("data-nova-id");
            if (id) return { id, el: curr };
            curr = curr.parentElement;
          }
          return null;
        }

        function updateDropIndicator(el, pos) {
          if (!el || !pos) {
            dropIndicator.style.display = "none";
            return;
          }
          const rect = el.getBoundingClientRect();
          dropIndicator.style.display = "block";

          if (pos === "inside") {
            dropIndicator.style.top = (rect.top + window.scrollY) + "px";
            dropIndicator.style.left = (rect.left + window.scrollX) + "px";
            dropIndicator.style.width = rect.width + "px";
            dropIndicator.style.height = rect.height + "px";
            dropIndicator.style.border = "2px dashed #38bdf8";
            dropIndicator.style.background = "rgba(56, 189, 248, 0.16)";
            dropIndicator.style.boxShadow = "none";
            dropIndicator.style.borderRadius = "6px";
          } else if (pos === "before") {
            dropIndicator.style.top = (rect.top + window.scrollY - 2) + "px";
            dropIndicator.style.left = (rect.left + window.scrollX) + "px";
            dropIndicator.style.width = rect.width + "px";
            dropIndicator.style.height = "3px";
            dropIndicator.style.border = "none";
            dropIndicator.style.background = "#38bdf8";
            dropIndicator.style.boxShadow = "0 0 8px #38bdf8";
            dropIndicator.style.borderRadius = "2px";
          } else {
            dropIndicator.style.top = (rect.bottom + window.scrollY - 1) + "px";
            dropIndicator.style.left = (rect.left + window.scrollX) + "px";
            dropIndicator.style.width = rect.width + "px";
            dropIndicator.style.height = "3px";
            dropIndicator.style.border = "none";
            dropIndicator.style.background = "#38bdf8";
            dropIndicator.style.boxShadow = "0 0 8px #38bdf8";
            dropIndicator.style.borderRadius = "2px";
          }
        }

        // Restore selected element state across live reloads
        try {
          const savedId = sessionStorage.getItem("__nova_selected_id");
          if (savedId) {
            selectedId = savedId;
            if (document.readyState === "loading") {
              document.addEventListener("DOMContentLoaded", () => updateOverlay(savedId));
            } else {
              updateOverlay(savedId);
            }
          }
        } catch {}

        // Re-sync the selection overlay after an in-place hot patch (no full reload)
        window.addEventListener("nova:repatch", () => {
          if (selectedId) updateOverlay(selectedId);
        });

        window.addEventListener("click", (e) => {
          // The bridge only exists to report element selection up to the
          // Studio's parent frame. When the page is loaded directly (not in
          // the Studio's preview iframe) there is nothing to report, so the
          // click must flow normally: swallowing it here would stop every
          // plain click on the page (this runs in the capture phase, so it
          // would otherwise kill the click before the element's own listeners
          // and actions ever run).
          // In the Studio's separate preview window (its own origin) the relay
          // replaces the parent window; selection is reported through it.
          if (standalone && !relayEvents) return;
          // A form is interactive surface, not something to select. Let clicks
          // inside it reach inputs and the submit button so previews work.
          if (e.target && e.target.closest && e.target.closest("[data-nova-submit]")) return;
          let curr = e.target;
          while (curr && curr !== document.body && curr !== document.documentElement) {
            const id = curr.getAttribute("data-nova-id");
            if (id) {
              // An element that carries an action is a button, not a thing to
              // select: the author clicks it to see what it does. This handler runs
              // in the capture phase, so swallowing the click here would stop the
              // action before it ever fires. An island's (widget) content belongs
              // to the bundled TS, not to the canvas selection: clicks inside a
              // widget are the island's interactive surface.
              if (curr.hasAttribute("data-nova-action") || curr.hasAttribute("data-nova-submit") || curr.hasAttribute("data-nova-widget-src") || (curr.hasAttribute("data-nova-header-cell") && curr.closest && curr.closest("[data-nova-table-sort]"))) return;
              // While an element is being edited inline, clicks inside it
              // belong to the editor, not to selection.
              if (editingEl && (curr === editingEl || (editingEl.contains && editingEl.contains(curr)))) return;
              e.preventDefault();
              e.stopPropagation();
              updateOverlay(id);
              postToStudio({ type: "nova:select", id: id });
              return;
            }
            curr = curr.parentElement;
          }
        }, true);

        // ------------------------------------------------------------------
        // Canvas text editing (double-click to edit)
        //
        // A double-click on an element whose text is its own content (a text,
        // a heading, a button label, ...) turns that element into a
        // free-form editor. On blur or Enter the Studio gets a
        // "nova:text_change" message and writes it back as a set_attribute
        // operation, so undo, sync and source write-back all go through the
        // normal document pipeline.
        // ------------------------------------------------------------------
        let editingEl = null;
        let editingRestoreStyles = "";
        let editingOriginalText = "";

        function isTextEditableTag(tag) {
          return tag === "P" || /^H[1-6]$/.test(tag) || tag === "BUTTON" || tag === "A" || tag === "LABEL" || tag === "SPAN" || tag === "TD";
        }

        function commitInlineEdit() {
          const el = editingEl;
          if (!el) return;
          editingEl = null;
          const id = el.getAttribute("data-nova-id");
          const text = (el.innerText || el.textContent || "").replace(/ /g, " ").trim();
          el.removeAttribute("contenteditable");
          el.setAttribute("style", editingRestoreStyles);
          if (text === editingOriginalText) return;
          try {
            postToStudio({ type: "nova:text_change", id: id, key: el.tagName === "BUTTON" || el.tagName === "LABEL" ? "label" : "content", text: text, original: editingOriginalText });
          } catch (err) {}
        }

        function beginInlineEdit(el) {
          if (editingEl) commitInlineEdit();
          editingEl = el;
          editingRestoreStyles = el.getAttribute("style") || "";
          editingOriginalText = (el.innerText || el.textContent || "").replace(/ /g, " ").trim();
          el.setAttribute("contenteditable", "true");
          el.setAttribute("style", editingRestoreStyles + "; outline:2px dashed #38bdf8; outline-offset:2px; cursor:text;");
          el.focus();
          try {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            if (sel) { sel.removeAllRanges(); sel.addRange(range); }
          } catch (err) {}
        }

        document.addEventListener("dblclick", (e) => {
          let curr = e.target;
          while (curr && curr !== document.body && curr !== document.documentElement) {
            const id = curr.getAttribute && curr.getAttribute("data-nova-id");
            if (id) {
              if (curr.hasAttribute("data-nova-action") || curr.hasAttribute("data-nova-submit")) return;
              if (!isTextEditableTag(curr.tagName)) return;
              e.preventDefault();
              e.stopPropagation();
              updateOverlay(id);
              beginInlineEdit(curr);
              return;
            }
            curr = curr.parentElement;
          }
        }, true);

        document.addEventListener("keydown", (e) => {
          if (!editingEl) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            commitInlineEdit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            const el = editingEl;
            editingEl = null;
            el.removeAttribute("contenteditable");
            el.setAttribute("style", editingRestoreStyles);
          }
        }, true);

        document.addEventListener("blur", () => {
          if (editingEl) commitInlineEdit();
        }, true);

        // Right-click context menu: report the target node + media state to the parent Studio.
        window.addEventListener("contextmenu", (e) => {
          const target = findNovaTarget(e.target);
          if (!target || !target.id) return;
          e.preventDefault();
          e.stopPropagation();
          updateOverlay(target.id);
          let currentTime = 0;
          let duration = 0;
          if (target.el && (target.el.tagName === "VIDEO" || target.el.tagName === "AUDIO")) {
            currentTime = target.el.currentTime || 0;
            duration = isFinite(target.el.duration) ? target.el.duration : 0;
          }
          postToStudio({
            type: "nova:contextmenu",
            id: target.id,
            x: e.clientX,
            y: e.clientY,
            currentTime: currentTime,
            duration: duration,
          });
        }, true);

        // Canvas drag-and-drop support
        function initDraggableElements() {
          const rootEl = document.body.firstElementChild;
          document.querySelectorAll("[data-nova-id]").forEach((el) => {
            if (el === rootEl) return;
            // An element that carries an action is a button, not a thing to
            // drag: the author clicks it in the Studio to see what it does.
            if (el.hasAttribute("data-nova-action") || el.hasAttribute("data-nova-submit")) return;
            el.setAttribute("draggable", "true");
          });
        }
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", initDraggableElements);
        } else {
          initDraggableElements();
        }

        document.addEventListener("dragstart", (e) => {
          const target = findNovaTarget(e.target);
          if (target && target.id) {
            localDraggedId = target.id;
            e.dataTransfer.setData("text/plain", target.id);
            e.dataTransfer.effectAllowed = "move";
            try {
              postToStudio({ type: "nova:canvas_drag_start", nodeId: target.id });
            } catch {}
          }
        });

        document.addEventListener("dragend", () => {
          localDraggedId = null;
          dropIndicator.style.display = "none";
          try {
            postToStudio({ type: "nova:canvas_drag_end" });
          } catch {}
        });

        document.addEventListener("dragover", (e) => {
          const target = findNovaTarget(e.target);
          if (!target || !target.id) return;

          // Prevent dropping on oneself or within one's own descendants
          if (localDraggedId) {
            if (target.id === localDraggedId || (target.el.closest && target.el.closest(`[data-nova-id="${localDraggedId}"]`))) {
              dropIndicator.style.display = "none";
              activeDropTargetId = null;
              activeDropPos = null;
              return;
            }
          }

          e.preventDefault();
          e.dataTransfer.dropEffect = "move";

          const rect = target.el.getBoundingClientRect();
          const tag = (target.el.tagName || "").toLowerCase();
          const isContainer = target.el.hasAttribute("data-nova-component") || tag === "div" || tag === "section" || tag === "main";
          const relY = e.clientY - rect.top;
          const ratioY = rect.height > 0 ? relY / rect.height : 0.5;

          let pos = "after";
          if (isContainer && rect.height > 60 && ratioY > 0.25 && ratioY < 0.75) {
            pos = "inside";
          } else if (ratioY < 0.5) {
            pos = "before";
          }

          activeDropTargetId = target.id;
          activeDropPos = pos;
          updateDropIndicator(target.el, pos);
        });

        document.addEventListener("dragleave", (e) => {
          if (!e.relatedTarget || e.relatedTarget === document.documentElement) {
            dropIndicator.style.display = "none";
            activeDropTargetId = null;
            activeDropPos = null;
          }
        });

        document.addEventListener("drop", (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropIndicator.style.display = "none";
          if (!activeDropTargetId || !activeDropPos) return;

          let dragPayload = parentDragActive;
          if (!dragPayload && localDraggedId) {
            dragPayload = { type: "node_move", nodeId: localDraggedId };
          }
          if (dragPayload) {
            postToStudio({
              type: "nova:canvas_drop",
              drag: dragPayload,
              targetId: activeDropTargetId,
              position: activeDropPos
            });
          }
          localDraggedId = null;
          activeDropTargetId = null;
          activeDropPos = null;
        });

        function handleCommand(data) {
          if (!data) return;
          if (data.type === "nova:highlight") {
            updateOverlay(data.id);
          } else if (data.type === "nova:parent_drag_start") {
            parentDragActive = data.drag;
          } else if (data.type === "nova:parent_drag_end") {
            parentDragActive = null;
            dropIndicator.style.display = "none";
          } else if (data.type === "nova:reload") {
            window.location.reload();
          } else if (data.type === "nova:navigate") {
            if (typeof data.route === "string" && data.route && data.route.indexOf("://") < 0) {
              window.location.href = data.route;
            }
          } else if (data.type === "nova:overflow_query") {
            let overX = false;
            let overY = false;
            try {
              overX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
              overY = document.documentElement.scrollHeight > document.documentElement.clientHeight + 1;
            } catch (err) {}
            postToStudio({ type: "nova:overflow_result", reqId: data.reqId, overX: overX, overY: overY });
          } else if (data.type === "nova:motion_scrub") {
            let styleEl = document.getElementById("__nova_motion_scrub");
            if (!styleEl) {
              styleEl = document.createElement("style");
              styleEl.id = "__nova_motion_scrub";
              document.head.appendChild(styleEl);
            }
            styleEl.textContent = String(data.css || "");
            if (window.__novaMotionScrubTimer) clearTimeout(window.__novaMotionScrubTimer);
            window.__novaMotionScrubTimer = setTimeout(function () {
              if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
            }, 2500);
          } else if (data.type === "nova:motion_scrub_clear") {
            const current = document.getElementById("__nova_motion_scrub");
            if (current && current.parentNode) current.parentNode.removeChild(current);
          }
        }

        window.addEventListener("message", (e) => {
          if (e.origin !== window.location.origin) return;
          // GAP-SEC-04: the preview only listens to its parent (the Studio),
          // not to anything else that shares the origin.
          if (window.parent && e.source !== window.parent) return;
          handleCommand(e.data);
        });

        if (standalone) {
          try {
            relayEvents = new EventSource("/__nova_preview/events?role=preview");
            relayEvents.onmessage = function (event) {
              let data = null;
              try {
                data = JSON.parse(event.data);
              } catch (err) {
                return;
              }
              handleCommand(data);
            };
          } catch (err) {}
        }

        window.addEventListener("resize", () => {
          if (selectedId) updateOverlay(selectedId);
        });
        window.addEventListener("scroll", () => {
          if (selectedId) updateOverlay(selectedId);
        });

        // Notify parent studio that bridge is loaded and ready
        try {
          postToStudio({ type: "nova:bridge_ready", selectedId: selectedId });
        } catch {}
      })();
    </script>"##;

pub const ISLANDS_RUNTIME_SCRIPT: &str = r##"
    <script id="__nova_islands_runtime">
      (() => {
        function __novaIslandApi(root, mod) {
          var props = {};
          try { props = JSON.parse(root.getAttribute('data-nova-widget-props') || '{}'); } catch (err) {}
          var api = {
            root: root,
            props: props,
            getState: function (name) {
              return window.__nova_state ? window.__nova_state[name] : undefined;
            },
            setState: function (name, value) {
              if (typeof window.setNovaState === 'function') window.setNovaState(name, value);
              return value;
            },
            action: function (actionStr) {
              if (typeof window.__nova_eval_action === 'function') {
                return window.__nova_eval_action(String(actionStr));
              }
              window.dispatchEvent(new CustomEvent('nova:action', { detail: { action: String(actionStr), elementId: root.getAttribute('data-nova-id') } }));
            },
            onState: null
          };
          window.addEventListener('nova:state-changed', function (ev) {
            if (typeof api.onState === 'function') {
              try { api.onState(ev && ev.detail ? ev.detail : null); } catch (err) {}
            }
          });
          return api;
        }
        var mounts = Array.prototype.slice.call(document.querySelectorAll('[data-nova-widget-src]'));
        // F-11 partial hydration: an island declares when it wakes up via
        // its data-nova-widget-hydration attribute. "eager" (the default, and
        // anything unrecognized) mounts immediately; "idle" waits for a
        // browser idle slot and "visible" for the mount to enter the
        // viewport. The island's code - possibly a heavy WebGL bundle - is
        // not even imported before its strategy releases it.
        function hydrationOf(root) {
          return String(root.getAttribute('data-nova-widget-hydration') || 'eager').toLowerCase();
        }
        function wake(root) {
          var src = root.getAttribute('data-nova-widget-src');
          if (!src) return;
          // A bare 'assets/...' specifier is not a valid import, so it is
          // resolved against the page's base URI first.
          var specifier = void 0;
          try { specifier = new URL(src, document.baseURI).href; } catch (err) { specifier = src; }
          import(specifier).then(function (mod) {
            var mount = mod && (mod.default || mod.mount || mod.render);
            if (typeof mount !== 'function') return;
            var api = __novaIslandApi(root, mod);
            try { mount(api); } catch (err) { console.error('[nova-island]', src, err); }
          }, function (err) {
            console.error('[nova-island]', src, err);
          });
        }
        mounts.forEach(function (root) {
          var strategy = hydrationOf(root);
          if (strategy === 'visible') {
            if (typeof IntersectionObserver === 'function') {
              var observer = new IntersectionObserver(function (entries) {
                for (var i = 0; i < entries.length; i++) {
                  if (entries[i].isIntersecting) {
                    observer.disconnect();
                    wake(root);
                    return;
                  }
                }
              }, { rootMargin: '0px 0px 10% 0px' });
              observer.observe(root);
            } else {
              wake(root);
            }
            return;
          }
          if (strategy === 'idle') {
            if (typeof requestIdleCallback === 'function') {
              requestIdleCallback(function () { wake(root); });
            } else {
              setTimeout(function () { wake(root); }, 300);
            }
            return;
          }
          wake(root);
        });
      })();
    </script>"##;

pub const MEDIA_RUNTIME_SCRIPT: &str = r##"
    <script id="__nova_media_runtime">
      (function () {
        function vendorMissing(kind) {
          try {
            window.dispatchEvent(new CustomEvent("nova:" + kind + "-missing", { detail: { kind: kind, src: "/assets/vendor/" + kind + ".js" } }));
          } catch (e) {}
          if (window.console && console.warn) console.warn("[nova] " + kind + " animation element found but /assets/vendor/" + kind + ".js is not served (self-host it in the assets folder).");
        }
        function loadVendor(kind, done, fail) {
          if (kind === "lottie" && typeof window.lottie !== "undefined") { done(); return; }
          if (kind === "rive" && typeof window.rive !== "undefined") { done(); return; }
          var el = document.createElement("script");
          el.src = "/assets/vendor/" + kind + ".js";
          el.async = true;
          el.onload = function () { done(); };
          el.onerror = function () { fail(); };
          (document.head || document.body).appendChild(el);
        }
        function playLotties(els) {
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            try {
              window.lottie.loadAnimation({
                container: el,
                renderer: "svg",
                loop: el.getAttribute("data-nova-lottie-loop") !== "false",
                autoplay: true,
                path: el.getAttribute("data-nova-lottie")
              });
            } catch (e) {}
          }
        }
        function playRives(els) {
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            try {
              var canvas = document.createElement("canvas");
              el.appendChild(canvas);
              var layout = new window.rive.Layout({ fit: window.rive.Fit.Cover });
              new window.rive.Rive({ src: el.getAttribute("data-nova-rive"), canvas: canvas, layout: layout, autoplay: true });
            } catch (e) {}
          }
        }
        function boot() {
          var lotties = document.querySelectorAll("[data-nova-lottie]");
          var rives = document.querySelectorAll("[data-nova-rive]");
          if (lotties.length) {
            loadVendor("lottie", function () { playLotties(lotties); }, function () { vendorMissing("lottie"); });
          }
          if (rives.length) {
            loadVendor("rive", function () { playRives(rives); }, function () { vendorMissing("rive"); });
          }
        }
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", boot);
        } else {
          boot();
        }
      })();
    </script>"##;

pub const REACTIVITY_RUNTIME_BODY: &str = r##"
    <script id="__nova_reactivity">
      (() => {
        window.__nova_state = Object.assign({}, ${safeJsonForScript(initialStoreValues(options.stores))}, ${safeJsonForScript(options.state || {})});

        // ------------------------------------------------------------------
        // Data sources
        // ------------------------------------------------------------------
        // A state declared as 'state orders = load("/api/orders")' is fetched
        // when the page starts and kept as { loading, data, error }. The
        // page can therefore show a loading state, the data and an error
        // without the page being rebuilt.
        // ------------------------------------------------------------------
        // The query cache
        // ------------------------------------------------------------------
        // A data source is cached by its URL: two states that load the same
        // URL share one request, a cached value is served at once and
        // refreshed in the background, a request is cancelled when it is
        // replaced, and a failed request is retried with a backoff.
        var __novaCache = {};
        var __novaLoadUrls = {};
        var __novaLoadMoreBusy = {};
        var __novaRetryLimit = 3;
        var __novaStaleMs = 30000;

        function __novaCacheEntry(url) {
          var entry = __novaCache[url];
          if (!entry) {
            entry = __novaCache[url] = { data: undefined, error: null, at: 0, promise: null, controller: null, keys: {} };
          }
          return entry;
        }

        function __novaCursorOf(data) {
          if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
          var cursor = data.nextCursor;
          if (cursor === undefined) cursor = data.next_cursor;
          if (cursor === undefined) cursor = data.next;
          if (cursor === undefined) cursor = data.cursor;
          return cursor === undefined ? null : cursor;
        }

        function __novaRowsOf(data) {
          if (Array.isArray(data)) return data;
          if (!data || typeof data !== 'object') return [];
          if (Array.isArray(data.rows)) return data.rows;
          if (Array.isArray(data.items)) return data.items;
          if (Array.isArray(data.data)) return data.data;
          return [];
        }

        function __novaWithRows(data, items, nextCursor) {
          if (Array.isArray(data)) return data.concat(items);
          if (data && typeof data === 'object') {
            var merged = Object.assign({}, data);
            var key = Array.isArray(data.rows) ? 'rows' : Array.isArray(data.items) ? 'items' : Array.isArray(data.data) ? 'data' : 'rows';
            merged[key] = (Array.isArray(data[key]) ? data[key] : []).concat(items);
            merged.nextCursor = nextCursor;
            return merged;
          }
          return items;
        }

        function __novaStateOf(url, key, loading, data, error) {
          var entry = __novaCacheEntry(url);
          return {
            loading: loading,
            data: data,
            error: error,
            contractViolation: entry.violation || null,
            nextCursor: __novaCursorOf(data),
            refresh: function() { __novaFetch(url, key, 0, true); },
          };
        }

        // Every state that uses the URL is updated together.
        function __novaPublish(url, loading, data, error) {
          var entry = __novaCacheEntry(url);
          entry.data = data;
          entry.error = error;
          entry.at = Date.now();
          for (var key in entry.keys) {
            window.setNovaState(key, __novaStateOf(url, key, loading, data, error), true, 'load ' + url);
          }
        }

        // ------------------------------------------------------------------
        // The API contract (F-19)
        // ------------------------------------------------------------------
        // The contract says what each endpoint returns. Every answer is
        // checked against it, so a backend that changed its shape is reported
        // instead of quietly breaking the page.
        var __novaContract = ${safeJsonForScript(options.contract ?? null)};

        // The path a URL is routed on: the pathname, without the scheme, the
        // host, the query string or the fragment.
        function __novaUrlPath(url) {
          var rest = String(url);
          var scheme = rest.indexOf('://');
          if (scheme !== -1) {
            rest = rest.slice(scheme + 3);
            var slash = rest.indexOf('/');
            rest = slash === -1 ? '/' : rest.slice(slash);
          }
          var withoutFragment = rest.split('#')[0];
          var withoutQuery = withoutFragment.split('?')[0];
          return withoutQuery === '' ? '/' : withoutQuery;
        }

        function __novaContractPath(pattern, actual) {
          if (pattern === actual) return true;
          var expected = pattern.split('/');
          var got = actual.split('/');
          if (expected.length !== got.length) return false;
          for (var i = 0; i < expected.length; i++) {
            var part = expected[i] || '';
            if (part.charAt(0) === '{' && part.charAt(part.length - 1) === '}') {
              if (!(got[i] || '')) return false;
              continue;
            }
            if (part !== (got[i] || '')) return false;
          }
          return true;
        }

        function __novaContractEndpoint(url) {
          if (!__novaContract || !__novaContract.endpoints) return null;
          var path = __novaUrlPath(url);
          for (var name in __novaContract.endpoints) {
            var endpoint = __novaContract.endpoints[name];
            if (endpoint && __novaContractPath(endpoint.path, path)) return endpoint;
          }
          return null;
        }

        // The checker is the same code the CLI uses, embedded by value so the
        // page and the build never disagree about what the contract means.
        var __novaValidate = ${canonicalEmbeddedFnSource(validateNovaValue)};

        function __novaCheckContract(url, data) {
          if (!__novaContract || !__novaContract.schemas) return null;
          var endpoint = __novaContractEndpoint(url);
          if (!endpoint || !endpoint.response) return null;
          var problem = __novaValidate(data, endpoint.response, '', __novaContract.schemas);
          if (!problem) return null;
          var violation = {
            code: '${DiagnosticCodes.RUN_CONTRACT_VIOLATION}',
            url: url,
            endpoint: endpoint.path,
            message: 'The response from ' + url + ' does not match the contract: ' + problem,
            detail: problem
          };
          window.dispatchEvent(new CustomEvent('nova:contract-violation', { detail: violation, bubbles: true }));
          return violation;
        }

        function __novaFetch(url, key, attempt, force) {
          var entry = __novaCacheEntry(url);
          entry.keys[key] = true;

          // A plugin data source, load("plugin:pkg.op"), is not a GET of a
          // project endpoint: it POSTs to the plugin call endpoint, which
          // runs the plugin's op in its sandboxed worker and answers
          // { success, value } or { success, error }. The page still only
          // ever sees JSON — the worker boundary is not crossed.
          if (url.indexOf('plugin:') === 0) {
            var recipe = url.slice('plugin:'.length);
            var separator = recipe.indexOf('.');
            var pkg = separator === -1 ? recipe : recipe.slice(0, separator);
            var operation = separator === -1 ? '' : recipe.slice(separator + 1);
            entry.promise = fetch('/__nova_api/plugin/call', {
              method: 'POST',
              headers: { accept: 'application/json', 'content-type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ package: pkg, operation: operation, args: {} })
            })
              .then(function(res) {
                if (!res.ok) {
                  var statusErr = new Error('The plugin call ' + url + ' failed with status ' + res.status + '.');
                  statusErr.status = res.status;
                  throw statusErr;
                }
                return res.json();
              })
              .then(function(answer) {
                if (!answer || answer.success !== true) {
                  var refused = new Error((answer && answer.error) || ('The plugin call ' + url + ' failed.'));
                  refused.status = 400;
                  throw refused;
                }
                // A plugin's value carries no project-contract guarantee; skip the check.
                entry.controller = null;
                __novaPublish(url, false, answer.value, null);
              })
              .catch(function(err) {
                if (err && err.name === 'AbortError') return;
                entry.controller = null;
                __novaPublish(url, false, null, err && err.message ? err.message : String(err));
              });
            return entry.promise;
          }

          // A request that is replaced is cancelled.
          if (entry.controller) {
            try { entry.controller.abort(); } catch (e) {}
          }
          var controller = typeof AbortController === 'function' ? new AbortController() : null;
          entry.controller = controller;

          if (attempt === 0) {
            __novaPublish(url, true, entry.data === undefined ? null : entry.data, null);
          }

          var options = { headers: { accept: 'application/json' }, credentials: 'same-origin' };
          if (controller) options.signal = controller.signal;

          entry.promise = fetch(url, options)
            .then(function(res) {
              if (!res.ok) {
                var err = new Error('The request to ' + url + ' failed with status ' + res.status + '.');
                err.status = res.status;
                // A server error is worth retrying; a client error is not.
                err.retryable = res.status >= 500;
                throw err;
              }
              return res.json();
            })
            .then(function(data) {
              var violation = __novaCheckContract(url, data);
              var entry = __novaCacheEntry(url);
              entry.violation = violation;
              __novaPublish(url, false, data, null);
            })
            .catch(function(err) {
              if (err && err.name === 'AbortError') return;
              if (err && err.retryable && attempt < __novaRetryLimit) {
                var delay = Math.min(8000, 300 * Math.pow(2, attempt));
                setTimeout(function() { __novaFetch(url, key, attempt + 1, force); }, delay);
                return;
              }
              __novaPublish(url, false, null, err && err.message ? err.message : String(err));
            });
          return entry.promise;
        }

        function __novaLoadMore(key, url) {
          if (!key || !window.__nova_state[key]) return false;
          if (__novaLoadMoreBusy[key]) return false;
          var current = window.__nova_state[key];
          var cursor = current.nextCursor;
          if (cursor === undefined || cursor === null) cursor = __novaCursorOf(current.data);
          if (cursor === undefined || cursor === null || cursor === '') return false;
          var base = url || __novaLoadUrls[key] || '';
          if (!base) return false;
          // A plugin data source answers one value; it is not paginated.
          if (base.indexOf('plugin:') === 0) return false;
          if (base.indexOf('http://') !== 0 && base.indexOf('https://') !== 0 && base.charAt(0) !== '/') return false;
          var target = base.indexOf('{cursor}') !== -1
            ? base.split('{cursor}').join(encodeURIComponent(String(cursor)))
            : base + (base.indexOf('?') === -1 ? '?' : '&') + 'cursor=' + encodeURIComponent(String(cursor));

          __novaLoadMoreBusy[key] = true;
          window.setNovaState(key, Object.assign({}, current, {
            loading: false,
            loadingMore: true,
            error: null,
          }), true, 'loadMore ' + target);

          fetch(target, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
          })
            .then(function(res) {
              if (!res.ok) {
                var err = new Error('The request to ' + target + ' failed with status ' + res.status + '.');
                err.status = res.status;
                throw err;
              }
              return res.json();
            })
            .then(function(data) {
              var merged = __novaWithRows(current.data, __novaRowsOf(data), __novaCursorOf(data));
              var cacheUrl = __novaLoadUrls[key] || base;
              var entry = __novaCacheEntry(cacheUrl);
              entry.data = merged;
              entry.error = null;
              entry.at = Date.now();
              __novaPublish(cacheUrl, false, merged, null);
              if (!entry.keys[key]) {
                window.setNovaState(key, __novaStateOf(cacheUrl, key, false, merged, null), true, 'loadMore ' + target);
              }
            })
            .catch(function(err) {
              window.setNovaState(key, Object.assign({}, window.__nova_state[key], {
                loading: false,
                loadingMore: false,
                error: err && err.message ? err.message : String(err),
              }), true, 'loadMore ' + target);
            })
            .then(function() {
              delete __novaLoadMoreBusy[key];
            });
          return true;
        }

        // Form validation. A form with validate: "errors" keeps a map of
        // field name -> message in that state key; the same validation also
        // blocks a submit even when the form has no state key.
        function __novaFormFields(form) {
          if (!form || typeof form.querySelectorAll !== 'function') return [];
          var all = form.querySelectorAll('input, textarea, select');
          var fields = [];
          for (var i = 0; i < all.length; i++) {
            var field = all[i];
            var type = (field.type || '').toString().toLowerCase();
            if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') continue;
            if (field.disabled) continue;
            fields.push(field);
          }
          return fields;
        }

        function __novaFieldKey(field) {
          if (!field || typeof field.getAttribute !== 'function') return '';
          var name = field.getAttribute('name');
          if (!name) name = field.getAttribute('data-nova-model');
          if (!name) name = field.id || '';
          return name || '';
        }

        function __novaFieldMessage(field) {
          if (field.validationMessage) return field.validationMessage;
          var validity = field.validity || {};
          if (validity.valueMissing) return 'This field is required.';
          if (validity.typeMismatch) return 'Enter a valid value.';
          if (validity.patternMismatch) return 'Use the requested format.';
          if (validity.tooShort) return 'This value is too short.';
          if (validity.tooLong) return 'This value is too long.';
          if (validity.rangeUnderflow) return 'This value is too small.';
          if (validity.rangeOverflow) return 'This value is too large.';
          if (validity.stepMismatch) return 'Enter a valid step.';
          if (validity.badInput) return 'Enter a valid number.';
          return 'This field is invalid.';
        }

        function __novaValidateForm(form) {
          var fields = __novaFormFields(form);
          var errors = {};
          var invalid = [];
          var firstInvalid = null;
          for (var i = 0; i < fields.length; i++) {
            var field = fields[i];
            var valid = true;
            if (typeof field.checkValidity === 'function') {
              try { valid = field.checkValidity(); } catch (e) { valid = true; }
            }
            if (valid) {
              if (typeof field.removeAttribute === 'function') {
                field.removeAttribute('aria-invalid');
                field.removeAttribute('data-nova-invalid');
              }
              continue;
            }
            var key = __novaFieldKey(field);
            var message = __novaFieldMessage(field);
            if (key) errors[key] = message;
            invalid.push({ name: key, message: message });
            if (!firstInvalid) firstInvalid = field;
            if (typeof field.setAttribute === 'function') {
              field.setAttribute('aria-invalid', 'true');
              field.setAttribute('data-nova-invalid', 'true');
            }
          }
          var stateKey = form && typeof form.getAttribute === 'function' ? form.getAttribute('data-nova-validate') : '';
          if (stateKey) window.setNovaState(stateKey, errors, false, 'validate ' + stateKey);
          return { valid: invalid.length === 0, errors: errors, invalid: invalid, firstInvalid: firstInvalid };
        }

        function __novaValidateEvent(event) {
          var field = event && event.target ? event.target : null;
          if (!field || typeof field.closest !== 'function') return;
          var form = field.closest('form[data-nova-validate]');
          if (form) __novaValidateForm(form);
        }

        function __novaClone(value) {
          try { return JSON.parse(JSON.stringify(value)); } catch (e) { return value; }
        }

        // ------------------------------------------------------------------
        // Offline and queued writes (F-22)
        // ------------------------------------------------------------------
        // A write that cannot reach the network is not lost: it is queued
        // and sent when the browser is back online.
        var __novaWriteQueue = [];
        var __novaQueueKey = 'nova:write-queue';

        function __novaIsOffline() {
          try {
            return !!(window.navigator && window.navigator.onLine === false);
          } catch (e) {
            return false;
          }
        }

        function __novaQueueStore() {
          try {
            if (!window.localStorage) return;
            window.localStorage.setItem(__novaQueueKey, JSON.stringify(__novaWriteQueue));
          } catch (e) {}
        }

        function __novaQueueLoad() {
          try {
            if (!window.localStorage) return;
            var raw = window.localStorage.getItem(__novaQueueKey);
            if (!raw) return;
            var parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) __novaWriteQueue = parsed;
          } catch (e) {}
        }

        function __novaQueueWrite(url, body, method) {
          __novaWriteQueue.push({ url: url, body: body, method: method || 'POST', at: Date.now() });
          __novaQueueStore();
          window.dispatchEvent(new CustomEvent('nova:write-queued', {
            detail: {
              code: '${DiagnosticCodes.RUN_WRITE_QUEUED}',
              url: url,
              queued: __novaWriteQueue.length,
              offline: __novaIsOffline()
            },
            bubbles: true
          }));
          return true;
        }

        function __novaSendQueued(entry) {
          return fetch(entry.url, {
            method: entry.method || 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: entry.body
          }).then(function(res) {
            return { ok: !!res && res.ok, status: res ? res.status : 0 };
          });
        }

        // The queue is flushed when the browser is back online.
        window.__nova_flush_queue = function() {
          if (__novaWriteQueue.length === 0) return 0;
          if (__novaIsOffline()) return 0;
          var pending = __novaWriteQueue.slice();
          __novaWriteQueue = [];
          __novaQueueStore();
          var flushed = 0;
          var chain = Promise.resolve();
          for (var i = 0; i < pending.length; i++) {
            (function(entry) {
              chain = chain.then(function() {
                return __novaSendQueued(entry).then(function(result) {
                  if (!result.ok) {
                    // The server is still refusing it: keep the write queued.
                    __novaWriteQueue.push(entry);
                    __novaQueueStore();
                    window.dispatchEvent(new CustomEvent('nova:write-failed', {
                      detail: { url: entry.url, status: result.status },
                      bubbles: true
                    }));
                    return;
                  }
                  flushed++;
                  window.dispatchEvent(new CustomEvent('nova:write-replayed', {
                    detail: { url: entry.url },
                    bubbles: true
                  }));
                }).catch(function() {
                  __novaWriteQueue.push(entry);
                  __novaQueueStore();
                });
              });
            })(pending[i]);
          }
          return pending.length;
        };

        if (window.addEventListener) {
          window.addEventListener('online', function() {
            window.dispatchEvent(new CustomEvent('nova:online', { detail: {}, bubbles: true }));
            window.__nova_flush_queue();
          });
          window.addEventListener('offline', function() {
            window.dispatchEvent(new CustomEvent('nova:offline', { detail: {}, bubbles: true }));
          });
        }
        __novaQueueLoad();

        // Optimistic update: optimistic(key, value, "/api/...") writes the
        // value first, then rolls it back when the server refuses the write.
        function __novaOptimistic(key, value, url) {
          if (!key || !url) return false;
          if (url.indexOf('http://') !== 0 && url.indexOf('https://') !== 0 && url.charAt(0) !== '/') return false;
          var previous = __novaClone(window.__nova_state[key]);
          var next = __novaClone(value);
          window.setNovaState(key, next, false, 'optimistic ' + url);
          var body = null;
          try { body = JSON.stringify(next); } catch (e) { body = JSON.stringify({ value: next }); }
          if (__novaIsOffline()) {
            // The browser knows it is offline: the write waits in the queue.
            __novaQueueWrite(url, body, 'POST');
            return true;
          }
          fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: body
          })
            .then(function(res) {
              if (!res.ok) {
                var err = new Error('The request to ' + url + ' failed with status ' + res.status + '.');
                err.status = res.status;
                throw err;
              }
              if (typeof res.text === 'function') return res.text();
              if (typeof res.json === 'function') return res.json();
              return null;
            })
            .then(function(data) {
              if (typeof data === 'string' && data) {
                try { data = JSON.parse(data); } catch (e) { data = null; }
              }
              if (data && typeof data === 'object' && data.ok === false) {
                throw new Error(data.error || 'The server refused the update.');
              }
              window.dispatchEvent(new CustomEvent('nova:optimistic-commit', {
                detail: { key: key, value: next, previous: previous, url: url, data: data },
                bubbles: true
              }));
            })
            .catch(function(err) {
              // A failure without a status is the network: the write is
              // queued rather than rolled back.
              if (!err || err.status === undefined) {
                __novaQueueWrite(url, body, 'POST');
                return;
              }
              window.setNovaState(key, previous, false, 'optimistic rollback ' + url);
              window.dispatchEvent(new CustomEvent('nova:optimistic-rollback', {
                detail: {
                  key: key,
                  value: previous,
                  optimistic: next,
                  url: url,
                  error: err && err.message ? err.message : String(err)
                },
                bubbles: true
              }));
            });
          return true;
        }

        window.__nova_load = function(url, key) {
          __novaLoadUrls[key] = url;
          var entry = __novaCacheEntry(url);
          entry.keys[key] = true;

          // A cached value is served at once; it is refreshed in the
          // background when it has gone stale.
          var hasData = entry.data !== undefined;
          var stale = !hasData || (Date.now() - entry.at) > __novaStaleMs;
          if (stale) {
            __novaFetch(url, key, 0, false);
          }
          return __novaStateOf(url, key, !hasData, hasData ? entry.data : null, entry.error);
        };

        window.__nova_load_more = __novaLoadMore;

        // ------------------------------------------------------------------
        // Client-side routing
        // ------------------------------------------------------------------
        // The compiler emits every route's markup as a template (or, in a
        // split build, as a file the runtime fetches), so the app switches
        // the route without a reload: the query cache - and with it the data
        // that was already fetched - survives the navigation.
        function __novaRouteHolder() {
          var holder = document.querySelector('[data-nova-route-templates]');
          if (holder) return holder;
          var templates = Array.prototype.slice.call(
            document.querySelectorAll('template[data-nova-route]')
          );
          if (!templates.length) return null;
          holder = document.createElement('div');
          holder.setAttribute('data-nova-route-templates', '');
          holder.style.display = 'none';
          while (templates.length) holder.appendChild(templates.shift());
          document.body.appendChild(holder);
          return holder;
        }

        // The fetched fragments of a split build, kept for the session.
        window.__nova_fragments = {};
        var __novaNavToken = 0;

        // The route's own state: keys the page has not seen yet are seeded,
        // so a binding in the route has a value, and its data sources start
        // through the query cache (a repeat visit is served from the cache).
        function __novaApplyRouteState(info) {
          var state = (info && info.state) || {};
          for (var key in state) {
            if (!Object.prototype.hasOwnProperty.call(window.__nova_state, key)) {
              // A copy: the page mutates its own state, not the route table.
              window.__nova_state[key] = __novaClone(state[key]);
            }
          }
          var loads = (info && info.loads) || {};
          for (var loadKey in loads) {
            window.__nova_state[loadKey] = window.__nova_load(loads[loadKey], loadKey);
          }
        }

        function __novaSwapRoute(route, html, info, push) {
          __novaApplyRouteState(info);
          // View transitions: when the browser supports them, the whole swap
          // (DOM replacement, runtime parts, bindings) runs inside the
          // transition, so the old and the new route cross-fade and shared
          // elements can animate. Without support the swap is synchronous,
          // exactly as it always was.
          var apply = function() {
            var holder = __novaRouteHolder();
            var content = document.createElement('div');
            content.setAttribute('data-nova-route-content', '');
            content.innerHTML = html;
            var body = document.body;
            var keep = [];
            for (var i = 0; i < body.children.length; i++) {
              var child = body.children[i];
              if (child === holder) continue;
              // The runtime scripts have to survive the swap.
              if (child.tagName === 'SCRIPT') {
                keep.push(child);
                continue;
              }
            }
            body.innerHTML = '';
            if (holder) body.appendChild(holder);
            for (var j = 0; j < keep.length; j++) body.appendChild(keep[j]);
            body.appendChild(content);

            if (push !== false && window.history && window.history.pushState) {
              window.history.pushState({ route: route }, '', route);
            }
            // The route's runtime parts (branches, repeats, bindings) follow
            // the state, the same way the first page's do.
            try { __novaApplyRuntimeParts(content); } catch (e) {}
            try { __novaRefreshBindings(content, undefined); } catch (e) {}
            window.dispatchEvent(new CustomEvent('nova:navigated', {
              detail: { route: route },
              bubbles: true
            }));
          };
          if (typeof document.startViewTransition === 'function') {
            document.startViewTransition(apply);
          } else {
            apply();
          }
        }

        window.__nova_navigate = function(route, push) {
          var info = (window.__nova_routes || {})[route];
          var tpl = document.querySelector('template[data-nova-route="' + route + '"]');
          if (!tpl && !(info && info.src)) {
            window.location.href = route;
            return;
          }
          if (tpl) {
            __novaSwapRoute(route, tpl.innerHTML, info, push);
            return;
          }
          // A split build: the route is a file, fetched once and kept.
          var cached = window.__nova_fragments[route];
          if (typeof cached === 'string') {
            __novaSwapRoute(route, cached, info, push);
            return;
          }
          var token = ++__novaNavToken;
          fetch(info.src)
            .then(function(res) {
              if (!res.ok) throw new Error('The route ' + route + ' failed with status ' + res.status + '.');
              return res.text();
            })
            .then(function(text) {
              if (token !== __novaNavToken) return;
              window.__nova_fragments[route] = text;
              __novaSwapRoute(route, text, info, push);
            })
            .catch(function() {
              // The fragment could not be fetched: a full navigation gets it.
              if (token === __novaNavToken) window.location.href = route;
            });
        };

        // The capture phase, like the Studio's element picker: the picker
        // stops the propagation, and a bubble-phase handler would never run.
        document.addEventListener('click', function(event) {
          var target = event.target;
          var link = target && target.closest ? target.closest('a[href]') : null;
          if (!link) return;
          if (link.getAttribute('target')) return;
          var href = link.getAttribute('href') || '';
          if (href.charAt(0) !== '/') return;
          var info = (window.__nova_routes || {})[href];
          if (!info && !document.querySelector('template[data-nova-route="' + href + '"]')) return;
          event.preventDefault();
          window.__nova_navigate(href, true);
        }, true);

        // The prefetch: hovering a link warms the cache for the route (its
        // fragment and its data), so both are there when the route appears.
        function __novaPrefetchRoute(href) {
          var info = (window.__nova_routes || {})[href];
          if (!info) return;
          if (info.src && window.__nova_fragments[href] === undefined) {
            fetch(info.src)
              .then(function(res) { return res.ok ? res.text() : null; })
              .then(function(text) {
                if (typeof text === 'string') window.__nova_fragments[href] = text;
              })
              .catch(function() {});
          }
          var loads = info.loads || {};
          for (var key in loads) {
            window.__nova_prefetch(loads[key]);
          }
        }

        document.addEventListener('pointerover', function(event) {
          var target = event.target;
          var link = target && target.closest ? target.closest('a[href]') : null;
          if (!link) return;
          var href = link.getAttribute('href') || '';
          if (href.charAt(0) !== '/') return;
          __novaPrefetchRoute(href);
        }, { passive: true });

        document.addEventListener('focusin', function(event) {
          var target = event.target;
          var link = target && target.closest ? target.closest('a[href]') : null;
          if (!link) return;
          var href = link.getAttribute('href') || '';
          if (href.charAt(0) !== '/') return;
          __novaPrefetchRoute(href);
        }, { passive: true });

        window.addEventListener('popstate', function() {
          window.__nova_navigate(window.location.pathname, false);
        });

        // Warm the cache for a URL without a state of its own - the route
        // prefetching uses it.
        window.__nova_prefetch = function(url) {
          var entry = __novaCacheEntry(url);
          if (entry.data !== undefined) return;
          __novaFetch(url, '__prefetch__', 0, false);
        };

        // ------------------------------------------------------------------
        // Invalidation and real-time (F-21)
        // ------------------------------------------------------------------
        // A query is invalidated by its URL: the cached value is dropped and
        // every state that uses it is fetched again. The events of a stream
        // name the queries they invalidate, so the page refreshes itself.
        window.__nova_invalidate = function(urls) {
          var list = Array.isArray(urls) ? urls : [urls];
          var refreshed = [];
          for (var i = 0; i < list.length; i++) {
            var target = String(list[i] || '');
            if (!target) continue;
            // The cache is keyed by the full URL, so the queries are matched
            // by their path: '/api/orders' invalidates the query of
            // 'https://api.example.com/api/orders' too.
            var targetPath = __novaUrlPath(target);
            var matched = [];
            for (var url in __novaCache) {
              if (url === target || __novaUrlPath(url) === targetPath) matched.push(url);
            }
            for (var m = 0; m < matched.length; m++) {
              var entry = __novaCacheEntry(matched[m]);
              entry.data = undefined;
              entry.error = null;
              entry.at = 0;
              for (var key in entry.keys) {
                __novaFetch(matched[m], key, 0, true);
              }
              refreshed.push(matched[m]);
            }
          }
          window.dispatchEvent(new CustomEvent('nova:invalidated', {
            detail: { urls: refreshed },
            bubbles: true
          }));
          return refreshed;
        };

        function __novaInvalidateFromEvent(stream, raw) {
          var names = null;
          if (raw && typeof raw === 'object') {
            if (Array.isArray(raw.invalidate)) names = raw.invalidate;
            else if (typeof raw.invalidate === 'string') names = [raw.invalidate];
            else if (typeof raw.url === 'string') names = [raw.url];
          }
          if (!names && stream && Array.isArray(stream.invalidates)) names = stream.invalidates;
          if (!names || names.length === 0) return [];
          return window.__nova_invalidate(names);
        }

        function __novaConnectStreams() {
          var config = ${safeJsonForScript(options.realtime ?? null)};
          if (!config || !Array.isArray(config.streams) || config.streams.length === 0) return;
          if (typeof EventSource !== 'function') return;
          for (var i = 0; i < config.streams.length; i++) {
            (function(stream) {
              if (!stream || !stream.url) return;
              var source;
              try {
                source = new EventSource(stream.url);
              } catch (e) {
                return;
              }
              source.addEventListener('message', function(event) {
                var payload = null;
                try {
                  payload = JSON.parse(event.data);
                } catch (e) {
                  payload = event.data;
                }
                __novaInvalidateFromEvent(stream, payload);
              });
              source.addEventListener('error', function() {
                window.dispatchEvent(new CustomEvent('nova:stream-error', {
                  detail: { url: stream.url },
                  bubbles: true
                }));
              });
              window.__nova_streams = window.__nova_streams || [];
              window.__nova_streams.push(source);
            })(config.streams[i]);
          }
        }

        function __novaSafeAttrValue(prop, value) {
          var p = String(prop).toLowerCase();
          if (p.indexOf('on') === 0) return '';
          var s = String(value);
          var urlAttrs = ['href','src','action','formaction','poster','data','background','cite','xlink:href','codebase'];
          if (urlAttrs.indexOf(p) !== -1) {
            var norm = s.replace(/[\x00-\x1F\x7F\s]+/g, '').toLowerCase();
            if (
              norm.indexOf('javascript:') === 0 ||
              norm.indexOf('vbscript:') === 0 ||
              norm.indexOf('file:') === 0 ||
              (norm.indexOf('data:') === 0 && (norm.indexOf('data:image/') !== 0 || norm.indexOf('data:image/svg') === 0))
            ) {
              return '#';
            }
          }
          return s;
        }

        // Resolve a '{path}' reference against the state: 'orders.data.length'
        // walks into the value, a plain key is the state entry itself.
        function __novaResolve(pathExpr) {
          var parts = String(pathExpr).split('.');
          var curr = window.__nova_state;
          for (var i = 0; i < parts.length; i++) {
            if (curr === null || curr === undefined || typeof curr !== 'object') return undefined;
            curr = curr[parts[i]];
          }
          return curr;
        }

        function __novaSubstitute(template) {
          var res = template;
          res = res.replace(/\{([A-Za-z0-9_.]+)\}/g, function(match, name) {
            var value = __novaResolve(name);
            return value === undefined || value === null ? match : String(value);
          });
          return res;
        }

        function __novaEscapeHtml(value) {
          return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
        }

        // ------------------------------------------------------------------
        // Runtime conditions and repeats
        // ------------------------------------------------------------------
        // The compiler keeps the branches of an 'if' and the body of a 'for'
        // as templates; the runtime instantiates them when the state changes.
        // That is what makes a loading state, an error state and a list of
        // fetched rows possible without rebuilding the page.
        function __novaScope(extra) {
          var scope = {};
          for (var k in window.__nova_state) scope[k] = window.__nova_state[k];
          if (extra) { for (var e in extra) scope[e] = extra[e]; }
          return scope;
        }

        function __novaResolveIn(scope, pathExpr) {
          var parts = String(pathExpr).split('.');
          var curr = scope;
          for (var i = 0; i < parts.length; i++) {
            if (curr === null || curr === undefined || typeof curr !== 'object') return undefined;
            curr = curr[parts[i]];
          }
          return curr;
        }

        function __novaSubstituteText(template, scope) {
          return String(template).replace(/\{([A-Za-z0-9_.]+)\}/g, function(match, name) {
            var value = __novaResolveIn(scope, name);
            return value === undefined || value === null ? match : String(value);
          });
        }

        function __novaSubstituteIn(template, scope) {
          return String(template).replace(/\{([A-Za-z0-9_.]+)\}/g, function(match, name) {
            var value = __novaResolveIn(scope, name);
            return value === undefined || value === null ? match : __novaEscapeHtml(value);
          });
        }

        function __novaValue(token, scope) {
          var t = String(token).trim();
          if (t === 'true') return true;
          if (t === 'false') return false;
          if (t === 'null') return null;
          if (t === 'undefined') return undefined;
          if ((t.charAt(0) === '"' && t.charAt(t.length - 1) === '"') || (t.charAt(0) === "'" && t.charAt(t.length - 1) === "'")) {
            return t.slice(1, -1);
          }
          if (t !== '' && !isNaN(Number(t))) return Number(t);
          return __novaResolveIn(scope, t);
        }

        function __novaEvalCondition(expr, scope) {
          var e = String(expr || '').trim();
          if (!e) return false;
          if (e.charAt(0) === '(' && e.charAt(e.length - 1) === ')') {
            return __novaEvalCondition(e.slice(1, -1), scope);
          }
          var orParts = e.split('||');
          if (orParts.length > 1) {
            for (var i = 0; i < orParts.length; i++) {
              if (__novaEvalCondition(orParts[i], scope)) return true;
            }
            return false;
          }
          var andParts = e.split('&&');
          if (andParts.length > 1) {
            for (var j = 0; j < andParts.length; j++) {
              if (!__novaEvalCondition(andParts[j], scope)) return false;
            }
            return true;
          }
          if (e.charAt(0) === '!') return !__novaEvalCondition(e.slice(1), scope);
          var cmp = e.match(/^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/);
          if (cmp) {
            var left = __novaValue(cmp[1], scope);
            var right = __novaValue(cmp[3], scope);
            switch (cmp[2]) {
              case '==': return left == right;
              case '===': return left === right;
              case '!=': return left != right;
              case '!==': return left !== right;
              case '>': return left > right;
              case '<': return left < right;
              case '>=': return left >= right;
              case '<=': return left <= right;
            }
          }
          return !!__novaValue(e, scope);
        }

        // ------------------------------------------------------------------
        // Tables: sort and filter the rendered rows
        // ------------------------------------------------------------------
        // The table controller is declarative: table(sort: "sort",
        // filter: "query") names the state keys, and the runtime reorders or
        // hides the rows that are already in the DOM. It does not rebuild the
        // page and it does not need a second copy of the data.
        function __novaTableCells(row) {
          var cells = row.querySelectorAll('[data-nova-cell], [data-nova-header-cell]');
          if (!cells || !cells.length) cells = row.children || [];
          return cells;
        }

        function __novaTableRows(table) {
          var all = table.querySelectorAll('tr[data-nova-row]');
          var rows = [];
          for (var i = 0; i < all.length; i++) {
            var row = all[i];
            if (row.closest && row.closest('[data-nova-table]') !== table) continue;
            if (row.querySelector('[data-nova-header-cell]')) continue;
            rows.push(row);
          }
          return rows;
        }

        function __novaTableCellText(row, index) {
          var cells = __novaTableCells(row);
          var cell = cells[index];
          return cell ? String(cell.textContent || '') : '';
        }

        function __novaTableCompare(a, b) {
          var an = Number(a);
          var bn = Number(b);
          if (a !== '' && b !== '' && !isNaN(an) && !isNaN(bn)) return an - bn;
          return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
        }

        function __novaTableApply(table, scope) {
          if (!table) return;
          // A virtual table owns its own window of rows; the controller must
          // not sort or hide that window as if it were the whole collection.
          if (table.querySelector && table.querySelector('[data-nova-virtual]')) return;

          var filterKey = table.getAttribute('data-nova-table-filter');
          var sortKey = table.getAttribute('data-nova-table-sort');
          var orderKey = table.getAttribute('data-nova-table-order');
          var rawQuery = filterKey ? __novaResolveIn(scope, filterKey) : '';
          var query = rawQuery === undefined || rawQuery === null ? '' : String(rawQuery).toLowerCase();
          var rows = __novaTableRows(table);
          var i;

          for (i = 0; i < rows.length; i++) {
            var text = String(rows[i].textContent || '').toLowerCase();
            if (!query || text.indexOf(query) !== -1) {
              rows[i].removeAttribute('hidden');
              rows[i].setAttribute('data-nova-match', '');
            } else {
              rows[i].setAttribute('hidden', '');
              rows[i].removeAttribute('data-nova-match');
            }
          }

          if (sortKey) {
            var rawColumn = __novaResolveIn(scope, sortKey);
            var column = parseInt(rawColumn, 10);
            if (!isNaN(column)) {
              var direction = orderKey
                ? String(__novaResolveIn(scope, orderKey) || 'asc').toLowerCase()
                : String(table.getAttribute('data-nova-table-direction') || 'asc').toLowerCase();
              if (direction !== 'desc') direction = 'asc';

              rows.sort(function(a, b) {
                var cmp = __novaTableCompare(__novaTableCellText(a, column), __novaTableCellText(b, column));
                return direction === 'desc' ? -cmp : cmp;
              });

              if (rows.length > 0 && rows[0].parentNode) {
                var parent = rows[0].parentNode;
                for (i = 0; i < rows.length; i++) parent.appendChild(rows[i]);
              }

              var headers = table.querySelectorAll('[data-nova-header-cell]');
              for (i = 0; i < headers.length; i++) {
                var header = headers[i];
                if (header.closest && header.closest('[data-nova-table]') !== table) continue;
                var headerRow = header.parentNode;
                var index = -1;
                if (headerRow) {
                  var children = headerRow.children || [];
                  for (var c = 0; c < children.length; c++) {
                    if (children[c] === header) { index = c; break; }
                  }
                }
                if (index === column) header.setAttribute('aria-sort', direction === 'desc' ? 'descending' : 'ascending');
                else header.removeAttribute('aria-sort');
              }
            }
          }

          var pageKey = table.getAttribute('data-nova-table-page');
          if (!pageKey) return;
          var pageSizeKey = table.getAttribute('data-nova-table-page-size');
          var perPage = pageSizeKey ? parseInt(__novaResolveIn(scope, pageSizeKey), 10) : 10;
          if (isNaN(perPage) || perPage < 1) perPage = 10;
          var rawPage = parseInt(__novaResolveIn(scope, pageKey), 10);
          var page = isNaN(rawPage) ? 1 : rawPage;
          if (page < 1) page = 1;

          var matched = [];
          for (i = 0; i < rows.length; i++) {
            if (rows[i].hasAttribute('data-nova-match')) matched.push(rows[i]);
          }
          var totalPages = Math.max(1, Math.ceil(matched.length / perPage));
          if (page > totalPages) page = totalPages;
          if (String(page) !== String(__novaResolveIn(scope, pageKey)) && window.setNovaState) {
            window.setNovaState(pageKey, page, false, 'table page');
          }
          var start = (page - 1) * perPage;
          var end = start + perPage;
          for (i = 0; i < rows.length; i++) {
            var pos = matched.indexOf(rows[i]);
            if (pos >= start && pos < end) rows[i].removeAttribute('hidden');
            else if (pos >= 0) rows[i].setAttribute('hidden', '');
          }
        }

        // ------------------------------------------------------------------
        // Virtualization: a long loop keeps only a window of rows in the DOM
        // ------------------------------------------------------------------
        // A loop declared as for (row in rows, virtual: "44") renders the
        // rows around the viewport and replaces them as the container
        // scrolls. Two spacer rows preserve the scroll height, so the
        // scrollbar behaves as if the whole collection were present.
        function __novaVirtualConfig(loop) {
          var rawHeight = parseFloat(loop.getAttribute('data-nova-virtual') || '');
          if (isNaN(rawHeight) || rawHeight <= 0) return null;
          var rawOverscan = parseInt(loop.getAttribute('data-nova-virtual-overscan') || '3', 10);
          if (isNaN(rawOverscan) || rawOverscan < 0) rawOverscan = 3;
          return { itemHeight: rawHeight, overscan: rawOverscan };
        }

        function __novaVirtualCollection(loop, scope) {
          var collection = __novaResolveIn(scope, loop.getAttribute('data-nova-for') || '');
          if (typeof collection === 'number') {
            var count = collection;
            collection = [];
            for (var q = 0; q < count; q++) collection.push(q + 1);
          } else if (collection && !Array.isArray(collection) && typeof collection === 'object') {
            collection = Object.keys(collection).map(function(key) { return collection[key]; });
          }
          if (!Array.isArray(collection)) collection = [];
          return collection;
        }

        function __novaVirtualViewport(loop) {
          var node = loop.parentNode;
          while (node && node.nodeType === 1) {
            var style = window.getComputedStyle ? window.getComputedStyle(node) : null;
            var overflowY = style ? style.overflowY : '';
            if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && node.clientHeight > 0) {
              var rect = node.getBoundingClientRect ? node.getBoundingClientRect() : { top: 0 };
              return { node: node, top: rect.top || 0, height: node.clientHeight };
            }
            node = node.parentNode;
          }
          return {
            node: null,
            top: 0,
            height: window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 600
          };
        }

        function __novaVirtualItemHtml(state, index, item) {
          var itemScope = __novaScope(state.scope);
          itemScope[state.each] = item;
          itemScope[state.each + '_index'] = index;
          itemScope['index'] = index;
          var piece = __novaSubstituteIn(state.body, itemScope);
          if (!document.createElement) return piece;
          var holder = document.createElement(state.tableRows ? 'tbody' : 'div');
          holder.innerHTML = piece;
          __novaApplyRuntimeParts(holder, itemScope);
          __novaRefreshBindings(holder, itemScope);
          var descendants = holder.querySelectorAll('*');
          var urlAttrs = ['href', 'src', 'action', 'formaction', 'poster', 'data', 'background', 'cite', 'xlink:href', 'codebase'];
          for (var d = 0; d < descendants.length; d++) {
            for (var a = 0; a < urlAttrs.length; a++) {
              var attr = urlAttrs[a];
              if (descendants[d].hasAttribute && descendants[d].hasAttribute(attr)) {
                descendants[d].setAttribute(attr, __novaSafeAttrValue(attr, descendants[d].getAttribute(attr)));
              }
            }
          }
          return holder.innerHTML;
        }

        function __novaVirtualRange(loop, state) {
          var total = state.collection.length;
          var view = __novaVirtualViewport(loop);
          var rect = loop.getBoundingClientRect ? loop.getBoundingClientRect() : { top: 0 };
          var startPx = view.node ? (view.top - (rect.top || 0)) : -(rect.top || 0);
          if (!isFinite(startPx) || startPx < 0) startPx = 0;
          var endPx = startPx + view.height;
          var start = Math.floor(startPx / state.itemHeight) - state.overscan;
          var end = Math.ceil(endPx / state.itemHeight) + state.overscan;
          if (start < 0) start = 0;
          if (end > total) end = total;
          if (end < start) end = start;
          return { start: start, end: end };
        }

        function __novaVirtualBind(loop, state) {
          if (state.bound) return;
          state.bound = true;
          state.handler = function() {
            if (state.frame) return;
            var run = function() {
              state.frame = 0;
              __novaVirtualRender(loop, state.scope, false);
            };
            if (window.requestAnimationFrame) state.frame = window.requestAnimationFrame(run);
            else state.frame = window.setTimeout ? window.setTimeout(run, 16) : 0;
          };
          var view = __novaVirtualViewport(loop);
          state.container = view.node;
          if (view.node && view.node.addEventListener) {
            view.node.addEventListener('scroll', state.handler, { passive: true });
          } else if (window.addEventListener) {
            window.addEventListener('scroll', state.handler, { passive: true });
          }
          if (window.addEventListener) window.addEventListener('resize', state.handler);
        }

        function __novaVirtualRender(loop, scope, force) {
          var config = __novaVirtualConfig(loop);
          if (!config) return false;
          var body = loop.querySelector('template[data-nova-for-body]');
          if (!body) return false;
          var tableRows = loop.hasAttribute('data-nova-for-table-body');
          var content = tableRows ? loop : loop.querySelector('[data-nova-for-content]');
          if (!content) return false;

          var state = loop.__novaVirtualState;
          if (!state) {
            state = { range: null, bound: false, frame: 0 };
            loop.__novaVirtualState = state;
          }
          state.itemHeight = config.itemHeight;
          state.overscan = config.overscan;
          state.each = loop.getAttribute('data-nova-each') || 'item';
          state.tableRows = tableRows;
          state.scope = scope;
          state.body = body.innerHTML;
          state.collection = __novaVirtualCollection(loop, scope);

          var range = __novaVirtualRange(loop, state);
          if (
            !force &&
            state.range &&
            state.range.start === range.start &&
            state.range.end === range.end &&
            state.range.total === state.collection.length
          ) {
            __novaVirtualBind(loop, state);
            return true;
          }
          state.range = { start: range.start, end: range.end, total: state.collection.length };

          var html = '';
          for (var i = range.start; i < range.end; i++) {
            html += __novaVirtualItemHtml(state, i, state.collection[i]);
          }
          var top = range.start * state.itemHeight;
          var bottom = Math.max(0, (state.collection.length - range.end) * state.itemHeight);

          if (tableRows) {
            var columns = 1;
            var table = loop.closest ? loop.closest('[data-nova-table]') : null;
            if (table) {
              var header = table.querySelector('[data-nova-header-cell]');
              var headerRow = header ? header.parentNode : null;
              if (headerRow && headerRow.children) columns = headerRow.children.length || 1;
            }
            html =
              '<tr data-nova-virtual-spacer="top" aria-hidden="true"><td colspan="' + columns + '" style="height:' + top + 'px;padding:0;border:0;"></td></tr>' +
              html +
              '<tr data-nova-virtual-spacer="bottom" aria-hidden="true"><td colspan="' + columns + '" style="height:' + bottom + 'px;padding:0;border:0;"></td></tr>' +
              '<template data-nova-for-body>' + state.body + '</template>';
          } else {
            html =
              '<div data-nova-virtual-spacer="top" aria-hidden="true" style="height:' + top + 'px"></div>' +
              html +
              '<div data-nova-virtual-spacer="bottom" aria-hidden="true" style="height:' + bottom + 'px"></div>';
          }
          content.innerHTML = html;
          __novaVirtualBind(loop, state);
          return true;
        }

        window.__nova_virtual_render = __novaVirtualRender;

        document.addEventListener('click', function(event) {
          var target = event.target;
          var cell = target && target.closest ? target.closest('[data-nova-header-cell]') : null;
          if (!cell) return;
          var table = cell.closest('[data-nova-table]');
          if (!table) return;
          var sortKey = table.getAttribute('data-nova-table-sort');
          if (!sortKey) return;

          var row = cell.parentNode;
          var children = row ? row.children || [] : [];
          var column = -1;
          for (var i = 0; i < children.length; i++) {
            if (children[i] === cell) { column = i; break; }
          }
          if (column < 0) return;

          var orderKey = table.getAttribute('data-nova-table-order');
          var current = __novaResolve(sortKey);
          var direction = orderKey
            ? String(__novaResolve(orderKey) || 'asc').toLowerCase()
            : String(table.getAttribute('data-nova-table-direction') || 'asc').toLowerCase();
          var next = String(current) === String(column) && direction === 'asc' ? 'desc' : 'asc';

          table.setAttribute('data-nova-table-direction', next);
          if (orderKey) window.setNovaState(orderKey, next, false, 'table sort');
          window.setNovaState(sortKey, column, false, 'table sort');
        });

        function __novaRefreshBindings(root, scope) {
          var els = root.querySelectorAll('[data-nova-bind]');
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            if (el.closest && el.closest('[data-nova-for]')) continue;
            var bindingAttr = el.getAttribute('data-nova-bind') || '';
            var bindings = bindingAttr.split(',');
            for (var b = 0; b < bindings.length; b++) {
              var parts = bindings[b].trim().split(':');
              var prop = parts[0];
              if (prop === 'content' || prop === 'text') {
                var tmpl = el.getAttribute('data-nova-tmpl');
                if (tmpl) el.textContent = __novaSubstituteText(tmpl, scope);
              } else {
                var attrTmpl = el.getAttribute('data-nova-tmpl-' + prop);
                if (attrTmpl) el.setAttribute(prop, __novaSafeAttrValue(prop, __novaSubstituteText(attrTmpl, scope)));
              }
            }
          }
        }

        function __novaApplyRuntimeParts(root, scope) {
          root = root || document;
          scope = scope || __novaScope();

          // The conditions: show the branch whose condition holds.
          var nodes = root.querySelectorAll('[data-nova-if]');
          for (var i = 0; i < nodes.length; i++) {
            var node = nodes[i];
            var content = node.querySelector('[data-nova-if-content]');
            if (!content) continue;
            var holds = __novaEvalCondition(node.getAttribute('data-nova-if') || '', scope);
            var branch = holds ? 'then' : 'else';
            if (content.getAttribute('data-nova-branch') === branch) continue;
            var tpl = node.querySelector('template[data-nova-branch="' + branch + '"]');
            if (!tpl) continue;
            content.innerHTML = tpl.innerHTML;
            content.setAttribute('data-nova-branch', branch);
            __novaApplyRuntimeParts(content, scope);
            __novaRefreshBindings(content, scope);
          }

          // The repeats: one copy of the body per item.
          var loops = root.querySelectorAll('[data-nova-for]');
          for (var j = 0; j < loops.length; j++) {
            var loop = loops[j];
            if (loop.hasAttribute('data-nova-virtual')) {
              __novaVirtualRender(loop, scope, true);
              continue;
            }
            var tableRows = loop.hasAttribute('data-nova-for-table-body');
            var loopContent = loop.querySelector('[data-nova-for-content]');
            if (!loopContent && tableRows) loopContent = loop;
            var body = loop.querySelector('template[data-nova-for-body]');
            if (!loopContent || !body) continue;
            var bodyTemplate = body.innerHTML;
            var each = loop.getAttribute('data-nova-each') || 'item';
            var collection = __novaResolveIn(scope, loop.getAttribute('data-nova-for') || '');
            if (typeof collection === 'number') {
              var count = collection;
              collection = [];
              for (var q = 0; q < count; q++) collection.push(q + 1);
            } else if (collection && !Array.isArray(collection) && typeof collection === 'object') {
              collection = Object.keys(collection).map(function(key) { return collection[key]; });
            }
            if (!Array.isArray(collection)) collection = [];
            var html = '';
            for (var m = 0; m < collection.length; m++) {
              var itemScope = __novaScope(scope);
              itemScope[each] = collection[m];
              itemScope[each + '_index'] = m;
              itemScope['index'] = m;
              var piece = __novaSubstituteIn(body.innerHTML, itemScope);
              if (document.createElement) {
                var holder = document.createElement(tableRows ? 'tbody' : 'div');
                holder.innerHTML = piece;
                __novaApplyRuntimeParts(holder, itemScope);
                __novaRefreshBindings(holder, itemScope);
                var descendants = holder.querySelectorAll('*');
                var urlAttrs = ['href', 'src', 'action', 'formaction', 'poster', 'data', 'background', 'cite', 'xlink:href', 'codebase'];
                for (var d = 0; d < descendants.length; d++) {
                  for (var a = 0; a < urlAttrs.length; a++) {
                    var attr = urlAttrs[a];
                    if (descendants[d].hasAttribute && descendants[d].hasAttribute(attr)) {
                      descendants[d].setAttribute(attr, __novaSafeAttrValue(attr, descendants[d].getAttribute(attr)));
                    }
                  }
                }
                piece = holder.innerHTML;
              }
              html += piece;
            }
            loopContent.innerHTML = tableRows
              ? html + '<template data-nova-for-body>' + bodyTemplate + '</template>'
              : html;
          }

          // The tables follow the state too: the rows are already in the DOM,
          // so this reorders or hides them instead of rebuilding the table.
          var tables = root.querySelectorAll('[data-nova-table]');
          for (var t = 0; t < tables.length; t++) __novaTableApply(tables[t], scope);
        }

        // The evaluator and the applier are exposed: a test can drive them,
        // and an app can use the evaluator for its own conditions.
        window.__nova_eval = __novaEvalCondition;
        window.__nova_apply_parts = __novaApplyRuntimeParts;
        window.__nova_apply_table = __novaTableApply;

        // The error boundary: an unexpected error in the runtime must not
        // take the rest of the page with it. The data sources are isolated per
        // state already; this catches everything else.
        window.addEventListener('error', function(event) {
          try {
            window.dispatchEvent(new CustomEvent('nova:runtime-error', {
              detail: { message: event && event.message ? event.message : 'unknown error' },
              bubbles: true
            }));
          } catch (e) {}
        });
        window.addEventListener('unhandledrejection', function(event) {
          try {
            var reason = event && event.reason;
            window.dispatchEvent(new CustomEvent('nova:runtime-error', {
              detail: { message: reason && reason.message ? reason.message : String(reason || 'unknown rejection') },
              bubbles: true
            }));
          } catch (e) {}
        });

        // F-65: the client telemetry ring buffer. Every runtime event lands
        // here so dev tooling can read the recent history and an embedder can
        // hook the error names through window.__novaOnError.
        try {
          (function () {
            var subs = [];
            var buf = [];
            var seq = 0;
            var api = {
              max: 40,
              startedAt: Date.now(),
              events: buf,
              onEvent: function (fn) {
                try {
                  if (typeof fn === 'function') {
                    subs.push(fn);
                    return function () {
                      var i = subs.indexOf(fn);
                      if (i >= 0) subs.splice(i, 1);
                    };
                  }
                } catch (e) {}
                return function () {};
              }
            };
            window.__novaTelemetry = api;
            var push = function (name, detail) {
              try {
                var data = detail || {};
                var json = JSON.stringify(data);
                if (json.length > 2048) {
                  data = { truncated: true, preview: json.slice(0, 2048) };
                }
                var entry = { name: name, at: Date.now(), data: data, seq: ++seq };
                buf.push(entry);
                while (buf.length > api.max) buf.shift();
                if ((name === 'nova:runtime-error' || name === 'nova:stream-error') && typeof window.__novaOnError === 'function') {
                  try { window.__novaOnError(entry); } catch (e) {}
                }
                for (var i = 0; i < subs.length; i++) {
                  try { subs[i](entry); } catch (e) {}
                }
              } catch (e) {}
            };
            var names = [
              'nova:state-changed',
              'nova:form-result',
              'nova:runtime-error',
              'nova:action',
              'nova:invalidated',
              'nova:stream-error'
            ];
            for (var n = 0; n < names.length; n++) {
              (function (name) {
                window.addEventListener(name, function (ev) { push(name, ev && ev.detail); });
              })(names[n]);
            }
          })();
        } catch (e) {}

        window.setNovaState = function(key, val, skipPost, actionName) {
          const oldVal = window.__nova_state[key];
          window.__nova_state[key] = val;
          document.querySelectorAll('[data-nova-bind]').forEach(el => {
            const bindingAttr = el.getAttribute('data-nova-bind') || '';
            const bindings = bindingAttr.split(',');
            bindings.forEach(binding => {
              const [prop, stateKey] = binding.trim().split(':');
              if (stateKey === key || stateKey.indexOf(key + '.') === 0) {
                if (prop === 'content' || prop === 'text') {
                  const tmpl = el.getAttribute('data-nova-tmpl');
                  if (tmpl) {
                    let res = tmpl;
                    for (const k in window.__nova_state) {
                      res = __novaSubstitute(res);
                    }
                    el.textContent = res;
                  } else {
                    el.textContent = String(val);
                  }
                } else {
                  const tmpl = el.getAttribute('data-nova-tmpl-' + prop);
                  if (tmpl) {
                    let res = tmpl;
                    for (const k in window.__nova_state) {
                      res = __novaSubstitute(res);
                    }
                    el.setAttribute(prop, __novaSafeAttrValue(prop, res));
                  } else {
                    el.setAttribute(prop, __novaSafeAttrValue(prop, String(val)));
                  }
                }
              }
            });
          });
          window.dispatchEvent(new CustomEvent('nova:state-changed', { detail: { key, value: val, action: actionName || 'direct' } }));
          // The conditions and the repeats follow the state.
          try { __novaApplyRuntimeParts(); } catch (e) {}
          if (!skipPost) {
            try {
              if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                  type: 'nova:state_mutation',
                  key,
                  value: val,
                  oldValue: oldVal,
                  action: actionName || ('set ' + key),
                  allState: Object.assign({}, window.__nova_state),
                  timestamp: Date.now()
                }, '*');
                window.parent.postMessage({ type: 'nova:state_change', key, value: val, allState: window.__nova_state }, '*');
              }
            } catch {}
          }
        };

        window.addEventListener('message', (e) => {
          if (e.origin !== window.location.origin) return;
          // GAP-SEC-04: the preview only accepts messages from its parent.
          if (window.parent && e.source !== window.parent) return;
          if (!e.data) return;
          if (e.data.type === 'nova:set_state') {
            window.setNovaState(e.data.key, e.data.value, false, e.data.action || 'Studio Inspector');
          } else if (e.data.type === 'nova:time_travel') {
            const targetState = e.data.state || {};
            // Drop keys introduced after the snapshot so preview state matches it exactly.
            for (const k of Object.keys(window.__nova_state)) {
              if (!(k in targetState)) {
                delete window.__nova_state[k];
              }
            }
            for (const k in targetState) {
              window.setNovaState(k, targetState[k], true);
            }
          } else if (e.data.type === 'nova:get_state') {
            try {
              if (window.parent && window.parent !== window) {
                window.parent.postMessage({ type: 'nova:state_snapshot', allState: window.__nova_state }, '*');
              }
            } catch {}
          }
        });

        // Theme mode: light, dark, or system. The palette lives in CSS, so a
        // switch is an attribute change and never a rebuild.
        function __novaSetTheme(mode) {
          if (mode !== 'light' && mode !== 'dark' && mode !== 'system') return false;
          document.documentElement.setAttribute('data-nova-theme', mode);
          try { localStorage.setItem('nova:theme', mode); } catch (e) {}
          window.dispatchEvent(new CustomEvent('nova:theme-changed', {
            detail: { theme: mode },
            bubbles: true
          }));
          return true;
        }
        function __novaToggleTheme() {
          var current = document.documentElement.getAttribute('data-nova-theme') || 'dark';
          if (current === 'system') {
            var prefersDark = true;
            try {
              prefersDark = !window.matchMedia || window.matchMedia('(prefers-color-scheme: dark)').matches;
            } catch (e) {}
            current = prefersDark ? 'dark' : 'light';
          }
          return __novaSetTheme(current === 'dark' ? 'light' : 'dark');
        }
        window.setNovaTheme = __novaSetTheme;
        window.toggleNovaTheme = __novaToggleTheme;

        function evaluateAction(actionStr) {
          const trimmed = actionStr.trim();
          const opMatch = trimmed.match(/^([a-zA-Z0-9_]+)\s*(\+=|-=|\*=|\/=)\s*(-?[0-9.]+)$/);
          if (opMatch) {
            const key = opMatch[1];
            const op = opMatch[2];
            const num = parseFloat(opMatch[3]);
            const curr = typeof window.__nova_state[key] === 'number' ? window.__nova_state[key] : 0;
            let nextVal = curr;
            if (op === '+=') nextVal += num;
            else if (op === '-=') nextVal -= num;
            else if (op === '*=') nextVal *= num;
            else if (op === '/=') nextVal = num !== 0 ? nextVal / num : nextVal;
            window.setNovaState(key, nextVal, false, actionStr);
            return true;
          }
          const incMatch = trimmed.match(/^([a-zA-Z0-9_]+)(\+\+|--)$/);
          if (incMatch) {
            const key = incMatch[1];
            const curr = typeof window.__nova_state[key] === 'number' ? window.__nova_state[key] : 0;
            window.setNovaState(key, incMatch[2] === '++' ? curr + 1 : curr - 1, false, actionStr);
            return true;
          }
          const toggleMatch = trimmed.match(/^([a-zA-Z0-9_]+)\s*=\s*!\s*([a-zA-Z0-9_]+)$/);
          if (toggleMatch && toggleMatch[1] === toggleMatch[2]) {
            const key = toggleMatch[1];
            window.setNovaState(key, !window.__nova_state[key], false, actionStr);
            return true;
          }
          const assignMatch = trimmed.match(/^([a-zA-Z0-9_]+)\s*=\s*([a-zA-Z0-9_."'-]+)$/);
          if (assignMatch) {
            const key = assignMatch[1];
            let rawVal = assignMatch[2];
            let nextVal = rawVal;
            if (rawVal === 'true') nextVal = true;
            else if (rawVal === 'false') nextVal = false;
            else if (!isNaN(Number(rawVal))) nextVal = Number(rawVal);
            else if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
              nextVal = rawVal.slice(1, -1);
            }
            window.setNovaState(key, nextVal, false, actionStr);
            return true;
          }

          // Optimistic update: optimistic(done, true, "/api/todos/1")
          const optimisticMatch = trimmed.match(/^optimistic\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*(.+?)\s*,\s*["']([^"']+)["']\s*\)$/);
          if (optimisticMatch) {
            const key = optimisticMatch[1];
            const rawValue = optimisticMatch[2].trim();
            const url = optimisticMatch[3].trim();
            let value;
            let resolved = true;
            if ((rawValue.startsWith('"') && rawValue.endsWith('"')) || (rawValue.startsWith("'") && rawValue.endsWith("'"))) {
              value = rawValue.slice(1, -1);
            } else if (rawValue === 'true') {
              value = true;
            } else if (rawValue === 'false') {
              value = false;
            } else if (rawValue === 'null') {
              value = null;
            } else if (!isNaN(Number(rawValue)) && rawValue !== '') {
              value = Number(rawValue);
            } else if (/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(rawValue)) {
              const parts = rawValue.split('.');
              value = window.__nova_state[parts[0]];
              for (let i = 1; i < parts.length && value !== undefined && value !== null; i++) {
                value = value[parts[i]];
              }
              resolved = value !== undefined;
            } else {
              resolved = false;
            }
            if (resolved) return __novaOptimistic(key, value, url);
          }

          // Pagination: loadMore(rows) or loadMore(rows, "/api/rows?cursor={cursor}")
          const loadMoreMatch = trimmed.match(/^loadMore\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:,\s*["']([^"']+)["']\s*)?\)$/);
          if (loadMoreMatch) {
            return __novaLoadMore(loadMoreMatch[1], loadMoreMatch[2] || '');
          }

          // Theme: setTheme('light' | 'dark' | 'system') or toggleTheme()
          const setThemeMatch = trimmed.match(/^setTheme\(\s*["'](light|dark|system)["']\s*\)$/);
          if (setThemeMatch) return window.setNovaTheme(setThemeMatch[1]);
          if (/^toggleTheme\(\s*\)$/.test(trimmed)) return window.toggleNovaTheme();

          // Scene timelines (F-55 v3): playTimeline('name'), pauseTimeline,
          // stopTimeline - the scene viewer island listens for the event.
          const timelineMatch = trimmed.match(/^(playTimeline|pauseTimeline|stopTimeline)\(\s*["']([^"']+)["']\s*\)$/);
          if (timelineMatch) {
            window.dispatchEvent(new CustomEvent('nova:scene-timeline', { detail: { name: timelineMatch[2], cmd: timelineMatch[1].replace('Timeline', '').toLowerCase() } }));
            return true;
          }
          // Navigation: navigate('/route') or navigate("path")
          const navMatch = trimmed.match(/^navigate\(\s*["']([^"']+)["']\s*\)$/);
          if (navMatch) {
            const target = navMatch[1].trim();
            // Restrict navigation to relative paths or safe local origins
            if (target && !/^(javascript|data|vbscript):/i.test(target)) {
              try {
                window.location.href = target;
                return true;
              } catch (e) {
                console.error('[Nova Action] Navigation error:', e);
              }
            }
            return false;
          }

          // External URL opener: openUrl('https://...')
          const openMatch = trimmed.match(/^openUrl\(\s*["']([^"']+)["']\s*\)$/);
          if (openMatch) {
            const url = openMatch[1].trim();
            if (/^https?:\/\//i.test(url) || url.startsWith('/')) {
              try {
                window.open(url, '_blank', 'noopener,noreferrer');
                return true;
              } catch (e) {
                console.error('[Nova Action] openUrl error:', e);
              }
            }
            return false;
          }

          return false;
        }

        // Two-way form binding (GAP: forms/data integration).
        function __novaControlValue(el) {
          var type = (el.type || '').toString().toLowerCase();
          if (type === 'checkbox') return !!el.checked;
          if (type === 'number' || type === 'range') return el.value === '' ? '' : Number(el.value);
          return el.value;
        }
        function __novaSyncModel(el) {
          var key = el.getAttribute('data-nova-model');
          if (!key) return;
          var val = window.__nova_state[key];
          var type = (el.type || '').toString().toLowerCase();
          if (type === 'checkbox' || type === 'radio') {
            el.checked = !!val;
          } else {
            el.value = (val === undefined || val === null) ? '' : String(val);
          }
        }
        function __novaInitModels() {
          var els = document.querySelectorAll('[data-nova-model]');
          for (var i = 0; i < els.length; i++) {
            (function (el) {
              var key = el.getAttribute('data-nova-model');
              if (!key) return;
              // Only seed from state when the key exists; otherwise keep the authored value.
              if (Object.prototype.hasOwnProperty.call(window.__nova_state, key)) {
                __novaSyncModel(el);
              }
              var type = (el.type || '').toString().toLowerCase();
              var evt = (el.tagName === 'SELECT' || type === 'checkbox' || type === 'radio') ? 'change' : 'input';
              el.addEventListener(evt, function () {
                window.setNovaState(key, __novaControlValue(el), false, 'input ' + key);
              });
            })(els[i]);
          }
        }
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', __novaInitModels);
        } else {
          try { __novaInitModels(); } catch (e) {}
        }
        document.addEventListener('input', __novaValidateEvent);
        document.addEventListener('change', __novaValidateEvent);
        // The data sources are fetched last: the runtime has to exist before
        // the first one publishes its state.
        (function() {
          var loads = Object.assign({}, ${safeJsonForScript(initialStoreLoads(options.stores))}, ${safeJsonForScript(options.loads || {})});
          for (var key in loads) {
            window.__nova_state[key] = window.__nova_load(loads[key], key);
          }
        })();
        // The conditions and the repeats are applied once the page is there.
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', function () {
            try { __novaApplyRuntimeParts(); } catch (e) {}
            try { __novaConnectStreams(); } catch (e) {}
          });
        } else {
          try { __novaApplyRuntimeParts(); } catch (e) {}
          try { __novaConnectStreams(); } catch (e) {}
        }
        window.addEventListener('nova:state-changed', function (e) {
          var detail = e && e.detail ? e.detail : {};
          if (typeof detail.action === 'string' && detail.action.indexOf('input ') === 0) return;
          var key = detail.key;
          if (!key) return;
          var els = document.querySelectorAll('[data-nova-model]');
          for (var i = 0; i < els.length; i++) {
            if (els[i].getAttribute('data-nova-model') === key) __novaSyncModel(els[i]);
          }
        });

        window.__nova_eval_action = evaluateAction;
        window.__nova_validate_form = __novaValidateForm;
        window.__nova_clone = __novaClone;
        window.__nova_queue_write = __novaQueueWrite;
        window.__nova_is_offline = __novaIsOffline;
      })();
    </script>"##;

pub const ACTION_DISPATCHER_SCRIPT: &str = r##"
    <script id="__nova_actions">
      // Nova Declarative Action Dispatcher (Safe event model without inline scripts)
      document.addEventListener('click', (event) => {
        const target = event.target ? event.target.closest('[data-nova-action]') : null;
        if (target) {
          const actionId = target.getAttribute('data-nova-action');
          if (actionId) {
            if (window.__nova_eval_action) {
              window.__nova_eval_action(actionId);
            }
            window.dispatchEvent(new CustomEvent('nova:action', {
              detail: { action: actionId, elementId: target.id || null, originalEvent: event },
              bubbles: true
            }));
          }
        }
      });

      // Declarative form submission: onSubmit -> data-nova-submit
      document.addEventListener('submit', (event) => {
        const form = event.target ? event.target.closest('[data-nova-submit]') : null;
        const apiForm = event.target ? event.target.closest('form[action]') : null;
        if (!form && !apiForm) return;
        event.preventDefault();

        const target = form || apiForm;
        const validation = window.__nova_validate_form
          ? window.__nova_validate_form(target)
          : { valid: true, errors: {}, invalid: [], firstInvalid: null };
        if (!validation.valid) {
          if (typeof target.reportValidity === 'function') {
            try { target.reportValidity(); } catch (e) {}
          }
          if (validation.firstInvalid && typeof validation.firstInvalid.focus === 'function') {
            try { validation.firstInvalid.focus(); } catch (e) {}
          }
          window.dispatchEvent(new CustomEvent('nova:form-invalid', {
            detail: {
              errors: validation.errors,
              fields: validation.invalid,
              elementId: target.id || null,
              originalEvent: event,
              form: target
            },
            bubbles: true
          }));
          return;
        }
        window.dispatchEvent(new CustomEvent('nova:form-valid', {
          detail: { elementId: target.id || null, originalEvent: event, form: target },
          bubbles: true
        }));

        if (form) {
          const actionId = form.getAttribute('data-nova-submit');
          if (actionId && window.__nova_eval_action) {
            window.__nova_eval_action(actionId);
          }
          window.dispatchEvent(new CustomEvent('nova:action', {
            detail: { action: actionId, elementId: form.id || null, originalEvent: event, form: form },
            bubbles: true
          }));
        }

        // A form with an action posts its fields as JSON to that URL, and the
        // response lands in the state named by the 'result' attribute.
        const url = target && target.getAttribute('action') ? target.getAttribute('action') : '';
        if (!url) return;
        const isRemote = url.indexOf('http://') === 0 || url.indexOf('https://') === 0 || url.charAt(0) === '/';
        if (!isRemote) return;

        const resultKey = target.getAttribute('result') || '';
        const optimisticKey = target.getAttribute('data-nova-optimistic') || '';
        const method = (target.getAttribute('method') || 'post').toLowerCase() === 'get' ? 'GET' : 'POST';
        const payload = {};
        const fields = target.querySelectorAll('input, textarea, select');
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i];
          const name = field.getAttribute('name');
          if (!name) continue;
          payload[name] = field.type === 'checkbox' ? field.checked : field.value;
        }

        // The write lands in state before the request leaves. A list state
        // gets the new record appended; every other state gets the payload.
        let previousOptimistic;
        let optimisticValue;
        if (optimisticKey) {
          const clone = window.__nova_clone || function(value) {
            try { return JSON.parse(JSON.stringify(value)); } catch (e) { return value; }
          };
          previousOptimistic = clone(window.__nova_state[optimisticKey]);
          optimisticValue = Array.isArray(previousOptimistic)
            ? previousOptimistic.concat([payload])
            : payload;
          window.setNovaState(optimisticKey, optimisticValue, false, 'form optimistic ' + url);
        }
        const rollback = function(err) {
          if (!optimisticKey) return;
          window.setNovaState(optimisticKey, previousOptimistic, false, 'form rollback ' + url);
          window.dispatchEvent(new CustomEvent('nova:optimistic-rollback', {
            detail: {
              key: optimisticKey,
              value: previousOptimistic,
              optimistic: optimisticValue,
              url: url,
              error: err && err.message ? err.message : String(err),
              form: target
            },
            bubbles: true
          }));
        };

        const formBody = method === 'GET' ? undefined : JSON.stringify(payload);
        if (method !== 'GET' && window.__nova_queue_write && window.__nova_is_offline && window.__nova_is_offline()) {
          // The browser is offline: the write waits in the queue.
          window.__nova_queue_write(url, formBody, method);
          window.dispatchEvent(new CustomEvent('nova:form-result', {
            detail: { ok: false, queued: true, url: url, result: resultKey, optimistic: optimisticKey || null },
            bubbles: true
          }));
          return;
        }
        fetch(url, {
          method: method,
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: formBody
        })
          .then(function(res) {
            // A rejected fetch is the network; a rejected json() is a bad body.
            return res.json().then(
              function(data) { return { ok: res.ok, status: res.status, data: data }; },
              function(err) { err.network = false; throw err; }
            );
          }, function(err) { err.network = true; throw err; })
          .then(function(res) {
            // F-33: an expired session is a distinct refusal — the auth
            // runtime turns it into an event and possibly a login redirect.
            if (window.__novaHandleAuth) window.__novaHandleAuth(res.status, url);
            const refused = !res.ok || (res.data && typeof res.data === 'object' && res.data.ok === false);
            if (refused) {
              rollback(new Error((res.data && res.data.error) || ('The form request to ' + url + ' was refused.')));
              if (resultKey && resultKey !== optimisticKey) {
                window.setNovaState(resultKey, res.data, false, 'form ' + url);
              }
              window.dispatchEvent(new CustomEvent('nova:form-result', {
                detail: { ok: false, data: res.data, url: url, result: resultKey, optimistic: optimisticKey || null },
                bubbles: true
              }));
              return;
            }
            if (resultKey) window.setNovaState(resultKey, res.data, false, 'form ' + url);
            if (optimisticKey) {
              window.dispatchEvent(new CustomEvent('nova:optimistic-commit', {
                detail: { key: optimisticKey, value: optimisticValue, previous: previousOptimistic, url: url, data: res.data, form: target },
                bubbles: true
              }));
            }
            window.dispatchEvent(new CustomEvent('nova:form-result', {
              detail: { ok: true, data: res.data, url: url, result: resultKey, optimistic: optimisticKey || null },
              bubbles: true
            }));
          })
          .catch(function(err) {
            // The network is down: the write is queued, not lost.
            if (err && err.network === true && window.__nova_queue_write && method !== 'GET') {
              window.__nova_queue_write(url, formBody, method);
              window.dispatchEvent(new CustomEvent('nova:form-result', {
                detail: { ok: false, queued: true, url: url, result: resultKey, optimistic: optimisticKey || null },
                bubbles: true
              }));
              return;
            }
            rollback(err);
            if (resultKey && resultKey !== optimisticKey) {
              window.setNovaState(resultKey, { error: err && err.message ? err.message : String(err) }, false, 'form ' + url);
            }
            window.dispatchEvent(new CustomEvent('nova:form-result', {
              detail: {
                ok: false,
                error: err && err.message ? err.message : String(err),
                url: url,
                result: resultKey,
                optimistic: optimisticKey || null
              },
              bubbles: true
            }));
          });
      });
    </script>"##;

pub const FLAG_RUNTIME_SCRIPT: &str = r##"
<script id="__nova_flags_runtime">
  (function () {
    function envVars() {
      try {
        var env = window.__NOVA_ENV__;
        return env && env.vars && typeof env.vars === 'object' ? env.vars : {};
      } catch (e) { return {}; }
    }
    window.getFlag = function (name, fallback) {
      if (typeof name !== 'string') return fallback;
      var vars = envVars();
      var value = Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined;
      return value === undefined ? fallback : value;
    };
    // A flag is "on" by the deploy convention: 'true', '1' or 'on' (any case).
    window.isFlagOn = function (name) {
      var value = window.getFlag(name);
      return typeof value === 'string' && ['true', '1', 'on'].includes(value.toLowerCase());
    };
    window.__novaFlags = function () {
      var vars = envVars();
      var out = {};
      for (var key in vars) out[key] = vars[key];
      return out;
    };
  })();
</script>"##;

pub const ANALYTICS_RUNTIME_SCRIPT: &str = r##"
<script id="__nova_analytics_runtime">
  (function () {
    var KEY = 'nova_analytics:consent';
    function consent() {
      try {
        var value = window.localStorage.getItem(KEY);
        return value === 'granted' || value === 'denied' ? value : 'unknown';
      } catch (e) { return 'unknown'; }
    }
    function redact(value) {
      if (typeof value === 'string') {
        return value
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted]')
          .replace(/\b(?:\d[ -]?){13,19}\b/g, '[redacted]')
          .replace(/\+?\d[\d ().-]{5,}\d/g, function (m) { return (m.match(/\d/g) || []).length >= 7 ? '[redacted]' : m; })
          .replace(/(?:\d{1,3}\.){3}\d{1,3}/g, '[redacted]');
      }
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === 'object') {
        var out = {};
        for (var key in value) out[key] = redact(value[key]);
        return out;
      }
      return value;
    }
    var pending = [];
    var flushing = false;
    function post(events) {
      try {
        var xhr = new window.XMLHttpRequest();
        xhr.open('POST', '/__nova_api/analytics', true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send(JSON.stringify({ events: events }));
      } catch (e) {}
    }
    function flush() {
      if (flushing || !pending.length) return;
      flushing = true;
      var batch = pending.splice(0, 10);
      post(batch);
      flushing = false;
    }
    function record(name, data) {
      if (consent() !== 'granted') return false;
      pending.push({ name: name, at: Date.now(), route: window.location.pathname, data: redact(data || {}) });
      if (pending.length >= 10) flush();
      return true;
    }
    window.novaGetAnalyticsConsent = consent;
    window.novaSetAnalyticsConsent = function (state) {
      if (state !== 'granted' && state !== 'denied' && state !== 'unknown') return consent();
      try { window.localStorage.setItem(KEY, state); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent('nova:consent-changed', { detail: { consent: state } })); } catch (e) {}
      if (state === 'granted') {
        record('nova-pageview');
        flush();
      } else {
        pending = [];
      }
      return state;
    };
    window.novaTrack = function (name, data) {
      if (typeof name !== 'string' || name.length > 128) return false;
      return record('nova-track', { event: name, data: data || {} });
    };
    window.addEventListener('beforeunload', flush);
    if (consent() === 'granted') {
      record('nova-pageview');
      flush();
    }
  })();
</script>"##;

pub const REPLAY_RUNTIME_SCRIPT: &str = r##"
<script id="__nova_replay_runtime">
  (function () {
    var KEY = 'nova_replay:consent';
    function consent() {
      try {
        var value = window.localStorage.getItem(KEY);
        return value === 'granted' || value === 'denied' ? value : 'unknown';
      } catch (e) { return 'unknown'; }
    }
    var cfg = window.__NOVA_REPLAY__;
    if (!cfg || cfg.enabled !== true || !window.localStorage) return;
    var sid = null;
    function newSid() {
      try { return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
      catch (e) { return 'r0'; }
    }
    /** A CSS-ish path of the clicked element: tag#id.class > tag#id.class, depth-capped. */
    function pathOf(el) {
      var parts = [];
      var node = el;
      var depth = 0;
      while (node && node.nodeType === 1 && depth < 5) {
        var part = String(node.tagName || '').toLowerCase();
        try {
          if (node.id) part += '#' + String(node.id).slice(0, 24);
          else if (node.classList && node.classList.length) part += '.' + String(node.classList[0]).slice(0, 24);
        } catch (e) {}
        parts.unshift(part);
        node = node.parentElement;
        depth++;
      }
      return parts.join(' > ');
    }
    /** Text is echoed only as masked bullets - never the words themselves. */
    function maskText(value) {
      var text = String(value == null ? '' : value);
      var shape = text.replace(/\S/g, '•');
      return shape.slice(0, 24);
    }
    var pending = [];
    var busy = false;
    function post(session, events) {
      try {
        var xhr = new window.XMLHttpRequest();
        xhr.open('POST', '/__nova_api/replay', true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send(JSON.stringify({
          session: { id: session.id, startedAt: session.startedAt, end: session.end },
          events: events
        }));
      } catch (e) {}
    }
    function flush() {
      if (busy || !pending.length) return;
      busy = true;
      var batch = pending.splice(0, 10);
      post(session, batch);
      busy = false;
    }
    var session = null;
    function startSession() {
      session = { id: newSid(), startedAt: Date.now() };
      push('replay-start', { href: maskText(window.location.pathname + window.location.search) });
      flush();
    }
    function push(name, data) {
      if (!session || consent() !== 'granted' || pending.length > 400) return;
      pending.push({ name: name, at: Date.now(), href: window.location.pathname, data: data || {} });
      if (pending.length >= 10) flush();
    }
    window.novaGetReplayConsent = consent;
    window.novaSetReplayConsent = function (state) {
      if (!(state === 'granted' || state === 'denied' || state === 'unknown')) return consent();
      try { window.localStorage.setItem(KEY, state); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent('nova:replay-consent-changed', { detail: { consent: state } })); } catch (e) {}
      if (state === 'granted' && !session) {
        startSession();
      } else if (state !== 'granted') {
        pending = [];
        session = null;
      }
      return state;
    };
    document.addEventListener('click', function (event) {
      var target = event.target;
      if (!target || !target.nodeType) return;
      var data = { target: pathOf(target) };
      if (target.closest && target.closest('a[href]')) {
        try { data.href = String(target.closest('a[href]').getAttribute('href') || '').slice(0, 128); } catch (e) {}
      }
      try { data.text = maskText(target.textContent); } catch (e) {}
      push('replay-click', data);
    }, true);
    document.addEventListener('change', function (event) {
      var target = event.target;
      if (!target || target.type === 'password' || !target.name && !target.id) return;
      var value = String(target.value == null ? '' : target.value);
      push('replay-input', {
        field: String(target.name || target.id).slice(0, 64),
        // Passwords: nothing at all. Others: the shape of the value.
        value: target.type === 'password' ? '[omitted]' : maskText(value),
      });
    }, true);
    window.addEventListener('error', function (event) {
      push('replay-error', { message: String((event && event.message) || 'unknown error').slice(0, 200) });
    });
    window.addEventListener('popstate', function () {
      push('replay-nav', { href: maskText(window.location.pathname + window.location.search) });
    });
    if (consent() === 'granted') startSession();
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
  })();
</script>"##;

pub const AUTH_RUNTIME_SCRIPT: &str = r##"
<script id="__nova_auth_runtime">
  (function () {
    function intendedUrl() {
      try {
        return window.location.pathname + window.location.search + window.location.hash;
      } catch (e) { return '/'; }
    }
    function authConfig() {
      try {
        var cfg = window.__NOVA_AUTH__;
        return cfg && typeof cfg === 'object' ? cfg : null;
      } catch (e) { return null; }
    }
    function isOnLogin() {
      var cfg = authConfig();
      if (!cfg || typeof cfg.login !== 'string' || !cfg.login) return false;
      var loginPath = String(cfg.login).split('?')[0].split('#')[0];
      try { return window.location.pathname === loginPath; } catch (e) { return false; }
    }
    function safeReturn(value) {
      if (typeof value !== 'string') return null;
      // The return address is a local path only: an external value would
      // hand the login redirect to an attacker (open redirect).
      if (value.charAt(0) !== '/' || value.charAt(1) === '/') return null;
      if (value.indexOf('\\') !== -1) return null;
      if (value.indexOf('\\x') !== -1) return null;
      return value;
    }
    window.__novaIntendedUrl = intendedUrl;
    window.__novaHandleAuth = function (status, url) {
      status = status | 0;
      if (status !== 401 && status !== 403 && status !== 419) return false;
      try {
        window.dispatchEvent(new CustomEvent('nova:auth-expired', {
          detail: { status: status, url: url || null, returnTo: intendedUrl() }
        }));
      } catch (e) {}
      var cfg = authConfig();
      if (!cfg || typeof cfg.login !== 'string' || !cfg.login || isOnLogin()) return true;
      try {
        window.location.assign(cfg.login + '?return=' + encodeURIComponent(intendedUrl()));
      } catch (e) {}
      return true;
    };
    window.novaReturnTo = function (fallback) {
      var ret = null;
      try {
        var search = window.location.search || '';
        var found = search.match(/[?&]return=([^&]*)/);
        ret = found ? safeReturn(decodeURIComponent(found[1])) : null;
      } catch (e) { ret = null; }
      if (!ret && typeof fallback === 'string') ret = safeReturn(fallback);
      if (!ret) return null;
      try { window.location.assign(ret); } catch (e) {}
      return ret;
    };
  })();
</script>"##;

pub const NOVA_VALIDATE_FN_SOURCE: &str = r##"function validateNovaValue(a,d,m,o){const t=(i,n,s)=>{if(n==null)return;if(n.$ref!==void 0){const f=n.$ref.startsWith("#/schemas/")?n.$ref.slice(10):"",e=o===void 0?void 0:o[f];return e===void 0?void 0:t(i,e,s)}const u=s===""?"the response":s;if(n.enum!==void 0&&Array.isArray(n.enum)&&!n.enum.some(e=>e===i)){const e=n.enum.map(l=>JSON.stringify(l)).join(", ");return u+" is "+JSON.stringify(i)+", which is not one of "+e}const r=n.type===void 0?[]:Array.isArray(n.type)?n.type:[n.type];if(r.length>0){let f=!1;for(const e of r)(e==="string"&&typeof i=="string"||e==="number"&&typeof i=="number"||e==="integer"&&typeof i=="number"&&Number.isInteger(i)||e==="boolean"&&typeof i=="boolean"||e==="null"&&i===null||e==="object"&&typeof i=="object"&&i!==null&&!Array.isArray(i)||e==="array"&&Array.isArray(i))&&(f=!0);if(!f){let e="null";return i!==null&&(Array.isArray(i)?e="array":typeof i=="number"?e="number":e=typeof i),u+" is "+e+", but the contract says "+r.join(" or ")}}if(Array.isArray(i)){if(n.items!==void 0)for(let f=0;f<i.length;f++){const e=t(i[f],n.items,s+"["+f+"]");if(e!==void 0)return e}return}if(i!==null&&typeof i=="object"){const f=i;for(const e of n.required??[])if(f[e]===void 0)return(s===""?e:s+"."+e)+" is missing";for(const[e,l]of Object.entries(n.properties??{})){if(f[e]===void 0)continue;const y=t(f[e],l,s===""?e:s+"."+e);if(y!==void 0)return y}}};return t(a,d,m)}
"##;

pub const STUDIO_SHELL_TEMPLATE: &str = r##"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Nova Studio - APPHTML</title>
  <script id="__nova_cap_fetch">
    // F-31: prove to the dev server that mutating calls come from the Studio.
    // The token is injected by the server only into this page; another origin
    // cannot read it, so its drive-by copies of these calls fail with 401.
    (function () {
      var cap = window.__NOVA_CAPABILITY__;
      if (!cap || typeof window.fetch !== 'function') return;
      var orig = window.fetch;
      window.fetch = function (input, init) {
        try {
          var url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/__nova_api/') !== -1) {
            if (!init) init = { method: 'GET' };
            var existing = init.headers;
            if (!existing) {
              init.headers = { 'x-nova-capability': cap };
            } else if (typeof Headers !== 'undefined' && existing instanceof Headers) {
              try { existing.set('x-nova-capability', cap); } catch (e) {}
            } else if (Array.isArray(existing)) {
              var found = false;
              for (var i = 0; i < existing.length; i++) {
                if (existing[i][0] === 'x-nova-capability') { existing[i][1] = cap; found = true; }
              }
              if (!found) existing.push(['x-nova-capability', cap]);
            } else {
              init.headers = Object.assign({}, existing, { 'x-nova-capability': cap });
            }
          }
        } catch (e) {}
        return orig.apply(this, arguments);
      };
    })();
  </script>
  <style>
    :root {
      color-scheme: dark;
      --bg-base: #1e1e1e;
      --bg-panel: #252526;
      --bg-card: #2d2d2d;
      --bg-hover: #37373d;
      --border: #333333;
      --text-main: #cccccc;
      --text-muted: #858585;
      --accent: #0078d4;
      --accent-hover: #0284c7;
      --danger: #f14c4c;
      --success: #73c991;
      --warning: #cca700;
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
      --font-mono: "Cascadia Code", "Cascadia Mono", Consolas, "Courier New", monospace;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    /* VS Code Dark Scrollbars (No native scrollbar-color to prevent Windows opaque white glitch) */
    ::-webkit-scrollbar {
      width: 10px;
      height: 10px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: rgba(121, 121, 121, 0.4);
      border-radius: 5px;
      border: 2px solid transparent;
      background-clip: padding-box;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: rgba(100, 100, 100, 0.7);
      background-clip: padding-box;
    }
    ::-webkit-scrollbar-thumb:active {
      background: rgba(191, 191, 191, 0.4);
      background-clip: padding-box;
    }
    ::-webkit-scrollbar-corner {
      background: transparent;
    }
    ::-webkit-scrollbar-button {
      display: none;
      width: 0;
      height: 0;
    }
    body {
      color-scheme: dark;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      scrollbar-width: thin;
      scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
    }
    /* Modern VS Code dark scrollbars */
    ::-webkit-scrollbar {
      width: 10px;
      height: 10px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.16);
      border-radius: 5px;
      border: 2px solid transparent;
      background-clip: padding-box;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: rgba(255, 255, 255, 0.32);
      background-clip: padding-box;
    }
    ::-webkit-scrollbar-thumb:active {
      background: rgba(255, 255, 255, 0.48);
      background-clip: padding-box;
    }
    ::-webkit-scrollbar-corner {
      background: transparent;
    }
    ::-webkit-scrollbar-button {
      display: none;
      width: 0;
      height: 0;
    }
    body {
      font-family: var(--font-sans);
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
      text-rendering: optimizeLegibility;
      background: var(--bg-base);
      color: var(--text-main);
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      font-size: 13px;
    }
    code, pre, .file-pill, .mem-badge, .editor-gutter, .editor-textarea, .editor-highlight, .dim-input, .viewport-spec-badge, .overflow-badge, .editor-tab-pill, .state-key-name, .action-preset-btn, .range-val-badge, .route-pill {
      font-family: var(--font-mono) !important;
    }
    header {
      height: 48px;
      background: var(--bg-panel);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      gap: 16px;
      z-index: 10;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 14px;
      letter-spacing: -0.02em;
    }
    .brand-badge {
      background: var(--accent);
      color: #fff;
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 11px;
    }
    .file-pill {
      background: var(--bg-card);
      border: 1px solid var(--border);
      padding: 3px 10px;
      border-radius: 12px;
      color: var(--text-muted);
      font-size: 11px;
      font-family: monospace;
    }
    .toolbar-group {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn {
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text-main);
      padding: 5px 12px;
      border-radius: 6px;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.15s ease;
    }
    .btn:hover:not(:disabled) {
      background: var(--bg-hover);
      border-color: #475569;
    }
    .btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
    }
    .mem-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 6px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      font-size: 11px;
      font-family: monospace;
    }
    .mem-indicator {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--success);
    }
    .workspace {
      display: flex;
      flex: 1;
      height: calc(100vh - 84px);
      overflow: hidden;
    }
    /* VS Code-style top menu bar */
    .menubar {
      height: 36px;
      background: #181818;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      padding: 0 8px;
      gap: 4px;
      z-index: 20;
    }
    .nova-logo {
      color: #3b82f6;
      font-size: 16px;
      font-weight: 800;
      padding: 0 6px 0 4px;
      user-select: none;
    }
    .menus {
      display: flex;
      align-items: center;
    }
    .menu {
      position: relative;
    }
    .menu-btn {
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 12.5px;
      padding: 5px 9px;
      cursor: pointer;
      border-radius: 4px;
      font-family: inherit;
    }
    .menu-btn:hover, .menu.open .menu-btn {
      background: var(--bg-hover);
      color: #ffffff;
    }
    .menu-dropdown {
      display: none;
      position: absolute;
      top: 30px;
      left: 0;
      min-width: 230px;
      background: #1f1f1f;
      border: 1px solid #454545;
      border-radius: 6px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.55);
      padding: 5px;
      z-index: 100;
    }
    .menu.open .menu-dropdown { display: block; }
    .menu-item {
      display: flex;
      justify-content: space-between;
      gap: 20px;
      width: 100%;
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 12.5px;
      padding: 5px 10px;
      cursor: pointer;
      text-align: left;
      border-radius: 4px;
      font-family: inherit;
    }
    .menu-item:hover { background: #04395e; color: #ffffff; }
    .menu-item[disabled] { opacity: 0.4; cursor: default; }
    .menu-item[disabled]:hover { background: transparent; color: #cccccc; }
    .menu-item .key { color: #8b8b8b; font-size: 11px; }
    .menu-sep { height: 1px; background: #454545; margin: 5px 8px; }
    .nav-arrows {
      display: flex;
      align-items: center;
      gap: 2px;
      margin-left: 10px;
    }
    .nav-arrow {
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 14px;
      padding: 4px 7px;
      cursor: pointer;
      border-radius: 4px;
    }
    .nav-arrow:disabled { opacity: 0.3; cursor: default; }
    .nav-arrow:hover:not(:disabled) { background: var(--bg-hover); }
    .menubar-search {
      flex: 1;
      max-width: 480px;
      margin: 0 auto;
      display: flex;
      justify-content: center;
    }
    .menubar-search input {
      width: 100%;
      background: #2a2a2a;
      border: 1px solid #454545;
      color: #cccccc;
      border-radius: 6px;
      padding: 4px 12px;
      font-size: 12px;
      outline: none;
      font-family: inherit;
    }
    .menubar-search input:focus { border-color: #3b82f6; }
    .menubar-right {
      display: flex;
      align-items: center;
      gap: 2px;
      margin-left: auto;
    }
    .layout-toggle {
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 14px;
      padding: 4px 8px;
      cursor: pointer;
      border-radius: 4px;
      line-height: 1;
    }
    .layout-toggle:hover { background: var(--bg-hover); }
    .layout-toggle.active { background: #04395e; color: #ffffff; }
    .menu-item .key.arrow { font-size: 10px; }
    .menu-item .check { color: #ffffff; font-size: 11px; width: 14px; display: inline-block; }
    .menu-item .check:empty { display: none; }
    .submenu {
      display: none;
      position: absolute;
      left: 100%;
      top: -5px;
      min-width: 210px;
      background: #1f1f1f;
      border: 1px solid #454545;
      border-radius: 6px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.55);
      padding: 5px;
      z-index: 110;
    }
    .menu-item.has-sub { position: relative; }
    .menu-item.has-sub:hover > .submenu { display: block; }
    .command-palette {
      display: none;
      position: fixed;
      top: 36px;
      left: 50%;
      transform: translateX(-50%);
      width: 560px;
      max-width: 90vw;
      background: #1f1f1f;
      border: 1px solid #454545;
      border-radius: 8px;
      box-shadow: 0 12px 40px rgba(0,0,0,0.6);
      z-index: 300;
      overflow: hidden;
    }
    .command-palette.open { display: block; }
    .command-palette input {
      width: 100%;
      box-sizing: border-box;
      background: #2a2a2a;
      border: 1px solid #3b82f6;
      color: #cccccc;
      padding: 8px 12px;
      font-size: 13px;
      outline: none;
      font-family: inherit;
    }
    .command-palette-list { max-height: 340px; overflow-y: auto; overflow-x: hidden; padding: 4px; }
    .command-row {
      display: flex;
      justify-content: space-between;
      gap: 16px;
      width: 100%;
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 12.5px;
      padding: 6px 10px;
      cursor: pointer;
      text-align: left;
      border-radius: 4px;
      font-family: inherit;
    }
    .command-row:hover, .command-row.selected { background: #04395e; color: #ffffff; }
    .command-row .key { color: #8b8b8b; font-size: 11px; }
    .studio-modal-backdrop {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,0.45);
      z-index: 400;
      align-items: center;
      justify-content: center;
    }
    .studio-modal-backdrop.open { display: flex; }
    .studio-modal {
      width: 520px;
      max-width: 92vw;
      max-height: 80vh;
      background: #1f1f1f;
      border: 1px solid #454545;
      border-radius: 8px;
      box-shadow: 0 12px 40px rgba(0,0,0,0.6); padding: 16px 18px; overflow-y: auto; overflow-x: hidden;
      color: #cccccc;
      font-size: 12.5px;
    }
    .studio-modal h3 { margin: 0 0 10px; color: #ffffff; font-size: 14px; }
    .studio-modal label { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 8px 0; }
    .studio-modal input[type="number"], .studio-modal select, .studio-modal input[type="text"] {
      background: #2a2a2a; border: 1px solid #454545; color: #cccccc;
      border-radius: 4px; padding: 3px 8px; font-size: 12px;
    }
    .studio-modal input[type="text"] { width: 320px; max-width: 60vw; font-family: ui-monospace, Menlo, Monaco, Consolas, monospace; }
    .studio-modal input[type="text"]:focus { border-color: #3b82f6; outline: none; }
    .studio-modal .modal-status { margin-top: 8px; color: #8b8b8b; font-size: 11.5px; min-height: 15px; }
    .studio-modal .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
    .findinfiles-row {
      display: block; width: 100%; text-align: left; background: transparent; border: none;
      color: #cccccc; font-size: 12px; font-family: monospace; padding: 4px 8px;
      cursor: pointer; border-radius: 4px;
    }
    .findinfiles-row:hover { background: #04395e; color: #ffffff; }
    /* Activity bar (the far-left icon rail) */
    .activitybar {
      width: 44px;
      background: #181818;
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      align-items: center;
      padding-top: 6px;
      gap: 2px;
    }
    .activity-btn {
      width: 40px;
      height: 40px;
      background: transparent;
      border: none;
      color: #858585;
      font-size: 17px;
      cursor: pointer;
      border-radius: 6px;
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .activity-btn:hover { color: #ffffff; }
    .activity-btn.active { color: #ffffff; }
    .activity-btn.active::before {
      content: "";
      position: absolute;
      left: -2px;
      top: 8px;
      bottom: 8px;
      width: 2px;
      background: #3b82f6;
    }
    .activitybar-divider {
      width: 24px;
      height: 1px;
      background: var(--border);
      margin: 6px 0;
      flex-shrink: 0;
    }
    /* File explorer tree */
    .explorer-section { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
    .file-tree { flex: 1; overflow-y: auto; overflow-x: hidden; padding: 4px 0; }
    .file-tree:hover { overflow-x: auto; }
    .tree-row {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      cursor: pointer;
      color: #cccccc;
      font-size: 12.5px;
      white-space: nowrap;
      border: none;
      background: transparent;
      width: 100%;
      text-align: left;
      font-family: inherit;
    }
    .tree-row:hover { background: #2a2d2e; }
    .tree-row.active-file { background: #04395e; color: #ffffff; }
    .tree-row .twistie { width: 12px; display: inline-block; text-align: center; font-size: 10px; color: #8b8b8b; flex-shrink: 0; }
    .tree-row .icon { font-size: 12px; flex-shrink: 0; }
    .tree-row .tree-label,
    .tree-row span:last-child {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      min-width: 0;
    }
    .tree-children[hidden] { display: none; }
    .sidebar.hidden, .activitybar.hidden, .inspector-sidebar.hidden { display: none; }
    .sidebar {
      width: 280px;
      background: var(--bg-panel);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .inspector-sidebar {
      width: 320px;
      background: var(--bg-panel);
      border-left: 1px solid var(--border);
      border-right: none;
    }
    .panel-section {
      padding: 12px 14px;
      border-bottom: 1px solid var(--border);
    }
    .panel-section-title {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
      font-weight: 700;
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .palette-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 8px;
    }
    /* The library grid scrolls on its own so a full catalog never pushes the
       component tree below the fold of the sidebar. */
    #library-grid { max-height: 132px; overflow-y: auto; overflow-x: hidden; align-content: start; }
    .palette-btn {
      padding: 8px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      color: var(--text-main);
      cursor: grab;
      user-select: none;
      text-align: center;
      font-size: 12px;
      font-weight: 500;
      transition: all 0.15s ease;
    }
    .palette-btn:active {
      cursor: grabbing;
    }
    .palette-btn:hover {
      background: var(--bg-hover);
      border-color: var(--accent);
      color: #fff;
    }
    .tree-scroll { flex: 1; overflow-y: auto; overflow-x: hidden; padding: 8px; }
    .tree-scroll:hover { overflow-x: auto; }
    .tree-node {
      padding: 6px 8px;
      border-radius: 4px;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      user-select: none;
      font-size: 12px;
      margin-bottom: 2px;
      border-top: 2px solid transparent;
      border-bottom: 2px solid transparent;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .tree-node[draggable="true"] {
      cursor: grab;
    }
    .tree-node[draggable="true"]:active {
      cursor: grabbing;
    }
    .tree-node.dragging {
      opacity: 0.35;
      background: rgba(56, 189, 248, 0.15);
    }
    .tree-node.drop-before {
      border-top-color: var(--accent) !important;
    }
    .tree-node.drop-after {
      border-bottom-color: var(--accent) !important;
    }
    .tree-node.drop-inside {
      outline: 2px dashed var(--accent) !important;
      outline-offset: -2px;
      background: rgba(56, 189, 248, 0.1) !important;
    }
    .tree-node:hover {
      background: var(--bg-card);
    }
    .tree-node.selected {
      background: #1e3a8a;
      color: #bfdbfe;
      font-weight: 600;
    }
    .tree-node-type {
      color: var(--accent);
      font-weight: 600;
    }
    .tree-node.selected .tree-node-type {
      color: #60a5fa;
    }
    .tree-node-info {
      color: var(--text-muted);
      font-size: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .canvas-container {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: stretch;
      justify-content: flex-start;
      background: var(--bg-base);
      position: relative;
      overflow: hidden;
      padding: 0;
    }
    .viewport-bar {
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      gap: 10px;
      background: var(--bg-panel);
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid var(--border);
      font-size: 11px;
      color: var(--text-muted);
      flex-wrap: wrap;
    }
    .viewport-group {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .viewport-divider {
      width: 1px;
      height: 16px;
      background: var(--border);
      margin: 0 2px;
    }
    .view-mode-btn {
      background: transparent;
      border: none;
      color: var(--text-muted);
      cursor: pointer;
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      transition: all 0.15s ease;
    }
    .view-mode-btn.active {
      background: var(--bg-card);
      color: var(--accent);
      font-weight: 600;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
    }
    .viewport-mode-btn {
      background: transparent;
      border: none;
      color: var(--text-muted);
      cursor: pointer;
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
    }
    .viewport-mode-btn.active {
      background: var(--bg-card);
      color: var(--text-main);
      font-weight: 600;
    }
    .viewport-select {
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text-main);
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      outline: none;
      cursor: pointer;
    }
    .viewport-select:focus {
      border-color: var(--accent);
    }
    .bp-pills-group {
      display: flex;
      align-items: center;
      gap: 2px;
      background: var(--bg-base);
      padding: 2px;
      border-radius: 4px;
      border: 1px solid var(--border);
    }
    .bp-pill {
      background: transparent;
      border: none;
      color: var(--text-muted);
      padding: 2px 7px;
      font-size: 10px;
      font-weight: 600;
      border-radius: 3px;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .bp-pill:hover {
      color: var(--text-main);
      background: rgba(255, 255, 255, 0.05);
    }
    .bp-pill.active {
      background: var(--accent);
      color: #ffffff;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    }
    .dim-inputs-group {
      display: flex;
      align-items: center;
      gap: 4px;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
    }
    .dim-input {
      width: 52px;
      padding: 2px 5px;
      font-size: 11px;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 4px;
      color: var(--text-main);
      text-align: center;
      outline: none;
    }
    .dim-input:focus {
      border-color: var(--accent);
    }
    .dim-sep {
      color: var(--text-muted);
      font-size: 10px;
    }
    .icon-toggle-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text-muted);
      cursor: pointer;
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      transition: all 0.15s ease;
    }
    .icon-toggle-btn:hover {
      background: var(--bg-card);
      color: var(--text-main);
    }
    .icon-toggle-btn.active {
      background: var(--bg-card);
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 600;
    }
    .viewport-spec-badge {
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      font-weight: 600;
      padding: 2px 7px;
      background: rgba(255, 255, 255, 0.06);
      border-radius: 4px;
      color: var(--text-muted);
      letter-spacing: 0.2px;
      margin-left: auto;
    }
    .overflow-badge {
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      margin-left: 6px;
      background: rgba(239, 68, 68, 0.16);
      border: 1px solid rgba(239, 68, 68, 0.45);
      border-radius: 4px;
      color: #fca5a5;
      letter-spacing: 0.2px;
      align-items: center;
      gap: 4px;
    }
    #studio-stage {
      width: 100%;
      height: 100%;
      flex: 1;
      display: flex;
      gap: 16px;
      overflow: hidden;
      min-height: 0;
      align-items: stretch;
      justify-content: center;
    }
    #studio-stage.stage-canvas #canvas-wrapper {
      display: flex;
      flex: 1;
      width: 100%;
      height: 100%;
    }
    #studio-stage.stage-canvas #editor-wrapper {
      display: none !important;
    }
    #studio-stage.stage-code #canvas-wrapper {
      display: none !important;
    }
    #studio-stage.stage-code #editor-wrapper {
      display: flex !important;
      flex: 1;
      width: 100%;
      max-width: 100%;
      height: 100%;
    }
    #studio-stage.stage-split #canvas-wrapper {
      display: flex;
      flex: 1 1 50%;
      max-width: 50%;
      height: 100%;
    }
    #studio-stage.stage-split #editor-wrapper {
      display: flex !important;
      flex: 1 1 50%;
      max-width: 50%;
      height: 100%;
    }
    #canvas-wrapper {
      width: 100%;
      height: 100%;
      max-width: 100%;
      background: var(--bg-base);
      overflow: hidden;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      box-sizing: border-box;
      position: relative;
    }
    #canvas-scaler {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      transform-origin: top center;
      transition: transform 0.18s cubic-bezier(0.16, 1, 0.3, 1);
      margin: 0;
    }
    #device-shell {
      position: relative;
      display: flex;
      flex-direction: column;
      background: #ffffff;
      box-shadow: 0 20px 40px -10px rgba(0, 0, 0, 0.6);
      transition: width 0.22s cubic-bezier(0.16, 1, 0.3, 1), height 0.22s cubic-bezier(0.16, 1, 0.3, 1), border-radius 0.2s ease, padding 0.2s ease;
      box-sizing: border-box;
    }
    #device-shell.device-frameless {
      border-radius: 8px;
      border: 1px solid var(--border);
      padding: 0;
      overflow: hidden;
    }
    #device-shell.device-responsive {
      width: 100% !important;
      height: 100% !important;
      border-radius: 0 !important;
      border: none !important;
      padding: 0 !important;
      box-shadow: none !important;
      overflow: hidden;
    }
    #device-shell.device-frame-active {
      background: #181d27;
      box-shadow: 0 0 0 3px #2d3442, 0 0 0 6px #0f131a, 0 25px 60px -12px rgba(0, 0, 0, 0.85);
      border: 1px solid rgba(255, 255, 255, 0.15);
    }
    #device-shell.device-frame-active.device-mobile {
      border-radius: 46px;
      padding: 12px;
    }
    #device-shell.device-frame-active.device-tablet {
      border-radius: 28px;
      padding: 14px;
    }
    #device-shell.device-frame-active.device-desktop {
      border-radius: 12px;
      padding: 10px 10px 18px 10px;
    }
    #device-shell.device-frame-active #preview-frame {
      border-radius: 36px;
    }
    #device-shell.device-frame-active.device-tablet #preview-frame {
      border-radius: 18px;
    }
    #device-shell.device-frame-active.device-desktop #preview-frame {
      border-radius: 6px;
    }
    #preview-frame {
      width: 100%;
      height: 100%;
      border: none;
      background: #ffffff;
      flex: 1;
      display: block;
    }
    .device-notch {
      display: none;
      position: absolute;
      top: 18px;
      left: 50%;
      transform: translateX(-50%);
      width: 90px;
      height: 24px;
      background: #000000;
      border-radius: 14px;
      z-index: 100;
      align-items: center;
      justify-content: space-between;
      padding: 0 10px;
      pointer-events: none;
      box-shadow: 0 2px 4px rgba(0, 0, 0, 0.4);
    }
    .device-notch .notch-camera {
      width: 10px;
      height: 10px;
      background: #0d121c;
      border-radius: 50%;
      border: 1px solid rgba(255, 255, 255, 0.15);
    }
    .device-notch .notch-speaker {
      width: 32px;
      height: 3px;
      background: #1e2533;
      border-radius: 2px;
    }
    .device-home-bar {
      display: none;
      position: absolute;
      bottom: 18px;
      left: 50%;
      transform: translateX(-50%);
      width: 110px;
      height: 4px;
      background: rgba(255, 255, 255, 0.5);
      border-radius: 3px;
      z-index: 100;
      pointer-events: none;
    }
    #device-shell.device-frame-active.device-mobile .device-notch,
    #device-shell.device-frame-active.device-mobile .device-home-bar {
      display: flex;
    }
    #device-shell.device-frame-active.device-mobile.device-landscape .device-notch {
      top: 50%;
      left: 18px;
      transform: translateY(-50%) rotate(90deg);
    }
    #device-shell.device-frame-active.device-mobile.device-landscape .device-home-bar {
      bottom: 50%;
      left: auto;
      right: 18px;
      transform: translateY(50%) rotate(90deg);
    }
    #editor-wrapper {
      display: flex;
      flex-direction: column;
      background: #090d16;
      border: 1px solid var(--border);
      border-radius: 8px;
      box-shadow: 0 20px 30px -10px rgba(0, 0, 0, 0.6);
      overflow: hidden;
      position: relative;
    }
    .editor-header {
      height: 38px;
      min-height: 38px;
      background: var(--bg-panel);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 12px;
      gap: 8px;
    }
    .editor-title-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .editor-tab-pill {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      color: var(--text-main);
      padding: 3px 8px;
      background: var(--bg-card);
      border-radius: 4px;
      border: 1px solid var(--border);
    }
    .editor-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn-sm {
      padding: 3px 8px;
      font-size: 11px;
    }
    .btn-primary {
      background: var(--accent);
      color: #0f172a;
      border-color: var(--accent);
      font-weight: 600;
    }
    .btn-primary:hover {
      opacity: 0.9;
    }
    .diag-badge-clean {
      font-size: 11px;
      color: var(--success);
      background: rgba(16, 185, 129, 0.12);
      border: 1px solid rgba(16, 185, 129, 0.3);
      padding: 2px 8px;
      border-radius: 4px;
      font-family: monospace;
    }
    .diag-badge-error {
      font-size: 11px;
      color: var(--danger);
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.3);
      padding: 2px 8px;
      border-radius: 4px;
      font-family: monospace;
      cursor: pointer;
    }
    .editor-body {
      flex: 1;
      display: flex;
      min-height: 0;
      position: relative;
      overflow: hidden;
      background: #090d16;
    }
    .editor-gutter {
      width: 44px;
      min-width: 44px;
      background: #0d1322;
      border-right: 1px solid var(--border);
      color: #475569;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      line-height: 20px;
      padding: 12px 6px;
      text-align: right;
      user-select: none;
      overflow: hidden;
      box-sizing: border-box;
      white-space: pre;
    }
    .editor-content-area {
      flex: 1;
      position: relative;
      height: 100%;
      min-width: 0;
      overflow: hidden;
    }
    .editor-highlight, .editor-textarea {
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 12px;
      box-sizing: border-box;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 13px;
      line-height: 20px;
      tab-size: 2;
      white-space: pre;
      word-wrap: normal;
    }
    .editor-highlight {
      pointer-events: none;
      overflow: hidden;
      color: #f8fafc;
      background: transparent;
      border: none;
      z-index: 1;
    }
    .editor-highlight code {
      font-family: inherit;
      font-size: inherit;
      line-height: inherit;
    }
    .editor-textarea {
      color: transparent;
      caret-color: #38bdf8;
      background: transparent;
      border: none;
      outline: none;
      resize: none;
      overflow: auto;
      z-index: 2;
    }
    .editor-footer {
      padding: 6px 12px;
      background: #1e1115;
      border-top: 1px solid #7f1d1d;
      color: #fca5a5;
      font-size: 11px;
      font-family: monospace;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .inspector-scroll { flex: 1; overflow-y: auto; overflow-x: hidden; }
    .inspector-scroll:hover { overflow-x: auto; }
    .field-row {
      margin-bottom: 10px;
    }
    .field-label {
      display: block;
      font-size: 11px;
      color: var(--text-muted);
      margin-bottom: 4px;
      font-weight: 500;
    }
    .field-input, .field-select {
      width: 100%;
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text-main);
      padding: 6px 8px;
      border-radius: 4px;
      font-size: 12px;
      font-family: inherit;
    }
    .field-input:focus, .field-select:focus {
      outline: none;
      border-color: var(--accent);
    }
    .field-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .danger-btn {
      width: 100%;
      background: #450a0a;
      border: 1px solid #7f1d1d;
      color: #fca5a5;
      padding: 6px 12px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 12px;
      transition: all 0.15s ease;
    }
    .danger-btn:hover {
      background: #7f1d1d;
      color: #fee2e2;
    }
    .empty-state {
      padding: 24px 16px;
      text-align: center;
      color: var(--text-muted);
      font-size: 12px;
    }
    .inspector-tab-bar {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 2px;
      width: 100%;
    }
    .inspector-tab-btn {
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .state-item-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      margin-bottom: 8px;
    }
    .state-item-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
    }
    .state-key-name {
      font-size: 12px;
      font-weight: 600;
      font-family: monospace;
      color: var(--accent);
    }
    .state-type-badge {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 4px;
      background: rgba(148, 163, 184, 0.1);
      color: var(--text-muted);
    }
    .action-presets-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }
    .action-preset-btn {
      background: rgba(56, 189, 248, 0.1);
      border: 1px solid rgba(56, 189, 248, 0.25);
      color: var(--accent);
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
      cursor: pointer;
      font-family: monospace;
      transition: all 0.15s ease;
    }
    .action-preset-btn:hover {
      background: var(--accent);
      color: #0f172a;
      border-color: var(--accent);
    }
    .color-picker-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .color-picker-input {
      -webkit-appearance: none;
      -moz-appearance: none;
      appearance: none;
      width: 32px;
      height: 32px;
      padding: 0;
      border: 1px solid var(--border);
      border-radius: 4px;
      cursor: pointer;
      background: transparent;
    }
    .color-picker-input::-webkit-color-swatch-wrapper {
      padding: 0;
    }
    .color-picker-input::-webkit-color-swatch {
      border: none;
      border-radius: 3px;
    }
    .color-picker-input::-moz-color-swatch {
      border: none;
      border-radius: 3px;
    }
    .theme-save-btn {
      width: 100%;
      background: var(--accent);
      color: #0f172a;
      border: none;
      padding: 8px 12px;
      border-radius: 6px;
      font-weight: 600;
      font-size: 12px;
      cursor: pointer;
      transition: all 0.15s ease;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    .theme-save-btn:hover {
      opacity: 0.9;
      transform: translateY(-1px);
    }
    .range-slider-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .range-slider-input {
      flex: 1;
      accent-color: var(--accent);
    }
    .range-val-badge {
      font-size: 11px;
      font-family: monospace;
      color: var(--accent);
      min-width: 36px;
      text-align: right;
    }
    /* Multi-Page Route Navigation */
    .route-nav-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 8px;
      font-size: 11px;
      overflow-x: auto;
      padding: 2px 0;
      width: 100%;
    }
    .route-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: var(--bg-panel);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 3px 8px;
      font-size: 11px;
      color: var(--text-muted);
      cursor: pointer;
      transition: all 0.15s ease;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      white-space: nowrap;
    }
    .route-pill:hover {
      color: var(--text-main);
      border-color: var(--text-muted);
    }
    .route-pill.active {
      background: var(--bg-card);
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 600;
    }
    .route-add-btn {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      background: transparent;
      border: 1px dashed var(--border);
      border-radius: 4px;
      padding: 3px 8px;
      font-size: 11px;
      color: var(--text-muted);
      cursor: pointer;
      transition: all 0.15s ease;
      white-space: nowrap;
    }
    .route-add-btn:hover {
      border-color: var(--accent);
      color: var(--accent);
    }

    /* State Timeline & Time-Travel Debugger */
    .timeline-controls-bar {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 8px 10px;
      background: var(--bg-card);
      border-radius: 6px;
      border: 1px solid var(--border);
      margin-bottom: 12px;
    }
    .timeline-ctrl-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .timeline-btn {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text-muted);
      border-radius: 4px;
      padding: 3px 8px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: all 0.15s ease;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .timeline-btn:hover {
      color: var(--text-main);
      background: rgba(255, 255, 255, 0.05);
      border-color: var(--text-muted);
    }
    .timeline-btn.active {
      background: var(--accent);
      color: #0f172a;
      border-color: var(--accent);
      font-weight: 600;
    }
    .timeline-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .timeline-scrubber {
      width: 100%;
      accent-color: var(--accent);
      cursor: pointer;
      height: 4px;
    }
    .rec-indicator {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 10px;
      font-weight: 700;
      color: #ef4444;
      letter-spacing: 0.5px;
    }
    .rec-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #ef4444;
      display: inline-block;
      animation: pulse-rec 1.2s infinite ease-in-out;
    }
    @keyframes pulse-rec {
      0% { transform: scale(0.9); opacity: 0.6; }
      50% { transform: scale(1.3); opacity: 1; }
      100% { transform: scale(0.9); opacity: 0.6; }
    }

    /* Motion timeline editor (GAP-MOT-02) */
    .panel-group { margin-bottom: 14px; }
    .panel-group-title {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.6px;
      color: var(--text-muted);
      margin-bottom: 6px;
      font-weight: 700;
    }
    .pb-btn {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text-muted);
      border-radius: 4px;
      padding: 3px 9px;
      font-size: 11px;
      cursor: pointer;
    }
    .pb-btn:hover { color: var(--text-main); border-color: var(--text-muted); }
    .pb-btn.primary { background: var(--accent); color: #0f172a; border-color: var(--accent); font-weight: 600; }
    .motion-playhead-row { padding: 6px 0; }
    .motion-playhead-row input[type="range"] { accent-color: var(--accent); }
    .motion-kf-card {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 8px;
      margin-bottom: 6px;
      background: var(--bg-card);
    }
    .motion-kf-prop { display: flex; gap: 6px; margin-top: 4px; }
    .motion-kf-prop .field-input { flex: 1; }
    .motion-preview-code {
      background: #0b1220;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px;
      font-size: 10px;
      color: #93c5fd;
      white-space: pre-wrap;
      max-height: 160px;
      overflow: auto;
    }
    .timeline-stream {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 8px;
    }
    .timeline-card {
      padding: 8px 10px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      cursor: pointer;
      transition: all 0.15s ease;
      position: relative;
    }
    .timeline-card:hover {
      border-color: var(--text-muted);
      transform: translateX(2px);
    }
    .timeline-card.active {
      border-color: var(--accent);
      background: rgba(56, 189, 248, 0.08);
      box-shadow: 0 0 0 1px var(--accent);
    }
    .timeline-card.active::before {
      content: '';
      position: absolute;
      left: 0;
      top: 0;
      bottom: 0;
      width: 3px;
      background: var(--accent);
      border-radius: 6px 0 0 6px;
    }
    .timeline-card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 4px;
    }
    .timeline-step-badge {
      font-size: 10px;
      font-weight: 700;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      padding: 1px 5px;
      border-radius: 3px;
      background: rgba(255, 255, 255, 0.08);
      color: var(--text-main);
    }
    .timeline-time {
      font-size: 10px;
      color: var(--text-muted);
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
    }
    .timeline-action {
      font-size: 11px;
      font-weight: 600;
      color: var(--accent);
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      word-break: break-all;
    }
    .timeline-diff-tag {
      font-size: 10px;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      color: #4ade80;
      background: rgba(74, 222, 128, 0.1);
      padding: 2px 6px;
      border-radius: 3px;
      display: inline-block;
      margin-top: 4px;
    }
  </style>
</head>
<body>
  <div class="menubar" id="menubar">
    <span class="nova-logo">◈</span>
    <nav class="menus" id="menus">
      <div class="menu" data-menu>
        <button class="menu-btn">File</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(newScratchFile)">New Text File<span class="key">Ctrl+Insert</span></button>
          <button class="menu-item" onclick="menuAction(promptNewRoute)">New Page Route…<span class="key">Ctrl+N</span></button>
          <button class="menu-item" onclick="menuAction(newStudioWindow)">New Window</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(focusExplorer)">Open File…<span class="key">Ctrl+P</span></button>
          <button class="menu-item" data-fill="recent">Open Recent<span class="key arrow">▸</span>
            <div class="submenu" id="submenu-recent"></div>
          </button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(promptOpenFolder)">Open Folder…</button>
          <button class="menu-item" onclick="menuAction(closeStudioFolder)">Close Folder</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(saveEditorAs)">Save As…</button>
          <button class="menu-item" disabled>Save All<span class="key">Ctrl+K S</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(shareCopyLink)">Share<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(shareCopyLink)">Copy Studio Link</div>
            </div>
          </button>
          <button class="menu-item" data-toggle="autosave" onclick="menuAction(toggleAutoSave)">Auto Save</button>
          <button class="menu-item" onclick="menuAction(openSettingsModal)">Preferences<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(openSettingsModal)">Settings</div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(showShortcutsModal)">Keyboard Shortcuts</div>
            </div>
          </button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => clickBtn('btn-revert-code'))">Revert File</button>
          <button class="menu-item" onclick="menuAction(() => viewMode('canvas'))">Close Editor<span class="key">Ctrl+W</span></button>
          <button class="menu-item" onclick="menuAction(() => window.close())">Close Window</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => exportProject())">Exit</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Edit</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(editorUndo)">Undo<span class="key">Ctrl+Z</span></button>
          <button class="menu-item" onclick="menuAction(editorRedo)">Redo<span class="key">Ctrl+Y</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => editorExec('cut'))">Cut<span class="key">Ctrl+X</span></button>
          <button class="menu-item" onclick="menuAction(() => editorExec('copy'))">Copy<span class="key">Ctrl+C</span></button>
          <button class="menu-item" onclick="menuAction(() => editorExec('paste'))">Paste<span class="key">Ctrl+V</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => editorPrompt('find'))">Find<span class="key">Ctrl+F</span></button>
          <button class="menu-item" onclick="menuAction(() => editorPrompt('replace'))">Replace<span class="key">Ctrl+H</span></button>
          <button class="menu-item" onclick="menuAction(editorFindInFiles)">Find in Files<span class="key">Ctrl+Shift+F</span></button>
          <button class="menu-item" onclick="menuAction(editorReplaceInFiles)">Replace in Files<span class="key">Ctrl+Shift+H</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(editorToggleComment)">Toggle Line Comment<span class="key">Ctrl+/</span></button>
          <button class="menu-item" onclick="menuAction(editorToggleBlockComment)">Toggle Block Comment<span class="key">Shift+Alt+A</span></button>
          <button class="menu-item" disabled>Emmet: Expand Abbreviation</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Selection</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(() => editorExec('selectAll'))">Select All<span class="key">Ctrl+A</span></button>
          <button class="menu-item" onclick="menuAction(editorSelectLine)">Select Line<span class="key">Ctrl+L</span></button>
          <button class="menu-item" onclick="menuAction(editorExpandSelection)">Expand Selection<span class="key">Shift+Alt+→</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => editorCopyLines(false))">Copy Line Up<span class="key">Shift+Alt+↑</span></button>
          <button class="menu-item" onclick="menuAction(() => editorCopyLines(true))">Copy Line Down<span class="key">Shift+Alt+↓</span></button>
          <button class="menu-item" onclick="menuAction(() => editorMoveLines(-1))">Move Line Up<span class="key">Alt+↑</span></button>
          <button class="menu-item" onclick="menuAction(() => editorMoveLines(1))">Move Line Down<span class="key">Alt+↓</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" disabled>Add Cursor Above</button>
          <button class="menu-item" disabled>Add Cursor Below</button>
          <button class="menu-item" disabled>Select All Occurrences</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">View</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(openCommandPalette)">Command Palette…<span class="key">Ctrl+Shift+P</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" data-fill="appearance">Appearance<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(toggleFullscreen)">Full Screen<span class="key">F11</span></div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => editorZoom(1))">Zoom In<span class="key">Ctrl+=</span></div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => editorZoom(-1))">Zoom Out<span class="key">Ctrl+-</span></div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => editorZoom(0))">Reset Zoom<span class="key">Ctrl+0</span></div>
              <div class="menu-sep"></div>
              <div class="menu-item" role="menuitem" tabindex="0" data-toggle="wordwrap" onclick="menuAction(toggleWordWrap)">Word Wrap</div>
            </div>
          </button>
          <button class="menu-item" onclick="menuAction(() => viewMode('split'))">Editor Layout<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('canvas'))">Single (Browser)</div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('split'))">Split (Code + Browser)</div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('code'))">Single (Code)</div>
            </div>
          </button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => activityShow('explorer'))">Explorer<span class="key">Ctrl+Shift+E</span></button>
          <button class="menu-item" onclick="menuAction(() => activityShow('elements'))">Elements<span class="key">Ctrl+Shift+O</span></button>
          <button class="menu-item" disabled>Source Control</button>
          <button class="menu-item" disabled>Extensions</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => viewMode('canvas'))">Browser<span class="key">Ctrl+2</span></button>
          <button class="menu-item" onclick="menuAction(showProblems)">Problems<span class="key">Ctrl+Shift+M</span></button>
          <button class="menu-item" disabled>Output</button>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand(''))">Terminal</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Go</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(() => navGo(-1))">Back<span class="key">Alt+←</span></button>
          <button class="menu-item" onclick="menuAction(() => navGo(1))">Forward<span class="key">Alt+→</span></button>
          <button class="menu-item" onclick="menuAction(goToLastEdit)">Last Edit Location<span class="key">Ctrl+K Ctrl+Q</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => viewMode('code'))">Switch Editor<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('code'))">Code Editor</div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('canvas'))">Browser Preview</div>
            </div>
          </button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(focusExplorer)">Go to File…<span class="key">Ctrl+P</span></button>
          <button class="menu-item" disabled>Go to Symbol in Workspace…</button>
          <button class="menu-item" disabled>Go to Definition<span class="key">F12</span></button>
          <button class="menu-item" disabled>Go to References<span class="key">Shift+F12</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(editorGoToLine)">Go to Line/Column…<span class="key">Ctrl+G</span></button>
          <button class="menu-item" onclick="menuAction(editorGoToBracket)">Go to Bracket</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => gotoProblem(1))">Next Problem<span class="key">F8</span></button>
          <button class="menu-item" onclick="menuAction(() => gotoProblem(-1))">Previous Problem<span class="key">Shift+F8</span></button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Run</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(() => clickBtn('btn-refresh'))">Reload Canvas<span class="key">Ctrl+R</span></button>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand('nova build --minify'))">Run Build</button>
          <div class="menu-sep"></div>
          <button class="menu-item" disabled>Start Debugging<span class="key">F5</span></button>
          <button class="menu-item" disabled>Run Without Debugging<span class="key">Ctrl+F5</span></button>
          <button class="menu-item" disabled>Toggle Breakpoint<span class="key">F9</span></button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Terminal</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(openTerminalPanel)">New Terminal<span class="key">Ctrl+Shift+`</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand('nova build --minify'))">Run Build Task…<span class="key">Ctrl+Shift+B</span></button>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand('nova dev'))">Run Task: Dev Server</button>
          <button class="menu-item" onclick="menuAction(runActiveFile)">Run Active File</button>
          <div class="menu-sep"></div>
          <button class="menu-item" disabled>Terminate Task…</button>
          <button class="menu-item" disabled>Configure Tasks…</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Help</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(showWelcome)">Welcome</button>
          <button class="menu-item" onclick="menuAction(openCommandPalette)">Show All Commands<span class="key">Ctrl+Shift+P</span></button>
          <button class="menu-item" onclick="menuAction(showDocumentation)">Documentation</button>
          <button class="menu-item" onclick="menuAction(insertPlayground)">Editor Playground</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(showShortcutsModal)">Keyboard Shortcuts Reference</button>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand('nova update'))">Check for Updates…</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(showPrivacy)">Privacy Statement</button>
          <button class="menu-item" onclick="menuAction(toggleDevtools)">Toggle Developer Tools</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(showAbout)">About</button>
        </div>
      </div>
    </nav>
    <div class="nav-arrows">
      <button class="nav-arrow" id="nav-back" onclick="navGo(-1)" title="Back (Alt+Left)" disabled>←</button>
      <button class="nav-arrow" id="nav-forward" onclick="navGo(1)" title="Forward (Alt+Right)" disabled>→</button>
    </div>
    <div class="menubar-search">
      <input id="command-search" type="search" placeholder="Search files and commands" oninput="onCommandSearch(this.value)" onkeydown="onSearchKeydown(event)">
    </div>
    <div class="menubar-right">
      <button class="layout-toggle" id="lt-sidebar" onclick="toggleSidebarPanel()" title="Toggle Primary Side Bar">◧</button>
      <button class="layout-toggle" id="lt-inspector" onclick="toggleInspectorPanel()" title="Toggle Secondary Side Bar">◨</button>
      <span class="file-pill" style="margin-left:6px;">ENTRYHTML</span>
    </div>
  </div>

  <header>
    <div class="brand">
      <span>Nova Studio</span>
      <span class="brand-badge">Visual Engine</span>
      <span class="file-pill">ENTRYHTML</span>
    </div>

    <div class="toolbar-group">
      <button class="btn" id="btn-undo" title="Undo (Ctrl+Z)" disabled>Undo</button>
      <button class="btn" id="btn-redo" title="Redo (Ctrl+Y)" disabled>Redo</button>
      <button class="btn" id="btn-refresh" title="Reload Canvas">Reload</button>
      <button class="btn" id="btn-assets" onclick="openAssetsPanel()" title="Project assets — import, insert, remove">Assets</button>
  <button class="btn" id="btn-design" onclick="openDesignPanel()" title="Design — fonts, palette, gradient">Design</button>
      <button class="btn" id="btn-lqip" onclick="toggleLqip()" title="Blur-up placeholders in the preview (LQIP)">LQIP: on</button>
    </div>
  </header>

  <div class="workspace">
    <nav class="activitybar" id="activitybar">
      <button class="activity-btn active" id="ab-explorer" onclick="activityShow('explorer')" title="Explorer (Ctrl+Shift+E)">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>
      </button>
      <button class="activity-btn" id="ab-elements" onclick="activityShow('elements')" title="Elements">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19.4 7.8c0-1.6-1.3-2.8-2.8-2.8s-2.8 1.3-2.8 2.8H9.9c0-1.6-1.3-2.8-2.8-2.8S4.2 6.3 4.2 7.8v3.9c1.6 0 2.8 1.3 2.8 2.8s-1.3 2.8-2.8 2.8v3.9h3.9c0-1.6 1.3-2.8 2.8-2.8s2.8 1.3 2.8 2.8h3.9v-3.9c-1.6 0-2.8-1.3-2.8-2.8s1.3-2.8 2.8-2.8V7.8z"/></svg>
      </button>
      <button class="activity-btn" id="ab-assets" onclick="activityShow('assets')" title="Assets">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
      </button>

      <div class="activitybar-divider"></div>

      <div class="inspector-tab-bar">
        <button class="activity-btn inspector-tab-btn active" id="tab-btn-properties" onclick="switchInspectorTab('properties')" title="Properties">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>
        </button>
        <button class="activity-btn inspector-tab-btn" id="tab-btn-state" onclick="switchInspectorTab('state')" title="State &amp; Props">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>
        </button>
        <button class="activity-btn inspector-tab-btn" id="tab-btn-timeline" onclick="switchInspectorTab('timeline')" title="Timeline ⏱">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        </button>
        <button class="activity-btn inspector-tab-btn" id="tab-btn-motion" onclick="switchInspectorTab('motion')" title="Motion ▶">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>
        </button>
        <button class="activity-btn inspector-tab-btn" id="tab-btn-theme" onclick="switchInspectorTab('theme')" title="Theme &amp; Tokens">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.6-.7 1.6-1.7 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.7 1.7-1.7h2c3 0 5.5-2.5 5.5-5.5C22 6.5 17.5 2 12 2z"/><circle cx="7.5" cy="10.5" r="1" fill="currentColor"/><circle cx="12" cy="7.5" r="1" fill="currentColor"/><circle cx="16.5" cy="10.5" r="1" fill="currentColor"/></svg>
        </button>
      </div>
    </nav>
    <aside class="sidebar">
      <div class="explorer-section" id="explorer-view">
        <div class="panel-section" style="padding-bottom: 6px;">
          <div class="panel-section-title" id="explorer-root-label">EXPLORER</div>
        </div>
        <div class="file-tree" id="file-tree">
          <div class="empty-state">Loading project files...</div>
        </div>
      </div>
      <div id="elements-view" style="display: none; flex-direction: column; flex: 1; overflow: hidden;">
      <div class="panel-section">
        <div class="panel-section-title">Element Palette</div>
        <div class="palette-grid">
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'View')" ondragend="endDrag(event)" onclick="insertElement('View')">+ View</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Text')" ondragend="endDrag(event)" onclick="insertElement('Text')">+ Text</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Button')" ondragend="endDrag(event)" onclick="insertElement('Button')">+ Button</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Image')" ondragend="endDrag(event)" onclick="insertElement('Image')">+ Image</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'If')" ondragend="endDrag(event)" onclick="insertElement('If')">+ If</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'For')" ondragend="endDrag(event)" onclick="insertElement('For')">+ For</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Container')" ondragend="endDrag(event)" onclick="insertElement('Container')">+ Container</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Card')" ondragend="endDrag(event)" onclick="insertElement('Card')">+ Card</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Grid')" ondragend="endDrag(event)" onclick="insertElement('Grid')">+ Grid</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Section')" ondragend="endDrag(event)" onclick="insertElement('Section')">+ Section</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Nav')" ondragend="endDrag(event)" onclick="insertElement('Nav')">+ Nav</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Heading')" ondragend="endDrag(event)" onclick="insertElement('Heading')">+ Heading</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Link')" ondragend="endDrag(event)" onclick="insertElement('Link')">+ Link</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'List')" ondragend="endDrag(event)" onclick="insertElement('List')">+ List</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Item')" ondragend="endDrag(event)" onclick="insertElement('Item')">+ Item</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Form')" ondragend="endDrag(event)" onclick="insertElement('Form')">+ Form</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Label')" ondragend="endDrag(event)" onclick="insertElement('Label')">+ Label</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Input')" ondragend="endDrag(event)" onclick="insertElement('Input')">+ Input</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Textarea')" ondragend="endDrag(event)" onclick="insertElement('Textarea')">+ Textarea</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Select')" ondragend="endDrag(event)" onclick="insertElement('Select')">+ Select</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Table')" ondragend="endDrag(event)" onclick="insertElement('Table')">+ Table</button>
<button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Video')" ondragend="endDrag(event)" onclick="insertElement('Video')">+ Video</button>
<button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Audio')" ondragend="endDrag(event)" onclick="insertElement('Audio')">+ Audio</button>
<button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Svg')" ondragend="endDrag(event)" onclick="insertElement('Svg')">+ Svg</button>
        </div>
      </div>

      <div class="panel-section" id="library-section" style="display: none;">
        <div class="panel-section-title">
          <label class="btn" style="padding:2px 8px; font-size:11px; cursor:pointer; gap:4px;" onclick="toggleLibrarySection()" id="library-toggle">▸ Library</label>
          <span></span>
        </div>
        <div id="library-content" style="display: none;">
          <input id="library-search" type="search" placeholder="Search library..." oninput="renderLibraryGrid(this.value)" style="width:100%; padding:6px 10px; margin-bottom:8px; border-radius:6px; border:1px solid var(--border); background:var(--bg-card); color:var(--text-main); font-size:12px; box-sizing:border-box;" />
          <div class="palette-grid" id="library-grid"></div>
        </div>
      </div>

      <div class="panel-section" id="custom-palette-section" style="display: none;">
        <div class="panel-section-title">Custom Components</div>
        <div class="palette-grid" id="custom-palette-grid"></div>
      </div>

      <div class="panel-section" style="padding-bottom: 4px;">
        <div class="panel-section-title">Component Tree</div>
      </div>
      <div class="tree-scroll" id="tree-container">
        <div class="empty-state">Loading document hierarchy...</div>
      </div>
      </div>
    </aside>

    <main class="canvas-container">
      <div class="route-nav-bar" id="route-nav-bar">
        <span style="font-size:11px; color:var(--text-muted); font-weight:600; margin-right:4px;">Route:</span>
        <div id="route-pills-container" style="display:flex; align-items:center; gap:4px; flex-wrap:wrap;">
          <button class="route-pill active" onclick="switchRoute('/')" data-route="/">/ (ENTRYHTML)</button>
        </div>
        <button class="route-add-btn" onclick="promptNewRoute()" title="Create new page route">+ Page</button>
      </div>

      <div class="viewport-bar">
        <div class="viewport-group">
          <span>View:</span>
          <button class="view-mode-btn" id="btn-view-canvas" onclick="setViewMode('canvas', this)" title="Preview canvas only (Ctrl+2)">Browser (Ctrl+2)</button>
          <button class="view-mode-btn active" id="btn-view-split" onclick="setViewMode('split', this)" title="Code in one bar, browser in the other (Ctrl+3)">Code + Browser (Ctrl+3)</button>
          <button class="view-mode-btn" id="btn-view-code" onclick="setViewMode('code', this)" title="Full in-studio code editor (Ctrl+1)">Code (Ctrl+1)</button>
        </div>
        <div class="viewport-divider"></div>
        <div class="viewport-group" id="viewport-size-group">
          <select id="device-preset-select" class="viewport-select" onchange="setDevicePreset(this.value)" title="Choose Device Preset">
            <option value="responsive">Responsive (100%)</option>
            <option value="desktop-1440">Desktop (1440 × 900)</option>
            <option value="ipad-pro">iPad Pro (1024 × 1366)</option>
            <option value="ipad-air">iPad Air (768 × 1024)</option>
            <option value="iphone-16-pro">iPhone 16 Pro (393 × 852)</option>
            <option value="iphone-se">iPhone SE (375 × 667)</option>
            <option value="pixel-8">Pixel 8 (412 × 915)</option>
            <option value="custom">Custom...</option>
          </select>

          <div class="bp-pills-group" id="bp-pills-group">
            <button class="bp-pill" data-bp="xs" onclick="setBreakpoint('xs')" title="Extra Small (&lt;640px)">XS</button>
            <button class="bp-pill" data-bp="sm" onclick="setBreakpoint('sm')" title="Small (640px)">SM</button>
            <button class="bp-pill" data-bp="md" onclick="setBreakpoint('md')" title="Medium (768px)">MD</button>
            <button class="bp-pill" data-bp="lg" onclick="setBreakpoint('lg')" title="Large (1024px)">LG</button>
            <button class="bp-pill" data-bp="xl" onclick="setBreakpoint('xl')" title="Extra Large (1280px)">XL</button>
            <button class="bp-pill" data-bp="2xl" onclick="setBreakpoint('2xl')" title="2X Large (1536px)">2XL</button>
          </div>

          <div class="dim-inputs-group">
            <input type="number" id="dim-w" class="dim-input" value="100" min="200" max="3840" onchange="onCustomDimensionChange()" oninput="onCustomDimensionInput()" title="Width (px)">
            <span class="dim-sep">×</span>
            <input type="number" id="dim-h" class="dim-input" value="100" min="200" max="2560" onchange="onCustomDimensionChange()" oninput="onCustomDimensionInput()" title="Height (px)">
          </div>

          <button class="icon-toggle-btn" id="btn-orientation-toggle" onclick="toggleOrientation()" title="Rotate (Portrait / Landscape)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
          </button>

          <button class="icon-toggle-btn active" id="btn-device-frame-toggle" onclick="toggleDeviceFrame()" title="Toggle Realistic Device Hardware Frame">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"></rect><line x1="12" y1="18" x2="12.01" y2="18"></line></svg>
            <span>Frame</span>
          </button>

          <div class="viewport-divider"></div>

          <div class="zoom-group">
            <select id="canvas-zoom-select" class="viewport-select" onchange="setZoom(this.value)" title="Canvas Zoom Level">
              <option value="fit" selected>Fit</option>
              <option value="0.5">50%</option>
              <option value="0.75">75%</option>
              <option value="1">100%</option>
              <option value="1.25">125%</option>
            </select>
          </div>

          <span id="viewport-spec-badge" class="viewport-spec-badge">Responsive • 100%</span>
          <span id="overflow-badge" class="overflow-badge" style="display:none;" title="Preview content overflows the simulated viewport">Overflow</span>
        </div>
      </div>

      <div id="studio-stage" class="stage-split">
        <div id="canvas-wrapper">
          <div id="canvas-scaler">
            <div id="device-shell" class="device-frameless device-responsive">
              <div id="device-hardware-notch" class="device-notch">
                <span class="notch-camera"></span>
                <span class="notch-speaker"></span>
              </div>
              <iframe id="preview-frame" src="/" title="Nova Preview Canvas" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>
              <div id="device-hardware-home-bar" class="device-home-bar"></div>
            </div>
          </div>
        </div>

        <div id="editor-wrapper">
          <div class="editor-header">
            <div class="editor-title-row">
              <span class="editor-tab-pill">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>
                <span id="editor-filename">ENTRYHTML</span>
                <span id="editor-dirty-indicator" style="display: none; color: var(--accent); margin-left: 2px;">*</span>
              </span>
              <select id="editor-component-select" class="field-select" style="width: auto; padding: 2px 6px; font-size: 11px; height: 24px;" onchange="switchEditorComponent(this.value)">
                <option value="APPHTML">ENTRYHTML</option>
              </select>
            </div>
            <div class="editor-actions">
              <span id="editor-diagnostics-badge" class="diag-badge-clean">0 Errors</span>
              <button class="btn btn-sm" id="btn-revert-code" onclick="revertEditorSource()" title="Discard changes and reload from disk">Revert</button>
              <button class="btn btn-sm btn-primary" id="btn-save-code" onclick="saveEditorSource()" title="Compile, Validate & Hot-Reload (Ctrl+S)">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>
                Apply Code
              </button>
            </div>
          </div>

          <div class="editor-body">
            <div class="editor-gutter" id="editor-gutter">1</div>
            <div class="editor-content-area">
              <pre class="editor-highlight" id="editor-highlight" aria-hidden="true"><code id="editor-code-display"></code></pre>
              <textarea class="editor-textarea" id="editor-textarea" spellcheck="false" autocomplete="off" autocapitalize="off" placeholder="Write Nova DSL code here..."></textarea>
            </div>
          </div>

          <div class="editor-footer" id="editor-footer" style="display: none;">
            <div class="editor-error-msg" id="editor-error-msg"></div>
          </div>

          <div id="editor-conflict" style="display:none; border-top:1px solid var(--border); background: var(--bg-panel, #1e293b); padding:10px 12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <strong style="color: var(--accent, #f43f5e);">Source conflict</strong>
              <span style="font-size:11px; color: var(--text-muted);">This file changed on disk while you were editing. Choose how to resolve it — nothing is overwritten silently.</span>
            </div>
            <div style="display:grid; grid-template-columns: 1fr 1fr 1fr; gap:8px; max-height:220px;">
              <div>
                <div style="font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:4px;">Base (loaded)</div>
                <pre id="conflict-base" style="margin:0; max-height:180px; overflow:auto; font-size:11px; background:#0f172a; padding:6px; border-radius:4px; white-space:pre-wrap;"></pre>
              </div>
              <div>
                <div style="font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:4px;">Yours (editor)</div>
                <pre id="conflict-ours" style="margin:0; max-height:180px; overflow:auto; font-size:11px; background:#0f172a; padding:6px; border-radius:4px; white-space:pre-wrap;"></pre>
              </div>
              <div>
                <div style="font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:4px;">Disk (current)</div>
                <pre id="conflict-theirs" style="margin:0; max-height:180px; overflow:auto; font-size:11px; background:#0f172a; padding:6px; border-radius:4px; white-space:pre-wrap;"></pre>
              </div>
            </div>
            <div style="display:flex; gap:8px; margin-top:10px; justify-content:flex-end;">
              <button class="btn btn-sm" id="btn-conflict-theirs" onclick="resolveSourceConflict('theirs')">Take Disk</button>
              <button class="btn btn-sm" id="btn-conflict-merged" onclick="resolveSourceConflict('merged')">Use Merged</button>
              <button class="btn btn-sm btn-primary" id="btn-conflict-mine" onclick="resolveSourceConflict('mine')">Keep Mine</button>
            </div>
          </div>
        </div>
      </div>
    </main>

    <aside class="sidebar inspector-sidebar">
      <div class="panel-section">
        <div class="panel-section-title" id="inspector-section-title">Element Inspector</div>
        <div id="inspector-header" style="font-size: 12px; color: var(--text-muted); font-family: monospace;">No element selected</div>
      </div>

      <div class="inspector-scroll" id="inspector-body">
        <div class="empty-state">Select an element on canvas or tree to edit its properties & styles.</div>
      </div>
    </aside>
  </div>

  <script>
    // The capability token rides on EVERY Studio API call. In the desktop
    // the server gates reads as well as writes (F-31/GAP-SEC-04), so one
    // missed header would silently break that surface (the Explorer's
    // "Loading project files..." state). Wrap fetch once at boot: every
    // same-origin /__nova_api/ request carries the header automatically.
    (function () {
      var origFetch = window.fetch ? window.fetch.bind(window) : null;
      if (!origFetch) return;
      window.fetch = function (input, init) {
        try {
          var url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/__nova_api/') !== -1 && window.__NOVA_CAPABILITY__) {
            init = init || {};
            var headers = init.headers;
            var plain = true;
            try { plain = !(headers instanceof Headers); } catch (e) { plain = true; }
            if (plain) {
              var obj = Object.assign({}, headers || {});
              if (!obj['x-nova-capability']) obj['x-nova-capability'] = window.__NOVA_CAPABILITY__;
              init.headers = obj;
            } else {
              if (!headers.has('x-nova-capability')) headers.set('x-nova-capability', window.__NOVA_CAPABILITY__);
              init.headers = headers;
            }
          }
        } catch (e) { /* never break a call because of the wrapper */ }
        return origFetch(input, init);
      };
    })();

    let activeDoc = null;
    let selectedId = null;
    let canUndo = false;
    let canRedo = false;

    let activeInspectorTab = 'properties';
    let liveState = {};
    let projectStateDefs = [];
    let projectPropsDefs = [];

    let customComponents = [];
    const THEME_PRESETS = [{"name":"midnight","label":"Midnight","description":"The Nova default: deep navy with a cyan accent.","light":{"primaryColor":"#0284c7","secondaryColor":"#6366f1","accentColor":"#f59e0b","backgroundColor":"#f8fafc","surfaceColor":"#ffffff","textColor":"#0f172a","borderColor":"#e2e8f0","mutedColor":"#64748b","onPrimaryColor":"#ffffff"},"dark":{"primaryColor":"#38bdf8","secondaryColor":"#818cf8","accentColor":"#ec4899","backgroundColor":"#0f172a","surfaceColor":"#1e293b","textColor":"#f8fafc","borderColor":"#334155","mutedColor":"#94a3b8","onPrimaryColor":"#0f172a"}},{"name":"ocean","label":"Ocean","description":"Cool cyan and teal on a deep sea-blue background.","light":{"primaryColor":"#0369a1","secondaryColor":"#0284c7","accentColor":"#0d9488","backgroundColor":"#f0f9ff","surfaceColor":"#ffffff","textColor":"#0c4a6e","borderColor":"#bae6fd","mutedColor":"#0369a1","onPrimaryColor":"#ffffff"},"dark":{"primaryColor":"#22d3ee","secondaryColor":"#38bdf8","accentColor":"#2dd4bf","backgroundColor":"#082f49","surfaceColor":"#0c4a6e","textColor":"#ecfeff","borderColor":"#155e75","mutedColor":"#7dd3fc","onPrimaryColor":"#082f49"}},{"name":"forest","label":"Forest","description":"Emerald and lime on a quiet, natural dark green.","light":{"primaryColor":"#047857","secondaryColor":"#4d7c0f","accentColor":"#b45309","backgroundColor":"#f0fdf4","surfaceColor":"#ffffff","textColor":"#14532d","borderColor":"#bbf7d0","mutedColor":"#3f6212","onPrimaryColor":"#ffffff"},"dark":{"primaryColor":"#34d399","secondaryColor":"#a3e635","accentColor":"#fbbf24","backgroundColor":"#0b1f16","surfaceColor":"#132e22","textColor":"#ecfdf5","borderColor":"#1f4d38","mutedColor":"#86efac","onPrimaryColor":"#0b1f16"}},{"name":"sunset","label":"Sunset","description":"Warm orange and rose, with a gold accent.","light":{"primaryColor":"#c2410c","secondaryColor":"#be185d","accentColor":"#a16207","backgroundColor":"#fff7ed","surfaceColor":"#ffffff","textColor":"#431407","borderColor":"#fed7aa","mutedColor":"#9a3412","onPrimaryColor":"#ffffff"},"dark":{"primaryColor":"#fb923c","secondaryColor":"#f472b6","accentColor":"#facc15","backgroundColor":"#1c1017","surfaceColor":"#2b1a24","textColor":"#fff7ed","borderColor":"#5b2d3e","mutedColor":"#fdba74","onPrimaryColor":"#1c1017"}},{"name":"mono","label":"Mono","description":"A neutral greyscale preset for content-first pages.","light":{"primaryColor":"#171717","secondaryColor":"#525252","accentColor":"#737373","backgroundColor":"#fafafa","surfaceColor":"#ffffff","textColor":"#171717","borderColor":"#e5e5e5","mutedColor":"#737373","onPrimaryColor":"#ffffff"},"dark":{"primaryColor":"#e5e5e5","secondaryColor":"#a3a3a3","accentColor":"#737373","backgroundColor":"#0a0a0a","surfaceColor":"#171717","textColor":"#fafafa","borderColor":"#262626","mutedColor":"#a3a3a3","onPrimaryColor":"#0a0a0a"}}];
    let currentTheme = 'dark';
    let currentThemePreset = '';
    let currentThemeTokens = {
      primaryColor: '#38bdf8',
      secondaryColor: '#818cf8',
      accentColor: '#ec4899',
      backgroundColor: '#0f172a',
      borderRadius: '8px',
      animation: {
        enabled: false,
        type: 'liquid-mesh',
        speed: 12,
        fluidity: 40
      }
    };

    let activeDrag = null;

    function themePresetByName(name) {
      for (var i = 0; i < THEME_PRESETS.length; i++) {
        if (THEME_PRESETS[i].name === name) return THEME_PRESETS[i];
      }
      return null;
    }

    function themePreviewMode() {
      if (currentTheme === 'light') return 'light';
      if (currentTheme === 'dark') return 'dark';
      try {
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      } catch (e) {
        return 'dark';
      }
    }

    function setThemeMode(mode) {
      currentTheme = mode;
      var preset = themePresetByName(currentThemePreset);
      if (preset) {
        currentThemeTokens = Object.assign({}, currentThemeTokens, preset[themePreviewMode()], {
          animation: currentThemeTokens.animation
        });
      }
      renderThemeInspector();
    }

    function applyThemePreset(name) {
      var preset = themePresetByName(name);
      if (!preset) return;
      currentThemePreset = preset.name;
      currentThemeTokens = Object.assign({}, currentThemeTokens, preset[themePreviewMode()], {
        animation: currentThemeTokens.animation
      });
      renderThemeInspector();
    }

    function startPaletteDrag(e, elementType) {
      activeDrag = { type: 'palette_insert', elementType };
      if (e && e.dataTransfer) {
        e.dataTransfer.setData('text/plain', elementType);
        e.dataTransfer.effectAllowed = 'copy';
      }
      sendToPreview({ type: 'nova:parent_drag_start', drag: activeDrag });
    }

    function startNodeDrag(e, nodeId) {
      activeDrag = { type: 'node_move', nodeId };
      if (e && e.dataTransfer) {
        e.dataTransfer.setData('text/plain', nodeId);
        e.dataTransfer.effectAllowed = 'move';
      }
      sendToPreview({ type: 'nova:parent_drag_start', drag: activeDrag });
    }

    function endDrag(e) {
      activeDrag = null;
      document.querySelectorAll('.tree-node').forEach(n => {
        n.classList.remove('dragging', 'drop-before', 'drop-after', 'drop-inside');
      });
      sendToPreview({ type: 'nova:parent_drag_end' });
    }

    const treeContainer = document.getElementById('tree-container');
    const customPaletteSection = document.getElementById('custom-palette-section');
    const customPaletteGrid = document.getElementById('custom-palette-grid');
    const inspectorBody = document.getElementById('inspector-body');
    const inspectorHeader = document.getElementById('inspector-header');
    const inspectorSectionTitle = document.getElementById('inspector-section-title');
    const tabBtnProperties = document.getElementById('tab-btn-properties');
    const tabBtnState = document.getElementById('tab-btn-state');
    const tabBtnTimeline = document.getElementById('tab-btn-timeline');
    const tabBtnMotion = document.getElementById('tab-btn-motion');
    const tabBtnTheme = document.getElementById('tab-btn-theme');
    const routePillsContainer = document.getElementById('route-pills-container');
    const previewFrame = document.getElementById('preview-frame');
    // GAP-SEC-04 Phase B: with ?desktop=1 (the Tauri shell) the preview runs
    // in its own window and origin; the Studio talks to it through the
    // server relay instead of the embedded iframe.
    const desktopPreview = /(?:\?|&)desktop=1(?:&|$)/.test(window.location.search);
    // The separate preview window only exists when the boot bound something
    // previewable. Ask the relay whether it actually connected; if it did
    // not, fall back to the embedded iframe (the same Browser view as a
    // plain browser boot) instead of telling the author to use a window
    // that does not exist.
    var previewViaRelay = desktopPreview;
    function useEmbeddedPreview() {
      previewViaRelay = false;
      if (previewFrame) previewFrame.style.display = '';
      var note = document.getElementById('desktop-preview-note');
      if (note && note.parentElement) note.parentElement.removeChild(note);
    }
    if (desktopPreview) {
      previewFrame.style.display = 'none';
      const note = document.createElement('div');
      note.id = 'desktop-preview-note';
      note.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#94a3b8;font-size:0.9rem;text-align:center;padding:2rem;pointer-events:none;';
      note.textContent = 'The preview is open in its own window. Click elements there to edit them here.';
      if (previewFrame.parentElement) previewFrame.parentElement.appendChild(note);
      var peersTries = 0;
      var peersPoll = setInterval(function () {
        peersTries++;
        fetch('/__nova_preview/peers').then(function (r) { return r.json(); }).then(function (data) {
          if (data && Number(data.preview) > 0) { clearInterval(peersPoll); return; }
          if (peersTries >= 8) { clearInterval(peersPoll); useEmbeddedPreview(); }
        }).catch(function () {
          if (peersTries >= 8) { clearInterval(peersPoll); useEmbeddedPreview(); }
        });
      }, 500);
    }
    function sendToPreview(msg) {
      if (desktopPreview && previewViaRelay) {
        fetch('/__nova_preview/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'studio', message: msg })
        }).catch(function () {});
        return;
      }
      if (previewFrame && previewFrame.contentWindow) {
        previewFrame.contentWindow.postMessage(msg, '*');
      }
    }
    if (desktopPreview) {
      try {
        const relay = new EventSource('/__nova_preview/events?role=studio');
        relay.onmessage = function (event) {
          let msg;
          try { msg = JSON.parse(event.data); } catch (err) { return; }
          if (msg.type === 'nova:overflow_result') {
            applyOverflowBadge(!!msg.overX, !!msg.overY);
            return;
          }
          // Reuse the iframe message handler verbatim: relay messages are
          // dispatched as if they came from the embedded preview.
          try {
            window.dispatchEvent(new MessageEvent('message', {
              data: msg,
              origin: window.location.origin,
              source: previewFrame.contentWindow
            }));
          } catch (err) {}
        };
      } catch (err) {}
    }

    function reloadPreview() {
      if (desktopPreview) {
        sendToPreview({ type: 'nova:reload' });
        return;
      }
      if (previewFrame) previewFrame.src = previewFrame.src;
    }

    // Blur-up placeholders in the preview (LQIP): every local image of the
    // preview asks the server for a tiny placeholder and shows it, on top of
    // the dominant colour, until the real image has loaded.
    const lqipSeen = new WeakSet();
    let lqipEnabled = true;

    // ------------------------------------------------------------------
    // VS Code-style shell: menus, activity bar, file explorer, nav history.
    // ------------------------------------------------------------------

    function menuAction(fn) {
      closeAllMenus();
      try { fn(); } catch (err) { console.error(err); }
    }
    function clickBtn(id) {
      const btn = document.getElementById(id);
      if (btn) btn.click();
    }
    function closeAllMenus() {
      document.querySelectorAll('.menu.open').forEach(m => {
        m.classList.remove('open');
        const b = m.querySelector('.menu-btn');
        if (b) b.setAttribute('aria-expanded', 'false');
      });
      document.querySelectorAll('.submenu').forEach(s => { if (s.style.display === 'block') s.style.display = ''; });
    }
    function showAbout() {
      showStudioModal('About Nova Studio',
        '<p><strong>Nova Studio</strong> — the visual engine for the Nova platform.</p>' +
        '<p style="color:#8b8b8b;">Projects are self-hosted; nothing leaves the machine.</p>');
    }
    function editorExec(cmd) {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      if (cmd === 'selectAll') { ta.select(); return; }
      if (cmd === 'paste') {
        if (!ensureEditableEditor()) return;
        // execCommand('paste') is blocked by the browser: use the async
        // clipboard API and land the text at the cursor.
        try {
          navigator.clipboard.readText().then((text) => {
            if (!text) return;
            const start = ta.selectionStart;
            const end = ta.selectionEnd;
            ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
            ta.setSelectionRange(start + text.length, start + text.length);
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          }, () => toast('Paste needs the clipboard permission — use Ctrl+V.'));
        } catch (e) { toast('Paste needs the clipboard permission — use Ctrl+V.'); }
        return;
      }
      try { document.execCommand(cmd); } catch (e) {}
    }
    function editorUndo() {
      const ta = getTa();
      if (ta && document.activeElement === ta) {
        ta.focus();
        try { document.execCommand('undo'); } catch (e) {}
        return;
      }
      clickBtn('btn-undo');
    }
    function editorRedo() {
      const ta = getTa();
      if (ta && document.activeElement === ta) {
        ta.focus();
        try { document.execCommand('redo'); } catch (e) {}
        return;
      }
      clickBtn('btn-redo');
    }
    function editorSelectLine() {
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      if (!ta) return;
      ta.focus();
      const value = ta.value;
      let start = value.lastIndexOf('\n', ta.selectionStart - 1) + 1;
      let end = value.indexOf('\n', ta.selectionEnd);
      if (end === -1) end = value.length;
      ta.setSelectionRange(start, end);
    }
    function editorPrompt(cmd) {
      // VS Code-style find/replace widget for the current file.
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      const isReplace = cmd === 'replace';
      const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      showStudioModal(isReplace ? 'Replace' : 'Find',
        '<label><span>Find</span><input type="text" id="find-q" value="' + escapeHtml(sel.length < 120 ? sel : '') + '"></label>' +
        (isReplace
          ? '<label><span>Replace with</span><input type="text" id="find-r" value=""></label>'
          : '') +
        '<div class="modal-actions">' +
        (isReplace
          ? '<button class="btn btn-sm" id="find-replace-one">Replace</button><button class="btn btn-sm" id="find-replace-all">Replace All</button>'
          : '<button class="btn btn-sm btn-primary" id="find-next">Find Next</button>') +
        '</div>' +
        '<div class="modal-status" id="find-status"></div>');
      const q = document.getElementById('find-q');
      q.focus();
      q.select();
      const findNext = () => {
        const query = q.value;
        if (!query) { document.getElementById('find-status').textContent = 'Type what to find.'; return; }
        const idx = ta.value.indexOf(query, ta.selectionEnd);
        const wrap = idx === -1 ? ta.value.indexOf(query) : idx;
        if (wrap === -1) { document.getElementById('find-status').textContent = 'No matches for "' + query + '".'; return; }
        ta.focus();
        ta.setSelectionRange(wrap, wrap + query.length);
        document.getElementById('find-status').textContent = 'Found at index ' + wrap + (idx === -1 ? ' (wrapped)' : '') + '.';
      };
      if (!isReplace) {
        document.getElementById('find-next').addEventListener('click', findNext);
        q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); findNext(); } });
        return;
      }
      const r = document.getElementById('find-r');
      const replaceOne = () => {
        if (!ensureEditableEditor()) return;
        const query = q.value;
        const replacement = r.value;
        if (!query) { document.getElementById('find-status').textContent = 'Type what to find.'; return; }
        const sel0 = ta.selectionStart;
        if (ta.value.slice(sel0, ta.selectionEnd) === query) {
          ta.value = ta.value.slice(0, sel0) + replacement + ta.value.slice(ta.selectionEnd);
          ta.setSelectionRange(sel0 + replacement.length, sel0 + replacement.length);
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        findNext();
      };
      document.getElementById('find-replace-one').addEventListener('click', replaceOne);
      document.getElementById('find-replace-all').addEventListener('click', () => {
        if (!ensureEditableEditor()) return;
        const query = q.value;
        if (!query) { document.getElementById('find-status').textContent = 'Type what to find.'; return; }
        const count = ta.value.split(query).length - 1;
        if (!count) { document.getElementById('find-status').textContent = 'No matches for "' + query + '".'; return; }
        ta.value = ta.value.split(query).join(r.value);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('find-status').textContent = 'Replaced ' + count + ' occurrence(s).';
      });
      q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); replaceOne(); } });
    }
    function editorToggleComment() {
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      if (!ta) return;
      if (!ensureEditableEditor()) return;
      ta.focus();
      const value = ta.value;
      let start = value.lastIndexOf('\n', ta.selectionStart - 1) + 1;
      let end = value.indexOf('\n', ta.selectionEnd);
      if (end === -1) end = value.length;
      const line = value.slice(start, end);
      const commented = line.trimStart().startsWith('//');
      const replacement = commented
        ? line.replace(/(^\s*)\/\/ ?/, '$1')
        : line.replace(/^(\s*)/, '$1// ');
      ta.value = value.slice(0, start) + replacement + value.slice(end);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorGoToLine() {
      const ta = getTa();
      if (!ta) return;
      showStudioModal('Go to Line/Column',
        '<label><span>Line : Column</span><input type="text" id="goto-line-input" placeholder="1:1"></label>' +
        '<div class="modal-actions"><button class="btn btn-sm btn-primary" id="goto-line-go">Go</button></div>' +
        '<div class="modal-status" id="goto-line-status"></div>');
      const input = document.getElementById('goto-line-input');
      const value = ta.value;
      const pos = ta.selectionStart;
      const beforeLines = value.slice(0, pos).split('\n');
      input.value = beforeLines.length + ':' + (beforeLines[beforeLines.length - 1].length + 1);
      input.focus();
      input.select();
      const go = () => {
        const parts = input.value.split(':').map((p) => parseInt(p, 10));
        const n = parts[0];
        if (!Number.isFinite(n) || n < 1) { document.getElementById('goto-line-status').textContent = 'Enter a line number (1...' + ta.value.split('\n').length + ').'; return; }
        const lines = ta.value.split('\n');
        const line = lines[Math.min(n, lines.length) - 1] || '';
        let offset = 0;
        for (let i = 0; i < Math.min(n, lines.length) - 1; i++) offset += lines[i].length + 1;
        const col = Number.isFinite(parts[1]) && parts[1] > 1 ? Math.min(parts[1] - 1, line.length) : 0;
        ta.focus();
        ta.setSelectionRange(offset + col, offset + line.length);
        document.getElementById('goto-line-status').textContent = 'Line ' + Math.min(n, lines.length) + ' of ' + lines.length + '.';
      };
      document.getElementById('goto-line-go').addEventListener('click', go);
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } });
    }
    function viewMode(mode) {
      const btns = { canvas: 'btn-view-canvas', split: 'btn-view-split', code: 'btn-view-code' };
      clickBtn(btns[mode]);
    }
    function exportProject() {
      runTerminalCommand('nova export --minify');
    }
    function runTerminalCommand(cmd) {
      // The integrated terminal is real (POST /__nova_api/terminal): open the
      // panel and run the command there. In the desktop shell the terminal
      // lives in the parent window; forward the command there.
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'nova:run_command', command: cmd }, '*');
          return;
        }
      } catch (e) {}
      if (cmd && window.__novaRunTerminal) { window.__novaRunTerminal(cmd); return; }
      alert(cmd ? 'Run in the project terminal:\n  ' + cmd : 'The integrated terminal lives in the desktop shell.');
    }
    function openTerminalPanel() {
      // Terminal > New Terminal (VS Code): show + focus the integrated
      // terminal panel without running anything.
      try {
        if (window.parent && window.parent !== window) {
          if (window.parent.__novaOpenTerminal) {
            window.parent.__novaOpenTerminal();
            return;
          }
          window.parent.postMessage({ type: 'nova:open_terminal' }, '*');
          return;
        }
      } catch (e) {}
      if (window.__novaOpenTerminal) { window.__novaOpenTerminal(); return; }
      toast('The terminal opens with Terminal > New Terminal or Ctrl+Backtick.');
    }

    // --- File > Open Folder (VS Code semantics) -------------------------
    // With unsaved editor changes the switch first asks Save / Do not
    // Save / Cancel (VS Code abstractFileDialogService). Cancel aborts,
    // Save persists the editor source first, then the whole window is
    // rebound to the new folder via POST /__nova_api/open-folder.
    function editorIsDirty() {
      const ta = getTa();
      return !!(ta && activeEditorComponent && ta.value !== editorRawSource);
    }
    // The Tauri shell (desktop) exposes the dialog plugin over the global
    // API; a plain browser does not and falls back to the path-input modal.
    function tauriNativeDialog(options) {
      try {
        // Tauri v2 exposes two shapes: the generated plugin namespace
        // (window.__TAURI.dialog.open) and the raw IPC invoke. Try both so
        // the native file explorer opens whichever way the shell injected
        // the global API; null lets the caller fall back to the path input.
        if (window.__TAURI && window.__TAURI.dialog && typeof window.__TAURI.dialog.open === 'function') {
          return window.__TAURI.dialog.open(options);
        }
        if (window.__TAURI && window.__TAURI.core && typeof window.__TAURI.core.invoke === 'function') {
          return window.__TAURI.core.invoke('plugin:dialog|open', { options: options });
        }
      } catch (e) {}
      return null;
    }
    // POST the picked path; on success navigate back into the studio shell
    // (preserving desktop=1 etc.), opening the returned file when given.
    async function studioOpenPath(userPath) {
      try {
        const res = await fetch('/__nova_api/open-folder', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' },
            window.__NOVA_CAPABILITY__ ? { 'x-nova-capability': window.__NOVA_CAPABILITY__ } : {}),
          body: JSON.stringify({ path: userPath })
        });
        const data = await res.json();
        if (data.success) {
          const target = new URL(window.location.href);
          target.pathname = '/__nova_studio';
          if (data.openFile) target.searchParams.set('file', data.openFile);
          else target.searchParams.delete('file');
          window.location.href = target.href;
          return true;
        }
        toast(data.error || 'Could not open that path.');
        openFolderModal();
        const input = document.getElementById('openfolder-path');
        const status = document.getElementById('openfolder-status');
        if (input) input.value = userPath;
        if (status && data.error) status.textContent = data.error;
      } catch (err) {
        toast(String(err && err.message || err));
      }
      return false;
    }
    function promptOpenFolder() {
      const proceed = function () {
        // Preferred: the server's native Windows folder explorer (no
        // shell-IPC dependency); falls back to the Tauri dialog, then the
        // in-Studio path modal.
        fetch('/__nova_api/pick-folder', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' },
            window.__NOVA_CAPABILITY__ ? { 'x-nova-capability': window.__NOVA_CAPABILITY__ } : {}),
          body: '{}'
        }).then(function (res) { return res.json(); }).then(function (data) {
          if (data.success && typeof data.path === 'string' && data.path) {
            studioOpenPath(data.path);
            return;
          }
          if (data.success) return; // explorer closed without picking
          throw new Error(data.error || 'picker unavailable');
        }).catch(function () {
          const dialog = tauriNativeDialog({ directory: true, multiple: false, title: 'Open Folder' });
          if (dialog) {
            dialog.then(function (picked) {
              if (picked && typeof picked === 'string') studioOpenPath(picked);
            }).catch(function () {});
            return;
          }
          openFolderModal();
        });
      };
      if (editorIsDirty()) {
        showStudioModal('Unsaved Changes',
          '<p>Do you want to save the changes you made to <strong>' + escapeHtml(activeEditorComponent) + '</strong>?</p>' +
          '<p class="modal-status">Your changes will be lost if you do not save them.</p>');
        const actions = document.querySelector('#studio-modal .modal-actions');
        if (actions) actions.innerHTML =
          '<button class="btn btn-sm" id="openfolder-cancel">Cancel</button>' +
          '<button class="btn btn-sm" id="openfolder-discard">Do not Save</button>' +
          '<button class="btn btn-sm btn-primary" id="openfolder-save">Save</button>';
        const cancel = document.getElementById('openfolder-cancel');
        const discard = document.getElementById('openfolder-discard');
        const save = document.getElementById('openfolder-save');
        if (cancel) cancel.addEventListener('click', closeStudioModal);
        if (discard) discard.addEventListener('click', function () { closeStudioModal(); proceed(); });
        if (save) save.addEventListener('click', async function () { await saveEditorSource(); closeStudioModal(); proceed(); });
      } else {
        proceed();
      }
    }
    function openFolderModal() {
      showStudioModal('Open Folder',
        '<p>Enter the path of the Nova project folder to open in this window:</p>' +
        '<input type="text" id="openfolder-path" placeholder="e.g. C:/projects/my-app" style="width:100%;">' +
        '<div class="modal-status" id="openfolder-status"></div>');
      const actions = document.querySelector('#studio-modal .modal-actions');
      if (actions) actions.innerHTML =
        '<button class="btn btn-sm" id="openfolder-cancel">Cancel</button>' +
        '<button class="btn btn-sm btn-primary" id="openfolder-go">Open</button>';
      const cancel = document.getElementById('openfolder-cancel');
      const input = document.getElementById('openfolder-path');
      if (cancel) cancel.addEventListener('click', closeStudioModal);
      const openFolderGo = async function () {
        const folderPath = input ? input.value.trim() : '';
        if (!folderPath) { toast('Enter a folder path.'); return; }
        try {
          const res = await fetch('/__nova_api/open-folder', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' },
              window.__NOVA_CAPABILITY__ ? { 'x-nova-capability': window.__NOVA_CAPABILITY__ } : {}),
            body: JSON.stringify({ path: folderPath })
          });
          const data = await res.json();
          if (data.success) {
            closeStudioModal();
            toast('Opened ' + folderPath);
            window.location.reload();
          } else {
            const status = document.getElementById('openfolder-status');
            if (status) status.textContent = data.error || 'Could not open that folder.';
          }
        } catch (err) {
          const status = document.getElementById('openfolder-status');
          if (status) status.textContent = String(err && err.message || err);
        }
      };
      const goBtn = document.getElementById('openfolder-go');
      if (goBtn) goBtn.addEventListener('click', openFolderGo);
      if (input) {
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); openFolderGo(); } });
        input.focus();
      }
    }
    // File > Close Folder (VS Code): with unsaved changes the same
    // Save / Do not Save / Cancel guard applies, then the window returns
    // to the Welcome page and the folder is forgotten.
    function closeStudioFolder() {
      const proceed = async function () {
        try {
          const res = await fetch('/__nova_api/close-folder', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' },
              window.__NOVA_CAPABILITY__ ? { 'x-nova-capability': window.__NOVA_CAPABILITY__ } : {})
          });
          const data = await res.json();
          if (data.success) {
            const target = new URL(window.location.href);
            target.pathname = '/__nova_studio';
            target.searchParams.delete('file');
            window.location.href = target.href;
          } else {
            toast('Could not close the folder.');
          }
        } catch (err) {
          toast(String(err && err.message || err));
        }
      };
      if (editorIsDirty()) {
        showStudioModal('Unsaved Changes',
          '<p>Do you want to save the changes you made to <strong>' + escapeHtml(activeEditorComponent) + '</strong> before closing the folder?</p>' +
          '<p class="modal-status">Your changes will be lost if you do not save them.</p>');
        const actions = document.querySelector('#studio-modal .modal-actions');
        if (actions) actions.innerHTML =
          '<button class="btn btn-sm" id="openfolder-cancel">Cancel</button>' +
          '<button class="btn btn-sm" id="openfolder-discard">Do not Save</button>' +
          '<button class="btn btn-sm btn-primary" id="openfolder-save">Save</button>';
        const cancel = document.getElementById('openfolder-cancel');
        const discard = document.getElementById('openfolder-discard');
        const save = document.getElementById('openfolder-save');
        if (cancel) cancel.addEventListener('click', closeStudioModal);
        if (discard) discard.addEventListener('click', function () { closeStudioModal(); proceed(); });
        if (save) save.addEventListener('click', async function () { await saveEditorSource(); closeStudioModal(); proceed(); });
      } else {
        proceed();
      }
    }

    // ------------------------------------------------------------------
    // Full VS Code menu behaviour: command palette, modals, editor line
    // surgery, find-in-files, auto-save, zoom/wrap, problems navigation.
    // ------------------------------------------------------------------
    function getTa() {
      return document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
    }
    function ensureEditableEditor() {
      const ta = getTa();
      if (!ta) return false;
      if (ta.readOnly) {
        toast('This file is read-only — Nova editing is for .nv files.');
        return false;
      }
      return true;
    }
    function toast(msg) {
      let el = document.getElementById('nova-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'nova-toast';
        el.style.cssText = 'position:fixed;bottom:44px;right:16px;background:#1f1f1f;border:1px solid #454545;color:#cccccc;font-size:12px;padding:8px 14px;border-radius:6px;z-index:500;box-shadow:0 8px 24px rgba(0,0,0,0.5);transition:opacity 0.3s;opacity:0;';
        document.body.appendChild(el);
      }
      el.textContent = msg;
      el.style.opacity = '1';
      clearTimeout(toast._t);
      toast._t = setTimeout(() => { el.style.opacity = '0'; }, 2600);
    }
    function showStudioModal(title, html) {
      let backdrop = document.getElementById('studio-modal-backdrop');
      if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.id = 'studio-modal-backdrop';
        backdrop.className = 'studio-modal-backdrop';
        backdrop.innerHTML = '<div class="studio-modal" id="studio-modal"></div>';
        backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) closeStudioModal(); });
        document.body.appendChild(backdrop);
      }
      document.getElementById('studio-modal').innerHTML =
        '<h3>' + title + '</h3>' + html +
        '<div class="modal-actions"><button class="btn btn-sm" onclick="closeStudioModal()">Close</button></div>';
      backdrop.classList.add('open');
    }
    function closeStudioModal() {
      const backdrop = document.getElementById('studio-modal-backdrop');
      if (backdrop) backdrop.classList.remove('open');
    }

    // --- Command palette (Ctrl+Shift+P commands / Ctrl+P files) ---
    let paletteItems = [];
    let paletteMode = 'commands';
    function paletteCommands() {
      return [
        { label: 'Save', key: 'Ctrl+S', run: saveEditorSource },
        { label: 'Save As…', run: saveEditorAs },
        { label: 'Revert File', run: () => clickBtn('btn-revert-code') },
        { label: 'New Page Route…', key: 'Ctrl+N', run: promptNewRoute },
        { label: 'New Text File', run: newScratchFile },
        { label: 'Find in Files', key: 'Ctrl+Shift+F', run: editorFindInFiles },
        { label: 'Replace in Files', key: 'Ctrl+Shift+H', run: editorReplaceInFiles },
        { label: 'Go to Line/Column…', key: 'Ctrl+G', run: editorGoToLine },
        { label: 'Go to Bracket', run: editorGoToBracket },
        { label: 'Toggle Line Comment', key: 'Ctrl+/', run: editorToggleComment },
        { label: 'Toggle Block Comment', key: 'Shift+Alt+A', run: editorToggleBlockComment },
        { label: 'Toggle Word Wrap', run: toggleWordWrap },
        { label: 'Zoom In', key: 'Ctrl+=', run: () => editorZoom(1) },
        { label: 'Zoom Out', key: 'Ctrl+-', run: () => editorZoom(-1) },
        { label: 'Reset Zoom', key: 'Ctrl+0', run: () => editorZoom(0) },
        { label: 'Toggle Full Screen', key: 'F11', run: toggleFullscreen },
        { label: 'Toggle Auto Save', run: toggleAutoSave },
        { label: 'Settings', run: openSettingsModal },
        { label: 'Keyboard Shortcuts Reference', run: showShortcutsModal },
        { label: 'Show Problems', key: 'Ctrl+Shift+M', run: showProblems },
        { label: 'Next Problem', key: 'F8', run: () => gotoProblem(1) },
        { label: 'Previous Problem', key: 'Shift+F8', run: () => gotoProblem(-1) },
        { label: 'Last Edit Location', run: goToLastEdit },
        { label: 'View: Browser', key: 'Ctrl+2', run: () => viewMode('canvas') },
        { label: 'View: Code + Browser', key: 'Ctrl+3', run: () => viewMode('split') },
        { label: 'View: Code', key: 'Ctrl+1', run: () => viewMode('code') },
        { label: 'View: Explorer', key: 'Ctrl+Shift+E', run: () => activityShow('explorer') },
        { label: 'View: Elements', run: () => activityShow('elements') },
        { label: 'View: Assets', run: () => activityShow('assets') },
        { label: 'Toggle Primary Side Bar', run: toggleSidebarPanel },
        { label: 'Toggle Secondary Side Bar', run: toggleInspectorPanel },
        { label: 'Reload Canvas', key: 'Ctrl+R', run: () => clickBtn('btn-refresh') },
        { label: 'Run Build', run: () => runTerminalCommand('nova build --minify') },
        { label: 'Run Task: Dev Server', run: () => runTerminalCommand('nova dev') },
        { label: 'Export Project', run: exportProject },
        { label: 'Back', key: 'Alt+←', run: () => navGo(-1) },
        { label: 'Forward', key: 'Alt+→', run: () => navGo(1) },
        { label: 'Documentation', run: showDocumentation },
        { label: 'Welcome', run: showWelcome },
        { label: 'Editor Playground', run: insertPlayground },
        { label: 'Check for Updates…', run: () => runTerminalCommand('nova update') },
        { label: 'About Nova Studio', run: showAbout },
      ];
    }
    function openCommandPalette(mode) {
      paletteMode = mode === 'files' ? 'files' : 'commands';
      let palette = document.getElementById('command-palette');
      if (!palette) {
        palette = document.createElement('div');
        palette.id = 'command-palette';
        palette.className = 'command-palette';
        palette.innerHTML = '<input id="palette-input" type="text" placeholder="Type a command…" oninput="renderPaletteResults()" onkeydown="onPaletteKeydown(event)"><div class="command-palette-list" id="palette-list"></div>';
        document.body.appendChild(palette);
        palette.addEventListener('mousedown', (ev) => ev.stopPropagation());
      }
      const input = document.getElementById('palette-input');
      input.value = '';
      input.placeholder = paletteMode === 'files' ? 'Go to file…' : 'Type a command…';
      palette.classList.add('open');
      renderPaletteResults();
      input.focus();
    }
    function closeCommandPalette() {
      const palette = document.getElementById('command-palette');
      if (palette) palette.classList.remove('open');
    }
    function renderPaletteResults() {
      const query = (document.getElementById('palette-input').value || '').toLowerCase();
      let items;
      if (paletteMode === 'files') {
        items = projectFiles.filter(f => !f.dir).map(f => ({ label: f.path, run: () => openProjectFile(f.path) }));
      } else {
        items = paletteCommands();
      }
      paletteItems = query ? items.filter(i => i.label.toLowerCase().indexOf(query) !== -1) : items;
      const list = document.getElementById('palette-list');
      list.innerHTML = '';
      paletteItems.slice(0, 100).forEach((item, i) => {
        const row = document.createElement('button');
        row.className = 'command-row' + (i === 0 ? ' selected' : '');
        row.innerHTML = '<span>' + escapeHtml(item.label) + '</span>' + (item.key ? '<span class="key">' + item.key + '</span>' : '');
        row.addEventListener('click', () => { closeCommandPalette(); try { item.run(); } catch (err) { console.error(err); } });
        list.appendChild(row);
      });
      if (!paletteItems.length) list.innerHTML = '<div class="empty-state">No matches.</div>';
    }
    function onPaletteKeydown(event) {
      const list = document.getElementById('palette-list');
      const rows = [...list.querySelectorAll('.command-row')];
      if (event.key === 'Escape') { closeCommandPalette(); return; }
      if (event.key === 'Enter') {
        const idx = Math.max(0, rows.findIndex(r => r.classList.contains('selected')));
        if (rows[idx]) rows[idx].click();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        let idx = rows.findIndex(r => r.classList.contains('selected'));
        if (idx === -1) idx = 0;
        else idx = (idx + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        rows.forEach(r => r.classList.remove('selected'));
        if (rows[idx]) { rows[idx].classList.add('selected'); rows[idx].scrollIntoView({ block: 'nearest' }); }
      }
    }
    document.addEventListener('mousedown', (ev) => {
      if (!ev.target.closest('.command-palette')) closeCommandPalette();
    });

    // --- File menu actions ---
    function newScratchFile() {
      const ta = getTa();
      if (!ta) return;
      readOnlyEditorFile = '';
      setEditorNovaActionsEnabled(true);
      ta.value = '// Untitled — scratch buffer. Use File > Save As… to persist.\n';
      ta.readOnly = false;
      editorRawSource = ta.value;
      editorBaseHash = '';
      activeEditorComponent = '';
      if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(ta.value) + '\n';
      updateEditorLineNumbers(ta.value);
      setEditorDirty(false);
      showEditorDiagnostics([]);
      const nameEl = document.getElementById('editor-filename') || document.querySelector('.editor-tab-pill span');
      if (nameEl) nameEl.textContent = 'Untitled';
      viewMode('code');
      ta.focus();
    }
    async function saveEditorAs() {
      const ta = getTa();
      if (!ta) return;
      showStudioModal('Save As',
        '<label><span>Project-relative path</span><input type="text" id="saveas-input" placeholder="notes/todos.md"></label>' +
        '<div class="modal-status" id="saveas-status">Allowed: .json .toml .md .css .js .mjs .ts .txt</div>' +
        '<div class="modal-actions"><button class="btn btn-sm btn-primary" id="saveas-go">Save</button></div>');
      const input = document.getElementById('saveas-input');
      input.focus();
      const save = async () => {
        const relPath = input.value.trim();
        if (!relPath) { document.getElementById('saveas-status').textContent = 'Enter a project-relative path.'; return; }
        try {
          const res = await fetch('/__nova_api/files', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: relPath, content: ta.value })
          });
          const data = await res.json();
          if (!data.success) { document.getElementById('saveas-status').textContent = (data.error || 'Save failed.'); return; }
          closeStudioModal();
          toast('Saved ' + data.path);
          loadFileTree();
          activeTreePath = data.path;
        } catch (err) {
          document.getElementById('saveas-status').textContent = 'Save failed: ' + (err.message || err);
        }
      };
      document.getElementById('saveas-go').addEventListener('click', save);
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); save(); } });
    }
    function newStudioWindow() {
      // VS Code New Window: a fresh window over the SAME project. The
      // new window boots with the centered Welcome screen (?welcome=1).
      const target = new URL(window.location.href);
      target.searchParams.set('welcome', '1');
      window.open(target.href, '_blank');
    }
    function shareCopyLink() {
      try {
        navigator.clipboard.writeText(window.location.href).then(
          () => toast('Studio link copied to the clipboard.'),
          () => prompt('Copy the Studio link:', window.location.href)
        );
      } catch (e) {
        prompt('Copy the Studio link:', window.location.href);
      }
    }
    let autoSaveOn = false;
    let autoSaveTimer = null;
    function toggleAutoSave() {
      autoSaveOn = !autoSaveOn;
      toast('Auto Save ' + (autoSaveOn ? 'on — changes are applied automatically.' : 'off.'));
    }
    function wireAutoSave() {
      const ta = getTa();
      if (!ta) return;
      ta.addEventListener('input', () => {
        if (!autoSaveOn || ta.readOnly || !activeEditorComponent) return;
        clearTimeout(autoSaveTimer);
        autoSaveTimer = setTimeout(() => { if (autoSaveOn) saveEditorSource(); }, 1500);
      });
    }
    wireAutoSave();

    // --- Editor surgery: lines, selection, block comment, bracket ---
    function lineBounds(ta, pos) {
      const value = ta.value;
      const start = value.lastIndexOf('\n', pos - 1) + 1;
      let end = value.indexOf('\n', pos);
      if (end === -1) end = value.length;
      return { start, end };
    }
    function editorMoveLines(dir) {
      const ta = getTa();
      if (!ta) return;
      if (!ensureEditableEditor()) return;
      ta.focus();
      const value = ta.value;
      const first = lineBounds(ta, ta.selectionStart);
      const second = lineBounds(ta, ta.selectionEnd);
      if (dir < 0 && first.start === 0) return;
      if (dir > 0 && second.end === value.length) return;
      const lines = value.split('\n');
      let firstIdx = value.slice(0, first.start).split('\n').length - 1;
      let lastIdx = value.slice(0, second.end).split('\n').length - 1;
      if (dir < 0) {
        const moved = lines.splice(firstIdx - 1, 1)[0];
        lines.splice(lastIdx, 0, moved);
        lastIdx -= 1; firstIdx -= 1;
      } else {
        const moved = lines.splice(lastIdx + 1, 1)[0];
        lines.splice(firstIdx, 0, moved);
        lastIdx += 1; firstIdx += 1;
      }
      const next = lines.join('\n');
      const anchor = next.split('\n').slice(0, firstIdx).join('\n').length + (firstIdx ? 1 : 0);
      const anchorEnd = next.split('\n').slice(0, lastIdx + 1).join('\n').length;
      ta.value = next;
      ta.setSelectionRange(anchor, anchorEnd);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorCopyLines(down) {
      const ta = getTa();
      if (!ta) return;
      if (!ensureEditableEditor()) return;
      ta.focus();
      const value = ta.value;
      const first = lineBounds(ta, ta.selectionStart);
      const second = lineBounds(ta, ta.selectionEnd);
      const block = value.slice(first.start, second.end);
      let next;
      if (down) {
        const nl = value[second.end] === '\n' ? '\n' : '\n' + (second.end === value.length ? '\n' : '');
        next = value.slice(0, second.end) + nl + block + value.slice(second.end + (value[second.end] === '\n' ? 1 : 0));
      } else {
        next = value.slice(0, first.start) + block + '\n' + value.slice(first.start);
      }
      ta.value = next;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorExpandSelection() {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      if (ta.selectionStart === ta.selectionEnd) {
        const value = ta.value;
        let start = ta.selectionStart;
        while (start > 0 && /[\w-]/.test(value[start - 1])) start--;
        let end = ta.selectionEnd;
        while (end < value.length && /[\w-]/.test(value[end])) end++;
        if (start !== end) { ta.setSelectionRange(start, end); return; }
      }
      editorSelectLine();
    }
    function editorToggleBlockComment() {
      const ta = getTa();
      if (!ta) return;
      if (!ensureEditableEditor()) return;
      ta.focus();
      const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      if (!sel) return;
      const wrapped = '/* ' + sel + ' */';
      const unwrapped = sel.replace(/^\/\*\s?/, '').replace(/\s?\*\/$/, '');
      const next = sel.startsWith('/*') ? unwrapped : wrapped;
      ta.value = ta.value.slice(0, ta.selectionStart) + next + ta.value.slice(ta.selectionEnd);
      ta.setSelectionRange(ta.selectionStart, ta.selectionStart + next.length);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorGoToBracket() {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      const value = ta.value;
      const pos = ta.selectionStart;
      const opens = '([{'; const closes = ')]}';
      const scan = (from, dir, ch) => {
        const isOpen = opens.indexOf(ch) !== -1;
        const match = isOpen ? closes[opens.indexOf(ch)] : opens[closes.indexOf(ch)];
        let depth = 0;
        for (let i = from; i >= 0 && i < value.length; i += dir) {
          const c = value[i];
          if (c === ch) depth++;
          else if (c === match) { depth--; if (depth === 0) { ta.setSelectionRange(i, i + 1); return true; } }
        }
        return false;
      };
      const ch = value[pos] || value[pos - 1];
      if (!ch || opens.indexOf(ch) === -1 && closes.indexOf(ch) === -1) { toast('Place the cursor on a bracket.'); return; }
      scan(opens.indexOf(ch) !== -1 ? pos : pos - 1, opens.indexOf(ch) !== -1 ? 1 : -1, ch);
    }

    // --- Find / replace in files ---
    async function editorFindInFiles() {
      showStudioModal('Find in Files',
        '<label><span>Find (case-insensitive)</span><input type="text" id="fif-query"></label>' +
        '<div class="modal-actions"><button class="btn btn-sm btn-primary" id="fif-go">Search</button></div>' +
        '<div class="modal-status" id="fif-status">Text files only (.json .toml .md .css .js .mjs .ts .txt).</div>' +
        '<div id="fif-results" style="max-height:380px;overflow:auto;"></div>');
      const input = document.getElementById('fif-query');
      input.focus();
      const search = async () => {
        const query = input.value;
        if (!query) { document.getElementById('fif-status').textContent = 'Type what to find.'; return; }
        document.getElementById('fif-status').textContent = 'Searching…';
        const lower = query.toLowerCase();
        const results = [];
        const textFiles = projectFiles.filter(f => !f.dir && !f.name.endsWith('.nv'));
        for (const file of textFiles) {
          try {
            const res = await fetch('/__nova_api/files?file=' + encodeURIComponent(file.path));
            if (!res.ok) continue;
            const data = await res.json();
            if (!data.success || typeof data.content !== 'string') continue;
            const lines = data.content.split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().indexOf(lower) !== -1) {
                results.push({ path: file.path, line: i + 1, text: lines[i].trim().slice(0, 120) });
                if (results.length >= 200) break;
              }
            }
          } catch (e) { continue; }
          if (results.length >= 200) break;
        }
        const list = document.getElementById('fif-results');
        list.innerHTML = results.length
          ? results.map(r => '<button class="findinfiles-row" data-path="' + escapeHtml(r.path) + '" data-line="' + r.line + '">' + escapeHtml(r.path + ':' + r.line + '  ' + r.text) + '</button>').join('')
          : '<div class="empty-state">No matches.</div>';
        document.getElementById('fif-status').textContent = results.length + ' match(es)' + (results.length >= 200 ? ' (capped at 200)' : '') + '.';
        list.querySelectorAll('.findinfiles-row').forEach(row => {
          row.addEventListener('click', async () => {
            closeStudioModal();
            await openProjectFile(row.getAttribute('data-path'));
            editorGoToLineAt(parseInt(row.getAttribute('data-line'), 10));
          });
        });
      };
      document.getElementById('fif-go').addEventListener('click', search);
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); search(); } });
    }
    async function editorReplaceInFiles() {
      showStudioModal('Replace in Files',
        '<label><span>Find</span><input type="text" id="rif-find"></label>' +
        '<label><span>Replace with</span><input type="text" id="rif-replace"></label>' +
        '<div class="modal-status" id="rif-status">Writes a *.replaced copy beside each changed file (the originals stay untouched). Text files only.</div>' +
        '<div class="modal-actions"><button class="btn btn-sm btn-primary" id="rif-go">Replace in all files</button></div>');
      const findInput = document.getElementById('rif-find');
      findInput.focus();
      const run = async () => {
        const query = findInput.value;
        if (!query) { document.getElementById('rif-status').textContent = 'Type what to find.'; return; }
        const replacement = document.getElementById('rif-replace').value;
        document.getElementById('rif-status').textContent = 'Replacing…';
        let changed = 0;
        const textFiles = projectFiles.filter(f => !f.dir && !f.name.endsWith('.nv'));
        for (const file of textFiles) {
          try {
            const res = await fetch('/__nova_api/files?file=' + encodeURIComponent(file.path));
            if (!res.ok) continue;
            const data = await res.json();
            if (!data.success || typeof data.content !== 'string') continue;
            if (data.content.indexOf(query) === -1) continue;
            const updated = data.content.split(query).join(replacement);
            const write = await fetch('/__nova_api/files', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: file.path + '.replaced', content: updated })
            });
            if (write.ok) {
              const wd = await write.json();
              if (wd.success) {
                // Overwrite the original through a second write after removing the temp file is
                // not supported by the API; keep the result beside the original and report it.
                changed++;
                toast('Wrote ' + wd.path);
              }
            }
          } catch (e) { continue; }
        }
        loadFileTree();
        document.getElementById('rif-status').textContent = 'Finished — ' + changed + ' file(s) written as *.replaced copies.';
      };
      document.getElementById('rif-go').addEventListener('click', run);
    }
    function editorGoToLineAt(n) {
      const ta = getTa();
      if (!ta) return;
      const lines = ta.value.split('\n');
      const line = lines[Math.min(n, lines.length) - 1] || '';
      let offset = 0;
      for (let i = 0; i < Math.min(n, lines.length) - 1; i++) offset += lines[i].length + 1;
      ta.focus();
      ta.setSelectionRange(offset, offset + line.length);
    }

    // --- Appearance: zoom, wrap, fullscreen ---
    let editorFontSize = 13;
    function editorZoom(delta) {
      const ta = getTa();
      if (!ta) return;
      editorFontSize = delta === 0 ? 13 : Math.min(28, Math.max(9, editorFontSize + delta));
      ta.style.fontSize = editorFontSize + 'px';
      const display = document.getElementById('editor-code-display');
      if (display) display.style.fontSize = editorFontSize + 'px';
      toast('Editor zoom: ' + editorFontSize + 'px');
    }
    let wordWrapOn = true;
    function toggleWordWrap() {
      const ta = getTa();
      if (!ta) return;
      wordWrapOn = !wordWrapOn;
      ta.wrap = wordWrapOn ? 'soft' : 'off';
      ta.style.whiteSpace = wordWrapOn ? 'pre-wrap' : 'pre';
      const highlight = document.querySelector('.editor-highlight');
      if (highlight) highlight.style.whiteSpace = wordWrapOn ? 'pre-wrap' : 'pre';
      toast('Word Wrap ' + (wordWrapOn ? 'on' : 'off'));
    }
    function toggleFullscreen() {
      try {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen();
      } catch (e) {}
    }

    // --- Problems navigation ---
    let lastDiags = [];
    let problemCursor = -1;
    function gotoProblem(dir) {
      if (!lastDiags.length) { toast('No problems.'); return; }
      const step = dir > 0 ? 1 : -1;
      problemCursor = (problemCursor + step + lastDiags.length) % lastDiags.length;
      const d = lastDiags[problemCursor];
      if (d && d.line) editorGoToLineAt(d.line);
      showProblems();
      toast((dir > 0 ? 'Next' : 'Previous') + ' problem ' + (problemCursor + 1) + '/' + lastDiags.length + (d && d.line ? ' — line ' + d.line : ''));
    }
    function showProblems() {
      const rows = lastDiags.length
        ? lastDiags.map((d, i) => '<div style="padding:4px 0;border-bottom:1px solid #333;' + (i === problemCursor ? 'background:#04395e;border-radius:4px;padding:4px 6px;' : '') + '"><strong style="color:' + (d.severity === 'error' ? '#f87171' : '#fbbf24') + ';">' + escapeHtml(String(d.severity || 'warning')) + '</strong> — ' + escapeHtml(String(d.message || '')) + (d.line ? ' <span style="color:#8b8b8b;">(line ' + d.line + ')</span>' : '') + '</div>').join('')
        : '<div class="empty-state">No problems have been detected.</div>';
      showStudioModal('Problems', rows);
    }

    // --- Go: last edit ---
    let lastEditPos = 0;
    function goToLastEdit() {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      const pos = Math.min(lastEditPos, ta.value.length);
      ta.setSelectionRange(pos, pos);
      ta.blur(); ta.focus();
    }
    (function wireLastEdit() {
      const ta = getTa();
      if (!ta) return;
      ta.addEventListener('input', () => { lastEditPos = ta.selectionStart; });
    })();

    // --- Preferences / settings ---
    function openSettingsModal() {
      const ta = getTa();
      const size = editorFontSize;
      showStudioModal('Settings',
        '<label><span>Editor font size</span><input type="number" id="set-font-size" min="9" max="28" value="' + size + '"></label>' +
        '<label><span>Word Wrap</span><select id="set-wordwrap"><option value="on"' + (wordWrapOn ? ' selected' : '') + '>on</option><option value="off"' + (!wordWrapOn ? ' selected' : '') + '>off</option></select></label>' +
        '<label><span>Auto Save</span><select id="set-autosave"><option value="on"' + (autoSaveOn ? ' selected' : '') + '>on</option><option value="off"' + (!autoSaveOn ? ' selected' : '') + '>off</option></select></label>' +
        '<div class="modal-actions"><button class="btn btn-sm btn-primary" id="set-apply">Apply</button></div>'
      );
      document.getElementById('set-apply').addEventListener('click', () => {
        const size = parseInt(document.getElementById('set-font-size').value, 10);
        if (Number.isFinite(size)) {
          editorFontSize = Math.min(28, Math.max(9, size));
          const ta = getTa();
          if (ta) ta.style.fontSize = editorFontSize + 'px';
          const display = document.getElementById('editor-code-display');
          if (display) display.style.fontSize = editorFontSize + 'px';
        }
        if (document.getElementById('set-wordwrap').value === 'on' && !wordWrapOn) toggleWordWrap();
        if (document.getElementById('set-wordwrap').value === 'off' && wordWrapOn) toggleWordWrap();
        if (document.getElementById('set-autosave').value === 'on' && !autoSaveOn) toggleAutoSave();
        if (document.getElementById('set-autosave').value === 'off' && autoSaveOn) toggleAutoSave();
        closeStudioModal();
      });
    }
    function showShortcutsModal() {
      const rows = [
        ['Ctrl+S', 'Apply Code (save + hot reload)'], ['Ctrl+Shift+P', 'Command Palette'], ['Ctrl+P', 'Go to File'],
        ['Ctrl+N', 'New Page Route'], ['Ctrl+G', 'Go to Line'], ['Ctrl+F / Ctrl+H', 'Find / Replace'],
        ['Ctrl+Shift+F / Ctrl+Shift+H', 'Find / Replace in Files'], ['Ctrl+/', 'Toggle Line Comment'],
        ['Ctrl+1 / 2 / 3', 'Code / Browser / Split view'], ['Ctrl+Shift+E', 'Explorer'], ['F8 / Shift+F8', 'Next / Previous Problem'],
        ['Alt+← / Alt+→', 'Navigate Back / Forward'], ['Ctrl+R', 'Reload Canvas'], ['F11', 'Full Screen'],
      ];
      showStudioModal('Keyboard Shortcuts Reference', rows.map(r => '<label><span>' + escapeHtml(r[1]) + '</span><span class="key" style="color:#8b8b8b;">' + r[0] + '</span></label>').join(''));
    }

    // --- Help menu ---
    function showWelcome() {
      showStudioModal('Welcome to Nova Studio',
        '<p>The visual engine for the Nova platform: drag elements onto the canvas, or press <strong>Ctrl+3</strong> to write Nova DSL directly.</p>' +
        '<ul style="margin:6px 0 0 18px; padding:0;">' +
        '<li><strong>Canvas</strong> — click a node to select it, drag to move, edit text inline.</li>' +
        '<li><strong>Views</strong> — Ctrl+1 Code, Ctrl+2 Browser, Ctrl+3 Split; the Explorer lives at Ctrl+Shift+E.</li>' +
        '<li><strong>Files</strong> — Ctrl+P opens files fast; Ctrl+S applies your source; File > Open Folder switches projects.</li>' +
        '<li><strong>Terminal</strong> — Terminal > New Terminal (or Ctrl+Backtick) opens the integrated panel.</li>' +
        '</ul>' +
        '<p style="margin-top:8px;">Quick starts:</p>' +
        '<ul style="margin:0 0 0 18px; padding:0;">' +
        '<li><button class="findinfiles-row welcome-action" data-act="explorer">Open the Explorer</button></li>' +
        '<li><button class="findinfiles-row welcome-action" data-act="route">Create a new page route</button></li>' +
        '<li><button class="findinfiles-row welcome-action" data-act="playground">Insert a playground sample</button></li>' +
        '<li><button class="findinfiles-row welcome-action" data-act="docs">Read the documentation</button></li>' +
        '</ul>');
      document.querySelectorAll('#studio-modal .welcome-action').forEach(row => {
        row.addEventListener('click', () => {
          const act = row.getAttribute('data-act');
          closeStudioModal();
          if (act === 'explorer') activityShow('explorer');
          else if (act === 'route') promptNewRoute();
          else if (act === 'playground') insertPlayground();
          else showDocumentation();
        });
      });
    }
    function showDocumentation() {
      const docs = projectFiles.filter(f => !f.dir && f.name.endsWith('.md'));
      const html = docs.length
        ? docs.map(f => '<button class="findinfiles-row" data-path="' + escapeHtml(f.path) + '">' + escapeHtml(f.path) + '</button>').join('')
        : '<div class="empty-state">No markdown documentation found in this project.</div>';
      showStudioModal('Documentation', '<div style="max-height:420px;overflow:auto;">' + html + '</div>');
      document.querySelectorAll('#studio-modal .findinfiles-row').forEach(row => {
        row.addEventListener('click', async () => { closeStudioModal(); await openProjectFile(row.getAttribute('data-path')); });
      });
    }
    function insertPlayground() {
      const ta = getTa();
      if (!ta) return;
      if (!ensureEditableEditor()) return;
      ta.value += '\n\ncomponent Playground {\n  render {\n    view(padding: 32, background: "#0f172a", color: "#f8fafc") {\n      text(content: "Hello from the Playground", color: "#38bdf8", font-size: 22)\n      text(content: "Edit this sample and hit Apply Code.", color: "#94a3b8")\n    }\n  }\n}\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      viewMode('code');
      toast('Playground sample appended — press Ctrl+S to apply.');
    }
    function showPrivacy() {
      showStudioModal('Privacy Statement', '<p>Nova Studio is fully self-hosted. Your project files, builds and diagnostics never leave this machine — there is no telemetry, no cloud sync and no analytics.</p>');
    }
    function toggleDevtools() {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'nova:run_command', command: 'devtools' }, '*');
          return;
        }
      } catch (e) {}
      console.info('[Nova] Developer tools are available in the desktop shell (Terminal menu).');
      toast('Developer tools live in the desktop shell.');
    }
    function runActiveFile() {
      const ta = getTa();
      if (!ta || !activeEditorComponent) { toast('Open a .nv file first.'); return; }
      saveEditorSource();
    }

    // --- Menu extras: recent files submenu + toggle checkmarks ---
    document.querySelectorAll('.submenu').forEach(s => s.parentElement.classList.add('has-sub'));
    function fillRecentSubmenu() {
      const sub = document.getElementById('submenu-recent');
      if (!sub) return;
      sub.innerHTML = '';
      const recents = [...new Set(navStack.filter(r => r && r !== '/'))].reverse().slice(0, 8);
      if (!recents.length) {
        const empty = document.createElement('button');
        empty.className = 'menu-item';
        empty.disabled = true;
        empty.textContent = 'No recent locations';
        sub.appendChild(empty);
        return;
      }
      for (const route of recents) {
        const item = document.createElement('button');
        item.className = 'menu-item';
        item.textContent = route;
        item.addEventListener('click', () => menuAction(() => origSwitchRoute(route)));
        sub.appendChild(item);
      }
    }
    function updateMenuChecks() {
      const autosave = document.querySelector('[data-toggle="autosave"]');
      if (autosave) {
        let check = autosave.querySelector('.check');
        if (!check) { check = document.createElement('span'); check.className = 'check'; autosave.prepend(check); }
        check.textContent = autoSaveOn ? '✔' : '';
      }
      const wrap = document.querySelector('[data-toggle="wordwrap"]');
      if (wrap) {
        let check = wrap.querySelector('.check');
        if (!check) { check = document.createElement('span'); check.className = 'check'; wrap.prepend(check); }
        check.textContent = wordWrapOn ? '✔' : '';
      }
    }
    document.querySelectorAll('.menu').forEach(menu => {
      const observer = new MutationObserver(() => {
        if (menu.classList.contains('open')) {
          fillRecentSubmenu();
          updateMenuChecks();
        }
      });
      observer.observe(menu, { attributes: true, attributeFilter: ['class'] });
    });

    // --- Global keyboard shortcuts for the new commands ---
    window.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      // Escape closes open menus (and modals) first.
      if (e.key === 'Escape' && !mod && !e.altKey) {
        if (document.querySelector('.menu.open')) { closeAllMenus(); return; }
        const backdrop = document.getElementById('studio-modal-backdrop');
        if (backdrop && backdrop.classList.contains('open')) { closeStudioModal(); return; }
      }
      if (mod && e.shiftKey && (e.key === 'P' || e.key === 'p')) { e.preventDefault(); openCommandPalette('commands'); return; }
      if (mod && !e.shiftKey && (e.key === 'P' || e.key === 'p')) { e.preventDefault(); openCommandPalette('files'); return; }
      if (mod && e.shiftKey && (e.key === 'F' || e.key === 'f')) { e.preventDefault(); editorFindInFiles(); return; }
      if (mod && e.shiftKey && (e.key === 'M' || e.key === 'm')) { e.preventDefault(); showProblems(); return; }
      if (mod && !e.shiftKey && !e.altKey && (e.key === 'F' || e.key === 'f')) { e.preventDefault(); editorPrompt('find'); return; }
      if (mod && !e.shiftKey && (e.key === 'H' || e.key === 'h')) { e.preventDefault(); editorPrompt('replace'); return; }
      if (mod && !e.shiftKey && (e.key === 'G' || e.key === 'g')) { e.preventDefault(); editorGoToLine(); return; }
      if (mod && !e.shiftKey && !e.altKey && (e.key === 'N' || e.key === 'n')) { e.preventDefault(); promptNewRoute(); return; }
      if (mod && !e.shiftKey && !e.altKey && (e.key === 'W' || e.key === 'w')) { e.preventDefault(); viewMode('canvas'); return; }
      if (mod && !e.shiftKey && !e.altKey && (e.key === 'R' || e.key === 'r')) { e.preventDefault(); clickBtn('btn-refresh'); return; }
      if (e.key === 'F8' && !mod) { e.preventDefault(); gotoProblem(e.shiftKey ? -1 : 1); return; }
      if (e.key === 'F11' && !mod) { e.preventDefault(); toggleFullscreen(); return; }
      if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); navGo(-1); return; }
      if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); navGo(1); return; }
    });

    // Menus open on click; one open at a time; click-away closes. Hover
    // switches between menus when one is already open (VS Code behaviour).
    // Escape closes; arrows/Enter/Home/End navigate per the ARIA menubar
    // pattern.
    function setMenuOpen(menu, open) {
      menu.classList.toggle('open', open);
      const btn = menu.querySelector('.menu-btn');
      if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    document.querySelectorAll('.menu').forEach(menu => {
      const btn = menu.querySelector('.menu-btn');
      if (btn) {
        btn.addEventListener('click', (event) => {
          event.stopPropagation();
          const isOpen = menu.classList.contains('open');
          closeAllMenus();
          if (!isOpen) setMenuOpen(menu, true);
        });
        btn.addEventListener('mouseenter', () => {
          if (document.querySelector('.menu.open') && !menu.classList.contains('open')) {
            closeAllMenus();
            setMenuOpen(menu, true);
          }
        });
        // ArrowDown on the top-level trigger opens the menu and focuses
        // its first item (ARIA menubar pattern).
        btn.addEventListener('keydown', (event) => {
          if (event.key === 'ArrowDown' || event.key === 'Enter') {
            event.preventDefault();
            closeAllMenus();
            setMenuOpen(menu, true);
            const items = menuFocusableItems(menu);
            if (items.length) items[0].focus();
          }
        });
      }
    });
    function menuFocusableItems(menu) {
      return [...menu.querySelectorAll('.menu-dropdown .menu-item, .submenu .menu-item')].filter(el => el.tagName === 'BUTTON' || el.getAttribute('role') === 'menuitem');
    }
    document.querySelectorAll('.menu').forEach(menu => {
      menu.addEventListener('keydown', (event) => {
        const items = menuFocusableItems(menu);
        const active = document.activeElement;
        const idx = items.indexOf(active);
        const menus = [...document.querySelectorAll('.menu')];
        const menuIdx = menus.indexOf(menu);
        const focusItemAt = (i) => { if (items[i]) { event.preventDefault(); items[i].focus(); } };
        if (event.key === 'ArrowDown') {
          if (active === menu.querySelector('.menu-btn')) { focusItemAt(0); return; }
          focusItemAt(idx === -1 ? 0 : (idx + 1) % items.length);
        } else if (event.key === 'ArrowUp') {
          focusItemAt(idx <= 0 ? items.length - 1 : idx - 1);
        } else if (event.key === 'Home') {
          focusItemAt(0);
        } else if (event.key === 'End') {
          focusItemAt(items.length - 1);
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          // In the menubar: switch to the next/previous menu. From an item
          // without a submenu: close and move along the menubar.
          if (active && active.classList && active.classList.contains('has-sub') && active.querySelector(':scope > .submenu') && event.key === 'ArrowRight') return;
          const dir = event.key === 'ArrowRight' ? 1 : -1;
          event.preventDefault();
          closeAllMenus();
          const nextMenu = menus[(menuIdx + dir + menus.length) % menus.length];
          setMenuOpen(nextMenu, true);
          const first = menuFocusableItems(nextMenu)[0];
          if (first) first.focus();
        } else if (event.key === 'Enter' || event.key === ' ') {
          if (active && active.getAttribute('role') === 'menuitem') {
            event.preventDefault();
            const sub = active.querySelector(':scope > .submenu');
            if (sub) {
              sub.style.display = 'block';
              const first = sub.querySelector('.menu-item');
              if (first) first.focus();
            } else {
              active.click();
            }
          }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeAllMenus();
          const btn = menu.querySelector('.menu-btn');
          if (btn) btn.focus();
        }
      });
    });
    document.addEventListener('click', (event) => {
      if (!event.target.closest('.menu')) closeAllMenus();
    });
    // Menu ARIA properties: menubar/menu/menuitem/separator + expanded state.
    (function wireMenuRoles() {
      const menusNav = document.getElementById('menus');
      if (menusNav) menusNav.setAttribute('role', 'menubar');
      document.querySelectorAll('.menu').forEach(menu => {
        const btn = menu.querySelector('.menu-btn');
        if (btn) { btn.setAttribute('role', 'menuitem'); btn.setAttribute('aria-haspopup', 'menu'); btn.setAttribute('aria-expanded', 'false'); }
        const dd = menu.querySelector('.menu-dropdown');
        if (dd) dd.setAttribute('role', 'menu');
      });
      document.querySelectorAll('.menu-item').forEach(item => { if (!item.getAttribute('role')) item.setAttribute('role', 'menuitem'); });
      document.querySelectorAll('.menu-sep').forEach(sep => sep.setAttribute('role', 'separator'));
      document.querySelectorAll('.submenu').forEach(sub => { sub.setAttribute('role', 'menu'); sub.removeAttribute('tabindex'); });
    })();

    // Route navigation history (the back/forward arrows).
    let navStack = ['/'];
    let navIndex = 0;
    let navBrowsing = false;
    const origSwitchRoute = switchRoute;
    switchRoute = function (route) {
      if (!navBrowsing) {
        navStack = navStack.slice(0, navIndex + 1);
        navStack.push(route);
        navIndex = navStack.length - 1;
      }
      updateNavArrows();
      return origSwitchRoute(route);
    };
    function updateNavArrows() {
      const back = document.getElementById('nav-back');
      const forward = document.getElementById('nav-forward');
      if (back) back.disabled = navIndex <= 0;
      if (forward) forward.disabled = navIndex >= navStack.length - 1;
    }
    function navGo(dir) {
      const next = navIndex + dir;
      if (next < 0 || next >= navStack.length) return;
      navIndex = next;
      navBrowsing = true;
      try { origSwitchRoute(navStack[navIndex]); } finally { navBrowsing = false; }
      updateNavArrows();
    }
    updateNavArrows();

    // Layout toggles (the icons at the bar's right edge).
    function toggleSidebarPanel() {
      const bar = document.getElementById('activitybar');
      const sidebar = document.querySelector('.workspace > .sidebar');
      const hidden = !sidebar.classList.contains('hidden');
      sidebar.classList.toggle('hidden', hidden);
      if (bar) bar.classList.toggle('hidden', hidden);
      const btn = document.getElementById('lt-sidebar');
      if (btn) btn.classList.toggle('active', hidden);
    }
    function toggleInspectorPanel() {
      const inspector = document.querySelector('.workspace > .inspector-sidebar');
      if (!inspector) return;
      const hidden = !inspector.classList.contains('hidden');
      inspector.classList.toggle('hidden', hidden);
      const btn = document.getElementById('lt-inspector');
      if (btn) btn.classList.toggle('active', hidden);
    }
    function toggleExplorerElements() {
      const active = document.getElementById('explorer-view').style.display !== 'none';
      activityShow(active ? 'elements' : 'explorer');
    }

    // Activity bar: Explorer / Elements / Assets.
    function activityShow(which) {
      const explorer = document.getElementById('explorer-view');
      const elements = document.getElementById('elements-view');
      if (!explorer || !elements) return;
      const sidebar = document.querySelector('.workspace > .sidebar');
      if (sidebar.classList.contains('hidden')) toggleSidebarPanel();
      explorer.style.display = which === 'explorer' ? 'flex' : 'none';
      elements.style.display = which === 'elements' ? 'flex' : 'none';
      for (const [id, key] of [['ab-explorer', 'explorer'], ['ab-elements', 'elements']]) {
        const btn = document.getElementById(id);
        if (btn) btn.classList.toggle('active', key === which || (which === 'assets' && id === 'ab-assets'));
      }
      if (which === 'assets') {
        explorer.style.display = 'none';
        elements.style.display = 'none';
        openAssetsPanel();
        for (const id of ['ab-explorer', 'ab-elements']) {
          const btn = document.getElementById(id);
          if (btn) btn.classList.remove('active');
        }
      }
    }
    function focusExplorer() {
      const search = document.getElementById('command-search');
      if (search) { search.focus(); search.select(); }
    }

    // The file explorer tree — VS Code-style lazy loading: the visible level
    // renders instantly and each folder's children load on first expand, so
    // opening any folder never shows a long "Loading project files..." state.
    let projectFiles = [];
    let activeTreePath = '';
    async function loadFileTree() {
      // Quick-open (Ctrl+P) still needs the deep file list; load it in the
      // background so it never blocks the Explorer's first paint.
      fetch('/__nova_api/files').then(r => r.json()).then(d => {
        if (d.success) {
          projectFiles = d.files || [];
          const filterEl = document.getElementById('command-search');
          if (filterEl && filterEl.value.trim()) renderFileTree(filterEl.value);
        }
      }).catch(() => {});
      try {
        const res = await fetch('/__nova_api/tree');
        if (!res.ok) { await legacyLoadFileTree(); return; }
        const data = await res.json();
        if (!data.success) { await legacyLoadFileTree(); return; }
        const label = document.getElementById('explorer-root-label');
        if (label) label.textContent = (data.root || 'PROJECT').toUpperCase() + ' — EXPLORER';
        renderTreeLevelInto(document.getElementById('file-tree'), data.entries || [], 0);
      } catch (err) {
        console.error('Failed to load the file tree:', err);
        await legacyLoadFileTree();
      }
    }
    async function legacyLoadFileTree() {
      try {
        const res = await fetch('/__nova_api/files');
        if (!res.ok) return;
        const data = await res.json();
        if (!data.success) return;
        projectFiles = data.files || [];
        const label = document.getElementById('explorer-root-label');
        if (label) label.textContent = (data.root || 'PROJECT').toUpperCase() + ' — EXPLORER';
        renderTreeInto(document.getElementById('file-tree'), buildTree(projectFiles), 0);
      } catch (err) {
        console.error('Failed to load the file tree:', err);
      }
    }
    async function fetchTreeLevel(rel) {
      const url = '/__nova_api/tree' + (rel ? '?dir=' + encodeURIComponent(rel) : '');
      const res = await fetch(url);
      if (!res.ok) return null;
      const data = await res.json();
      if (!data.success) return null;
      return data.entries || [];
    }
    function renderTreeLevelInto(container, entries, depth) {
      if (!container) return;
      container.innerHTML = '';
      const dirs = entries.filter(e => e.dir).sort((a, b) => a.name.localeCompare(b.name));
      const files = entries.filter(e => !e.dir).sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirs) {
        const row = document.createElement('div');
        row.className = 'tree-row';
        row.style.paddingLeft = (10 + depth * 14) + 'px';
        row.title = d.path || d.name;
        row.innerHTML = '<span class="twistie">▸</span><span class="icon">📁</span><span class="tree-label">' + escapeHtml(d.name) + '</span>';
        const children = document.createElement('div');
        children.className = 'tree-children';
        children.hidden = true;
        row.addEventListener('click', async () => {
          children.hidden = !children.hidden;
          row.querySelector('.twistie').textContent = children.hidden ? '▸' : '▾';
          if (!children.hidden && !children.dataset.loaded) {
            children.innerHTML = '<div class="empty-state" style="padding:2px 16px;">Loading…</div>';
            const childEntries = await fetchTreeLevel(d.path);
            children.dataset.loaded = '1';
            renderTreeLevelInto(children, childEntries || [], depth + 1);
          }
        });
        container.appendChild(row);
        container.appendChild(children);
      }
      for (const file of files) {
        const row = document.createElement('button');
        row.className = 'tree-row' + (file.path === activeTreePath ? ' active-file' : '');
        row.style.paddingLeft = (10 + depth * 14) + 'px';
        row.innerHTML = '<span class="twistie"></span><span class="icon">' + fileIcon(file.name) + '</span><span>' + escapeHtml(file.name) + '</span>';
        row.addEventListener('click', () => openProjectFile(file.path, row));
        container.appendChild(row);
      }
    }
    function buildTree(items) {
      const root = { dirs: new Map(), files: [] };
      for (const item of items) {
        const parts = item.path.split('/');
        let node = root;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { dirs: new Map(), files: [] });
          node = node.dirs.get(parts[i]);
        }
        node.files.push(item);
      }
      return root;
    }
    function fileIcon(name) {
      const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
      if (ext === 'nv' || ext === 'nova') return '📄';
      if (ext === 'json' || ext === 'toml') return '⚙';
      if (ext === 'md') return '📘';
      if (ext === 'css') return '🎨';
      if (ext === 'js' || ext === 'mjs' || ext === 'ts') return '📜';
      if (['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'svg'].includes(ext)) return '🖼';
      return '📄';
    }
    function renderTreeInto(container, node, depth) {
      container.innerHTML = '';
      const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
      for (const name of dirNames) {
        const row = document.createElement('div');
        row.className = 'tree-row';
        row.style.paddingLeft = (10 + depth * 14) + 'px';
        row.title = name;
        row.innerHTML = '<span class="twistie">▸</span><span class="icon">📁</span><span class="tree-label">' + escapeHtml(name) + '</span>';
        const children = document.createElement('div');
        children.className = 'tree-children';
        children.hidden = true;
        row.addEventListener('click', () => {
          children.hidden = !children.hidden;
          row.querySelector('.twistie').textContent = children.hidden ? '▸' : '▾';
        });
        container.appendChild(row);
        container.appendChild(children);
        renderTreeInto(children, node.dirs.get(name), depth + 1);
      }
      for (const file of node.files.sort((a, b) => a.name.localeCompare(b.name))) {
        const row = document.createElement('button');
        row.className = 'tree-row' + (file.path === activeTreePath ? ' active-file' : '');
        row.style.paddingLeft = (10 + depth * 14) + 'px';
        row.innerHTML = '<span class="twistie"></span><span class="icon">' + fileIcon(file.name) + '</span><span>' + escapeHtml(file.name) + '</span>';
        row.addEventListener('click', () => openProjectFile(file.path, row));
        container.appendChild(row);
      }
    }
    function renderFileTree(filter) {
      const container = document.getElementById('file-tree');
      if (!container) return;
      const items = filter
        ? projectFiles.filter(f => !f.dir && f.path.toLowerCase().indexOf(filter.toLowerCase()) !== -1)
        : projectFiles;
      if (filter) {
        container.innerHTML = '';
        for (const file of items.slice(0, 200)) {
          const row = document.createElement('button');
          row.className = 'tree-row';
          row.title = file.path;
        row.innerHTML = '<span class="twistie"></span><span class="icon">' + fileIcon(file.name) + '</span><span class="tree-label">' + escapeHtml(file.path) + '</span>';
          row.addEventListener('click', () => openProjectFile(file.path, row));
          container.appendChild(row);
        }
        if (!items.length) container.innerHTML = '<div class="empty-state">No files match.</div>';
        return;
      }
      renderTreeInto(container, buildTree(items), 0);
    }
    const BINARY_FILE_EXTENSIONS = new Set([
      'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp', 'tif', 'tiff', 'psd',
      'mp3', 'mp4', 'm4a', 'webm', 'wav', 'ogg', 'flac', 'mov', 'avi', 'mkv',
      'woff', 'woff2', 'ttf', 'otf', 'eot',
      'zip', 'gz', 'tgz', 'tar', 'rar', '7z', 'pdf', 'wasm',
      'glb', 'fbx', 'hdr', 'exr', 'blend', 'bin', 'dat', 'db', 'sqlite',
      'class', 'jar', 'exe', 'dll', 'so', 'dylib', 'node', 'pyc'
    ]);

    function setEditorNovaActionsEnabled(enabled) {
      const applyBtn = document.getElementById('btn-save-code');
      const revertBtn = document.getElementById('btn-revert-code');
      if (applyBtn) {
        applyBtn.disabled = !enabled;
        applyBtn.title = enabled ? 'Apply edits to the running app (Ctrl+S)' : 'Nova editing is for .nv files';
      }
      if (revertBtn) {
        revertBtn.disabled = !enabled;
        revertBtn.title = enabled ? 'Revert to disk state' : 'Nova editing is for .nv files';
      }
      const select = document.getElementById('editor-component-select');
      if (select) select.style.display = enabled ? '' : 'none';
    }

    function renderReadOnlyEditor(text) {
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      const display = document.getElementById('editor-code-display');
      // A queued live analysis or highlight from the previous .nv document
      // must not land on top of a read-only file (it used to overwrite the
      // badge with "N Errors" after opening an asset).
      if (typeof analyzeTimer !== 'undefined' && analyzeTimer) { clearTimeout(analyzeTimer); analyzeTimer = 0; }
      if (typeof highlightRaf !== 'undefined' && highlightRaf) { cancelAnimationFrame(highlightRaf); highlightRaf = 0; }
      if (ta) {
        ta.value = text;
        ta.readOnly = true;
        ta.scrollTop = 0;
        ta.scrollLeft = 0;
      }
      if (display) {
        display.textContent = text;
        display.scrollTop = 0;
        display.scrollLeft = 0;
      }
      if (typeof updateEditorLineNumbers === 'function') {
        updateEditorLineNumbers(text);
      }
      if (typeof setEditorDirty === 'function') {
        setEditorDirty(false);
      }
      if (typeof showEditorDiagnostics === 'function') {
        showEditorDiagnostics([]);
      }
      if (typeof editorGutter !== 'undefined' && editorGutter) {
        editorGutter.scrollTop = 0;
      }
    }

    async function openProjectFile(filePath, rowEl) {
      activeTreePath = filePath;
      document.querySelectorAll('.tree-row.active-file').forEach(r => r.classList.remove('active-file'));
      if (rowEl) rowEl.classList.add('active-file');
      if (/.(nv|nova)$/i.test(filePath)) {
        readOnlyEditorFile = '';
        setEditorNovaActionsEnabled(true);
        await loadEditorSource(filePath);
        const editorMode = document.getElementById('btn-view-code');
        if (editorMode) viewMode('code');
        return;
      }
      setEditorNovaActionsEnabled(false);
      readOnlyEditorFile = filePath;
      const nameEl = document.getElementById('editor-filename') || document.querySelector('.editor-tab-pill span');
      if (nameEl) nameEl.textContent = filePath;
      const ext = (filePath.split('.').pop() || '').toLowerCase();
      if (BINARY_FILE_EXTENSIONS.has(ext)) {
        renderReadOnlyEditor("// " + filePath + "\n// Binary asset \u2014 Nova code editor displays text sources only.\n// Preview this file in the Browser view or open it in an external editor.");
      } else {
        try {
          const res = await fetch('/__nova_api/files?file=' + encodeURIComponent(filePath));
          const data = res.ok ? await res.json() : null;
          if (data && data.success && typeof data.content === 'string') {
            if (data.content.indexOf(String.fromCharCode(0)) !== -1) {
              renderReadOnlyEditor("// " + filePath + "\n// Binary asset \u2014 Nova code editor displays text sources only.\n// Preview this file in the Browser view or open it in an external editor.");
            } else {
              renderReadOnlyEditor(data.content);
            }
          } else {
            renderReadOnlyEditor('// ' + filePath + '\n// The file could not be read' + (res.ok ? '.' : ' (' + res.status + ').'));
          }
        } catch (err) {
          console.error('Failed to open the file:', err);
          renderReadOnlyEditor('// ' + filePath + '\n// Failed to open the file.');
        }
      }
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      editorRawSource = ta ? ta.value : '';
      editorBaseHash = '';
      activeEditorComponent = '';
      const badge = document.getElementById('editor-diagnostics-badge') || document.querySelector('.diag-badge-clean, .diag-badge-error');
      if (badge) { badge.className = 'diag-badge-clean'; badge.textContent = 'Read-only — Nova editing is for .nv files'; }
      const editorMode = document.getElementById('btn-view-code');
      if (editorMode) viewMode('code');
    }
    function onCommandSearch(value) {
      renderFileTree(value.trim());
      if (value.trim()) activityShow('explorer');
    }
    function onSearchKeydown(event) {
      if (event.key === 'Enter') {
        const first = document.querySelector('#file-tree .tree-row');
        if (first) first.click();
      }
    }
    loadFileTree();

    function toggleLqip() {
      lqipEnabled = !lqipEnabled;
      const btn = document.getElementById('btn-lqip');
      if (btn) btn.textContent = 'LQIP: ' + (lqipEnabled ? 'on' : 'off');
      if (lqipEnabled) {
        scanPreviewImages();
      } else {
        resetPreviewImages();
      }
    }

    function resetPreviewImages() {
      const frame = document.getElementById('preview-frame');
      const doc = frame && frame.contentDocument;
      if (!doc) return;
      const images = doc.querySelectorAll('img');
      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        img.style.backgroundImage = '';
        img.style.backgroundSize = '';
        img.style.backgroundPosition = '';
        img.style.backgroundRepeat = '';
        img.style.backgroundColor = '';
        img.style.opacity = '';
        img.style.transition = '';
        lqipSeen.delete(img);
      }
    }

    function isRemoteImageSrc(src) {
      return (
        src.indexOf('http://') === 0 ||
        src.indexOf('https://') === 0 ||
        src.indexOf('//') === 0 ||
        src.indexOf('data:') === 0 ||
        src.indexOf('blob:') === 0
      );
    }

    function applyBlurUp(img) {
      if (!img || !lqipEnabled || lqipSeen.has(img)) return;
      const src = img.getAttribute('src');
      if (!src || isRemoteImageSrc(src)) return;
      lqipSeen.add(img);
      const projectPath = src.charAt(0) === '/' ? src.slice(1) : src;
      fetch('/__nova_api/media/lqip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: projectPath }),
      })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (data) {
          if (!data || !data.success || !data.lqip) return;
          img.style.backgroundImage = 'url(' + data.lqip + ')';
          img.style.backgroundSize = 'cover';
          img.style.backgroundPosition = 'center';
          img.style.backgroundRepeat = 'no-repeat';
          img.style.backgroundColor = data.dominantColor || 'transparent';
          img.style.transition = 'opacity 200ms ease-out';
          if (img.complete) {
            // Already loaded (or already failed): the placeholder must not
            // hide it, otherwise a broken image would stay invisible.
            img.style.opacity = '1';
            return;
          }
          img.style.opacity = '0';
          img.addEventListener('load', function () { img.style.opacity = '1'; }, { once: true });
          img.addEventListener('error', function () { img.style.opacity = '1'; }, { once: true });
        })
        .catch(function () {
          // The preview keeps the plain image when no placeholder is available.
        });
    }

    function scanPreviewImages() {
      const frame = document.getElementById('preview-frame');
      const doc = frame && frame.contentDocument;
      if (!doc) return;
      const images = doc.querySelectorAll('img');
      for (let i = 0; i < images.length; i++) applyBlurUp(images[i]);
    }

    if (previewFrame) {
      previewFrame.addEventListener('load', () => {
        setTimeout(() => { if (typeof detectPreviewOverflow === 'function') detectPreviewOverflow(); }, 60);
        scanPreviewImages();
        const doc = previewFrame.contentDocument;
        if (doc && doc.body && !doc.body.__novaLqipObserver) {
          // Images that are added while the preview is running get a
          // placeholder as well.
          const observer = new MutationObserver(function () { scanPreviewImages(); });
          observer.observe(doc.body, { childList: true, subtree: true });
          doc.body.__novaLqipObserver = true;
        }
      });
      // The frame may already be loaded when the Studio is initialised.
      scanPreviewImages();
    }
    const btnUndo = document.getElementById('btn-undo');
    const btnRedo = document.getElementById('btn-redo');
    const btnRefresh = document.getElementById('btn-refresh');
    const memText = document.getElementById('mem-text');
    const memIndicator = document.getElementById('mem-indicator');
    const jobText = document.getElementById('job-text');
    const jobIndicator = document.getElementById('job-indicator');
    const govText = document.getElementById('gov-text');
    const govIndicator = document.getElementById('gov-indicator');

    let stateTimeline = [];
    let currentTimeTravelIndex = -1;
    let isTimelineRecording = true;
    let isTimelinePlaying = false;
    let timelinePlaybackTimer = null;

    let projectRoutes = { '/': ENTRYJS };
    let currentActiveRoute = '/';

    let motionDoc = { animations: [] };
  let currentFonts = [];
    let selectedAnimIndex = -1;
    let motionPreviewTimer = null;

    let currentViewMode = 'split';
    let activeEditorComponent = '';
    let isEditorDirty = false;
    let editorRawSource = '';
    let editorBaseHash = '';
    let pendingConflict = null;
    let readOnlyEditorFile = '';

    const studioStage = document.getElementById('studio-stage');
    const editorWrapper = document.getElementById('editor-wrapper');
    const canvasWrapper = document.getElementById('canvas-wrapper');
    const editorTextarea = document.getElementById('editor-textarea');
    const editorHighlight = document.getElementById('editor-highlight');
    const editorCodeDisplay = document.getElementById('editor-code-display');
    const editorGutter = document.getElementById('editor-gutter');
    const editorFilename = document.getElementById('editor-filename');
    const editorDirtyIndicator = document.getElementById('editor-dirty-indicator');
    const editorComponentSelect = document.getElementById('editor-component-select');
    const editorDiagnosticsBadge = document.getElementById('editor-diagnostics-badge');
    const editorFooter = document.getElementById('editor-footer');
    const editorErrorMsg = document.getElementById('editor-error-msg');
    const btnViewCanvas = document.getElementById('btn-view-canvas');
    const btnViewSplit = document.getElementById('btn-view-split');
    const btnViewCode = document.getElementById('btn-view-code');
    const viewportSizeGroup = document.getElementById('viewport-size-group');

    function setViewMode(mode, btn) {
      currentViewMode = mode;
      document.querySelectorAll('.view-mode-btn').forEach(b => b.classList.remove('active'));
      if (btn) {
        btn.classList.add('active');
      } else {
        if (mode === 'canvas') btnViewCanvas?.classList.add('active');
        else if (mode === 'split') btnViewSplit?.classList.add('active');
        else if (mode === 'code') btnViewCode?.classList.add('active');
      }

      if (studioStage) {
        studioStage.className = 'stage-' + mode;
      }
      if (viewportSizeGroup) {
        viewportSizeGroup.style.display = mode === 'code' ? 'none' : 'flex';
      }

      const canvasWrap = document.getElementById('canvas-wrapper');
      if (canvasWrap) {
        if (mode === 'split') {
          canvasWrap.style.maxWidth = '50%';
        } else if (mode === 'canvas') {
          canvasWrap.style.maxWidth = '100%';
        }
      }

      if (typeof updateCanvasSimulator === 'function') {
        setTimeout(updateCanvasSimulator, 50);
      }

      if (mode === 'split' || mode === 'code') {
        if (!editorRawSource && !readOnlyEditorFile) {
          loadEditorSource();
        }
      }
    }

    function highlightNovaCode(rawCode) {
      if (!rawCode) return '';
      const escaped = rawCode
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

      const tokenRegex = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b(?:component|render|state|props|if|else|for|in)\b)|(\b(?:view|container|card|grid|section|nav|header|footer|main|aside|article|text|heading|link|button|label|input|textarea|select|option|list|item|form|image|video|audio|svg|table|row|cell|[A-Z][a-zA-Z0-9_]*)\b)|(\b[a-zA-Z_][a-zA-Z0-9_]*(?=\s*:))|(\b(?:true|false)\b)|(\b\d+(?:\.\d+)?(?:px|%|vh|vw|s|ms)?\b)|(\{)([a-zA-Z0-9_.]+)(\})|([{}(),;:])/g;

      return escaped.replace(tokenRegex, (match, comment, str, kw, tag, attr, bool, num, bOpen, varName, bClose, punct) => {
        if (comment) return '<span style="color:#64748b;font-style:italic;">' + comment + '</span>';
        if (str) return '<span style="color:#34d399;">' + str + '</span>';
        if (kw) return '<span style="color:#c084fc;font-weight:600;">' + kw + '</span>';
        if (tag) return '<span style="color:#38bdf8;font-weight:600;">' + tag + '</span>';
        if (attr) return '<span style="color:#fbbf24;">' + attr + '</span>';
        if (bool) return '<span style="color:#f43f5e;font-weight:600;">' + bool + '</span>';
        if (num) return '<span style="color:#fb923c;">' + num + '</span>';
        if (varName) return '<span style="color:#94a3b8;">{</span><span style="color:#60a5fa;font-weight:500;">' + varName + '</span><span style="color:#94a3b8;">}</span>';
        if (punct) return '<span style="color:#94a3b8;">' + punct + '</span>';
        return match;
      });
    }

    function updateEditorLineNumbers(text) {
      if (!editorGutter) return;
      const count = text.split('\n').length;
      let s = '';
      for (let i = 1; i <= count; i++) {
        s += i + '\n';
      }
      editorGutter.textContent = s;
    }

    function setEditorDirty(dirty) {
      isEditorDirty = dirty;
      if (editorDirtyIndicator) {
        editorDirtyIndicator.style.display = dirty ? 'inline' : 'none';
      }
    }

    let analyzeTimer = null;
    async function runEditorLiveAnalysis(source) {
      try {
        const res = await fetch('/__nova_api/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: source })
        });
        if (!res.ok || res.status === 413) return;
        const data = await res.json();
        if (data && data.success) {
          showEditorDiagnostics(data.diagnostics || []);
        }
      } catch {
        // analysis is best-effort; never disturb typing
      }
    }

    function scheduleEditorLiveAnalysis(source) {
      if (analyzeTimer) clearTimeout(analyzeTimer);
      analyzeTimer = setTimeout(() => {
        analyzeTimer = 0;
        runEditorLiveAnalysis(source);
      }, 300);
    }

    function showEditorDiagnostics(diags) {
      lastDiags = (diags || []).filter(d => d && (d.line || d.severity === 'error'));
      problemCursor = -1;
      if (!editorDiagnosticsBadge || !editorFooter || !editorErrorMsg) return;
      const errors = (diags || []).filter(d => d.severity === 'error' || !d.severity);
      if (errors.length === 0) {
        editorDiagnosticsBadge.className = 'diag-badge-clean';
        editorDiagnosticsBadge.textContent = '0 Errors';
        editorFooter.style.display = 'none';
        editorErrorMsg.textContent = '';
      } else {
        editorDiagnosticsBadge.className = 'diag-badge-error';
        const first = errors[0];
        editorDiagnosticsBadge.textContent = errors.length + ' Error' + (errors.length > 1 ? 's' : '');
        editorFooter.style.display = 'flex';
        editorErrorMsg.innerHTML = '<strong>' + escapeHtml(first.code || 'Syntax Error') + '</strong>: ' + escapeHtml(first.message || 'Compilation failed');
      }
    }

    async function loadEditorSource(comp) {
      try {
        const targetComp = comp || activeEditorComponent;
        const url = '/__nova_api/source' + (targetComp ? '?component=' + encodeURIComponent(targetComp) : '');
        const res = await fetch(url);
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && typeof data.source === 'string') {
          readOnlyEditorFile = '';
          setEditorNovaActionsEnabled(true);
          editorRawSource = data.source;
          editorBaseHash = typeof data.hash === 'string' ? data.hash : '';
          // componentPath (e.g. src/pages/Home.nv) round-trips through saves;
          // componentName (the stem) stays for the component pill display.
          activeEditorComponent = data.componentPath || data.componentName || '';
          if (editorFilename) editorFilename.textContent = data.fileName || 'App.nv';
          if (editorComponentSelect) editorComponentSelect.value = data.componentName || '';
          if (editorTextarea) { editorTextarea.value = data.source; editorTextarea.readOnly = false; }
          if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(data.source) + '\n';
          updateEditorLineNumbers(data.source);
          setEditorDirty(false);
          showEditorDiagnostics([]);
          hideSourceConflict();
        }
      } catch (err) {
        console.error('Failed to load source:', err);
      }
    }

    async function saveEditorSource() {
      if (!editorTextarea) return;
      if (editorTextarea.readOnly) {
        toast('This file is read-only — Nova editing is for .nv files.');
        return;
      }
      const source = editorTextarea.value;
      const btn = document.getElementById('btn-save-code');
      if (btn) btn.textContent = 'Applying...';
      try {
        const res = await fetch('/__nova_api/source', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source,
            component: activeEditorComponent,
            baseHash: editorBaseHash
          })
        });
        const data = await res.json();
        if (res.status === 409 || data.conflict) {
          showSourceConflict(data);
          if (btn) btn.textContent = 'Resolve Conflict';
          return;
        }
        if (data.success) {
          if (typeof data.source === 'string' && data.source !== source) {
            editorTextarea.value = data.source;
            if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(data.source) + '\n';
            updateEditorLineNumbers(data.source);
          }
          editorRawSource = typeof data.source === 'string' ? data.source : source;
          editorBaseHash = typeof data.hash === 'string' ? data.hash : '';
          setEditorDirty(false);
          showEditorDiagnostics([]);
          hideSourceConflict();
          if (btn) {
            const label = data.adopted ? 'Adopted Disk' : 'Applied!';
            btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg> ' + label;
            setTimeout(() => {
              if (btn) btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg> Apply Code';
            }, 1500);
          }
          loadProject();
          reloadPreview();
        } else {
          showEditorDiagnostics(data.diagnostics || [{ message: data.error || 'Syntax error' }]);
          if (btn) btn.textContent = 'Fix Error';
        }
      } catch (err) {
        console.error('Failed to apply source:', err);
        if (btn) btn.textContent = 'Apply Code';
      }
    }

    function showSourceConflict(data) {
      pendingConflict = data;
      const panel = document.getElementById('editor-conflict');
      if (!panel) return;
      const base = document.getElementById('conflict-base');
      const ours = document.getElementById('conflict-ours');
      const theirs = document.getElementById('conflict-theirs');
      if (base) base.textContent = data.base || '';
      if (ours) ours.textContent = data.ours || '';
      if (theirs) theirs.textContent = data.theirs || '';
      const mergedBtn = document.getElementById('btn-conflict-merged');
      if (mergedBtn) {
        const hasMerge = data.merge && typeof data.merge.text === 'string';
        mergedBtn.style.display = hasMerge ? '' : 'none';
        mergedBtn.textContent = data.merge && data.merge.clean ? 'Use Merged (clean)' : 'Use Merged (markers)';
      }
      panel.style.display = 'block';
      const badge = document.getElementById('editor-diagnostics-badge');
      if (badge) {
        badge.className = 'diag-badge-error';
        badge.textContent = 'Conflict';
      }
      const footer = document.getElementById('editor-footer');
      if (footer) footer.style.display = 'none';
    }

    function hideSourceConflict() {
      pendingConflict = null;
      const panel = document.getElementById('editor-conflict');
      if (panel) panel.style.display = 'none';
    }

    async function resolveSourceConflict(mode) {
      if (!pendingConflict) return;
      let source;
      if (mode === 'mine') {
        source = editorTextarea ? editorTextarea.value : (pendingConflict.ours || '');
      } else if (mode === 'theirs') {
        source = pendingConflict.theirs || '';
      } else {
        source = (pendingConflict.merge && pendingConflict.merge.text) || (editorTextarea ? editorTextarea.value : '');
      }
      try {
        const res = await fetch('/__nova_api/source', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source,
            component: pendingConflict.componentName || activeEditorComponent,
            resolution: mode
          })
        });
        const data = await res.json();
        if (data.success) {
          if (editorTextarea && typeof data.source === 'string') {
            editorTextarea.value = data.source;
            if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(data.source) + '\n';
            updateEditorLineNumbers(data.source);
          }
          editorRawSource = typeof data.source === 'string' ? data.source : source;
          editorBaseHash = typeof data.hash === 'string' ? data.hash : '';
          setEditorDirty(false);
          showEditorDiagnostics(data.diagnostics || []);
          hideSourceConflict();
          loadProject();
          reloadPreview();
        } else if (data.conflict) {
          showSourceConflict(data);
        } else {
          showEditorDiagnostics(data.diagnostics || [{ message: data.error || 'Conflict resolution failed' }]);
        }
      } catch (err) {
        console.error('Failed to resolve conflict:', err);
      }
    }

    function revertEditorSource() {
      if (editorTextarea && editorRawSource !== undefined) {
        editorTextarea.value = editorRawSource;
        if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(editorRawSource) + '\n';
        updateEditorLineNumbers(editorRawSource);
        setEditorDirty(false);
        showEditorDiagnostics([]);
        hideSourceConflict();
      }
    }

    function switchEditorComponent(comp) {
      if (readOnlyEditorFile) return;
      if (isEditorDirty) {
        if (!confirm('You have unsaved changes in ' + (editorFilename?.textContent || 'the current file') + '. Discard and switch?')) {
          if (editorComponentSelect) editorComponentSelect.value = activeEditorComponent;
          return;
        }
      }
      loadEditorSource(comp);
    }

    function renderCustomPalette() {
      if (!customPaletteSection || !customPaletteGrid) return;
      if (customComponents.length === 0) {
        customPaletteSection.style.display = 'none';
        customPaletteGrid.innerHTML = '';
        return;
      }
      customPaletteSection.style.display = 'block';
      let html = '';
      for (const comp of customComponents) {
        html += '<button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, \'' + escapeHtml(comp) + '\')" ondragend="endDrag(event)" style="border-color: rgba(56, 189, 248, 0.3); color: var(--accent);" onclick="insertElement(\'' + escapeHtml(comp) + '\')">+ ' + escapeHtml(comp) + '</button>';
      }
      customPaletteGrid.innerHTML = html;
    }

    function switchInspectorTab(tab) {
      activeInspectorTab = tab;
      tabBtnProperties.classList.toggle('active', tab === 'properties');
      tabBtnState.classList.toggle('active', tab === 'state');
      if (tabBtnTimeline) tabBtnTimeline.classList.toggle('active', tab === 'timeline');
      if (tabBtnMotion) tabBtnMotion.classList.toggle('active', tab === 'motion');
      if (tabBtnTheme) tabBtnTheme.classList.toggle('active', tab === 'theme');

      const inspector = document.querySelector('.workspace > .inspector-sidebar');
      if (inspector && inspector.classList.contains('hidden')) {
        inspector.classList.remove('hidden');
        const btn = document.getElementById('lt-inspector');
        if (btn) btn.classList.remove('active');
      }

      if (tab === 'state') {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'Live State & Props Inspector';
        renderStateInspector();
      } else if (tab === 'timeline') {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'State Timeline & Time-Travel Debugger';
        renderTimelineInspector();
      } else if (tab === 'motion') {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'Motion Timeline & Keyframe Editor';
        loadMotion().then(renderMotionInspector);
      } else if (tab === 'theme') {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'Theme Tokens & Fluid Animation';
        renderThemeInspector();
      } else {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'Element Inspector';
        renderInspector();
      }
    }

    async function loadProject() {
      try {
        const res = await fetch('/__nova_api/project');
        if (!res.ok) return;
        const data = await res.json();
        activeDoc = data.document;
        canUndo = data.canUndo;
        canRedo = data.canRedo;
        projectStateDefs = data.state || [];
        projectPropsDefs = data.props || [];
        customComponents = data.customComponents || [];
        currentTheme = data.theme || 'dark';
        currentThemePreset = typeof data.themePreset === 'string' ? data.themePreset : '';
        currentFonts = Array.isArray(data.fonts) ? data.fonts : [];
        var loadedPreset = themePresetByName(currentThemePreset);
        if (loadedPreset) {
          currentThemeTokens = {
            ...currentThemeTokens,
            ...loadedPreset[themePreviewMode()],
            animation: {
              ...(currentThemeTokens.animation || {}),
              ...((data.themeTokens && data.themeTokens.animation) || {})
            }
          };
        }
        if (data.themeTokens && typeof data.themeTokens === 'object') {
          currentThemeTokens = {
            ...currentThemeTokens,
            ...data.themeTokens,
            animation: {
              ...(currentThemeTokens.animation || {}),
              ...(data.themeTokens.animation || {})
            }
          };
        }

        // Initialize liveState from project state definitions
        for (const st of projectStateDefs) {
          if (liveState[st.name] === undefined) {
            liveState[st.name] = st.initialValue;
          }
        }

        // Initialize baseline state snapshot for timeline
        if (stateTimeline.length === 0) {
          stateTimeline.push({
            id: 'init_' + Date.now(),
            step: 0,
            key: '*',
            value: 'initial',
            oldValue: null,
            action: 'Initial State',
            snapshot: Object.assign({}, liveState),
            timestamp: Date.now()
          });
        }

        await loadRoutes();

        updateToolbar();
        updateMemoryBadge(data.memory);
        renderTree();
        renderCustomPalette();

        if (editorComponentSelect) {
          const prevVal = editorComponentSelect.value;
          let opts = '<option value="APPHTML">ENTRYHTML</option>';
          for (const c of customComponents) {
            opts += '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '.nv</option>';
          }
          editorComponentSelect.innerHTML = opts;
          if (prevVal) {
            editorComponentSelect.value = prevVal;
          }
        }

        if (!isEditorDirty && !readOnlyEditorFile && (currentViewMode === 'split' || currentViewMode === 'code')) {
          loadEditorSource();
        }

        if (activeInspectorTab === 'state') {
          renderStateInspector();
        } else if (activeInspectorTab === 'timeline') {
          renderTimelineInspector();
        } else if (activeInspectorTab === 'motion') {
          loadMotion().then(renderMotionInspector);
        } else if (activeInspectorTab === 'theme') {
          renderThemeInspector();
        } else if (selectedId) {
          renderInspector();
        }

        // Query preview frame for its live state snapshot
        sendToPreview({ type: 'nova:get_state' });
      } catch (err) {
        console.error('Failed to load project:', err);
      }
    }

    async function pollStatus() {
      try {
        const res = await fetch('/__nova_api/status');
        if (!res.ok) return;
        const data = await res.json();
        updateMemoryBadge(data.memory);
        updateJobBadge(data.pipeline);
        updateGovernorBadge(data.governor);
      } catch {}
    }

    function updateJobBadge(pipeline) {
      if (!jobText || !jobIndicator) return;
      if (!pipeline) {
        jobText.textContent = 'pipeline: idle';
        jobIndicator.style.background = 'var(--success)';
        return;
      }
      const running = Number(pipeline.running || 0);
      const queued = Number(pipeline.queued || 0);
      const mode = pipeline.mode === 'child' ? 'worker' : 'inline';
      if (running > 0) {
        jobText.textContent = 'pipeline: compiling';
        jobIndicator.style.background = 'var(--warning)';
      } else if (queued > 0) {
        jobText.textContent = 'pipeline: queued';
        jobIndicator.style.background = 'var(--warning)';
      } else {
        const last = Number(pipeline.lastMs || 0);
        jobText.textContent = 'pipeline: idle (' + mode + ', ' + last.toFixed(0) + ' ms)';
        jobIndicator.style.background = 'var(--success)';
      }
    }

    function updateGovernorBadge(governor) {
      if (!governor) return;
      const mode = governor.mode || 'normal';
      if (mode === 'normal') {
        if (govIndicator) govIndicator.style.background = 'var(--success)';
        if (govText) govText.textContent = 'memory: normal';
        return;
      }
      if (govIndicator) govIndicator.style.background = mode === 'critical' ? 'var(--danger)' : 'var(--warning)';
      if (govText) {
        const released = Number(governor.releasedBytes || 0) / (1024 * 1024);
        govText.textContent = 'memory: ' + mode + ' (-' + released.toFixed(0) + ' MB)';
      }
    }

    function updateMemoryBadge(mem) {
      if (!mem) return;
      const rssMB = parseFloat(mem.rssMB || (mem.rss / (1024 * 1024)).toFixed(2));
      const budgetMB = 100;
      if (!memText || !memIndicator) return;
      memText.textContent = 'RSS: ' + rssMB.toFixed(1) + ' MB / ' + budgetMB + ' MB';
      if (rssMB < 80) {
        memIndicator.style.background = 'var(--success)';
      } else if (rssMB < budgetMB) {
        memIndicator.style.background = 'var(--warning)';
      } else {
        memIndicator.style.background = 'var(--danger)';
      }
    }

    function updateToolbar() {
      btnUndo.disabled = !canUndo;
      btnRedo.disabled = !canRedo;
    }

    function findNode(node, id) {
      if (!node || typeof node === 'string') return null;
      if (node.id === id) return node;
      if (node.children) {
        for (const child of node.children) {
          if (child && typeof child !== 'string') {
            const found = findNode(child, id);
            if (found) return found;
          }
        }
      }
      return null;
    }

    function renderTree() {
      if (!activeDoc) {
        treeContainer.innerHTML = '<div class="empty-state">No active document</div>';
        return;
      }
      treeContainer.innerHTML = '';
      function walk(node, depth) {
        if (!node || typeof node === 'string') return;
        const div = document.createElement('div');
        div.className = 'tree-node' + (node.id === selectedId ? ' selected' : '');
        div.style.paddingLeft = (depth * 14 + 8) + 'px';

        let info = '';
        if (node.attributes) {
          if (node.tag === 'if') info = '(' + (node.attributes.condition || '') + ')';
          else if (node.tag === 'for') info = '(' + (node.attributes.each || 'item') + ' in ' + (node.attributes.in || '') + ')';
          else if (node.attributes.content !== undefined) info = '"' + node.attributes.content + '"';
          else if (node.attributes.label !== undefined) info = '"' + node.attributes.label + '"';
          else if (node.attributes.src !== undefined) info = node.attributes.src;
        }

        const tagDisplay = node.tag || node.type || 'element';
        div.innerHTML = '<span class="tree-node-type">' + escapeHtml(tagDisplay) + '</span>' +
          (info ? '<span class="tree-node-info">' + escapeHtml(info) + '</span>' : '');

        div.onclick = (e) => {
          e.stopPropagation();
          selectNode(node.id);
        };

        if (node.id !== activeDoc.id) {
          div.setAttribute('draggable', 'true');
          div.ondragstart = (e) => {
            e.stopPropagation();
            div.classList.add('dragging');
            startNodeDrag(e, node.id);
          };
          div.ondragend = (e) => {
            e.stopPropagation();
            div.classList.remove('dragging');
            endDrag(e);
          };
        }

        div.ondragover = (e) => {
          if (!activeDrag) return;
          if (activeDrag.type === 'node_move' && activeDrag.nodeId === node.id) return;
          e.preventDefault();
          e.stopPropagation();
          const rect = div.getBoundingClientRect();
          const relY = e.clientY - rect.top;
          const ratio = rect.height > 0 ? relY / rect.height : 0.5;
          const tag = (node.tag || node.type || '').toLowerCase();
          const isContainer = node.id === activeDoc.id || ['view', 'container', 'card', 'component'].includes(tag) || /^[A-Z]/.test(node.tag || '');

          div.classList.remove('drop-before', 'drop-after', 'drop-inside');
          if (isContainer && ratio > 0.25 && ratio < 0.75) {
            div.classList.add('drop-inside');
            div.setAttribute('data-drop-pos', 'inside');
          } else if (ratio < 0.5 && node.id !== activeDoc.id) {
            div.classList.add('drop-before');
            div.setAttribute('data-drop-pos', 'before');
          } else {
            div.classList.add('drop-after');
            div.setAttribute('data-drop-pos', 'after');
          }
        };

        div.ondragleave = (e) => {
          e.stopPropagation();
          div.classList.remove('drop-before', 'drop-after', 'drop-inside');
          div.removeAttribute('data-drop-pos');
        };

        div.ondrop = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const pos = div.getAttribute('data-drop-pos') || 'after';
          div.classList.remove('drop-before', 'drop-after', 'drop-inside');
          div.removeAttribute('data-drop-pos');
          if (activeDrag) {
            handleDropAction(activeDrag, node.id, pos);
          }
          endDrag(e);
        };

        treeContainer.appendChild(div);

        if (node.children) {
          for (const child of node.children) {
            if (child && typeof child !== 'string') {
              walk(child, depth + 1);
            }
          }
        }
      }
      walk(activeDoc, 0);
    }

    function selectNode(id) {
      selectedId = id;
      renderTree();
      renderInspector();
      sendToPreview({ type: 'nova:highlight', id: id });
    }

    function renderInspector() {
      if (activeInspectorTab === 'state') {
        renderStateInspector();
        return;
      }
      if (activeInspectorTab === 'theme') {
        renderThemeInspector();
        return;
      }
      const node = findNode(activeDoc, selectedId);
      if (!node) {
        inspectorHeader.textContent = 'No element selected';
        inspectorBody.innerHTML = '<div class="empty-state">Select an element to inspect.</div>';
        return;
      }

      const rawTag = node.tag || node.type || 'element';
      const tag = rawTag.toLowerCase();
      inspectorHeader.textContent = rawTag + ' (' + node.id + ')';
      const attrs = node.attributes || {};
      const rawStyles = node.styles || {};
      let styles = rawStyles;
      const editingBreakpoint = activeEditBreakpoint && activeEditBreakpoint !== 'base';
      if (editingBreakpoint) {
        const prefix = activeEditBreakpoint + '_';
        styles = { ...rawStyles };
        for (const k of Object.keys(rawStyles)) {
          if (k.length > prefix.length && k.indexOf(prefix) === 0) {
            styles[k.slice(prefix.length)] = rawStyles[k];
          }
        }
      }

      let html = '<div class="panel-section">';
      html += '<div class="panel-section-title">Responsive</div>';
      html += '<div class="field-row"><label class="field-label">Editing</label>' +
        '<select class="field-select" onchange="setEditBreakpoint(this.value)">' +
        '<option value="base"' + (editingBreakpoint ? '' : ' selected') + '>Base (all sizes)</option>' +
        BREAKPOINTS.slice().reverse().map(b => '<option value="' + b.id + '"' + (activeEditBreakpoint === b.id ? ' selected' : '') + '>' + b.label + ' (\u2265' + b.min + 'px)</option>').join('') +
        '</select></div>';
      html += '<div style="font-size:11px; color:var(--text-muted); margin-top:4px;">' +
        (editingBreakpoint
          ? 'Style edits below apply to <b>' + activeEditBreakpoint.toUpperCase() + '</b>. Clear a field to remove the override.'
          : 'Style edits below are the base (all sizes). Pick a breakpoint to author overrides.') +
        '</div>';
      html += '</div>';

      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Attributes</div>';

      if (tag === 'text') {
        html += '<div class="field-row"><label class="field-label">Content</label>' +
          '<input class="field-input" id="attr-content" value="' + escapeHtml(attrs.content !== undefined ? String(attrs.content) : '') + '" onchange="updateAttr(\'content\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      } else if (tag === 'button') {
        html += '<div class="field-row"><label class="field-label">Label</label>' +
          '<input class="field-input" id="attr-label" value="' + escapeHtml(attrs.label !== undefined ? String(attrs.label) : '') + '" onchange="updateAttr(\'label\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      } else if (tag === 'image') {
        html += '<div class="field-row"><label class="field-label">Image URL (src)</label>' +
          '<input class="field-input" id="attr-src" value="' + escapeHtml(attrs.src !== undefined ? String(attrs.src) : '') + '" onchange="updateAttr(\'src\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
        html += '<div class="field-row"><label class="field-label">Alt Text</label>' +
          '<input class="field-input" id="attr-alt" value="' + escapeHtml(attrs.alt !== undefined ? String(attrs.alt) : '') + '" onchange="updateAttr(\'alt\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      } else if (tag === 'if') {
        html += '<div class="field-row"><label class="field-label">Condition</label>' +
          '<input class="field-input" id="attr-condition" value="' + escapeHtml(attrs.condition !== undefined ? String(attrs.condition) : '') + '" placeholder="e.g. isActive or count > 0" onchange="updateAttr(\'condition\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      } else if (tag === 'for') {
        html += '<div class="field-row"><label class="field-label">Variable (each)</label>' +
          '<input class="field-input" id="attr-each" value="' + escapeHtml(attrs.each !== undefined ? String(attrs.each) : 'item') + '" placeholder="item" onchange="updateAttr(\'each\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
        html += '<div class="field-row"><label class="field-label">Collection (in)</label>' +
          '<input class="field-input" id="attr-in" value="' + escapeHtml(attrs.in !== undefined ? String(attrs.in) : '') + '" placeholder="items" onchange="updateAttr(\'in\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      } else {
        html += '<div style="font-size:11px; color:var(--text-muted); margin-bottom: 8px;">No built-in attributes for ' + escapeHtml(rawTag) + '</div>';
      }

      // Render custom attributes if present
      const knownAttrs = new Set(['content', 'label', 'src', 'alt', 'condition', 'each', 'in', 'style', 'onclick']);
      const customAttrKeys = Object.keys(attrs).filter(k => !knownAttrs.has(k.toLowerCase()));
      if (customAttrKeys.length > 0) {
        html += '<div style="font-size:11px; font-weight:600; color:var(--text-muted); margin: 8px 0 4px 0;">Custom Attributes</div>';
        for (const k of customAttrKeys) {
          html += '<div class="field-row"><label class="field-label">' + escapeHtml(k) + '</label>' +
            '<input class="field-input" data-attr-key="' + escapeHtml(k) + '" value="' + escapeHtml(attrs[k] !== undefined ? String(attrs[k]) : '') + '" onchange="updateAttr(this.dataset.attrKey, this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
        }
      }
      html += '</div>';

      // Styles Section
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Layout & Display</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Display</label>' +
        renderSelect('style-display', styles['display'], ['flex', 'block', 'inline-block', 'none'], "updateStyle('display', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Direction</label>' +
        renderSelect('style-flex-direction', styles['flex-direction'], ['column', 'row'], "updateStyle('flex-direction', this.value)") + '</div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Justify</label>' +
        renderSelect('style-justify-content', styles['justify-content'], ['flex-start', 'center', 'flex-end', 'space-between'], "updateStyle('justify-content', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Align Items</label>' +
        renderSelect('style-align-items', styles['align-items'], ['stretch', 'center', 'flex-start', 'flex-end'], "updateStyle('align-items', this.value)") + '</div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Wrap</label>' +
        renderSelect('style-flex-wrap', styles['flex-wrap'], ['nowrap', 'wrap', 'wrap-reverse'], "updateStyle('flex-wrap', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Gap</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['gap'] !== undefined && styles['gap'] !== null ? String(styles['gap']) : '') + '" placeholder="8px" onchange="updateStyle(\'gap\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Position</label>' +
        renderSelect('style-position', styles['position'], ['static', 'relative', 'absolute', 'fixed', 'sticky'], "updateStyle('position', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Overflow</label>' +
        renderSelect('style-overflow', styles['overflow'], ['visible', 'hidden', 'auto', 'scroll'], "updateStyle('overflow', this.value)") + '</div>';
      html += '</div>';
      html += '</div>';

      // Spacing & Sizing
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Spacing & Sizing</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Padding</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['padding'] !== undefined && styles['padding'] !== null ? String(styles['padding']) : '') + '" placeholder="16px" onchange="updateStyle(\'padding\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Margin</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['margin'] !== undefined && styles['margin'] !== null ? String(styles['margin']) : '') + '" placeholder="0px" onchange="updateStyle(\'margin\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Width</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['width'] !== undefined && styles['width'] !== null ? String(styles['width']) : '') + '" placeholder="auto" onchange="updateStyle(\'width\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Height</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['height'] !== undefined && styles['height'] !== null ? String(styles['height']) : '') + '" placeholder="auto" onchange="updateStyle(\'height\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '</div>';
      html += '</div>';

      // Appearance
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Appearance</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Background</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['background'] !== undefined && styles['background'] !== null ? String(styles['background']) : '') + '" placeholder="#ffffff" onchange="updateStyle(\'background\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Text Color</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['color'] !== undefined && styles['color'] !== null ? String(styles['color']) : '') + '" placeholder="#000000" onchange="updateStyle(\'color\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Font Size</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['font-size'] !== undefined && styles['font-size'] !== null ? String(styles['font-size']) : '') + '" placeholder="14px" onchange="updateStyle(\'font-size\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Border Radius</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['border-radius'] !== undefined && styles['border-radius'] !== null ? String(styles['border-radius']) : '') + '" placeholder="4px" onchange="updateStyle(\'border-radius\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '</div>';
      html += '</div>';

      // Typography
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Typography</div>';
      html += '<div class="field-row"><label class="field-label">Font Family</label>' +
        renderSelect('style-font-family', styles['font-family'], ['system-ui', 'serif', 'monospace', 'Georgia', 'Inter'], "updateStyle('font-family', this.value)") + '</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Weight</label>' +
        renderSelect('style-font-weight', styles['font-weight'], ['300', '400', '500', '600', '700', '800'], "updateStyle('font-weight', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Text Align</label>' +
        renderSelect('style-text-align', styles['text-align'], ['left', 'center', 'right', 'justify'], "updateStyle('text-align', this.value)") + '</div>';
      html += '</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Line Height</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['line-height'] !== undefined && styles['line-height'] !== null ? String(styles['line-height']) : '') + '" placeholder="1.5" onchange="updateStyle(\'line-height\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Letter Spacing</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['letter-spacing'] !== undefined && styles['letter-spacing'] !== null ? String(styles['letter-spacing']) : '') + '" placeholder="0.02em" onchange="updateStyle(\'letter-spacing\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '</div>';
      html += '</div>';

      // Borders
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Borders</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Width</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['border-width'] !== undefined && styles['border-width'] !== null ? String(styles['border-width']) : '') + '" placeholder="1px" onchange="updateStyle(\'border-width\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Style</label>' +
        renderSelect('style-border-style', styles['border-style'], ['none', 'solid', 'dashed', 'dotted'], "updateStyle('border-style', this.value)") + '</div>';
      html += '</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Color</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['border-color'] !== undefined && styles['border-color'] !== null ? String(styles['border-color']) : '') + '" placeholder="#e5e7eb" onchange="updateStyle(\'border-color\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Box Shadow</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['box-shadow'] !== undefined && styles['box-shadow'] !== null ? String(styles['box-shadow']) : '') + '" placeholder="0 1px 2px rgba(0,0,0,.1)" onchange="updateStyle(\'box-shadow\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" /></div>';
      html += '</div>';
      html += '</div>';

      // Event & Actions Editor
      const currentOnClick = attrs.onClick !== undefined ? String(attrs.onClick) : (attrs.onclick !== undefined ? String(attrs.onclick) : '');
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Events & Actions</div>';
      html += '<div class="field-row">';
      html += '<label class="field-label">onClick Handler (Action / Expression)</label>';
      html += '<input class="field-input" id="attr-onclick" style="font-family: monospace;" value="' + escapeHtml(currentOnClick) + '" placeholder="e.g. count += 1 or isOpen = !isOpen" onchange="updateAttr(\'onClick\', this.value)" onkeydown="if(event.key===\'Enter\') this.blur()" />';
      html += '</div>';

      // Quick action presets builder
      const firstState = projectStateDefs[0]?.name || Object.keys(liveState)[0] || 'count';
      html += '<div style="font-size:11px; color:var(--text-muted); margin-top:4px;">Quick Action Presets:</div>';
      html += '<div class="action-presets-row">';
      html += '<button type="button" class="action-preset-btn" onclick="updateAttr(\'onClick\', \'' + escapeHtml(firstState) + ' += 1\'); renderInspector();">+' + escapeHtml(firstState) + '</button>';
      html += '<button type="button" class="action-preset-btn" onclick="updateAttr(\'onClick\', \'' + escapeHtml(firstState) + ' -= 1\'); renderInspector();">-' + escapeHtml(firstState) + '</button>';
      html += '<button type="button" class="action-preset-btn" onclick="updateAttr(\'onClick\', \'' + escapeHtml(firstState) + ' = !' + escapeHtml(firstState) + '\'); renderInspector();">Toggle ' + escapeHtml(firstState) + '</button>';
      html += '<button type="button" class="action-preset-btn" onclick="updateAttr(\'onClick\', \'navigate(\'/\')\'); renderInspector();">navigate('/')</button>';
      html += '<button type="button" class="action-preset-btn" style="color: #f87171; border-color: rgba(239, 68, 68, 0.3);" onclick="updateAttr(\'onClick\', \'\'); renderInspector();">Clear</button>';
      html += '</div>';
      html += '</div>';

      // Actions
      if (node.id !== activeDoc.id) {
        html += '<div class="panel-section">';
        html += '<button class="danger-btn" onclick="deleteSelected()">Delete Element</button>';
        html += '</div>';
      }

      inspectorBody.innerHTML = html;
    }

    function renderStateInspector() {
      inspectorHeader.textContent = 'Active Component State';
      let html = '';

      // Reactive State Section
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Reactive State (Live Mutators)</div>';

      const stateKeys = Object.keys(liveState);
      const allKeys = Array.from(new Set([...projectStateDefs.map(s => s.name), ...stateKeys]));

      if (allKeys.length === 0) {
        html += '<div class="empty-state" style="padding: 12px 0;">No state variables declared in this component.</div>';
      } else {
        for (const key of allKeys) {
          const val = liveState[key];
          const def = projectStateDefs.find(s => s.name === key);
          const type = def ? def.type : typeof val;

          html += '<div class="state-item-card">';
          html += '<div class="state-item-header">';
          html += '<span class="state-key-name">state.' + escapeHtml(key) + '</span>';
          html += '<span class="state-type-badge">' + escapeHtml(type) + '</span>';
          html += '</div>';

          if (type === 'boolean' || typeof val === 'boolean') {
            const isChecked = Boolean(val);
            html += '<div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">';
            html += '<span style="font-size:12px; color:var(--text-muted);">' + (isChecked ? 'true' : 'false') + '</span>';
            html += '<button class="btn" data-key="' + escapeHtml(key) + '" data-next="' + (!isChecked) + '" onclick="mutateLiveState(this.dataset.key, this.dataset.next === \'true\', \'boolean\')" style="padding:3px 10px; font-size:11px;">Toggle (' + (!isChecked) + ')</button>';
            html += '</div>';
          } else if (type === 'number' || typeof val === 'number') {
            const numVal = typeof val === 'number' ? val : (parseFloat(val) || 0);
            html += '<div style="display:flex; align-items:center; gap:6px;">';
            html += '<button class="btn" onclick="const inp=this.nextElementSibling; if(inp) mutateLiveState(inp.dataset.key, (parseFloat(inp.value)||0) - 1, \'number\')" style="padding:4px 8px;">-1</button>';
            html += '<input class="field-input" type="number" data-key="' + escapeHtml(key) + '" value="' + numVal + '" onchange="mutateLiveState(this.dataset.key, this.value, \'number\')" onkeydown="if(event.key===\'Enter\') mutateLiveState(this.dataset.key, this.value, \'number\')" style="text-align:center; font-family:monospace;" />';
            html += '<button class="btn" onclick="const inp=this.previousElementSibling; if(inp) mutateLiveState(inp.dataset.key, (parseFloat(inp.value)||0) + 1, \'number\')" style="padding:4px 8px;">+1</button>';
            html += '</div>';
          } else {
            const strVal = val !== undefined ? String(val) : '';
            html += '<div style="display:flex; gap:6px;">';
            html += '<input class="field-input" data-key="' + escapeHtml(key) + '" value="' + escapeHtml(strVal) + '" onchange="mutateLiveState(this.dataset.key, this.value, \'string\')" onkeydown="if(event.key===\'Enter\') mutateLiveState(this.dataset.key, this.value, \'string\')" style="font-family:monospace;" />';
            html += '<button class="btn" onclick="const inp=this.previousElementSibling; if(inp) mutateLiveState(inp.dataset.key, inp.value, \'string\')" style="padding:4px 8px;">Set</button>';
            html += '</div>';
          }
          html += '</div>';
        }
      }
      html += '</div>';

      // Props Section (Read-Only / Component Contract)
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Component Props Contract</div>';
      if (projectPropsDefs.length === 0) {
        html += '<div class="empty-state" style="padding: 12px 0;">No props defined for entry component.</div>';
      } else {
        for (const prop of projectPropsDefs) {
          html += '<div class="state-item-card">';
          html += '<div class="state-item-header">';
          html += '<span class="state-key-name">prop.' + escapeHtml(prop.name) + '</span>';
          html += '<span class="state-type-badge">' + escapeHtml(prop.type) + '</span>';
          html += '</div>';
          if (prop.defaultValue !== undefined) {
            html += '<div style="font-size:11px; color:var(--text-muted); font-family:monospace;">default: ' + escapeHtml(JSON.stringify(prop.defaultValue) ?? '') + '</div>';
          }
          html += '</div>';
        }
      }
      html += '</div>';

      inspectorBody.innerHTML = html;
    }

    function renderThemeInspector() {
      inspectorHeader.textContent = 'Global Project Theme & Fluid Effects';
      let html = '';

      // Theme Mode Section
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Theme Mode</div>';
      html += '<div style="display:flex; gap:8px;">';
      html += '<button type="button" class="btn ' + (currentTheme === 'dark' ? 'active' : '') + '" style="flex:1; padding:6px; ' + (currentTheme === 'dark' ? 'border-color:var(--accent); color:var(--accent); background:rgba(56,189,248,0.1);' : '') + '" onclick="setThemeMode(\'dark\')">Dark Theme</button>';
      html += '<button type="button" class="btn ' + (currentTheme === 'light' ? 'active' : '') + '" style="flex:1; padding:6px; ' + (currentTheme === 'light' ? 'border-color:var(--accent); color:var(--accent); background:rgba(56,189,248,0.1);' : '') + '" onclick="setThemeMode(\'light\')">Light Theme</button>';
      html += '<button type="button" class="btn ' + (currentTheme === 'system' ? 'active' : '') + '" style="flex:1; padding:6px; ' + (currentTheme === 'system' ? 'border-color:var(--accent); color:var(--accent); background:rgba(56,189,248,0.1);' : '') + '" onclick="setThemeMode(\'system\')">Auto</button>';
      html += '</div>';
      html += '</div>';

      // Fixed presets. A preset sets the palette; individual colours below
      // can still override it.
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Theme Presets</div>';
      html += '<div style="display:grid; grid-template-columns:1fr 1fr; gap:6px;">';
      for (var pi = 0; pi < THEME_PRESETS.length; pi++) {
        var preset = THEME_PRESETS[pi];
        var presetPalette = preset[themePreviewMode()];
        var presetActive = currentThemePreset === preset.name;
        html += '<button type="button" class="action-preset-btn" title="' + escapeHtml(preset.description) + '" style="display:flex; align-items:center; gap:6px; padding:6px; ' + (presetActive ? 'border-color:var(--accent); color:var(--accent);' : '') + '" onclick="applyThemePreset(\'' + preset.name + '\')">' +
          '<span style="display:inline-flex; gap:2px; flex:none;">' +
          '<span style="width:8px; height:8px; border-radius:2px; background:' + escapeHtml(presetPalette.primaryColor) + ';"></span>' +
          '<span style="width:8px; height:8px; border-radius:2px; background:' + escapeHtml(presetPalette.secondaryColor) + ';"></span>' +
          '<span style="width:8px; height:8px; border-radius:2px; background:' + escapeHtml(presetPalette.accentColor) + ';"></span>' +
          '</span>' +
          '<span style="font-size:11px;">' + escapeHtml(preset.label) + '</span>' +
          '</button>';
      }
      html += '</div>';
      html += '</div>';

      // Design Token Colors
      const primary = currentThemeTokens.primaryColor || (currentTheme === 'light' ? '#0284c7' : '#38bdf8');
      const secondary = currentThemeTokens.secondaryColor || (currentTheme === 'light' ? '#6366f1' : '#818cf8');
      const accent = currentThemeTokens.accentColor || '#ec4899';
      const bg = currentThemeTokens.backgroundColor || (currentTheme === 'light' ? '#f8fafc' : '#0f172a');
      const radius = currentThemeTokens.borderRadius || '8px';

      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Brand & Theme Colors</div>';

      function renderColorRow(label, key, val) {
        const hex = (val && val.startsWith('#') && val.length === 7) ? val : '#38bdf8';
        return '<div class="field-row">' +
          '<label class="field-label">' + escapeHtml(label) + '</label>' +
          '<div class="color-picker-row">' +
          '<input type="color" class="color-picker-input" value="' + escapeHtml(hex) + '" onchange="currentThemeTokens.' + key + '=this.value; renderThemeInspector();" />' +
          '<input class="field-input" value="' + escapeHtml(val) + '" placeholder="#hex" onchange="currentThemeTokens.' + key + '=this.value; renderThemeInspector();" onkeydown="if(event.key===\'Enter\') this.blur()" style="font-family:monospace;" />' +
          '</div></div>';
      }

      html += renderColorRow('Primary Color', 'primaryColor', primary);
      html += renderColorRow('Secondary Color', 'secondaryColor', secondary);
      html += renderColorRow('Accent Color', 'accentColor', accent);
      html += renderColorRow('Background Color', 'backgroundColor', bg);

      // Border Radius
      html += '<div class="field-row">';
      html += '<label class="field-label">Border Radius</label>';
      html += '<div style="display:flex; flex-wrap:wrap; gap:4px; margin-bottom:6px;">';
      const radiusPresets = ['0px', '4px', '8px', '12px', '16px', '9999px'];
      for (const r of radiusPresets) {
        const isSel = radius === r;
        html += '<button type="button" class="action-preset-btn" style="' + (isSel ? 'border-color:var(--accent); background:var(--accent); color:#0f172a;' : '') + '" onclick="currentThemeTokens.borderRadius=\'' + r + '\'; renderThemeInspector();">' + r + '</button>';
      }
      html += '</div>';
      html += '<input class="field-input" value="' + escapeHtml(radius) + '" placeholder="e.g. 8px" onchange="currentThemeTokens.borderRadius=this.value; renderThemeInspector();" onkeydown="if(event.key===\'Enter\') this.blur()" style="font-family:monospace;" />';
      html += '</div>';
      html += '</div>';

      // Liquid / Fluid Animation Suite
      const anim = currentThemeTokens.animation || { enabled: false, type: 'liquid-mesh', speed: 12, fluidity: 40 };
      const isAnimEnabled = Boolean(anim.enabled);
      const animType = anim.type || 'liquid-mesh';
      const animSpeed = anim.speed !== undefined ? Number(anim.speed) : 12;
      const animFluidity = anim.fluidity !== undefined ? Number(anim.fluidity) : 40;

      html += '<div class="panel-section">';
      html += '<div class="panel-section-title" style="display:flex; justify-content:space-between; align-items:center;">';
      html += '<span>Liquid & Fluid Animation</span>';
      html += '<span style="font-size:10px; color:var(--accent); font-weight:normal;">Zero-GPU Paused</span>';
      html += '</div>';

      html += '<div class="field-row" style="display:flex; align-items:center; justify-content:space-between; background:var(--bg-card); padding:8px 10px; border-radius:6px; border:1px solid var(--border);">';
      html += '<div>';
      html += '<div style="font-size:12px; font-weight:600; color:var(--text-main);">Animation Active</div>';
      html += '<div style="font-size:10px; color:var(--text-muted);">Fluid background movement</div>';
      html += '</div>';
      html += '<label style="position:relative; display:inline-block; width:38px; height:20px; cursor:pointer;">';
      html += '<input type="checkbox" ' + (isAnimEnabled ? 'checked' : '') + ' onchange="currentThemeTokens.animation = currentThemeTokens.animation || {}; currentThemeTokens.animation.enabled = this.checked; renderThemeInspector();" style="opacity:0; width:0; height:0;" />';
      html += '<span style="position:absolute; cursor:pointer; top:0; left:0; right:0; bottom:0; background:' + (isAnimEnabled ? 'var(--accent)' : 'rgba(148,163,184,0.3)') + '; transition:.2s; border-radius:20px;"></span>';
      html += '<span style="position:absolute; height:14px; width:14px; left:' + (isAnimEnabled ? '20px' : '3px') + '; bottom:3px; background:white; transition:.2s; border-radius:50%;"></span>';
      html += '</label>';
      html += '</div>';

      if (isAnimEnabled) {
        html += '<div class="field-row" style="margin-top:10px;">';
        html += '<label class="field-label">Fluid Animation Style</label>';
        html += '<select class="field-select" onchange="currentThemeTokens.animation = currentThemeTokens.animation || {}; currentThemeTokens.animation.type=this.value; renderThemeInspector();">';
        const animOptions = [
          { val: 'liquid-mesh', label: 'Liquid Mesh (Wave Gradients)' },
          { val: 'aurora-flow', label: 'Aurora Flow (Northern Lights)' },
          { val: 'gradient-shift', label: 'Gradient Shift (Linear Wave)' },
          { val: 'pulse-glow', label: 'Pulse Glow (Ambient Liquid Aura)' },
        ];
        for (const opt of animOptions) {
          html += '<option value="' + opt.val + '"' + (animType === opt.val ? ' selected' : '') + '>' + opt.label + '</option>';
        }
        html += '</select>';
        html += '</div>';

        html += '<div class="field-row">';
        html += '<div style="display:flex; justify-content:space-between; margin-bottom:4px;">';
        html += '<label class="field-label" style="margin:0;">Flow Speed (Duration)</label>';
        html += '<span class="range-val-badge">' + animSpeed + 's</span>';
        html += '</div>';
        html += '<div class="range-slider-row">';
        html += '<input type="range" class="range-slider-input" min="4" max="30" step="1" value="' + animSpeed + '" oninput="currentThemeTokens.animation = currentThemeTokens.animation || {}; currentThemeTokens.animation.speed=Number(this.value); this.parentElement.previousElementSibling.querySelector(\'.range-val-badge\').textContent=this.value+\'s\';" />';
        html += '</div>';
        html += '<div style="display:flex; justify-content:space-between; font-size:10px; color:var(--text-muted); margin-top:2px;"><span>Fast (4s)</span><span>Gentle (30s)</span></div>';
        html += '</div>';

        html += '<div class="field-row">';
        html += '<div style="display:flex; justify-content:space-between; margin-bottom:4px;">';
        html += '<label class="field-label" style="margin:0;">Fluidity / Blur Depth</label>';
        html += '<span class="range-val-badge">' + animFluidity + '%</span>';
        html += '</div>';
        html += '<div class="range-slider-row">';
        html += '<input type="range" class="range-slider-input" min="10" max="80" step="5" value="' + animFluidity + '" oninput="currentThemeTokens.animation = currentThemeTokens.animation || {}; currentThemeTokens.animation.fluidity=Number(this.value); this.parentElement.previousElementSibling.querySelector(\'.range-val-badge\').textContent=this.value+\'%\';" />';
        html += '</div>';
        html += '<div style="display:flex; justify-content:space-between; font-size:10px; color:var(--text-muted); margin-top:2px;"><span>Subtle (10%)</span><span>Deep Fluid (80%)</span></div>';
        html += '</div>';
      }

      html += '</div>';

      // Action Buttons: Save & Reset
      html += '<div class="panel-section">';
      html += '<button type="button" class="theme-save-btn" id="save-theme-btn" onclick="saveThemeSettings()">';
      html += '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>';
      html += 'Save Theme to Project';
      html += '</button>';

      html += '<button type="button" class="btn" style="width:100%; margin-top:8px; font-size:11px;" onclick="resetThemeDefaults()">Reset Theme Defaults</button>';
      html += '</div>';

      inspectorBody.innerHTML = html;
    }

    function resetThemeDefaults() {
      currentTheme = 'dark';
      currentThemePreset = '';
      currentThemeTokens = {
        primaryColor: '#38bdf8',
        secondaryColor: '#818cf8',
        accentColor: '#ec4899',
        backgroundColor: '#0f172a',
        surfaceColor: '#1e293b',
        borderColor: '#334155',
        mutedColor: '#94a3b8',
        borderRadius: '8px',
        animation: {
          enabled: false,
          type: 'liquid-mesh',
          speed: 12,
          fluidity: 40
        }
      };
      renderThemeInspector();
    }

    async function saveThemeSettings() {
      try {
        const btn = document.getElementById('save-theme-btn');
        if (btn) btn.innerHTML = 'Saving...';
        const res = await fetch('/__nova_api/theme', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            theme: currentTheme,
            themePreset: currentThemePreset,
            themeTokens: currentThemeTokens
          })
        });
        const data = await res.json();
        if (data.success) {
          if (btn) {
            btn.innerHTML = 'Saved to Project!';
            btn.style.background = 'var(--success)';
            btn.style.color = '#ffffff';
            setTimeout(() => {
              if (btn) {
                btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg> Save Theme to Project';
                btn.style.background = '';
                btn.style.color = '';
              }
            }, 2000);
          }
          reloadPreview();
        }
      } catch (err) {
        console.error('Failed to save theme settings:', err);
      }
    }

    // -----------------------------------------------------------------------
    // Motion timeline editor (GAP-MOT-02)
    // -----------------------------------------------------------------------
    const MOTION_TRIGGERS = ['load', 'scroll', 'hover', 'click', 'focus'];
    const MOTION_EASINGS = ['ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear', 'steps(4, end)'];

    async function loadMotion() {
      try {
        const res = await fetch('/__nova_api/motion');
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.motion && Array.isArray(data.motion.animations)) {
          motionDoc = { animations: data.motion.animations };
        } else {
          motionDoc = { animations: [] };
        }
        if (selectedAnimIndex >= motionDoc.animations.length) selectedAnimIndex = motionDoc.animations.length - 1;
      } catch (err) {
        console.error('Failed to load motion document:', err);
      }
    }

    function motionKeyframesName(name) {
      return 'nv-kf-' + String(name || '').replace(/[^A-Za-z0-9_-]/g, '-');
    }

    function motionPreviewCss() {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim) return '';
      const frames = (anim.keyframes || []).slice().sort(function (a, b) {
        return motionOffsetFraction(a.offset) - motionOffsetFraction(b.offset);
      }).map(function (kf) {
        const decls = Object.keys(kf.properties || {}).map(function (p) {
          return p + ': ' + String(kf.properties[p]);
        }).join('; ');
        return motionOffsetPercent(kf.offset) + ' { ' + decls + ' }';
      }).join(' ');
      return '@keyframes ' + motionKeyframesName(anim.name) + ' { ' + frames + ' }';
    }

    function motionOffsetFraction(offset) {
      if (typeof offset === 'number') return offset;
      if (offset === 'from') return 0;
      if (offset === 'to') return 1;
      const n = parseFloat(offset);
      return isNaN(n) ? 0 : n / 100;
    }

    function motionOffsetPercent(offset) {
      if (typeof offset === 'number') return Math.round(offset * 10000) / 100 + '%';
      if (offset === 'from') return '0%';
      if (offset === 'to') return '100%';
      return String(offset);
    }

    function renderMotionInspector() {
      inspectorHeader.textContent = 'Motion Keyframes';
      let html = '';

      html += '<div class="panel-group">';
      html += '<div class="panel-group-title">Animations</div>';
      html += '<div style="display:flex; gap:6px; align-items:center; margin-bottom:8px;">';
      html += '<select class="field-input" id="motion-anim-select" style="flex:1;" onchange="selectAnimation(parseInt(this.value,10))">';
      if (motionDoc.animations.length === 0) {
        html += '<option value="-1">(no animations)</option>';
      } else {
        for (let i = 0; i < motionDoc.animations.length; i++) {
          const a = motionDoc.animations[i];
          html += '<option value="' + i + '"' + (i === selectedAnimIndex ? ' selected' : '') + '>' + escapeHtml(a.name) + '</option>';
        }
      }
      html += '</select>';
      html += '<button type="button" class="pb-btn" onclick="addAnimation()" title="Add animation">+</button>';
      html += '<button type="button" class="pb-btn" onclick="removeAnimation()" title="Delete animation">−</button>';
      html += '</div>';
      html += '</div>';

      const anim = motionDoc.animations[selectedAnimIndex];
      if (anim) {
        html += '<div class="panel-group">';
        html += '<div class="panel-group-title">Timing</div>';
        html += '<div class="field-row"><label>Name</label><input class="field-input" value="' + escapeHtml(anim.name) + '" onchange="updateAnimField(\'name\', this.value)"></div>';
        html += '<div class="field-row"><label>Duration</label><input class="field-input" value="' + escapeHtml(String(anim.duration)) + '" onchange="updateAnimField(\'duration\', this.value)"></div>';
        html += '<div class="field-row"><label>Delay</label><input class="field-input" value="' + escapeHtml(String(anim.delay || 0)) + '" onchange="updateAnimField(\'delay\', this.value)"></div>';
        html += '<div class="field-row"><label>Easing</label><select class="field-input" onchange="updateAnimField(\'easing\', this.value)">';
        for (const ez of MOTION_EASINGS) {
          html += '<option value="' + ez + '"' + (anim.easing === ez ? ' selected' : '') + '>' + ez + '</option>';
        }
        html += '</select></div>';
        html += '<div class="field-row"><label>Trigger</label><select class="field-input" onchange="updateAnimField(\'trigger\', this.value)">';
        for (const tr of MOTION_TRIGGERS) {
          html += '<option value="' + tr + '"' + ((anim.trigger || 'load') === tr ? ' selected' : '') + '>' + tr + '</option>';
        }
        html += '</select></div>';
        html += '<div class="field-row"><label>Iterations</label><input class="field-input" value="' + escapeHtml(String(anim.iterations === undefined ? 1 : anim.iterations)) + '" onchange="updateAnimField(\'iterations\', this.value)"></div>';
        html += '</div>';

        html += '<div class="panel-group">';
        html += '<div class="panel-group-title">Keyframes (' + (anim.keyframes || []).length + ')</div>';
        html += '<div class="motion-playhead-row"><input type="range" min="0" max="100" value="0" id="motion-playhead" oninput="scrubMotion(this.value)" style="width:100%;"></div>';
        (anim.keyframes || []).forEach(function (kf, k) {
          html += '<div class="motion-kf-card">';
          html += '<div style="display:flex; gap:6px; align-items:center;">';
          html += '<input class="field-input" style="width:64px;" value="' + escapeHtml(String(kf.offset)) + '" onchange="setKeyframeOffset(' + k + ', this.value)">';
          html += '<button type="button" class="pb-btn" onclick="removeKeyframe(' + k + ')" title="Remove keyframe">−</button>';
          html += '</div>';
          const props = kf.properties || {};
          for (const p of Object.keys(props)) {
            html += '<div class="motion-kf-prop">';
            html += '<input class="field-input" value="' + escapeHtml(p) + '" onchange="renameKeyframeProp(' + k + ', \'' + escapeHtml(p) + '\', this.value)">';
            html += '<input class="field-input" value="' + escapeHtml(String(props[p])) + '" onchange="setKeyframePropValue(' + k + ', this)" data-kf-prop="' + escapeHtml(p) + '">';
            html += '</div>';
          }
          html += '<div style="display:flex; gap:4px; margin-top:4px;">';
          html += '<input class="field-input" id="motion-newprop-' + k + '" placeholder="property" style="flex:1;">';
          html += '<input class="field-input" id="motion-newval-' + k + '" placeholder="value" style="flex:1;">';
          html += '<button type="button" class="pb-btn" onclick="addKeyframeProp(' + k + ')">+</button>';
          html += '</div>';
          html += '</div>';
        });
        html += '<button type="button" class="pb-btn" style="margin-top:6px;" onclick="addKeyframe()">+ Add keyframe</button>';
        html += '</div>';

        html += '<div class="panel-group">';
        html += '<div class="panel-group-title">Preview</div>';
        html += '<pre class="motion-preview-code">' + escapeHtml(motionPreviewCss()) + '</pre>';
        html += '<button type="button" class="pb-btn" style="margin-top:6px;" onclick="applyMotionToSelection()" ' + (selectedId ? '' : 'disabled') + '>Enable on selected element</button>';
        html += '<button type="button" class="pb-btn primary" style="margin-top:6px;" onclick="saveMotion()">Save motion</button>';
        html += '</div>';
      }

      inspectorBody.innerHTML = html;
    }

    function selectAnimation(index) {
      selectedAnimIndex = index;
      renderMotionInspector();
    }

    function addAnimation() {
      let base = 'animation' + (motionDoc.animations.length + 1);
      motionDoc.animations.push({
        name: base,
        duration: '0.3s',
        delay: 0,
        easing: 'ease',
        iterations: 1,
        trigger: 'load',
        keyframes: [
          { offset: 0, properties: { opacity: 0 } },
          { offset: 1, properties: { opacity: 1 } }
        ]
      });
      selectedAnimIndex = motionDoc.animations.length - 1;
      renderMotionInspector();
    }

    function removeAnimation() {
      if (selectedAnimIndex < 0) return;
      motionDoc.animations.splice(selectedAnimIndex, 1);
      if (selectedAnimIndex >= motionDoc.animations.length) selectedAnimIndex = motionDoc.animations.length - 1;
      renderMotionInspector();
    }

    function updateAnimField(field, value) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim) return;
      if (field === 'iterations') {
        anim.iterations = value === 'infinite' ? 'infinite' : (parseInt(value, 10) || 1);
      } else if (field === 'delay') {
        anim.delay = /^d+$/.test(value) ? parseInt(value, 10) : value;
      } else if (field === 'duration') {
        anim.duration = /^d+$/.test(value) ? parseInt(value, 10) : value;
      } else {
        anim[field] = value;
      }
      renderMotionInspector();
    }

    function addKeyframe() {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim) return;
      anim.keyframes = anim.keyframes || [];
      anim.keyframes.push({ offset: 0.5, properties: { opacity: 1 } });
      renderMotionInspector();
    }

    function removeKeyframe(k) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes) return;
      anim.keyframes.splice(k, 1);
      renderMotionInspector();
    }

    function setKeyframeOffset(k, value) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes[k]) return;
      const num = parseFloat(value);
      anim.keyframes[k].offset = !isNaN(num) && String(num) === String(value).trim() ? num : value;
      renderMotionInspector();
    }

    function setKeyframePropValue(k, el) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes[k] || !el) return;
      const prop = el.getAttribute ? el.getAttribute('data-kf-prop') : null;
      if (!prop) return;
      anim.keyframes[k].properties[prop] = el.value;
    }

    function renameKeyframeProp(k, oldName, newName) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes[k] || !newName || oldName === newName) return;
      const props = anim.keyframes[k].properties;
      const val = props[oldName];
      delete props[oldName];
      props[newName] = val;
      renderMotionInspector();
    }

    function addKeyframeProp(k) {
      const propEl = document.getElementById('motion-newprop-' + k);
      const valEl = document.getElementById('motion-newval-' + k);
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes[k] || !propEl || !valEl || !propEl.value) return;
      anim.keyframes[k].properties[propEl.value.trim()] = valEl.value;
      renderMotionInspector();
    }

    function scrubMotion(percent) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !previewFrame) return;
      const duration = typeof anim.duration === 'number' ? anim.duration : (parseFloat(anim.duration) || 0.3) * 1000;
      const css = motionPreviewCss() + ' [data-nova-id] { animation: ' + motionKeyframesName(anim.name) + ' ' + duration + 'ms ' + (anim.easing || 'ease') + ' both; animation-delay: -' + (percent / 100 * duration) + 'ms; animation-play-state: paused; }';
      if (desktopPreview) {
        sendToPreview({ type: 'nova:motion_scrub', css: css });
        return;
      }
      const doc = previewFrame.contentDocument;
      if (!doc) return;
      let styleEl = doc.getElementById('__nova_motion_scrub');
      if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.id = '__nova_motion_scrub';
        doc.head.appendChild(styleEl);
      }
      styleEl.textContent = css;
      if (motionPreviewTimer) clearTimeout(motionPreviewTimer);
      motionPreviewTimer = setTimeout(function () {
        if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
      }, 2500);
    }

    function applyMotionToSelection() {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !selectedId) return;
      updateAttr('animation', anim.name);
    }

    async function saveMotion() {
      try {
        const res = await fetch('/__nova_api/motion', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ motion: motionDoc })
        });
        const data = await res.json();
        if (data && data.success && data.motion) {
          motionDoc = { animations: data.motion.animations || [] };
        }
      } catch (err) {
        console.error('Failed to save motion:', err);
      }
    }

    function renderTimelineInspector() {
      inspectorHeader.textContent = 'Step History & State Time-Travel';
      let html = '';

      // Controls Bar
      html += '<div class="timeline-controls-bar">';
      html += '<div class="timeline-ctrl-row">';
      html += '<button type="button" class="timeline-btn ' + (isTimelineRecording ? 'active' : '') + '" onclick="toggleTimelineRecording()" title="' + (isTimelineRecording ? 'Recording active mutations' : 'Recording paused') + '">';
      html += isTimelineRecording ? '<span class="rec-dot"></span> REC' : '<span style="color:var(--text-muted);">⏸ PAUSED</span>';
      html += '</button>';
      html += '<div style="display:flex; gap:4px;">';
      const isAtInitial = currentTimeTravelIndex === 0 || (currentTimeTravelIndex === -1 && stateTimeline.length <= 1);
      const isAtHead = currentTimeTravelIndex === -1 || currentTimeTravelIndex >= stateTimeline.length - 1;
      html += '<button type="button" class="timeline-btn" onclick="stepTimelineBack()" title="Step Backward" ' + (isAtInitial ? 'disabled' : '') + '>◀ Back</button>';
      html += '<button type="button" class="timeline-btn ' + (isTimelinePlaying ? 'active' : '') + '" onclick="toggleTimelinePlayback()" title="Play Timeline Forward">' + (isTimelinePlaying ? '⏸ Stop' : '▶ Play') + '</button>';
      html += '<button type="button" class="timeline-btn" onclick="stepTimelineForward()" title="Step Forward" ' + (isAtHead ? 'disabled' : '') + '>Next ▶</button>';
      html += '</div>';
      html += '</div>';

      // Scrubber slider
      const maxIdx = Math.max(0, stateTimeline.length - 1);
      const currVal = currentTimeTravelIndex === -1 ? maxIdx : currentTimeTravelIndex;
      html += '<div style="margin-top:4px;">';
      html += '<input type="range" class="timeline-scrubber" min="0" max="' + maxIdx + '" value="' + currVal + '" oninput="jumpToTimelineSnapshot(Number(this.value))" ' + (stateTimeline.length <= 1 ? 'disabled' : '') + ' />';
      html += '<div style="display:flex; justify-content:space-between; font-size:10px; color:var(--text-muted); margin-top:2px;">';
      html += '<span>Step 0 (Initial)</span>';
      html += '<span style="font-weight:600; color:var(--accent);">' + (currentTimeTravelIndex === -1 ? 'LIVE (Head)' : ('Step #' + currentTimeTravelIndex)) + '</span>';
      html += '<span>Step #' + maxIdx + '</span>';
      html += '</div>';
      html += '</div>';

      html += '<div class="timeline-ctrl-row" style="margin-top:6px;">';
      html += '<button type="button" class="timeline-btn" onclick="resetTimelineToInitial()" title="Reset to Initial Snapshot" ' + (stateTimeline.length <= 1 ? 'disabled' : '') + '>⏮ Reset Initial</button>';
      html += '<button type="button" class="timeline-btn" onclick="clearTimelineHistory()" title="Clear Timeline History" style="color:#f87171;">🗑 Clear</button>';
      html += '</div>';
      html += '</div>';

      // Stream of mutation cards
      if (stateTimeline.length === 0) {
        html += '<div class="empty-state">No state mutations recorded yet.<br>Click reactive buttons or mutate state to record.</div>';
      } else {
        html += '<div class="timeline-stream">';
        for (let i = stateTimeline.length - 1; i >= 0; i--) {
          const item = stateTimeline[i];
          const isCurrent = (currentTimeTravelIndex === -1 && i === stateTimeline.length - 1) || (currentTimeTravelIndex === i);
          const timeStr = item.timestamp ? new Date(item.timestamp).toLocaleTimeString() : '';
          html += '<div class="timeline-card ' + (isCurrent ? 'active' : '') + '" onclick="jumpToTimelineSnapshot(' + i + ')">';
          html += '<div class="timeline-card-header">';
          html += '<span class="timeline-step-badge">Step #' + item.step + '</span>';
          html += '<span style="font-size:10px; color:var(--text-muted);">' + timeStr + '</span>';
          html += '</div>';
          html += '<div style="font-size:11px; font-weight:600; color:var(--text-main); margin-bottom:2px;">' + escapeHtml(item.action || 'Mutation') + '</div>';
          if (item.key && item.key !== '*') {
            html += '<div style="font-size:10px; font-family:monospace; color:var(--text-muted);">';
            html += '<span class="timeline-diff-tag diff-del">' + escapeHtml(String(item.oldValue !== undefined ? item.oldValue : 'unset')) + '</span>';
            html += ' ➔ ';
            html += '<span class="timeline-diff-tag diff-add">' + escapeHtml(String(item.value)) + '</span>';
            html += ' (' + escapeHtml(item.key) + ')';
            html += '</div>';
          } else if (item.snapshot) {
            const keys = Object.keys(item.snapshot);
            html += '<div style="font-size:10px; color:var(--text-muted); font-family:monospace;">' + keys.length + ' state variables active</div>';
          }
          html += '</div>';
        }
        html += '</div>';
      }

      inspectorBody.innerHTML = html;
    }

    function jumpToTimelineSnapshot(index) {
      if (index < 0 || index >= stateTimeline.length) return;
      currentTimeTravelIndex = index;
      const targetSnapshot = stateTimeline[index].snapshot || {};
      // Rebuild state exactly from the snapshot: drop keys introduced after it.
      for (const k of Object.keys(liveState)) {
        if (!(k in targetSnapshot)) {
          delete liveState[k];
        }
      }
      for (const k in targetSnapshot) {
        liveState[k] = targetSnapshot[k];
      }
      sendToPreview({
        type: 'nova:time_travel',
        state: targetSnapshot
      });
      if (activeInspectorTab === 'timeline') {
        renderTimelineInspector();
      } else if (activeInspectorTab === 'state') {
        renderStateInspector();
      }
    }

    function stepTimelineBack() {
      const maxIdx = stateTimeline.length - 1;
      let target = currentTimeTravelIndex === -1 ? maxIdx - 1 : currentTimeTravelIndex - 1;
      if (target >= 0) {
        jumpToTimelineSnapshot(target);
      }
    }

    function stepTimelineForward() {
      const maxIdx = stateTimeline.length - 1;
      let target = currentTimeTravelIndex === -1 ? maxIdx : currentTimeTravelIndex + 1;
      if (target <= maxIdx) {
        jumpToTimelineSnapshot(target);
      }
    }

    function resetTimelineToInitial() {
      if (stateTimeline.length > 0) {
        jumpToTimelineSnapshot(0);
      }
    }

    function toggleTimelinePlayback() {
      if (isTimelinePlaying) {
        clearInterval(timelinePlaybackTimer);
        timelinePlaybackTimer = null;
        isTimelinePlaying = false;
        if (activeInspectorTab === 'timeline') renderTimelineInspector();
        return;
      }
      if (stateTimeline.length <= 1) return;
      isTimelinePlaying = true;
      let playIdx = currentTimeTravelIndex === -1 ? 0 : currentTimeTravelIndex;
      if (playIdx >= stateTimeline.length - 1) playIdx = 0;
      jumpToTimelineSnapshot(playIdx);
      if (activeInspectorTab === 'timeline') renderTimelineInspector();

      timelinePlaybackTimer = setInterval(() => {
        playIdx++;
        if (playIdx >= stateTimeline.length) {
          clearInterval(timelinePlaybackTimer);
          timelinePlaybackTimer = null;
          isTimelinePlaying = false;
          if (activeInspectorTab === 'timeline') renderTimelineInspector();
        } else {
          jumpToTimelineSnapshot(playIdx);
        }
      }, 700);
    }

    function toggleTimelineRecording() {
      isTimelineRecording = !isTimelineRecording;
      if (activeInspectorTab === 'timeline') renderTimelineInspector();
    }

    function clearTimelineHistory() {
      const currentSnap = Object.assign({}, liveState);
      stateTimeline = [{
        id: 'init_' + Date.now(),
        step: 0,
        key: '*',
        value: 'initial',
        oldValue: null,
        action: 'Baseline State',
        snapshot: currentSnap,
        timestamp: Date.now()
      }];
      currentTimeTravelIndex = -1;
      if (activeInspectorTab === 'timeline') renderTimelineInspector();
    }

    async function loadRoutes() {
      try {
        const res = await fetch('/__nova_api/routes');
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && data.routes) {
          projectRoutes = data.routes;
          renderRoutePills();
        }
      } catch (err) {
        console.error('Failed to load routes:', err);
      }
    }

    function renderRoutePills() {
      if (!routePillsContainer) return;
      let html = '';
      for (const [r, file] of Object.entries(projectRoutes)) {
        const isActive = r === currentActiveRoute;
        html += '<button class="route-pill ' + (isActive ? 'active' : '') + '" onclick="switchRoute(this.dataset.route)" data-route="' + escapeHtml(r) + '">' + escapeHtml(r) + ' (' + escapeHtml(file) + ')</button>';
      }
      routePillsContainer.innerHTML = html;
    }

    function switchRoute(route) {
      currentActiveRoute = route;
      document.querySelectorAll('.route-pill').forEach(pill => {
        pill.classList.toggle('active', pill.getAttribute('data-route') === route);
      });
      if (desktopPreview) {
        sendToPreview({ type: 'nova:navigate', route: route });
      } else if (previewFrame) {
        previewFrame.src = route;
      }
      if (projectRoutes && projectRoutes[route]) {
        const file = projectRoutes[route];
        const base = file.replace(/\.nv$/i, '').split('/').pop();
        if (typeof switchEditorComponent === 'function' && base) {
          switchEditorComponent(base);
        }
      }
    }

    async function promptNewRoute() {
      showStudioModal('New Page Route',
        '<label><span>Route path</span><input type="text" id="newroute-input" placeholder="/about"></label>' +
        '<div class="modal-status" id="newroute-status">Must start with "/" (e.g. /about, /dashboard).</div>' +
        '<div class="modal-actions"><button class="btn btn-sm btn-primary" id="newroute-go">Create Route</button></div>');
      const input = document.getElementById('newroute-input');
      input.focus();
      const create = async () => {
        const cleanRoute = input.value.trim();
        if (!cleanRoute) { document.getElementById('newroute-status').textContent = 'Enter a route path.'; return; }
        if (!cleanRoute.startsWith('/')) { document.getElementById('newroute-status').textContent = 'Route path must start with "/" (e.g. /about).'; return; }
        const defaultName = cleanRoute.slice(1).replace(/[^a-zA-Z0-9]/g, '');
        const compName = (defaultName ? defaultName.charAt(0).toUpperCase() + defaultName.slice(1) : 'New') + 'Page';
        try {
          const res = await fetch('/__nova_api/routes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ route: cleanRoute, componentName: compName })
          });
          const data = await res.json();
          if (data.success) {
            closeStudioModal();
            await loadRoutes();
            await loadProject();
            switchRoute(cleanRoute);
          } else {
            document.getElementById('newroute-status').textContent = 'Failed to create route: ' + (data.error || 'Unknown error');
          }
        } catch (err) {
          document.getElementById('newroute-status').textContent = 'Error creating route: ' + (err.message || err);
        }
      };
      document.getElementById('newroute-go').addEventListener('click', create);
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); create(); } });
    }

    function mutateLiveState(key, rawVal, type) {
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return;
      let val = rawVal;
      if (type === 'number') {
        val = Number(rawVal);
      } else if (type === 'boolean') {
        val = rawVal === true || rawVal === 'true';
      }
      liveState[key] = val;
      if (activeInspectorTab === 'state') {
        renderStateInspector();
      }
      sendToPreview({ type: 'nova:set_state', key: key, value: val });
    }

    function renderSelect(id, current, options, onchange) {
      let s = '<select class="field-select" onchange="' + onchange + '">';
      s += '<option value="">(default)</option>';
      for (const opt of options) {
        s += '<option value="' + opt + '"' + (current === opt ? ' selected' : '') + '>' + opt + '</option>';
      }
      s += '</select>';
      return s;
    }

    async function applyOp(op) {
      try {
        const res = await fetch('/__nova_api/operation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(op)
        });
        const data = await res.json();
        if (data.success) {
          activeDoc = data.document;
          canUndo = data.canUndo;
          canRedo = data.canRedo;
          updateToolbar();
          updateMemoryBadge(data.memory);
          renderTree();
          renderInspector();
          if (!isEditorDirty && (currentViewMode === 'split' || currentViewMode === 'code')) {
            loadEditorSource();
          }
        }
      } catch (err) {
        console.error('Operation failed:', err);
      }
    }

    function updateAttr(key, value) {
      if (!selectedId) return;
      applyOp({ type: 'set_attribute', targetId: selectedId, key, value });
    }

    function updateStyle(property, value) {
      if (!selectedId) return;
      // When a breakpoint is active, style edits become per-breakpoint overrides
      // (e.g. md_padding), compiled to @media rules; otherwise they are base styles.
      const scoped = activeEditBreakpoint && activeEditBreakpoint !== 'base'
        ? activeEditBreakpoint + '_' + property
        : property;
      applyOp({ type: 'set_style', targetId: selectedId, property: scoped, value });
    }

    function deleteSelected() {
      if (!selectedId || selectedId === activeDoc?.id) return;
      const idToDelete = selectedId;
      selectedId = activeDoc.id;
      applyOp({ type: 'remove_child', targetId: idToDelete });
    }

    function findParentAndIndex(root, targetId) {
      if (!root || !root.children) return null;
      for (let i = 0; i < root.children.length; i++) {
        const child = root.children[i];
        if (child && child.id === targetId) {
          return { parent: root, index: i };
        }
        if (child && typeof child !== 'string') {
          const res = findParentAndIndex(child, targetId);
          if (res) return res;
        }
      }
      return null;
    }

    function isDescendant(parent, targetId) {
      if (!parent || !parent.children) return false;
      for (const child of parent.children) {
        if (!child || typeof child === 'string') continue;
        if (child.id === targetId) return true;
        if (isDescendant(child, targetId)) return true;
      }
      return false;
    }

    const STUDIO_BUILTIN_TAGS = new Set(['view', 'container', 'card', 'grid', 'section', 'nav', 'header', 'footer', 'main', 'aside', 'article', 'text', 'heading', 'link', 'button', 'label', 'input', 'textarea', 'select', 'option', 'list', 'item', 'form', 'image', 'video', 'audio', 'svg', 'table', 'row', 'cell']);

    function isContainerTag(tag) {
      return ['view', 'container', 'card', 'grid', 'section', 'nav', 'header', 'footer', 'main', 'aside', 'article', 'list', 'item', 'form', 'table', 'row', 'cell', 'select', 'label'].includes(String(tag || '').toLowerCase());
    }

    function createElementNode(type) {
      const lowerType = String(type).toLowerCase();
      const isDirective = lowerType === 'if' || lowerType === 'for';
      const isCustomComponent = /^[A-Z][a-zA-Z0-9_]*$/.test(type) && !STUDIO_BUILTIN_TAGS.has(lowerType) && !isDirective;
      const tag = isCustomComponent ? type : lowerType;
      const newId = (isCustomComponent ? tag.toLowerCase() : tag) + '_' + Math.random().toString(36).substring(2, 7);
      let child = { id: newId, tag, styles: {}, attributes: {}, children: [] };
      if (tag === 'text') {
        child.attributes.content = 'New Text';
        child.styles = { 'font-size': '14px', color: '#1e293b' };
      } else if (tag === 'heading') {
        child.attributes.content = 'Heading';
        child.styles = { 'font-size': '24px', 'font-weight': '700', color: '#0f172a' };
      } else if (tag === 'link') {
        child.attributes.href = 'https://example.com';
        child.attributes.content = 'Link text';
        child.styles = { color: '#2563eb', 'text-decoration': 'underline' };
      } else if (tag === 'button') {
        child.attributes.label = 'Click Me';
        child.styles = { padding: '8px 16px', background: '#3b82f6', color: '#ffffff', 'border-radius': '6px' };
      } else if (tag === 'view' || tag === 'container' || tag === 'section' || tag === 'nav' || tag === 'header' || tag === 'footer' || tag === 'main' || tag === 'aside' || tag === 'article') {
        child.styles = { display: 'flex', 'flex-direction': 'column', padding: '12px' };
      } else if (tag === 'card') {
        child.styles = { display: 'flex', 'flex-direction': 'column', padding: '16px', background: '#ffffff', 'border-radius': '8px', 'box-shadow': '0 1px 3px rgba(15,23,42,0.12)' };
      } else if (tag === 'grid') {
        child.styles = { display: 'grid', 'grid-template-columns': 'repeat(2, 1fr)', gap: '12px', padding: '12px' };
      } else if (tag === 'list') {
        child.styles = { display: 'flex', 'flex-direction': 'column', gap: '4px', padding: '12px' };
        child.children = [createElementNode('Item'), createElementNode('Item')];
      } else if (tag === 'item') {
        child.attributes.content = 'List item';
        child.styles = { 'font-size': '14px', color: '#1e293b' };
      } else if (tag === 'form') {
        child.styles = { display: 'flex', 'flex-direction': 'column', padding: '12px', gap: '8px' };
      } else if (tag === 'label') {
        child.attributes.content = 'Label';
        child.styles = { 'font-size': '13px', 'font-weight': '600', color: '#334155' };
      } else if (tag === 'input') {
        child.attributes.type = 'text';
        child.attributes.placeholder = 'Enter text...';
        child.styles = { padding: '8px 10px', border: '1px solid #cbd5e1', 'border-radius': '6px' };
      } else if (tag === 'textarea') {
        child.attributes.placeholder = 'Enter text...';
        child.attributes.rows = 4;
        child.styles = { padding: '8px 10px', border: '1px solid #cbd5e1', 'border-radius': '6px', 'min-height': '80px' };
      } else if (tag === 'select') {
        child.styles = { padding: '8px 10px', border: '1px solid #cbd5e1', 'border-radius': '6px' };
        child.children = [createElementNode('Option')];
      } else if (tag === 'option') {
        child.attributes.content = 'Option';
      } else if (tag === 'image') {
        child.attributes.src = 'https://images.unsplash.com/photo-1579546929518-9e396f3cc809?w=300';
        child.attributes.alt = 'Image Preview';
        child.styles = { width: '100%', 'border-radius': '6px' };
      } else if (tag === 'video' || tag === 'audio') {
        child.attributes.src = '';
        child.styles = { width: '100%', 'border-radius': '6px' };
      } else if (tag === 'svg') {
        child.attributes.viewBox = '0 0 24 24';
        child.styles = { width: '24px', height: '24px' };
      } else if (tag === 'table') {
        child.styles = { width: '100%', 'border-collapse': 'collapse' };
        child.children = [createElementNode('Row')];
      } else if (tag === 'row') {
        child.children = [createElementNode('Cell'), createElementNode('Cell')];
      } else if (tag === 'cell') {
        child.attributes.content = 'Cell';
        child.styles = { padding: '8px', border: '1px solid #e2e8f0', 'text-align': 'left' };
      } else if (tag === 'if') {
        child.attributes.condition = 'true';
        child.children = [{ id: 'text_' + Math.random().toString(36).substring(2, 7), tag: 'text', attributes: { content: 'Conditional Text' }, styles: {}, children: [] }];
      } else if (tag === 'for') {
        child.attributes.each = 'item';
        child.attributes.in = 'items';
        child.children = [{ id: 'text_' + Math.random().toString(36).substring(2, 7), tag: 'text', attributes: { content: '{item}' }, styles: {}, children: [] }];
      } else if (isCustomComponent) {
        child.styles = {};
        child.attributes = {};
        child.children = [];
      }
      return child;
    }

    function handleDropAction(drag, targetId, position) {
      if (!drag || !targetId || !activeDoc) return;
      if (drag.type === 'palette_insert') {
        const child = createElementNode(drag.elementType);
        if (position === 'inside') {
          const targetNode = findNode(activeDoc, targetId);
          const tag = (targetNode?.tag || targetNode?.type || '').toLowerCase();
          const isContainer = targetId === activeDoc.id || isContainerTag(tag) || /^[A-Z]/.test(targetNode?.tag || '');
          const pId = isContainer ? targetId : (findParentAndIndex(activeDoc, targetId)?.parent.id || activeDoc.id);
          applyOp({ type: 'insert_child', parentId: pId, child });
        } else {
          const targetInfo = findParentAndIndex(activeDoc, targetId);
          if (targetInfo) {
            const insertIdx = position === 'before' ? targetInfo.index : targetInfo.index + 1;
            applyOp({ type: 'insert_child', parentId: targetInfo.parent.id, child, index: insertIdx });
          } else {
            applyOp({ type: 'insert_child', parentId: activeDoc.id, child });
          }
        }
        selectedId = child.id;
      } else if (drag.type === 'node_move') {
        const movedId = drag.nodeId;
        if (!movedId || movedId === targetId || movedId === activeDoc.id) return;
        const targetNode = findNode(activeDoc, targetId);
        const movedNode = findNode(activeDoc, movedId);
        if (!targetNode || !movedNode) return;
        if (isDescendant(movedNode, targetId)) return;

        if (position === 'inside') {
          const newIndex = targetNode.children ? targetNode.children.length : 0;
          applyOp({ type: 'move_node', targetId: movedId, newParentId: targetId, newIndex });
        } else {
          const targetInfo = findParentAndIndex(activeDoc, targetId);
          if (!targetInfo) return;
          const movedInfo = findParentAndIndex(activeDoc, movedId);
          let newIndex;
          if (movedInfo && movedInfo.parent.id === targetInfo.parent.id) {
            if (movedInfo.index < targetInfo.index) {
              newIndex = position === 'before' ? targetInfo.index - 1 : targetInfo.index;
            } else {
              newIndex = position === 'before' ? targetInfo.index : targetInfo.index + 1;
            }
          } else {
            newIndex = position === 'before' ? targetInfo.index : targetInfo.index + 1;
          }
          applyOp({ type: 'move_node', targetId: movedId, newParentId: targetInfo.parent.id, newIndex });
        }
        selectedId = movedId;
      }
    }

    function insertElement(type) {
      if (!activeDoc) return;
      let parentId = selectedId || activeDoc.id;
      let parent = findNode(activeDoc, parentId);
      const parentTag = (parent?.tag || parent?.type || '').toLowerCase();
      if (!parent || (!isContainerTag(parentTag) && parentTag !== 'component')) {
        parentId = activeDoc.id;
      }
      const child = createElementNode(type);
      applyOp({ type: 'insert_child', parentId, child });
      selectedId = child.id;
    }

    // ------------------------------------------------------------------
    // Component library (drop-in page sections)
    // ------------------------------------------------------------------
    let libraryEntries = [];
    let libraryLoaded = false;

    async function loadLibrary() {
      if (libraryLoaded) return;
      libraryLoaded = true;
      try {
        const res = await fetch('/__nova_api/snippets');
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.success && Array.isArray(data.snippets)) {
          libraryEntries = data.snippets;
          const section = document.getElementById('library-section');
          if (section) section.style.display = '';
          renderLibraryGrid('');
        }
      } catch (err) {}
    }

    function toggleLibrarySection() {
      const toggle = document.getElementById('library-toggle');
      const content = document.getElementById('library-content');
      if (!toggle || !content) return;
      const hidden = content.style.display === 'none';
      content.style.display = hidden ? '' : 'none';
      toggle.textContent = (hidden ? '▾ ' : '▸ ') + 'Library';
      loadLibrary();
    }

    function renderLibraryGrid(query) {
      const grid = document.getElementById('library-grid');
      if (!grid) return;
      const q = String(query || '').toLowerCase();
      grid.innerHTML = '';
      let shown = 0;
      libraryEntries.forEach(function (entry) {
        if (q && String(entry.name).toLowerCase().indexOf(q) === -1 && String(entry.category).toLowerCase().indexOf(q) === -1) return;
        shown++;
        const btn = document.createElement('button');
        btn.className = 'palette-btn';
        btn.title = entry.category + ' — click to insert';
        btn.textContent = '+ ' + entry.name;
        btn.onclick = function () { insertLibrarySnippet(entry.name); };
        grid.appendChild(btn);
      });
      if (!shown) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No matching snippets';
        grid.appendChild(empty);
      }
    }

    async function insertLibrarySnippet(name) {
      if (!activeDoc) return;
      try {
        const res = await fetch('/__nova_api/snippet', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: name })
        });
        if (!res.ok) { showMediaToast('Snippet not found in library', true); return; }
        const data = await res.json();
        if (!data || !data.success || !data.node) { showMediaToast('Snippet failed to insert', true); return; }
        let parentId = selectedId || activeDoc.id;
        let parent = findNode(activeDoc, parentId);
        const parentTag = (parent?.tag || parent?.type || '').toLowerCase();
        if (!parent || (!isContainerTag(parentTag) && parentTag !== 'component')) {
          parentId = activeDoc.id;
        }
        await applyOp({ type: 'insert_child', parentId: parentId, child: data.node });
        selectedId = data.node.id;
        showMediaToast('Inserted ' + name);
      } catch (err) {
        showMediaToast('Snippet failed to insert', true);
      }
    }

    // ------------------------------------------------------------------
    // Media context menu (right-click on a canvas element)
    // ------------------------------------------------------------------
    let mediaMenuEl = null;
    let mediaToastEl = null;

    function hideMediaMenu() {
      if (mediaMenuEl && mediaMenuEl.parentNode) mediaMenuEl.parentNode.removeChild(mediaMenuEl);
      mediaMenuEl = null;
    }

    function showMediaToast(message, isError) {
      if (mediaToastEl && mediaToastEl.parentNode) mediaToastEl.parentNode.removeChild(mediaToastEl);
      const t = document.createElement('div');
      t.textContent = String(message);
      t.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:1000001;padding:10px 16px;border-radius:8px;font-size:13px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#f8fafc;background:' + (isError ? '#b91c1c' : '#1e293b') + ';border:1px solid ' + (isError ? '#ef4444' : '#334155') + ';box-shadow:0 10px 30px rgba(0,0,0,0.5);';
      document.body.appendChild(t);
      mediaToastEl = t;
      window.setTimeout(function () {
        if (mediaToastEl === t && t.parentNode) t.parentNode.removeChild(t);
        if (mediaToastEl === t) mediaToastEl = null;
      }, 3200);
    }

    function mediaMenuDivider() {
      const d = document.createElement('div');
      d.style.cssText = 'height:1px;background:#334155;margin:4px 0;';
      return d;
    }

    function mediaMenuButton(label, onClick, disabled) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 16px;background:transparent;border:none;font-size:13px;white-space:nowrap;font-family:inherit;color:' + (disabled ? '#64748b' : '#e2e8f0') + ';cursor:' + (disabled ? 'not-allowed' : 'pointer') + ';';
      if (disabled) {
        btn.disabled = true;
      } else {
        btn.addEventListener('mouseenter', function () { btn.style.background = '#334155'; });
        btn.addEventListener('mouseleave', function () { btn.style.background = 'transparent'; });
        btn.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          hideMediaMenu();
          onClick();
        });
      }
      return btn;
    }

    function showMediaMenu(nodeId, clientX, clientY, meta) {
      hideMediaMenu();
      const node = activeDoc ? findNode(activeDoc, nodeId) : null;
      const tag = node ? String(node.tag || node.type || '').toLowerCase() : '';
      const src = node && node.attributes && typeof node.attributes.src === 'string' ? node.attributes.src : '';
      const menu = document.createElement('div');
      menu.id = '__nova_media_menu';
      menu.style.cssText = 'position:fixed;z-index:1000000;min-width:230px;background:#1e293b;border:1px solid #334155;border-radius:8px;padding:6px 0;box-shadow:0 10px 30px rgba(0,0,0,0.5);font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';
      const title = document.createElement('div');
      title.textContent = tag ? ('<' + tag + '>') : 'element';
      title.style.cssText = 'padding:4px 16px 8px;color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:0.04em;border-bottom:1px solid #334155;margin-bottom:4px;';
      menu.appendChild(title);

      if (tag === 'image') {
        menu.appendChild(mediaMenuButton(src ? 'Optimize image...' : 'Optimize image (no source)', function () {
          openImageDialog(nodeId, src);
        }, !src));
        menu.appendChild(mediaMenuButton(src ? 'Convert to AVIF' : 'Convert to AVIF (no source)', function () {
          optimizeImage(nodeId, src, 'avif');
        }, !src));
        menu.appendChild(mediaMenuButton(src ? 'Image info' : 'Image info (no source)', function () {
          showImageInfo(src);
        }, !src));
        menu.appendChild(mediaMenuDivider());
      }

      if (tag === 'video') {
        const at = meta && typeof meta.currentTime === 'number' ? meta.currentTime : 0;
        menu.appendChild(mediaMenuButton(src ? ('Extract frame as image @ ' + at.toFixed(2) + 's') : 'Extract frame as image (no source)', function () {
          extractFrameFromVideo(nodeId, src, at);
        }, !src));
        menu.appendChild(mediaMenuButton('Trim / Crop / Convert...', function () {
          openMediaDialog(nodeId, src, meta && typeof meta.duration === 'number' ? meta.duration : 0);
        }, !src));
        menu.appendChild(mediaMenuDivider());
      }

      if (tag === 'audio') {
        menu.appendChild(mediaMenuButton(src ? 'Convert / Trim audio...' : 'Convert / Trim audio (no source)', function () {
          openAudioDialog(nodeId, src, meta && typeof meta.duration === 'number' ? meta.duration : 0);
        }, !src));
        menu.appendChild(mediaMenuDivider());
      }

      // The text and the sections can be animated, from the right-click menu.
      if (tag === 'text' || tag === 'heading' || tag === 'link' || tag === 'badge') {
        menu.appendChild(mediaMenuButton('Animate the text...', function () {
          openAnimateDialog(nodeId, 'the text');
        }));
      }
      if (tag === 'section' || tag === 'card' || tag === 'view' || tag === 'container' ||
          tag === 'article' || tag === 'main' || tag === 'aside' || tag === 'header' ||
          tag === 'footer' || tag === 'nav' || tag === 'grid') {
        menu.appendChild(mediaMenuButton('Animate the section...', function () {
          openAnimateDialog(nodeId, 'the section');
        }));
        menu.appendChild(mediaMenuButton('Gradient...', function () {
          openDesignPanel();
        }));
        menu.appendChild(mediaMenuDivider());
      }
      menu.appendChild(mediaMenuButton('Duplicate', function () { duplicateNodeById(nodeId); }));
      menu.appendChild(mediaMenuButton('Delete', function () {
        if (!activeDoc || nodeId === activeDoc.id) return;
        selectedId = activeDoc.id;
        applyOp({ type: 'remove_child', targetId: nodeId });
      }));
      menu.appendChild(mediaMenuButton('Copy ID', function () {
        try { if (navigator.clipboard) navigator.clipboard.writeText(nodeId); } catch (err) {}
      }));

      document.body.appendChild(menu);
      const maxX = Math.max(8, window.innerWidth - menu.offsetWidth - 8);
      const maxY = Math.max(8, window.innerHeight - menu.offsetHeight - 8);
      menu.style.left = Math.max(8, Math.min(clientX, maxX)) + 'px';
      menu.style.top = Math.max(8, Math.min(clientY, maxY)) + 'px';
      mediaMenuEl = menu;
    }

    function cloneNodeWithFreshIds(node) {
      const clone = {
        tag: node.tag || node.type || 'view',
        attributes: Object.assign({}, node.attributes || {}),
        styles: Object.assign({}, node.styles || {}),
        children: []
      };
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          if (child && typeof child !== 'string') clone.children.push(cloneNodeWithFreshIds(child));
        }
      }
      return clone;
    }

    function duplicateNodeById(nodeId) {
      if (!activeDoc) return;
      const node = findNode(activeDoc, nodeId);
      if (!node || nodeId === activeDoc.id) return;
      const info = findParentAndIndex(activeDoc, nodeId);
      const clone = cloneNodeWithFreshIds(node);
      if (info) {
        applyOp({ type: 'insert_child', parentId: info.parent.id, child: clone, index: info.index + 1 });
      } else {
        applyOp({ type: 'insert_child', parentId: activeDoc.id, child: clone });
      }
    }

    async function extractFrameFromVideo(nodeId, src, at) {
      if (!src) { showMediaToast('This video has no source path.', true); return; }
      showMediaToast('Extracting frame at ' + at.toFixed(2) + 's...');
      try {
        const res = await fetch('/__nova_api/media/extract-frame', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourcePath: src, timeSec: at, format: 'jpg' })
        });
        const data = await res.json();
        if (!data || !data.success) { showMediaToast('Extract failed: ' + ((data && data.error) || 'unknown error'), true); return; }
        const asset = data.asset;
        const child = { tag: 'image', attributes: { src: asset.path, alt: 'Extracted frame' }, styles: { width: '100%', 'border-radius': '6px' }, children: [] };
        const info = findParentAndIndex(activeDoc, nodeId);
        if (info) {
          await applyOp({ type: 'insert_child', parentId: info.parent.id, child: child, index: info.index + 1 });
        } else if (activeDoc) {
          await applyOp({ type: 'insert_child', parentId: activeDoc.id, child: child });
        }
        showMediaToast('Saved ' + asset.path);
      } catch (err) {
        showMediaToast('Extract failed: ' + (err && err.message ? err.message : String(err)), true);
      }
    }

    async function optimizeImage(nodeId, src, format, options) {
      if (!src) { showMediaToast('This image has no source path.', true); return; }
      const opts = options || {};
      showMediaToast('Optimizing image (' + format + ')...');
      try {
        const res = await fetch('/__nova_api/media/image-ladder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourcePath: src,
            format: format,
            crop: opts.crop,
            widths: opts.widths,
            quality: opts.quality
          })
        });
        const data = await res.json();
        if (!data || !data.success) { showMediaToast('Optimize failed: ' + ((data && data.error) || 'unknown error'), true); return; }
        const ladder = data.ladder || {};
        const variants = (ladder.variants || []).filter(function (v) { return v && v.format === format; });
        if (!variants.length) { showMediaToast('No variant was produced.', true); return; }
        variants.sort(function (a, b) { return b.width - a.width; });
        const best = variants[0];
        applyOp({ type: 'set_attribute', targetId: nodeId, key: 'src', value: best.path });
        // The intrinsic size, so the page does not jump when the new file
        // arrives (a cropped image has a different ratio than the source).
        applyOp({ type: 'set_attribute', targetId: nodeId, key: 'width', value: String(best.width) });
        applyOp({ type: 'set_attribute', targetId: nodeId, key: 'height', value: String(best.height) });
        const srcset = ladder.srcset ? ladder.srcset[format] : '';
        if (srcset) applyOp({ type: 'set_attribute', targetId: nodeId, key: 'srcset', value: srcset });
        applyOp({ type: 'set_attribute', targetId: nodeId, key: 'sizes', value: '100vw' });
        if (ladder.lqip) {
          applyOp({ type: 'set_style', targetId: nodeId, property: 'background-image', value: 'url(' + ladder.lqip + ')' });
          applyOp({ type: 'set_style', targetId: nodeId, property: 'background-size', value: 'cover' });
        }
        const total = variants.reduce(function (sum, v) { return sum + (v.bytes || 0); }, 0);
        showMediaToast('Optimized to ' + format + ': ' + best.path + ' (' + Math.round(total / 1024) + ' kB, ' + ladder.width + 'x' + ladder.height + ')');
      } catch (err) {
        showMediaToast('Optimize failed: ' + (err && err.message ? err.message : String(err)), true);
      }
    }


    // ---- The image dialog (the image counterpart of the video dialog) ----

    function openImageDialog(nodeId, src) {
      if (!src) { showMediaToast('This image has no source path.', true); return; }
      const existing = document.getElementById('__nova_media_dialog');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      const backdrop = document.createElement('div');
      backdrop.id = '__nova_media_dialog';
      backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';

      const panel = document.createElement('div');
      panel.style.cssText = 'width:460px;max-width:92vw;max-height:90vh;overflow:auto;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';

      const close = function () {
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      };

      const heading = document.createElement('h3');
      heading.textContent = 'Image: Optimize / Crop / Convert';
      heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
      panel.appendChild(heading);

      const preview = document.createElement('img');
      preview.src = previewUrlForSrc(src);
      preview.alt = 'The image being edited';
      preview.style.cssText = 'width:100%;max-height:220px;object-fit:contain;border-radius:8px;background:#0f172a;margin-bottom:6px;';
      panel.appendChild(preview);

      const formatSelect = document.createElement('select');
      formatSelect.style.cssText = 'background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:13px;';
      ['webp', 'avif', 'jpeg', 'png'].forEach(function (f) {
        const opt = document.createElement('option');
        opt.value = f;
        opt.textContent = f;
        formatSelect.appendChild(opt);
      });
      panel.appendChild(mediaDialogField('Output format', formatSelect));

      panel.appendChild(mediaSectionTitle('Resize (px)'));
      const widthInput = mediaNumberInput(0, 0, undefined, 1);
      panel.appendChild(mediaDialogField('Max width (0 = keep)', widthInput));

      panel.appendChild(mediaSectionTitle('Crop (px)'));
      const cropX = mediaNumberInput(0, 0);
      const cropY = mediaNumberInput(0, 0);
      const cropW = mediaNumberInput(0, 1);
      const cropH = mediaNumberInput(0, 1);
      panel.appendChild(mediaDialogField('X', cropX));
      panel.appendChild(mediaDialogField('Y', cropY));
      panel.appendChild(mediaDialogField('Width', cropW));
      panel.appendChild(mediaDialogField('Height', cropH));

      panel.appendChild(mediaSectionTitle('Quality'));
      const qualityInput = mediaNumberInput(80, 1, 100, 1);
      panel.appendChild(mediaDialogField('Quality (1-100)', qualityInput));

      const applyBtn = mediaDialogButton('Optimize & apply');
      applyBtn.addEventListener('click', function () {
        const options = { quality: Number(qualityInput.value) };
        const maxWidth = Number(widthInput.value);
        if (maxWidth > 0) options.widths = [maxWidth];
        const cw = Number(cropW.value);
        const ch = Number(cropH.value);
        if (cw > 0 && ch > 0) {
          options.crop = { x: Number(cropX.value), y: Number(cropY.value), w: cw, h: ch };
        }
        optimizeImage(nodeId, src, formatSelect.value, options);
        close();
      });
      panel.appendChild(applyBtn);

      backdrop.appendChild(panel);
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
    }

    async function showImageInfo(src) {
      if (!src) { showMediaToast('This image has no source path.', true); return; }
      showMediaToast('Reading the image...');
      try {
        const res = await fetch('/__nova_api/media/image-info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourcePath: src })
        });
        const data = await res.json();
        if (!data || !data.success) { showMediaToast('Info failed: ' + ((data && data.error) || 'unknown error'), true); return; }
        const info = data.info || {};
        const existing = document.getElementById('__nova_media_dialog');
        if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
        const backdrop = document.createElement('div');
        backdrop.id = '__nova_media_dialog';
        backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';
        const panel = document.createElement('div');
        panel.style.cssText = 'width:400px;max-width:92vw;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';
        const close = function () { if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop); };
        const heading = document.createElement('h3');
        heading.textContent = 'Image info';
        heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
        panel.appendChild(heading);
        const rows = [
          ['Source', src],
          ['Size', info.width + ' x ' + info.height],
          ['Format', info.format || 'unknown'],
          ['Alpha', info.hasAlpha ? 'yes' : 'no'],
          ['File size', Math.round((info.bytes || 0) / 1024) + ' kB']
        ];
        rows.forEach(function (row) {
          const line = document.createElement('div');
          line.style.cssText = 'display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px solid #1e293b;font-size:13px;';
          const key = document.createElement('span');
          key.textContent = row[0];
          key.style.cssText = 'color:#94a3b8;';
          const value = document.createElement('span');
          value.textContent = String(row[1]);
          value.style.cssText = 'font-weight:600;text-align:right;word-break:break-all;';
          line.appendChild(key);
          line.appendChild(value);
          panel.appendChild(line);
        });
        const closeBtn = mediaDialogButton('Close');
        closeBtn.addEventListener('click', close);
        panel.appendChild(closeBtn);
        backdrop.appendChild(panel);
        document.body.appendChild(backdrop);
        backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
      } catch (err) {
        showMediaToast('Info failed: ' + (err && err.message ? err.message : String(err)), true);
      }
    }


    // ---- Animate an element (the text, a section, anything) ----

    function openAnimateDialog(nodeId, kindLabel) {
      fetch('/__nova_api/motion')
        .then(function (res) { return res.json(); })
        .then(function (data) {
          const motion = (data && data.motion) || { animations: [] };
          const animations = motion.animations || [];
          if (!animations.length) {
            showMediaToast('No animations yet - add one in the Motion tab.', true);
            return;
          }
          const existing = document.getElementById('__nova_media_dialog');
          if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

          const backdrop = document.createElement('div');
          backdrop.id = '__nova_media_dialog';
          backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';

          const panel = document.createElement('div');
          panel.style.cssText = 'width:420px;max-width:92vw;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';

          const close = function () {
            if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
          };

          const heading = document.createElement('h3');
          heading.textContent = 'Animate ' + kindLabel;
          heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
          panel.appendChild(heading);

          const select = document.createElement('select');
          select.style.cssText = 'width:100%;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:6px 8px;font-size:13px;';
          animations.forEach(function (anim) {
            const opt = document.createElement('option');
            opt.value = anim.name;
            opt.textContent = anim.name + '  (' + (anim.trigger || 'load') + ')';
            select.appendChild(opt);
          });
          panel.appendChild(mediaDialogField('Animation', select));

          const applyBtn = mediaDialogButton('Apply');
          applyBtn.addEventListener('click', function () {
            applyOp({ type: 'set_attribute', targetId: nodeId, key: 'animation', value: select.value });
            close();
          });
          panel.appendChild(applyBtn);

          const clearBtn = mediaDialogButton('Clear the animation');
          clearBtn.addEventListener('click', function () {
            applyOp({ type: 'set_attribute', targetId: nodeId, key: 'animation', value: '' });
            close();
          });
          panel.appendChild(clearBtn);

          backdrop.appendChild(panel);
          document.body.appendChild(backdrop);
          backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
        })
        .catch(function (err) {
          showMediaToast('Could not load the animations: ' + (err && err.message ? err.message : String(err)), true);
        });
    }

    function previewUrlForSrc(src) {
      if (src.indexOf('http:') === 0 || src.indexOf('https:') === 0 || src.indexOf('data:') === 0 || src.indexOf('blob:') === 0 || src.charAt(0) === '/') {
        return src;
      }
      return '/' + (src.indexOf('./') === 0 ? src.slice(2) : src);
    }

    function mediaSectionTitle(text) {
      const el = document.createElement('div');
      el.textContent = text;
      el.style.cssText = 'margin:14px 0 4px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.06em;color:#94a3b8;border-top:1px solid #334155;padding-top:10px;';
      return el;
    }

    function mediaDialogField(labelText, inputEl) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin:6px 0;font-size:13px;color:#cbd5e1;';
      const span = document.createElement('span');
      span.textContent = labelText;
      row.appendChild(span);
      row.appendChild(inputEl);
      return row;
    }

    function mediaNumberInput(value, min, max, step) {
      const input = document.createElement('input');
      input.type = 'number';
      input.value = String(value);
      if (min !== undefined) input.min = String(min);
      if (max !== undefined) input.max = String(max);
      if (step !== undefined) input.step = String(step);
      input.style.cssText = 'width:110px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:13px;';
      return input;
    }

    function mediaDialogButton(label) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.style.cssText = 'margin-top:10px;width:100%;padding:8px;background:#2563eb;border:none;border-radius:6px;color:#fff;font-size:13px;font-weight:600;cursor:pointer;';
      return btn;
    }

    async function runMediaOp(url, payload, onDone) {
      showMediaToast('Processing...');
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!data || !data.success) {
          showMediaToast('Failed: ' + ((data && data.error) || 'unknown error'), true);
          return;
        }
        showMediaToast('Saved ' + data.asset.path);
        if (onDone) onDone(data.asset);
      } catch (err) {
        showMediaToast('Failed: ' + (err && err.message ? err.message : String(err)), true);
      }
    }

    function insertResultVideoAfter(nodeId, asset) {
      const child = {
        tag: 'video',
        attributes: { src: asset.path, controls: 'true' },
        styles: { width: '100%', 'border-radius': '6px' },
        children: []
      };
      const info = findParentAndIndex(activeDoc, nodeId);
      if (info) {
        applyOp({ type: 'insert_child', parentId: info.parent.id, child: child, index: info.index + 1 });
      } else if (activeDoc) {
        applyOp({ type: 'insert_child', parentId: activeDoc.id, child: child });
      }
    }

    function openMediaDialog(nodeId, src, duration) {
      if (!src) { showMediaToast('This element has no source path.', true); return; }
      const existing = document.getElementById('__nova_media_dialog');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      const backdrop = document.createElement('div');
      backdrop.id = '__nova_media_dialog';
      backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';

      const panel = document.createElement('div');
      panel.style.cssText = 'width:460px;max-width:92vw;max-height:90vh;overflow:auto;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';

      const close = function () {
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      };

      const heading = document.createElement('h3');
      heading.textContent = 'Video: Trim / Crop / Convert';
      heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
      panel.appendChild(heading);

      const preview = document.createElement('video');
      preview.src = previewUrlForSrc(src);
      preview.controls = true;
      preview.style.cssText = 'width:100%;border-radius:8px;background:#000;margin-bottom:6px;max-height:240px;';
      panel.appendChild(preview);

      const presetSelect = document.createElement('select');
      presetSelect.style.cssText = 'background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:13px;';
      ['mp4', 'webm'].forEach(function (p) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        presetSelect.appendChild(opt);
      });
      panel.appendChild(mediaDialogField('Output format', presetSelect));

      // ---- Trim ----
      panel.appendChild(mediaSectionTitle('Trim'));
      const startInput = mediaNumberInput(0, 0, duration || undefined, 0.1);
      const durationInput = mediaNumberInput(duration ? Number(duration.toFixed(2)) : 5, 0.1, undefined, 0.1);
      panel.appendChild(mediaDialogField('Start (s)', startInput));
      panel.appendChild(mediaDialogField('Duration (s)', durationInput));
      const trimBtn = mediaDialogButton('Trim & insert');
      trimBtn.addEventListener('click', function () {
        runMediaOp('/__nova_api/media/trim', {
          sourcePath: src,
          startSec: Number(startInput.value),
          durationSec: Number(durationInput.value),
          preset: presetSelect.value
        }, function (asset) { insertResultVideoAfter(nodeId, asset); close(); });
      });
      panel.appendChild(trimBtn);

      // ---- Crop ----
      panel.appendChild(mediaSectionTitle('Crop (px)'));
      const cropX = mediaNumberInput(0, 0);
      const cropY = mediaNumberInput(0, 0);
      const cropW = mediaNumberInput(0, 1);
      const cropH = mediaNumberInput(0, 1);
      panel.appendChild(mediaDialogField('X', cropX));
      panel.appendChild(mediaDialogField('Y', cropY));
      panel.appendChild(mediaDialogField('Width', cropW));
      panel.appendChild(mediaDialogField('Height', cropH));
      const cropBtn = mediaDialogButton('Crop & insert');
      cropBtn.addEventListener('click', function () {
        runMediaOp('/__nova_api/media/crop', {
          sourcePath: src,
          crop: { x: Number(cropX.value), y: Number(cropY.value), w: Number(cropW.value), h: Number(cropH.value) },
          preset: presetSelect.value
        }, function (asset) { insertResultVideoAfter(nodeId, asset); close(); });
      });
      panel.appendChild(cropBtn);

      // ---- Convert ----
      panel.appendChild(mediaSectionTitle('Convert / resize'));
      const crfInput = mediaNumberInput(28, 0, 51, 1);
      const widthInput = mediaNumberInput(0, 0, undefined, 2);
      panel.appendChild(mediaDialogField('Quality (CRF)', crfInput));
      panel.appendChild(mediaDialogField('Width px (0 = keep)', widthInput));
      const convertBtn = mediaDialogButton('Convert & insert');
      convertBtn.addEventListener('click', function () {
        const payload = { sourcePath: src, preset: presetSelect.value, crf: Number(crfInput.value) };
        const w = Number(widthInput.value);
        if (w > 0) payload.width = w;
        runMediaOp('/__nova_api/media/convert', payload, function (asset) { insertResultVideoAfter(nodeId, asset); close(); });
      });
      panel.appendChild(convertBtn);

      backdrop.appendChild(panel);
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
    }

    function insertResultAudioAfter(nodeId, asset) {
      const child = {
        tag: 'audio',
        attributes: { src: asset.path, controls: 'true' },
        styles: { width: '100%' },
        children: []
      };
      const info = findParentAndIndex(activeDoc, nodeId);
      if (info) {
        applyOp({ type: 'insert_child', parentId: info.parent.id, child: child, index: info.index + 1 });
      } else if (activeDoc) {
        applyOp({ type: 'insert_child', parentId: activeDoc.id, child: child });
      }
    }

    // The audio counterpart of the video dialog (F-50): one format, one
    // bitrate and an optional trim, all through the same media engine.
    function openAudioDialog(nodeId, src, duration) {
      if (!src) { showMediaToast('This element has no source path.', true); return; }
      const existing = document.getElementById('__nova_audio_dialog');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      const backdrop = document.createElement('div');
      backdrop.id = '__nova_audio_dialog';
      backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';

      const panel = document.createElement('div');
      panel.style.cssText = 'width:400px;max-width:92vw;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';

      const close = function () {
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      };

      const heading = document.createElement('h3');
      heading.textContent = 'Audio: Convert / Trim';
      heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
      panel.appendChild(heading);

      const preview = document.createElement('audio');
      preview.src = previewUrlForSrc(src);
      preview.controls = true;
      preview.style.cssText = 'width:100%;margin-bottom:6px;';
      panel.appendChild(preview);

      const presetSelect = document.createElement('select');
      presetSelect.style.cssText = 'background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:13px;';
      ['mp3', 'ogg', 'm4a'].forEach(function (p) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        presetSelect.appendChild(opt);
      });
      panel.appendChild(mediaDialogField('Output format', presetSelect));

      const bitrateSelect = document.createElement('select');
      bitrateSelect.style.cssText = presetSelect.style.cssText;
      ['96k', '128k', '192k', '320k'].forEach(function (b) {
        const opt = document.createElement('option');
        opt.value = b;
        opt.textContent = b;
        if (b === '128k') opt.selected = true;
        bitrateSelect.appendChild(opt);
      });
      panel.appendChild(mediaDialogField('Bitrate', bitrateSelect));

      panel.appendChild(mediaSectionTitle('Trim'));
      const startInput = mediaNumberInput(0, 0, duration || undefined, 0.1);
      const durationInput = mediaNumberInput(duration ? Number(duration.toFixed(2)) : 5, 0.1, undefined, 0.1);
      panel.appendChild(mediaDialogField('Start (s)', startInput));
      panel.appendChild(mediaDialogField('Duration (s)', durationInput));

      const convertBtn = mediaDialogButton('Convert & insert');
      convertBtn.addEventListener('click', function () {
        runMediaOp('/__nova_api/media/audio-convert', {
          sourcePath: src,
          preset: presetSelect.value,
          bitrate: bitrateSelect.value,
          startSec: Number(startInput.value),
          durationSec: Number(durationInput.value)
        }, function (asset) { insertResultAudioAfter(nodeId, asset); close(); });
      });
      panel.appendChild(convertBtn);

      backdrop.appendChild(panel);
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
    }

    // ---- The design panel: the fonts, the palette and the gradient ----

    function closeDesignPanel() {
      const el = document.getElementById('__nova_design_panel');
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }

    function designRow(labelText, control) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 0;';
      const key = document.createElement('label');
      key.textContent = labelText;
      key.style.cssText = 'flex:1;font-size:12px;color:#94a3b8;';
      row.appendChild(key);
      row.appendChild(control);
      return row;
    }

    function designColorInput(value, onChange) {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;align-items:center;gap:6px;';
      const picker = document.createElement('input');
      picker.type = 'color';
      picker.value = /^#[0-9a-f]{6}$/i.test(String(value || '')) ? value : '#38bdf8';
      picker.style.cssText = 'width:34px;height:26px;border:1px solid #334155;border-radius:6px;background:transparent;padding:0;cursor:pointer;';
      const text = document.createElement('input');
      text.type = 'text';
      text.value = String(value || '');
      text.style.cssText = 'width:82px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 6px;font-size:12px;';
      picker.addEventListener('input', function () { text.value = picker.value; onChange(picker.value); });
      text.addEventListener('change', function () { onChange(text.value); });
      wrap.appendChild(picker);
      wrap.appendChild(text);
      return wrap;
    }

    /**
     * A preview of a font, in that font. The Studio's own document needs the
     * @font-face for it - the font file is served by the same origin as the
     * project, so the preview needs no download of its own.
     */
    function fontPreviewStyle() {
      if (document.getElementById('__nova_font_preview_faces')) return;
      const style = document.createElement('style');
      style.id = '__nova_font_preview_faces';
      document.head.appendChild(style);
    }

    function ensureFontFace(family, source) {
      fontPreviewStyle();
      const style = document.getElementById('__nova_font_preview_faces');
      const rule = '@font-face { font-family: "' + family + '"; src: url("/' + source + '") format("woff2"); font-display: swap; }';
      if (style.textContent.indexOf(rule) >= 0) return;
      style.textContent = style.textContent + '\n' + rule;
    }

    function fontPreview(family, source, sample) {
      if (source) ensureFontFace(family, source);
      const box = document.createElement('div');
      box.style.cssText = 'background:#0f172a;border:1px solid #334155;border-radius:8px;padding:8px 10px;margin-bottom:6px;';
      const name = document.createElement('div');
      name.textContent = family;
      name.style.cssText = 'font-size:10px;color:#94a3b8;text-transform:uppercase;letter-spacing:0.05em;';
      const text = document.createElement('div');
      text.textContent = sample || 'The quick brown fox jumps over the lazy dog';
      text.style.cssText = 'font-size:15px;color:#e2e8f0;margin-top:4px;line-height:1.3;' +
        (family ? 'font-family: "' + family + '", sans-serif;' : '');
      box.appendChild(name);
      box.appendChild(text);
      return box;
    }

    async function openDesignPanel() {
      closeDesignPanel();
      const panel = document.createElement('div');
      panel.id = '__nova_design_panel';
      panel.style.cssText = 'position:fixed;top:64px;right:16px;z-index:1000001;width:380px;max-height:80vh;display:flex;flex-direction:column;background:#1e293b;border:1px solid #334155;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;overflow:hidden;';

      const header = document.createElement('div');
      header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #334155;';
      const h = document.createElement('span');
      h.textContent = 'Design';
      h.style.cssText = 'font-size:14px;font-weight:600;';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'background:transparent;border:none;color:#94a3b8;font-size:18px;cursor:pointer;line-height:1;';
      closeBtn.addEventListener('click', closeDesignPanel);
      header.appendChild(h);
      header.appendChild(closeBtn);
      panel.appendChild(header);

      const body = document.createElement('div');
      body.style.cssText = 'overflow:auto;padding:10px 14px;flex:1;';
      panel.appendChild(body);

      const footer = document.createElement('div');
      footer.style.cssText = 'display:flex;gap:8px;padding:10px 12px;border-top:1px solid #334155;';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.textContent = 'Save to project';
      saveBtn.style.cssText = 'flex:1;background:#2563eb;border:none;color:#fff;border-radius:6px;padding:8px;font-size:13px;font-weight:600;cursor:pointer;';
      footer.appendChild(saveBtn);
      panel.appendChild(footer);

      document.body.appendChild(panel);

      const installed = currentFonts || [];
      const installedFamilies = installed.map(function (font) { return String(font.family); });

      // ---- 1. Fonts: the ones the project has, with a preview ----
      body.appendChild(designSectionTitle('Fonts'));
      const fontsBox = document.createElement('div');
      body.appendChild(fontsBox);

      // ---- 2. Downloading: the catalog ----
      body.appendChild(designSectionTitle('Downloading'));
      const search = document.createElement('input');
      search.type = 'text';
      search.placeholder = 'Search the catalog...';
      search.style.cssText = 'width:100%;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:5px 8px;font-size:12px;margin-bottom:6px;';
      body.appendChild(search);
      const downloadingBox = document.createElement('div');
      body.appendChild(downloadingBox);

      // ---- 3. Downloads: what is already in the project ----
      body.appendChild(designSectionTitle('Downloads'));
      const downloadsBox = document.createElement('div');
      body.appendChild(downloadsBox);

      // ---- The palette ----
      body.appendChild(designSectionTitle('Palette'));
      const tokens = Object.assign({}, currentThemeTokens || {});
      const palette = ['primaryColor', 'secondaryColor', 'accentColor', 'backgroundColor', 'textColor'];
      palette.forEach(function (key) {
        body.appendChild(designRow(key.replace('Color', ''), designColorInput(tokens[key] || '#38bdf8', function (value) {
          tokens[key] = value;
        })));
      });
      const radiusInput = document.createElement('input');
      radiusInput.type = 'text';
      radiusInput.value = String(tokens.borderRadius || '12px');
      radiusInput.style.cssText = 'width:82px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 6px;font-size:12px;';
      radiusInput.addEventListener('change', function () { tokens.borderRadius = radiusInput.value; });
      body.appendChild(designRow('Radius', radiusInput));

      // ---- The gradient ----
      body.appendChild(designSectionTitle('Gradient'));
      const gradient = Object.assign({ type: 'linear', angle: 90, colors: ['#38bdf8', '#818cf8'] }, (tokens.gradient || {}));
      const stopsBox = document.createElement('div');
      stopsBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-bottom:8px;';
      body.appendChild(stopsBox);

      // The gradient's own preview.
      const gradientPreview = document.createElement('div');
      gradientPreview.style.cssText = 'height:44px;border-radius:8px;border:1px solid #334155;margin-bottom:8px;';
      body.appendChild(gradientPreview);

      function gradientValue() {
        const stops = gradient.colors.map(function (c) { return String(c).trim(); }).filter(function (c) { return c.length > 0; });
        if (stops.length < 2) return 'none';
        return gradient.type === 'radial'
          ? 'radial-gradient(circle at 50% 0%, ' + stops.join(', ') + ')'
          : 'linear-gradient(' + (Number(gradient.angle) || 0) + 'deg, ' + stops.join(', ') + ')';
      }
      function renderGradientPreview() {
        gradientPreview.style.backgroundImage = gradientValue();
      }
      renderGradientPreview();

      const gradientKind = document.createElement('select');
      gradientKind.style.cssText = 'width:100%;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:12px;';
      ['linear', 'radial'].forEach(function (kind) {
        const opt = document.createElement('option');
        opt.value = kind;
        opt.textContent = kind;
        gradientKind.appendChild(opt);
      });
      gradientKind.value = gradient.type;
      gradientKind.addEventListener('change', function () { gradient.type = gradientKind.value; renderGradientPreview(); });
      body.appendChild(designRow('Type', gradientKind));

      const angleInput = document.createElement('input');
      angleInput.type = 'number';
      angleInput.min = '0';
      angleInput.max = '360';
      angleInput.value = String(gradient.angle);
      angleInput.style.cssText = 'width:82px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 6px;font-size:12px;';
      angleInput.addEventListener('change', function () { gradient.angle = Number(angleInput.value) || 0; renderGradientPreview(); });
      body.appendChild(designRow('Angle', angleInput));

      function renderStops() {
        stopsBox.innerHTML = '';
        gradient.colors.forEach(function (color, index) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;align-items:center;gap:6px;';
          const picker = designColorInput(color, function (value) { gradient.colors[index] = value; renderGradientPreview(); });
          picker.style.flex = '1';
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.textContent = '×';
          remove.style.cssText = 'background:transparent;border:none;color:#94a3b8;font-size:16px;cursor:pointer;';
          remove.addEventListener('click', function () {
            if (gradient.colors.length <= 2) { showMediaToast('A gradient needs at least two colours.', true); return; }
            gradient.colors.splice(index, 1);
            renderStops();
            renderGradientPreview();
          });
          row.appendChild(picker);
          row.appendChild(remove);
          stopsBox.appendChild(row);
        });
        const add = document.createElement('button');
        add.type = 'button';
        add.textContent = '+ Add a stop';
        add.style.cssText = 'align-self:flex-start;background:transparent;border:1px dashed #475569;color:#94a3b8;border-radius:6px;padding:4px 8px;font-size:12px;cursor:pointer;';
        add.addEventListener('click', function () {
          gradient.colors.push('#ec4899');
          renderStops();
          renderGradientPreview();
        });
        stopsBox.appendChild(add);
      }
      renderStops();

      const applyGradient = document.createElement('button');
      applyGradient.type = 'button';
      applyGradient.textContent = 'Apply the gradient to the selected element';
      applyGradient.style.cssText = 'width:100%;background:transparent;border:1px solid #334155;color:#e2e8f0;border-radius:6px;padding:7px;font-size:12px;cursor:pointer;margin-top:4px;';
      applyGradient.addEventListener('click', function () {
        if (!selectedId) { showMediaToast('Select an element first.', true); return; }
        const value = gradientValue();
        if (value === 'none') { showMediaToast('A gradient needs at least two colours.', true); return; }
        applyOp({ type: 'set_style', targetId: selectedId, property: 'background-image', value: value });
        applyOp({ type: 'set_style', targetId: selectedId, property: 'background-size', value: 'cover' });
        showMediaToast('The gradient is on the selected element.');
      });
      body.appendChild(applyGradient);

      // ---- The font catalog ----
      let families = [];
      try {
        const res = await fetch('/__nova_api/fonts');
        const data = await res.json();
        families = (data && data.families) || [];
      } catch (err) {
        families = [];
      }

      function renderFonts() {
        fontsBox.innerHTML = '';
        if (!installed.length) {
          const empty = document.createElement('div');
          empty.textContent = 'No font is in this project yet. Download one below.';
          empty.style.cssText = 'font-size:12px;color:#94a3b8;';
          fontsBox.appendChild(empty);
          return;
        }
        installed.forEach(function (font) {
          const box = fontPreview(font.family, font.source);
          const use = document.createElement('button');
          use.type = 'button';
          use.textContent = installedFamilies[0] === font.family ? 'The page uses this font' : 'Use for the page';
          use.style.cssText = 'width:100%;background:transparent;border:1px solid #334155;color:#e2e8f0;border-radius:6px;padding:5px;font-size:11px;cursor:pointer;margin-bottom:10px;' +
            (installedFamilies[0] === font.family ? 'opacity:0.5;cursor:default;' : '');
          if (installedFamilies[0] !== font.family) {
            use.addEventListener('click', function () {
              chosenFont = font;
              renderFonts();
              saveBtn.textContent = 'Save the font';
            });
          }
          box.appendChild(use);
          fontsBox.appendChild(box);
        });
      }

      function renderDownloads() {
        downloadsBox.innerHTML = '';
        if (!installed.length) {
          const empty = document.createElement('div');
          empty.textContent = 'Nothing downloaded yet.';
          empty.style.cssText = 'font-size:12px;color:#94a3b8;';
          downloadsBox.appendChild(empty);
          return;
        }
        installed.forEach(function (font) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid #1e293b;font-size:12px;';
          const name = document.createElement('span');
          name.textContent = font.family;
          name.style.cssText = 'flex:1;color:#e2e8f0;';
          const source = document.createElement('span');
          source.textContent = font.source || '';
          source.style.cssText = 'color:#64748b;font-size:10px;';
          row.appendChild(name);
          row.appendChild(source);
          downloadsBox.appendChild(row);
        });
      }

      function renderDownloading() {
        downloadingBox.innerHTML = '';
        const wanted = String(search.value || '').trim().toLowerCase();
        const list = families.filter(function (font) {
          if (!wanted) return true;
          return String(font.family).toLowerCase().indexOf(wanted) >= 0;
        }).slice(0, 40);
        if (!list.length) {
          const empty = document.createElement('div');
          empty.textContent = 'No family matches that search.';
          empty.style.cssText = 'font-size:12px;color:#94a3b8;';
          downloadingBox.appendChild(empty);
          return;
        }
        list.forEach(function (font) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 0;font-size:12px;';
          const name = document.createElement('span');
          name.textContent = font.family;
          name.style.cssText = 'flex:1;color:#e2e8f0;';
          const category = document.createElement('span');
          category.textContent = font.category;
          category.style.cssText = 'color:#64748b;font-size:10px;';
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = font.installed ? 'Downloaded' : 'Download';
          button.style.cssText = 'background:' + (font.installed ? 'transparent' : '#2563eb') + ';border:1px solid #334155;color:' + (font.installed ? '#64748b' : '#fff') + ';border-radius:6px;padding:3px 8px;font-size:11px;cursor:' + (font.installed ? 'default' : 'pointer') + ';';
          if (!font.installed) {
            button.addEventListener('click', function () {
              button.textContent = 'Downloading...';
              button.disabled = true;
              fetch('/__nova_api/fonts/add', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ family: font.family })
              })
                .then(function (res) { return res.json(); })
                .then(function (data) {
                  if (!data || !data.success) {
                    button.textContent = 'Download';
                    button.disabled = false;
                    showMediaToast('Could not download: ' + ((data && data.error) || 'unknown error'), true);
                    return;
                  }
                  currentFonts = data.fonts || [];
                  showMediaToast('Downloaded ' + data.family + ' (' + Math.round((data.bytes || 0) / 1024) + ' kB).');
                  openDesignPanel();
                })
                .catch(function (err) {
                  button.textContent = 'Download';
                  button.disabled = false;
                  showMediaToast('Could not download: ' + (err && err.message ? err.message : String(err)), true);
                });
            });
          }
          row.appendChild(name);
          row.appendChild(category);
          row.appendChild(button);
          downloadingBox.appendChild(row);
        });
      }

      search.addEventListener('input', renderDownloading);
      renderFonts();
      renderDownloads();
      renderDownloading();

      // ---- Saving ----
      let chosenFont = installed.length > 0 ? installed[0] : null;
      saveBtn.addEventListener('click', async function () {
        saveBtn.textContent = 'Saving...';
        tokens.gradient = { type: gradient.type, angle: Number(gradient.angle) || 0, colors: gradient.colors.slice() };
        const fonts = chosenFont ? [chosenFont] : installed;
        try {
          const res = await fetch('/__nova_api/theme', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              theme: currentTheme,
              themePreset: currentThemePreset,
              themeTokens: tokens,
              fonts: fonts
            })
          });
        const data = await res.json();
        if (data.success) {
            currentThemeTokens = data.themeTokens || tokens;
            if (Array.isArray(data.fonts)) currentFonts = data.fonts;
            saveBtn.textContent = 'Saved';
            reloadPreview();
            setTimeout(function () { saveBtn.textContent = 'Save to project'; }, 1200);
          } else {
            saveBtn.textContent = 'Save to project';
            showMediaToast('Could not save: ' + ((data && data.error) || 'unknown error'), true);
          }
        } catch (err) {
          saveBtn.textContent = 'Save to project';
          showMediaToast('Could not save: ' + (err && err.message ? err.message : String(err)), true);
        }
      });
    }

    function designSectionTitle(text) {
      const title = document.createElement('div');
      title.textContent = text;
      title.style.cssText = 'font-size:11px;text-transform:uppercase;letter-spacing:0.05em;color:#94a3b8;margin:12px 0 6px;padding-top:8px;border-top:1px solid #334155;';
      return title;
    }

    // ---- Project assets panel (AST-01) ----

    function assetKindIcon(kind) {
      if (kind === 'image') return 'IMG';
      if (kind === 'video') return 'VID';
      if (kind === 'audio') return 'AUD';
      if (kind === 'font') return 'FNT';
      return '···';
    }

    function closeAssetsPanel() {
      const el = document.getElementById('__nova_assets_panel');
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }

    function assetInsertNode(asset) {
      if (!activeDoc) return;
      const tag = asset.kind === 'video' ? 'video' : asset.kind === 'audio' ? 'audio' : 'image';
      const attributes = { src: asset.path };
      if (tag === 'video' || tag === 'audio') attributes.controls = 'true';
      else attributes.alt = '';
      const child = { tag: tag, attributes: attributes, styles: { width: '100%' }, children: [] };
      const parentId = selectedId && findNode(activeDoc, selectedId) ? selectedId : activeDoc.id;
      applyOp({ type: 'insert_child', parentId: parentId, child: child });
    }

    async function assetDelete(assetPath, force) {
      try {
        const res = await fetch('/__nova_api/assets/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: assetPath, force: force === true })
        });
        const data = await res.json();
        if (!data || !data.success) {
          if (res.status === 409) {
            const refs = (data && data.referencedBy) || [];
            if (window.confirm('This asset is referenced by: ' + refs.join(', ') + '. Delete anyway?')) {
              return assetDelete(assetPath, true);
            }
            return false;
          }
          showMediaToast('Delete failed: ' + ((data && data.error) || res.status), true);
          return false;
        }
        showMediaToast('Removed ' + assetPath);
        return true;
      } catch (err) {
        showMediaToast('Delete failed: ' + (err && err.message ? err.message : String(err)), true);
        return false;
      }
    }

    function readFileAsBase64(file) {
      return new Promise(function (resolve, reject) {
        const reader = new FileReader();
        reader.onload = function () {
          const result = String(reader.result || '');
          const comma = result.indexOf(',');
          resolve(comma >= 0 ? result.slice(comma + 1) : '');
        };
        reader.onerror = function () { reject(reader.error || new Error('read failed')); };
        reader.readAsDataURL(file);
      });
    }

    async function importAssetFile(file, onDone) {
      try {
        const dataBase64 = await readFileAsBase64(file);
        const res = await fetch('/__nova_api/assets/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: file.name, dataBase64: dataBase64 })
        });
        const data = await res.json();
        if (!data || !data.success) {
          showMediaToast('Import failed: ' + ((data && data.error) || res.status), true);
          return;
        }
        showMediaToast((data.created ? 'Imported ' : 'Reused ') + data.asset.path);
      } catch (err) {
        showMediaToast('Import failed: ' + (err && err.message ? err.message : String(err)), true);
      } finally {
        if (onDone) onDone();
      }
    }

    function assetRow(asset, isUnused, isDup, onChanged) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;';
      row.addEventListener('mouseenter', function () { row.style.background = '#0f172a'; });
      row.addEventListener('mouseleave', function () { row.style.background = 'transparent'; });

      const badge = document.createElement('span');
      badge.textContent = assetKindIcon(asset.kind);
      badge.style.cssText = 'flex:none;width:34px;text-align:center;font-size:10px;font-weight:700;letter-spacing:0.05em;color:#93c5fd;background:#1e3a8a;border-radius:4px;padding:3px 0;';

      const info = document.createElement('div');
      info.style.cssText = 'flex:1;min-width:0;';
      const name = document.createElement('div');
      name.textContent = asset.path;
      name.title = asset.path;
      name.style.cssText = 'font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      info.appendChild(name);
      const sub = document.createElement('div');
      const tags = [Math.max(1, Math.round(asset.size / 1024)) + ' KB'];
      if (isUnused) tags.push('unused');
      if (isDup) tags.push('duplicate');
      sub.textContent = tags.join(' · ');
      sub.style.cssText = 'font-size:10px;color:' + (isUnused ? '#f59e0b' : '#64748b') + ';';
      info.appendChild(sub);

      const insertBtn = document.createElement('button');
      insertBtn.type = 'button';
      insertBtn.textContent = 'Insert';
      insertBtn.title = 'Insert as element at the current selection';
      insertBtn.style.cssText = 'flex:none;padding:4px 8px;background:#334155;border:none;border-radius:5px;color:#e2e8f0;font-size:11px;cursor:pointer;';
      insertBtn.addEventListener('click', function () { assetInsertNode(asset); });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.textContent = '×';
      delBtn.title = 'Delete asset';
      delBtn.style.cssText = 'flex:none;width:22px;height:22px;background:transparent;border:none;color:#f87171;font-size:15px;cursor:pointer;';
      delBtn.addEventListener('click', async function () {
        const ok = await assetDelete(asset.path, false);
        if (ok && onChanged) onChanged();
      });

      row.appendChild(badge);
      row.appendChild(info);
      row.appendChild(insertBtn);
      row.appendChild(delBtn);
      return row;
    }

    async function refreshAssetsPanel(listEl, metaEl) {
      try {
        const res = await fetch('/__nova_api/assets');
        const data = await res.json();
        if (!data || !data.success) {
          listEl.textContent = 'Failed to load assets.';
          return;
        }
        const unused = {};
        const dup = {};
        (data.unused || []).forEach(function (p) { unused[p] = true; });
        (data.duplicates || []).forEach(function (group) { group.forEach(function (p) { dup[p] = true; }); });
        metaEl.textContent = data.count + ' asset(s), ' + ((data.unused && data.unused.length) || 0) + ' unused';
        listEl.innerHTML = '';
        if (!data.assets || data.assets.length === 0) {
          const empty = document.createElement('div');
          empty.textContent = 'No assets yet. Drag files here or click Import.';
          empty.style.cssText = 'color:#64748b;font-size:12px;padding:10px 4px;';
          listEl.appendChild(empty);
          return;
        }
        data.assets.forEach(function (asset) {
          listEl.appendChild(assetRow(asset, unused[asset.path], dup[asset.path], function () { refreshAssetsPanel(listEl, metaEl); }));
        });
      } catch (err) {
        listEl.textContent = 'Failed to load assets: ' + (err && err.message ? err.message : String(err));
      }
    }

    function openAssetsPanel() {
      closeAssetsPanel();
      const panel = document.createElement('div');
      panel.id = '__nova_assets_panel';
      panel.style.cssText = 'position:fixed;top:64px;right:16px;z-index:1000001;width:340px;max-height:75vh;display:flex;flex-direction:column;background:#1e293b;border:1px solid #334155;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;overflow:hidden;';

      const header = document.createElement('div');
      header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #334155;';
      const h = document.createElement('span');
      h.textContent = 'Project Assets';
      h.style.cssText = 'font-size:14px;font-weight:600;';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'background:transparent;border:none;color:#94a3b8;font-size:18px;cursor:pointer;line-height:1;';
      closeBtn.addEventListener('click', closeAssetsPanel);
      header.appendChild(h);
      header.appendChild(closeBtn);
      panel.appendChild(header);

      const meta = document.createElement('div');
      meta.style.cssText = 'padding:8px 14px;font-size:12px;color:#94a3b8;border-bottom:1px solid #334155;';
      meta.textContent = 'Loading...';
      panel.appendChild(meta);

      const list = document.createElement('div');
      list.style.cssText = 'overflow:auto;padding:6px 8px;flex:1;';
      panel.appendChild(list);

      const footer = document.createElement('div');
      footer.style.cssText = 'display:flex;gap:8px;padding:10px 12px;border-top:1px solid #334155;';
      const importInput = document.createElement('input');
      importInput.type = 'file';
      importInput.multiple = true;
      importInput.style.display = 'none';
      importInput.addEventListener('change', function () {
        const files = importInput.files ? Array.prototype.slice.call(importInput.files) : [];
        files.forEach(function (f) { importAssetFile(f, function () { refreshAssetsPanel(list, meta); }); });
        importInput.value = '';
      });
      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.textContent = 'Import files...';
      importBtn.style.cssText = 'flex:1;padding:7px;background:#2563eb;border:none;border-radius:6px;color:#fff;font-size:13px;font-weight:600;cursor:pointer;';
      importBtn.addEventListener('click', function () { importInput.click(); });
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.textContent = 'Refresh';
      refreshBtn.style.cssText = 'padding:7px 12px;background:#334155;border:none;border-radius:6px;color:#e2e8f0;font-size:13px;cursor:pointer;';
      refreshBtn.addEventListener('click', function () { refreshAssetsPanel(list, meta); });
      footer.appendChild(importInput);
      footer.appendChild(importBtn);
      footer.appendChild(refreshBtn);
      panel.appendChild(footer);

      panel.addEventListener('dragover', function (ev) { ev.preventDefault(); panel.style.borderColor = '#2563eb'; });
      panel.addEventListener('dragleave', function () { panel.style.borderColor = '#334155'; });
      panel.addEventListener('drop', function (ev) {
        ev.preventDefault();
        panel.style.borderColor = '#334155';
        const files = ev.dataTransfer && ev.dataTransfer.files ? Array.prototype.slice.call(ev.dataTransfer.files) : [];
        files.forEach(function (f) { importAssetFile(f, function () { refreshAssetsPanel(list, meta); }); });
      });

      document.body.appendChild(panel);

      // SSE listener for live asset updates (AST-01 watch mode)
      if (!window.__novaAssetsEventSource) {
        const es = new EventSource('/__nova_api/assets/watch' + (window.__NOVA_CAPABILITY__ ? '?capability=' + encodeURIComponent(window.__NOVA_CAPABILITY__) : ''));
        es.onmessage = function (ev) {
          try {
            const msg = JSON.parse(ev.data);
            if (msg && msg.type === 'change') {
              refreshAssetsPanel(list, meta);
            }
          } catch {}
        };
        es.onerror = function () { es.close(); };
        window.__novaAssetsEventSource = es;
      }

      refreshAssetsPanel(list, meta);
    }

    document.addEventListener('pointerdown', function (ev) {
      if (mediaMenuEl && !mediaMenuEl.contains(ev.target)) hideMediaMenu();
    }, true);
    window.addEventListener('resize', hideMediaMenu);
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') hideMediaMenu(); });

    async function triggerUndo() {
      if (!canUndo) return;
      try {
        const res = await fetch('/__nova_api/undo', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          activeDoc = data.document;
          canUndo = data.canUndo;
          canRedo = data.canRedo;
          updateToolbar();
          updateMemoryBadge(data.memory);
          renderTree();
          renderInspector();
          if (!isEditorDirty && (currentViewMode === 'split' || currentViewMode === 'code')) {
            loadEditorSource();
          }
        }
      } catch {}
    }

    async function triggerRedo() {
      if (!canRedo) return;
      try {
        const res = await fetch('/__nova_api/redo', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          activeDoc = data.document;
          canUndo = data.canUndo;
          canRedo = data.canRedo;
          updateToolbar();
          updateMemoryBadge(data.memory);
          renderTree();
          renderInspector();
          if (!isEditorDirty && (currentViewMode === 'split' || currentViewMode === 'code')) {
            loadEditorSource();
          }
        }
      } catch {}
    }

    const DEVICE_SPECS = {
      'responsive': { name: 'Responsive (100%)', width: 0, height: 0, type: 'responsive' },
      'desktop-1440': { name: 'Desktop', width: 1440, height: 900, type: 'desktop' },
      'ipad-pro': { name: 'iPad Pro', width: 1024, height: 1366, type: 'tablet' },
      'ipad-air': { name: 'iPad Air', width: 768, height: 1024, type: 'tablet' },
      'iphone-16-pro': { name: 'iPhone 16 Pro', width: 393, height: 852, type: 'mobile' },
      'iphone-se': { name: 'iPhone SE', width: 375, height: 667, type: 'mobile' },
      'pixel-8': { name: 'Pixel 8', width: 412, height: 915, type: 'mobile' },
      'custom': { name: 'Custom', width: 800, height: 600, type: 'desktop' }
    };

    const BREAKPOINTS = [
      { id: '2xl', label: '2XL', min: 1536, defaultW: 1536 },
      { id: 'xl',  label: 'XL',  min: 1280, defaultW: 1280 },
      { id: 'lg',  label: 'LG',  min: 1024, defaultW: 1024 },
      { id: 'md',  label: 'MD',  min: 768,  defaultW: 768 },
      { id: 'sm',  label: 'SM',  min: 640,  defaultW: 640 },
      { id: 'xs',  label: 'XS',  min: 0,    defaultW: 480 }
    ];

    let currentDevicePreset = 'responsive';
    let activeEditBreakpoint = 'base';
    let currentTargetWidth = 0;
    let currentTargetHeight = 0;
    let isLandscape = false;
    let isDeviceFrameActive = true;
    let currentZoomMode = 'fit';

    function getBreakpointForWidth(w) {
      if (w >= 1536) return '2xl';
      if (w >= 1280) return 'xl';
      if (w >= 1024) return 'lg';
      if (w >= 768) return 'md';
      if (w >= 640) return 'sm';
      return 'xs';
    }

    function setDevicePreset(presetKey) {
      currentDevicePreset = presetKey;
      const select = document.getElementById('device-preset-select');
      if (select) select.value = presetKey;

      if (presetKey === 'responsive') {
        currentTargetWidth = 0;
        currentTargetHeight = 0;
        isLandscape = false;
        activeEditBreakpoint = 'base';
      } else if (presetKey === 'custom') {
        const dimW = parseInt(document.getElementById('dim-w')?.value) || 800;
        const dimH = parseInt(document.getElementById('dim-h')?.value) || 600;
        currentTargetWidth = dimW;
        currentTargetHeight = dimH;
        isLandscape = currentTargetWidth > currentTargetHeight;
      } else {
        const spec = DEVICE_SPECS[presetKey];
        if (spec) {
          if (spec.type === 'mobile' || spec.type === 'tablet') {
            const portW = Math.min(spec.width, spec.height);
            const portH = Math.max(spec.width, spec.height);
            currentTargetWidth = isLandscape ? portH : portW;
            currentTargetHeight = isLandscape ? portW : portH;
          } else {
            currentTargetWidth = spec.width;
            currentTargetHeight = spec.height;
            isLandscape = true;
          }
        }
      }
      updateCanvasSimulator();
    }

    function setBreakpoint(bpId) {
      const bp = BREAKPOINTS.find(b => b.id === bpId);
      if (!bp) return;
      activeEditBreakpoint = bpId;
      currentDevicePreset = 'custom';
      currentTargetWidth = bp.defaultW;
      if (currentTargetHeight <= 0) {
        const wrap = document.getElementById('canvas-wrapper');
        currentTargetHeight = wrap ? Math.max(600, wrap.clientHeight - 48) : 800;
      }
      isLandscape = currentTargetWidth > currentTargetHeight;
      updateCanvasSimulator();
      if (typeof renderInspector === 'function' && activeInspectorTab === 'properties') renderInspector();
    }

    function setEditBreakpoint(bpId) {
      if (bpId === 'base') {
        activeEditBreakpoint = 'base';
        setDevicePreset('responsive');
      } else {
        setBreakpoint(bpId);
      }
      if (typeof renderInspector === 'function' && activeInspectorTab === 'properties') renderInspector();
    }

    function onCustomDimensionChange() {
      const dimWInput = document.getElementById('dim-w');
      const dimHInput = document.getElementById('dim-h');
      if (!dimWInput || !dimHInput) return;

      let w = parseInt(dimWInput.value) || 800;
      let h = parseInt(dimHInput.value) || 600;
      w = Math.max(200, Math.min(3840, w));
      h = Math.max(200, Math.min(2560, h));

      currentDevicePreset = 'custom';
      currentTargetWidth = w;
      currentTargetHeight = h;
      isLandscape = w > h;
      updateCanvasSimulator();
    }

    function applyOverflowBadge(overX, overY) {
      const badge = document.getElementById('overflow-badge');
      if (!badge) return;
      if (overX || overY) {
        badge.style.display = 'inline-flex';
        badge.textContent = 'Overflow ' + (overX ? 'X' : '') + (overY ? 'Y' : '');
      } else {
        badge.style.display = 'none';
      }
    }

    function detectPreviewOverflow() {
      if (desktopPreview) {
        sendToPreview({ type: 'nova:overflow_query' });
        return;
      }
      const frame = document.getElementById('preview-frame');
      if (!frame) return;
      let overX = false;
      let overY = false;
      try {
        const doc = frame.contentDocument;
        if (doc && doc.documentElement) {
          overX = doc.documentElement.scrollWidth > doc.documentElement.clientWidth + 1;
          overY = doc.documentElement.scrollHeight > doc.documentElement.clientHeight + 1;
        }
      } catch (e) {
        return;
      }
      applyOverflowBadge(overX, overY);
    }

    function onCustomDimensionInput() {
      onCustomDimensionChange();
    }

    function toggleOrientation() {
      if (currentDevicePreset === 'responsive' || currentTargetWidth <= 0) {
        isLandscape = true;
        setDevicePreset('iphone-16-pro');
        return;
      }
      const tmp = currentTargetWidth;
      currentTargetWidth = currentTargetHeight;
      currentTargetHeight = tmp;
      isLandscape = currentTargetWidth > currentTargetHeight;
      updateCanvasSimulator();
    }

    function toggleDeviceFrame() {
      isDeviceFrameActive = !isDeviceFrameActive;
      const btn = document.getElementById('btn-device-frame-toggle');
      if (btn) {
        if (isDeviceFrameActive) btn.classList.add('active');
        else btn.classList.remove('active');
      }
      updateCanvasSimulator();
    }

    function setZoom(zoomVal) {
      currentZoomMode = zoomVal;
      applyCanvasZoom();
    }

    function applyCanvasZoom() {
      const scaler = document.getElementById('canvas-scaler');
      const wrapper = document.getElementById('canvas-wrapper');
      if (!scaler || !wrapper) return;

      if (currentDevicePreset === 'responsive' || currentTargetWidth <= 0) {
        scaler.style.transform = 'none';
        scaler.style.width = '100%';
        scaler.style.height = '100%';
        return;
      }

      scaler.style.width = 'auto';
      scaler.style.height = 'auto';

      let scale = 1;
      if (currentZoomMode === 'fit') {
        const framePad = (isDeviceFrameActive && currentDevicePreset !== 'responsive') ? 36 : 0;
        const totalW = currentTargetWidth + framePad;
        const totalH = currentTargetHeight + framePad;
        const availW = Math.max(120, wrapper.clientWidth - 48);
        const availH = Math.max(120, wrapper.clientHeight - 48);
        scale = Math.min(availW / totalW, availH / totalH, 1);
        if (scale < 0.2) scale = 0.2;
      } else {
        scale = parseFloat(currentZoomMode) || 1;
      }

      scaler.style.transform = 'scale(' + scale.toFixed(3) + ')';
    }

    function updateCanvasSimulator() {
      const presetSelect = document.getElementById('device-preset-select');
      const dimWInput = document.getElementById('dim-w');
      const dimHInput = document.getElementById('dim-h');
      const badge = document.getElementById('viewport-spec-badge');
      const deviceShell = document.getElementById('device-shell');
      const canvasWrapper = document.getElementById('canvas-wrapper');
      const rotateBtn = document.getElementById('btn-orientation-toggle');

      if (!deviceShell || !canvasWrapper) return;

      if (presetSelect) presetSelect.value = currentDevicePreset;

      let effectiveW = currentTargetWidth;
      let effectiveH = currentTargetHeight;

      if (currentDevicePreset === 'responsive' || currentTargetWidth <= 0) {
        effectiveW = Math.max(100, canvasWrapper.clientWidth - 48);
        effectiveH = Math.max(100, canvasWrapper.clientHeight - 48);

        if (dimWInput) dimWInput.value = effectiveW;
        if (dimHInput) dimHInput.value = effectiveH;

        deviceShell.className = 'device-responsive device-frameless';
        deviceShell.style.width = '100%';
        deviceShell.style.height = '100%';
        deviceShell.style.maxWidth = '100%';
        if (rotateBtn) rotateBtn.classList.remove('active');
      } else {
        if (dimWInput) dimWInput.value = currentTargetWidth;
        if (dimHInput) dimHInput.value = currentTargetHeight;

        const spec = DEVICE_SPECS[currentDevicePreset] || { type: 'desktop' };
        const typeClass = 'device-' + (spec.type || 'desktop');
        const landClass = isLandscape ? 'device-landscape' : 'device-portrait';
        const frameClass = (isDeviceFrameActive && currentDevicePreset !== 'responsive') ? 'device-frame-active' : 'device-frameless';

        deviceShell.className = typeClass + ' ' + landClass + ' ' + frameClass;
        deviceShell.style.width = currentTargetWidth + 'px';
        deviceShell.style.height = currentTargetHeight + 'px';
        deviceShell.style.maxWidth = 'none';

        if (rotateBtn) {
          if (isLandscape) rotateBtn.classList.add('active');
          else rotateBtn.classList.remove('active');
        }
      }

      const bp = getBreakpointForWidth(effectiveW);
      document.querySelectorAll('.bp-pill').forEach(pill => {
        if (pill.getAttribute('data-bp') === bp) {
          pill.classList.add('active');
        } else {
          pill.classList.remove('active');
        }
      });

      if (badge) {
        if (currentDevicePreset === 'responsive') {
          badge.textContent = bp.toUpperCase() + ' • ' + effectiveW + ' × ' + effectiveH + ' px (100%)';
        } else {
          badge.textContent = bp.toUpperCase() + ' • ' + currentTargetWidth + ' × ' + currentTargetHeight + ' px';
        }
      }

      applyCanvasZoom();
      setTimeout(() => { if (typeof detectPreviewOverflow === 'function') detectPreviewOverflow(); }, 60);
    }

    function setViewport(mode, btn) {
      if (btn) {
        document.querySelectorAll('.viewport-mode-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
      }
      if (mode === 'desktop') {
        setDevicePreset('responsive');
      } else if (mode === 'tablet') {
        setDevicePreset('ipad-air');
      } else if (mode === 'mobile') {
        setDevicePreset('iphone-se');
      }
    }

    btnUndo.onclick = triggerUndo;
    btnRedo.onclick = triggerRedo;
    btnRefresh.onclick = () => {
      if (desktopPreview) {
        sendToPreview({ type: 'nova:reload' });
        return;
      }
      previewFrame.src = previewFrame.src;
    };

    if (editorTextarea) {
      let highlightRaf = 0;
      const scheduleHighlight = (val) => {
        // Coalesce syntax highlighting to one pass per animation frame instead of per keystroke,
        // which keeps typing responsive on large documents.
        if (highlightRaf) cancelAnimationFrame(highlightRaf);
        highlightRaf = requestAnimationFrame(() => {
          highlightRaf = 0;
          if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(val) + '\n';
          updateEditorLineNumbers(val);
        });
      };
      editorTextarea.addEventListener('input', () => {
        if (editorTextarea.readOnly) return;
        const val = editorTextarea.value;
        scheduleHighlight(val);
        setEditorDirty(val !== editorRawSource);
        scheduleEditorLiveAnalysis(val);
      });

      editorTextarea.addEventListener('scroll', () => {
        if (editorCodeDisplay) {
          editorCodeDisplay.scrollTop = editorTextarea.scrollTop;
          editorCodeDisplay.scrollLeft = editorTextarea.scrollLeft;
        }
        if (editorGutter) {
          editorGutter.scrollTop = editorTextarea.scrollTop;
        }
      });

      editorTextarea.addEventListener('keydown', (e) => {
        if (editorTextarea.readOnly) {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            toast('This file is read-only — Nova editing is for .nv files.');
          }
          return;
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          const start = editorTextarea.selectionStart;
          const end = editorTextarea.selectionEnd;
          editorTextarea.setRangeText('  ', start, end, 'end');
          const val = editorTextarea.value;
          scheduleHighlight(val);
          setEditorDirty(val !== editorRawSource);
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          saveEditorSource();
        }
      });
    }

    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === '\\' || e.code === 'Backslash')) {
        e.preventDefault();
        const modes = ['canvas', 'split', 'code'];
        const nextIdx = (modes.indexOf(currentViewMode) + 1) % modes.length;
        setViewMode(modes[nextIdx]);
      } else if ((e.ctrlKey || e.metaKey) && e.key === '1') {
        e.preventDefault();
        setViewMode('code');
      } else if ((e.ctrlKey || e.metaKey) && e.key === '2') {
        e.preventDefault();
        setViewMode('canvas');
      } else if ((e.ctrlKey || e.metaKey) && e.key === '3') {
        e.preventDefault();
        setViewMode('split');
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (currentViewMode === 'split' || currentViewMode === 'code') {
          e.preventDefault();
          saveEditorSource();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (e.shiftKey) {
          e.preventDefault();
          triggerRedo();
        } else {
          e.preventDefault();
          triggerUndo();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        triggerRedo();
      }
    });

    window.addEventListener('message', (e) => {
      if (e.origin !== window.location.origin) return;
      // GAP-SEC-04: only the preview frame may drive the Studio. Without the
      // source check, any same-origin page (another tab of the app) could
      // post messages into it.
      if (previewFrame && e.source !== previewFrame.contentWindow) return;
      if (!e.data) return;
      if (e.data.type === 'nova:select') {
        selectNode(e.data.id);
      } else if (e.data.type === 'nova:text_change') {
        // Canvas text editing: the bridge edited an element inline and this is
        // the committed text. It goes back through the normal document
        // operation, so undo, sync and source write-back all apply.
        if (typeof e.data.id === 'string' && e.data.id && typeof e.data.text === 'string') {
          const key = e.data.key === 'label' ? 'label' : 'content';
          // Repatches keep the preview's old node ids after a source rewrite,
          // so the committed id may be stale. Recover by matching the element's
          // original text content back onto the live document.
          if (activeDoc && !findNode(activeDoc, e.data.id)) {
            const original = typeof e.data.original === 'string' ? e.data.original : '';
            let recovered = null;
            const walk = function (node) {
              if (recovered || !node) return;
              if (node.attributes && node.attributes[key] === original) { recovered = node; return; }
              (node.children || []).forEach(function (c) { if (c && typeof c !== 'string') walk(c); });
            };
            walk(activeDoc);
            if (recovered) {
              applyOp({ type: 'set_attribute', targetId: recovered.id, key: key, value: e.data.text.slice(0, 4000) }).catch(function () {});
              return;
            }
          }
          applyOp({ type: 'set_attribute', targetId: e.data.id, key: key, value: e.data.text.slice(0, 4000) }).catch(function () {});
        }
      } else if (e.data.type === 'nova:bridge_ready') {
        if (selectedId) {
          sendToPreview({ type: 'nova:highlight', id: selectedId });
        } else if (e.data.selectedId) {
          selectNode(e.data.selectedId);
        }
        sendToPreview({ type: 'nova:get_state' });
      } else if (e.data.type === 'nova:state_mutation') {
        if (typeof e.data.key === 'string' && e.data.key !== '__proto__' && e.data.key !== 'constructor' && e.data.key !== 'prototype') {
          liveState[e.data.key] = e.data.value;
          if (isTimelineRecording) {
            stateTimeline.push({
              id: 'mut_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
              step: stateTimeline.length,
              key: e.data.key,
              value: e.data.value,
              oldValue: e.data.oldValue,
              action: e.data.action || ('Update ' + e.data.key),
              snapshot: Object.assign({}, e.data.allState || liveState),
              timestamp: e.data.timestamp || Date.now()
            });
            currentTimeTravelIndex = -1;
          }
          if (activeInspectorTab === 'timeline') {
            renderTimelineInspector();
          } else if (activeInspectorTab === 'state') {
            renderStateInspector();
          }
        }
      } else if (e.data.type === 'nova:state_change') {
        if (typeof e.data.key === 'string' && e.data.key !== '__proto__' && e.data.key !== 'constructor' && e.data.key !== 'prototype') {
          liveState[e.data.key] = e.data.value;
          if (activeInspectorTab === 'state') {
            renderStateInspector();
          } else if (activeInspectorTab === 'timeline') {
            renderTimelineInspector();
          }
        }
      } else if (e.data.type === 'nova:state_snapshot') {
        if (e.data.allState && typeof e.data.allState === 'object') {
          for (const k in e.data.allState) {
            if (Object.prototype.hasOwnProperty.call(e.data.allState, k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
              liveState[k] = e.data.allState[k];
            }
          }
          if (stateTimeline.length === 0) {
            stateTimeline.push({
              id: 'init_' + Date.now(),
              step: 0,
              key: '*',
              value: 'initial',
              oldValue: null,
              action: 'Initial State',
              snapshot: Object.assign({}, liveState),
              timestamp: Date.now()
            });
          }
          if (activeInspectorTab === 'state') {
            renderStateInspector();
          } else if (activeInspectorTab === 'timeline') {
            renderTimelineInspector();
          }
        }
      } else if (e.data.type === 'nova:canvas_drop') {
        if (e.data.drag && e.data.targetId && e.data.position) {
          handleDropAction(e.data.drag, e.data.targetId, e.data.position);
        }
      } else if (e.data.type === 'nova:contextmenu') {
        if (typeof e.data.id === 'string' && e.data.id) {
          selectNode(e.data.id);
          const rect = desktopPreview
            ? { left: 0, top: 0 }
            : previewFrame && previewFrame.getBoundingClientRect
            ? previewFrame.getBoundingClientRect()
            : { left: 0, top: 0 };
          showMediaMenu(e.data.id, rect.left + (Number(e.data.x) || 0), rect.top + (Number(e.data.y) || 0), e.data);
        }
      }
    });

    if (previewFrame) {
      previewFrame.addEventListener('load', () => {
        if (selectedId && !desktopPreview) {
          sendToPreview({ type: 'nova:highlight', id: selectedId });
        }
      });
    }

    try {
      const sse = new EventSource('/__nova_live');
      sse.onmessage = (e) => {
        if (e.data === 'reload') {
          loadProject();
        }
      };
    } catch {}

    function escapeHtml(str) {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }


    // ---- bottom panel / terminal (VS Code-style) ----
    // The panel markup sits below this script, so its boot takes the
    // DOMContentLoaded turn; the user-facing handlers stay global.
    const panelBoot = function () {
    const panelEl = document.getElementById("nova-bottom-panel");
    const panelResizer = document.getElementById("panel-resizer");
    const panelChevron = document.getElementById("panel-chevron");
    const termOut = document.getElementById("term-out");
    const termIn = document.getElementById("term-in");
    const termPrompt = document.getElementById("term-prompt");
    const termForm = document.getElementById("term-form");
    const termHistory = [];
    let termHistoryIdx = -1;
    let termBusy = false;

    function capHeaders() {
      return window.__NOVA_CAPABILITY__ ? { "x-nova-capability": window.__NOVA_CAPABILITY__ } : {};
    }

    function appendOut(text, cls) {
      if (!termOut) return;
      const line = document.createElement("div");
      if (cls) line.className = cls;
      line.textContent = text;
      termOut.appendChild(line);
      termOut.scrollTop = termOut.scrollHeight;
    }

    function updatePrompt(cwd) {
      if (termPrompt && cwd) termPrompt.textContent = "> " + (cwd.length > 46 ? "…" + cwd.slice(-45) : cwd);
    }

    async function runCommand(cmd) {
      if (!cmd || termBusy) return;
      termBusy = true;
      appendOut("> " + cmd, "terminal-cmd");
      try {
        const res = await fetch("/__nova_api/terminal", {
          method: "POST",
          headers: Object.assign({ "Content-Type": "application/json" }, capHeaders()),
          body: JSON.stringify({ command: cmd })
        });
        const data = await res.json();
        if (data.cwd) updatePrompt(data.cwd);
        if (data.output) {
          if (!data.success) appendOut(data.output, "terminal-warn"); else appendOut(data.output);
        }
        if (!data.success && data.error) appendOut(data.error, "terminal-warn");
      } catch (err) {
        appendOut(String(err && err.message || err), "terminal-warn");
      }
      termBusy = false;
      if (termIn) termIn.focus();
    }

    function clearTerminal() {
      if (termOut) termOut.textContent = "";
    }

    function focusTerminal() {
      if (termIn && !termIn.disabled) termIn.focus();
    }

    // The panel is a fixed bottom overlay; it never reshapes the studio
    // layout (the canvas geometry and the committed visual baseline are
    // viewport-stable), it only covers the bottom strip while open.
    let panelHeightPx = 240;
    function applyPanelSize() {
      if (panelEl) panelEl.style.height = panelHeightPx + "px";
    }
    function setPanelHeight(px) {
      panelHeightPx = Math.min(Math.max(px, 96), Math.round(window.innerHeight * 0.7));
      applyPanelSize();
    }
    function togglePanel(hide) {
      if (!panelEl) return;
      const willHide = hide !== undefined ? hide : !panelEl.classList.contains("collapsed");
      panelEl.classList.toggle("collapsed", willHide);
      if (panelChevron) panelChevron.textContent = willHide ? "Up" : "Down";
      if (!willHide) focusTerminal();
    }

    if (termForm) {
      termForm.addEventListener("submit", function (e) {
        e.preventDefault();
        const cmd = termIn.value.trim();
        if (!cmd) return;
        if (termHistory[termHistory.length - 1] !== cmd) termHistory.push(cmd);
        termHistoryIdx = termHistory.length;
        termIn.value = "";
        runCommand(cmd);
      });
    }
    if (termIn) {
      termIn.addEventListener("keydown", function (e) {
        if (e.key === "ArrowUp") {
          e.preventDefault();
          if (termHistory.length) {
            termHistoryIdx = Math.max(0, termHistoryIdx - 1);
            termIn.value = termHistory[termHistoryIdx] || "";
          }
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          if (termHistory.length) {
            termHistoryIdx = Math.min(termHistory.length, termHistoryIdx + 1);
            termIn.value = termHistory[termHistoryIdx] || "";
          }
        } else if (e.key === "Escape") {
          termIn.value = "";
        }
      });
    }
    if (panelResizer) {
      let dragging = false;
      panelResizer.addEventListener("mousedown", function (e) {
        dragging = true;
        e.preventDefault();
      });
      window.addEventListener("mousemove", function (e) {
        if (!dragging || !panelEl) return;
        setPanelHeight(window.innerHeight - e.clientY);
      });
      window.addEventListener("mouseup", function () { dragging = false; });
    }
    window.addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === "`") {
        e.preventDefault();
        togglePanel();
      }
    });

    appendOut("Terminal — commands run in the project directory. Ctrl+Backtick toggles, drag the top edge to resize.", "terminal-warn");
    // The terminal panel is hidden by default (VS Code-style): it only opens
    // when the user asks for it — Terminal > New Terminal, the bottom-panel
    // buttons or Ctrl+Backtick. '?panel=1' boots it open (E2E).
    const startHidden = new URLSearchParams(window.location.search).get("panel") !== "1";
    panelEl.classList.toggle("collapsed", startHidden);
    if (panelChevron) panelChevron.textContent = startHidden ? "Up" : "Down";
    applyPanelSize();
    (async function () {
      try {
        const res = await fetch("/__nova_api/terminal", {
          method: "POST",
          headers: Object.assign({ "Content-Type": "application/json" }, capHeaders()),
          body: JSON.stringify({ command: "cd" })
        });
        const data = await res.json();
        if (data.cwd) updatePrompt(data.cwd);
      } catch (err) {}
    })();
    window.focusTerminal = focusTerminal;
    window.clearTerminal = clearTerminal;
    window.togglePanel = togglePanel;
    // The Run/Terminal menus execute here: open the panel and run for real.
    window.__novaRunTerminal = function (cmd) { togglePanel(false); runCommand(cmd); };
    // Terminal > New Terminal: just open + focus the panel, run nothing.
    window.__novaOpenTerminal = function () { togglePanel(false); focusTerminal(); };
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", panelBoot);
    } else {
      panelBoot();
    }

    // Studio boots in "Code + Browser" (split): code in one bar, the preview
    // in the other; Ctrl+1/2/3 or the buttons switch any time.
    setViewMode('split', document.getElementById('btn-view-split'));

    loadProject();
    loadLibrary();
    setInterval(pollStatus, 5000);
    // A window opened via File > New Window boots with the centered
    // Welcome screen (VS Code's "Get Started" page behaviour).
    if (new URLSearchParams(window.location.search).get('welcome') === '1') {
      setTimeout(showWelcome, 350);
    }
    // Opened via Open File (or a post-switch deep link): open the returned
    // file in the editor once the project tree has loaded.
    const openFileParam = new URLSearchParams(window.location.search).get('file');
    if (openFileParam) {
      setTimeout(function () {
        if (typeof openProjectFile === 'function') openProjectFile(openFileParam);
      }, 900);
    }
    window.addEventListener('resize', () => {
      if (typeof updateCanvasSimulator === 'function') {
        if (currentZoomMode === 'fit' || currentDevicePreset === 'responsive') {
          updateCanvasSimulator();
        }
      }
    });
    setTimeout(() => {
      if (typeof updateCanvasSimulator === 'function') {
        updateCanvasSimulator();
      }
    }, 100);
  </script>
    <style>
      /* VS Code-style bottom panel: Terminal bar with adjustable height */
      #nova-bottom-panel {
        position: fixed; left: 0; right: 0; bottom: 0; z-index: 900;
        display: flex; flex-direction: column;
        height: 240px; min-height: 96px; max-height: 70vh;
        background: #181818; border-top: 1px solid #2b2b2b;
        font-family: ui-monospace, Consolas, monospace; font-size: 12px;
        box-shadow: 0 -4px 16px rgba(0,0,0,.35);
      }
      #panel-resizer { height: 4px; cursor: ns-resize; background: transparent; flex: none; }
      #panel-resizer:hover { background: #3b82f6; }
      .panel-header { display: flex; align-items: center; gap: 10px; padding: 2px 12px; border-bottom: 1px solid #2b2b2b; flex: none; }
      .panel-tab { color: #e6e6e6; font-weight: 600; font-size: 11px; letter-spacing: .06em; cursor: pointer; padding: 4px 2px; }
      .panel-spacer { flex: 1; }
      .panel-btn { background: none; border: none; color: #9d9d9d; cursor: pointer; font-size: 11px; padding: 2px 6px; border-radius: 4px; }
      .panel-btn:hover { background: #2b2b2b; color: #e6e6e6; }
      #term-out { flex: 1; overflow: auto; margin: 0; padding: 8px 12px 2px; color: #cccccc; white-space: pre-wrap; word-break: break-word; }
      .terminal-cmd { color: #9cdcfe; }
      .terminal-warn { color: #f0c674; }
      .terminal-input-row { display: flex; align-items: center; gap: 8px; padding: 4px 12px 8px; flex: none; }
      .terminal-prompt { color: #7ec45e; white-space: nowrap; }
      .terminal-input { flex: 1; background: #1e1e1e; border: 1px solid #2b2b2b; color: #e6e6e6; padding: 5px 8px; border-radius: 6px; font: inherit; outline: none; }
      .terminal-input:focus { border-color: #3b82f6; }
      #nova-bottom-panel.collapsed { height: 0 !important; min-height: 0; overflow: hidden; border-top: none; box-shadow: none; }
    </style>
    <div id="nova-bottom-panel">
      <div id="panel-resizer" title="Drag to resize (Ctrl+Backtick toggles)"></div>
      <div class="panel-header">
        <span class="panel-tab active" id="panel-tab-terminal" onclick="focusTerminal()">TERMINAL</span>
        <span class="panel-spacer"></span>
        <button class="panel-btn" onclick="clearTerminal()">Clear</button>
        <button class="panel-btn" onclick="togglePanel(true)" id="panel-chevron" title="Hide panel (Ctrl+Backtick)">Down</button>
      </div>
      <pre id="term-out" aria-live="polite"></pre>
      <form id="term-form" class="terminal-input-row">
        <span class="terminal-prompt" id="term-prompt">&gt;</span>
        <input id="term-in" class="terminal-input" autocomplete="off" spellcheck="false" placeholder="Run a command in the project (nova build --minify, git status, cd src)" />
      </form>
    </div>
</body>
</html>"##;
