// engines.js — three planners behind one interface.
//
//   local   deterministic intent routing, no key, always available
//   gemini  Google Gemini function calling, needs the user's own key
//   openai  OpenAI-compatible chat completions with tool calls, needs a key
//
// Each planner receives the conversation history and a callTool(name, args)
// callback, and returns the assistant's reply text. The tool layer, the UI and
// the transcript are the same for all three, which is the point: the model is
// swappable, the agent is not.

import { toolSpecs } from './tools.js';

const SYSTEM_PROMPT = [
  'You are the voice assistant for a small online store.',
  'Answer in at most 40 words: every reply is spoken aloud.',
  'Use lookup_order for any question about an order, calculator for any arithmetic',
  '(never do the maths yourself), and current_time for dates and times.',
  'Never invent order details. If a tool returns found:false, say you could not find',
  'that order and list the order numbers that exist.',
  'If the user asks for something you have no tool for, say what you can help with.',
].join(' ');

export const engines = {
  local: {
    id: 'local',
    label: 'Deterministic planner',
    shortLabel: 'rules',
    needsKey: false,
    defaultModel: 'intent rules v1',
    blurb: 'No key. Regex intent routing into the same tools the LLM planners use.',
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    shortLabel: 'gemini',
    needsKey: true,
    defaultModel: 'gemini-2.0-flash',
    keyHint: 'AI Studio API key',
    keyUrl: 'https://aistudio.google.com/apikey',
    blurb: 'Real function calling. Needs your own API key; it stays in this browser.',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI-compatible',
    shortLabel: 'openai',
    needsKey: true,
    defaultModel: 'gpt-4o-mini',
    keyHint: 'OpenAI API key',
    keyUrl: 'https://platform.openai.com/api-keys',
    blurb: 'Chat completions with tool calls. Any OpenAI-compatible base URL works.',
  },
};

const REQUEST_TIMEOUT_MS = 25000;

async function postJson(url, body, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await response.text();
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const detail =
        parsed?.error?.message || parsed?.error || raw.slice(0, 200) || response.statusText;
      throw new Error(`${response.status} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    }
    return parsed;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('The model did not answer within 25 seconds.');
    if (error instanceof TypeError) throw new Error('Network request failed. Check your connection.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function toOpenAiTools() {
  return toolSpecs.map((spec) => ({
    type: 'function',
    function: { name: spec.name, description: spec.description, parameters: spec.parameters },
  }));
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

// --- OpenAI-compatible ------------------------------------------------------

async function openaiTurn({ history, config, callTool }) {
  if (!config.key) {
    throw new Error('No API key saved. Add one in Settings, or switch to the deterministic planner.');
  }
  const baseUrl = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = config.model || engines.openai.defaultModel;
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history.map((m) => ({ role: m.role, content: m.content })),
  ];

  for (let round = 0; round < 3; round += 1) {
    const data = await postJson(
      `${baseUrl}/chat/completions`,
      { model, messages, tools: toOpenAiTools(), tool_choice: 'auto', temperature: 0.2 },
      { Authorization: `Bearer ${config.key}` },
    );
    const message = data?.choices?.[0]?.message;
    if (!message) throw new Error('The model returned an empty response.');
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (calls.length === 0) {
      return { text: (message.content || '').trim() || 'I did not get an answer back.', model };
    }
    messages.push(message);
    for (const call of calls) {
      const name = call?.function?.name;
      const args = parseArguments(call?.function?.arguments);
      const result = await callTool(name, args);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
  }
  return { text: 'I stopped after three tool rounds without a final answer.', model };
}

// --- Gemini -----------------------------------------------------------------

async function geminiTurn({ history, config, callTool }) {
  if (!config.key) {
    throw new Error('No API key saved. Add one in Settings, or switch to the deterministic planner.');
  }
  const model = config.model || engines.gemini.defaultModel;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent?key=${encodeURIComponent(config.key)}`;

  const contents = history.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
  const tools = [
    {
      functionDeclarations: toolSpecs.map((spec) => ({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
      })),
    },
  ];

  for (let round = 0; round < 3; round += 1) {
    const data = await postJson(url, {
      contents,
      tools,
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      generationConfig: { temperature: 0.2 },
    });
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const calls = parts.filter((part) => part.functionCall);
    if (calls.length === 0) {
      const text = parts
        .map((part) => part.text || '')
        .join(' ')
        .trim();
      return { text: text || 'I did not get an answer back.', model };
    }
    contents.push({ role: 'model', parts });
    const responses = [];
    for (const part of calls) {
      const { name, args } = part.functionCall;
      const result = await callTool(name, args || {});
      responses.push({ functionResponse: { name, response: { result } } });
    }
    contents.push({ role: 'user', parts: responses });
  }
  return { text: 'I stopped after three tool rounds without a final answer.', model };
}

// --- deterministic planner --------------------------------------------------

const ORDER_WORDS = /(order|tracking|track|parcel|package|shipment|shipped|delivery|deliver|refund)/i;
const TIME_WORDS = /(what time|the time|current time|time is it|time in|date|today|what day|clock)/i;

function formatNumber(value) {
  if (Number.isInteger(value)) return value.toLocaleString('en-IN');
  return String(Math.round(value * 10000) / 10000);
}

function extractMathExpression(text) {
  const normalised = text
    .toLowerCase()
    .replace(/[,]/g, '')
    .replace(/divided by|over/g, '/')
    .replace(/multiplied by|times/g, '*')
    .replace(/plus|and/g, '+')
    .replace(/minus|less/g, '-')
    .replace(/to the power of/g, '^')
    .replace(/[×x]/g, '*')
    .replace(/÷/g, '/')
    .replace(/\bpercent\b|\bper cent\b/g, '%');

  const percentOf = normalised.match(/([0-9]+(?:\.[0-9]+)?)\s*%\s*of\s*([0-9]+(?:\.[0-9]+)?)/);
  if (percentOf) return `${percentOf[2]}*${percentOf[1]}/100`;

  const candidates = normalised.match(/[0-9(][0-9\s()+\-*/^%.]*/g) || [];
  const usable = candidates
    .map((chunk) => chunk.trim().replace(/[+\-*/^%.\s]+$/, ''))
    .filter((chunk) => /[0-9]/.test(chunk) && /[+\-*/^%]/.test(chunk))
    .sort((a, b) => b.length - a.length);
  return usable[0] || null;
}

function extractTimezone(text) {
  const match = text.match(/\b(?:in|at|for)\s+([A-Za-z][A-Za-z\s/_-]{1,30})$/);
  if (!match) return 'Asia/Kolkata';
  return match[1].trim();
}

function extractOrderId(text) {
  const match = text.match(/#?\b(\d{3,6})\b/);
  return match ? match[1] : null;
}

async function localTurn({ history, callTool }) {
  const latest = [...history].reverse().find((m) => m.role === 'user');
  const text = (latest?.content || '').trim();
  const lower = text.toLowerCase();
  const model = engines.local.defaultModel;

  if (!text) return { text: 'I did not catch that. Try again?', model };

  if (/^(hi|hey|hello|yo|namaste)\b/.test(lower)) {
    return {
      text: 'Hi. I can check an order, do a calculation, or tell you the time somewhere. What do you need?',
      model,
    };
  }
  if (/(what can you do|help|how do you work|what do you do)/.test(lower)) {
    return {
      text:
        'I can look up a store order by number, do arithmetic, and tell you the time in a city. ' +
        'Say something like "where is order 1042", "what is 18 percent of 4500", or "what time is it in London".',
      model,
    };
  }
  if (/^(thanks|thank you|ok|okay|cool)\b/.test(lower)) {
    return { text: 'Any time.', model };
  }

  if (ORDER_WORDS.test(lower)) {
    const orderId = extractOrderId(lower);
    if (!orderId) {
      return {
        text: 'Which order number? The orders I have are 1042, 2087, 3311 and 4420.',
        model,
      };
    }
    const result = await callTool('lookup_order', { order_id: orderId });
    if (result.error) return { text: `I could not check that order: ${result.error}`, model };
    if (!result.found) {
      return {
        text: `I could not find order ${orderId}. The order numbers I have are ${result.known_order_ids.join(
          ', ',
        )}.`,
        model,
      };
    }
    const paymentNote =
      result.status === 'Payment failed' ? ' The payment did not go through, so it has not shipped.' : '';
    return {
      text: `Order ${result.order_id}, ${result.item}: ${result.status}. ${result.eta} via ${result.carrier}. Total ${result.total}.${paymentNote}`,
      model,
    };
  }

  if (TIME_WORDS.test(lower)) {
    const timezone = extractTimezone(text);
    const result = await callTool('current_time', { timezone });
    if (result.error) return { text: `I could not work out the time: ${result.error}`, model };
    return { text: `It is ${result.local_time} in ${result.timezone} (${result.utc_offset}).`, model };
  }

  const expression = extractMathExpression(lower);
  if (expression) {
    const result = await callTool('calculator', { expression });
    if (result.error) return { text: `I could not calculate that: ${result.error}`, model };
    const shown = result.expression.replace(/\*/g, ' x ').replace(/\//g, ' / ').replace(/\s+/g, ' ').trim();
    return { text: `${shown} = ${formatNumber(result.result)}.`, model };
  }

  return {
    text:
      'I can help with orders, arithmetic and the time. ' +
      'Try "where is order 1042", "what is 18 percent of 4500", or "what time is it in Bengaluru".',
    model,
  };
}

export async function runEngine({ engineId, config, history, callTool }) {
  if (engineId === 'gemini') return geminiTurn({ history, config, callTool });
  if (engineId === 'openai') return openaiTurn({ history, config, callTool });
  return localTurn({ history, callTool });
}
