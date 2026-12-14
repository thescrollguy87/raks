# Secrets & Sensitive-Data Findings

Prepared alongside `RosterPro_Functionality_Document.md`. This file exists specifically so that no finding of this kind needs to appear in the main functionality document. Every value below is masked — none of the real values appear anywhere in this file or in the document.

## 1. Hardcoded secrets (API keys, passwords, tokens, connection strings)

**Result: none found.** The whole repository (`rosterpro-platform/backend`, `rosterpro-platform/frontend`, and root-level files such as `render.yaml`) was searched for:

- API keys (common patterns such as `sk-`, `AIza`, `ghp_`, `xox[bp]-`) — none found.
- Hardcoded passwords as literal strings in application code — none found. (Test files contain obviously synthetic fixture passwords such as `GoodPass123` — these are test data, not real secrets, and are not listed here.)
- Database/connection strings with real-looking embedded credentials — none found. `.env.example` contains only a well-known, intentionally public **local-development default** (`localhost` only — not a reachable production value):
  - File: `rosterpro-platform/backend/.env.example`
  - Masked value: `post****ro:ros****rd@localhost:5432/rosterpro` (a `localhost` connection string, not a real server)
- JWT/session/encryption signing secrets — none found as literal values. `.env.example` only shows explicit placeholder text, never a real value:
  - File: `rosterpro-platform/backend/.env.example`
  - Entries: `JWT_ACCESS_SECRET=repl****ing`, `JWT_REFRESH_SECRET=repl****ing`, `MFA_ENCRYPTION_KEY=repl****ing` (all literally the placeholder text "replace-with-a-long-random-string", not a real key)
- Render deploy hook URLs / webhook URLs with embedded tokens — none found.
- AWS/GCP/Azure cloud credentials, S3 bucket credentials — none found.
- A real (non-`.example`) `.env` file tracked in git, now or at any point in this repository's history — none found. Confirmed with a full history search (`git log --all -- '*.env' '.env'`), not just a check of the current files.

**Conclusion:** no hardcoded secret of any kind was found anywhere in the codebase, current or historical. Every sensitive value the application needs is supplied through environment variables at deploy time (set via Render's dashboard), never written into the source code itself.

## 2. Personal data found committed to source control (not a "secret," but flagged as a related finding)

**`rosterpro-platform/backend/scripts/amd-real-data.json`** is tracked in git and contains **real personal data**: real staff full names, real employee IDs, real company email addresses, and real shift-history data for a named real-world roster month. No credentials or secrets were found inside this file — the concern is personal data, not a credential leak.

The script that reads this file, `rosterpro-platform/backend/scripts/migrate-amd-real-data.js`, is confirmed to be a **standalone, manually-invoked one-off migration tool** — it is not referenced in `render.yaml`'s build/deploy pipeline and is not registered as an `npm` script, so it never runs automatically.

**Recommendation:** this is worth raising with IT/compliance as a real data-handling item, separate from the clean secrets-scan result above. Typical next steps would be: removing the file from the current codebase (and, if required by policy, from git history as well, which is a more involved operation), and confirming whether this migration has already been run against the live database or is still pending.

## 3. Dependency license audit (for Section 12 of the functionality document)

No dependency with a GPL, AGPL, SSPL, or other commercial-use-restrictive license was found. See Section 12 of the main document for the full list — every checked dependency is MIT, Apache-2.0, or ISC licensed.
