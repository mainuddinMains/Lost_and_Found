-- Offices don't use the ban steps. Schools do, and each school can turn them off.
ALTER TABLE groups ADD COLUMN bans_enabled boolean NOT NULL DEFAULT true;
UPDATE groups SET bans_enabled = false WHERE kind = 'office';
ALTER TABLE groups ADD CHECK (kind = 'school' OR NOT bans_enabled);

ALTER TABLE posts ADD COLUMN status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'returned'));

-- Someone answering a post: "that's mine" on a found item, or "I found it" on a lost one.
CREATE TABLE claims (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  post_id               bigint NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  claimant_id           bigint NOT NULL REFERENCES users (id),
  details               text NOT NULL,
  -- closed: the item went back to someone else, so nobody judged this claim.
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled', 'returned', 'closed')),
  author_confirmed      boolean NOT NULL DEFAULT false,
  claimant_confirmed    boolean NOT NULL DEFAULT false,
  author_shares_phone   boolean NOT NULL DEFAULT false,
  claimant_shares_phone boolean NOT NULL DEFAULT false,
  thank_you             text,
  created_at            timestamptz NOT NULL DEFAULT now()
);
-- One try per person per post, unless they withdrew. One accepted claim per post.
CREATE UNIQUE INDEX claims_one_try ON claims (post_id, claimant_id) WHERE status <> 'cancelled';
CREATE UNIQUE INDEX claims_one_accepted ON claims (post_id) WHERE status IN ('accepted', 'returned');
CREATE INDEX claims_claimant ON claims (claimant_id, id DESC);
CREATE INDEX posts_author ON posts (author_id, id DESC);

CREATE TABLE messages (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  claim_id   bigint NOT NULL REFERENCES claims (id) ON DELETE CASCADE,
  sender_id  bigint NOT NULL REFERENCES users (id),
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_claim ON messages (claim_id, id);

-- banned_until is NULL for a warning. Rows outlive the claim they came from.
CREATE TABLE false_claims (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  claim_id     bigint UNIQUE REFERENCES claims (id) ON DELETE SET NULL,
  banned_until timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX false_claims_user ON false_claims (user_id, created_at);
