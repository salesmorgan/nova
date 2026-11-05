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
              morphNode(document.body, next.body);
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
        const isRemote = /^https?:///.test(url) || url.charAt(0) === '/';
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
