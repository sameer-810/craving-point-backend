# Craving Point Backend

Node.js and Express API for the Craving Point restaurant POS. It uses MongoDB for restaurant accounts and operational state, JWT authentication, Cloudinary for menu photos, email backups, and optional Twilio customer messages.

## What is included

- Platform administrator login and multi-restaurant account management, including activation, subscriptions, credentials, and platform settings.
- Restaurant owner and staff authentication, password changes, role checks, per-restaurant access, and staff account management.
- Restaurant profile and application state APIs for POS data such as menu, orders, inventory, reports, and settings.
- Menu photo uploads go to Cloudinary; MongoDB stores only the resulting image URLs. Legacy MongoDB image records are moved to Cloudinary on startup when credentials are configured.
- UPI payment QR generation and subscription status/activation endpoints.
- Owner-authorized daily Google Drive and Gmail backups, restoration, and 30-day archival of finished bills after both destinations confirm the same database revision.
- Optional SMS and WhatsApp order/reservation confirmations through Twilio.
- Printer discovery and test/receipt printing routes, with an ESC/POS printer service.
- Request hardening with Helmet, CORS allowlisting, MongoDB input sanitization, authentication, and throttling on selected routes.
- Jest tests for validation, subscriptions, state synchronization, staff saves, middleware, summaries, and backups.

The API records payment status entered by staff; it does not process or verify card/UPI payments. Marketplace orders can be recorded, but live aggregator connections are not included.

## Run locally

Requires Node.js 20 or newer and a reachable MongoDB database.

1. Copy `.env.example` to `.env` and set the required values.
2. Run `npm install`.
3. Run `npm start`.
4. Check `http://localhost:10000/health`.

Required environment variables: `MONGODB_URI`, `JWT_SECRET` (at least 32 characters), `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD`, and `FRONTEND_ORIGIN` (one or more exact HTTPS origins, comma separated). Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` in Render and local `.env` to enable photo uploads and migration of legacy photos. Uploads fail rather than saving photo bytes in MongoDB if Cloudinary is unavailable. See `.env.example` for SMTP, Twilio, and scheduled backup settings. Never commit `.env` or production secrets.

## Daily Google Drive and Gmail backups

1. In Google Cloud Console, enable the Google Drive and Gmail APIs and create an OAuth web application client.
2. Register the exact authorized redirect URI `https://craving-point-backend.onrender.com/api/backup/drive/callback`.
3. Set `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, and `GOOGLE_DRIVE_REDIRECT_URI` in the Render service environment. Configure the OAuth consent screen for the intended users and publish it for long-lived offline authorization.
4. In the POS owner account, open Backup, connect the Google account and authorize the app's Drive file and Gmail-send permissions. Save the backup recipient email. Use the two send-now controls to verify both destinations.
5. Set the daily time under Backup → Backup schedule. The default is 02:00 India time. The server checks every minute while awake and retries failed copies. Keep the external keep-alive enabled if the hosting plan sleeps. Backup settings show the last automatic deliveries and the last authenticated `/api/cron/daily-backup` trigger. A keep-alive request to the home URL does not count as a backup trigger. Gmail sends over HTTPS, so it can work on Render Free services without SMTP access.

The full backup file contains the live POS data and Cloudinary photo links. Drive stores the JSON files in a Craving Point POS backups folder. In Backup, restore the latest Drive backup or import a JSON attachment downloaded from Gmail. Completed bills older than 30 days are archived into day totals only after both destinations confirm an exact database snapshot. Open or unpaid bills stay until finished. Older detailed bills remain in the earlier backup files.

## Project files

- `server-v2.js` — active Express API and route definitions.
- `server.js` — compatibility entry point that loads `server-v2.js`.
- `lib/` — validation, subscription, state/image synchronization, staff save, daily summary, and automatic backup helpers.
- `print-service.js` — ESC/POS thermal printer service.
- `test-printer.js` — printer test utility.
- `__tests__/` — Jest test suite.
- `render.yaml` — Render web service blueprint.

## Commands

- `npm start` — start the API.
- `npm test` — run the Jest test suite.

The service listens on `PORT` (default `10000`) and exposes `/health` for health checks.
