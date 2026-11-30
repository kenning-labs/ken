"""Message routing: a message goes to the default assistant; a leading `@name` is plain text."""
from ken import db
from ken.agents.base import Advice, Agent, OnMessage, Slice
from ken.contracts import Action, ActionKind
from ken.conversation import bus
from ken.engine import Engine
from ken.util import new_id, now_ms


class _Kip(Agent):
    name = "kip"
    default_assistant = True
    triggers = [OnMessage()]
    slice = Slice()
    seen = None

    async def run(self, ctx):
        type(self).seen = ctx.message
        return Advice("kip")


class _Spy(Agent):
    name = "spy"
    session = "spy"
    triggers = [OnMessage()]
    slice = Slice()
    seen = None

    async def run(self, ctx):
        type(self).seen = ctx.message
        return Advice("spy")


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()


def _msg(text):
    return Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.MESSAGE,
                  channel="cli:local", text=text, anchor=None, at=now_ms())


def _engine():
    _Kip.seen = _Spy.seen = None
    eng = Engine()
    eng.register_agent(_Kip())
    eng.register_agent(_Spy())
    return eng


async def test_an_at_name_is_plain_text_for_the_default_assistant(tmp_path):
    await _setup(tmp_path)
    eng = _engine()
    await eng._route_message(_msg("@spy weather in Oslo"))
    assert _Kip.seen == "@spy weather in Oslo"  # no @handle routing: Kip gets the text as is
    assert _Spy.seen is None


async def test_no_mention_routes_to_the_default_assistant(tmp_path):
    await _setup(tmp_path)
    eng = _engine()
    await eng._route_message(_msg("what's on my plate?"))
    assert _Kip.seen == "what's on my plate?"
    assert _Spy.seen is None

