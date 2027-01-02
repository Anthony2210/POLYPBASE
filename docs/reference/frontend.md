# Frontend and user experience

## Architecture

The frontend is a React/TypeScript application built with Vite. `frontend/src/App.tsx` orchestrates global state, internal routing, and shared data loading for the institutional workspace. Specialized views and components live in `frontend/src/components/`, reusable calls in `frontend/src/api/`, and shared types in `frontend/src/types.ts`. Styles are brought together in `frontend/src/styles/index.css`.

Bootstrap loads only the profile, zones, and dashboard. `data.boxes` contains known boxes (opened details, recent access) until `boxCollection.status` is `ready`. The Locations index reads a route-local thermal summary and block list, and location details use `/api/boxes/?view=occupancy` for their total box count. Only the location box directory needs the full collection. Labels reads its own `/api/boxes/?view=labels` projection. These routes display their own loading or error state. `needsFullBoxCollection` in `utils/boxCollection.ts` lists routes using `data.boxes`; totals and non-search consumers still wait for the full list. The server allocates box codes in the creation transaction.

The M8/M9 extractions are integrated: `PilotageView`, `CreateBoxPanel`, their leaf components, `QrSearchModal` (eager import), and `BoxPage` are in `components/`. `BoxPage` owns local detail state and interactions, and `MovementCorrectionEditor` owns the editor opened from movement history; `App` retains mutations, caches, navigation, institution context, and recovery. The detail page's mount key combines institution and box. Source/AST tests must follow the actual owner after extraction without weakening assertions. The current architectural recommendation is not to split modules further solely because of line count; it is not a permanent ban on extraction.

There is no React Router. The browser path is mapped to route state and managed through the History API. Before changing navigation, locate the relevant path parsers, navigation helpers, `popstate` handling, and internal links.

Box pages with a Global ID settle on `/boxes/global/<uuid>` so copying the address yields the same page link in every holder's institution. Direct links use the scoped Global ID resolver, then fetch `/api/boxes/<id>/` without loading the inventory. Older `/boxes/<code>` links still use the exact by-code lookup, with a numeric detail fallback for old `/boxes/<numeric id>` links. A legacy Box without a Global ID keeps its Local ID page address.

New QR codes point to `/bac/<uuid>/`; existing `/bac/<numeric id>/` labels still work. Browser scans preserve the target through login and institution selection, then call the scoped scan endpoint before opening the detail. The in-app camera resolves UUIDs with the scoped read endpoint, without requiring the box in the loaded collection. Unknown or invisible Global IDs do not expose another institution's records. Labels and both print formats still fetch the protected Box QR SVG by local row ID; the server chooses its encoded target.

### Box collection and typed search

Lab Tracking warms the scoped box collection after the route is displayed; opening phone search also requests it. Field focus joins the same request as a fallback. The first 100-row page provides the count, then up to three requests fetch the remaining offsets concurrently. This uses the existing `/api/boxes/` endpoint and query budget. Pages may return out of order; completed results keep the existing search ranking, filters, former-code matching, and pagination.

Only typed search can use partial pages. While loading, show known matches or an inline indicator, never a no-results panel. Explicit keyboard selection follows box identity; a pressed row stays in place until the press ends. Enter without a selected row during loading opens only an exact match, when known. A page failure cancels outstanding pages and offers a retry; a background refresh keeps the last complete list. Institution changes, sign-out, and expired sessions discard the request and its partial results.

## Labels

`App.tsx` fetches every page of `/api/boxes/?view=labels` for the Labels route and refreshes it in the background after the user confirms a print. A refresh attempt does not replace the current page with a loader. The list and the `À imprimer` count are based on that complete response, not the partial known-box cache. Only active boxes can be newly selected; a selected inactive box remains printable while it is in scope. Confirmed labels leave the selection immediately, the filter count drops immediately after confirmation, and the refreshed server response remains authoritative.

After `printQrLabels` reports successful preparation, Labels opens the existing confirmation dialog. `Oui` confirms the whole print job; `Oui, sauf…` presents the job's labels checked by default with search, and submits only those left checked; `Non` makes no request. Failed or cancelled preparation does not open the confirmation dialog. On each box row, the translated reason comes from the label-list response. Print confirmation is institution-scoped and authorized by Django; the browser's selected IDs are never treated as permission evidence.

`frontend/src/api/client.ts` handles shared requests, the organization header, and CSRF tokens. Do not create a second implementation of these mechanisms in a component.

The React screens for external sharing are no longer mounted. The [sharing API contract](organizations-permissions-sharing.md#external-read-only-sharing) is separate from donation proposals.

## Locations

The index loads every page of `/api/thermal-zones/?include_thermal_monitoring=1&include_box_codes=1` and `/api/location-blocks/` for the active institution. It uses the server's active box count, current box codes, and four-hour monitoring. The grouping preference is stored on the profile as `locations_grouping`; search and filters are local to the page. Unassigned blocks and missing setpoints appear last. A location with a reading but no setpoint has no deviation level and is not classified as missing a reading. An unset capacity is neither full nor available; zero capacity is full.

## Request freshness: built-in guards and limits

The institution generation guard prevents a response from an old context from replacing the new one. Within a single institution, `App.tsx` now uses a per-box revision, targeted invalidation of in-flight detail GET requests in `api/client.ts`, a watermark captured at the start of a mutation, and guarded publication that is checked again when React applies the updater. The watermark also covers IDs discovered in creation and transplant responses. A concurrent mutation response whose freshness cannot be established is not published directly: a fresh read reconciles the detail. Revisions are cleared when the generation changes; the client also stops sharing old detail GET requests when the institution changes. Invalidation does not remove promises that callers are already awaiting: publication guards remain essential.

Zone collections go through `readZoneCollection` / `refreshZones`: fetch all pages, deduplicate IDs, and publish the whole collection only if its generation and revision are still current, including when React applies the update later. A superseded read becomes a no-op; a page failure preserves the previous complete collection. Zone mutations and targeted reads have their own guards. `refreshZoneSalinityCapability` only reissues the zone's salinity history GET and updates `latest_salinity` without changing which zones are in the collection (`null` if empty, never an invented zero). The `/api/thermal-zones/...` GET requests on this path use `cache: 'no-store'` and do not join a previous shared GET. `refreshRecovery` remains a single slot for retrying reads: never automatically replay a write.

These boundaries are client-side tokens, **not a server commit order** or a global guarantee against all concurrent writes. The tests `frontend/scripts/test-box-read-freshness.mjs`, `test-zone-read-freshness.mjs`, and `test-zone-refresh-pagination.mjs` cover out-of-order responses, zero, deferred publication, and GET-only recovery, among other cases. Their presence does not establish that anything has been deployed.

## Devices

- **Desktop**: administration, charts, exports, and dense analysis views.
- **Landscape lab tablet**: search, scanning, box details, and operational data entry.
- **Phone**: must remain usable without requiring a major redesign for every change.

The tablet layout uses a permanent 88px side rail, not top navigation: it applies from 760 to 1023px, extending to 1180px with `pointer: coarse`, except where the phone layout applies (under 760px, or portrait up to 900px). The `useIsTabletLayout` / `useIsPhoneLayout` hooks and `styles/responsive/tablet.css` implement this contract.

Administration is desktop-only. `frontend/src/hooks/useIsDesktopApp.ts` centralizes detection: a minimum width of 1024px **and** `hover: hover` **and** `pointer: fine`; width alone is not enough. On tablets and phones, the Administration entry is absent, and any `/administration...` URL is replaced with `/` before Administration mounts. There is no intermediate screen or message. The device guard does not replace backend permissions.

In the tablet rail layout, including landscape phones that use it, Lab Tracking aligns its title and 44 px creation action to the top of the shared page heading. The title sets the gap below the heading, even when the action is unavailable or the page is loading. Phone portrait and desktop keep their existing heading layouts.

## Internationalization

Keep React copy in the feature-based `frontend/src/i18n/sections/` files. Each key has required FR and EN values and an optional JA value. Consumers use the existing typed i18n API; do not import a section into a component or hard-code a second copy in JSX. The interface defaults to FR. A missing JA entry displays EN; review statuses and stale-source warnings are not runtime fallback switches. Interface languages are separate from content languages (`CONTENT_LANGUAGES`).

Use `npm run i18n:find -- <key or text>` from `frontend/` to find the owning section. See [terminology and review workflow](terminology-i18n.md#frontend-review-workflow) for editing text and its status sidecar. Django messages have a separate [PO/MO workflow](../operations/development-qa.md#i18n-checks).

## Interface principles

- Design for repeated use: dense but readable, with predictable controls and concise text.
- Reuse existing CSS tokens, components, icons, and interaction patterns.
- Preserve scroll position during targeted mutations; avoid unnecessary global reloads.
- Avoid layout shifts that disrupt repetitive use.
- Actions must remain understandable without hover. Provide visible focus, keyboard access, adequate touch targets, and disabled states.
- Clearly distinguish loading, an empty list, a network error, missing data, and data equal to zero.
- Do not display the same information twice when it is already clear within the same block.
- Do not duplicate in React a permission, transition, or validation for which Django is the authority.

For significant changes, inspect the result in a real browser on the devices actually affected. On desktop, check that the Administration entry follows the active institution's permissions and that its section links work with the keyboard. On tablets and phones, check only that the entry is absent and direct Administration URLs redirect silently. Remove temporary screenshots and QA artifacts afterward.

## Home: today's records and personal Journal

The validated [Home v3 milestone](../DECISIONS.md) supersedes the December 9,
2026 Home v2 decisions. This describes the product decision, not a production
release or deployment date.

- **Order and layout:** Search or scanning comes first, then Recent Access (up
  to three boxes on desktop and tablet), then Today's records and My actions.
  Use one three-column grid on desktop and tablet. Recent accesses occupy
  individual columns; Today's records spans the first two columns and My actions
  occupies the third, at a matching height. Today's records lists one compact
  row per location, with no summary line, column headers, or box list.
  On phone, omit both cards and make neither the compact records GET nor the
  personal actions preview GET from Home.
- **Planning scope:** Include only active, unmerged boxes in the active
  institution whose current planned weekday matches today's Europe/Paris date.
  Omit unscheduled boxes and every other weekday, even if a box was missed
  earlier this week. Keep [Overview's ISO-week completion rules](overview.md#weekly-planning):
  a canonical record earlier in the week satisfies today's obligation, even
  when its value is `0`; a bonus or future-dated record does not. Refetch the
  day view each time the user returns to Home.
- **Compact read:** `GET /api/overview/active-boxes/?today_only=1` uses the same
  permissions and active-institution scoping as Overview. The response adds
  `reference_date` (the server's Europe/Paris date, `YYYY-MM-DD`) alongside
  `results`. Each result still has `id`, `local_code`, `global_code`, `status`,
  and `thermal_zone`. The location is `{id, name}` only when visible in scope,
  otherwise `null`. Results use `due_today` or `recorded`. When `results` is empty,
  the same response includes `next_planned_day` (`{date, count}` or `null`): the
  closest future weekday with active, unmerged, scheduled boxes, including the
  next ISO week when needed. It counts only boxes in the active institution.
  This aggregate runs only for the empty-day response, so the existing 8-query
  budget for a populated day is unchanged and the frontend makes no extra request.
  Home passes `include_thermal_monitoring=1` on the same request (`Cache-Control:
  no-store`) to receive batched four-hour thermal monitoring (`thermal_monitoring`:
  window `start`/`end` and per-zone `mean_temperature_c`, `target_temperature_c`,
  server-rounded `rounded_deviation_c`, `deviation_level`, and 5-minute
  equal-weight `series`) in a constant number of queries for all visible
  locations, without per-location requests.
- **Date and location rows:** In the Today's records header, show the server's
  `reference_date`, not the device's date. Render one compact row per location,
  with the entire row acting as a link to `/zones/<id>` and ending with a
  chevron (the no-location group stays last without a link or chevron). Order
  locations in ascending reference-temperature order: target temperature,
  otherwise latest measured temperature,
  with unknown values last and stable input order for ties. Each row shows:
  location name; recording progress (`x / y` with a thin bar, green when
  complete, keeping finished locations in the list); large four-hour mean with
  the setpoint (`Consigne 25 °C`) and the server's `rounded_deviation_c` below
  (never rounded on the client); and a small four-hour curve with the setpoint
  as a dashed line. The deviation value and curve use the fixed institution
  deviation level color (`normal`, `watch`, `out`), while the level name is
  provided to screen readers only. When there is no four-hour mean, show
  unavailable copy (`Indisponible` / `Aucune mesure depuis 4 heures`) with no
  level, color, or curve; without a setpoint, omit the setpoint, deviation,
  level, and dashed line. `0 °C` is treated as a real value. Loading, empty,
  error, and stale-refresh states use the shared state components; when the
  day is empty and `next_planned_day` is supplied, the empty state offers an
  action to open Overview.
- **My actions:** Preview the signed-in user's recent actions in the active
  institution via `/api/profile/actions/`, not the administrative audit. Planned
  weekday changes use the same headline and localized weekdays as History; a
  cleared day uses the shared no-day label (FR `aucun jour`, EN `no day`, JA
  `曜日なし`, with EN/JA pending review). On desktop, show at least three recent
  action rows when available and fit
  as many additional whole rows as the matching card height allows, without
  inner scrolling. On tablet, show up to five rows. **View all** opens the
  personal journal dialog (`PersonalJournalModal`), showing the signed-in
  user's full activity log in the active institution.

## Ordinary box creation

The home button opens `CreateBoxPanel` as a modal on desktop and tablet; phones use the same component inline. Admins and technicians retain their permissions. The form asks for an existing strain (`StrainPicker`: accent- and case-insensitive search, usable strains only, grouped by species, with the Souche N label, stored code, and active box count), the location, entry date, initial polyp count (required, `0` is valid), an optional DNA evidence link, and an optional note. It does not offer an editable code or number or preselect a value. Descriptions and reasons for ineligibility are not rendered; no historical data is changed. The final code is displayed only after the server confirms creation. This form does not offer strain creation; any future species or strain creation flow must fit into the picker.

The form uses `POST /api/boxes/automatic/intents/` and then `/intents/execute/`: first it durably registers an immutable intent tied to the actor, institution, UUID, and an independent recovery secret, then the server allocates the code atomically. No additional confirmation is requested. Before any request, the session saves the raw UUID and a complete v2 envelope containing the scope, secret, parameters, and integrity fingerprint. After an interruption or reload, an intact envelope resumes registration with exactly the same identity and parameters, even if the first registration never reached Django. The panel resumes automatically with bounded delays, including on reconnection and reopening. A committed creation is recovered; a durable rejection releases the draft, unlike a plain `4xx`. Bare UUIDs, old records without a secret, corrupted envelopes, and mismatched UUIDs remain inspection-only: no automatic execution or cancellation, and no replacement after `unknown`/`pending`. Committed boxes stay visible even if another candidate remains uncertain. No identifier, secret, or technical control is shown to the researcher. See the [creation contract](boxes-lifecycle.md#automatic-creation-of-an-ordinary-box).

## Box page: last record card

The "Dernier relevé" card above the record form follows the approved one-row design (December 30, 2026). It shows one record and at most one comment:

- **Record shown.** The current ISO week's record when the summary is shown, otherwise the box's `latest_measurement`. Its date sits under the title (`aucune date` when unknown). When the comment block does not name the shown record's author (an older record's comment, or the uncertain no-comment sentence while the history loads), the author follows the date: "24 nov. 2026, Camille MARTIN" (shared pair copy `familyHeaderPair`). Only the name shortens, up to half the card beside the counts and 30% on one row.
- **Counts.** "{count} polypes" and "{count} éphyrules", the number in its data color. Only `1` takes the singular, so `0` reads "0 polypes" and stays a value. A missing count shows `-` in a neutral color, never `0`.
- **Comment shown.** The shown record's own comment when it has one, otherwise the newest commented record of the history (records compared by id). Blank notes do not count; a note `0` is a comment. When the history is not loaded, the uncertain no-comment sentence stays.
- **Comment line.** One line on desktop and tablet, two on the phone, cut with "Voir plus", which opens the full comment in a bubble (see **Comment bubble**). Under it, the original observer in grey when known. The date follows the author (or stands alone without a known author) only when the comment comes from an older record than the one shown.
- **Author.** The author is the record's original observer, exactly as `getMeasurementAuthor` names it. A decorative `UserBadge` of 38 px stands before the comment or the name: the photo from `original_observer_photo_url` when the server gives one, the initials otherwise, also while the photo loads or after it fails, in a fixed column so nothing moves. The name stays the accessible text and the badge has no action. Vertically centred on wide cards, it aligns with the first line on the phone (`--reading-comment-badge-align: start`). The shown record's comment reads badge, comment, name; an older record's comment reads badge (of the comment's author), comment, then its author and date.
- **No comment.** With a known author, after the separator, the badge and the author's name alone, centred on the badge, with the comment block's height. Without a known author, no separator and no placeholder text; on desktop the card keeps the comment's height, so the form below never moves, and tablet and phone drop that space.
- **Recent comment.** When the box has no record for the current week yet and the comment shown belongs to a record of the ISO week just before, the card takes the box header's recipe in `--color-danger`: a 1 px border and a light tint on the right (`is-recent-comment`). A screen reader note before the comment says it comes from the previous record (`boxLastReadingPreviousComment`). There is no icon, extra visible text or animation. Weeks are computed from the page's calendar date with the helpers the record form uses (`getIsoWeekStart`), whatever the planned weekday; the box page has no institution time zone yet, so that date follows the device. An older comment, a skipped week, no comment, the record of the week already saved, or a history not loaded yet leave the card unchanged. On the tint, secondary text takes the header's darker grey for AA contrast and "Voir plus" has no white background; print drops the tint and keeps the border.
- **Comment bubble.** "Voir plus" opens the comment over the comment block: the bubble starts at the block's left edge and takes its width, up to `--popover-width-reading` (720 px); on the phone it takes the card's width. Its header shows the comment author's badge, the name and the date under it, and the close button; "Dernière observation" is not visible and stays the dialog's accessible name. Without a known author, the header shows the date alone, without a badge. The text keeps the body size and its line breaks and wraps long words; it lines up with the name on wide layouts and starts under the badge on the phone. Past `--popover-text-max-block-size` (260 px) the text scrolls inside the bubble, the header stays visible and the text becomes a keyboard stop. Near the bottom of the window the bubble moves up to stay fully visible, and the page does not shift. Focus, Escape, outside click, closing on focus loss, focus returning to "Voir plus" and one bubble at a time are the shared popover rules. This uses the opt-in `TextPopoverOptions` (`header`, `cover`, `variant: 'reading'`, `panelClassName`) and the `cover` option of `useAnchoredPopover`; without them, the Détails note bubble and every other anchored popover keep their placement and look.
- **Edit action.** Only for the current week's editable record: "Modifier" with a pencil on desktop, the pencil alone on tablet and phone; every device keeps "Modifier le relevé" as the accessible name. A read-only record shows its read-only or expired-window message in the action's place.
- **Layout.** The card is its own size container. Wide (desktop and wide tablet): title and date, the two counts, a vertical separator and the comment, then the action at the far right, on one row about 70 px high. Narrower: the comment moves under the counts after a horizontal separator. Phone: title, date and pencil, then the counts, then the comment. Counts never wrap inside; parts never overlap.

## Box page: missed records and movements

The Details tab places the server's missing weeks among the rows, and the tab
line offers "Ajouter" while it is shown (December 31, 2026; rules in
[adding a missed record or movement](boxes-lifecycle.md#adding-a-missed-record-or-movement)).

- **Data.** `useMissingMeasurementWeeks` reads
  `/api/boxes/<id>/missing-measurement-weeks/` for a box of the active
  institution, only on the Details tab and for a user who may write lab data,
  again whenever the box's records or movements change. `fillableWeeks`
  (`utils/missedEntries.ts`) keeps `can_fill` weeks and drops `admin_only`
  ones off desktop; nothing else is decided in the browser. "Déplacement"
  needs `can_insert_movement` and desktop.
- **Rows.** `placeMissedWeeks` merges consecutive weeks into one `gap` row
  (`data-kind="gap"`) placed by date among the records and events; grey text
  on the table's background, the range in the date column, the label across the
  middle columns and the "Ajouter" text button at the right, whose accessible
  name gives the full dates. `formatDayRange` drops the repeated month and
  year of the first date in French and English, and of the second in Japanese.
- **Reconstructed movements.** `buildBoxDetailsRows` gives a
  `historical_transition` row a `dateRange` (`historyWeekInterval` of both
  observations) and `estimatedDate`; the row shows `DayRange` with the
  `historyBetweenRecords` sentence in `sr-only`, and "date estimée"
  (`historyEstimatedDate`) after "Déplacement" on every layout. `DayRange`
  (`.range`, `contain: inline-size`) keeps every day range, gaps included,
  out of the Date column's intrinsic width and wraps only between its dates.
- **Button.** `BoxInsights` renders it after the tablist, in the same tab
  line (`.tabBar` size container, `.tabLine`), as a `secondary-button` at
  `--control-height-base` with the `plus` icon and "Ajouter". One choice opens
  its dialog and takes the dialog title as accessible name; two use
  `RowActionMenu` ("Ajouter un oubli"), "Relevé oublié" then "Déplacement
  oublié". Under 32rem of tab line it moves just under the tabs, at the right.
- **Dialogs.** `MissedRecordDialog` and `MissedMovementDialog` reuse the box
  dialog classes with `MissedEntryDialog.module.css` and
  `--dialog-width-missed-entry` (520 px); under 22rem the fields stack. The
  record dialog saves with the tablet hold-to-save button off desktop. Focus
  starts on the first field left to fill: Polyps when the record date is
  prefilled, Destination when a movement date is, the date when it is empty.
  A refused date takes the focus, and "Annuler" from "Avancer" goes back to
  Destination. Focus returns to the button that opened the dialog on cancel,
  and to the selected tab after a save, with a polite "Relevé ajouté.",
  "Déplacement ajouté." or "Date du déplacement avancée." status. The open request keeps the server's day, so the
  refetch after a save does not unmount the dialog.

## Box page: weekly record on touch

A technician records about 30 boxes in a row on a tablet (January 1, 2027
decision). None of this changes a server rule, and desktop keeps its form.

- **Ended session.** A record, a move or a subculture refused with 401 or 403
  goes through `sessionRecovery`, which App builds from the page-load check
  (`getApplicationError`, then `requiresSignInRecovery` from a profile read).
  An ended session shows `InlineError` in the form or dialog with "Votre
  session a expiré", a sentence saying nothing was saved, and "Se reconnecter"
  (`handleSessionReconnect`, which returns to the page after sign-in). The
  form stays mounted, so the typed values remain until the user leaves the
  page. Any other refusal keeps its own message.
- **Hold to save.** `MeasurementSaveButton` off desktop keeps its visible text.
  A press released before the 700 ms hold shows "Maintenir pour enregistrer"
  above the button for 1.6 s, out of the flow; the button's accessible name
  already says it. Touch keeps the pointer captured, so the button cancels
  the hold when a `pointermove` leaves its area, not on `pointerleave`.
  Keyboard Enter or Space and the desktop submit button save at once, as
  before.
- **Steppers.** On touch, `StepperButton` applies nothing on press: a tap
  applies one step on release if the finger stayed within 10 px, a move or a
  `pointercancel` (the browser taking over for a scroll) changes nothing, and
  a press held 340 ms starts repeating every 95 ms with no extra step on
  release. Mouse presses still step at once and repeat; keys step once per
  press. "-" on an empty count still commits `0` (the existing
  `decrementCountValue` rule).
- **Session notice on the phone.** Where `InlineError` stacks its copy
  above its button (phone and portrait tablet), the copy no longer keeps its
  220 px row basis as a height, so the button follows the text directly.
- **Box code.** Off desktop, the record block's title row shows
  `global_code` small and muted beside the title, because the box header
  scrolls away while counting.
- **Touch areas.** On coarse pointers a centred pseudo-element gives 44 px
  touch areas, at the drawn size, to the count shortcuts (the salinity "+20"
  and "+33" still add), "Voir plus" and its bubble's close button
  (`TextPopover`, so every bubble's close button) and the box page tabs.
  Fine pointers keep their sizes.
- **Overview box code.** The box code keeps its 4 px gap above the species
  link and the card keeps its height on every pointer. On coarse pointers
  its touch area grows only into the card header's free space: up to the
  header's top edge, left into its padding and right short of the location
  column, never down to the species link or out of its card. It stays under
  44 px high, which is accepted for this card.

`node --test scripts/qa-tablet-record-browser.mjs` from `frontend/` checks
these points with real touch input; see [development and
QA](../operations/development-qa.md#tablet-record-against-the-real-api).

## Administration navigation

Administration has its own entry in the desktop primary navigation, visible only to users who can administer the active institution. The desktop menu waits for `/api/profile/` to identify the institution's permissions, not for dashboard or zone data. Institution switches use the same profile to update access immediately. A desktop Administration URL without access is replaced with `/` without mounting the Administration view. Profile no longer has an Administration shortcut; the rest of Profile is unchanged.

Administration section pages show the active institution beside the page title, followed by a row of links in the order below. Use semantic navigation links, not an ARIA tab interface, and mark the current page with `aria-current="page"` and an underline. Keep section headings available to assistive technology without repeating the tab labels visually. Keep counts and secondary actions on the filter or action row. Detail pages omit the section links and retain their existing back navigation.

| Section | Canonical path |
|---|---|
| Team | `/administration/team` |
| Inventory | `/administration/box-inventory` |
| Species | `/administration/species` |
| Locations | `/administration/laboratory` |
| Sending and receiving | `/administration/transfers` |
| History | `/administration/history` |
| Institution settings | `/administration/settings` |

`/administration` opens Team. Canonical and legacy paths and their guards are unchanged: legacy `/administration/species-strains` URLs still redirect to the Species catalogue, and the retired `/administration/reference-data` and `/administration/institutions` URLs still return to Pilotage (`/`). This is a navigation-only change; authorization remains with Django.

## Administration: references by domain

- [Species: catalogue, detail page, and dialogs](taxonomy-species.md).
- [Transfers: donations between institutions](imports-exports-transfers.md#whole-box-donations-between-institutions).
- [Box creation, events, and detail history](boxes-lifecycle.md).
- [Tests and QA by device](../operations/development-qa.md); [catalogues and vocabulary](terminology-i18n.md).

## Administration: Espèces

The catalogue uses an institution-scoped route with `X-Organization-Id` at `/administration/species`; legacy `/administration/species-strains` URLs redirect there. Catalogue links, including admin clicks, open the shared member page at `/species/<species_id>`. Box counts and dates remain hidden until the box collection is complete. Retrying after an error does not switch institutions.

A species already used by the institution offers the same actions with or without a profile. Opening or closing the detail page or a dialog writes nothing. “Nom scientifique et WoRMS” is prefilled and cannot submit an unchanged state. The normalized name is limited to 150 characters and follows the format validated by Django; an invalid non-empty name shows a field-level error and blocks saving, even without a WoRMS reference. The server remains the authority. If the revision is stale, the interface offers to reload. “Nouvelle souche” follows `can_create_strain` and `strain_creation_issue`, never the displayed code; after creation, the detail page is fetched again. See the [taxonomy contracts](taxonomy-species.md#institutional-catalogue).

## Visual patterns to reuse

- Entity page: back navigation, a type label, a clear title, and actions at the same level. On Espèces, Boîte, or Emplacement detail pages, do not repeat the section header in the detail view.
- Short forms: reuse box dialogs and their validation states; keep cancellation, initial focus, and focus restoration explicit. A prefilled date never takes the initial focus, because the browser selects its day as if it were wrong: focus the first field left to fill, or the date when it is empty; a refused date takes the focus. Open movement correction and removal from the movement history, in compact box dialogs (`--dialog-width-movement`) with compact `StatusTimeline` bars. Missed records and movements use the same shell at `--dialog-width-missed-entry`.
- Operational table: align values and dates, keep rows compact, and keep the action menu stable. A `BoxTrackingPreview` fetches data only when opened and remains accessible by keyboard focus.
- Charts: make zero visible, distinguish missing data from breaks, and never present interpolation as an observation. Hover, focus, and touch must provide the same information.
- Start from the [components and CSS organization](../../frontend/src/styles/README.md), tokens, and existing screens. Do not add a variant simply because a screen is isolated. Check large and small layouts, translated labels, keyboard navigation, and visible focus.

### Sortable table headers

Use `SortableHeader` as a native `th`, as a `columnheader` inside a semantic
ARIA table or grid, or as a plain `div` for visual grids. Never mount an
interactive header inside an `aria-hidden` row. Give it the current sort and
one or more value options; use the raw sort values (not localized display text).
With paginated requests, reset the offset and include the sort in the request
identity. Pass the applied sort once the matching results are shown. On a fully
loaded list, apply `sortLoadedRows` after filtering and before display limits.
The original order remains in place until the first sort. Box Details may sort
by date only, and the journal remains unsortable.

The inventory endpoint accepts a single `ordering` value: `code`, `species`,
`location`, `created_on`, `latest_measurement_on`, `latest_polyps`, or
`latest_ephyrae`. Prefix it with `-` for descending. Missing values come last
in both directions. Omit the parameter to keep the default status-then-code
order. The inventory headers remain unchanged until adoption: Box (Code,
Species), Dates (Created on, Latest record), and Latest record (Polyps, Ephyrae)
will use two options each; Location will use a single text option.

| Surface | Loading and semantics | Adoption |
|---|---|---|
| Inventory | One server page; visual grid with hidden headers | Expose the header row, send `ordering`, and reset offset without clearing cross-page selection. |
| Species | Complete catalogue and derived box summaries; visual grid with hidden headers | Expose the header row and sort locally. Keep summary sorts unavailable until their source data is ready. |
| Team | Complete response; native table | Sort filtered members locally; use raw timestamps for last login. |
| Invitations | Complete response; native table | Sort locally using expiry timestamps and the same clock-derived status shown in each row. |
| Locations | All zone and block pages fetched; native admin tables (standalone directory uses cards) | Sort within each admin table, preserving block order and edit focus. Do not treat the card directory as a table. |
| Exchanges | Complete incoming/outgoing lists; visual grids with hidden headers | Expose the header rows and sort each list separately. Align displayed statuses with the available proposal states before sorting them. The paginated source picker is separate. |
| Boxes of a strain | Complete species projection; visual grid with hidden headers | Expose the header row and sort the full strain group before its 50-row display limit. |
| Labels | All pages fetched; grouped selection lists and cards | Keep display sorting separate from species grouping, selected IDs, and print order. No native header to replace. |

## CSS cascade

`frontend/src/styles/index.css` defines the `tokens`, `base`, `layout`, `components`, `pages`, `responsive`, and `print` layers in that order. Put shared variables in `tokens.css`, reusable patterns in `components/`, and view-specific compositions in `pages/`. Device-specific adjustments for the shell and shared primitives belong in `styles/responsive/` (the `responsive` layer); a component's own device variants live in its CSS Module, inside `@layer responsive` in that same file so the layer precedence is preserved. Print stays in the `print` layer. Do not create an unlayered stylesheet to override a component. Use the existing color, spacing, and text tokens before introducing a variant.

## CSS ownership

Every rule has exactly one owner, in one of three homes:

- **Component module.** A co-located `*.module.css` next to its component, wrapped in `@layer components`, owns the component's styles and its device variants (the device variants inside `@layer responsive` in that same module). A page never reaches into a component's internals: it uses the component's props or the custom properties the component documents.
- **Page.** `styles/pages/<page>.css` in the `pages` layer styles that page's own layout and composition; co-located page styles live beside the page and use the same layer. Pages compose, they do not restyle components.
- **Global CSS.** Only `tokens.css` (the app tokens), `base.css`, `layout.css` (the shell), `styles/components/*` (shared primitives), `styles/responsive/*` (shell and shared-primitive device rules only) and the `print` layer stay global. A new global rule is the exception and needs a reason.

The app tokens in [`tokens.css`](../../frontend/src/styles/tokens.css) are the only canonical palette, type scale, spacing scale, radii, shadows, and stacking values. Raw colors, literal font sizes, non-zero radii, shadows, and literal `z-index` values belong in `tokens.css` only; everywhere else use `var(--…)` (`0`, `auto`, layout percentages, hairline borders, breakpoint literals, and print `mm`/`pt` units excepted). `npm run check:css` from `frontend/` enforces this with a committed legacy allowlist (`frontend/scripts/css-ownership-allowlist.json`) that only shrinks: it reports today's exceptions and blocks new ones.

Where to change spacing:

| You want to change… | Go to |
| --- | --- |
| The shared spacing scale (`--space-*`) | `styles/tokens.css` |
| One page's layout spacing | that page's `styles/pages/<page>.css` |
| A component's internal padding or gap | the owning component module |
| A shared primitive's spacing | `styles/components/<primitive>.css` |
| Shell or shared-primitive device spacing | `styles/responsive/phone.css` or `tablet.css` (`responsive` layer) |
| A component's device spacing | the `@layer responsive` block in its own CSS Module |
| Print spacing | `styles/responsive/print.css` (`print` layer) |

Naming: a component exposes custom properties as `--<component>-<role>` (for example `--segmented-control-height`); state classes are `is-*` (`.is-selected`, `.is-sidebar-collapsed`), and slots that must survive printing opt in with a `print-keep` class. Do not use `!important` for ordinary overrides; the only accepted exceptions are the accessibility and print rules already allow-listed in `frontend/scripts/check-css.mjs`.

## Token levels and themes

Tokens have three levels, in order:

1. **Palette primitives** `--palette-<hue>-<step>` — private color values in `tokens.css`. A primitive can back multiple roles with the same default color. Components and pages never reference it directly.
2. **Semantic roles** — the public app tokens. Color roles (`--color-<role>`) map to the palette; non-color roles and scales (such as spacing and typography) keep their own values. Components and pages use these public tokens.
3. **Component-local** `--<component>-<role>` — defined and documented by the owning component module for its own slots and state.

The default light theme on `:root` in `tokens.css` is the only theme that ships. To add an approved theme later, set `data-theme` on the document root and place a matching `[data-theme="<name>"]` rule in the tokens layer after the defaults. Override only the semantic roles that should change, using the existing palette where appropriate. Leave the primitives and untargeted roles alone. Custom properties resolve on the element where they are declared, so apply the attribute to the root and review dependent roles such as focus and elevation shadows alongside any accent or surface override.

Use `--color-data-polyps`, `--color-data-ephyrae`, and `--color-data-temperature` for scientific data marks and their readouts. Themes must not override these roles or their palette values. For example, `--color-data-polyps` and `--color-primary` share a default primitive, but the data role does not depend on the themeable accent. Until a second theme is approved, do not add a `[data-theme]` rule or theme switch. `npm run check:css` flags `--palette-*` references outside the tokens layer.

## Simplification phases

CSS simplification runs in two phases:

- **Phase A — pixel-identical.** Deduplicate rules, merge identical rule sets, remove dead CSS, and co-locate device variants with their owning component. Every phase A PR must match current main in the extended pixel suite, including print.
- **Phase B — near-identical consolidation.** Consolidate onto small scales: type sizes, radii, shadows, spacing, and near-duplicate colors. Each phase B PR ships before/after captures approved by the product owner; apart from such an approved phase B consolidation, CSS-only refactors must still match current main in the extended pixel suite, including print.

Print `mm`/`pt` geometry stays a separate domain in both phases: the label print paths are never "simplified" into screen values.

## Token mapping plan

The table tracks the public tokens in [`tokens.css`](../../frontend/src/styles/tokens.css), their default values, and any remaining consolidation candidates. The stylesheet is the source of truth for the private palette. The original data names `--color-ephyrae` and `--color-temperature` are retained for compatibility; new consumers use `--color-data-*`. Legacy `--font-size-ui-*` names (`060`–`135`) remain as compatibility aliases pointing to the eight-step UI type scale (`--font-size-3xs` through `--font-size-2xl`) until components migrate in a later PR, and keep their pre-scale values inside `@media print` so printed pages stay unchanged.

| Token | Value today | Target level | Target name | Phase B flag |
| --- | --- | --- | --- | --- |
| `--font-body` | "Aptos", "Segoe UI Variable Text", "Segoe UI", sans-serif | semantic (font stack) | keep `--font-body` | keep — brand font stacks |
| `--font-display` | "Aptos Display", "Segoe UI Variable Display", "Segoe UI", sans-serif | semantic (font stack) | keep `--font-display` | keep — brand font stacks |
| `--font-size-mobile-input` | 16px | semantic | keep `--font-size-mobile-input` | keep — mobile input zoom guard |
| `--font-size-3xs` | 0.7rem | semantic scale | keep `--font-size-3xs` | done — aliases `--font-size-ui-060`..`070` |
| `--font-size-2xs` | 0.75rem | semantic scale | keep `--font-size-2xs` | done — aliases `--font-size-ui-072`..`076` |
| `--font-size-xs` | 0.8rem | semantic scale | keep `--font-size-xs` | done — aliases `--font-size-ui-078`..`082` |
| `--font-size-sm` | 0.875rem | semantic scale | keep `--font-size-sm` | done — aliases `--font-size-ui-084`..`092` |
| `--font-size-base` | 1rem | semantic scale | keep `--font-size-base` | done — aliases `--font-size-ui-095`..`100` |
| `--font-size-lg` | 1.1rem | semantic scale | keep `--font-size-lg` | done — aliases `--font-size-ui-105`, `110` |
| `--font-size-xl` | 1.2rem | semantic scale | keep `--font-size-xl` | done — aliases `--font-size-ui-115`..`125` |
| `--font-size-2xl` | 1.35rem | semantic scale | keep `--font-size-2xl` | done — aliases `--font-size-ui-135` |
| `--font-size-ui-056` | 0.56rem | semantic exception | keep until vertical row status layout changes | kept — vertical `.box-inventory-row-status` overflows 64 px row at 0.70rem |
| `--font-size-ui-150` | 1.5rem | semantic (display title) | keep `--font-size-ui-150` | keep — larger display title |
| `--font-size-ui-175` | 1.75rem | semantic (display title) | keep `--font-size-ui-175` | keep — larger display title |
| `--font-size-ui-200` | 2rem | semantic (display title) | keep `--font-size-ui-200` | keep — larger display title |
| `--font-size-ui-220` | 2.2rem | semantic (display title) | keep `--font-size-ui-220` | keep — larger display title (currently unused) |
| `--font-size-ui-250` | 2.5rem | semantic (display title) | keep `--font-size-ui-250` | keep — larger display title |
| `--font-size-chart-axis` | 11px | semantic (SVG axis) | keep `--font-size-chart-axis` | keep — fixed SVG axis label size |
| `--font-size-relative-smaller` | smaller | semantic (relative) | keep `--font-size-relative-smaller` | keep — follows parent size |
| `--font-weight-regular` | 400 | semantic (weight) | keep `--font-weight-regular` | keep — weight scale |
| `--font-weight-medium` | 500 | semantic (weight) | keep `--font-weight-medium` | keep — weight scale |
| `--font-weight-semibold` | 600 | semantic (weight) | keep `--font-weight-semibold` | keep — weight scale |
| `--font-weight-semibold-strong` | 650 | semantic (weight) | keep `--font-weight-semibold-strong` | keep — weight scale |
| `--font-weight-bold` | 700 | semantic (weight) | keep `--font-weight-bold` | keep — weight scale |
| `--font-weight-bold-strong` | 750 | semantic (weight) | keep `--font-weight-bold-strong` | keep — weight scale |
| `--font-weight-heavy` | 800 | semantic (weight) | keep `--font-weight-heavy` | keep — weight scale |
| `--font-weight-heavy-strong` | 850 | semantic (weight) | keep `--font-weight-heavy-strong` | keep — weight scale |
| `--line-height-single` | 1 | semantic scale | keep `--line-height-single` | phase B: merge onto fewer leadings |
| `--line-height-heading-tight` | 1.1 | semantic scale | keep `--line-height-heading-tight` | phase B: merge onto fewer leadings |
| `--line-height-heading` | 1.15 | semantic scale | keep `--line-height-heading` | phase B: merge onto fewer leadings |
| `--line-height-compact` | 1.2 | semantic scale | keep `--line-height-compact` | phase B: merge onto fewer leadings |
| `--line-height-compact-relaxed` | 1.25 | semantic scale | keep `--line-height-compact-relaxed` | phase B: merge onto fewer leadings |
| `--line-height-ui` | 1.3 | semantic scale | keep `--line-height-ui` | phase B: merge onto fewer leadings |
| `--line-height-body` | 1.4 | semantic scale | keep `--line-height-body` | phase B: merge onto fewer leadings |
| `--line-height-body-relaxed` | 1.45 | semantic scale | keep `--line-height-body-relaxed` | phase B: merge onto fewer leadings |
| `--line-height-prose` | 1.5 | semantic scale | keep `--line-height-prose` | phase B: merge onto fewer leadings |
| `--color-ink` | #101923 | semantic role | keep `--color-ink` | three-step ink scale |
| `--color-ink-soft` | #344451 | semantic role | keep `--color-ink-soft` | three-step ink scale |
| `--color-muted` | #697886 | semantic role | keep `--color-muted` | three-step ink scale |
| `--color-page` | #f4f7f9 | semantic role | keep `--color-page` | keep |
| `--color-surface` | #ffffff | semantic role | keep `--color-surface` | keep |
| `--color-surface-subtle` | #f7fafb | semantic role | keep `--color-surface-subtle` | near-duplicate of `--color-primary-faint` |
| `--color-surface-info` | #edf7fa | semantic role | keep `--color-surface-info` | near-duplicate of `--color-primary-soft` / `--color-primary-faint` |
| `--color-line` | #d8e3e8 | semantic role | keep `--color-line` | three-step line scale |
| `--color-line-soft` | #e7eef1 | semantic role | keep `--color-line-soft` | three-step line scale |
| `--color-line-strong` | #bfd1d8 | semantic role | keep `--color-line-strong` | three-step line scale |
| `--color-primary` | #0d7890 | semantic role | keep `--color-primary` (themeable accent/action) | keep |
| `--color-primary-hover` | #08667b | semantic role | keep `--color-primary-hover` | keep |
| `--color-primary-soft` | #e2f3f7 | semantic role | keep `--color-primary-soft` | near-duplicate of `--color-surface-info` / `--color-primary-faint` |
| `--color-primary-faint` | #f1fafc | semantic role | keep `--color-primary-faint` | near-duplicate of `--color-surface-info` / `--color-primary-soft` |
| `--color-success` | #258756 | semantic role | keep `--color-success` | keep |
| `--color-success-soft` | #e6f5ec | semantic role | keep `--color-success-soft` | keep |
| `--color-warning` | #c68a12 | semantic role | keep `--color-warning` | keep |
| `--color-warning-soft` | #fff4d8 | semantic role | keep `--color-warning-soft` | keep |
| `--color-danger` | #d45545 | semantic role | keep `--color-danger` | keep |
| `--color-danger-hover` | #b94336 | semantic role | keep `--color-danger-hover` | keep |
| `--color-danger-soft` | #fff0ec | semantic role | keep `--color-danger-soft` | keep |
| `--color-data-polyps` | #0d7890 | semantic role (scientific data) | keep `--color-data-polyps` | fixed across themes |
| `--color-data-ephyrae` | #e9664d | semantic role (scientific data) | keep `--color-data-ephyrae` | fixed across themes |
| `--color-data-temperature` | #657d4f | semantic role (scientific data) | keep `--color-data-temperature` | fixed across themes |
| `--color-temperature` | #657d4f | compatibility role | use `--color-data-temperature` | keep existing name |
| `--color-ephyrae` | #e9664d | compatibility role | use `--color-data-ephyrae` | keep existing name |
| `--color-on-solid` | #ffffff | semantic role | keep `--color-on-solid` | keep |
| `--color-nav-selected-ink` | #075d72 | semantic role | keep `--color-nav-selected-ink` | keep |
| `--color-danger-control-line` | #ef9e8c | semantic role | keep `--color-danger-control-line` | review against `--color-danger` / `--color-danger-hover` |
| `--color-danger-control-hover` | #ffe5de | semantic role | keep `--color-danger-control-hover` | near-duplicate of `--color-danger-soft` |
| `--color-feedback-error` | #8f3028 | semantic role | keep `--color-feedback-error` | keep |
| `--color-feedback-success` | #17673f | semantic role | keep `--color-feedback-success` | keep |
| `--radius-xs` | 4px | semantic scale | keep `--radius-xs` | phase B: review merging xs/sm/md steps |
| `--radius-sm` | 6px | semantic scale | keep `--radius-sm` | phase B: review merging xs/sm/md steps |
| `--radius-md` | 8px | semantic scale | keep `--radius-md` | phase B: review merging xs/sm/md steps |
| `--radius-pill` | 999px | semantic scale | keep `--radius-pill` | phase B: review merging xs/sm/md steps |
| `--radius-circle` | 50% | semantic scale | keep `--radius-circle` | phase B: review merging xs/sm/md steps |
| `--shadow-float` | 0 18px 45px rgb(16 35 45 / 16%) | semantic | keep `--shadow-float` | phase B: review consolidating the 3 shadow roles |
| `--shadow-focus` | 0 0 0 3px rgb(13 120 144 / 16%) | semantic | keep `--shadow-focus` | phase B: review consolidating the 3 shadow roles |
| `--shadow-selected-inset` | inset 3px 0 0 var(--color-primary) | semantic | keep `--shadow-selected-inset` | phase B: review consolidating the 3 shadow roles |
| `--z-popover` | 180 | semantic (stacking) | keep `--z-popover` | phase B: consolidate the overlay layers onto one stacking scale |
| `--space-half` | 2px | semantic scale | keep `--space-half` | phase B: compress the 12 steps onto a smaller scale |
| `--space-1` | 4px | semantic scale | keep `--space-1` | phase B: compress the 12 steps onto a smaller scale |
| `--space-1-5` | 6px | semantic scale | keep `--space-1-5` | phase B: compress the 12 steps onto a smaller scale |
| `--space-2` | 8px | semantic scale | keep `--space-2` | phase B: compress the 12 steps onto a smaller scale |
| `--space-2-5` | 10px | semantic scale | keep `--space-2-5` | phase B: compress the 12 steps onto a smaller scale |
| `--space-3` | 12px | semantic scale | keep `--space-3` | phase B: compress the 12 steps onto a smaller scale |
| `--space-3-5` | 14px | semantic scale | keep `--space-3-5` | phase B: compress the 12 steps onto a smaller scale |
| `--space-4` | 16px | semantic scale | keep `--space-4` | phase B: compress the 12 steps onto a smaller scale |
| `--space-5` | 20px | semantic scale | keep `--space-5` | phase B: compress the 12 steps onto a smaller scale |
| `--space-6` | 24px | semantic scale | keep `--space-6` | phase B: compress the 12 steps onto a smaller scale |
| `--space-8` | 32px | semantic scale | keep `--space-8` | phase B: compress the 12 steps onto a smaller scale |
| `--space-10` | 40px | semantic scale | keep `--space-10` | phase B: compress the 12 steps onto a smaller scale |
| `--sidebar-width` | 216px | semantic (shell) | keep `--sidebar-width` | keep — shell contract |
| `--sidebar-collapsed-width` | 68px | semantic (shell) | keep `--sidebar-collapsed-width` | keep — shell contract |
| `--page-width` | 1480px | semantic (shell) | keep `--page-width` | keep — shell contract |
| `--control-height-base` | 44px | semantic (shared controls) | keep `--control-height-base` | keep |
| `--control-height` | var(--control-height-base) | semantic (shared controls) | keep `--control-height` | keep |
| `--touch-target` | 48px | semantic (shared controls) | keep `--touch-target` | keep |
| `--transition-fast` | 150ms ease | semantic | keep `--transition-fast` | keep |
| `--transition-page` | 220ms ease | semantic | keep `--transition-page` | keep |
| `--chart-tooltip-detail-size` | 0.75rem | component-local | move to the owning chart module in phase A (pixel-identical) | single consumer today |

## Labo net foundation

> **Superseded.** The Labo net direction below is not the app's token strategy anymore: the app tokens in `frontend/src/styles/tokens.css` are canonical, and the `--ln-*` roles are dev-only and frozen inside the `/styleguide` specimen (`frontend/src/labo/`). Do not extend the Labo library, migrate app tokens to `--ln-*`, or rename tokens; the dev-only styleguide stays as is.

The new [`--ln-*` roles](../../frontend/src/labo/) are scoped to a Labo net theme root.
The palette defines canvas, panel and overlay surfaces; primary and secondary text;
accent and on-accent text; divider, control border and focus; and alive, dead, warning,
neutral, temperature, ephyrae and info foreground/surface pairs. Palette literals
belong only in the theme. [`contrast.mjs`](../../frontend/src/labo/contrast.mjs)
declares supported pairings: 4.5:1 for text, 3:1 for marks. Do not mix role pairs
without adding a checked pairing. The foundation also defines a five-step type scale,
leading, weights, spacing, corner radii, focus geometry, overlay elevation and
workspace-local stacking roles. Use `--ln-numeric` for measurements and `--ln-target`
for interactive targets (40 CSS px normally, 48 CSS px for a coarse primary pointer).
Adapt layouts to available space, not device models.

Map by intent, not by a mechanical rename. These are migration candidates, not aliases:

| Existing token or use | Labo net role |
|---|---|
| `--color-page`, `--color-surface`, `--color-surface-subtle` | `--ln-surface-canvas`, `--ln-surface-panel` or `--ln-surface-overlay`, by layer of the UI |
| `--color-ink`, `--color-ink-soft`, `--color-muted` | `--ln-text`, `--ln-text-secondary` |
| `--color-line*` | `--ln-divider` for a separator; `--ln-control-border` for a control boundary |
| `--color-primary`, `--color-on-solid` | `--ln-accent`, `--ln-on-accent` on an accent fill |
| `--shadow-focus` | `--ln-focus` with `--ln-focus-width` and `--ln-focus-offset` |
| `--color-success*`, `--color-danger*`, `--color-warning*` | `--ln-alive*`, `--ln-dead*`, `--ln-warning*` for their actual status meanings; not generic action or feedback aliases |
| `--color-temperature`, `--color-ephyrae`, `--color-surface-info` | `--ln-temperature`, `--ln-ephyrae`, `--ln-info-surface` with `--ln-info` |
| `--font-body`, `--font-display`, `--font-size-ui-*`, `--line-height-*`, `--font-weight-*` | `--ln-font`, `--ln-type-*`, `--ln-leading-*`, `--ln-weight-*` |
| `--space-*`, `--radius-*`, `--shadow-float` | `--ln-space-*`, `--ln-radius-*`, `--ln-elevation-overlay` |
| `--control-height*`, `--touch-target`, literal overlay z-index | `--ln-target*`, `--ln-z-*` |

New library components live under `src/ui/<Name>/`, with co-located CSS Modules
in `@layer components`, and use only `--ln-*` roles. Pages compose through the
component's public props and layout wrappers; page CSS never targets library
internals. Remove an old token only once nothing uses it. No existing screens
or rules are migrated in the foundation.

### Theme and styleguide

Use [Baseline 2024](https://web.dev/baseline/2024) as the fixed feature ceiling
for Labo net. This is a compatibility policy, not a change to the existing Vite
build target. Physical label printing remains a separate verification step.

From `frontend/`, run `npm run dev -- --host 127.0.0.1` and open
<http://127.0.0.1:5173/styleguide>. Add `?theme=dark` for dark. No Django
server or sign-in is needed. The route has no navigation link and no application
API calls. Vite compiles the lazy import out of release builds; `npm run build`
checks the output. The visual runner is the only supported QA build entry point
(`labo-qa` is its compile-time Vite mode, not a release mode).

The specimen root renders with `data-theme="labo-light"` or `data-theme="labo-dark"`
on its first render and neither changes the document color scheme nor themes the
workspace. A future preference should resolve an allow-listed persisted value
before first paint (server-rendered theme attribute or an approved pre-paint
bootstrap, with light as fallback); place the attribute on a common ancestor of
both the mounted workspace and its portal host. React reads the resolved value
rather than re-resolving it after mount. Portals inherit in the DOM, not from
React ownership. Leave the print layer and the separate QR popup unchanged.
