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
{baseDir}/firefox start --download-dir ./files   # Save downloads in this directory
{baseDir}/firefox status                 # Show the profile, display mode and process
{baseDir}/firefox stop                   # Stop Firefox and delete the private profile copy
```

Firefox stays running and processes browser operations in order. Commands report an error if it has not been started. `start` fails if Firefox is already running with a different profile or download directory. Use the running session, or stop it first.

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

Commands use the selected tab. A tab keeps its ID until it closes. To use a different tab for one command, add `--tab ID` to it. The commands `status`, `tabs`, `read URL`, `network get`, `dialog status` and `downloads` do not take this option.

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

### Interact with elements

```bash
{baseDir}/firefox click e14
{baseDir}/firefox hover e14
{baseDir}/firefox fill e2 'a@example.com'          # Replace the value of a field
{baseDir}/firefox fill e5 'Team'                   # Select an option by its label or value
{baseDir}/firefox type e2 ' more'                  # Type at the insertion point; keep the value
{baseDir}/firefox key Enter                        # Send a key to the focused element
{baseDir}/firefox key Control+a e2                 # Focus an element, then send a key
{baseDir}/firefox drag e20 e21
{baseDir}/firefox upload e8 ./photo.png            # Select a file in a control with the role "file"
{baseDir}/firefox click 'css=#login button'        # Use a CSS selector instead of a reference
```

Identify an element with a reference from `snapshot` or `pick`, or with `css=SELECTOR`. A selector searches only the main document and must match exactly one element.

- `click`, `hover` and `drag` scroll to the element. They fail if a different element covers it.
- `fill` sets date, time, color and range controls in the HTML value format, for example `2024-02-29`. To change a checkbox or radio button, use `click`.
- In `type`, a line break presses Enter, which can submit a form. In `fill`, it adds a line.
- `key` accepts the modifiers `Alt`, `Control`, `Meta` and `Shift`. Key names are case-sensitive, for example `Enter`, `Escape`, `Tab`, `Space`, `ArrowDown` and `F5`.
- If the text starts with a dash, put `--` before the target: `fill -- e2 '-5 dB'`.
- Output and errors do not show the text of `fill` and `type`.
- `drag` needs both elements in the same frame and in the window at the same time.

If the page does not have the focus, an action shows its tab first. `fill`, `type` and `key` fail if the focus stays outside the page, for example because the user clicked the address bar. Ask the user to click in the page, or open the URL with `--new`.

### Answer dialogs

```bash
{baseDir}/firefox dialog                    # List the open dialogs of all tabs
{baseDir}/firefox dialog accept
{baseDir}/firefox dialog accept 'New name'  # Answer a prompt
{baseDir}/firefox dialog dismiss            # Cancel
```

If an action or `open` causes a dialog, the command ends and shows the message. Answer the dialog before you continue in that tab. Until then, actions, `open`, `wait`, `viewport`, `pick` and screenshots of one element fail.

- A page can open a dialog after the command ended. If a command reports a dialog, answer it and run the command again.
- If the answer causes another dialog, the command shows it.
- Without a text, `accept` keeps the default value of a prompt. If the text starts with a dash, put `--` before it.
- A dialog of type `beforeunload` asks whether to leave the page. `accept` leaves, `dismiss` stays.
- For a dialog in a tab that is not selected, add `--tab ID`.

### Wait for a change

```bash
{baseDir}/firefox wait --text 'Changes saved'
{baseDir}/firefox wait --selector '.results li'
{baseDir}/firefox wait --selector '.spinner' --gone
{baseDir}/firefox wait --url '/dashboard' --timeout 60   # Default: 30 seconds
```

Use one of `--text`, `--selector` and `--url`. The command fails if the time runs out or the page opens a dialog. Other commands for this Firefox wait until it ends, except `dialog` and `downloads`.

- `--text` finds visible text in the page and its frames. It ignores letter case, and does not search the values of fields.
- `--selector` needs at least one visible element that matches in the main document.
- `--url` needs a URL that contains the text.
- `--gone` waits until the text or element is not visible.

### Download files

```bash
{baseDir}/firefox click e14                       # Start a download, for example with a link
{baseDir}/firefox downloads wait                  # Wait for the end and print the path
{baseDir}/firefox downloads wait --timeout 300    # Default: 60 seconds
{baseDir}/firefox downloads                       # List downloads and their state
{baseDir}/firefox downloads clear                 # Clear the list; keep the files
```

`downloads wait` waits until at least one download started and all downloads ended. It lists each download only once, with the state `complete` or `failed`. If a download in this list failed, the command still prints the list, but its exit code is 1. Firefox reports a canceled download as `failed`.

- Without `--download-dir`, Firefox uses the download settings of the profile. To use a different directory, stop Firefox and start it again with this option. `start` rejects a directory inside the private profiles, because Firefox sessions delete these.
- Firefox can change the name of a file if the name is already in use. Use the path from the output.
- If `open` starts a download, the tab keeps its page.
- The list contains the downloads of all tabs since the start of the session. Firefox does not report how much of a file it received.
- `downloads clear` keeps downloads that are in progress in the list.

### Find console errors and failed requests

```bash
{baseDir}/firefox console                        # Console messages and page errors
{baseDir}/firefox console --level error          # Only errors; warn also includes errors
{baseDir}/firefox console clear
{baseDir}/firefox network                        # Requests with their IDs
{baseDir}/firefox network --failed               # No complete response, for example a refused connection
{baseDir}/firefox network --status 4xx           # HTTP errors; or one status, for example 404
{baseDir}/firefox network --method POST --url /api/
{baseDir}/firefox network get r12                # Selected response headers, redirect and timings
{baseDir}/firefox network clear
```

Firefox records these events for each tab from the moment that the tab opens. They stay after navigation, and are deleted when the tab closes. To see only the effect of one action, clear the list before the action.

- Lists show the newest 50 entries. To list more, use `--limit`. Firefox keeps the newest 500 messages and 1,000 requests of each tab.
- An HTTP error is a finished request. `--failed` does not list it.
- Times are in UTC.
- Bodies, cookies and most headers are not recorded. Of a `data:` URL, only the media type is recorded. User names, passwords and parameters that appear to hold secrets are removed from URLs. Other text that the page logs is shown, and can contain secrets.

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

Other commands for this Firefox wait until the pick ends, except `dialog` and `downloads`. It also ends if the time runs out, the page navigates or you stop the command. The user can pick inside open shadow DOM, but not inside frames.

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
