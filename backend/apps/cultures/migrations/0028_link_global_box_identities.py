"""Link each donation identity to the operational Global ID of its Box.

A ``GlobalBoxIdentity`` (donation chain) is linked to a ``BoxGlobalIdentity``
only when the evidence is unique:

- matched: every episode Box of the chain carries the same non-NULL Global ID,
  and no other chain claims that Global ID. The link is set.
- donation-only: an episode Box has no Global ID (legacy NULL means "not
  initialized"). No Global ID is allocated; the chain stays unlinked.
- orphan: the chain has no episode. It stays unlinked.
- ambiguous: the chain's Boxes carry several Global IDs, or several chains
  claim the same Global ID. Every claimant stays unlinked; nothing is guessed.
- operational-only: a Global ID with no chain needs nothing.

No UUID is written or rewritten and no row is created or deleted: only the
NULL link column of matched chains is filled. Already linked chains and Global
IDs are left as they are, so running it again changes nothing. The reverse
clears only the links (the schema reverse of 0027 then drops the column).
``check_data_health`` counts the chains that stay unlinked.
"""

from collections import defaultdict

from django.db import migrations


def link_identities(apps, schema_editor):
    GlobalBoxIdentity = apps.get_model("cultures", "GlobalBoxIdentity")
    BoxOwnershipEpisode = apps.get_model("cultures", "BoxOwnershipEpisode")

    unlinked = set(
        GlobalBoxIdentity.objects.filter(box_identity__isnull=True).values_list(
            "pk", flat=True
        )
    )
    if not unlinked:
        return
    # chain pk -> Global IDs of its episode Boxes (None for a NULL Global ID).
    box_ids_by_chain = defaultdict(set)
    for chain_id, global_id in BoxOwnershipEpisode.objects.filter(
        identity_id__in=unlinked,
    ).values_list("identity_id", "local_box__global_identity_id"):
        box_ids_by_chain[chain_id].add(global_id)
    candidates = {
        chain_id: next(iter(global_ids))
        for chain_id, global_ids in box_ids_by_chain.items()
        if len(global_ids) == 1 and None not in global_ids
    }
    claims = defaultdict(list)
    for chain_id, global_id in candidates.items():
        claims[global_id].append(chain_id)
    already_linked = set(
        GlobalBoxIdentity.objects.filter(box_identity__in=list(claims)).values_list(
            "box_identity_id", flat=True
        )
    )
    for global_id, chain_ids in sorted(claims.items(), key=lambda item: str(item[0])):
        if len(chain_ids) != 1 or global_id in already_linked:
            continue
        GlobalBoxIdentity.objects.filter(
            pk=chain_ids[0], box_identity__isnull=True
        ).update(box_identity=global_id)


def unlink_identities(apps, schema_editor):
    apps.get_model("cultures", "GlobalBoxIdentity").objects.filter(
        box_identity__isnull=False
    ).update(box_identity=None)


class Migration(migrations.Migration):
    dependencies = [
        ("cultures", "0027_global_box_identity_link"),
    ]

    operations = [
        migrations.RunPython(link_identities, unlink_identities),
    ]
