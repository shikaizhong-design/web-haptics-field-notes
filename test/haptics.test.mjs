import test from 'node:test';
import assert from 'node:assert/strict';

function createDomStub() {
  class FakeTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn, opts) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      const entry = { fn };
      this._listeners.get(type).add(entry);
      if (opts?.signal) {
        opts.signal.addEventListener('abort', () => {
          this._listeners.get(type)?.delete(entry);
        }, { once: true });
      }
    }
    dispatch(type, event = {}) {
      const ev = {
        type,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        ...event,
      };
      for (const entry of [...(this._listeners.get(type) ?? [])]) {
        entry.fn(ev);
      }
      return ev;
    }
    dispatchEvent(event) {
      this.dispatch(event.type, event);
      if (event.bubbles && this.parent) this.parent.dispatchEvent(event);
      return !event.defaultPrevented;
    }
    listenerCount(type) {
      return this._listeners.get(type)?.size ?? 0;
    }
  }

  class FakeElement extends FakeTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.attrs = {};
      this.children = [];
      this.parent = null;
      this.style = {};
      this.checked = false;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    append(...nodes) {
      for (const n of nodes) {
        n.parent = this;
        this.children.push(n);
      }
    }
    closest(selector) {
      // Only what haptics.js asks for: ':disabled' on this element or an ancestor.
      if (selector !== ':disabled') throw new Error(`unsupported selector ${selector}`);
      for (let node = this; node; node = node.parent) if (node.disabled) return node;
      return null;
    }
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains?.(node));
    }
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter((c) => c !== this);
      this.parent = null;
    }
  }

  class FakeMouseEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }

  return { FakeElement, FakeTarget, FakeMouseEvent };
}

function withEnv(t, { navValue, hasSwitch = true, coarse = true }, run) {
  const { FakeElement, FakeTarget, FakeMouseEvent } = createDomStub();
  const win = new FakeTarget();
  let hitEl = null;
  let clock = 0;

  class FakeHTMLInputElement {}
  if (hasSwitch) FakeHTMLInputElement.prototype.switch = true;

  const prev = {
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    HTMLInputElement: Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement'),
    matchMedia: Object.getOwnPropertyDescriptor(globalThis, 'matchMedia'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    addEventListener: Object.getOwnPropertyDescriptor(globalThis, 'addEventListener'),
    getComputedStyle: Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle'),
    MouseEvent: Object.getOwnPropertyDescriptor(globalThis, 'MouseEvent'),
    performance: Object.getOwnPropertyDescriptor(globalThis, 'performance'),
  };

  Object.defineProperty(globalThis, 'navigator', { value: navValue, configurable: true });
  Object.defineProperty(globalThis, 'HTMLInputElement', { value: FakeHTMLInputElement, configurable: true });
  Object.defineProperty(globalThis, 'matchMedia', { value: () => ({ matches: coarse }), configurable: true });
  Object.defineProperty(globalThis, 'document', {
    value: {
      createElement: (tag) => new FakeElement(tag),
      elementFromPoint: () => hitEl,
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'addEventListener', { value: win.addEventListener.bind(win), configurable: true });
  Object.defineProperty(globalThis, 'getComputedStyle', { value: () => ({ position: 'static' }), configurable: true });
  Object.defineProperty(globalThis, 'MouseEvent', { value: FakeMouseEvent, configurable: true });
  Object.defineProperty(globalThis, 'performance', { value: { now: () => clock }, configurable: true });

  t.after(() => {
    for (const [key, desc] of Object.entries(prev)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });

  return run({
    FakeElement,
    win,
    setHit: (el) => { hitEl = el; },
    advance: (ms) => { clock += ms; },
  });
}

test('attachDragHaptics tracks pointerId, enforces MOVE_GAP=2, and cleans up on destroy()', async (t) => {
  await withEnv(t, { navValue: { userAgent: 'iPhone' } }, async ({ FakeElement, win, advance }) => {
    const { attachDragHaptics } = await import(`../src/haptics.js?drag=${Date.now()}`);
    const surface = new FakeElement('div');
    const drag = attachDragHaptics(surface);
    assert.ok(drag);
    assert.equal(surface.style.position, 'relative');
    assert.equal(win.listenerCount('pointermove'), 1);

    drag.input.dispatch('pointerdown', { pointerId: 1 });
    // Before ARM_MS (260ms), queued ticks must wait and pointermove does not move the switch yet.
    drag.tick();
    assert.equal(drag.input.style.transform, undefined);
    advance(300);

    // Unrelated pointer 2 must not park or cancel pointer 1.
    win.dispatch('pointermove', { pointerId: 2 });
    win.dispatch('pointerup', { pointerId: 2 });
    assert.equal(drag.input.style.transform, undefined);

    // First armed move releases the queued tick (flips off->on => translateX(-10000px)); pointerup clears it.
    win.dispatch('pointermove', { pointerId: 1 });
    assert.equal(drag.input.style.transform, 'translateX(-10000px)');
    win.dispatch('pointerup', { pointerId: 1 });
    assert.equal(drag.input.style.transform, '');

    // New touch: move without tick parks switch safely on the idle side (on=false -> translateX(10000px)).
    drag.input.dispatch('pointerdown', { pointerId: 3 });
    advance(300);
    win.dispatch('pointermove', { pointerId: 3 });
    assert.equal(drag.input.style.transform, 'translateX(10000px)');

    // MOVE_GAP=2: immediate second tick after first release requires 2 pointermoves.
    drag.tick();
    assert.equal(drag.input.style.transform, 'translateX(-10000px)'); // flips immediately (moves=Infinity >= 2)
    drag.tick();
    assert.equal(drag.input.style.transform, 'translateX(-10000px)'); // moves=0 < 2
    win.dispatch('pointermove', { pointerId: 3 });
    assert.equal(drag.input.style.transform, 'translateX(-10000px)'); // moves=1 < 2
    win.dispatch('pointermove', { pointerId: 3 });
    assert.equal(drag.input.style.transform, 'translateX(10000px)'); // moves=2 flips

    // pointercancel also ends tracking cleanly and resets transform.
    win.dispatch('pointercancel', { pointerId: 3 });
    assert.equal(drag.input.style.transform, '');

    drag.destroy();
    assert.equal(surface.children.length, 0);
    assert.equal(win.listenerCount('pointermove'), 0);
    assert.equal(win.listenerCount('pointerup'), 0);
    assert.equal(win.listenerCount('pointercancel'), 0);
  });
});

test('attachTapHaptics forwards taps within SLOP and suppresses swipes', async (t) => {
  await withEnv(t, { navValue: { userAgent: 'iPhone' } }, async ({ FakeElement, win, setHit }) => {
    const { attachTapHaptics } = await import(`../src/haptics.js?tap=${Date.now()}`);
    const host = new FakeElement('div');
    const child = new FakeElement('span');
    host.append(child);
    setHit(child);

    let clicks = 0;
    const forwarded = [];
    child.addEventListener('click', (ev) => {
      forwarded.push({ clientX: ev.clientX, clientY: ev.clientY, bubbles: ev.bubbles });
    });
    host.addEventListener('click', () => { clicks += 1; });

    const tap = attachTapHaptics(host);
    assert.ok(tap);

    // Small move <= SLOP (10px) -> forwards click to hit child with initial tap coordinates.
    tap.input.dispatch('pointerdown', { pointerId: 10, clientX: 50, clientY: 50 });
    win.dispatch('pointermove', { pointerId: 10, clientX: 54, clientY: 54 });
    win.dispatch('pointerup', { pointerId: 10 });
    const tapEv = tap.input.dispatch('click', { clientX: 54, clientY: 54 });
    assert.equal(tapEv.propagationStopped, true);
    assert.equal(tapEv.defaultPrevented, false);
    assert.equal(clicks, 1);
    assert.deepEqual(forwarded, [{ clientX: 50, clientY: 50, bubbles: true }]);

    // Swipe > SLOP -> calls preventDefault() and does not forward click.
    tap.input.dispatch('pointerdown', { pointerId: 11, clientX: 50, clientY: 50 });
    win.dispatch('pointermove', { pointerId: 11, clientX: 80, clientY: 50 });
    assert.match(tap.input.style.transform, /^translateX\(/);
    win.dispatch('pointerup', { pointerId: 11 });
    const swipeEv = tap.input.dispatch('click', { clientX: 80, clientY: 50 });
    assert.equal(swipeEv.defaultPrevented, true);
    assert.equal(clicks, 1);

    // pointercancel (e.g. scroll takeover) -> treated as swipe and cancels click.
    tap.input.dispatch('pointerdown', { pointerId: 12, clientX: 50, clientY: 50 });
    win.dispatch('pointercancel', { pointerId: 12 });
    const cancelEv = tap.input.dispatch('click', { clientX: 50, clientY: 50 });
    assert.equal(cancelEv.defaultPrevented, true);
    assert.equal(clicks, 1);

    tap.destroy();
    assert.equal(host.children.length, 1);
    assert.equal(win.listenerCount('pointermove'), 0);
  });
});

test('attachTapHaptics does not forward a tap to a disabled control', async (t) => {
  await withEnv(t, { navValue: { userAgent: 'iPhone' } }, async ({ FakeElement, win, setHit }) => {
    const { attachTapHaptics } = await import(`../src/haptics.js?disabled=${Date.now()}`);
    const host = new FakeElement('div');
    const button = new FakeElement('button');
    const label = new FakeElement('span');
    button.append(label);
    host.append(button);
    let clicks = 0;
    button.addEventListener('click', () => { clicks += 1; });
    const tap = attachTapHaptics(host);

    const tapOn = (hit, pointerId) => {
      setHit(hit);
      tap.input.dispatch('pointerdown', { pointerId, clientX: 20, clientY: 20 });
      win.dispatch('pointerup', { pointerId });
      return tap.input.dispatch('click', { clientX: 20, clientY: 20 });
    };

    // Enabled: forwarded as before.
    tapOn(label, 1);
    assert.equal(clicks, 1);

    // Disabled (hit on the button itself or on its content): the switch's own click is still stopped, nothing is
    // forwarded, as with a real tap on a disabled button.
    button.disabled = true;
    assert.equal(tapOn(button, 2).propagationStopped, true);
    tapOn(label, 3);
    assert.equal(clicks, 1);

    tap.destroy();
  });
});

test('tick() respects userActivation and forwards duration or pattern to navigator.vibrate', async (t) => {
  const vibrated = [];
  const navValue = {
    userAgent: 'Android',
    userActivation: { hasBeenActive: false },
    vibrate: (p) => { vibrated.push(p); return true; },
  };
  await withEnv(t, { navValue, hasSwitch: false, coarse: false }, async ({ FakeElement }) => {
    const { canVibrate, usesSwitchHaptics, attachDragHaptics, attachTapHaptics, tick } =
      await import(`../src/haptics.js?android=${Date.now()}`);
    assert.equal(canVibrate, true);
    assert.equal(usesSwitchHaptics, false);
    assert.equal(attachDragHaptics(new FakeElement('div')), null);
    assert.equal(attachTapHaptics(new FakeElement('div')), null);
    assert.equal(tick(18), false);
    assert.deepEqual(vibrated, []);

    navValue.userActivation.hasBeenActive = true;
    assert.equal(tick(18), true);
    assert.equal(tick([80, 60]), true);
    assert.deepEqual(vibrated, [18, [80, 60]]);
  });
});
