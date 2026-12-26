# A tour of Ken

The web app that comes with Ken, on invented data: a small design studio with four agents. Self-host
Ken and open it with `ken-mcp --http`, then http://127.0.0.1:8765. Ken Cloud serves the same app.

## Home

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/ui-home-dark.webp">
  <img src="../.github/assets/ui-home-light.webp" alt="Home. Since you left: one lane for each agent (coder, inbox, scout, writer) and for you, with what each did today. Agents read Ken 7 times. Needs you: a card asks, Update what Ken knows about Harbor clinic app? Now: launch on 12 January. Proposed by the n8n inbox flow: launch moved to 19 January. Buttons: Yes, update and No, keep it. Due this week: a week calendar and four commitments, one of them overdue." width="100%">
</picture>

What your agents changed and read since you left, the cards that wait for you, and what is due. Keys
answer a card: Y yes, N no, S skip, Z undo.

## Ask

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/ui-ask-dark.webp">
  <img src="../.github/assets/ui-ask-light.webp" alt="Ask: the question 'What is still open on the Harbor Clinic app, and who owns each part?' Ken answers: four tasks are open, three are yours and the coder agent owns the TestFlight beta. The agreement for Priya is overdue, and the revised estimate is due today, with a slot at 15:00. Two changes wait for your yes." width="100%">
</picture>

Your own chat with the ledger. Ken answers from what it holds, and tells you what still waits for your
yes.

## Ledger

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/ui-ledger-dark.webp">
  <img src="../.github/assets/ui-ledger-light.webp" alt="The Ledger, Commitments tab, in lanes. Overdue: send Priya the data processing agreement. Today: review Mira's booking screens, send Harbor Clinic the revised estimate at 15:00, renew the Figma team plan (done). This week: ship the booking beta to TestFlight (the coder agent, Fri 11 Dec), get the holiday menu photos from Jonas. Other tabs: Projects, People, Decisions, Rules, Add a kind." width="100%">
</picture>

Commitments, projects, people, decisions and rules, linked. Every change keeps who made it, the card
it went through and its evidence.

## Agents

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/ui-agents-dark.webp">
  <img src="../.github/assets/ui-agents-light.webp" alt="Agents: five active. coder on Claude Code reads all and proposes all; writer on Paperclip reads projects and people; inbox on n8n and scout on Grok are write-only, with no reads; crm proposes people. Each one asks first. Columns: rights and trust, this week, waits for you." width="100%">
</picture>

One row for each agent: where it runs, its rights, and what it did this week.

## Plug in an agent

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/ui-plug-in-dark.webp">
  <img src="../.github/assets/ui-plug-in-light.webp" alt="Plug in an agent: a name, where it runs (Claude Code, Paperclip, Grok Bot, Grok Build, Codex, n8n, any MCP or HTTP client), its rights (read only, read and propose, write-only), then Make the token and the setup text." width="100%">
</picture>

Give it a name, say where it runs and what it may do. Ken makes a token for that agent and shows the
setup text to paste into it.
