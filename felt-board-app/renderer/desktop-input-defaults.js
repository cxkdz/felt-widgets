// dispatchEvent preserves click activation, but synthetic presses and wheels
// do not perform Chromium's normal focus/scroll defaults. Supply only those
// missing defaults for input received through the desktop companion window.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FeltDesktopInput = api;
})(typeof window === "object" ? window : globalThis, function () {
  const focusSelector = 'input,textarea,select,button,a[href],[tabindex],[contenteditable]:not([contenteditable="false"])';
  const editSelector = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])';
  const clamp = (number, minimum, maximum) => Math.max(minimum, Math.min(maximum, number));

  function scrollDefault(root, target, event) {
    // A modifier wheel is normally handled by an application zoom gesture.
    if (event.ctrlKey || event.metaKey) return;
    let remainingX = Number(event.deltaX) || 0, remainingY = Number(event.deltaY) || 0;
    if (event.shiftKey && !remainingX) { remainingX = remainingY; remainingY = 0; }
    const scrollingElement = root.document.scrollingElement;
    for (let node = target; node; node = node.parentElement) {
      const style = root.getComputedStyle(node);
      for (const axis of ["X", "Y"]) {
        const delta = axis === "X" ? remainingX : remainingY;
        if (!delta) continue;
        const overflow = style["overflow" + axis];
        const scrollable = /^(auto|scroll|overlay)$/.test(overflow) ||
          node === scrollingElement && !/^(hidden|clip)$/.test(overflow);
        if (!scrollable) continue;
        const offset = axis === "X" ? "scrollLeft" : "scrollTop";
        const maximum = Math.max(0, Number(node[axis === "X" ? "scrollWidth" : "scrollHeight"]) - Number(node[axis === "X" ? "clientWidth" : "clientHeight"]));
        const before = Number(node[offset]) || 0;
        if (maximum > 0) node[offset] = clamp(before + delta, 0, maximum);
        let remainder = delta - ((Number(node[offset]) || 0) - before);
        if (/^(contain|none)$/.test(style["overscrollBehavior" + axis])) remainder = 0;
        if (axis === "X") remainingX = remainder;
        else remainingY = remainder;
      }
      if (!remainingX && !remainingY) break;
    }
  }

  function createDefaultHandler(root) {
    let pointerPreventsFocus = false;
    root.addEventListener?.("blur", () => { pointerPreventsFocus = false; });
    return function applyDefault(target, event) {
      if (event.type === "pointerdown") { pointerPreventsFocus = event.defaultPrevented; return; }
      if (event.type === "pointercancel") { pointerPreventsFocus = false; return; }
      if (event.defaultPrevented) return;
      if (event.type === "wheel") { scrollDefault(root, target, event); return; }
      if (event.type !== "mousedown" || event.button !== 0 || pointerPreventsFocus) return;
      const focusTarget = target.closest?.(focusSelector);
      if (focusTarget?.matches?.(":disabled") || focusTarget?.inert) return;
      if (focusTarget) {
        if (focusTarget.matches(editSelector)) root.felt?.editFocus?.(true);
        focusTarget.focus({ preventScroll: true });
      } else if (root.document.activeElement !== root.document.body) {
        root.document.activeElement?.blur?.();
      }
    };
  }
  function createContextMenuHandler(root, notify = () => {}) {
    let pending = false;
    return async event => {
      // Application menus (photo replacement, scenery selection) own canceled
      // events. Both real and overlay-forwarded unclaimed events reach here.
      if (event.defaultPrevented || !root.felt?.showDesktopContextMenu) return;
      event.preventDefault();
      if (pending) return;
      pending = true;
      try {
        const result = await root.felt.showDesktopContextMenu({ x: event.clientX, y: event.clientY });
        if (!result?.ok || !result.dispatched) notify(result?.message || "系统桌面菜单暂时无法打开");
      } catch { notify("系统桌面菜单暂时无法打开"); }
      finally { pending = false; }
    };
  }
  return { createDefaultHandler, createContextMenuHandler };
});
