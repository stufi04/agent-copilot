"""Simulated calls: the /api/simulate endpoint (with a fake call), and one real call (opt-in)."""

import asyncio
import json
import os
from pathlib import Path

import pytest
from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.testclient import TestClient

import simulator
from simulator import Event
from simulator.router import get_simulator

BACKEND = Path(__file__).resolve().parents[1]
AGENT = json.loads((BACKEND / "branching_flow.json").read_text())


def make_client(run):
    app = FastAPI()
    app.include_router(simulator.router)
    app.dependency_overrides[get_simulator] = lambda: run
    return TestClient(app)


def lines(response):
    return [json.loads(line) for line in response.text.splitlines()]


def test_streams_the_call_as_ndjson():
    seen = []

    async def run(agent, scenario):
        seen.append((agent["name"], scenario))
        yield Event("node", node="greeting")
        yield Event("agent", text="Hi, book, reschedule or cancel?")
        yield Event("caller", text="Cancel, please.")
        yield Event("edge", node="confirm_cancellation", function="cancel_appointment", args={"date": "Monday"})
        yield Event("node", node="confirm_cancellation")
        yield Event("end", reason="agent_ended")

    response = make_client(run).post("/api/simulate", json={"agent": AGENT, "scenario": "Wants to cancel."})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/x-ndjson")
    assert seen == [(AGENT["name"], "Wants to cancel.")]
    assert lines(response) == [
        {"type": "node", "node": "greeting"},
        {"type": "agent", "text": "Hi, book, reschedule or cancel?"},
        {"type": "caller", "text": "Cancel, please."},
        {"type": "edge", "function": "cancel_appointment", "target": "confirm_cancellation", "args": {"date": "Monday"}},
        {"type": "node", "node": "confirm_cancellation"},
        {"type": "end", "reason": "agent_ended"},
    ]


def test_a_failure_mid_call_is_reported_in_the_stream():
    async def run(agent, scenario):
        yield Event("agent", text="Hello.")
        raise RuntimeError("OpenAI is down")

    response = make_client(run).post("/api/simulate", json={"agent": AGENT, "scenario": "Anything."})
    assert lines(response) == [
        {"type": "agent", "text": "Hello."},
        {"type": "error", "message": "The simulated call failed: OpenAI is down"},
    ]


def test_rejects_an_agent_that_cannot_run_before_starting():
    async def run(agent, scenario):  # pragma: no cover — must not be reached
        yield Event("end", reason="agent_ended")

    broken = {**AGENT, "initial_node": "nowhere"}
    response = make_client(run).post("/api/simulate", json={"agent": broken, "scenario": "Anything."})
    assert response.status_code == 422
    assert "nowhere" in response.json()["detail"]


def test_needs_a_scenario():
    async def run(agent, scenario):  # pragma: no cover
        yield Event("end", reason="agent_ended")

    response = make_client(run).post("/api/simulate", json={"agent": AGENT, "scenario": ""})
    assert response.status_code == 422


def test_says_when_the_openai_key_is_missing(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    app = FastAPI()
    app.include_router(simulator.router)
    response = TestClient(app).post("/api/simulate", json={"agent": AGENT, "scenario": "Anything."})
    assert response.status_code == 503


load_dotenv(BACKEND / ".env")


@pytest.mark.skipif(
    os.environ.get("RUN_LLM_TESTS") != "1" or not os.environ.get("OPENAI_API_KEY"),
    reason="calls OpenAI: set RUN_LLM_TESTS=1 (and OPENAI_API_KEY) to run",
)
def test_a_real_simulated_call_follows_the_graph_to_an_end_node():
    async def run():
        scenario = "You want to cancel your appointment on Monday. When asked to confirm, say yes."
        return [e async for e in simulator.simulate(AGENT, scenario)]

    events = asyncio.run(run())
    path = [e.node for e in events if e.type == "node"]
    taken = [e.function for e in events if e.type == "edge"]
    assert "cancel_appointment" in taken
    assert path[0] == AGENT["initial_node"]
    assert "confirm_cancellation" in path
    assert events[-1] == Event("end", reason="agent_ended")
    assert any(e.type == "caller" for e in events) and any(e.type == "agent" for e in events)
