## Find issues by their integration key in the MCP

Use `externalKey` in `search_issues` to find Spectron issues by the key shown in a connected tracker.
MCP issue responses now return the integration key as `externalKey`, replacing `jiraKey`.

## Import from Yandex Tracker on a schedule

Open **Project settings → Integrations → Yandex Tracker → Sync** to import every minute, every 5 or 15 minutes, hourly, or daily. Automatic imports can pause for outgoing changes and resume where they left off, and **Activity** shows the latest result and any issues awaiting retry.

## Keep original dates when importing from Yandex Tracker

Issues, comments, and attachments keep their original creation dates in Spectron. Run **Import** again to correct the dates on items you already imported.

## Fill issue types from Yandex Tracker

Open **Project settings → Integrations → Yandex Tracker → Field mapping → Issue types** and match Tracker types to your project’s issue types. Save the mapping and the next manual or scheduled import will fill blank types, including on previously imported issues.

## Smaller improvements

- Attachments removed from an issue in Spectron stay removed when you import from Yandex Tracker again.
