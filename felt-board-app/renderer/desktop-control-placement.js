(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FeltDesktopControls = api;
})(typeof window === 'object' ? window : globalThis, function () {
  function createController(root, { notify = () => {} } = {}) {
    let offset = { x: 0, y: 0 }, unavailable = false;
    const round = value => Math.round(value * 1000) / 1000;
    const visible = element => {
      for (let node = element; node; node = node.parentElement) {
        const style = root.getComputedStyle(node);
        if (node.hidden || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    const measure = () => {
      const rects = ['quickPhoto', 'editToggle', 'editBar'].map(id => root.document.getElementById(id))
        .filter(element => element && visible(element)).map(element => element.getBoundingClientRect())
        .filter(rect => rect.right > rect.left && rect.bottom > rect.top);
      if (!rects.length) return null;
      const left = Math.min(...rects.map(rect => rect.left)), top = Math.min(...rects.map(rect => rect.top));
      return { x: round(left - offset.x), y: round(top - offset.y),
        width: round(Math.max(...rects.map(rect => rect.right)) - left), height: round(Math.max(...rects.map(rect => rect.bottom)) - top) };
    };
    const apply = point => {
      const preferred = measure();
      if (!preferred) return;
      if (point === null) {
        if (!unavailable) notify('桌面图标占满了按钮位置，可双击毛毡板快捷方式进入交互模式。');
        unavailable = true; return;
      }
      if (!point || ![point.x, point.y].every(Number.isFinite)) return;
      unavailable = false;
      const next = { x: round(point.x - preferred.x), y: round(point.y - preferred.y) };
      if (Math.abs(next.x - offset.x) < 0.25 && Math.abs(next.y - offset.y) < 0.25) return;
      offset = next;
      root.document.documentElement.style.setProperty('--desktop-controls-x', next.x + 'px');
      root.document.documentElement.style.setProperty('--desktop-controls-y', next.y + 'px');
      root.dispatchEvent(new root.Event('desktop-control-layout'));
    };
    const unsubscribe = root.felt?.onDesktopControlPosition?.(apply);
    return { measure, apply, dispose() { if (typeof unsubscribe === 'function') unsubscribe(); } };
  }
  return { createController };
});
