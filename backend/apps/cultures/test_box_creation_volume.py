"""Box creation refuses a negative volume with a stable code (decision of 2026-12-23)."""

import uuid
from decimal import Decimal

from django.test import TestCase, override_settings
from django.urls import reverse

from .models import Box
from .test_automatic_box_intents import AutomaticBoxIntentFixture


@override_settings(SECURE_SSL_REDIRECT=False)
class BoxCreationVolumeTests(AutomaticBoxIntentFixture, TestCase):
    def post(self, volume):
        self.client.force_login(self.user)
        payload = {
            key: value for key, value in self.payload.items() if key != "resume_token"
        }
        return self.client.post(
            reverse("api_box_automatic"),
            {**payload, "volume_liters": volume},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )

    def test_negative_volume_is_refused_with_its_code_and_nothing_is_created(self):
        response = self.post("-0.50")
        self.assertEqual(response.status_code, 400, response.content)
        self.assertEqual(response.json()["code"], "box_volume_negative")
        self.assertIn("volume_liters", response.json())
        self.assertFalse(Box.objects.exists())

    def test_zero_and_empty_volumes_stay_valid_and_distinct(self):
        for volume, stored in (("0", Decimal("0.00")), (None, None), ("", None)):
            with self.subTest(volume=volume):
                self.payload = {**self.payload, "request_id": str(uuid.uuid4())}
                response = self.post(volume)
                self.assertEqual(response.status_code, 201, response.content)
                box = Box.objects.get(pk=response.json()["id"])
                self.assertEqual(box.volume_liters, stored)

    def test_negative_zero_is_not_negative(self):
        response = self.post("-0")
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(Box.objects.get().volume_liters, Decimal("0"))

    def test_registered_intent_keeps_the_stable_code(self):
        receipt = self.register({**self.payload, "volume_liters": "-1"})
        self.assertIsNone(receipt.box_id)
        self.assertEqual(receipt.failure["error_code"], "box_volume_negative")
        self.assertIn("volume_liters", receipt.failure)
        self.assertFalse(Box.objects.exists())
