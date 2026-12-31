# Audit action catalogue

The [backend manifest](../../backend/apps/audit/action_catalogue.json) owns the
stable action codes. It sits next to `AuditLog` so Django can validate the
contract without depending on the frontend or its build tools. It does not
replace existing audit descriptions, metadata, or history. The additive
[projected journal API](audit-journal-api.md) reads it for stable action codes,
groups, translations, and journal visibility.

## Add an action

1. Check for an existing code with the same meaning and coarse `AuditLog` action
   and object type. Add a new code only for a distinct, evidenced event. Never
   reuse or rename a code to describe a different event. Choose its filter group
   and an unused order within that group. Set the fact schema version, comparison
   kind, correction flag, recording shortcut flag, and journal visibility
   explicitly. Visibility does not authorize access.
2. Define the allowlisted typed facts. Only object labels belong in the short
   headline; use `sentence_facts` when other facts belong on the detail line.
   If a headline fact may be absent, mark it optional and provide a
   `fallback_sentence_key` that uses only the required headline facts. Omit a
   missing fact rather than supplying a blank or a guessed value. Reuse an
   existing headline key when the meaning and typed placeholders match. Add any
   new FR, EN, and JA headlines and alternatives to `frontend/src/i18n/sections/audit-history.ts`
   and their review records to the matching status file. Follow the
   [i18n review workflow](terminology-i18n.md#frontend-review-workflow).
3. Run `python scripts/check_audit_catalogue.py --write` from the root and commit
   the generated TypeScript projection. Vite packages that public, display-only
   data as `audit-action-catalogue.json` in both the local release build and the
   VM's staged build. After a build, check it with
   `python scripts/check_audit_catalogue.py --built frontend/dist` (or use the
   staged output directory). No screen loads the asset in this phase.
4. Use `apps.audit.writer.prepare_audit_action` to validate the code, coarse
   pair, and facts inside the caller's existing transaction. It prepares an
   envelope, not a database write. Keep audit metadata and its existing
   consumers intact. Profile security uses the narrow
   `write_account_security_action` boundary: the approved code and empty fact
   envelope are stored on an account-only row. Link requests attest to queue
   admission; password changes and session revocations are recorded in the
   same transaction as the change. These actions are excluded from both
   institution journals.

“All” means all actions allowed in that journal and institution. “Corrections
only” reads the correction flag, not the coarse action or group. “All except
recorded measurements” uses the recording flag: direct and initial biological
records and accepted CSV per-record rows are hidden; manual temperature and
salinity recordings, CSV batch receipts and all corrections remain visible.
For a correction, use before and after **that correction**. Show comparison
unavailable when evidence is incomplete; do not infer it from current values.

For `box_location_recorded`, select the headline variant only from an explicit
`movementKind`: `ordinary`, `initial_location`, `qualification`, or
`reactivation`. Missing or `unclassified` uses the neutral headline. If the
box code is missing, use the box-free fallback regardless of movement kind.

`box_movement_inserted` projects to both journals with the scoped box code and
an FR/EN/JA headline. Its receipt records the new movement, period split, any
change to the next movement's departure or the current zone, and the original
deactivation audit ID when it proves the destination period's endpoint. The
departure change distinguishes previously stored links, links proved before
the split, and the persisted links after it. These
internal details are not public journal facts, and previous audits are unchanged.

`reconstructed_movements_imported` records the successful institution import
once, with its receipt ID, policy, fingerprint and aggregate counts. It has no
public facts and stays out of both journals, including the legacy endpoints.
Replay and failed applies do not create an audit row.

For `institution_species_updated`, use only the allowlisted scientific-name
and AphiaID pairs from `metadata.changes`. The name-only variant takes its two
labels from the recorded pair; AphiaID-only variants distinguish linking,
changing, and removing the reference. The paired profile association is hidden
from journals, not removed from the audit log.

Platform institution-creation privilege changes
(`institution_creator_privilege_granted` and
`institution_creator_privilege_revoked`) are written through
`write_institution_creator_privilege_action` with `organization=None`, empty
facts, and `journals: ["none"]` so the invisible platform privilege never
appears in any institution journal. Institution Responsable invitation events
(`institution_invitation_created`, `institution_invitation_resent`,
`institution_invitation_cancelled`, `institution_invitation_accepted`) are
written through `write_institution_invitation_action`: they never record email
addresses, tokens, links, or email languages. Creation, resend, and acceptance
project to the institution's journals once accepted (with optional `person` on
acceptance); cancellation runs in the same transaction that deletes the empty
pending institution, detaches earlier audit rows (`organization=None`) to
preserve history, and records `institution_invitation_cancelled` with
`organization=None` and `journals: ["none"]`.

## Privacy and legacy evidence

Build facts from an explicit allowlist of authorized domain values. A typed
fact is not a license to copy metadata. Use public box codes, species or
location labels, full names from authorized identities, and typed measurements.
Never fall back to a first name, username, email, internal ID, raw description,
or raw URL. Use the writer's resolvers for model-backed labels and omit an
unresolved optional fact. Free text is only allowed in an explicit `note`
slot with a length limit.

The three DNA actions allow an optional HTTPS `proof` fact. Only
`project_dna_proof_link` may expose it: the viewer must be in the box's active
institution and the same URL must still be the box's active evidence. Render
its translated label as an inline link, with the URL only in `href`, never as
headline, detail text, title, or fallback. Do not copy the full fact envelope
into a response; a revoked or superseded proof stays private.
Keep zero distinct from empty. Only explicit import provenance qualifies for
“Legacy records migration”; missing recorded authors are “Unknown author”.
`user IS NULL` alone is not evidence of import or authorship provenance.

`apps.audit.legacy_audit_fixtures.load_legacy_audit_cases()` provides synthetic
legacy inputs and source references for the frozen adapter. See the
[audit journal API guide](audit-journal-api.md#legacy-adapter-and-migration) for
its mapping and migration behavior. The projection is lazy and append-only; it
does not rewrite a stored row to make it fit a code. Never treat fixture data as
a record of production data.

## Guard

The required CI guard runs regardless of changed paths. It checks manifest
shape, compatibility fields, FR/EN/JA sentences and review records, exact
placeholder sets, projection drift, and direct insertion sites. Run
`python scripts/check_audit_insertions.py` and, from `frontend/`,
`node scripts/check-audit-catalogue-i18n.mjs`. The normal section and copy checks
also apply.

The [versioned exceptions](../../scripts/audit_insertions_v1.json) attest
existing sites, including the box 1902 SQL function, demo seed and test writes.
Each entry pins a source path, scope, operation, fingerprint and count. A moved
line does not need an exception update; remove an exception when retiring a
site. Do not refresh the baseline to bypass review. The static check detects
common Django and literal SQL insertions, not arbitrary dynamic or external
code. Code review must still verify that audit writes use the approved boundary.
