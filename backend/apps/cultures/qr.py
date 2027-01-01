"""QR code helpers for boxes.

A box QR code encodes a stable public URL with the permanent Global ID,
falling back to the numeric primary key only for boxes without a Global ID.
The scan entry is independent of the detail route so printed labels keep working.
"""

from __future__ import annotations

import io

import qrcode
from django.conf import settings
from django.urls import reverse
from qrcode.image.svg import SvgPathImage

from .identity_resolution import resolve_box_identity
from .models import Box, IdentificationTag


def _canonical_box(box: Box) -> Box:
    if box.merged_into_id is None:
        return box
    return resolve_box_identity(
        Box.objects.filter(organization_id=box.organization_id), box.pk
    )


def box_scan_url(box: Box, *, public_base_url: str | None = None) -> str:
    """Return the canonical scan entry, preserving numeric links for legacy boxes."""
    box = _canonical_box(box)
    if box.global_identity_id is not None:
        path = reverse("scan_boite_global", args=[box.global_identity_id])
    else:
        path = reverse("scan_boite", args=[box.id])
    return f"{(public_base_url or settings.PUBLIC_BASE_URL).rstrip('/')}{path}"


def box_qr_image_url(box: Box) -> str:
    """Return the absolute URL of the canonical box QR code SVG image."""
    box = _canonical_box(box)
    return f"{settings.PUBLIC_BASE_URL}{reverse('qr_boite', args=[box.id])}"


def render_qr_svg(data: str, *, box_size: int = 10, border: int = 2) -> bytes:
    """Render ``data`` as a self-contained SVG QR code (vector, printable)."""
    return _build_qr(data, box_size=box_size, border=border, factory=SvgPathImage)


def render_qr_png(data: str, *, box_size: int = 10, border: int = 2) -> bytes:
    """Render ``data`` as a PNG QR code (needs Pillow)."""
    return _build_qr(data, box_size=box_size, border=border, factory=None)


def _build_qr(data: str, *, box_size: int, border: int, factory) -> bytes:
    qr = qrcode.QRCode(
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=box_size,
        border=border,
    )
    qr.add_data(data)
    qr.make(fit=True)
    image = qr.make_image(image_factory=factory)
    buffer = io.BytesIO()
    image.save(buffer)
    return buffer.getvalue()


def sync_box_qr_tag(box: Box) -> IdentificationTag:
    """Create or refresh the QR :class:`IdentificationTag` for a box.

    The tag stores the URL the printed code points to so it can be listed in
    the admin and the API without recomputing it.
    """
    box = _canonical_box(box)
    tag, _ = IdentificationTag.objects.update_or_create(
        organization=box.organization,
        box=box,
        tag_type=IdentificationTag.TagType.QR,
        defaults={"code": f"box:{box.id}", "url": box_scan_url(box)},
    )
    return tag
