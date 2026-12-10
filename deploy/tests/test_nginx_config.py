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
LETSENCRYPT_INCLUDE = "/etc/letsencrypt/options-ssl-nginx.conf"
LETSENCRYPT_DHPARAM = "/etc/letsencrypt/ssl-dhparams.pem"

HOST_GUARD = r"if ($host !~* ^(polypbase\.org|www\.polypbase\.org)$) {"

# The headers production actually sends from nginx (checked on the VM).
ACTIVE_HEADERS = (
    "X-Content-Type-Options",
    "X-Frame-Options",
    "Referrer-Policy",
    "X-Robots-Tag",
    "Strict-Transport-Security",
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
        # Some nginx builds bind listeners during -t. Keep them on loopback,
        # preserving the ssl/default_server/ipv6only flags of each listener.
        addresses = {}

        def rewrite_listen(match):
            args = match.group(2).split()
            address = args[0]
            if address not in addresses:
                port = 18080 + len(addresses)
                target = (
                    f"[::1]:{port}" if address.startswith("[") else f"127.0.0.1:{port}"
                )
                addresses[address] = target
            return match.group(1) + " ".join([addresses[address], *args[1:]]) + ";"

        site, count = re.subn(
            r"(?m)^([ \t]*listen[ \t]+)([^;\n]+);", rewrite_listen, site
        )
        self.assertEqual(count, 8)
        self.assertRegex(site, r"(?m)^\s*listen 127\.0\.0\.1:\d+ ssl default_server;$")
        self.assertRegex(site, r"(?m)^\s*listen \[::1\]:\d+ ssl default_server;$")

        with tempfile.TemporaryDirectory(prefix="polypbase-nginx-") as directory:
            prefix = Path(directory)
            # nginx -t loads the TLS material, so point the Let's Encrypt
            # paths at throwaway stubs instead of the real files.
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
            # -dsaparam is fast and the result loads in nginx >= 1.19.4.
            subprocess.run(
                [
                    openssl,
                    "dhparam",
                    "-dsaparam",
                    "-out",
                    (prefix / "ssl-dhparams.pem").as_posix(),
                    "2048",
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=True,
            )
            (prefix / "options-ssl-nginx.conf").write_text(
                "ssl_protocols TLSv1.2 TLSv1.3;\nssl_session_cache shared:SSL:10m;\n",
                encoding="utf-8",
            )
            replacements = {
                CERTBOT_CERT: (prefix / "fullchain.pem").as_posix(),
                CERTBOT_KEY: (prefix / "privkey.pem").as_posix(),
                LETSENCRYPT_INCLUDE: (prefix / "options-ssl-nginx.conf").as_posix(),
                LETSENCRYPT_DHPARAM: (prefix / "ssl-dhparams.pem").as_posix(),
            }
            for original, stub in replacements.items():
                self.assertIn(original, site)
                site = site.replace(original, stub)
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
        self.assertEqual(len(blocks), 4)
        # Every server listens on both IPv4 and IPv6.
        for block in blocks:
            self.assertRegex(block, r"(?m)^\s*listen (80|443)\b")
            self.assertRegex(block, r"(?m)^\s*listen \[::\]")

        https_blocks = [
            block for block in blocks if re.search(r"(?m)^\s*listen 443 ssl;", block)
        ]
        self.assertEqual(len(https_blocks), 1)
        https = https_blocks[0]
        self.assertIn("listen 443 ssl;", https)
        self.assertIn("listen [::]:443 ssl ipv6only=on;", https)
        self.assertIn("server_name polypbase.org www.polypbase.org;", https)
        self.assertIn("gzip on;", https)
        self.assertIn("gzip_proxied any;", https)
        self.assertIn(
            "gzip_types application/json application/javascript text/javascript "
            "text/css image/svg+xml;",
            https,
        )
        self.assertIn("gzip_vary on;", https)
        self.assertIn("gzip_min_length 64;", https)
        self.assertIn("gzip_comp_level 5;", https)
        self.assertIn(f"ssl_certificate {CERTBOT_CERT};", https)
        self.assertIn(f"ssl_certificate_key {CERTBOT_KEY};", https)
        self.assertIn(f"include {LETSENCRYPT_INCLUDE};", https)
        self.assertIn(f"ssl_dhparam {LETSENCRYPT_DHPARAM};", https)
        # SECURITY: any other Host header is closed without a response.
        self.assertIn(HOST_GUARD, https)
        self.assertIn("return 444;", https)
        # Exactly the headers production sends; CSP and Permissions-Policy
        # stay disabled (commented out) until their delivery is confirmed.
        active = re.findall(r"(?m)^\s*add_header\s+(\S+)", https)
        self.assertEqual(sorted(active), sorted(ACTIVE_HEADERS))
        self.assertIn("location ~ ^/(api|admin|accounts|boites|bac)/ {", https)
        self.assertIn("proxy_pass http://polypbase_backend;", https)
        self.assertIn("location = /admin {\n        return 301 /admin/;\n    }", https)

        default_443 = [
            block
            for block in blocks
            if re.search(r"(?m)^\s*listen 443 ssl default_server;", block)
        ]
        self.assertEqual(len(default_443), 1)
        self.assertIn("listen [::]:443 ssl default_server;", default_443[0])
        self.assertIn("server_name _;", default_443[0])
        self.assertIn("ssl_reject_handshake on;", default_443[0])
        # A valid SNI with an unknown Host header lands in this block too:
        # close the connection without a response (no stock welcome page).
        self.assertIn("return 444;", default_443[0])

        default_80 = [
            block
            for block in blocks
            if re.search(r"(?m)^\s*listen 80 default_server;", block)
        ]
        self.assertEqual(len(default_80), 1)
        self.assertIn("listen [::]:80 default_server;", default_80[0])
        self.assertIn("server_tokens off;", default_80[0])
        self.assertIn("return 444;", default_80[0])

        redirect_blocks = [
            block for block in blocks if re.search(r"(?m)^\s*listen 80;", block)
        ]
        self.assertEqual(len(redirect_blocks), 1)
        redirect = redirect_blocks[0]
        self.assertIn("listen [::]:80;", redirect)
        self.assertIn("server_name polypbase.org www.polypbase.org;", redirect)
        self.assertIn("server_tokens off;", redirect)
        self.assertIn("return 301 https://$host$request_uri;", redirect)

        # ipv6only may be set only once per address:port (nginx -t rejects
        # duplicates), so only the named 443 server carries it, like production.
        self.assertEqual(site.count("ipv6only=on"), 1)
        self.assertIn("listen [::]:443 ssl ipv6only=on;", https)

    def test_https_server_sends_hsts(self):
        # SECURITY: nginx is the only HSTS sender; backend/config/settings.py
        # silences Django's security.W004 because of this header.
        blocks = server_blocks(SITE_CONFIG.read_text(encoding="utf-8"))
        https_blocks = [
            block for block in blocks if re.search(r"(?m)^\s*listen 443 ssl;", block)
        ]
        self.assertEqual(len(https_blocks), 1)
        self.assertRegex(
            https_blocks[0],
            r'(?m)^\s*add_header Strict-Transport-Security "max-age=[1-9]\d*" always;$',
        )


if __name__ == "__main__":
    unittest.main()
