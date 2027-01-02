# -*- coding: utf-8 -*-
"""
Albra Kodi Setup (script.albra.setup) v1.0.0

One-time installer for Kodi 22 on Xbox Series S.
What it does:
  1. Backs up guisettings.xml and the Arctic Fuse 3 widget config (if present).
  2. Installs the jurialmunkey + kodifitzwell repositories and Turjuman
     from their official ZIP URLs (only if missing).
  3. Installs/enables: Arctic Fuse 3, POV, TMDbHelper, YouTube (only if missing).
  4. Sets Turjuman as the default subtitle service (movies + TV).
  5. Activates Arctic Fuse 3 (existing skin/widget settings are preserved).

What it deliberately does NOT do:
  - No secrets, tokens, or manifest URLs are stored or entered.
  - It does not overwrite existing Arctic Fuse 3 widget rows; if a widget
    config already exists it is backed up and left untouched.
  - It does not touch POV/AIOStreams/Trakt accounts or settings.
"""

import json
import os
import shutil
import time
import urllib.request
import zipfile

import xbmc
import xbmcaddon
import xbmcgui
import xbmcvfs

ADDON = xbmcaddon.Addon()
DIALOG = xbmcgui.Dialog()

# Official sources (verified 2026-12-31)
ZIP_SOURCES = [
    # (addon id, zip url, human name)
    ("repository.jurialmunkey",
     "https://jurialmunkey.github.io/repository.jurialmunkey/repository.jurialmunkey-3.4.zip",
     "Jurialmunkey repository"),
    ("repository.kodifitzwell",
     "https://kodifitzwell.github.io/repo/repository.kodifitzwell-0.0.1.zip",
     "kodifitzwell repository"),
    ("service.subtitles.tarjuman",
     "https://raw.githubusercontent.com/Albrall/turjuman/main/kodi/dist/service.subtitles.tarjuman-0.1.1.zip",
     "Turjuman subtitles"),
]

# Installed from repositories if missing (InstallAddon resolves dependencies;
# Kodi may show a confirmation dialog the user must accept).
REPO_ADDONS = [
    ("skin.arctic.fuse.3", "Arctic Fuse 3 skin"),
    ("plugin.video.pov", "POV"),
    ("plugin.video.themoviedb.helper", "TMDbHelper"),
    ("plugin.video.youtube", "YouTube"),
]

TURJUMAN_ID = "service.subtitles.tarjuman"
SKIN_ID = "skin.arctic.fuse.3"

log_lines = []


def log(msg):
    log_lines.append(msg)
    xbmc.log("[script.albra.setup] %s" % msg, xbmc.LOGINFO)


def has_addon(addon_id):
    return xbmc.getCondVisibility("System.HasAddon(%s)" % addon_id)


def jsonrpc(method, params):
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    try:
        return json.loads(xbmc.executeJSONRPC(payload))
    except Exception as exc:  # noqa: BLE001
        log("JSON-RPC %s failed: %s" % (method, exc))
        return {}


def enable_addon(addon_id):
    resp = jsonrpc("Addons.SetAddonEnabled", {"addonid": addon_id, "enabled": True})
    ok = resp.get("result") == "OK"
    log("Enable %s: %s" % (addon_id, "OK" if ok else resp))
    return ok


def set_setting(setting, value):
    resp = jsonrpc("Settings.SetSettingValue", {"setting": setting, "value": value})
    ok = resp.get("result") is True
    log("Set %s = %r: %s" % (setting, value, "OK" if ok else resp))
    return ok


def get_setting(setting):
    resp = jsonrpc("Settings.GetSettingValue", {"setting": setting})
    return resp.get("result", {}).get("value")


def translate(path):
    return xbmcvfs.translatePath(path)


def backup_existing():
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dest_root = translate("special://profile/addon_data/script.albra.setup/backup-%s/" % stamp)
    os.makedirs(dest_root, exist_ok=True)
    targets = [
        "special://profile/guisettings.xml",
        "special://profile/addon_data/script.skinvariables/nodes/skin.arctic.fuse.3",
        "special://profile/addon_data/skin.arctic.fuse.3/settings.xml",
    ]
    for target in targets:
        src = translate(target)
        if not os.path.exists(src):
            log("Backup skip (missing): %s" % target)
            continue
        name = os.path.basename(src.rstrip("/\\")) or "item"
        dest = os.path.join(dest_root, name)
        try:
            if os.path.isdir(src):
                shutil.copytree(src, dest)
            else:
                shutil.copy2(src, dest)
            log("Backed up %s" % target)
        except Exception as exc:  # noqa: BLE001
            log("Backup failed for %s: %s" % (target, exc))
    return dest_root


def safe_extract(zip_path, dest_dir):
    """Extract a zip, refusing entries that escape dest_dir."""
    dest_real = os.path.realpath(dest_dir)
    with zipfile.ZipFile(zip_path) as zf:
        for member in zf.namelist():
            target = os.path.realpath(os.path.join(dest_dir, member))
            if not (target == dest_real or target.startswith(dest_real + os.sep)):
                raise ValueError("Unsafe path in zip: %s" % member)
        zf.extractall(dest_dir)


def install_from_zip(addon_id, url, name, progress, percent):
    if has_addon(addon_id):
        log("%s already installed, skipping download." % name)
        enable_addon(addon_id)
        return True
    progress.update(percent, "Downloading %s..." % name)
    tmp_dir = translate("special://temp/albra-setup/")
    os.makedirs(tmp_dir, exist_ok=True)
    zip_path = os.path.join(tmp_dir, addon_id + ".zip")
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Kodi script.albra.setup"})
        with urllib.request.urlopen(req, timeout=120) as resp, open(zip_path, "wb") as out:
            shutil.copyfileobj(resp, out)
        addons_dir = translate("special://home/addons/")
        safe_extract(zip_path, addons_dir)
    except Exception as exc:  # noqa: BLE001
        log("Install %s from %s failed: %s" % (name, url, exc))
        return False
    xbmc.executebuiltin("UpdateLocalAddons", True)
    xbmc.sleep(2000)
    ok = has_addon(addon_id)
    if ok:
        enable_addon(addon_id)
    log("Install %s: %s" % (name, "OK" if ok else "not detected after extract"))
    return ok


def install_from_repo(addon_id, name, progress, percent, timeout_s=180):
    if has_addon(addon_id):
        log("%s already installed." % name)
        enable_addon(addon_id)
        return True
    progress.update(percent, "Installing %s (accept any Kodi prompt)..." % name)
    xbmc.executebuiltin("InstallAddon(%s)" % addon_id)
    waited = 0
    while waited < timeout_s:
        if has_addon(addon_id):
            enable_addon(addon_id)
            log("Install %s: OK" % name)
            return True
        xbmc.sleep(2000)
        waited += 2
        progress.update(percent, "Waiting for %s... (%ds)" % (name, waited))
    log("Install %s: timed out after %ds" % (name, timeout_s))
    return False


def main():
    proceed = DIALOG.yesno(
        "Albra Kodi Setup",
        "This will back up your current settings, install/enable Arctic Fuse 3, "
        "POV, TMDbHelper, YouTube and Turjuman, set Turjuman as the default "
        "subtitle service, and activate Arctic Fuse 3.\n\n"
        "Your existing widget rows and POV/Trakt settings are kept. "
        "No secrets are stored. Continue?",
    )
    if not proceed:
        return

    progress = xbmcgui.DialogProgress()
    progress.create("Albra Kodi Setup", "Backing up current settings...")
    results = {}

    backup_dir = backup_existing()
    log("Backup folder: %s" % backup_dir)

    # 1) Repositories + Turjuman from official ZIPs
    percent = 10
    for addon_id, url, name in ZIP_SOURCES:
        results[name] = install_from_zip(addon_id, url, name, progress, percent)
        percent += 10

    # 2) Refresh repositories so InstallAddon can resolve the add-ons
    progress.update(45, "Updating add-on repositories...")
    xbmc.executebuiltin("UpdateAddonRepos", True)
    xbmc.sleep(5000)

    # 3) Skin + video add-ons from repositories
    percent = 50
    for addon_id, name in REPO_ADDONS:
        results[name] = install_from_repo(addon_id, name, progress, percent)
        percent += 8

    # 4) Turjuman as default subtitle service (movies + TV)
    progress.update(85, "Setting Turjuman as default subtitle service...")
    if has_addon(TURJUMAN_ID):
        enable_addon(TURJUMAN_ID)
        for setting in ("subtitles.defaultmovieservice", "subtitles.defaulttvservice"):
            if set_setting(setting, TURJUMAN_ID):
                results["Default subtitle service (%s)" % setting] = \
                    get_setting(setting) == TURJUMAN_ID
            else:
                results["Default subtitle service (%s)" % setting] = False
    else:
        results["Turjuman default service"] = False

    # 5) Widget rows: preserve existing config; never fabricate one.
    widget_cfg = translate(
        "special://profile/addon_data/script.skinvariables/nodes/"
        "skin.arctic.fuse.3/skinvariables-shortcut-homewidgets.json")
    if os.path.exists(widget_cfg):
        results["Home widget rows"] = "existing config kept (backed up)"
        log("Existing AF3 home widget config found and preserved.")
    else:
        results["Home widget rows"] = "no existing config found - set rows once in Skin Settings"
        log("No AF3 home widget config found; not fabricating one.")

    progress.update(95, "Activating Arctic Fuse 3...")
    progress.close()

    # 6) Activate the skin last (Kodi asks to keep the new skin - press Yes).
    skin_ok = False
    if has_addon(SKIN_ID):
        skin_ok = set_setting("lookandfeel.skin", SKIN_ID)
    results["Arctic Fuse 3 activated"] = skin_ok

    summary = "\n".join(
        "%s: %s" % (k, ("OK" if v is True else "FAILED" if v is False else v))
        for k, v in results.items()
    )
    log("Summary:\n%s" % summary)
    DIALOG.ok(
        "Albra Kodi Setup - done",
        summary
        + "\n\nStill yours to do:\n"
        "1. If Kodi asks to keep the new skin, press Yes.\n"
        "2. Paste your secret manifest URL in Turjuman settings "
        "(Settings > Add-ons > My add-ons > Subtitles > Turjuman > Configure).\n"
        "3. Restart Kodi once.\n"
        "4. YouTube view: open a video list and switch the view to Landscape/Wall.",
    )


if __name__ == "__main__":
    main()
