# Ken Cloud

Ken Cloud is the same open-source Ken, run for you: your own engine and disk, the same web UI, the
overnight check turned on, and one address for every app. No install, no tunnel, no model key.

**[Start at kenninglabs.com](https://kenninglabs.com/?ref=github).** Sign in with Google. You get a
7-day free trial with no card. After that it is $9.99 a month.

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

## The terminal app and the Claude Code hooks

The terminal app (`ken-tui`) shows your cards, today, the next 7 days and what your agents did, and it has a chat
with Ken. The hooks send Ken a short report of each Claude Code session in a project folder. Both run on your own
Mac and talk to your Ken Cloud: they keep no data of their own. Do these steps on each Mac (Apple Silicon):

```
brew install pipx python@3.12 oven-sh/bun/bun
pipx ensurepath
pipx install --python python3.12 'git+https://github.com/kenning-labs/ken.git#subdirectory=engine'
git clone https://github.com/kenning-labs/ken ~/src/ken
cd ~/src/ken/tui && bun install --frozen-lockfile && bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui
```

1. Run `ken-tui` (or a bare `ken`). Your browser opens on Ken Cloud: click **Approve**. The sign-in goes into this
   Mac's Keychain. Do this at the Mac's own screen: the browser must be on the same machine.
2. For each project: `ken hook install <project folder>`, then restart the Claude Code sessions in that folder.
3. After the first report, `~/.ken/hooks/hooks.log` says `via ken-tui`.

`pipx` gives you the `ken` command (the hooks need it); it runs no engine on your Mac. The one-file `ken-tui` also
runs on another Apple Silicon Mac when you copy it to a folder on its PATH. There is no release download yet. Keys,
the sign-in over SSH and `ken-tui call`: [tui/README.md](../tui/README.md). The hooks in detail:
[reference](reference.md).

## What changes when we host it

- **Where your ledger lives:** a 1 GB disk attached only to your machine, in Frankfurt (EU).
  Accounts share the sign-in and the gateway, not the engine or the database.
- **Who can reach it:** you, the apps and agents you allowed, and us as the operators of the
  machine. We do not read it unless you ask us to debug something.
- **Model calls:** the text of a write goes to DeepSeek and to OpenAI, under our accounts, so it can
  be judged. Ken's chat and its overnight check run on DeepSeek.
- **Payment:** Creem, our reseller, handles it. We never see your card.
- **Leaving:** cancel any time. Ask us for your database file, and run it with `ken run` on your own
  machine. A download button in the app is not built yet.

[Privacy](https://kenninglabs.com/privacy) · [Terms](https://kenninglabs.com/terms)
