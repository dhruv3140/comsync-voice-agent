# Comsync Voice Agent

A browser voice agent, built for Comsync's Forward Deployed Engineering build task (Option 1: voice agent).

**Live:** https://dhruv3140.github.io/comsync-voice-agent/
**Tool-layer smoke test (no microphone needed):** https://dhruv3140.github.io/comsync-voice-agent/smoke-test.html

Hold the mic button (or hold Space), ask a question, and the agent answers out loud. Between the
question and the answer there is one real agent turn: the planner decides whether it needs a tool,
the tool runs, and the result is fed back before anything is spoken. Every tool call is printed in
the transcript with its arguments, its result and how long it took, so the middle of the turn is
visible instead of implied.

![The agent mid-conversation, with a tool call in the transcript](screenshot.png)

---

## Demo in two minutes

1. Open the live link in Chrome or Edge on desktop.
2. Hold the mic button and say **"where is order 1042"**. Release.
   A `lookup_order` card appears with the arguments and the raw result, then the answer is spoken
   and shown: the item, the status, the ETA and the total.
3. Hold again and say **"what is 18 percent of 4500"**. A `calculator` card appears; the answer is
   `810`. The arithmetic is done by the parser in `tools.js`, not by the model.
4. Say **"where is order 9999"**. The tool returns `found:false` and the agent says it could not
   find that order and lists the ones that exist. It does not invent an order.
5. Say **"what time is it in Bengaluru"**. `current_time` runs with the resolved IANA zone.

If you have no microphone, the four chips above the input box run the same four turns from typed
text. `/smoke-test.html` runs five cases end to end and prints pass/fail.

To see the LLM path: **Settings -> Planner -> Google Gemini or OpenAI**, paste your own API key, save,
and repeat step 2. Same tools, same transcript, same UI; the tool-call decisions now come from the
model's function calling.

---

## Architecture

No framework, no build step, no backend. Static files on GitHub Pages, four small ES modules.

```
index.html      layout
styles.css      styling
app.js          DOM wiring: transcript, mic button, speech, settings
agent.js        one turn: user text -> planner -> tool calls -> reply text
engines.js      three planners behind one interface (local, gemini, openai)
tools.js        tool schemas + implementations (order lookup, calculator, time)
speech.js       SpeechRecognition + speechSynthesis wrappers, and error mapping
smoke-test.html runs five turns through the real loop and prints pass/fail
```

One turn:

```
 mic --> SpeechRecognition --> text
                               |
                               v
                    agent.js  runTurn(history)
                               |
                  +------------+-------------+
                  v                          v
        engines.js: planner         callTool(name, args)
        (local | gemini | openai)            |
                  |                          v
                  |                   tools.js implementations
                  |                          |
                  +-------- result ----------+
                               |
                               v
                     reply text --> transcript + speechSynthesis
```

The planner never touches a tool directly. It receives a `callTool()` callback, so every call is
timed, rendered and recorded in one place regardless of which planner produced it. That is the whole
point of the split: the model is swappable, the agent loop and the tool layer are not.

### The three planners

| Planner | Key | What it does |
| --- | --- | --- |
| Deterministic (default) | none | Regex intent routing to the same three tools, plus templated answers. Always available. |
| Google Gemini | your own | `generateContent` with `functionDeclarations`, function-call loop up to 3 rounds. |
| OpenAI-compatible | your own | `/chat/completions` with `tools` and `tool_calls`, same loop. Base URL is editable. |

The LLM planners share the system prompt, the tool schemas and the loop shape; only the wire format
differs. A failed LLM call does not end the turn: the UI shows the provider's error and the same turn
is retried on the deterministic planner, so the demo never dead-ends.

### Tools

- `lookup_order(order_id)` - a small in-memory order book (four orders, clearly mock data). Returns
  `found:false` plus the known IDs when it misses, which is what stops the agent inventing an order.
- `calculator(expression)` - a hand-written tokeniser and recursive-descent parser. No `eval()`, so a
  model cannot smuggle code through an argument. Division by zero and malformed input raise a tool
  error that is shown to the user rather than swallowed.
- `current_time(timezone)` - resolves a city or IANA zone and returns local time, UTC offset and ISO.

---

## Decisions and trade-offs

**Web Speech API instead of a server-side STT/TTS pipeline.** It needs no key, no audio leaves the
page except to the browser's own recognition service, and it keeps the whole thing a static site. The
cost is real and documented below: Chrome and Edge only, network required, no barge-in.

**A deterministic planner as the default, not a fallback bolted on later.** The demo has to work for
someone who opens the link with no key and no setup. Writing the rules-based planner first also made
the tool interface honest: if the rules can drive the tools, so can a model.

**No shared API key in a public deployment.** Any key shipped in client-side JavaScript is readable by
anyone who opens devtools, so the LLM planners take the visitor's own key, stored in `localStorage`
and sent only to that provider. The trade-off is that the LLM path is not the default experience.

**Static site on GitHub Pages.** Free, no cold start, no server to keep alive, and the deploy is a
`git push`. Vercel or Netlify would add build logs and preview deployments; nothing here needs a
build.

**`textContent`, never `innerHTML`.** Model output and tool arguments are untrusted text. Building
every node with `textContent` means a reply cannot inject markup.

**Errors are part of the UI, not the console.** A blocked microphone, a browser without speech
recognition, a provider 401 and a division by zero each produce a visible, specific message. The turn
state is guarded so a second request cannot start while one is in flight.

---

## What is mocked, unreliable or unfinished

Being explicit, because this is a demo and not a product.

- **The order data is fake.** Four hard-coded orders in `tools.js`. No database, no real store API.
- **Voice input is Chrome/Edge only.** Firefox does not implement `SpeechRecognition`; the app detects
  this and says so, and typing still works. Mobile Safari is partial.
- **Chrome's recognition sends audio to Google** and needs a network connection. Offline, voice input
  fails with an explicit message.
- **No barge-in.** The agent finishes speaking before it listens again; there is no voice-activity
  detection and no interruption handling.
- **No streaming.** The reply appears (and is spoken) as one block. Token streaming would need SSE
  from the provider and a sentence-level TTS queue.
- **Single-turn tool loop, capped at three rounds.** Enough for these tools; a longer chain would need
  a step budget and a plan display.
- **Conversation memory is in-page only.** Reload and it is gone. No persistence, no sessions.
- **The key lives in `localStorage`.** Fine for a personal demo; in production it belongs on a server
  proxy so the key never reaches the browser and can be rotated.
- **Speech synthesis voice depends on the OS.** Linux and some Windows installs fall back to a
  robotic default voice. If the browser blocks audio output the app says replies are text only.
- **No tests beyond the smoke page.** Five cases, not a test suite; there is no unit test for the
  calculator parser yet, which is the piece most worth testing.

---

## Run it locally

```bash
git clone https://github.com/dhruv3140/comsync-voice-agent
cd comsync-voice-agent
python3 -m http.server 8000
# open http://localhost:8000
```

Any static server works. It must be `http://localhost` or `https://` for the microphone to be
allowed; opening `index.html` from the filesystem will block speech recognition.
