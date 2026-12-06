-- A held MC draft whose only failed check is unsupported explanation text may
-- receive one explanation-only repair after its single question repair. The
-- reservation is durable for the same reason as rewrite_reserved: a restarted
-- attempt must never repair twice.
ALTER TABLE source_library_staging.generation_attempts_v2
    ADD COLUMN explanation_repair_reserved boolean NOT NULL DEFAULT false,
    ADD COLUMN explanation_repair_reserved_at timestamptz,
    ADD CONSTRAINT generation_attempts_v2_explanation_repair_reserved_at
        CHECK (NOT explanation_repair_reserved OR explanation_repair_reserved_at IS NOT NULL),
    ADD CONSTRAINT generation_attempts_v2_explanation_repair_after_rewrite
        CHECK (NOT explanation_repair_reserved OR rewrite_reserved);
