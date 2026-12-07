import { CLI_ROOT_HELP } from "./cli-help.js";
import { VERSION } from "./version.js";

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--version" || args[0] === "-V")) {
  process.stdout.write(`${VERSION}\n`);
} else if (
  !process.stdout.isTTY &&
  !process.env.FORCE_COLOR &&
  !process.env.CLICOLOR_FORCE &&
  args.length === 1 &&
  (args[0] === "--help" || args[0] === "-h")
) {
  process.stdout.write(CLI_ROOT_HELP);
} else {
  void import("./cli.js")
    .then(({ run }) => run())
    .then((exitCode) => {
      process.exitCode = exitCode;
    });
}
