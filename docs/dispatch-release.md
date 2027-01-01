# Releasing dispatch

## Rehearse on a clean machine

From `backend/`, use Node 24, Docker and a shell with Bash. No hosted database, user accounts, cloud tokens or paid API keys are needed.

```sh
npm ci --ignore-scripts
npm run build
bash tests/ride.sh
```

[The rehearsal](../backend/tests/ride.sh) creates a disposable PostGIS database, applies the first 15 migrations, inserts two conflicting offers and checks that 016 refuses the upgrade without altering either record. It removes the test fixture, applies the migration twice and verifies that readiness calls with null IDs have no effect. It never accepts a database connection string from the shell.

[The HTTP test](../backend/tests/ride.integration.js) starts the compiled Express server with two fixture identities. The test holds both rider requests until both have read an empty trip list. PostgreSQL must admit exactly one trip. The second request must return 409. The driver accepts, both active-trip endpoints must agree through four live states, then both must clear on completion. Real PostgREST and PostGIS handle the database calls. The local gateway supplies Auth identities. Push tokens are absent.

## Upgrade an existing installation

1. Verify the target project, recent restorable backup, previous working image digest and maintenance window. Test the migration on a staging copy first. Use a database role authorized for schema changes.
2. Stop new bookings and let existing trips finish. Pause the old workers before switching versions. Review the [read-only preflight](../backend/supabase/preflight.sql). Require zero competing pending offers, zero active rides, the rider guard and all three Realtime tables. If two offers conflict, stop and investigate ownership with the operator. Never delete a real ride to make a migration pass.
3. With migrations 001–015 already applied, execute [016](../backend/supabase/migrations/016_dispatch.sql) as one transaction. With psql connected to the verified target, use `psql -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/migrations/016_dispatch.sql` from the backend folder. Do not replay historical migrations on an existing database.
4. Recheck preflight. Both guards and both functions must now exist. Wait for PostgREST to refresh its schema cache. Start the new image with explicit allowed web origins, test bypass disabled and the intended waitlist flag. Railway uses `GET /ready`. A 503 keeps the new version out of service. A responder must return 200 with the expected mode before live ride traffic resumes.
5. Check the native apps using two approved staging accounts. Verify the offer arrives before its 15-second deadline. Close and reopen both apps mid-trip. Confirm that rider and driver recover the same trip, location updates resume and completing it frees the driver. Repeat with an expired offer and a cancellation. Record build identifiers and pass/fail results without personal data.

## Failure and rollback

If 016 fails in its transaction, the database retains the previous schema. Leave booking paused until the failing precondition is understood. If the new API fails after a successful migration, stop its workers, preserve both guards and use a previously verified image compatible with 016. If there is no such image, keep dispatch disabled and use waitlist mode during repair. Returning to the old split-write dispatcher can recreate assignment inconsistencies. Do not drop constraints, rewind live trip data or run two generations of workers together.

`GET /health` only reports process liveness. In ride mode the readiness check requires both RPCs to return the expected closed state for null trip IDs. In waitlist mode it checks read access to the waitlist schema and starts no dispatch workers. The application refreshes readiness every 15 seconds while healthy and retries every two seconds on failure, with a 2.5-second deadline per probe. A healthy probe cannot establish delivery of native notifications, Realtime events or phone verification codes.
