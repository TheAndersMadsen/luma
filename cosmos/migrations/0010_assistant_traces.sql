-- cosmos:statement
-- INFERRED Luma extension: how the assistant reached one Ai Mic answer, kept
-- so the wearer can review it beside that answer in My Data, and written only
-- while their `traces` privacy setting is on (`assistant::trace`).
--
-- Keyed by the stock run id (`humaneinternal.system.intent.Run.getRunId`, the
-- identifier of the run's first turn), which `RespondNotableEvent` records as
-- the history entry's `run_id`. `event_identifier` is NULL until that entry is
-- ingested: a row no entry claims is dropped by the wearer's next save past
-- its window, and a claimed row is deleted with its event.
CREATE TABLE IF NOT EXISTS cosmos_assistant_trace (
    principal TEXT NOT NULL,
    run_id TEXT NOT NULL,
    event_identifier TEXT,
    recorded_seconds BIGINT NOT NULL,
    recorded_nanos INTEGER NOT NULL,
    trace TEXT NOT NULL,
    PRIMARY KEY (principal, run_id)
);

-- cosmos:statement
-- The read a My Data page does (its events' identifiers) and the delete Forget
-- does. Partial: an unclaimed row is only ever found by its primary key.
CREATE INDEX IF NOT EXISTS cosmos_assistant_trace_event
    ON cosmos_assistant_trace (principal, event_identifier)
    WHERE event_identifier IS NOT NULL;
