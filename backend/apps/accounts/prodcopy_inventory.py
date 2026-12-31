"""Classification of every stored text, JSON and binary column for the prod copy.

SECURITY: ``anonymize_prod_copy`` must leave no real name, email address or
free text in a restored production copy. Every concrete text, JSON, binary,
email, URL, file or IP address field of every installed model (project and
Django) is classified here as exactly one of:

- anonymized: rewritten by the command and verified before commit;
- deleted: its whole table is emptied by the command and verified empty;
- kept: left intact, with the written reason it holds no personal data.

``test_prodcopy_inventory`` fails when a field is missing from this module, is
classified twice or no longer exists, or when the anonymized and deleted
entries drift from what the command actually rewrites and verifies. The
human-readable inventory lives in docs/operations/local-prod-copy.md.
"""

from django.apps import apps
from django.db import models

# Internal types that can store a name, an address or free text. Subclasses
# (EmailField, URLField, SlugField, ImageField...) are matched by isinstance.
STORED_TEXT_FIELD_TYPES = (
    models.CharField,
    models.TextField,
    models.JSONField,
    models.BinaryField,
    models.FileField,
    models.FilePathField,
    models.GenericIPAddressField,
)
STORED_TEXT_INTERNAL_TYPES = frozenset({"ArrayField", "HStoreField"})

CHOICE = "enumerated choice: a code, never free text"
CODE = "laboratory code or identifier, kept so the copy stays navigable"
DIGEST = "fingerprint or digest of structured data, not reversible text"
SCIENTIFIC = "scientific name or taxonomic value"
INSTITUTION = "institution name or place, not a person"
LOCATION = "laboratory location or place name, kept like every location"
STRUCTURED = "structured ids, codes, counts or dates written by the server"
TECHNICAL = "Django technical metadata"
VERSION = "protocol or schema version label"

# Tables emptied by the command; their fields need no further entry.
DELETED_TABLES = {
    "accounts.AccountInvitation": "invitation tokens and recipients",
    "accounts.AccountSession": "device, browser and OS of each sign-in",
    "accounts.AuthenticationThrottle": "hashes of IP addresses or emails",
    "accounts.UserProfilePhoto": "profile photos",
    "admin.LogEntry": "object representations can hold names",
    "audit.AuditJournalProjection": (
        "derived cache of AuditLog with author names, facts and search text;"
        " journals rebuild it lazily from the anonymized audit rows"
    ),
    "cultures.AutomaticBoxCreationRequest": "resume token digests, free-text intent",
    "sessions.Session": "session payloads",
    "taxonomy.InstitutionStrainCreationRequest": (
        "idempotency receipt whose intent holds free text (strain name, donor"
        " institution, collection location)"
    ),
}

# Fields rewritten by the command: the value says how.
ANONYMIZED_FIELDS = {
    "auth.User.username": "user-<pk>",
    "auth.User.first_name": "Prod",
    "auth.User.last_name": "Copy-<pk>",
    "auth.User.email": "user-<pk>@example.invalid",
    "auth.User.password": "unusable password",
    "organizations.Organization.contact_email": "org-<pk>@example.invalid",
    "organizations.Organization.notes": "cleared",
    "organizations.PartnerInstitution.contact_name": "contact-<pk>",
    "organizations.PartnerInstitution.contact_email": "partner-<pk>@example.invalid",
    "organizations.PartnerInstitution.notes": "cleared",
    "organizations.SharingAgreement.notes": "cleared",
    "sharing.BoxReaderShare.recipient_email": "reader-<pk>@example.invalid",
    "sharing.BoxReaderShare.invitation_token_hash": "NULL",
    "taxonomy.Species.notes": "cleared",
    "taxonomy.Strain.notes": "cleared",
    "taxonomy.SpeciesTranslation.description": "cleared",
    "taxonomy.StrainTranslation.description": "cleared",
    "taxonomy.Origin.description": "cleared",
    "taxonomy.Origin.technicians": "cleared",
    "cultures.ThermalZone.notes": "cleared",
    "cultures.Box.notes": "cleared",
    "cultures.Box.stop_reason": "cleared",
    "cultures.BoxLocation.notes": "cleared",
    "cultures.BoxMovement.notes": "cleared",
    "cultures.BoxLineage.notes": "cleared",
    "cultures.BoxTransfer.notes": "cleared",
    "cultures.BoxTransferImport.source_data": "cleared (uploaded transfer file)",
    "cultures.HistoricalBoxMovement.notes": "cleared",
    "cultures.ReconstructedBoxMovement.evidence": (
        "copied source box labels and spreadsheet sources cleared"
    ),
    "cultures.BoxHistoryRevision.author_label": "user-<author_identifier>",
    "cultures.BoxHistoryRevision.reason": "fixed placeholder",
    "cultures.BoxHistoryRevision.justifications": "reasons replaced by a placeholder",
    "cultures.BoxDnaValidation.evidence_url": "https://example.invalid/dna-evidence",
    "cultures.SubcultureEvent.reason": "cleared",
    "cultures.SubcultureEvent.notes": "cleared",
    "cultures.SubcultureEvent.author_name": "user-<user_id>",
    "measurements.BiologicalMeasurement.notes": "cleared",
    "measurements.Observation.notes": "cleared",
    "measurements.SalinityMeasurement.notes": "cleared",
    "measurements.ThermalAnomaly.notes": "cleared",
    "measurements.Probe.notes": "cleared",
    "measurements.Probe.location": "cleared",
    "measurements.Probe.external_serial": "cleared",
    "measurements.Probe.external_channel": "NULL",
    "measurements.MeasurementImportReceipt.source_bytes": "blanked",
    "measurements.MeasurementImportReceipt.preparation": "blanked",
    "measurements.MeasurementImportReceipt.accepted_plan": "blanked",
    "measurements.MeasurementImportReceipt.result": "blanked",
    "measurements.HistoricalTemperatureImportReceipt.source_archive": "blanked",
    "measurements.HistoricalTemperatureImportReceipt.accepted_plan": "blanked",
    "measurements.HistoricalTemperatureImportReceipt.results": "blanked",
    "exports.ExcelImport.file_name": "import-<pk>.csv",
    "exports.ExcelImport.notes": "cleared",
    "exports.ExcelImportRow.raw_data": "cleared",
    "exports.ExcelImportRow.errors": "cleared",
    "exports.DataExport.file_name": "cleared",
    "audit.Alert.message": "cleared",
    "audit.AuditLog.description": "cleared",
    "audit.AuditLog.metadata": "cleared",
    "audit.AuditLog.original_values": "cleared",
    "audit.AuditLog.object_id": (
        "account rows remapped to the fake username; other rows keep the"
        " scientific identifier they reference"
    ),
}

# Fields left intact: the value is the written reason.
KEPT_FIELDS = {
    # Accounts
    "accounts.OrganizationMembership.role": CHOICE,
    "accounts.UserPreference.interface_language": CHOICE,
    "accounts.UserPreference.overview_grouping": CHOICE,
    "accounts.UserPreference.locations_grouping": CHOICE,
    "accounts.UserPreference.box_search_filter_desktop": CHOICE,
    "accounts.UserPreference.box_search_filter_tablet": CHOICE,
    "accounts.UserPreference.box_search_filter_phone": CHOICE,
    # Organizations
    "organizations.Organization.name": INSTITUTION,
    "organizations.Organization.slug": INSTITUTION,
    "organizations.Organization.city": INSTITUTION,
    "organizations.Organization.country": INSTITUTION,
    "organizations.Organization.time_zone": "IANA time zone name",
    "organizations.PartnerInstitution.name": INSTITUTION,
    "organizations.PartnerInstitution.city": INSTITUTION,
    "organizations.PartnerInstitution.country": INSTITUTION,
    "organizations.SharingAgreement.status": CHOICE,
    # Taxonomy
    "taxonomy.Taxon.name": SCIENTIFIC,
    "taxonomy.Taxon.rank": SCIENTIFIC,
    "taxonomy.Species.scientific_name": SCIENTIFIC,
    "taxonomy.Species.common_name": SCIENTIFIC,
    "taxonomy.Species.genus_species_code": CODE,
    "taxonomy.InstitutionSpecies.scientific_name": SCIENTIFIC,
    "taxonomy.InstitutionSpeciesPreviousName.scientific_name": SCIENTIFIC,
    "taxonomy.OrganizationSpeciesCode.code": CODE,
    "taxonomy.BiologicalProvenance.name": "collection provenance (place) name",
    "taxonomy.OrganizationProvenanceCode.code": CODE,
    "taxonomy.OrganizationProvenanceCode.country_code": "ISO country code",
    "taxonomy.OrganizationProvenanceCode.location_label": (
        "collection place label of the provenance code"
    ),
    "taxonomy.OrganizationProvenanceCode.location_key": (
        "normalized key of that collection place label"
    ),
    "taxonomy.SpeciesTranslation.language_code": "language code",
    "taxonomy.SpeciesTranslation.name": SCIENTIFIC,
    "taxonomy.StrainTranslation.language_code": "language code",
    "taxonomy.StrainTranslation.name": "strain display name",
    "taxonomy.Origin.source_type": CHOICE,
    "taxonomy.Origin.origin_institution_name": INSTITUTION,
    "taxonomy.Origin.technique": "collection or reproduction method label",
    "taxonomy.Strain.code": CODE,
    "taxonomy.Strain.origin_code": CODE,
    "taxonomy.SpeciesCodeChangeRequest.intent": (
        "profile id, proposed code and plan fingerprint"
    ),
    "taxonomy.SpeciesCodeChangeRequest.result": (
        "ids, old and new codes, revisions and code mappings"
    ),
    # Cultures
    "cultures.LocationBlock.name": LOCATION,
    "cultures.ThermalZone.name": LOCATION,
    "cultures.ThermalZone.zone_type": CHOICE,
    "cultures.BoxGlobalIdentity.allocation_reason": CHOICE,
    "cultures.Box.global_code": CODE,
    "cultures.Box.local_code": CODE,
    "cultures.Box.box_number": CODE,
    "cultures.Box.status": CHOICE,
    "cultures.Box.previous_global_code": CODE,
    "cultures.BoxLabelPrintJob.box_ids": STRUCTURED,
    "cultures.BoxLabelPrintState.fingerprint": DIGEST,
    "cultures.BoxLabelPrintState.label_language": "language code",
    "cultures.BoxLocalIdAlias.code": CODE,
    "cultures.HistoricalBoxMovement.candidate_key": CODE,
    "cultures.HistoricalBoxMovement.plan_fingerprint": DIGEST,
    "cultures.HistoricalBoxMovement.evidence": (
        "policy codes, location, measurement, movement and audit ids, weeks"
    ),
    "cultures.BoxInventoryInitialization.previous_status_counts": STRUCTURED,
    "cultures.BoxInventoryInitialization.selection_hash": DIGEST,
    "cultures.BoxMovement.kind": CHOICE,
    "cultures.SubcultureEvent.parent_state_snapshot": (
        "parent polyp count, its source code and state revision"
    ),
    "cultures.SubcultureAllocation.child_global_code": CODE,
    "cultures.BoxCodeNamespace.namespace": CODE,
    "cultures.BoxLineage.relationship_type": CHOICE,
    "cultures.PortableLineageEdge.relationship_type": CHOICE,
    "cultures.IdentificationTag.tag_type": CHOICE,
    "cultures.IdentificationTag.code": CODE,
    "cultures.IdentificationTag.url": "link encoded in a box label tag",
    "cultures.BoxTransfer.status": CHOICE,
    "cultures.TransferEnvelope.source_institution_name": INSTITUTION,
    "cultures.TransferEnvelope.destination_institution_name": INSTITUTION,
    "cultures.TransferItem.source_box_code": CODE,
    "cultures.TransferItem.source_strain_code": CODE,
    "cultures.TransferItem.species_scientific_name": SCIENTIFIC,
    "cultures.TransferItem.lineage_snapshot": "UUIDs and relationship choices",
    "cultures.BoxDonationProposal.source_institution_name": INSTITUTION,
    "cultures.BoxDonationProposal.destination_institution_name": INSTITUTION,
    "cultures.BoxDonationProposal.source_box_code": CODE,
    "cultures.BoxDonationProposal.source_strain_code": CODE,
    "cultures.BoxDonationProposal.species_scientific_name": SCIENTIFIC,
    "cultures.BoxDonationProposal.history_snapshot_version": VERSION,
    "cultures.BoxDonationProposal.history_sha256": DIGEST,
    "cultures.BoxDonationProposal.handover_mode": CHOICE,
    "cultures.BoxDonationProposal.state": CHOICE,
    "cultures.BoxDonationProposal.request_fingerprint": DIGEST,
    "cultures.BoxDonationTransitionReceipt.action": "transition action code",
    "cultures.BoxDonationTransitionReceipt.request_fingerprint": DIGEST,
    "cultures.BoxDonationTransitionReceipt.resulting_state": CHOICE,
    "cultures.BoxTransferImport.format_version": VERSION,
    "cultures.BoxTransferImport.source_transfer_id": CODE,
    "cultures.BoxTransferImport.source_organization_name": INSTITUTION,
    "cultures.BoxTransferImport.source_global_code": CODE,
    "cultures.BoxHistoryEventIdentity.kind": CHOICE,
    "cultures.BoxHistoryEventIdentity.source_key": CODE,
    "cultures.BoxHistoryEventIdentity.locator": (
        "source table names and ids of the history event"
    ),
    "cultures.BoxHistoryEventIdentity.derived_source_key": DIGEST,
    "cultures.BoxHistoryEventIdentity.source_fingerprint": DIGEST,
    "cultures.BoxHistoryEventIdentity.source_snapshot": (
        "event kind, temporal position, zone ids and source references"
    ),
    "cultures.BoxHistoryRevision.operations": (
        "operation types, event keys, kinds, temporal positions and zone ids"
    ),
    "cultures.BoxHistoryRevision.review_values": (
        "event snapshots: kinds, temporal positions, zone ids, source references"
    ),
    "cultures.BoxHistoryRevision.metadata": "producer and version labels",
    "cultures.BoxHistoryRevision.source_fingerprint": DIGEST,
    "cultures.BoxHistoryRevision.request_fingerprint": DIGEST,
    "cultures.ReconstructedMovementImport.policy": "policy code",
    "cultures.ReconstructedMovementImport.fingerprint": DIGEST,
    "cultures.ReconstructedMovementImport.counts": STRUCTURED,
    "cultures.ReconstructedBoxMovement.source_key": CODE,
    "cultures.ReconstructedBoxMovement.from_environment_c": "temperature",
    "cultures.ReconstructedBoxMovement.to_environment_c": "temperature",
    "cultures.ReconstructedBoxMovement.status": CHOICE,
    "cultures.ReconstructedBoxMovement.blockers": "blocker codes",
    # Measurements
    "measurements.BiologicalMeasurement.temporal_precision": CHOICE,
    "measurements.BiologicalMeasurement.culture_status": CHOICE,
    "measurements.BiologicalMeasurement.observer_status": CHOICE,
    "measurements.BiologicalMeasurement.origin": CHOICE,
    "measurements.BiologicalMeasurement.import_format": CHOICE,
    "measurements.MeasurementImportReceipt.source_sha256": DIGEST,
    "measurements.MeasurementImportReceipt.preparation_fingerprint": DIGEST,
    "measurements.MeasurementImportReceipt.plan_fingerprint": DIGEST,
    "measurements.Observation.observation_type": CHOICE,
    "measurements.Probe.code": CODE,
    "measurements.Probe.probe_type": CHOICE,
    "measurements.TemperatureMeasurement.source": "collection source code",
    "measurements.TemperatureMeasurement.raw_data": (
        "raw instrument payload (readings, device serial), kept as scientific"
        " temperature data"
    ),
    "measurements.ThermalAnomaly.level": CHOICE,
    "measurements.HistoricalTemperatureImportReceipt.plan_fingerprint": DIGEST,
    "measurements.HistoricalTemperatureImportReceipt.snapshot_sha256": DIGEST,
    "measurements.HistoricalTemperatureReading.association_status": CHOICE,
    "measurements.HistoricalTemperatureReading.temperature_c": "temperature",
    # Spreadsheet evidence of historical temperatures: on PostgreSQL its
    # validity trigger pins the box label to the box code pattern and every
    # value to the reading or measurement it proves, and the file names come
    # from the fixed registry in historical_temperature_source.SOURCES.
    "measurements.HistoricalTemperatureEvidence.source_file": (
        "registered workbook name (historical_temperature_source.SOURCES)"
    ),
    "measurements.HistoricalTemperatureEvidence.source_sha256": DIGEST,
    "measurements.HistoricalTemperatureEvidence.sheet": "workbook sheet name",
    "measurements.HistoricalTemperatureEvidence.temperature_cell": "cell reference",
    "measurements.HistoricalTemperatureEvidence.temperature_merged_range": (
        "cell range reference"
    ),
    "measurements.HistoricalTemperatureEvidence.source_value": "temperature",
    "measurements.HistoricalTemperatureEvidence.source_box": (
        "box label pinned to the box code pattern"
    ),
    "measurements.HistoricalTemperatureEvidence.polyp_cell": "cell reference",
    "measurements.HistoricalTemperatureEvidence.polyp_value": "polyp count",
    "measurements.HistoricalTemperatureEvidence.ephyrae_cell": "cell reference",
    "measurements.HistoricalTemperatureEvidence.ephyrae_value": "ephyra count",
    "measurements.HistoricalTemperatureEvidence.week_cell": "cell reference",
    "measurements.HistoricalTemperatureEvidence.week_value": "ISO week number",
    # Exports
    "exports.ExcelImport.status": CHOICE,
    "exports.DataExport.export_type": CHOICE,
    "exports.DataExport.file_format": CHOICE,
    "exports.DataExport.filters": "institution, species, strain, box and zone ids, dates",
    # Audit
    "audit.Alert.alert_type": CHOICE,
    "audit.Alert.level": CHOICE,
    "audit.AuditLog.action": CHOICE,
    "audit.AuditLog.object_type": "object type code",
    # Sharing
    "sharing.BoxReaderShare.mode": CHOICE,
    "sharing.BoxReaderShare.schema_version": VERSION,
    "sharing.BoxReaderShare.selectors": "disclosure catalogue selector codes",
    "sharing.BoxReaderShare.delivery_status": CHOICE,
    "sharing.BoxReaderShareCapture.schema_version": VERSION,
    "sharing.BoxReaderShareCapture.content": (
        "scientific snapshot contract, which never reads accounts or notes"
    ),
    "sharing.BoxReaderShareCapture.content_sha256": DIGEST,
    # Django
    "auth.Permission.name": TECHNICAL,
    "auth.Permission.codename": TECHNICAL,
    "auth.Group.name": "permission group name",
    "contenttypes.ContentType.app_label": TECHNICAL,
    "contenttypes.ContentType.model": TECHNICAL,
}


def field_label(model, field_name):
    return f"{model._meta.label}.{field_name}"


def is_stored_text_field(field):
    return isinstance(field, STORED_TEXT_FIELD_TYPES) or (
        field.get_internal_type() in STORED_TEXT_INTERNAL_TYPES
    )


def stored_text_fields():
    """Every concrete text-like field of every installed model, by label."""
    labels = {}
    for model in apps.get_models(include_auto_created=True):
        for field in model._meta.concrete_fields:
            if is_stored_text_field(field):
                labels[field_label(model, field.name)] = field
    return labels


def unclassified_fields():
    """Labels of stored text fields that this module does not classify."""
    classified = ANONYMIZED_FIELDS.keys() | KEPT_FIELDS.keys()
    return sorted(
        label
        for label in stored_text_fields()
        if label not in classified and label.rsplit(".", 1)[0] not in DELETED_TABLES
    )
