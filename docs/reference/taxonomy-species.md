# Taxonomy, species, and strains

`Species` remains the shared reference for strains and boxes. `InstitutionSpecies` stores the scientific name and AphiaID specific to an institution, without moving historical relationships or switching all consumers to that name. `OrganizationSpeciesCode` stores the institution's AAA code; it is neither the shared code nor a URL key. The BBB code and biological provenance cannot be inferred from a supplier, a donation, or a historical string.

## Institutional catalogue

Administration > Espèces requires an active Admin in the selected institution and lives at `/administration/species`. Its catalogue links to the shared member page at `/species/<species_id>`, including for admins. Legacy `/administration/species-strains` URLs redirect to the catalogue. A species already used by the institution has the same actions with or without a profile. The `…/institution-species/resolve/` POST checks authorization and then returns `410 institution_species_resolution_retired`, without creating a profile, code, or audit entry. React does not call it; opening a detail page or dialog assigns nothing.

Creation is explicit via POST, and profile edits use PATCH with `expected_revision`. With no profile, `PATCH …/historical/<species_id>/` explicitly saves the name and AphiaID without changing the shared reference or assigning an AAA code. An unchanged state writes nothing; if a profile has been created in the meantime, the response is `409 stale_revision` and the client offers to reload. Editing the name and WoRMS reference does not depend on AAA. WoRMS search returns species-rank results; the user explicitly selects a reference or enters a name without one. A reference that has become incompatible must be explicitly removed or replaced. There is no automatic taxonomic correction. Box-dependent counts and dates use only the full collection; the date bounds come from canonical records, not a technical creation date.

## Strains

Without a profile, `POST …/historical/<species_id>/strains/` can establish the profile and its AAA assignment in the same transaction as the strain. With or without a profile, a missing AAA assignment can be saved only if the server finds exactly one current code in the institution's data. This workflow does not generate any new AAA code. Missing or contradictory evidence, or a collision, blocks creation without partial writes; existing identifiers remain unchanged.

Acquisition, coordinates, and a descriptive name are saved only if provided. Django allocates X and saves `AAA-BBB-X` as the strain code; a box uses that saved prefix, followed by `.YYY`. An identical creation intent reuses its `request_id`, and a changed intent uses a different one. Already committed requests from the old contract can still be replayed. Each strain card labels the recorded provenance and acquisition above its box table. The table shows the dates of the first and last records; do not substitute a creation date when no record exists. This workflow does not support correcting a box's species or editing a strain.

### Provenance codes by location

The Administration dialog never assigns a BBB from country alone. An Admin chooses a listed code or creates one by entering three letters (`A–Z` after uppercasing) and recording a country and a location label (city, region, or zone). The two unknown checkboxes are independent; either or both can be checked. Unknown is stored as a flag, not as a reserved code or a label. The same BBB can be used by different institutions, but cannot describe two records within one institution.

On both strain-creation routes, send `link_collection_location` alone for provenance reuse. For a new assignment, send `bbb_code` and either `country` (an accepted ISO alpha-2 code) or `country_unknown: true`, and either `location_label` or `location_unknown: true`. Omit the country or label when its unknown flag is set. The Administration collection-location list returns only the active institution's assignments, including any recorded country, the label, both flags, and `is_classified`.

A known country plus a label has one BBB in that institution. Label comparison collapses whitespace and is case- and width-insensitive (Unicode NFKC + casefold); the stored display label is not normalized for comparison. Typing that same code and metadata can reuse it; typing a different code for the same place returns a conflict with the existing code to select. A missing country or label does not establish that two differently coded records represent the same place. Creation is serialized with the existing species-action locks, enforced by database constraints, and audited in the strain transaction. Reuse never edits a provenance record and does not create another provenance audit entry.

Migration `taxonomy.0016` adds classification fields without rewriting identifiers or existing provenance data. Existing codes are unclassified and remain selectable as-is, including those with no country. A previously recorded country is preserved, but labels, GPS, donors, and code text are never interpreted as classification evidence. A reverse is allowed only if it can restore the old one-code-per-country constraint without losing classifications or unknown flags. Do not rely on an application-only rollback after the new contract has accepted writes.

## AAA code change

`GET …/code-change-preview/?proposed_code=…` is an advisory preview: `200` does not imply `feasible`, and it reserves or changes nothing. No React screen is mounted for this change. No route invokes the internal service `apply_species_code_change`: it requires the expected plan, an idempotent intent, and revalidation under locks. Affected identities are updated consistently and audited in a single transaction; there is no implicit rename, no manifest authorized by a preview, and no proof of PostgreSQL validation from SQLite.

See the [institutional appendix](annexes/institution-species-foundation.md), the [original service contract](../archive/sources-fusion/species-code-change-apply.md), and the [routes](api.md).
