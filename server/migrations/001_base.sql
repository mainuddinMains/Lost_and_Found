CREATE EXTENSION IF NOT EXISTS postgis;

-- A school or office with its own private space. Communities have no row here:
-- they are open areas searched by distance.
CREATE TABLE groups (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('school', 'office')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One group can own several domains, such as uni.edu and student.uni.edu.
CREATE TABLE group_domains (
  domain   text PRIMARY KEY CHECK (domain = lower(domain)),
  group_id bigint NOT NULL REFERENCES groups (id) ON DELETE CASCADE
);

-- Email and phone are only ever stored after the person proved they own them.
CREATE TABLE users (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  display_name text,
  email        text UNIQUE,
  phone        text UNIQUE,
  group_id     bigint REFERENCES groups (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR phone IS NOT NULL),
  CHECK ((email IS NULL) = (group_id IS NULL))
);

-- One-time codes sent by email or text. Only a hash of the code is kept.
CREATE TABLE sign_in_codes (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact    text NOT NULL,
  code_hash  bytea NOT NULL,
  attempts   int NOT NULL DEFAULT 0,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sign_in_codes_contact ON sign_in_codes (contact, created_at DESC);

-- Signed-in devices. Only a hash of the token is kept.
CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY,
  user_id    bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE TABLE posts (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  author_id       bigint NOT NULL REFERENCES users (id),
  group_id        bigint REFERENCES groups (id), -- NULL means a community post
  kind            text NOT NULL CHECK (kind IN ('lost', 'found')),
  item_type       text NOT NULL,
  title           text NOT NULL,
  description     text NOT NULL,
  colour          text,
  happened_on     date NOT NULL,
  anonymous       boolean NOT NULL DEFAULT false,

  -- exact_location is private to the author. Everyone else only ever sees, and
  -- searches by, rough_location.
  exact_location  geography(Point, 4326),
  rough_location  geography(Point, 4326),

  -- Found items only: where the item is now, and the address, desk or contact.
  held_at         text CHECK (held_at IN ('drop_off_point', 'finder', 'place', 'person')),
  holding_details text,

  created_at      timestamptz NOT NULL DEFAULT now(),

  CHECK ((kind = 'found') = (held_at IS NOT NULL)),
  CHECK (group_id IS NOT NULL OR exact_location IS NOT NULL),
  CHECK ((exact_location IS NULL) = (rough_location IS NULL))
);
CREATE INDEX posts_group ON posts (group_id, id DESC);
CREATE INDEX posts_rough_location ON posts USING gist (rough_location);
