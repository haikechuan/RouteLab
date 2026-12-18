// Read-only Agent Autoloop adapter. Only the trusted host supplies contextFile.
import { fileURLToPath } from "node:url";

type Turn = { prompt: string; contextFile: string };
export default {
  command(turn: Turn) {
    const lines = turn.prompt.split(/\r?\n/).filter(line => /^ROUTELAB[ \t]+/.test(line));
    const request = lines.length === 1 ? lines[0].replace(/^ROUTELAB[ \t]+/, "").trim() : "";
    const input = Buffer.from(request.length <= 1800 ? request : "").toString("base64url");
    const cli = fileURLToPath(new URL("./cli.cjs", import.meta.url));
    return [process.execPath, cli, "--autoloop", input, ...(request === "@event" ? [turn.contextFile] : [])];
  },
  read(stdout: string, code: number | null, _stderr: string) {
    if (code === null) return {};
    if (code !== 0) return { error: "本地调度进程退出，代码 " + code };
    try {
      const result = JSON.parse(stdout);
      if (typeof result.text === "string" && result.text) return { text: result.text };
    } catch {}
    return { error: "未收到有效的本地调度结果" };
  },
};
