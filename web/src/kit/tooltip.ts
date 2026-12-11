// Tooltips of PK95 Core's UI kit (pk95.js): data-tip="…" on any element, one layer for the whole
// page. Shows right away on hover and on keyboard focus, on touch with a tap; the first line of a
// multi-line tip is bold. SVG elements and [data-tip-follow] follow the pointer (status bars).

let installed = false;

export function installTooltips(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  const GAP = 8;
  let layer: HTMLDivElement | null = null;
  let target: Element | null = null;
  let point: { x: number; y: number } | null = null;
  let follow = false;
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let described: [Element, string | null] | null = null;

  const ensureLayer = (): HTMLDivElement => {
    if (layer?.isConnected) return layer;
    layer = document.createElement('div');
    layer.id = 'pk95-tip';
    layer.setAttribute('role', 'tooltip');
    layer.hidden = true;
    layer.className =
      'pointer-events-none fixed left-0 top-0 z-[70] max-w-[min(20rem,calc(100vw-16px))] rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs leading-snug text-gray-700 shadow-lg break-words dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200';
    document.body.appendChild(layer);
    return layer;
  };

  const fill = (text: string): void => {
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    layer?.replaceChildren(
      ...lines.map((line, index) => {
        const div = document.createElement('div');
        div.textContent = line;
        if (index === 0 && lines.length > 1) div.className = 'mb-0.5 font-semibold text-gray-900 dark:text-white';
        return div;
      }),
    );
  };

  const place = (): void => {
    if (!target || !layer || layer.hidden) return;
    const w = layer.offsetWidth;
    const h = layer.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    let x: number;
    let above: number;
    let below: number;
    if (follow && point) {
      x = point.x;
      above = point.y - 14;
      below = point.y + 18;
    } else {
      const r = target.getBoundingClientRect();
      x = r.left + r.width / 2;
      above = r.top - 6;
      below = r.bottom + 6;
    }
    let top = above - h;
    if (top < GAP) top = below;
    if (top + h > vh - GAP) top = Math.max(GAP, vh - GAP - h);
    const left = Math.min(Math.max(GAP, x - w / 2), Math.max(GAP, vw - GAP - w));
    layer.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  };

  const undescribe = (): void => {
    if (!described) return;
    const [element, before] = described;
    if (before === null) element.removeAttribute('aria-describedby');
    else element.setAttribute('aria-describedby', before);
    described = null;
  };

  const hide = (): void => {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    undescribe();
    target = null;
    if (layer) layer.hidden = true;
  };

  const tipText = (element: Element): string => (element.getAttribute('data-tip') ?? '').trim();

  const show = (element: Element, event: PointerEvent | null = null): void => {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    const text = tipText(element);
    if (!text) return hide();
    const tip = ensureLayer();
    if (target !== element) undescribe();
    target = element;
    follow = element instanceof SVGElement || element.hasAttribute('data-tip-follow');
    point = event && (event.clientX || event.clientY) ? { x: event.clientX, y: event.clientY } : null;
    fill(text);
    tip.hidden = false;
    place();
    if (!described && element.getAttribute('aria-label') !== text) {
      described = [element, element.getAttribute('aria-describedby')];
      element.setAttribute('aria-describedby', [described[1], 'pk95-tip'].filter(Boolean).join(' '));
    }
  };

  const showSoon = (element: Element, event: PointerEvent): void => {
    clearTimeout(hideTimer);
    if (element === target) return;
    clearTimeout(showTimer);
    if (layer && !layer.hidden) return show(element, event);
    showTimer = setTimeout(() => show(element, event), 60);
  };
  const hideSoon = (): void => {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 80);
  };

  const tipOf = (node: EventTarget | null): Element | null => (node instanceof Element ? node.closest('[data-tip]') : null);

  document.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    const element = tipOf(event.target);
    if (element) showSoon(element, event);
    else {
      clearTimeout(showTimer);
      if (target) hideSoon();
    }
  });
  document.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch' || !target || !follow) return;
      point = { x: event.clientX, y: event.clientY };
      place();
    },
    { passive: true },
  );
  document.documentElement.addEventListener('pointerleave', () => hideSoon());
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.pointerType !== 'touch') return;
      const element = tipOf(event.target);
      if (element) show(element, event);
      else hide();
    },
    { passive: true },
  );
  document.addEventListener('focusin', (event) => {
    const element = tipOf(event.target);
    if (element && event.target instanceof Element && event.target.matches(':focus-visible')) show(element);
    else if (target && !element) hide();
  });
  document.addEventListener('focusout', (event) => {
    if (target && event.target instanceof Node && target.contains(event.target)) hide();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && target) hide();
  });
  window.addEventListener(
    'scroll',
    () => {
      if (!target) return;
      const r = target.getBoundingClientRect();
      if (follow || r.bottom < 0 || r.top > window.innerHeight) hide();
      else place();
    },
    { capture: true, passive: true },
  );
  window.addEventListener('resize', () => hide());
  // React re-renders: a tip whose element left the page goes too; a changed text is shown.
  new MutationObserver(() => {
    if (!target) return;
    if (!target.isConnected) return hide();
    const text = tipText(target);
    if (!text) return hide();
    fill(text);
    place();
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-tip'] });
}
