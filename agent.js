// agent.js — one turn of the agent loop.
//
//   user text -> planner (local | gemini | openai)
//             -> zero or more tool calls, each executed here and reported
//             -> assistant reply text
//
// The planner never touches a tool implementation directly: it gets a
// callTool() callback, so every call is timed, logged to the transcript and
// visible in the UI, whichever planner produced it.

import { runEngine, engines } from './engines.js';
import { runTool } from './tools.js';

export function createAgent({ getSettings, onEvent }) {
  const history = [];
  let busy = false;

  async function send(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed || busy) return null;

    busy = true;
    const settings = getSettings();
    const toolCalls = [];
    const startedAt = performance.now();

    onEvent({ type: 'user', text: trimmed });
    history.push({ role: 'user', content: trimmed });

    const callTool = async (name, args) => {
      const toolStarted = performance.now();
      try {
        const result = await runTool(name, args);
        const record = {
          name,
          args: args || {},
          ok: true,
          result,
          durationMs: Math.round(performance.now() - toolStarted),
        };
        toolCalls.push(record);
        onEvent({ type: 'tool', ...record });
        return result;
      } catch (error) {
        const record = {
          name,
          args: args || {},
          ok: false,
          error: error?.message || String(error),
          durationMs: Math.round(performance.now() - toolStarted),
        };
        toolCalls.push(record);
        onEvent({ type: 'tool', ...record });
        // Hand the failure back to the planner as data, not an exception, so
        // the model can explain it instead of the turn dying.
        return { error: record.error };
      }
    };

    let answer = null;
    let usedEngine = settings.engineId;
    let fellBack = false;

    try {
      answer = await runEngine({
        engineId: settings.engineId,
        config: settings.config,
        history,
        callTool,
      });
    } catch (error) {
      const message = error?.message || String(error);
      if (settings.engineId !== 'local') {
        fellBack = true;
        usedEngine = 'local';
        onEvent({
          type: 'notice',
          level: 'warn',
          text: `${engines[settings.engineId].label} failed: ${message} Answering with the deterministic planner instead.`,
        });
        try {
          answer = await runEngine({ engineId: 'local', config: {}, history, callTool });
        } catch (fallbackError) {
          answer = null;
          onEvent({ type: 'error', text: fallbackError?.message || String(fallbackError) });
        }
      } else {
        onEvent({ type: 'error', text: message });
      }
    }

    if (!answer) {
      // Leave the conversation as it was so the user can retry the same turn.
      history.pop();
      busy = false;
      return null;
    }

    const reply = { role: 'assistant', content: answer.text };
    history.push(reply);
    busy = false;

    const event = {
      type: 'assistant',
      text: answer.text,
      engineId: usedEngine,
      engineLabel: engines[usedEngine].shortLabel,
      model: answer.model || engines[usedEngine].defaultModel,
      totalMs: Math.round(performance.now() - startedAt),
      toolCallCount: toolCalls.length,
      fellBack,
    };
    onEvent(event);
    return event;
  }

  return {
    send,
    reset() {
      history.length = 0;
      busy = false;
    },
    get busy() {
      return busy;
    },
    get turnCount() {
      return history.filter((m) => m.role === 'user').length;
    },
  };
}
