-- seed.sql: the chelsea_dole database behind the psql terminal on the home page.
--
-- Plain PostgreSQL 19 SQL, served as-is by Jekyll (no front matter). js/psql/boot.js
-- runs it as role "chelsea" inside database "chelsea_dole"; visitors then connect as
-- the read-only role "visitor".
--
-- Sources: resume.pdf, pages/work/speaking.html, about.md, index.md, and the
-- conference/podcast pages cited next to each row. Unknown values are NULL.

SET client_min_messages = warning;

-------------------------------------------------------------------------------
-- Types
-------------------------------------------------------------------------------

CREATE DOMAIN url AS text
  CONSTRAINT url_scheme CHECK (VALUE ~ '^https?://');
COMMENT ON DOMAIN url IS 'An absolute http(s) URL';

CREATE TYPE credential_kind AS ENUM ('bachelors', 'certificate');
COMMENT ON TYPE credential_kind IS 'Kind of credential earned';

CREATE TYPE talk_format AS ENUM ('lightning', 'full_length');
COMMENT ON TYPE talk_format IS 'Lightning talk or full-length session';

CREATE TYPE community AS ENUM ('postgres', 'python');
COMMENT ON TYPE community IS 'Technical community a talk was written for';

-------------------------------------------------------------------------------
-- Profile
-------------------------------------------------------------------------------

CREATE TABLE profile (
  profile_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         text NOT NULL,
  headline     text NOT NULL,
  location     text NOT NULL,
  email        text NOT NULL,
  github_url   url,
  linkedin_url url,
  website_url  url,
  CONSTRAINT profile_single_row CHECK (profile_id = 1)
);
COMMENT ON TABLE profile IS 'Who this database is about (one row)';
COMMENT ON COLUMN profile.headline IS 'Tagline from the home page';

INSERT INTO profile (name, headline, location, email, github_url, linkedin_url, website_url) VALUES
  ('Chelsea Dole', 'Database Engineer, Public Speaker, Book Lover.', 'New York City',  -- index.md, about.md
   'chelseadole@gmail.com', 'https://github.com/chelseadole',
   'https://linkedin.com/in/chelsea-dole', 'https://chelseadole.com');                  -- resume.pdf

-------------------------------------------------------------------------------
-- Work history
-------------------------------------------------------------------------------

CREATE TABLE employers (
  employer_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  description text NOT NULL,
  website_url url
);
COMMENT ON TABLE employers IS 'Companies worked for';
COMMENT ON COLUMN employers.description IS 'What the company does';

CREATE TABLE positions (
  position_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employer_id integer NOT NULL REFERENCES employers,
  title       text NOT NULL,
  start_date  date NOT NULL,
  end_date    date,
  location    text NOT NULL,
  CONSTRAINT positions_dates CHECK (end_date IS NULL OR end_date > start_date),
  CONSTRAINT positions_no_overlap EXCLUDE USING gist (daterange(start_date, end_date) WITH &&)
);
CREATE INDEX positions_employer_id_idx ON positions (employer_id);
COMMENT ON TABLE positions IS 'Job titles held; a promotion is a new row';
COMMENT ON COLUMN positions.start_date IS 'Month precision (first of the month), as on the resume';
COMMENT ON COLUMN positions.end_date IS 'Month precision; NULL means current';
COMMENT ON COLUMN positions.location IS 'As on the resume';

CREATE TABLE highlights (
  highlight_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employer_id  integer NOT NULL REFERENCES employers,
  body         text NOT NULL
);
CREATE INDEX highlights_employer_id_idx ON highlights (employer_id);
COMMENT ON TABLE highlights IS 'Resume bullet points (they apply to all positions at an employer)';

INSERT INTO employers (name, description, website_url) VALUES
  ('Zonar Systems', 'Fleet management and telematics for commercial vehicles', 'https://www.zonarsystems.com'),
  ('Coffee Meets Bagel', 'Online dating app', 'https://coffeemeetsbagel.com'),
  ('Brex', 'Corporate cards and spend management for businesses', 'https://www.brex.com'),
  ('Citadel', 'Global hedge fund', 'https://www.citadel.com');

-- resume.pdf; Citadel promotion month from Chelsea (Nov 2025).
INSERT INTO positions (employer_id, title, start_date, end_date, location)
SELECT employer_id, v.title, v.start_date::date, v.end_date::date, v.location
FROM (VALUES
  ('Zonar Systems',      'Software Development Engineer I',                  '2017-12-01', '2019-06-01', 'Seattle'),
  ('Coffee Meets Bagel', 'Data Engineer II',                                 '2019-06-01', '2020-04-01', 'Remote'),
  ('Coffee Meets Bagel', 'Data Engineer III',                                '2020-04-01', '2021-05-01', 'Remote'),
  ('Coffee Meets Bagel', 'Senior Data Engineer (Tech Lead)',                 '2021-05-01', '2022-01-01', 'Remote'),
  ('Brex',               'Senior Software Engineer',                         '2022-02-01', '2023-08-01', 'Remote (Seattle)'),
  ('Brex',               'Staff Software Engineer (Tech Lead, Data Storage)', '2023-08-01', '2024-06-01', 'Remote (Seattle)'),
  ('Citadel',            'Database Engineer',                                '2024-07-01', '2025-11-01', 'New York City'),
  ('Citadel',            'Postgres Platform Lead',                           '2025-11-01', NULL,         'New York City')
) AS v (employer, title, start_date, end_date, location)
JOIN employers ON employers.name = v.employer
ORDER BY v.start_date::date;

-- resume.pdf, verbatim.
INSERT INTO highlights (employer_id, body)
SELECT employer_id, v.body
FROM (VALUES
  ('Citadel', 'Building database infrastructure, providing organization-level guidance about best practices, and optimizing performance for all teams at Citadel.'),
  ('Brex', 'Optimized read/write performance for PostgreSQL and Redis through query optimization, schema redesign, hash/range partitioning, configuration tuning, automation, and more.'),
  ('Brex', 'Contributed to planning & execution of widespread infrastructure cost saving initiatives resulting in 30% and 50% reduction in AWS RDS spend across production and staging respectively.'),
  ('Brex', 'Reduced a 7TB PostgreSQL database to 800GB through schema redesign and range partitioning with <100ms downtime, resulting in $38K/year savings and 60% drop in read latency.'),
  ('Brex', 'Pitched, architected, and delivered "DB Metadata Service", a DynamoDB/Golang-backed gRPC service enabling realtime software/hardware upgrades without impact on metrics or dependencies.'),
  ('Coffee Meets Bagel', 'Architected and built distributed systems to support ML models and business-critical data warehouses'),
  ('Coffee Meets Bagel', 'Designed and fully implemented an event-based feature engineering system providing real-time features to machine learning models. Resulted in an 85% reduction in feature calculation time and estimated 75%+ reduction in engineering time needed to author features.'),
  ('Coffee Meets Bagel', 'Led project to shard a business-critical 3TB Postgres table with ~4B writes/day using Citus. Built multiple POC sharding options, performed stress testing, and estimated costs.'),
  ('Coffee Meets Bagel', 'Planned & implemented a company-wide migration from RabbitMQ/Kinesis to Apache Kafka.'),
  ('Zonar Systems', 'Built backend applications to support a data analysis web platform, including components of a Python data analysis API, a Golang event logging API, and a Dataflow pipeline.')
) AS v (employer, body)
JOIN employers ON employers.name = v.employer;

-------------------------------------------------------------------------------
-- Education
-------------------------------------------------------------------------------

CREATE TABLE education (
  education_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  institution    text NOT NULL,
  location       text,
  credential     credential_kind NOT NULL,
  field          text NOT NULL,
  started_year   smallint,
  completed_year smallint NOT NULL,
  CONSTRAINT education_years CHECK (started_year IS NULL OR started_year <= completed_year)
);
COMMENT ON TABLE education IS 'Schools and programs';

INSERT INTO education (institution, location, credential, field, started_year, completed_year) VALUES  -- resume.pdf
  ('University of California, Berkeley', NULL, 'bachelors', 'Political Economy (B.A.)', 2013, 2017),
  ('Code Fellows', 'Seattle, WA', 'certificate', 'Backend Software Development', NULL, 2017);

-------------------------------------------------------------------------------
-- Talks
-------------------------------------------------------------------------------

CREATE TABLE talks (
  talk_id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title            text NOT NULL UNIQUE,
  format           talk_format NOT NULL,
  duration_minutes smallint NOT NULL CHECK (duration_minutes > 0),
  community        community NOT NULL,
  abstract         text NOT NULL,
  presented_at     text[] NOT NULL,
  times_presented  integer GENERATED ALWAYS AS (cardinality(presented_at)) STORED,
  slides_url       url,
  video_url        url
);
COMMENT ON TABLE talks IS 'Talks given at conferences and meetups';
COMMENT ON COLUMN talks.title IS 'Title as on the Public Speaking page';
COMMENT ON COLUMN talks.presented_at IS 'Events where the talk was given, as on the Public Speaking page';
COMMENT ON COLUMN talks.times_presented IS 'Number of events in presented_at';
COMMENT ON COLUMN talks.slides_url IS 'Slide deck';
COMMENT ON COLUMN talks.video_url IS 'A recording of the talk';

-- pages/work/speaking.html: abstracts verbatim, presented_at as listed (Seattle PUG confirmed 2024 by
-- the meetup page). Slides from the speaking page and resume.pdf; videos from the resume and venues.
INSERT INTO talks (title, format, duration_minutes, community, abstract, presented_at, slides_url, video_url) VALUES
  ('Postgres Platform ''Best Practices'' for the Modern DBA', 'full_length', 50, 'postgres',
   'A 50-minute talk about Postgres "fleet management" best practices, based on my experience building infra platforms across organizations with varying size, scale, and maturity.',
   ARRAY['PGConf NYC 2024', 'PGConf EU 2024'],
   NULL,
   'https://www.youtube.com/watch?v=R8RBkx-ysqg'),
  ('Breaking Up with Massive Tables via Partitioning', 'full_length', 50, 'postgres',
   'A 50-minute talk about how to partition live, production-critical PostgreSQL tables while minimizing downtime.',
   ARRAY['PGConf NYC 2023', 'PGConf EU 2023', 'Seattle PUG 2024', 'NYC PUG 2026'],
   NULL,
   'https://www.youtube.com/watch?v=TafwSuLNxe8'),
  ('Postgres Table Bloat: Managing Your Tuple Graveyard', 'full_length', 50, 'postgres',
   'A 50-minute Postgres internals talk covering MVCC, table bloat, and bloat management methods.',
   ARRAY['SoCal Linux Expo 2023', 'Nordic PGDay 2023', 'PGDay Paris 2023', 'CitusCon 2023 (Online)', 'PASS Data Summit 2023', 'PGDay Chicago 2025'],
   'https://docs.google.com/presentation/d/1N8kxPNVYLVzBaInf4lUo-DSrt8FDbctHGN8s62_T6SE/edit?usp=sharing',
   'https://www.youtube.com/watch?v=gAgbzvGT6ck'),
  ('Dreaming of Databases', 'full_length', 25, 'python',
   'A 25-minute talk covering database history and models, and how to make educated decisions regarding database choice.',
   ARRAY['ThaiPy Bangkok 2020'],
   'https://docs.google.com/presentation/d/1xfPppxoLQMLtfKYU_vEm7SixLSx55sTy2lzBCAX_n5U/edit?usp=sharing',
   NULL),
  ('Going Serverless: App Engine & Cloud Functions Scaled Down', 'full_length', 30, 'python',
   'A 30-minute talk covering definitions/use cases of serverless computing, and a live deployment of a Python app with Google Cloud App Engine and Cloud Functions using the gcloud SDK.',
   ARRAY['Puget Sound Programming Python 2019'],
   NULL,
   NULL),
  ('Configuring Postgres for Modern Hardware', 'lightning', 5, 'postgres',
   'A 5-minute lightning talk covering Postgres configurations to tune for performance optimization when utilizing SSD or NVMe drives.',
   ARRAY['PGConf EU 2022'],
   'https://docs.google.com/presentation/d/1dzylrJCd0hApqJZPN8bEbgY2CX0PU8Mx133_cqEBnNU/edit?usp=sharing',
   NULL),
  ('Understanding Python Memory Management', 'lightning', 10, 'python',
   'A 10-minute lightning talk about CPython''s internal memory management.',
   ARRAY['PyLadies International Women''s Day 2021 (Online)'],
   'https://docs.google.com/presentation/d/1parPmyBCMtkcPpDMfyuENnbjGTOJZDGUYatoCw4Uf4E/edit?usp=sharing',
   'https://www.youtube.com/watch?v=2OU-vhb5-7M'),
  ('pip install that-idea-you-have', 'lightning', 10, 'python',
   '10-minute lightning talk covering how to write and publish a PyPI package, featuring the live publication of a package via the PyPI CLI.',
   ARRAY['Puget Sound Programming Python 2018'],
   'https://docs.google.com/presentation/d/19L_c3foNlxgR5tX_43dDIf_HnCEJtZ8n9B-LrUK-T0g/edit?usp=sharing',
   'https://www.youtube.com/watch?v=1cUzGpzNRms');

CREATE TABLE podcast_episodes (
  podcast_episode_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  show               text NOT NULL,
  episode_number     smallint,
  title              text NOT NULL,
  aired_on           date NOT NULL,
  hosts              text[] NOT NULL,
  co_guests          text[] NOT NULL DEFAULT '{}',
  url                url NOT NULL
);
COMMENT ON TABLE podcast_episodes IS 'Podcast episodes appeared on as a guest';

INSERT INTO podcast_episodes (show, episode_number, title, aired_on, hosts, co_guests, url) VALUES
  ('Talking Postgres with Claire Giordano', 6,  -- formerly "Path To Citus Con"
   'You''re probably already using Postgres: What you need to know with Chelsea Dole & Floor Drees',
   '2023-08-11', ARRAY['Claire Giordano', 'Pino de Candia'], ARRAY['Floor Drees'],
   'https://talkingpostgres.com/episodes/youre-probably-already-using-postgres-what-you-need-to-know-with-chelsea-dole-floor-drees'),
  ('Postgres FM', 82, 'Bloat', '2024-01-26', ARRAY['Michael Christofides'], '{}',
   'https://postgres.fm/episodes/bloat');

-------------------------------------------------------------------------------
-- Views
-------------------------------------------------------------------------------

CREATE VIEW employment_history AS
WITH p AS (
  SELECT p.*,
         row_number() OVER w = 1 AS first_at_employer,
         min(p.start_date) OVER w AS joined,
         CASE WHEN bool_and(p.end_date IS NOT NULL) OVER w THEN max(p.end_date) OVER w END AS left_on
  FROM positions p
  WINDOW w AS (PARTITION BY p.employer_id ORDER BY p.start_date
               ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
)
SELECT e.name AS employer,
       p.title,
       p.start_date,
       p.end_date,
       CASE WHEN p.first_at_employer
            THEN age(coalesce(p.left_on, current_date), p.joined) END AS time_at_company,
       p.location,
       CASE WHEN p.first_at_employer THEN e.description END AS about_employer
FROM p
JOIN employers e USING (employer_id)
ORDER BY p.start_date;
COMMENT ON VIEW employment_history IS 'Positions with the employer name, oldest first';
COMMENT ON COLUMN employment_history.employer IS 'Company name';
COMMENT ON COLUMN employment_history.title IS 'Job title; a promotion is a new row';
COMMENT ON COLUMN employment_history.start_date IS 'Month precision, as on the resume';
COMMENT ON COLUMN employment_history.end_date IS 'Month precision; NULL means current';
COMMENT ON COLUMN employment_history.time_at_company IS 'Total time at the company across all positions (first row per employer)';
COMMENT ON COLUMN employment_history.location IS 'As on the resume';
COMMENT ON COLUMN employment_history.about_employer IS 'What the company does (first row per employer)';

CREATE VIEW current_position AS
SELECT e.name AS employer, p.title, p.start_date, p.location
FROM positions p
JOIN employers e USING (employer_id)
WHERE p.end_date IS NULL;
COMMENT ON VIEW current_position IS 'The position with no end date';

CREATE VIEW recorded_talks AS
SELECT title, presented_at, video_url
FROM talks
WHERE video_url IS NOT NULL
ORDER BY talk_id;
COMMENT ON VIEW recorded_talks IS 'Talks with a video recording';

-------------------------------------------------------------------------------
-- Privileges and statistics
-------------------------------------------------------------------------------

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO visitor;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO visitor;

ANALYZE;
