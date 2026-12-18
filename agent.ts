// AutoLoop starts child processes with stdin ignored. Classify fixed directives in
// memory. Only enum values leave this process. @event uses the host's context.
const path = require("node:path");
const R = require("./router.js");

type Turn = { prompt: string; contextFile: string };
module.exports = {
  command(turn: Turn) {
    const lines = turn.prompt.split(/\r\n?|\n/).filter(line => /^[ \t]*ROUTELAB(?:[ \t]|$)/.test(line));
    if (lines.length > 1) throw Error("发现多行 ROUTELAB 指令，每轮只允许一行。");
    const request = lines[0]?.trim().slice("ROUTELAB".length).trim();
    if (!request || request.length > 1800) throw Error("请提供一行 ROUTELAB 指令，正文为 1 至 1800 字。");
    const cli = path.join(__dirname, "cli.cjs");
    let mode = "event";
    if (request !== "@event") {
      const tasks = R.describe({ ...R.init(), parts: R.split(request) });
      mode = tasks.map(({ role, level, n }: { role: number; level: string; n: number }) =>
        [role, level, n === 500 ? "tiny" : "auto"].join("-")).join(",");
    }
    return [process.execPath, cli, "--autoloop", mode];
  },
  read(stdout: string, code: number | null, _stderr: string) {
    if (code === null) return {};
    if (code !== 0) return { error: "本地调度进程退出，代码 " + code };
    try {
      const result = JSON.parse(stdout);
      if (typeof result.text === "string" && result.text) return { text: result.text };
      if (typeof result.error === "string" && result.error) return { error: result.error };
    } catch {}
    return { error: "未收到有效的本地调度结果" };
  },
};
