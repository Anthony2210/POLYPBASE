# Organizations, accounts, and permissions

## Current model

`Organization` represents the institution that owns a workspace. A user can have an active `OrganizationMembership` in several institutions, with a separate role in each:

- `admin`: administer the active institution;
- `lab_technician`: write laboratory data;
- `viewer`: read-only access.

Responsable is not a fourth role. It is an institution-level privilege held by an Admin membership: `role="admin"` and `is_responsable=True`. A database constraint prevents this privilege from being retained with another role. No existing Admin is designated automatically.

An active Responsable retains all Admin capabilities and can also invite, promote, demote, activate, or deactivate ordinary Admins in their institution, subject to protections for the last active Admin. An ordinary Admin still manages Techniciens and Lecteurs but cannot appoint or modify another Admin. No product user can grant the Responsable privilege or modify a membership that holds it through the generic endpoint.

An active Responsable can relinquish only their own privilege, and only when another active membership with `role="admin"` and `is_responsable=True` already exists in the same institution. The operation preserves their Admin role, locks the institution, and writes the audit entry in the same transaction. Product behavior for inactive Responsables is deliberately undecided; they do not count for this operation, and generic mutations affecting them remain blocked.

The Django superuser is a technical mechanism, not a product role to reproduce in the interface. It retains explicit break-glass access for ordinary memberships. Forcibly granting or removing the Responsable privilege uses the controlled `set_institution_responsable` command, never the product interface or the read-only `ModelAdmin`.

Accounts use Django sessions, which last two weeks and are extended on each authenticated request. Sign-in, invitation, and password recovery workflows live in `backend/apps/accounts/`; email transport configuration comes from the environment. An invitation or password reset link is an access secret for as long as it is valid and must never appear in logs or documentation.

Sign-in and password recovery are hardened against account enumeration and remote lockout. `POST /api/auth/password-reset/` answers `204` with an empty body whether or not the address has an account, and never waits for the email send: the reset email is queued on a bounded worker pool (`password_emails.py`), because there is no task queue in this deployment and a worker thread is the simplest testable mechanism. The worker resolves the submitted address to an account, so the request path performs no account-dependent query at all. When the pending queue is saturated (100 pending) or the submission fails, the endpoint answers a uniform `503` with `Retry-After` (reusing the localized retry-later message) for known and unknown addresses alike — saturation never masquerades as a normal `204`. Invitation emails stay synchronous on purpose: their send result drives the admin transaction rollback. Failed sign-ins are counted in `AuthenticationThrottle` per client IP (`login_ip` scope) and per (client, username) pair (`login_client_account` scope); the account alone is never a throttle key, so failures from one client cannot lock the account for the real user on another client. Admission is atomic (one transaction, row lock) and takes a temporary reservation (`reserved_count`): in-flight reservations count against the key's budget, so at most the configured limit of requests per key are admitted concurrently and the excess is refused at admission with `429` and `Retry-After` (the window reset) without recording anything. The password check runs while admitted, and only a failed password converts the reservation into a committed failure, so successful sign-ins never consume the shared-IP budget and never reset other users' accumulated failures. Reaching the failure limit blocks that key for the configured duration, doubled per consecutive block (`block_count`) up to the `*_MAX_BLOCK_SECONDS` cap, and further attempts get `429` with `Retry-After`. A blocked IP is refused before the per-identifier scope is touched, so hammering from a blocked IP cannot create identifier rows, and expired rows are swept periodically in every scope on one shared schedule (active blocks and backoff memory are preserved). Every failed attempt also writes an `AuditLog` entry (action `login`, organization NULL) and a `Failed login attempt` server log line; the password is never recorded. The limits come from the `AUTH_LOGIN_*` and `AUTH_RESET_*` environment variables, with defaults in `config/settings.py`. Because the product decision is no account lockout, a distributed attack from many source IPs against one username is bounded only per IP and per (client, username) pair: every source gets the escalating block, but the aggregate across sources is not capped. That residual risk is an accepted limit. Possible future options if it ever becomes relevant: a global progressive delay on the submitted identifier, alerting on per-address failure thresholds (the audit and log entries already exist), or MFA (out of scope here).

Accepted limits of this design:

- Reset-timing parity is proven by an identical code path and an identical query count for known and unknown addresses, not by wall-clock timing tests, which are flaky in CI; no account-dependent work remains on the request path.
- The localized `503` saturation message (like the `429` one) currently falls back to English in Japanese, because the backend JA catalog is validated-only; this stays until the backend translation policy is aligned. The EN strings are AI-written pending the English reviewer.
- A queued reset email is lost if a worker stops abruptly between queueing and sending (no durable outbox); the user can simply request a new link.

## Institution creation and Responsable invitations

Backend implemented; screens, inviting an existing account into an existing institution, institution settings edits, data import, and per-institution box/strain code uniqueness (#236) remain separate changes. The institution-onboarding decisions of December 22, 2026 are recorded in [DECISIONS.md](../DECISIONS.md).

**Production guardrail:** `create_institution` and the institution creation endpoints **must not be used in production before box and strain codes become unique per institution (#236)**. Today `Box.global_code` and `Strain (species, code)` are still globally unique across institutions.

Implemented foundation and invitation backend:

- `create_institution(*, name, city, country, time_zone, actor)` validates a unique non-empty name, a non-empty city, an ISO 3166-1 alpha-2 country code from `apps.taxonomy.countries` (reusing the provenance country list), an explicit IANA time zone via `validate_institution_time_zone` (no silent `Europe/Paris` default), and an active persisted actor. It creates the empty `Organization` row and writes the `institution_created` audit row in one atomic transaction; any audit failure rolls back the creation. Nothing is copied from another institution, no membership is created, and the actor receives no access.
- `python manage.py create_institution --name ... --city ... --country ... --time-zone ... --actor-user-id ... [--apply]` is a dry run by default, requires an active Django superuser actor, prints the created institution ID on `--apply`, and never prints personal data.
- **Invisible platform privilege (`InstitutionCreatorPrivilege`):** granted and revoked only through `python manage.py set_institution_creator_privilege --user-id ... --actor-user-id ... (--grant | --revoke) [--apply]` (dry run by default, active superuser actor required, no personal data printed, audited with `institution_creator_privilege_granted` / `institution_creator_privilege_revoked` at `organization=None`, excluded from institution journals). No interface can grant or revoke it, it confers no membership or access to any institution, and no Django superuser bypass applies to the institution-invitation endpoints. `GET /api/profile/` exposes the read-only `can_create_institutions` flag to the signed-in user only.
- **Creation and pending invitations (`InstitutionInvitation`):** `POST /api/institution-invitations/` creates the empty `Organization` and one 7-day `InstitutionInvitation` atomically (reusing `create_institution` and writing `institution_created` + `institution_invitation_created`). A partial unique constraint enforces at most one open invitation per pending institution. Every active privilege holder can list (`GET /api/institution-invitations/`), resend, and cancel any pending invitation, regardless of who created it. No holder response reveals whether the invited email already has an account or exposes tokens or links.
- **Post-commit email delivery and resend:** invitation emails are sent strictly after commit in FR, EN, or JA chosen by the sender (default EN when omitted or `null`; invalid values refused with `400` before writing). Links use `{PUBLIC_BASE_URL}/institution-invitation#token=<token>`. The derived `<id>-<generation>-<digest>` token stays in the URL fragment (`InstitutionInvitationTokenGenerator`, no secret stored in DB, 7-day validity checked via `invitation_is_expired`). Creation (`201`) and resend (`200`) report delivery failures in the successful response as `delivery.status="failed"` with `delivery.error_code`, because the write already committed; `POST /api/institution-invitations/<id>/resend/` bumps `generation` (immediately invalidating every earlier link), extends validity by 7 days, optionally updates `email_language`, audits `institution_invitation_resent`, and retries delivery after commit. An email already in flight may still arrive with an invalid link; its result cannot overwrite the newer generation's delivery status. Member invitations (`AccountInvitation`, 24-hour validity) are unchanged.
- **Cancellation:** `POST /api/institution-invitations/<id>/cancel/` cancels an unaccepted invitation and deletes the `Organization` only when it is still empty across every domain relation; non-empty institutions are refused with `409 institution_not_empty`, and accepted institutions are refused with `409 invitation_already_accepted` (after acceptance, deactivation is by command only). Prior `AuditLog` rows on the cancelled institution are detached (`organization=None`) before deletion so audit history is preserved, and `institution_invitation_cancelled` is written at `organization=None`.
- **Public inspect and acceptance:** `POST /api/institution-invitations/inspect/` and `POST /api/institution-invitations/accept/` are CSRF-protected, `no-store`, and IP rate-limited via `AuthenticationThrottle` (`institution_invitation_ip` scope). Invalid, malformed, superseded, cancelled, or used links return `404 invitation_unavailable`; expired links return `410 invitation_expired`; a signed-in caller with a different email receives `403 invitation_recipient_mismatch`. Anonymous `inspect` performs zero account lookups and never reveals whether the invited email already has an account; only the person who signs in as that email sees `viewer_state="matching_account"`. An existing account must sign in as itself to accept (anonymous registration against an existing email returns `409 account_registration_unavailable` without consuming the invitation; Django superusers cannot accept as Responsable, `403 superuser_cannot_be_responsable`). While accepting, the invitee may correct `name`, `city`, `country`, and `time_zone`; acceptance creates the `admin` + `is_responsable=True` membership, locks `time_zone` permanently, and writes `institution_invitation_accepted`. Lock order across all flows is `Organization -> OrganizationMembership -> InstitutionInvitation -> User -> InstitutionCreatorPrivilege`.
- **Account registration conflict:** the `account_registration_unavailable` response requires a valid, open invitation token. The link is sent only to the invited address, and the recipient must be prompted to sign in rather than create a duplicate account.
- **New account names:** acceptance that creates an account requires nonblank `first_name` and `last_name` for every invitee. Missing, null, empty, or whitespace-only values return `400 invalid_request` with `errors.<field> = "required"` before any acceptance write. Successful new-account acceptance signs the user in automatically with a new session key. Signed-in accounts keep their existing names, including blank values.
- **Donation destinations:** pending (unaccepted) institutions are excluded from `GET /api/box-donations/destinations/` and refused by donation preflight/creation until accepted.
- **Migration path (`accounts.0017_institution_creation_invitations`):** ordinary (additive tables only, compatible with running code, PostgreSQL-locked guarded rollback refusing data loss when either table has rows).

Remaining planned items:

- Institution creation and acceptance screens (frontend).
- Box Local IDs and strain codes unique within an institution only (#236).
- Inviting an existing account into an existing institution.

## Invitations and team display

Administration > Équipe separates **Membres** and **Invitations**, now shown as separate lists on the same screen, with Invitations below Membres (fix `9199871`). An unaccepted invitation is a membership whose user still has an unusable password **and** for which there is proof of invitation (`unaccepted_invitation_q`, `invitations.py`): either the membership has an `AccountInvitation` row, or (for legacy cases) it has no such row, the user has never signed in, and the invitation API's “Member access created” audit entry identifies that exact membership and user in that institution. An unusable password alone does not prove an invitation: without that evidence, the account stays in Membres. An accepted invitation (password set through the link or through “mot de passe oublié”) moves to Membres. An invitation with an inactive membership or user currently appears in neither list (an open product question).

`AccountInvitation` (one row per membership, never containing a secret) stores `generation`, `issued_at`, and `expires_at`. The `<id invitation>-<generation>-<digest>` token covers the invitation, membership, institution, user (password hash and last sign-in), `generation`, and `issued_at`; resending increments `generation` and invalidates all previous links. The 24-hour validity period follows a single rule, `invitation_is_expired` (`tokens.py`): valid up to and including `expires_at`. API status, `can_resend`, and token validation all use it.

A legacy invitation has no recorded send time: it is exposed as `expired`, with a null `expires_at`, and can be resent immediately. No date is invented; its old links are no longer accepted. The exposed invitation ID is the membership ID.

Common lock order: `Organization` → `OrganizationMembership` → `AccountInvitation` → `User`. Creation, resending, membership edits, and invitation confirmation lock the institution first. Confirmation revalidates the token against the locked state before writing the password, so a link replaced while waiting fails. Confirmation through “mot de passe oublié” locks only `User` and does not require an invitation row.

`AccountInvitation.email_language` stores the email language the inviter chose for that invitation: `fr`, `en`, or `ja`, the interface languages. Member creation (`POST /api/accounts/members/`) and resend accept an optional `email_language`; a value outside these codes is refused with `400` before any write. Without one (absent or `null`), creation uses English and resend keeps the stored language. Rows created before the field existed, and legacy invitations without a row, use English. Invitation responses and the list return `email_language`. The choice applies to that invitation's emails only and never changes the invitee's interface preference. The email states the same facts in each language: account created, one-time link, valid 24 hours. The copy lives in `password_emails.py`, not in the Django catalogs, because the Japanese catalog holds only reviewer-validated strings; the Japanese email is pending review. Neither the audit nor the logs record the language, address, or link.

`GET /api/accounts/invitations/` and `POST /api/accounts/invitations/<id>/resend/` require an Admin in the active institution; resending an invitation for the Admin role requires a Responsable, with the check based on the current locked role. The resend operation rejects a still-valid or accepted invitation (409), sends the email within the transaction, writes a “Member invitation resent” `UPDATE` audit entry with no link or token, and responds using the mutation state. No response or audit entry exposes a UID, token, or link.

`OrganizationMembership.is_hidden_from_team` (false by default) hides a membership from the Membres and Invitations lists and therefore from their counts; resending by ID remains possible. This affects display only: roles, permissions, and protections for the last Admin or Responsable do not change. Only `set_team_membership_visibility` (dry run by default, superuser actor, exact membership IDs, audit) changes it; no name, domain, `is_staff`, or `is_superuser` is used as a heuristic.

## Portable technical identity

`Organization.portable_id` is an opaque, unique, non-null UUID that is not editable in ordinary workflows. New institutions automatically receive a `uuid.uuid4()`; migration `0002_organization_portable_id` assigns a separate random UUID to each existing institution without changing its primary key or relationships. Names, slugs, and codes are never used to derive or match this identity.

This field lays the groundwork for portable institution references in Transfer v2. It is not a permission, a biological identity (`GlobalStrainIdentity`), or a public routing identifier. Current serializers do not expose it or accept writes to it; forms and admin exclude it via `editable=False`. This does not guard against explicit technical writes through the ORM or SQL, which must preserve the established identity.

Restoring the same database preserves these UUIDs. An independently initialized institution receives its own UUID, even if its name matches another institution's. There is no special clone or restore workflow and no automatic matching.

The internal `create_source_package` service requires an authenticated, active actor with Admin authority in the explicitly selected source `Organization`, via `user_can_administer_organization` (existing superuser break-glass access is retained). It reloads the institution and filters boxes server-side. It rejects any source strain without a `GlobalStrainIdentity`; it does not create, infer, or attach that identity. Institution, transfer, and item UUIDs grant no rights; the structural parser verifies neither authorization nor authenticity. The package service remains internal: no endpoint exposes `2.0`/`2.1` packages. Whole-box donation proposals have a separate API. The destination resolver remains read-only. For a strain with a non-null institution and global identity, the database enforces at most one representation per `(organization, global_identity)`, without Species in the key; legacy cases with a NULL institution or global identity remain allowed. The readiness diagnostic is still available. The internal X allocator uses a persistent counter per Organization + Species + BiologicalProvenance (an explicit NULL is allowed), without materializing anything at the destination or accepting automatically.

## Active organization

The frontend keeps the selected organization ID and sends it in the `X-Organization-Id` header. The backend resolves this context in `backend/apps/accounts/permissions.py` and accepts it only if the user can actually access the requested institution.

This mechanism is only the starting point. Each endpoint must still scope the following on the server:

- lists and detail views;
- creation, updates, and deletion;
- client-supplied identifiers;
- relationships between objects;
- choices offered by serializers;
- aggregates, counts, and suggestions;
- exports and bulk actions.

Hiding a button or filtering a list in React does not protect the API. Django remains the source of truth for permissions. `/api/profile/` reports the read-only `admin_organization_ids` scope used by desktop Administration: active institutions where the account has an active Admin membership, or active institutions without the membership requirement for superusers. Individual endpoints still enforce their server-side rules.

Resolving a QR link and accessing protected QR SVG resources require the explicit context of the active `Organization`. Membership in another institution does not widen the box search when that institution is not the active context. `/bac/<id>/` is a login-protected relay, with no box lookup or SCAN audit entry; the API performs authorized resolution and preserves its SCAN audit entry, with no success audit entry for a denied cross-institution lookup. The frontend passes context to QR resources and discards stale scan and resource responses when the institution changes; camera scan behavior is unchanged.

The request generation guard prevents an old Organization response from overwriting a more recently selected context. It does not guarantee detail freshness within the same institution; M10.1 remains a local fix pending final review. See [`frontend-ux.md`](../archive/sources-fusion/context/frontend-ux.md). Failure to load the replacement context does not leave old institutional data displayed as current.

## Relationships and reference data

When a mutation links two objects, verify the scope on both sides. For example, a box must not be assigned a zone from another institution, even if its ID was supplied manually. The same care applies to transfers, members, probes, imports, and objects selected in bulk.

`Species` is a shared reference; `InstitutionSpecies` stores institution-specific names and WoRMS references. Shared reference data does not grant access to measurements or cultures. The historical resolution POST checks permissions and then returns `410`, without creating a profile, code, or audit entry.

Species pages have **two entries that render the same page**: Administration > Espèces keeps its Admin-only, desktop-only shell (layout and back navigation) around the shared page component, and a member-facing page at `/species/<id>` (shared reference ID) is served by institution-scoped member routes available to **every active member of the active institution** (viewer, technician, admin) on every device. Both show the same header (name + code, then strain/box counts) and the same strain blocks; Administration routes (`/api/admin/institution-species/...`) stay Admin-only, unchanged:

| Route | Behavior |
|---|---|
| `GET /api/species/<species_id>/` | Species detail: shared and local names, own code, WoRMS reference, counts, `capabilities`, and the eligible `strains`. 404 unless this institution uses the shared reference |
| `GET /api/species/<species_id>/strains/` | The species' eligible strains, scoped to the active institution |
| `GET /api/species/<species_id>/boxes/` | The institution's boxes of this species, in the ordinary list shape |
| `POST /api/species/<species_id>/strains/<strain_id>/boxes/` | Box creation from a strain; member-level route, never `/api/admin/` |

Reads carry server-computed `capabilities` (`can_add_box`, `can_add_strain`, `can_edit_species`, `can_use_worms`); the UI shows actions only from them, and no rule relies on the client. Role matrix:

| Role | Read detail/strains/boxes | `can_add_box` ("Nouvelle boîte") | `can_add_strain` / `can_edit_species` / `can_use_worms` |
|---|---|---|---|
| viewer (reader) | yes | no (403 on the write) | no |
| lab_technician | yes | yes | no |
| admin | yes | yes | yes |
| non-member / member of another institution | 403 | 403 | 403 |

On both entries, an admin's `can_add_strain` / `can_edit_species` / `can_use_worms` render as the page-header actions ("Ajouter une souche", "Nom scientifique et WoRMS"); the writes themselves stay on the Admin-only `/api/admin/` routes.

The write performs an explicit technician/admin role check, then delegates to the existing automatic box creation service (`create_automatic_box`: validations, audit, institution checks, `request_id` idempotency). The strain comes from the URL and must belong to the species and be eligible in the active institution. Species creation, strain creation, rename and WoRMS stay Admin-only through the `/api/admin/` routes. A shared Species ID is never permission to read another institution's data: without an own profile or recorded use in the active institution, the species is 404. See the [species API annex](annexes/institution-species-foundation.md).

Collection locations are an exception: `BiologicalProvenance` remains a shared table with no owner, but its visibility is limited by the institutional association `OrganizationProvenanceCode`. The GET endpoints `/api/taxonomy/biological-provenances/` and `/api/taxonomy/provenance-codes/` return only locations and BBB codes associated with the active institution. The two legacy POST endpoints are retired (405): creation without an assignment and claiming a historical row by ID are both prohibited. Institution-scoped strain creation atomically creates its new location and BBB code or reuses an existing association in the institution. Two institutions can register the same name independently. Unassigned rows are preserved without inventing owners. Details: [`../../backend/INSTITUTION_SPECIES_FOUNDATION.md`](annexes/institution-species-foundation.md).

`PartnerInstitution` and `SharingAgreement` grant no implicit cross-institution access. External sharing uses an individual `BoxReaderShare` managed by an active Admin of the source institution in its explicit context, with no superuser bypass. The invitation links a box to the invited email address and then to the active account that accepts it; reads recheck the recipient, status, and expiry of the grant. No membership or access to another institution's operational detail pages is created. The APIs remain in place; PR2 removed the React management and read screens. See [`BOX_READER_SHARING.md`](../archive/sources-fusion/backend/BOX_READER_SHARING.md).

Donation is separate: an active Admin of the source institution can propose a whole box to another eligible institution. Admins on both sides can view the authorized projection in their own context; the recipient gets neither access to the source history nor ownership. React supports sending and viewing; source-side cancellation is available in the API but not on screen. Acceptance is not exposed. **Superseded by the [December 7, 2026 donation decisions](imports-exports-transfers.md#whole-box-donations-between-institutions)**: a completed donation gives the recipient access to the history and ownership, the receiver may accept, refuse, or declare reception, and the former holder keeps access to the data from before the donation and can request access to records made later (the current holder accepts once and can revoke).

## Permissions and audit

A sensitive action must check the following, in this logical order:

1. the user is authenticated;
2. the user has an active membership and sufficient role in the active organization;
3. the target objects belong to that organization;
4. the action is valid under the business rules;
5. the audit entry is written in the correct institution when an audit trail is part of the operation.

For an institution settings write that requires an audit entry, the write and audit share a transaction; an audit failure rolls back the mutation. The institution temperature thresholds are one example: every active member of the selected institution reads them, only its administrators replace them through `PUT /api/institution/settings/`, and the change and its `institution_temperature_thresholds_updated` audit row share a transaction with the institution row locked. An unchanged submission writes nothing.

For other compound writes, determine whether the data and its `AuditLog` must share a transaction. Do not generalize a convention from another view without inspecting the service in question.

## Institution time zone

`Organization.time_zone` stores a non-null IANA identifier validated by Python's
`zoneinfo`. Migration `organizations.0004` gives existing institutions
`Europe/Paris` and keeps that database default so older code can still insert
rows between migration and deployment. The model rejects invalid identifiers as
`invalid_time_zone` and refuses changes after creation (`time_zone_locked`). On
PostgreSQL the model compares the stored value under the institution row lock
in the same transaction as the save. If the row is absent, a save that allows
insertion can only insert, never overwrite a concurrent insert.

Only the institution creation privilege holder sets the initial time zone at
creation (December 22, 2026 decision); the invited Responsable may correct
`name`, `city`, `country`, and `time_zone` while accepting the open invitation,
after which `time_zone` is permanently locked (`Organization.save()` permits an
update only via its internal pending-acceptance flag while an open
`InstitutionInvitation` exists under the locked institution row). The
`create_institution` service and operator command require an explicit IANA time
zone (never defaulting to `Europe/Paris`) and record an `institution_created`
audit entry; do not run `create_institution` or the institution creation API in
production before box and strain codes become unique per institution (#236).
Platform creation screens are a separate later change. `import_bdd_csv` and
`seed_demo_data` keep using the validated `Europe/Paris` default on creation
and preserve the stored value on reuse, without recording a product audit entry.
The registered Django `OrganizationAdmin` uses the same default and records it
in its standard addition log if mounted; it is not routed by the application.
There is no creation endpoint, platform creation UI, or shipped Organization
fixture.

`GET /api/institution/settings/` returns `time_zone` for the explicitly selected,
authorized active institution alongside the temperature thresholds. Active
members can read it; the desktop Administration settings screen displays it as
text. Threshold saves return the zone but do not accept it as input: submitting
`time_zone` in `PUT` returns HTTP 400 with `{"code": "time_zone_locked"}` for
otherwise authorized callers.

The shared helper `backend/apps/organizations/calendar.py` derives each
institution's `now`, `today`, and ISO week from `Organization.time_zone`
(defaulting to `Europe/Paris` with no global Django time zone activation).

- **Follows `Organization.time_zone` now:** biological measurement date bounds
  and technician catch-up limits (`apps.measurements.services`), box entry-date
  validation at creation and in box details (`automatic_box_creation.py`,
  `box_details.py`), subculture event and child entry dates (`services.py`),
  Overview weekly planning, planned-weekday history boundaries (DM-026), Home
  today (`today_only=1`), chart-batch `reference_date` validation, planned
  weekday PATCH planning snapshots, and missing measurement weeks
  (`missing_measurement_weeks.py`).
- **Stays on `Europe/Paris` for now:** the "one ordinary movement per week"
  rule and every movement or location date (including Overview movement window
  and `TruncDate` day bounds, `missing_measurement_weeks.py` location/movement
  fallbacks when `entered_on` is empty, initial location `starts_at`, and
  comparing `entered_on` against the earliest movement day in `box_details.py`),
  temperatures, charts, exports, probes, inactive-status repairs, donation
  handovers, and Admin inventory filters.
- **Follows the viewer's device:** displayed times and browser-side date input
  defaults (until screens read the institution calendar in a later change).

## Profile security

Profile security is scoped to the signed-in **account**, not an institution.
A browser session with CSRF protection is required for password-link requests
and revocations. The API does not take a target account or email from the
client. The public forgot-password flow still admits known and unknown addresses
identically; both flows use the same per-client and per-address limits and the
same bounded delivery queue. Queue saturation returns `503` with `Retry-After`.
A successful Profile response confirms queue admission, not SMTP delivery.

The link uses Django's single-use reset token (one hour by default) and the
existing reset page. A successful reset invalidates all other database sessions,
including sessions from before the metadata rollout. If the browser consuming the
link is still signed in as the same account, Django rotates its session key and
updates the auth hash. Following the link alone does not sign a browser in.

`GET /api/profile/sessions/` returns only the account's live sessions. Device type,
browser and operating system are best-effort classifications, with no raw user
agent or IP address stored for display. Activity updates at most every five
minutes and does not change Django's existing sliding expiry. Active sessions
from before rollout can appear with unknown device or sign-in details, since the
application cannot reconstruct them. List and revocation also check live sessions
without metadata so those sessions remain manageable during rollout. Session IDs
in the API are not usable as credentials.

`POST /api/profile/sessions/<id>/close/` and
`POST /api/profile/sessions/close-others/` always recheck the account password with
the sign-in throttle. They never close the request's own session; a stale,
foreign, or current target on the single-session endpoint returns `404` after
password verification. Revoked browsers must sign in again. Account security
audit rows have no institution or device facts. A revocation and its audit row
commit together; a bulk request with nothing to revoke leaves no audit row.

The `accounts.0012_account_session` migration is ordinary (broker path): it
creates a metadata table without rewriting or requiring a backfill of Django
sessions. Older workers can still remove sessions. Current workers cascade
metadata on deletion and prune stale metadata in batches.

## Profile photo

The optional photo is a personal preference, not part of institution identity.
`GET /api/profile/photo/` returns only the signed-in account's versioned image
URL, or `null` in `url`, without fetching the image bytes. `PUT` on that route
replaces the photo with a raw `image/jpeg` body and returns only the new URL;
the photo is visible to eligible colleagues as soon as it is uploaded. `PATCH`
is not supported. `DELETE` removes the photo and is idempotent. All writes
require a session and CSRF. Only the owner can add, replace, or remove their
photo.

The versioned URL serves the current JPEG to its active owner, or to a signed-in
user who shares an active membership in an active institution where the owner's
membership is active and not hidden from the team list. No superuser bypass or
access from another institution applies. Every other signed-in request returns
the same `404`, and signed-out requests return `403`. Responses keep
`Cache-Control: private, no-cache` (200) or `private, no-store` (errors),
`Vary: Cookie`, `X-Content-Type-Options: nosniff`, and
`Cross-Origin-Resource-Policy: same-origin`, so a photo stops being served
immediately after its owner is hidden from the team list, replaces it, or removes it.

Team (`GET /api/accounts/members/`) and Administration journal
(`GET /api/accounts/audit-journal/`) responses include `photo_url` only when
the person has a photo and is an active visible member of the active institution,
and the viewer is an active member there; otherwise `null`.
The box page reads `original_observer_photo_url` on each canonical record of
box detail answers (`GET /api/boxes/<id>/`, by-code reads, and every write that
returns the box detail) and on the record returned by
`POST /api/boxes/<id>/measurements/` and its correction `PATCH`. It follows the
same rule through `photo_urls_for_members`: a URL only for a known observer who
is an active, visible member of the box's active institution with an active
account, seen by an active member there, without superuser bypass; otherwise
`null`, so a former, hidden, inactive, or other-institution observer shows
initials. The lookup is batched per box (at most two queries). Duplicates, the
box list, the measurement history list, `/api/profile/`, exports, charts,
prints, labels, and external sharing never contain photo data or URLs. As for other personal preferences, there is no
audit entry for a change.

The browser re-encodes the crop and removes all APP and COM headers. The server
accepts up to 100,000 bytes and checks the structure of a metadata-free,
single-scan baseline JPEG with a 256 × 256 frame; it does not decode pixels.
The additive `accounts.0016_userprofilephoto` migration adds the separate table.
There is no visibility column or preference. Photos are included in database
backups, cascade on account deletion, and are removed when anonymizing a local
copy. Reversing `0016` drops the photo table without changing accounts or their
other preferences. A local database that already applied the removed `0017`
keeps its extra column and migration-recorder row; the application no longer
reads or writes that column, and this change does not drop it.

## Expected tests

Any change that depends on organization context must include at least two institutions and verify:

- authorized access in the active institution;
- denial or absence of the object for the other institution;
- rejection of an out-of-scope ID supplied directly;
- inability to create a cross-institution relationship;
- consistent permissions between the interface and the backend;
- correct audit attribution.

Backend tests must use an isolated configuration. Commands are in [`development-deployment.md`](../operations/development-qa.md).

## Entry points

- Account models: `backend/apps/accounts/models.py`.
- Organization resolution: `backend/apps/accounts/permissions.py`.
- API for members, invitations, and relinquishing the Responsable privilege: `backend/apps/accounts/api_views.py`.
- Platform-level privilege assignment: `backend/apps/accounts/management/commands/set_institution_responsable.py`, `backend/apps/accounts/management/commands/set_institution_creator_privilege.py`.
- Institution invitations service and API: `backend/apps/accounts/institution_invitations.py`, `backend/apps/accounts/institution_invitation_api.py`.
- Institution model, creation service, and command: `backend/apps/organizations/`, `backend/apps/organizations/institution_creation.py`, and `backend/apps/organizations/management/commands/create_institution.py`.
- Frontend API client: `frontend/src/api/client.ts`.
- Data model traceability: [`../tracabilite_mcd.md`](data-model.md).

## External read-only sharing

The `admin/box-shares/` and `shared-boxes/` APIs no longer have mounted React screens. A `BoxReaderShare` targets a single box and a single invited email address; the accepted grant is tied to the active account with that address. It grants no membership, ownership, or institution context. Recipient reads ignore `X-Organization-Id` and verify the account, email address, expiry, revocation, and availability. On the source side, only an active Admin of the explicitly selected institution can manage sharing, with no superuser shortcut.

- **LIVE** projects current data without an atomic snapshot. **FROZEN** retains an immutable `BoxReaderShareCapture` per revision; on PostgreSQL the capture detects concurrent changes rather than mixing states. SQLite does not validate this isolation.
- Explicitly selecting `source.institution_name` is mandatory; broadening the selection requires confirmation, and any FROZEN change requires a new confirmed capture. Notes, lineage, temperatures, and movements are not disclosed.
- The invitation secret confers no rights until the account with the invited address accepts it once. Maximum durations are configured; their absence does not revoke existing grants. Writes recheck authority under lock and preserve the audit trail without exposing the secret.

See the [API map](api.md) and [institutional exchanges](imports-exports-transfers.md). A donation proposal does not grant access to the source box's history.
