---
name: firefox
description: Firefox browser automation via WebDriver BiDi. Use when you need to interact with web pages using Firefox, test frontends, or when user interaction with a visible browser is required.
---

# Firefox Browser Tools

Interactive commands share one visible Firefox session. Content extraction uses a separate, automatically managed headless Firefox session.

## Setup

Run once before first use:

```bash
cd {baseDir}
npm install
```

## Interactive Firefox

```bash
{baseDir}/firefox start                  # Copy the default Firefox profile
{baseDir}/firefox start --profile Work   # Copy a named profile
{baseDir}/firefox start --no-profile     # Start with a clean profile
{baseDir}/firefox status                 # Show the profile, display mode and process
{baseDir}/firefox stop                   # Stop Firefox and delete the private profile copy
```

Firefox stays running and processes browser operations in order. Commands report an error if it has not been started. `start` fails if Firefox is already running with a different profile. Use the running session, or stop it first.

On Linux, the skill uses a native `firefox` first, then the Flatpak `org.mozilla.firefox`. If `DISPLAY` and `WAYLAND_DISPLAY` are both unset, the interactive Firefox starts headless, and `firefox-pick.js` cannot be used.

### Navigate

```bash
{baseDir}/firefox-nav.js https://example.com
{baseDir}/firefox-nav.js https://example.com --new
```

### Evaluate JavaScript

```bash
{baseDir}/firefox-eval.js 'document.title'
{baseDir}/firefox-eval.js 'document.querySelectorAll("a").length'
```

Code runs in an async function in the active tab.

### Screenshot

```bash
{baseDir}/firefox-screenshot.js                        # Visible part of the active tab
{baseDir}/firefox-screenshot.js --full-page            # Whole page
{baseDir}/firefox-screenshot.js --selector '#main'     # One element
{baseDir}/firefox-screenshot.js --path shot.png        # Save to a specific file
```

Prints the path to the PNG. Without `--path`, the file goes to the temporary directory. `--selector` fails if no element matches. `--selector` and `--full-page` cannot be used together.

### Viewport

```bash
{baseDir}/firefox-viewport.js --width 390 --height 844 --dpr 3   # Phone-sized layout
{baseDir}/firefox-viewport.js --reset                            # Restore the window size
```

Sets the layout size in CSS pixels and, optionally, the device pixel ratio of the active tab. The page lays out again, and media queries respond to the new size. Screenshots are the viewport size multiplied by the device pixel ratio.

The setting stays on the active tab until you reset it. Tabs that you open later use the normal window size. Run `--reset` when you finish, because the user shares this browser.

### Cookies

```bash
{baseDir}/firefox-cookies.js
```

### Pick Elements

```bash
{baseDir}/firefox-pick.js 'Click the close button'
```

The user can click one element, Cmd/Ctrl+click several elements, press Enter to finish, or press Escape to cancel.

### Upload a File

```bash
{baseDir}/firefox-upload.js /path/to/file
```

## Headless Content Extraction

```bash
{baseDir}/firefox-content.js https://example.com
```

`firefox-content.js` automatically manages a dedicated headless Firefox. Requests share one Firefox process but use isolated browser contexts. Up to four requests run concurrently by default. Firefox closes and removes its private profile after 60 seconds without active work.

Configuration:

- `FIREFOX_CONTENT_CONCURRENCY`: maximum concurrent pages; default `4`
- `FIREFOX_CONTENT_IDLE_MS`: idle shutdown delay; default `60000`
- `FIREFOX_CONTENT_TIMEOUT_MS`: extraction timeout; default `60000`

The visible and headless Firefox sessions are independent, so content extraction cannot affect interactive browsing.
