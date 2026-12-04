BEGIN;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS is_bot BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_platform_role_ck;
ALTER TABLE users ADD CONSTRAINT users_platform_role_ck
    CHECK (platform_role IN ('member', 'moderator', 'moderator_bot', 'admin'));

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_account_status_ck;
ALTER TABLE users ADD CONSTRAINT users_account_status_ck
    CHECK (account_status IN ('active', 'suspended', 'banned', 'deleted'));

ALTER TABLE posts
    ADD COLUMN IF NOT EXISTS image_url TEXT,
    ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS moderation_reason TEXT,
    ADD COLUMN IF NOT EXISTS is_automated_moderation BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE comments
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS moderation_reason TEXT,
    ADD COLUMN IF NOT EXISTS is_automated_moderation BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
    CHECK (target_type IN ('user', 'message', 'post', 'comment', 'community', 'call'));

CREATE INDEX IF NOT EXISTS posts_feed_visible_idx
    ON posts (created_at DESC, id DESC) WHERE is_hidden = FALSE;

CREATE INDEX IF NOT EXISTS notifications_user_cleanup_idx
    ON notifications (user_id, is_read, created_at);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id UUID PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS password_reset_tokens_expires_idx
    ON password_reset_tokens (expires_at);

CREATE TABLE IF NOT EXISTS moderation_appeals (
    id UUID PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_type TEXT NOT NULL CHECK (target_type IN ('user', 'message', 'post', 'comment')),
    target_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewing', 'approved', 'rejected')),
    review_note TEXT,
    reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reviewed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS moderation_appeals_status_idx
    ON moderation_appeals (status, created_at ASC);

-- Permite exclusao autonoma da conta preservando integridade historica sem travar em ON DELETE RESTRICT.
ALTER TABLE chat_messages ALTER COLUMN sender_id DROP NOT NULL;
ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_sender_id_fkey;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_sender_id_fkey
    FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE calls ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE calls DROP CONSTRAINT IF EXISTS calls_created_by_fkey;
ALTER TABLE calls ADD CONSTRAINT calls_created_by_fkey
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE moderation_actions ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE moderation_actions DROP CONSTRAINT IF EXISTS moderation_actions_actor_id_fkey;
ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE admin_audit_log ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE admin_audit_log DROP CONSTRAINT IF EXISTS admin_audit_log_actor_id_fkey;
ALTER TABLE admin_audit_log ADD CONSTRAINT admin_audit_log_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE conversation_topics ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE conversation_topics DROP CONSTRAINT IF EXISTS conversation_topics_created_by_fkey;
ALTER TABLE conversation_topics ADD CONSTRAINT conversation_topics_created_by_fkey
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE topic_comments ALTER COLUMN author_id DROP NOT NULL;
ALTER TABLE topic_comments DROP CONSTRAINT IF EXISTS topic_comments_author_id_fkey;
ALTER TABLE topic_comments ADD CONSTRAINT topic_comments_author_id_fkey
    FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE data_subject_requests ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE data_subject_requests DROP CONSTRAINT IF EXISTS data_subject_requests_user_id_fkey;
ALTER TABLE data_subject_requests ADD CONSTRAINT data_subject_requests_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE message_attachments DROP CONSTRAINT IF EXISTS message_attachments_asset_id_fkey;
ALTER TABLE message_attachments ADD CONSTRAINT message_attachments_asset_id_fkey
    FOREIGN KEY (asset_id) REFERENCES media_assets(id) ON DELETE CASCADE;

ALTER TABLE communities ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE communities DROP CONSTRAINT IF EXISTS communities_owner_id_fkey;
ALTER TABLE communities ADD CONSTRAINT communities_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL;

COMMIT;
