from struct import pack
from unittest import skipUnless
from uuid import uuid4

from django.conf import settings
from django.contrib import admin
from django.contrib.admin.models import LogEntry
from django.contrib.auth import get_user_model
from django.db import connection, models
from django.test import Client, TestCase, TransactionTestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils.cache import has_vary_header

from apps.audit.models import AuditLog
from apps.organizations.models import Organization
from config.migration_test_utils import MigrationExecutor

from .models import OrganizationMembership, UserProfilePhoto

PHOTO_URL = "/api/profile/photo/"
JPEG_TYPE = "image/jpeg"


def jpeg_segment(marker, payload):
    return b"\xff" + bytes([marker]) + pack(">H", len(payload) + 2) + payload


def flat_jpeg(*, width=256, height=256, brighter=False):
    """Encode a synthetic grayscale image with no APP or COM segments."""
    quantization = jpeg_segment(0xDB, b"\x00" + b"\x10" * 64)
    frame = jpeg_segment(0xC0, pack(">BHHBBBB", 8, height, width, 1, 1, 0x11, 0))
    dc = jpeg_segment(0xC4, b"\x00\x01\x01" + b"\x00" * 14 + b"\x00\x01")
    ac = jpeg_segment(0xC4, b"\x10\x01" + b"\x00" * 15 + b"\x00")
    scan = jpeg_segment(0xDA, b"\x01\x01\x00\x00\x3f\x00")
    blocks = ((width + 7) // 8) * ((height + 7) // 8)
    # Each block encodes a DC delta and then EOB. One nonzero delta in the
    # first block changes the predicted DC value for all remaining blocks.
    bits = ("1010" if brighter else "00") + "00" * (blocks - 1)
    bits += "1" * (-len(bits) % 8)
    data = int(bits, 2).to_bytes(len(bits) // 8, "big")
    return b"\xff\xd8" + quantization + frame + dc + ac + scan + data + b"\xff\xd9"


class ProfilePhotoTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        users = get_user_model().objects
        cls.owner = users.create_user("photo-owner", "photo-owner@example.test")
        cls.peer = users.create_user("photo-peer", "photo-peer@example.test")
        cls.org_admin = users.create_user(
            "photo-organization-admin", "photo-organization-admin@example.test"
        )
        cls.staff = users.create_user(
            "photo-staff", "photo-staff@example.test", is_staff=True
        )
        cls.superuser = users.create_superuser(
            "photo-superuser", "photo-superuser@example.test"
        )
        cls.organization = Organization.objects.create(name="Photo test lab")
        cls.owner_membership = OrganizationMembership.objects.create(
            user=cls.owner,
            organization=cls.organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        for user, role in (
            (cls.peer, OrganizationMembership.Role.VIEWER),
            (cls.org_admin, OrganizationMembership.Role.ADMIN),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=cls.organization, role=role
            )

    def setUp(self):
        self.client.force_login(self.owner)
        self.jpeg = flat_jpeg()

    def upload(self, jpeg=None, *, client=None, **headers):
        if jpeg is None:
            jpeg = self.jpeg
        if client is None:
            client = self.client
        response = client.put(PHOTO_URL, jpeg, content_type=JPEG_TYPE, **headers)
        self.assertEqual(response.status_code, 200, response.content)
        payload = response.json()
        self.assertEqual(set(payload), {"url", "visible_to_colleagues"})
        self.assertIsInstance(payload["url"], str)
        self.assertTrue(payload["visible_to_colleagues"])
        return payload["url"]

    def set_visibility(self, visible, *, client=None, **headers):
        if client is None:
            client = self.client
        return client.patch(
            PHOTO_URL,
            {"visible_to_colleagues": visible},
            content_type="application/json",
            **headers,
        )

    def test_owner_can_read_replace_toggle_visibility_and_remove_optional_photo(self):
        response = self.client.get(PHOTO_URL)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"url": None, "visible_to_colleagues": False})
        self.assertFalse(UserProfilePhoto.objects.exists())
        self.assertEqual(self.set_visibility(True).status_code, 404)

        first_url = self.upload()
        stored = UserProfilePhoto.objects.get(user=self.owner)
        self.assertEqual(first_url, f"{PHOTO_URL}{stored.version}/")
        self.assertEqual(bytes(stored.jpeg), self.jpeg)
        self.assertTrue(stored.visible_to_colleagues)
        response = self.client.get(PHOTO_URL)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(), {"url": first_url, "visible_to_colleagues": True}
        )
        self.assertEqual(self.client.get(f"{PHOTO_URL}{uuid4()}/").status_code, 404)

        hidden = self.set_visibility(False)
        self.assertEqual(hidden.status_code, 200)
        self.assertEqual(
            hidden.json(), {"url": first_url, "visible_to_colleagues": False}
        )
        self.assertEqual(
            self.client.get(PHOTO_URL).json(),
            {"url": first_url, "visible_to_colleagues": False},
        )
        # Owner still sees their own hidden photo.
        image = self.client.get(first_url)
        self.assertEqual(image.status_code, 200)
        self.assertEqual(image.content, self.jpeg)
        self.assertEqual(image["Content-Type"], JPEG_TYPE)
        self.assertCountEqual(
            [
                directive.strip().lower()
                for directive in image["Cache-Control"].split(",")
            ],
            ["private", "no-cache"],
        )
        self.assertTrue(has_vary_header(image, "Cookie"))
        self.assertEqual(image["X-Content-Type-Options"], "nosniff")
        self.assertEqual(image["Cross-Origin-Resource-Policy"], "same-origin")

        shown = self.set_visibility(True)
        self.assertEqual(shown.status_code, 200)
        self.assertEqual(
            shown.json(), {"url": first_url, "visible_to_colleagues": True}
        )

        new_jpeg = flat_jpeg(brighter=True)
        second_url = self.upload(new_jpeg)
        self.assertNotEqual(second_url, first_url)
        self.assertEqual(self.client.get(first_url).status_code, 404)
        self.assertEqual(
            self.client.get(PHOTO_URL).json(),
            {"url": second_url, "visible_to_colleagues": True},
        )
        image = self.client.get(second_url)
        self.assertEqual(image.status_code, 200)
        self.assertEqual(image.content, new_jpeg)
        self.assertEqual(UserProfilePhoto.objects.count(), 1)

        for _ in range(2):
            deleted = self.client.delete(PHOTO_URL)
            self.assertEqual(deleted.status_code, 204)
            self.assertEqual(deleted.content, b"")
        self.assertEqual(
            self.client.get(PHOTO_URL).json(),
            {"url": None, "visible_to_colleagues": False},
        )
        self.assertEqual(self.client.get(second_url).status_code, 404)
        self.assertFalse(UserProfilePhoto.objects.exists())

    def test_deleting_owner_cascades_to_photo_without_touching_other_accounts(self):
        self.upload()
        peer_jpeg = flat_jpeg(brighter=True)
        peer_photo = UserProfilePhoto.objects.create(user=self.peer, jpeg=peer_jpeg)
        owner_id = self.owner.pk
        self.assertTrue(UserProfilePhoto.objects.filter(pk=owner_id).exists())

        self.owner.delete()

        self.assertFalse(get_user_model().objects.filter(pk=owner_id).exists())
        self.assertFalse(UserProfilePhoto.objects.filter(pk=owner_id).exists())
        peer_photo.refresh_from_db()
        self.assertEqual(bytes(peer_photo.jpeg), peer_jpeg)

    def test_upload_visibility_change_and_remove_do_not_write_audit_entries(self):
        audit_count = AuditLog.objects.count()
        admin_log_count = LogEntry.objects.count()
        with self.captureOnCommitCallbacks(execute=True):
            self.upload()
        self.assertTrue(UserProfilePhoto.objects.filter(pk=self.owner.pk).exists())
        self.assertEqual(AuditLog.objects.count(), audit_count)
        self.assertEqual(LogEntry.objects.count(), admin_log_count)

        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(self.set_visibility(False).status_code, 200)
            self.assertEqual(self.set_visibility(True).status_code, 200)
        self.assertEqual(AuditLog.objects.count(), audit_count)
        self.assertEqual(LogEntry.objects.count(), admin_log_count)

        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(self.client.delete(PHOTO_URL).status_code, 204)
        self.assertFalse(UserProfilePhoto.objects.filter(pk=self.owner.pk).exists())
        self.assertEqual(AuditLog.objects.count(), audit_count)
        self.assertEqual(LogEntry.objects.count(), admin_log_count)

    def test_anonymous_cannot_read_or_change_a_photo(self):
        url = self.upload()
        anonymous = Client()
        responses = (
            anonymous.get(PHOTO_URL),
            anonymous.get(url),
            anonymous.get(f"{PHOTO_URL}{uuid4()}/"),
            anonymous.put(PHOTO_URL, self.jpeg, content_type=JPEG_TYPE),
            anonymous.patch(
                PHOTO_URL,
                {"visible_to_colleagues": False},
                content_type="application/json",
            ),
            anonymous.delete(PHOTO_URL),
        )
        for response in responses:
            with self.subTest(
                method=response.request["REQUEST_METHOD"],
                path=response.request["PATH_INFO"],
            ):
                self.assertEqual(response.status_code, 403)
        self.assertEqual(
            self.client.get(PHOTO_URL).json(),
            {"url": url, "visible_to_colleagues": True},
        )

    def test_colleague_image_access_depends_on_visibility_and_shared_active_membership(
        self,
    ):
        owner_url = self.upload()
        unknown_url = f"{PHOTO_URL}{uuid4()}/"
        second_org = Organization.objects.create(name="Second photo lab")
        third_org = Organization.objects.create(name="Foreign photo lab")
        outsider = get_user_model().objects.create_user(
            "photo-outsider", "photo-outsider@example.test"
        )
        OrganizationMembership.objects.create(
            user=outsider,
            organization=third_org,
            role=OrganizationMembership.Role.ADMIN,
        )
        second_org_peer = get_user_model().objects.create_user(
            "photo-second-peer", "photo-second-peer@example.test"
        )
        OrganizationMembership.objects.create(
            user=second_org_peer,
            organization=second_org,
            role=OrganizationMembership.Role.VIEWER,
        )

        # Active colleagues in the same active institution see a shown photo.
        for user in (self.peer, self.org_admin):
            with self.subTest(colleague=user.username):
                colleague = Client()
                colleague.force_login(user)
                image = colleague.get(owner_url)
                self.assertEqual(image.status_code, 200)
                self.assertEqual(image.content, self.jpeg)
                self.assertEqual(image["Content-Type"], JPEG_TYPE)
                self.assertEqual(image["X-Content-Type-Options"], "nosniff")
                self.assertEqual(image["Cross-Origin-Resource-Policy"], "same-origin")
                self.assertTrue(has_vary_header(image, "Cookie"))
                self.assertCountEqual(
                    [
                        directive.strip().lower()
                        for directive in image["Cache-Control"].split(",")
                    ],
                    ["private", "no-cache"],
                )

        # Another institution, staff, and superuser without membership all get the same 404.
        for user in (outsider, second_org_peer, self.staff, self.superuser):
            with self.subTest(denied_viewer=user.username):
                other = Client()
                other.force_login(user)
                foreign = other.get(owner_url)
                unknown = other.get(unknown_url)
                self.assertEqual(foreign.status_code, 404)
                self.assertEqual(unknown.status_code, 404)
                self.assertEqual(foreign.content, unknown.content)
                self.assertEqual(foreign["Cache-Control"], "private, no-store")
                self.assertEqual(foreign["X-Content-Type-Options"], "nosniff")

        # Hiding stops serving immediately for colleagues, while owner still sees it.
        self.assertEqual(self.set_visibility(False).status_code, 200)
        self.assertEqual(self.client.get(owner_url).status_code, 200)
        peer_client = Client()
        peer_client.force_login(self.peer)
        hidden_response = peer_client.get(owner_url)
        unknown_response = peer_client.get(unknown_url)
        self.assertEqual(hidden_response.status_code, 404)
        self.assertEqual(hidden_response.content, unknown_response.content)
        self.assertEqual(self.set_visibility(True).status_code, 200)
        self.assertEqual(peer_client.get(owner_url).status_code, 200)

        # Replacing rotates the URL so the previous URL stops serving.
        replaced_jpeg = flat_jpeg(brighter=True)
        replaced_url = self.upload(replaced_jpeg)
        self.assertEqual(peer_client.get(owner_url).status_code, 404)
        self.assertEqual(peer_client.get(replaced_url).content, replaced_jpeg)

        # Two shared institutions: inactive in org 1 but active in org 2.
        OrganizationMembership.objects.create(
            user=self.owner,
            organization=second_org,
            role=OrganizationMembership.Role.VIEWER,
        )
        self.owner_membership.is_active = False
        self.owner_membership.save(update_fields=["is_active"])
        self.assertEqual(peer_client.get(replaced_url).status_code, 404)
        second_peer_client = Client()
        second_peer_client.force_login(second_org_peer)
        self.assertEqual(second_peer_client.get(replaced_url).status_code, 200)

        # Hidden member is never revealed in that institution.
        OrganizationMembership.objects.filter(
            user=self.owner, organization=second_org
        ).update(is_hidden_from_team=True)
        self.assertEqual(second_peer_client.get(replaced_url).status_code, 404)
        self.assertEqual(self.client.get(replaced_url).status_code, 200)

        # Restore org 1 membership, then check inactive viewer & inactive institution.
        self.owner_membership.is_active = True
        self.owner_membership.save(update_fields=["is_active"])
        self.assertEqual(peer_client.get(replaced_url).status_code, 200)
        OrganizationMembership.objects.filter(
            user=self.peer, organization=self.organization
        ).update(is_active=False)
        self.assertEqual(peer_client.get(replaced_url).status_code, 404)
        OrganizationMembership.objects.filter(
            user=self.peer, organization=self.organization
        ).update(is_active=True)

        self.organization.is_active = False
        self.organization.save(update_fields=["is_active"])
        self.assertEqual(peer_client.get(replaced_url).status_code, 404)
        self.organization.is_active = True
        self.organization.save(update_fields=["is_active"])

        # Inactive owner account is not served to colleagues.
        self.owner.is_active = False
        self.owner.save(update_fields=["is_active"])
        self.assertEqual(peer_client.get(replaced_url).status_code, 404)
        self.owner.is_active = True
        self.owner.save(update_fields=["is_active"])

        # Removing the photo stops serving.
        self.assertEqual(self.client.delete(PHOTO_URL).status_code, 204)
        self.assertEqual(peer_client.get(replaced_url).status_code, 404)

    def test_visibility_patch_validates_payload_and_cannot_touch_another_account(self):
        owner_url = self.upload()
        admin_client = Client()
        admin_client.force_login(self.org_admin)
        # Admin has no photo of their own and cannot toggle owner's photo.
        self.assertEqual(
            self.set_visibility(False, client=admin_client).status_code, 404
        )
        self.assertTrue(
            UserProfilePhoto.objects.get(user=self.owner).visible_to_colleagues
        )
        for label, body, content_type in (
            ("non-json", b"visible=false", "text/plain"),
            ("invalid-json", b"{", "application/json"),
            ("missing-field", b"{}", "application/json"),
            (
                "extra-field",
                b'{"visible_to_colleagues": false, "extra": 1}',
                "application/json",
            ),
            ("int-not-bool", b'{"visible_to_colleagues": 0}', "application/json"),
            (
                "string-not-bool",
                b'{"visible_to_colleagues": "false"}',
                "application/json",
            ),
            ("null-not-bool", b'{"visible_to_colleagues": null}', "application/json"),
        ):
            with self.subTest(label=label):
                response = self.client.patch(PHOTO_URL, body, CONTENT_TYPE=content_type)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["code"], "photo_invalid_visibility")
        self.assertEqual(
            self.client.get(PHOTO_URL).json(),
            {"url": owner_url, "visible_to_colleagues": True},
        )

    def test_photo_routes_do_not_accept_a_user_id(self):
        owner_url = self.upload()
        other = Client()
        other.force_login(self.org_admin)
        user_url = f"{PHOTO_URL}{self.owner.pk}/"
        for response in (
            other.get(user_url),
            other.put(user_url, self.jpeg, content_type=JPEG_TYPE),
            other.patch(
                user_url,
                {"visible_to_colleagues": False},
                content_type="application/json",
            ),
            other.delete(user_url),
        ):
            with self.subTest(method=response.request["REQUEST_METHOD"]):
                self.assertEqual(response.status_code, 404)
        self.assertEqual(
            self.client.get(PHOTO_URL).json(),
            {"url": owner_url, "visible_to_colleagues": True},
        )

    def test_session_mutations_require_csrf(self):
        browser = Client(enforce_csrf_checks=True)
        browser.force_login(self.owner)
        profile = browser.get(reverse("api_profile"))
        self.assertEqual(profile.status_code, 200)
        csrf = {"HTTP_X_CSRFTOKEN": browser.cookies[settings.CSRF_COOKIE_NAME].value}
        self.assertEqual(
            browser.put(PHOTO_URL, self.jpeg, content_type=JPEG_TYPE).status_code, 403
        )
        self.assertEqual(
            browser.get(PHOTO_URL).json(),
            {"url": None, "visible_to_colleagues": False},
        )

        url = self.upload(client=browser, **csrf)
        self.assertEqual(browser.get(url).status_code, 200)
        self.assertEqual(self.set_visibility(False, client=browser).status_code, 403)
        self.assertTrue(browser.get(PHOTO_URL).json()["visible_to_colleagues"])
        self.assertEqual(
            self.set_visibility(False, client=browser, **csrf).status_code, 200
        )
        self.assertFalse(browser.get(PHOTO_URL).json()["visible_to_colleagues"])
        self.assertEqual(browser.delete(PHOTO_URL).status_code, 403)
        self.assertEqual(
            browser.get(PHOTO_URL).json(),
            {"url": url, "visible_to_colleagues": False},
        )
        self.assertEqual(browser.delete(PHOTO_URL, **csrf).status_code, 204)
        self.assertEqual(browser.get(url).status_code, 404)

    def assert_rejected_upload(self, body, code, *, content_type=JPEG_TYPE):
        # Django's test client otherwise drops Content-Type for an empty body.
        response = self.client.put(PHOTO_URL, body, CONTENT_TYPE=content_type)
        self.assertEqual(response.status_code, 400, response.content)
        self.assertEqual(response.json()["code"], code)

    def assert_original_photo_unchanged(self, url):
        self.assertEqual(
            self.client.get(PHOTO_URL).json(),
            {"url": url, "visible_to_colleagues": True},
        )
        response = self.client.get(url)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, self.jpeg)

    def test_invalid_uploads_leave_existing_photo_untouched(self):
        url = self.upload()
        self.assert_rejected_upload(
            self.jpeg, "photo_invalid_type", content_type="image/png"
        )
        self.assert_original_photo_unchanged(url)
        self.assert_rejected_upload(flat_jpeg(width=4096), "photo_invalid_dimensions")
        self.assert_original_photo_unchanged(url)

        scan = self.jpeg[self.jpeg.index(b"\xff\xda") :]
        for label, body in {
            "non-JPEG body": b"\x89PNG\r\n\x1a\n",
            "empty body": b"",
            "truncated scan": self.jpeg[:-3],
            "non-baseline frame": self.jpeg.replace(b"\xff\xc0", b"\xff\xc1", 1),
            "multiple scan markers": self.jpeg[:-2] + scan,
            "data after EOI": self.jpeg + b"trailing text",
        }.items():
            with self.subTest(label=label):
                self.assert_rejected_upload(body, "photo_invalid_jpeg")
                self.assert_original_photo_unchanged(url)

    def test_corrupted_scan_header_and_markers_do_not_replace_existing_photo(self):
        url = self.upload()
        replacement = flat_jpeg(brighter=True)
        prefix, scan = replacement.split(b"\xff\xda", 1)
        header_length = int.from_bytes(scan[:2], "big")
        scan_data = scan[header_length:]
        for label, header in {
            "component missing from frame": b"\x01\x02\x00\x00\x3f\x00",
            "undefined Huffman table": b"\x01\x01\x11\x00\x3f\x00",
            "non-baseline spectral selection": b"\x01\x01\x00\x01\x3f\x00",
            "truncated header payload": b"\x01\x01\x00\x00\x3f",
        }.items():
            with self.subTest(label=label):
                jpeg = prefix + jpeg_segment(0xDA, header) + scan_data
                self.assert_rejected_upload(jpeg, "photo_invalid_jpeg")
                self.assert_original_photo_unchanged(url)

        for label, marker, code in (
            ("restart marker", b"\xff\xd0", "photo_invalid_jpeg"),
            ("unexpected image start", b"\xff\xd8", "photo_invalid_jpeg"),
            (
                "comment marker",
                jpeg_segment(0xFE, b"synthetic metadata"),
                "photo_metadata_not_allowed",
            ),
        ):
            with self.subTest(label=label):
                jpeg = replacement[:-2] + marker + replacement[-2:]
                self.assert_rejected_upload(jpeg, code)
                self.assert_original_photo_unchanged(url)

    def test_upload_size_limit_is_100000_bytes(self):
        # The boundary body is deliberately not a JPEG: the exact limit must
        # reach format validation, but one byte over must fail the size guard.
        body = b"x" * 100_000
        self.assert_rejected_upload(body, "photo_invalid_jpeg")
        self.assert_rejected_upload(body + b"x", "photo_too_large")
        self.assertFalse(UserProfilePhoto.objects.exists())

    def test_all_app_and_comment_segments_are_rejected_including_jfif(self):
        jfif = b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
        for marker in (*range(0xE0, 0xF0), 0xFE):
            with self.subTest(marker=hex(marker)):
                payload = jfif if marker == 0xE0 else b"synthetic metadata"
                jpeg = self.jpeg[:2] + jpeg_segment(marker, payload) + self.jpeg[2:]
                self.assert_rejected_upload(jpeg, "photo_metadata_not_allowed")
        self.assertFalse(UserProfilePhoto.objects.exists())

    def test_photo_is_not_exposed_in_profile_or_django_admin(self):
        organization_headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}
        profile_url = reverse("api_profile")
        # Populate preferences and session tracking before measuring steady-state reads.
        self.assertEqual(
            self.client.get(profile_url, **organization_headers).status_code, 200
        )
        with CaptureQueriesContext(connection) as profile_capture:
            profile_before = self.client.get(profile_url, **organization_headers)
        profile_queries = profile_capture.captured_queries
        self.assertEqual(profile_before.status_code, 200)
        photo_fields = {"photo", "photo_url", "avatar", "avatar_url", "jpeg"}
        self.assertFalse(photo_fields.intersection(profile_before.json()))

        url = self.upload()
        photo_table = UserProfilePhoto._meta.db_table.casefold()
        with CaptureQueriesContext(connection) as after_capture:
            after = self.client.get(profile_url, **organization_headers)
        queries_after = after_capture.captured_queries
        self.assertEqual(len(queries_after), len(profile_queries))
        self.assertEqual(after.status_code, 200)
        self.assertEqual(after.json(), profile_before.json())
        self.assertNotContains(after, url)
        for query in (*profile_queries, *queries_after):
            self.assertNotIn(photo_table, query["sql"].casefold())
        self.assertFalse(admin.site.is_registered(UserProfilePhoto))

    def test_team_api_exposes_scoped_photo_urls_with_fixed_query_count(self):
        org_headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}
        second_org = Organization.objects.create(name="Second team lab")
        second_headers = {"HTTP_X_ORGANIZATION_ID": str(second_org.pk)}
        OrganizationMembership.objects.create(
            user=self.org_admin,
            organization=second_org,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.owner,
            organization=second_org,
            role=OrganizationMembership.Role.VIEWER,
        )
        hidden_user = get_user_model().objects.create_user(
            "photo-hidden-member", "photo-hidden@example.test"
        )
        OrganizationMembership.objects.create(
            user=hidden_user,
            organization=self.organization,
            role=OrganizationMembership.Role.VIEWER,
            is_hidden_from_team=True,
        )
        UserProfilePhoto.objects.create(
            user=hidden_user, jpeg=self.jpeg, visible_to_colleagues=True
        )
        org_admin = Client()
        org_admin.force_login(self.org_admin)
        members_url = reverse("api_account_members")

        def members_by_id(client, headers):
            response = client.get(members_url, **headers)
            self.assertEqual(response.status_code, 200, response.content)
            return {row["membership_id"]: row for row in response.json()["members"]}

        # Before upload: photo_url is null, hidden member absent.
        rows = members_by_id(org_admin, org_headers)
        self.assertIsNone(rows[self.owner_membership.pk]["photo_url"])
        self.assertNotIn(hidden_user.pk, {r["user_id"] for r in rows.values()})

        # Shown photo appears in both active institutions; hidden photo becomes null.
        url = self.upload()
        self.assertEqual(
            members_by_id(org_admin, org_headers)[self.owner_membership.pk][
                "photo_url"
            ],
            url,
        )
        second_rows = members_by_id(org_admin, second_headers)
        second_owner_row = next(
            r for r in second_rows.values() if r["user_id"] == self.owner.pk
        )
        self.assertEqual(second_owner_row["photo_url"], url)

        self.assertEqual(self.set_visibility(False).status_code, 200)
        self.assertIsNone(
            members_by_id(org_admin, org_headers)[self.owner_membership.pk]["photo_url"]
        )
        self.assertEqual(self.set_visibility(True).status_code, 200)

        # Deactivating membership via PATCH clears photo_url in org 1 while org 2 keeps it.
        detail_url = reverse(
            "api_account_member_detail", kwargs={"pk": self.owner_membership.pk}
        )
        deactivated = org_admin.patch(
            detail_url,
            {"is_active": False},
            content_type="application/json",
            **org_headers,
        )
        self.assertEqual(deactivated.status_code, 200)
        self.assertIsNone(deactivated.json()["photo_url"])
        self.assertIsNone(
            members_by_id(org_admin, org_headers)[self.owner_membership.pk]["photo_url"]
        )
        second_rows = members_by_id(org_admin, second_headers)
        second_owner_row = next(
            r for r in second_rows.values() if r["user_id"] == self.owner.pk
        )
        self.assertEqual(second_owner_row["photo_url"], url)

        # Reactivating restores photo_url.
        reactivated = org_admin.patch(
            detail_url,
            {"is_active": True},
            content_type="application/json",
            **org_headers,
        )
        self.assertEqual(reactivated.status_code, 200)
        self.assertEqual(reactivated.json()["photo_url"], url)

        # Break-glass superuser without membership gets null photo_url.
        superuser_client = Client()
        superuser_client.force_login(self.superuser)
        self.assertIsNone(
            members_by_id(superuser_client, org_headers)[self.owner_membership.pk][
                "photo_url"
            ]
        )

        # Query count stays fixed regardless of member count.
        org_admin.get(members_url, **org_headers)
        with CaptureQueriesContext(connection) as small_capture:
            self.assertEqual(org_admin.get(members_url, **org_headers).status_code, 200)
        small_count = len(small_capture.captured_queries)

        for idx in range(5):
            extra_user = get_user_model().objects.create_user(
                f"photo-extra-{idx}", f"photo-extra-{idx}@example.test", password="pw"
            )
            OrganizationMembership.objects.create(
                user=extra_user,
                organization=self.organization,
                role=OrganizationMembership.Role.VIEWER,
            )
            UserProfilePhoto.objects.create(
                user=extra_user, jpeg=self.jpeg, visible_to_colleagues=True
            )
        with CaptureQueriesContext(connection) as large_capture:
            large_response = org_admin.get(members_url, **org_headers)
        self.assertEqual(large_response.status_code, 200)
        self.assertEqual(len(large_capture.captured_queries), small_count)


@skipUnless(
    connection.vendor == "sqlite", "Rehearse the photo schema on isolated SQLite."
)
class ProfilePhotoMigrationTests(TransactionTestCase):
    def test_forward_and_reverse_preserve_existing_users_and_preferences(self):
        before = [("accounts", "0015_accountinvitation_email_language")]
        after = [("accounts", "0016_userprofilephoto")]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))

        executor.migrate(before)
        old_apps = executor.loader.project_state(before).apps
        user = old_apps.get_model("auth", "User").objects.create(
            username="profile-photo-migration-user",
            email="photo-migration@example.test",
            password="!",
        )
        old_apps.get_model("accounts", "UserPreference").objects.create(
            user_id=user.pk, interface_language="en"
        )

        executor = MigrationExecutor(connection)
        executor.migrate(after)
        new_apps = executor.loader.project_state(after).apps
        photo_model = new_apps.get_model("accounts", "UserProfilePhoto")
        user_field = photo_model._meta.get_field("user")
        self.assertIsInstance(user_field, models.OneToOneField)
        self.assertTrue(user_field.primary_key)
        self.assertEqual(user_field.remote_field.related_name, "+")
        self.assertTrue(user_field.remote_field.hidden)
        self.assertIsInstance(photo_model._meta.get_field("version"), models.UUIDField)
        self.assertIsInstance(photo_model._meta.get_field("jpeg"), models.BinaryField)
        self.assertFalse(photo_model.objects.exists())
        self.assert_existing_account_preserved(new_apps, user.pk)
        version, jpeg = uuid4(), flat_jpeg()
        photo_model.objects.create(user_id=user.pk, version=version, jpeg=jpeg)
        persisted = photo_model.objects.get(pk=user.pk)
        self.assertEqual(persisted.version, version)
        self.assertEqual(bytes(persisted.jpeg), jpeg)

        executor = MigrationExecutor(connection)
        executor.migrate(before)
        self.assertNotIn(
            photo_model._meta.db_table, connection.introspection.table_names()
        )
        self.assert_existing_account_preserved(
            executor.loader.project_state(before).apps, user.pk
        )

        executor = MigrationExecutor(connection)
        executor.migrate(after)
        reapplied_apps = executor.loader.project_state(after).apps
        reapplied_photo_model = reapplied_apps.get_model("accounts", "UserProfilePhoto")
        self.assertFalse(reapplied_photo_model.objects.exists())
        self.assert_existing_account_preserved(reapplied_apps, user.pk)

    def test_visibility_migration_defaults_existing_photos_to_false_and_reverses_cleanly(
        self,
    ):
        before = [("accounts", "0016_userprofilephoto")]
        after = [("accounts", "0017_userprofilephoto_visible_to_colleagues")]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))

        executor.migrate(before)
        old_apps = executor.loader.project_state(before).apps
        user = old_apps.get_model("auth", "User").objects.create(
            username="profile-photo-migration-user",
            email="photo-migration@example.test",
            password="!",
        )
        old_apps.get_model("accounts", "UserPreference").objects.create(
            user_id=user.pk, interface_language="en"
        )
        version, jpeg = uuid4(), flat_jpeg()
        old_apps.get_model("accounts", "UserProfilePhoto").objects.create(
            user_id=user.pk, version=version, jpeg=jpeg
        )

        executor = MigrationExecutor(connection)
        executor.migrate(after)
        new_apps = executor.loader.project_state(after).apps
        photo_model = new_apps.get_model("accounts", "UserProfilePhoto")
        persisted = photo_model.objects.get(pk=user.pk)
        self.assertEqual(persisted.version, version)
        self.assertEqual(bytes(persisted.jpeg), jpeg)
        self.assertFalse(persisted.visible_to_colleagues)
        persisted.visible_to_colleagues = True
        persisted.save(update_fields=["visible_to_colleagues"])
        self.assert_existing_account_preserved(new_apps, user.pk)

        executor = MigrationExecutor(connection)
        executor.migrate(before)
        reverted_apps = executor.loader.project_state(before).apps
        reverted_photo = reverted_apps.get_model(
            "accounts", "UserProfilePhoto"
        ).objects.get(pk=user.pk)
        self.assertEqual(reverted_photo.version, version)
        self.assertEqual(bytes(reverted_photo.jpeg), jpeg)
        self.assert_existing_account_preserved(reverted_apps, user.pk)

        executor = MigrationExecutor(connection)
        executor.migrate(after)
        reapplied_apps = executor.loader.project_state(after).apps
        reapplied = reapplied_apps.get_model(
            "accounts", "UserProfilePhoto"
        ).objects.get(pk=user.pk)
        self.assertEqual(reapplied.version, version)
        self.assertFalse(reapplied.visible_to_colleagues)
        self.assert_existing_account_preserved(reapplied_apps, user.pk)

    def assert_existing_account_preserved(self, apps, user_id):
        user = apps.get_model("auth", "User").objects.get(pk=user_id)
        self.assertEqual(user.username, "profile-photo-migration-user")
        self.assertEqual(user.email, "photo-migration@example.test")
        preferences = apps.get_model("accounts", "UserPreference").objects.get(
            user_id=user_id
        )
        self.assertEqual(preferences.interface_language, "en")
