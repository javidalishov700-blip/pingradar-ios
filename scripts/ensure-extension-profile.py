#!/usr/bin/env python3
"""Ensure an App Store provisioning profile for PingRadarControls is installed.

Codemagic's `environment.ios_signing` block only loads profiles that were
previously uploaded/fetched into Team Settings -> Code signing identities.
When an app extension (`app.pingradar.mobile.controls`) is added, its profile
may already exist in Apple Developer Portal without being imported into
Codemagic, or may be signed with a different Distribution certificate than
the one loaded in the build machine's keychain.

This script runs before `xcode-project use-profiles`:
1. Inspects installed `.mobileprovision` files and Keychain code-signing
   identities to identify the active Apple Distribution certificate used by
   `app.pingradar.mobile`.
2. If a valid, non-expired, Keychain-matched App Store profile covering
   `app.pingradar.mobile.controls` is already installed on disk, exits 0.
3. Otherwise uses the `app-store-connect` CLI (authenticated via Codemagic's
   `integrations.app_store_connect` env vars) to:
   - Locate or register the `app.pingradar.mobile.controls` Bundle ID.
   - Fetch active `IOS_APP_STORE` profiles for it and verify Keychain match.
   - If none match the installed Distribution certificate, create and save a
     new `IOS_APP_STORE` profile signed with that exact certificate.
"""

from __future__ import annotations

import base64
import dataclasses
import fnmatch
import hashlib
import json
import os
import plistlib
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, List, Optional, Sequence, Set, Tuple

MAIN_BUNDLE_ID = "app.pingradar.mobile"
EXT_BUNDLE_ID = "app.pingradar.mobile.controls"
EXT_BUNDLE_NAME = "PingRadar Controls"
PROFILE_TYPE = "IOS_APP_STORE"

DEFAULT_PROFILES_DIR = (
    Path.home() / "Library" / "Developer" / "Xcode" / "UserData" / "Provisioning Profiles"
)
LEGACY_PROFILES_DIR = Path.home() / "Library" / "MobileDevice" / "Provisioning Profiles"

REQUIRED_ASC_ENV = (
    "APP_STORE_CONNECT_ISSUER_ID",
    "APP_STORE_CONNECT_KEY_IDENTIFIER",
    "APP_STORE_CONNECT_PRIVATE_KEY",
)


@dataclasses.dataclass(frozen=True)
class CertInfo:
    sha1: str
    serial_int: Optional[int]
    serial_hex: str
    subject: str


@dataclasses.dataclass
class LocalProfile:
    path: Path
    name: str
    uuid: str
    bundle_id: str
    is_expired: bool
    is_app_store: bool
    certs: List[CertInfo]


def log(msg: str) -> None:
    print(f"[ensure-extension-profile] {msg}", flush=True)


def parse_serial_int(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    cleaned = value.strip()
    if "=" in cleaned:
        cleaned = cleaned.split("=", 1)[1].strip()
    cleaned = re.sub(r"[^0-9A-Fa-f]", "", cleaned)
    if not cleaned:
        return None
    try:
        return int(cleaned, 16)
    except ValueError:
        return None


def parse_cert_der(der: bytes) -> CertInfo:
    sha1 = hashlib.sha1(der).hexdigest().upper()
    serial_int: Optional[int] = None
    subject = ""
    try:
        proc = subprocess.run(
            ["openssl", "x509", "-inform", "DER", "-noout", "-serial", "-subject"],
            input=der,
            capture_output=True,
            check=True,
        )
        for line in proc.stdout.decode("utf-8", errors="replace").splitlines():
            line = line.strip()
            if line.lower().startswith("serial="):
                serial_int = parse_serial_int(line)
            elif line.lower().startswith("subject="):
                subject = line.split("=", 1)[1].strip()
    except Exception as exc:
        log(f"Warning: openssl could not parse DER cert {sha1[:12]}: {exc}")
    serial_hex = f"{serial_int:X}" if serial_int is not None else ""
    return CertInfo(sha1=sha1, serial_int=serial_int, serial_hex=serial_hex, subject=subject)


def get_keychain_identities() -> Tuple[Set[str], dict[str, CertInfo]]:
    """Return (valid_sha1s, sha1_to_certinfo) for code-signing identities in Keychain."""
    valid_sha1s: Set[str] = set()
    try:
        proc = subprocess.run(
            ["security", "find-identity", "-v", "-p", "codesigning"],
            capture_output=True,
            text=True,
            check=False,
        )
        for match in re.findall(r"\b([0-9A-Fa-f]{40})\b", proc.stdout or ""):
            valid_sha1s.add(match.upper())
        log(f"Found {len(valid_sha1s)} valid code-signing identity(ies) in Keychain.")
    except FileNotFoundError:
        log("Warning: `security` CLI not found; skipping Keychain identity scan.")
        return valid_sha1s, {}

    certs_by_sha1: dict[str, CertInfo] = {}
    if not valid_sha1s:
        return valid_sha1s, certs_by_sha1

    try:
        proc = subprocess.run(
            ["security", "find-certificate", "-a", "-p"],
            capture_output=True,
            text=True,
            check=False,
        )
        pem_blocks = re.findall(
            r"-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----",
            proc.stdout or "",
            flags=re.DOTALL,
        )
        for block in pem_blocks:
            b64 = re.sub(r"\s+", "", block)
            try:
                der = base64.b64decode(b64)
            except Exception:
                continue
            sha1 = hashlib.sha1(der).hexdigest().upper()
            if sha1 in valid_sha1s and sha1 not in certs_by_sha1:
                certs_by_sha1[sha1] = parse_cert_der(der)
    except Exception as exc:
        log(f"Warning: could not enumerate Keychain certificates: {exc}")

    return valid_sha1s, certs_by_sha1


def decode_profile_plist(path: Path) -> Optional[dict[str, Any]]:
    try:
        proc = subprocess.run(
            ["security", "cms", "-D", "-i", str(path)],
            capture_output=True,
            check=True,
        )
        return plistlib.loads(proc.stdout)
    except Exception as exc:
        log(f"Warning: could not decode provisioning profile {path.name}: {exc}")
        return None


def read_local_profile(path: Path) -> Optional[LocalProfile]:
    plist = decode_profile_plist(path)
    if not isinstance(plist, dict):
        return None

    entitlements = plist.get("Entitlements") or {}
    app_id = str(entitlements.get("application-identifier") or "")
    bundle_id = app_id.split(".", 1)[1] if "." in app_id else app_id

    expiration = plist.get("ExpirationDate")
    is_expired = False
    if isinstance(expiration, datetime):
        exp_utc = (
            expiration.replace(tzinfo=timezone.utc)
            if expiration.tzinfo is None
            else expiration.astimezone(timezone.utc)
        )
        is_expired = exp_utc <= datetime.now(timezone.utc)

    # App Store distribution profiles have neither ProvisionedDevices nor ProvisionsAllDevices.
    is_app_store = not bool(plist.get("ProvisionsAllDevices")) and not bool(
        plist.get("ProvisionedDevices")
    )

    certs: List[CertInfo] = []
    for raw_cert in plist.get("DeveloperCertificates") or []:
        if isinstance(raw_cert, (bytes, bytearray)):
            certs.append(parse_cert_der(bytes(raw_cert)))

    return LocalProfile(
        path=path,
        name=str(plist.get("Name") or path.name),
        uuid=str(plist.get("UUID") or ""),
        bundle_id=bundle_id,
        is_expired=is_expired,
        is_app_store=is_app_store,
        certs=certs,
    )


def scan_local_profiles(dirs: Iterable[Path]) -> List[LocalProfile]:
    profiles: List[LocalProfile] = []
    seen_paths: Set[Path] = set()
    for directory in dirs:
        if not directory.is_dir():
            continue
        for path in sorted(directory.glob("*.mobileprovision")):
            resolved = path.resolve()
            if resolved in seen_paths:
                continue
            seen_paths.add(resolved)
            parsed = read_local_profile(path)
            if parsed is not None:
                profiles.append(parsed)
    return profiles


def profile_matches_extension(profile: LocalProfile) -> bool:
    if not profile.bundle_id or profile.bundle_id == MAIN_BUNDLE_ID:
        return False
    return profile.bundle_id == EXT_BUNDLE_ID or fnmatch.fnmatchcase(
        EXT_BUNDLE_ID, profile.bundle_id
    )


def profile_is_usable_for_extension(profile: LocalProfile, usable_sha1s: Set[str]) -> bool:
    if not profile_matches_extension(profile):
        return False
    if profile.is_expired or not profile.is_app_store:
        return False
    if not usable_sha1s:
        return True
    return any(cert.sha1 in usable_sha1s for cert in profile.certs)


def prune_unusable_extension_profiles(
    profiles: Sequence[LocalProfile], usable_sha1s: Set[str]
) -> None:
    """Remove exact-match extension profiles that cannot sign with the active Keychain."""
    for prof in profiles:
        if prof.bundle_id != EXT_BUNDLE_ID:
            continue
        if not profile_is_usable_for_extension(prof, usable_sha1s):
            reasons = []
            if prof.is_expired:
                reasons.append("expired")
            if not prof.is_app_store:
                reasons.append("not App Store")
            if usable_sha1s and not any(c.sha1 in usable_sha1s for c in prof.certs):
                serials = ",".join(c.serial_hex or c.sha1[:10] for c in prof.certs) or "none"
                reasons.append(f"cert mismatch (profile certs: {serials})")
            log(
                f"Removing unusable local profile {prof.path.name} "
                f"('{prof.name}', {prof.uuid}): {', '.join(reasons)}"
            )
            try:
                prof.path.unlink()
            except OSError as exc:
                log(f"Warning: failed to remove {prof.path}: {exc}")


def parse_json_output(raw: str) -> Any:
    text = raw.strip()
    if not text:
        return []
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # Guard against any stray non-JSON preamble on stdout.
        for start_char, end_char in (("[", "]"), ("{", "}")):
            start = text.find(start_char)
            end = text.rfind(end_char)
            if start != -1 and end > start:
                try:
                    return json.loads(text[start : end + 1])
                except json.JSONDecodeError:
                    continue
        raise


def asc_json(
    action_path: Sequence[str],
    options_before: Sequence[str] = (),
    positionals: Sequence[str] = (),
    options_after: Sequence[str] = (),
) -> Any:
    cmd = [
        "app-store-connect",
        *action_path,
        "--log-stream",
        "stderr",
        "--no-color",
        "--json",
        *options_before,
        *positionals,
        *options_after,
    ]
    log(f"Running: {' '.join(cmd)}")
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.stderr:
        for line in proc.stderr.strip().splitlines():
            print(f"  [asc] {line}", flush=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Command failed (exit {proc.returncode}): {' '.join(cmd)}\n"
            f"stdout: {proc.stdout.strip()}"
        )
    return parse_json_output(proc.stdout)


def determine_target_certificates(
    local_profiles: Sequence[LocalProfile],
    keychain_sha1s: Set[str],
    keychain_certs: dict[str, CertInfo],
) -> Tuple[Set[str], Set[int]]:
    """Return (usable_sha1s, preferred_serial_ints) for signing the extension."""
    main_certs: List[CertInfo] = []
    for prof in local_profiles:
        if prof.bundle_id == MAIN_BUNDLE_ID and prof.is_app_store and not prof.is_expired:
            main_certs.extend(prof.certs)

    usable_main_certs = [
        c for c in main_certs if (not keychain_sha1s or c.sha1 in keychain_sha1s)
    ]
    if not usable_main_certs:
        usable_main_certs = main_certs

    preferred_serials: Set[int] = {
        c.serial_int for c in usable_main_certs if c.serial_int is not None
    }
    if not preferred_serials and keychain_certs:
        dist_serials = {
            c.serial_int
            for c in keychain_certs.values()
            if c.serial_int is not None and "Distribution" in c.subject
        }
        preferred_serials = dist_serials or {
            c.serial_int for c in keychain_certs.values() if c.serial_int is not None
        }

    usable_sha1s = set(keychain_sha1s) if keychain_sha1s else {c.sha1 for c in main_certs}
    return usable_sha1s, preferred_serials


def main() -> int:
    profile_dirs = (DEFAULT_PROFILES_DIR, LEGACY_PROFILES_DIR)
    DEFAULT_PROFILES_DIR.mkdir(parents=True, exist_ok=True)

    keychain_sha1s, keychain_certs = get_keychain_identities()
    local_profiles = scan_local_profiles(profile_dirs)

    log(f"Found {len(local_profiles)} installed provisioning profile(s):")
    for prof in local_profiles:
        keychain_match = (
            any(c.sha1 in keychain_sha1s for c in prof.certs) if keychain_sha1s else True
        )
        serials = ",".join(c.serial_hex or c.sha1[:10] for c in prof.certs) or "none"
        log(
            f"  - {prof.bundle_id} | '{prof.name}' | uuid={prof.uuid} | "
            f"app_store={prof.is_app_store} | expired={prof.is_expired} | "
            f"keychain_match={keychain_match} | certs={serials}"
        )

    usable_sha1s, preferred_serials = determine_target_certificates(
        local_profiles, keychain_sha1s, keychain_certs
    )
    keychain_serials = {
        c.serial_int for c in keychain_certs.values() if c.serial_int is not None
    }

    prune_unusable_extension_profiles(local_profiles, usable_sha1s)
    local_profiles = scan_local_profiles(profile_dirs)

    existing_ext = [
        p for p in local_profiles if profile_is_usable_for_extension(p, usable_sha1s)
    ]
    if existing_ext:
        chosen = existing_ext[0]
        log(
            f"Valid provisioning profile already installed for {EXT_BUNDLE_ID}: "
            f"'{chosen.name}' ({chosen.uuid})"
        )
        return 0

    missing_env = [name for name in REQUIRED_ASC_ENV if not os.environ.get(name)]
    if missing_env:
        log(
            f"ERROR: No usable local provisioning profile for {EXT_BUNDLE_ID}, and "
            f"App Store Connect API environment variables are missing: {', '.join(missing_env)}"
        )
        log(
            "Either upload/fetch the provisioning profile for "
            f"'{EXT_BUNDLE_ID}' in Codemagic Team Settings -> Code signing identities, "
            "or ensure `integrations.app_store_connect` is configured."
        )
        return 1

    # Step 1: Find or register Bundle ID for PingRadarControls.
    bundle_ids = asc_json(
        ["bundle-ids", "list"],
        options_before=[
            "--bundle-id-identifier",
            EXT_BUNDLE_ID,
            "--platform",
            "IOS",
            "--strict-match-identifier",
        ],
    )
    if not isinstance(bundle_ids, list):
        bundle_ids = [bundle_ids] if bundle_ids else []

    exact_bids = [
        b
        for b in bundle_ids
        if isinstance(b, dict)
        and (b.get("attributes") or {}).get("identifier") == EXT_BUNDLE_ID
    ]
    if exact_bids:
        ext_bid_id = exact_bids[0]["id"]
        log(f"Found existing Bundle ID '{EXT_BUNDLE_ID}' on Apple Developer Portal (id={ext_bid_id}).")
    else:
        log(f"Bundle ID '{EXT_BUNDLE_ID}' not found on Apple Developer Portal; registering it...")
        created_bid = asc_json(
            ["bundle-ids", "create"],
            options_before=["--name", EXT_BUNDLE_NAME, "--platform", "IOS"],
            positionals=[EXT_BUNDLE_ID],
        )
        ext_bid_id = created_bid["id"]
        log(f"Created Bundle ID '{EXT_BUNDLE_ID}' (id={ext_bid_id}).")

    # Step 2: Fetch existing ACTIVE App Store profiles for the extension Bundle ID.
    asc_json(
        ["bundle-ids", "profiles"],
        options_before=[
            "--profiles-dir",
            str(DEFAULT_PROFILES_DIR),
            "--type",
            PROFILE_TYPE,
            "--state",
            "ACTIVE",
            "--save",
        ],
        options_after=["--bundle-ids", ext_bid_id],
    )

    local_profiles = scan_local_profiles(profile_dirs)
    prune_unusable_extension_profiles(local_profiles, usable_sha1s)
    local_profiles = scan_local_profiles(profile_dirs)

    fetched_ext = [
        p for p in local_profiles if profile_is_usable_for_extension(p, usable_sha1s)
    ]
    if fetched_ext:
        chosen = fetched_ext[0]
        log(
            f"Fetched valid Apple Developer Portal profile for {EXT_BUNDLE_ID}: "
            f"'{chosen.name}' ({chosen.uuid})"
        )
        return 0

    # Step 3: No active profile matched the installed Distribution certificate; create one.
    log(
        f"No active {PROFILE_TYPE} profile for {EXT_BUNDLE_ID} matched the installed "
        "Distribution certificate. Creating a matching profile..."
    )
    portal_certs = asc_json(
        ["certificates", "list"],
        options_before=["--profile-type", PROFILE_TYPE],
    )
    if not isinstance(portal_certs, list):
        portal_certs = [portal_certs] if portal_certs else []

    matching_cert_ids: List[str] = []
    fallback_cert_ids: List[str] = []
    portal_serial_summary: List[str] = []
    for cert in portal_certs:
        if not isinstance(cert, dict):
            continue
        attrs = cert.get("attributes") or {}
        cid = cert.get("id")
        sn_raw = attrs.get("serialNumber")
        sn_int = parse_serial_int(sn_raw)
        portal_serial_summary.append(f"{cid}:{attrs.get('displayName')}({sn_raw})")
        if cid and sn_int is not None:
            if sn_int in preferred_serials:
                matching_cert_ids.append(cid)
            elif sn_int in keychain_serials:
                fallback_cert_ids.append(cid)

    cert_ids = matching_cert_ids or fallback_cert_ids
    if not cert_ids:
        expected = [f"{s:X}" for s in sorted(preferred_serials | keychain_serials)]
        log(
            "ERROR: Could not match any Apple Developer Portal Distribution certificate "
            f"to the Keychain certificate. Expected serial(s): {expected}. "
            f"Portal certificates: {portal_serial_summary}"
        )
        return 1

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    profile_name = f"PingRadar Controls AppStore {stamp}"
    log(f"Creating {PROFILE_TYPE} profile '{profile_name}' with certificate(s) {cert_ids}...")
    asc_json(
        ["profiles", "create"],
        options_before=[
            "--profiles-dir",
            str(DEFAULT_PROFILES_DIR),
            "--type",
            PROFILE_TYPE,
            "--name",
            profile_name,
            "--save",
        ],
        positionals=[ext_bid_id],
        options_after=["--certificate-ids", *cert_ids],
    )

    local_profiles = scan_local_profiles(profile_dirs)
    created_ext = [
        p for p in local_profiles if profile_is_usable_for_extension(p, usable_sha1s)
    ]
    if not created_ext:
        log(f"ERROR: Profile was created but failed local verification for {EXT_BUNDLE_ID}.")
        return 1

    chosen = created_ext[0]
    log(
        f"Ready! Installed matching provisioning profile for {EXT_BUNDLE_ID}: "
        f"'{chosen.name}' ({chosen.uuid}) -> {chosen.path}"
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        log(f"FATAL: {exc}")
        sys.exit(1)
