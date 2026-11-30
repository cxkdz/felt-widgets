(() => {
  const send = event => {
    if (!window.felt?.forwardDesktopInput) return;
    window.felt.forwardDesktopInput({
      type: event.type,
      x: event.clientX,
      y: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      button: event.button,
      buttons: event.buttons,
      pointerId: event.pointerId || 1,
      pointerType: event.pointerType || "mouse",
      deltaX: event.deltaX || 0,
      deltaY: event.deltaY || 0,
      ctrlKey: !!event.ctrlKey,
      shiftKey: !!event.shiftKey,
      altKey: !!event.altKey,
      metaKey: !!event.metaKey,
    });
  };
  document.addEventListener("pointerdown", event => {
    try { document.body.setPointerCapture(event.pointerId); } catch {}
    send(event);
  }, true);
  // Crossing the native window region is not a move in the underlying page.
  // Report its boundary so renderer hover and toolbar timers cannot get stuck.
  ["pointerenter", "pointerleave"].forEach(type => {
    document.addEventListener(type, event => {
      if (event.target === document.documentElement) send(event);
    }, true);
  });
  ["pointermove", "pointerup", "pointercancel", "mousedown", "mouseup", "click", "dblclick", "contextmenu", "wheel"].forEach(type => {
    document.addEventListener(type, event => {
      if (type === "contextmenu") event.preventDefault();
      send(event);
    }, { capture: true, passive: type !== "wheel" && type !== "contextmenu" });
  });
})();
