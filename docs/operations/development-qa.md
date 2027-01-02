# Development, validation, and deployment

## Minimum inspection

Before making a change:

1. read `AGENTS.md`, the documentation index, and only the relevant domain context;
2. run `git status --short --branch` and review the existing diff;
3. read the models, permissions, services, serializers, views, types, components, and tests actually affected;
4. find all consumers before changing a contract;
5. identify the applicable invariants: zero, organization, permission, history, audit, and concurrency;
6. implement the change within scope, then review the full diff.

Preserve all existing changes. Do not automatically run a migration, an import, or a demo data seed: identify the target database first.

## Isolated backend

`config.test_settings` uses in-memory SQLite by default, but selects a fixed local QA PostgreSQL endpoint if `POLYPBASE_TEST_POSTGRES=1`. SQLite isolation is therefore not unconditional. The imported application settings load `backend/.env` with dotenv: this file can reintroduce a missing variable. In Windows PowerShell 5.1, assigning an empty string to `POSTGRES_DB` may remove the variable; that step alone does not protect commands using the default settings.

For ordinary SQLite tests, open a **disposable child PowerShell session** with `powershell -NoProfile`, then run the following from `backend/` in that session only:

```powershell
# Prevent backend/.env from being read and disable any inherited PostgreSQL opt-in.
$env:PYTHON_DOTENV_DISABLED = '1'
$env:POLYPBASE_TEST_POSTGRES = '0'
$env:POLYPBASE_DEMO = '0'
$env:DJANGO_DEBUG = '1'
$env:EMAIL_BACKEND = 'django.core.mail.backends.locmem.EmailBackend'
$env:EMAIL_DELIVERY_ENABLED = '0'

# Replace the module with the test for the domain you changed.
uv run python manage.py test apps.cultures.test_box_inventory_api --settings=config.test_settings
if ($LASTEXITCODE -ne 0) { throw 'Targeted SQLite tests failed' }


# Unconditionally select SQLite as the final override, even with an inherited PostgreSQL opt-in.
uv run python manage.py check --settings=config.preflight_settings
if ($LASTEXITCODE -ne 0) { throw 'Django configuration check failed' }
uv run python manage.py makemigrations --check --dry-run --settings=config.preflight_settings
if ($LASTEXITCODE -ne 0) { throw 'Migration drift check failed' }
```

`config.preflight_settings` explicitly overrides `DATABASES` to use in-memory SQLite after importing `config.test_settings`. This guarantee applies to Django's database selection; it does not mean that dotenv is not read or that a test launching its own PostgreSQL harness is a SQLite test. Close the child session after the checks, and immediately after a failure; do not modify profiles or environment files.

For full discovery as in CI, see [Backend tests](#découverte-des-tests-backend). Start from a verified local environment with no inherited `DEMO_*` variables, service credentials, or harness configuration. Selecting SQLite governs the Django database: some tests have their own prerequisites or opt-ins. Specialized PostgreSQL jobs have separate procedures.

**QA runner.** From the root, `./.agents/skills/polypbase-qa/scripts/run_checks.ps1` runs Git checks, `check` and `makemigrations --check --dry-run` under `config.preflight_settings`, followed by its backend test selection under `config.test_settings` and the frontend build. It forces `POLYPBASE_TEST_POSTGRES=0` while it runs and restores the previous value even on failure. The selection includes `apps.sharing` and `config.test_api_defaults`, but it does not use CI's discovery without test labels or run the PostgreSQL jobs or `npm run test:all`. The script does not disable dotenv itself: use the child session configured above, return to the root, and check the opt-ins before running it. For a limited change, prefer targeted checks.

Run targeted tests first. Expand to the full suite when a shared rule, permission, transaction, or cross-cutting API contract changes.

Findings that depend on PostgreSQL locks, constraints, or transactions must be reproduced on an isolated QA PostgreSQL instance. SQLite is not enough. This environment must be temporary, separate from Neon and production, and fully cleaned up afterward.

## Local QA with a PostgreSQL copy from the VM

**Run local QA against a local copy only: never against the VM, production, or Neon.** This procedure assumes a copy already restored and authorized for QA in the existing local container `polypbase-postgres-local`; it does not access the VM, extract data, or restore a copy. Verify that Docker uses the local engine, not a remote context. Do not replace this container with a `docker run` or recreate its volume.

**A disposable session is required.** Do not run this procedure in an existing work session. From the root of the intended checkout, open a dedicated child PowerShell process:

```powershell
powershell -NoProfile
```

Run all backend blocks below only in this child session. It inherits the starting environment, but changes to database, Django, host/CSRF, and `PUBLIC_BASE_URL` settings stay within this process and its children; they do not change the original session. Do not use `setx`, write to a profile, or persist these values. After any error, stop the procedure and close this session: do not continue with a partially configured environment.

From the root of the intended checkout, **in this dedicated child session**:

```powershell
Set-Location .\backend

# Discover only the initialized database and role names, never the password.
$containerEnv = docker inspect --format '{{range .Config.Env}}{{if or (eq (index (split . `=`) 0) `POSTGRES_DB`) (eq (index (split . `=`) 0) `POSTGRES_USER`)}}{{println .}}{{end}}{{end}}' polypbase-postgres-local
if ($LASTEXITCODE -ne 0) { throw 'Local container inspection failed' }
foreach ($name in @('POSTGRES_DB', 'POSTGRES_USER')) {
    $entry = $containerEnv | Where-Object { $_.StartsWith("${name}=") } | Select-Object -First 1
    if (-not $entry) { throw "Missing container variable: $name" }
    [Environment]::SetEnvironmentVariable($name, $entry.Substring($name.Length + 1), 'Process')
}
Remove-Variable containerEnv, entry

# Check configured bindings even when the existing container is stopped.
$configuredBindingsJson = docker inspect --format '{{json .HostConfig.PortBindings}}' polypbase-postgres-local
if ($LASTEXITCODE -ne 0) { throw 'Local PostgreSQL binding inspection failed' }
$configuredBindings = $configuredBindingsJson | ConvertFrom-Json -ErrorAction Stop
$postgresBindings = @($configuredBindings.PSObject.Properties | Where-Object { $_.Name -match '^5432/' })
if (-not $configuredBindings -or -not $configuredBindings.'5432/tcp') {
    throw 'No configured PostgreSQL TCP publication; stop QA'
}
foreach ($port in $postgresBindings) {
    if (-not $port.Value) { throw 'Missing explicit PostgreSQL host bindings; stop QA' }
    foreach ($hostBinding in $port.Value) {
        if ($hostBinding.HostIp -notin @('127.0.0.1', '::1')) {
            throw 'Configured PostgreSQL bindings must all be loopback; correct them separately before starting'
        }
    }
}
Remove-Variable configuredBindingsJson, configuredBindings, postgresBindings, port, hostBinding

docker start polypbase-postgres-local
if ($LASTEXITCODE -ne 0) { throw 'Local PostgreSQL container unavailable' }

# After startup, validate actual bindings and discover the host port.
$portBindings = docker port polypbase-postgres-local 5432
if ($LASTEXITCODE -ne 0) { throw 'Local PostgreSQL port unavailable' }
$portBindings
if (-not $portBindings -or @($portBindings | Where-Object { $_ -notmatch '^(127\.0\.0\.1|\[::1\]):[0-9]+$' }).Count -gt 0) {
    throw 'PostgreSQL must be published only on loopback; stop QA and correct the local binding separately'
}
$binding = $portBindings | Where-Object { $_ -match '^127\.0\.0\.1:[0-9]+$' } | Select-Object -First 1
if (-not $binding) { throw 'No IPv4 loopback PostgreSQL binding' }
$env:POSTGRES_HOST = '127.0.0.1'
$env:POSTGRES_PORT = ($binding -split ':')[-1]
$env:POSTGRES_SSLMODE = 'disable'
$env:DJANGO_DEBUG = 'True'
$env:DJANGO_SECRET_KEY = 'django-insecure-local-qa-only-never-production'
$env:DJANGO_SECURE_SSL_REDIRECT = '0'
$env:DJANGO_ALLOWED_HOSTS = 'localhost,127.0.0.1'
$env:DJANGO_CSRF_TRUSTED_ORIGINS = 'http://127.0.0.1:5173,http://localhost:5173'
$env:PUBLIC_BASE_URL = 'http://127.0.0.1:5173'

docker exec polypbase-postgres-local pg_isready -U $env:POSTGRES_USER -d $env:POSTGRES_DB
if ($LASTEXITCODE -ne 0) { throw 'Local PostgreSQL not ready; wait and repeat the readiness check before supplying credentials' }

# Supply the verified CURRENT password of the LOCAL role without echo/history.
$rolePassword = $null
$passwordBstr = [IntPtr]::Zero
try {
    $rolePassword = Read-Host 'Current verified LOCAL PostgreSQL role password' -AsSecureString
    if ($rolePassword.Length -eq 0) { throw 'Local role password required' }
    $passwordBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($rolePassword)
    $env:POSTGRES_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordBstr)
}
finally {
    if ($passwordBstr -ne [IntPtr]::Zero) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordBstr)
    }
    if ($null -ne $rolePassword) { $rolePassword.Dispose() }
    Remove-Variable rolePassword, passwordBstr -ErrorAction SilentlyContinue
}

uv run python manage.py check
if ($LASTEXITCODE -ne 0) { throw 'Django check failed' }
uv run python manage.py migrate --plan
if ($LASTEXITCODE -ne 0) { throw 'Migration plan unavailable' }
```

The JSON check of `HostConfig.PortBindings` reads no credentials and runs before startup: `docker port` can return nothing while the existing container is stopped. After `docker start`, checking the actual published ports supplies `POSTGRES_PORT`; password entry then waits for PostgreSQL readiness. If PostgreSQL is still starting, wait and resume at the `pg_isready` check without entering the secret before it succeeds. The DB/USER filter uses the `split` function supported by the [official Docker templates](https://docs.docker.com/engine/cli/formatting/#split); backtick-delimited Go strings in the single-quoted PowerShell argument avoid Windows native quoting issues. Only the two selected entries are returned, never `POSTGRES_PASSWORD`.

`Config.Env.POSTGRES_PASSWORD` describes how the container was initialized, not necessarily the current role password in PostgreSQL after a change or volume restore. Never treat it as authoritative. The discovered `POSTGRES_DB` and `POSTGRES_USER` names must also match the expected local copy. The operator must supply the current password from a verified local source; if it is unknown or authentication fails, stop and have access confirmed. No `ALTER ROLE`, password reset, or role change is part of this procedure. `pg_isready` checks readiness, not password validity; the migration plan then requires a real Django connection.

`DJANGO_DEBUG=True` sets `DEBUG=True` in the repository's current settings; the `DEBUG` environment variable alone is not used. Masked input does not put the secret into a command, its history, or a file. The BSTR is zeroed and freed and the `SecureString` disposed of in `finally`; however, conversion to an environment variable creates an in-memory string that cannot be guaranteed to be erased and is passed to Django/uv child processes. Do not display the environment, enable transcription, record the session, or publish passwords, `.env` files, dumps, data, or sensitive output. The Django key above is deliberately local and unsuitable for production. Process variables take precedence over `backend/.env`; do not read or copy that file. All published PostgreSQL ports must stay on loopback, never `0.0.0.0`, `[::]`, or a LAN address. Otherwise, stop before starting QA and have the binding corrected separately, without recreating the container or volume as part of this procedure.

**No automatic migrations.** If the schema is behind, stop before starting the server:

1. back up the local copy outside the repository in a protected location and verify that it can be restored;
2. inspect the pending migrations (`uv run python manage.py showmigrations --plan`), their operations, and their dependencies in the checkout;
3. diagnose the preconditions in read-only mode on this copy only, without changing measurements to satisfy a constraint;
4. apply only the explicitly approved local migrations, then rerun `check` and `migrate --plan`.

A diagnostic using the current models may itself fail due to a missing column or table: additive dependency migrations may be needed before that diagnostic. Inspect their safety and the current migration graph, then apply them only to the approved copy that was backed up. Do not turn a historical migration sequence into a permanent procedure, use `--fake` to hide a discrepancy, or modify existing migrations.

After validating the schema, start the backend **in the same session**, still from `backend/`:

```powershell
uv run python manage.py runserver 127.0.0.1:8000
```

In a second dedicated child PowerShell session (`powershell -NoProfile`), from the root of the **same checkout**:

```powershell
Set-Location .\frontend
npm run dev -- --host 127.0.0.1
```

Open `http://127.0.0.1:5173/`. The `dev` script starts Vite; here the option limits listening to the local machine (the Vite configuration otherwise listens on `0.0.0.0`). Its proxy points to Django on `127.0.0.1:8000`. Do not expose this copy through a public tunnel or run `seed_demo_data` on it. Keep automated tests on the isolated databases described above.

For a different development directory, only the checkout paths change: reuse the same container, but prepare new dedicated child sessions. Stop the previous servers before switching checkouts; QA writes and migrations affect the copy shared among development checkouts.

**Cleanup after QA or an error:** stop the servers with `Ctrl+C`, then quit both dedicated child sessions with `exit`. Do not remove or overwrite variables in the original session. Closing the sessions discards all process-level QA values — `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_SSLMODE`, `DJANGO_DEBUG`, `DJANGO_SECRET_KEY`, `DJANGO_SECURE_SSL_REDIRECT`, `DJANGO_ALLOWED_HOSTS`, `DJANGO_CSRF_TRUSTED_ORIGINS`, and `PUBLIC_BASE_URL` — without changing preexisting values in the original session. The temporary password-entry objects are already cleaned up by `finally`. Protect and then clean up local artifacts within the authorized scope, without removing the container or its volume.

### QA on a physical phone or tablet on a trusted LAN

This variant uses only the authorized local copy above. **No public tunnels or access to the VM, production, or Neon. PostgreSQL and Django stay on localhost; only Vite is accessible from the LAN.** The PC and the device must share a trusted private network without Wi-Fi client isolation. HTTP carries sessions and data unencrypted: do not use public or guest Wi-Fi or expose a copy whose authorization excludes this network. Limit any Windows firewall allowance to TCP port `5173`, the private profile, and the QA devices or subnet. Do not open `8000` or the PostgreSQL port or disable the firewall. Development servers are not a secure deployment.

**Additional configuration required for LAN use:** `npm run dev:lan` runs `vite --host 0.0.0.0` on the fixed port `5173` (`strictPort: true`). Even `npm run dev` listens on all interfaces by default in `vite.config.ts`; it does not switch back to localhost. The `/api`, `/accounts`, `/boites`, and `/bac` proxies target `http://127.0.0.1:8000` and do not configure `changeOrigin`, so the browser's LAN host reaches Django. The defaults for `DJANGO_ALLOWED_HOSTS` do not allow it. Vite accepts IP addresses; its `allowedHosts: ['.trycloudflare.com']` entry neither limits access to trusted clients nor allows all LAN DNS names. Use the PC's IPv4 address without a host wildcard or changes to version-controlled configuration.

Stop both servers (`Ctrl+C`). In the **already configured disposable backend child session**, from `backend/`, list the machine's addresses and select the one for the trusted LAN's Wi-Fi or Ethernet interface (not Docker, VPN, or loopback):

```powershell
Get-NetIPConfiguration
$lanAddress = Read-Host 'PC IPv4 address on the trusted QA LAN'
$parsedAddress = $null
if (-not [System.Net.IPAddress]::TryParse($lanAddress, [ref]$parsedAddress) -or
    $parsedAddress.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork -or
    [System.Net.IPAddress]::IsLoopback($parsedAddress) -or
    $lanAddress -eq '0.0.0.0') {
    throw 'Select the actual PC IPv4 address shown for the trusted LAN interface'
}
$lanOrigin = "http://${lanAddress}:5173"
$env:DJANGO_ALLOWED_HOSTS = "localhost,127.0.0.1,$lanAddress"
$env:DJANGO_CSRF_TRUSTED_ORIGINS = "http://127.0.0.1:5173,http://localhost:5173,$lanOrigin"
$env:PUBLIC_BASE_URL = $lanOrigin
$lanOrigin
uv run python manage.py runserver 127.0.0.1:8000
```

Validating the format does not prove that the address belongs to the PC or that the network is trusted: verify the selection in the `Get-NetIPConfiguration` output. Keep `DJANGO_DEBUG=True` and the other local variables prepared above. The CSRF origin contains the scheme and port; allowed hosts do not. Setting them explicitly avoids inheriting production or tunnel values. Do not disable the CSRF middleware. The frontend sends session cookies and `X-CSRFToken` to the Vite proxy via same-origin paths; the phone does not need direct access to Django or additional CORS configuration. In DEBUG mode, cookies are not forced to use HTTPS. Sign in on the LAN origin: a session opened on `127.0.0.1` on the PC is not the session for the LAN address. `PUBLIC_BASE_URL` makes new QR links accessible to the phone; previously generated labels do not change.

In the second session, from `frontend/` in the same checkout:

```powershell
npm run dev:lan
```

On the device, open the origin displayed by `$lanOrigin` and verify that it matches the network address reported by Vite. On the phone, `localhost`/`127.0.0.1` means **the phone**, not the PC. Check sign-in, the active organization, navigation, manual search, empty/zero/error states, and authorized touch interactions on the copy. On tablets, Administration must remain hidden and its URLs must redirect to `/`. For `DisallowedHost`/400, check the allowed IPv4 address; for a CSRF 403, check the exact origin and session rather than removing protections. If Vite is unreachable, check the address, network, isolation, and private firewall rule.

**Camera limitation:** `http://` on a LAN address is not normally a secure context, in Safari on iPhone/iPad or in other mobile browsers. `TabletQrScanner` explicitly rejects an insecure context or the absence of `getUserMedia`. This HTTP QA covers the interface and manual search, **not camera-based QR scanning**. `camera=(self)` on the Django side does not replace HTTPS. Camera validation would require an approved local HTTPS setup with a certificate trusted by the device, which this configuration does not provide. Do not invent a TLS procedure here, bypass browser protections, or use the README's tunnel or production suggestions for this copy.

**Returning to localhost during QA:** stop both servers, then restore the localhost QA values below in the dedicated backend child session. This is neither final cleanup nor a restoration of the starting environment: that environment remains intact in the original session. Do not remove the password before restarting Django.

```powershell
$env:DJANGO_ALLOWED_HOSTS = 'localhost,127.0.0.1'
$env:DJANGO_CSRF_TRUSTED_ORIGINS = 'http://127.0.0.1:5173,http://localhost:5173'
$env:PUBLIC_BASE_URL = 'http://127.0.0.1:5173'
Remove-Variable lanAddress, parsedAddress, lanOrigin -ErrorAction SilentlyContinue
uv run python manage.py runserver 127.0.0.1:8000
```

In the frontend session, rerun `npm run dev -- --host 127.0.0.1` and open `http://127.0.0.1:5173/` on the PC. Remove any temporary firewall allowances created for LAN QA. When finished or after an error, follow the cleanup above: stop the servers and exit both disposable child sessions without touching variables in the original session.

## i18n checks

From the root, without Django or database access:

```powershell
# Check the version-controlled MO files before generating anything
uv run --frozen python -B scripts/compile_django_messages.py --check
uv run --frozen python -B scripts/check_i18n.py
uv run --frozen python -B -m unittest discover -s scripts -p test_compile_django_messages.py
uv run --frozen python -B -m unittest discover -s scripts -p test_check_i18n.py
```

Do not discover all `scripts/test_*.py` files indiscriminately: other QA scripts have PostgreSQL prerequisites unrelated to i18n. The two suites above are targeted, do not use a database, and use only temporary files for their fixtures.

After authorized changes to the PO files, generate the MO files locally with `uv run --frozen python scripts/compile_django_messages.py`, then rerun `--check`. The compiler validates every catalog before writing and explicitly rejects unsupported plurals, contexts, and fuzzy entries. CI generates nothing, so it detects missing or stale MO files. The checker reports raw missing entries separately from explicitly deferred entries: passing validation does not mean language coverage is complete. Django coverage exceptions use exact, catalog-local decisions in `backend/locale/coverage-exception-evidence.csv`, not the legacy translation register.

From `backend/`, run the FR/EN runtime tests without a database:

```powershell
uv run --frozen python manage.py test apps.accounts.test_i18n --settings=config.test_settings
```

The isolated Django suite also discovers these runtime tests. From `frontend/`, run:

```powershell
npm run check:i18n-sections -- --delta
npm run test:i18n
npm run check:i18n-usage
```

The section checker validates catalog and sidecar structure and reports stale source hashes as warnings. `--delta` also checks previously validated values against the merge base of `HEAD` and `origin/main`; make sure `origin/main` and its history are available. `npm run test:all` runs the delta check before discovering test files. The targeted `test:i18n` covers section and catalog integrity, types, Japanese fallback, and the usage detector. The usage check reports statically detectable references; investigate before removing a key. See the [translation review workflow](../reference/terminology-i18n.md#frontend-review-workflow) for status rules.

## Frontend

Run from `frontend/`.

For full validation:

```powershell
npm run test:all
npm run typecheck
npm run build
```

For targeted validation, use the command for the relevant area rather than rerunning these tests after `test:all`:

```powershell
npm run test:api
npm run test:charts
npm run test:inventory
npm run check:css
```

`npm run test:all` runs the Vitest component suite (see below), then discovers `frontend/scripts/test-*.mjs` files and runs them with the Node runner, including in CI. Static imports between test modules define the groups: each module runs once, preserving isolation between entry points. The command rejects an empty suite, a cycle with no entry point, or a module shared across groups rather than omitting or duplicating tests. Modules added to that Node suite must follow this convention and use direct static imports between sibling files; helpers and the CSS check are not part of discovery. Concurrency is limited to two processes to cap resource use by the TypeScript/VM harnesses. The existing targeted commands remain available.

### Component render tests (Vitest)

New component tests render the component instead of reading its source. They use Vitest with Testing Library under jsdom:

- Run `npm run test:unit` from `frontend/`; it also runs as part of `npm run test:all` and the CI `Frontend checks` job. `vitest.config.ts` reuses the application Vite config, so tests compile components exactly as the build does, and test files live under `src/` and are type-checked by the same strict `tsc --noEmit` pass.
- Place each test next to its component as `<Component>.test.tsx` (for example `src/components/SegmentedControl.test.tsx`); shared test helpers go in `src/test/`. Import `describe`, `it`, and `expect` from `vitest`; globals stay off, and `src/test/setup.ts` unmounts between tests.
- Query by role and accessible name (`screen.getByRole`, `getByRole('group', { name })`, `getByLabelText`) instead of CSS classes or source text. Drive the keyboard and pointer with `@testing-library/user-event` (`user.keyboard`, `user.click`) rather than synthetic events, so tests cover focus and tabbing behavior.
- For components that receive translated copy, render through `renderWithLocale(language, (t) => ...)` from `src/test/renderWithLocale.ts` and assert the text of that locale, so tests verify what users see without hard-coding copy.
- No snapshot tests: assert observable behavior (roles, labels, focus, values, callbacks), never markup, so refactors do not churn snapshots.

`npm run build` reruns the CSS and TypeScript checks before the Vite build. The targeted scripts cover API error handling, chart windows, and Inventaire logic, respectively; they do not replace browser QA for visual interactions.

For a substantial change, use a real browser to verify the affected device types, loading, empty, error, and zero states, and keyboard and touch interactions. Do not leave behind screenshots, servers, databases, or temporary QA settings.

### Required Chromium regressions

From `frontend/` with Node 22 and `npm ci` complete, run
`npx playwright install --only-shell chromium`, then
`node scripts/run-browser-regressions.mjs`. The suite uses synthetic API
responses and does not start Django or use a database. It covers Labels
selection and keyboard access, real Chromium PDFs, and non-color indicators
for phone navigation and the chart legend. The `Frontend browser checks` job installs the
Linux browser dependencies, runs in parallel with the other frontend checks,
and reports verified execution to `ci-ok` when the frontend path filter selects
it. The pixel baseline below is separate and runs on demand.

### Movement actions against the real API

The box sheet's Admin movement actions have an on-demand check against Django:
with the locked Python environment and Chromium installed, run
`node --test scripts/qa-movement-edit-browser.mjs` from `frontend/`. Like the
pixel baseline, it builds into a temporary directory and starts
`visual-baseline-server.py` on a loopback port with a fresh in-memory SQLite
database (`seed_demo_data --volume 2`), then builds the synthetic box history
through the real past insertion API. It is not part of the CI browser job,
which has no Django. Set `MOVEMENT_QA_CAPTURES` to a directory outside the
repository to save its 1440 px captures; never commit them.

### Missed records and movements against the real API

`node --test scripts/qa-missed-entries-browser.mjs` from `frontend/` checks the
missed-entry rows and dialogs of the box sheet the same way, at a fixed instant
of 6 January 2027. It passes `frontend/scripts/qa-missed-entries-fixture.py` as the
optional fifth argument of `visual-baseline-server.py`, which runs it after
the seed: the fixture plans the synthetic volume box on Mondays and removes
four of its records to leave a gap. It covers an Admin at 1440 and 1024 px, an
Admin on tablet and phone, a technician on tablet, and a viewer, the
"Ajouter" button on the tab line at the header buttons' size, and, by adding a
synthetic reconstructed movement to the history answer, that a long day range
keeps the Date column on desktop, tablet and phone. Set
`MISSED_QA_CAPTURES` to a directory outside the repository to save five
captures; never commit them.

### Tablet record against the real API

`node --test scripts/qa-tablet-record-browser.mjs` from `frontend/` checks the
weekly record on the box page the same way, at the fixed instant of 6 January
2027, with real touch input sent through Chromium DevTools. It passes
`frontend/scripts/qa-tablet-record-fixture.py` to `visual-baseline-server.py`,
which gives the synthetic volume box a long last comment. At 1024 x 768,
768 x 600, 768 x 1024 and 390 x 844 it covers the hold-to-save hint and slide
off, steppers under a scroll, tap and long press, the box code in the record
title, and 44 px touch areas. It ends the session through the logout endpoint
to check the record and move messages, then checks mouse and keyboard at
900 px and the unchanged desktop sizes. Saves that must not happen are
answered by a stub, so a failing check cannot record the week. Set
`TABLET_RECORD_QA_CAPTURES` to a directory outside the repository to save two
captures; never commit them.

### Pixel baseline with synthetic data

Install the locked dependencies (`uv sync --frozen` from the root and `npm ci`
from `frontend/`) and run `npx playwright install chromium` from `frontend/`.
With loopback port `18174` free, run from `frontend/`:

```sh
node scripts/visual-baseline.mjs record
node scripts/visual-baseline.mjs compare unchanged-1
node scripts/visual-baseline.mjs compare unchanged-2
```

Record before the change, then use a new comparison name after each commit.
Keep the same machine, OS fonts, and Playwright Chromium version. Each run builds
into a temporary directory, starts its own loopback Django server, and migrates
and seeds a fresh in-memory SQLite database (`seed_demo_data --volume 2`). The
browser and Django share a fixed date inside the seeded chart range. No existing
server, database, or `.env` is needed. The fixed port also keeps QR images stable.

The matrix uses 1440×1000 and 1024×800 desktop, 768×600 touch tablet, and 390×844
phone viewports, all at device scale factor 1. Screenshots use the actual
viewport to avoid compositor changes from beyond-viewport captures. The runner
also scrolls to the box and probe charts for separate captures.
Exports and Administration capture the redirect to Pilotage on touch layouts.
No regions are masked. The runner compares exact pixel values, writes per-case
counts to `report.json`, and writes a PNG to `diff/` for every changed case
under `.local-docs/visual-baseline/`. A nonzero count fails the run; do
not overwrite the reference to make a comparison pass. Do not commit the PNGs.

For the extended CSS-cleanup matrix, use these commands instead (`git` and `tar`
must be on `PATH`):

```sh
node scripts/visual-baseline.mjs record-extended
node scripts/visual-baseline.mjs compare-extended unchanged-1 --reference
node scripts/visual-baseline.mjs compare-extended unchanged-2 --reference
node scripts/visual-baseline.mjs compare-extended cleanup-head --coverage
```

Recording and `--reference` comparisons build and seed from a temporary
archive of `e3bbc19`, before any CSS cleanup. The runner checks the dependency
lockfiles before reusing local dependencies. Other comparisons build the
working checkout. The extended matrix includes native and popup print media,
seeded dialogs, a forced collection failure and retry, empty/selected results,
hover and keyboard focus, administration tabs, and phone/tablet navigation.
`--coverage` also saves per-viewport Chromium rule-match ranges. These are
positive evidence only: an unmatched rule can still be live in a different
viewport, accessibility mode, locale, role, or interaction state.
`--width` limits a comparison for diagnosis; it is not the full gate.

For Part 1b, use the separate `--adjusted` reference and add `--adjusted` to
both repeatability comparisons and the working-checkout comparison. This builds
unchanged `e3bbc19` application and CSS sources with the locally installed,
locked dependencies at `b16af49`. Install those dependencies with `npm ci` and
`uv sync --frozen`. The runner checks the archived source with TypeScript and
records the source revision, dependency commit, lockfile SHA-256 digests, and
runtime versions. It rejects a mismatched runtime and stores the adjusted
reference separately. The current adjusted reference also freezes Django's
`DateField(auto_now_add=True)` in the isolated server so Inventory creation
labels cannot change at midnight. The original and initial adjusted captures
remain evidence; neither is overwritten.

For an additive change that must match current `origin/main`, fetch `main` and
record a fresh extended reference instead of using the historical CSS-cleanup
reference. Both commands run from `frontend/`:

```sh
node scripts/visual-baseline.mjs record-extended --main
node scripts/visual-baseline.mjs compare-extended labo-net --main
```

`--main` keys the reference by the locally fetched `origin/main` SHA and compares
against the working checkout. Use a fresh run name for each comparison. To capture
only the styleguide, run `node scripts/visual-baseline.mjs styleguide`. That target
builds and serves static QA assets on loopback with no backend and saves both
specimen themes separately from app baselines.

Focused captures (such as `visual-baseline.mjs styleguide` and the Chromium
regression scripts) bind ephemeral free loopback ports (`port: 0`) and may run in
parallel on the same machine. A full local pixel recording or comparison with
`visual-baseline.mjs` binds fixed loopback port `18174` (so QR code images stay
identical) and must run alone on the machine.

#### Extended pixel proof on GitHub Actions

To prove a CSS branch without tying up a local PC—or to prove several CSS PRs in
parallel—run the separate manual workflow
[`.github/workflows/pixel-proof.yml`](../../.github/workflows/pixel-proof.yml).
It is not part of `ci-ok` and never runs on every push.

Start it from the **Actions → Pixel proof → Run workflow** button or with the
GitHub CLI, passing a same-repository branch name or pull request number (fork
PRs are rejected):

```sh
gh workflow run pixel-proof.yml -f target=refactor/css-example
gh workflow run pixel-proof.yml -f target=259
```

Each branch has its own concurrency group (one run per branch at a time; different
branches run in parallel on separate runners). Within a job, the runner records
the `origin/main` reference, compares `main` against itself, and compares the
target branch against `main` on the same Linux runner and Playwright Chromium
binary. Linux system fonts differ from Windows, so captures are never comparable
across operating systems; keeping all three phases on one runner guarantees
identical fonts.

How to read a run:

- **Job summary:** lists the exact tested SHAs of `main` and of the branch, total
  case counts, per-phase and per-width durations, print cases (`qr-label-native-print`
  and `label-sheet-print`) apart from screen cases, and any differing cases with
  exact pixel counts.
- **Validity gate:** a run is a valid proof only when `main` against itself is
  `0` across every case. If `main` against itself differs or fails to complete,
  the workflow stops before comparing the branch and marks the run
  **inconclusive** (not a branch failure).
- **Artifacts:** every run uploads `summary.json`, `summary.md`, and the phase
  `report.json` files with a 7-day retention. Whenever any case differs, the
  artifact also includes `reference.png`, `actual.png`, and `diff.png` for each
  differing case under `diffs/`.

## Performance sweep with synthetic data

Prepare a **disposable** instance with no real `.env`, no server-side outbound network access, and an explicitly verified local database. Do not use the production copy described above. On this migrated database only, run `seed_demo_data --volume 150` with the instance's isolated settings (and `--allow-non-debug` only if needed). The volume represents additional boxes with fictional series; rerunning does not add duplicates. Enable `POLYPBASE_LOG_SLOW_API=1` in the Django process: the log warns above 500 ms and reports the count and cumulative duration of SQL queries, without logging SQL or parameters. Disable it after measuring.

Serve the build and API on the same dedicated loopback origin, with the usual security headers. From `frontend/`, install Chromium (`npx playwright install chromium`) and supply `PERF_PASSWORD` or per-role demo passwords in the process environment. Example first pass:

```sh
npm run perf:sweep -- --synthetic --base-url http://127.0.0.1:18173 --box-code DEMO-VOL-0001 --zone-name 'Demo Volume 15 C' --roles admin --viewports desktop
```

Remove the filters to run the matrix of three roles and three widths (390, 820, and 1440 px). `--help` describes the filters, and `--skip-lighthouse` allows a quick pass. QA checks the redirect instead when administration is unavailable on touch screens. Keep screenshots and results under `.local-docs/`, out of Git. Lighthouse scores are local navigation measurements, and detected overlaps are clues to check in screenshots, not proof of compliance. Stop the server and remove the disposable database afterward.

## Git and review

From the root:

```powershell
git status --short --branch
git diff --stat
git diff
git diff --check
```

A multi-agent review is read-only by default. The reviewer reads the relevant invariants, inspects the diff and tests, then reports issues by severity. A fix requires a separate request. Avoid having two agents edit the same files.

Before making a requested commit, verify that every file is in scope and no local artifacts are included. Do not commit, push, or deploy without an explicit request.

## Local dev, test and check commands

`scripts/dev.ps1` groups the local workflow and reuses the CI scripts, so a local run and CI always agree. Run it from the repository root with PowerShell (`pwsh` or Windows PowerShell 5.1), or from Git Bash with `powershell -File scripts/dev.ps1 ...`:

- `dev.ps1` (no mode) starts the backend dev server (Django on `http://127.0.0.1:8000`) and the frontend dev server (Vite on `http://127.0.0.1:5173`, restricted to localhost). Stop both with Ctrl+C. The backend uses its usual local settings.
- `dev.ps1 test` runs the tests related to the files changed versus the merge base with `origin/main`, using the same selection as CI (`scripts/ci_changes.py`): frontend tests (`npm run test:all`) when frontend files changed, backend tests for the changed apps (or both shards via `scripts/run_backend_test_shard.py` for configuration-level changes), unit tests for changed `scripts/test_*.py` files, and `deploy/tests` for deployment script changes. The PostgreSQL CI suite is not run here; it needs the disposable instance described above.
- `dev.ps1 check` runs a subset of the CI checks, on the changed files and commits versus `origin/main`: commit headlines (`scripts/check_commit_messages.py`), the changed-lines lint and format gate (`scripts/check_changed_quality.py`, see below), `tsc` (`npm run typecheck`, when frontend files changed), the glossary guard (`npm run check:i18n-glossary`), the docs check (`scripts/check_docs.py`), and the audit catalogue guard (`scripts/check_audit_catalogue.py`, `scripts/check_audit_insertions.py` and their `scripts/test_check_audit_*.py` tests, exactly as the CI "Audit catalogue guard" job). It does not run the other CI checks: `gen_api_doc.py --check` and `sync_agent_skills.py --check`, the CSS check and the production build (`check:css`, `vite build`), the lazy-chunk and inline-script build checks, the frontend and backend test suites, or the CI unit tests of the check scripts themselves. The PR title cannot be checked locally — it only exists once the PR is opened — so only commit headlines are checked here; CI checks the PR title on `pull_request` events.
- `dev.ps1 check -Fast` runs only the fast part: commit headlines plus changed-file quality.

Each failed check names the check and how to fix it.

### Changed-lines lint gate

`scripts/check_changed_quality.py` (CI's `changed-quality` job, and `dev.ps1 check`/`check -Fast` through the pre-push hook) separates formatting from linting:

- **Formatting is whole-file.** `ruff format --check` and Biome's formatter run over every changed file, so format drift anywhere in a touched file fails the gate, even on lines the change did not touch. The tree is formatted, so this stays cheap and keeps it that way.
- **Lint fails only on changed lines.** `ruff check` and Biome lint report their diagnostics as JSON, and a diagnostic fails the gate only when the line it points at is one the pull request really added or modified. Diagnostics on untouched lines of a touched file are pre-existing lint debt: the summary reports them as a warning with a count, and they never fail the gate.

The changed lines come from the pull request's diff (merge base of the PR base and HEAD, to HEAD, `git diff -U0`), with two special cases:

- Every line of a new file counts as changed; new files are never filtered.
- Commits listed in `.git-blame-ignore-revs` are mechanical: lines changed only by such a commit do not count. When one of them is in the PR's commit range, the gate re-examines the added lines with `git blame --ignore-revs-file` and keeps only the lines a real PR commit touched. The list is read from the base commit only (`git show <base>:.git-blame-ignore-revs`), never from the PR head, and entries must be full 40-character SHAs, so a PR cannot exclude its own commits and adding an entry needs its own reviewed PR. If the file is absent at the base, or an entry is not a full SHA or does not resolve, nothing is excluded and every added line counts.

Tool output that is not readable JSON, diagnostics that name a file outside the checked batch, or diagnostics the tool did not print fail the gate instead of letting it pass partially.

### Line endings on Windows checkouts

On Windows with `core.autocrlf=true`, working-tree text files have CRLF endings while the committed blobs and CI are LF. `scripts/check_changed_quality.py` reads each changed frontend file and passes Biome `--line-ending=crlf` or `--line-ending=lf` to match the working tree, so `dev.ps1 check` and the pre-push hook give the same Biome result as CI: a correctly formatted CRLF file passes, and a genuinely misformatted file still fails. Ruff needs no equivalent option: `ruff format` preserves each file's own line ending, so CRLF files are already checked like CI's LF checkout. This involves no `.gitattributes` or CI change, and no file is ever reformatted to pass.

### Pre-push hook

`scripts/install-hooks.ps1` installs an opt-in pre-push hook for the clone:

```powershell
.\scripts\install-hooks.ps1                 # PowerShell
powershell -File scripts/install-hooks.ps1 # Git Bash
```

It sets `core.hooksPath` to `.githooks`, so Git runs `.githooks/pre-push` before every push. The hook is a POSIX shell script: it works when Git for Windows runs hooks through its bundled shell and when you run it from bash. It runs `dev.ps1 check -Fast` (commit headlines plus changed-file quality) and prints how to bypass a single push: `git push --no-verify`. `.\scripts\install-hooks.ps1 -Remove` restores the default hooks directory.

The end-to-end test `scripts/test_dev_ps1.py` proves that a commit with an invalid headline makes both `dev.ps1 check` and the hook fail, and that a valid headline passes the fast check. It also runs in CI, in the Deployment script checks job (the one with a PowerShell runtime), whenever `scripts/dev.ps1`, `scripts/install-hooks.ps1`, `scripts/test_dev_ps1.py` or `.githooks/` change:

```powershell
uv run --frozen python -B -m unittest discover -s scripts -p test_dev_ps1.py
```

## Updating a branch after the frontend format commit

The whole frontend was formatted once with Biome (`frontend/biome.json`). Its commit is listed in `.git-blame-ignore-revs`; run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once per clone so `git blame` skips it.

A branch started before that commit conflicts wherever it changed a reformatted file. Merge `origin/main`; never rebase:

1. `git fetch origin`, then merge `main` as it was just before the format commit, resolving any real conflicts as usual: `git merge <format-sha>^`, where `<format-sha>` is the SHA in `.git-blame-ignore-revs`.
2. `git merge origin/main`. For each conflicted frontend file, take your own branch's version (`git checkout --ours -- <file>`), then from `frontend/` run `npx biome format --write <file>` with the repo config and `git add` it. Taking your side is only safe when the format commit is the sole change `main` made to that file since step 1: if `git log --oneline HEAD..MERGE_HEAD -- <file>` lists any other commit, resolve that file by hand.
3. Format the other frontend files your branch changes too (`git diff --name-only origin/main...HEAD -- frontend`): a cleanly merged hunk can keep the old layout, and the CI changed-file gate checks whole files.
4. Run the tests (`npm run test:all` and `npm run typecheck` from `frontend/`, or `scripts/dev.ps1 test`), then commit the merge.

## Migrations and existing data

Before adding a constraint to existing data, check in read-only mode whether the data meets the invariant. Never automatically correct scientific data to make a migration pass.


<a name="découverte-des-tests-backend"></a>

## Backend test discovery

- From `backend/`, run `uv run python manage.py test --settings=config.test_settings --noinput` for Django test discovery; add a module (for example, `apps.sharing`) for a targeted check.
- In CI, `scripts/run_backend_test_shard.py` performs the same label-free discovery for the two backend shard jobs and fails the job when any test module cannot be imported, so a broken import can never pass silently.
- Run `check` and `makemigrations --check --dry-run` with `--settings=config.preflight_settings` in the same verified child session.
- Skipping PostgreSQL tests does not validate PostgreSQL locks, constraints, or migrations. The `backend-postgres` job in the [single workflow](../../.github/workflows/ci.yml) runs its targeted suites against a disposable PostgreSQL 18 service.
- For a cross-cutting change, check permission denials, audit, and rollback. For measurements, cover zero, missing values, concurrency, and weekly conflicts.

On PRs, `changes` selects frontend, backend, PostgreSQL, and deployment checks based on the diff. Documentation and the bundle are always checked. On every push to `main`, all jobs are selected without checking paths, even for a documentation change. In particular, deployment requires `Frontend checks` and `Backend checks` to succeed for the exact commit. Frontend tests, build, and Chromium regressions run in parallel, as do the cultures and remaining backend shards. `ci-ok` waits for all selected jobs. SQLite discovery uses two processes per shard, and frontend test workers are capped at the four vCPUs of the GitHub-hosted runner. PostgreSQL regression tests remain isolated in a separate job. In `main` branch protection, require only `ci-ok`: jobs skipped by the filter are not failures.

See the separate [deployment procedure](deployment-operations.md); these checks do not authorize any action on the VM.
