// app.js — DOM wiring: transcript rendering, speech in/out, settings.
//
// Everything user-visible or model-generated is inserted with textContent,
// never innerHTML, so a reply or a tool argument cannot inject markup.

import { createAgent } from './agent.js';
import { engines } from './engines.js';
import { createRecognizer, createSpeaker, sttSupported, ttsSupported } from './speech.js';

const STORAGE_KEY = 'comsync-voice-agent:v1';

const els = {
  transcript: document.getElementById('transcript'),
  banner: document.getElementById('banner'),
  status: document.getElementById('status'),
  live: document.getElementById('live-transcript'),
  mic: document.getElementById('mic-button'),
  input: document.getElementById('text-input'),
  send: document.getElementById('send-button'),
  samples: document.getElementById('samples'),
  engineBadge: document.getElementById('engine-badge'),
  settingsToggle: document.getElementById('settings-toggle'),
  settings: document.getElementById('settings'),
  engineSelect: document.getElementById('engine-select'),
  engineBlurb: document.getElementById('engine-blurb'),
  keyField: document.getElementById('key-field'),
  apiKey: document.getElementById('api-key'),
  keyHint: document.getElementById('key-hint'),
  modelInput: document.getElementById('model-input'),
  ttsToggle: document.getElementById('tts-toggle'),
  autoSendToggle: document.getElementById('auto-send-toggle'),
  saveSettings: document.getElementById('save-settings'),
  clearKey: document.getElementById('clear-key'),
  clearButton: document.getElementById('clear-button'),
};

const defaultSettings = {
  engineId: 'local',
  tts: true,
  autoSend: true,
  keys: { gemini: '', openai: '' },
  models: {
    local: engines.local.defaultModel,
    gemini: engines.gemini.defaultModel,
    openai: engines.openai.defaultModel,
  },
  baseUrls: { openai: 'https://api.openai.com/v1' },
};

function loadSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return {
      ...defaultSettings,
      ...stored,
      keys: { ...defaultSettings.keys, ...(stored.keys || {}) },
      models: { ...defaultSettings.models, ...(stored.models || {}) },
      baseUrls: { ...defaultSettings.baseUrls, ...(stored.baseUrls || {}) },
    };
  } catch {
    return { ...defaultSettings };
  }
}

let settings = loadSettings();

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* private mode: the demo still works, settings just do not survive a reload */
  }
}

function currentConfig() {
  const id = settings.engineId;
  if (id === 'gemini') return { key: settings.keys.gemini, model: settings.models.gemini };
  if (id === 'openai') {
    return { key: settings.keys.openai, model: settings.models.openai, baseUrl: settings.baseUrls.openai };
  }
  return {};
}

// ---------- status + banner ----------

let bannerTimer = null;

function setStatus(text) {
  els.status.textContent = text;
}

function idleStatus() {
  return sttSupported
    ? 'Hold Space or hold the mic button to talk.'
    : 'Voice input needs Chrome or Edge. Typing works here.';
}

function showBanner(text, level = 'warn', autoHideMs = 0) {
  els.banner.textContent = text;
  els.banner.dataset.level = level;
  els.banner.hidden = false;
  if (bannerTimer) clearTimeout(bannerTimer);
  if (autoHideMs) {
    bannerTimer = setTimeout(() => {
      els.banner.hidden = true;
    }, autoHideMs);
  }
}

function hideBanner() {
  els.banner.hidden = true;
}

// ---------- transcript rendering ----------

function scrollToEnd() {
  els.transcript.scrollTop = els.transcript.scrollHeight;
}

function renderWelcome() {
  const card = document.createElement('section');
  card.className = 'welcome';

  const title = document.createElement('h2');
  title.textContent = 'A voice agent with a visible tool layer';

  const intro = document.createElement('p');
  intro.textContent =
    'Hold the mic button or Space, ask something, and the agent answers out loud. Every tool call is shown here with its arguments, its result and how long it took.';

  const list = document.createElement('ul');
  [
    ['lookup_order', 'order status, ETA and total from a small mock order book'],
    ['calculator', 'arithmetic evaluated by a parser, not guessed by the model'],
    ['current_time', 'local time in any timezone'],
  ].forEach(([name, description]) => {
    const item = document.createElement('li');
    const code = document.createElement('code');
    code.textContent = name;
    item.append(code, document.createTextNode(` — ${description}`));
    list.append(item);
  });

  const outro = document.createElement('p');
  outro.textContent =
    'The default planner is deterministic and needs no key. Paste your own Gemini or OpenAI key in Settings to run the same loop through an LLM.';
  outro.style.marginTop = '10px';

  card.append(title, intro, list, outro);
  els.transcript.append(card);
}

function renderUser(text, source) {
  const wrap = document.createElement('article');
  wrap.className = 'msg user';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.append(bubble);
  if (source === 'voice') {
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = 'spoken';
    wrap.append(meta);
  }
  els.transcript.append(wrap);
  scrollToEnd();
}

function renderAssistant(event) {
  const wrap = document.createElement('article');
  wrap.className = 'msg agent';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = event.text;

  const meta = document.createElement('div');
  meta.className = 'meta';
  const calls = event.toolCallCount === 1 ? '1 tool call' : `${event.toolCallCount} tool calls`;
  meta.textContent = `${event.engineLabel} · ${event.model} · ${event.totalMs} ms · ${calls}`;

  wrap.append(bubble, meta);
  els.transcript.append(wrap);
  scrollToEnd();
}

function toolRow(label, value) {
  const row = document.createElement('div');
  row.className = 'tool-row';
  const labelEl = document.createElement('span');
  labelEl.className = 'tool-label';
  labelEl.textContent = label;
  const valueEl = document.createElement('pre');
  valueEl.className = 'tool-value';
  valueEl.textContent = value;
  row.append(labelEl, valueEl);
  return row;
}

function renderTool(record) {
  const card = document.createElement('div');
  card.className = `tool-card${record.ok ? '' : ' failed'}`;

  const head = document.createElement('div');
  head.className = 'tool-head';
  const name = document.createElement('span');
  name.className = 'tool-name';
  name.textContent = record.name;
  const timing = document.createElement('span');
  timing.className = 'tool-timing';
  timing.textContent = `${record.durationMs} ms · ${record.ok ? 'ok' : 'failed'}`;
  head.append(name, timing);

  const body = document.createElement('div');
  body.className = 'tool-body';
  body.append(
    toolRow('args', JSON.stringify(record.args, null, 0)),
    toolRow('result', record.ok ? JSON.stringify(record.result, null, 0) : record.error),
  );

  card.append(head, body);
  els.transcript.append(card);
  scrollToEnd();
}

function renderNotice(text) {
  const notice = document.createElement('div');
  notice.className = 'notice';
  notice.textContent = text;
  els.transcript.append(notice);
  scrollToEnd();
}

function renderError(text) {
  const card = document.createElement('div');
  card.className = 'error-card';
  const message = document.createElement('span');
  message.textContent = text;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'ghost-button';
  retry.textContent = 'Retry';
  retry.addEventListener('click', () => {
    if (lastUserText) submit(lastUserText);
  });
  card.append(message, retry);
  els.transcript.append(card);
  scrollToEnd();
}

// ---------- agent ----------

let lastUserText = '';

const agent = createAgent({
  getSettings: () => ({ engineId: settings.engineId, config: currentConfig() }),
  onEvent: (event) => {
    if (event.type === 'user') renderUser(event.text);
    else if (event.type === 'tool') renderTool(event);
    else if (event.type === 'notice') renderNotice(event.text);
    else if (event.type === 'error') {
      renderError(event.text);
      setStatus(idleStatus());
    } else if (event.type === 'assistant') {
      renderAssistant(event);
      if (settings.tts) speaker.speak(event.text);
      setStatus(speaker.speaking ? 'Speaking…' : idleStatus());
    }
  },
});

// ---------- speech ----------

const speaker = createSpeaker({
  onStart: () => setStatus('Speaking…'),
  onEnd: () => {
    if (!agent.busy) setStatus(idleStatus());
  },
  onError: () => {
    // Speech output can be refused by the browser (no audio device, or audio
    // blocked before a user gesture). That is not a failed turn, so it gets a
    // quiet status line rather than a banner, and speaking stops retrying.
    settings.tts = false;
    els.ttsToggle.checked = false;
    setStatus('Speech output is blocked in this browser, so replies are text only.');
  },
});

const recognizer = createRecognizer({
  onStart: () => {
    els.mic.classList.add('listening');
    els.live.hidden = false;
    els.live.textContent = '';
    setStatus('Listening…');
  },
  onPartial: (text) => {
    els.live.textContent = text || '…';
  },
  onEnd: (text) => {
    els.mic.classList.remove('listening');
    els.live.hidden = true;
    els.live.textContent = '';
    if (text) {
      if (settings.autoSend) {
        submit(text, 'voice');
      } else {
        els.input.value = text;
        els.input.focus();
        setStatus('Heard you. Press Send when you are ready.');
      }
    } else {
      setStatus(idleStatus());
    }
  },
  onError: (error) => {
    els.mic.classList.remove('listening');
    els.live.hidden = true;
    showBanner(error.message, 'warn');
    setStatus(idleStatus());
  },
});

function startListening() {
  if (!recognizer || agent.busy) return;
  speaker.cancel();
  recognizer.start();
}

function stopListening() {
  recognizer?.stop();
}

// ---------- turn submission ----------

async function submit(text, source = 'text') {
  const trimmed = String(text || '').trim();
  if (!trimmed || agent.busy) return;

  lastUserText = trimmed;
  hideBanner();
  speaker.cancel();
  els.input.value = '';
  els.send.disabled = true;
  els.mic.disabled = true;
  setStatus('Thinking…');

  await agent.send(trimmed);

  els.send.disabled = false;
  els.mic.disabled = !sttSupported;
  if (!speaker.speaking) setStatus(idleStatus());
  if (source === 'voice') {
    // Nothing else to do; the transcript already shows the spoken turn.
  }
}

// ---------- settings panel ----------

function populateEngineSelect() {
  els.engineSelect.textContent = '';
  Object.values(engines).forEach((engine) => {
    const option = document.createElement('option');
    option.value = engine.id;
    option.textContent = engine.label;
    els.engineSelect.append(option);
  });
}

function syncSettingsPanel() {
  const engine = engines[settings.engineId];
  els.engineSelect.value = settings.engineId;
  els.engineBlurb.textContent = engine.blurb;
  els.keyField.hidden = !engine.needsKey;
  els.apiKey.value = engine.needsKey ? settings.keys[settings.engineId] || '' : '';
  els.keyHint.textContent = engine.needsKey ? `Create one at ${engine.keyUrl}` : '';
  els.modelInput.value = settings.models[settings.engineId] || engine.defaultModel;
  els.modelInput.disabled = !engine.needsKey;
  els.ttsToggle.checked = settings.tts;
  els.autoSendToggle.checked = settings.autoSend;
  els.engineBadge.textContent = engine.shortLabel;
  els.engineBadge.title = `Active planner: ${engine.label}`;
}

function wireSettings() {
  populateEngineSelect();

  els.settingsToggle.addEventListener('click', () => {
    const open = els.settings.hidden;
    els.settings.hidden = !open;
    els.settingsToggle.setAttribute('aria-expanded', String(open));
    if (open) syncSettingsPanel();
  });

  els.engineSelect.addEventListener('change', () => {
    settings.engineId = els.engineSelect.value;
    persist();
    syncSettingsPanel();
    showBanner(`Planner set to ${engines[settings.engineId].label}.`, 'ok', 2500);
  });

  els.apiKey.addEventListener('change', () => {
    const id = settings.engineId;
    if (engines[id].needsKey) {
      settings.keys[id] = els.apiKey.value.trim();
      persist();
    }
  });

  els.modelInput.addEventListener('change', () => {
    const id = settings.engineId;
    if (engines[id].needsKey) {
      settings.models[id] = els.modelInput.value.trim() || engines[id].defaultModel;
      persist();
    }
  });

  els.saveSettings.addEventListener('click', () => {
    const id = settings.engineId;
    if (engines[id].needsKey) {
      settings.keys[id] = els.apiKey.value.trim();
      settings.models[id] = els.modelInput.value.trim() || engines[id].defaultModel;
    }
    settings.tts = els.ttsToggle.checked;
    settings.autoSend = els.autoSendToggle.checked;
    persist();
    syncSettingsPanel();
    showBanner('Settings saved.', 'ok', 2500);
  });

  els.clearKey.addEventListener('click', () => {
    const id = settings.engineId;
    settings.keys[id] = '';
    persist();
    els.apiKey.value = '';
    showBanner(`Cleared the saved ${engines[id].label} key.`, 'ok', 3000);
  });

  els.clearButton.addEventListener('click', () => {
    speaker.cancel();
    agent.reset();
    els.transcript.textContent = '';
    renderWelcome();
    hideBanner();
    setStatus(idleStatus());
  });
}

// ---------- input wiring ----------

function wireInput() {
  els.send.addEventListener('click', () => submit(els.input.value));

  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submit(els.input.value);
    }
  });

  els.samples.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    submit(chip.dataset.sample);
  });

  // Hold to talk: pointer down starts, release stops.
  els.mic.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    startListening();
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((type) => {
    els.mic.addEventListener(type, () => stopListening());
  });

  // Keyboard: hold Space anywhere outside a text field.
  let spaceHeld = false;
  const isTypingTarget = (target) =>
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.tagName === 'BUTTON' ||
      target.isContentEditable);

  document.addEventListener('keydown', (event) => {
    if (event.code !== 'Space' || event.repeat || isTypingTarget(event.target)) return;
    event.preventDefault();
    spaceHeld = true;
    startListening();
  });

  document.addEventListener('keyup', (event) => {
    if (event.code !== 'Space' || !spaceHeld) return;
    spaceHeld = false;
    stopListening();
  });
}

// ---------- init ----------

function init() {
  wireSettings();
  wireInput();
  syncSettingsPanel();
  renderWelcome();

  if (!sttSupported) {
    els.mic.disabled = true;
    els.mic.title = 'Voice input needs Chrome or Edge';
    showBanner(
      'This browser has no speech recognition (Firefox does not ship it). Voice input needs Chrome or Edge; typing works here.',
      'warn',
    );
  }
  if (!ttsSupported) {
    settings.tts = false;
    showBanner('This browser has no speech output. Replies will be text only.', 'warn');
  }
  setStatus(idleStatus());
}

init();
