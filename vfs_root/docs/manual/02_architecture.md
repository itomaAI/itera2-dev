# 02. System Architecture

Understanding the internal structure of Itera OS v2 is essential for customizing the system and developing new applications.

## Directory Structure (VFS v2)

The Virtual File System is organized into specific domains. Some areas are strictly protected by the OS to prevent accidental corruption.

```text
/
├── apps/                   # [Application Layer] (Read/Write)
│   ├── tasks.html          # Standard apps live here
│   ├── calendar.html
│   └── ...
│
├── data/                   # [User Data Layer] (Read/Write)
│   ├── notes/              # Markdown files
│   ├── tasks/              # Task JSON databases
│   └── events/             # Calendar event data
│
├── docs/                   # [Documentation Layer] (Read/Write)
│   └── manual/             # Shared user/AI manuals (like this one)
│
├── memory/                 # [AI Cognitive Layer] (User: Read-Only, AI: Read/Write)
│   ├── init.md             # The AI's boot protocol
│   └── rules/              # AI knowledge and behavior guidelines
│
├── system/                 # [System Core Layer] (Strictly Protected)
│   ├── apps/               # OS built-in apps (Settings, etc.)
│   ├── config/             # Dynamic OS configuration
│   ├── locales/            # Interface language files (.json). English is built into the host
│   ├── core/               # Shared core libraries (std.js, ui.js)
│   ├── registry/           # App and Service registries
│   ├── services/           # OS built-in background daemons
│   ├── temp/               # [Volatile Layer] sessions/<id>/ holds each chat session's uploads and screenshots. Deleted with the session. Not synced.
│   └── themes/             # UI Themes (.json)
│
└── trash/                  # [Recycle Bin] (Read/Write). Not synced — per device.
    └── <deletedAt>_<name>  # Flat. Each entry remembers where it came from (stat().trashedFrom / deletedAt);
                            # MetaOS.fs.restore(path) puts it back (never overwrites: "name (2).ext"). Not purged automatically.
```

---

## The Guest Origin

A guest (an app or a daemon) runs in a sandboxed iframe **without** `allow-same-origin`. Its document therefore has an **opaque origin**: it is not the host's origin, and it is not any other origin either. Everything a guest gets from the host comes through `window.MetaOS` (postMessage); nothing comes through the browser's same-origin plumbing.

What that means for an app, in one table:

| Observable | Value in a guest | Use instead |
| :-- | :-- | :-- |
| `self.origin` | `"null"` | — |
| `location.href` | `about:srcdoc` (the body is written into the bootstrap document, see below) | Do not derive paths from the URL. The app's own VFS path is `MetaOS.app.path` (its folder: `MetaOS.app.dir`); arguments come in `__ITERA_ARGS__` |
| `import.meta.url` in a module | `blob:null/…` (not a path; relative URLs cannot be built on it at run time) | Write `new URL('./file.png', import.meta.url)` with a string literal — it is resolved when the app starts. For computed names: `MetaOS.fs.resolveUrl(MetaOS.app.resolve(name))` |
| `<iframe src="page.html">` inside an app | The nested document is another opaque origin, different from the app's. It starts the way the app does (below) and loads its own scripts, styles and images; it has no `MetaOS` and cannot reach the app's DOM | `postMessage` between the two documents |
| `localStorage` / `sessionStorage` / `indexedDB` | throw `SecurityError` | `App.Local` / `MetaOS.storage.local` (device-local), `MetaOS.system.getConfig` (synced settings), the VFS (documents) |
| `parent.document`, `window.top.location`, `document.referrer`, `location.ancestorOrigins` | not readable / empty | `MetaOS.vendor.resolve(name)` for host-shipped assets; `MetaOS.host.*` for host UI |
| `new Worker('https://…')` | refused (a Worker must be same-origin with its document) | fetch the script and start the Worker from a URL you own: a `blob:` URL for a classic worker, a `data:` URL for a **module** worker (Chromium refuses module workers from `blob:` in an opaque origin). Hand the Worker object to the library (pdf.js: `workerPort`), not the URL (`pdf_tool.html` does this) |
| `fetch(url)` to an external service | sent with `Origin: null` | `MetaOS.net.fetch` (host origin, proxy, credentials) when the service cares about `Origin` |
| `fetch(url)` to a server on the local network or on this machine (private IPs, `http://127.0.0.1:…`) | allowed once the user has allowed local network access for the Itera site: Chromium-based browsers ask for it, and the permission (`local-network`, `loopback-network`) is delegated to the iframe. Blocked if the user blocks it | — |
| `MetaOS.fs.resolveUrl(path)` | returns `blob:null/…`, created in the app's own window | — (contract unchanged: path → URL string, valid in this document only) |
| `navigator.clipboard.writeText` on a user gesture | allowed (`clipboard-write` is delegated to the iframe); `readText` is not | paste arrives as a user action (`paste` event) |
| `navigator.mediaDevices.getUserMedia` (camera, microphone) | refused by the browser. An opaque origin cannot capture, even when the feature is delegated to the iframe and the user has allowed the site (Chromium: `SecurityError: Invalid security origin`; Firefox: `NotAllowedError`). A page nested in the app inherits the sandbox and is refused too | `MetaOS.device.openStream()` — the host captures and relays a live `MediaStream`; `takePhoto()` / `recordAudio()` for one photo or one recording through the host UI |
| playing sound before the user has touched the app | `autoplay` is delegated to the iframe on Chromium-based browsers, so a gesture on the Itera page counts for the app. Where the browser still holds playback back, one click inside the app unlocks it | — |
| `target="_blank"` links | open outside the sandbox (`allow-popups-to-escape-sandbox`) | — |

How a guest document comes to exist: the host puts a small bootstrap in the iframe's `srcdoc`; the bootstrap asks the host for the compiled body (`sys:boot`), receives the entry HTML with its static references replaced by markers plus the referenced files as `Blob` handles, creates `object URL`s **in its own window**, substitutes the markers and writes the body into the same document. The host never hands a URL to a guest, because a URL made by the host would not be readable here.

A document that an app nests in a frame (`<iframe src>`, `<embed src>`, `<object data>` pointing to an HTML file in the VFS) is one more document with one more opaque origin, so the same thing happens one level down: a URL made by the app's document would not be readable there. The compiled body of the app therefore carries a separate bundle for each nested document; the frame receives the same bootstrap, which asks **its parent document** — not the host — for its bundle and creates its own object URLs. The host talks to one window per process (the app's); a nested document never talks to the host, which is why it has no `MetaOS`.

Which references are "static": the compiler resolves what it can see in the files it reads — HTML attributes, CSS, and ES modules (import specifiers and `new URL('…', import.meta.url)`), each relative to the file that contains it. Module specifiers are not replaced by URLs: they are rewritten to synthetic bare specifiers (`@vfs/<VFS path>`), and one import map per document, placed before the first module, binds them to the object URLs. A module body therefore never contains the URL of another module, which is why circular imports work and why the order in which URLs are created does not matter. The entry document also receives its own VFS path, which the bridge exposes synchronously as `MetaOS.app`. The full list of resolved forms, and what is not resolved, is in `04_development.md` ("An app made of several files").

### Running guests on the host origin (Itera only)

The globe button next to the sudo lock (top of the Explorer) removes the boundary for a while: every running guest is restarted with `allow-same-origin`, so its document takes the **host's origin**. `localStorage`, `sessionStorage` and `indexedDB` then work as in an ordinary web page — this is for running a web app you are building inside Itera. While it is on, the button is red and a guest *is* the host: it can read and change the host's storage (the VFS, the session history, the LLM keys) and the host page itself, bypassing ACL.

- Only a person switches it, with that button. There is no API, tool or setting for it.
- The state is kept in memory only. Reloading the host always brings guests back to the opaque origin.
- Switching it off restarts every guest in isolation and removes any Service Worker registered under the host's directory (the host uses none). Leaving "Reload the host" checked also discards anything a guest left in the host page (replaced functions, listeners). Changes a guest made to the host's storage are not undone.
- Data a guest stores while it is on lives in the host origin's storage, shared with the host and with every other guest, and is not part of the VFS (not synced, invisible once the boundary is back).
- Distributions decide whether the button exists (`src/config/guest_origin_policy.ts`). Myaku Raku does not have it.

### Contents are immutable; names move; a handed-out handle lives until it is given back or its process ends

The `Blob` handles above are files in the host's OPFS. An OPFS `File` obtained with `getFile()` becomes unreadable the moment the entry it came from is overwritten, deleted or replaced (Chromium `NotReadableError`, Firefox `AbortError`; a `fetch` of an object URL made from it fails with `TypeError`). Wrapping it in a new `Blob` does not help; only bytes already expanded with `arrayBuffer()` survive. So the VFS never overwrites an entry:

- Every write goes to a **new key**, `<nodeId>@<version>` (the version the VFS already increments on each write). The node's `contentRef` is switched to the new key after the content is on disk.
- The old key is deleted only if no process holds a handle to it. The host records the holder whenever it hands a `Blob` to a guest — the assets of `sys:boot` and the answer to `MetaOS.fs.resolveUrl` (`fs:read_blob`) — as the guest's pid. When that process is killed, its holds are released and keys that no node references any more are removed. Holds are counted per hand-out, and a URL from `resolveUrl` can be given back earlier: `URL.revokeObjectURL(url)` releases that one hand-out (the bridge wraps the call and tells the host). The assets of `sys:boot` are held until the process ends.
- The host's own reads follow the same rule. A read that expands the content (`MetaOS.fs.read` in any encoding, the AI's `read`) holds the key for as long as it is reading and lets go when it is done, so a write that lands in the middle cannot pull the old version away from it: the read returns the version it started with.
- Keys left behind by a crash (a reload before the kill) are removed by `fsck` at the next start: a key whose node has moved on to a newer version is stale and is deleted, not rescued into `.lost+found`.

For an app this means: an image, font or model that a document references lazily keeps working even if another app (or the AI) overwrites that file while the document is open. The document sees the version it was started with; a fresh `spawn` sees the new one. `copy_file` and `rename` are unaffected (a copy is a new node, a rename does not touch the content).

## The MetaOS Bridge Protocol

The **Guest** environment (where apps run) is isolated from the **Host** (where the AI and File System live). To interact with the system, apps use the `window.MetaOS` asynchronous API.

### Core API Namespaces

*   **The app itself (`MetaOS.app`)** — synchronous properties, no IPC:
    *   `.path`: VFS path of the entry HTML of this process. `.dir`: its folder (`''` at the VFS root). `.pid`: the process id.
    *   `.resolve(rel)`: Relative path → VFS path, from the app's folder (a leading `/` is the VFS root; it never climbs above the root). Same rule as the compiler's static references, so `MetaOS.fs.read(MetaOS.app.resolve('assets/items.json'))` and a static `<img src="assets/a.png">` look in the same folder.

*   **File System (`MetaOS.fs`)**:
    *   `.read(path)`: Reads a file.
    *   `.write(path, content, opts)`: Writes a file. To overwrite an existing file, you MUST pass `{ overwrite: true }` in `opts`. `opts.ifVersion` (optional) makes the write conditional: the host compares it with the file's current `version` inside the write lock and refuses with an error whose `code` is `'ESTALE'` — nothing is written — when they differ (`ifVersion: 0` = "must not exist yet"). Without `ifVersion` the last writer wins, as before.
    *   `.read(path, { withVersion: true })`: Returns `{ content, version }` (text only). The version is taken before the content is read, so a stale content is never paired with a newer version.
    *   `.update(path, updater, opts)`: Read-modify-write guarded by versions. Reads with the version, calls `updater(content, version)` (return the new text, or `null` to leave the file untouched), writes with `ifVersion`, and on `ESTALE` reads again and re-applies `updater` (up to `opts.maxAttempts`, default 8). Returns `{ message, version, attempts }`. Use this instead of a `read` + `write` pair whenever anything else (the AI, another app, a sync provider) may write the same file; a plain pair silently loses one of two concurrent edits. The AI's `edit` / `write append` tools go through the same mechanism.
    *   `.list(path, opts)`: Lists files and directories. (Returns `string[]` or an array of objects if `opts.detail=true`). Options: `recursive`, `detail`, `ignoreHidden`, and four filters applied by the host (each means the same with or without `recursive` / `detail`): `name` (a pattern or an array of patterns for the file name; only `*` is special, case-insensitive; only matching **files** are returned, folders are still walked), `exclude` (VFS paths whose subtrees — the path itself and everything under it — are not walked; a missing path is fine), `orderBy` (`'path'`, the default order, or `'updatedAt'`, newest first with ties in path order), `limit` (a positive integer: the first n after sorting). A wrong type, an empty string or array, another `orderBy`, or a `limit` that is not a positive integer throws `EINVAL`. Example: `list('data', { recursive: true, ignoreHidden: true, name: '*.md', exclude: ['data/apps/loom'], orderBy: 'updatedAt', limit: 6 })`.
    *   `.stat(path)`: Returns file metadata as a plain object `{ id, path, name, kind, size, createdAt, updatedAt, mimeType, version, hash, flags, acl }`. *Note: Itera OS does NOT use Node.js `fs.Stats` objects. Check `kind === 'directory'` instead of calling `isDirectory()`.*
    *   `.getUsage()`: Returns `{ used, max, reserved, nodes }` for this device's VFS. `used` / `max` / `reserved` are bytes; the user and guest apps can write up to `max - reserved`. `nodes: { used, warn, max }` counts files and folders — stubs, the trash and `system/` included. An operation that creates nodes (a new file or folder, a stub, a copy, and the missing parent folders of each) fails with `ENOSPC` when `nodes.used` plus the nodes it would create exceeds `nodes.max`; the message gives the numbers, and a copy is refused before anything is created. Overwriting or appending to an existing file, renaming, moving, deleting and restoring from the trash are never refused, so an environment that is already over the line still starts and can be cleaned up. The OS's own writes (logs, settings, the distribution files) are not limited. `warn` is where the host starts to show the count. The limits come from `preferences.vfsNodeLimits` (see `05_customization.md`). Ratios and levels are yours to compute.
    *   `.getSyncState(path)`: Returns a lightweight, flat dictionary of file versions and hashes (`{ "path/to/file": { hash, version, updatedAt } }`) optimized for fast directory tree synchronization.
    *   `.resolveUrl(path)`: Resolves a VFS path to an object URL usable in `img.src` or CSS (for a file next to the app: `MetaOS.fs.resolveUrl(MetaOS.app.resolve('img/a.png'))`). The URL is created inside the app's own window (the host hands over the file as a Blob handle, no bytes are copied), so it is valid only in that document and is released with it. The host keeps the version of the file the URL points to on disk for as long as the URL lives, even after the file is deleted or rewritten — so in a long-running app or daemon, call `URL.revokeObjectURL(url)` once nothing reads from the URL any more (after an image has loaded, after a player has moved on). Do not revoke while something is still reading from it: if the file is rewritten afterwards, that reader loses its source.
    *   `.createStub(path, meta)`: Creates a metadata-only entry (placeholder) in the VFS without uploading actual content. Useful for Cloud Sync providers.
    *   `.registerSyncProvider(path, { onMutate, onFetchContent, onMove? })`: Declares that the current app is a Sync Provider. `onFetchContent(path)` is called to download real content for stubs. `onMutate(mutations)` receives array of VfsMutation (`ATTACH`, `DETACH`, `MUTATE`) avoiding echo-loops automatically. `onMove(oldPath, newPath)` (optional) moves the remote record for a rename inside the same provider: the host calls it **before** moving the local node, and only skips fetching stubs when it returns `true` (`false` / an exception means nothing was changed, and the host falls back to fetching). The capability is derived from the presence of the function (the bridge reports `capabilities.move`; see `listMounts()`).
    *   A stub is fetched **before its path changes**: `rename` / `copy` / `delete` (to trash) / `restore` first download every stub under the source, because a provider knows contents only by path and a moved stub could never be fetched again. If one cannot be fetched, the operation fails with `ESTUB` and nothing is changed. The only exception is a `rename` inside one provider that offers `onMove` (not into `trash/`, not the provider's own rename). `append` also fetches a stub first (appending depends on the existing contents); `write` does not (it replaces them). `delete(path, { permanent: true })` never fetches.
    *   A file whose contents are missing on this device is a stub, whatever the index said: when the stored data of a file is gone (the index still pointed at it), the host marks the file as a stub — when something reads it, or before it is renamed, moved, copied or trashed — and the normal stub path fetches it again from its provider. Nothing is checked at boot; once one such file is found, the host looks at the remaining files in the background and marks those whose data is gone. Size, hash, dates and `version` are kept. Where nothing can fetch it, reading fails with `ESTUB` and the message says why (no sync provider covers the path / the provider is not running / the provider did not return the contents); writing the file again makes it an ordinary file. `fsck` does the same (it no longer creates empty files). The host keeps no list of reads that failed: right after boot, before a sync provider has registered, such a read simply fails, and the host's own config, registry and association layers are read again when a provider registers over them (a guest that reads once at start can do the same on the `vfs_mutation` whose `changedProperties` contains `isMountPoint`). A file that could not be read is not treated as absent by a writer either: `updateRegistry` and `updateConfig` read the layer file they are about to rewrite, apply the change to what they read, and fail without writing anything when that file exists but cannot be read (a missing file is created, and one that is not valid JSON is rebuilt, as before).
    *   `.unregisterSyncProvider(path)`: Removes the sync provider registration.

*   **System & IPC (`MetaOS.system`)**:
    *   `.spawn(path, opts)`: Starts a process. \`opts: { pid, type, show, forceReload, args }\`. (\`show=true\` brings the app to the foreground, set \`forceReload=true\` to ignore cache. The OS automatically resolves the correct PID if omitted.)
    *   `.kill(pid)`: Terminates a process.
    
*   **Host UI (`MetaOS.host`)**:
    *   `.openEditor(path)`: Opens the Host's code editor fallback.
    *   `.notify(message, title)`: Sends a system toast notification.

*   **Chat (`MetaOS.chat`)** — the primitive operations on the conversation. None of them needs the LLM to be responsive, so a daemon can use them to recover a stuck session (e.g. a `/reset` received over Telegram):
    *   `.append(role, content, opts)`: Puts one turn in the history. `role` is `'user'` or `'system'`; `content` is a string or an array of `{text}` / `{media:{path}}` parts; `opts: { wake=false, visible=true, eventType, attachments }`. Returns `{ id }`.
    *   `.wake()`: Asks the engine to evaluate the history (idle if nothing is unread). `.stop()`: aborts generation.
    *   `.reset({ summary, restoreTools=true })`: Clears the conversation (the current one is archived to the session history). It does not wake the AI; the next message does, and the AI reads `summary` then. Returns `{ archived, sessionId }`.
    *   `.status()`: Engine state (`running`; `busy` = generating or waiting for the results of its tools; `outstandingTools`; `scheduled` = an evaluation of the history is pending — the short wait before the engine wakes, during which `running` and `busy` are false. Nothing is in progress only when `busy` and `scheduled` are both false), turn count, current session and `context` — the prompt size of the last reply in this conversation (read from the history, `null` until the first reply), with `limit` (the selected model's context size, `null` when the model list does not state it) and `recent` (the last replies, newest first).
    *   `.sessions()` / `.switchSession(id)` / `.saveSession(id)` / `.loadSession(path)`: the session history.

*   **AI Interaction (`MetaOS.ai`)** — thin wrappers over `MetaOS.chat`:
    *   `.ask(text, opts)`: Sends a chat message as the user and wakes the AI (`opts.silent=true` only places it).
    *   `.task(instruction, context, opts)`: Triggers the AI to perform a background task.
    *   `.log(message, type, opts)`: Appends an event to the AI's history (e.g., to inform the AI that a user clicked a button). Pass `opts.trigger_llm=true` to wake the AI (debounced 1.5s).

*   **Engines owned by an app (`MetaOS.engine`)** — an app can have the host create an engine of its own: a separate conversation with the same system tools and permissions as the OS chat's AI, and no boot protocol. Only the process that created it can address it; it is gone when that process disposes it or ends, or when the OS reloads. See `04_development.md` §7.
    *   `.create({ config, from, toolsets })`: Returns a handle `e`. `config` overrides `llm` and `preferences` (`maxContinuousTools`, `agentName`, `username`, `language`) for this engine only; `from` continues a saved conversation; `toolsets` gives it the tools of the named processes (pids) — of the app and daemon tools, it sees only those and the ones of processes serving it.
    *   `e.append` / `e.wake` / `e.stop` / `e.reset` / `e.status`: the verbs of `MetaOS.chat`, addressed to this engine.
    *   `e.on(event, cb)`: `turn_start`, `stream_chunk`, `turn_end`, `loop_stop`, `turn_placed`, `reset`, `disposed` — delivered to the owner only.
    *   `e.turns()` / `e.save(dir)` / `e.dispose()`, and `MetaOS.engine.list()`.

*   **Network & Hardware (`MetaOS.net`, `MetaOS.device`)**:
    *   `.fetch(url, opts)`: Fetches external APIs (can bypass CORS via proxy).
    *   `.takePhoto(opts)`: Opens the native camera interface.
    *   `.recordAudio(opts)`: Opens the native recorder; returns the recording as a Data URL (WebM or Ogg depending on the browser — the type is in the URL).
    *   `.openStream({ video, audio })`: A live camera / microphone stream. The host captures it (a guest cannot, see "The Guest Origin") and hands it to the app over a local `RTCPeerConnection`. Returns a handle `{ stream, tracks, close(), grabFrame(), onended }`. While a stream is open, the host shows which process is using the camera or the microphone, with a Stop button.
    *   `.listDevices()`: The cameras and microphones the browser knows (`{ kind, label, deviceId, groupId }`).

*   **Vendor libraries (`MetaOS.vendor`)**: Large third-party libraries (pdf.js, MathJax, Monaco) ship with the host under its `vendor/` directory, not in the VFS, and are fetched only when used. A guest never guesses the host URL (no `window.top.location`); it asks:
    *   `.resolve(name)`: Returns `{ name, version, url, entry, worker, dirs }` with absolute URLs (`url` is the library directory; `entry` the main module; `worker` the Web Worker if any). Throws when the name is not in this build, listing what is available.
    *   `.list()`: Names available in this build. The catalog is `vendor/manifest.json`, written at build time by `scripts/copy_vendor.js`.
    *   The catalog is not only for libraries: a **distribution** (a build of Itera for a demo or a product) can ship its own large assets (a model, a dataset) the same way by listing them in `vendor.extra.json` at the repository root; `copy_vendor.js` copies them under `vendor/<name>/` and adds them to the catalog (see [05_customization.md](05_customization.md)). An app then asks `MetaOS.vendor.resolve('<name>')` instead of guessing the host URL or reading `document.referrer` / `location.ancestorOrigins`.
*   **Dynamic Tools (`MetaOS.tools`)**:
    *   `.register(toolDef)`: Allows a Guest app to expose a custom JavaScript function as a new tool (LPML tag) for the AI to use.

---
**Next Step:** Proceed to [03_design_system.md](03_design_system.md) to learn how to create UI that matches the OS theme.