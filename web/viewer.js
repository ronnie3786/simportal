// Live viewer: one simulator, streamed over a WebSocket and driven by pointer, wheel and keyboard.
import { h, icon, api, toast, store, subscribe, topbar, openPalette, navigate, devUrl, deviceMeta, copyLine, copyText, mod } from './app.js';
import { touchSender } from './touch.js';
import { CODE_TO_USAGE } from '/keys.js';

const PKT = { H264_CONFIG: 2, H264_FRAME: 3, JPEG: 4 };
const touchUI = matchMedia('(pointer: coarse)').matches;
const prefs = {
  get quality() { return lsGet('simportal.quality') || (touchUI ? 'balanced' : 'high'); },
  set quality(v) { lsSet('simportal.quality', v); },
  get codec() { return lsGet('simportal.codec') || 'auto'; },
  set codec(v) { lsSet('simportal.codec', v); },
  get panel() { return lsGet('simportal.panel') !== 'closed'; },
  set panel(v) { lsSet('simportal.panel', v ? 'open' : 'closed'); },
};

let h264Support = null;
async function canDecodeH264() {
  if (h264Support !== null) return h264Support;
  h264Support = false;
  if ('VideoDecoder' in window && window.isSecureContext) {
    try {
      h264Support = (await VideoDecoder.isConfigSupported({ codec: 'avc1.640033', optimizeForLatency: true })).supported === true;
    } catch {}
  }
  return h264Support;
}

export function mountViewer(container, { ref, follow = false }) {
  let device = null;
  let ws = null;
  let wsTimer = null;
  let disposed = false;
  let live = false;
  let codec = 'jpeg';
  let decoder = null;
  let decoderConfig = '';
  let needKey = true;
  let decodeErrors = 0;
  let frameW = 0;
  let frameH = 0;
  let framesThisSecond = 0;
  let fps = 0;
  let rtt = null;
  let viewers = 1;
  let reconnectDelay = 500;
  let phase = 'Connecting'; // shown in the status line while not live
  let takeFocus = !follow; // true until the first hello for an explicitly opened simulator

  // --- DOM -----------------------------------------------------------------------

  const canvas = h('canvas', { width: 402, height: 874, 'aria-label': 'Simulator screen' });
  const ctx = canvas.getContext('2d', { alpha: false });
  const overlayText = h('p');
  const overlayAction = h('div');
  const overlay = h('div', { class: 'overlay' }, overlayText, overlayAction);
  const screen = h('div', { class: 'screen' }, canvas, overlay);
  const deviceEl = h('div', { class: 'device' }, screen);
  const keySink = h('textarea', { class: 'key-sink', 'aria-label': 'Keyboard input for the simulator', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', tabindex: '-1' });
  const statusLine = h('div', { class: 'status-line', 'aria-live': 'off' });
  const kbdHint = h('div', { class: 'kbd-hint' }, touchUI ? '' : 'Click the screen to type into the simulator');
  const dock = h(
    'div',
    { class: 'dock' },
    h('button', { class: 'btn', onclick: () => pressButton('home'), title: `Home (${mod}⇧H)` }, icon('home'), 'Home'),
    h('button', { class: 'btn', onclick: () => pressButton('lock'), title: `Lock (${mod}L while typing into the simulator)` }, icon('lock'), 'Lock'),
    h('button', { class: 'btn', onclick: () => screenshot(), title: `Screenshot (${mod}S)` }, icon('camera'), 'Screenshot'),
    touchUI ? h('button', { class: 'btn', onclick: () => keySink.focus(), title: 'Show keyboard' }, icon('keyboard'), 'Keyboard') : null,
    h('button', { class: 'btn menu-btn', onclick: () => toggleMobilePanel() }, icon('panel'), 'Tools'),
  );
  const stage = h('div', { class: 'stage' }, statusLine, deviceEl, dock, kbdHint, keySink);
  const panel = h('aside', { class: 'panel', 'aria-label': 'Simulator tools' });
  const view = h('main', { class: `viewer${prefs.panel ? '' : ' panel-closed'}` }, stage, panel);
  const switcher = h('button', { class: 'btn switcher', onclick: () => openPalette(), title: `Switch simulator (${mod}K)` }, h('span', { class: 'led' }), h('span', { class: 'name' }, follow ? 'Following focus' : 'Loading…'));
  const panelToggle = h('button', { class: 'btn quiet icon', title: 'Show or hide tools', 'aria-label': 'Toggle tools panel', onclick: () => togglePanel() }, icon('panel'));
  const bar = topbar(h('a', { class: 'btn quiet icon', href: '/', 'data-nav': true, title: 'Back to the shelf', 'aria-label': 'Back to the shelf' }, icon('back')), switcher);
  bar.append(panelToggle);
  const veil = h('div', { class: 'drop-veil', hidden: true }, 'Drop a zipped simulator build to install it');
  container.replaceChildren(h('div', {}, bar, view, veil));

  function setOverlay(text, action) {
    overlay.hidden = !text;
    overlayText.textContent = text || '';
    overlayAction.replaceChildren(...(action ? [action] : []));
  }

  // --- layout --------------------------------------------------------------------

  let bounds;
  const invalidateBounds = () => { bounds = null; };
  const screenBounds = () => (bounds ??= screen.getBoundingClientRect());
  window.addEventListener('scroll', invalidateBounds, true);
  window.addEventListener('resize', invalidateBounds);
  function layout() {
    invalidateBounds();
    const scr = device?.screen;
    const w = frameW || scr?.width || 1206;
    const hgt = frameH || scr?.height || 2622;
    const ar = hgt / w;
    const tablet = device && device.family !== 'iphone';
    const f = tablet ? 0.028 : 0.042; // bezel as a fraction of screen width
    const rect = stage.getBoundingClientRect();
    const reserved = statusLine.offsetHeight + dock.offsetHeight + kbdHint.offsetHeight + 3 * 14 + 36;
    const availW = Math.max(120, rect.width - 32);
    const availH = Math.max(160, Math.min(rect.height, window.innerHeight - bar.getBoundingClientRect().height) - reserved);
    const sw = Math.floor(Math.min(availW / (1 + 2 * f), availH / (ar + 2 * f)));
    const sh = Math.round(sw * ar);
    const pad = Math.round(sw * f);
    const cornerPts = scr?.cornerRadius ?? (tablet ? 18 : 55);
    const screenRadius = Math.round((cornerPts / (scr?.pointWidth || w / 3)) * sw);
    Object.assign(screen.style, { width: `${sw}px`, height: `${sh}px`, borderRadius: `${screenRadius}px` });
    Object.assign(deviceEl.style, { padding: `${pad}px`, borderRadius: `${screenRadius + pad}px` });
  }
  const ro = new ResizeObserver(() => layout());
  ro.observe(stage);

  // --- status ----------------------------------------------------------------------

  const statsTimer = setInterval(() => {
    fps = framesThisSecond;
    framesThisSecond = 0;
    renderStatus();
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: performance.now() }));
  }, 1000);

  let agentUntil = 0;
  function renderStatus() {
    const parts = [];
    parts.push(h('span', { style: 'display:inline-flex;gap:6px;align-items:center' }, h('span', { class: `led ${live ? 'on' : phase === 'Switched off' ? '' : 'busy'}` }), live ? 'Live' : phase));
    if (live) {
      parts.push(h('span', {}, codec === 'h264' ? 'H.264' : 'JPEG'), h('span', { title: 'Frames are only sent when the screen changes' }, fps ? `${fps} fps` : 'idle'));
      if (rtt != null) parts.push(h('span', { title: 'Round trip to the Mac' }, `${Math.round(rtt)} ms`));
      if (viewers > 1) parts.push(h('span', {}, `${viewers} watching`));
    }
    if (Date.now() < agentUntil) parts.push(h('span', { class: 'agent-chip' }, 'Agent at work'));
    statusLine.replaceChildren(...parts);
  }

  // --- connection ------------------------------------------------------------------

  async function connect() {
    if (disposed || !device) return;
    clearTimeout(wsTimer);
    const wantH264 = prefs.codec !== 'jpeg' && (await canDecodeH264());
    codec = wantH264 ? 'h264' : 'jpeg';
    live = false;
    needKey = true;
    phase = 'Connecting';
    setOverlay(`Connecting to ${device.name}…`);
    const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/devices/${encodeURIComponent(device.udid)}`);
    sock.binaryType = 'arraybuffer';
    ws = sock;
    sock.onopen = () => {
      reconnectDelay = 500;
      sock.send(JSON.stringify({ type: 'hello', codec, quality: prefs.quality, observe: follow, focus: takeFocus }));
      takeFocus = false;
    };
    sock.onmessage = (e) => {
      if (sock !== ws) return;
      if (typeof e.data === 'string') onControl(JSON.parse(e.data));
      else onBinary(e.data);
    };
    sock.onclose = () => {
      if (sock !== ws || disposed) return;
      live = false;
      phase = 'Reconnecting';
      resetPointers();
      releaseKeys();
      setOverlay('Connection lost. Reconnecting…');
      wsTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(8000, reconnectDelay * 2);
    };
  }

  function send(msg) {
    if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
  }

  function onControl(m) {
    switch (m.type) {
      case 'device':
        device = m.device;
        renderHeader();
        renderPanel();
        layout();
        break;
      case 'state':
        live = false;
        phase = m.state === 'Booting' ? 'Booting' : m.state === 'Shutdown' ? 'Switched off' : m.state;
        renderStatus();
        if (m.state === 'Booting') setOverlay(`Booting ${device.name}. The first boot can take a minute.`);
        else if (m.state === 'Shutdown') setOverlay(`${device.name} is switched off.`, h('button', { class: 'btn primary', onclick: () => send({ type: 'boot' }) }, icon('power'), 'Boot it'));
        else setOverlay(`${device.name} is ${String(m.state).toLowerCase()}.`);
        break;
      case 'ready':
        device = m.device || device;
        frameW = m.width;
        frameH = m.height;
        renderHeader();
        layout();
        setOverlay(codec === 'h264' ? 'Waiting for the first frame…' : '');
        break;
      case 'surface':
        frameW = m.width;
        frameH = m.height;
        layout();
        break;
      case 'viewers':
        viewers = m.count;
        break;
      case 'pong':
        rtt = performance.now() - m.t;
        break;
      case 'ended':
        resetPointers();
        live = false;
        setOverlay(m.reason === 'simulator shut down' ? `${device.name} shut down.` : 'Stream restarting…', m.reason === 'simulator shut down' ? h('button', { class: 'btn primary', onclick: () => send({ type: 'boot' }) }, icon('power'), 'Boot it') : null);
        break;
      case 'activity':
        showActivity(m);
        break;
      case 'notice':
        toast(m.message, { error: m.level === 'error' });
        break;
      case 'error':
        setOverlay(m.message);
        break;
    }
  }

  function onBinary(buf) {
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    const type = bytes[0];
    if (type === PKT.H264_CONFIG) {
      const codecLen = view.getUint16(1);
      const codecName = new TextDecoder().decode(bytes.subarray(3, 3 + codecLen));
      const w = view.getUint16(3 + codecLen);
      const hh = view.getUint16(5 + codecLen);
      const avcC = bytes.slice(7 + codecLen);
      const key = `${codecName}:${w}x${hh}:${Array.from(avcC).join(',')}`;
      if (key !== decoderConfig || !decoder || decoder.state === 'closed') {
        decoderConfig = key;
        configureDecoder(codecName, avcC, w, hh);
      }
    } else if (type === PKT.H264_FRAME) {
      if (!decoder || decoder.state !== 'configured') return;
      const isKey = (bytes[1] & 1) === 1;
      if (needKey && !isKey) return;
      if (!isKey && decoder.decodeQueueSize > 4) {
        needKey = true;
        send({ type: 'keyframe' });
        return;
      }
      needKey = false;
      const ts = Number(view.getBigUint64(2));
      try {
        decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: ts, data: bytes.subarray(10) }));
      } catch (err) {
        onDecodeError(err);
      }
    } else if (type === PKT.JPEG) {
      const w = view.getUint16(9);
      const hh = view.getUint16(11);
      drawJpeg(bytes.subarray(13), w, hh);
    }
  }

  function configureDecoder(codecName, avcC, w, hh) {
    try {
      if (decoder && decoder.state !== 'closed') decoder.close();
    } catch {}
    decoder = new VideoDecoder({
      output: (frame) => {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
        frame.close();
        onFrameShown();
      },
      error: (e) => onDecodeError(e),
    });
    decoder.configure({ codec: codecName, description: avcC, optimizeForLatency: true, codedWidth: w, codedHeight: hh });
    needKey = true;
    send({ type: 'keyframe' });
  }

  function onDecodeError(err) {
    console.warn('decoder error', err);
    decodeErrors++;
    decoderConfig = '';
    needKey = true;
    if (decodeErrors >= 4) {
      toast('Hardware video decoding failed here; switched to JPEG.', { error: true });
      prefs.codec = 'jpeg';
      ws?.close();
      return;
    }
    send({ type: 'keyframe' });
  }

  let jpegBusy = false;
  let jpegNext = null;
  function drawJpeg(data, w, hh) {
    if (jpegBusy) {
      jpegNext = [data.slice(), w, hh];
      return;
    }
    jpegBusy = true;
    createImageBitmap(new Blob([data], { type: 'image/jpeg' }))
      .then((bmp) => {
        if (canvas.width !== w || canvas.height !== hh) {
          canvas.width = w;
          canvas.height = hh;
        }
        ctx.drawImage(bmp, 0, 0, w, hh);
        bmp.close?.();
        onFrameShown();
      })
      .catch(() => {})
      .finally(() => {
        jpegBusy = false;
        if (jpegNext) {
          const n = jpegNext;
          jpegNext = null;
          drawJpeg(...n);
        }
      });
  }

  function onFrameShown() {
    framesThisSecond++;
    if (!live) {
      live = true;
      setOverlay('');
      renderStatus();
    }
  }

  // --- pointer input ---------------------------------------------------------------

  const pointers = new Map();
  let gesture = null; // 'one' | 'two' | 'pinch' | 'done'
  const { touch, reset } = touchSender(send, () => ws?.bufferedAmount || 0);
  let dotFrame = null;
  function resetPointers() {
    reset();
    cancelAnimationFrame(wheelFrameId);
    wheel = gesture = null;
    pointers.clear();
    hideDot();
  }
  let touchDot = null;

  const norm = (e) => {
    const r = screenBounds();
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
  };
  const mirror = (p) => ({ x: 1 - p.x, y: 1 - p.y });

  function touchMsg(phase) {
    const pts = [...pointers.values()];
    if (gesture === 'two' && pts.length >= 2) return { type: 'touch', phase, x: pts[0].x, y: pts[0].y, x2: pts[1].x, y2: pts[1].y };
    const p = pts[0] || lastPoint;
    if (gesture === 'pinch') {
      const m = mirror(p);
      return { type: 'touch', phase, x: p.x, y: p.y, x2: m.x, y2: m.y };
    }
    return { type: 'touch', phase, x: p.x, y: p.y };
  }

  let lastPoint = { x: 0.5, y: 0.5 };
  screen.addEventListener('pointerdown', (e) => {
    if (!live || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    screen.setPointerCapture(e.pointerId);
    invalidateBounds();
    endWheel();
    const p = norm(e);
    lastPoint = p;
    pointers.set(e.pointerId, p);
    if (pointers.size === 1) {
      gesture = e.altKey ? 'pinch' : 'one';
      touch(touchMsg('began'));
      if (!touchUI) keySink.focus({ preventScroll: true });
      invalidateBounds();
      paintDot();
    } else if (pointers.size === 2 && gesture === 'one') {
      // A second finger arrived: lift the first, then start a two-finger touch.
      const first = [...pointers.values()][0];
      touch({ type: 'touch', phase: 'ended', x: first.x, y: first.y });
      gesture = 'two';
      touch(touchMsg('began'));
    }
  });
  screen.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId) || gesture === 'done') return;
    const p = norm(e);
    pointers.set(e.pointerId, p);
    lastPoint = p;
    touch(touchMsg('moved'));
    paintDot();
  });
  const endPointer = (e) => {
    if (!pointers.has(e.pointerId)) return;
    const p = norm(e);
    pointers.set(e.pointerId, p);
    lastPoint = p;
    if (gesture !== 'done') touch(touchMsg('ended'));
    gesture = pointers.size > 1 ? 'done' : null;
    pointers.delete(e.pointerId);
    if (!pointers.size) {
      gesture = null;
      hideDot();
    }
  };
  screen.addEventListener('pointerup', endPointer);
  screen.addEventListener('pointercancel', endPointer);
  screen.addEventListener('contextmenu', (e) => e.preventDefault());

  function paintDot() {
    if (dotFrame !== null) return;
    dotFrame = requestAnimationFrame(() => {
      dotFrame = null;
      if (!touchDot) {
        touchDot = h('span', { class: 'touch-dot' });
        screen.append(touchDot);
      }
      Object.assign(touchDot.style, { left: `${lastPoint.x * 100}%`, top: `${lastPoint.y * 100}%` });
    });
  }
  function hideDot() {
    if (dotFrame !== null) cancelAnimationFrame(dotFrame);
    dotFrame = null;
    touchDot?.remove();
    touchDot = null;
  }

  // Wheel and trackpad scrolling become a finger drag. The finger glides toward where the
  // wheel says it should be (a notched mouse wheel jumps 100+ px per event, which iOS won't
  // treat as a drag), and lifts only after resting, so scrolls stop where they're left.
  let wheel = null;
  let wheelFrameId;
  const WHEEL_STEP_PX = 28;
  function endWheel() {
    if (!wheel) return;
    cancelAnimationFrame(wheelFrameId);
    touch({ type: 'touch', phase: 'ended', x: clamp(wheel.x), y: clamp(wheel.y) });
    wheel = null;
  }
  function wheelFrame() {
    if (!wheel) return;
    const r = screenBounds();
    const dx = (wheel.tx - wheel.x) * r.width;
    const dy = (wheel.ty - wheel.y) * r.height;
    const dist = Math.hypot(dx, dy);
    if (dist > 0.5) {
      const k = Math.min(1, WHEEL_STEP_PX / dist);
      wheel.x += (dx * k) / r.width;
      wheel.y += (dy * k) / r.height;
      touch({ type: 'touch', phase: 'moved', x: clamp(wheel.x), y: clamp(wheel.y) });
      if (wheel.x < 0.03 || wheel.x > 0.97 || wheel.y < 0.05 || wheel.y > 0.95) {
        // Out of room: lift, then put the finger back where it started and keep going.
        touch({ type: 'touch', phase: 'ended', x: clamp(wheel.x), y: clamp(wheel.y) });
        const restX = wheel.tx - wheel.x;
        const restY = wheel.ty - wheel.y;
        Object.assign(wheel, { x: wheel.ox, y: wheel.oy, tx: wheel.ox + restX, ty: wheel.oy + restY });
        touch({ type: 'touch', phase: 'began', x: wheel.x, y: wheel.y });
      }
    } else if (performance.now() - wheel.lastInput > 140) {
      touch({ type: 'touch', phase: 'ended', x: clamp(wheel.x), y: clamp(wheel.y) });
      wheel = null;
      return;
    }
    wheelFrameId = requestAnimationFrame(wheelFrame);
  }
  screen.addEventListener(
    'wheel',
    (e) => {
      if (!live || pointers.size) return;
      e.preventDefault();
      const startWheel = !wheel;
      if (startWheel) invalidateBounds();
      const r = screenBounds();
      const unit = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? r.height : 1;
      if (!wheel) {
        const p = norm(e);
        const start = { x: clamp(p.x, 0.1, 0.9), y: clamp(p.y, 0.2, 0.8) };
        wheel = { ...start, tx: start.x, ty: start.y, ox: start.x, oy: start.y, lastInput: 0 };
        touch({ type: 'touch', phase: 'began', x: wheel.x, y: wheel.y });
      }
      wheel.tx -= (e.deltaX * unit) / r.width;
      wheel.ty -= (e.deltaY * unit) / r.height;
      wheel.lastInput = performance.now();
      if (startWheel) wheelFrame();
    },
    { passive: false },
  );

  // --- keyboard ----------------------------------------------------------------------

  const held = new Set();
  const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock']);
  const BROWSER_KEYS = new Set(['KeyR', 'KeyW', 'KeyT', 'KeyN', 'KeyQ', 'Tab', 'BracketLeft', 'BracketRight', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9']);

  keySink.addEventListener('focus', () => {
    kbdHint.textContent = touchUI ? '' : `Typing goes to the simulator. ${mod}⇧H Home, ${mod}S screenshot, Esc then click away to stop.`;
    kbdHint.classList.add('active');
  });
  keySink.addEventListener('blur', () => {
    releaseKeys();
    kbdHint.textContent = touchUI ? '' : 'Click the screen to type into the simulator';
    kbdHint.classList.remove('active');
  });
  keySink.addEventListener('keydown', (e) => {
    const cmdKey = isMacKey(e);
    if (cmdKey && e.shiftKey && e.code === 'KeyH') return e.preventDefault(), pressButton('home');
    if (cmdKey && e.code === 'KeyL') return e.preventDefault(), pressButton('lock');
    if (cmdKey && e.code === 'KeyS') return e.preventDefault(), screenshot();
    if (cmdKey && e.code === 'KeyK') return;
    if (cmdKey && e.code === 'KeyV') return; // the paste event below carries the text across
    if ((e.metaKey || e.ctrlKey) && BROWSER_KEYS.has(e.code)) return;
    const usage = CODE_TO_USAGE[e.code];
    if (!usage) return; // soft keyboards: handled by the input events below
    e.preventDefault();
    if (e.repeat || held.has(usage)) return;
    if (e.metaKey && !MODIFIER_CODES.has(e.code)) {
      // Mac browsers skip keyup for keys released while Cmd is down: send a whole press.
      send({ type: 'key', usage, phase: 'press' });
      return;
    }
    held.add(usage);
    send({ type: 'key', usage, phase: 'down' });
  });
  keySink.addEventListener('keyup', (e) => {
    const usage = CODE_TO_USAGE[e.code];
    if (!usage || !held.has(usage)) return;
    e.preventDefault();
    held.delete(usage);
    send({ type: 'key', usage, phase: 'up' });
  });
  keySink.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text/plain');
    e.preventDefault();
    if (text) send({ type: 'paste', text });
  });
  keySink.addEventListener('beforeinput', (e) => {
    // Phone/tablet soft keyboards and IME composition.
    if (e.inputType === 'deleteContentBackward') send({ type: 'key', usage: 0x2a, phase: 'press' });
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') send({ type: 'key', usage: 0x28, phase: 'press' });
    else if ((e.inputType === 'insertText' || e.inputType === 'insertReplacementText' || e.inputType === 'insertFromComposition') && e.data) send({ type: 'text', text: e.data });
    e.preventDefault();
    keySink.value = '';
  });
  window.addEventListener('blur', releaseKeys);

  function releaseKeys() {
    for (const usage of held) send({ type: 'key', usage, phase: 'up' });
    held.clear();
  }

  const onDocKey = (e) => {
    if (document.activeElement === keySink || isTyping(e.target)) return;
    const cmdKey = isMacKey(e);
    if (cmdKey && e.shiftKey && e.code === 'KeyH') return e.preventDefault(), pressButton('home');
    if (cmdKey && e.code === 'KeyS') return e.preventDefault(), screenshot();
    if (!e.metaKey && !e.ctrlKey && !e.altKey && (e.key === '[' || e.key === ']')) cycle(e.key === ']' ? 1 : -1);
  };
  document.addEventListener('keydown', onDocKey);

  // --- actions -------------------------------------------------------------------

  function pressButton(button) {
    send({ type: 'button', button });
  }

  async function screenshot() {
    if (!device?.booted) return;
    try {
      const res = await api('GET', `/api/devices/${device.udid}/screenshot?scale=pixels&format=png`, undefined, { raw: true });
      const blob = await res.blob();
      const a = h('a', { href: URL.createObjectURL(blob), download: `${device.slug}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Screenshot saved');
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  function cycle(dir) {
    const booted = store.devices.filter((d) => d.booted);
    if (booted.length < 2 || !device) return;
    const i = booted.findIndex((d) => d.udid === device.udid);
    switchTo(booted[(i + dir + booted.length) % booted.length]);
  }

  function switchTo(d) {
    if (!d || d.udid === device?.udid) return;
    releaseKeys();
    endWheel();
    if (pointers.size && gesture !== 'done') touch(touchMsg('ended'));
    resetPointers();
    takeFocus = !follow;
    if (!follow) {
      history.replaceState(null, '', devUrl(d));
    }
    device = d;
    frameW = frameH = 0;
    decoderConfig = '';
    try {
      decoder?.close();
    } catch {}
    decoder = null;
    const old = ws;
    ws = null;
    old?.close();
    renderHeader();
    renderPanel();
    layout();
    ctx.fillStyle = '#0d0f12';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    connect();
  }

  function showActivity(m) {
    agentUntil = Date.now() + 2500;
    renderStatus();
    if (m.x == null) {
      if (m.action === 'type') toast(`Agent typed “${m.text}”`, { timeout: 1600 });
      return;
    }
    const ring = h('span', { class: 'ripple', style: `left:${m.x * 100}%;top:${m.y * 100}%` });
    screen.append(ring);
    setTimeout(() => ring.remove(), 700);
    if (m.action === 'swipe') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'swipe-trail');
      svg.setAttribute('viewBox', '0 0 100 100');
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.innerHTML = `<line x1="${m.x * 100}" y1="${m.y * 100}" x2="${m.x2 * 100}" y2="${m.y2 * 100}" stroke="#f3c623" stroke-width="1.2" vector-effect="non-scaling-stroke" stroke-linecap="round" style="stroke-width:4px"/>`;
      screen.append(svg);
      setTimeout(() => svg.remove(), 700);
    }
  }

  // --- header + panel ------------------------------------------------------------------

  function renderHeader() {
    if (!device) return;
    switcher.replaceChildren(
      h('span', { class: `led ${device.booted || live ? 'on' : ''}` }),
      h('span', { class: 'name' }, follow ? `Following: ${device.name}` : device.name),
      h('span', { class: 'os' }, device.runtime.name),
    );
    document.title = `${device.name} – SimPortal`;
  }

  function togglePanel() {
    prefs.panel = !prefs.panel;
    view.classList.toggle('panel-closed', !prefs.panel);
    requestAnimationFrame(layout);
  }
  function toggleMobilePanel() {
    view.classList.toggle('panel-open');
  }

  function renderPanel() {
    if (!device) return;
    const d = device;
    const urlInput = h('input', { class: 'field', type: 'url', placeholder: 'https://… or myapp://path', 'aria-label': 'URL or deep link' });
    const textInput = h('input', { class: 'field', type: 'text', placeholder: 'Text to type', 'aria-label': 'Text to type into the simulator' });
    const appList = h('div', { class: 'app-list' }, h('p', {}, 'Loading apps…'));
    const fileInput = h('input', { type: 'file', accept: '.zip,.ipa,.tgz,.gz', hidden: true, onchange: () => fileInput.files[0] && upload(fileInput.files[0]) });
    const progress = h('div', { class: 'progress', hidden: true }, h('i'));
    const dropzone = h('div', { class: 'dropzone', role: 'button', tabindex: '0', onclick: () => fileInput.click(), onkeydown: (e) => e.key === 'Enter' && fileInput.click() }, 'Drop a zipped .app here, or choose a file. It installs and launches.');

    const quality = h(
      'div',
      { class: 'segmented', role: 'group', 'aria-label': 'Stream quality' },
      ['high', 'balanced', 'low'].map((q) =>
        h('button', {
          'aria-pressed': String(prefs.quality === q),
          onclick: (e) => {
            prefs.quality = q;
            for (const b of e.target.parentElement.children) b.setAttribute('aria-pressed', String(b === e.target));
            send({ type: 'quality', quality: q });
          },
        }, q[0].toUpperCase() + q.slice(1)),
      ),
    );

    async function loadApps() {
      if (!d.booted) return appList.replaceChildren(h('p', {}, 'Boot the simulator to see its apps.'));
      try {
        const { apps } = await api('GET', `/api/devices/${d.udid}/apps`);
        appList.replaceChildren(
          ...(apps.length
            ? apps.map((a) =>
                h('button', { class: 'app-item', title: `Launch ${a.name}`, onclick: () => launch(a) }, h('span', {}, h('b', {}, a.name), h('small', {}, a.bundleId)), h('small', {}, a.version)),
              )
            : [h('p', {}, 'No apps of yours are installed yet.')]),
        );
      } catch (err) {
        appList.replaceChildren(h('p', {}, err.message));
      }
    }
    async function launch(a) {
      try {
        await api('POST', `/api/devices/${d.udid}/launch`, { bundleId: a.bundleId, relaunch: true });
        toast(`Launched ${a.name}`);
      } catch (err) {
        toast(err.message, { error: true });
      }
    }
    async function upload(file) {
      progress.hidden = false;
      const bar = progress.firstChild;
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/devices/${d.udid}/install?launch=1`);
      xhr.setRequestHeader('X-Filename', file.name);
      xhr.upload.onprogress = (e) => e.lengthComputable && (bar.style.width = `${(e.loaded / e.total) * 100}%`);
      xhr.onload = () => {
        progress.hidden = true;
        bar.style.width = '0';
        let body = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {}
        if (xhr.status === 200) {
          toast(`Installed and launched ${body.app?.name || body.app?.bundleId}`);
          loadApps();
        } else toast(body.error || `Install failed (${xhr.status})`, { error: true });
      };
      xhr.onerror = () => ((progress.hidden = true), toast('Upload failed', { error: true }));
      toast(`Uploading ${file.name}…`);
      xhr.send(file);
    }
    panelUpload = upload;

    const focused = d.focused || store.focus === d.udid;
    panel.replaceChildren(
      h('div', { class: 'sheet-head' }, h('button', { class: 'btn small', onclick: () => toggleMobilePanel() }, 'Done')),
      h(
        'section',
        {},
        h('h3', {}, d.name),
        h('p', {}, `${deviceMeta(d)}. ${d.screen ? `${d.screen.pointWidth}×${d.screen.pointHeight} points at ${d.screen.scale}×.` : ''}`),
        focused
          ? h('p', {}, h('span', { class: 'tape' }, 'focus'), ' Agents use this simulator unless told otherwise.')
          : h('button', { class: 'btn small', onclick: () => api('PUT', '/api/focus', { device: d.udid, source: 'viewer' }).then(() => toast('Agents will use this simulator')).catch((e) => toast(e.message, { error: true })) }, 'Make this the agents’ simulator'),
      ),
      h(
        'section',
        {},
        h('h3', {}, 'Type or paste'),
        h('form', { class: 'inline', onsubmit: (e) => (e.preventDefault(), textInput.value && (send({ type: 'text', text: textInput.value }), (textInput.value = ''))) }, textInput, h('button', { class: 'btn', type: 'submit' }, 'Type')),
        h(
          'div',
          { class: 'inline' },
          h('button', { class: 'btn small', onclick: pasteFromClipboard }, 'Paste my clipboard'),
          h('button', { class: 'btn small', onclick: copySimClipboard }, 'Copy the simulator’s clipboard'),
        ),
      ),
      h(
        'section',
        {},
        h('h3', {}, 'Open a link'),
        h(
          'form',
          {
            class: 'inline',
            onsubmit: async (e) => {
              e.preventDefault();
              if (!urlInput.value) return;
              try {
                await api('POST', `/api/devices/${d.udid}/openurl`, { url: urlInput.value });
              } catch (err) {
                toast(err.message, { error: true });
              }
            },
          },
          urlInput,
          h('button', { class: 'btn', type: 'submit' }, 'Open'),
        ),
      ),
      h('section', {}, h('div', { style: 'display:flex;justify-content:space-between;align-items:center' }, h('h3', {}, 'Apps'), h('button', { class: 'btn quiet small', onclick: loadApps }, 'Refresh')), appList),
      h('section', {}, h('h3', {}, 'Install a build'), dropzone, progress, fileInput),
      h(
        'section',
        {},
        h('h3', {}, 'Display'),
        h(
          'div',
          { class: 'inline' },
          h('div', { class: 'segmented', role: 'group', 'aria-label': 'Appearance' }, ['light', 'dark'].map((m) => h('button', { 'aria-pressed': 'false', onclick: () => api('POST', `/api/devices/${d.udid}/appearance`, { mode: m }).catch((e) => toast(e.message, { error: true })) }, m === 'light' ? 'Light mode' : 'Dark mode'))),
        ),
        h('p', {}, 'Stream quality'),
        quality,
        h('p', {}, codec === 'h264' ? 'Video: H.264, decoded by your GPU.' : 'Video: JPEG frames.', ' ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); prefs.codec = prefs.codec === 'jpeg' ? 'auto' : 'jpeg'; ws?.close(); } }, prefs.codec === 'jpeg' ? 'Use H.264' : 'Use JPEG instead')),
      ),
      h(
        'section',
        {},
        h('h3', {}, 'For your coding agent'),
        h('p', {}, 'Point an agent at this simulator by name, alias or UDID.'),
        copyLine(`simportal use ${d.slug}`),
        copyLine(`simportal screenshot -s ${d.slug}`),
        h('div', { class: 'inline' }, h('button', { class: 'btn small', onclick: () => copyText(d.udid, 'UDID copied') }, 'Copy UDID'), h('button', { class: 'btn small', onclick: () => copyText(location.origin + devUrl(d), 'Link copied') }, 'Copy link')),
      ),
      h(
        'section',
        {},
        h('h3', {}, 'Power'),
        h('p', {}, 'Closing this page leaves the simulator running with its state intact.'),
        h('div', {}, h('button', {
          class: 'btn small',
          onclick: async () => {
            if (!confirm(`Shut down ${d.name}? Running apps lose their in-memory state.`)) return;
            try {
              await api('POST', `/api/devices/${d.udid}/shutdown`, {});
            } catch (err) {
              toast(err.message, { error: true });
            }
          },
        }, icon('power'), 'Shut down')),
      ),
    );
    loadApps();
  }
  let panelUpload = null;

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return toast('Your clipboard is empty');
      send({ type: 'paste', text });
      toast('Pasted into the simulator');
    } catch {
      toast(`Click the screen and press ${mod}V instead; this browser blocked clipboard reading.`, { error: true });
    }
  }
  async function copySimClipboard() {
    try {
      const { text } = await api('GET', `/api/devices/${device.udid}/pasteboard`);
      await copyText(text, text ? 'Copied the simulator’s clipboard' : 'The simulator’s clipboard is empty');
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  // Drag a build anywhere onto the viewer to install it.
  let dragDepth = 0;
  const onDragEnter = (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    dragDepth++;
    veil.hidden = false;
  };
  const onDragLeave = () => {
    if (--dragDepth <= 0) (dragDepth = 0), (veil.hidden = true);
  };
  const onDragOver = (e) => e.dataTransfer?.types?.includes('Files') && e.preventDefault();
  const onDrop = (e) => {
    e.preventDefault();
    dragDepth = 0;
    veil.hidden = true;
    const file = e.dataTransfer.files?.[0];
    if (file && panelUpload) panelUpload(file);
  };
  window.addEventListener('dragenter', onDragEnter);
  window.addEventListener('dragleave', onDragLeave);
  window.addEventListener('dragover', onDragOver);
  window.addEventListener('drop', onDrop);

  // --- startup ---------------------------------------------------------------------

  const unsub = subscribe((kind, data) => {
    if (kind === 'devices' && device) {
      const fresh = store.devices.find((d) => d.udid === device.udid);
      if (fresh && (fresh.focused !== device.focused || fresh.state !== device.state)) {
        device = { ...device, ...fresh };
        renderHeader();
        renderPanel();
      }
    }
    if (kind === 'focus' && device && data.udid !== device.udid) {
      const next = store.devices.find((d) => d.udid === data.udid);
      if (!next) return;
      if (follow) switchTo(next);
      else if (data.source !== 'viewer') toast(`Focus moved to ${next.name}`, { action: { label: 'Follow', run: () => navigate(devUrl(next)) }, timeout: 8000 });
    } else if (kind === 'focus' && device) {
      device = { ...device, focused: data.udid === device.udid };
      renderPanel();
    }
  });

  (async () => {
    try {
      if (follow) {
        const { device: d } = await api('GET', '/api/focus');
        if (!d) {
          setOverlay('No simulator is focused yet. Open one from the shelf, or let an agent pick one.', h('a', { class: 'btn primary', href: '/', 'data-nav': true }, 'Go to the shelf'));
          switcher.replaceChildren(h('span', { class: 'led' }), h('span', { class: 'name' }, 'Following focus'));
          // Wait for the first focus event.
          return;
        }
        device = d;
      } else {
        device = (await api('GET', `/api/devices/${encodeURIComponent(ref)}`)).device;
        if (location.pathname !== devUrl(device)) history.replaceState(null, '', devUrl(device));
      }
      renderHeader();
      renderPanel();
      layout();
      connect();
    } catch (err) {
      setOverlay(err.message, h('a', { class: 'btn primary', href: '/', 'data-nav': true }, 'Back to the shelf'));
    }
  })();

  // In follow mode with nothing focused, the first focus event starts the stream.
  const unsubFollow = subscribe((kind, data) => {
    if (follow && kind === 'focus' && !device) {
      const next = store.devices.find((d) => d.udid === data.udid);
      if (next) {
        device = next;
        renderHeader();
        renderPanel();
        layout();
        connect();
      }
    }
  });

  renderStatus();
  layout();

  return () => {
    disposed = true;
    clearInterval(statsTimer);
    clearTimeout(wsTimer);
    ro.disconnect();
    window.removeEventListener('scroll', invalidateBounds, true);
    window.removeEventListener('resize', invalidateBounds);
    endWheel();
    if (pointers.size && gesture !== 'done') touch(touchMsg('ended'));
    resetPointers();
    unsub();
    unsubFollow();
    releaseKeys();
    document.removeEventListener('keydown', onDocKey);
    window.removeEventListener('blur', releaseKeys);
    window.removeEventListener('dragenter', onDragEnter);
    window.removeEventListener('dragleave', onDragLeave);
    window.removeEventListener('dragover', onDragOver);
    window.removeEventListener('drop', onDrop);
    const old = ws;
    ws = null;
    old?.close();
    try {
      decoder?.close();
    } catch {}
    document.title = 'SimPortal';
  };
}

function clamp(v, lo = 0, hi = 1) {
  return Math.min(hi, Math.max(lo, v));
}
function isMacKey(e) {
  return /Mac|iPhone|iPad/.test(navigator.platform) ? e.metaKey : e.ctrlKey;
}
function isTyping(el) {
  return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}
function lsGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {}
}
