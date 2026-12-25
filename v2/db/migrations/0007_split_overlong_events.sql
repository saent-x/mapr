-- An event takes in reports for 96 hours after it began (CLUSTER_MAX_AGE_HOURS). Events from before
-- that rule ran for weeks and gathered whole topics, which put them on top of every list. Each keeps
-- the reports of its first 96 hours. The later ones go: those of the last 48 hours back to the
-- clustering queue, which gives them the event they belong to now. Pinned events stay as they are.
-- Idempotent: no event is overlong afterwards.
CREATE TEMP TABLE overlong ON COMMIT DROP AS
  SELECT id, first_seen + interval '96 hours' AS ends FROM events
  WHERE relevant AND NOT pinned AND last_seen > first_seen + interval '96 hours';

CREATE TEMP TABLE late_reports ON COMMIT DROP AS
  SELECT es.event_id, es.url
  FROM overlong o JOIN event_sources es ON es.event_id = o.id LEFT JOIN articles a ON a.url = es.url
  WHERE coalesce(es.published_at, a.fetched_at) > o.ends;

UPDATE articles a SET event_id = NULL FROM late_reports l
WHERE a.url = l.url AND a.event_id = l.event_id AND a.fetched_at > now() - interval '48 hours';
DELETE FROM event_sources es USING late_reports l WHERE es.event_id = l.event_id AND es.url = l.url;

-- Headline, summary and vector described the whole mix. The vector has no other source, so these
-- events are no longer found by meaning, only by their words.
UPDATE events e SET
  last_seen = least(greatest(k.last, e.first_seen), o.ends),
  source_count = k.outlets, article_count = k.reports,
  title = coalesce(e.title_original, e.title), title_original = NULL, summary = NULL, facts = '{}'::jsonb,
  written_at = NULL, written_sources = NULL, geocoded_at = NULL,
  centroid = NULL, cohesion = NULL, vec_weight = NULL
FROM overlong o, LATERAL (
  SELECT max(published_at) AS last, count(DISTINCT outlet) AS outlets, count(*) AS reports
  FROM event_sources WHERE event_id = o.id) k
WHERE e.id = o.id;

-- Places came from the mix too. The start of the ingestor queues recent events only.
INSERT INTO jobs (kind, payload, dedupe_key, priority)
  SELECT 'geocode', jsonb_build_object('event_id', id), 'geo:' || id, 1 FROM overlong
  ON CONFLICT (dedupe_key) DO NOTHING;
INSERT INTO event_activity (event_id, updated_at) SELECT id, now() FROM overlong
  ON CONFLICT (event_id) DO UPDATE SET updated_at = EXCLUDED.updated_at;
