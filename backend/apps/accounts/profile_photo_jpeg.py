import re

PHOTO_SIZE = 256
MAX_PHOTO_BYTES = 100_000

SOI = b"\xff\xd8"
EOI = b"\xff\xd9"
# In a scan an 0xff data byte is followed by 0x00, never by a marker.
SCAN_MARKER = re.compile(b"\xff([^\x00])")


def _is_metadata(marker):
    return 0xE0 <= marker <= 0xEF or marker == 0xFE


def _table_ids(payload, *, huffman):
    """Check baseline table lengths and return the table selectors."""
    selectors = set()
    while payload:
        selector = payload[0]
        if huffman:
            if selector not in (0, 1, 2, 3, 16, 17, 18, 19) or len(payload) < 17:
                return None
            count = sum(payload[1:17])
            if not 1 <= count <= 256:
                return None
            length = 17 + count
        else:
            length = 65
            if selector > 3 or 0 in payload[1:length]:
                return None
        if len(payload) < length:
            return None
        selectors.add(selector)
        payload = payload[length:]
    return selectors or None


def jpeg_error(jpeg):
    """Return a stable code unless the bytes have the browser JPEG structure.

    This checks the marker structure, frame, and table references, not pixel
    decoding. Only one 8-bit baseline scan is accepted; no metadata, restart
    markers, or bytes outside the image can be carried through to the response.
    """
    invalid = "photo_invalid_jpeg"
    if not jpeg.startswith(SOI):
        return invalid

    offset = len(SOI)
    components = {}
    quantization = set()
    huffman = set()
    while offset + 4 <= len(jpeg) and jpeg[offset] == 0xFF:
        marker = jpeg[offset + 1]
        if _is_metadata(marker):
            return "photo_metadata_not_allowed"
        length = int.from_bytes(jpeg[offset + 2 : offset + 4], "big")
        end = offset + 2 + length
        if length < 2 or end > len(jpeg):
            return invalid
        payload = jpeg[offset + 4 : end]
        offset = end

        if marker == 0xDB or marker == 0xC4:  # DQT / DHT
            tables = _table_ids(payload, huffman=marker == 0xC4)
            if not tables:
                return invalid
            (huffman if marker == 0xC4 else quantization).update(tables)
        elif marker == 0xC0:  # SOF0
            if components or len(payload) < 6 or payload[0] != 8:
                return invalid
            samples = payload[5]
            if samples not in (1, 3) or len(payload) != 6 + 3 * samples:
                return invalid
            if payload[1:5] != PHOTO_SIZE.to_bytes(2, "big") * 2:
                return "photo_invalid_dimensions"
            for i in range(6, len(payload), 3):
                component, sampling, table = payload[i : i + 3]
                if component in components or sampling not in (0x11, 0x12, 0x21, 0x22):
                    return invalid
                components[component] = table
        elif marker == 0xDA:  # SOS
            count = len(components)
            if (
                not count
                or len(payload) != 4 + 2 * count
                or payload[0] != count
                or set(payload[1:-3:2]) != components.keys()
                or payload[-3:] != b"\x00\x3f\x00"
                or not quantization.issuperset(components.values())
                or any(
                    (table >> 4) not in huffman
                    or (0x10 | (table & 0x0F)) not in huffman
                    for table in payload[2:-3:2]
                )
            ):
                return invalid
            match = SCAN_MARKER.search(jpeg, offset)
            if not match or match.start() == offset:
                return invalid
            if _is_metadata(match[1][0]):
                return "photo_metadata_not_allowed"
            return (
                None if match.group() == EOI and match.end() == len(jpeg) else invalid
            )
        else:
            return invalid
    return invalid
