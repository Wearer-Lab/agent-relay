import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { renderCloudPwa } from '../worker/cloud-pwa.mjs';

const voiceSource = await readFile(new URL('../lib/dashboard/assets/voice.js', import.meta.url), 'utf8');

function makeElement(tag) {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  const el = {
    tag,
    value: '',
    hidden: false,
    focused: false,
    innerHTML: '',
    captured: null,
    classes,
    attrs,
    listeners,
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return attrs[name]; },
    addEventListener(type, callback) { (listeners[type] ||= []).push(callback); },
    focus() { el.focused = true; },
    setPointerCapture(id) { el.captured = id; },
    dispatch(type, init = {}) {
      const event = { type, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; }, ...init };
      for (const callback of listeners[type] || []) callback(event);
      return event;
    },
  };
  return el;
}

function createVoiceHarness({
  speech = true,
  vendor = 'SpeechRecognition',
  throwOnStart = false,
  throwOnConstruct = false,
} = {}) {
  const windowListeners = {};
  const documentListeners = {};
  const timers = [];
  const notifications = [];
  const instances = [];
  const sandbox = {
    navigator: { language: 'en-US' },
    setTimeout(fn, ms) {
      timers.push({ fn, ms, cancelled: false });
      return timers.length;
    },
    clearTimeout(id) {
      if (timers[id - 1]) timers[id - 1].cancelled = true;
    },
    addEventListener(type, callback) {
      (windowListeners[type] ||= []).push(callback);
    },
  };
  sandbox.window = sandbox;
  sandbox.document = {
    hidden: false,
    addEventListener(type, callback) {
      (documentListeners[type] ||= []).push(callback);
    },
  };
  if (speech) {
    class FakeSpeechRecognition {
      constructor() {
        if (throwOnConstruct) throw new Error('construct failed');
        this.continuous = false;
        this.interimResults = false;
        this.lang = '';
        this.started = false;
        this.stopCalls = 0;
        this.onresult = null;
        this.onerror = null;
        this.onend = null;
        instances.push(this);
      }
      start() {
        if (throwOnStart) throw new Error('start failed');
        this.started = true;
      }
      stop() {
        this.stopCalls += 1;
      }
    }
    sandbox[vendor] = FakeSpeechRecognition;
  }
  runInNewContext(voiceSource, sandbox);
  const btn = makeElement('button');
  const input = makeElement('input');
  const live = makeElement('div');
  live.hidden = true;
  sandbox.AgentRelayVoice.bindHoldToRecordVoice(btn, input, live, {
    notify: (msg, tone) => notifications.push({ msg, tone }),
  });

  function emitWindow(type, init = {}) {
    const event = { type, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; }, ...init };
    for (const callback of windowListeners[type] || []) callback(event);
    return event;
  }

  function emitDocument(type, init = {}) {
    const event = { type, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; }, ...init };
    for (const callback of documentListeners[type] || []) callback(event);
    return event;
  }

  function runTimers() {
    for (const timer of timers) {
      if (!timer.cancelled) {
        timer.cancelled = true;
        timer.fn();
      }
    }
  }

  return { sandbox, btn, input, live, notifications, instances, timers, emitWindow, emitDocument, runTimers };
}

function result(transcript, isFinal) {
  const item = Object.assign([{ transcript }], { isFinal });
  return item;
}

test('hold-to-record starts recognition, updates live preview and finalizes on pointer release', () => {
  const h = createVoiceHarness();
  h.input.value = 'prefix';
  const down = h.btn.dispatch('pointerdown', { button: 0, pointerId: 7 });
  assert.equal(down.defaultPrevented, true);
  assert.equal(h.btn.captured, 7);
  assert.equal(h.instances.length, 1);
  const rec = h.instances[0];
  assert.equal(rec.started, true);
  assert.equal(rec.continuous, true);
  assert.equal(rec.interimResults, true);
  assert.equal(rec.lang, 'en-US');
  assert.equal(h.btn.classList.contains('recording'), true);
  assert.equal(h.btn.getAttribute('aria-pressed'), 'true');
  assert.equal(h.live.hidden, false);
  assert.match(h.live.innerHTML, /Listening/);

  rec.onresult({ results: [result('hello', false)] });
  assert.equal(h.input.value, 'prefix hello');
  assert.match(h.live.innerHTML, /voice-interim/);
  assert.match(h.live.innerHTML, /hello/);

  rec.onresult({ results: [result('hello world', true)] });
  assert.equal(h.input.value, 'prefix hello world');

  const up = h.btn.dispatch('pointerup');
  assert.equal(up.defaultPrevented, false);
  assert.equal(rec.stopCalls, 1);
  assert.equal(h.btn.classList.contains('recording'), false);
  assert.equal(h.btn.getAttribute('aria-pressed'), 'false');
  assert.equal(h.input.focused, true);
  assert.equal(h.live.hidden, false, 'live preview stays briefly after release');
  h.runTimers();
  assert.equal(h.live.hidden, true);
});

test('pointer cancel, lost capture, window release, blur and hidden tabs all stop recording', () => {
  for (const stop of [
    (h) => h.btn.dispatch('pointercancel'),
    (h) => h.btn.dispatch('lostpointercapture'),
    (h) => h.emitWindow('pointerup'),
    (h) => h.emitWindow('blur'),
    (h) => { h.sandbox.document.hidden = true; h.emitDocument('visibilitychange'); },
    (h) => h.emitWindow('pagehide'),
  ]) {
    const h = createVoiceHarness();
    h.btn.dispatch('pointerdown', { button: 0, pointerId: 1 });
    const rec = h.instances[0];
    stop(h);
    assert.equal(rec.stopCalls, 1);
    assert.equal(h.btn.classList.contains('recording'), false);
    assert.equal(h.btn.getAttribute('aria-pressed'), 'false');
  }
  const blurred = createVoiceHarness();
  blurred.btn.dispatch('pointerdown', { button: 0, pointerId: 1 });
  blurred.emitWindow('blur');
  assert.equal(blurred.input.focused, false, 'background release does not steal focus');
});

test('keyboard hold-to-record works, ignores key repeat/right click and supports webkitSpeechRecognition', () => {
  const h = createVoiceHarness({ vendor: 'webkitSpeechRecognition' });
  h.btn.dispatch('pointerdown', { button: 2, pointerId: 1 });
  assert.equal(h.instances.length, 0);
  assert.equal(h.btn.classList.contains('recording'), false);

  const keydown = h.btn.dispatch('keydown', { key: ' ', repeat: false });
  assert.equal(keydown.defaultPrevented, true);
  assert.equal(h.instances.length, 1);
  assert.equal(h.btn.classList.contains('recording'), true);
  h.btn.dispatch('keydown', { key: ' ', repeat: true });
  assert.equal(h.instances.length, 1);
  const keyup = h.btn.dispatch('keyup', { key: ' ' });
  assert.equal(keyup.defaultPrevented, true);
  assert.equal(h.instances[0].stopCalls, 1);
  assert.equal(h.btn.classList.contains('recording'), false);

  h.btn.dispatch('keydown', { key: 'Enter', repeat: false });
  assert.equal(h.instances.length, 2);
  h.btn.dispatch('keyup', { key: 'Enter' });
  assert.equal(h.instances[1].stopCalls, 1);

  const context = h.btn.dispatch('contextmenu');
  assert.equal(context.defaultPrevented, true);
});

test('missing SpeechRecognition falls back to a plain message without entering recording state', () => {
  const h = createVoiceHarness({ speech: false });
  const down = h.btn.dispatch('pointerdown', { button: 0, pointerId: 1 });
  assert.equal(down.defaultPrevented, false);
  assert.equal(h.instances.length, 0);
  assert.equal(h.btn.classList.contains('recording'), false);
  assert.equal(h.btn.getAttribute('aria-pressed'), undefined);
  assert.equal(h.live.hidden, true);
  assert.equal(h.input.value, '');
  assert.equal(h.notifications.length, 1);
  assert.match(h.notifications[0].msg, /dictation|type your message/i);
});

test('recognition errors surface except no-speech/aborted and clean up the hold', () => {
  const h = createVoiceHarness();
  h.btn.dispatch('pointerdown', { button: 0, pointerId: 1 });
  h.instances[0].onerror({ error: 'not-allowed' });
  assert.equal(h.btn.classList.contains('recording'), false);
  assert.equal(h.instances[0].stopCalls, 1);
  assert.equal(h.notifications.length, 1);
  assert.match(h.notifications[0].msg, /not-allowed/);

  const quiet = createVoiceHarness();
  quiet.btn.dispatch('pointerdown', { button: 0, pointerId: 1 });
  quiet.instances[0].onerror({ error: 'no-speech' });
  assert.equal(quiet.btn.classList.contains('recording'), false);
  assert.equal(quiet.notifications.length, 0);

  const ended = createVoiceHarness();
  ended.btn.dispatch('pointerdown', { button: 0, pointerId: 1 });
  ended.instances[0].onend();
  assert.equal(ended.btn.classList.contains('recording'), false);
  assert.equal(ended.btn.getAttribute('aria-pressed'), 'false');
  ended.btn.dispatch('pointerup');
  assert.equal(ended.instances[0].stopCalls, 0, 'a recognizer that ended on its own is not stopped twice');

  const failedStart = createVoiceHarness({ throwOnStart: true });
  failedStart.btn.dispatch('pointerdown', { button: 0, pointerId: 1 });
  assert.equal(failedStart.btn.classList.contains('recording'), false);
  assert.equal(failedStart.input.value, '');
});

test('local and Cloud PWAs use the same shared voice module and mobile touch guards', async () => {
  const copy = await readFile(new URL('../site/assets/voice.js', import.meta.url), 'utf8');
  assert.equal(copy, voiceSource, 'site and dashboard voice modules must stay byte-identical');

  const pwaHtml = await readFile(new URL('../lib/dashboard/pwa.html', import.meta.url), 'utf8');
  assert.ok(pwaHtml.includes('<script src="/assets/voice.js" defer></script>'));
  assert.ok(pwaHtml.indexOf('/assets/voice.js') < pwaHtml.indexOf('/assets/pwa.js'));
  const pwaJs = await readFile(new URL('../lib/dashboard/assets/pwa.js', import.meta.url), 'utf8');
  assert.match(pwaJs, /window\.AgentRelayVoice/);
  assert.match(pwaJs, /\.bindHoldToRecordVoice\(/);
  assert.doesNotMatch(pwaJs, /function bindHoldToRecordVoice/);
  const pwaCss = await readFile(new URL('../lib/dashboard/assets/pwa.css', import.meta.url), 'utf8');
  for (const rule of ['touch-action: none', '-webkit-user-select: none', '-webkit-touch-callout: none']) {
    assert.ok(pwaCss.includes(rule), `pwa.css should include ${rule}`);
  }

  const cloudHtml = renderCloudPwa({ origin: 'https://relay.next-notes.com', tenantId: '0123456789abcdef', login: 'alice', provider: 'github' });
  assert.ok(cloudHtml.includes('<script src="/assets/voice.js"></script>'));
  assert.ok(cloudHtml.includes('AgentRelayVoice.bindHoldToRecordVoice'));
  assert.doesNotMatch(cloudHtml, /function bindHoldToRecordVoice/);
  const cloudHtmlAndCss = await readFile(new URL('../worker/cloud-pwa.mjs', import.meta.url), 'utf8');
  for (const rule of ['touch-action: none', '-webkit-user-select: none', '-webkit-touch-callout: none']) {
    assert.ok(cloudHtmlAndCss.includes(rule), `cloud-pwa.mjs should include ${rule}`);
  }
});

test('Local Dashboard loads the shared voice module and wires the Control Mode composer', async () => {
  const html = await readFile(new URL('../lib/dashboard/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('<script src="/assets/voice.js" defer></script>'));
  assert.ok(html.indexOf('/assets/voice.js') < html.indexOf('/assets/dashboard.js'));
  assert.match(html, /id="control-composer"[^>]*hidden/);
  assert.match(html, /id="msg-body"/);
  assert.match(html, /id="msg-voice"[^>]*aria-label="Hold to dictate message"/);
  assert.match(html, /id="msg-voice"[^>]*>\s*<svg/);
  assert.match(html, /id="msg-voice-live"/);
  const dashboardJs = await readFile(new URL('../lib/dashboard/assets/dashboard.js', import.meta.url), 'utf8');
  assert.match(dashboardJs, /globalThis\.AgentRelayVoice/);
  assert.match(dashboardJs, /\.bindHoldToRecordVoice\(/);
  assert.doesNotMatch(dashboardJs, /function bindHoldToRecordVoice/);
  assert.match(dashboardJs, /\/control\/nudge/);
  const dashboardCss = await readFile(new URL('../lib/dashboard/assets/dashboard.css', import.meta.url), 'utf8');
  for (const rule of ['touch-action: none', '-webkit-user-select: none', '-webkit-touch-callout: none']) {
    assert.ok(dashboardCss.includes(rule), `dashboard.css should include ${rule}`);
  }
});

test('Local Dashboard binds the hold-to-record mic and shows the composer only in Control Mode', async () => {
  const { boot } = await import('./dashboard-dom.mjs');
  const calls = [];
  const voice = { bindHoldToRecordVoice(btn, input, live, options) { calls.push({ btn, input, live, options }); } };
  const projects = { rooms: [{ project: '/work/alpha', agentCount: 0, messageCount: 0, pendingDeliveries: 0, lastActivityAt: null }], preferredProject: '/work/alpha' };
  const snapshot = { project: '/work/alpha', control: true, agents: [], claims: [], messages: [], totalMessages: 0, pendingDeliveries: 0, pendingByAgent: {}, cursor: 0 };
  const nudgeCalls = [];
  const page = boot({
    projects,
    snapshot,
    path: '/messages/',
    voice,
    controlNudge: (init) => {
      nudgeCalls.push(init);
      return { ok: true, result: { cursor: 1 } };
    },
  });
  await page.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].btn, page.$('msg-voice'));
  assert.equal(calls[0].input, page.$('msg-body'));
  assert.equal(calls[0].live, page.$('msg-voice-live'));
  assert.equal(typeof calls[0].options.notify, 'function');
  assert.equal(page.$('control-composer').hidden, false);

  page.$('msg-to').value = 'worker';
  page.$('msg-body').value = 'Ship the audit';
  await page.$('msg-send').listeners.click();
  await page.flush();
  assert.equal(nudgeCalls.length, 1);
  assert.equal(nudgeCalls[0].method, 'POST');
  assert.equal(nudgeCalls[0].headers.authorization, 'Bearer dashboard-test-secret');
  assert.deepEqual(JSON.parse(nudgeCalls[0].body), {
    project: '/work/alpha',
    to: 'worker',
    body: 'Ship the audit',
  });
  assert.equal(page.$('msg-body').value, '');
  assert.equal(page.$('msg-status').textContent, 'Sent to worker.');

  const readOnlyNudges = [];
  const readOnly = boot({
    projects,
    snapshot: { ...snapshot, control: false },
    path: '/messages/',
    voice,
    controlNudge: (init) => {
      readOnlyNudges.push(init);
      return { ok: true };
    },
  });
  await readOnly.flush();
  assert.equal(readOnly.$('control-composer').hidden, true);
  readOnly.$('msg-body').value = 'Must not send';
  await readOnly.$('msg-send').listeners.click();
  await readOnly.flush();
  assert.equal(readOnlyNudges.length, 0, 'read-only dashboard must not POST nudges');
});
