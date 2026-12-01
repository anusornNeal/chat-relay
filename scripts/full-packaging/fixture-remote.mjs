// Source-checkout QA entrypoint only. Never included in the npm package.
import {runCli} from "../../cli/index.mjs";
import {readFixtureReleaseSettings} from "./fixture-release-settings.mjs";
import {configDir} from "../../cli/config.mjs";
if(!process.env.CHAT_RELAY_HOME||process.argv[2]!=="remote"||!process.argv.includes("--plain"))throw Error("isolated foreground fixture required");
const code=await runCli(process.argv.slice(2),{loadReleaseSettings:options=>readFixtureReleaseSettings({...options,home:configDir()})});
if(Number.isInteger(code)&&code!==0)process.exitCode=code;
