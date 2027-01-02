from unittest import mock


async def agent_token(name: str, token: str, rights=("read", "propose")) -> None:
    """A principal made as `ken token add` makes it, with a token the test picks (Ken keeps its sha256 only)."""
    from ken import principals
    with mock.patch.object(principals.secrets, "token_urlsafe", return_value=token):
        await principals.add(name, list(rights))
