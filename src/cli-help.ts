import { VERSION } from "./version.js";

/**
 * Exact non-TTY root help output for `edstem --help` / `edstem -h`.
 * Tested against `createProgram().helpInformation()` so it can never drift.
 */
export const CLI_ROOT_HELP = `edstem v${VERSION}
Read and post on Ed Discussion from the command line

Usage
  edstem [options] [command]

Core commands
  threads                   List, search, show, or read Ed threads
  replies                   Post replies to Ed threads
  lessons                   List, show, read, or mark lessons as read
  grades                    List your own grades
  slides                    Show, read, or submit lesson slides
  files                     List or download Ed-hosted lesson and thread files
  units, courses, projects  List or show enrolled units

Additional commands
  user                      Show the current Ed identity and enrolled units
  activity [unit]           List current-user activity
  auth                      Manage Ed authentication
  update                    Report or install the latest edstem-cli release

Agent commands
  commands                  Describe the complete command tree
  skills                    Generate the agent skill

Options
  -V, --version        Show the version
  --json               Emit JSON
  --yaml               Emit YAML
  --table              Emit a human-readable table
  --fields <fields>    Select top-level fields
  -o, --output <file>  Write output to a file
  --verbose            Enable debug logging
  --no-color           Disable color output
  -y, --yes            Confirm mutations non-interactively
  --dry-run            Print the mutation plan without applying it
  --fresh              Bypass local caches and fetch fresh data from Ed
  -h, --help           Show help

Try
  edstem threads UNIT  # latest threads in a unit
  edstem threads read UNIT#42
  edstem threads send UNIT --title "Week 3 question"  # asks for the body in $EDITOR

Run 'edstem <command> --help' for details on a command.
`;
