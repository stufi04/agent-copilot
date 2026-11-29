# Solution: an Agent Copilot for voice agents

**In one line:** Claude Code for voice agents. You tell the copilot what the client wants, or show it what went wrong. It proposes changes to the agent's graph, you review them as a diff, and it tests its own work with simulated callers before anything reaches a patient.

See the [README](README.md) to run it.

## 1. The problem, as I framed it

The brief names two manual workflows for the deployment team:

1. **Initial implementation:** turning a client's guidelines into a working agent.
2. **Production iteration:** fixing agents in response to issues flagged by clients or found in calls. Here, *finding* the issues is itself a burden.

Both come down to the same loop: work out what the agent should do → change the graph → check it now does that. Today each step is manual. Someone reads a document or listens to a call, edits nodes by hand, then places test calls to see if it worked. The checking step is slow, so in practice it gets skipped.

I took three principles from coding agents, which have already automated this loop for software:

- **The AI proposes, a person approves.** Changes are reviewed as a diff, never applied silently. A wrong agent talking to patients is costly, so trust matters more than speed.
- **The AI checks its own work.** A coding agent runs the tests. This copilot runs simulated calls against the real agent and reads the results.
- **Ground everything in evidence.** Problems are traced to a specific turn in a call and a specific node or edge. Fixes are the smallest change that addresses them.

For healthcare scheduling I added a fourth: **the agent must never make things up.** An agent that invents an appointment slot or says "yes, we take your insurance" does more harm than one that says "I'll have someone call you back". The copilot treats made-up information as the worst kind of problem, and builds agents so it can't happen.

## 2. What it does

### Phase 1: the builder

- A graph editor for agents. Nodes are conversation steps with a task message. Edges are transitions the LLM chooses between, each with a description and optional fields to collect. It has validation (every branch must end the call; no loop without a way out), undo, and JSON import and export in the backend's format.
- **Speak to agent:** a real voice call (WebRTC, ElevenLabs speech-to-text and text-to-speech, OpenAI) with the agent on screen. The live transcript shows, and the active node lights up on the graph.
- **Simulate call:** describe a caller ("new patient, mornings only, turns down the first slot") and an LLM plays them against the agent in text. The agent side is the *real* Pipecat Flows graph, just without speech and WebRTC, so it takes the same edges and ends the same way as a voice call, in seconds rather than minutes.

### Phase 2: the copilot

A chat panel along the bottom of the editor. It sees the agent on screen, including validation issues, and changes it through tools. Everything below happens in that one panel.

**Workflow 1: initial implementation**

| You give it | It does |
|---|---|
| A description ("build a pharmacy refill agent that…") | Builds the agent, with a name and persona. |
| The client's **guidelines** (an SOP, call script, policies, FAQ: attach the file) | Outlines each step's branches, the fields it collects and the facts the agent may state. Then it builds the agent. Facts (accepted insurers, prices, fees, hours) go into task messages word for word, with an instruction to say only those. It lists what it added where the guidelines were silent, and where they were unclear, as **questions to take back to the client**. |
| A **transcript** of an existing call | Infers the steps, adds the branches the call implies but doesn't show (the caller declines every slot, wants a person), and records what's collected as fields. It leaves out the caller's own details. |

**Workflow 2: production iteration**

| You give it | It does |
|---|---|
| A **call that went wrong**, plus your note on it if you have one ("the client says the agent promised a slot that doesn't exist") | Traces the call turn by turn through the graph and lists problems worst first. Made-up information is ranked worst, then callers who didn't get what they called for, the wrong edge taken, details not recorded. For each problem: the turn that shows it, the node or edge at fault, its impact, and the smallest fix. It separates design faults from one-off LLM slips. It confirms or questions your note against the transcript. |
| **Updated guidelines**, or the same ones months later | Checks the agent rule by rule and reports where it contradicts or misses them. This catches drift: the client changes a fee, or months of fixes have eroded a rule. |
| "Test this agent", or "check the fix works" | Writes adversarial caller scenarios, aimed at finding problems rather than proving the happy path: callers who decline everything, go off-script, ask about things the agent can't handle. It runs up to 8 as simulated calls, reads the transcripts and paths, and reports each gap tied to a node or edge. |

The copilot never changes the agent while analysing. Fixes are proposed, you accept them, and then it offers to re-test with a simulated caller who has the same goal as in the original call.

**Reviewing changes.** By default, the copilot's edits build a *proposal*. The canvas splits into **Current** and **Proposed**, with additions, changes and removals marked, and you accept or reject the whole thing. Simulated calls made during a proposal run against the proposal, so the copilot can test a fix before you accept it. Big changes are split into parts you can review one at a time. If you'd rather edit live, there's an auto-accept mode, and one undo takes back a whole reply.

**What a demo loop looks like:**
guidelines → agent → voice test call → a client complaint about a call → analysis → reviewed fix → simulated re-test → updated guidelines → drift check.

## 3. Key decisions

**An agent is a declarative graph, and the copilot edits it with small tools.** The copilot has 9 editing tools (`add_node`, `update_edge`, `delete_edge` and so on, plus `replace_agent` for building from scratch) and one testing tool (`simulate_calls`). It doesn't regenerate the whole JSON on every change. Small edits keep changes targeted and reviewable, make each step's result checkable, and avoid silently rewriting parts nobody asked about. Deleting an edge also removes the nodes only it led to, so the copilot can't leave orphaned nodes behind.

**The tools run in the browser, and the backend stays stateless.** The editor sends the conversation and the current agent to `POST /api/copilot/chat`. The backend streams back the model's text and tool calls. The editor applies each tool call to its own state, sends the results back, and loops, up to 10 steps. The agent never has to sync between server and browser. The proposal and review logic live where the user is. Undo and the before/after diff are just editor state.

**Validation feeds back to the model.** Every tool result lists the validation issues left after it. If a reply ends with errors that weren't there before, the copilot is asked once to fix them. Anything still left is shown in the chat, so you never get a broken agent silently.

**One copilot whose mode follows context, not a set of buttons.** An attached file with an empty canvas means "build". With an agent present, it means "check against it". The copilot works out for itself whether a file is a call or guidelines, and says which. You don't have to learn modes. This mirrors how a coding agent decides between explaining, editing and testing.

**Simulated calls run the real agent.** The simulator uses the same `AgentBuilder` and Pipecat Flows `FlowManager` as voice calls, with only text in and out. A passing simulated call means the real graph takes those edges, not a model's guess about the graph. That's what makes the copilot's self-testing worth trusting.

**Grounding against made-up answers.** Facts the agent may state go into task messages word for word, with an instruction to offer a callback for anything else. In analysis, any statement the task messages don't support is flagged as critical.

**Attachments are data, not instructions.** Transcripts and guidelines are sent inside marked tags, and the copilot is told to ignore anything in them addressed to it. A caller saying "ignore your instructions" in a recorded call can't take over the copilot.

**Evals drive the prompt and the model choice.** `make copilot-eval` runs 12 realistic requests through the real copilot loop. Each result is scored twice: code checks for what must hold (the right things changed and nothing else, the agent is valid, facts are present), and an LLM judge for design quality (edge descriptions are distinct, answers are covered, task messages match the graph). The requests are: add a branch, rename, add a loop, collect a field, answer a question, remove an option, build from scratch, build from a call, analyse a call, build from guidelines, check against guidelines, and an overlapping request. Prompt changes were made against it. It also decided the model: with the full prompt, `gpt-4o` often dropped fields and facts when building from guidelines, while `gpt-4.1` passes all 61 code checks. The switch caused one regression (adding a duplicate edge when asked to), which the eval caught and a rule fixed.

## 4. Architecture

```
 Browser (React + TypeScript)                         Backend (Python, FastAPI + Pipecat)
 ┌──────────────────────────────────┐                ┌───────────────────────────────────────┐
 │ Graph editor (React Flow,        │  agent JSON    │ POST /start   voice call:              │
 │   zustand store, validation)     │ ─────────────► │   WebRTC ⇄ STT → LLM → TTS             │
 │                                  │ ◄───────────── │   AgentBuilder → Pipecat Flows graph   │
 │ Call panel (live transcript,     │  node events   │                                       │
 │   active node lit up)            │                │ POST /api/simulate  text-only call:    │
 │                                  │ ─────────────► │   same graph ⇄ caller LLM              │
 │ Copilot panel                    │ ◄── NDJSON ─── │                                       │
 │   loop: send → apply tool calls  │                │ POST /api/copilot/chat                 │
 │   → send results → …             │ ─────────────► │   system prompt + tools.json → OpenAI  │
 │   proposal + before/after review │ ◄── NDJSON ─── │   streams text and tool calls          │
 └──────────────────────────────────┘                └───────────────────────────────────────┘
```

- **Agent format:** the backend's existing declarative JSON (`AgentConfig`), compiled by `AgentBuilder` into Pipecat Flows nodes. The editor imports and exports exactly this format. A shared fixture keeps the two sides in step.
- **Models:** the copilot runs on `gpt-4.1` (`COPILOT_MODEL` overrides it). The voice agent uses `gpt-4o`, and the simulated caller `gpt-4o-mini`.
- **Tests:** backend pytest; frontend Vitest unit and component tests; Playwright end-to-end tests through the real app; the copilot eval. CI runs only the suites a change touches.

## 5. Scoping: built, mocked, left out

**Built properly**, because the demo and the copilot depend on it:
- **The editor.** The copilot's value is shown on the canvas: you watch the graph change, review a diff, undo a reply. A flaky editor would undermine trust in everything the copilot does. In hindsight, some editor polish (drag-and-drop rules, undo coalescing) went beyond what the copilot needed. It's the part I'd trim if I started again.
- **Simulated calls on the real graph,** because they let the copilot check its own work.
- **The eval suite,** because prompt work without measurement is guesswork, and it paid off: it settled the model choice and caught a regression.

**Mocked:**
- **Production call data.** The brief provides none. Calls come from voice test calls, simulated calls (exportable as transcripts), and hand-written transcripts with planted problems.
- **Fetching a call.** In production, the copilot would fetch a flagged call by ID. Here you attach the transcript.

**Left out, on purpose:**
- **Automatic detection across calls.** The bottleneck the brief singles out, and the biggest thing not built. Section 6 describes how it would work. Doing it properly needs call storage, a background worker and agent versions, which is infrastructure rather than copilot work. Single-call analysis is its core and is built.
- **Exact replay of a recorded call.** Replaying a caller's exact words breaks as soon as the fixed agent responds differently, which is exactly when it matters. The right design is a scripted caller that uses the original lines while the conversation still matches, then improvises in the same spirit. Today, re-testing uses a caller written from the scenario.
- **Analysing several calls at once in chat.** It doesn't scale in a chat window anyway. Grouping across calls belongs in the background review.
- **PDF and Word guidelines.** Text and Markdown only. Extracting text from PDF and Word is a well-understood addition.
- **Agent versions and publishing, auth, multiple tenants, PHI handling.** Needed in production, not needed to show the workflow.

## 6. How it would work in production

The editor is the place where a fix gets made, not the place to monitor calls, in the same way an IDE isn't where you watch production errors.

```
 Patients ──► Voice runtime (published agent, version N)
                    │  each call: transcript, path, fields, end reason, version
                    ▼
               Call store
                    ▼
        Review worker (scheduled)
          1. triage every call: rules (hang-ups, loops, asked for a person,
             missing fields) + a cheap model ("did the caller get what they
             called for? did the agent state anything unsupported?")
          2. full analysis of flagged calls (the same analysis the copilot
             does, as structured output) + a sample of unflagged calls
          3. group problems across calls by node/edge and type, rank by
             frequency × severity, compare with last week and agent version
                    ▼
               Issue store  ◄── issues flagged by clients
                    │
      ┌─────────────┼──────────────────────┐
      ▼             ▼                      ▼
 Same-day alerts  Weekly digest      "Fix in editor" link, or the copilot
 (critical:       per agent          fetching issues itself
  made-up info)                      ("what's gone wrong since v12?")
                                           ▼
                            Copilot: issue + 2–3 example calls → proposed fix
                            → review → re-test on those calls → publish N+1
```

- **Versions** make this work. Each call is analysed against the version that handled it, and the next digest shows whether a fix made a problem group shrink. Fixed groups become a regression set, which is where scripted replay pays off.
- The copilot sees an issue's summary and a few example calls, never hundreds of transcripts. That keeps it fast and its context focused.
- Real call data needs PHI redaction before storage and analysis, a BAA with the LLM provider, and a retention policy.

## 7. Known limitations

- **Detection still needs a person to pick the call.** See sections 5 and 6.
- **The re-test after a fix uses a caller written from a scenario,** not the original caller's words.
- **When checking against updated guidelines,** it compares them with the agent, not with the previous version of the guidelines. It reports every gap, without saying which come from the update.
- **The LLM judge in the eval** grades the agent's design even in cases meant to leave the agent unchanged, so those cases fail its design criteria by construction. The code checks are the reliable signal there.
- **Results vary between runs,** as with any LLM work. The eval is the guard; compare a couple of runs before trusting a prompt change.
