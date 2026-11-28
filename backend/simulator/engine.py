#
# Simulated calls — the agent talks to an LLM playing the caller, in text.
#
#   caller LLM  --text-->  [user aggregator -> agent LLM -> listen -> assistant aggregator]
#               <--text--          (the same Pipecat Flows graph a voice call runs)
#
# The agent side is the real thing: AgentBuilder's nodes, run by a FlowManager on a
# Pipecat pipeline, only with text going in and out instead of STT/TTS and WebRTC. So a
# simulated call takes the same edges, collects the same fields and ends the same way as
# a voice call, just in seconds. The caller is a plain chat with its own model, playing
# the scenario the user wrote ("new patient, mornings only, turns down the first slot").
#

import asyncio
import os
from dataclasses import dataclass
from typing import AsyncIterator, Optional

from loguru import logger
from openai import AsyncOpenAI
from pipecat.frames.frames import (
    EndFrame,
    Frame,
    FunctionCallResultFrame,
    FunctionCallsStartedFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMMessagesAppendFrame,
    LLMTextFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.openai.llm import OpenAILLMService
from pipecat.workers.runner import WorkerRunner
from pipecat_flows import FlowManager

from agent_builder import AgentBuilder

DEFAULT_CALLER_MODEL = "gpt-4o-mini"

# Most turns a simulated call may take, so a caller and agent can't talk forever.
MAX_TURNS = 30
# How long the agent may take over one turn (every LLM step and transition in it).
TURN_TIMEOUT_SECS = 60.0
# How long the agent must stay quiet, with nothing running, before its turn counts as over.
# A reply that takes an edge is followed by the next node's reply: this bridges the gap.
SETTLE_SECS = 0.4

HANG_UP = "[HANG UP]"

CALLER_PROMPT = """\
You are role-playing a caller on a phone call with an automated voice agent. Stay in \
character as the caller: you are not an assistant, and you never help the agent do its job.

Your scenario:
<scenario>
{scenario}
</scenario>

How to play it:
- Reply with only what you say out loud: one or two short, natural spoken sentences, \
the way people talk on the phone. No stage directions, no quotes, no "Caller:" prefix.
- Follow the scenario. Where it doesn't say, make up plausible details (a name, a date \
of birth, a phone number) and keep them consistent for the whole call.
- Answer what the agent asks. Don't volunteer everything at once unless the scenario says to.
- If the agent says something wrong, confusing or unhelpful, react as a real caller \
would (ask again, correct it, get impatient), but stay in the scenario.
- When the call is over for you (the agent said goodbye, you got what you came for, or \
you've given up), say your last words, then write {hang_up} on its own at the end.\
"""


@dataclass
class Event:
    """One thing that happened in the call, in the order it happened."""

    type: str  # "node" | "edge" | "agent" | "caller" | "end"
    text: str = ""
    # For "node": the node entered; for "edge": the node the edge leads to.
    node: str = ""
    # For "edge": the edge's function name, and the fields it collected from the caller.
    function: str = ""
    args: Optional[dict] = None
    # For "end": "agent_ended" (an end node), "caller_hung_up", or "max_turns".
    reason: str = ""


class _Listen(FrameProcessor):
    """Sits after the agent's LLM: collects what it says and tells when its turn is over."""

    def __init__(self) -> None:
        super().__init__()
        self.text: list[str] = []
        self.replies: asyncio.Queue[str] = asyncio.Queue()
        self.ended = asyncio.Event()
        self.changed = asyncio.Event()  # set on anything that shows the agent is still working
        self.busy = 0  # responses being generated + edge calls not yet finished

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM:
            if isinstance(frame, LLMFullResponseStartFrame):
                self.busy += 1
                self.changed.set()
            elif isinstance(frame, LLMTextFrame):
                self.text.append(frame.text)
            elif isinstance(frame, LLMFullResponseEndFrame):
                self.busy -= 1
                reply = "".join(self.text).strip()
                self.text.clear()
                if reply:
                    await self.replies.put(reply)
                self.changed.set()
            elif isinstance(frame, FunctionCallsStartedFrame):
                self.busy += len(frame.function_calls)
                self.changed.set()
            elif isinstance(frame, FunctionCallResultFrame):
                self.busy -= 1
                self.changed.set()
            elif isinstance(frame, EndFrame):
                self.ended.set()
                self.changed.set()
        await self.push_frame(frame, direction)

    async def turn(self) -> tuple[str, bool]:
        """Wait for the agent to finish its turn: what it said, and whether it ended the call."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + TURN_TIMEOUT_SECS
        while True:
            if self.ended.is_set():
                break
            self.changed.clear()
            spoke = not self.replies.empty()
            try:
                await asyncio.wait_for(self.changed.wait(), SETTLE_SECS)
                if loop.time() > deadline:
                    raise TimeoutError("The agent took too long to reply.")
                continue  # something happened: wait for it to settle again
            except asyncio.TimeoutError:
                if self.busy <= 0 and spoke:
                    break  # quiet, nothing running, and it has said something
                if loop.time() > deadline:
                    raise TimeoutError("The agent took too long to reply.")
        said = []
        while not self.replies.empty():
            said.append(self.replies.get_nowait())
        return " ".join(said), self.ended.is_set()


async def simulate(
    agent: dict,
    scenario: str,
    openai: Optional[AsyncOpenAI] = None,
    caller_model: Optional[str] = None,
) -> AsyncIterator[Event]:
    """Run a call between `agent` (agent JSON) and a caller playing `scenario`."""
    builder = AgentBuilder.from_dict(agent)
    config = builder.config
    openai = openai or AsyncOpenAI(api_key=os.environ["OPENAI_API_KEY"])
    caller_model = caller_model or os.environ.get("SIMULATOR_CALLER_MODEL", DEFAULT_CALLER_MODEL)

    llm = OpenAILLMService(
        api_key=os.environ["OPENAI_API_KEY"], settings=OpenAILLMService.Settings(model=config.model)
    )
    context = LLMContext()
    aggregators = LLMContextAggregatorPair(context)
    listen = _Listen()
    pipeline = Pipeline([aggregators.user(), llm, listen, aggregators.assistant()])
    worker = PipelineWorker(pipeline, params=PipelineParams(), idle_timeout_secs=None)
    flow_manager = FlowManager(llm=llm, context_aggregator=aggregators, worker=worker)

    # Edges taken and nodes entered, in order, reported after the agent's turn.
    moves: asyncio.Queue[Event] = asyncio.Queue()

    async def took(function: str, target: str, args: dict) -> None:
        await moves.put(Event("edge", node=target, function=function, args=args))

    async def entered(name: str) -> None:
        await moves.put(Event("node", node=name))

    builder.on_edge = took
    builder.on_transition = entered

    started = asyncio.Event()

    @worker.event_handler("on_pipeline_started")
    async def on_started(_worker, _frame):
        started.set()

    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)
    running = asyncio.create_task(runner.run())

    def drain_moves() -> list[Event]:
        out = []
        while not moves.empty():
            out.append(moves.get_nowait())
        return out

    caller_history: list[dict] = [
        {"role": "system", "content": CALLER_PROMPT.format(scenario=scenario.strip(), hang_up=HANG_UP)}
    ]
    try:
        await asyncio.wait_for(started.wait(), 10)
        await flow_manager.initialize(builder.build_initial_node())
        yield Event("node", node=config.initial_node)

        for _ in range(MAX_TURNS):
            said, ended = await listen.turn()
            for e in drain_moves():
                yield e
            if said:
                yield Event("agent", text=said)
                caller_history.append({"role": "user", "content": said})
            if ended:
                yield Event("end", reason="agent_ended")
                return

            reply = await openai.chat.completions.create(
                model=caller_model, messages=caller_history, temperature=0.7
            )
            line = (reply.choices[0].message.content or "").strip()
            hung_up = HANG_UP in line
            line = line.replace(HANG_UP, "").strip()
            if line:
                caller_history.append({"role": "assistant", "content": line})
                yield Event("caller", text=line)
            if hung_up:
                yield Event("end", reason="caller_hung_up")
                return
            await worker.queue_frame(
                LLMMessagesAppendFrame(messages=[{"role": "user", "content": line or "..."}], run_llm=True)
            )
        yield Event("end", reason="max_turns")
    finally:
        await runner.cancel()
        try:
            await asyncio.wait_for(running, 5)
        except Exception as e:  # noqa: BLE001 — the call is over either way
            logger.debug(f"Simulated call shut down with: {e!r}")

