from django.db import migrations


GUARDS = """
CREATE FUNCTION enforce_thermal_zone_block_organization() RETURNS trigger AS $$
DECLARE
    block_organization_id bigint;
BEGIN
    IF NEW.block_id IS NOT NULL THEN
        SELECT organization_id INTO block_organization_id
        FROM cultures_locationblock WHERE id = NEW.block_id FOR UPDATE;
        IF block_organization_id IS DISTINCT FROM NEW.organization_id THEN
            RAISE EXCEPTION 'Thermal zone block must belong to the same institution'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_thermal_zone_block_organization
BEFORE INSERT OR UPDATE OF block_id, organization_id ON cultures_thermalzone
FOR EACH ROW EXECUTE FUNCTION enforce_thermal_zone_block_organization();

CREATE FUNCTION enforce_location_block_organization() RETURNS trigger AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM cultures_thermalzone
        WHERE block_id = NEW.id AND organization_id <> NEW.organization_id
    ) THEN
        RAISE EXCEPTION 'Location block institution cannot differ from linked locations'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_location_block_organization
BEFORE UPDATE OF organization_id ON cultures_locationblock
FOR EACH ROW EXECUTE FUNCTION enforce_location_block_organization();
"""

REMOVE_GUARDS = """
DROP TRIGGER IF EXISTS enforce_location_block_organization ON cultures_locationblock;
DROP FUNCTION IF EXISTS enforce_location_block_organization();
DROP TRIGGER IF EXISTS enforce_thermal_zone_block_organization ON cultures_thermalzone;
DROP FUNCTION IF EXISTS enforce_thermal_zone_block_organization();
"""


def install_guards(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(GUARDS)


def remove_guards(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(REMOVE_GUARDS)


class Migration(migrations.Migration):
    dependencies = [
        ("cultures", "0032_locationblock_thermalzone_block_and_more"),
    ]

    operations = [migrations.RunPython(install_guards, remove_guards)]
