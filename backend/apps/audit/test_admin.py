from django.contrib import admin
from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import path, reverse

from .models import AuditLog


urlpatterns = [path("admin/", admin.site.urls)]


@override_settings(ROOT_URLCONF=__name__)
class AuditLogAdminReadOnlyTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_superuser(
            username="audit_admin",
            email="audit-admin@example.test",
            password="secret",
        )
        self.log = AuditLog.objects.create(
            user=self.user,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id="ATL-AAU-1.001",
            description="Updated a box",
        )
        self.client.force_login(self.user)

    def test_superuser_can_view_audit_log_pages_but_cannot_write(self):
        changelist = self.client.get(reverse("admin:audit_auditlog_changelist"))
        self.assertEqual(changelist.status_code, 200)
        self.assertContains(changelist, self.log.object_id)

        change_url = reverse("admin:audit_auditlog_change", args=[self.log.pk])
        change_page = self.client.get(change_url)
        self.assertEqual(change_page.status_code, 200)
        self.assertFalse(change_page.context["has_change_permission"])

        add_page = self.client.get(reverse("admin:audit_auditlog_add"))
        self.assertEqual(add_page.status_code, 403)

        change_post = self.client.post(change_url, {"description": "Tampered"})
        self.assertEqual(change_post.status_code, 403)
        self.log.refresh_from_db()
        self.assertEqual(self.log.description, "Updated a box")

        delete_page = self.client.get(
            reverse("admin:audit_auditlog_delete", args=[self.log.pk])
        )
        self.assertEqual(delete_page.status_code, 403)
        self.assertFalse(
            admin.site._registry[AuditLog].get_actions(changelist.wsgi_request)
        )
