# Server

TypeScript on Node.js, with a PostgreSQL database and its PostGIS add-on for distance searches.

## Try it

Start it with `docker compose up --build` in the main folder, then in a second terminal:

```sh
# 1. Ask for a sign-in code. It appears in the first terminal, in the server's log.
curl -X POST localhost:3000/auth/request-code -H 'content-type: application/json' -d '{"phone":"+15550101234"}'

# 2. Swap the code for a token. The first time, this also creates the account.
curl -X POST localhost:3000/auth/verify -H 'content-type: application/json' -d '{"phone":"+15550101234","code":"PUT-CODE-HERE"}'

# 3. Keep the token for the next steps, and add your name.
TOKEN=PUT-TOKEN-HERE
curl -X PATCH localhost:3000/me -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"displayName":"Sam"}'

# 4. Post a lost item.
curl -X POST localhost:3000/posts -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{
  "kind":"lost", "itemType":"bag", "title":"Blue backpack", "description":"Has a red zip",
  "happenedOn":"2026-12-30", "location":{"latitude":40.7128,"longitude":-74.006}}'

# 5. See posts within 1 km.
curl "localhost:3000/posts?latitude=40.7128&longitude=-74.006&radiusMetres=1000" -H "authorization: Bearer $TOKEN"
```

To add a school or office, so that people with its email addresses can sign up:

```sh
docker compose exec server node dist/scripts/add-group.js --name "My School" --kind school --domain school.edu
```

Repeat `--domain` if it uses several, such as `student.school.edu`.

## What it can do

| Request | What it does |
| --- | --- |
| `GET /health` | Says whether the server and database are running |
| `POST /auth/request-code` | Makes a sign-in code for an `email` or `phone` |
| `POST /auth/verify` | Swaps the code for a token, creating the account the first time |
| `POST /auth/sign-out` | Ends this sign-in |
| `GET /me`, `PATCH /me` | Shows your profile, or changes your `displayName` |
| `POST /posts` | Creates a lost or found post |
| `GET /posts` | Lists posts, newest first. Filters: `kind`, `itemType`, `latitude`, `longitude`, `radiusMetres`. For the next page, send `before` with the last `nextBefore`. |
| `GET /posts/:id` | Shows one post |

Everything except `/health`, `request-code` and `verify` needs the header `authorization: Bearer <token>`.

## Rules already in place

- There are no passwords. People prove they own a school or work email, or a phone number, with a code.
- An email account sees only its own school's or office's posts. A phone account sees only community posts, by distance.
- Other people see a rough area of about 280 metres, never the exact spot.
- An anonymous poster's name is never sent to other people.
- In communities, the address or contact for a found item stays hidden from others. Sharing it after an accepted claim comes with claims.

## Not built yet

Sending codes by email and text, photos and automatic blurring, claims, chat, matching and alerts, reports, bans, group admins, one account in both a school and a community, and removing old posts.

## Working on the code

You need Node.js 22.12 or newer. In this folder:

```sh
docker compose up -d database   # only the database
cp .env.example .env
npm install
npm run dev                     # restarts when you change a file
npm test                        # uses its own temporary database
```

Database changes go in a new numbered file in `migrations/`. They run by themselves when the server starts. Never edit one that has already run.
