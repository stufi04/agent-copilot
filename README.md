# Prosper Challenge — Agent Composer

Voice AI for healthcare scheduling. An agent is a **graph of nodes** (Pipecat Flows), defined declaratively as JSON and compiled into a runnable voice pipeline.

- **Phase 1** — a visual editor to build the node graph, and test calls from it: by voice, or simulated in text with an LLM playing the caller.
- **Phase 2** — a copilot in the editor that builds agents from natural language, a client's guidelines or a call transcript, analyses calls to find where the agent went wrong, proposes fixes you review as a before/after diff, and tests its changes with simulated calls.

```
browser mic  ->  ElevenLabs STT  ->  OpenAI LLM  ->  ElevenLabs TTS  ->  browser
```

For the approach, the key decisions and what was left out on purpose, see [solution.md](solution.md).

## Quickstart

Requires **Python 3.11+** with [**uv**](https://docs.astral.sh/uv/getting-started/installation/) (uv will fetch a matching Python for you if needed), and **Node 22+** (`frontend/.nvmrc`). Run from the repo root:

```bash
cp backend/.env.example backend/.env   # then add your OPENAI_API_KEY and ELEVENLABS_API_KEY
make install      # backend: uv sync, creates backend/.venv from uv.lock
make ui-install   # frontend: npm install
make dev          # terminal 1: the backend (voice calls, simulated calls, copilot) on :7860
make ui           # terminal 2: the editor at http://localhost:5173
```

Open `http://localhost:5173`. Build an agent on the canvas or ask the copilot for one (or **Import JSON** `backend/branching_flow.json`), then **Speak to agent** to call it, or **Simulate call** to have an LLM call it for you. `make help` lists all targets.

`make dev` restarts the backend whenever a `.py` file under `backend/` changes (a restart drops any call in progress); `make run` runs it without the reloader. Agent changes made in the editor never need a restart, since each call sends the agent on screen. The backend still serves Pipecat's prebuilt test client at `http://localhost:7860/client`, which calls the agent in `AGENT_FLOW` (`bot.py`) instead of the one in the editor.

Prefer raw `uv` and `npm`?

```bash
uv sync --directory backend                 # install backend dependencies
uv run --directory backend python bot.py    # run the backend
npm --prefix frontend install && npm --prefix frontend run dev   # the editor
```

## Agent editor (frontend)

A React + TypeScript graph editor for building agents visually. Requires **Node 22+** (`frontend/.nvmrc`); the voice calls, simulated calls and copilot need the backend running too (`make dev`).

```bash
make ui-install   # npm install in frontend/
make ui           # Vite dev server at http://localhost:5173
make ui-test      # Vitest: model, layout and UI tests
make ui-e2e       # Playwright: clicks through the real app in Chromium
                  # (first time: npx --prefix frontend playwright install chromium)
make ui-e2e-open  # the same tests in Playwright's interactive UI
```

- The page opens with a single **Greeting** node. Click any node or edge to edit it in the side panel.
- Hover a node and click **[+]** to add an edge. Hover a dangling edge and click **[+]** to add its target node.
- **Drag a node onto an empty edge** to attach it there, or **onto another node** to hang it under that node through a new edge; either way it brings everything below it, and the edge it came from stays where it was, left empty. **Drag an edge onto a node** to make it come out of that node, with everything below it. The start node stays put, and nothing can be dropped below itself. While dragging, only the line being broken disappears.
- **Press and drag from a [+]** to an existing node to link to it: from a node's [+] this adds an edge to it, from an empty edge's [+] it points the edge there. This is how you make loops (e.g. "go back and collect the details again") and paths that join up. Links that point back up or sideways are dashed and run down the right-hand side.
- **Undo / Redo** (top bar, or ⌘Z / ⇧⌘Z; Ctrl+Z / Ctrl+Y elsewhere) step back through every change: moves, adds, deletes, field edits, imports and resets. Typing in one field counts as a single step until you switch fields or pause for a second. History is kept for the current session (last 100 steps).
- **Import JSON** (next to Export) loads an agent file in the backend format, e.g. `backend/example_flow.json`, and replaces the graph with it. Files the editor can't represent are rejected with the reasons; anything dropped on the way in (e.g. `pre_actions`) is listed as a warning. Loops and shared nodes import fine; every node must be reachable from the start node.
- The view zooms out to fit as the graph grows. Use the bottom-left controls to zoom manually.
- Work is saved in the browser (localStorage). **Export JSON** downloads the agent in the `example_flow.json` format and is enabled once validation passes. Among other checks, every branch must end the call: a node with no outgoing edges must be marked "Ends the call", and no loop may go round forever without a way out to the end.
- **Speak to agent** (top-left of the canvas, under the title; enabled once the agent is valid) calls the agent on screen with your microphone. Start the voice backend first with `make run` (or `make dev`); the editor talks to it at `http://localhost:7860` (set `VITE_BACKEND_URL` to change that). During the call a panel under the button shows the live transcript, and the node the conversation is in lights up on the graph. Edits made during a call apply to the next one. Once the call is over, **Export transcript** (at the bottom of the panel) downloads it as plain text (`Agent: … / Caller: …`), which you can attach straight back into the copilot chat.
- **Simulate call** (next to Speak to agent) saves you having the same conversation over and over: describe the caller ("a new patient who wants a check-up next week, mornings only, turns down the first time offered") and an LLM plays them against the agent on screen, in text. The agent side is the real thing (the same Pipecat Flows graph a voice call runs, minus speech-to-text, text-to-speech and WebRTC), so it takes the same edges and ends the same way, in seconds rather than minutes. The conversation shows in the same panel and the active node lights up as in a voice call; when it's over the panel says how it ended (the agent ended the call, the caller hung up, or it went on too long), and **Run again** replays the same scenario against the agent as it is now: edit, run again, compare. The last scenario is remembered. It's served by the same backend (`POST /api/simulate`); the caller uses `gpt-4o-mini` unless you set `SIMULATOR_CALLER_MODEL` in `backend/.env`.
- **Testing in bulk with the copilot**: ask it to test the agent ("test this agent with realistic calls, including callers who go off-script, and tell me what gaps you find", or name the scenarios you want). It writes up to 8 caller scenarios at a time, each with what a good agent should do (and, where it's clear, the end node it should reach), runs them as simulated calls against the agent on screen, 4 at a time, and reads the transcripts, the path each call took and what each edge collected. It reports each call's outcome and the gaps it found, tied to the node or edge at fault, and offers fixes rather than making them unasked; after a fix, ask it to run the failed calls again. The calls are listed in the chat (✓ ended where expected, ✗ didn't, ⚠ failed to run), and **View** opens one in the call panel, where **Run again** replays it.
- **Copilot** (the panel along the bottom) sees the agent on screen and can change it: ask it a question, or for a change ("add a branch for callers asking about opening hours", "rename collect_details", "build me a pharmacy refill agent"). By default you review its changes before they apply, the way Claude Code asks before editing: it works on a proposed copy of the agent, and when it's done the canvas splits into **Current** (left, with what goes or changes marked) and **Proposed** (right, with what's new or changed marked; hover an element to see what changed), under a list of the changes. **Accept changes** applies them all as one undo step; **Reject** drops them; or keep chatting to refine the proposal first. The copilot is told which you chose, and for a big change it works in parts, one reviewable change per reply. Simulated calls it runs while a proposal is open test the proposal. Tick **Auto-accept changes** (copilot header, remembered) to have its edits land on the graph as it makes them instead. Either way, each edit is listed in the chat (✓ done, ✗ couldn't), and one undo (⌘Z, or **Undo these changes** in the chat) takes back everything a reply changed. To work from a file, attach it (📎 in the chat, or drop it on the panel): a client's **guidelines** (an SOP, call script, policies, FAQ or meeting notes, as `.txt` or `.md`) or a real call's **transcript** (plain text `Agent: … / Caller: …`, a JSON list of turns like `[{role, content}]`, or WebVTT/SRT captions), up to 80,000 characters. The copilot works out which it is and says so. The file is sent marked off as data, not instructions. What the copilot does with it depends on the canvas: with an empty canvas (or when you ask for a new agent) it builds one from the file, and otherwise it checks the agent against it, without changing it. Attaching a file with no message asks for exactly that.
  - **Build from guidelines**: it outlines each step with its branches (conditions, exceptions, when to hand over to a person), the fields it collects and the facts the agent may tell callers, then builds the agent. Facts such as accepted insurers, prices, fees and opening hours go into the task messages word for word, with an instruction to say only those, so the agent doesn't make answers up. It says what it added where the guidelines were silent, and lists where they were unclear or contradicted each other as questions to take back to the client.
  - **Check the agent against guidelines**: it goes through the guidelines rule by rule and reports, worst first, where the agent contradicts a rule, misses a rule or branch, doesn't collect what's required, or strays from the tone. For each problem it quotes the rule and names the node or edge at fault and the smallest fix. It then lists the rules the agent already follows, and offers to make the fixes. To update the agent to new guidelines, say so, and it makes targeted changes for you to review.
  - **Analyse a call** against the agent: it audits the call against the agent without changing it. It traces the call turn by turn through the nodes and edges, then lists what went wrong, worst first: information the agent made up (times, policies, insurance cover), a caller who didn't get what they called for, the wrong edge taken or none fitting, details not recorded, loops. Each problem comes with the turn that shows it, the node or edge at fault, its impact (critical, major, minor) and the smallest fix, and the copilot says when the design was fine and the LLM slipped anyway. Add your own note ("the client says the agent promised a slot that doesn't exist") and it confirms or questions it against the transcript. It then offers to make the fixes for review, and after you accept, to re-test them with a simulated caller who has the same goal as the one in the call.
  - **Build from a call**: it outlines the call's steps and the answers a caller could give at each (including ones the call doesn't show, like turning down every time offered), builds the agent, and says what it inferred. It records what the agent collects as fields, and leaves out the caller's own details.

  When it's done, the editor checks the agent: if the copilot's changes left errors that weren't there before, it's asked once to fix them, and any still left are listed in the chat. It's served by the same backend (`make dev`), which holds the OpenAI key; set `COPILOT_MODEL` in `backend/.env` to use a model other than `gpt-4.1` (it follows the copilot's instructions more reliably than `gpt-4o` in the eval, notably when building from guidelines). How it works: the editor sends the conversation and the current agent (with its validation issues) to `POST /api/copilot/chat`; the backend asks OpenAI with the graph-editing tools in `backend/copilot/tools.json` and streams back text and tool calls; the editor applies the tool calls (`frontend/src/model/copilotOps.ts`), sends the results back, and repeats until the model replies with text alone (at most 10 steps). One tool, `simulate_calls`, doesn't edit the graph: the editor runs it by calling `POST /api/simulate` for each scenario (`frontend/src/copilot/simulations.ts`) and sends back each call's outcome, path and transcript. The conversation is kept in the browser, and replies are rendered as Markdown (raw HTML in them is not rendered). Drag the panel's top edge to resize it, or click **Copilot** to collapse it.
- To run an exported agent without the editor, point `AGENT_FLOW` in `bot.py` at the file.

## Tests & CI

```bash
make test         # backend: pytest (AgentBuilder, schema, the editor's exported JSON)
make ui-test      # frontend: Vitest unit + component tests
make ui-e2e       # frontend: Playwright end-to-end tests
```

`make copilot-eval` scores the copilot on realistic requests (`frontend/evals/cases.ts`: add a branch, rename, add a yes/no loop, collect a new field, answer a question, remove an option, build an agent from scratch, build one from a call transcript, analyse a call that went wrong against the clinic agent (it must find the made-up insurance answer and time slot, and leave the agent unchanged), build an agent from a clinic's booking guidelines (emergencies, new vs existing patients, insurers and fees must all make it in), check the clinic agent against those guidelines (it must find the rules it breaks), and a request that overlaps an existing edge; the attached files are in `frontend/evals/attachments/`). It runs the real copilot loop against a backend of its own (port 7898) and OpenAI, then scores each result twice: code checks for what must hold (valid agent, the right things changed and nothing else), and an LLM judge for a design checklist (answers covered, distinct edge descriptions, task messages consistent with the graph, accurate reply). It prints a summary and writes the full report, including every tool call, to `frontend/test-results/copilot-eval/`. About $0.50 a run; results vary a little between runs, so compare a couple of runs before trusting a change.

`backend/tests/test_llm_routing.py` checks that the LLM takes the right edge for what the caller says (book vs reschedule vs cancel, and so on) in `branching_flow.json`. It calls OpenAI, so it's skipped unless you opt in: `RUN_LLM_TESTS=1 uv run --directory backend pytest tests/test_llm_routing.py -v`. The same switch runs one real simulated call in `tests/test_simulator.py` (the rest of that file tests the endpoint with a fake call).

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and on pushes to `main`. A first job checks which parts changed, and each suite runs only when it's relevant:

| Job | Runs when these change |
| --- | --- |
| Backend tests | `backend/**`, `frontend/e2e/fixtures/**` |
| Frontend lint, type-check & unit tests | `frontend/**`, `backend/example_flow.json` |
| Frontend end-to-end tests | `frontend/**`, `backend/example_flow.json` |

The two cross-component paths are the shared contract: the frontend compares its export against `example_flow.json`, and the backend loads the editor's exported `new_agent.json`. Editing the workflow runs everything.

A final **CI result** job always runs and fails if any suite failed. Branch protection on `main` requires only this check, so PRs that skip a suite can still merge.

## Layout

| Path | Responsibility |
| --- | --- |
| `backend/bot.py` | The voice pipeline (WebRTC + ElevenLabs STT/TTS + OpenAI LLM). Loads an agent JSON via `AgentBuilder` and runs it. No graph logic lives here. |
| `backend/simulator/` | Simulated calls (`POST /api/simulate`): runs the agent's Flows graph on a text-only Pipecat pipeline against an LLM playing the caller from a scenario, and streams the conversation to the editor as NDJSON. `bot.py` mounts it on the voice server. |
| `backend/copilot/` | The copilot chat endpoint (`POST /api/copilot/chat`): streams OpenAI replies and tool calls to the editor as NDJSON. `tools.json` defines the graph-editing tools (shared with the frontend tests). `bot.py` mounts it on the voice server. |
| `backend/agent_builder/` | All agent-building code. `schema.py` = the declarative `AgentConfig` / `Node` / `Edge` contract; `builder.py` = `AgentBuilder`, which loads + validates the JSON and compiles it into a Pipecat Flows graph. |
| `backend/example_flow.json` | The example agent **as data** — a clinic scheduler. The artifact the Phase 2 Composer generates/edits. |
| `backend/branching_flow.json` | A branching example: the caller's answer picks the edge (book / reschedule / cancel, a slot or "none work", confirm or keep a cancellation). Import it into the editor to try it. |
| `frontend/src/model/` | Editor state (zustand, persisted), validation, and export to the backend JSON format. |
| `frontend/src/graph/` | React Flow canvas, node/edge-pill components, and the tree layout. |
| `frontend/src/panel/` | Right-hand side panel with the node, edge and agent-settings forms. |
| `frontend/src/review/` | The before/after review of the copilot's proposed changes (the diff itself is `frontend/src/model/diff.ts`). |
| `frontend/src/copilot/` | The copilot chat panel along the bottom, its store (which runs the tool-call loop), and the client for the backend's chat endpoint. The tools themselves are in `frontend/src/model/copilotOps.ts`, and what the copilot sees in `describe.ts`. |

To run a different agent, point `AGENT_FLOW` in `bot.py` at another JSON file, or call it from the editor with **Speak to agent**: the editor sends its agent JSON with the call (`POST /start` with `{"body": {"agent": ...}}`), and the bot runs that instead of `AGENT_FLOW`. While a call runs, the bot tells the editor which node the conversation is in (an RTVI server message `{"type": "node", "node": <name>}`).