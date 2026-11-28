#
# POST /api/simulate — run a simulated call and stream it to the editor.
#
#   editor  --POST {agent, scenario}-->  simulate()  (engine.py)
#           <--  NDJSON lines: {"type": "node", "node": ...}
#                              {"type": "edge", "function": ..., "target": ..., "args": {...}}
#                              {"type": "agent", "text": ...} | {"type": "caller", "text": ...}
#                              {"type": "end", "reason": "agent_ended" | "caller_hung_up" | "max_turns"}
#                              {"type": "error", "message": ...}
#
# The editor shows these in its call panel like a voice call's transcript. Closing the
# request (the editor's "Stop") cancels the call.
#

import json
import os
from typing import AsyncIterator, Callable

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from loguru import logger
from pydantic import BaseModel, Field

from agent_builder import AgentBuilder

from .engine import Event, simulate

router = APIRouter(prefix="/api")


class SimulateRequest(BaseModel):
    # The agent JSON, as the editor exports it (and as POST /start takes it).
    agent: dict
    # Who the caller is and what they want, in the user's words.
    scenario: str = Field(min_length=1, max_length=4_000)


Simulator = Callable[[dict, str], AsyncIterator[Event]]


def get_simulator() -> Simulator:
    """The function that runs the call. Tests replace this dependency."""
    if not os.environ.get("OPENAI_API_KEY"):
        raise HTTPException(503, "OPENAI_API_KEY isn't set in backend/.env.")
    return simulate


def _line(event: dict) -> str:
    return json.dumps(event) + "\n"


def _wire(e: Event) -> dict:
    if e.type == "node":
        return {"type": "node", "node": e.node}
    if e.type == "edge":
        return {"type": "edge", "function": e.function, "target": e.node, "args": e.args or {}}
    if e.type == "end":
        return {"type": "end", "reason": e.reason}
    return {"type": e.type, "text": e.text}


@router.post("/simulate")
async def simulate_call(request: SimulateRequest, run: Simulator = Depends(get_simulator)) -> StreamingResponse:
    try:
        AgentBuilder.from_dict(request.agent)  # fail fast, before the stream starts
    except Exception as e:
        raise HTTPException(422, f"This agent can't run: {e}")

    async def events() -> AsyncIterator[str]:
        try:
            async for event in run(request.agent, request.scenario):
                yield _line(_wire(event))
        except Exception as e:  # report it in the call panel rather than cutting off silently
            logger.exception("Simulated call failed")
            yield _line({"type": "error", "message": f"The simulated call failed: {e}"})

    return StreamingResponse(events(), media_type="application/x-ndjson")
