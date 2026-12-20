-- cosmos:statement
-- Point lookups and updates on `cosmos_memory` accept either the capture's UUID
-- or its decimal `numeric_id`. Branching on numeric IDs lets Postgres use this
-- partial index instead of casting every row's `numeric_id::text` in a scan.
CREATE INDEX IF NOT EXISTS cosmos_memory_numeric_id
    ON cosmos_memory (principal, numeric_id)
    WHERE deleted_seconds IS NULL;
