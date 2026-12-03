## Yandex Tracker settings, rebuilt

The Yandex Tracker page now works like the Jira one. Statuses, priorities, users and fields load on their own and show what is already mapped; pick a match from a searchable list, or create a state, priority or field right in the row. The page warns about statuses that would make issues skip on import, lists what went wrong after a sync, and asks before it pushes to your queue. Both the Yandex Tracker and Jira pages have a new **Enabled** switch that pauses the whole integration, keeping the connection, mapping and issue links.

## The issue description stays in sight

In a long issue chat, the description now stays pinned under the header as two lines once you scroll past it. Click it to read the whole description without losing your place in the conversation.

## Sentry errors arrive as issues

Connect Sentry in Project settings → Integrations, and every new Sentry issue becomes a Spectron issue with the error, where it happened and a link back. Resolving it in either place resolves it in the other, and an error that comes back in Sentry reopens the issue. A project can connect several Sentry organizations or sets of Sentry projects.

## Open an issue your way: sidebar, modal or full screen

An issue opened over the board or the Gantt chart now has two buttons in its header: one turns the side panel into a floating window and back, the other maximizes it to almost the whole screen. Drag the window by its header, resize it from any side or corner, and drag the left edge of the side panel or of the issue details to make them wider. Spectron remembers what you chose.

## A new form for creating and editing issues

Editing an issue is now one clean page: the title, the description, and every property (status, assignee, type, priority, parent, tags, estimate, dates and your custom fields) in a quiet list beside it. A new issue has a **Chat | Form** switch: Chat is the one-message way you know, Form adds a title, a description, assignee, type and priority, with **All fields** for the rest. If you leave with unsaved changes or a draft you started, in either view, Spectron asks before it throws them away.

## Smaller improvements

- The message box for a new issue grows as you type, up to the height of the window, instead of scrolling after four lines.
- The issue board now scrolls vertically as one view, with column headings staying visible.
- Field mapping, import schedule and export settings for Jira and Yandex Tracker no longer need an Edit click: change something and Save appears.
- Stopping a Jira full import that is still queued takes effect at once.
- A worklog export whose answer from Jira or Yandex Tracker was lost can be linked from the export log even after its entry was cancelled.
- New issues, files and other records no longer get an ID that starts with a dash. The CLI accepts an older ID that does, for example `spectron file download SP -_x…`; it used to be read as an option. An ID that starts like one of the command's own options goes after `--`.
- People imported from Yandex Tracker are labelled “(Tracker)” instead of “(Jira)”.
