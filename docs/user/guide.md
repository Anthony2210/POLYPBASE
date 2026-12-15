# Polypbase internal user guide

This guide accompanies the release. It is not displayed in the application.

## Factual records

Each box can have at most one biological record per ISO week. A second
submission is rejected without changing anything, even on the same date and
with `0/0`. Use the correction action on the existing record; it uses PATCH
and preserves the audit trail. Week-only records without an exact date cannot
yet be imported or saved through the generic workflow.

Alerts have been retired and are no longer an active feature. Counts,
temperatures, trends, and deviations from a target are presented as facts,
without inferred operational or biological warnings. A drop in polyp count or
a temperature deviation does not generate an alert. There is no longer a
workflow for viewing or resolving alerts.

A value of `0` is a real measurement, distinct from missing data. The action
history and `AuditLog` entries remain active and are preserved, including past
actions related to alerts. Only the historical `Alert` storage is dormant;
retiring the feature does not delete its data.

## Deactivate a box

**Disable tracking** removes a box from active tracking without deleting its
records, lineage, or associated actions. An administrator can reactivate a
deactivated box. Prefer this action to permanent deletion.

## Moving a box and correcting a move

Ordinary moves between zones are limited to one per box per ISO week in the
Europe/Paris time zone. Initial assignment, qualification, and reactivation
are separate operations. The server checks the expected location and may ask
you to reload after a concurrent change.

**Last movement** appears below the latest record. The pencil icon turns the
banner into an inline editor; it does not create another movement. An
administrator or authorized technician can correct a movement at any time,
regardless of who recorded it, but Django validates the periods and chronology.
For a legacy event whose provenance is not established, only the notes can be
corrected. If there is a conflict, reload and review the details. Do not force
the change or silently resubmit it.

An entry into or exit from a location period in the history or chart is not,
by itself, proof of a physical move.

## View or add DNA evidence

The badge next to the box code shows whether a DNA evidence link has been
entered. Use the badge to view the link, who added it, and when. An
administrator or technician at the active institution can add, edit, or remove
the evidence. If there is a conflict, review the box details before retrying.
Removing the evidence leaves a trace in the history.

In **New box**, the DNA evidence link is optional. Enter an HTTP or HTTPS URL.
Polypbase does not verify the contents of the evidence or pass it on to the
species, strain, or child boxes.

## Secure your account

Open **Profile > Security** to request a password change link at the address
shown. Check your spam folder if the message does not arrive. The link can be
used once and expires after the duration shown on the Security tab. Changing the
password signs out the other devices using your account.

Under **My sessions**, look for **This device** to identify the session you
are using. To sign out another device, select **Sign out device** next to it,
or use **Sign out other devices**. Enter your account password to confirm. The
closed devices will have to sign in again. Device names are approximate; older
sessions may not show every detail.

## Administration on desktop

On desktop, choose **Administration** in the main navigation. It appears only
if you can administer the active institution.

Administration opens on **Team**. The active institution is shown beside the
page title. The links below appear in this order: **Team**, **Inventory**, **Species**,
**Locations**, **Sending and receiving**, **History**, **Institution settings**. Detail pages do not show the section
links. On a tablet or phone, the Administration entry is hidden and opening
an Administration link takes you straight to the home page without a message.

**Institution settings** holds the two temperature deviation thresholds of the
active institution. A location is **Normal** while the difference between its
mean over the last 4 hours and its target, rounded to one decimal as shown on
screen, is at most the first threshold, **Watch** up to the second threshold,
and **Out of range** beyond. With a 0.5 °C threshold, a difference of 0.54 °C
shows 0.5 °C and stays Normal, while 0.55 °C shows 0.6 °C and is Watch. Each
level appears on the **Deviation from target** row of the **Temperatures** card,
with its limit and a colored example curve against the dashed target. In French,
values use a comma; a dot is also accepted. Only administrators can save. When
values change, use **Cancel** to restore the saved values or **Save** to apply
valid changes. The app asks before discarding changes when you leave the tab.
Each saved change appears in **History** with the old and new values.

The former **Shared references** and **Institutions** sections have been
removed. A species already used by the institution offers the same actions
with or without a profile. Opening its details does not save anything.
Changing the name or WoRMS reference and creating a strain go through their
respective forms and server-side validation.

## Propose a donation of an entire box

In **Administration > Sending and receiving**, choose **Send**, then select a
box and the destination institution. Check the box's eligibility and history,
then confirm that you want to send the proposal. Both institutions can view
the proposal details in their respective lists. The box remains under the
source institution's control, and its history is not shared with the
recipient. There is no accept or cancel button. Only the source institution
can cancel, and only through the API.

Donation is the only type of shipment offered in the interface. The external
sharing screens are not accessible, and the former CSV transfer workflow has
been removed. CSV export for tracking records is still available.

## Roles

- **Administrator**: team, locations, species, donation proposals, and box
  deactivation and reactivation, subject to permissions at the active institution.
- **Technician**: view and enter lab data and perform authorized operations on
  boxes at their institution.
- **Read-only mode**: view data only; no changes allowed.

## Verification after an update

Validate the release locally with synthetic data: create and correct a record,
check zero values and the action history, move a box and correct the movement,
and check transplanting and CSV export. Do not test a retired workflow as though
it were active. After an explicitly authorized deployment, service checks must
not create scientific data solely for a smoke test. Verify that box and location
pages have no alert workflows or warnings inferred from measurements. Also
check the application on a tablet before going live.

## Find a box and enter a record

First choose the correct institution, then search for the box code or scan its
QR code. Verify the code and location on the box page before entering a record.
To correct an existing record, open its correction action rather than creating
another record. If there is a conflict, review the box details before retrying.

**New box** requires an existing strain, a location, an entry date, and an
initial count. The server assigns the code after confirmation. Do not start
again with a new draft while the outcome of the first submission is still
unknown.

## Read location and probe data

On the location page, distinguish between the target, observed measurements,
and aggregates. **Thermal control** shows the available measurements from the
last four hours. An empty chart means neither that the temperature is zero nor
that an outage has been confirmed. Condensed series are not individual readings.
Probes do not generate automatic alerts.

## Manage species and strains

In **Administration > Species**, select the institution's profile. For a new
species, search WoRMS and explicitly select the result, or use **Enter manually without WoRMS**.
On an existing profile, edit the name and reference under **Scientific name and WoRMS**.
A renamed species keeps its previous name in its history and in search.
A historical species record without a profile does not offer these actions:
opening the record does not create a profile.

On a profile with a WoRMS reference, **Check on WoRMS** asks WoRMS whether the
recorded name is still its accepted name. If WoRMS gives another accepted name,
both names are shown side by side and nothing changes until you select
**Update name**. The previous name stays in the species history and in search.
The species code, strains, boxes, and records do not change; a code change may
be suggested but is never applied.

**Add a strain** requires a country and its institutional code if needed.
Acquisition details, coordinates, and a descriptive name are optional. Django
assigns the strain number and final code. If the AAA code is missing or
inconsistent, creation is blocked rather than inventing a code.

For detailed rules and API limits, see the [documentation index](../INDEX.md).
