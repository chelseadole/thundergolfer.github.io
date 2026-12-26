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

CREATE TYPE work_arrangement AS ENUM ('onsite', 'remote');
COMMENT ON TYPE work_arrangement IS 'Where the work was done';

CREATE TYPE credential_kind AS ENUM ('bachelors', 'certificate');
COMMENT ON TYPE credential_kind IS 'Kind of credential earned';

CREATE TYPE technology_category AS ENUM (
  'database', 'language', 'library', 'messaging', 'infrastructure', 'cloud'
);
COMMENT ON TYPE technology_category IS 'Broad grouping for technologies and skills';

CREATE TYPE talk_format AS ENUM ('lightning', 'full_length');
COMMENT ON TYPE talk_format IS 'Lightning talk or full-length session';

CREATE TYPE community AS ENUM ('postgres', 'python');
COMMENT ON TYPE community IS 'Technical community a talk was written for';

CREATE TYPE event_kind AS ENUM ('conference', 'meetup');
COMMENT ON TYPE event_kind IS 'Conference or recurring meetup group';

CREATE TYPE delivery_mode AS ENUM ('in_person', 'virtual');
COMMENT ON TYPE delivery_mode IS 'How a presentation was delivered';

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
  website_url url
);
COMMENT ON TABLE employers IS 'Companies worked for';

CREATE TABLE positions (
  position_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employer_id integer NOT NULL REFERENCES employers,
  title       text NOT NULL,
  tenure      daterange NOT NULL,
  location    text,
  arrangement work_arrangement NOT NULL,
  CONSTRAINT positions_tenure_month_aligned CHECK (
    extract(day FROM lower(tenure)) = 1
    AND (upper_inf(tenure) OR extract(day FROM upper(tenure)) = 1)),
  CONSTRAINT positions_no_overlap EXCLUDE USING gist (tenure WITH &&)
);
CREATE INDEX positions_employer_id_idx ON positions (employer_id);
COMMENT ON TABLE positions IS 'Job titles held; a promotion is a new row';
COMMENT ON COLUMN positions.location IS 'City, if the resume names one';
COMMENT ON COLUMN positions.tenure IS
  'Month precision: [first day of start month, first day of the month the next role began); unbounded above = current';

CREATE TABLE highlights (
  highlight_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employer_id  integer NOT NULL REFERENCES employers,
  body         text NOT NULL
);
CREATE INDEX highlights_employer_id_idx ON highlights (employer_id);
COMMENT ON TABLE highlights IS 'Resume bullet points (they apply to all positions at an employer)';

INSERT INTO employers (name, website_url) VALUES
  ('Zonar Systems', 'https://www.zonarsystems.com'),
  ('Coffee Meets Bagel', 'https://coffeemeetsbagel.com'),
  ('Brex', 'https://www.brex.com'),
  ('Citadel', 'https://www.citadel.com');

-- resume.pdf; Citadel promotion month from Chelsea (Nov 2025).
INSERT INTO positions (employer_id, title, tenure, location, arrangement)
SELECT employer_id, v.title, v.tenure::daterange, v.location::text, v.arrangement::work_arrangement
FROM (VALUES
  ('Zonar Systems',      'Software Development Engineer I',                  '[2017-12-01,2019-06-01)', 'Seattle',       'onsite'),
  ('Coffee Meets Bagel', 'Data Engineer II',                                 '[2019-06-01,2020-04-01)', NULL,            'remote'),
  ('Coffee Meets Bagel', 'Data Engineer III',                                '[2020-04-01,2021-05-01)', NULL,            'remote'),
  ('Coffee Meets Bagel', 'Senior Data Engineer (Tech Lead)',                 '[2021-05-01,2022-01-01)', NULL,            'remote'),
  ('Brex',               'Senior Software Engineer',                         '[2022-02-01,2023-08-01)', 'Seattle',       'remote'),
  ('Brex',               'Staff Software Engineer (Tech Lead, Data Storage)', '[2023-08-01,2024-06-01)', 'Seattle',       'remote'),
  ('Citadel',            'Database Engineer',                                '[2024-07-01,2025-11-01)', 'New York City', 'onsite'),
  ('Citadel',            'Postgres Platform Lead',                           '[2025-11-01,)',           'New York City', 'onsite')
) AS v (employer, title, tenure, location, arrangement)
JOIN employers ON employers.name = v.employer;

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
-- Skills and technologies
-------------------------------------------------------------------------------

CREATE TABLE skills (
  skill_id    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  category    technology_category NOT NULL,
  specialties text[] NOT NULL DEFAULT '{}'
);
COMMENT ON TABLE skills IS 'The TECHNICAL SKILLS section of the resume';
COMMENT ON COLUMN skills.specialties IS 'The parenthetical detail on the resume, as an array';

INSERT INTO skills (name, category, specialties) VALUES
  ('PostgreSQL',  'database',       ARRAY['HA/DR', 'containerization', 'sharding', 'upgrades', 'performance']),
  ('OLAP',        'database',       ARRAY['Redshift', 'BigQuery']),
  ('NoSQL',       'database',       ARRAY['MongoDB', 'Redis']),
  ('SQL Server',  'database',       '{}'),
  ('Apache Kafka', 'messaging',     '{}'),
  ('Kubernetes',  'infrastructure', ARRAY['administration']),
  ('Python',      'language',       '{}'),
  ('Golang',      'language',       '{}'),
  ('Cloud',       'cloud',          ARRAY['AWS', 'GCP']),
  ('Terraform',   'infrastructure', '{}'),
  ('Docker',      'infrastructure', '{}'),
  ('GitOps',      'infrastructure', ARRAY['Helm', 'ArgoCD']),
  ('Linux',       'infrastructure', '{}');

CREATE TABLE technologies (
  technology_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name          text NOT NULL UNIQUE,
  category      technology_category NOT NULL
);
COMMENT ON TABLE technologies IS 'Technologies named in the resume''s per-employer "Technologies:" lines';

CREATE TABLE employer_technologies (
  employer_id   integer NOT NULL REFERENCES employers,
  technology_id integer NOT NULL REFERENCES technologies,
  PRIMARY KEY (employer_id, technology_id)
);
CREATE INDEX employer_technologies_technology_id_idx ON employer_technologies (technology_id);
COMMENT ON TABLE employer_technologies IS 'Which technologies were used at which employer';

INSERT INTO technologies (name, category) VALUES
  ('PostgreSQL', 'database'), ('PgBouncer', 'database'), ('Patroni', 'database'), ('Citus', 'database'),
  ('SQL Server', 'database'), ('DynamoDB', 'database'), ('Redis', 'database'), ('Elasticsearch', 'database'),
  ('Python', 'language'), ('Golang', 'language'), ('JavaScript', 'language'), ('Node.js', 'language'),
  ('Django', 'library'), ('pandas', 'library'), ('NumPy', 'library'),
  ('Apache Kafka', 'messaging'), ('RabbitMQ', 'messaging'),
  ('Kubernetes', 'infrastructure'), ('Docker', 'infrastructure'), ('Terraform', 'infrastructure'),
  ('Helm', 'infrastructure'), ('ArgoCD', 'infrastructure'), ('Linux', 'infrastructure'),
  ('AWS', 'cloud'), ('GCP', 'cloud');

-- resume.pdf "Technologies:" lines. "GitOps (Helm, ArgoCD)", "JavaScript/Node.js" and
-- "Pandas/NumPy" are split into their parts; PGBouncer is spelled PgBouncer.
INSERT INTO employer_technologies (employer_id, technology_id)
SELECT employer_id, technology_id
FROM (VALUES
  ('Citadel', 'PostgreSQL'), ('Citadel', 'Kubernetes'), ('Citadel', 'SQL Server'), ('Citadel', 'GCP'),
  ('Citadel', 'Helm'), ('Citadel', 'ArgoCD'), ('Citadel', 'Python'), ('Citadel', 'Terraform'), ('Citadel', 'Linux'),
  ('Brex', 'PostgreSQL'), ('Brex', 'DynamoDB'), ('Brex', 'Redis'), ('Brex', 'Golang'), ('Brex', 'Terraform'),
  ('Brex', 'PgBouncer'), ('Brex', 'Kubernetes'), ('Brex', 'AWS'), ('Brex', 'Linux'),
  ('Coffee Meets Bagel', 'PostgreSQL'), ('Coffee Meets Bagel', 'PgBouncer'), ('Coffee Meets Bagel', 'Patroni'),
  ('Coffee Meets Bagel', 'Citus'), ('Coffee Meets Bagel', 'Python'), ('Coffee Meets Bagel', 'Apache Kafka'),
  ('Coffee Meets Bagel', 'Elasticsearch'), ('Coffee Meets Bagel', 'AWS'), ('Coffee Meets Bagel', 'Django'),
  ('Coffee Meets Bagel', 'RabbitMQ'), ('Coffee Meets Bagel', 'Kubernetes'), ('Coffee Meets Bagel', 'Redis'),
  ('Coffee Meets Bagel', 'Docker'), ('Coffee Meets Bagel', 'Linux'),
  ('Zonar Systems', 'Python'), ('Zonar Systems', 'Golang'), ('Zonar Systems', 'JavaScript'),
  ('Zonar Systems', 'Node.js'), ('Zonar Systems', 'Kubernetes'), ('Zonar Systems', 'PostgreSQL'),
  ('Zonar Systems', 'GCP'), ('Zonar Systems', 'pandas'), ('Zonar Systems', 'NumPy')
) AS v (employer, technology)
JOIN employers ON employers.name = v.employer
JOIN technologies ON technologies.name = v.technology;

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
  slides_url       url
);
COMMENT ON TABLE talks IS 'Talks, once each; see presentations for every time one was given';
COMMENT ON COLUMN talks.title IS 'Title as on the Public Speaking page';
COMMENT ON COLUMN talks.slides_url IS 'Slide deck shared for the talk as a whole (venue copies are in presentations)';

-- pages/work/speaking.html, verbatim abstracts. Slides decks from the speaking page and resume.pdf.
INSERT INTO talks (title, format, duration_minutes, community, abstract, slides_url) VALUES
  ('Postgres Platform ''Best Practices'' for the Modern DBA', 'full_length', 50, 'postgres',
   'A 50-minute talk about Postgres "fleet management" best practices, based on my experience building infra platforms across organizations with varying size, scale, and maturity.',
   NULL),
  ('Breaking Up with Massive Tables via Partitioning', 'full_length', 50, 'postgres',
   'A 50-minute talk about how to partition live, production-critical PostgreSQL tables while minimizing downtime.',
   NULL),
  ('Postgres Table Bloat: Managing Your Tuple Graveyard', 'full_length', 50, 'postgres',
   'A 50-minute Postgres internals talk covering MVCC, table bloat, and bloat management methods.',
   'https://docs.google.com/presentation/d/1N8kxPNVYLVzBaInf4lUo-DSrt8FDbctHGN8s62_T6SE/edit?usp=sharing'),
  ('Dreaming of Databases', 'full_length', 25, 'python',
   'A 25-minute talk covering database history and models, and how to make educated decisions regarding database choice.',
   'https://docs.google.com/presentation/d/1xfPppxoLQMLtfKYU_vEm7SixLSx55sTy2lzBCAX_n5U/edit?usp=sharing'),
  ('Going Serverless: App Engine & Cloud Functions Scaled Down', 'full_length', 30, 'python',
   'A 30-minute talk covering definitions/use cases of serverless computing, and a live deployment of a Python app with Google Cloud App Engine and Cloud Functions using the gcloud SDK.',
   NULL),
  ('Configuring Postgres for Modern Hardware', 'lightning', 5, 'postgres',
   'A 5-minute lightning talk covering Postgres configurations to tune for performance optimization when utilizing SSD or NVMe drives.',
   'https://docs.google.com/presentation/d/1dzylrJCd0hApqJZPN8bEbgY2CX0PU8Mx133_cqEBnNU/edit?usp=sharing'),
  ('Understanding Python Memory Management', 'lightning', 10, 'python',
   'A 10-minute lightning talk about CPython''s internal memory management.',
   'https://docs.google.com/presentation/d/1parPmyBCMtkcPpDMfyuENnbjGTOJZDGUYatoCw4Uf4E/edit?usp=sharing'),
  ('pip install that-idea-you-have', 'lightning', 10, 'python',
   '10-minute lightning talk covering how to write and publish a PyPI package, featuring the live publication of a package via the PyPI CLI.',
   'https://docs.google.com/presentation/d/19L_c3foNlxgR5tX_43dDIf_HnCEJtZ8n9B-LrUK-T0g/edit?usp=sharing');

-------------------------------------------------------------------------------
-- Events and presentations
-------------------------------------------------------------------------------

CREATE TABLE events (
  event_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name     text NOT NULL UNIQUE,
  kind     event_kind NOT NULL
);
COMMENT ON TABLE events IS 'Conferences and meetup groups, named as on the Public Speaking page';

INSERT INTO events (name, kind) VALUES
  ('PGConf NYC', 'conference'), ('PGConf EU', 'conference'), ('SoCal Linux Expo', 'conference'),
  ('Nordic PGDay', 'conference'), ('PGDay Paris', 'conference'), ('CitusCon', 'conference'),
  ('PASS Data Summit', 'conference'), ('PGDay Chicago', 'conference'),
  ('PyLadies International Women''s Day', 'conference'),
  ('Seattle PUG', 'meetup'), ('NYC PUG', 'meetup'), ('ThaiPy Bangkok', 'meetup'),
  ('Puget Sound Programming Python', 'meetup');

CREATE TABLE presentations (
  presentation_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  talk_id         integer NOT NULL REFERENCES talks,
  event_id        integer NOT NULL REFERENCES events,
  year            smallint NOT NULL,
  presented_on    date,
  delivery        delivery_mode,
  listed_title    text,
  session_url     url,
  slides_url      url,
  video_url       url,
  CONSTRAINT presentations_once_per_event_year UNIQUE (talk_id, event_id, year),
  CONSTRAINT presentations_date_in_year CHECK (presented_on IS NULL OR extract(year FROM presented_on) = year)
);
CREATE INDEX presentations_event_id_idx ON presentations (event_id);
COMMENT ON TABLE presentations IS 'Each time a talk was given';
COMMENT ON COLUMN presentations.presented_on IS 'Date given, when the venue states it';
COMMENT ON COLUMN presentations.delivery IS 'NULL when not stated by the venue';
COMMENT ON COLUMN presentations.listed_title IS 'Title as the venue listed it, when different from talks.title';
COMMENT ON COLUMN presentations.video_url IS 'Recording of this appearance';

-- Year and event from pages/work/speaking.html (Seattle PUG corrected to 2024 from the
-- meetup page). Dates, listed titles and links from each venue's own page, cited per row.
INSERT INTO presentations (talk_id, event_id, year, presented_on, delivery, listed_title, session_url, slides_url, video_url)
SELECT talk_id, event_id, v.year, v.presented_on::date, v.delivery::delivery_mode, v.listed_title,
       v.session_url, v.slides_url, v.video_url
FROM (VALUES
  ('Postgres Platform ''Best Practices'' for the Modern DBA', 'PGConf NYC', 2024, '2024-10-01', 'in_person',
   'Postgres Platform "Best Practices" for the Modern DBA',
   'https://postgresql.us/events/pgconfnyc2024/schedule/session/1789-postgres-platform-best-practices-for-the-modern-dba/',
   'https://postgresql.us/events/pgconfnyc2024/sessions/session/1789/slides/171/Postgres%20Platform%20_Best%20Practices_%20for%20the%20Modern%20DBA.pdf',
   NULL),
  ('Postgres Platform ''Best Practices'' for the Modern DBA', 'PGConf EU', 2024, '2024-10-25', 'in_person',
   'Postgres Platform "Best Practices" for the Modern DBA',
   'https://www.postgresql.eu/events/pgconfeu2024/schedule/session/5617-postgres-platform-best-practices-for-the-modern-dba/',
   NULL,
   'https://www.youtube.com/watch?v=R8RBkx-ysqg'),
  ('Breaking Up with Massive Tables via Partitioning', 'PGConf NYC', 2023, '2023-10-04', 'in_person',
   'It''s Not You, It''s Me: Breaking Up with Massive Tables via Partitioning',
   'https://postgresql.us/events/pgconfnyc2023/schedule/session/1309-its-not-you-its-me-breaking-up-with-massive-tables-via-partitioning/',
   'https://postgresql.us/events/pgconfnyc2023/sessions/session/1309/slides/221/Breaking%20Up%20Tables%20with%20Partitioning.pdf',
   NULL),
  ('Breaking Up with Massive Tables via Partitioning', 'PGConf EU', 2023, '2023-12-14', 'in_person',
   'It''s Not You, It''s Me: Breaking Up with Massive Tables via Partitioning',
   'https://www.postgresql.eu/events/pgconfeu2023/schedule/session/4699-its-not-you-its-me-breaking-up-with-massive-tables-via-partitioning/',
   'https://www.postgresql.eu/events/pgconfeu2023/sessions/session/4699/slides/438/Breaking%20Up%20Massive%20Tables%20with%20Partitioning.pdf',
   'https://www.youtube.com/watch?v=TafwSuLNxe8'),
  ('Breaking Up with Massive Tables via Partitioning', 'Seattle PUG', 2024, '2024-01-18', 'in_person',
   'It''s Not You, It''s Me: "Breaking Up" With Massive Tables via Partitioning',
   'https://www.meetup.com/seattle-postgres/events/297695645/',
   NULL,
   'https://www.youtube.com/watch?v=Lu4QqqaL3ww'),
  ('Breaking Up with Massive Tables via Partitioning', 'NYC PUG', 2026, '2026-01-14', 'in_person',
   NULL,
   'https://www.meetup.com/postgres-nyc/events/312276206/',
   NULL, NULL),
  ('Postgres Table Bloat: Managing Your Tuple Graveyard', 'SoCal Linux Expo', 2023, '2023-03-10', 'in_person',
   'Managing Your Tuple Graveyard',
   'https://www.socallinuxexpo.org/scale/20x/presentations/managing-your-tuple-graveyard',
   'https://www.socallinuxexpo.org/scale/20x/_assets/www.socallinuxexpo.org/sites/default/files/presentations/Managing%20Your%20Tuple%20Graveyard%20-%20Chelsea%20Dole.pdf',
   'https://www.youtube.com/watch?v=w2YjfY0I3-M'),
  ('Postgres Table Bloat: Managing Your Tuple Graveyard', 'Nordic PGDay', 2023, '2023-03-21', 'in_person',
   'Managing Your Tuple Graveyard',
   'https://www.postgresql.eu/events/nordicpgday2023/schedule/session/4309-managing-your-tuple-graveyard/',
   'https://www.postgresql.eu/events/nordicpgday2023/sessions/session/4309/slides/366/Managing%20Your%20Tuple%20Graveyard.pdf',
   NULL),
  ('Postgres Table Bloat: Managing Your Tuple Graveyard', 'PGDay Paris', 2023, '2023-03-23', 'in_person',
   'Managing Your Tuple Graveyard',
   'https://www.postgresql.eu/events/pgdayparis2023/schedule/session/4310-managing-your-tuple-graveyard/',
   NULL,
   'https://www.youtube.com/watch?v=aW94NwTACBM'),
  ('Postgres Table Bloat: Managing Your Tuple Graveyard', 'CitusCon', 2023, NULL, 'virtual',  -- on-demand session
   'Understanding & Managing Postgres Table Bloat',
   'https://www.citusdata.com/cituscon/2023/schedule/#od-session-dole',
   NULL,
   'https://www.youtube.com/watch?v=gAgbzvGT6ck'),
  ('Postgres Table Bloat: Managing Your Tuple Graveyard', 'PASS Data Summit', 2023, NULL, 'in_person',
   'Postgres at Scale: Vacuum, MVCC & Table Bloat',
   'https://passdatacommunitysummit.com/video-library/postgres-at-scale-vacuum-mvcc-table-bloat/',
   NULL,
   'https://www.youtube.com/watch?v=svQeE2duUs4'),  -- embedded on the session page
  ('Postgres Table Bloat: Managing Your Tuple Graveyard', 'PGDay Chicago', 2025, '2025-04-25', 'in_person',
   'Table Bloat: Managing Your Tuple Graveyard',
   'https://postgresql.us/events/pgdaychicago2025/schedule/session/1890-table-bloat-managing-your-tuple-graveyard/',
   'https://postgresql.us/events/pgdaychicago2025/sessions/session/1890/slides/187/Postgres%20at%20Scale_%20Vacuum%2C%20MVCC%20%26%20Table%20Bloat%20(2).pdf',
   NULL),
  ('Dreaming of Databases', 'ThaiPy Bangkok', 2020, '2020-01-09', 'in_person',
   NULL,
   'https://www.meetup.com/only_devs_bangkok/events/266230262/',
   NULL, NULL),
  ('Going Serverless: App Engine & Cloud Functions Scaled Down', 'Puget Sound Programming Python', 2019, NULL, NULL,
   NULL, NULL, NULL, NULL),  -- no slides or recording exist
  ('Configuring Postgres for Modern Hardware', 'PGConf EU', 2022, NULL, NULL,
   NULL, NULL, NULL, NULL),  -- lightning talks were submitted on site; the venue lists none individually
  ('Understanding Python Memory Management', 'PyLadies International Women''s Day', 2021, '2021-03-08', 'virtual',
   NULL,
   'https://web.archive.org/web/20210309044152/https://iwd.pyladies.com/',
   NULL,
   'https://www.youtube.com/watch?v=2OU-vhb5-7M'),
  ('pip install that-idea-you-have', 'Puget Sound Programming Python', 2018, '2018-01-10', 'in_person',  -- date from the video description
   NULL, NULL, NULL,
   'https://www.youtube.com/watch?v=1cUzGpzNRms')
) AS v (talk, event, year, presented_on, delivery, listed_title, session_url, slides_url, video_url)
JOIN talks ON talks.title = v.talk
JOIN events ON events.name = v.event;

-------------------------------------------------------------------------------
-- Community
-------------------------------------------------------------------------------

CREATE TABLE community_roles (
  community_role_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization      text NOT NULL,
  former_name       text,
  role              text NOT NULL,
  started_year      smallint NOT NULL,
  ended_year        smallint,
  description       text NOT NULL,
  website_url       url,
  CONSTRAINT community_roles_years CHECK (ended_year IS NULL OR ended_year >= started_year)
);
COMMENT ON TABLE community_roles IS 'Organizing and volunteer roles in the Postgres community';
COMMENT ON COLUMN community_roles.ended_year IS 'NULL means ongoing';

INSERT INTO community_roles (organization, former_name, role, started_year, ended_year, description, website_url) VALUES
  ('Postgres Summit US', 'PGConf NYC', 'Organizer', 2024, NULL,                       -- resume.pdf, about.md, Chelsea
   'One of four primary organizers of the PostgresUS Foundation''s largest annual conference. Responsible for talk selection, program/schedule management, volunteer coordination, and more.',
   'https://2026.postgressummit.us/'),
  ('PostgresUS Foundation', NULL, 'Chair (Diversity Committee)', 2023, 2025,          -- resume.pdf
   'Responsible for allocation and management of $20K annual funding with the goal of supporting PostgreSQL community members from underrepresented backgrounds.',
   'https://postgresql.us/');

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

CREATE VIEW current_position AS
SELECT e.name AS employer, p.title, lower(p.tenure) AS started_on, p.location
FROM positions p
JOIN employers e USING (employer_id)
WHERE upper_inf(p.tenure);
COMMENT ON VIEW current_position IS 'The position whose tenure has no end';

CREATE VIEW recorded_talks AS
SELECT t.title, e.name AS event, p.year, p.video_url
FROM presentations p
JOIN talks t USING (talk_id)
JOIN events e USING (event_id)
WHERE p.video_url IS NOT NULL
ORDER BY p.year, p.presented_on NULLS LAST, t.title;
COMMENT ON VIEW recorded_talks IS 'Presentations with a video recording';

CREATE TABLE example_queries (
  example_query_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  description      text NOT NULL,
  query            text NOT NULL
);
COMMENT ON TABLE example_queries IS 'Queries worth trying';

INSERT INTO example_queries (description, query) VALUES
  ('Current role', 'SELECT * FROM current_position;'),
  ('Career, oldest first', 'SELECT e.name AS employer, p.title, p.tenure FROM positions p JOIN employers e USING (employer_id) ORDER BY lower(p.tenure);'),
  ('Where I worked on a given day', 'SELECT e.name, p.title FROM positions p JOIN employers e USING (employer_id) WHERE p.tenure @> date ''2023-01-01'';'),
  ('Time at each employer', 'SELECT e.name, r AS tenure, age(coalesce(upper(r), current_date), lower(r)) AS duration FROM (SELECT employer_id, range_merge(range_agg(tenure)) AS r FROM positions GROUP BY employer_id) s JOIN employers e USING (employer_id) ORDER BY lower(r);'),
  ('Talks I''ve given, with recordings', 'SELECT * FROM recorded_talks;'),
  ('Presentations per year', 'SELECT year, count(*) FROM presentations GROUP BY year ORDER BY year;'),
  ('Every venue a talk was given at', 'SELECT t.title, string_agg(e.name || '' '' || p.year, '', '' ORDER BY p.year, p.presented_on NULLS LAST) AS given_at FROM talks t JOIN presentations p USING (talk_id) JOIN events e USING (event_id) GROUP BY t.title ORDER BY t.title;'),
  ('Technologies used at each employer', 'SELECT e.name, array_agg(t.name ORDER BY t.name) AS technologies FROM employer_technologies et JOIN employers e USING (employer_id) JOIN technologies t USING (technology_id) GROUP BY e.name;');

-------------------------------------------------------------------------------
-- Privileges and statistics
-------------------------------------------------------------------------------

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO visitor;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO visitor;

ANALYZE;
