# Solution

**Summary:** Claude Code for voice agents. You tell the Copilot what the customer wants, or show it what went wrong. It proposes changes to the agent's graph, you review them as a diff, and test its work with simulated callers before anything reaches a patient.

See the [README](README.md) to run it.


## 1. Features

1. Editor
- add node/edge to the graph with the required information
- drag and drop nodes/edges to reorder the graph
- undo/redo/reset changes
- import/export graph as JSON
- real-time graph validation with errors pointed out
- speak to the agent to test it, with live transcript and active nodes lighting up
- simulate a call, running the agent against another LLM instead of a human caller

2. Copilot
- has knowledge of the graph, you can ask it to reason about it
- can edit the graph via all operations available to the user
- can build from scratch via prompt on the text interface OR via uploaded client guidelines OR via uploaded call transcript
- can use the uploaded transcript to analyse how the call went
- all changes proposed by the Copilot can be user reviewed or auto-accepted
- Copilot can make multiple simulated calls in bulk to test the graph


## 2. How this addresses the requirements?

**Workflow 1: initial implementation**

| You give it | It does |
|---|---|
| A description ("build a pharmacy refill agent that…") | Builds the agent, with a name and persona. |
| The client's **guidelines** (e.g. an .md file) | Outlines each step's branches, the fields it collects and the facts the agent may state. Then it builds the agent. Facts (accepted insurers, prices, fees, hours) go into task messages word for word, with an instruction to say only those. It lists what it added where the guidelines were silent, and where they were unclear, as **questions to take back to the client**. |
| A **transcript** of an existing call | Infers the steps, adds the branches the call implies but doesn't show (the caller declines every slot, wants a person), and records what's collected as fields. It leaves out the caller's own details. |

**Workflow 2: production iteration**

| You give it | It does |
|---|---|
| A **call that went wrong**, plus your note on it if you have one ("the client says the agent promised a slot that doesn't exist") | Traces the call turn by turn through the graph and lists problems, worst first. Made-up information is ranked worst, then callers who didn't get what they called for, the wrong edge taken, details not recorded. For each problem: the turn that shows it, the node or edge at fault, its impact, and the smallest fix. It separates design faults from one-off LLM slips. It confirms or questions your note against the transcript. |
| **Updated guidelines**, or the same ones months later | Checks the agent rule by rule and reports where it contradicts or misses them. This catches drift: the client changes a fee, or months of fixes have eroded a rule. |
| "Test this agent", or "check the fix works" | Writes adversarial caller scenarios, aimed at finding problems rather than proving the happy path: callers who decline everything, go off-script, ask about things the agent can't handle. It runs up to 8 as simulated calls, reads the transcripts and paths, and reports each gap tied to a node or edge. |


## 3. Key decisions

**1. FE**

Implemented in React/TypeScript. Uses xyflow for the canvas-style interface and zustand to manage state. 

For this MVP I chose not to store agents in the BE. This allowed me to focus on developing the Copilot. However, since user is actively working on this, it is important the graph doesn't reset on reload. For this reason, everything is stored in local storage.  

How I chose what features to add to the GUI? Everything was guided by:
- making it easier for a user to edit and test calls, e.g. if there is no undo/redo, it will be hard to revert changes the Copilot made, if there is no import we need to build from scratch everytime etc.
- enabling the Copilot to work on the graph - we have to add/edit/remove/drag so that the Copilot can use the same tools

**2. Copilot** 

When building the Copilot I wanted it to supercharge the user's work by allowing it to automate all actions a user can do. For instance, a user can simulate a single call at a time but the Copilot can simulate many with different scenarios and report back. I think particularly this mechanism for self-testing and identifying issues via simulated calls is one of its main strengths.

Of course, when building it we need to consider how to do so safely to avoid issues like hallucination. Some of the steps I took to enforce the Copilot runs correctly are:
- When Copilot makes changes to the graph, they are validated in code same as when a user does; if there is an error, it is fed back to the Copilot to fix.
- Actions that Copilot can take are typed tool calls, e.g. add_node, set_start_node etc. From my understanding, this is a standard practice to enforce agents behave correctly.
- Copilot always gets the current agent, it doesn't need to work from memory. It runs only 10 steps at a time, so it doesn't get stuck in a loop.
- Copilot gets detailed guidelines for each of the usecases it supports, e.g. build from a file, analyse a call etc. Most importantly, it is instructed to ensure the agent never makes up information that does not exist. When reviewing, invention is ranked as the worst offence.
- Analysis mode never edits. Diagnosis and fixing are deliberately separate.
- Human in the loop  - we stay in control via review mode by default. The tradeoff is safety vs speed.
- Prompt injection is guarded by an attachment tag.


**3. Testing** 

Even though this is a small MVP, I built it with testing in mind. I think this is especially important, when the project is mostly vibe coded. This ensures that as we add new things, we have confidence everything still works. Some of the tests I added:
- I asked Claude to add unit tests for each FE/BE change, and create a CI that will run them for each PR. PR is only mergable if tests pass. This allowed me to iterate fast without worrying too much.
- I added Playwright E2E test which run scenarios directly on the GUI. These give more confidence. (Also run in CI.)
- I added an evaluation suite for our Copilot. It runs a set of scenarios that the Copilot should be able to do. There is code checks on the results, as well as another reviewer agent judging the work. So it's a 2-step test process, ensuring we catch more things out. This suite is intended to be run when making changes to the Copilot to validate it.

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

## 5. Future improvements

- **Save agents in BE** Needed in production. I imagine we'd have a registry of agents that we can load locally. This requires a store and an API to send changes to the BE. An agent would then need to be versioned. We need to handle the situation where multiple people are trying to edit the same agent.
- **Coworking with teammates** We could consider making the Editor collaborative and allowing multiple people to work on it, similar to Google Docs. Another idea would be adding tabs to the workplace, so multiple agents can be worked on in parallel.
- **Anonymisation** When importing calls from production, we need to consider they hold sensitive healthcare data. There is likely regulations we need to abide by.
- **Automatic detection of issues across calls.** The bottleneck the brief singles out, and the biggest thing not built. Single-call analysis is its core and is built. We can add the ability to attach multiple calls. Further to that, section 6 explains a production flow for this.
- **Replay of a recorded call.** It would be nice to use the simulate function to replay a call that went wrong. Of course, this is not possible as there is no guarantee the agent would use the exact same words. However, we could design something that runs the simulation many times and tries to keep the scenario as close as possible.
- **Customer guidelines in other formats.** Currently text and markdown only. Extracting text from PDF and Word could be nice to add.
- **Enable speech-to-text in the chat** We'd be able to speak to the Copilot directly.


## 6. Main limitation

The editor doesn't really help with the loop of identifying issues in production. It is the place where a fix gets made, not the place to monitor production calls. Here is how I imagine this flow would work:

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
