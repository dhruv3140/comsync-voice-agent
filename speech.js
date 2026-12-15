// speech.js — the two browser speech APIs, wrapped so the rest of the app
// never has to care about their quirks.
//
//   SpeechRecognition  speech -> text (Chrome, Edge, Safari 14.1+; not Firefox)
//   speechSynthesis    text -> speech (everywhere, voice quality varies)
//
// Both are optional. When recognition is missing the app stays usable by
// typing, and the UI says so instead of failing silently.

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;

export const sttSupported = Boolean(Recognition);
export const ttsSupported = typeof window.speechSynthesis !== 'undefined';

const ERROR_MESSAGES = {
  'not-allowed': {
    code: 'mic-blocked',
    message:
      'Microphone access is blocked. Click the mic icon in the address bar, allow the microphone, then try again. Typing still works.',
  },
  'service-not-allowed': {
    code: 'mic-blocked',
    message: 'This page is not allowed to use the microphone. Typing still works.',
  },
  'audio-capture': {
    code: 'no-mic',
    message: 'No microphone was found. Plug one in, or type instead.',
  },
  network: {
    code: 'network',
    message:
      'Speech recognition lost its connection. Chrome sends the audio to Google to transcribe it, so voice input needs a network. Typing still works.',
  },
  'no-speech': { code: 'no-speech', message: 'I did not hear anything that time.' },
  'language-not-supported': {
    code: 'language',
    message: 'This browser does not support the selected speech language. Typing still works.',
  },
  aborted: null,
};

export function createRecognizer({ onPartial, onFinal, onError, onStart, onEnd, lang = 'en-IN' }) {
  if (!Recognition) return null;

  let active = false;
  let finalText = '';

  const recognition = new Recognition();
  recognition.lang = lang;
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  recognition.onstart = () => {
    active = true;
    finalText = '';
    onStart?.();
  };

  recognition.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      const transcript = result[0]?.transcript || '';
      if (result.isFinal) finalText += transcript;
      else interim += transcript;
    }
    onPartial?.((finalText + ' ' + interim).replace(/\s+/g, ' ').trim());
  };

  recognition.onerror = (event) => {
    const mapped = ERROR_MESSAGES[event.error];
    if (mapped) onError?.(mapped);
    // 'aborted' is what stop() produces; it is not worth telling anyone.
  };

  recognition.onend = () => {
    active = false;
    const text = finalText.replace(/\s+/g, ' ').trim();
    onEnd?.(text);
    onFinal?.(text);
  };

  return {
    get listening() {
      return active;
    },
    start() {
      if (active) return true;
      try {
        recognition.start();
        return true;
      } catch (error) {
        // start() throws if the engine is already running; ignore that case.
        if (!/already started/i.test(error?.message || '')) {
          onError?.({ code: 'start-failed', message: error?.message || 'Could not start the microphone.' });
        }
        return false;
      }
    },
    stop() {
      if (!active) return;
      try {
        recognition.stop();
      } catch {
        /* nothing to stop */
      }
    },
    abort() {
      try {
        recognition.abort();
      } catch {
        /* nothing to abort */
      }
    },
  };
}

// Speech synthesis reads symbols literally ("four five zero zero star"), so
// flatten the arithmetic and currency before speaking it.
export function speakable(text) {
  return String(text || '')
    .replace(/×/g, ' times ')
    .replace(/÷/g, ' divided by ')
    .replace(/=/g, ' equals ')
    .replace(/%/g, ' percent ')
    .replace(/₹/g, ' rupees ')
    .replace(/\bINR\b/g, 'rupees ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createSpeaker({ onStart, onEnd, onError } = {}) {
  if (!ttsSupported) {
    return { speak() {}, cancel() {}, get speaking() { return false; } };
  }

  const synth = window.speechSynthesis;
  let voice = null;
  let speaking = false;

  const pickVoice = () => {
    const voices = synth.getVoices();
    voice =
      voices.find((v) => /^en-IN/i.test(v.lang)) ||
      voices.find((v) => /^en-GB/i.test(v.lang)) ||
      voices.find((v) => /^en/i.test(v.lang)) ||
      voices[0] ||
      null;
  };
  pickVoice();
  synth.addEventListener?.('voiceschanged', pickVoice);

  return {
    get speaking() {
      return speaking;
    },
    speak(text, { rate = 1 } = {}) {
      if (!text) return;
      this.cancel();
      const utterance = new SpeechSynthesisUtterance(speakable(text));
      if (voice) utterance.voice = voice;
      utterance.rate = rate;
      utterance.pitch = 1;
      utterance.onstart = () => {
        speaking = true;
        onStart?.();
      };
      utterance.onend = () => {
        speaking = false;
        onEnd?.();
      };
      utterance.onerror = (event) => {
        speaking = false;
        onEnd?.();
        if (event.error !== 'interrupted' && event.error !== 'canceled') {
          onError?.({ code: 'tts', message: `Speech output failed: ${event.error}` });
        }
      };
      synth.speak(utterance);
    },
    cancel() {
      if (speaking) synth.cancel();
      speaking = false;
    },
  };
}
