"""Coarse browser classification; never persist the User-Agent header itself."""

from datetime import datetime

from django.contrib.auth.signals import user_logged_in
from django.dispatch import receiver
from django.utils import timezone
from django.utils.dateparse import parse_datetime

SIGN_IN = "account_session_signed_in_at"
ACTIVITY = "account_session_activity_at"


@receiver(user_logged_in)
def note_sign_in(sender, request, **kwargs):
    if request is not None:
        request.session[SIGN_IN] = timezone.now().isoformat()
        request.session.pop(ACTIVITY, None)


def session_time(value):
    if isinstance(value, str):
        try:
            parsed = parse_datetime(value)
        except ValueError:
            return None
        if isinstance(parsed, datetime) and timezone.is_aware(parsed):
            return parsed
    return None


def classify_device(user_agent):
    ua = user_agent[:1024].lower()
    if "ipad" in ua or ("android" in ua and "mobile" not in ua) or "tablet" in ua:
        device = "tablet"
    elif any(marker in ua for marker in ("iphone", "ipod", "mobile")):
        device = "phone"
    elif any(marker in ua for marker in ("windows", "macintosh", "linux", "cros")):
        device = "desktop"
    else:
        device = "unknown"

    browser = next(
        (
            label
            for markers, label in (
                (("edg/", "edga/", "edgios/", "edge/"), "Edge"),
                (("opr/", "opera/"), "Opera"),
                (("samsungbrowser/",), "Samsung Internet"),
                (("firefox/", "fxios/"), "Firefox"),
                (("chrome/", "crios/"), "Chrome"),
                (("safari/",), "Safari"),
            )
            if any(marker in ua for marker in markers)
        ),
        None,
    )
    os = next(
        (
            label
            for marker, label in (
                ("android", "Android"),
                ("iphone", "iOS"),
                ("ipod", "iOS"),
                ("ipad", "iPadOS"),
                ("windows", "Windows"),
                ("cros", "ChromeOS"),
                ("macintosh", "macOS"),
                ("linux", "Linux"),
            )
            if marker in ua
        ),
        None,
    )
    return device, browser, os
