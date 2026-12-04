BEGIN;

UPDATE legal_documents
SET active = FALSE
WHERE document_type IN ('terms', 'privacy')
  AND version <> '2026-12-lgpd-v3';

INSERT INTO legal_documents (document_type, version, title, content_hash, effective_at, active)
VALUES
    ('terms', '2026-12-lgpd-v3', 'Termos de Uso Your Life', 'terms-2026-12-lgpd-v3', '2026-12-04T00:00:00Z', TRUE),
    ('privacy', '2026-12-lgpd-v3', 'Aviso de Privacidade e LGPD Your Life', 'privacy-2026-12-lgpd-v3', '2026-12-04T00:00:00Z', TRUE)
ON CONFLICT (document_type, version) DO UPDATE SET active = TRUE;

COMMIT;
