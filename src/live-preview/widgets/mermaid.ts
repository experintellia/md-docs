import { type EditorView, WidgetType } from '@codemirror/view';
import { faExpand, faXmark } from '@fortawesome/free-solid-svg-icons';
import { faSvg } from '../../ui/icon.ts';
import { trapFocus } from '../../ui/modal.ts';

type Drawn = { svg: string } | { error: string };

// Past this a diagram is given up on and its worker killed. Pele draws a
// typical diagram in milliseconds. A fresh worker gets longer: it first loads
// and compiles 700 KB of script, which a slow phone may take seconds over.
const TIMEOUT = 5000;
const FIRST_TIMEOUT = 15000;

// ponytail: Pele (Obsidian's Mermaid renderer) runs in a worker that starts
// with the first diagram a document shows, as KaTeX loads with the first
// formula. Until a diagram is drawn its block shows the source.
let worker: Worker | undefined;
// One diagram at a time, so a timeout kills only the one that ran over.
let queue: Promise<unknown> = Promise.resolve();

function drawInWorker(source: string): Promise<Drawn> {
  const drawn = queue.then(() => new Promise<Drawn>((resolve) => {
    const fresh = !worker;
    let w: Worker;
    try {
      w = worker ??= new Worker(new URL('./mermaid-worker.ts', import.meta.url));
    } catch {
      // A host that refuses workers: no diagrams, but nothing else stuck.
      resolve({ error: 'Could not draw this diagram' });
      return;
    }
    const fail = (error: string) => {
      w.terminate();
      worker = undefined;
      resolve({ error });
    };
    const timer = setTimeout(() => fail('Took too long to draw'), fresh ? FIRST_TIMEOUT : TIMEOUT);
    w.onmessage = ({ data }: MessageEvent<Drawn>) => {
      clearTimeout(timer);
      resolve(data);
    };
    w.onerror = () => {
      clearTimeout(timer);
      fail('Could not draw this diagram');
    };
    w.postMessage(source);
  }));
  queue = drawn;
  return drawn;
}

// A block is redrawn each time it comes back into view: the cursor leaves it,
// it scrolls back in, the document is reopened. Without this each would show
// its source until the worker answered, and a diagram that timed out would
// hold every other one up for another five seconds.
//
// ponytail: the last 50 sources, results kept whole. A note with more
// diagrams than that redraws some of them; raise it if one does.
const CACHE = 50;
const drawn = new Map<string, Promise<Drawn>>();
const settled = new Map<string, Drawn>();

function draw(source: string): Promise<Drawn> {
  let result = drawn.get(source);
  if (!result) {
    result = drawInWorker(source).then((d) => {
      if (drawn.has(source)) settled.set(source, d);
      return d;
    });
    drawn.set(source, result);
    if (drawn.size > CACHE) {
      const oldest = drawn.keys().next().value!;
      drawn.delete(oldest);
      settled.delete(oldest);
    }
  }
  return result;
}

function show(el: HTMLElement, d: Drawn): void {
  if ('svg' in d) {
    // Pele escapes the diagram's text and filters its styles and links,
    // and the worker supplies no icon or math markup, which it would not
    // filter. See https://pele.run/security.
    el.innerHTML = d.svg;
    const expand = el.appendChild(document.createElement('button'));
    expand.type = 'button';
    expand.className = 'md-mermaid-expand';
    expand.title = 'Full screen';
    expand.setAttribute('aria-label', 'Show diagram full screen');
    expand.appendChild(faSvg(faExpand));
    // Not the caret into the editor, as on the copy button; click, so Enter
    // and Space open it too.
    expand.addEventListener('mousedown', (event) => { event.preventDefault(); });
    // Not again from a held Enter's repeats, which would click the × it
    // focuses and then reopen.
    expand.addEventListener('keydown', (e) => { if (e.repeat) e.preventDefault(); });
    expand.addEventListener('click', () => { fullScreen(d.svg); });
  } else {
    // Half-typed, unsupported or too big: the source stays up, the reason
    // under it — not in a tooltip, which a phone cannot hover. As text:
    // the message can quote the diagram.
    el.classList.add('md-mermaid-error');
    el.appendChild(document.createElement('div')).textContent = d.error;
  }
}

/**
 * The diagram over the whole window: a drag pans it, the wheel or a pinch
 * zooms it about the pointer. Closes on its button or Escape.
 */
function fullScreen(svg: string): void {
  const overlay = document.body.appendChild(document.createElement('div'));
  overlay.className = 'md-mermaid-full';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Diagram');
  const stage = overlay.appendChild(document.createElement('div'));
  stage.className = 'md-mermaid-stage';
  stage.innerHTML = svg;
  const close = overlay.appendChild(document.createElement('button'));
  close.type = 'button';
  close.className = 'md-mermaid-close';
  close.title = 'Close';
  close.setAttribute('aria-label', 'Close');
  close.appendChild(faSvg(faXmark));

  // Fitted to the window by its viewBox, then moved by this.
  let x = 0, y = 0, s = 1;
  const place = () => { stage.style.transform = `translate(${x}px, ${y}px) scale(${s})`; };
  const zoomAt = (factor: number, cx: number, cy: number) => {
    const f = Math.min(Math.max(s * factor, 0.2), 40) / s;
    x = cx - (cx - x) * f;
    y = cy - (cy - y) * f;
    s *= f;
    place();
  };

  overlay.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomAt(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.002)), e.clientX, e.clientY);
  }, { passive: false });

  // One pointer pans; two pan by their midpoint and zoom by their spread.
  const down = new Map<number, { x: number; y: number }>();
  const mid = () => {
    const [a, b] = [...down.values()];
    return b ? { x: (a!.x + b.x) / 2, y: (a!.y + b.y) / 2, d: Math.hypot(a!.x - b.x, a!.y - b.y) } : { ...a!, d: 0 };
  };
  overlay.addEventListener('pointerdown', (e) => {
    // The main button only: a right press can open a menu that eats its
    // pointerup, and the diagram would then follow a released mouse.
    if (e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest('button')) return;
    overlay.setPointerCapture(e.pointerId);
    down.set(e.pointerId, { x: e.clientX, y: e.clientY });
  });
  overlay.addEventListener('pointermove', (e) => {
    if (!down.has(e.pointerId)) return;
    const before = mid();
    down.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const after = mid();
    x += after.x - before.x;
    y += after.y - before.y;
    if (before.d && after.d) zoomAt(after.d / before.d, after.x, after.y);
    else place();
  });
  const up = (e: PointerEvent) => { down.delete(e.pointerId); };
  overlay.addEventListener('pointerup', up);
  overlay.addEventListener('pointercancel', up);
  overlay.addEventListener('lostpointercapture', up);

  const release = trapFocus(overlay, close);
  // Not on the overlay: a press on the diagram leaves focus on <body>.
  // Captured on window and stopped, ahead of the history screen's own Escape
  // (its Rendered view draws diagrams too), which would close that as well.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    e.preventDefault();
    done();
  };
  const done = () => {
    if (!overlay.isConnected) return;
    window.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
  };
  close.addEventListener('click', done);
  // A tap soon after a pinch or drag can reach × without Chrome making it a
  // click. preventDefault: no click then lands on the editor under it.
  close.addEventListener('touchend', (e) => {
    e.preventDefault();
    done();
  });
  window.addEventListener('keydown', onKey, true);
}

/**
 * A ```mermaid fence, drawn. Replaces the block while the cursor is elsewhere,
 * like a table or a `$$` block; `buildMermaid` leaves the source as soon as the
 * selection touches it.
 */
export class MermaidWidget extends WidgetType {
  readonly source: string;

  constructor(source: string) {
    super();
    this.source = source;
  }

  override eq(other: MermaidWidget): boolean {
    return other.source === this.source;
  }

  override toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div');
    el.className = 'md-mermaid';
    el.dir = 'ltr';
    // A widget swallows its events, and a phone has no arrow key to reach the
    // source instead: a tap opens it, as on a `$$` block.
    el.addEventListener('mousedown', (event) => {
      if (view.state.readOnly) return;
      // Not on the scrollbar of a diagram or error too wide for the line.
      const scrollbar = el.scrollWidth > el.clientWidth && event.offsetY >= el.clientHeight;
      if (event.target === el && scrollbar) return;
      if (event.target instanceof Element && event.target.closest('.md-mermaid-expand')) return;
      event.preventDefault();
      view.focus();
      view.dispatch({ selection: { anchor: view.posAtDOM(el) } });
    });
    el.textContent = this.source;
    const known = settled.get(this.source);
    if (known) {
      // Drawn before: at once, so the block keeps its height.
      show(el, known);
      return el;
    }
    void draw(this.source).then((d) => {
      show(el, d);
      // It just changed size under CodeMirror's feet.
      if (el.isConnected) view.requestMeasure();
    });
    return el;
  }
}
