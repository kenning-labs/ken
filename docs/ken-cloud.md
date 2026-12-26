# Ken Cloud

Ken Cloud is the same open-source Ken, run for you: your own engine and disk, the same web UI, the
overnight check turned on, and one address for every app. No install, no tunnel, no model key.

**[Start at kenninglabs.com](https://kenninglabs.com/?ref=github).** Sign in with Google. You get a
7-day free trial with no card. After that it is $9.99 a month.

## Self-host or Ken Cloud

| | Self-host | Ken Cloud |
|---|---|---|
| **Price** | free, AGPL-3.0 | 7-day free trial, no card; then $9.99 a month |
| **Where it runs** | your machine: one SQLite file in `~/.ken` | your own engine and disk, in Frankfurt (EU) |
| **Setup** | [the prompt](../README.md#install), or [by hand](install.md) | sign in with Google |
| **Model that checks writes** | yours: OpenAI key, Claude Code login, any OpenAI-compatible API, a local model, or none | included |
| **Connect claude.ai, ChatGPT, a phone** | a tunnel or proxy you run, plus a token | one address, sign in with Google |
| **The overnight check** | off by default (`dreamer.enabled`) | on |
| **Updates** | `git pull` and reinstall | we deploy them |
| **Leaving** | it is one file, and it is yours | ask us for your database file |

## Connect your agents

The address is the same for everyone:

```
https://api.kenninglabs.com/mcp
```

- **Claude** (web, desktop, phone): Settings, then Connectors, then "Add custom connector". Paste the
  address, then sign in with Google and press Allow.
- **ChatGPT:** turn on developer mode, then add a connector with the address and choose OAuth.
- **Claude Code:** `claude mcp add --transport http ken https://api.kenninglabs.com/mcp`, then `/mcp`
  to sign in.
- **An agent that runs on its own** (a Paperclip routine, an n8n flow, a bot): open **Agents** in the
  web UI, press "Plug in an agent", pick where it runs and its rights. Ken makes a token for that
  agent and shows the setup text for it.

Then, in Claude, say **"set up my world"**. Your AI reads what it can already see and proposes your
people and projects. You say yes or no.

## What changes when we host it

- **Where your ledger lives:** a 1 GB disk attached only to your machine, in Frankfurt (EU).
  Accounts share the sign-in and the gateway, not the engine or the database.
- **Who can reach it:** you, the apps and agents you allowed, and us as the operators of the
  machine. We do not read it unless you ask us to debug something.
- **Model calls:** the text of a write goes to DeepSeek and to OpenAI, under our accounts, so it can
  be judged. Ken's chat and its overnight check run on DeepSeek.
- **Payment:** Creem, our reseller, handles it. We never see your card.
- **Leaving:** cancel any time. Ask us for your database file, and run it with `ken` on your own
  machine. A download button in the app is not built yet.

[Privacy](https://kenninglabs.com/privacy) · [Terms](https://kenninglabs.com/terms)
