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

Repeat `--domain` if it uses several, such as `student.school.edu`. To make someone its admin, once they have signed up:

```sh
docker compose exec server node dist/scripts/set-admin.js --email person@school.edu
```

## What it can do

| Request | What it does |
| --- | --- |
| `GET /health` | Says whether the server and database are running |
| `POST /auth/request-code` | Makes a sign-in code for an `email` or `phone` |
| `POST /auth/verify` | Swaps the code for a token, creating the account the first time |
| `POST /auth/sign-out` | Ends this sign-in |
| `GET /me`, `PATCH /me` | Shows your profile, false claims and any ban, or changes your `displayName` |
| `POST /posts` | Creates a lost or found post |
| `GET /posts` | Lists posts, newest first. Filters: `kind`, `itemType`, `latitude`, `longitude`, `radiusMetres`, and `mine=true` for your own posts. For the next page, send `before` with the last `nextBefore`. |
| `GET /posts/:id` | Shows one post |
| `POST /posts/:id/claims` | Answers a post: "that's mine" on a found item, or "I found it" on a lost one. `details` holds the proof. |
| `GET /claims`, `GET /claims/:id` | Shows claims you made and claims on your posts. Filter: `postId`. |
| `POST /claims/:id/accept` | The poster says yes |
| `POST /claims/:id/reject` | The poster says no, with a `reason`: `honest_mistake` or `scam` |
| `POST /claims/:id/cancel` | Withdraws a claim, or calls off an accepted one so the item can be claimed again |
| `GET` and `POST /claims/:id/messages` | The chat, open once a claim is accepted. Send `after` to get only newer messages. |
| `PUT /claims/:id/share-phone` | Agrees to share your number, or stops, with `share` |
| `POST /claims/:id/confirm-return` | Confirms the handover. When both people have, the post is marked returned. |
| `PUT /claims/:id/thank-you` | The owner leaves a `note` |
| `POST /photos` | Uploads a picture (JPEG, PNG or WebP, up to 10 MB) as a draft, and gives its `id` |
| `POST /photos/:id/preview` | Shows the blurred result before posting, for an `itemType` and the choices below |
| `GET /posts/:id/photo` | The post's picture, for people who can see the post |
| `GET /posts/:id/matches` | Lists possible matches for your own post, best first |
| `GET /notifications`, `POST /notifications/read` | Lists new found items that fit your lost post or an alert, and marks them read `upTo` an id |
| `GET /alerts`, `POST /alerts`, `DELETE /alerts/:id` | Your alerts, such as "blue bags found near here". `near` takes a place and `radiusMetres`. |
| `POST /posts/:id/reports` | Reports a fake post, with a `reason` |

For the admin of a school or office:

| Request | What it does |
| --- | --- |
| `GET /admin/reports` | Lists reported posts and the reasons |
| `POST /admin/posts/:id/remove` or `/dismiss-reports` | Removes a post, or clears its reports |
| `GET /admin/group`, `PATCH /admin/group` | Shows or changes the group's settings: `bansEnabled` (schools only), `archiveAfterDays`, `keepPhotosDays` and `keepPostsDays` |
| `GET /admin/false-claims`, `DELETE /admin/false-claims/:id` | Lists the school's false claims, or undoes one. Its ban goes, and later ones move down a step. |

Everything except `/health`, `request-code` and `verify` needs the header `authorization: Bearer <token>`.

### Photos

Upload the picture first, then create the post with `"photo": {"id": "..."}`. These choices go inside `photo`, or in the preview:

- `softBlur`: slightly blurs an ordinary item.
- `nameOnCard`: the owner's name on an ID card, so the server can find it and leave it readable.
- `clearAreas`: the parts of an ID card to leave clear, as fractions of the picture. The preview returns the ones it found, and the app can send them back moved or resized.

## Rules already in place

- There are no passwords. People prove they own a school or work email, or a phone number, with a code.
- An email account sees only its own school's or office's posts. A phone account sees only community posts, by distance.
- Other people see a rough area of about 280 metres, never the exact spot.
- On an ID card, only the owner's name and face stay clear. Everything else is blurred, and so are the name and face when the server can't find them. Numbers it can read stay blurred even if the poster marks them as clear.
- Other documents are blurred completely. Ordinary items are clear, or slightly blurred if the poster likes.
- Blurring happens on this server, with no outside service. The unblurred original is deleted once the post is made, and hidden data such as the GPS position is removed on upload.
- The server relies on the item type the poster picks. It can't yet tell that a photo posted as "other" shows an ID card.
- A lost and a found post can match when they have the same item type, sit in the same school, office or area (within 5 km), and the item was found no earlier than the day before it was lost. Matches with a fitting colour come first, then the nearest. Only a fitting colour sends a notification.
- An anonymous poster's name is never sent to other people, except the admin of their school or office.
- In communities, a reported post shows a warning, and is hidden once three different people report it. In schools and offices, reports go to the admin.
- Once a claim is accepted, that person sees the exact spot and, in communities, the address or contact for the item. Nobody else does.
- When rejecting a claim, the poster says whether it was an honest mistake or a scam. A mistake has no effect. A scam counts as a false claim: first a warning, then bans of 15 days, 1 month, 2 months and 3 months. They are forgotten after two years. The steps and the two years are at the top of `src/bans.ts`.
- Communities and schools use those steps. A school's admin can turn them off, which also pauses bans already given. Offices never use them.
- A ban stops new posts and claims. The person can still read, and finish a return already agreed.
- When an item goes back to someone, other waiting claims close without counting as false.

## How long things are kept

The server cleans up when it starts and then every hour. What it deletes can't be brought back.

| What | Limit |
| --- | --- |
| Unclaimed posts | Archived after 30 days. Only the author still lists them, and nobody can make a new claim. Claims made before that can still be accepted. |
| Photos | Deleted 30 days after posting |
| Posts, with their claims, chat, reports and notifications | Deleted one year after posting |
| False claims | Forgotten after two years, or when a ban they led to ends, if that is later |
| Photo drafts that were never posted | Deleted after a day |

The first three are counted from the day of the post, and a school's or office's admin can change them for their group. A shorter limit also applies to what is already there, from the next clean-up. The limits for communities are at the top of `src/clean-up.ts`.

## Not built yet

Sending codes by email and text, push notifications on the phone (the app can already read them from `/notifications`), and one account in both a school and a community.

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
