-- The app saves answers through POST /api/session/save with the service role.
-- The anon key no longer writes participant rows.
--
-- Why: since 20261114220000 these tables have no SELECT policy for the anon key, which the
-- upserts of the browser need. Saving belongs to the holder of the restore secret, and only
-- the server can check that.
--
-- Either order works. An app from before this change keeps the answers in its offline queue
-- when a write fails and sends them after it is updated.

DROP POLICY IF EXISTS "Allow anonymous insert" ON sessions;
DROP POLICY IF EXISTS "Allow session status updates" ON sessions;
DROP POLICY IF EXISTS "Allow anonymous insert" ON profiles;
DROP POLICY IF EXISTS "Allow anonymous insert" ON question_responses;
DROP POLICY IF EXISTS "Allow anonymous insert research_assessments" ON research_assessments;
DROP POLICY IF EXISTS "Allow anonymous insert pipeline_sessions" ON pipeline_sessions;
DROP POLICY IF EXISTS "Allow session pipeline upsert" ON pipeline_sessions;
