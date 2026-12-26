# 05. Customization & System Configuration

Itera OS v2 uses a decentralized configuration model. Instead of a single massive file, settings are split into specific registries within the `system/` directory.

You can modify these files directly via the code editor, or have the AI agent do it for you using natural language.

## 1. System Settings (`system/config/`)

This directory holds the dynamic configuration of your OS environment.

*   **`preferences.json`**: Holds your identity, language and agent behavior settings.
    ```json
    {
      "username": "User",
      "agentName": "Itera",
      "language": "English",
      "autoUpdateSystemFiles": true,
      "maxContinuousTools": 50
    }
    ```
    `maxContinuousTools` caps how many tool executions the agent may chain without your input.
    **Set it to `0` to remove the limit entirely.**
    Unreadable values fall back to the default (50) rather than to "no limit".
    Once the limit is reached the agent stops and stays stopped: raising the limit does **not**
    resume it, because that would turn editing a config file into an unintended resume.
    Say something to the agent to let it continue.

    `vfsNodeLimits` (not in the file by default) sets how many files and folders the VFS may hold:
    `{ "warn": 100000, "max": 200000 }` are the defaults. Every node counts — stubs of synced folders,
    the trash and `system/` included. From `warn` on, the storage indicator at the top shows the count
    (with one notification when it is crossed); creating anything that would go beyond `max` fails with
    `ENOSPC`, while reading, overwriting, moving, deleting and restoring keep working. A field that is
    not a positive whole number falls back to its default, and `warn` is lowered to `max` when it is
    larger. Change it here or with `MetaOS.system.updateConfig('preferences', { vfsNodeLimits: { max: 300000 } })`;
    it applies from the next operation. Large numbers make the OS slower to start and heavier on memory.
*   **`llm.json`**: Configures the active AI provider and model.
    ```json
    {
      "model": "anthropic/claude-sonnet-5-6"
    }
    ```
    Sampling parameters (`temperature`, `top_p`, `top_k`) go to Anthropic only when they are written here; none is
    added by default. Recent models reject them (Claude Opus 5.6 and Sonnet 5.6 can answer 400), and they are never
    sent to Gemini, so leave them out unless a model needs one.
    A Gemini model called with your own API key goes through Google's Interactions API (`/v1beta/interactions`).
    Each reply is stored by Google (`store=true`; see Google's data retention rules), and the next turn sends only
    the new messages with `previous_interaction_id`, so the model keeps its own reasoning across turns. Whenever the
    history no longer continues the last reply (the conversation was compressed, cleared or edited, or the model
    changed, or the page was reloaded), the whole history is sent again. Input tokens are counted the same way in
    both cases: the carried-over history is billed as input. To call `streamGenerateContent` instead (the whole
    history is sent every turn; `previous_interaction_id` is not used), set `"geminiApi": "generateContent"`.
    Through the Itera Cloud relay, Gemini is always called with `streamGenerateContent`.

    In the OS chat, Gemini models (either API, with your own key or through the relay) are called with
    the stop sequence `"\n<yield"` — a line that starts with the yield tag — and the tag is put back after the model
    stops. This is a stopgap for models that keep writing after `<yield />` (Gemini 4 Hydrogen). Side effect: with
    Gemini the agent cannot write content that has a line starting with `<yield` (LPML examples, prompts); the
    output is cut at that line, and the cut tool is not executed because it was never closed (the agent gets an
    error for it). `MetaOS.llm.generate` is not affected.
*   **`appearance.json`**: Controls the visual layout, the active theme path and the interface language (`locale`, e.g. `"ja"`).
    The interface language is separate from `preferences.language`, which is the language the AI answers in.
*   **`network.json`**: Configures the CORS proxy URL.

### Interface Language (`system/locales/`)

The OS menus, dialogs and notifications follow `appearance.locale`. Pick it in **Settings → Interface Language**.

*   English is built into the host, so the OS works even with no language files at all.
*   Other languages are JSON files named after the language: `system/locales/ja.json`, `zh-Hans.json`, ...
    Shipped: `ja`, `zh-Hans`, `zh-Hant`, `ko`, `es`, `fr`, `de`.
*   Files are layered: `system/locales/<lang>.json`, then the user locale directory on top. Which directory that is comes from `paths.json` (`user.locales`; `user/locales/` in this distribution — create it if it does not exist).
    A key missing from both falls back to English. A more specific tag wins over a general one (`ja-JP.json` over `ja.json`).
*   Edits apply immediately, without a reload.
*   To change a few words, do not edit `system/locales` (OS updates overwrite it). Put only the keys you want to change in `user/locales/<lang>.json`:

```json
{
  "meta": { "name": "日本語", "englishName": "Japanese" },
  "messages": {
    "explorer.menu.addToContext": "AI に渡す"
  }
}
```

Translations are plain text (HTML is not interpreted). `{name}` marks a value filled in by the OS; keep it as is.
Plural forms use the keys of `Intl.PluralRules` (`{ "one": "...", "other": "..." }`).
The AI-facing text (tool results, error details, event logs) stays in English on purpose.

### Where the guest space lives (`paths.json`)

The host only regulates two places: `system/` (the OS itself) and `trash/`. Everything else — where the agent keeps its
memory, where your files are, where a second configuration layer sits, where chat sessions are saved — is **declared, not assumed**,
in `system/config/paths.json`. The host never hard-codes names such as `memory/` or `data/`; a test
(`src/config/guestPathLiterals.test.ts`) fails the build if a hard-coded name sneaks back in.

```json
{
  "agent": {
    "home": "memory",
    "init": "memory/init.md",
    "scratch": null
  },
  "user": {
    "home": "data",
    "config": null,
    "registry": null,
    "locales": "user/locales",
    "appRegistry": null,
    "sessions": "data/sessions"
  }
}
```

| Key | Meaning |
| :-- | :-- |
| `agent.home` | The agent's own area. Gets the `agent-only` ACL (see `acl.json`): the agent writes, everyone else reads. |
| `agent.init` | The document the agent reads on its first turn. `null` means there is no boot sequence (it greets and waits). |
| `agent.scratch` | A scratch area where apps and you may also write (`agent-shared` ACL). `null` in this distribution. |
| `user.home` | Your area. Informational for now (shown to the agent). |
| `user.config` / `user.registry` / `user.locales` | A **second layer** on top of `system/config`, `system/registry`, `system/locales`. Only the copy in `system/config/paths.json` decides these (the layer must be known before layers can be read). |
| `user.appRegistry` | A user-level app registry file, for distributions that keep one outside the registry layers. |
| `user.sessions` | Default folder when a chat session is saved to the VFS. |

`null` means "this distribution has no such place" — the OS does not guess. A value inside `system/` or `trash/` is rejected
(logged under `system/logs/system/` and treated as `null`). If the file is missing from both the VFS and the distribution,
the OS still boots: one configuration layer, no agent area, no boot document, and a one-time warning.

### Area permissions (`acl.json`)

On every boot the OS re-applies permissions to whole areas. The list lives in `system/config/acl.json` and is applied
**top to bottom**: close the wide area first, then open the places inside it. Where two entries overlap, the later one
wins. Only files and folders whose permissions differ are rewritten, so a boot that changes nothing writes nothing.

```json
{
  "areas": [
    { "path": "system", "policy": "readonly" },
    { "path": "system/config", "policy": "open" },
    { "path": "system/temp", "policy": "open" },
    { "ref": "agent.home", "policy": "agent-only" },
    { "ref": "agent.scratch", "policy": "agent-shared" }
  ]
}
```

*   `path` is a VFS path; `ref` names a key of `paths.json`, so renaming the agent area in `paths.json` needs no change here.
    A `ref` whose value is `null` is skipped.
*   `policy` is one of four fixed words: `readonly` (everyone reads), `open` (you manage; the agent and apps read/write),
    `agent-only` (the agent owns it; others read), `agent-shared` (the agent owns it; you and apps may also write).
*   `"ensure": true` creates the directory first when it is missing (for places whose parent is closed, such as an agent scratch area
    that apps must be able to write to but cannot create themselves).
*   To stop protecting an area, delete its line. If the file is missing or unreadable, the built-in `system/` rules are applied
    (never "no rules").
*   This is the same as what `sudo` could do by hand; it is a convenience for distributions, not a security boundary against
    someone who can already edit `system/config/`.

## 2. System Registries (`system/registry/`)

The registry tells the OS what apps exist and how to handle them.

### `apps.json` (Launcher Registry)
The list of apps shown in the **Library** (Launcher). If you build a new app, add an entry here.

```json
[
    {
        "id": "tasks",
        "name": "Tasks",
        "icon": "✅",
        "path": "system/apps/tasks.html",
        "description": "Manage daily to-dos"
    }
]
```

The Home screen builds its app list from this same list, so **an app appears on Home as soon as
it is registered** — you never edit `home.html` to add one. Two optional keys control that list:

*   `"home": false` — keep the app off the Home screen (it still shows in the Library).
*   `"home": 1` — pin it to the top of the list; smaller numbers come first.
    Entries without the key keep their registry order and follow the pinned ones.

```json
[
    {
        "id": "tasks",
        "name": "Tasks",
        "icon": "✅",
        "path": "system/apps/tasks.html",
        "description": "Manage daily to-dos",
        "home": 3
    }
]
```

### `associations.json` (File Associations)
Defines which app should automatically open when a user clicks a file in the Explorer.

```json
{
  "extensions": {
    "md": "notes",
    "txt": "notes"
  },
  "mimeTypes": {
    "text/markdown": "notes"
  }
}
```

### `services.json` (Background Daemons)
Defines background services and whether they should start silently when the OS boots. You can toggle these from the Settings app.

```json
[
    {
        "id": "my_crawler_daemon",
        "name": "Crawler Daemon",
        "icon": "🕷️",
        "path": "system/services/crawler.html",
        "description": "Fetches data in the background.",
        "autoStart": true
    }
]
```

### Making a built-in app your own

The built-in apps (Home, Notes, Tasks, Calendar, Loom, Settings, ...) live in `system/apps/`.
That folder is **read-only** (for you and for the AI) and is **overwritten by every OS update**, so the apps keep improving.
To change one, make your own copy and point the registry at it:

1. Copy it into your space, e.g. `system/apps/notes.html` → `apps/notes.html`, and edit the copy.
2. In `system/registry/apps.json`, change only the `path` of that entry to your copy (`"path": "apps/notes.html"`).
   For Home, set `appearance.layout.homePath` in `system/config/appearance.json` instead.
3. Nothing else changes: the app id stays the same, so file associations and links that use the id keep working,
   and the app's data stays where it was (`data/apps/...`).

Your copy no longer receives updates. The latest official version is always in `system/upstream/system/apps/`,
so you (or the AI) can compare and merge by hand. To go back, point `path` at `system/apps/...` again.

## 2b. Shipping large assets with a distribution (`vendor.extra.json`)

Anything placed under `vfs_root/` becomes part of every user's VFS (it is folded into `default_files.ts`), so a large asset an app needs — a demo model, a dataset — must not go there. It belongs with the host build, next to the bundled libraries under `vendor/`, and the app must find it **by name** through `MetaOS.vendor.resolve(name)` — never by reconstructing the host URL from `document.referrer` or `location.ancestorOrigins` (a guest does not know, and must not depend on, where the host is served from; that dependency also breaks once guests run in their own origin).

A distribution adds such assets by committing `vendor.extra.json` at the repository root:

```json
{
  "hiroi-gp-model": {
    "version": "1",
    "src": "assets/hiroi",
    "entry": "gp_features_v1.onnx"
  }
}
```

| Key | Meaning |
| :-- | :-- |
| `version` | Any string; returned to the app as `version` |
| `src` | Directory inside the repository (relative, no `..`). Copied to `public/vendor/<name>/` by `scripts/copy_vendor.js` (which runs before `dev` and `build`) |
| `entry`, `worker` | Optional file names inside `src`; returned as absolute URLs. Hand `worker` to a Worker only via fetch → Blob (see `MetaOS.vendor`) |
| `dirs` | Optional sub-directories inside `src`; returned as absolute URLs ending in `/` |

The script stops — it does not write a catalog that lies — when the file is malformed, when `src` (or a listed `entry` / `worker` / `dirs`) does not exist, or when a name collides with a bundled library (`mathjax`, `monaco`, `pdfjs`, `pdflib`). The base repository (`itera2-dev`) ships no `vendor.extra.json`; each distribution owns its own.

In the app:

```javascript
const v = await MetaOS.vendor.resolve('hiroi-gp-model');   // { url, entry, version, ... }
await MetaOS.net.download(v.entry, 'user/appdata/hiroi/models/gp_features_v1.onnx');
```

## 3. Creating Custom Themes (`system/themes/`)

Themes are JSON files. To create a new theme, create a new JSON file (e.g., `system/themes/hacker_green.json`) and define the color palette using Hex codes.

```json
{
    "meta": {
        "name": "Hacker Green",
        "author": "User"
    },
    "colors": {
        "bg": {
            "app": "#000000",       // Main background
            "panel": "#0a0a0a",     // Sidebars, Headers
            "card": "#111111",      // Input fields
            "hover": "#1a1a1a",     // Hover state background
            "overlay": "#000000"    // Backdrop tint color
        },
        "border": {
            "main": "#333333",      
            "highlight": "#00ff00"  
        },
        "text": {
            "main": "#00ff00",      
            "muted": "#008800",     
            "inverted": "#000000",  
            "system": "#00aa00"     
        },
        "accent": {
            "primary": "#00ff00",   
            "success": "#00ff00",   
            "warning": "#ffff00",   
            "error": "#ff0000"      
        }
    }
}
```

Once saved, open the **Settings** app. Your new theme will appear in the list automatically.

---

## Summary

Itera OS is built on absolute transparency.
Everything from the color of a button to the list of installed apps is just a file that you can read and write.
Explore, experiment, and build your perfect environment.

**End of Manual.**