CREATE TABLE personal_access_tokens (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id     UUID NOT NULL,
    name          VARCHAR(100) NOT NULL,
    token_hash    VARCHAR(255) NOT NULL UNIQUE,
    scopes        VARCHAR(200) NOT NULL,
    expires_at    TIMESTAMPTZ NOT NULL,
    revoked_at    TIMESTAMPTZ,
    last_used_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);