SELECT * FROM current_position;
SELECT 1 \gx
\foo
\x maybe
\timing yes
\timing off
\pset
\errverbose
SELECT nope;
\errverbose
SELECT 1; SELECT 2;
BEGIN;
SELECT 1/0;
ROLLBACK;
INSERT INTO talks DEFAULT VALUES;
\echo -n a "b c" :DBNAME
\echo
\p
\r
\dt extra junk
\d positions
\d+ presentations
\dT
\dn+
\l
\du
\set foo 42
SELECT :foo AS answer \gset
\echo :answer
\pset border 2
SELECT title, format FROM talks LIMIT 3;
\pset border 1
\x auto
SELECT * FROM presentations WHERE year = 2025;
\x off
SELECT name, specialties FROM skills LIMIT 3;
DO $$BEGIN RAISE NOTICE 'hi %', 1; END$$;
\if false
SELECT 'skipped';
\else
SELECT 'taken';
\endif
SELECT 'tab	x', E'multi\nline', NULL::int, true;
\pset null (null)
SELECT NULL::text AS n;
SELECT * FROM positions WHERE tenure @> date '2023-01-01' \gdesc
\h CREATE VIEW
\conninfo
help
