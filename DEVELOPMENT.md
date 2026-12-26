### Build, Test, Local-Dev

#### Install

`bundle install`

#### Run Locally

`bundle exec jekyll server`

#### The psql terminal (home page)

A port of the psql 19 client running against PostgreSQL 19 (PGlite, WASM) in a Web Worker. Everything is static; PGlite loads from jsDelivr.

- Data: `psql/seed.sql`, plain SQL (schema, rows with sources, comments, grants). Edit it directly.
- Code: `js/psql/` (see `js/psql/README.md` for the module map: boot, session/worker, scan, print, describe, help, psql, terminal).
- Visitors connect as role `visitor` (SELECT only) on database `chelsea_dole`.
- Tests compare against a real psql 19 client: build it into `~/Library/Caches/psql-oracle`, then `cd tools/psql-oracle && npm install && node server.mjs 55431` and run the suites under `tools/psql-oracle/tests/`.
- Terminal UI adapted from [steve-cv](https://github.com/slb350/steve-cv) (MIT); see `LICENSE-psql-terminal`.
