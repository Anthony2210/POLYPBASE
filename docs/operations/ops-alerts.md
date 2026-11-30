# Ops failure alerts

Two systemd services on the VM run unattended: the nightly backup
(`polypbase-backup.service`, started by `polypbase-backup.timer`) and the
iMinilide probe collection (`polypbase-iminilide.service`, started by
`polypbase-iminilide.timer`). When either fails, its `OnFailure=` drop-in
starts one instance of the `polypbase-alert@.service` template, which runs the
`send_ops_alert` management command:

```bash
/srv/polypbase/app/.venv/bin/python manage.py send_ops_alert <failed unit>
```

The command sends one short email through Django's `mail_admins`, so the
recipients are the Django `ADMINS` configured through `DJANGO_ADMINS` in
`backend/.env` (see [Django configuration](deployment-operations.md#django-configuration)).
Nothing is sent while `ADMINS` is empty; the command prints that and succeeds.

## What the email contains

- the failed unit name;
- the result and exit status systemd passed to the alert unit when it started
  through `OnFailure=`, from the `MONITOR_SERVICE_RESULT` and
  `MONITOR_EXIT_STATUS` variables (the OnFailure contract since systemd 251).
  Exit status 3 from the backup service is described as
  "backup kept, retention failed" (see
  [deployment backup retention](deployment-operations.md#deployment-backup-retention)):
  the archive is safe and only the pruning needs attention;
- the local time;
- the `journalctl -u <unit>` command to run.

No journal lines are ever included: they could contain data. When an alert
cannot be sent (SMTP unavailable, for example), the command reports the error
in its own journal and still exits successfully, so the alert unit itself never
enters a failed state. At most one alert email is sent per unit per hour; the
send time is recorded in marker files under `/var/lib/polypbase-ops-alerts`
(created by systemd's `StateDirectory=` on the template unit, because
`PrivateTmp=true` wipes `/tmp` after every activation).

## Installing on the VM

The units and drop-ins are versioned in `deploy/systemd/`. After a release has
deployed them to `/srv/polypbase/app`, copy them into `/etc/systemd/system` as
root, from the repository root:

```bash
install -o root -g root -m 0644 deploy/systemd/polypbase-alert@.service \
    /etc/systemd/system/polypbase-alert@.service
install -d -o root -g root -m 0755 /etc/systemd/system/polypbase-backup.service.d
install -o root -g root -m 0644 \
    deploy/systemd/polypbase-backup.service.d/10-onfailure-alert.conf \
    /etc/systemd/system/polypbase-backup.service.d/10-onfailure-alert.conf
install -d -o root -g root -m 0755 /etc/systemd/system/polypbase-iminilide.service.d
install -o root -g root -m 0644 \
    deploy/systemd/polypbase-iminilide.service.d/10-onfailure-alert.conf \
    /etc/systemd/system/polypbase-iminilide.service.d/10-onfailure-alert.conf
systemd-analyze verify /etc/systemd/system/polypbase-alert@.service \
    /etc/systemd/system/polypbase-backup.service \
    /etc/systemd/system/polypbase-iminilide.service
systemctl daemon-reload
```

Then confirm the wiring read-only; both commands must show the template:

```bash
systemctl show polypbase-backup.service -p OnFailure
systemctl show polypbase-iminilide.service -p OnFailure
```

To uninstall, remove the installed copy of the template and the two drop-in
files, then run `systemctl daemon-reload` again.

### Testing the alert

With `DJANGO_ADMINS` configured in `backend/.env`, send one test alert without
waiting for a real failure:

```bash
systemctl start polypbase-alert@polypbase-backup.service
systemctl status polypbase-alert@polypbase-backup.service --no-pager
```

This sends a real email to the admins. Because the instance was started
manually and not by `OnFailure=`, systemd provides no result or exit status,
so the email reports them as "not available"; the unit name, time, and
`journalctl` command are real. The throttle means the test sends at most one
email per unit per hour. After the test, the marker directory contains one
small file:

```bash
ls -la /var/lib/polypbase-ops-alerts
```

Do not test the wiring by deliberately failing the backup or collection
service: a real failure email will confirm the installation the first time a
nightly run fails, and the journal of the failed unit remains the reference.

## External uptime check

Systemd alerts come from the VM itself, so they cannot report a total VM,
network, or domain failure. As a complement, the product owner can create a
free external monitor himself (UptimeRobot or a similar service) that requests
the public health URL every few minutes and emails him when it stops answering:

```text
https://polypbase.org/api/health/
```

The health endpoint is public and returns no data, so no secret is involved.
The monitor account, its alert address, and its check interval are personal
choices and stay outside the repository.
