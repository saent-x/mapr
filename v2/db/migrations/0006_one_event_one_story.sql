-- One event is one story, and the database only keeps what something reads.
--
-- * Clustering compares an article with the average member of an event, from an in-memory index of
--   the active events, so the vectors and MinHash signatures stored per article had no reader left:
--   dropping them removes ~1.4 GB and most of the disk writes (every joined article used to touch a
--   2.4 GB HNSW index; the partial index below only holds events people can see).
-- * Events nobody will see (judged irrelevant, or never judged) no longer stay 30 days.
-- Idempotent.

-- Articles: exact-URL dedup, and 72 h of text for the summary writer.
DROP TABLE IF EXISTS article_bands;
DROP INDEX IF EXISTS articles_embedding;
ALTER TABLE articles DROP COLUMN IF EXISTS embedding;
ALTER TABLE articles DROP COLUMN IF EXISTS minhash;
-- SET NULL put the articles of an expired event back in the clustering queue, which then created the
-- same expired event again, every hour, for 72 h.
ALTER TABLE articles DROP CONSTRAINT IF EXISTS articles_event_id_fkey;
ALTER TABLE articles ADD CONSTRAINT articles_event_id_fkey FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS articles_pending ON articles (id) WHERE event_id IS NULL;

-- Items without a date cannot be told from old news once their article row expires at 7 days, so an
-- unchanged feed page would come back as "new" every week. Remembered for a year after a feed last listed them.
CREATE TABLE IF NOT EXISTS undated_seen (
  url_hash bigint PRIMARY KEY,
  seen_on  date NOT NULL DEFAULT current_date
);

DO $$
BEGIN
  IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
      WHERE attrelid = 'events'::regclass AND attname = 'centroid') LIKE 'vector%' THEN
    DROP INDEX IF EXISTS events_centroid;
    -- What the new retention below would delete within the hour: gone first, the rewrite is far shorter.
    DELETE FROM events WHERE NOT pinned AND (
      (relevant IS FALSE AND last_seen < now() - interval '14 days')
      OR (relevant IS NULL AND last_seen < now() - interval '4 days'));
    ALTER TABLE events ALTER COLUMN centroid TYPE halfvec(1024) USING centroid::halfvec(1024);
  END IF;
END $$;

ALTER TABLE events
  -- Average member = centroid * cohesion; similarity to it is the mean similarity to every member.
  ADD COLUMN IF NOT EXISTS cohesion real,
  ADD COLUMN IF NOT EXISTS vec_weight real,
  -- Learned guess that triage will call the event relevant; orders the queue, never decides.
  ADD COLUMN IF NOT EXISTS p_relevant real,
  -- The outlets' own headline, once `title` holds the English one written by jobs/write.ts.
  ADD COLUMN IF NOT EXISTS title_original text,
  ADD COLUMN IF NOT EXISTS written_at timestamptz,
  -- Distinct-source count at the last run of each step: it runs again when the event has doubled.
  ADD COLUMN IF NOT EXISTS triaged_sources int,
  ADD COLUMN IF NOT EXISTS written_sources int,
  -- Set when clustering found that two events were one story: the reports moved there.
  ADD COLUMN IF NOT EXISTS merged_into bigint REFERENCES events(id) ON DELETE CASCADE;
-- Events judged before this file: as many as reported them then, so that only growth has them judged again.
UPDATE events SET triaged_sources = source_count WHERE triaged_at IS NOT NULL AND triaged_sources IS NULL;
CREATE INDEX IF NOT EXISTS events_merged ON events (merged_into) WHERE merged_into IS NOT NULL;

CREATE INDEX IF NOT EXISTS events_visible_centroid ON events USING hnsw (centroid halfvec_cosine_ops) WHERE relevant;
CREATE INDEX IF NOT EXISTS events_visible_last_seen ON events (last_seen DESC) WHERE relevant;
DROP INDEX IF EXISTS events_bm25;
CREATE INDEX events_bm25 ON events USING bm25 (id, title, title_original, summary, place) WHERE relevant;
DROP INDEX IF EXISTS events_untriaged;
DROP INDEX IF EXISTS events_ungeocoded;

-- Who published a report: the feed's name, or the site behind a Google News or GDELT item. Reports
-- are shown and counted by it, so two feeds of one outlet are one source.
ALTER TABLE event_sources ADD COLUMN IF NOT EXISTS outlet text;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS outlet text;
CREATE TEMP TABLE outlet_names ON COMMIT DROP AS
  SELECT id, CASE WHEN name LIKE 'The Guardian%' THEN 'The Guardian'
                  ELSE regexp_replace(regexp_replace(name, '^[^—]+ — ', ''), '\s*\([^)]*\)$', '') END AS name
  FROM sources;
UPDATE event_sources es SET outlet = o.name FROM outlet_names o WHERE o.id = es.source_id AND es.outlet IS NULL;
UPDATE articles a SET outlet = o.name FROM outlet_names o WHERE o.id = a.source_id AND a.outlet IS NULL;
ALTER TABLE event_sources ALTER COLUMN outlet SET NOT NULL;
ALTER TABLE articles ALTER COLUMN outlet SET NOT NULL;

-- Polling follows each feed's own pace, and remembers which request headers it accepts.
ALTER TABLE source_polls
  ADD COLUMN IF NOT EXISTS interval_min real,
  ADD COLUMN IF NOT EXISTS next_poll_at timestamptz,
  ADD COLUMN IF NOT EXISTS plain_headers boolean NOT NULL DEFAULT false;

-- Small learned models, one row each (triage/prior.ts).
CREATE TABLE IF NOT EXISTS models (
  name       text PRIMARY KEY,
  trained_at timestamptz NOT NULL DEFAULT now(),
  weights    real[] NOT NULL,
  metrics    jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Watches live with the accounts in D1; the Worker matches them through /v1/search.
DROP TABLE IF EXISTS matches;
DROP TABLE IF EXISTS watches;

-- Neurons are counted by MAPR alone; the account-wide figure never had a writer.
ALTER TABLE ai_usage
  DROP COLUMN IF EXISTS account_neurons,
  DROP COLUMN IF EXISTS account_read_at,
  DROP COLUMN IF EXISTS mapr_neurons_at_read;

-- Job keys and priorities changed; the ingestor refills the queue from the events at start (jobs/refill.ts).
DELETE FROM jobs;
-- Queued again while it runs: it has to run once more, since it may have read the event before the change.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS again boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION mapr_retention() RETURNS void LANGUAGE sql AS $$
  UPDATE articles SET body_text = NULL WHERE body_text IS NOT NULL AND fetched_at < now() - interval '72 hours';
  DELETE FROM articles WHERE fetched_at < now() - interval '7 days';
  DELETE FROM undated_seen WHERE seen_on < current_date - 365;
  -- What people can see: 30 days. Irrelevant verdicts: 14 days, to learn from. Never judged: 4 days.
  DELETE FROM events WHERE NOT pinned AND (
    last_seen < now() - interval '30 days'
    OR (relevant IS FALSE AND last_seen < now() - interval '14 days')
    OR (relevant IS NULL AND last_seen < now() - interval '4 days'));
  DELETE FROM jobs WHERE attempts >= 8 AND run_after < now() - interval '14 days';
  DELETE FROM ai_usage WHERE day < current_date - 90;
$$;
