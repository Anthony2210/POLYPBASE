"""The box page's observer photo URL and where it must never appear."""

from datetime import timedelta

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from rest_framework.test import APIRequestFactory

from apps.accounts.models import OrganizationMembership, UserProfilePhoto
from apps.accounts.profile_photo_api import photo_url_for_version
from apps.accounts.test_profile_photo import flat_jpeg
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.calendar import institution_week_start
from apps.organizations.models import Organization
from apps.sharing.sharing_testing import (
    SHARING_SETTINGS,
    build_world,
    client_for,
    create_accepted_share,
)
from apps.taxonomy.models import Species, Strain

from .models import Box
from .observer_photos import observer_photo_urls
from .serializers import (
    BiologicalMeasurementSerializer,
)

FIELD = "original_observer_photo_url"
Role = OrganizationMembership.Role


def _photo_url(user):
    return photo_url_for_version(UserProfilePhoto.objects.get(user=user).version)


@override_settings(SECURE_SSL_REDIRECT=False)
class ObserverPhotoUrlTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        users = get_user_model().objects
        cls.organization = Organization.objects.create(name="Synthetic photo lab")
        cls.other_organization = Organization.objects.create(name="Synthetic other lab")

        def member(name, organization=None, role=Role.LAB_TECHNICIAN, **membership):
            user = users.create_user(f"photo-{name}", f"{name}@example.test")
            OrganizationMembership.objects.create(
                user=user,
                organization=organization or cls.organization,
                role=role,
                **membership,
            )
            return user

        # Every observer belongs to the institution when the record is made;
        # the memberships change afterwards.
        cls.viewer = member("viewer")
        cls.colleague = member("colleague")
        cls.no_photo = member("no-photo")
        cls.removed = member("removed")
        cls.former = member("former")
        cls.hidden = member("hidden")
        cls.inactive = member("inactive")
        cls.outsider = member("outsider")
        for user in (
            cls.viewer,
            cls.colleague,
            cls.removed,
            cls.former,
            cls.hidden,
            cls.inactive,
            cls.outsider,
        ):
            UserProfilePhoto.objects.create(user=user, jpeg=flat_jpeg())
        UserProfilePhoto.objects.filter(user=cls.removed).delete()

        species = Species.objects.create(
            scientific_name="Aurelia synthetica", genus_species_code="APH"
        )
        strain = Strain.objects.create(
            species=species, organization=cls.organization, code="APH-AAA-1"
        )
        cls.box = Box.objects.create(
            organization=cls.organization,
            strain=strain,
            global_code="APH-AAA-1.001",
            box_number="001",
        )
        week_start = institution_week_start(cls.organization)
        cls.records = {}
        observers = [
            ("viewer", cls.viewer),
            ("colleague", cls.colleague),
            ("no_photo", cls.no_photo),
            ("removed", cls.removed),
            ("former", cls.former),
            ("hidden", cls.hidden),
            ("inactive", cls.inactive),
            ("outsider", cls.outsider),
        ]
        for weeks_ago, (key, observer) in enumerate(observers, start=1):
            cls.records[key] = BiologicalMeasurement.objects.create(
                box=cls.box,
                measured_on=week_start - timedelta(weeks=weeks_ago),
                polyp_count=weeks_ago,
                ephyrae_count=0,
                notes=f"Synthetic note {key}",
                observer_status="known",
                original_observer=observer,
                user=observer,
            )
        cls.records["unknown"] = BiologicalMeasurement.objects.create(
            box=cls.box,
            measured_on=week_start - timedelta(weeks=len(observers) + 1),
            polyp_count=0,
            ephyrae_count=0,
            observer_status="not_recorded",
        )
        memberships = OrganizationMembership.objects.filter(
            organization=cls.organization
        )
        memberships.filter(user=cls.former).update(is_active=False)
        memberships.filter(user=cls.hidden).update(is_hidden_from_team=True)
        get_user_model().objects.filter(pk=cls.inactive.pk).update(is_active=False)
        memberships.filter(user=cls.outsider).delete()
        OrganizationMembership.objects.create(
            user=cls.outsider, organization=cls.other_organization, role=Role.ADMIN
        )

    def detail(self, user=None):
        client = client_for(user or self.viewer, self.organization)
        response = client.get(reverse("api_box_detail", args=[self.box.pk]))
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def test_detail_gives_urls_only_to_eligible_observers(self):
        payload = self.detail()
        by_id = {row["id"]: row for row in payload["biological_measurements"]}
        expected = {
            "viewer": _photo_url(self.viewer),
            "colleague": _photo_url(self.colleague),
            "no_photo": None,
            "removed": None,
            "former": None,
            "hidden": None,
            "inactive": None,
            "outsider": None,
            "unknown": None,
        }
        for key, url in expected.items():
            with self.subTest(observer=key):
                self.assertIn(FIELD, by_id[self.records[key].pk])
                self.assertEqual(by_id[self.records[key].pk][FIELD], url)
        self.assertEqual(payload["latest_measurement"]["id"], self.records["viewer"].pk)
        self.assertEqual(payload["latest_measurement"][FIELD], _photo_url(self.viewer))

    def test_former_viewer_and_superuser_get_no_url(self):
        superuser = get_user_model().objects.create_superuser(
            "photo-root", "root@example.test"
        )
        former_viewer = self.former
        for viewer in (superuser, former_viewer):
            with self.subTest(viewer=viewer.username):
                self.assertEqual(
                    observer_photo_urls(
                        viewer=viewer,
                        organization=self.organization,
                        measurements=list(self.records.values()),
                    ),
                    {},
                )

    def test_inactive_institution_gives_no_url(self):
        self.organization.is_active = False
        self.assertEqual(
            observer_photo_urls(
                viewer=self.viewer,
                organization=self.organization,
                measurements=list(self.records.values()),
            ),
            {},
        )

    def test_detail_query_count_does_not_grow_with_records(self):
        self.detail()  # Warm the per-process caches.
        with CaptureQueriesContext(connection) as many:
            self.detail()
        BiologicalMeasurement.objects.filter(box=self.box).exclude(
            pk=self.records["viewer"].pk
        ).delete()
        with CaptureQueriesContext(connection) as one:
            self.detail()
        photo_queries = [
            query["sql"]
            for query in many.captured_queries
            if "accounts_userprofilephoto" in query["sql"]
        ]
        self.assertEqual(len(photo_queries), 1)
        self.assertEqual(len(many.captured_queries), len(one.captured_queries))

    def test_saved_record_answer_carries_own_photo(self):
        client = client_for(self.viewer, self.organization)
        response = client.post(
            reverse("api_box_measurements", args=[self.box.pk]),
            {
                "measured_on": institution_week_start(self.organization).isoformat(),
                "polyp_count": 0,
                "ephyrae_count": 0,
                "notes": "Synthetic weekly note",
            },
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response.json()[FIELD], _photo_url(self.viewer))

        corrected = client.patch(
            reverse(
                "api_box_measurement_detail",
                args=[self.box.pk, response.json()["id"]],
            ),
            {"notes": "Synthetic corrected note"},
            format="json",
        )
        self.assertEqual(corrected.status_code, 200, corrected.content)
        self.assertEqual(corrected.json()[FIELD], _photo_url(self.viewer))

    def test_other_readers_never_contain_the_field(self):
        request = APIRequestFactory().get("/")
        request.user = self.viewer
        context = {"request": request}
        record = self.records["viewer"]
        self.assertNotIn(
            FIELD, BiologicalMeasurementSerializer(record, context=context).data
        )
        client = client_for(self.viewer, self.organization)
        listing = client.get(reverse("api_box_list"))
        self.assertEqual(listing.status_code, 200, listing.content)
        self.assertNotIn(FIELD, listing.content.decode())
        labels = client.get(reverse("api_box_list"), {"view": "labels"})
        self.assertEqual(labels.status_code, 200, labels.content)
        self.assertNotIn("photo_url", labels.content.decode())
        csv_export = client.get(reverse("api_export_measurements_csv"))
        self.assertEqual(csv_export.status_code, 200)
        self.assertNotIn(b"photo_url", b"".join(csv_export))
        history = client.get(reverse("api_box_measurements", args=[self.box.pk]))
        self.assertEqual(history.status_code, 200, history.content)
        self.assertNotIn(FIELD, history.content.decode())
        trend = client.get(
            reverse("api_export_box_trend", args=[self.box.pk]),
            {"date_from": "2000-01-01", "date_to": "2100-01-01"},
        )
        self.assertEqual(trend.status_code, 200, trend.content)
        self.assertTrue(trend.json()["biological_measurements"])
        self.assertNotIn(FIELD, trend.content.decode())

    def test_duplicates_carry_no_field(self):
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=self.records["viewer"].measured_on,
            polyp_count=1,
            ephyrae_count=0,
            duplicate_of=self.records["viewer"],
            observer_status="known",
            original_observer=self.viewer,
            user=self.viewer,
        )
        duplicates = self.detail()["duplicate_measurements"]
        self.assertTrue(duplicates)
        self.assertNotIn(FIELD, duplicates[0])


@override_settings(SECURE_SSL_REDIRECT=False, **SHARING_SETTINGS)
class SharedBoxObserverPhotoTests(TestCase):
    def test_shared_box_never_contains_a_photo_url(self):
        w = build_world()
        UserProfilePhoto.objects.create(user=w.technician, jpeg=flat_jpeg())
        BiologicalMeasurement.objects.filter(pk=w.zero.pk).update(
            observer_status="known", original_observer=w.technician
        )
        _, public_id = create_accepted_share(w)
        response = client_for(w.recipient).get(f"/api/shared-boxes/{public_id}/")
        self.assertEqual(response.status_code, 200, response.content)
        self.assertNotIn("photo_url", response.content.decode())
        self.assertNotIn("/api/profile/photo", response.content.decode())
