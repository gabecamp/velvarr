# Connection settings

Administrators manage Jellyfin, Whisparr, and optionally Prowlarr in **Settings → Connections**.
Each service uses the same compact cards and status indicators as **Metadata
providers** and **AI**. See the [metadata providers guide](metadata-providers.md)
for those credentials and the [AI guide](ai.md) for the AI cards.

When Settings opens, Jellyfin, Whisparr, TPDB, and StashDB checks run in parallel.
These checks and manual checks do not disable other cards. Saves and the checks
after a save use one queue across all three tabs. During a save or its check, the other
cards wait.

## Edit a connection

1. Choose **Edit** on Jellyfin, Whisparr, or Prowlarr.
2. Update that service's fields. Leave a configured API key blank to keep it.
3. Choose **Save**, or **Cancel** to discard the draft.

Each card saves independently. When both editors are open, Jellyfin has the
primary Save action; Whisparr becomes primary after Jellyfin closes. Saving one service preserves the other service's
settings and unsaved draft. A failed save keeps the editor and draft available
for correction or retry. If nothing changed, Save reports that without sending
an update.

**Check connection** in an open editor tests the values on screen without
saving them. A blank API key uses the saved credential. The draft's result
appears below the actions and clears when the draft changes or closes. Late
responses for an older draft are ignored. The
status beside the title still describes the saved connection; an edited draft
shows **Unsaved changes** until it is saved or cancelled.

Successful saves run a fresh check of persisted settings. A connection failure
appears separately from the successful save notice. Connected closed cards show
**Edit**; a failed saved check also offers **Check connection** to retry. Checks
remain available when configuration loading fails, while editing waits for a
successful configuration retry. Field validation appears beside the invalid
control; server save errors appear beside Save and Cancel.

When Whisparr is not configured, its editor stays open for setup. Add a URL and
API key before saving; Cancel becomes available after the connection is saved.

## Jellyfin

- **Jellyfin URL** is the address Velvarr uses to reach the server.
- **Jellyfin external URL** is the address the browser uses for playback.
- **Jellyfin API key** authenticates Velvarr's connection.

The card shows the configured server ID and library count while editing.
Moving to another server origin requires its API key again. The configured
Jellyfin server identity and library grants stay unchanged; this editor does not
switch to a different Jellyfin server.

## Whisparr

Whisparr's editor contains its URL and API key, delivery controls, root folder,
quality profile, search-on-add choice, and path mappings. Moving to a different
server origin requires its API key again.

The connection check supplies available root folders and named quality
profiles. Saved choices remain available even when they are absent from the
latest response. Manual fields are available when no choices are known.

Delivery can be paused while keeping existing delivery settings. Each path
mapping needs both a Whisparr prefix and a Jellyfin prefix; wholly blank rows are
ignored when saving.

**Remove connection** asks for confirmation before removing the saved Whisparr
URL, credential, delivery settings, and path mappings. Choose **Keep connection**
to return to the editor without changing anything.

## Prowlarr

Prowlarr is optional. With it, Search shows a **Releases** section; without it
the section does not appear. The editor has a URL and an API key (Prowlarr →
Settings → General → API Key). The URL follows the same rules as the other
connections: `https`, or `http` for loopback and, with `VELVARR_ALLOW_HTTP=1`,
private addresses. The key is stored encrypted, never shown again, and never sent
to a browser; a blank key keeps the saved one, and moving to another server
origin asks for it again. **Check connection** reads Prowlarr's status and
indexer list with the typed values, without saving.

Use an address that Velvarr can reach (for example `http://prowlarr:9696` on a
shared Docker network). A release's download link comes from Prowlarr and
contains the Prowlarr key, which is why Velvarr never passes it to a browser:
Velvarr fetches the torrent file itself, through the configured Prowlarr address
only, and hands Transmission the file. **Remove connection** removes the saved
URL and credential; release requests already made stay.

## Transmission

Transmission is optional. It is where **Grab** sends a Prowlarr release, so
without it Grab is off. The editor has a URL (for example
`http://transmission:9091`), an optional username and password, a download
folder, and an optional label. Velvarr talks to `{URL}/transmission/rpc` with
Basic authentication and Transmission's session-id handshake. The URL follows the
same rules as the other connections. The password is stored encrypted, never
shown again, and never sent to a browser; a blank password keeps the saved one,
and moving to another server origin (or changing the username) asks for it
again. **Check connection** performs the handshake and reads the session with the
typed values, without saving.

The **download folder** is a path as *Transmission* sees it, and it must be a
folder your library already scans. For the PornoLab setup that is
`/data/Pron/PornoLab`, the same folder as `/mnt/nas/Pron/PornoLab` on the host;
Jellyfin sees it as `/data/pron/PornoLab` and Stash as
`/data/nas/Pron/PornoLab`. Velvarr passes it as `download-dir` on every add; it
does not check that the folder exists. The label, when set, is added to each
torrent. **Remove connection** removes the saved URL, credentials and folder;
release requests already made stay.
