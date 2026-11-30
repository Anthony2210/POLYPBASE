"""Check the nginx site template with an installed binary, without starting nginx."""

from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest


SITE_CONFIG = Path(__file__).resolve().parents[1] / "nginx" / "polypbase.conf"

CERTBOT_CERT = "/etc/letsencrypt/live/polypbase.org/fullchain.pem"
CERTBOT_KEY = "/etc/letsencrypt/live/polypbase.org/privkey.pem"

SECURITY_HEADERS = (
    "X-Content-Type-Options",
    "X-Frame-Options",
    "Referrer-Policy",
    "X-Robots-Tag",
    "Strict-Transport-Security",
    "Content-Security-Policy",
    "Permissions-Policy",
)


def server_blocks(site):
    """Return the text of every top-level ``server { ... }`` block."""
    blocks = []
    for match in re.finditer(r"(?m)^server\s*\{", site):
        depth = 0
        for index in range(match.end() - 1, len(site)):
            if site[index] == "{":
                depth += 1
            elif site[index] == "}":
                depth -= 1
                if depth == 0:
                    blocks.append(site[match.start() : index + 1])
                    break
    return blocks


class NginxConfigTests(unittest.TestCase):
    def test_site_config_syntax(self):
        nginx = shutil.which("nginx") or shutil.which("/usr/sbin/nginx")
        if nginx is None:
            self.skipTest("nginx is not installed on PATH or at /usr/sbin/nginx")
        openssl = shutil.which("openssl")
        if openssl is None:
            self.skipTest("openssl is not installed on PATH")

        site = SITE_CONFIG.read_text(encoding="utf-8")
        # Some nginx builds bind listeners during -t. Keep them on loopback.
        listeners = {}

        def rewrite_listen(match):
            args = match.group(2)
            if args not in listeners:
                port = 18080 + len(listeners)
                target = (
                    f"[::1]:{port}" if args.startswith("[") else f"127.0.0.1:{port}"
                )
                listeners[args] = target
            return match.group(1) + listeners[args] + ";"

        site, count = re.subn(
            r"(?m)^([ \t]*listen[ \t]+)([^;\n]+);", rewrite_listen, site
        )
        self.assertGreaterEqual(count, 8)

        with tempfile.TemporaryDirectory(prefix="polypbase-nginx-") as directory:
            prefix = Path(directory)
            # nginx -t loads the TLS certificates, so point them at a
            # throwaway self-signed pair instead of the Certbot paths.
            subprocess.run(
                [
                    openssl,
                    "req",
                    "-x509",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-keyout",
                    (prefix / "privkey.pem").as_posix(),
                    "-out",
                    (prefix / "fullchain.pem").as_posix(),
                    "-days",
                    "1",
                    "-subj",
                    "/CN=polypbase.org",
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=True,
            )
            site = site.replace(CERTBOT_CERT, (prefix / "fullchain.pem").as_posix())
            site = site.replace(CERTBOT_KEY, (prefix / "privkey.pem").as_posix())
            self.assertNotIn("/etc/letsencrypt/", site)

            (prefix / "polypbase.conf").write_text(site, encoding="utf-8")
            config = prefix / "nginx.conf"
            config.write_text(
                "error_log stderr;\n"
                "pid nginx.pid;\n"
                "events {}\n"
                "http {\n"
                "    access_log off;\n"
                "    client_body_temp_path client_body;\n"
                "    proxy_temp_path proxy;\n"
                "    fastcgi_temp_path fastcgi;\n"
                "    uwsgi_temp_path uwsgi;\n"
                "    scgi_temp_path scgi;\n"
                "    include polypbase.conf;\n"
                "}\n",
                encoding="utf-8",
            )
            result = subprocess.run(
                [nginx, "-t", "-p", str(prefix), "-c", str(config), "-e", "stderr"],
                cwd=prefix,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_host_guard_and_default_servers(self):
        site = SITE_CONFIG.read_text(encoding="utf-8")
        blocks = server_blocks(site)

        https_blocks = [
            block for block in blocks if re.search(r"(?m)^\s*listen 443 ssl;", block)
        ]
        self.assertEqual(len(https_blocks), 1)
        https = https_blocks[0]
        self.assertIn("server_name polypbase.org www.polypbase.org;", https)
        self.assertIn(f"ssl_certificate {CERTBOT_CERT};", https)
        self.assertIn(f"ssl_certificate_key {CERTBOT_KEY};", https)
        # SECURITY: any other Host header is closed without a response.
        self.assertIn("return 444;", https)
        for header in SECURITY_HEADERS:
            self.assertIn(header, https)
        self.assertIn("proxy_pass http://polypbase_backend;", https)

        default_443 = [
            block
            for block in blocks
            if re.search(r"(?m)^\s*listen 443 ssl default_server;", block)
        ]
        self.assertEqual(len(default_443), 1)
        self.assertIn("ssl_reject_handshake on;", default_443[0])

        default_80 = [
            block
            for block in blocks
            if re.search(r"(?m)^\s*listen 80 default_server;", block)
        ]
        self.assertEqual(len(default_80), 1)
        self.assertIn("return 444;", default_80[0])

        redirect_blocks = [
            block for block in blocks if re.search(r"(?m)^\s*listen 80;", block)
        ]
        self.assertEqual(len(redirect_blocks), 1)
        redirect = redirect_blocks[0]
        self.assertIn("server_name polypbase.org www.polypbase.org;", redirect)
        self.assertIn("return 301 https://$host$request_uri;", redirect)


if __name__ == "__main__":
    unittest.main()
