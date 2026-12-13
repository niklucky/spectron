## Plan work in sprints

Each project has a **Sprints** tab: create a sprint with dates and a goal, start it, and close it when the iteration ends. Each sprint shows who works in it, how many issues are done, the sum of their estimates in working days (`1d 3h 30m`) and which issues still have no estimate, so you can judge whether it fits. Open a sprint to see its burndown chart and its issues as a list. Closing shows how much was finished and can add the unfinished issues to the next sprint; an issue can be in several sprints, so work that was carried over keeps its history.

Open issues that are in no sprint are listed under the running sprint, in a column of their own on a wide screen. Drag issues from there into a sprint, from one sprint to another, or back out. A click on an issue opens it over the page.

![Sprints tab: the running sprint with its people, estimate, burndown chart and issues](next/sprints.png)

## The current sprint on the board

The board has a switch: **All issues** or **Current sprint**. Cards name the sprint an issue is planned in, and an issue created while the board shows the current sprint joins it.

![Board with the All issues / Current sprint switch and sprint names on cards](next/sprint-board.png)

## Add issues to sprints and filter by them

Pick sprints in the issue panel or when creating an issue. The issue filter has **Active sprint**, **No sprint** for work that isn’t planned yet, and every sprint by name.

## Sprints from Jira

Sprints that came with Jira imports are now real sprints: the existing data was converted, and each issue is in every sprint it went through in Jira. In the Jira field mappings, map Jira’s Sprint field to **Sprints** to keep them current on each import. A sprint you start or close in Spectron stays started or closed; its name and dates follow Jira.

## Sprints for agents: API, MCP and CLI

Agents can run sprints themselves: create, edit, start and close them, with carry-over of unfinished issues, and read progress and burndown. In the CLI it is `spectron sprint create | start | view | close`; the MCP server has `create_sprint`, `start_sprint`, `get_sprint` and `close_sprint`. Issues list their sprints, accept `sprints` when created or edited, and filter with `sprint` (`active`, `none`, a name or an id).

## Sprints in webhooks

Every issue in a webhook payload now lists its sprints. Three new events tell receivers what changed: `issue.sprint_changed`, `sprint.started` and `sprint.closed`.

## See which epic an issue belongs to

On the board, the card of a sub-issue now sits on a plate that names its parent: the parent’s type icon, key and title, in the color of its type. In the Sprints tab each line names the parent after the issue’s title, and searching **No sprint** by an epic’s key or title finds its sub-issues. A click on the parent’s name opens it.

![Board cards on plates that name their parent issue](next/parent-plate.png)

## Pick a parent from the project’s epics

The **Parent** field of an issue now lists the likely parents before you type: the project’s epics and any other issues that already have sub-issues, each with its type icon, then the issues that were active last. Typing still searches every issue by key, title or description.

## Smaller improvements

- A day in a typed estimate or time log (`1d 2h 30m`) is now an 8-hour working day, not 24 hours.
