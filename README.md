# Lost and Found

An open source app that helps people in schools, offices and communities get lost items back to their owners.

| Folder | What it holds | State |
| --- | --- | --- |
| [`server/`](server) | Stores the data and applies the rules. The app and the website both talk to it. | Base ready |
| [`mobile/`](mobile) | The phone app (React Native), iPhone first | Not started |
| [`website/`](website) | The website (Next.js) | Not started |

## Try it on your computer

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and open it.
2. In a terminal, in this folder, run `docker compose up --build`.
3. Open <http://localhost:3000/health>. If you see `{"status":"ok"}`, the server and its database are running.

There are no screens yet. [`server/README.md`](server/README.md) shows how to sign up and make a post from the terminal.

[`AGENTS.md`](AGENTS.md) explains the project to AI coding tools: what was built step by step, where the code is, and the rules.

**Not ready for real people yet:** sign-in codes are printed in the server's log instead of being sent by email or text.

