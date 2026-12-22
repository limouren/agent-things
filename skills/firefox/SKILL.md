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

On Linux, the skill uses a native `firefox` first, then the Flatpak `org.mozilla.firefox`. If `DISPLAY` and `WAYLAND_DISPLAY` are both unset, the interactive Firefox starts headless, and `pick` fails.

### Open pages and manage tabs

```bash
{baseDir}/firefox open https://example.com         # Use the selected tab
{baseDir}/firefox open https://example.com --new   # Open and select a new tab
{baseDir}/firefox tabs                             # List the tabs; * marks the selected tab
{baseDir}/firefox tabs select t2                   # Use this tab for later commands
{baseDir}/firefox tabs close t2
```

URLs must be complete. `javascript:` URLs are not allowed.

Commands use the selected tab. A tab keeps its ID until it closes. To use a different tab for one command, add `--tab ID` to `open`, `read`, `snapshot`, `pick`, `screenshot`, `viewport` or `cookies`.

If the selected tab closes and one tab remains, commands use that tab. If several tabs remain, select one first; `open` uses a new tab instead.

### Read the current page

```bash
{baseDir}/firefox read
```

Prints the page as Markdown, in its current state. The page does not reload.

### List elements and get references

```bash
{baseDir}/firefox snapshot                       # Up to 200 visible elements
{baseDir}/firefox snapshot --selector '#login'   # One element and its content
{baseDir}/firefox snapshot --limit 500
```

Each line shows a reference, a role, a name and the state:

```
e2 textbox "Email" type="email" value="a@example.com" required
e3 textbox "Password" type="password" filled
e8 file "Add photo" hidden
e13 iframe "Details"
  e14 button "Inside frame"
```

- "Visible" includes elements that you must scroll to. The last line tells you if the list was truncated.
- `clickable` marks an element that has no role but appears to respond to clicks. `label` marks a label to click when its control is hidden or is a file control.
- File controls are listed even if they are hidden.
- `filled` replaces the value of password fields, and of fields that appear to hold passwords, one-time codes or card numbers.

A reference stays the same while its element stays on the page. It belongs to one tab. After the page navigates or replaces the element, commands reject the reference. Take a new snapshot then.

Snapshots include open shadow DOM and frames. They do not include closed shadow DOM or content with `aria-hidden="true"`. A frame that does not answer is marked `unavailable`. `--selector` searches only the main document, not frames.

### Evaluate JavaScript

```bash
{baseDir}/firefox-eval.js 'document.title'
{baseDir}/firefox-eval.js 'document.querySelectorAll("a").length'
```

Code runs in an async function in the selected tab.

### Screenshot

```bash
{baseDir}/firefox screenshot                        # Visible part of the selected tab
{baseDir}/firefox screenshot --full-page            # Whole page
{baseDir}/firefox screenshot --ref e14              # One element from snapshot or pick
{baseDir}/firefox screenshot --selector '#main'     # First element that matches
{baseDir}/firefox screenshot --path shot.png        # Save to a specific file
```

Prints the path to the PNG. Without `--path`, the file goes to the temporary directory. `--selector` fails if no element matches. Use only one of `--ref`, `--selector` and `--full-page`.

### Viewport

```bash
{baseDir}/firefox viewport --width 390 --height 844 --dpr 3   # Phone-sized layout
{baseDir}/firefox viewport --reset                            # Restore the window size
```

Sets the layout size in CSS pixels and, optionally, the device pixel ratio of the tab. The page lays out again, and media queries respond to the new size. Screenshots are the viewport size multiplied by the device pixel ratio.

The setting stays on the tab until you reset it. Tabs that you open later use the normal window size. Run `--reset` when you finish, because the user shares this browser.

### Cookies

```bash
{baseDir}/firefox cookies                 # Values are redacted
{baseDir}/firefox cookies --show-values   # Values can be credentials
```

### Ask the user to pick elements

```bash
{baseDir}/firefox pick 'Click the close button'
{baseDir}/firefox pick 'Click the close button' --timeout 60   # Default: 300 seconds
```

Shows the tab and prints a reference, the HTML and the parents of each element that the user picks. The user can click one element, Cmd/Ctrl+click several elements, press Enter to finish, or press Escape to cancel.

Other commands for this Firefox wait until the pick ends. It also ends if the time runs out, the page navigates or you stop the command. The user can pick inside open shadow DOM, but not inside frames.

### Upload a File

```bash
{baseDir}/firefox-upload.js /path/to/file
```

## Headless Content Extraction

```bash
{baseDir}/firefox read https://example.com
```

`firefox read URL` automatically manages a dedicated headless Firefox. Requests share one Firefox process but use isolated browser contexts. Up to four requests run concurrently by default. Firefox closes and removes its private profile after 60 seconds without active work.

Configuration:

- `FIREFOX_CONTENT_CONCURRENCY`: maximum concurrent pages; default `4`
- `FIREFOX_CONTENT_IDLE_MS`: idle shutdown delay; default `60000`
- `FIREFOX_CONTENT_TIMEOUT_MS`: extraction timeout; default `60000`

The visible and headless Firefox sessions are independent, so content extraction cannot affect interactive browsing.
