"""Synthetic personal values for the prod copy anonymizer, and a full-database scan.

Test support only. ``seed_personal_values`` writes one synthetic person (name,
email address) and one synthetic note into every anonymized column and every
deleted table that can be created without an import pipeline.
``find_seeded_values`` then reads every row of every table in the database,
not only the inventoried columns, and reports the ``table.column`` cells that
still contain any of those values. No real data is involved anywhere.
"""

import json
from datetime import timedelta
from uuid import uuid4

from django.contrib.admin.models import ADDITION, LogEntry
from django.contrib.auth import get_user_model
from django.contrib.contenttypes.models import ContentType
from django.contrib.sessions.models import Session
from django.db import connection

from apps.accounts.models import (
    AccountInvitation,
    AccountSession,
    AuthenticationThrottle,
    OrganizationMembership,
    UserProfilePhoto,
)
from apps.audit.models import Alert, AuditJournalProjection, AuditLog
from apps.cultures.history_revision_models import BoxHistoryRevision, BoxHistoryStream
from apps.cultures.models import (
    AutomaticBoxCreationRequest,
    Box,
    BoxDnaValidation,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    BoxTransfer,
    BoxTransferImport,
    HistoricalBoxMovement,
    SubcultureEvent,
    ThermalZone,
)
from apps.exports.models import DataExport, ExcelImport, ExcelImportRow
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureImportReceipt,
    MeasurementImportReceipt,
    Observation,
    Probe,
    SalinityMeasurement,
    ThermalAnomaly,
)
from apps.organizations.models import Organization, PartnerInstitution, SharingAgreement
from apps.sharing.models import BoxReaderShare
from apps.taxonomy.models import (
    InstitutionStrainCreationRequest,
    Origin,
    Species,
    SpeciesTranslation,
    Strain,
    StrainTranslation,
)

from .test_profile_photo import flat_jpeg

FIRST_NAME = "Zephyrine"
LAST_NAME = "Quillard"
NAME = f"{FIRST_NAME} {LAST_NAME}"
USERNAME = "zquillard"
EMAIL = "zephyrine.quillard@seeded.test"
NOTE = "Seeded confidential note"
# Searched case-insensitively. The surname is also part of the username, the
# email address and the file names, so every variant is caught.
TOKENS = (FIRST_NAME.lower(), LAST_NAME.lower(), NOTE.lower())
PERSONAL = f"{NOTE}: ask {NAME} at {EMAIL}"


def seed_personal_values(now):
    """Create synthetic rows holding the seeded values; return the person."""
    user = get_user_model().objects.create_user(
        username=USERNAME,
        first_name=FIRST_NAME,
        last_name=LAST_NAME,
        email=EMAIL,
        password="seeded-password",
    )
    organization = Organization.objects.create(
        name="Synthetic Aquarium", contact_email=EMAIL, notes=PERSONAL
    )
    partner_organization = Organization.objects.create(name="Synthetic Partner")
    PartnerInstitution.objects.create(
        name="Synthetic Station",
        contact_name=NAME,
        contact_email=EMAIL,
        notes=PERSONAL,
    )
    SharingAgreement.objects.create(
        owner_organization=organization,
        partner_organization=partner_organization,
        notes=PERSONAL,
    )
    membership = OrganizationMembership.objects.create(
        user=user, organization=organization, role="admin"
    )

    _seed_deleted_tables(now, user, organization, membership)
    zone, box, child_box = _seed_cultures(now, user, organization, partner_organization)
    _seed_measurements(now, user, organization, zone, box)
    _seed_exports_and_audit(user, organization, box)
    return user


def _seed_deleted_tables(now, user, organization, membership):
    AccountInvitation.objects.create(
        membership=membership,
        generation=1,
        issued_at=now,
        expires_at=now + timedelta(days=1),
    )
    AuthenticationThrottle.objects.create(
        scope="login:email",
        key_hash="c" * 64,
        event_count=1,
        window_started_at=now,
    )
    session = Session.objects.create(
        session_key="z" * 32,
        session_data=json.dumps({"name": NAME, "email": EMAIL}),
        expire_date=now + timedelta(days=1),
    )
    AccountSession.objects.create(
        user=user,
        session=session,
        device="desktop",
        browser="firefox",
        os="linux",
        last_activity_at=now,
    )
    UserProfilePhoto.objects.create(
        user=user, version=uuid4(), jpeg=flat_jpeg() + NAME.encode()
    )
    LogEntry.objects.create(
        user=user,
        content_type=ContentType.objects.get_for_model(user),
        object_id=str(user.pk),
        object_repr=NAME,
        action_flag=ADDITION,
        change_message=PERSONAL,
    )
    AutomaticBoxCreationRequest.objects.create(
        organization=organization,
        actor=user,
        request_id=uuid4(),
        resume_token_hash="d" * 64,
        intent={"notes": PERSONAL},
    )


def _seed_cultures(now, user, organization, partner_organization):
    species = Species.objects.create(
        scientific_name="Synthetica seeded", notes=PERSONAL
    )
    origin = Origin.objects.create(
        source_type="field_collection",
        description=PERSONAL,
        technicians=NAME,
    )
    strain = Strain.objects.create(
        species=species,
        organization=organization,
        code="SYN-1",
        origin=origin,
        notes=PERSONAL,
    )
    SpeciesTranslation.objects.create(
        species=species, language_code="en", name="Seeded jelly", description=PERSONAL
    )
    StrainTranslation.objects.create(
        strain=strain, language_code="en", name="Seeded strain", description=PERSONAL
    )
    InstitutionStrainCreationRequest.objects.create(
        organization=organization,
        actor=user,
        request_id=uuid4(),
        intent={"name": NAME, "donor_institution": PERSONAL},
        strain=strain,
    )
    zone = ThermalZone.objects.create(
        organization=organization, name="Synthetic cabinet", notes=PERSONAL
    )
    other_zone = ThermalZone.objects.create(
        organization=organization, name="Synthetic tank"
    )
    box = Box.objects.create(
        organization=organization,
        global_code="SYN-2026-001",
        box_number="1",
        strain=strain,
        thermal_zone=zone,
        notes=PERSONAL,
        stop_reason=PERSONAL,
    )
    child_box = Box.objects.create(
        organization=organization,
        global_code="SYN-2026-002",
        box_number="2",
        strain=strain,
    )
    BoxLocation.objects.create(
        box=box, thermal_zone=zone, starts_at=now, notes=PERSONAL
    )
    origin_location = BoxLocation.objects.create(
        box=box, thermal_zone=zone, starts_at=now
    )
    destination_location = BoxLocation.objects.create(
        box=box, thermal_zone=other_zone, starts_at=now
    )
    BoxMovement.objects.create(
        box=box,
        to_thermal_zone=other_zone,
        user=user,
        notes=PERSONAL,
        kind="unclassified",
    )
    SubcultureEvent.objects.create(
        parent_box=box,
        user=user,
        event_date=now.date(),
        reason=PERSONAL,
        notes=PERSONAL,
        author_name=NAME,
        occurred_at=now,
        parent_state_sequence=1,
        parent_polyp_count_before=10,
        allocated_polyp_count=None,
        parent_polyp_count_after=None,
        parent_state_snapshot={"polyp_count": 10, "source": None, "revision": 1},
    )
    SubcultureEvent.objects.create(
        parent_box=child_box,
        user=user,
        event_date=now.date(),
        reason=PERSONAL,
        notes=PERSONAL,
        author_name=NAME,
    )
    BoxLineage.objects.create(parent_box=box, child_box=child_box, notes=PERSONAL)
    BoxTransfer.objects.create(
        box=box,
        from_organization=organization,
        to_organization=partner_organization,
        user=user,
        notes=PERSONAL,
    )
    BoxTransferImport.objects.create(
        format_version="polypbase-transfer-v1",
        source_transfer_id="7",
        source_organization_name="Synthetic Partner",
        source_global_code="SYN-2025-007",
        destination_organization=organization,
        created_box=child_box,
        imported_by=user,
        source_data={"note": PERSONAL, "sender": EMAIL},
    )
    HistoricalBoxMovement.objects.create(
        box=box,
        iso_year=2024,
        iso_week=1,
        from_thermal_zone=zone,
        to_thermal_zone=other_zone,
        origin_location=origin_location,
        destination_location=destination_location,
        candidate_key="seeded-candidate",
        plan_fingerprint="e" * 64,
        evidence={"reviewed": True},
        accepted_by=user,
        notes=PERSONAL,
    )
    BoxDnaValidation.objects.create(
        box=box,
        evidence_url=f"https://files.example.com/{USERNAME}-dna",
        created_by=user,
        updated_by=user,
    )
    stream = BoxHistoryStream.objects.create(
        organization=organization, box=box, original_box_id=box.pk
    )
    # The author label is captured from the account's full name on save.
    BoxHistoryRevision.objects.create(
        stream=stream,
        sequence=1,
        author=user,
        reason=PERSONAL,
        operations=[
            {
                "type": "adjust_event_kind",
                "target": {"key": "movement:1"},
                "kind": "movement",
            }
        ],
        justifications=[{"operation_index": 0, "reason": PERSONAL}],
        source_fingerprint="a" * 64,
        request_fingerprint="b" * 64,
    )
    BoxReaderShare.objects.create(
        organization=organization,
        box=box,
        recipient_email=EMAIL,
        mode="frozen",
        schema_version="1",
        selectors={},
        invitation_token_hash="f" * 64,
        invitation_issued_at=now,
        invitation_expires_at=now + timedelta(days=1),
        access_expires_at=now + timedelta(days=30),
        created_by=user,
    )
    return zone, box, child_box


def _seed_measurements(now, user, organization, zone, box):
    BiologicalMeasurement.objects.create(
        box=box, measured_on=now.date(), polyp_count=0, notes=PERSONAL, user=user
    )
    Observation.objects.create(
        box=box, observed_on=now.date(), notes=PERSONAL, user=user
    )
    SalinityMeasurement.objects.create(
        thermal_zone=zone,
        measured_on=now.date(),
        salinity_psu="35.10",
        user=user,
        notes=PERSONAL,
    )
    ThermalAnomaly.objects.create(thermal_zone=zone, starts_at=now, notes=PERSONAL)
    Probe.objects.create(
        organization=organization,
        thermal_zone=zone,
        code="SYN-PROBE-1",
        probe_type="iminilide",
        location=PERSONAL,
        notes=PERSONAL,
        external_serial=f"{USERNAME}-serial",
        external_channel=1,
    )
    MeasurementImportReceipt.objects.create(
        organization=organization,
        actor_id=user.pk,
        source_sha256="1" * 64,
        source_bytes=f"date,notes\n2026-01-05,{PERSONAL}\n".encode(),
        preparation_fingerprint="2" * 64,
        plan_fingerprint="3" * 64,
        preparation={"rows": [{"notes": PERSONAL}]},
        accepted_plan={"observer": NAME},
        result={"rows": [{"notes": PERSONAL}]},
    )
    HistoricalTemperatureImportReceipt.objects.create(
        organization=organization,
        actor_id=user.pk,
        plan_fingerprint="4" * 64,
        snapshot_sha256="5" * 64,
        accepted_plan={"observer": NAME},
        source_archive=f"PK\x03\x04{PERSONAL}".encode(),
        results={"notes": PERSONAL},
    )


def _seed_exports_and_audit(user, organization, box):
    excel_import = ExcelImport.objects.create(
        organization=organization,
        file_name=f"{USERNAME}-measurements.xlsx",
        user=user,
        notes=PERSONAL,
    )
    ExcelImportRow.objects.create(
        excel_import=excel_import,
        row_number=1,
        raw_data={"observer": NAME, "notes": PERSONAL},
        errors=[PERSONAL],
    )
    DataExport.objects.create(
        organization=organization,
        export_type="inventory",
        file_format="csv",
        filters={"boxes": [box.pk]},
        user=user,
        file_name=f"{USERNAME}-inventory.csv",
    )
    Alert.objects.create(
        organization=organization,
        box=box,
        alert_type="other",
        level="info",
        message=PERSONAL,
        created_by=user,
    )
    account_audit = AuditLog.objects.create(
        organization=organization,
        user=user,
        action=AuditLog.Action.UPDATE,
        object_type="account",
        object_id=USERNAME,
        description=PERSONAL,
        metadata={"name": NAME, "email": EMAIL},
        original_values={"email": EMAIL},
    )
    AuditLog.objects.create(
        organization=organization,
        user=user,
        action=AuditLog.Action.UPDATE,
        object_type="account",
        object_id=f"former-{USERNAME}",
        description=PERSONAL,
    )
    AuditJournalProjection.objects.create(
        audit=account_audit,
        action_code="account_updated",
        group_code="accounts",
        author_name=NAME,
        facts={"author": NAME},
        detail_facts={"email": EMAIL},
        comparison={"before": PERSONAL},
        search_text=PERSONAL,
        box=box,
        location_name="Synthetic cabinet",
    )


def _as_text(value):
    if isinstance(value, memoryview):
        value = bytes(value)
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", "replace")
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)
    return str(value)


def find_seeded_values():
    """Every ``table.column`` of the whole database holding a seeded value.

    Reads every row of every table, whatever the model inventory says, so a
    column the anonymizer does not know about is still searched. JSON
    escapes are harmless: the tokens are ASCII.
    """
    hits = set()
    with connection.cursor() as cursor:
        for table in sorted(connection.introspection.table_names(cursor)):
            cursor.execute(f"SELECT * FROM {connection.ops.quote_name(table)}")
            columns = [column[0] for column in cursor.description]
            for row in cursor.fetchall():
                for column, value in zip(columns, row, strict=True):
                    if value is None:
                        continue
                    text = _as_text(value).lower()
                    if any(token in text for token in TOKENS):
                        hits.add(f"{table}.{column}")
    return sorted(hits)


def database_state(*, exclude=frozenset()):
    """Every row of every table, for before/after comparisons.

    ``exclude`` lists ``table.column`` cells left out, for values that are
    regenerated on each run (the random unusable password hash).
    """
    state = {}
    with connection.cursor() as cursor:
        for table in sorted(connection.introspection.table_names(cursor)):
            cursor.execute(f"SELECT * FROM {connection.ops.quote_name(table)}")
            columns = [column[0] for column in cursor.description]
            rows = [
                tuple(
                    _as_text(value) if value is not None else None
                    for column, value in zip(columns, row, strict=True)
                    if f"{table}.{column}" not in exclude
                )
                for row in cursor.fetchall()
            ]
            state[table] = sorted(rows, key=repr)
    return state
