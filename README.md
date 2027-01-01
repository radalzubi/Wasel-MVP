# Wasel · واصل

I built two bilingual ride-hailing apps for Jordan. Riders request a trip in Arabic or English. Drivers get **15 seconds** to accept an offer. The dispatch server decides who sees it first.

[Watch the dispatch walkthrough](https://radalzubi.github.io/radalzubi/previews/?project=wasel) · [Explore dispatch](https://radalzubi.github.io/radalzubi/wasel/index.html) · [Rider app](rider/) · [Driver app](driver/) · [TypeScript backend](backend/src/dispatch/engine.ts)

<p align="center">
  <a href="pitchdeck/IMG_8981.PNG"><img src="https://raw.githubusercontent.com/radalzubi/radalzubi/f9419f2330077756e1fccfd6f453754a44cd1810/showcase/wasel-rider.jpg" width="30%" alt="Rider choosing a destination on the Amman map"></a>
  <a href="pitchdeck/IMG_8984.PNG"><img src="https://raw.githubusercontent.com/radalzubi/radalzubi/f9419f2330077756e1fccfd6f453754a44cd1810/showcase/wasel-offer.jpg" width="30%" alt="Driver reviewing a timed offer with Accept and Decline controls"></a>
  <a href="pitchdeck/IMG_8982.PNG"><img src="https://raw.githubusercontent.com/radalzubi/radalzubi/f9419f2330077756e1fccfd6f453754a44cd1810/showcase/wasel-trip.jpg" width="30%" alt="Rider tracking a test driver on the way to pickup"></a>
</p>

*From left to right, destination search, driver offer and pickup tracking. These screens come from separate test rides in Amman. Select a screen for the original image.*

## Who gets the first offer?

A Silver driver is 1.4 km away. A Gold driver is 3 km away. Both have 0.5 activity, 24 minutes idle and a five-star rating. **Gold wins, 0.725 to 0.685.** The subscription tier changes both the search radius and the score. Its extra weight more than offsets the distance. The rider may wait longer because the algorithm uses distance without traffic estimates.

[Compare the weights](https://radalzubi.github.io/radalzubi/wasel/index.html#ranking) · [Read the scoring function](backend/src/dispatch/scoring.ts) · [Check eligibility](backend/src/dispatch/engine.ts)

## What survives a restart?

A driver declines the fifth offer. The server restarts before it can cancel the request. On the next poll, Postgres counts the five stored offers and closes the trip. A fifth offer that's still pending keeps its full 15 seconds.

Two workers can rank drivers at the same time. [Migration 016](backend/supabase/migrations/016_dispatch.sql) locks the trip, rechecks its state and commits the driver assignment and offer together. A second worker sees the pending offer and stops. Acceptance takes the same lock.

[Replay the original failure](https://radalzubi.github.io/radalzubi/wasel/index.html#fifth) · [Inspect the regression cases](backend/tests/dispatch.sql) · [Run the two-worker test](backend/tests/dispatch.sh)

I built the rider and driver apps in Expo and React Native with right-to-left layouts, the Node.js backend, and the Supabase integration. Realtime subscriptions update trips, offers and driver locations. This is a subscription-based MVP. `WAITLIST_MODE` supports a waitlist before launch.

[![CI](https://github.com/radalzubi/Wasel-MVP/actions/workflows/ci.yml/badge.svg)](https://github.com/radalzubi/Wasel-MVP/actions/workflows/ci.yml)

## What if a rider taps twice?

Two requests can both read an empty trip list. [The database](backend/supabase/migrations/010_schema_fixes.sql) accepts one trip. The API returns 409 for the other so the rider can recover the existing request. [The HTTP test](backend/tests/ride.integration.js) forces both reads to finish before either insert. It then follows the driver and rider through acceptance, pickup and completion.

[Run the ride and rehearse the upgrade](docs/dispatch-release.md) · [Readiness probe](backend/src/lib/readiness.ts) · [CI checks](.github/workflows/ci.yml)

The rehearsal uses a disposable PostGIS database and two synthetic identities. Testing notifications, Realtime delivery and app restarts on two physical devices remains a separate release step.

[Market simulation](https://github.com/radalzubi/wasel-sim) · [Earlier prototype](https://github.com/radalzubi/wasel-prototype) · [Rad AlZubi](https://github.com/radalzubi)

## Reproduce the dispatch checks

From the repository root, with Node 24 and local PostgreSQL server and client tools installed, run these commands as a non-root user.

```sh
cd backend
npm ci --ignore-scripts
npm test
bash tests/dispatch.sh
```

The database test creates a temporary cluster accessible only by Unix socket. It runs the migration on a minimal schema, forces an insert failure to check rollback and waits for a second session to block on the first. It needs no Supabase project. Realtime delivery, push notifications and device behavior are outside this test.

## Features

**Rider app (`rider/`)**
- Phone-number sign-in with a one-time code (Supabase Auth, proxied through the backend)
- Map with pickup selection and destination search (OpenStreetMap Nominatim, biased to the region)
- Fare, distance and duration estimate with a route polyline before requesting
- Ride request with cash or CliQ recorded as the payment method
- Live trip tracking: status changes and driver location arrive over Supabase Realtime
- Cancel a ride before it is under way, see the driver's contact details during an active trip, and rate the driver afterwards
- Trip history and an "Explore Amman" tab (restaurants, cafes, landmarks, shopping)
- Push notifications through Expo

**Driver app (`driver/`)**
- Registration with vehicle make, model and plate; accounts wait in a pending screen until approved
- Online/offline toggle with live location updates (background location is configured in the app config)
- Incoming trip offers with accept and decline, then step-through trip status (en route, arrived, in progress, completed)
- One-tap hand-off to Google Maps or Apple Maps for navigation
- Earnings screen with trip count, total and daily earnings, and average rating

**Dispatch and matching (`backend/src/dispatch/`)**
- The highest-ranked eligible driver gets a 15-second offer. Declines and timeouts can trigger another search. After five unsuccessful offers, the server cancels the request.
- Driver score = 0.35 proximity + 0.25 subscription tier + 0.15 activity + 0.10 idle time + 0.15 rating
- Subscription tier sets the dispatch radius: 5 km (standard), 7 km (Silver), 10 km (Gold), 15 km (Platinum)
- Retries are driven by a database-backed poller (every 5 seconds) rather than in-memory timers, so a restart does not lose in-flight trips
- Trip status follows an explicit state machine; fares are calculated server-side (0.50 JD base + 0.35 JD per km, 1.50 JD minimum) and never accepted from clients
- Ratings in both directions, with aggregates recomputed from the trips table

**Cross-cutting**
- English and Arabic strings with RTL switching in both apps
- `packages/shared` provides a dark map style, an error boundary, push-token registration, and a startup-health "crash-loop breaker" that boots into a safe recovery screen after repeated failed launches

## Architecture

```mermaid
flowchart LR
  R["Rider app<br/>Expo / React Native"] -->|REST + JWT| B
  D["Driver app<br/>Expo / React Native"] -->|REST + JWT| B
  B["Backend API<br/>Express + TypeScript<br/>dispatch engine + poller"] -->|service role| S[("Supabase<br/>Postgres + Auth")]
  S -.->|Realtime: trips, trip_offers, drivers| R
  S -.->|Realtime: trips, trip_offers, drivers| D
  B -->|Directions, Places| G["Google Maps APIs"]
  B -->|push| E["Expo Push service"]
  R -->|destination search| N["OpenStreetMap Nominatim"]
```

The apps call the backend for anything with business logic (auth, trip creation, accepting offers, status changes, ratings) and subscribe directly to Supabase Realtime for live updates, protected by row-level security policies. The backend uses a Supabase service-role client, validates input with Zod, and resolves the caller's role (rider or driver) from the JWT's `app_metadata`.

## Tech stack

| Area | Technology |
| --- | --- |
| Mobile apps | Expo SDK 54, React Native 0.81, React 19, Expo Router, react-native-maps |
| Shared code | npm workspace `@wasel/shared` (TypeScript) |
| Backend | Node 24, Express 4, TypeScript, Zod, Helmet, express-rate-limit |
| Data and auth | Supabase (Postgres, phone OTP auth, Realtime, RLS) |
| External APIs | Google Directions, Google Places, Expo Push, OpenStreetMap Nominatim |
| Builds and deploy | EAS Build, local TestFlight script, Docker, Railway |
| Websites | Static landing page (`website/`), Vite + React + Tailwind + GSAP + Framer Motion (`website-v2/`) |

## Repository layout

| Path | Contents |
| --- | --- |
| `rider/` | Rider Expo app (`app/`, `contexts/`, `lib/`, `eas.json`, `app.config.js`) |
| `driver/` | Driver Expo app (same structure as `rider/`) |
| `backend/` | Express API: `src/routes`, `src/dispatch`, `src/middleware`, `src/lib` |
| `backend/supabase/` | SQL migrations `001` to `016`, plus seed and reset scripts |
| `packages/shared/` | Code shared by both apps |
| `website/`, `website-v2/` | Marketing sites |
| `pitchdeck/` | Static pitch deck, published to GitHub Pages by `.github/workflows/pages.yml` |
| `docs/plans/` | Implementation plans for the scaffold and MVP launch |
| `Dockerfile`, `railway.toml` | Backend container and Railway deploy settings |
| `ship.sh` | Local build-and-upload script for TestFlight |

## Local development

Requirements: Node 24.x exactly (see `.nvmrc`; the root `preinstall` script enforces it), npm, and a Supabase project. Native map features generally need a development build rather than Expo Go.

```bash
nvm use
npm ci                               # rider, driver and packages/*
npm --prefix backend ci              # backend has its own lockfile
```

1. Create a Supabase project and apply `backend/supabase/migrations/001` to `016` in order (Supabase SQL editor or CLI). **Apply 016 before starting the updated backend.** If an existing installation has multiple pending offers per trip, review those rows before creating the unique index.
2. Copy each `.env.example` to `.env` and fill in your own values (see below).
3. Run the pieces:

```bash
npm run backend:dev    # API on PORT (default 3001), health check at /health
npm run rider          # Expo dev server for the rider app
npm run driver         # Expo dev server for the driver app
npm run backend:build  # compile the backend to backend/dist
```

For a native build, run `npm run ios` or `npm run android` from inside `rider/` or `driver/`.

[CI](.github/workflows/ci.yml) tests the ride lifecycle, audits runtime and build dependencies, compiles TypeScript, builds the website and probes the Docker image. It exports four Hermes bundles, one per app and platform, with local fixture URLs. This checks the JavaScript that ships to iOS and Android. Signing, maps, location permissions, notifications and reconnects still require a device run.

For a local check of Arabic deep links, the production build guard and TypeScript:

```bash
node --test scripts/mobile.test.cjs
npx tsc --noEmit -p packages/shared && npx tsc --noEmit -p rider && npx tsc --noEmit -p driver
(cd backend && npx tsc --noEmit)
```

The mobile workspace stays on Expo SDK 54 with its current native architecture. Keep the Metro packages on the same patch release. Expo Router still uses a CommonJS query parser, so the [decoder adapter](packages/shared/compat/decode-query.cjs) exposes the patched URI decoder’s default export just for that import. Recheck this when upgrading Expo Router.

### Configuration

All secrets stay in untracked `.env` files; only variable names are listed here.

| File | Variables |
| --- | --- |
| `backend/.env.example` | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `PORT`, `NODE_ENV`, `ALLOWED_ORIGINS`, `WAITLIST_MODE`, `TEST_BYPASS_ENABLED`, `DEV_TEST_PASSWORD`, `GOOGLE_PLACES_API_KEY`, `GOOGLE_DIRECTIONS_API_KEY`, `EXPO_ACCESS_TOKEN` |
| `rider/.env.example`, `driver/.env.example` | `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`, `EXPO_PUBLIC_API_URL`, `GOOGLE_MAPS_API_KEY`, `EXPO_PUBLIC_WAITLIST_MODE` |

The Google Directions and Places keys are optional. Without them, `/api/trips/estimate` falls back to straight-line distance and `/api/explore` serves a curated list of Amman places.

## API overview

| Route group | Purpose |
| --- | --- |
| `/health` | Liveness check and waitlist-mode flag |
| `/ready` | 200 when dependencies for the selected mode respond, otherwise 503 |
| `/api/waitlist` | Waitlist sign-up and count (the only data routes open in waitlist mode) |
| `/api/auth` | Send and verify OTP, role assignment |
| `/api/trips` | Estimate, create, accept, decline, status transitions, active/pending lookup, contact, rating |
| `/api/drivers` | Registration, location, online status, profile, push token, trip history |
| `/api/riders` | Profile, push token, trip history |
| `/api/explore` | Places to visit, optionally filtered by category |

## Deployment

- **Backend:** the root `Dockerfile` builds only `backend/` on `node:24-alpine`. A build stage compiles TypeScript, and the runtime stage installs production dependencies only and runs `node dist/index.js` as the non-root `node` user. `railway.toml` points Railway at that Dockerfile with a `/ready` check and restart-on-failure. `backend/railway.toml` is a Nixpacks alternative for a service rooted in `backend/`. Set the backend variables above in the Railway dashboard.
- **Mobile builds:** supply `GOOGLE_MAPS_API_KEY` and `EXPO_PUBLIC_SUPABASE_ANON_KEY` in the selected EAS environment for each app. Use a restricted Maps key and a Supabase publishable key or legacy anon key. [The build guard](scripts/check-mobile.cjs) runs before dependency installation and rejects missing keys, placeholders and privileged Supabase keys. Both keys end up on the device. Verify Maps key rotation before distributing a build.
- **TestFlight without EAS credits:** `./ship.sh rider` or `./ship.sh driver` builds on a Mac and uploads to TestFlight. Copy `.ship-secrets.example` to `.ship-secrets` (gitignored); it needs `APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID` and `API_URL`.
- **Pitch deck:** pushes to `main` publish `pitchdeck/` to GitHub Pages once Pages is enabled for the repo (Settings → Pages → Source: GitHub Actions). Until then the workflow skips the deploy and leaves a notice saying so.

## Security notes

- Production requires `ALLOWED_ORIGINS` with explicit web origins.
- The backend refuses to start if `NODE_ENV=production` and `TEST_BYPASS_ENABLED=true`. That flag enables test logins, auto-approval of drivers and an unlimited dispatch radius, so it is for local development only.
- Global and per-route rate limits, per-phone OTP throttling, Helmet, request-size limits, and Zod validation on request bodies and queries.
- Row-level security on Supabase tables; waitlist-membership columns are not writable by clients.
- See `backend/SECURITY_AUDIT.md` for the findings and fixes from the April 2026 audit.
