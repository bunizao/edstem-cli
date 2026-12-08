# edstem CLI reference

Generated from `edstem commands --json`.

| Command | Description | Arguments | Options | Mutating |
| --- | --- | --- | --- | --- |
| edstem auth | Manage Ed authentication. |  |  | no |
| edstem auth login | Verify an Ed token and save it for later commands. |  | --token-stdin<br>--no-browser<br>--region <region> | no |
| edstem auth logout | Remove the saved Ed token file. |  |  | yes |
| edstem auth status | Verify the configured Ed token. |  |  | no |
| edstem user | Show the current Ed identity and enrolled units. |  |  | no |
| edstem units | List or show enrolled units. |  |  | no |
| edstem units list | List enrolled units. |  | --archived | no |
| edstem units show | Show one enrolled unit. | <unit> |  | no |
| edstem threads | List, search, show, or read Ed threads. |  |  | no |
| edstem threads list | List threads in a unit. | <unit> | -n, --limit <count><br>-s, --sort <order><br>-c, --category <category><br>--subcategory <subcategory><br>-t, --type <type><br>--answered<br>--unanswered<br>--unread<br>--offset <count><br>--since <when> | no |
| edstem threads search | Search threads in a unit by words in the title and body. | <unit> <query...> | -n, --limit <count><br>-s, --sort <order><br>-c, --category <category><br>--subcategory <subcategory><br>-t, --type <type><br>--answered<br>--unanswered<br>--unread<br>--offset <count><br>--since <when> | no |
| edstem threads export | Export a unit's forum and attachments to a local Markdown archive. | <unit> | --dest <directory><br>--no-files<br>--force<br>-n, --limit <count><br>-s, --sort <order><br>-c, --category <category><br>--subcategory <subcategory><br>-t, --type <type><br>--answered<br>--unanswered<br>--unread<br>--offset <count><br>--since <when> | no |
| edstem threads show | Show a thread by ID or unit ID/code plus #number. | <reference> | --include-html | no |
| edstem threads read | Read a thread body as Markdown. | <reference> |  | no |
| edstem threads star | star a thread. | <reference> |  | yes |
| edstem threads unstar | unstar a thread. | <reference> |  | yes |
| edstem threads watch | watch a thread. | <reference> |  | yes |
| edstem threads unwatch | unwatch a thread. | <reference> |  | yes |
| edstem threads upvote | upvote a thread. | <reference> | --comment <id> | yes |
| edstem threads unvote | unvote a thread. | <reference> | --comment <id> | yes |
| edstem threads mark-read | mark-read a thread or every thread in a unit. | <reference> | --all | yes |
| edstem threads mark-unread | mark-unread a thread. | <reference> |  | yes |
| edstem threads send | Post a new thread in a unit. | <unit> | --title <title><br>--body <markdown><br>--body-file <path><br>--type <type><br>-c, --category <category><br>--private<br>--anonymous | yes |
| edstem replies | Post replies to Ed threads. |  |  | no |
| edstem replies send | Post a reply to a thread or to one of its comments. | <reference> | --body <markdown><br>--body-file <path><br>--as <kind><br>--to <commentId><br>--private<br>--anonymous | yes |
| edstem lessons | List, show, read, or mark lessons as read. |  |  | no |
| edstem lessons list | List lessons in a unit. | <unit> | --module <module><br>--type <type><br>--state <state><br>--status <status> | no |
| edstem lessons show | Show one lesson and its slides. | <lesson> | --no-content | no |
| edstem lessons read | Read a lesson and its slides as Markdown. | <lesson> | --outline<br>--from-slide <index><br>--to-slide <index> | no |
| edstem lessons mark-read | Mark matching lessons and slides as read. | <unit> [queries...] | --all<br>--delay <seconds> | yes |
| edstem grades | List your own grades. |  |  | no |
| edstem grades list | List your own final-submission grades in a unit; max is the sum of Ed's slide totals. Read-only. | <unit> [queries...] |  | no |
| edstem slides | Show, read, or submit lesson slides. |  |  | no |
| edstem slides show | Show slide content, questions, responses, or quiz context. | <slide> | --section <section> | no |
| edstem slides read | Read one slide as Markdown. | <slide> |  | no |
| edstem slides submit | Save one answer or submit all saved answers for a slide. | <slide> | --question <question><br>--choice <number><br>--amend | yes |
| edstem files | List or download Ed-hosted lesson and thread files. |  |  | no |
| edstem files list | List Ed-hosted downloadable files in one lesson or thread. | <target> |  | no |
| edstem files get | Download Ed-hosted files from one lesson or thread. | <target> | --dest <directory><br>--slide <slide><br>--force | no |
| edstem activity | List current-user activity. | [unit] | -n, --limit <count><br>-f, --filter <type> | no |
| edstem update | Report or install the latest edstem-cli release. |  | --check | yes |
| edstem commands | Describe the complete command tree. |  |  | no |
| edstem skills | Generate the agent skill. |  |  | no |
| edstem skills generate | Regenerate SKILL.md from command metadata. |  |  | no |

Global options: `--json`, `--yaml`, `--table`, `--fields a,b`, `--output FILE`, `--verbose`, `--no-color`, `--yes`, `--dry-run`, and `--fresh`.

Run `edstem commands --json` for machine-readable metadata, including aliases, enum values, and mutation markers.
