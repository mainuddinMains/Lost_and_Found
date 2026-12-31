# Guide for AI coding tools

Read this first. It says what the project is, where everything lives, and how each step was built, so you can open only the files you need. People may find it useful too.

**Keep it current.** Every pull request that adds or changes a feature also updates this file: the step list, the file map and the rules.

## What this is

Lost and Found helps people in schools, offices and communities get lost items back to their owners. It will be a phone app and a website that share one server. It is open source, so others can run their own copy.

| Folder | What it holds | State |
| --- | --- | --- |
| `server/` | The server and database. TypeScript, Node.js, Fastify, PostgreSQL with PostGIS | In progress |
| `mobile/` | The phone app, React Native, iPhone first | Not started, waiting for the design |
| `website/` | The website, Next.js | Not started, waiting for the design |

## What was built, step by step

Each step is one pull request, and each has one database file in `server/migrations/` and, except the first, one main code file.

### 1. Base: sign-up, sign-in and posts (done)

- **What:** people sign in with a one-time code sent to an email (schools and offices) or a phone number (communities). They create, list and read posts.
- **How:** codes and session tokens are stored only as hashes. A post keeps an exact location, which is private, and a rough one, which others see and search by.
- **Where:** `001_base.sql`, `src/auth.ts`, `src/posts.ts`, `src/code-sender.ts`, `scripts/add-group.ts`. Tests: `test/server.test.ts`.

### 2. Claims, chat, returns and bans (done)

- **What:** someone answers a post, the poster accepts or rejects, the two chat, and both confirm the handover. Scams lead to bans.
- **How:** a claim moves through `pending`, `accepted`, `rejected`, `cancelled`, `returned` and `closed`. Every change locks the post's row first, so two claims can't both be accepted.
- **Where:** `002_claims.sql`, `src/claims.ts`, `src/bans.ts`. Tests: `test/claims.test.ts`.

### 3. Fake-post reports and group admins (done)

- **What:** people report fake posts. In communities, three reports hide a post. In schools and offices, an admin decides.
- **How:** hiding sets `posts.hidden_at`; nothing is deleted. Undoing a false claim works out the person's later bans again.
- **Where:** `003_reports_and_admins.sql`, `src/reports.ts`, `scripts/set-admin.ts`. Tests: `test/reports.test.ts`.

### 4. Matching, alerts and notifications (done)

- **What:** lost posts show similar found items, and people are told when a new one fits their post or an alert.
- **How:** the matching rules are SQL shared by the suggestions and the notifications. Notifications are written in the same transaction as the new post.
- **Where:** `004_matching.sql`, `src/matching.ts`, and `GET /posts/:id/matches` in `src/posts.ts`. Tests: `test/matching.test.ts`.

### 5. Photos with automatic blur (done)

- **What:** a post can have one photo. ID cards show only the owner's name and face, and other documents are fully blurred.
- **How:** the photo is uploaded as a draft, previewed, then attached when the post is made. ID cards and documents are hidden first, by shrinking the picture to 24 pixels, and only the safe parts are put back. If the name or face isn't found, it stays hidden. The original is deleted once posted. Text is read with Tesseract, and faces are found with a small built-in model.
- **Where:** `005_photos.sql`, `src/photos.ts` (files, uploads), `src/photo-blur.ts` (the blur rules), `src/text-finder.ts`, `src/face-finder.ts`, `models/`. Tests: `test/photos.test.ts`, with a drawing of a made-up card in `test/fixtures/`.

### 6. Clean-up of old data (done)

- **What:** unclaimed posts are archived after 30 days, photos deleted after 30 days, and posts with their chats deleted after one year. A school's or office's admin can change these limits. False claims are forgotten after two years. Turning a school's bans off also pauses bans already given.
- **How:** `cleanUp` runs at start-up and every hour. Archiving sets `posts.status` to `archived`. Deleting a post removes its claims, chat, reports and notifications through the database's `ON DELETE CASCADE`; photo files are removed first, by code. A new table that points to posts must cascade too.
- **Where:** `006_clean_up.sql`, `src/clean-up.ts`, `forgetOldFalseClaims` in `src/bans.ts`, `/admin/group` in `src/reports.ts`, started in `src/main.ts`. Tests: `test/clean-up.test.ts`.

### Next

Not planned in detail yet: sending codes by email and text, push notifications, linking one account to both a school and a community, then the app and the website.

## Where to look

All paths are inside `server/`.

| To change | Open |
| --- | --- |
| Sign-in, sessions, profile | `src/auth.ts` |
| Creating, listing or showing posts, and who sees which field | `src/posts.ts` (`present` decides the fields) |
| Claims, chat, phone sharing, handover, thank-you note | `src/claims.ts` |
| Ban steps, and how long false claims count | `src/bans.ts` (constants at the top) |
| Reports and everything under `/admin` | `src/reports.ts` |
| Uploading, storing and showing photos | `src/photos.ts` |
| What gets blurred on a photo | `src/photo-blur.ts` |
| How long things are kept, archiving | `src/clean-up.ts` (community limits at the top) |
| What counts as a match, alerts, notifications | `src/matching.ts` |
| Input checks shared by several files, such as item types | `src/input.ts` |
| Turning errors into replies, rate limits, adding routes | `src/app.ts` |
| Start-up and settings | `src/main.ts`, `src/config.ts` |
| Database connection, transactions, running migrations | `src/db.ts` |
| Test set-up | `test/helpers.ts` |

`server/README.md` lists every request the server answers and how to try them.

## Run and test

```sh
docker compose up -d database     # in the main folder: only the database
cd server
npm install
npm run typecheck
npm test                          # makes and drops its own database
npx vitest run test/claims.test.ts   # one file
```

`docker compose up --build` in the main folder runs everything. GitHub runs the type check and all tests on every push.

## Rules of the product

Mains, the owner, decided these. Ask before changing one.

- **Separate spaces.** A school or office sees only its own posts. Communities are open areas, searched by distance. Every query on posts must check the group. `group_id` is NULL for communities, so compare with `IS NOT DISTINCT FROM`.
- **Private by default.** Other people never get the exact location, or the name on an anonymous post. In communities they also don't get the address or contact for an item until their claim is accepted. A school's or office's admin can see who made an anonymous post.
- **Honest mistakes are fine.** Only a rejection marked `scam` counts as a false claim. The steps are a warning, 15 days, 1 month, 2 months, then 3 months. No ban is permanent. They are forgotten after two years.
- **Offices never ban.** Schools do unless their admin turns it off. Communities always do.
- **ID cards and documents must be blurred automatically** on the server, even if the poster forgets. Only the owner's name and photo on an ID card stay readable. When unsure, leave it blurred.
- **No money.** No tips and no points, only a thank-you note.
- **No outside backend service** such as Supabase or Firebase. Sending text messages is the one exception.

## How to write code here

- Keep it simple and small. Use plain SQL through `pg`; there is no ORM. Always pass values as `$1` parameters.
- Check every input with a strict `zod` schema. Throw `AppError` for anything the person should read, in plain words.
- When two requests could clash, use a transaction and lock the row, as `claims.ts` does.
- Never edit a migration that is already on `main`. Add the next number.
- Test each rule through real requests, as the existing tests do. Include who must *not* be able to do it.
- Never commit secrets or real people's data or photos, and never log sign-in codes outside development.

## How work is done

- One step at a time, each in its own pull request into `main`. Mains reviews and merges.
- If a step builds on one that isn't merged yet, base its pull request on that step's branch and say so at the top.
- Mains also edits files on GitHub, so fetch before you push.
- The look of the app and website is not decided. Don't build screens until Mains has designed them.
