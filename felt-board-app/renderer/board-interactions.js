// Shared desktop-board interaction rules. Also exported for isolated regressions.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BoardInteractions = api;
})(typeof window === "object" ? window : globalThis, function (root) {
  const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const interactive = target => !!target?.closest?.(
    'button,a,input,textarea,select,[contenteditable]:not([contenteditable="false"]),[data-no-drag],.wg-todo-text,.wg-count-title,.wg-count-date,.wg-weather-place,.wg-pomo-time,.scale-h,.rot-h'
  );
  function position(saved, x, y) {
    return { x: finite(saved?.x, x), y: finite(saved?.y, y) };
  }
  function boundaryShift(rect, width, height, margin = 24) {
    const axis = (start, size, available) => {
      const room = Math.max(1, available - margin * 2);
      const target = size <= room ? clamp(start, margin, available - margin - size)
        : clamp(start, margin - size + Math.min(80, size), available - margin - Math.min(80, size));
      return target - start;
    };
    return { x: axis(rect.left, rect.width, width), y: axis(rect.top, rect.height, height) };
  }
  function localDelta(x, y, rotation = 0, scale = 1) {
    const angle = rotation * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
    return { x: (x * c + y * s) / scale, y: (-x * s + y * c) / scale };
  }

  let activeGesture = null, suppressedClick = null;
  root.document?.addEventListener("click", event => {
    const suppressed = suppressedClick;
    if (!suppressed || Date.now() > suppressed.until || !suppressed.element.contains(event.target)) return;
    suppressedClick = null;
    event.preventDefault(); event.stopImmediatePropagation();
  }, true);

  function bindGesture(element, { allow = () => true, start = () => {}, move, end = () => {}, threshold = 5, scope = element } = {}) {
    element.addEventListener("pointerdown", down => {
      if (down.button !== 0 || down.isPrimary === false || !allow(down)) return;
      activeGesture?.(true);
      suppressedClick = null;
      let moved = false, finished = false, captured = false;
      const finish = cancelled => {
        if (finished) return;
        finished = true;
        root.removeEventListener("pointermove", onMove, true);
        root.removeEventListener("pointerup", onUp, true);
        root.removeEventListener("pointercancel", onCancel, true);
        root.removeEventListener("blur", onCancel);
        element.removeEventListener("lostpointercapture", onLost);
        if (captured) { try { element.releasePointerCapture(down.pointerId); } catch {} }
        if (activeGesture === finish) activeGesture = null;
        if (moved) {
          suppressedClick = { element: scope, until: Date.now() + 600 };
          end({ cancelled, down });
        }
      };
      const onMove = event => {
        if (event.pointerId !== down.pointerId) return;
        if (event.buttons === 0) { finish(true); return; }
        if (!moved) {
          if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < threshold) return;
          moved = true;
          start(down);
          try { element.setPointerCapture(down.pointerId); captured = true; } catch {}
        }
        event.preventDefault();
        move(event, down);
      };
      const onUp = event => { if (event.pointerId === down.pointerId) finish(false); };
      const onCancel = event => { if (!event || event.pointerId == null || event.pointerId === down.pointerId) finish(true); };
      const onLost = event => { if (event.pointerId === down.pointerId) finish(true); };
      activeGesture = finish;
      root.addEventListener("pointermove", onMove, { capture: true, passive: false });
      root.addEventListener("pointerup", onUp, true);
      root.addEventListener("pointercancel", onCancel, true);
      root.addEventListener("blur", onCancel);
      element.addEventListener("lostpointercapture", onLost);
    });
  }

  let activeEditor = null;
  function finishEditing(cancel = false) { activeEditor?.finish(cancel); }
  root.document?.addEventListener("pointerdown", event => {
    // A new press starts a deliberate click, including presses on controls
    // which intentionally never enter bindGesture().
    suppressedClick = null;
    if (activeEditor && !activeEditor.element.contains(event.target)) activeEditor.finish(false);
  }, true);
  root.addEventListener?.("blur", () => finishEditing(false));
  root.addEventListener?.("beforeunload", () => finishEditing(false));

  function bindEditor(element, { multiline = false, selectAll = false, focus = () => {}, release = () => {}, change = () => {} } = {}) {
    let original = "", composing = false, editing = false;
    const readText = () => {
      // Chromium can represent an Enter as nested blocks even in plaintext-only
      // mode; textContent would concatenate those lines and silently lose them.
      const value = typeof element.innerText === "string" ? element.innerText : element.textContent;
      const text = value.replace(/\r\n?/g, "\n");
      return multiline ? text : text.replace(/\n/g, " ");
    };
    function publish(options) {
      const normalized = change(readText(), options);
      if (!options.draft && typeof normalized === "string") element.textContent = normalized;
    }
    function finish(cancel = false) {
      if (!editing) return;
      editing = false; composing = false;
      if (activeEditor?.element === element) activeEditor = null;
      if (cancel) element.textContent = original;
      element.contentEditable = "false";
      publish({ draft: false, cancel });
      element.blur();
      release();
    }
    function begin() {
      if (editing) return;
      finishEditing(false);
      original = readText();
      editing = true;
      activeEditor = { element, finish };
      focus();
      element.contentEditable = "plaintext-only";
      element.focus();
      if (selectAll) {
        try {
          const range = root.document.createRange(); range.selectNodeContents(element);
          const selection = root.getSelection(); selection.removeAllRanges(); selection.addRange(range);
        } catch {}
      }
    }
    element.dataset.noDrag = "";
    element.addEventListener("blur", () => finish(false));
    element.addEventListener("compositionstart", () => { composing = true; });
    element.addEventListener("compositionend", () => { composing = false; if (editing) publish({ draft: true, cancel: false }); });
    element.addEventListener("input", () => { if (editing && !composing) publish({ draft: true, cancel: false }); });
    element.addEventListener("keydown", event => {
      if (!editing || composing || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(true); }
      else if (event.key === "Enter" && (!multiline || event.ctrlKey || event.metaKey)) {
        event.preventDefault(); event.stopPropagation(); finish(false);
      }
    });
    const api = { begin, finish };
    element._boardEditor = api;
    return api;
  }
  return { finite, clamp, interactive, position, boundaryShift, localDelta, bindGesture, bindEditor, finishEditing };
});
